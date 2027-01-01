import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { accessSync, constants as accessConstants, chmodSync, closeSync, constants as fsConstants, existsSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Adapter, Scope } from "./adapter.js";
import { assertNoLink, privateDir, privateFile, writeAtomic } from "./store.js";
import { stable } from "./manifest.js";
import { isConfigOrigin, readConfigEntries, type ConfigOrigin } from "./config.js";
import { ADAPTER_ID, assertUniqueCaseInsensitive, isArtifactName, isInstant, validateLock, type Lockfile } from "./lock.js";
import { canonical } from "./approval.js";
import { basename, dirname } from "node:path";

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
  /** Legacy records may name their kind; only a skill directory is ever recorded here (D1). */
  kind?: "skill";
  /** D-241: where the destination really was when written. User-private state only, never the lock. */
  real?: string;
}

/** One claim-managed mcp_server config entry (project scope, and every server write on a shared root). */
export interface ServerClaim {
  kind: "mcp_server";
  name: string;
  artifactDigest: string;
  adapterId: string;
  siteFile: string;
  expectedFragmentDigest: string;
  state: "committed";
  at: string;
}

export interface StateAuth { version: 1; alg: "hmac-sha256"; scope: "user" | "project"; projectRoot?: string; keyId: string; mac: string }

export interface PendingJournalEvent { event: Record<string, unknown>; tx: string }

export interface PendingEntry {
  artifact: { name: string; kind: "skill" | "mcp_server" };
  adapterId: string;
  target: string;
  targetKind: "skill" | "config";
  before: { kind: "absent" } | { kind: "dir" | "file" | "symlink"; digest: string | null; mode?: number; linkTarget?: string };
  after: { kind: "absent" } | { kind: "dir" | "file"; digest: string; mode?: number };
  stageSlot: string | null;
  backupSlot: string | null;
  restoreSlot: string | null;
  trashSlot: string | null;
}

export interface StatePending {
  version: 1;
  id: string;
  verb: string;
  at: string;
  artifact: { name: string; kind: "skill" | "mcp_server" };
  lockBefore: Lockfile | null;
  lockAfter: Lockfile;
  recordsAfter: StateRecord[];
  claimsAfter: ServerClaim[];
  parentDirs: PendingParentDir[];
  committedAt?: string;
  journalEvent?: PendingJournalEvent;
  entries: PendingEntry[];
}

/** `configOrigins` is keyed by canonical config path: what a removal restores there. */
export interface UserState { version: 1; records: StateRecord[]; serverClaims?: ServerClaim[]; configOrigins?: Record<string, ConfigOrigin>; pending?: StatePending; auth?: StateAuth }

const DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const TX_SLOT = /^\.installagents-tx-[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-[sbrt][0-9]{1,3}$/i;
export function isTxSlotName(name: string): boolean { return TX_SLOT.test(name); }

export class AuthKeyUnavailableError extends Error {}
export class InvalidAuthKeyError extends Error {}
export class UntrustedProjectStateError extends Error {}
export class UntrustedPendingError extends Error {}
export class SharedRootClaimConflictError extends Error {}

/** A normalized absolute path: no NUL, no dot segments, no duplicate or trailing separators. */
export function isNormalizedAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 1 && value.startsWith("/") && !value.includes("\0") && resolve(value) === value;
}

/** One pending transaction entry destination, reduced to the fields the trust predicate needs. */
export interface PendingDestination {
  artifact: { name: string; kind: "skill" | "mcp_server" };
  adapterId: string;
  target: string;
}

export interface TrustedDestinationContext {
  adapters: readonly Adapter[];
  surface: Surface;
  scope: Scope;
  lockBefore?: Lockfile | null;
  lockAfter?: Lockfile | null;
}

/** A skill target is trusted only as the exact child of the current adapter root in this scope. */
export function trustedSkillDestination(adapterList: readonly Adapter[], surface: Surface, scope: Scope, name: string, adapterId: string, target: string): boolean {
  if (!isArtifactName(name) || !isNormalizedAbsolutePath(target)) return false;
  const adapter = adapterList.find((a) => a.id === adapterId);
  if (!adapter) return false;
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  return adapter.targets(scope, opts).some((t) => canonicalDestination(target) === canonicalDestination(resolve(join(resolve(t.base), name))));
}

/** A config target is trusted only as the exact site file this adapter owns in this scope and lock. */
export function trustedConfigDestination(
  adapterList: readonly Adapter[], surface: Surface, scope: Scope, name: string, adapterId: string, target: string,
  lockBefore?: Lockfile | null, lockAfter?: Lockfile | null,
): boolean {
  if (!isArtifactName(name) || !isNormalizedAbsolutePath(target)) return false;
  const adapter = adapterList.find((a) => a.id === adapterId);
  const site = adapter?.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot });
  if (!site) return false;
  // Which sibling a pending write used depends on files that may have appeared or gone since (D-382).
  const plain = site.file.replace(/c$/, "");
  const owned = site.format === "jsonc" ? [plain, `${plain}c`] : [site.file];
  if (!owned.some((file) => canonicalDestination(target) === canonicalDestination(file))) return false;
  return [...(lockBefore?.entries ?? []), ...(lockAfter?.entries ?? [])].some((e) => e.kind === "mcp_server" && e.name === name && e.targets.includes(adapterId));
}

