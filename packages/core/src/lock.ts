import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { writeAtomic } from "./store.js";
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
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new LockError(`cannot read the lock at ${path}: it is not valid JSON`);
  }
  const lock = raw as Partial<Lockfile>;
  if (lock?.version !== 1 || !Array.isArray(lock.entries)) throw new LockError(`cannot read the lock at ${path}: version 1 with an entries array is required`);
  for (const entry of lock.entries) {
    if (typeof entry.name !== "string" || typeof entry.digest !== "string" || !Array.isArray(entry.targets)) {
      throw new LockError(`cannot read the lock at ${path}: an entry is missing name, digest or targets`);
    }
    assertArtifactName(entry.name, "lock");
    // A digest becomes a store path on every replay, so its format is validated here, where the
    // lock is read, and not where the path happens to land (0.2). A `tree` names a git object
    // when present, so it answers to hex of either digest length.
    if (!/^[0-9a-f]{64}$/.test(entry.digest)) {
      throw new LockError(`cannot read the lock at ${path}: the digest of ${entry.name} is not a sha256 digest`);
    }
    if (entry.tree !== undefined && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(entry.tree)) {
      throw new LockError(`cannot read the lock at ${path}: the tree of ${entry.name} is not a hex object id`);
    }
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
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });   // writeAtomic does not create the parent; the state root is born private (0.1)
  writeAtomic(path, `${JSON.stringify(lock, null, 2)}\n`);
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
