import { createServer } from "node:http";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { Stats } from "node:fs";
import { buildMatrix, type MatrixRow } from "../../core/src/matrix.js";
import { findCaseCollision, LockError, mergeEntries, readLock, withWriterLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { AuthKeyUnavailableError, InvalidAuthKeyError, lockPath, projectStateLink, readTrustedState, resolveAuthIdentity, statePath, stateRoot, UntrustedPendingError, UntrustedProjectStateError, type UserState } from "../../core/src/state.js";
import { readMeta, StoreError } from "../../core/src/store.js";
import { JournalError, mergeJournalSnapshots, readJournalUnlocked, snapshotJournal, type JournalEvent, type JournalSnapshot } from "../../core/src/journal.js";
import { RECOVERED_NOTE, planDigest, projectCovered, projectNotVerified, projectUncovered, recoverPendingUnderLock, userNotVerified } from "../../core/src/usecases.js";
import { axesFor, type Metadata } from "../../core/src/manifest.js";
import type { Scope } from "../../core/src/adapter.js";
import { AXES, KINDS, axisState, axisWord, displayPath, printableReference, sanitizeExportText, withNotice, type Mode, type Trust } from "../../web/src/components.js";
import {
  artifactPage,
  catalogJson,
  catalogPage,
  doctorPage,
  installedPage,
  journalPage,
  jsonLd,
  llmsTxt,
  notFoundPage,
  overviewPage,
  robotsTxt,
  sitemapXml,
  stateErrorPage,
  type CatalogFilters,
} from "../../web/src/render.js";
import { adapters } from "../../adapters/src/registry.js";

export interface SiteDeps { home: string; projectRoot: string }

/**
 * One request's lazy view: a route reads only the roots it needs, and metadata and trust are
 * memoized per digest for this request only. A scope narrows the rows and entries it sees.
 */
function siteSession(deps: SiteDeps, scope: Scope | "all") {
  const stateDir = (which: Scope): string => join(which === "user" ? deps.home : deps.projectRoot, ".installagents");
  const projectLinked = projectStateLink(deps) !== null;
  const locks: { user: Lockfile | null; project: Lockfile | null } = { user: null, project: null };
  const lockRead = new Set<Scope>();
  const lockByPath = new Map<string, Lockfile | null>();
  // One read per physical lock file, shared by every route and notice of this request.
  const readLockOnce = (which: Scope): Lockfile | null => {
    const path = join(stateDir(which), "lock.json");
    const real = realOrSelf(path);
    if (!lockByPath.has(real)) lockByPath.set(real, readLock(path));
    return lockByPath.get(real) ?? null;
  };
  const lockFor = (which: Scope): Lockfile | null => {
    if (!lockRead.has(which)) {
      if (which === "project" && projectLinked) {
        locks[which] = null;
      } else {
        locks[which] = readLockOnce(which);
        // D-358: entries a project state cannot vouch for are not shown, as for a linked project.
        if (which === "project" && projectUnverified(deps, locks[which]) !== null) locks[which] = null;
      }
      lockRead.add(which);
    }
    return locks[which];
  };
  let listedCache: Lockfile | null | undefined;
  // A listing shows only what the state records; the matrix keeps the whole lock, so a version mismatch stays drift.
  const listedProject = (): Lockfile | null => {
    if (listedCache === undefined) {
      const lock = lockFor("project");
      listedCache = lock && projectCovered(deps, lock);
    }
    return listedCache;
  };
  let entriesCache: LockEntry[] | null = null;
  const entries = (): LockEntry[] => {
    if (entriesCache === null) {
      entriesCache = mergeEntries({ user: scope === "project" ? null : lockFor("user"), project: scope === "user" ? null : listedProject() }, scope);
    }
    return entriesCache;
  };
  const rowsCache = new Map<string, MatrixRow[]>();
  const rows = (names?: ReadonlySet<string>): MatrixRow[] => {
    const key = names ? [...names].sort().join("\u0000") : "*";
    let rows = rowsCache.get(key);
    if (rows === undefined) {
      const scopes: Scope[] = scope === "all" ? ["user", "project"] : [scope];
      const stateByPath = new Map<string, { state: UserState | null; authenticated: boolean }>();
      const stateFor = (which: Scope) => {
        if (which === "project" && projectLinked) return { state: null, authenticated: false };
        const real = realOrSelf(join(stateDir(which), "state.json"));
        if (!stateByPath.has(real)) stateByPath.set(real, readSiteScope(deps, which));
        return stateByPath.get(real)!;
      };
      const userTrust = scopes.includes("user") ? stateFor("user") : { state: null, authenticated: false };
      const projectTrust = scopes.includes("project") ? stateFor("project") : { state: null, authenticated: false };
      const states = { user: userTrust.state, project: projectTrust.state };
      for (const which of scopes) if (scope === "all" || which === scope) lockFor(which);
      rows = buildMatrix(adapters, {
        home: deps.home,
        projectRoot: deps.projectRoot,
        locks: { user: scopes.includes("user") ? locks.user : null, project: scopes.includes("project") ? locks.project : null },
        states,
        authenticated: { user: userTrust.authenticated, project: projectTrust.authenticated },
        ...(scope === "all" ? {} : { scopes: [scope] }),
        ...(names ? { names } : {}),
      });
      rowsCache.set(key, rows);
    }
    return rows;
  };
  // The record is keyed by the content digest, so either root answers for it: an entry no longer
  // carries the store it was installed from, and the same digest is the same metadata.
  const metaCache = new Map<string, Metadata | null>();
  let metaRoots: string[] | null = null;
  const metaFor = (digest: string): Metadata | null => {
    if (metaCache.has(digest)) return metaCache.get(digest) ?? null;
    if (metaRoots === null) {
      const roots = new Set<string>();
      for (const which of scope === "all" ? (["user", "project"] as const) : [scope]) {
        if (which === "project" && projectLinked) continue;
        roots.add(realOrSelf(join(stateDir(which), "store")));
      }
      metaRoots = [...roots];
    }
    let found: Metadata | null = null;
    for (const root of metaRoots) {
      const meta = readMeta(root, digest);
      if (meta) { found = meta; break; }
    }
    metaCache.set(digest, found);
    return found;
  };
  const trusts = new WeakMap<LockEntry, Trust>();
  const trustFor = (entry: LockEntry): Trust => {
    let trust = trusts.get(entry);
    if (trust === undefined) {
      trust = trustStub(entry, metaFor(entry.digest), served);
      trusts.set(entry, trust);
    }
    return trust;
  };
  const installScope = (entry: LockEntry) => installScopeOf(scope === "user" ? null : listedProject(), entry, resolveAuthIdentity(deps, "user").shared);
  return { rows, entries, trustFor, installScope, projectLock: () => readLockOnce("project") };
}

/** A displayed or exported scope is trusted only after whole-state authentication; untrusted state contributes no claims. */
function readSiteScope(deps: SiteDeps, which: Scope): { state: UserState | null; authenticated: boolean } {
  try {
    const trusted = readTrustedState(deps, which);
    return { state: trusted.state, authenticated: true };
  } catch (error) {
    if (error instanceof UntrustedProjectStateError || error instanceof UntrustedPendingError || error instanceof InvalidAuthKeyError || error instanceof AuthKeyUnavailableError) {
      return { state: null, authenticated: false };
    }
    throw error;
  }
}

/** An entry from the project lock installs into the project, so its page prints --project; a shared root has one state. */
function installScopeOf(lock: Lockfile | null | undefined, entry: LockEntry, shared: boolean): "user" | "project" {
  return !shared && lock?.entries.some((e) => e.name === entry.name) ? "project" : "user";
}

/** Why the project lock cannot be shown, or null. Without a lock or a state file there is nothing to vouch for, and no identity is hashed. */
function projectUnverified(deps: SiteDeps, lock: Lockfile | null): string | null {
  if (lock === null && !existsSync(join(deps.projectRoot, ".installagents", "state.json"))) return null;
  // A shared root has one lock and one state, the user's own: it is not a project claim to verify.
  if (resolveAuthIdentity(deps, "project").shared) return null;
  return projectNotVerified(deps, lock);
}

/** The notice every HTML page and the preview carry when the project state is skipped: a link, or a state that cannot be verified. */
function projectSkipNotice(deps: SiteDeps, readProjectLock: () => Lockfile | null): string | null {
  const skipped = projectSkipped(deps, readProjectLock);
  if (skipped !== null) return skipped;
  // A verified state may still not cover every line of a lock that came with the repository.
  const lock = readProjectLock();
  return lock && projectCovered(deps, lock).entries.length < lock.entries.length ? `Project lock entries with no record in ${statePath(deps, "project")} are not shown.` : null;
}

/** The sentence for a project whose state, lock and journal are all left out. */
function projectSkipped(deps: SiteDeps, readProjectLock: () => Lockfile | null): string | null {
  const link = projectStateLink(deps);
  if (link !== null) return `Project state skipped: ${link} is a link.`;
  const unverified = (): string => `Project state skipped: ${statePath(deps, "project")} is not verified.`;
  try {
    return projectUnverified(deps, readProjectLock()) === null ? null : unverified();
  } catch (error) {
    // An unreadable project lock is unverified too; the page must not fail for it (D-369).
    if (error instanceof LockError) return unverified();
    throw error;
  }
}

/** The four axes of one artifact, as this machine measured them; the reference follows the privacy rule. */
function trustStub(entry: LockEntry, meta: Metadata | null, opts: { mode: Mode; home?: string; projectRoot?: string }): Trust {
  const reference = printableReference(entry.source, entry.ref);
  const where = reference ? displayPath(reference, opts.mode, opts.home, opts.projectRoot) : entry.source;
  return axesFor(meta, entry, where);
}

const served = { mode: "served" } as const;

// ---------------------------------------------------------------------------------------------
// Export planning and publication (D3, D11).
// ---------------------------------------------------------------------------------------------

export type ExportScope = Scope | "all";

export interface ExportFileDigest { path: string; size: number; sha256: string }

export interface ExportOwnership { kind: "new" | "empty" | "owned"; text: string }

export interface ExportPlanInfo {
  verb: "export";
  scope: ExportScope;
  outDir: string;
  destinations: string[];
  includeJournal: boolean;
  ownership: ExportOwnership;
  files: ExportFileDigest[];
  planDigest: string;
}

export interface ExportPreview { info: ExportPlanInfo; lines: string[] }

export interface ExportOptions {
  includeJournal?: boolean;
  approved?: boolean;
  expectedPlanDigest?: string;
  waitMs?: number;
}

export interface ExportAnswer { code: number; lines: string[]; files: string[]; plan?: ExportPlanInfo }

const EXPORT_MANIFEST = ".export-manifest.json";
const OWNERSHIP_NEW = "no existing output; a new directory will be created";
const OWNERSHIP_EMPTY = "the existing empty directory will be used";
const OWNERSHIP_OWNED = "existing output verified as an installagents export and will be replaced";

type RegistryEntry = { dev: number; ino: number; manifestDigest: string; entriesDigest: string };
type MarkerPhase = "building" | "prepared" | "moving-old" | "placing-new" | "cleaning";
interface CreatedParent { path: string; created: boolean }
interface DirectoryIdentity { kind: "dir"; dev: number; ino: number; mode: number; birthtimeMs?: number }
interface Marker {
  txid: string;
  outDir: string;
  stage: string;
  backup: string;
  createdParents: CreatedParent[];
  phase: MarkerPhase;
  oldIdentity: DirectoryIdentity | null;
  stageIdentity: { kind: "dir"; dev: number; ino: number; manifestDigest: string; entriesDigest: string };
  desiredRegistryEntry: RegistryEntry;
}

interface ScopeSnapshot { lock: Lockfile | null; state: UserState | null; authenticated: boolean }
/** `listed` is the lock cut to the entries the state records; `lock` stays whole for the matrix. */
type ProjectSnapshot = ScopeSnapshot & { listed?: Lockfile | null };

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

function fsyncDir(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch {
    // Directory fsync is a durability barrier where the platform allows it; read-only parents are not ours to change.
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function lstatOrNull(path: string): Stats | null {
  try {
    const st = lstatSync(path, { throwIfNoEntry: false });
    return st ?? null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function writePrivateFileAtomic(path: string, bytes: Buffer | string, mode = 0o600): void {
  const dir = dirname(path);
  fsyncDir(dir);
  const tmp = join(dir, "." + basename(path) + ".tmp-" + process.pid + "-" + randomBytes(4).toString("hex"));
  const fd = openSync(tmp, "wx", mode);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dir);
}

function isWithin(child: string, parent: string): boolean {
  return child === parent || child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

function overlaps(a: string, b: string): boolean {
  return isWithin(a, b) || isWithin(b, a);
}

function realOrSelf(path: string): string {
  let current = resolve(path);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(current);
      return suffix.length ? join(real, ...suffix) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return resolve(path);
      suffix.unshift(basename(current));
      current = parent;
    }
  }
}

function exportsDirectory(deps: SiteDeps): string {
  return resolve(deps.home, ".installagents", "exports");
}

function registryPath(deps: SiteDeps): string {
  return join(exportsDirectory(deps), "registry.json");
}

interface CanonicalOutput { canonicalOut: string; parent: string; missingParents: string[] }

/** Resolve the output through its nearest existing ancestor so a link cannot point the swap elsewhere. */
function canonicalOutput(deps: SiteDeps, outDir: string): CanonicalOutput {
  if (typeof outDir !== "string" || outDir.trim() === "" || outDir.includes("\0")) throw new StoreError("export output path is not valid");
  const asked = resolve(outDir);
  let current = asked;
  const suffix: string[] = [];
  let realAncestor = "";
  for (;;) {
    const st = lstatOrNull(current);
    if (st) {
      if (suffix.length === 0 && st.isSymbolicLink()) throw new StoreError("export output must not be a symbolic link");
      if (!st.isSymbolicLink() && !st.isDirectory()) throw new StoreError("export output must be a directory");
      try { realAncestor = realpathSync(current); } catch { throw new StoreError("export output must resolve to an existing directory"); }
      if (!lstatSync(realAncestor).isDirectory()) throw new StoreError("export output must be a directory");
      break;
    }
    const parent = dirname(current);
    if (parent === current) throw new StoreError("export output has no existing parent directory: " + asked);
    suffix.unshift(basename(current));
    current = parent;
  }
  const canonicalOut = suffix.length ? join(realAncestor, ...suffix) : realAncestor;
  const missingParents: string[] = [];
  let walking = realAncestor;
  for (const segment of suffix.slice(0, -1)) {
    walking = join(walking, segment);
    missingParents.push(walking);
  }
  return { canonicalOut, parent: dirname(canonicalOut), missingParents };
}

/** Refuse an output or its derived stage/backup siblings overlapping anything hub-private or a root. */
function assertNotPrivate(deps: SiteDeps, canonical: CanonicalOutput): void {
  const { canonicalOut, parent } = canonical;
  const base = basename(canonicalOut);
  const targets = [
    canonicalOut,
    join(parent, "." + base + ".installagents-stage-preview"),
    join(parent, "." + base + ".installagents-backup-preview"),
  ];
  const protectedRaw = [
    resolve(deps.home, ".installagents"),
    exportsDirectory(deps),
    resolve(deps.home, ".installagents", "keys"),
    resolve(deps.home, ".installagents", "store"),
    resolve(deps.projectRoot, ".installagents"),
    resolve(deps.projectRoot, ".installagents", "keys"),
    resolve(deps.projectRoot, ".installagents", "store"),
    stateRoot(deps, "user"),
    stateRoot(deps, "project"),
  ];
  try {
    const identity = resolveAuthIdentity(deps, "user");
    protectedRaw.push(identity.stateRoot, identity.userRoot);
    if (identity.projectRoot) protectedRaw.push(identity.projectRoot);
  } catch {
    // Identity resolution reads paths only; a missing home is handled by the lexical list above.
  }
  const protectedPaths = new Set<string>();
  for (const p of protectedRaw) {
    protectedPaths.add(resolve(p));
    protectedPaths.add(realOrSelf(resolve(p)));
  }
  const homeReal = realOrSelf(resolve(deps.home));
  const projectReal = realOrSelf(resolve(deps.projectRoot));
  for (const target of targets) {
    for (const guarded of protectedPaths) {
      if (overlaps(target, guarded)) throw new StoreError("refusing to export into a hub-private path or one of its parents/children: " + target);
    }
    for (const root of [homeReal, projectReal, resolve(deps.home), resolve(deps.projectRoot)]) {
      if (isWithin(root, target)) throw new StoreError("refusing to export over a home or project root: " + target);
    }
  }
}

function readRegistry(deps: SiteDeps): Record<string, RegistryEntry> {
  const path = registryPath(deps);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new StoreError("the export registry could not be read");
  }
  let parsed: unknown;
  try { parsed = globalThis.JSON.parse(raw); } catch { throw new StoreError("the export registry is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new StoreError("the export registry is not a mapping");
  const out: Record<string, RegistryEntry> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new StoreError("the export registry holds an invalid entry");
    const v = value as Record<string, unknown>;
    const keys = Object.keys(v).sort();
    if (keys.join(",") !== "dev,entriesDigest,ino,manifestDigest") throw new StoreError("the export registry entry has an unexpected shape");
    if (typeof v.dev !== "number" || !Number.isInteger(v.dev) || typeof v.ino !== "number" || !Number.isInteger(v.ino) || typeof v.manifestDigest !== "string" || typeof v.entriesDigest !== "string") {
      throw new StoreError("the export registry entry is invalid");
    }
    out[key] = { dev: v.dev, ino: v.ino, manifestDigest: v.manifestDigest, entriesDigest: v.entriesDigest };
  }
  return out;
}

function ensureRegistryEntry(deps: SiteDeps, canonicalOut: string, entry: RegistryEntry): void {
  const registry = readRegistry(deps);
  const dir = exportsDirectory(deps);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  registry[canonicalOut] = entry;
  writePrivateFileAtomic(registryPath(deps), globalThis.JSON.stringify(registry, null, 2) + "\n");
}

function hashFileNoFollow(path: string): { sha256: string; size: number } {
  const fd = openSync(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.alloc(1024 * 1024);
    let size = 0;
    for (;;) {
      const n = readSync(fd, buffer, 0, buffer.length, null);
      if (n <= 0) break;
      size += n;
      hash.update(buffer.subarray(0, n));
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    closeSync(fd);
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function isSafeRelativePath(path: string): boolean {
  if (!path || path.includes("\0") || path.includes("\\") || path.startsWith("/")) return false;
  if (isAbsolute(path)) return false;
  const parts = path.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== "..");
}

interface ParsedManifest { version: 1; generator: "installagents"; files: string[]; entries: ExportFileDigest[] }

function readManifest(root: string): { manifest: ParsedManifest; manifestDigest: string; entriesDigest: string } {
  const manifestPath = join(root, EXPORT_MANIFEST);
  const st = lstatOrNull(manifestPath);
  if (!st || st.isSymbolicLink() || !st.isFile()) throw new StoreError("the export manifest is missing or is not a regular file");
  let raw: string;
  try { raw = readFileSync(manifestPath, "utf8"); } catch { throw new StoreError("the export manifest could not be read"); }
  const manifestDigest = sha256Hex(raw);
  let parsed: unknown;
  try { parsed = globalThis.JSON.parse(raw); } catch { throw new StoreError("the export manifest is not valid JSON"); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new StoreError("the export manifest is not an object");
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).sort().join(",") !== "entries,files,generator,version") throw new StoreError("the export manifest has unexpected keys");
  if (obj.version !== 1 || obj.generator !== "installagents") throw new StoreError("the export manifest version or generator is not recognized");
  if (!Array.isArray(obj.files) || !Array.isArray(obj.entries)) throw new StoreError("the export manifest files or entries are not arrays");
  const files = obj.files as unknown[];
  if (!files.every((f): f is string => typeof f === "string" && isSafeRelativePath(f))) throw new StoreError("the export manifest has an unsafe file path");
  for (let i = 0; i < files.length; i += 1) {
    if (i > 0 && !((files[i - 1] as string) < (files[i] as string))) throw new StoreError("the export manifest files are not sorted unique paths");
  }
  if (!files.includes(EXPORT_MANIFEST)) throw new StoreError("the export manifest does not include itself");
  const entries: ExportFileDigest[] = [];
  for (const rawEntry of obj.entries as unknown[]) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) throw new StoreError("the export manifest holds an invalid entry");
    const e = rawEntry as Record<string, unknown>;
    if (Object.keys(e).sort().join(",") !== "path,sha256,size") throw new StoreError("the export manifest entry has unexpected keys");
    if (typeof e.path !== "string" || !isSafeRelativePath(e.path) || typeof e.size !== "number" || !Number.isSafeInteger(e.size) || e.size < 0 || typeof e.sha256 !== "string" || !SHA256_HEX.test(e.sha256)) {
      throw new StoreError("the export manifest entry is invalid");
    }
    entries.push({ path: e.path, size: e.size, sha256: e.sha256 });
  }
  for (let i = 0; i < entries.length; i += 1) {
    if (i > 0 && !((entries[i - 1] as ExportFileDigest).path < (entries[i] as ExportFileDigest).path)) throw new StoreError("the export manifest entries are not sorted unique paths");
  }
  const expectedEntries = files.filter((f) => f !== EXPORT_MANIFEST);
  if (entries.length !== expectedEntries.length || entries.some((e, i) => e.path !== expectedEntries[i])) throw new StoreError("the export manifest entries do not match its files");
  const canonicalEntries = entries.map((e) => ({ path: e.path, size: e.size, sha256: e.sha256 }));
  const entriesDigest = sha256Hex(globalThis.JSON.stringify(canonicalEntries));
  return { manifest: { version: 1, generator: "installagents", files, entries: canonicalEntries }, manifestDigest, entriesDigest };
}

/** Every real directory is a parent of a listed file, and every listed file is a regular file no-follow. */
function assertExactTree(root: string, files: readonly string[]): void {
  const expectedFiles = new Set(files);
  const expectedDirs = new Set<string>();
  for (const file of files) {
    const parts = file.split("/");
    for (let i = 1; i < parts.length; i += 1) expectedDirs.add(parts.slice(0, i).join("/"));
  }
  const seenFiles = new Set<string>();
  const seenDirs = new Set<string>();
  const walk = (abs: string, rel: string): void => {
    let names: string[];
    try { names = readdirSync(abs); } catch { throw new StoreError("the export tree is not readable"); }
    for (const name of names) {
      const childAbs = join(abs, name);
      const childRel = rel ? rel + "/" + name : name;
      let st: Stats;
      try { st = lstatSync(childAbs); } catch { throw new StoreError("an entry in the export tree could not be inspected"); }
      if (st.isSymbolicLink()) throw new StoreError("the export tree contains a symbolic link");
      if (st.isDirectory()) {
        if (!expectedDirs.has(childRel)) throw new StoreError("the export tree contains an unexpected directory");
        seenDirs.add(childRel);
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        if (!expectedFiles.has(childRel)) throw new StoreError("the export tree contains an unexpected file");
        seenFiles.add(childRel);
      } else {
        throw new StoreError("the export tree contains an entry that is not a regular file or directory");
      }
    }
  };
  walk(root, "");
  if (seenFiles.size !== expectedFiles.size || seenDirs.size !== expectedDirs.size) throw new StoreError("the export tree is missing files or directories");
  for (const file of expectedFiles) if (!seenFiles.has(file)) throw new StoreError("the export tree is missing a listed file");
}

/** Verify a tree against its manifest bytes/digests and per-file sizes before hashing any content. */
function verifyTree(root: string, expectedManifestDigest?: string, expectedEntriesDigest?: string): { manifest: ParsedManifest; manifestDigest: string; entriesDigest: string } {
  const parsed = readManifest(root);
  if (expectedManifestDigest !== undefined && parsed.manifestDigest !== expectedManifestDigest) throw new StoreError("the export manifest digest does not match");
  if (expectedEntriesDigest !== undefined && parsed.entriesDigest !== expectedEntriesDigest) throw new StoreError("the export entries digest does not match");
  assertExactTree(root, parsed.manifest.files);
  for (const entry of parsed.manifest.entries) {
    const path = join(root, entry.path);
    let st: Stats;
    try { st = lstatSync(path); } catch { throw new StoreError("an exported file could not be inspected"); }
    if (st.isSymbolicLink() || !st.isFile()) throw new StoreError("an exported file changed type");
    if (st.size !== entry.size) throw new StoreError("an exported file size does not match its manifest entry");
    let hashed: { sha256: string; size: number };
    try { hashed = hashFileNoFollow(path); } catch { throw new StoreError("an exported file could not be read"); }
    if (hashed.size !== entry.size || hashed.sha256 !== entry.sha256) throw new StoreError("an exported file digest does not match its manifest entry");
  }
  return parsed;
}

const FOREIGN_OUTPUT = "export output is not an installagents export this hub can verify; move it aside or choose another --out";

function inspectOwnership(deps: SiteDeps, canonicalOut: string): ExportOwnership {
  const st = lstatOrNull(canonicalOut);
  if (!st) return { kind: "new", text: OWNERSHIP_NEW };
  if (st.isSymbolicLink() || !st.isDirectory()) throw new StoreError("export output must be a real directory");
  // An empty real directory is an allowed destination without ownership verification (D11).
  let count = 0;
  try { count = readdirSync(canonicalOut).length; } catch { throw new StoreError(FOREIGN_OUTPUT); }
  if (count === 0) return { kind: "empty", text: OWNERSHIP_EMPTY };
  // Only after registry, root identity and manifest digest checks may the manifest or tree be read.
  const registry = readRegistry(deps);
  const recorded = registry[canonicalOut];
  if (!recorded) throw new StoreError(FOREIGN_OUTPUT);
  if (st.dev !== recorded.dev || st.ino !== recorded.ino) throw new StoreError(FOREIGN_OUTPUT);
  let parsed: ReturnType<typeof readManifest>;
  try {
    parsed = readManifest(canonicalOut);
    if (parsed.manifestDigest !== recorded.manifestDigest) throw new StoreError(FOREIGN_OUTPUT);
    assertExactTree(canonicalOut, parsed.manifest.files);
  } catch {
    throw new StoreError(FOREIGN_OUTPUT);
  }
  for (const entry of parsed.manifest.entries) {
    const path = join(canonicalOut, entry.path);
    const fileStat = lstatOrNull(path);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) throw new StoreError(FOREIGN_OUTPUT);
    if (fileStat.size !== entry.size) throw new StoreError(FOREIGN_OUTPUT);
    let hashed: { sha256: string; size: number };
    try { hashed = hashFileNoFollow(path); } catch { throw new StoreError(FOREIGN_OUTPUT); }
    if (hashed.size !== entry.size || hashed.sha256 !== entry.sha256) throw new StoreError(FOREIGN_OUTPUT);
  }
  if (parsed.entriesDigest !== recorded.entriesDigest) throw new StoreError(FOREIGN_OUTPUT);
  return { kind: "owned", text: OWNERSHIP_OWNED };
}

interface ExportBuild { files: Map<string, Buffer>; entries: ExportFileDigest[]; destinations: string[]; manifestBytes: Buffer; manifestDigest: string; entriesDigest: string }

function siteFiles(deps: SiteDeps, scope: ExportScope, includeJournal: boolean, events: readonly JournalEvent[], projectSnap: ProjectSnapshot | undefined, userSnap: ScopeSnapshot): ExportBuild {
  const stateDir = (which: Scope): string => join(which === "user" ? deps.home : deps.projectRoot, ".installagents");
  const projectLinked = projectStateLink(deps) !== null;
  const shared = resolveAuthIdentity(deps, "user").shared;
  const effectiveProject: ScopeSnapshot = shared ? userSnap : projectSnap ?? { lock: null, state: null, authenticated: false };
  const locks = { user: userSnap.lock, project: effectiveProject.lock };
  const states = { user: userSnap.state, project: effectiveProject.state };
  const rows = buildMatrix(adapters, {
    home: deps.home,
    projectRoot: deps.projectRoot,
    locks,
    states,
    authenticated: { user: userSnap.authenticated, project: effectiveProject.authenticated },
  }).filter((r) => scope === "all" || r.scope === scope);
  const listed = { user: locks.user, project: shared ? locks.project : projectSnap?.listed ?? null };
  const entries = mergeEntries(listed, scope);
  const collision = findCaseCollision(entries.map((e) => e.name));
  if (collision) throw new LockError("artifact names must be unique ignoring case: " + collision[0] + " and " + collision[1] + " collide");
  const metaFor = (digest: string): Metadata | null => {
    for (const which of ["user", "project"] as const) {
      if (which === "project" && projectLinked) continue;
      const meta = readMeta(join(stateDir(which), "store"), digest);
      if (meta) return meta;
    }
    return null;
  };
  const exported = { mode: "exported" as const, home: deps.home, projectRoot: deps.projectRoot, includeJournal };
  const trustFor = (entry: LockEntry): Trust => trustStub(entry, metaFor(entry.digest), exported);
  const exportTextCtx = { home: deps.home, projectRoot: deps.projectRoot };
  const rendered: Record<string, string> = {
    "index.html": overviewPage(rows, "exported", includeJournal),
    "installed.html": installedPage(rows, exported),
    "catalog.html": catalogPage(entries, { ...exported, trustFor }),
    "llms.txt": llmsTxt(entries, exportTextCtx),
  };
  if (includeJournal) {
    const cleanEvent = (event: JournalEvent): JournalEvent => ({
      ...event,
      name: sanitizeExportText(event.name, exportTextCtx),
      targets: event.targets.map((target) => sanitizeExportText(target, exportTextCtx)),
      ...(event.source !== undefined ? { source: sanitizeExportText(event.source, exportTextCtx) } : {}),
      ...(event.ref !== undefined ? { ref: sanitizeExportText(event.ref, exportTextCtx) } : {}),
      ...(event.tx !== undefined ? { tx: sanitizeExportText(event.tx, exportTextCtx) } : {}),
    });
    rendered["journal.jsonl"] = events.slice(0, 100).map((event) => globalThis.JSON.stringify(cleanEvent(event)) + "\n").join("");
    rendered["journal.html"] = journalPage(events, { mode: "exported", total: events.length, home: deps.home, projectRoot: deps.projectRoot });
  }
  for (const entry of entries) {
    rendered[`a/${encodeURIComponent(entry.name)}.html`] = artifactPage(entry, trustStub(entry, metaFor(entry.digest), exported), {
      ...exported,
      events,
      includeJournal,
      installScope: installScopeOf(listed.project, entry, shared),
    });
    rendered[`a/${encodeURIComponent(entry.name)}.json`] = jsonLd(entry);
  }
  rendered["sitemap.xml"] = sitemapXml(Object.keys(rendered).filter((name) => name.endsWith(".html")));
  rendered["robots.txt"] = robotsTxt();
  rendered["404.html"] = notFoundPage("exported", includeJournal);
  rendered["catalog.json"] = catalogJson(entries);
  const renderedPaths = Object.keys(rendered).sort();
  const files = new Map<string, Buffer>();
  const manifestEntries: ExportFileDigest[] = [];
  for (const path of renderedPaths) {
    const bytes = Buffer.from(rendered[path] ?? "", "utf8");
    files.set(path, bytes);
    manifestEntries.push({ path, size: bytes.length, sha256: sha256Hex(bytes) });
  }
  const manifestFiles = [...renderedPaths, EXPORT_MANIFEST].sort();
  const manifest = { version: 1 as const, generator: "installagents" as const, files: manifestFiles, entries: manifestEntries };
  const manifestBytes = Buffer.from(globalThis.JSON.stringify(manifest), "utf8");
  files.set(EXPORT_MANIFEST, manifestBytes);
  const entriesDigest = sha256Hex(globalThis.JSON.stringify(manifestEntries));
  return { files, entries: manifestEntries, destinations: manifestFiles, manifestBytes, manifestDigest: sha256Hex(manifestBytes), entriesDigest };
}

function mergeExportEvents(scope: ExportScope, shared: boolean, projectEvents: readonly JournalEvent[] | undefined, userEvents: readonly JournalEvent[] | undefined): JournalEvent[] {
  // readJournalUnlocked returns oldest-first stream order; reverse so equal instants stay newest-first.
  const snapshotOf = (events: readonly JournalEvent[]): JournalSnapshot => ({ events: [...events].reverse(), total: events.length, hasMore: false, truncated: 0 });
  if (shared) return mergeJournalSnapshots([snapshotOf(userEvents ?? [])], Infinity).events;
  if (scope === "project") return mergeJournalSnapshots([snapshotOf(projectEvents ?? [])], Infinity).events;
  if (scope === "user") return mergeJournalSnapshots([snapshotOf(userEvents ?? [])], Infinity).events;
  return mergeJournalSnapshots([snapshotOf(projectEvents ?? []), snapshotOf(userEvents ?? [])], Infinity).events;
}

function makePreview(deps: SiteDeps, outDir: string, scope: ExportScope, options: { includeJournal: boolean }, projectEvents: readonly JournalEvent[] | undefined, userEvents: readonly JournalEvent[] | undefined, projectSnap: ProjectSnapshot | undefined, userSnap: ScopeSnapshot): { preview: ExportPreview; build: ExportBuild; canonical: CanonicalOutput } {
  const canonical = canonicalOutput(deps, outDir);
  assertNotPrivate(deps, canonical);
  const ownership = inspectOwnership(deps, canonical.canonicalOut);
  const shared = resolveAuthIdentity(deps, "user").shared;
  const events = options.includeJournal ? mergeExportEvents(scope, shared, projectEvents, userEvents) : [];
  const build = siteFiles(deps, scope, options.includeJournal, events, projectSnap, userSnap);
  const payload = {
    verb: "export" as const,
    scope,
    outDir: canonical.canonicalOut,
    destinations: build.destinations,
    includeJournal: options.includeJournal,
    ownership,
    files: build.entries,
  };
  const digest = planDigest(payload);
  const info: ExportPlanInfo = { ...payload, planDigest: digest };
  const lines = [`plan: export ${scope} to ${canonical.canonicalOut}`, `  output: ${ownership.text}`];
  for (const path of build.destinations) {
    const bytes = build.files.get(path);
    lines.push(`  ${path} (${bytes ? bytes.length : 0} bytes)`);
  }
  lines.push(`  plan digest ${digest}`);
  return { preview: { info, lines }, build, canonical };
}

interface ProjectCapture { events: readonly JournalEvent[] | undefined; snapshot: ProjectSnapshot | undefined; recovered: boolean }

/** Capture the project scope under its own lock, releasing it before the user lifecycle begins. */
async function captureProject(deps: SiteDeps, scope: ExportScope, includeJournal: boolean, waitMs: number): Promise<ProjectCapture> {
  const shared = resolveAuthIdentity(deps, "user").shared;
  if (scope === "user" || shared) return { events: undefined, snapshot: undefined, recovered: false };
  if (projectStateLink(deps) !== null) return { events: undefined, snapshot: { lock: null, state: null, authenticated: false }, recovered: false };
  const root = stateRoot(deps, "project");
  if (!existsSync(root)) return { events: undefined, snapshot: undefined, recovered: false };
  return withWriterLock(lockPath(deps, "project"), async () => {
    let snapshot: ProjectSnapshot;
    let recovered = false;
    try {
      recovered = await recoverPendingUnderLock(adapters, deps, "project");
      const trusted = readTrustedState(deps, "project");
      snapshot = { lock: readLock(join(root, "lock.json")), state: trusted.state, authenticated: true };
    } catch (error) {
      if (!(error instanceof UntrustedProjectStateError)) throw error;
      snapshot = { lock: readLock(join(root, "lock.json")), state: null, authenticated: false };
    }
    // D-358: a lock or journal the project state cannot vouch for is not exported.
    if (projectUnverified(deps, snapshot.lock) !== null) snapshot = { lock: null, state: null, authenticated: false };
    else if (snapshot.authenticated && snapshot.lock) snapshot = { ...snapshot, listed: projectCovered(deps, snapshot.lock) };
    const events = includeJournal && snapshot.authenticated ? readJournalUnlocked(deps, "project").events : undefined;
    return { events, snapshot, recovered };
  }, { waitMs, scope: "project" });
}

async function withUserLock<T>(
  deps: SiteDeps,
  scope: ExportScope,
  includeJournal: boolean,
  waitMs: number,
  alwaysLock: boolean,
  body: (events: readonly JournalEvent[] | undefined, snapshot: ScopeSnapshot, recovered: boolean) => Promise<T>,
): Promise<T> {
  const shared = resolveAuthIdentity(deps, "user").shared;
  const root = stateRoot(deps, "user");
  if (!alwaysLock && !existsSync(root)) return body(undefined, { lock: null, state: null, authenticated: false }, false);
  return withWriterLock(lockPath(deps, "user"), async () => {
    const recoveredPending = await recoverPendingUnderLock(adapters, deps, "user");
    const exportsDir = exportsDirectory(deps);
    const hadMarkers = existsSync(exportsDir) && readdirSync(exportsDir).some((name) => name.endsWith(".json") && name !== "registry.json");
    recoverMarkers(deps);
    const trusted = readTrustedState(deps, "user");
    const needJournal = includeJournal && (scope !== "project" || shared);
    const events = needJournal ? readJournalUnlocked(deps, "user").events : undefined;
    return body(events, { lock: readLock(lockPath(deps, "user")), state: trusted.state, authenticated: true }, recoveredPending || hadMarkers);
  }, { waitMs, scope: "user" });
}

/** Plan-only: reads state, recovers pending work under locks when state exists, never touches outDir. */
export async function previewExport(
  deps: SiteDeps,
  outDir: string,
  scope: ExportScope = "all",
  options: { includeJournal?: boolean; waitMs?: number } = {},
): Promise<ExportPreview> {
  const includeJournal = options.includeJournal === true;
  const waitMs = options.waitMs ?? 2000;
  const project = await captureProject(deps, scope, includeJournal, waitMs);
  let preview: ExportPreview | undefined;
  await withUserLock(deps, scope, includeJournal, waitMs, false, async (userEvents, userSnap, userRecovered) => {
    const built = makePreview(deps, outDir, scope, { includeJournal }, project.events, userEvents, project.snapshot, userSnap).preview;
    preview = project.recovered || userRecovered ? { info: built.info, lines: [RECOVERED_NOTE, ...built.lines] } : built;
  });
  const skipNote = scope === "user" ? null : projectSkipNotice(deps, () => readLock(join(deps.projectRoot, ".installagents", "lock.json")));
  if (skipNote !== null) preview = { info: preview!.info, lines: [...preview!.lines, skipNote] };
  return preview!;
}

// ---------------------------------------------------------------------------------------------
// Durable publication and crash recovery (D11).
// ---------------------------------------------------------------------------------------------

function markerPathOf(deps: SiteDeps, txid: string): string {
  return join(exportsDirectory(deps), txid + ".json");
}

function writeMarker(deps: SiteDeps, marker: Marker): void {
  writePrivateFileAtomic(markerPathOf(deps, marker.txid), globalThis.JSON.stringify(marker, null, 2) + "\n");
}

function parseMarker(raw: unknown): Marker {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new StoreError("an export marker is malformed");
  const m = raw as Record<string, unknown>;
  const stringField = (key: string): string => {
    if (typeof m[key] !== "string" || !(m[key] as string)) throw new StoreError("an export marker is missing " + key);
    return m[key] as string;
  };
  const phase = m.phase;
  if (phase !== "building" && phase !== "prepared" && phase !== "moving-old" && phase !== "placing-new" && phase !== "cleaning") throw new StoreError("an export marker has an unknown phase");
  if (!Array.isArray(m.createdParents)) throw new StoreError("an export marker has invalid createdParents");
  const createdParents: CreatedParent[] = (m.createdParents as unknown[]).map((p) => {
    if (!p || typeof p !== "object" || Array.isArray(p)) throw new StoreError("an export marker has an invalid created parent");
    const o = p as Record<string, unknown>;
    if (typeof o.path !== "string" || typeof o.created !== "boolean") throw new StoreError("an export marker has an invalid created parent");
    return { path: o.path, created: o.created };
  });
  const identity = (value: unknown, kind: "old" | "stage"): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new StoreError("an export marker is missing an identity");
    return value as Record<string, unknown>;
  };
  const oldRaw = m.oldIdentity;
  let oldIdentity: DirectoryIdentity | null = null;
  if (oldRaw !== null) {
    const o = identity(oldRaw, "old");
    if (o.kind !== "dir" || typeof o.dev !== "number" || typeof o.ino !== "number" || typeof o.mode !== "number") throw new StoreError("an export marker has an invalid old identity");
    if (o.birthtimeMs !== undefined && (typeof o.birthtimeMs !== "number" || !Number.isFinite(o.birthtimeMs))) throw new StoreError("an export marker has an invalid old identity");
    oldIdentity = { kind: "dir", dev: o.dev, ino: o.ino, mode: o.mode, birthtimeMs: o.birthtimeMs as number | undefined };
  }
  const s = identity(m.stageIdentity, "stage");
  if (s.kind !== "dir" || typeof s.dev !== "number" || typeof s.ino !== "number" || typeof s.manifestDigest !== "string" || typeof s.entriesDigest !== "string") throw new StoreError("an export marker has an invalid stage identity");
  const d = identity(m.desiredRegistryEntry, "stage");
  if (typeof d.dev !== "number" || typeof d.ino !== "number" || typeof d.manifestDigest !== "string" || typeof d.entriesDigest !== "string") throw new StoreError("an export marker has an invalid desired registry entry");
  return {
    txid: stringField("txid"),
    outDir: stringField("outDir"),
    stage: stringField("stage"),
    backup: stringField("backup"),
    createdParents,
    phase,
    oldIdentity,
    stageIdentity: { kind: "dir", dev: s.dev, ino: s.ino, manifestDigest: s.manifestDigest, entriesDigest: s.entriesDigest },
    desiredRegistryEntry: { dev: d.dev, ino: d.ino, manifestDigest: d.manifestDigest, entriesDigest: d.entriesDigest },
  };
}