/** D8 recovery predicate: the pending entry names a real kind, adapter and exact destination. */
export function trustedDestination(entry: PendingDestination, context: TrustedDestinationContext): boolean {
  if (!entry || !entry.artifact || !isArtifactName(entry.artifact.name) || !isNormalizedAbsolutePath(entry.target)) return false;
  if (entry.artifact.kind === "skill") return trustedSkillDestination(context.adapters, context.surface, context.scope, entry.artifact.name, entry.adapterId, entry.target);
  if (entry.artifact.kind === "mcp_server") return trustedConfigDestination(context.adapters, context.surface, context.scope, entry.artifact.name, entry.adapterId, entry.target, context.lockBefore, context.lockAfter);
  return false;
}

/** Any registered adapter root in this scope owns this skill target path. */
export function isRegisteredSkillTarget(adapterList: readonly Adapter[], surface: Surface, scope: Scope, target: string): boolean {
  if (!isNormalizedAbsolutePath(target)) return false;
  const name = basename(target);
  if (!isArtifactName(name)) return false;
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  return adapterList.some((adapter) => adapter.targets(scope, opts).some((t) => canonicalDestination(target) === canonicalDestination(resolve(join(resolve(t.base), name)))));
}

export interface PendingParentDir { path: string; created: boolean }

export interface ParentDirsContext { surface: Surface; scope: Scope; targets: readonly string[] }

/** D7: missing ancestors for trusted targets, shallow to deep, deduped, lexically inside the scope root. */
export function validateParentDirs(value: unknown, context: ParentDirsContext): PendingParentDir[] {
  if (!Array.isArray(value)) throw new RecordError("parentDirs must be an array");
  if (!context.targets.length || context.targets.some((t) => !isNormalizedAbsolutePath(t))) throw new RecordError("parentDirs need normalized absolute target paths");
  const roots = context.scope === "user" ? [...new Set([resolve(context.surface.home), canonicalPath(context.surface.home)])] : [...new Set([resolve(context.surface.projectRoot), canonicalPath(context.surface.projectRoot)])];
  const root = roots[0];
  const parents = context.targets.map((t) => dirname(t));
  const seen = new Set<string>();
  let lastDepth = 0;
  const valid: PendingParentDir[] = [];
  value.forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new RecordError(`parentDirs[${i}] must be an object`);
    const keys = Object.keys(item);
    if (!keys.every((k) => k === "path" || k === "created") || !Object.hasOwn(item, "path") || !Object.hasOwn(item, "created")) throw new RecordError(`parentDirs[${i}] must hold only path and created`);
    const { path, created } = item as { path: unknown; created: unknown };
    if (typeof created !== "boolean") throw new RecordError(`parentDirs[${i}].created must be a boolean`);
    if (!isNormalizedAbsolutePath(path)) throw new RecordError(`parentDirs[${i}].path must be a normalized absolute path`);
    const matchedRoot = roots.find((r) => path !== r && (r === "/" ? path.startsWith("/") : path.startsWith(`${r}/`)));
    if (matchedRoot === undefined) throw new RecordError(`parentDirs[${i}].path must be inside the ${context.scope} root ${root}`);
    if (!parents.some((parent) => parent === path || parent.startsWith(`${path}/`))) throw new RecordError(`parentDirs[${i}].path must be an ancestor of a trusted target parent`);
    if (seen.has(path)) throw new RecordError(`parentDirs[${i}].path repeats ${path}`);
    seen.add(path);
    const depth = path.slice(matchedRoot === "/" ? 0 : matchedRoot.length).split("/").filter(Boolean).length;
    if (depth < lastDepth) throw new RecordError("parentDirs must be ordered shallow to deep");
    lastDepth = depth;
    valid.push({ path, created });
  });
  return valid;
}

/** Only authenticated created:true dirs may be considered for rmdir, deepest first. */
export function parentDirsToRemove(parentDirs: readonly PendingParentDir[]): string[] {
  return parentDirs.filter((d) => d.created === true).map((d) => d.path).sort((a, b) => b.split("/").length - a.split("/").length);
}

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
  if (!state || typeof state !== "object" || Array.isArray(state) || state.version !== 1) throw bad("version 1 is required");
  validateRecords(state.records, bad);
  if (Object.hasOwn(state, "serverClaims") && state.serverClaims !== undefined) validateClaims(state.serverClaims, bad);
  if (Object.hasOwn(state, "pending") && state.pending !== undefined) validatePending(state.pending, bad);
  if (state.configOrigins !== undefined && (!state.configOrigins || typeof state.configOrigins !== "object" || Array.isArray(state.configOrigins)
    || !Object.entries(state.configOrigins).every(([file, origin]) => isNormalizedAbsolutePath(file) && isConfigOrigin(origin)))) {
    throw bad("configOrigins must map absolute paths to whitespace-only origins");
  }
  return state as UserState;
}

