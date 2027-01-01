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
export interface ConfigSite { file: string; format: ConfigFormat; key: string; /** The file sits directly in its scope root. */ atRoot?: boolean }
/** What the caller last knew the named entry to be: the recorded value, or absent. */
export type ConfigExpectation = { expected: unknown } | { absent: true };
export class ConfigError extends Error {}

/**
 * What the file held before the hub's first entry in it: the facts a removal cannot read back.
 * Whitespace only, never file content, so no secret reaches the hub's state.
 */
export interface ConfigOrigin {
  /** null: the file did not exist. A string: the blank text it held. */
  file?: string | null;
  /** The hub added the container key. */
  key?: true;
  /** What stood between the braces of the empty object the hub wrote into. */
  inner?: string;
}

const BLANK = /^[ \t\r\n]*$/;
const isBlank = (value: unknown): boolean => typeof value === "string" && BLANK.test(value);

export function isConfigOrigin(value: unknown): value is ConfigOrigin {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.entries(value).every(([field, v]) =>
    field === "key" ? v === true : field === "inner" ? isBlank(v) : field === "file" && (v === null || isBlank(v)));
}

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
  // Not trim(): it also takes a byte order mark or a no-break space for blank.
  if (isBlank(body)) return {};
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

const isTable = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** OpenCode also documents `mcp.servers`, beside settings such as `timeout`: https://opencode.ai/docs/mcp-servers/ */
function nestedServers(table: Record<string, unknown>, site: ConfigSite): Record<string, unknown> | null {
  const servers = site.key === "mcp" ? table["servers"] : undefined;
  return isTable(servers) && !["type", "command", "url", "enabled"].some((field) => Object.hasOwn(servers, field)) ? servers : null;
}

/** The hub reads that shape and does not edit it. */
function assertFlat(doc: Record<string, unknown>, site: ConfigSite, name: string): void {
  const table = doc[site.key];
  if (!isTable(table)) return;
  const servers = nestedServers(table, site);
  if (servers && (Object.hasOwn(servers, name) || !Object.hasOwn(table, name))) {
    throw new ConfigError(`refused: ${site.file} keeps its servers under mcp.servers, which the hub does not edit; add or remove ${name} there by hand`);
  }
}

/** OpenCode reads `.json` and `.jsonc` together, so a second entry of one name would outlive its removal. */
function assertNoSibling(site: ConfigSite, name: string): void {
  if (site.format !== "jsonc") return;
  const sibling = site.file.endsWith("c") ? site.file.slice(0, -1) : `${site.file}c`;
  let entries: Record<string, unknown>;
  try { entries = readConfigEntries({ ...site, file: sibling }, true); } catch { return; }
  if (Object.hasOwn(entries, name)) throw new ConfigError(`refused: ${sibling} already holds a server named ${name}; keep one of ${site.file} and ${sibling}, then run the command again`);
}

function tableOf(doc: Record<string, unknown>, site: ConfigSite): Record<string, unknown> {
  if (!Object.hasOwn(doc, site.key)) return {};
  const table = doc[site.key];
  if (table === undefined) return {};
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    throw new ConfigError(`cannot read the config at ${site.file}: ${site.key} is not an object`);
  }
  const servers = nestedServers(table as Record<string, unknown>, site);
  if (!servers) return table as Record<string, unknown>;
  const { servers: _servers, timeout: _timeout, ...flat } = table as Record<string, unknown>;
  return { ...flat, ...servers };
}

