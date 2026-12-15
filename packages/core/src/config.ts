import { copyFileSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { assertNoLink, writeAtomic } from "./store.js";
import { stable } from "./manifest.js";
import * as jsonc from "jsonc-parser";
import * as TOML from "@iarna/toml";

/**
 * One entry inside a file the hub does not own. The hub edits the one key and leaves every other
 * byte's meaning intact; a file it cannot parse is refused, never rewritten. That is why the write
 * lives here and not in a library: the one measured on 2026-10-29 answered success while leaving a
 * file it could not parse holding the old text plus the new entries.
 */
export type ConfigFormat = "json" | "jsonc" | "toml";
export interface ConfigSite { file: string; format: ConfigFormat; key: string }
export class ConfigError extends Error {}

const read = (file: string): string | null => {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;
    if (cause === "ENOENT") return null;
    throw new ConfigError(`cannot read the config at ${file}: ${cause ?? "the read failed"}`);
  }
};

function parseDocument(body: string, site: ConfigSite): Record<string, unknown> {
  if (body.trim() === "") return {};
  let value: unknown;
  if (site.format === "toml") {
    try { value = TOML.parse(body); }
    catch { throw new ConfigError(`cannot read the config at ${site.file}: it is not valid TOML`); }
  } else {
    // jsonc.parse is tolerant by design: it answers a best-effort value and reports the errors
    // instead of throwing. A damaged file is refused, never read as empty.
    const errors: jsonc.ParseError[] = [];
    value = jsonc.parse(body, errors);
    if (errors.length > 0) throw new ConfigError(`cannot read the config at ${site.file}: it is not valid JSON`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`cannot read the config at ${site.file}: the document is not an object`);
  }
  return value as Record<string, unknown>;
}

function tableOf(doc: Record<string, unknown>, site: ConfigSite): Record<string, unknown> {
  const table = doc[site.key];
  if (table === undefined) return {};
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    throw new ConfigError(`cannot read the config at ${site.file}: ${site.key} is not an object`);
  }
  return table as Record<string, unknown>;
}

function backup(file: string, before: string | null): void {
  if (before !== null) copyFileSync(file, `${file}.hub-backup`);
}

export function readConfigEntries(site: ConfigSite): Record<string, unknown> {
  const body = read(site.file);
  return body === null ? {} : tableOf(parseDocument(body, site), site);
}

function jsonBody(before: string | null, site: ConfigSite, name: string, value: unknown, remove: boolean): string {
  if (before === null) {
    if (remove) return "{}\n";
    return `${JSON.stringify({ [site.key]: { [name]: value } }, null, 2)}\n`;
  }
  const edits = jsonc.modify(before, [site.key, name], remove ? undefined : value, {
    formattingOptions: { insertSpaces: !/\n\t/.test(before), tabSize: 2 },
  });
  return jsonc.applyEdits(before, edits);
}

const header = (key: string, name: string): string => `[${key}.${name}]`;

/**
 * A TOML table header names this one entry. A key with no dot may be written bare; TOML.stringify
 * quotes anything else, so both spellings address the same key and both have to be found (C2.5).
 */
const headerForms = (key: string, name: string): string[] =>
  [`[${key}.${name}]`, `[${key}."${name}"]`, `["${key}".${name}]`, `["${key}"."${name}"]`];

function sameHeader(line: string, key: string, name: string): boolean {
  return headerForms(key, name).includes(line);
}

/**
 * A nested sub-table (`[mcp_servers.files.env]`) is written by the same writer and sits inside the
 * entry's block; the block ends at the first header that names something else (D-89). Reading the
 * nested header as the end cut a server with `env` in half: `remove` refused to write, and a second
 * write spliced a duplicate table into a file that then no longer parsed.
 */
function ownsHeader(line: string, key: string, name: string): boolean {
  const trimmed = line.trim();
  return headerForms(key, name).some((form) => trimmed.startsWith(`${form.slice(0, -1)}.`));
}

// @iarna/toml's shipped typings refuse a plain object whose leaves are unknown; the caller passes a
// JSON object at runtime, so the cast states what the writer already knows.
const tomlBlock = (site: ConfigSite, name: string, value: unknown): string =>
  String(TOML.stringify({ [site.key]: { [name]: value } } as unknown as Parameters<typeof TOML.stringify>[0])).trimEnd();