function validateRecords(records: unknown, bad: (why: string) => Error): void {
  if (!Array.isArray(records)) throw bad("records must be an array");
  records.forEach((r, i) => {
    if (!r || typeof r !== "object" || Array.isArray(r)) throw bad(`records[${i}] must be an object`);
    if (!isNormalizedAbsolutePath(r.target)) throw bad(`records[${i}].target must be a normalized absolute path`);
    if (typeof r.digest !== "string" || !DIGEST.test(r.digest)) throw bad(`records[${i}].digest must be 64 lowercase hex`);
    if (r.state !== "intent" && r.state !== "committed") throw bad(`records[${i}].state must be intent or committed`);
    if (!isInstant(r.at)) throw bad(`records[${i}].at must be an ISO 8601 instant`);
    if (Object.hasOwn(r, "kind") && r.kind !== "skill") throw bad(`records[${i}].kind must be skill`);
    if (Object.hasOwn(r, "real") && !isNormalizedAbsolutePath(r.real)) throw bad(`records[${i}].real must be a normalized absolute path`);
  });
}

function validateClaims(claims: unknown, bad: (why: string) => Error): void {
  if (!Array.isArray(claims)) throw bad("serverClaims must be an array");
  const seen = new Set<string>();
  claims.forEach((c, i) => {
    if (!c || typeof c !== "object" || Array.isArray(c)) throw bad(`serverClaims[${i}] must be an object`);
    if (c.kind !== "mcp_server") throw bad(`serverClaims[${i}].kind must be mcp_server`);
    if (!isArtifactName(c.name)) throw bad(`serverClaims[${i}].name must be a valid artifact name`);
    if (typeof c.artifactDigest !== "string" || !DIGEST.test(c.artifactDigest)) throw bad(`serverClaims[${i}].artifactDigest must be 64 lowercase hex`);
    if (typeof c.adapterId !== "string" || !ADAPTER_ID.test(c.adapterId)) throw bad(`serverClaims[${i}].adapterId must be an adapter id`);
    if (!isNormalizedAbsolutePath(c.siteFile)) throw bad(`serverClaims[${i}].siteFile must be a normalized absolute path`);
    if (typeof c.expectedFragmentDigest !== "string" || !DIGEST.test(c.expectedFragmentDigest)) throw bad(`serverClaims[${i}].expectedFragmentDigest must be 64 lowercase hex`);
    if (c.state !== "committed") throw bad(`serverClaims[${i}].state must be committed`);
    if (!isInstant(c.at)) throw bad(`serverClaims[${i}].at must be an ISO 8601 instant`);
    const key = JSON.stringify([c.name, c.adapterId, c.siteFile]);
    if (seen.has(key)) throw bad(`serverClaims[${i}] duplicates the claim for ${c.name} in ${c.siteFile}`);
    seen.add(key);
  });
}

function validateMode(mode: unknown, bad: (why: string) => Error, what: string): void {
  if (mode !== undefined && (!Number.isInteger(mode) || (mode as number) < 0 || (mode as number) > 0o777)) throw bad(`${what} mode must be permission bits`);
}

