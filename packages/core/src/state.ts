import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Scope } from "./adapter.js";
import { assertNoLink, privateDir, privateFile, writeAtomic } from "./store.js";
import { isInstant } from "./lock.js";
import { canonical, readGrant, type Grant } from "./grant.js";
import { dirname } from "node:path";

/**
 * The dated user state: the durable record of what the hub put on disk.
 *
 * The plan's Task 6 fixes the split — `Lockfile` carries 11 fields and **no dates**, because
 * "дати живуть у стані користувача" — and names `ownership(target): "hub" | "foreign"` as the
 * answer the task must give. A transaction map built per invocation cannot give that answer: it
 * sees nothing a later process recorded. This module is the durable half.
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

/**
 * The record says why it cannot be read, once, for every surface. An absent file is "nothing
 * recorded"; a damaged one is a different fact and is never reported as empty.
 */
export class RecordError extends Error {}

export function readJsonFile<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    if (cause === "ENOENT") return null;
    throw new RecordError(`cannot read the record at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
}

/**
 * The record, or a sentence naming the field that is not one. Every field is read downstream without a
 * second look, so a version this build does not know, a `records` that is not an array, or a record
 * whose destination is a number used to reach a public verb as a `TypeError` and exit 1 (S1.9).
 */
export function readState(path: string): UserState | null {
  const raw = readJsonFile<unknown>(path);
  // `null` answers both "no file" and "a file whose document is `null`": only the absent one is
  // "nothing recorded", so a document without a version is answered below rather than skipped.
  if (raw === null && !existsSync(path)) return null;
  const bad = (why: string): RecordError => new RecordError(`cannot read the record at ${path}: ${why}`);
  const state = raw as Partial<UserState>;
  if (state?.version !== 1) throw bad("version 1 is required");
  const records = state.records;
  if (!Array.isArray(records)) throw bad("records must be an array");
  records.forEach((r, i) => {
    if (!r || typeof r !== "object") throw bad(`records[${i}] must be an object`);
    if (typeof r.target !== "string" || r.target.length === 0) throw bad(`records[${i}].target must be a non-empty path`);
    if (typeof r.digest !== "string") throw bad(`records[${i}].digest must be a string`);
    if (r.state !== "intent" && r.state !== "committed") throw bad(`records[${i}].state must be intent or committed`);
    if (!isInstant(r.at)) throw bad(`records[${i}].at must be an ISO 8601 instant`);
  });
  return state as UserState;
}

export function writeState(path: string, state: UserState): void {
  assertNoLink(path);
  privateDir(dirname(path));
  writeAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
  privateFile(path);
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
 * recorded. A mismatch leaves the intent uncommitted — changed bytes are not ours to claim — the
 * durable form of the digest check a commit applies. Returns whether ownership was granted.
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

/** Who ran a write: the journal records it, and a use case has nothing else to fill it from (§1). */
export type SurfaceName = "cli" | "mcp";

/**
 * Where one scope's state lives. These three lived in the CLI, so a use case outside it could not
 * name the file it was reading; `A3.1` needs them beside the readers that open them.
 */
export type Surface = { home: string; projectRoot: string; by?: SurfaceName };

export function stateRoot(surface: Surface, scope: Scope): string {
  return scope === "user" ? join(surface.home, ".installagents") : join(surface.projectRoot, ".installagents");
}

export function lockPath(surface: Surface, scope: Scope): string {
  return join(stateRoot(surface, scope), "lock.json");
}

export function statePath(surface: Surface, scope: Scope): string {
  return join(stateRoot(surface, scope), "state.json");
}

/**
 * A project grant is the user root's record, not the project's: a permission sitting inside the
 * project would be a permission the project grants itself, so a clone would arrive carrying it
 * (S1.1). One file per canonical project path, so a symlinked checkout and a `..` path are one grant.
 */
export function grantPath(surface: Surface, scope: Scope): string {
  if (scope === "user") return join(stateRoot(surface, "user"), "grant.json");
  const key = createHash("sha256").update(canonical(surface.projectRoot)).digest("hex").slice(0, 12);
  return join(stateRoot(surface, "user"), "projects", `${key}.json`);
}

/** The grant that authorises a write in this scope; a project grant must name this project. */
export function readScopeGrant(surface: Surface, scope: Scope): Grant | null {
  return readGrant(grantPath(surface, scope), scope === "project" ? canonical(surface.projectRoot) : null);
}
