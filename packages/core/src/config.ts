import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, dirname } from "node:path";
import { assertNoLink, StoreError, writePrivateAtomic } from "./store.js";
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
/** What the caller last knew the named entry to be: the recorded value, or absent. */
export type ConfigExpectation = { expected: unknown } | { absent: true };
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

/**
 * jsonc.parse assigns properties onto ordinary objects, so a "__proto__" key is silently lost.
 * The visitor builds null-prototype containers and keeps every own key, comments and trailing commas
 * included, while collecting the same parse errors.
 */
function parseJsonc(body: string): { value: unknown; errors: jsonc.ParseErrorCode[] } {
  const errors: jsonc.ParseErrorCode[] = [];
  let root: unknown;
  const stack: { container: Record<string, unknown> | unknown[]; key?: string }[] = [];
  const add = (value: unknown): void => {
    const top = stack[stack.length - 1];
    if (!top) { root = value; return; }
    if (Array.isArray(top.container)) top.container.push(value);
    else top.container[top.key!] = value;
  };
  jsonc.visit(body, {
    onObjectBegin: () => {
      const object = Object.create(null) as Record<string, unknown>;
      add(object);
      stack.push({ container: object });
    },
    onObjectProperty: (property) => { stack[stack.length - 1]!.key = property; },
    onObjectEnd: () => { stack.pop(); },
    onArrayBegin: () => {
      const array: unknown[] = [];
      add(array);
      stack.push({ container: array });
    },
    onArrayEnd: () => { stack.pop(); },
    onLiteralValue: (value) => { add(value); },
    onError: (error) => { errors.push(error); },
  }, { allowTrailingComma: true });
  return { value: root, errors };
}

/**
 * @iarna/toml reads `table[key] || Table()` on ordinary objects, so a prototype-named key picks an
 * inherited function (and mutates it). Mask every such key token with a collision-free bare name
 * before parsing, then restore keys and string values into null-prototype containers.
 */
const TOML_PROTOTYPE_KEYS = new Set([...Object.getOwnPropertyNames(Object.prototype), "prototype", "__proto__"]);

function decodeBasic(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") { out += ch; continue; }
    const esc = raw[++i];
    if (esc === undefined) return raw;
    const simple: Record<string, string> = { b: "\b", t: "\t", n: "\n", f: "\f", r: "\r", '"': '"', "\\": "\\" };
    if (Object.hasOwn(simple, esc)) { out += simple[esc]; continue; }
    const width = esc === "u" ? 4 : esc === "U" ? 8 : 0;
    if (!width) return raw;
    const hex = raw.slice(i + 1, i + 1 + width);
    if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) return raw;
    const cp = parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return raw;
    out += String.fromCodePoint(cp);
    i += width;
  }
  return out;
}