function validatePending(pending: unknown, bad: (why: string) => Error): void {
  if (!pending || typeof pending !== "object" || Array.isArray(pending)) throw bad("pending must be an object");
  const p = pending as Record<string, unknown>;
  if (p.version !== 1) throw bad("pending.version must be 1");
  if (typeof p.id !== "string" || !UUID.test(p.id)) throw bad("pending.id must be a UUID");
  if (p.verb !== "install" && p.verb !== "remove" && p.verb !== "repair" && p.verb !== "update") throw bad("pending.verb must be install, remove, repair or update");
  if (!isInstant(p.at)) throw bad("pending.at must be an ISO 8601 instant");
  const artifact = p.artifact as Record<string, unknown> | null;
  if (!artifact || typeof artifact !== "object" || !isArtifactName(artifact.name) || (artifact.kind !== "skill" && artifact.kind !== "mcp_server")) throw bad("pending.artifact must name a skill or mcp_server");
  try {
    if (p.lockBefore !== null) validateLock(p.lockBefore, "pending.lockBefore", false);
    validateLock(p.lockAfter, "pending.lockAfter", false);
  } catch (error) { throw bad((error as Error).message); }
  validateRecords(p.recordsAfter, bad);
  validateClaims(p.claimsAfter, bad);
  if (!Array.isArray(p.parentDirs)) throw bad("pending.parentDirs must be an array");
  (p.parentDirs as unknown[]).forEach((d, i) => {
    if (!d || typeof d !== "object" || Array.isArray(d) || Object.keys(d).some((k) => k !== "path" && k !== "created") || !isNormalizedAbsolutePath((d as { path?: unknown }).path) || typeof (d as { created?: unknown }).created !== "boolean") throw bad(`pending.parentDirs[${i}] must hold a path and created flag`);
  });
  if (Object.hasOwn(p, "committedAt") && p.committedAt !== undefined && !isInstant(p.committedAt)) throw bad("pending.committedAt must be an ISO 8601 instant");
  if ((Object.hasOwn(p, "committedAt") && p.committedAt !== undefined) !== (Object.hasOwn(p, "journalEvent") && p.journalEvent !== undefined)) throw bad("pending.committedAt and pending.journalEvent must be recorded together");
  if (Object.hasOwn(p, "journalEvent") && p.journalEvent !== undefined) {
    const je = p.journalEvent as { event?: Record<string, unknown>; tx?: unknown };
    if (!je || typeof je !== "object" || typeof je.tx !== "string" || !UUID.test(je.tx) || !je.event || typeof je.event !== "object" || Array.isArray(je.event)) throw bad("pending.journalEvent must carry a journal event and tx UUID");
    if (je.tx !== p.id) throw bad("pending.journalEvent.tx must equal pending.id");
    const e = je.event;
    if (e.v !== 1 || !isInstant(e.at) || typeof e.name !== "string" || (e.scope !== "user" && e.scope !== "project") || (e.by !== "cli" && e.by !== "mcp") || (e.result !== "ok" && e.result !== "refused") || !Array.isArray(e.targets) || e.targets.length > 32 || !e.targets.every((t) => typeof t === "string" && ADAPTER_ID.test(t))) throw bad("pending.journalEvent.event is malformed");
    if (e.tx !== p.id || e.name !== artifact.name || e.verb !== p.verb || e.at !== p.at || e.result !== "ok") throw bad("pending.journalEvent.event does not match the transaction");
    if (e.digest !== undefined && (typeof e.digest !== "string" || !DIGEST.test(e.digest))) throw bad("pending.journalEvent.event.digest is malformed");
    if (e.source !== undefined && (typeof e.source !== "string" || !/^[a-z][a-z0-9-]{0,15}$/.test(e.source))) throw bad("pending.journalEvent.event.source is malformed");
  }
  if (!Array.isArray(p.entries)) throw bad("pending.entries must be an array");
  (p.entries as unknown[]).forEach((entry, i) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw bad(`pending.entries[${i}] must be an object`);
    const e = entry as Record<string, unknown>;
    const a = e.artifact as Record<string, unknown> | null;
    if (!a || typeof a !== "object" || Array.isArray(a) || !isArtifactName(a.name) || (a.kind !== "skill" && a.kind !== "mcp_server")) throw bad(`pending.entries[${i}].artifact must name a skill or mcp_server`);
    if (typeof e.adapterId !== "string" || !ADAPTER_ID.test(e.adapterId)) throw bad(`pending.entries[${i}].adapterId must be an adapter id`);
    if (!isNormalizedAbsolutePath(e.target)) throw bad(`pending.entries[${i}].target must be a normalized absolute path`);
    if (e.targetKind !== "skill" && e.targetKind !== "config") throw bad(`pending.entries[${i}].targetKind must be skill or config`);
    const checkBefore = e.before as Record<string, unknown>;
    if (!checkBefore || typeof checkBefore !== "object" || (checkBefore.kind !== "absent" && checkBefore.kind !== "dir" && checkBefore.kind !== "file" && checkBefore.kind !== "symlink")) throw bad(`pending.entries[${i}].before.kind is invalid`);
    if (checkBefore.kind !== "absent") {
      if (checkBefore.digest !== null && (typeof checkBefore.digest !== "string" || !DIGEST.test(checkBefore.digest))) throw bad(`pending.entries[${i}].before.digest must be null or 64 lowercase hex`);
      validateMode(checkBefore.mode, bad, `pending.entries[${i}].before`);
      if (checkBefore.kind === "symlink" && (typeof checkBefore.linkTarget !== "string" || !checkBefore.linkTarget)) throw bad(`pending.entries[${i}].before.linkTarget is required for a symlink`);
      if (e.targetKind === "config" && (checkBefore.kind !== "file" || typeof checkBefore.digest !== "string" || typeof checkBefore.mode !== "number")) throw bad(`pending.entries[${i}] config before must be a hashed file with mode`);
    }
    const checkAfter = e.after as Record<string, unknown>;
    if (!checkAfter || typeof checkAfter !== "object" || (checkAfter.kind !== "absent" && checkAfter.kind !== "dir" && checkAfter.kind !== "file")) throw bad(`pending.entries[${i}].after.kind is invalid`);
    if (checkAfter.kind !== "absent") {
      if (typeof checkAfter.digest !== "string" || !DIGEST.test(checkAfter.digest)) throw bad(`pending.entries[${i}].after.digest must be 64 lowercase hex`);
      validateMode(checkAfter.mode, bad, `pending.entries[${i}].after`);
    }
    for (const slot of ["stageSlot", "backupSlot", "restoreSlot", "trashSlot"]) {
      if (!Object.hasOwn(e, slot)) throw bad(`pending.entries[${i}].${slot} is required`);
      if (e[slot] !== null && !isNormalizedAbsolutePath(e[slot])) throw bad(`pending.entries[${i}].${slot} must be null or a normalized absolute path`);
    }
  });
}

export function writeState(path: string, state: UserState): void {
  assertUniqueCaseInsensitive(state.records.map((r) => r.target), "state records");
  assertNoLink(path);
  privateDir(dirname(path));
  writeAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
  privateFile(path);
}