function tomlBody(before: string, site: ConfigSite, name: string, value: unknown, remove: boolean): string {
  // A CRLF file stays CRLF: the block arrives from TOML.stringify with `\n` lines, so both halves of
  // the splice are joined with the separator the file already uses. A file mixing both is written all
  // CRLF, which is the only choice that leaves no line ambiguous.
  const eol = before.includes("\r\n") ? "\r\n" : "\n";
  const lines = before.split(/\r?\n/);
  const kept = lines.join(eol);   // identical to `before` for a file with one ending; normalises a mixed one
  const block = (): string[] => tomlBlock(site, name, value).split("\n");
  // C2.5: `TOML.stringify` quotes a key containing a dot, so the block it writes is
  // `[mcp_servers."my.server"]` while `header()` spells `[mcp_servers.my.server]`. Comparing the two
  // forms verbatim meant the writer's own entry was invisible to the reader: `remove` was a no-op with
  // exit 0 and `repair` appended a second block. One accepted form covers both.
  const start = lines.findIndex((line) => sameHeader(line.trim(), site.key, name));
  if (start === -1) {
    if (remove) return before;
    const lead = before === "" || before.endsWith("\n") ? "" : eol;
    return `${kept}${lead}${eol}${block().join(eol)}${eol}`;
  }
  let end = start + 1;
  while (end < lines.length && (!/^\s*\[/.test(lines[end]!) || ownsHeader(lines[end]!, site.key, name))) end++;
  const replacement = remove ? [] : block();
  return [...lines.slice(0, start), ...replacement, ...lines.slice(end)].join(eol);
}

function verified<T>(site: ConfigSite, before: string | null, next: string, after: (doc: Record<string, unknown>) => T): T {
  const original = before === null ? {} : parseDocument(before, site);
  const doc = parseDocument(next, site);
  const result = after(doc);
  for (const key of Object.keys(original)) {
    if (key === site.key) continue;
    if (!sameJson(original[key], doc[key])) throw new ConfigError(`cannot write the config at ${site.file}: ${key} would change`);
  }
  return result;
}

export function writeConfigEntry(site: ConfigSite, name: string, value: Record<string, unknown>): () => void {
  // A harness config is edited in place at its own path. Following a link out of it writes the
  // person's bytes somewhere the hub never named, so the link is refused before anything is read.
  assertNoLink(site.file, "a config the hub edits at its own path");
  const before = read(site.file);
  const doc = before === null ? {} : parseDocument(before, site);
  tableOf(doc, site);
  const next = site.format === "toml"
    ? tomlBody(before ?? "", site, name, value, false)
    : jsonBody(before, site, name, value, false);
  verified(site, before, next, (parsed) => {
    if (!sameJson(tableOf(parsed, site)[name], value)) throw new ConfigError(`cannot write the config at ${site.file}: the entry did not land`);
  });
  mkdirSync(dirname(site.file), { recursive: true });
  backup(site.file, before);
  writeAtomic(site.file, next);
  return () => { if (before === null) rmSync(site.file, { force: true }); else writeAtomic(site.file, before); };
}

export function removeConfigEntry(site: ConfigSite, name: string): { removed: boolean; undo: () => void } {
  assertNoLink(site.file, "a config the hub edits at its own path");
  const before = read(site.file);
  if (before === null) return { removed: false, undo: () => {} };
  const doc = parseDocument(before, site);
  const table = tableOf(doc, site);
  if (!(name in table)) return { removed: false, undo: () => {} };
  const next = site.format === "toml"
    ? tomlBody(before, site, name, null, true)
    : jsonBody(before, site, name, null, true);
  verified(site, before, next, (parsed) => {
    if (name in tableOf(parsed, site)) throw new ConfigError(`cannot write the config at ${site.file}: the entry did not leave`);
  });
  backup(site.file, before);
  writeAtomic(site.file, next);
  return { removed: true, undo: () => writeAtomic(site.file, before) };
}

export function sameJson(a: unknown, b: unknown): boolean { return stable(a) === stable(b); }
