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
export function assertNoDates(lock: Lockfile): void {
  for (const e of lock.entries)
    if (Object.keys(e).some((k) => k.endsWith("At"))) throw new Error(`lock entry ${e.name} carries a date field`);
}