/** Drop the record for a destination: the hub removed what it put there. */
export function forgetTarget(path: string, target: string): void {
  const state = readState(path);
  if (!state) return;
  writeState(path, { ...state, version: 1, records: state.records.filter((r) => r.target !== target) });
}

/** Record that a write started. Ownership stays `foreign` until a matching commit. */
export function recordIntent(path: string, target: string, digest: string, at: string = new Date().toISOString()): UserState {
  const state = readState(path) ?? { version: 1, records: [] };
  const next: UserState = {
    ...state,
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
export type Surface = {
  home: string; projectRoot: string; by?: SurfaceName;
  /** The process environment, handed in by `bin.ts`; core never reads `process.env` for it. */
  env?: Readonly<Record<string, string | undefined>>;
};

export type AuthScope = "user" | "project";

export interface AuthIdentity {
  /** The requested scope. */
  requested: Scope;
  /** The key and state-document scope: a shared root is always user-private. */
  authScope: AuthScope;
  shared: boolean;
  userRoot: string;
  stateRoot: string;
  keyPath: string;
  projectRoot?: string;
}

function tryRealpath(path: string): string | null {
  // native: the spelling on disk, so NFC, NFD and case variants of one directory compare equal.
  try { return realpathSync.native(path); } catch { return null; }
}

/** Resolve the nearest existing ancestor, then reattach a missing suffix: one spelling for an existing or future path. */
export function canonicalPath(path: string): string {
  const abs = resolve(path);
  const tail: string[] = [];
  let at = abs;
  while (true) {
    const real = tryRealpath(at);
    if (real !== null) return join(real, ...tail.reverse());
    const parent = dirname(at);
    if (parent === at) return abs;
    tail.push(basename(at));
    at = parent;
  }
}

/** For readers: a claim names the config's own path, whether or not that path was linked afterwards. */
export function claimedAt(siteFile: string, file: string): boolean {
  return siteFile === canonicalPath(file) || siteFile === join(canonicalPath(dirname(file)), basename(file));
}

/**
 * Which of two sibling config files is the hub's: where a claimed entry is, else the path a claim names.
 * Read without authentication on purpose: it only chooses between two files of one scope, and every write still verifies the state.
 */
export function claimedSibling(surface: Surface, scope: Scope, adapterId: string, files: readonly string[], key: string): string | null {
  try {
    const identity = resolveAuthIdentity(surface, scope);
    if (identity.authScope === "project" && projectStateLink(surface)) return null;
    const claims = (readState(join(identity.stateRoot, "state.json"))?.serverClaims ?? []).filter((c) => c.adapterId === adapterId);
    const at = (file: string): ServerClaim[] => claims.filter((c) => claimedAt(respelled(c.siteFile), file));
    const here = files.flatMap(at);
    const holds = (file: string, of: readonly ServerClaim[]): boolean => {
      try {
        const entries = readConfigEntries({ file, format: "jsonc", key }, true);
        return of.some((c) => Object.hasOwn(entries, c.name));
      } catch { return false; }
    };
    // A person may rename one file into the other, so the entry itself outranks the recorded path (D-382).
    return files.find((f) => holds(f, at(f))) ?? files.find((f) => holds(f, here)) ?? files.find((f) => at(f).length > 0) ?? null;
  } catch { return null; }
}

/**
 * A path an older build stored in another case or Unicode form, spelled as the disk has it (D-383).
 * A link now standing in its directory chain means the tree changed since the write, so it is left as recorded.
 */
function respelled(stored: string): string {
  for (let at = dirname(stored); at !== dirname(at); at = dirname(at)) {
    try { if (lstatSync(at).isSymbolicLink()) return stored; } catch { /* a missing part has no spelling to take */ }
  }
  return canonicalDestination(stored);
}

function withDiskSpelling(state: UserState): UserState {
  const claims = state.serverClaims;
  const key = (c: ServerClaim, siteFile: string): string => JSON.stringify([c.name, c.adapterId, siteFile]);
  // Two claims respelled into one would make the state invalid on the next write, so the later one keeps its spelling.
  const taken = new Set((claims ?? []).filter((c) => respelled(c.siteFile) === c.siteFile).map((c) => key(c, c.siteFile)));
  const origins = state.configOrigins && { ...state.configOrigins };
  for (const file of Object.keys(origins ?? {})) {
    const now = respelled(file);
    if (now === file || Object.hasOwn(origins!, now)) continue;
    origins![now] = origins![file]!;
    delete origins![file];
  }
  return {
    ...state,
    records: state.records.map((r) => r.real === undefined ? r : { ...r, real: respelled(r.real) }),
    ...(claims ? { serverClaims: claims.map((c) => {
      const siteFile = respelled(c.siteFile);
      if (siteFile === c.siteFile || taken.has(key(c, siteFile))) return c;
      taken.add(key(c, siteFile));
      return { ...c, siteFile };
    }) } : {}),
    ...(origins ? { configOrigins: origins } : {}),
  };
}

/** A destination keeps its exact leaf name; only its containing directory follows symlinks. */
function canonicalDestination(path: string): string {
  return join(canonicalPath(dirname(path)), basename(path));
}

/** Canonical state directory, following a dangling directory symlink (project .installagents -> absent user root). */
function canonicalStateRoot(path: string): string {
  const real = tryRealpath(path);
  if (real !== null) return real;
  try {
    if (lstatSync(path).isSymbolicLink()) return canonicalPath(resolve(dirname(path), readlinkSync(path)));
  } catch { /* not a link or vanished: fall back to the lexical canonical path */ }
  return canonicalPath(path);
}

export function resolveAuthIdentity(surface: Surface, scope: Scope): AuthIdentity {
  const lexicalUserRoot = resolve(join(surface.home, ".installagents"));
  const canonicalUserRoot = canonicalStateRoot(lexicalUserRoot);
  const projectRoot = canonicalPath(surface.projectRoot);
  const projectStateRoot = canonicalStateRoot(join(projectRoot, ".installagents"));
  const canonicalHome = canonicalPath(surface.home);
  const userKeyPath = join(canonicalUserRoot, "keys", "user.key");
  let shared = projectRoot === canonicalHome || projectStateRoot === canonicalUserRoot;
  try {
    const a = statSync(projectStateRoot);
    const b = statSync(lexicalUserRoot);
    if (a.dev === b.dev && a.ino === b.ino) shared = true;
  } catch { /* not both created yet */ }
  // Ordinary user-private paths stay lexical so callers keep the path they named; a shared root canonicalizes.
  if (scope === "user") {
    if (shared) return { requested: scope, authScope: "user", shared: true, userRoot: canonicalUserRoot, stateRoot: canonicalUserRoot, keyPath: userKeyPath, projectRoot };
    return { requested: scope, authScope: "user", shared: false, userRoot: lexicalUserRoot, stateRoot: lexicalUserRoot, keyPath: userKeyPath };
  }
  if (shared) return { requested: scope, authScope: "user", shared: true, userRoot: canonicalUserRoot, stateRoot: canonicalUserRoot, keyPath: userKeyPath, projectRoot };
  const hash = createHash("sha256").update(projectRoot).digest("hex");
  return { requested: scope, authScope: "project", shared: false, userRoot: canonicalUserRoot, stateRoot: join(projectRoot, ".installagents"), keyPath: join(canonicalUserRoot, "keys", `project-${hash}.key`), projectRoot };
}

/**
 * The project state directory, or a file in it, that is a symbolic link; null when the project
 * state is the shared user root (a link to ~/.installagents) or nothing in the chain is a link.
 */
export function projectStateLink(surface: Surface): string | null {
  const root = join(canonicalPath(surface.projectRoot), ".installagents");
  let found: string | null = null;
  const candidates = [
    root, join(root, "lock.json"), join(root, "state.json"), join(root, "journal.jsonl"), join(root, "store"),
    join(root, "store", "blobs"), join(root, "store", "trees"), join(root, "store", "meta"),
  ];
  // Rotated generations are journal.N.jsonl up to journal.ts MAX_GENERATIONS.
  for (let generation = 1; generation <= 7; generation++) {
    candidates.push(join(root, `journal.${generation}.jsonl`));
  }
  for (const candidate of candidates) {
    let info;
    try { info = lstatSync(candidate, { throwIfNoEntry: false }); } catch { info = undefined; }
    if (info?.isSymbolicLink()) { found = candidate; break; }
  }
  if (found === null) return null;
  const identity = resolveAuthIdentity(surface, "project");
  if (identity.shared) return null;
  return found;
}

function keyErrorPath(identity: AuthIdentity): string { return identity.keyPath; }

function readAuthKeyFile(identity: AuthIdentity): Buffer | null {
  let stats;
  try { stats = lstatSync(identity.keyPath); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new InvalidAuthKeyError(`cannot read the auth key at ${keyErrorPath(identity)}: fix or restore its 32-byte contents manually; the hub never regenerates an existing key`);
  }
  if (!stats.isFile() || stats.isSymbolicLink() || stats.size !== 32) throw new InvalidAuthKeyError(`the auth key at ${keyErrorPath(identity)} must be a regular 32-byte private file; fix or restore it manually; the hub never regenerates an existing key`);
  let fd: number;
  try { fd = openSync(identity.keyPath, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); } catch {
    throw new InvalidAuthKeyError(`cannot read the auth key at ${keyErrorPath(identity)}: fix or restore its 32-byte contents manually; the hub never regenerates an existing key`);
  }
  try {
    const stats2 = fstatSync(fd);
    if (!stats2.isFile() || stats2.size !== 32) throw new InvalidAuthKeyError(`the auth key at ${keyErrorPath(identity)} must be a regular 32-byte private file; fix or restore it manually; the hub never regenerates an existing key`);
    const bytes = Buffer.alloc(32);
    const read = readFileSync(fd);
    if (read.length !== 32) throw new InvalidAuthKeyError(`the auth key at ${keyErrorPath(identity)} must be exactly 32 bytes; fix or restore it manually; the hub never regenerates an existing key`);
    read.copy(bytes);
    return bytes;
  } catch (error) {
    if (error instanceof InvalidAuthKeyError) throw error;
    throw new InvalidAuthKeyError(`cannot read the auth key at ${keyErrorPath(identity)}: fix or restore its 32-byte contents manually; the hub never regenerates an existing key`);
  } finally { closeSync(fd); }
}

function readAuthKey(identity: AuthIdentity): Buffer {
  const key = readAuthKeyFile(identity);
  if (!key) throw new InvalidAuthKeyError(`the auth key at ${keyErrorPath(identity)} is missing; restore the 32-byte key manually; the hub never regenerates an existing key`);
  return key;
}

/** Publish a user-private 32-byte key exactly once (no replace); keyId is a hint derived from these bytes, never a path. */
function signedStateAwaitsKey(identity: AuthIdentity): boolean {
  const path = join(identity.stateRoot, "state.json");
  let info;
  try { info = lstatSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new InvalidAuthKeyError(`cannot inspect the state at ${path} without the auth key; restore the 32-byte key manually`);
  }
  if (!info.isFile() || info.isSymbolicLink()) throw new InvalidAuthKeyError(`cannot inspect the state at ${path} without the auth key; restore the 32-byte key manually`);
  try {
    const doc = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return !!doc && typeof doc === "object" && !Array.isArray(doc) && Object.hasOwn(doc, "auth");
  } catch {
    throw new InvalidAuthKeyError(`cannot read the state at ${path} without the auth key; restore the 32-byte key manually`);
  }
}

export function ensureAuthKey(identity: AuthIdentity): Buffer {
  const existing = readAuthKeyFile(identity);
  if (existing) return existing;
  if (signedStateAwaitsKey(identity)) throw new InvalidAuthKeyError(`the auth key at ${keyErrorPath(identity)} is missing while signed state exists; restore the 32-byte key manually; the hub never regenerates an existing key`);
  const keysDir = dirname(identity.keyPath);
  const temp = join(keysDir, `.installagents-tmp-${randomUUID()}`);
  try {
    assertNoLink(identity.keyPath, "an auth key");
    privateDir(keysDir);
    const fd = openSync(temp, "wx", 0o600);
    try {
      const bytes = randomBytes(32);
      writeSync(fd, bytes);
      fsyncSync(fd);
      try { linkSync(temp, identity.keyPath); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        try { unlinkSync(temp); } catch { /* already gone */ }
        const raced = readAuthKeyFile(identity);
        if (!raced) throw new InvalidAuthKeyError(`cannot read the auth key at ${keyErrorPath(identity)} after a concurrent create; restore it manually`);
        return raced;
      }
      const dirFd = openSync(keysDir, "r");
      try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
      unlinkSync(temp);
      return bytes;
    } finally { closeSync(fd); }
  } catch (error) {
    try { unlinkSync(temp); } catch { /* absent */ }
    if (error instanceof InvalidAuthKeyError) throw error;
    throw new AuthKeyUnavailableError(`cannot create the auth key at ${keyErrorPath(identity)}: make the keys directory writable ($HOME must be writable); the hub refuses before mutating project state`);
  }
}

/** Read-only preflight: a missing key must be creatable under HOME before a writer lock or project file is touched. */
export function assertAuthKeyAccessible(identity: AuthIdentity): void {
  if (readAuthKeyFile(identity)) return;
  if (signedStateAwaitsKey(identity)) throw new InvalidAuthKeyError(`the auth key at ${keyErrorPath(identity)} is missing while signed state exists; restore the 32-byte key manually; the hub never regenerates an existing key`);
  const root = dirname(identity.keyPath);
  try {
    let at = root;
    while (true) {
      const info = lstatSync(at, { throwIfNoEntry: false });
      if (info) break;
      const parent = dirname(at);
      if (parent === at) break;
      at = parent;
    }
    const info = lstatSync(at);
    if (info.isSymbolicLink() || !info.isDirectory()) throw new Error("the keys location is not a private directory");
    accessSync(at, accessConstants.W_OK | accessConstants.X_OK);
  } catch (error) {
    throw new AuthKeyUnavailableError(`cannot create the auth key at ${keyErrorPath(identity)}: make the keys directory writable ($HOME must be writable); the hub refuses before mutating project state`);
  }
}

export function keyIdFor(key: Buffer): string { return createHash("sha256").update(key).digest("hex").slice(0, 16); }

function stateWithoutAuth(state: UserState): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...state };
  delete copy.auth;
  return copy;
}

