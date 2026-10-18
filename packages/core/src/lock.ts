import { readFileSync, writeFileSync, existsSync } from "node:fs";

export interface LockEntry {
  name: string; kind: "skill" | "mcp_server" | "plugin"; source: string; ref: string;
  commit?: string; digest: string; tree?: string; license?: string;
  licenseSource: "declared" | "unknown"; targets: string[]; renderVersion: number;
}
/** Project lock: 11 fields per entry, NO dates — dates live in user state (design/r-sources.md §4.2). */
export interface Lockfile { version: 1; entries: LockEntry[] }

export function readLock(path: string): Lockfile | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Lockfile) : null;
}
export function writeLock(path: string, lock: Lockfile): void {
  writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`);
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
 * The lock records intent, never time: dates live in user state (`design/r-sources.md` §4.2). The rule
 * is about the lock, not only about its entries — a date parked at the top level is the same defect one
 * layer up, and it was accepted silently before this.
 */
export function assertNoDates(lock: Lockfile): void {
  for (const key of Object.keys(lock))
    if (isDateKey(key)) throw new Error(`lock carries a date field: ${key}`);
  for (const e of lock.entries)
    if (Object.keys(e).some(isDateKey)) throw new Error(`lock entry ${e.name} carries a date field`);
}