function readMarker(path: string): Marker {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { throw new StoreError("an export marker could not be read: " + basename(path)); }
  let parsed: unknown;
  try { parsed = globalThis.JSON.parse(raw); } catch { throw new StoreError("an export marker is not valid JSON: " + basename(path)); }
  return parseMarker(parsed);
}

function deleteMarker(deps: SiteDeps, marker: Marker): void {
  const path = markerPathOf(deps, marker.txid);
  try { unlinkSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  fsyncDir(exportsDirectory(deps));
}

// Birth time tells a reused inode from the original directory.
function matchesIdentity(st: Stats, id: { dev: number; ino: number; birthtimeMs?: number }): boolean {
  return st.isDirectory() && !st.isSymbolicLink() && st.dev === id.dev && st.ino === id.ino && (id.birthtimeMs === undefined || st.birthtimeMs === id.birthtimeMs);
}

function outMatchesOld(st: Stats | null, marker: Marker): boolean {
  if (!marker.oldIdentity) return st === null;
  return st !== null && matchesIdentity(st, marker.oldIdentity);
}

function stageMatches(st: Stats | null, marker: Marker): boolean {
  if (!st) return false;
  if (st.isSymbolicLink() || !st.isDirectory()) return false;
  if (marker.stageIdentity.dev === 0 && marker.stageIdentity.ino === 0) return true;
  return st.dev === marker.stageIdentity.dev && st.ino === marker.stageIdentity.ino;
}

function backupMatches(st: Stats | null, marker: Marker): boolean {
  return st !== null && marker.oldIdentity !== null && matchesIdentity(st, marker.oldIdentity);
}

function pathExistsLstat(path: string): Stats | null {
  return lstatOrNull(path);
}

/** No-follow recursive deletion with root identity checks; never reads file contents. */
function safeRemoveTree(root: string, expectedDev: number, expectedIno: number): void {
  const before = lstatOrNull(root);
  if (!before) return;
  if (before.isSymbolicLink() || !before.isDirectory() || before.dev !== expectedDev || before.ino !== expectedIno) throw new StoreError("refusing to clean an export backup whose identity changed");
  const rootDev = before.dev;
  const removeDir = (dir: string, isRoot: boolean): void => {
    // ponytail: an unreadable backup subtree aborts cleanup with its marker intact; fix the mode manually and retry.
    const names = readdirSync(dir);
    for (const name of names) {
      const child = join(dir, name);
      const st = lstatSync(child);
      if (st.isDirectory()) {
        if (st.isSymbolicLink()) throw new StoreError("an export backup directory changed during cleanup");
        if (st.dev !== rootDev) throw new StoreError("refusing to cross a filesystem boundary while cleaning an export backup");
        removeDir(child, false);
        continue;
      }
      // Symlinks, regular files, FIFOs, sockets and other special entries are unlinked themselves, never followed.
      unlinkSync(child);
    }
    const recheck = lstatSync(dir);
    if (recheck.isSymbolicLink() || !recheck.isDirectory() || recheck.dev !== rootDev) throw new StoreError("an export backup directory changed during cleanup");
    if (isRoot) {
      if (recheck.ino !== expectedIno || recheck.dev !== expectedDev) throw new StoreError("an export backup root changed during cleanup");
      rmdirSync(dir);
      fsyncDir(dirname(dir));
    } else {
      rmdirSync(dir);
    }
  };
  try {
    removeDir(root, true);
  } catch (error) {
    if (error instanceof StoreError) throw error;
    const code = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new StoreError("the export backup could not be cleaned; keeping recovery evidence (" + code + ")");
  }
}

function removeEmptyCreatedParents(marker: Marker): void {
  for (const parent of [...marker.createdParents].reverse()) {
    if (!parent.created) continue;
    const st = lstatOrNull(parent.path);
    if (!st) continue;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new StoreError("a created export parent changed type; keeping recovery evidence");
    try {
      rmdirSync(parent.path);
      fsyncDir(dirname(parent.path));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
}

function removeStageIfMatching(marker: Marker): void {
  const st = pathExistsLstat(marker.stage);
  if (!st) return;
  if (!stageMatches(st, marker)) throw new StoreError("an export stage directory does not match its marker; keeping recovery evidence");
  safeRemoveTree(marker.stage, st.dev, st.ino);
}

function rollbackBeforePlacement(marker: Marker): void {
  const out = lstatOrNull(marker.outDir);
  if (out !== null && !(marker.oldIdentity !== null && matchesIdentity(out, marker.oldIdentity))) throw new StoreError("an export output at " + marker.outDir + " no longer matches the marker; keeping recovery evidence");
  const backup = lstatOrNull(marker.backup);
  if (backup !== null) throw new StoreError("an export backup exists before old placement was recorded; keeping recovery evidence");
  removeStageIfMatching(marker);
  removeEmptyCreatedParents(marker);
}

function cleanupAfterPlacement(deps: SiteDeps, marker: Marker): void {
  const out = lstatOrNull(marker.outDir);
  if (!out || !matchesIdentity(out, marker.stageIdentity)) throw new StoreError("an export output does not match its placed stage; keeping recovery evidence at " + markerPathOf(deps, marker.txid));
  try {
    verifyTree(marker.outDir, marker.stageIdentity.manifestDigest, marker.stageIdentity.entriesDigest);
  } catch {
    throw new StoreError("an export output does not match its placed stage; keeping recovery evidence at " + markerPathOf(deps, marker.txid));
  }
  const desired = marker.desiredRegistryEntry;
  const registry = readRegistry(deps);
  const current = registry[marker.outDir];
  if (!current || current.dev !== desired.dev || current.ino !== desired.ino || current.manifestDigest !== desired.manifestDigest || current.entriesDigest !== desired.entriesDigest) {
    ensureRegistryEntry(deps, marker.outDir, desired);
  }
  if (marker.phase !== "cleaning") {
    marker.phase = "cleaning";
    writeMarker(deps, marker);
  }
  const backup = lstatOrNull(marker.backup);
  if (backup !== null) {
    if (!backupMatches(backup, marker)) throw new StoreError("an export backup does not match its recorded old identity; keeping recovery evidence");
    safeRemoveTree(marker.backup, backup.dev, backup.ino);
  }
  const publicDir = 0o777 & ~process.umask();
  for (const parent of marker.createdParents) {
    if (!parent.created) continue;
    const st = lstatOrNull(parent.path);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new StoreError("a created export parent changed type; keeping recovery evidence");
    chmodSync(parent.path, publicDir);
  }
  deleteMarker(deps, marker);
}

function restoreBackupAndCleanup(deps: SiteDeps, marker: Marker): void {
  const out = lstatOrNull(marker.outDir);
  if (out !== null) throw new StoreError("an export output already exists while restoring a backup; keeping recovery evidence");
  const backup = lstatOrNull(marker.backup);
  if (!backup || !backupMatches(backup, marker)) throw new StoreError("an export backup does not match its recorded old identity; keeping recovery evidence");
  renameSync(marker.backup, marker.outDir);
  fsyncDir(dirname(marker.outDir));
  removeStageIfMatching(marker);
  removeEmptyCreatedParents(marker);
  deleteMarker(deps, marker);
}

function recoverMarker(deps: SiteDeps, path: string): void {
  const marker = readMarker(path);
  if (markerPathOf(deps, marker.txid) !== path) throw new StoreError("an export marker does not match its file name; keeping recovery evidence");
  const out = lstatOrNull(marker.outDir);
  const stage = lstatOrNull(marker.stage);
  const backup = lstatOrNull(marker.backup);
  switch (marker.phase) {
    case "building":
    case "prepared": {
      rollbackBeforePlacement(marker);
      deleteMarker(deps, marker);
      return;
    }
    case "moving-old": {
      if (outMatchesOld(out, marker) && backup === null) {
        removeStageIfMatching(marker);
        removeEmptyCreatedParents(marker);
        deleteMarker(deps, marker);
        return;
      }
      if (out === null && backupMatches(backup, marker)) {
        restoreBackupAndCleanup(deps, marker);
        return;
      }
      throw new StoreError("an export recovery conflict was found at " + path + "; keeping the marker and evidence");
    }
    case "placing-new": {
      if (out && matchesIdentity(out, marker.stageIdentity)) {
        cleanupAfterPlacement(deps, marker);
        return;
      }
      if (marker.oldIdentity && outMatchesOld(out, marker) && backup === null && (stage === null || stageMatches(stage, marker))) {
        removeStageIfMatching(marker);
        removeEmptyCreatedParents(marker);
        deleteMarker(deps, marker);
        return;
      }
      if (out === null && backupMatches(backup, marker)) {
        restoreBackupAndCleanup(deps, marker);
        return;
      }
      if (marker.oldIdentity === null && out === null && backup === null && stageMatches(stage, marker)) {
        const s = stage!;
        // Verify the stage's manifest and files before adopting it as the published output.
        verifyTree(marker.stage, marker.stageIdentity.manifestDigest, marker.stageIdentity.entriesDigest);
        renameSync(marker.stage, marker.outDir);
        fsyncDir(dirname(marker.outDir));
        cleanupAfterPlacement(deps, marker);
        return;
      }
      throw new StoreError("an export recovery conflict was found at " + path + "; keeping the marker and evidence");
    }
    case "cleaning": {
      cleanupAfterPlacement(deps, marker);
      return;
    }
  }
}

/** Recover unfinished exports in lexical marker order; any conflict keeps its marker and evidence. */
function recoverMarkers(deps: SiteDeps): void {
  const dir = exportsDirectory(deps);
  if (!existsSync(dir)) return;
  const names = readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "registry.json").sort();
  for (const name of names) recoverMarker(deps, join(dir, name));
}

function publishExport(deps: SiteDeps, plan: { preview: ExportPreview; build: ExportBuild; canonical: CanonicalOutput }): string[] {
  const { build, canonical } = plan;
  const { canonicalOut: out, parent, missingParents } = canonical;
  const base = basename(out);
  const txid = randomBytes(12).toString("hex");
  const stage = join(parent, "." + base + ".installagents-stage-" + txid);
  const backup = join(parent, "." + base + ".installagents-backup-" + txid);
  const oldStat = lstatOrNull(out);
  if (oldStat && (oldStat.isSymbolicLink() || !oldStat.isDirectory())) throw new StoreError("export output must be a real directory");
  // Some file systems report change time as birth time; rename would then fail every re-export.
  const oldBirth = oldStat && oldStat.birthtimeMs !== oldStat.ctimeMs ? oldStat.birthtimeMs : undefined;
  const oldIdentity: DirectoryIdentity | null = oldStat ? { kind: "dir", dev: oldStat.dev, ino: oldStat.ino, mode: oldStat.mode, birthtimeMs: oldBirth } : null;
  const marker: Marker = {
    txid,
    outDir: out,
    stage,
    backup,
    createdParents: missingParents.map((path) => ({ path, created: false })),
    phase: "building",
    oldIdentity,
    stageIdentity: { kind: "dir", dev: 0, ino: 0, manifestDigest: build.manifestDigest, entriesDigest: build.entriesDigest },
    desiredRegistryEntry: { dev: 0, ino: 0, manifestDigest: build.manifestDigest, entriesDigest: build.entriesDigest },
  };
  const exportsDir = exportsDirectory(deps);
  if (!existsSync(exportsDir)) {
    mkdirSync(exportsDir, { recursive: true, mode: 0o700 });
    chmodSync(exportsDir, 0o700);
    fsyncDir(dirname(exportsDir));
  }
  writeMarker(deps, marker);
  try {
    // Missing parents: exclusive real mkdir, fsync, then record created:true before the next.
    for (const entry of marker.createdParents) {
      mkdirSync(entry.path, { mode: 0o700 });
      fsyncDir(dirname(entry.path));
      entry.created = true;
      writeMarker(deps, marker);
    }
    fsyncDir(parent);
    mkdirSync(stage, { mode: 0o700 });
    fsyncDir(parent);
    const stageStat = lstatSync(stage);
    if (!stageStat.isDirectory() || stageStat.isSymbolicLink()) throw new StoreError("the export stage is not a real directory");
    marker.stageIdentity.dev = stageStat.dev;
    marker.stageIdentity.ino = stageStat.ino;
    marker.desiredRegistryEntry.dev = stageStat.dev;
    marker.desiredRegistryEntry.ino = stageStat.ino;
    writeMarker(deps, marker);
    const writtenDirs = new Set<string>();
    for (const path of build.destinations) {
      const bytes = build.files.get(path)!;
      const target = join(stage, ...path.split("/"));
      const dir = dirname(target);
      if (!writtenDirs.has(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writtenDirs.add(dir);
      }
      const fd = openSync(target, "wx", 0o600);
      try {
        writeFileSync(fd, bytes);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
    }
    fsyncDir(stage);
    verifyTree(stage, build.manifestDigest, build.entriesDigest);
    const mask = process.umask();
    const publicDir = 0o777 & ~mask;
    const publicFile = 0o666 & ~mask;
    const rootMode = oldIdentity ? oldIdentity.mode & 0o7777 : publicDir;
    const chmodTree = (dir: string, isRoot: boolean): void => {
      for (const name of readdirSync(dir)) {
        const child = join(dir, name);
        const st = lstatSync(child);
        if (st.isDirectory()) chmodTree(child, false);
        else if (st.isFile()) chmodSync(child, publicFile);
      }
      chmodSync(dir, isRoot ? rootMode : publicDir);
    };
    chmodTree(stage, true);
    const finalStageStat = lstatSync(stage);
    const finalIdentity = { kind: "dir" as const, dev: finalStageStat.dev, ino: finalStageStat.ino, manifestDigest: build.manifestDigest, entriesDigest: build.entriesDigest };
    marker.stageIdentity = finalIdentity;
    marker.desiredRegistryEntry = { dev: finalStageStat.dev, ino: finalStageStat.ino, manifestDigest: build.manifestDigest, entriesDigest: build.entriesDigest };
    marker.phase = "prepared";
    writeMarker(deps, marker);
    if (oldIdentity) {
      marker.phase = "moving-old";
      writeMarker(deps, marker);
      renameSync(out, backup);
      fsyncDir(parent);
    }
    marker.phase = "placing-new";
    writeMarker(deps, marker);
    renameSync(stage, out);
    fsyncDir(parent);
    ensureRegistryEntry(deps, out, marker.desiredRegistryEntry);
    marker.phase = "cleaning";
    writeMarker(deps, marker);
    if (oldIdentity) {
      const backupStat = lstatOrNull(backup);
      if (!backupStat || !backupMatches(backupStat, marker)) throw new StoreError("the export backup does not match the old output identity");
      safeRemoveTree(backup, backupStat.dev, backupStat.ino);
    }
    for (const entry of marker.createdParents) if (entry.created) chmodSync(entry.path, publicDir);
    deleteMarker(deps, marker);
    return build.destinations;
  } catch (error) {
    try { recoverMarker(deps, markerPathOf(deps, txid)); } catch {
      // Best-effort rollback: the marker and evidence stay for the next explicit export or doctor.
    }
    throw error;
  }
}

/**
 * Export the static public site. Without confirmation this is the plan-only preview (exit 5); with
 * confirmation and the previewed plan digest it publishes atomically under the user writer lock,
 * recovering unfinished work first. An existing non-empty output is replaced only when it verifies
 * as an earlier installagents export; anything else is refused. The doctor page is never exported:
 * it names this machine's drift.
 */
export async function exportSite(deps: SiteDeps, outDir: string, scope: ExportScope = "all", options: ExportOptions = {}): Promise<ExportAnswer> {
  const includeJournal = options.includeJournal === true;
  const waitMs = options.waitMs ?? 2000;
  if (options.approved !== true) {
    const preview = await previewExport(deps, outDir, scope, { includeJournal, waitMs });
    return { code: 5, lines: preview.lines, files: [], plan: preview.info };
  }
  if (typeof options.expectedPlanDigest !== "string" || options.expectedPlanDigest === "") {
    return { code: 5, lines: ["approval needs the previewed plan; run export again to preview"], files: [] };
  }
  const expected = options.expectedPlanDigest;
  const answer: ExportAnswer = { code: 0, lines: [], files: [] };
  const project = await captureProject(deps, scope, includeJournal, waitMs);
  await withUserLock(deps, scope, includeJournal, waitMs, true, async (userEvents, userSnap) => {
    const planned = makePreview(deps, outDir, scope, { includeJournal }, project.events, userEvents, project.snapshot, userSnap);
    answer.plan = planned.preview.info;
    if (planned.preview.info.planDigest !== expected) {
      answer.code = 5;
      answer.lines = ["the plan changed since it was previewed; rerun the command to preview the current plan"];
      answer.files = [];
      return;
    }
    const written = publishExport(deps, planned);
    answer.code = 0;
    answer.files = [...written].sort();
    answer.lines = [`exported ${written.length} files to ${planned.canonical.canonicalOut}`];
  });
  return answer;
}
interface Response { status: number; type: string; body: string }

const HTML = "text/html; charset=utf-8";
const JSON_LD = "application/ld+json; charset=utf-8";
const DATA = "application/json; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";

/** The page size of the catalog: pagination appears only above fifty rows (copy-deck CA-26). */
const PAGE_SIZE = 50;

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The catalog request: the query string in, the rows and the echo out. It is a plain GET, so the
 * form works with no script, and the facet vocabularies are the axes' own closed sets
 * (docs/DESIGN.md section 8.3).
 */
function catalogRequest(entries: LockEntry[], trustFor: (entry: LockEntry) => Trust, url: URL): { list: LockEntry[]; filters: CatalogFilters; total: number } {
  const q = url.searchParams;
  const name = (q.get("name") ?? "").trim();
  // A value the product does not have is not a filter: keeping it emptied the list while the form
  // re-rendered with "Any" selected, so the page disagreed with itself about what was asked.
  const kindAsked = q.get("kind") ?? "";
  const kind = KINDS.some((k) => k.id === kindAsked) ? kindAsked : "";
  const harnessAsked = q.get("harness") ?? "";
  const harness = adapters.some((a) => a.id === harnessAsked) ? harnessAsked : "";
  const axisStates = (spec: (typeof AXES)[number]): string[] => [spec.reached, spec.unreached, ...(spec.failed ? [spec.failed] : [])];
  const axisAsked = AXES.map((spec) => {
    const want = q.get(spec.key) ?? "";
    return { spec, want: axisStates(spec).includes(want) ? want : "" };
  });
  // An axis value outside the axis's own closed set is ignored, not treated as a filter that matches nothing.
  const axisWanted = axisAsked.filter((a) => a.want !== "");

  const matched = entries.filter((entry) => {
    if (name && !entry.name.toLowerCase().includes(name.toLowerCase())) return false;
    if (kind && entry.kind !== kind) return false;
    if (harness && !entry.targets.includes(harness)) return false;
    if (axisWanted.length === 0) return true;
    const trust = trustFor(entry);
    return axisWanted.every(({ spec, want }) => axisWord(spec, axisState(spec, trust[spec.key])) === want);
  });

  const offset = Math.max(0, Number.parseInt(q.get("offset") ?? "0", 10) || 0);
  const list = matched.slice(offset, offset + PAGE_SIZE);

  const kindLabel = KINDS.find((k) => k.id === kind)?.word ?? "";
  const applied = [
    ...(name ? [{ label: "Search by name", value: name }] : []),
    ...(kindLabel ? [{ label: "Kind", value: kindLabel }] : []),
    ...(harness ? [{ label: "Harness", value: harness }] : []),
    ...axisWanted.map(({ spec, want }) => ({ label: spec.name, value: want })),
  ];

  const values: Record<string, string> = { name: q.get("name") ?? "", kind, harness };
  for (const { spec, want } of axisAsked) values[spec.key] = want;

  const next = new URLSearchParams(q);
  for (const { spec, want } of axisAsked) if (want === "" && q.has(spec.key)) next.delete(spec.key);
  next.set("offset", String(offset + PAGE_SIZE));
  const filters: CatalogFilters = {
    applied,
    values,
    harnesses: adapters.map((a) => a.id),
    ...(matched.length > offset + PAGE_SIZE ? { nextHref: `/catalog.html?${next.toString()}` } : {}),
  };
  return { list, filters, total: matched.length };
}

/** The newest events merged across the requested trails; duplicate physical roots are read once. */
async function collectJournal(deps: SiteDeps, scope: ExportScope, limit: number, readProjectLock: () => Lockfile | null): Promise<JournalSnapshot> {
  const shared = resolveAuthIdentity(deps, "user").shared;
  const roots: Scope[] = shared ? ["user"] : scope === "all" ? ["user", "project"] : [scope];
  const snapshots: JournalSnapshot[] = [];
  for (const which of roots) {
    if (which === "project" && projectSkipped(deps, readProjectLock) !== null) continue;
    try {
      snapshots.push(await snapshotJournal(deps, which, { limit }));
    } catch (error) {
      // An untrusted project journal is skipped with the page notice, not a 500 (D-369).
      if (which === "project" && error instanceof UntrustedProjectStateError) continue;
      throw error;
    }
  }
  return mergeJournalSnapshots(snapshots, limit);
}

/** One request, one page. The caller turns a thrown error into the failure document. */
async function respondRoutes(deps: SiteDeps, url: URL, scope: Scope | "all", session: ReturnType<typeof siteSession>): Promise<Response> {
  const path = url.pathname;
  if (path === "/404.html") return { status: 200, type: HTML, body: notFoundPage("served") };

  if (path === "/llms.txt") return { status: 200, type: TEXT, body: llmsTxt(session.entries()) };
  if (path === "/catalog.json") return { status: 200, type: DATA, body: catalogJson(session.entries()) };

  // The feed, and only as a page: a `/journal.jsonl` route would be a second door to the same bytes,
  // and the export is where the raw file is published (contract §5.2). Damage is this route's own
  // 500 with its own sentence, so the other routes keep rendering a readable state.
  if (path === "/journal.html") {
    // Only the read is caught: a renderer that throws is a defect, and reporting it as journal damage
    // would name the wrong cause in the one sentence this route exists to get right.
    let snapshot: JournalSnapshot;
    try {
      snapshot = await collectJournal(deps, scope, 100, session.projectLock);
    } catch (error) {
      if (!(error instanceof JournalError)) throw error;
      return { status: 500, type: HTML, body: stateErrorPage("the hub could not read its journal", "served") };
    }
    return { status: 200, type: HTML, body: journalPage(snapshot.events, { mode: "served", total: snapshot.total }) };
  }

  const jsonRoute = /^\/a\/(.+)\.json$/.exec(path);
  if (jsonRoute) {
    const entry = session.entries().find((e) => e.name === decodeName(jsonRoute[1] ?? ""));
    if (!entry) return { status: 404, type: HTML, body: notFoundPage("served") };
    return { status: 200, type: JSON_LD, body: jsonLd(entry) };
  }

  const cardRoute = /^\/a\/(.+)\.html$/.exec(path);
  if (cardRoute) {
    const name = decodeName(cardRoute[1] ?? "");
    const entry = session.entries().find((e) => e.name === name);
    if (!entry) return { status: 404, type: HTML, body: notFoundPage("served") };
    const own = session.rows(new Set([entry.name]));
    let events: JournalEvent[] = [];
    let journalUnreadable = false;
    try { events = (await collectJournal(deps, scope, Infinity, session.projectLock)).events; } catch (error) { if (!(error instanceof JournalError)) throw error; journalUnreadable = true; }
    return { status: 200, type: HTML, body: artifactPage(entry, session.trustFor(entry), { mode: "served", rows: own, events, journalUnreadable, installScope: session.installScope(entry) }) };
  }

  switch (path) {
    case "/":
    case "/index.html":
      return { status: 200, type: HTML, body: overviewPage(session.rows(), "served") };
    case "/installed.html":
      return { status: 200, type: HTML, body: installedPage(session.rows(), { mode: "served", home: deps.home }) };
    case "/doctor.html": {
      const projectLinked = projectStateLink(deps) !== null;
      const projectLock = scope === "user" || projectLinked ? null : readLock(lockPath(deps, "project"));
      const skipped = scope !== "user" && projectNotVerified(deps, projectLock) !== null ? statePath(deps, "project") : undefined;
      const notes = scope !== "user" ? projectUncovered(adapters, deps, projectLock) : [];
      if (scope !== "project") {
        const userLine = userNotVerified(deps);
        if (userLine !== null) notes.push(userLine);
      }
      return {
        status: 200,
        type: HTML,
        body: doctorPage(session.rows(), { mode: "served", ...(skipped ? { skipped } : {}), ...(notes.length ? { notes } : {}) }),
      };
    }
    case "/catalog.html": {
      const { list, filters, total } = catalogRequest(session.entries(), session.trustFor, url);
      return { status: 200, type: HTML, body: catalogPage(list, { mode: "served", trustFor: session.trustFor, filters, total }) };
    }
    default:
      return { status: 404, type: HTML, body: notFoundPage("served") };
  }
}

/** A linked project state is skipped by every route; an HTML page names the link once. */
async function respond(deps: SiteDeps, url: URL, scope: Scope | "all" = "all"): Promise<Response> {
  const session = siteSession(deps, scope);
  const response = await respondRoutes(deps, url, scope, session);
  // Only a page that shows project data names the skip; a 404 reads no project state (the route-scoped reads).
  const shows = response.status === 200 && response.type === HTML && url.pathname !== "/404.html";
  const notice = scope === "user" || !shows ? null : projectSkipNotice(deps, session.projectLock);
  if (notice === null) return response;
  return { ...response, body: withNotice(response.body, notice) };
}

/** The console answers loopback only: a rebound `Host` is refused before any state is read. */
const HOSTS = new Set(["127.0.0.1", "localhost"]);

/** On every served page (finding 13): no script, no referrer, no stored state, no sniffing. */
const HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
} as const;

/** Local console: the same renderer, live data, loopback only, no telemetry. */
export function serveSite(deps: SiteDeps, port = 7317, scope: Scope | "all" = "all"): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer(async (req, res) => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!HOSTS.has(host)) {
      res.writeHead(403, { ...HEADERS, "content-type": TEXT });
      res.end("this console answers loopback only\n");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...HEADERS, "content-type": TEXT, allow: "GET, HEAD" });
      res.end("only GET and HEAD\n");
      return;
    }
    let response: Response;
    try {
      response = await respond(deps, new URL(req.url ?? "/", "http://127.0.0.1"), scope);
    } catch (error) {
      // A failure to read the state is never rendered as an empty page; the message is verbatim and
      // escaped, with no stack trace (docs/DESIGN.md 10.3.2).
      response = { status: 500, type: HTML, body: stateErrorPage(error instanceof Error ? error.message : String(error), "served") };
    }
    res.writeHead(response.status, { ...HEADERS, "content-type": response.type });
    res.end(response.body);
  });
  return new Promise((resolve, reject) => {
    // A bind failure emits 'error' on the server, and a rejection is the only way `await serveSite` can
    // report it: without this listener the process dies with a stack and the promise never settles.
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : port;
      resolve({ url: `http://127.0.0.1:${bound}/`, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}