function authFor(identity: AuthIdentity, key: Buffer): { scope: AuthScope; projectRoot?: string; keyId: string } {
  return identity.authScope === "project" ? { scope: "project", projectRoot: identity.projectRoot, keyId: keyIdFor(key) } : { scope: "user", keyId: keyIdFor(key) };
}

function macForKey(key: Buffer, auth: { scope: AuthScope; projectRoot?: string }, body: Record<string, unknown>): string {
  const bound = { scope: auth.scope, projectRoot: auth.projectRoot ?? null, state: body };
  return createHmac("sha256", key).update(stable(bound), "utf8").digest("hex");
}

export function signState(state: UserState, identity: AuthIdentity, key: Buffer): UserState {
  const body = stateWithoutAuth(state);
  const fields = authFor(identity, key);
  const mac = macForKey(key, fields, body);
  return { ...(body as unknown as UserState), auth: { version: 1, alg: "hmac-sha256", ...fields, mac } };
}

export interface TrustedState {
  identity: AuthIdentity;
  exists: boolean;
  state: UserState;
  legacy: boolean;
  path: string;
}

/** Verify the whole state document (records, claims, legacy fields, pending) before any reader acts on it. */
export function readTrustedState(surface: Surface, scope: Scope): TrustedState {
  const identity = resolveAuthIdentity(surface, scope);
  if (scope === "project" && identity.authScope === "project") {
    const link = projectStateLink(surface);
    if (link) throw new UntrustedProjectStateError(`refused: ${link} is a link and the hub does not follow a project's state link; remove it, or link .installagents to ~/.installagents`);
  }
  const path = join(identity.stateRoot, "state.json");
  let raw: UserState | null;
  try { raw = readState(path); } catch (error) {
    if (error instanceof RecordError) {
      let pending = false;
      try { const doc = readJsonFile<Record<string, unknown>>(path); pending = !!doc && typeof doc === "object" && !Array.isArray(doc) && Object.hasOwn(doc, "pending") && doc.pending !== undefined; } catch { /* unreadable stays a record error */ }
      if (pending) throw new UntrustedPendingError(`the pending transaction in ${path} is untrusted or malformed; remove that file manually before retrying`);
    }
    throw error;
  }
  if (!raw) return { identity, exists: false, state: { version: 1, records: [] }, legacy: false, path };
  const hasPending = raw.pending !== undefined;
  const badPending = (): Error => new UntrustedPendingError(`the pending transaction in ${path} is untrusted or malformed; remove that file manually before retrying`);
  const badState = (): Error => new UntrustedProjectStateError(`the ${identity.authScope} state at ${path} is untrusted (unsigned, wrong key, or bad MAC); remove that file before retrying any write`);
  const auth = raw.auth;
  if (auth === undefined) {
    if (hasPending) throw badPending();
    if (identity.authScope === "project") throw badState();
    return { identity, exists: true, state: withDiskSpelling(raw), legacy: true, path };
  }
  if (!auth || typeof auth !== "object" || Array.isArray(auth) || auth.version !== 1 || auth.alg !== "hmac-sha256" || (auth.scope !== "user" && auth.scope !== "project") || typeof auth.keyId !== "string" || !/^[0-9a-f]{16}$/.test(auth.keyId) || typeof auth.mac !== "string" || !DIGEST.test(auth.mac)) {
    throw hasPending ? badPending() : badState();
  }
  if (auth.scope !== identity.authScope) throw hasPending ? badPending() : badState();
  if (identity.authScope === "project") {
    if (auth.projectRoot !== identity.projectRoot) throw hasPending ? badPending() : badState();
  } else if (Object.hasOwn(auth, "projectRoot")) throw hasPending ? badPending() : badState();
  let key: Buffer;
  try { key = readAuthKey(identity); } catch (error) {
    if (error instanceof InvalidAuthKeyError || error instanceof AuthKeyUnavailableError) throw error;
    throw new InvalidAuthKeyError(`cannot verify the auth key at ${keyErrorPath(identity)}: restore it manually`);
  }
  if (auth.keyId !== keyIdFor(key)) throw hasPending ? badPending() : badState();
  const expected = macForKey(key, auth, stateWithoutAuth(raw));
  const a = Buffer.from(auth.mac, "hex");
  const b = Buffer.from(expected, "hex");
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw hasPending ? badPending() : badState();
  return { identity, exists: true, state: withDiskSpelling(raw), legacy: false, path };
}

