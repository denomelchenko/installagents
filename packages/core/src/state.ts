import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * The dated user state: the durable record of what the hub put on disk.
 *
 * The plan's Task 6 fixes the split — `Lockfile` carries 11 fields and **no dates**, because
 * "дати живуть у стані користувача" — and names `ownership(target): "hub" | "foreign"` as the
 * answer the task must give. `Journal` cannot give that answer across invocations: its transactions
 * live in a `Map` built per call, so a later process sees nothing. This module is the durable half.
 *
 * The plan writes `ownership(target: InstallTarget)`; an `InstallTarget` names a harness root, not
 * an artifact, so the durable key here is the destination the adapter actually wrote —
 * `join(target.base, name)` — and `ownership` reads that key out of the state that was persisted.
 *
 * The date lives in `StateRecord.at` and nowhere else. `lock.ts` keeps `assertNoDates` throwing on
 * any `*At` field, and `state.test.ts` measures both halves of that separation.
 */
export type Ownership = "hub" | "foreign";
export type RecordState = "intent" | "committed";

export interface StateRecord {
  /** The destination the hub wrote: `join(target.base, name)`. */
  target: string;
  /** The digest of the bytes it wrote there. */
  digest: string;
  /** `intent` says a write started; only `committed` grants ownership. */
  state: RecordState;
  /** ISO 8601 — the only date this repository stores. */
  at: string;
}

export interface UserState { version: 1; records: StateRecord[] }

export function readState(path: string): UserState | null {
  return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as UserState) : null;
}

export function writeState(path: string, state: UserState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** Drop the record for a destination: the hub removed what it put there. */
export function forgetTarget(path: string, target: string): void {
  const state = readState(path);
  if (!state) return;
  writeState(path, { version: 1, records: state.records.filter((r) => r.target !== target) });
}

/** Record that a write started. Ownership stays `foreign` until a matching commit. */
export function recordIntent(path: string, target: string, digest: string, at: string = new Date().toISOString()): UserState {
  const state = readState(path) ?? { version: 1, records: [] };
  const next: UserState = {
    version: 1,
    records: [...state.records.filter((r) => r.target !== target), { target, digest, state: "intent", at }],
  };
  writeState(path, next);
  return next;
}

/**
 * Commit the intent for `target`, and only when the bytes on disk hash to the digest that intent
 * recorded. A mismatch leaves the intent uncommitted — changed bytes are not ours to claim — which
 * is the durable twin of `Journal.commit`'s digest check. Returns whether ownership was granted.
 */
export function commitIntent(path: string, target: string, appliedDigest: string, at: string = new Date().toISOString()): boolean {
  const state = readState(path);
  const record = state?.records.find((r) => r.target === target);
  if (!state || !record || record.state !== "intent" || record.digest !== appliedDigest) return false;
  record.state = "committed";
  record.at = at;
  writeState(path, state);
  return true;
}

/**
 * What the hub has committed for this destination. The answer is read off persisted bytes, so the
 * process that asks second reaches the answer the first one wrote.
 */
export function ownership(state: UserState | null, target: string): Ownership {
  return state?.records.some((r) => r.target === target && r.state === "committed") ? "hub" : "foreign";
}
