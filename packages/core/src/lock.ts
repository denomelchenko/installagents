import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  closeSync, constants, fchmodSync, fstatSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { previewSafe } from "./authorise.js";
import { assertNoLink, privateDir, privateFile, writeAtomic } from "./store.js";
import type { Scope } from "./adapter.js";
import type { Kind } from "./manifest.js";

export interface LockEntry {
  name: string; kind: Kind; source: string; ref: string;
  commit?: string; digest: string; tree?: string; license?: string;
  licenseSource: "declared" | "unknown"; targets: string[]; renderVersion: number;
}
/** Project lock: 11 fields per entry, NO dates — dates live in user state (design/r-sources.md §4.2). */
export interface Lockfile { version: 1; entries: LockEntry[] }

export class LockError extends Error {}

/** One path segment: what a destination may be named. A leading `-` is refused, so argv is safe too. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const MAX_NAME = 128;
export const ADAPTER_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DIGEST = /^[0-9a-f]{64}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const MAX_TEXT = 2048;

export function isArtifactName(name: unknown): name is string {
  return typeof name === "string" && name.length <= MAX_NAME && name !== "." && name !== ".." && SEGMENT.test(name);
}
export function assertArtifactName(name: string, where: string): void {
  if (!isArtifactName(name)) {
    throw new LockError(`${where} refuses the artifact name ${JSON.stringify(name)}: one path segment, no separator, at most ${MAX_NAME} characters`);
  }
}

/** A destination is a direct child of its harness root, whatever the name says. */
export function assertDirectChild(base: string, dest: string): void {
  if (dirname(resolve(dest)) !== resolve(base)) throw new LockError(`refused: ${dest} is not a direct child of ${base}`);
}

/** D14: artifacts whose names differ only by case are one name on a case-insensitive filesystem. */
export function nameKey(name: string): string {
  return name.toLowerCase();
}

/** The first pair of names sharing a case-folded key, or null. */
export function findCaseCollision(names: Iterable<string>): [string, string] | null {
  const seen = new Map<string, string>();
  for (const name of names) {
    const key = nameKey(name);
    const first = seen.get(key);
    if (first !== undefined) return [first, name];
    seen.set(key, name);
  }
  return null;
}

export function assertUniqueCaseInsensitive(names: readonly string[], what = "artifact names"): void {
  const collision = findCaseCollision(names);
  if (collision) {
    throw new LockError(`${what} must be unique ignoring case: ${JSON.stringify(collision[0])} and ${JSON.stringify(collision[1])} collide`);
  }
}

/** A canonical https URL with no credentials: exactly what `new URL(...).href` gives back. */
function isCanonicalHttps(source: string): boolean {
  if (source.length > MAX_TEXT || source.includes("\0") || !source.startsWith("https://")) return false;
  try {
    const url = new URL(source);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.href === source;
  } catch {
    return false;
  }
}