/** Re-sign and atomically replace the whole state document. None of these helpers ever deletes state.json. */
export function writeTrustedState(surface: Surface, scope: Scope, state: UserState, options: { identity?: AuthIdentity; key?: Buffer } = {}): UserState {
  const identity = options.identity ?? resolveAuthIdentity(surface, scope);
  let key = options.key;
  if (!key) {
    try { key = ensureAuthKey(identity); } catch (error) {
      if (error instanceof AuthKeyUnavailableError || error instanceof InvalidAuthKeyError) throw error;
      throw new AuthKeyUnavailableError(`cannot create the auth key at ${identity.keyPath}: $HOME must be writable before state can be written`);
    }
  }
  const signed = signState(state, identity, key);
  const path = join(identity.stateRoot, "state.json");
  assertUniqueCaseInsensitive(signed.records.map((r) => r.target), "state records");
  assertNoLink(path);
  privateDir(dirname(path));
  writeAtomic(path, `${JSON.stringify(signed, null, 2)}\n`);
  privateFile(path);
  return signed;
}

export function stateRoot(surface: Surface, scope: Scope): string {
  return resolveAuthIdentity(surface, scope).stateRoot;
}

export function lockPath(surface: Surface, scope: Scope): string {
  return join(stateRoot(surface, scope), "lock.json");
}

export function statePath(surface: Surface, scope: Scope): string {
  return join(stateRoot(surface, scope), "state.json");
}