/** `follow` is for read verbs only: dotfile managers link a config, and reading through writes nothing. */
export function readConfigEntries(site: ConfigSite, follow = false): Record<string, unknown> {
  // Reading follows the config path itself, and a FIFO would block before any parser ran: judge the leaf first.
  let found;
  try {
    found = lstatSync(site.file, { throwIfNoEntry: false });
    if (follow && found?.isSymbolicLink()) found = statSync(site.file, { throwIfNoEntry: false });
  }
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

const eolOf = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");
const lineIndent = (text: string, offset: number): string => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", offset - 1) + 1))![0];
const startsLine = (text: string, offset: number): boolean => BLANK.test(text.slice(text.lastIndexOf("\n", offset - 1) + 1, offset));
const unitOf = (text: string): string => /\n([ \t]+)"/.exec(text)?.[1] ?? "  ";

/** The value as this document would write it at `indent`; `indent` null keeps it on one line. */
function render(text: string, value: unknown, indent: string | null): string {
  return indent === null ? JSON.stringify(value) : JSON.stringify(value, null, unitOf(text)).replace(/\n/g, eolOf(text) + indent);
}

/** The last property of that name, which is the one every reader of the document sees. */
function propertyOf(object: jsonc.Node | undefined, name: string): jsonc.Node | undefined {
  return object?.children?.filter((property) => property.children?.[0]?.value === name).at(-1);
}

/** Offset of the comma that follows `offset` across blanks and comments, or -1. */
function commaAfter(text: string, offset: number): number {
  const scanner = jsonc.createScanner(text, true);
  scanner.setPosition(offset);
  scanner.scan();
  return text[scanner.getTokenOffset()] === "," ? scanner.getTokenOffset() : -1;
}

/** Add one property without moving any other byte: after the last one, past its comma and comment. */
function insertProperty(text: string, object: jsonc.Node, name: string, value: unknown): string {
  const eol = eolOf(text);
  const last = object.children?.at(-1);
  const key = `${JSON.stringify(name)}: `;
  if (!last) {
    const close = object.offset + object.length - 1;
    const inner = text.slice(object.offset + 1, close);
    const closing = lineIndent(text, object.offset);
    const indent = closing + unitOf(text);
    const at = object.offset + 1 + inner.trimEnd().length;
    const tail = isBlank(inner) && !inner.includes("\n") ? eol + closing : "";
    return `${text.slice(0, at)}${eol}${indent}${key}${render(text, value, indent)}${tail}${text.slice(at)}`;
  }
  const end = last.offset + last.length;
  const comma = commaAfter(text, end);
  if (!startsLine(text, last.offset)) {
    const at = comma < 0 ? end : comma + 1;
    return `${text.slice(0, at)}${comma < 0 ? "," : ""} ${key}${render(text, value, null)}${comma < 0 ? "" : ","}${text.slice(at)}`;
  }
  let at = comma < 0 ? end : comma + 1;
  at += /^(?:[ \t]*(?:\/\*[\s\S]*?\*\/|\/\/[^\r\n]*))*/.exec(text.slice(at))![0].length;
  const indent = lineIndent(text, last.offset);
  return `${text.slice(0, end)}${comma < 0 ? "," : ""}${text.slice(end, at)}${eol}${indent}${key}${render(text, value, indent)}${comma < 0 ? "" : ","}${text.slice(at)}`;
}

/** Whether a comma-and-trivia span ends in a `//` comment, with only whitespace after it. */
function endsWithLineComment(span: string): boolean {
  const scanner = jsonc.createScanner(span);
  let last = "";
  for (scanner.scan(); scanner.getTokenLength() > 0; scanner.scan()) {
    const token = span.slice(scanner.getTokenOffset(), scanner.getTokenOffset() + scanner.getTokenLength());
    if (token.trim() !== "") last = token;
  }
  return last.startsWith("//");
}

/** Take one property and its comma, leaving every neighbour's bytes and comments where they are. */
function removeProperty(text: string, object: jsonc.Node, property: jsonc.Node): string {
  const index = object.children!.indexOf(property);
  const previous = index > 0 ? object.children![index - 1]! : null;
  let from = property.offset;
  const end = property.offset + property.length;
  const comma = commaAfter(text, end);
  let to = comma < 0 ? end : comma + 1;
  // A comment the person put before the comma stays.
  const kept = isBlank(text.slice(end, to - 1)) ? "" : text.slice(end, to - 1);
  // With a line comment above, joining the lines would comment out what follows on this one.
  const above = text.slice(previous ? previous.offset + previous.length : object.offset + 1, from);
  const joins = !endsWithLineComment(above) || /^[ \t]*(?:\r?\n|\/\/)/.test(kept + text.slice(to));
  if (startsLine(text, from) && joins && !/^[ \t]*"/.test(text.slice(to))) {
    from = text.lastIndexOf("\n", from - 1);
    if (text[from - 1] === "\r") from -= 1;
  } else if (previous && !startsLine(text, from)) {
    while (text[from - 1] === " " || text[from - 1] === "\t") from -= 1;
  } else {
    while (text[to] === " " || text[to] === "\t") to += 1;
  }
  const cut = text.slice(0, from) + kept + text.slice(to);
  const left = comma < 0 && previous ? commaAfter(text, previous.offset + previous.length) : -1;
  return left < 0 ? cut : cut.slice(0, left) + cut.slice(left + 1);
}

/** An object this removal emptied gets back what stood between its braces. */
function emptied(text: string, path: string[], inner: string): string {
  const root = jsonc.parseTree(text)!;
  const node = path.length ? propertyOf(root, path[0]!)!.children![1]! : root;
  const close = node.offset + node.length - 1;
  if (node.children?.length || !isBlank(text.slice(node.offset + 1, close))) return text;
  return text.slice(0, node.offset + 1) + inner + text.slice(close);
}

/** What a removal will need to know, measured before the hub writes into a file or container. */
function originOf(before: string | null, site: ConfigSite): ConfigOrigin | undefined {
  if (before === null) return { file: null };
  if (isBlank(before)) return { file: before };
  if (site.format === "toml") return undefined;
  const root = jsonc.parseTree(before)!;
  const container = propertyOf(root, site.key)?.children?.[1];
  const target = container ?? root;
  const inner = before.slice(target.offset + 1, target.offset + target.length - 1);
  const empty = !target.children?.length && isBlank(inner);
  if (!container) return { key: true, ...(empty ? { inner } : {}) };
  return empty ? { inner } : undefined;
}

function jsonWrite(before: string | null, site: ConfigSite, name: string, value: unknown): string {
  if (before === null || isBlank(before)) return `${JSON.stringify({ [site.key]: { [name]: value } }, null, 2)}\n`;
  const root = jsonc.parseTree(before)!;
  const container = propertyOf(root, site.key)?.children?.[1];
  if (!container) return insertProperty(before, root, site.key, { [name]: value });
  const property = propertyOf(container, name);
  if (!property) return insertProperty(before, container, name, value);
  const old = property.children![1]!;
  const indent = before.slice(old.offset, old.offset + old.length).includes("\n") ? lineIndent(before, property.offset) : null;
  return before.slice(0, old.offset) + render(before, value, indent) + before.slice(old.offset + old.length);
}

function jsonRemove(before: string, site: ConfigSite, name: string, origin: ConfigOrigin): string {
  const root = jsonc.parseTree(before)!;
  const container = propertyOf(root, site.key)!.children![1]!;
  const dropKey = origin.key === true || origin.file !== undefined;
  const next = emptied(removeProperty(before, container, propertyOf(container, name)!), [site.key], dropKey ? "" : origin.inner ?? "");
  if (!dropKey) return next;
  const after = jsonc.parseTree(next)!;
  const holder = propertyOf(after, site.key)!;
  if (holder.children![1]!.length !== 2) return next;   // anything but `{}` still holds something of theirs
  return emptied(removeProperty(next, after, holder), [], origin.inner ?? "");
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

/** Comments and every TOML string spelling, triple quotes first so `"""` is not read as `""` and a quote. */
const TOML_TOKEN = /"""(?:\\[\s\S]|(?!""")[\s\S])*"{3,5}|'''(?:(?!''')[\s\S])*'{3,5}|"(?:\\.|[^"\\\n])*"|'[^'\n]*'|#[^\n]*/g;

/** Same length and lines, but no line inside a multi-line string can read as a header or a comment. */
const maskMultiline = (body: string): string =>
  body.replace(TOML_TOKEN, (token) => (token.startsWith('"""') || token.startsWith("'''") ? token.replace(/[[#]/g, "x") : token));

/** Splice one table by line, so every line outside it keeps its own bytes and ending. */
function tomlBody(before: string, site: ConfigSite, name: string, value: unknown, remove: boolean): string {
  const eol = eolOf(before);
  const lines = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const shape = maskMultiline(before).match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const block = (): string => tomlBlock(site, name, value).split("\n").join(eol);
  // C2.5: `TOML.stringify` quotes a key containing a dot, so the block it writes is
  // `[mcp_servers."my.server"]` while `header()` spells `[mcp_servers.my.server]`. Comparing the two
  // forms verbatim meant the writer's own entry was invisible to the reader: `remove` was a no-op with
  // exit 0 and `repair` appended a second block. One accepted form covers both.
  const start = shape.findIndex((line) => sameHeader(line.trim(), site.key, name));
  if (start === -1) {
    if (remove) return before;
    if (before === "") return block() + eol;
    // A file with no final newline keeps none, so the removal can tell the two apart.
    return before.endsWith("\n") ? `${before}${eol}${block()}${eol}` : `${before}${eol}${eol}${block()}`;
  }
  let end = start + 1;
  while (end < lines.length && (!/^\s*\[/.test(shape[end]!) || ownsHeader(shape[end]!, site.key, name))) end++;
  // Blank and comment lines below the last value belong to what follows.
  while (end > start + 1 && /^\s*(#|$)/.test(shape[end - 1]!)) end--;
  const closed = lines[end - 1]!.endsWith("\n");
  const tail = lines.slice(end).join("");
  if (!remove) {
    // D-331: the person's full-line comments inside the table survive the replacement, directly
    // after the new block's header line. Read the masked shape so a `#` inside a multi-line string
    // is never taken for a comment.
    const kept: string[] = [];
    for (let i = start + 1; i < end; i++) {
      if (/^\s*#/.test(shape[i]!)) kept.push(lines[i]!.replace(/\r?\n$/, ""));
    }
    // TOML.stringify writes a table header first (`[key.name]`); an empty table is `[key]\nname = { }`
    // and a sub-table-only value starts with `[key.name.env]`, so the first line is the insertion point.
    const written = block();
    const at = written.indexOf(eol);
    const withKept = kept.length === 0 ? written
      : at === -1 ? `${written}${eol}${kept.join(eol)}`
      : `${written.slice(0, at + eol.length)}${kept.join(eol)}${eol}${written.slice(at + eol.length)}`;
    return lines.slice(0, start).join("") + withKept + (closed ? eol : "") + tail;
  }
  // The blank line above the block is the one the append wrote.
  const head = lines.slice(0, start > 0 && lines[start - 1]!.trim() === "" ? start - 1 : start).join("");
  return (closed ? head : head.replace(/\r?\n$/, "")) + tail;
}

function verified<T>(site: ConfigSite, name: string, before: string | null, next: string, after: (doc: Record<string, unknown>) => T): T {
  const original = before === null ? {} : parseDocument(before, site);
  const doc = parseDocument(next, site);
  const result = after(doc);
  for (const key of Object.keys(original)) {
    if (key === site.key) continue;
    if (!sameJson(original[key], doc[key])) throw new ConfigError(`cannot write the config at ${site.file}: ${key} would change`);
  }
  const added = Object.keys(doc).find((key) => key !== site.key && !Object.hasOwn(original, key));
  if (added !== undefined) throw new ConfigError(`cannot write the config at ${site.file}: ${added} would appear`);
  // Every other entry in the container survives too: the splice is by offset, so prove it.
  const written = tableOf(doc, site);
  for (const [key, value] of Object.entries(tableOf(original, site))) {
    if (key !== name && !sameJson(value, written[key])) throw new ConfigError(`cannot write the config at ${site.file}: ${key} would change`);
  }
  return result;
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
  /** Set when this write is the hub's first into the file or container. */
  origin?: ConfigOrigin;
}

/** Pure preparation for the transaction engine: never writes, refuses a link, non-file or unreadable config. */
export function renderConfigWrite(site: ConfigSite, name: string, value: Record<string, unknown>, expectation: ConfigExpectation): RenderedConfigWrite {
  const want = configExpectation(expectation);
  assertNoLink(site.file, "a config the hub edits at its own path", site.atRoot);
  assertConfigFile(site.file);
  const before = read(site.file);
  const doc = before === null ? {} : parseDocument(before, site);
  const table = tableOf(doc, site);
  if (!matches(table, name, want)) {
    throw new ConfigError(Object.hasOwn(want, "absent") ? `refused: ${site.file} already holds ${name}` : `refused: ${site.file} holds a different ${name} than expected`);
  }
  assertFlat(doc, site, name);
  assertNoSibling(site, name);
  const mode = before === null ? 0o600 : modeOf(site.file);
  // An entry that already holds this value is not rewritten: its formatting is the person's.
  const next = before !== null && Object.hasOwn(table, name) && sameJson(table[name], value) ? before
    : site.format === "toml" ? tomlBody(before ?? "", site, name, value, false) : jsonWrite(before, site, name, value);
  verified(site, name, before, next, (parsed) => {
    const written = tableOf(parsed, site);
    if (!Object.hasOwn(written, name) || !sameJson(written[name], value)) throw new ConfigError(`cannot write the config at ${site.file}: the entry did not land`);
  });
  const origin = Object.hasOwn(table, name) ? undefined : originOf(before, site);
  return { before, next, mode, beforeDigest: before === null ? null : createHash("sha256").update(before, "utf8").digest("hex"), afterDigest: createHash("sha256").update(next, "utf8").digest("hex"), ...(origin ? { origin } : {}) };
}

/** `removed` with a null `next` means the file goes: the hub created it and nothing else is in it. */
export interface RenderedConfigRemoval { removed: boolean; before: string | null; next: string | null; mode: number; beforeDigest: string | null; afterDigest: string | null; emptied?: boolean }

/** Pure preparation for removing one named entry by atomic rewrite (never unlink) through the transaction engine. */
export function renderConfigRemoval(site: ConfigSite, name: string, expectation: ConfigExpectation, origin: ConfigOrigin = {}): RenderedConfigRemoval {
  const want = configExpectation(expectation);
  assertNoLink(site.file, "a config the hub edits at its own path", site.atRoot);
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
  assertFlat(doc, site, name);
  const mode = modeOf(site.file);
  let next: string | null = site.format === "toml" ? tomlBody(before, site, name, null, true) : jsonRemove(before, site, name, origin);
  verified(site, name, before, next, (parsed) => {
    if (Object.hasOwn(tableOf(parsed, site), name)) throw new ConfigError(`cannot write the config at ${site.file}: the entry did not leave`);
  });
  // The file the hub created, or found blank, goes back to that once nothing but the empty document is left.
  if (origin.file !== undefined && next.trim() === (site.format === "toml" ? "" : "{}")) next = origin.file;
  const digest = (body: string) => createHash("sha256").update(body, "utf8").digest("hex");
  return { removed: true, before, next, mode, beforeDigest: digest(before), afterDigest: next === null ? null : digest(next), emptied: Object.keys(table).length === 1 };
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