function maskedToml(body: string): { text: string; names: Map<string, string> } {
  let prefix = "__ia_toml_key_";
  while (body.includes(prefix)) prefix += "_";
  const names = new Map<string, string>();
  const replacements = new Map<string, string>();
  const placeholder = (name: string): string => {
    let token = replacements.get(name);
    if (!token) {
      token = `${prefix}${replacements.size}__`;
      replacements.set(name, token);
      names.set(token, name);
    }
    return token;
  };
  let out = "";
  for (let i = 0; i < body.length;) {
    const ch = body[i]!;
    if (ch === "#") {
      let end = body.indexOf("\n", i);
      if (end === -1) end = body.length;
      out += body.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const triple = body.startsWith(ch.repeat(3), i);
      let end = i + (triple ? 3 : 1);
      let raw = "";
      while (end < body.length) {
        if (triple && body.startsWith(ch.repeat(3), end)) { end += 3; break; }
        if (!triple && body[end] === ch) { end += 1; break; }
        if (ch === '"' && body[end] === "\\") { raw += body[end]! + (body[end + 1] ?? ""); end += 2; continue; }
        raw += body[end]!;
        end += 1;
      }
      const decoded = triple ? null : ch === "'" ? raw : decodeBasic(raw);
      // A quoted placeholder stays valid whether the token was a quoted key or a string value.
      out += decoded !== null && TOML_PROTOTYPE_KEYS.has(decoded) ? `"${placeholder(decoded)}"` : body.slice(i, end);
      i = end;
      continue;
    }
    if (/[A-Za-z0-9_-]/.test(ch)) {
      let end = i + 1;
      while (end < body.length && /[A-Za-z0-9_-]/.test(body[end]!)) end++;
      const token = body.slice(i, end);
      out += TOML_PROTOTYPE_KEYS.has(token) ? placeholder(token) : token;
      i = end;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { text: out, names };
}

function tomlValue(value: unknown, names: Map<string, string>): unknown {
  if (Array.isArray(value)) return value.map((item) => tomlValue(item, names));
  if (value instanceof Date) return new Date(value.getTime());
  if (typeof value === "string") return names.get(value) ?? value;
  if (value && typeof value === "object") {
    const out = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(value)) {
      const name = names.get(key) ?? key;
      Object.defineProperty(out, name, { value: tomlValue((value as Record<string, unknown>)[key], names), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

function parseToml(body: string): unknown {
  const masked = maskedToml(body);
  return tomlValue(TOML.parse(masked.text), masked.names);
}

function parseDocument(body: string, site: ConfigSite): Record<string, unknown> {
  if (body.trim() === "") return {};
  let value: unknown;
  if (site.format === "toml") {
    try { value = parseToml(body); }
    catch { throw new ConfigError(`cannot read the config at ${site.file}: it is not valid TOML`); }
  } else {
    // jsonc.parse is tolerant by design: it answers a best-effort value and reports the errors
    // instead of throwing. A damaged file is refused, never read as empty.
    const parsed = parseJsonc(body);
    value = parsed.value;
    if (parsed.errors.length > 0) throw new ConfigError(`cannot read the config at ${site.file}: it is not valid JSON`);
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError(`cannot read the config at ${site.file}: the document is not an object`);
  }
  return value as Record<string, unknown>;
}

function tableOf(doc: Record<string, unknown>, site: ConfigSite): Record<string, unknown> {
  if (!Object.hasOwn(doc, site.key)) return {};
  const table = doc[site.key];
  if (table === undefined) return {};
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    throw new ConfigError(`cannot read the config at ${site.file}: ${site.key} is not an object`);
  }
  return table as Record<string, unknown>;
}

export function readConfigEntries(site: ConfigSite): Record<string, unknown> {
  // Reading follows the config path itself, and a FIFO would block before any parser ran: judge the leaf first.
  let found;
  try { found = lstatSync(site.file, { throwIfNoEntry: false }); }
  catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;
    throw new ConfigError(`cannot read the config at ${site.file}: ${cause ?? "the read failed"}`);
  }
  if (found?.isSymbolicLink()) {
    throw new ConfigError(`refused: ${site.file} is a symlink, and ${basename(site.file)} is a config the hub reads at its own path`);
  }
  if (found && !found.isFile() && !found.isDirectory()) {
    throw new ConfigError(`cannot read the config at ${site.file}: it is not a regular file`);
  }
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

/** One own entry, never one inherited from Object.prototype. */
export function configEntry(table: Record<string, unknown>, name: string): unknown {
  return Object.hasOwn(table, name) ? table[name] : undefined;
}

/** Runtime guard: the expectation is required and names exactly one of expected or absent. */
export function configExpectation(value: unknown): ConfigExpectation {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new ConfigError("refused: a config expectation is required: { expected } or { absent: true }");
  }
  const keys = Object.keys(value);
  const expected = Object.hasOwn(value, "expected");
  const absent = Object.hasOwn(value, "absent");
  if (expected === absent || keys.some((k) => k !== "expected" && k !== "absent") || (absent && (value as { absent?: unknown }).absent !== true)) {
    throw new ConfigError("refused: a config expectation requires exactly one of { expected } or { absent: true }");
  }
  return value as ConfigExpectation;
}

function matches(table: Record<string, unknown>, name: string, want: ConfigExpectation): boolean {
  const present = Object.hasOwn(table, name);
  if (Object.hasOwn(want, "absent")) return !present;
  return present && sameJson(table[name], (want as { expected: unknown }).expected);
}

function modeOf(file: string): number {
  return statSync(file).mode & 0o777;
}

/** Refuse to read a config that is not a regular file, before a FIFO or device could block the read. */
function assertConfigFile(file: string): void {
  const found = lstatSync(file, { throwIfNoEntry: false });
  if (found && !found.isFile()) throw new ConfigError(`cannot read the config at ${file}: it is not a regular file`);
}

export interface RenderedConfigWrite {
  before: string | null;
  next: string;
  mode: number;
  beforeDigest: string | null;
  afterDigest: string;
}

/** Pure preparation for the transaction engine: never writes, refuses a link, non-file or unreadable config. */
export function renderConfigWrite(site: ConfigSite, name: string, value: Record<string, unknown>, expectation: ConfigExpectation): RenderedConfigWrite {
  const want = configExpectation(expectation);
  assertNoLink(site.file, "a config the hub edits at its own path");
  assertConfigFile(site.file);
  const before = read(site.file);
  const doc = before === null ? {} : parseDocument(before, site);
  const table = tableOf(doc, site);
  if (!matches(table, name, want)) {
    throw new ConfigError(Object.hasOwn(want, "absent") ? `refused: ${site.file} already holds ${name}` : `refused: ${site.file} holds a different ${name} than expected`);
  }
  const mode = before === null ? 0o600 : modeOf(site.file);
  const next = site.format === "toml" ? tomlBody(before ?? "", site, name, value, false) : jsonBody(before, site, name, value, false);
  verified(site, before, next, (parsed) => {
    const written = tableOf(parsed, site);
    if (!Object.hasOwn(written, name) || !sameJson(written[name], value)) throw new ConfigError(`cannot write the config at ${site.file}: the entry did not land`);
  });
  return { before, next, mode, beforeDigest: before === null ? null : createHash("sha256").update(before, "utf8").digest("hex"), afterDigest: createHash("sha256").update(next, "utf8").digest("hex") };
}

export interface RenderedConfigRemoval { removed: boolean; before: string | null; next: string | null; mode: number; beforeDigest: string | null; afterDigest: string | null }

/** Pure preparation for removing one named entry by atomic rewrite (never unlink) through the transaction engine. */
export function renderConfigRemoval(site: ConfigSite, name: string, expectation: ConfigExpectation): RenderedConfigRemoval {
  const want = configExpectation(expectation);
  assertNoLink(site.file, "a config the hub edits at its own path");
  assertConfigFile(site.file);
  const before = read(site.file);
  if (before === null) {
    if (!matches({}, name, want)) throw new ConfigError(`refused: ${site.file} holds a different ${name} than expected`);
    return { removed: false, before: null, next: null, mode: 0o600, beforeDigest: null, afterDigest: null };
  }
  const doc = parseDocument(before, site);
  const table = tableOf(doc, site);
  if (!matches(table, name, want)) throw new ConfigError(`refused: ${site.file} holds a different ${name} than expected`);
  if (!Object.hasOwn(table, name)) return { removed: false, before, next: null, mode: modeOf(site.file), beforeDigest: createHash("sha256").update(before, "utf8").digest("hex"), afterDigest: null };
  const mode = modeOf(site.file);
  const next = site.format === "toml" ? tomlBody(before, site, name, null, true) : jsonBody(before, site, name, null, true);
  verified(site, before, next, (parsed) => {
    if (Object.hasOwn(tableOf(parsed, site), name)) throw new ConfigError(`cannot write the config at ${site.file}: the entry did not leave`);
  });
  const digest = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
  return { removed: true, before, next, mode, beforeDigest: digest(before), afterDigest: digest(next) };
}

export function writeConfigEntry(site: ConfigSite, name: string, value: Record<string, unknown>, expectation: ConfigExpectation): () => void {
  const rendered = renderConfigWrite(site, name, value, expectation);
  mkdirSync(dirname(site.file), { recursive: true, mode: 0o700 });
  writePrivateAtomic(site.file, rendered.next, rendered.mode);
  return () => { if (rendered.before === null) rmSync(site.file, { force: true }); else writePrivateAtomic(site.file, rendered.before, rendered.mode); };
}

export function removeConfigEntry(site: ConfigSite, name: string, expectation: ConfigExpectation): { removed: boolean; undo: () => void } {
  const rendered = renderConfigRemoval(site, name, expectation);
  if (!rendered.removed || rendered.next === null || rendered.before === null) return { removed: false, undo: () => {} };
  writePrivateAtomic(site.file, rendered.next, rendered.mode);
  return { removed: true, undo: () => writePrivateAtomic(site.file, rendered.before!, rendered.mode) };
}

export function sameJson(a: unknown, b: unknown): boolean { return stable(a) === stable(b); }