export function readLock(path: string): Lockfile | null {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    if (cause === "ENOENT") return null;
    throw new LockError(`cannot read the lock at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
  return validateLock(raw, path, true);
}

/** Structural lockfile validation shared with authenticated pending snapshots. */
export function validateLock(raw: unknown, path: string, normalize = false): Lockfile {
  const lock = raw as Partial<Lockfile>;
  if (lock?.version !== 1 || !Array.isArray(lock.entries)) throw new LockError(`cannot read the lock at ${path}: version 1 with an entries array is required`);
  const bad = (why: string): LockError => new LockError(`cannot read the lock at ${path}: ${why}`);
  for (const entry of lock.entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad("an entry must be an object");
    if (typeof entry.name !== "string" || typeof entry.digest !== "string" || !Array.isArray(entry.targets)) {
      throw bad("an entry is missing name, digest or targets");
    }
    if (!isArtifactName(entry.name)) {
      throw bad(`entry name ${JSON.stringify(entry.name)} must be one path segment of at most ${MAX_NAME} characters`);
    }
    if (!DIGEST.test(entry.digest)) throw bad(`lock entry ${entry.name} digest must be 64 lowercase hex`);
    if (entry.kind !== "skill" && entry.kind !== "mcp_server") throw bad("an entry kind must be skill or mcp_server");
    if (typeof entry.source !== "string" || typeof entry.ref !== "string") throw bad("an entry is missing source or ref");
    if (entry.source.length > MAX_TEXT || entry.ref.length > MAX_TEXT) throw bad("an entry source or ref must be at most 2048 characters");
    if (entry.source.includes("\0") || entry.ref.includes("\0")) throw bad("an entry source or ref must not contain NUL");
    if (entry.source !== "local" && !isCanonicalHttps(entry.source)) throw bad("an entry source must be local or a canonical https URL without credentials");
    if (entry.license !== undefined && typeof entry.license !== "string") throw bad("an entry license must be a string");
    if (entry.licenseSource !== undefined && entry.licenseSource !== "declared" && entry.licenseSource !== "unknown") throw bad("an entry licenseSource must be declared or unknown");
    if (entry.renderVersion !== undefined && typeof entry.renderVersion !== "number") throw bad("an entry renderVersion must be a number");
    if (entry.commit !== undefined && (typeof entry.commit !== "string" || !COMMIT.test(entry.commit))) throw bad("an entry commit must be 40 or 64 lowercase hex");
    if (entry.tree !== undefined && (typeof entry.tree !== "string" || !DIGEST.test(entry.tree))) throw bad("an entry tree must be 64 lowercase hex");
    if (!entry.targets.every((t) => typeof t === "string" && ADAPTER_ID.test(t))) throw bad("an entry targets must be an array of adapter ids");
    if (normalize) entry.targets = [...new Set(entry.targets)];  // D-146: a hand-edited duplicate never propagates
    if (entry.targets.length > 32) throw bad("an entry targets must name at most 32 adapters");
  }
  assertUniqueCaseInsensitive(lock.entries.map((e) => e.name), "lock entries");
  return lock as Lockfile;
}
/**
 * One entry per name across the scopes a reader asked for. The project record wins because it is the
 * narrower claim: one artifact installed in both places is one artifact, and the export key follows
 * the name, so two winners would silently overwrite one page.
 */
export function mergeEntries(
  locks: { user: Lockfile | null; project: Lockfile | null },
  scope: Scope | "all" = "all",
): LockEntry[] {
  const order: readonly Scope[] = scope === "all" ? ["project", "user"] : [scope];
  const kept = new Map<string, LockEntry>();
  for (const which of order) {
    for (const entry of locks[which]?.entries ?? []) if (!kept.has(entry.name)) kept.set(entry.name, entry);
  }
  return [...kept.values()];
}

export function writeLock(path: string, lock: Lockfile): void {
  assertNoDates(lock);
  assertUniqueCaseInsensitive(lock.entries.map((e) => e.name), "lock entries");
  assertNoLink(path);
  try {
    privateDir(dirname(path));                        // writeAtomic does not create the parent
    writeAtomic(path, `${JSON.stringify(lock, null, 2)}\n`);
    privateFile(path);
  } catch (error) {
    // A lock the hub cannot write is a refusal with one sentence, not a bare `EISDIR` out of a public
    // verb: the call that asked can answer a named error, and it has nothing for a defect (S1.14).
    const cause = (error as NodeJS.ErrnoException).code ?? String(error);
    throw new LockError(`cannot write the lock at ${path}: ${cause}`);
  }
}
/**
 * A key that reads as a date. `...At` is the shape a JavaScript date field usually takes, and the
 * lowercased `at` is the exact name `state.ts` gives its own single date (`StateRecord.at`) — the one
 * the previous case-sensitive check read as clean, since `endsWith("At")` never matches a lowercase
 * `at`. Both spellings are refused wherever the guard looks.
 */
function isDateKey(key: string): boolean {
  return key.endsWith("At") || key.toLowerCase() === "at";
}

/**
 * An ISO-8601 instant: a date, a time and a zone designator, anchored. A bare `2026-10-18` is a date and
 * not an instant, and a URL that carries one is a URL; the `Date.parse` half keeps a string that is only
 * shaped like an instant (month 13) out of the refusal.
 */
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * A value that is an instant, wherever the guard looks. The key rule is about names; this is about data.
 * A bare date is not an instant: `Date.parse("2026-11-01")` is 00:00 UTC, which is a day a grant named
 * for "through the 1st" never gets.
 */
export function isInstant(value: unknown): value is string {
  return typeof value === "string" && ISO_INSTANT.test(value) && Number.isFinite(Date.parse(value));
}

const isDateValue = isInstant;

/**
 * The lock records intent, never time: dates live in user state (`design/r-sources.md` §4.2). The rule
 * is about the lock, not only about its entries — a date parked at the top level is the same defect one
 * layer up, and it was accepted silently before this. A date is also a value, not only a key spelling,
 * so every refusal below names the field path a hand edit has to fix.
 */
export function assertNoDates(lock: Lockfile): void {
  for (const [key, value] of Object.entries(lock)) {
    if (isDateKey(key)) throw new LockError(`lock carries a date field: ${key}`);
    if (isDateValue(value)) throw new LockError(`lock carries a date field at ${key}: ${JSON.stringify(value)}`);
  }
  lock.entries.forEach((e, i) => {
    for (const [key, value] of Object.entries(e)) {
      if (isDateKey(key)) throw new LockError(`lock entry ${e.name} carries a date field: ${key}`);
      // `license` is copied verbatim from the artifact, not a date the hub wrote.
      if (key === "license") continue;
      if (isDateValue(value)) throw new LockError(`lock entry ${e.name} carries a date field at entries[${i}].${key}: ${JSON.stringify(value)}`);
    }
  });
}

/**
 * One writer at a time per scope, per state root. It lived in the CLI, so an MCP server that held one
 * was invisible to a CLI writer on the same root — the lock guards a file, not a process tree, and the
 * file is the state root's. Moved here unchanged; `docs/agents/plans/2026-12-06-03-architecture.md:37`.
 */
export const WRITER = (lockFile: string): string => `${lockFile}.writer`;
/** The break file manual unlock holds while it clears a dead owner; never removed except by its owner. */
export const unlockBreakPath = (lockFile: string): string => `${WRITER(lockFile)}.unlock`;

export class StaleLockError extends LockError {
  constructor(message: string, readonly pid?: number, readonly started?: string) {
    super(message);
    this.name = "StaleLockError";
  }
}
export class UnlockError extends LockError {
  constructor(message: string) {
    super(message);
    this.name = "UnlockError";
  }
}

/** The CLI built beside this module: the same three levels up from `src/` and from `dist/`. */
const CLI_BIN = fileURLToPath(new URL("../../../dist/cli/src/bin.js", import.meta.url));
const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** A CLI call for a person to paste, or null when a value would not survive the screen it is read on. */
export function cliCommand(args: readonly string[], cwd: string, home: string): string | null {
  if ([cwd, home, ...args].some((value) => previewSafe(value) !== value)) return null;
  // The caller's own HOME: a server started with another one must not write the shell's user root.
  return `cd ${shellQuote(cwd)} && HOME=${shellQuote(home)} node ${shellQuote(CLI_BIN)} ${args.map(shellQuote).join(" ")}`;
}

/** The command a person pastes into a shell to clear a dead owner of this scope's lock. */
export function unlockCommand(lockFile: string, scope: Scope = "user"): string {
  const run = `node ${shellQuote(CLI_BIN)} unlock`;
  if (scope !== "project") return run;
  // `unlock --project` takes the project from the working directory.
  // shortcut: the project is two levels above its lock file; wrong when `.installagents` is a link.
  return `cd ${shellQuote(dirname(dirname(resolve(lockFile))))} && ${run} --project`;
}

export interface WriterOwner { version: 2; token: string; pid: number; started: string }
export type Liveness = "live" | "dead" | "unknown";
export type WriterLockState =
  | { kind: "missing" }
  | { kind: "legacy"; pid: number; liveness: Liveness; rawDigest: string }
  | { kind: "v2"; owner: WriterOwner; liveness: Liveness; rawDigest: string }
  | { kind: "unknown"; reason: string; rawDigest?: string };

export const MAX_OWNER_BYTES = 4096;

type RawRead =
  | { kind: "missing" }
  | { kind: "ok"; text: string; rawDigest: string }
  | { kind: "unknown"; reason: string; rawDigest?: string };

const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");

/** Read an owner file whole, without following links and without blocking on a FIFO. */
function readOwnerRaw(path: string): RawRead {
  let st;
  try {
    st = lstatSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { kind: "missing" };
    return { kind: "unknown", reason: `cannot inspect it (${code ?? "unknown error"})` };
  }
  if (st.isSymbolicLink()) return { kind: "unknown", reason: "it is a symbolic link" };
  if (!st.isFile()) return { kind: "unknown", reason: "it is not a regular file" };
  if (st.size === 0) return { kind: "unknown", reason: "it is empty" };
  if (st.size > MAX_OWNER_BYTES) return { kind: "unknown", reason: `it is larger than ${MAX_OWNER_BYTES} bytes` };
  let fd = -1;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const fst = fstatSync(fd);
    if (!fst.isFile()) return { kind: "unknown", reason: "it is not a regular file" };
    if (fst.size === 0) return { kind: "unknown", reason: "it is empty" };
    if (fst.size > MAX_OWNER_BYTES) return { kind: "unknown", reason: `it is larger than ${MAX_OWNER_BYTES} bytes` };
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_OWNER_BYTES) return { kind: "unknown", reason: `it is larger than ${MAX_OWNER_BYTES} bytes` };
    if (bytes.length === 0) return { kind: "unknown", reason: "it is empty" };
    return { kind: "ok", text: bytes.toString("utf8"), rawDigest: sha256(bytes) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { kind: "missing" };
    return { kind: "unknown", reason: `it could not be read (${code ?? "unknown error"})` };
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* already closed or gone */ }
  }
}

type ParsedOwner = { kind: "legacy"; pid: number } | { kind: "v2"; owner: WriterOwner };
function parseOwnerText(text: string): ParsedOwner | null {
  const trimmed = text.trim();
  if (/^[1-9][0-9]*$/.test(trimmed)) {
    const pid = Number(trimmed);
    return Number.isSafeInteger(pid) && pid <= 2_147_483_647 ? { kind: "legacy", pid } : null;
  }
  if (trimmed === "") return null;
  let raw: unknown;
  try { raw = JSON.parse(trimmed); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.version !== 2) return null;
  const { token, pid, started } = value;
  if (typeof token !== "string" || token.length === 0 || token.length > 256) return null;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || pid > 2_147_483_647) return null;
  if (typeof started !== "string" || started.trim().length === 0 || started.length > 256) return null;
  return { kind: "v2", owner: { version: 2, token, pid, started } };
}

const normalizeStart = (value: string): string => value.trim().replace(/\s+/g, " ");
const startCache = new Map<number, string | null>();

/**
 * Normalized operating-system process start identity: /proc field 22 on Linux, `ps -o lstart=`
 * elsewhere. When the sandbox refuses to execute the setuid `ps` binary (EPERM), fall back to a
 * digest of the process cwd and executable mapping from `lsof`; this is weaker (a reused pid with
 * the same executable and cwd reads as live, which is conservative) and never used when `ps` works.
 */
export function processStart(pid: number): string | null {
  if (startCache.has(pid)) return startCache.get(pid) ?? null;
  let started: string | null = null;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const end = stat.lastIndexOf(")");
      if (end >= 0) {
        const rest = stat.slice(end + 1).trim().split(/\s+/);
        const field = rest[19];   // field 3 is rest[0], so field 22 is rest[19]
        if (field && /^\d+$/.test(field)) started = field;
      }
    } catch { started = null; }
  } else {
    try {
      // The text follows the caller's locale and zone, and another process compares it as text.
      const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C", TZ: "UTC" } });
      const normalized = normalizeStart(out);
      if (normalized.length > 0) started = normalized;
    } catch { started = null; }
    if (started === null) {
      try {
        const out = execFileSync("lsof", ["-p", String(pid), "-a", "-d", "cwd,txt", "-Fn"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1024 * 1024 });
        const paths = out.split("\n").filter((line) => line.startsWith("n")).map((line) => line.slice(1)).sort();
        if (paths.length > 0) started = `lsof-sha256:${createHash("sha256").update(paths.join("\n")).digest("hex")}`;
      } catch { started = null; }
    }
  }
  startCache.set(pid, started);
  return started;
}

function signalLiveness(pid: number): "present" | "absent" | "unknown" {
  try {
    process.kill(pid, 0);
    return "present";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return "absent";
    if (code === "EPERM") return "present";   // exists under another user: alive
    return "unknown";
  }
}

function ownerLiveness(parsed: ParsedOwner): Liveness {
  if (parsed.kind === "legacy") {
    const signal = signalLiveness(parsed.pid);
    return signal === "present" ? "live" : signal === "absent" ? "dead" : "unknown";
  }
  const signal = signalLiveness(parsed.owner.pid);
  if (signal !== "present") return signal === "absent" ? "dead" : "unknown";
  const actual = processStart(parsed.owner.pid);
  if (actual === null) return "unknown";
  return normalizeStart(actual) === normalizeStart(parsed.owner.started) ? "live" : "dead";
}

/** Classify the writer owner without mutating it. Unknown is never reported as dead. */
export function inspectWriterLock(path: string): WriterLockState {
  const raw = readOwnerRaw(path);
  if (raw.kind === "missing") return { kind: "missing" };
  if (raw.kind === "unknown") return raw.rawDigest ? { kind: "unknown", reason: raw.reason, rawDigest: raw.rawDigest } : { kind: "unknown", reason: raw.reason };
  const parsed = parseOwnerText(raw.text);
  if (!parsed) return { kind: "unknown", reason: "malformed owner", rawDigest: raw.rawDigest };
  const liveness = ownerLiveness(parsed);
  return parsed.kind === "legacy"
    ? { kind: "legacy", pid: parsed.pid, liveness, rawDigest: raw.rawDigest }
    : { kind: "v2", owner: parsed.owner, liveness, rawDigest: raw.rawDigest };
}

/** Whether the owner is confirmed live. Unreadable/unknown answers false; callers must not treat that as dead. */
export function holderAlive(path: string): boolean {
  const state = inspectWriterLock(path);
  return (state.kind === "v2" || state.kind === "legacy") && state.liveness === "live";
}

function fsyncDir(dir: string): void {
  let fd = -1;
  try {
    fd = openSync(dir, constants.O_RDONLY);
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EINVAL" && code !== "ENOTSUP" && code !== "EBADF") throw error;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
  }
}

/**
 * Publish a complete owner file at `path` without replacing an existing one: write a private sibling
 * temp whole and fsync it, then hard-link it into place (atomic, EEXIST if occupied). Returns false
 * when the path already exists; the caller inspects who is there. Temps never act as owners.
 */
export function publishExclusiveOwner(path: string, owner: WriterOwner): boolean {
  const dir = dirname(path);
  privateDir(dir);
  const tmp = join(dir, `.installagents-tmp-${randomUUID()}`);
  const data = `${JSON.stringify(owner)}\n`;
  let fd = -1;
  try {
    try {
      fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    } catch (error) {
      // D-367: a directory the user cannot write is one sentence through the named error, not a raw EACCES.
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        throw new LockError(`cannot write the state directory ${dir}: ${code === "EROFS" ? "read-only file system" : "permission denied"}`);
      }
      throw error;
    }
    writeFileSync(fd, data);
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    try {
      linkSync(tmp, path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
    fsyncDir(dir);
    return true;
  } finally {
    if (fd >= 0) try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(tmp); } catch { /* a crash orphan is harmless and doctor reports it */ }
  }
}

function ownWriter(): WriterOwner {
  const started = processStart(process.pid);
  if (started === null) throw new LockError("cannot publish the writer lock: the operating system did not report this process start time");
  return { version: 2, token: randomUUID(), pid: process.pid, started };
}

export interface WriterLockOptions {
  /** How long to wait for a live or unknown holder before refusing; default 2000 ms. */
  waitMs?: number;
  /** Which scope this lock guards; used in the manual unlock guidance. */
  scope?: Scope;
}

/**
 * One writer at a time per scope (D4). A complete owner is published atomically; a confirmed dead
 * owner is never taken over automatically, only cleared by the explicit `unlockWriterLock`. An
 * unreadable or unknown owner is busy until the wait runs out and is left untouched.
 */
export async function withWriterLock<T>(lockFile: string, body: () => Promise<T>, options: WriterLockOptions = {}): Promise<T> {
  const path = WRITER(resolve(lockFile));
  const waitMs = options.waitMs ?? 2000;
  const scope = options.scope ?? "user";
  // The writer file is a service path like the lock it guards, so a link planted at this name is
  // refused here: publishing never follows it and an unknown owner is never cleared here (S1.3).
  assertNoLink(path);
  const owner = ownWriter();
  const deadline = Date.now() + Math.max(0, waitMs);
  for (;;) {
    if (publishExclusiveOwner(path, owner)) break;
    const state = inspectWriterLock(path);
    if (state.kind === "missing") continue;   // released between link and read: try again now
    if (state.kind === "unknown") {
      if (Date.now() >= deadline) {
        throw new LockError(`another install may be running: the ${scope} writer lock at ${path} has an unreadable or unknown owner (${state.reason}); inspect ${path} by hand; it was not removed`);
      }
    } else if (state.liveness === "dead") {
      const pid = state.kind === "legacy" ? state.pid : state.owner.pid;
      const started = state.kind === "legacy" ? "unknown (legacy pid file)" : state.owner.started;
      throw new StaleLockError(`the ${scope} writer lock at ${path} belongs to a dead writer (pid ${pid}, started ${started}); to clear it, then retry, run: ${unlockCommand(lockFile, scope)}`, pid, started);
    } else if (state.liveness === "unknown") {
      if (Date.now() >= deadline) {
        throw new LockError(`another install may be running: cannot confirm whether the ${scope} writer lock at ${path} holder is still alive (pid ${state.kind === "legacy" ? state.pid : state.owner.pid}); inspect ${path} by hand; it was not removed`);
      }
    } else {
      const pid = state.kind === "legacy" ? state.pid : state.owner.pid;
      if (Date.now() >= deadline) throw new LockError(`another install is running in ${scope} scope (pid ${pid}); try again in a moment`);
    }
    await new Promise((r) => setTimeout(r, Math.max(1, Math.min(25, deadline - Date.now()))));
  }
  try {
    return await body();
  } finally {
    const current = readOwnerRaw(path);
    if (current.kind === "ok") {
      const parsed = parseOwnerText(current.text);
      // Remove only our own complete owner: a successor has its own token and is never touched (D-105).
      if (parsed?.kind === "v2" && parsed.owner.token === owner.token) unlinkSync(path);
    }
  }
}

/** Remove the break file only when it still carries this unlock run's token. */
function removeOwnBreak(breakPath: string, own: WriterOwner): void {
  const raw = readOwnerRaw(breakPath);
  if (raw.kind !== "ok") return;
  const parsed = parseOwnerText(raw.text);
  if (parsed?.kind === "v2" && parsed.owner.token === own.token) {
    try { unlinkSync(breakPath); } catch { /* crash leaves it for manual inspection */ }
  }
}

/**
 * Explicit manual unlock (D4): take the `${WRITER}.unlock` break, then clear only a fully parsed and
 * confirmed-dead owner. The dead file is renamed to a private quarantine before verification and
 * deletion, so a paused unlocker can never remove a successor published at the writer path.
 */
export interface UnlockOptions {
  scope?: Scope;
  /** Test seam: runs right after the dead owner is renamed to quarantine and before it is deleted. */
  hooks?: { afterQuarantine?: (quarantine: string) => void };
}

export function unlockWriterLock(lockFile: string, options: UnlockOptions = {}): { cleared: boolean } {
  const absLock = resolve(lockFile);
  const path = WRITER(absLock);
  const breakPath = unlockBreakPath(absLock);
  const scope = options.scope ?? "user";
  const own = ownWriter();
  let heldBreak = false;
  try {
    heldBreak = publishExclusiveOwner(breakPath, own);
  } catch (error) {
    throw new UnlockError(`cannot create the unlock break at ${breakPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!heldBreak) {
    throw new UnlockError(`another unlock is already in progress for ${scope} scope; if no unlock is running, inspect and remove ${breakPath} by hand, then retry`);
  }
  try {
    const state = inspectWriterLock(path);
    if (state.kind === "missing") return { cleared: false };
    if (state.kind === "unknown") {
      throw new UnlockError(`refused to unlock ${scope} scope: the writer lock at ${path} has an unreadable or unknown owner (${state.reason}); it was left intact; inspect it by hand, then retry`);
    }
    const pid = state.kind === "legacy" ? state.pid : state.owner.pid;
    if (state.liveness === "live") {
      throw new UnlockError(`refused to unlock ${scope} scope: the writer lock at ${path} holder pid ${pid} is still running; it was left intact`);
    }
    if (state.liveness === "unknown") {
      throw new UnlockError(`refused to unlock ${scope} scope: cannot confirm whether the writer lock at ${path} holder pid ${pid} is dead; it was left intact; inspect it by hand`);
    }
    const quarantine = join(dirname(path), `.installagents-tmp-${randomUUID()}`);
    try {
      renameSync(path, quarantine);
    } catch (error) {
      throw new UnlockError(`refused to unlock ${scope} scope: cannot move the dead writer lock at ${path} to quarantine (${(error as NodeJS.ErrnoException).code ?? String(error)}); the owner was left as it was`);
    }
    options.hooks?.afterQuarantine?.(quarantine);
    const moved = readOwnerRaw(quarantine);
    let verified = false;
    if (moved.kind === "ok" && moved.rawDigest === state.rawDigest) {
      if (state.kind === "legacy") verified = true;
      else {
        const parsed = parseOwnerText(moved.text);
        verified = parsed?.kind === "v2" && parsed.owner.token === state.owner.token;
      }
    }
    if (!verified) {
      throw new UnlockError(`the writer lock changed while unlocking; the quarantined file is at ${quarantine}; inspect it by hand`);
    }
    try {
      unlinkSync(quarantine);
    } catch (error) {
      throw new UnlockError(`could not delete the quarantined dead writer lock at ${quarantine}: ${(error as NodeJS.ErrnoException).code ?? String(error)}; the writer path is clear`);
    }
    return { cleared: true };
  } finally {
    removeOwnBreak(breakPath, own);
  }
}
