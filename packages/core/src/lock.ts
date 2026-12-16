import { readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { assertNoLink, privateDir, privateFile, writeAtomic } from "./store.js";
import type { Scope } from "./adapter.js";

export interface LockEntry {
  name: string; kind: "skill" | "mcp_server" | "plugin"; source: string; ref: string;
  commit?: string; digest: string; tree?: string; license?: string;
  licenseSource: "declared" | "unknown"; targets: string[]; renderVersion: number;
}
/** Project lock: 11 fields per entry, NO dates — dates live in user state (design/r-sources.md §4.2). */
export interface Lockfile { version: 1; entries: LockEntry[] }

export class LockError extends Error {}

/** One path segment: what a destination may be named. A leading `-` is refused, so argv is safe too. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function assertArtifactName(name: string, where: string): void {
  if (name === "." || name === ".." || !SEGMENT.test(name)) {
    throw new LockError(`${where} refuses the artifact name ${JSON.stringify(name)}: one path segment, no separator`);
  }
}

/** A destination is a direct child of its harness root, whatever the name says. */
export function assertDirectChild(base: string, dest: string): void {
  if (dirname(resolve(dest)) !== resolve(base)) throw new LockError(`refused: ${dest} is not a direct child of ${base}`);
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
  const lock = raw as Partial<Lockfile>;
  if (lock?.version !== 1 || !Array.isArray(lock.entries)) throw new LockError(`cannot read the lock at ${path}: version 1 with an entries array is required`);
  const bad = (why: string): LockError => new LockError(`cannot read the lock at ${path}: ${why}`);
  for (const entry of lock.entries) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad("an entry must be an object");
    if (typeof entry.name !== "string" || typeof entry.digest !== "string" || entry.digest.length === 0 || !Array.isArray(entry.targets)) {
      throw bad("an entry is missing name, digest or targets");
    }
    if (entry.kind !== "skill" && entry.kind !== "mcp_server" && entry.kind !== "plugin") throw bad("an entry kind must be skill, mcp_server or plugin");
    if (typeof entry.source !== "string" || typeof entry.ref !== "string") throw bad("an entry is missing source or ref");
    if (entry.license !== undefined && typeof entry.license !== "string") throw bad("an entry license must be a string");
    if (entry.licenseSource !== undefined && entry.licenseSource !== "declared" && entry.licenseSource !== "unknown") throw bad("an entry licenseSource must be declared or unknown");
    if (entry.renderVersion !== undefined && typeof entry.renderVersion !== "number") throw bad("an entry renderVersion must be a number");
    if (entry.commit !== undefined && typeof entry.commit !== "string") throw bad("an entry commit must be a string");
    if (entry.tree !== undefined && typeof entry.tree !== "string") throw bad("an entry tree must be a string");
    if (!entry.targets.every((t) => typeof t === "string" && t.length > 0)) throw bad("an entry targets must be an array of strings");
    assertArtifactName(entry.name, "lock");
    entry.targets = [...new Set(entry.targets)];  // D-146: a hand-edited duplicate never propagates
  }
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
    if (isDateKey(key)) throw new Error(`lock carries a date field: ${key}`);
    if (isDateValue(value)) throw new Error(`lock carries a date field at ${key}: ${JSON.stringify(value)}`);
  }
  lock.entries.forEach((e, i) => {
    for (const [key, value] of Object.entries(e)) {
      if (isDateKey(key)) throw new Error(`lock entry ${e.name} carries a date field`);
      if (isDateValue(value)) throw new Error(`lock entry ${e.name} carries a date field at entries[${i}].${key}: ${JSON.stringify(value)}`);
    }
  });
}

/**
 * One writer at a time per scope, per state root. It lived in the CLI, so an MCP server that held one
 * was invisible to a CLI writer on the same root — the lock guards a file, not a process tree, and the
 * file is the state root's. Moved here unchanged; `docs/agents/plans/2026-12-06-03-architecture.md:37`.
 */
export const WRITER = (lockFile: string): string => `${lockFile}.writer`;

/**
 * Whether the pid written into a writer file is a live process. The pid is the only field that says
 * who holds the file — the mtime is set once at creation and never moves, so a slow holder's file
 * ages exactly like a killed writer's. Content that names no pid answers no, and the caller's
 * ageing rule decides that case on its own, as it always has.
 */
export function holderAlive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(path, "utf8").trim());
  } catch {
    return false; // released between the attempt and the read: the caller retries the take
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM reads backwards: the pid exists under another user, so the holder is alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One writer at a time per scope. Two installs that both plan against the same lock and both merge
 * into it is how a destination outlives the entry that made it the hub's, so the whole read-plan-
 * write half runs behind this file. A lock left by a killed writer is stale after 30s — and its
 * pid is gone, which is what keeps a live holder that has run that long from being evicted.
 */
export async function withWriterLock<T>(lockFile: string, body: () => Promise<T>): Promise<T> {
  const path = WRITER(lockFile);
  // The writer file is a service path like the lock it guards, so a link planted at this name is
  // refused here: `wx` answers EEXIST on it while `stat` follows the link and answers ENOENT (S1.3).
  assertNoLink(path);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      privateDir(dirname(path));   // the state root is born 0700 here, before any writer reaches it
      writeFileSync(path, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // A holder that released the file between the attempt and the read leaves no mtime to age, and
      // a file that cannot be removed leaves the same one behind: every path below the `wx` attempt
      // reaches the deadline, or the loop spins without one.
      const held = statSync(path, { throwIfNoEntry: false })?.mtimeMs;
      if (held !== undefined && Date.now() - held > 30_000 && !holderAlive(path)) rmSync(path, { force: true }); // a killed writer's file
      if (Date.now() > deadline) throw new LockError("another install is running; try again in a moment");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await body();
  } finally {
    // Remove only our own file: stale eviction may have replaced it with a successor's (D-105).
    // ponytail: read-then-rm window remains, shrunk from the whole body to microseconds; switch to an fd lock if real races appear.
    let mine = false;
    try { mine = readFileSync(path, "utf8").trim() === String(process.pid); } catch { mine = false; }
    if (mine) rmSync(path, { force: true });
  }
}
