import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants as fsConstants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, rmdirSync, statSync, unlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { Adapter, ConfigTarget, InstallTarget, Scope } from "./adapter.js";
import { EXIT, exitFor } from "./exit.js";
import { Store, StoreError, assertNoLink, canReplaceWithoutForce, listStore, privateDir, privateFile, readBlobAt, readTree, readTreeRecordAt, digestWithoutCaches, treeDigest, withoutExecutable, writeAtomic, writePrivateAtomic, TREE_CEILING, type TreeFile, type TreeRecord } from "./store.js";
import { ManifestError, UnreadableBlobError, UnreplayableManifestError, loaderEnvRefusal, readArtifact, readMetadata, readStoredServer, stable, type McpServer } from "./manifest.js";
import { ConfigError, readConfigEntries, renderConfigRemoval, renderConfigWrite, sameJson, type ConfigExpectation, type ConfigOrigin } from "./config.js";
import { askDoor, previewLaunch, previewLines, previewSafe, previewTree, refusalLinesFor, writeAllowed } from "./authorise.js";
import { LockError, WRITER, assertArtifactName, assertDirectChild, holderAlive, inspectWriterLock, nameKey, readLock, unlockBreakPath, unlockCommand, withWriterLock, writeLock, type LockEntry, type Lockfile } from "./lock.js";
import { canonical, launchEntry, type OsApprovalRequest } from "./approval.js";
import { appendEvent, appendEventLocked, journalTxIds, openJournal, settleJournal } from "./journal.js";
import { ROW_STATES, buildMatrix, failingState, userTargets, type MatrixRow } from "./matrix.js";
import { RecordError, canonicalPath, AuthKeyUnavailableError, assertAuthKeyAccessible, InvalidAuthKeyError, SharedRootClaimConflictError, UntrustedPendingError, UntrustedProjectStateError, ensureAuthKey, forgetTarget, isRegisteredSkillTarget, isTxSlotName, lockPath, parentDirsToRemove, readState, readTrustedState, recordIntent, projectStateLink, resolveAuthIdentity, statePath, stateRoot, trustedDestination, validateParentDirs, writeState, writeTrustedState, type AuthIdentity, type PendingEntry, type ServerClaim, type StatePending, type StateRecord, type Surface, type UserState } from "./state.js";
/**
 * The verbs as use cases, so the CLI and the MCP tools answer from one implementation instead of the
 * MCP server assembling argv for the CLI (`D-9`, 2026-12-09: a core API at this file, no new tree).
 *
 * A use case returns what it decided — a code and the lines a person reads — and prints nothing. The
 * caller owns the terminal: `runCli` writes each line to `deps.out`, an MCP tool returns them.
 *
 * The reading verbs live here now — `verify`, `diagnose` — and the rest move the same way, until
 * `packages/mcp/src/tools.ts` builds no argv at all.
 */
/** Pass the scope so dead-owner guidance names the exact manual unlock command (D4). */
function withScopeWriterLock<T>(lockFile: string, scope: Scope, body: () => Promise<T>): Promise<T> {
  return withWriterLock(lockFile, body, { scope });
}

export type Roots = {
  locks: { user: Lockfile | null; project: Lockfile | null };
  states: { user: UserState | null; project: UserState | null };
};

/** A destination exists as a path even when its symlink target does not (D-178). */
function pathPresent(path: string): boolean {
  try { return lstatSync(path, { throwIfNoEntry: false }) !== undefined; } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOTDIR"; }
}

/** Make directories removable after a mode-000 ancestor blocked rmSync (D-183); symlinks are never followed. */
function makeRemovable(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info?.isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) makeRemovable(join(path, name));
}

/** Rename an existing destination aside; POSIX also needs write on a directory to move it. */
function moveAside(dest: string, backup: string): number | null {
  const info = lstatSync(dest);
  const mode = info.isDirectory() ? info.mode & 0o777 : null;
  try { renameSync(dest, backup); return mode; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (!info.isDirectory() || (code !== "EACCES" && code !== "EPERM")) throw error;
    try {
      chmodSync(dest, (mode ?? 0o700) | 0o700);
      renameSync(dest, backup);
      return mode;
    } catch (retry) { try { chmodSync(dest, mode ?? 0o700); } catch { /* the rename already failed */ } throw retry; }
  }
}

/** Put a moved-aside original back with its exact permission bits. */
function restoreBackup(backup: string, dest: string, mode: number | null): void {
  if (mode !== null) chmodSync(backup, mode | 0o700);
  renameSync(backup, dest);
  if (mode !== null) chmodSync(dest, mode);
}

/** Both roots, read and not yet refused: a caller that has its own refusal keeps it. */
export function readRoots(surface: Surface): Roots {
  const linked = projectStateLink(surface);
  return {
    locks: { user: readLock(lockPath(surface, "user")), project: linked ? null : readLock(lockPath(surface, "project")) },
    states: { user: readState(statePath(surface, "user")), project: linked ? null : readState(statePath(surface, "project")) },
  };
}

/** D-281: a shared root records where a `--project` write went, because its lock is the user lock. */
function projectMark(surface: Surface, scope: Scope): { projectRoot?: string } {
  const identity = resolveAuthIdentity(surface, scope);
  // Home as the project keeps D-225's unmarked claims: it is the user's own directory.
  return scope === "project" && identity.shared && identity.projectRoot !== canonicalPath(surface.home) ? { projectRoot: identity.projectRoot! } : {};
}

/** The entry as a write in `scope` may use it; a string is the refusal. */
function entryAt(adapterList: readonly Adapter[], surface: Surface, scope: Scope, entry: LockEntry): LockEntry | string {
  if (!entry.targets.length) return entry;
  let state: UserState;
  let here: string | undefined;
  try {
    const identity = resolveAuthIdentity(surface, scope);
    // A project with a lock of its own keeps its state to itself.
    if (scope === "project" && !identity.shared) return entry;
    here = identity.projectRoot;
    state = readTrustedState(surface, scope).state;
  } catch (error) { if (!(error instanceof RecordError) && exitFor(error) === null) throw error; return (error as Error).message; }
  if (scope === "project") {
    // Only what this project recorded: a harness the user alone holds is not repaired, updated or removed here.
    const opts = { home: surface.home, projectRoot: surface.projectRoot };
    const held = new Set(state.records.filter((r) => r.projectRoot === here && basename(r.target) === entry.name).map((r) => canonicalTarget(r.target)));
    const claimed = new Set((state.serverClaims ?? []).filter((c) => c.projectRoot === here && c.name === entry.name).map((c) => c.adapterId));
    const targets = entry.targets.filter((id) => entry.kind === "mcp_server" ? claimed.has(id)
      : adapterList.find((a) => a.id === id)?.targets("project", opts).some((t) => held.has(canonicalTarget(join(t.base, entry.name)))));
    if (targets.length) return { ...entry, targets };
    const roots = markedRoots(state, entry.name);
    if (!roots.length) return entry;
    const unmarkedHere = entry.kind === "mcp_server"
      ? (state.serverClaims ?? []).some((c) => c.name === entry.name && c.projectRoot === undefined
        && entry.targets.some((id) => { const site = adapterList.find((a) => a.id === id)?.config?.("project", opts); return !!site && siteKey(site) === c.siteFile; }))
      : state.records.some((r) => r.projectRoot === undefined && basename(r.target) === entry.name
        && entry.targets.some((id) => adapterList.find((a) => a.id === id)?.targets("project", opts).some((t) => canonicalTarget(join(t.base, entry.name)) === canonicalTarget(r.target))));
    if (unmarkedHere) return entry;
    return `${entry.name} is not installed in this project; it is installed in the project at ${roots.join(", ")}`;
  }
  const targets = userTargets(adapterList, surface, state, entry);
  if (targets.length) return { ...entry, targets };
  const roots = markedRoots(state, entry.name);
  return `${entry.name} is installed in the project at ${roots.join(", ")} and not for the user; run the command there with --project${restoreLinkHint(surface, roots)}`;
}

/** Every project root that recorded `name` in this state. */
function markedRoots(state: UserState, name: string): string[] {
  return [...new Set([
    ...state.records.filter((r) => basename(r.target) === name).map((r) => r.projectRoot),
    ...(state.serverClaims ?? []).filter((c) => c.name === name).map((c) => c.projectRoot),
  ].filter((root): root is string => root !== undefined))];
}

/** D-281: advice when a marked project lost its `.installagents` link to the user's store. */
function restoreLinkHint(surface: Surface, roots: readonly string[]): string {
  const homeLink = canonicalPath(join(surface.home, ".installagents"));
  const root = roots.find((r) => existsSync(r) && canonicalPath(join(r, ".installagents")) !== homeLink);
  return root === undefined ? "" : `; restore the link ${root}/.installagents -> ${join(surface.home, ".installagents")} first`;
}

/** D-281: the projects that recorded `name` when every one of them has been deleted, so nothing is left to remove. */
function deletedRoots(adapterList: readonly Adapter[], surface: Surface, entry: LockEntry): string[] {
  let state: UserState;
  try { state = readTrustedState(surface, "user").state; }
  catch (error) { if (!(error instanceof RecordError) && exitFor(error) === null) throw error; return []; }
  if (userTargets(adapterList, surface, state, entry).length) return [];
  const roots = markedRoots(state, entry.name);
  return roots.length && roots.every((root) => !existsSync(root)) ? roots : [];
}

/** Drop the lock entry and the records of a name whose only installs went with their project directories. */
async function forgetDeletedProjects(adapterList: readonly Adapter[], surface: Surface, entry: LockEntry, roots: readonly string[], request: RemoveRequest): Promise<Decision> {
  const { name, approved, force } = request;
  const planOnly = request.planOnly === true;
  const gone = `the project at ${roots.join(", ")} no longer exists`;
  const answer = askDoor({ verb: "remove", name, scope: "user", destinations: [], targets: entry.targets }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, "user", { verb: "refusal", name, targets: entry.targets });
    return { code: EXIT.needsHuman, lines: [`would forget ${name}: ${gone}`, ...refusalLinesFor(answer, "nothing was changed; rerun with --confirm to remove")] };
  }
  try {
    const result = await writeAllowed(answer, () => transact(adapterList, surface, "user", (state, lock) => {
      const fresh = (lock ?? { version: 1, entries: [] }).entries.find((e) => e.name === name);
      if (!fresh || fresh.digest !== entry.digest
        || userTargets(adapterList, surface, state, entry).length
        || markedRoots(state, name).some((root) => existsSync(root))) {
        throw new StoreError(`not ours: ${name} changed before removal; rerun the command`);
      }
      return {
        artifactKind: entry.kind, force, entries: [],
        lockAfter: { version: 1, entries: (lock?.entries ?? []).filter((e) => e.name !== name) },
        recordsAfter: state.records.filter((r) => basename(r.target) !== name || r.projectRoot === undefined),
        claimsAfter: (state.serverClaims ?? []).filter((c) => c.name !== name || c.projectRoot === undefined),
        journal: { verb: "remove", name, digest: entry.digest, source: entry.source, targets: entry.targets },
      };
    }, { planOnly, expectedPlanDigest: request.expectedPlanDigest }));
    if (planOnly) return { code: EXIT.clean, lines: planPreviewLines(result.info), plan: result.info };
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [(error as Error).message] };
  }
  return { code: EXIT.clean, lines: [`removed ${name}: ${gone}`] };
}

/** Which scope of this directory holds an entry of the shared user lock, or neither. */
export function entryScope(adapterList: readonly Adapter[], surface: Surface, entry: LockEntry): Scope | null {
  let state: UserState;
  try { state = readTrustedState(surface, "user").state; }
  catch (error) { if (!(error instanceof RecordError) && exitFor(error) === null) throw error; return "user"; }
  if (!entry.targets.length || userTargets(adapterList, surface, state, entry).length) return "user";
  if (deletedRoots(adapterList, surface, entry).length) return "user";
  const here = canonicalPath(surface.projectRoot);
  const mine = state.records.some((r) => basename(r.target) === entry.name && r.projectRoot === here)
    || (state.serverClaims ?? []).some((c) => c.name === entry.name && c.projectRoot === here);
  return mine ? "project" : null;
}

/** D-281: a shared lock entry serves every place, so it keeps a harness while one still records the name. */
function heldElsewhere(adapterList: readonly Adapter[], surface: Surface, id: string, name: string, records: readonly StateRecord[]): boolean {
  const adapter = adapterList.find((a) => a.id === id);
  return !!adapter && records.some((r) => r.state === "committed" && basename(r.target) === name
    && (r.projectRoot === undefined || existsSync(r.projectRoot))
    && adapter.targets(r.projectRoot === undefined ? "user" : "project", { home: surface.home, projectRoot: r.projectRoot ?? surface.projectRoot })
      .some((t) => canonicalTarget(join(t.base, name)) === canonicalTarget(r.target)));
}

/** A claim of a `--project` write at a site no user-scope write touches. */
function projectOnlyClaim(adapterList: readonly Adapter[], surface: Surface, claim: ServerClaim): boolean {
  return claim.projectRoot !== undefined && !coveredClaim(adapterList, surface, "user", [claim.adapterId], claim);
}

export function matrixRows(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): MatrixRow[] {
  const states = { user: roots.states.user, project: roots.states.project };
  const authenticated = { user: false, project: false };
  for (const which of ["user", "project"] as const) {
    try {
      states[which] = readTrustedState(surface, which).state;
      authenticated[which] = true;
    } catch {
      states[which] = null;
    }
  }
  const rows = buildMatrix(adapterList, {
    home: surface.home,
    projectRoot: surface.projectRoot,
    locks: roots.locks,
    states,
    authenticated,
  });
  return scope === "all" ? rows : rows.filter((r) => r.scope === scope);
}

/**
 * A3.1: `list` as a use case, with the rows both surfaces print. The CLI prints `lines` for a person
 * and the rows for `--json`; the tool returns them too, so the two cannot disagree about what is
 * installed — which they did while the tool rebuilt the matrix on its own.
 */
export function list(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): { code: number; lines: string[]; data: MatrixRow[] } {
  const rows = matrixRows(adapterList, surface, roots, scope);
  const lines = rows.map((r) => `${r.origin === "hub" ? "\u2022" : " "} ${r.name}\t${r.harness}\t${r.state}`);
  if (scope !== "user" && projectStateLink(surface)) {
    const line = projectNotVerified(surface, roots.locks.project);
    if (line !== null) lines.push(line);
  }
  return { code: EXIT.clean, lines, data: rows };
}

/**
 * D-249: an untrusted project state contributes no project rows, so "ok" would vouch for nothing.
 * Returns the `not verified:` line, or null when the project state answers for the lock.
 */
export function projectNotVerified(surface: Surface, lock: Lockfile | null, onlyName?: string): string | null {
  try {
    const project = readTrustedState(surface, "project");
    if (!project.exists && lock?.entries.some((e) => onlyName === undefined || e.name === onlyName)) {
      return `not verified: ${lockPath(surface, "project")} lists entries but there is no project state at ${statePath(surface, "project")}`;
    }
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return `not verified: the project state at ${statePath(surface, "project")} was skipped: ${(error as Error).message}`;
  }
  return null;
}

/**
 * A user state that cannot be authenticated (damaged key, bad MAC, unreadable record) is a verdict,
 * not silence: `verify` and the Doctor page say so. The error message is not echoed, because it names
 * the project state even when the user state is the one that failed. A missing state file is null.
 */
export function userNotVerified(surface: Surface): string | null {
  try {
    readTrustedState(surface, "user");
  } catch (error) {
    if (exitFor(error) === null) throw error;
    return `not verified: the user state at ${statePath(surface, "user")} cannot be authenticated; run installagents doctor`;
  }
  return null;
}

/**
 * Project lock entries no signed project record (skill) or server claim (MCP) covers: one line per
 * uncovered destination, or per harness for a server. A shared root answers [] (the user state is
 * the project state); a state error answers [] because projectNotVerified already names it.
 */
export function projectUncovered(adapterList: readonly Adapter[], surface: Surface, lock: Lockfile | null, onlyName?: string): string[] {
  if (resolveAuthIdentity(surface, "project").shared) return [];
  let state: UserState;
  try {
    state = readTrustedState(surface, "project").state;
  } catch (error) {
    if (exitFor(error) !== null) return [];
    throw error;
  }
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const entries = lock?.entries ?? [];
  const lines: string[] = [];
  const seen = new Set<string>();
  const add = (key: string, line: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    lines.push(line);
  };
  const known = (id: string): boolean => adapterList.some((a) => a.id === id);
  const serverTargets = (name: string): string[] => [...new Set([
    ...entries.filter((e) => e.name === name).flatMap((e) => e.targets),
    ...(state.serverClaims ?? []).filter((c) => c.name === name).map((c) => c.adapterId),
  ].filter(known))];
  const holdingFiles = (name: string, targets: readonly string[]): string[] => {
    const files: string[] = [];
    for (const id of targets) {
      const site = adapterList.find((a) => a.id === id)?.config?.("project", opts);
      if (!site) continue;
      let config: Record<string, unknown>;
      try { config = readConfigEntries({ file: site.file, format: site.format, key: site.key }); } catch { continue; }
      if (Object.hasOwn(config, name) && !files.includes(site.file)) files.push(site.file);
    }
    return files;
  };
  for (const entry of entries) {
    if (onlyName !== undefined && entry.name !== onlyName) continue;
    let resolved = false;
    const targets = entry.kind === "mcp_server" ? serverTargets(entry.name) : entry.targets.filter(known);
    const reinstall = `installagents install <source of ${entry.name}> --name ${entry.name} --target ${targets.join(",")} --project --confirm`;
    const fixFrom = entry.kind === "mcp_server" ? holdingFiles(entry.name, targets).join(", ") : "";
    for (const id of entry.targets) {
      const adapter = adapterList.find((a) => a.id === id);
      if (!adapter) continue;
      if (entry.kind === "mcp_server") {
        const site = adapter.config?.("project", opts);
        if (!site) continue;
        resolved = true;
        const claim = state.serverClaims?.find((c) => c.name === entry.name && c.adapterId === id && c.siteFile === siteKey(site));
        const from = fixFrom || site.file;
        if (!claim) add(`${entry.name}\u0000${id}`, `not verified: ${entry.name} at ${site.file} - the project lock lists it and no record on this machine covers it; delete the ${entry.name} entry from ${from} if it is there, then run ${reinstall}`);
        else if (claim.artifactDigest !== entry.digest) add(`${entry.name}\u0000${id}`, `not verified: ${entry.name} at ${site.file} - the project lock names a different version than this machine installed; delete the ${entry.name} entry from ${from}, then run ${reinstall}`);
      } else {
        for (const target of adapter.targets("project", opts)) {
          const dest = join(target.base, entry.name);
          resolved = true;
          const found = [committedAt(state, dest), committedAt(state, canonicalPath(dest))].filter((r): r is StateRecord => r !== undefined);
          const covered = found.some((r) => r.digest === entry.digest);
          if (!covered && found.length) add(`${entry.name}\u0000${canonicalTarget(dest)}`, `not verified: ${entry.name} at ${dest} - the project lock names a different version than this machine installed; move that copy aside if it is there, then run ${reinstall}`);
          else if (!covered) add(`${entry.name}\u0000${canonicalTarget(dest)}`, `not verified: ${entry.name} at ${dest} - the project lock lists it and no record on this machine covers it; move that copy aside if it is there, then run ${reinstall}`);
        }
      }
    }
    if (!resolved) add(`${entry.name}\u0000`, `not verified: ${entry.name} at ${entry.targets.join(", ")} - the project lock lists it and no record on this machine covers it`);
  }
  for (const record of state.records) {
    if (record.state !== "committed" || !pathPresent(record.target)) continue;
    const name = basename(record.target);
    if (onlyName !== undefined && name !== onlyName) continue;
    const at = canonicalTarget(record.target);
    const covered = entries.some((e) => e.kind === "skill" && e.name === name && e.targets.some((id) => {
      const adapter = adapterList.find((a) => a.id === id);
      return !!adapter && adapter.targets("project", opts).some((t) => canonicalTarget(join(t.base, e.name)) === at);
    }));
    if (covered) continue;
    let match: { id: string; dest: string } | undefined;
    for (const adapter of adapterList) {
      for (const target of adapter.targets("project", opts)) {
        const dest = join(target.base, name);
        if (canonicalTarget(dest) === at) { match = { id: adapter.id, dest }; break; }
      }
      if (match !== undefined) break;
    }
    if (match === undefined) continue;
    add(`${name}\u0000${at}`, `not verified: ${name} at ${match.dest} - this machine installed it and the project lock has no entry for it; move that copy aside to drop it, or move that copy aside and then run installagents install <source of ${name}> --name ${name} --target ${match.id} --project --confirm to keep it`);
  }
  for (const claim of state.serverClaims ?? []) {
    if (onlyName !== undefined && claim.name !== onlyName) continue;
    const adapter = adapterList.find((a) => a.id === claim.adapterId);
    const site = adapter?.config?.("project", opts);
    if (!site || claim.siteFile !== siteKey(site)) continue;
    const config = readConfigEntries({ file: site.file, format: site.format, key: site.key });
    if (!Object.hasOwn(config, claim.name)) continue;
    if (entries.some((e) => e.kind === "mcp_server" && e.name === claim.name && e.targets.includes(claim.adapterId))) continue;
    const targets = serverTargets(claim.name);
    const fixFrom = holdingFiles(claim.name, targets).join(", ");
    add(`${claim.name}\u0000${claim.adapterId}`, `not verified: ${claim.name} at ${site.file} - this machine installed it and the project lock has no entry for it; delete the ${claim.name} entry from ${fixFrom} to drop it, or delete the ${claim.name} entry from ${fixFrom} and then run installagents install <source of ${claim.name}> --name ${claim.name} --target ${targets.join(",")} --project --confirm to keep it`);
  }
  return lines;
}

/**
 * C2.4: one line per failing row, and the worst code wins. The old shape returned at the first
 * drifted row, so every missing and unreadable line behind it was never printed — a person fixed
 * what they were shown, ran again, and only then learned the rest.
 */
export function verify(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
  onlyName?: string,
): { code: number; lines: string[] } {
  const rows = matrixRows(adapterList, surface, roots, scope).filter((r) => onlyName === undefined || r.name === onlyName);
  const drift = rows.filter((r) => r.state === "drift");
  const missing = rows.filter((r) => r.state === "missing");
  const unreadable = rows.filter((r) => r.state === "unreadable");
  const lines = [
    ...drift.map((r) => `drift: ${r.name} @ ${r.harness} → ${r.path}`),
    ...missing.map((r) => `missing: ${r.name} @ ${r.harness}`),
    ...unreadable.map((r) => `unreadable: ${r.name} @ ${r.harness}${r.reason ? ` — ${r.reason}` : ""}`),
  ];
  // D-249: an untrusted project state contributes no project rows, so "ok" would vouch for nothing.
  let skipped = false;
  if (scope !== "project" && !(scope === "all" && resolveAuthIdentity(surface, "user").shared)) {
    const line = userNotVerified(surface);
    if (line !== null) {
      lines.push(line);
      skipped = true;
    }
  }
  if (scope !== "user") {
    const line = projectNotVerified(surface, roots.locks.project, onlyName);
    if (line !== null) {
      lines.push(line);
      skipped = true;
    }
    for (const uncovered of projectUncovered(adapterList, surface, roots.locks.project, onlyName)) {
      lines.push(uncovered);
      skipped = true;
    }
  }
  if (drift.length) return { code: EXIT.drift, lines };
  if (missing.length || unreadable.length) return { code: EXIT.missing, lines };
  if (skipped) return { code: EXIT.needsHuman, lines };
  lines.push(`ok: ${rows.filter((r) => r.origin === "hub").length} hub entries verified`);
  return { code: EXIT.clean, lines };
}

/** `which`, in-process: the path itself, then the PATH, so nothing is ever executed to answer. */
function commandFound(command: string): boolean {
  const executable = (path: string): boolean => {
    const stat = statSync(path, { throwIfNoEntry: false });
    return stat !== undefined && stat.isFile() && (stat.mode & 0o111) !== 0;
  };
  if (command.includes("/")) return executable(command);
  return (process.env.PATH ?? "").split(delimiter).some((dir) => dir !== "" && executable(join(dir, command)));
}

/**
 * A3.1: `doctor`'s findings as a use case, so `hub_doctor` reads them instead of building argv.
 * Touches nothing — a read verb that released a live writer lock, chmodded a wider file or deleted a
 * temp would take something another writer still holds, so every line is a report.
 */
export function diagnose(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): { code: number; lines: string[] } {
  const rows = matrixRows(adapterList, surface, roots, scope);
  // Ownership findings use only whole-state verified records; unsigned project metadata is inert.
  const trustedStates: Record<Scope, UserState | null> = { user: null, project: null };
  const stateErrors: Record<Scope, string | null> = { user: null, project: null };
  for (const which of ["user", "project"] as const) {
    try { trustedStates[which] = readTrustedState(surface, which).state; } catch (error) {
      trustedStates[which] = null;
      stateErrors[which] = error instanceof Error ? error.message : String(error);
    }
  }
  const lines: string[] = [];
  // Two classes of line. A drift-class finding (a stale writer lock, a temp a killed writer left,
  // a server command the harness cannot launch, a foreign destination) counts and drives the exit.
  // A mode note — a file or directory wider than its limit — is printed but never counts: a mode-only
  // pass answers `missing` with `drift 0` truthful beside it, never `drift`.
  let findings = 0;
  let modeNotes = 0;
  const note = (line: string): void => { findings += 1; lines.push(line); };
  const modeNote = (line: string): void => { modeNotes += 1; lines.push(line); };
  const scopes: readonly Scope[] = scope === "all" ? ["user", "project"] : [scope];
  const unreplayable = new Set<string>();   // D-153/D-175: `<scope>:<name>` of entries the store cannot replay (server manifest, skill tree)
  const older = new Map<string, string>();   // D-228: `<scope>:<name>` of an install whose record counts a Python cache, with its way out
  let writerSeen = false;
  const linkedProject = scopes.includes("project") && projectStateLink(surface) !== null;
  if (linkedProject) {
    const line = projectNotVerified(surface, roots.locks.project);
    if (line !== null) note(line);
  }
  if (scopes.includes("project")) {
    for (const line of projectUncovered(adapterList, surface, roots.locks.project)) note(line);
  }
  for (const which of scopes) {
    if (linkedProject && which === "project") continue;
    const path = WRITER(lockPath(surface, which));
    const breakPath = unlockBreakPath(lockPath(surface, which));
    if (existsSync(breakPath)) note(`unlock break: ${breakPath} - an unlock may be running or was interrupted; if no unlock is running, inspect and remove it by hand, then retry`);
    const state = inspectWriterLock(path);
    if (state.kind === "missing") continue;
    writerSeen = true;
    if (state.kind === "unknown") {
      note(`writer lock: ${path} unknown owner - ${state.reason}; inspect it by hand, it was not removed`);
      continue;
    }
    const pid = state.kind === "legacy" ? state.pid : state.owner.pid;
    if (state.liveness === "live") {
      lines.push(`writer lock: ${path} pid ${pid} live - ${state.kind === "legacy" ? "a legacy writer holds it" : "an install holds it"}`);
    } else if (state.liveness === "dead") {
      note(`writer lock: ${path} pid ${pid} stale - a killed writer left it; no install clears it automatically; clear it with: ${unlockCommand(lockPath(surface, which), which)}`);
    } else {
      note(`writer lock: ${path} pid ${pid} unknown - cannot confirm the holder is dead; it was not removed; inspect it by hand`);
    }
  }
  if (!writerSeen) lines.push("writer lock: none");
  for (const which of scopes) {
    if (linkedProject && which === "project") continue;
    const dir = stateRoot(surface, which);
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    const temps = names.filter((name) => name.endsWith(".tmp"));
    if (temps.length) note(`temp files: ${temps.length} in ${dir} - a killed writer left them; the next install in this base clears them`);
    const orphans = names.filter((name) => name.startsWith(".installagents-tmp-"));
    if (orphans.length) note(`orphan temp files: ${orphans.length} in ${dir} - ${orphans.join(", ")}; a killed writer or unlock left them; inspect and delete by hand when no writer is running`);
  }
  // A pending transaction is authenticated state; its tracked slots are not orphans until it is gone.
  const trackedSlots = new Set<string>();
  for (const which of scopes) {
    if (linkedProject && which === "project") continue;
    if (stateErrors[which]) note(`state (${which}): ${stateErrors[which]}`);
    const pending = trustedStates[which]?.pending;
    if (!pending) continue;
    for (const entry of pending.entries) for (const slot of [entry.stageSlot, entry.backupSlot, entry.restoreSlot, entry.trashSlot]) if (slot) trackedSlots.add(canonicalPath(slot));
    const slots = pending.entries.flatMap((entry) => [entry.stageSlot, entry.backupSlot, entry.restoreSlot, entry.trashSlot]).filter((slot): slot is string => !!slot);
    const phase = pending.committedAt ? "committed" : "uncommitted";
    note(`pending (${which}): tx ${pending.id} phase ${phase} ${pending.verb} ${pending.artifact.name} - slots: ${slots.join(", ") || "none"}; ${pending.committedAt ? "the next writing command finishes recovery" : "the next writing command attempts to roll it back"}`);
    if (pending.committedAt && pending.journalEvent) {
      let journaled = false;
      try { journaled = journalTxIds(surface, which).has(pending.id); } catch { journaled = false; }
      if (!journaled) note(`pending journal: tx ${pending.id} committed but its journal event is not yet recorded; recovery republishes it once`);
    }
  }
  const slotDirs = new Set<string>();
  for (const adapter of adapterList) for (const which of scopes) {
    for (const target of adapter.targets(which, { home: surface.home, projectRoot: surface.projectRoot })) slotDirs.add(target.base);
    const config = adapter.config?.(which, { home: surface.home, projectRoot: surface.projectRoot });
    if (config) slotDirs.add(dirname(config.file));
  }
  for (const dir of slotDirs) {
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names) {
      if (!isTxSlotName(name)) continue;
      const full = join(dir, name);
      if (trackedSlots.has(canonicalPath(full))) continue;
      note(`orphan tx slot: ${full} - a transaction slot no authenticated pending names; inspect and delete by hand when no writer is running`);
    }
  }
  // D-157: a mode limit describes a file or a directory, not whatever happens to sit at the path.
  const wider = (label: string, path: string, limit: number, kind: "file" | "dir"): void => {
    let stats: Stats | undefined;
    try { stats = statSync(path, { throwIfNoEntry: false }); } catch { return; }
    if (!stats || (kind === "file" ? !stats.isFile() : !stats.isDirectory())) return;
    const mode = stats.mode;
    if ((mode & 0o777 & 0o077) === 0) return;
    modeNote(`${label}: mode 0${(mode & 0o777).toString(8)} is wider than 0${limit.toString(8)}; chmod ${limit.toString(8)} ${path}`);
  };
  for (const which of scopes) {
    if (linkedProject && which === "project") continue;
    for (const [label, path] of [["lock", lockPath(surface, which)], ["state", statePath(surface, which)]] as const) {
      wider(`${label} (${which})`, path, 0o600, "file");
    }
    const root = stateRoot(surface, which);
    const store = join(root, "store");
    for (const dir of [root, store, ...["blobs", "trees", "meta"].map((sub) => join(store, sub))]) wider(`directory (${which})`, dir, 0o700, "dir");
    const lock = roots.locks[which];
    for (const digest of new Set((lock?.entries ?? []).map((e) => e.digest))) {
      let record: TreeRecord | null;
      try { record = readTreeRecordAt(store, digest); } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        lines.push(error.message);
        return { code: EXIT.needsHuman, lines };
      }
      if (!record) {
        for (const entry of lock?.entries ?? []) {
          if (entry.kind !== "skill" || entry.digest !== digest) continue;
          note(`skill ${entry.name} (${which}): the store cannot replay its tree; reinstall it from a source`);
          unreplayable.add(`${which}:${entry.name}`);
        }
      } else {
        let replayProblem: string | null = null;
        for (const file of record) {
          if (file.mode !== "file") continue;
          try {
            if (readBlobAt(store, file.digest!) === null) { replayProblem = `the store is missing a file this install needs: ${file.path} (${file.digest})`; break; }
          } catch (error) {
            if (!(error instanceof StoreError)) throw error;
            replayProblem = error.message;
            break;
          }
        }
        if (replayProblem) {
          for (const entry of lock?.entries ?? []) {
            if (entry.kind !== "skill" || entry.digest !== digest) continue;
            note(`skill ${entry.name} (${which}): ${replayProblem}; the store cannot replay its tree; reinstall it from a source`);
            unreplayable.add(`${which}:${entry.name}`);
          }
        }
        for (const entry of lock?.entries ?? []) {
          if (entry.kind !== "skill" || entry.digest !== digest) continue;
          const advice = olderCacheAdvice(record, digest, entry.name, which);
          if (advice) older.set(`${which}:${entry.name}`, advice);
        }
      }
      for (const file of record ?? []) if (file.digest) wider(`blob (${which})`, join(store, "blobs", file.digest), 0o600, "file");
      wider(`tree (${which})`, join(store, "trees", digest), 0o600, "file");
      wider(`meta (${which})`, join(store, "meta", `${digest}.json`), 0o600, "file");
    }
    for (const entry of lock?.entries ?? []) {
      if (entry.kind !== "mcp_server") continue;
      let server: ReturnType<typeof readStoredServer>;
      try { server = readStoredServer(store, entry.digest); } catch (error) {
        // D-152: an unreadable blob is one named finding, not an abort of every doctor line; a
        // damaged tree record is not a blob and still answers with its own sentence and exit 5.
        if (!(error instanceof UnreadableBlobError)) throw error;
        note(`server ${entry.name} (${which}): ${error.message}; ${replayGuidance(adapterList, entry, which, surface)}`);
        unreplayable.add(`${which}:${entry.name}`);
        continue;
      }
      if (!server) { note(`server ${entry.name} (${which}): ${replayGuidance(adapterList, entry, which, surface)}`); unreplayable.add(`${which}:${entry.name}`); continue; }  // D-149: never silent-skip a corrupt stored server
      if (!commandFound(server.command)) note(`server ${entry.name} (${which}): command ${server.command} not found - the harness cannot launch it`);
    }
  }
  // P2-05: report what the store holds and what prune could free, read-only and never a finding.
  // Reachability mirrors prune: records named by either lock/trusted state, their blobs; a missing
  // record keeps every blob because the store cannot tell which ones it uses.
  {
    const namedDigests = new Set<string>();
    for (const which of ["user", "project"] as const) {
      for (const entry of roots.locks[which]?.entries ?? []) namedDigests.add(entry.digest);
      for (const record of trustedStates[which]?.records ?? []) namedDigests.add(record.digest);
      for (const claim of trustedStates[which]?.serverClaims ?? []) namedDigests.add(claim.artifactDigest);
    }
    const seenStores = new Set<string>();
    for (const which of scopes) {
      if (linkedProject && which === "project") continue;
      const root = stateRoot(surface, which);
      const key = canonicalPath(root);
      if (seenStores.has(key)) continue;
      seenStores.add(key);
      const store = join(root, "store");
      if (!existsSync(store)) { lines.push(`store (${which}): 0 bytes, 0 pruneable files (0 bytes)`); continue; }
      try {
        const held = listStore(store);
        let size = 0;
        for (const [sub, names] of [["meta", held.meta.map((d) => `${d}.json`)], ["trees", held.trees], ["blobs", held.blobs]] as const) {
          for (const name of names) {
            try { size += statSync(join(store, sub, name)).size; } catch { /* raced or vanished while measuring */ }
          }
        }
        const readable = new Set<string>();
        const reachable = new Set<string>();
        for (const digest of namedDigests) {
          let record: TreeRecord | null = null;
          try { record = readTreeRecordAt(store, digest); } catch { record = null; }
          if (!record) continue;
          readable.add(digest);
          for (const file of record) if (file.digest) reachable.add(file.digest);
        }
        const unreadable = (roots.locks[which]?.entries ?? []).some((entry) => !readable.has(entry.digest));
        const records = [
          ...held.meta.filter((digest) => !namedDigests.has(digest)).map((digest) => join(store, "meta", `${digest}.json`)),
          ...held.trees.filter((digest) => !namedDigests.has(digest)).map((digest) => join(store, "trees", digest)),
        ];
        const blobs = held.blobs.filter((digest) => !reachable.has(digest)).map((digest) => join(store, "blobs", digest));
        const doomed = unreadable ? records : [...records, ...blobs];
        let pruneableBytes = 0;
        for (const path of doomed) {
          try { pruneableBytes += statSync(path).size; } catch { /* vanished while measuring */ }
        }
        lines.push(`store (${which}): ${size} bytes, ${doomed.length} pruneable files (${pruneableBytes} bytes)`);
      } catch { /* unreadable store: the existing findings already say why */ }
    }
  }
  for (const state of ROW_STATES) lines.push(`${state} ${rows.filter((r) => r.state === state).length}`);
  // Unrelated servers in a shared config file are the person's entries, not foreign artifacts (D9).
  const configFiles = new Set(adapterList.flatMap((adapter) => scopes.map((which) => adapter.config?.(which, { home: surface.home, projectRoot: surface.projectRoot })?.file)).filter((f): f is string => f !== undefined));
  for (const path of new Set(rows.filter((row) => row.origin === "foreign" && !configFiles.has(row.path)).map((row) => row.path))) {
    note(`foreign: ${path} - the hub did not install this; the lock names nothing here, so no verb will touch it`);
  }
  if (scopes.includes("project")) {
    for (const row of rows) {
      if (row.scope !== "project" || row.origin !== "foreign" || row.kind === "mcp_server") continue;
      const adapter = adapterList.find((a) => a.id === row.harness);
      const site = adapter?.config?.("project", { home: surface.home, projectRoot: surface.projectRoot });
      if (!site || canonicalPath(site.file) !== canonicalPath(row.path)) continue;
      const entry = roots.locks.project?.entries.find((e) => e.name === row.name && e.kind === "mcp_server" && e.targets.includes(row.harness));
      if (!entry || projectServerProven(adapterList, surface, "project", entry, row.harness)) continue;
      note(`unclaimed: ${row.name} @ ${row.harness} - ${unclaimedGuidance(adapterList, entry, "project", surface)}`);
    }
  }
  const seen = new Set(rows.map((r) => r.path));
  const stale: { name: string; target: string; force: boolean; scope: Scope }[] = [];
  const staleSeen = new Set<string>();
  const reportedOutside = new Set<string>();
  for (const which of scopes) {
    const lock = roots.locks[which];
    for (const record of trustedStates[which]?.records ?? []) {
      if (seen.has(record.target) || staleSeen.has(record.target) || reportedOutside.has(record.target)) continue;
      const registered = isRegisteredSkillTarget(adapterList, surface, which, record.target);
      if (record.state === "intent") {
        if (!registered) { reportedOutside.add(record.target); note(`untrusted intent: ${record.target} - outside the registered adapter roots; left untouched`); }
        continue;
      }
      if (record.state !== "committed") continue;
      if (!registered && record.projectRoot !== undefined) continue;
      if (!registered) { reportedOutside.add(record.target); note(`untrusted record: ${record.target} - outside the registered adapter roots; left untouched`); continue; }
      const name = basename(record.target);
      const entry = lock?.entries.find((e) => e.kind === "skill" && e.name === name && e.digest === record.digest);
      if (!entry) continue;
      staleSeen.add(record.target);
      let provable = false;
      try {
        const recordTree = readTreeRecordAt(join(stateRoot(surface, which), "store"), entry.digest);
        const removingByDigest = new Set((recordTree ?? []).map((f) => f.path));
        provable = canReplaceWithoutForce(record.digest, record.target, entry.digest, false, removingByDigest).ok;
      } catch {
        provable = false;
      }
      stale.push({ name: entry.name, target: record.target, force: !provable, scope: which });
    }
  }
  for (const { name, target, force, scope } of stale) {
    const project = scope === "project" ? " --project" : "";
    lines.push(force
      ? `stale: ${target} - no adapter lists this root any more; remove ${name} --confirm --force${project}`
      : `stale: ${target} - no adapter lists this root any more; remove its artifact --confirm${project} takes it back`);
  }
  // A killed install leaves a temporary sibling, an uncommitted intent and no lock entry, so nothing
  // else in this verb can reach it: `ownership` calls those bytes foreign.
  const liveWriters = new Set(scopes.filter((which) => {
    if (linkedProject && which === "project") return false;
    const path = WRITER(lockPath(surface, which));
    return existsSync(path) && holderAlive(path);
  }));
  const interrupted = scopes.flatMap((which) => interruptedTemps(adapterList, surface, [which], liveWriters.has(which) ? 30_000 : 0));
  for (const path of interrupted) lines.push(`interrupted: ${path} - a killed install left this; the next install in this base clears it, or delete the directory`);
  const bad = rows.filter((r) => failingState(r.state));
  if (!bad.length && !stale.length && !interrupted.length && !findings && !modeNotes) { lines.push("nothing to repair"); return { code: EXIT.clean, lines }; }
  // D-79 (ticket 03 tail): a bare repair is advised only where bare repair would actually run.
  // Origin and state alone do not prove that: a committed record keeps the row hub/drift even for
  // a directory swapped in after the install, and bare repair refuses bytes somebody else wrote.
  // So a hub directory row stands or falls by the owner fingerprint itself, asked with the
  // committed record digest, the lock digest and the repairing path set - the same inputs repair
  // passes. An edited copy of ours stays bare through the fingerprint's owned branch (D-31); a
  // swapped or gained-file destination does not. Config rows keep the row's own two facts, and a
  // row the lock does not name falls back to them too.
  // ponytail: one destination read per bad row, here only; a shared helper if a third surface needs it.
  const committedDigest = (target: string): string | null => {
    for (const which of scopes) {
      const record = trustedStates[which]?.records.find((x) => x.target === target && x.state === "committed");
      if (record) return record.digest;
    }
    return null;
  };
  const provable = (r: MatrixRow): boolean => {
    if (r.origin !== "hub" || r.state === "unreadable") return false;
    const scope = r.scope ?? "user";
    if (r.kind === "mcp_server") {
      const entry = roots.locks[scope]?.entries.find((e) => e.name === r.name && e.kind === "mcp_server");
      if (!entry) return false;
      if (!r.path) return scope === "user" ? true : projectServerProven(adapterList, surface, scope, entry, r.harness);
      if (!projectServerProven(adapterList, surface, scope, entry, r.harness)) return false;
      let expected: ReturnType<typeof expectedEntries>;
      try { expected = expectedEntries(adapterList, entry, scope, surface); } catch { return false; }
      const site = expected?.find(({ site: s }) => s.file === r.path);
      if (!expected || !site) return false;
      try {
        const entries = readConfigEntries(site.site);
        return !Object.hasOwn(entries, r.name) || sameJson(entries[r.name], site.value);
      } catch { return false; }
    }
    if (!r.path) return true;
    if (repointedDestination(surface, scope, trustedStates[scope], r.name, [r.path])?.present) return false;
    const digest = roots.locks[scope]?.entries.find((e) => e.name === r.name)?.digest;
    if (!digest) return true;
    if (scope === "project") {
      // D8: project no-force repair requires a signed committed record and disk == record digest.
      const record = trustedStates.project?.records.find((x) => x.state === "committed" && canonicalPath(x.target) === canonicalPath(r.path));
      if (!record || record.digest !== digest) return false;
      try {
        if (lstatSync(r.path).isSymbolicLink()) return false;
        return treeDigest(readTree(r.path, TREE_CEILING)) === record.digest;
      } catch { return false; }
    }
    let record: TreeRecord | null;
    try { record = readTreeRecordAt(join(stateRoot(surface, scope), "store"), digest); } catch { return true; }
    if (!record) return true;
    try {
      return canReplaceWithoutForce(committedDigest(r.path), r.path, digest, false, new Set(record.map((f) => f.path))).ok;
    } catch {
      return false;
    }
  };
  for (const r of bad) {
    const entry = roots.locks[r.scope ?? "user"]?.entries.find((e) => e.name === r.name && e.kind === "mcp_server");
    if (r.kind === "mcp_server" && r.scope === "project" && (!entry || !projectServerProven(adapterList, surface, "project", entry, r.harness))) {
      const guide = entry ? unclaimedGuidance(adapterList, entry, "project", surface) : `the entry is unclaimed; reinstall ${r.name} from the original source with installagents install --force --confirm after removing any unowned manual entry, or manually remove ${r.name} from the config file`;
      lines.push(`${r.state}: ${r.name} @ ${r.harness} - ${guide}`);
      continue;
    }
    // D-153: repair refuses a stored manifest the store cannot replay even with --confirm, so
    // advising it would send the person to a dead end; reinstall is the way back.
    if (unreplayable.has(`${r.scope ?? "user"}:${r.name}`)) {
      if (r.kind === "mcp_server") {
        const entry = roots.locks[r.scope ?? "user"]?.entries.find((e) => e.name === r.name && e.kind === "mcp_server");
        const guide = entry ? replayGuidance(adapterList, entry, r.scope ?? "user", surface) : `the store cannot replay its manifest; reinstall ${r.name} from the original source with installagents install --force --confirm after removing any unowned manual entry, or manually remove ${r.name} from the config file`;
        lines.push(`${r.state}: ${r.name} @ ${r.harness} - ${guide}`);
      } else {
        lines.push(`${r.state}: ${r.name} @ ${r.harness} - the store cannot replay its tree; reinstall it from a source`);
      }
      continue;
    }
    const advice = older.get(`${r.scope ?? "user"}:${r.name}`);
    if (advice) { lines.push(`${r.state}: ${r.name} @ ${r.harness} - ${advice}`); continue; }
    const proven = provable(r);
    if (r.kind === "mcp_server" && !proven) {
      lines.push(`${r.state}: ${r.name} @ ${r.harness} - run ${forceRepairCommand(r.name, r.scope ?? "user")}`);
    } else {
      lines.push(`${r.state}: ${r.name} @ ${r.harness} - run repair ${r.name} --confirm${proven ? "" : " --force"}${r.scope === "project" ? " --project" : ""}`);
    }
    if (!proven) lines.push(`cannot prove ${r.path || r.name} is ours - the hub cannot prove the destination is its own; --force replaces it anyway`);
  }
  // D-103: a pass whose only finding is a temp file answered 1 (`missing`), and nothing was missing.
  // A finding is something to act on, which is the code `drift` already means for temp and stale.
  // R3 (D-119): that drift class is stale lock, temp, stale record, interrupted sibling, server
  // command and foreign destination — never a wider mode, which is a note (`modeNote`) and falls
  // through to `missing` when it is the only thing wrong.
  return { code: bad.some((r) => r.state === "drift") || stale.length || interrupted.length || findings ? EXIT.drift : EXIT.missing, lines };
}

/**
 * A destination is the hub's only when something says so for that exact path: a committed record in
 * the dated state. A name is not a claim: `.claude/skills/x` may exist while the lock's `x` only ever
 * reached `.agents/skills/x`, and overwriting it would take somebody else's directory (finding 7).
 *
 * Rule 25, the one exception: a destination the state holds no record of but whose bytes the lock's
 * matching entry vouches for (same harness, same digest) is a version-1 install, reconciled here so
 * the operator can still reinstall or repair it. A destination with no record and no such entry is
 * somebody else's: exit 2 and write nothing. Drifted bytes of an owned destination stay replaceable:
 * that is "changed", the same code, because the destination is already the hub's and replacing it
 * takes nothing from anybody.
 */
export function findBlockingDest(
  dests: { dest: string; id: string }[],
  lock: Lockfile,
  state: UserState | null,
  newDigest: string,
  force: boolean,
  owned: ReadonlySet<string>,
  trustLock = true,
): { dest: string; id: string; verdict?: string[] } | null {
  for (const { dest, id } of dests) {
    if (!pathPresent(dest)) continue;
    // D-79: the record alone no longer opens the door; the predicate reads the disk itself, with
    // the same force and path set the second gate uses, so an edited copy of ours (D-31) still
    // installs and a swapped destination still refuses. A destination in the state or vouched for
    // by the lock carries the predicate verdict so install prints fingerprint wording.
    const committed = committedAt(state, dest);
    if (!committed) {
      const previous = trustLock ? lock.entries.find((e) => dest.endsWith(`/${e.name}`) && e.targets.includes(id) && e.digest === newDigest) : undefined;
      if (!previous) {
        if (!force) return { dest, id };
        // A4: force may replace an unrecorded destination's shape (dir/file/symlink), never a special file.
        const verdict = canReplaceWithoutForce(null, dest, newDigest, true);
        if (!verdict.ok) return { dest, id, verdict: verdict.lines };
        continue;
      }
      let vouched = false;
      try { vouched = treeDigest(readTree(dest, TREE_CEILING)) === newDigest; } catch { vouched = false; }
      if (vouched) continue;
      const verdict = canReplaceWithoutForce(null, dest, newDigest, force, owned);
      if (!verdict.ok) return { dest, id, verdict: verdict.lines };
      continue;
    }
    const verdict = canReplaceWithoutForce(committed.digest, dest, newDigest, force, owned);
    if (!verdict.ok) return { dest, id, verdict: verdict.lines };
  }
  return null;
}

// C2.7: `writeAtomic` writes `<dest>.<pid>.tmp` and removes it only when its own catch runs; a SIGKILL
// between the write and the rename leaves it, and nothing swept them. Called only while the writer
// lock is held, which is what makes "no live writer owns this" true rather than a guess.
export function sweepTemps(surface: Surface, scopes: readonly Scope[]): number {
  let removed = 0;
  for (const scope of scopes) {
    const dir = stateRoot(surface, scope);
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }   // no root yet: nothing was killed there
    for (const name of names) {
      if (!name.endsWith(".tmp")) continue;
      try { rmSync(join(dir, name), { force: true }); removed++; } catch { /* another writer's file */ }
    }
  }
  return removed;
}

// C2.10: a kill between `materialize` and `commitIntent` leaves bytes on disk and an `intent` record
// nothing ever settles. `doctor` counted it; `remove` refused the bytes as "not ours". Every
// transaction now settles it: the intent's bytes are the bytes the intent names, so it is committed;
// a destination that is gone, or that holds something else, has its record dropped rather than left
// as a claim with nothing behind it. Runs beside `sweepTemps`, under the same writer lock.
export function settleIntents(surface: Surface, scope: Scope, _store?: Store, adapterList?: readonly Adapter[]): number {
  const trusted = readTrustedState(surface, scope);
  if (!trusted.exists) return 0;
  const state: UserState = { ...trusted.state, records: [...trusted.state.records] };
  let changed = false;
  let settled = 0;
  const recovered: { record: StateRecord; at: string }[] = [];
  for (const record of [...state.records]) {
    if (record.state !== "intent") continue;
    // Untrusted legacy intents outside the registered adapter roots stay untouched (D8).
    if (adapterList && !isRegisteredSkillTarget(adapterList, surface, scope, record.target)) continue;
    let matches = false;
    try {
      matches = existsSync(record.target) && treeDigest(readTree(record.target, TREE_CEILING)) === record.digest;
    } catch {
      matches = false;
    }
    // A server's intent names a config file, not a tree, so the digest check does not apply to it.
    const present = existsSync(record.target);
    if (matches) {
      const at = new Date().toISOString();
      state.records = state.records.map((r) => r === record ? { ...r, state: "committed" as const, at } : r);
      recovered.push({ record, at });
      changed = true;
      settled++;
      continue;
    }
    if (!present) {
      state.records = state.records.filter((r) => r !== record);
      changed = true;
      settled++;
    }
  }
  if (changed) writeTrustedState(surface, scope, state, { identity: trusted.identity });
  for (const { record, at } of recovered) {
    // §3.3: a write that committed and never told the journal gets its line here, with the
    // transaction's own instant — so the trail is whole even though no verb ran to complete it.
    const entry = readLock(lockPath(surface, scope))?.entries.find((e) => record.target.endsWith(`/${e.name}`));
    appendEvent(surface, scope, {
      verb: "recovered", name: entry?.name ?? basename(record.target), digest: record.digest,
      targets: entry?.targets ?? [], at: record.at ?? at, source: entry?.source,
    });
  }
  // §3.3's other half, after the intents above have their lines: a committed write whose append never
  // landed gets one `recovered` line, and the digest it names is what makes the next pass append none.
  settleJournal(surface, scope);
  return settled;
}

/**
 * A `SIGKILL` between `writeAtomic` and its rename leaves `<base>/.hub-<name>.<pid>` behind. A base
 * that is not a directory, or a path that vanishes between the two reads, is a state the matrix
 * already reports — not this scan's failure to raise.
 */
export function interruptedTemps(adapterList: readonly Adapter[], surface: Surface, scopes: readonly Scope[], minAgeMs = 30_000): string[] {
  const found: string[] = [];
  for (const adapter of adapterList) {
    for (const scope of scopes) {
      for (const target of adapter.targets(scope, surface) as InstallTarget[]) {
        if (!existsSync(target.base)) continue;
        let names: string[];
        try {
          if (!statSync(target.base).isDirectory()) continue;
          names = readdirSync(target.base);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.startsWith(".hub-")) continue;
          const path = join(target.base, name);
          try {
            if (minAgeMs > 0 && Date.now() - statSync(path).mtimeMs < minAgeMs) continue;
          } catch {
            continue;
          }
          found.push(path);
        }
      }
    }
  }
  return [...new Set(found)];
}


class DecisionError extends Error {
  constructor(readonly decision: Decision) { super(decision.lines.join("\n")); }
}

/**
 * D-281: a shared root pins one digest per name for the user and for every project. Once a
 * `--project` write marked the name, a write that changes the digest must rewrite every copy still
 * there, or the ones left behind can never be verified, updated or removed again.
 */
function refuseStrandedCopy(adapterList: readonly Adapter[], surface: Surface, scope: Scope, state: UserState, name: string, previous: LockEntry | undefined, digest: string, written: readonly string[]): void {
  if (!previous) return;
  const marking = projectMark(surface, scope).projectRoot !== undefined;
  const marked = previous.kind === "mcp_server"
    ? (state.serverClaims ?? []).some((c) => c.name === name && c.projectRoot !== undefined)
    : state.records.some((r) => r.state === "committed" && basename(r.target) === name && r.projectRoot !== undefined);
  if (marking && !marked) {
    const opts = { home: surface.home, projectRoot: surface.projectRoot };
    const missing: string[] = [];
    for (const id of previous.targets) {
      const adapter = adapterList.find((a) => a.id === id);
      if (!adapter) continue;
      let held: boolean;
      if (previous.kind === "mcp_server") {
        held = (state.serverClaims ?? []).some((c) => c.name === name && c.adapterId === id);
      } else {
        const dests = new Set([...adapter.targets("user", opts), ...adapter.targets("project", opts)].map((t) => canonicalTarget(join(t.base, name))));
        held = state.records.some((r) => r.state === "committed" && basename(r.target) === name && dests.has(canonicalTarget(r.target)));
      }
      if (!held) missing.push(id);
    }
    if (missing.length) throw new DecisionError({ code: EXIT.needsHuman, lines: missing.map((id) => `refused: ${name} is installed for ${id} with no record of where; run installagents repair ${name} --confirm, then retry`) });
  }
  if (previous.digest === digest) return;
  let holders: { at: string; projectRoot?: string; there: () => boolean }[];
  if (previous.kind === "mcp_server") {
    holders = (state.serverClaims ?? []).filter((c) => c.name === name).flatMap((c) => {
      const scope: Scope = c.projectRoot === undefined ? "user" : "project";
      const site = adapterList.find((a) => a.id === c.adapterId)?.config?.(scope, { home: surface.home, projectRoot: c.projectRoot ?? surface.projectRoot });
      // An unmarked claim away from the user's own config is D-225's home project claim: left alone.
      if (!site || siteKey(site) !== c.siteFile) return [];
      return [{ at: c.siteFile, ...(c.projectRoot === undefined ? {} : { projectRoot: c.projectRoot }), there: () => {
        if (c.artifactDigest === digest || written.includes(c.siteFile)) return false;
        try { return Object.hasOwn(readConfigEntries(site), name); } catch { return true; }
      } }];
    });
    if (!marking && !(state.serverClaims ?? []).some((c) => c.name === name && c.projectRoot !== undefined)) return;
  } else {
    const records = state.records.filter((r) => r.state === "committed" && basename(r.target) === name);
    if (!marking && !records.some((r) => r.projectRoot !== undefined)) return;
    holders = records.map((r) => ({ at: r.target, ...(r.projectRoot === undefined ? {} : { projectRoot: r.projectRoot }), there: () => r.digest !== digest && !written.includes(canonicalTarget(r.target)) && pathPresent(r.target) }));
  }
  const left = holders.filter((h) => h.there());
  if (!left.length) return;
  const hint = restoreLinkHint(surface, markedRoots(state, name));
  throw new DecisionError({ code: EXIT.needsHuman, lines: left.map((h) =>
    `refused: ${name} is also installed at ${h.at}, and this write would leave that copy at another version; run installagents remove ${name}${h.projectRoot === undefined ? "" : " --project"} --confirm${h.projectRoot === undefined ? "" : ` in ${h.projectRoot}`}, retry this command, then install it there again${hint}`) });
}

function refusePartialInstallContentChange(
  verb: "install" | "update",
  scope: Scope,
  name: string,
  previous: LockEntry | undefined,
  targets: readonly string[],
  digest: string,
): void {
  if (verb !== "install" || !previous || previous.digest === digest) return;
  const missing = previous.targets.filter((id) => !targets.includes(id));
  if (missing.length === 0) return;
  const all = previous.targets.join(",");
  throw new DecisionError({
    code: EXIT.needsHuman,
    lines: [
      `${name} is already installed for ${previous.targets.join(", ")}; install cannot replace its content for only ${targets.join(", ")}`,
      `name every recorded harness (--target ${all}) to replace the content from this directory, or run installagents update ${name}${scope === "project" ? " --project" : ""} --confirm to update from the recorded source`,
    ],
  });
}

interface TxEntryInput extends Omit<PendingEntry, "stageSlot" | "backupSlot" | "restoreSlot" | "trashSlot"> {
  files?: TreeFile[];
  bytes?: string;
  /** D-39: a config entry's own before and after digests, which the approval binds. */
  sides?: { before: string | null; after: string | null };
}

interface TxPlan {
  artifactKind: "skill" | "mcp_server";
  /** D3: whether the caller asked to replace bytes the hub cannot prove it wrote. */
  force?: boolean;
  lockAfter: Lockfile;
  recordsAfter: StateRecord[];
  claimsAfter: ServerClaim[];
  /** Config origins this transaction records, or drops with null; saved only on commit. */
  configOrigins?: Record<string, ConfigOrigin | null>;
  entries: TxEntryInput[];
  journal: { verb: "install" | "remove" | "repair" | "update"; name: string; targets: readonly string[]; digest?: string; source?: string };
  /** Re-hash captured input bytes before anything is staged; a source changed mid-install refuses. */
  verifySource?: () => void;
  /** Store writes happen only after the signed pending record is durable. */
  writeStore?: () => void;
}

/** The serializable preview a person confirms before a transaction executes. */
export interface TransactionReplacement {
  target: string;
  adapterId: string;
  targetKind: "skill" | "config";
  before: string;
  after: string;
  beforeDigest: string | null;
  afterDigest: string | null;
  summary: string;
}

export interface TransactionPlanInfo {
  verb: "install" | "remove" | "repair" | "update";
  kind: "skill" | "mcp_server";
  name: string;
  scope: Scope;
  targets: string[];
  destinations: string[];
  /** Paths a skill tree would write; absent when the plan writes no tree. */
  files?: string[];
  /** The executable ones among them; absent when there are none. */
  executables?: string[];
  source?: string;
  digest?: string;
  force: boolean;
  replacements: TransactionReplacement[];
}

/** D3: sha256 over canonical JSON of the complete preview. */
export function planDigest(plan: TransactionPlanInfo | unknown): string {
  return sha256Hex(stable(plan));
}

export const RECOVERED_NOTE = "note: recovered previously interrupted work before this plan; the recovered state is already on disk";

export type PlanInfo = TransactionPlanInfo & { planDigest: string; recovered?: boolean };

/** D-235: one line per distinct change, naming every adapter it applies to, so copies of a skill do not fill the dialog. */
function replacementLines(replacements: TransactionPlanInfo["replacements"]): string[] {
  const changes = new Map<string, string[]>();
  for (const r of replacements) {
    const change = `${r.targetKind}, before ${r.beforeDigest ?? "unhashed"}, after ${r.afterDigest ?? "absent"}`;
    const key = JSON.stringify([r.summary, change]);
    changes.set(key, [...(changes.get(key) ?? []), r.adapterId]);
  }
  return [...changes].map(([key, ids]) => {
    const [summary, change] = JSON.parse(key) as [string, string];
    return `replacement: ${summary} (adapter ${[...new Set(ids)].join(", ")}, ${change})`;
  });
}

/** A bounded dialog line of names. These lines go last, so a long tree cannot hide any other line. */
function nameList(label: string, names: readonly string[]): string {
  const shown: string[] = [];
  for (const raw of names) {
    const safe = previewSafe(raw);
    const name = safe.length > 60 ? `...${safe.slice(-57)}` : safe;
    if ([...shown, name].join(", ").length > 160) break;
    shown.push(name);
  }
  const rest = names.length - shown.length;
  return `${label}: ${[...shown, ...(rest ? [`and ${rest} more`] : [])].join(", ")}`;
}

/** The native OS dialog's request for a planned transaction: summary, digest and bounded detail. */
export function osRequestForPlan(plan: PlanInfo, update?: Decision["update"], canonicalSource?: string, server?: McpServer, includeRecoveredNote = false): OsApprovalRequest {
  return {
    verb: plan.verb,
    name: plan.name,
    scope: plan.scope,
    digest: plan.planDigest,
    summary: `${plan.verb} ${plan.kind} ${plan.name} in ${plan.scope}`,
    detail: [
      ...(includeRecoveredNote && plan.recovered ? [RECOVERED_NOTE] : []),
      `targets: ${plan.targets.join(", ") || "none"}`,
      `destinations: ${plan.destinations.join(", ") || "none"}`,
      `source: ${canonicalSource ?? plan.source ?? "not applicable"}`,
      ...(update ? [`from: ${update.from || "absent"}`, `to: ${update.to || "absent"}`] : []),
      `force: ${plan.force}`,
      ...(plan.files?.length ? [`files: ${plan.files.length}, ${plan.executables?.length ?? 0} executable`] : []),
      ...replacementLines(plan.replacements),
      ...(plan.executables?.length ? [nameList("executable files", plan.executables)] : []),
      ...(plan.files?.length ? [nameList("file names", plan.files)] : []),
    ],
    ...(server ? { launch: [launchEntry(server, plan.scope)] } : {}),
  };
}

/**
 * D-39: what a person approves for one destination. A config file belongs to someone else and changes
 * while the dialog is open, so it is bound by this server's entry; a skill by its whole tree.
 */
function approvedSides(entry: TxEntryInput): Pick<TransactionReplacement, "before" | "after" | "beforeDigest" | "afterDigest"> {
  if (entry.sides) {
    const { before, after } = entry.sides;
    return { before: before === null ? "absent" : "entry", after: after === null ? "absent" : "entry", beforeDigest: before, afterDigest: after };
  }
  return {
    before: entry.before.kind,
    after: entry.after.kind,
    beforeDigest: entry.before.kind === "absent" ? null : entry.before.digest,
    afterDigest: entry.after.kind === "absent" ? null : entry.after.digest,
  };
}

function transactionPlanInfo(plan: TxPlan, scope: Scope): PlanInfo {
  // Two entries on one path are signed and then refused on every recovery, which locks the scope.
  const seen = new Set<string>();
  for (const entry of plan.entries) {
    const key = canonicalTarget(entry.target);
    if (seen.has(key)) throw new StoreError(`refused: two harnesses write the same file through a link at ${entry.target}; name one of them`);
    seen.add(key);
  }
  const written = plan.entries.flatMap((entry) => entry.files ?? []);
  const files = [...new Set(written.map((f) => f.path))];
  const executables = [...new Set(written.filter((f) => f.executable).map((f) => f.path))];
  const info: TransactionPlanInfo = {
    verb: plan.journal.verb,
    kind: plan.artifactKind,
    name: plan.journal.name,
    scope,
    targets: [...new Set(plan.journal.targets)],
    destinations: plan.entries.map((entry) => entry.target),
    ...(files.length ? { files } : {}),
    ...(executables.length ? { executables } : {}),
    ...(plan.journal.source !== undefined ? { source: plan.journal.source } : {}),
    ...(plan.journal.digest !== undefined ? { digest: plan.journal.digest } : {}),
    force: plan.force ?? false,
    replacements: plan.entries.map((entry) => {
      const sides = approvedSides(entry);
      return { target: entry.target, adapterId: entry.adapterId, targetKind: entry.targetKind, ...sides, summary: `${sides.before} -> ${sides.after}` };
    }),
  };
  return { ...info, planDigest: planDigest(info) };
}

function planPreviewLines(plan: PlanInfo): string[] {
  return [
    ...(plan.recovered ? [RECOVERED_NOTE] : []),
    `plan: ${plan.verb} ${plan.kind} ${plan.name} in ${plan.scope} (${plan.destinations.join(", ") || "no destinations"})`,
    ...plan.replacements.map((r) => `  ${r.target}: ${r.summary} (${r.beforeDigest ?? "unhashed"} -> ${r.afterDigest ?? "absent"})`),
    `  plan digest ${plan.planDigest}`,
  ];
}

export interface PlannedTransaction {
  info: PlanInfo;
  plan: TxPlan;
}

/**
 * D3 plan-only step. An absent scope root is never created, locked or opened; an existing root is
 * locked and an authenticated pending transaction is recovered before the plan is computed fresh.
 */
export async function planTransaction(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  prepare: (state: UserState, lock: Lockfile | null, identity: AuthIdentity, key: Buffer) => Promise<TxPlan> | TxPlan,
): Promise<PlannedTransaction> {
  const identity = resolveAuthIdentity(surface, scope);
  const root = identity.stateRoot;
  // Refuse untrusted metadata before a preview even publishes its writer lock.
  readTrustedState(surface, scope);
  const planFrom = async (state: UserState, lock: Lockfile | null, key: Buffer): Promise<PlannedTransaction> => {
    const plan = await prepare(state, lock, identity, key);
    return { info: transactionPlanInfo(plan, scope), plan };
  };
  if (!existsSync(root)) {
    const trusted = readTrustedState(surface, scope);
    return planFrom(trusted.state, readLock(lockPath(surface, scope)), Buffer.alloc(0));
  }
  return withScopeWriterLock(lockPath(surface, scope), scope, async () => {
    let trusted = readTrustedState(surface, scope);
    if (!trusted.state.pending) return planFrom(trusted.state, readLock(lockPath(surface, scope)), Buffer.alloc(0));
    const key = ensureAuthKey(trusted.identity);
    const recovered = await recoverPending(adapterList, surface, scope, trusted.identity, key, trusted.state);
    trusted = { ...trusted, state: recovered, exists: true };
    if (trusted.state.pending) throw new StoreError("the pending transaction could not be cleared; inspect installagents doctor before retrying");
    const planned = await planFrom(trusted.state, readLock(lockPath(surface, scope)), key);
    return { plan: planned.plan, info: { ...planned.info, recovered: true } };
  });
}

/**
 * D11/D13: recover an interrupted transaction while the caller already holds this scope's writer lock.
 * Never locks, never creates a root without a pending transaction, and leaves an unclearable pending in
 * place for `doctor` instead of pretending the scope is ready for a new write.
 */
export async function recoverPendingUnderLock(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
): Promise<boolean> {
  const identity = resolveAuthIdentity(surface, scope);
  if (!existsSync(identity.stateRoot)) return false;
  const trusted = readTrustedState(surface, scope);
  if (!trusted.state.pending) return false;
  const key = ensureAuthKey(trusted.identity);
  const recovered = await recoverPending(adapterList, surface, scope, trusted.identity, key, trusted.state);
  if (recovered.pending) throw new StoreError("the pending transaction could not be cleared; inspect installagents doctor before retrying");
  return true;
}

/**
 * D-227: a verb finishes or rolls back a killed write before it reads the lock or a config file that write
 * left half done. Takes the writer lock only when a record is pending; true when it recovered one.
 */
export async function recoverBeforeRead(adapterList: readonly Adapter[], surface: Surface, scope: Scope): Promise<boolean> {
  if (scope === "project" && projectStateLink(surface)) readTrustedState(surface, scope);
  if (!existsSync(resolveAuthIdentity(surface, scope).stateRoot)) return false;
  if (!readTrustedState(surface, scope).state.pending) return false;
  // False again when a live writer finished the record while this call waited for the lock.
  return withScopeWriterLock(lockPath(surface, scope), scope, () => recoverPendingUnderLock(adapterList, surface, scope));
}

/** Run a verb after recovery, and say in its answer that recovery ran, preview or not. */
async function afterRecovery(adapterList: readonly Adapter[], surface: Surface, scope: Scope, verb: () => Promise<Decision>): Promise<Decision> {
  let recovered: boolean;
  try { recovered = await recoverBeforeRead(adapterList, surface, scope); }
  catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [(error as Error).message] };
  }
  return markRecoveredAnswer(await verb(), recovered);
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Read a regular file without following a symlink swapped in at the last moment. */
function readFileNoFollow(path: string): Buffer {
  const fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
  try {
    if (!fstatSync(fd).isFile()) throw new StoreError("not a regular file: " + path);
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

type PathKind = "dir" | "file" | "symlink" | "other";
type PathInfo = { present: false } | { present: true; kind: PathKind; digest?: string };

function kindOf(path: string): { present: false } | { present: true; kind: PathKind } {
  let info;
  try { info = lstatSync(path); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { present: false };
    throw error;
  }
  if (info.isSymbolicLink()) return { present: true, kind: "symlink" };
  if (info.isDirectory()) return { present: true, kind: "dir" };
  if (info.isFile()) return { present: true, kind: "file" };
  return { present: true, kind: "other" };
}

/**
 * `recorded` is the digest a recovery compares with. An earlier build counted Python caches in it (D-47), so a
 * directory that is exactly that tree, caches included, answers with it. A new record never passes it.
 */
function hashPath(path: string, recorded?: string | null): PathInfo {
  const k = kindOf(path);
  if (!k.present) return k;
  if (k.kind === "symlink") return { present: true, kind: "symlink", digest: sha256Hex(readlinkSync(path)) };
  if (k.kind === "dir") {
    const digest = treeDigest(readTree(path, TREE_CEILING));
    // A whole-tree read that fails (an unreadable cache, a tree over the ceiling) is not the older digest.
    const olderDigest = (): string | undefined => { try { return treeDigest(readTree(path, TREE_CEILING, false, true)); } catch { return undefined; } };
    const older = !!recorded && digest !== recorded && olderDigest() === recorded;
    return { present: true, kind: "dir", digest: older ? recorded : digest };
  }
  if (k.kind === "file") return { present: true, kind: "file", digest: sha256Hex(readFileNoFollow(path)) };
  return { present: true, kind: "other" };
}

function pathMatchesBefore(path: string, before: PendingEntry["before"]): boolean {
  if (before.kind === "absent") return !kindOf(path).present;
  if (before.digest === null) {
    const k = kindOf(path);
    return k.present && k.kind === before.kind;
  }
  const info = hashPath(path, before.digest);
  return info.present && info.kind === before.kind && info.digest === before.digest;
}

function skillBeforeAt(dest: string, force: boolean): PendingEntry["before"] {
  const k = kindOf(dest);
  if (!k.present) return { kind: "absent" };
  const info = lstatSync(dest);
  const mode = info.mode & 0o777;
  if (k.kind === "symlink") {
    const linkTarget = readlinkSync(dest);
    return { kind: "symlink", digest: sha256Hex(linkTarget), mode, linkTarget };
  }
  if (k.kind === "dir") {
    try { return { kind: "dir", digest: treeDigest(readTree(dest, TREE_CEILING)), mode }; }
    catch (error) { if (!force) throw error; return { kind: "dir", digest: null, mode }; }
  }
  if (k.kind === "file") {
    try { return { kind: "file", digest: sha256Hex(readFileSync(dest)), mode }; }
    catch (error) { if (!force) throw error; return { kind: "file", digest: null, mode }; }
  }
  throw new StoreError("refused: " + dest + " is a special file this hub cannot replace");
}

function configBeforeInput(rendered: { before: string | null; mode: number; beforeDigest: string | null }): PendingEntry["before"] {
  if (rendered.before === null) return { kind: "absent" };
  return { kind: "file", digest: rendered.beforeDigest!, mode: rendered.mode };
}

function insideRoot(path: string, root: string): boolean {
  return path === root || (root === "/" ? path.startsWith("/") : path.startsWith(root + "/"));
}

/** Flush one directory's entries after a rename, unlink or mkdir. */
function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function syncParent(path: string): void { syncDir(dirname(path)); }

/** Materialized files are written by adapters without fsync; stage and backups must be whole before cutover. */
function syncTree(path: string): void {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info || info.isSymbolicLink()) return;
  if (info.isDirectory()) {
    for (const name of readdirSync(path)) syncTree(join(path, name));
    syncDir(path);
  } else if (info.isFile()) {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}

/** A destination keeps its leaf name; aliases of its parent resolve to one canonical shared path. */
function canonicalTarget(path: string): string {
  return join(canonicalPath(dirname(path)), basename(path));
}

/**
 * D-241: the committed record at `dest` that was written there. A record that names another real
 * directory was written through a link, so it says nothing about where `dest` leads now.
 */
function committedAt(state: UserState | null, dest: string): StateRecord | undefined {
  return state?.records.find((r) => canonicalTarget(r.target) === canonicalTarget(dest) && r.state === "committed" && (r.real === undefined || r.real === canonicalTarget(dest)));
}

/** D-241: a copy at a destination reached through a link may be another root's, so only a plain copy counts. */
function holdsPlainBytes(surface: Surface, scope: Scope, dest: string, digest: string): boolean {
  if (!pathPresent(dest) || canonicalTarget(dest) !== join(canonicalPath(surface.home), relative(surface.home, dest))) return false;
  try { return holdsBytes(dest, digest, join(stateRoot(surface, scope), "store")); } catch { return false; }
}

/**
 * D-241: the first of `dests` that leads where the hub never wrote `name`, or null; one that holds something wins over one that does not.
 * A record from an older build says nothing about where it wrote, so it alone never refuses (D-47).
 */
function repointedDestination(surface: Surface, scope: Scope, state: UserState | null, name: string, dests: readonly string[]): { dest: string; was: string; now: string; present: boolean } | null {
  const here = canonicalPath(scope === "project" ? surface.projectRoot : surface.home);
  const written = (state?.records ?? []).filter((r) => r.state === "committed" && basename(r.target) === name && (r.projectRoot === undefined || r.projectRoot === here));
  const known = written.filter((r) => r.real !== undefined);
  if (!known.length) return null;
  const places = new Set(written.map((r) => r.real ?? canonicalTarget(r.target)));
  let absent: { dest: string; was: string; now: string; present: boolean } | null = null;
  for (const dest of dests) {
    const now = canonicalTarget(dest);
    if (places.has(now)) continue;
    const was = (known.find((r) => r.target === dest) ?? known[0]!).real!;
    const at = { dest, was: dirname(was), now: dirname(now) };
    if (pathPresent(dest)) return { ...at, present: true };
    absent ??= { ...at, present: false };
  }
  return absent;
}

/** Every destination the harnesses `ids` name for `name`, before shared ones are written once. */
function skillDests(adapterList: readonly Adapter[], surface: Surface, scope: Scope, name: string, ids: readonly string[]): string[] {
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  return ids.flatMap((id) => adapterList.find((a) => a.id === id)?.targets(scope, opts).map((t) => join(t.base, name)) ?? []);
}

function repointedLine(at: { dest: string; was: string; now: string }, verb: string, force: boolean): string {
  const what = `${at.dest} now leads into ${at.now}, not ${at.was} where the hub wrote it`;
  return force
    ? `replacing at a moved destination: ${what}`
    : `refused: ${what}; nothing was changed. Point the link back to ${at.was}, or, if you moved it, run ${verb} with --force on the command line (a tool call has no force)`;
}

function vacatedLine(at: { dest: string; was: string }): string {
  return `note: ${at.dest} no longer leads into ${at.was}, where the hub wrote it; nothing is there to replace`;
}

function missingParentDirs(targets: readonly string[], surface: Surface, scope: Scope): { path: string; created: boolean }[] {
  const roots = scope === "user" ? [...new Set([resolve(surface.home), canonicalPath(surface.home)])] : [canonicalPath(resolve(surface.projectRoot))];
  const missing = new Set<string>();
  for (const target of targets) {
    let dir = dirname(target);
    // Shared roots carry canonical targets; user-private roots keep the spelling the person configured.
    const root = roots.find((r) => insideRoot(dir, r));
    if (root === undefined) throw new StoreError("refused: destination parent " + dir + " is outside the " + scope + " root " + roots[0]);
    while (dir !== root) {
      const present = kindOf(dir).present;
      if (present) {
        let info;
        try { info = statSync(dir); } catch { throw new StoreError("refused: " + dir + " is a dangling link or not a directory"); }
        // A user dot-directory may be a symlink to dotfiles outside the lexical home (e.g. ~/.claude).
        const resolved = canonicalPath(dir);
        if (!info.isDirectory() || (scope === "project" && !insideRoot(resolved, root))) throw new StoreError("refused: " + dir + " is not a directory inside " + root);
        if (scope === "project" && !insideRoot(dir, root)) throw new StoreError("refused: destination parent " + dir + " is outside the project root " + root);
        break;
      }
      missing.add(dir);
      const parent = dirname(dir);
      if (parent === dir || !insideRoot(parent, root)) throw new StoreError("refused: cannot create parents outside " + root);
      dir = parent;
    }
    const rootInfo = statSync(root, { throwIfNoEntry: false });
    if (scope !== "user" && !rootInfo?.isDirectory()) throw new StoreError("refused: the " + scope + " root " + root + " is not an existing directory");
  }
  return [...missing].sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b)).map((path) => ({ path, created: false }));
}

function slotPathFor(target: string, tx: string, kind: "s" | "b" | "r" | "t", index: number): string {
  return join(dirname(target), ".installagents-tx-" + tx + "-" + kind + String(index + 1));
}

function validatePendingForEngine(pending: StatePending, adapterList: readonly Adapter[], surface: Surface, scope: Scope): void {
  const bad = (why: string): Error => new UntrustedPendingError("the pending transaction is untrusted (" + why + "); inspect installagents doctor and recover manually");
  const seenTargets = new Set<string>();
  if (pending.entries.length) {
    try {
      validateParentDirs(pending.parentDirs, { surface, scope, targets: pending.entries.map((e) => e.target) });
    } catch (error) { throw bad((error as Error).message); }
  } else if (pending.parentDirs.length) throw bad("parentDirs without entries");
  const seenSlots = new Set<string>();
  pending.entries.forEach((entry, i) => {
    if (entry.artifact.name !== pending.artifact.name || entry.artifact.kind !== pending.artifact.kind) throw bad("entry artifact differs from the transaction artifact");
    const expectedKind = entry.artifact.kind === "skill" ? "skill" : "config";
    if (entry.targetKind !== expectedKind) throw bad("entry targetKind does not match its artifact");
    if (!trustedDestination(entry, { adapters: adapterList, surface, scope, lockBefore: pending.lockBefore, lockAfter: pending.lockAfter })) throw bad("entry destination is not a trusted " + entry.artifact.kind + " target");
    if (seenTargets.has(entry.target)) throw bad("duplicate entry target");
    seenTargets.add(entry.target);
    const expected: Record<"stageSlot" | "backupSlot" | "restoreSlot" | "trashSlot", string> = {
      stageSlot: slotPathFor(entry.target, pending.id, "s", i),
      backupSlot: slotPathFor(entry.target, pending.id, "b", i),
      restoreSlot: slotPathFor(entry.target, pending.id, "r", i),
      trashSlot: slotPathFor(entry.target, pending.id, "t", i),
    };
    for (const key of ["stageSlot", "backupSlot", "restoreSlot", "trashSlot"] as const) {
      const value = entry[key];
      if (value === null) continue;
      if (value !== expected[key]) throw bad(key + " is not the transaction's sibling slot");
      if (seenSlots.has(value)) throw bad("slot repeated");
      seenSlots.add(value);
    }
    if (entry.after.kind !== "absent" && entry.stageSlot !== expected.stageSlot) throw bad("missing stage slot");
    if (entry.before.kind !== "absent" && entry.backupSlot !== expected.backupSlot) throw bad("missing backup slot");
    if (entry.after.kind === "dir" && entry.trashSlot !== expected.trashSlot) throw bad("missing trash slot");
    if (entry.targetKind === "config" && entry.before.kind !== "absent" && entry.restoreSlot !== expected.restoreSlot) throw bad("missing restore slot");
  });
}

/** Write a transaction slot in place so a crash before cutover leaves the partial only in the tracked slot. */
function writeSlotFile(path: string, data: string | Buffer, mode: number): void {
  const fd = openSync(path, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW | fsConstants.O_WRONLY, 0o600);
  try {
    writeFileSync(fd, data);
    fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

function deleteSlot(path: string | null): void {
  if (!path || !kindOf(path).present) return;
  try { rmSync(path, { recursive: true, force: true }); }
  catch { makeRemovable(path); rmSync(path, { recursive: true, force: true }); }
}

function cleanupSlots(pending: StatePending): void {
  const slots = new Set<string>();
  const parents = new Set<string>();
  for (const entry of pending.entries) {
    for (const key of ["stageSlot", "backupSlot", "restoreSlot", "trashSlot"] as const) {
      const slot = entry[key];
      if (!slot) continue;
      if (slots.has(slot)) continue;
      slots.add(slot);
      parents.add(dirname(slot));
      deleteSlot(slot);
    }
  }
  for (const dir of parents) { try { syncDir(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; } }
}

function removeCreatedParentDirs(pending: StatePending): void {
  for (const dir of parentDirsToRemove(pending.parentDirs)) {
    try { rmdirSync(dir); syncParent(dir); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw error;
    }
  }
}

function clearPendingState(state: UserState): UserState {
  const next: UserState = { ...state, version: 1 };
  if (state.serverClaims === undefined) delete next.serverClaims;
  delete next.pending;
  return next;
}

function pathMatchesAfter(entry: PendingEntry, info: PathInfo): boolean {
  const after = entry.after;
  if (!info.present || after.kind === "absent") return false;
  return info.kind === after.kind && info.digest === after.digest;
}

/** Whether the file names `name` as a word of its own; a file that cannot be read counts as naming it. */
function mentions(path: string, name: string): boolean {
  try { return new RegExp(`(?<![\\w-])${name.replaceAll(".", "\\.")}(?![\\w-])`).test(readFileSync(path, "utf8")); }
  catch { return true; }
}

async function settleEntry(entry: PendingEntry): Promise<void> {
  try { return await settleEntryUnsafe(entry); }
  catch (error) {
    if (error instanceof StoreError && error.message.startsWith("cannot recover ")) throw error;
    throw new StoreError("cannot recover " + entry.target + ": " + (error instanceof Error ? error.message : String(error)));
  }
}
async function settleEntryUnsafe(entry: PendingEntry): Promise<void> {
  const conflict = (why: string): never => { throw new StoreError("cannot recover " + entry.target + ": " + why); };
  const beforeAbsent = entry.before.kind === "absent";
  const afterAbsent = entry.after.kind === "absent";
  const targetInfo = (): PathInfo => hashPath(entry.target, entry.after.kind === "absent" ? null : entry.after.digest);
  const removeAfter = (): boolean => {
    const info = targetInfo();
    if (!info.present) return true;
    if (!pathMatchesAfter(entry, info)) conflict("destination holds uncommitted bytes");
    if (entry.after.kind === "dir") {
      if (!entry.trashSlot) conflict("no trash slot for directory rollback");
      if (kindOf(entry.trashSlot!).present) conflict("trash slot is already occupied");
      renameSync(entry.target, entry.trashSlot!);
      syncParent(entry.target);
      return true;
    }
    if (entry.targetKind === "config" && !beforeAbsent) {
      // RestoreBelow replaces a config file atomically with the restore copy; never unlink first.
      return false;
    } else {
      unlinkSync(entry.target);
      syncParent(entry.target);
      return true;
    }
  };
  const restoreBefore = (): void => {
    if (beforeAbsent) { if (kindOf(entry.target).present) conflict("destination is occupied"); return; }
    const backup = entry.backupSlot;
    if (!backup) conflict("no backup slot");
    const backupInfo = kindOf(backup!);
    if (!backupInfo.present || backupInfo.kind !== entry.before.kind) conflict("backup is missing or has the wrong kind");
    if (entry.before.kind !== "absent" && entry.before.digest !== null) {
      const hashed = hashPath(backup!, entry.before.digest);
      if (!hashed.present || hashed.digest !== entry.before.digest) conflict("backup bytes do not match the recorded original");
    }
    if (entry.targetKind === "skill") {
      if (kindOf(entry.target).present) conflict("destination is occupied before restore");
      // chmod follows a symlink; a symlink is restored by rename alone and its referent is never touched.
      restoreBackup(backup!, entry.target, entry.before.kind === "dir" || entry.before.kind === "file" ? (entry.before.mode ?? null) : null);
      syncParent(entry.target);
      return;
    }
    if (entry.before.kind === "absent" || entry.before.digest === null) conflict("config backup is not authenticated");
    if (!entry.restoreSlot) conflict("no restore slot for config rollback");
    // A crash may leave this transaction's own private restore copy; replace it, never reuse it.
    deleteSlot(entry.restoreSlot);
    const bytes = readFileNoFollow(backup!);
    writeSlotFile(entry.restoreSlot!, bytes, (entry.before as { mode?: number }).mode ?? 0o600);
    syncDir(dirname(entry.restoreSlot!));
    renameSync(entry.restoreSlot!, entry.target);
    syncParent(entry.target);
  };

  // A config this transaction never replaced (its stage still waits, or no backup was taken yet) holds
  // someone else's edit: there is nothing to undo.
  const there = (slot: string | null): boolean => slot !== null && kindOf(slot).present;
  if (entry.targetKind === "config" && (there(entry.stageSlot) || (!beforeAbsent && !there(entry.backupSlot)))
    && !pathMatchesAfter(entry, targetInfo())) return;
  // D-238: a config that came back after this transaction deleted it, or that appeared before ours was put
  // there, is the person's. One that names this server may be ours, edited since: that stays a conflict.
  if (entry.targetKind === "config" && (beforeAbsent || afterAbsent) && there(entry.target) && !pathMatchesAfter(entry, targetInfo())
    && (afterAbsent || !mentions(entry.target, entry.artifact.name))) return;

  if (beforeAbsent) {
    const info = targetInfo();
    if (!info.present) return;
    if (afterAbsent) conflict("destination appeared during rollback");
    if (!pathMatchesAfter(entry, info)) conflict("destination is not the transaction's output");
    removeAfter();
    return;
  }
  if (entry.before.kind !== "absent" && entry.before.digest === null) {
    const backupPresent = entry.backupSlot ? kindOf(entry.backupSlot).present : false;
    if (!backupPresent) {
      if (pathMatchesBefore(entry.target, entry.before)) return;
      conflict("forced original is missing and has no backup");
    }
    let targetPresent = kindOf(entry.target).present;
    if (targetPresent) {
      const info = targetInfo();
      if (!pathMatchesAfter(entry, info)) conflict("destination is neither the backup nor the transaction output");
      targetPresent = !removeAfter();
    }
    if (entry.targetKind === "skill" && targetPresent) conflict("destination is occupied before restore");
    restoreBefore();
    return;
  }
  if (pathMatchesBefore(entry.target, entry.before)) return;
  let targetPresent = false;
  if (kindOf(entry.target).present) {
    const info = targetInfo();
    if (!pathMatchesAfter(entry, info)) conflict("destination is neither the original nor the transaction output");
    targetPresent = !removeAfter();
  }
  if (entry.targetKind === "skill" && targetPresent) conflict("destination is occupied before restore");
  restoreBefore();
}

function rollbackJournalEvent(surface: Surface, scope: Scope, pending: StatePending): { verb: "refusal"; name: string; targets: string[]; at: string; tx: string } {
  const targets = [...new Set(pending.entries.map((e) => e.adapterId))];
  return { verb: "refusal", name: pending.artifact.name, targets, at: pending.at, tx: pending.id };
}

async function recoverPending(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  identity: AuthIdentity,
  key: Buffer,
  state: UserState,
): Promise<UserState> {
  const pending = state.pending;
  if (!pending) return state;
  validatePendingForEngine(pending, adapterList, surface, scope);
  const eventScope = pending.journalEvent?.event.scope;
  if (eventScope !== undefined && eventScope !== scope && !(identity.shared && (eventScope === "user" || eventScope === "project"))) throw new UntrustedPendingError("the pending transaction journal scope does not match the transaction; inspect installagents doctor and recover manually");
  const lockFile = lockPath(surface, scope);
  if (pending.committedAt !== undefined) {
    const recordsMatch = stable(state.records) === stable(pending.recordsAfter);
    const claimsMatch = stable(state.serverClaims ?? []) === stable(pending.claimsAfter);
    if (!recordsMatch || !claimsMatch) {
      state = writeTrustedState(surface, scope, { ...state, version: 1, records: pending.recordsAfter, serverClaims: pending.claimsAfter }, { identity, key });
    }
    writeLock(lockFile, pending.lockAfter);
    if (pending.journalEvent) {
      const ids = journalTxIds(surface, scope);
      if (!ids.has(pending.id)) {
        const event = pending.journalEvent.event;
        if (event.scope !== "user" && event.scope !== "project") throw new UntrustedPendingError("the pending transaction journal scope is invalid; inspect installagents doctor and recover manually");
        if (event.by !== "cli" && event.by !== "mcp") throw new UntrustedPendingError("the pending transaction journal writer is invalid; inspect installagents doctor and recover manually");
        appendEvent({ ...surface, by: event.by }, event.scope, {
          verb: event.verb as "install" | "remove" | "repair" | "update",
          name: event.name as string,
          targets: event.targets as string[],
          digest: event.digest as string | undefined,
          source: event.source as string | undefined,
          at: event.at as string,
          tx: pending.id,
        });
      }
    }
    try { cleanupSlots(pending); } catch (error) {
      throw new StoreError(`cannot recover the committed transaction ${pending.id}: cleanup failed (${error instanceof Error ? error.message : String(error)}); the pending transaction is kept for retry`);
    }
    const cleared: UserState = { ...state, version: 1, records: pending.recordsAfter, serverClaims: pending.claimsAfter };
    delete cleared.pending;
    return writeTrustedState(surface, scope, cleared, { identity, key });
  }
  const currentLock = readLock(lockFile);
  if (stable(currentLock) !== stable(pending.lockBefore)) {
    throw new StoreError("cannot recover the pending transaction " + pending.id + ": the lock is not the one the transaction started with; inspect installagents doctor before retrying");
  }
  const conflicts: string[] = [];
  for (const entry of pending.entries) {
    try { await settleEntry(entry); }
    catch (error) { conflicts.push((error as Error).message); }
  }
  if (conflicts.length) throw new StoreError("cannot roll back transaction " + pending.id + ": " + conflicts.join("; ") + "; the pending transaction is kept for manual recovery");
  try {
    cleanupSlots(pending);
    removeCreatedParentDirs(pending);
  } catch (error) {
    throw new StoreError(`cannot recover the pending transaction ${pending.id}: cleanup failed (${error instanceof Error ? error.message : String(error)}); the pending transaction is kept for retry`);
  }
  try {
    if (!journalTxIds(surface, scope).has(pending.id)) appendEvent(surface, scope, rollbackJournalEvent(surface, scope, pending));
  }
  catch (error) {
    // The targets are already settled; a failed refusal-journal append is reported, never a reason to keep pending.
    process.stderr.write("warning: transaction " + pending.id + " rolled back but its refusal journal entry failed: " + (error instanceof Error ? error.message : String(error)) + "\n");
  }
  const cleared = clearPendingState(state);
  return writeTrustedState(surface, scope, cleared, { identity, key });
}

function transactionJournalEvent(surface: Surface, scope: Scope, journal: TxPlan["journal"], at: string, tx: string) {
  return {
    v: 1 as const, at, verb: journal.verb, name: journal.name, scope,
    by: surface.by ?? "cli", result: "ok" as const,
    ...(journal.digest ? { digest: journal.digest } : {}),
    ...(journal.source ? { source: journal.source } : {}),
    targets: [...journal.targets], tx,
  };
}

async function transact(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  prepare: (state: UserState, lock: Lockfile | null, identity: AuthIdentity, key: Buffer) => Promise<TxPlan> | TxPlan,
  options: { planOnly?: boolean; expectedPlanDigest?: string } = {},
): Promise<{ state: UserState; plan: TxPlan; info: PlanInfo }> {
  if (options.planOnly) {
    const planned = await planTransaction(adapterList, surface, scope, prepare);
    return { state: readTrustedState(surface, scope).state, plan: planned.plan, info: planned.info };
  }
  const lockFile = lockPath(surface, scope);
  // Untrusted or malformed metadata is refused before creating the writer lock or key file.
  readTrustedState(surface, scope);
  // A read-only HOME must fail with AuthKeyUnavailableError before a project writer lock or any project write.
  assertAuthKeyAccessible(resolveAuthIdentity(surface, scope));
  return withScopeWriterLock(lockFile, scope, async () => {
    let trusted = readTrustedState(surface, scope);
    let key: Buffer;
    try { key = ensureAuthKey(trusted.identity); }
    catch (error) { if (error instanceof AuthKeyUnavailableError || error instanceof InvalidAuthKeyError) throw error; throw new AuthKeyUnavailableError((error as Error).message); }
    if (trusted.state.pending) {
      const recoveredState = await recoverPending(adapterList, surface, scope, trusted.identity, key, trusted.state);
      trusted = { ...trusted, state: recoveredState, exists: true };
    }
    sweepTemps(surface, [scope]);
    openJournal(surface, scope);
    settleIntents(surface, scope, undefined, adapterList);
    trusted = readTrustedState(surface, scope);
    if (trusted.state.pending) throw new StoreError("the pending transaction could not be cleared; inspect installagents doctor before retrying");
    assertNoLink(lockFile, "the lock file");
    const lockBefore = readLock(lockFile);
    const plan = await prepare(trusted.state, lockBefore, trusted.identity, key);
    const info = transactionPlanInfo(plan, scope);
    if (options.expectedPlanDigest !== undefined && options.expectedPlanDigest !== info.planDigest) {
      // A named error, so every verb's catch answers it as a refusal.
      throw new StoreError("the plan changed since it was previewed; rerun the command to preview the current plan");
    }
    const at = new Date().toISOString();
    const tx = randomUUID();
    // Ordinary user-private paths keep the spelling the person gave; shared/project roots are canonical.
    const txPath = (path: string): string => trusted.identity.authScope === "project" || trusted.identity.requested === "project" || trusted.identity.shared ? canonicalTarget(path) : path;
    const pendingEntries: PendingEntry[] = plan.entries.map((input, i) => {
      const { files: _files, bytes: _bytes, sides: _sides, ...rest } = input;
      const target = txPath(input.target);
      return {
        ...rest,
        target,
        stageSlot: input.after.kind === "absent" ? null : slotPathFor(target, tx, "s", i),
        backupSlot: input.before.kind === "absent" ? null : slotPathFor(target, tx, "b", i),
        restoreSlot: input.targetKind === "config" && input.before.kind !== "absent" ? slotPathFor(target, tx, "r", i) : null,
        trashSlot: input.after.kind === "dir" ? slotPathFor(target, tx, "t", i) : null,
      };
    });
    const parentDirs = missingParentDirs(pendingEntries.map((e) => e.target), surface, scope);
    const recordsAfter = plan.recordsAfter.map((record) => ({ ...record, target: txPath(record.target) }));
    const claimsAfter = plan.claimsAfter.map((claim) => ({ ...claim, siteFile: trusted.identity.authScope === "project" || trusted.identity.shared ? canonicalTarget(claim.siteFile) : claim.siteFile }));
    const baseState: UserState = { ...trusted.state, version: 1 };
    const pending: StatePending = {
      version: 1, id: tx, verb: plan.journal.verb, at, artifact: { name: plan.journal.name, kind: plan.artifactKind },
      lockBefore, lockAfter: plan.lockAfter, recordsAfter, claimsAfter,
      parentDirs, entries: pendingEntries,
    };
    // The pending record is signed and durable before any filesystem mutation.
    let pendingState: StatePending = { ...pending, artifact: planArtifact(pending, plan) };
    let committed = false;
    const assertOriginal = (entry: PendingEntry): void => {
      if (entry.before.kind === "absent") {
        if (kindOf(entry.target).present) throw new StoreError("destination appeared during transaction: " + entry.target);
      } else if (!pathMatchesBefore(entry.target, entry.before)) {
        throw new StoreError("destination changed during transaction: " + entry.target);
      }
    };
    try {
      plan.verifySource?.();
      for (const entry of pendingState.entries) assertOriginal(entry);
      writeTrustedState(surface, scope, { ...baseState, pending: pendingState }, { identity: trusted.identity, key });
      plan.writeStore?.();
      for (let i = 0; i < pendingState.parentDirs.length; i++) {
        const dir = pendingState.parentDirs[i]!.path;
        mkdirSync(dir, { mode: 0o700 });
        chmodSync(dir, 0o700);
        syncDir(dir);
        syncParent(dir);
        pendingState = { ...pendingState, parentDirs: pendingState.parentDirs.map((d, j) => j === i ? { ...d, created: true } : d) };
        writeTrustedState(surface, scope, { ...baseState, pending: pendingState }, { identity: trusted.identity, key });
      }
      for (let i = 0; i < pendingState.entries.length; i++) {
        const entry = pendingState.entries[i]!;
        const input = plan.entries[i]!;
        assertOriginal(entry);
        if (entry.after.kind !== "absent") {
          if (!entry.stageSlot) throw new StoreError("missing stage slot for " + entry.target);
          if (kindOf(entry.stageSlot).present) throw new StoreError("stage slot already exists: " + entry.stageSlot);
          if (entry.after.kind === "dir") {
            const adapter = adapterList.find((a) => a.id === entry.adapterId);
            if (!adapter) throw new StoreError("unknown adapter for transaction entry: " + entry.adapterId);
            const target = adapter.targets(scope, { home: surface.home, projectRoot: surface.projectRoot }).find((t) => canonicalPath(dirname(entry.target)) === canonicalPath(resolve(t.base)));
            if (!target) throw new StoreError("untrusted skill target during transaction: " + entry.target);
            try { await adapter.materialize({ name: basename(entry.stageSlot), files: input.files ?? [], digest: entry.after.digest }, target); }
            catch (error) {
              const code = (error as NodeJS.ErrnoException).code ?? "EIO";
              throw new StoreError("cannot " + plan.journal.verb + " " + entry.artifact.name + " at " + entry.target + " (" + code + ")");
            }
            const staged = treeDigest(readTree(entry.stageSlot, TREE_CEILING));
            if (staged !== entry.after.digest) {
              if (staged === treeDigest((input.files ?? []).map(withoutExecutable))) throw new StoreError("refused: the file system at " + dirname(entry.target) + " does not keep the executable bit, and " + entry.artifact.name + " has files that need it");
              throw new StoreError("staged bytes do not match the transaction digest: " + entry.target);
            }
            syncTree(entry.stageSlot);
          } else {
            try { writeSlotFile(entry.stageSlot, input.bytes ?? "", entry.after.mode ?? 0o600); }
            catch (error) {
              const code = (error as NodeJS.ErrnoException).code ?? "EIO";
              throw new StoreError("cannot write the config for " + entry.artifact.name + " at " + input.target + " (" + code + ")");
            }
            if (sha256Hex(readFileSync(entry.stageSlot)) !== entry.after.digest) throw new StoreError("staged config does not match the transaction digest: " + entry.target);
          }
          syncParent(entry.stageSlot);
        }
      }
      // Every entry is staged and verified before the first destination is touched.
      for (let i = 0; i < pendingState.entries.length; i++) {
        const entry = pendingState.entries[i]!;
        assertOriginal(entry);
        if (entry.before.kind !== "absent") {
          if (!entry.backupSlot) throw new StoreError("missing backup slot for " + entry.target);
          if (kindOf(entry.backupSlot).present) throw new StoreError("backup slot already exists: " + entry.backupSlot);
          assertOriginal(entry);
          if (entry.targetKind === "skill") {
            try { moveAside(entry.target, entry.backupSlot); }
            catch (error) {
              const code = (error as NodeJS.ErrnoException).code ?? "EIO";
              throw new StoreError("cannot " + plan.journal.verb + " " + entry.artifact.name + " at " + entry.target + " (" + code + ")");
            }
            syncParent(entry.target);
            const backupInfo = kindOf(entry.backupSlot);
            if (!backupInfo.present || backupInfo.kind !== entry.before.kind) throw new StoreError("backup has the wrong kind: " + entry.target);
            if (entry.before.digest !== null) {
              const hashed = hashPath(entry.backupSlot);
              if (!hashed.present || hashed.kind !== entry.before.kind || hashed.digest !== entry.before.digest) throw new StoreError("backup bytes do not match the recorded original: " + entry.target);
            }
          } else {
            if (entry.before.digest === null) throw new StoreError("unhashed config cannot be backed up: " + entry.target);
            const bytes = readFileNoFollow(entry.target);
            if (sha256Hex(bytes) !== entry.before.digest) throw new StoreError("config changed during transaction: " + entry.target);
            // A removal that deletes the file stages nothing, so this is its first write beside it.
            try { writeSlotFile(entry.backupSlot, bytes, 0o600); }
            catch (error) {
              const code = (error as NodeJS.ErrnoException).code ?? "EIO";
              throw new StoreError("cannot write the config for " + entry.artifact.name + " at " + plan.entries[i]!.target + " (" + code + ")");
            }
            syncParent(entry.backupSlot);
          }
        }
        // Recheck the live original after staging and backup, immediately before it is replaced.
        if (entry.targetKind === "config" || entry.before.kind === "absent") assertOriginal(entry);
        else if (kindOf(entry.target).present) throw new StoreError("destination changed during transaction: " + entry.target);
        if (entry.after.kind !== "absent") {
          renameSync(entry.stageSlot!, entry.target);
          syncParent(entry.target);
        } else if (entry.targetKind === "config") {
          unlinkSync(entry.target);
          syncParent(entry.target);
        }
        const afterInfo = hashPath(entry.target);
        if (entry.after.kind === "absent") {
          if (afterInfo.present) throw new StoreError("destination still exists after removal: " + entry.target);
        } else if (!afterInfo.present || afterInfo.kind !== entry.after.kind || afterInfo.digest !== entry.after.digest) {
          throw new StoreError("written bytes do not match the transaction digest: " + entry.target);
        }
      }
      const fullEvent = transactionJournalEvent(surface, scope, plan.journal, at, tx);
      const committedPending: StatePending = { ...pendingState, committedAt: at, journalEvent: { event: fullEvent, tx } };
      const committedState: UserState = { ...baseState, version: 1, records: recordsAfter, serverClaims: claimsAfter, pending: committedPending };
      const origins = { ...baseState.configOrigins };
      for (const [file, origin] of Object.entries(plan.configOrigins ?? {})) {
        if (origin) origins[file] = origin;
        else delete origins[file];
      }
      if (Object.keys(origins).length) committedState.configOrigins = origins;
      else delete committedState.configOrigins;
      writeTrustedState(surface, scope, committedState, { identity: trusted.identity, key });
      committed = true;
      writeLock(lockFile, plan.lockAfter);
      if (!journalTxIds(surface, scope).has(tx)) {
        appendEvent(surface, scope, { ...plan.journal, at, tx });
      }
      cleanupSlots(committedPending);
      const cleared: UserState = { ...committedState, version: 1, records: committedPending.recordsAfter, serverClaims: committedPending.claimsAfter };
      delete cleared.pending;
      const signed = writeTrustedState(surface, scope, cleared, { identity: trusted.identity, key });
      return { state: signed, plan, info };
    } catch (error) {
      if (!committed) {
        try {
          const current = readTrustedState(surface, scope);
          if (current.state.pending) await recoverPending(adapterList, surface, scope, trusted.identity, key, current.state);
        } catch (recoveryError) {
          if (recoveryError instanceof StoreError || exitFor(recoveryError) !== null) throw recoveryError;
          throw new StoreError("cannot roll back the transaction: " + (recoveryError as Error).message);
        }
      }
      if (error instanceof DecisionError || exitFor(error) !== null) throw error;
      throw error instanceof Error ? error : new StoreError(String(error));
    }
  });
}

function planArtifact(pending: StatePending, plan: TxPlan): { name: string; kind: "skill" | "mcp_server" } {
  return { name: plan.journal.name, kind: plan.artifactKind };
}

/** A verb's answer: the code the caller exits with, and the lines a person reads. */
export interface Decision {
  code: number;
  lines: string[];
  /** D-153: the refusal came from the confirmation door - confirming can change the answer. */
  needsConfirmation?: boolean;
  /** D3: present on a plan-only answer; execution takes its planDigest as expectedPlanDigest. */
  plan?: PlanInfo;
  /** D13: present on an update answer, including a read-only unchanged rerun. */
  update?: UpdateOutcome;
  /** Present on an mcp_server answer: the launch parsed from the same tree snapshot the plan or write used. */
  server?: McpServer;
}

export interface UpdateOutcome {
  name: string;
  from: string;
  to: string;
  unchanged: boolean;
}

export interface RemoveRequest {
  name: string;
  approved: boolean;
  planOnly?: boolean;
  expectedPlanDigest?: string;
  targets?: string[];
  /** `--force` is the way past a destination holding files the hub never wrote. */
  force: boolean;
}

/**
 * `remove`, as a use case: it takes back what the hub wrote, in both shapes — a skills copy, and a
 * `mcp_server` registration in a harness config file.
 *
 * `A3.1`/`A3.6` (`D-9`): the MCP surface calls this instead of building argv, so the two surfaces
 * cannot disagree about what a removal is. Behaviour is `index.ts:780-898` moved, not reinterpreted:
 * the verb answers 0 or 5 only, every destination is validated before the first delete, and a
 * refused name or a damaged record is one sentence.
 */
export async function remove(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: RemoveRequest,
): Promise<Decision> {
  if (request.targets && !request.targets.length) return { code: EXIT.needsHuman, lines: ["the target list is empty; name a harness, or leave it out to remove from all"] };
  return afterRecovery(adapterList, surface, scope, () => removeRecovered(adapterList, surface, scope, request));
}

async function removeRecovered(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: RemoveRequest,
): Promise<Decision> {
  const lines: string[] = [];
  const { name, approved, force, targets } = request;
  const planOnly = request.planOnly === true;
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const byId = (id: string): Adapter | undefined => adapterList.find((a) => a.id === id);

  try {
    assertArtifactName(name, "remove");
  } catch (error) {
    if (!(error instanceof LockError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  // A lock that will not parse is a refusal, not a defect: both callers read this file before they
  // dispatch, and a third surface must get the same sentence rather than a stack (D-34's shape).
  let lock: Lockfile | null;
  try {
    lock = readLock(lockPath(surface, scope));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [(error as Error).message] };
  }
  const entry = (lock ?? { version: 1, entries: [] as LockEntry[] }).entries.find((e) => e.name === name);
  if (!entry) return { code: EXIT.needsHuman, lines: [`not ours: ${name}`] };
  const mine = entryAt(adapterList, surface, scope, entry);
  if (typeof mine === "string") {
    const gone = scope === "user" ? deletedRoots(adapterList, surface, entry) : [];
    return gone.length ? forgetDeletedProjects(adapterList, surface, entry, gone, request) : { code: EXIT.needsHuman, lines: [mine] };
  }

  // A config destination is the file itself, not a child of a skills root, so the directory branch
  // does not apply and the dated state never records it.
  if (entry.kind === "mcp_server") {
    try { return await removeServer(adapterList, surface, scope, name, mine, approved, targets, force, { planOnly, expectedPlanDigest: request.expectedPlanDigest }); }
    catch (error) {
      // A held writer lock, a config the person cannot parse, a record that will not read: all named,
      // all sentences a person can act on, none of them a stack (S1.9, S1.14).
      const code = exitFor(error);
      if (code === null) throw error;
      return { code, lines: [(error as Error).message] };
    }
  }

  // D-174: the skill preflight (state, destination ownership, replacement warnings and stale
  // destinations) lives in resolveRemoveTargets, so the MCP preview and CLI refusal are one sentence.
  let plan: RemoveResolution;
  try { plan = resolveRemoveTargets(adapterList, surface, scope, name, mine, targets, force); }
  catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  if (!plan.ok) return { code: EXIT.needsHuman, lines: plan.lines };
  const { effective, skill } = plan;
  const { destinations, stale } = skill!;
  lines.push(...plan.lines);

  const lockFile = lockPath(surface, scope);
  const answer = askDoor({ verb: "remove", name, scope, destinations: [...destinations.map((d) => d.dest), ...stale], targets: effective }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, scope, { verb: "refusal", name, targets: effective });
    return {
      code: EXIT.needsHuman,
      lines: [...lines,
        `would remove ${name} from ${answer.preview.destinations.join(", ")}`,
        ...refusalLinesFor(answer, `nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`)],
    };
  }
  try {
    const result = await writeAllowed(answer, () => transact(adapterList, surface, scope, (state, currentLock) => {
      const current = currentLock ?? { version: 1, entries: [] };
      const fresh = current.entries.find((e) => e.name === name);
      if (!fresh || fresh.kind !== "skill" || fresh.digest !== entry.digest) throw new StoreError(`not ours: ${name} changed before removal; rerun the command`);
      const managedProject = scope === "project" && requiresClaims(surface, scope);
      const all: { id: string; dest: string }[] = [
        ...destinations.map((d) => ({ id: d.adapter.id, dest: d.dest })),
        ...stale.map((path) => {
          const adapter = adapterList.find((a) => a.targets(scope, opts).some((t) => canonicalTarget(join(t.base, name)) === canonicalTarget(path)));
          return { id: adapter?.id ?? "", dest: path };
        }),
      ].filter((d) => d.id !== "");
      const entries: TxEntryInput[] = [];
      const removedTargets = new Set<string>();
      for (const { id, dest } of all) {
        const targetKey = canonicalTarget(dest);
        removedTargets.add(targetKey);
        if (!pathPresent(dest)) continue;
        const before = skillBeforeAt(dest, force);
        if (managedProject) {
          const committed = state.records.find((rec) => canonicalTarget(rec.target) === targetKey && rec.state === "committed");
          if (!committed || committed.digest !== entry.digest) throw new StoreError(`not ours: ${dest} is not a destination the hub recorded`);
          if (!force && (before.kind === "absent" || (before.digest !== committed.digest && !holdsBytes(dest, committed.digest, join(stateRoot(surface, scope), "store"))))) throw new StoreError(`refused: ${dest} has changed since it was recorded; rerun with --force to remove it, or move it aside`);
        }
        entries.push({
          artifact: { name, kind: "skill" }, adapterId: id, target: dest, targetKind: "skill",
          before, after: { kind: "absent" },
        });
      }
      const kept = state.records.filter((rec) => !removedTargets.has(canonicalTarget(rec.target))
        && !(basename(rec.target) === name && rec.projectRoot !== undefined && !existsSync(rec.projectRoot)));
      const shared = resolveAuthIdentity(surface, scope).shared;
      const lockAfter: Lockfile = { version: 1, entries: current.entries.flatMap((e) => {
        if (e.name !== name) return [e];
        const remaining = e.targets.filter((id) => (!effective.includes(id) && (byId(id)?.targets(scope, opts).length ?? 0) > 0)
          || heldElsewhere(adapterList, surface, id, name, shared ? kept : kept.filter((r) => r.projectRoot !== undefined)));
        return remaining.length ? [{ ...e, targets: remaining }] : [];
      }) };
      // D-241: a harness that stays keeps the proof of its link (the real directory) when the record that held it is dropped.
      const proof = resolveAuthIdentity(surface, scope).authScope === "user" ? state.records.find((rec) => rec.real !== undefined && removedTargets.has(canonicalTarget(rec.target))) : undefined;
      const have = new Set(kept.map((rec) => canonicalTarget(rec.target)));
      const copies: StateRecord[] = [];
      for (const id of (lockAfter.entries.find((e) => e.name === name)?.targets ?? []).filter((id) => !effective.includes(id) && mine.targets.includes(id))) {
        for (const t of byId(id)?.targets(scope, opts) ?? []) {
          const dest = join(t.base, name);
          if (!proof || have.has(canonicalTarget(dest))) continue;
          have.add(canonicalTarget(dest));
          // A plain copy holding our bytes is recorded where it is; anything else keeps the old real directory.
          copies.push({ ...proof, target: dest, ...(holdsPlainBytes(surface, scope, dest, entry.digest) ? { real: canonicalTarget(dest) } : {}) });
        }
      }
      return {
        artifactKind: "skill", force, lockAfter, recordsAfter: [...kept, ...copies], claimsAfter: state.serverClaims ?? [], entries,
        journal: { verb: "remove", name, digest: entry.digest, source: entry.source, targets: effective },
      };
    }, { planOnly, expectedPlanDigest: request.expectedPlanDigest }));
    if (planOnly) return { code: EXIT.clean, lines: [...lines, ...planPreviewLines(result.info)], plan: result.info };
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `removed ${name} from: ${[...destinations.map((d) => d.dest), ...stale].join(", ")}`] };
}

/** The tree an install or update takes from its source directory. */
const readSource = (dir: string): TreeFile[] => readTree(dir, TREE_CEILING, true);

export interface InstallRequest {
  dir: string;
  name: string;
  targets: readonly string[];
  approved: boolean;
  planOnly?: boolean;
  expectedPlanDigest?: string;
  /** `--force` is the way past a destination holding files the hub never wrote. */
  force: boolean;
  /** Which write verb this call performs: `install`, or `update` when called by update. */
  verb?: "install" | "update";}

/**
 * `install` for a directory artifact, as a use case: the same transaction the CLI ran inside its
 * `install` case, so a second surface installs without building argv (`A3.1`, `D-9`). The caller
 * keeps what is the verb's own — the `--target` validation, the name check, the manifest read and
 * the `mcp_server` dispatch — and prints the lines this decides.
 */
export async function installArtifact(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: InstallRequest,
): Promise<Decision> {
  const lines: string[] = [];
  const { dir, name, approved, force, verb = "install" } = request;
  let previousDigest: string | null = null;
  let effectiveTargets: string[] = [];
  const planOnly = request.planOnly === true;
  const targets = [...new Set(request.targets)];  // D-142: a duplicate id installs once, never twice into one dest
  // A3.6: this is the surface a second caller reaches without argv, so the guards the CLI case
  // carried live here now — `remove` validates itself for the same reason. A name the CLI would
  // refuse must not become a path outside every harness root because a caller skipped `runCli`.
  try {
    assertArtifactName(name, "install");
  } catch (error) {
    if (!(error instanceof LockError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { code: EXIT.needsHuman, lines: ["install requires an existing directory"] };
  }
  if (!targets.length) {
    return { code: EXIT.needsHuman, lines: [`install requires --target: the harnesses this hub knows are ${adapterList.map((a) => a.id).join(", ")}`] };
  }
  const byId = (id: string): Adapter | undefined => adapterList.find((a) => a.id === id);
  const lockFile = lockPath(surface, scope);
  // S1.5: a preview that cannot say what it will write is the defect this reads the tree for, and
  // D-38's memory worry is the ceiling's to hold now — 64 MB, refused before the door spends the
  // rest. A link is recorded, never followed, so the escape check reads names and never bytes.
  const files = readSource(dir);
  try { readArtifact(files); } catch (error) { if (!(error instanceof ManifestError)) throw error; return { code: EXIT.needsHuman, lines: [error.message] }; }
  // `treeDigest` is the value `putTree` returns; taken before the door and the store so a refused
  // install leaves the caller's home untouched and the preview names the same bytes the lock will.
  const digest = treeDigest(files);
  const root = resolve(dir);
  for (const f of files) {
    if (f.mode !== "symlink") continue;
    const linkTarget = resolve(dirname(join(root, f.path)), f.target ?? "");
    if (linkTarget !== root && !linkTarget.startsWith(`${root}/`)) {
      lines.push(`refused: ${f.path} links outside the artifact (${f.target})`);
      return { code: EXIT.needsHuman, lines };
    }
  }
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const planned: { id: string; adapter: Adapter; targets: InstallTarget[] }[] = [];
  for (const id of targets) {
    const adapter = byId(id);
    if (!adapter) { lines.push(`unknown harness: ${id}`); return { code: EXIT.needsHuman, lines }; }
    planned.push({ id, adapter, targets: adapter.targets(scope, opts) });
  }
  const moved = movedRefusal(adapterList, surface, scope, targets, "skill");
  if (moved) return { code: EXIT.needsHuman, lines: [...lines, moved] };
  if (scope === "project") {
    let recorded: readonly string[] = [];
    try { recorded = readLock(lockFile)?.entries.find((e) => e.name === name)?.targets ?? []; }
    catch (error) {
      const code = exitFor(error);
      if (code === null) throw error;
      return { code, lines: [(error as Error).message] };
    }
    const atHome = homeProjectRefusal(surface, adapterList, scope, [...new Set([...recorded, ...targets])], "skill");
    if (atHome) return { code: EXIT.needsHuman, lines: [...lines, atHome] };
  }
  // Two harnesses can share one skills root (codex and openhands both use .agents/skills).
  // The lock keeps both ids, but the physical destination is written once.
  const writes: { id: string; adapter: Adapter; target: InstallTarget; dest: string }[] = [];
  const seenDest = new Set<string>();
  for (const p of planned) {
    for (const t of p.targets) {
      const dest = join(t.base, name);
      const key = canonicalTarget(dest);   // two roots can be one directory through a link
      if (seenDest.has(key)) continue;
      seenDest.add(key);
      writes.push({ id: p.id, adapter: p.adapter, target: t, dest });
    }
  }
  const destinations = writes.map((w) => w.dest);
  // Every destination is a direct child of its harness root, checked before the door and the write,
  // so a refusal costs nothing on disk — the same floor `remove` holds.
  for (const p of planned) {
    for (const t of p.targets) {
      try {
        assertDirectChild(t.base, join(t.base, name));
      } catch (error) {
        if (!(error instanceof LockError)) throw error;
        return { code: EXIT.needsHuman, lines: [error.message] };
      }
    }
  }
  const source = canonical(resolve(dir));
  // Refusal is the floor, decided in one place: the door answers, this verb renders the answer.
  const answer = askDoor({ verb, name, scope, destinations, source, targets, tree: previewTree(files, digest) }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, scope, { verb: "refusal", name, targets });
    for (const line of [
      ...previewLines(answer.preview),
      ...refusalLinesFor(answer, `nothing was written; the lock is ${lockFile}. rerun with --confirm to write`),
    ]) lines.push(line);
    return { code: EXIT.needsHuman, lines };
  }
  try {
    return await writeAllowed(answer, async () => {
      try {
        const result = await transact(adapterList, surface, scope, (state, lock, identity) => {
          const current = lock ?? { version: 1, entries: [] };
          const previous = current.entries.find((e) => e.name === name);
          const twin = current.entries.find((e) => e.name !== name && nameKey(e.name) === nameKey(name));
          if (twin) throw new DecisionError({ code: EXIT.conflict, lines: [...lines, `conflict: ${name} differs only by case from ${twin.name}, which is already installed; use that name or remove it first`] });
          previousDigest = previous?.digest ?? null;
          if (verb === "update" && !previous) throw new DecisionError({ code: EXIT.needsHuman, lines: [...lines, `not ours: ${name}`] });
          if (previous && previous.kind !== "skill") throw new DecisionError({ code: EXIT.conflict, lines: [...lines, `conflict: ${name} is already installed as a ${previous.kind}`] });
          refusePartialInstallContentChange(verb, scope, name, previous, targets, digest);
          refuseStrandedCopy(adapterList, surface, scope, state, name, previous, digest, writes.map((w) => canonicalTarget(w.dest)));
          // Only harnesses already recorded: adding one is not a moved destination.
          const repointed = repointedDestination(surface, scope, state, name, skillDests(adapterList, surface, scope, name, targets.filter((id) => previous?.targets.includes(id))));
          if (repointed?.present && !force) throw new DecisionError({ code: EXIT.needsHuman, lines: [...lines, repointedLine(repointed, verb, false)] });
          if (repointed?.present) lines.push(repointedLine(repointed, verb, true));
          else if (repointed) lines.push(vacatedLine(repointed));
          const installing = new Set(files.map((f) => f.path));
          const managedProject = scope === "project" && requiresClaims(surface, scope);
          const blocked = findBlockingDest(writes.map((w) => ({ dest: w.dest, id: w.id })), current, state, digest, force, installing, !managedProject);
          if (blocked) {
            const conflictLines = [...lines];
            if (blocked.verdict) conflictLines.push(...blocked.verdict);
            else conflictLines.push(`conflict: ${blocked.dest} is not a destination the hub recorded`);
            conflictLines.push(`conflict: refusing to install ${name} over ${blocked.id}; move it aside or remove it yourself`);
            throw new DecisionError({ code: EXIT.conflict, lines: conflictLines });
          }
          for (const { dest, id } of writes) {
            const committed = committedAt(state, dest);
            const recorded = committed || (!managedProject && current.entries.some((e) => dest.endsWith(`/${e.name}`) && e.targets.includes(id) && e.digest === digest));
            const verdict = canReplaceWithoutForce(committed?.digest ?? null, dest, digest, force, recorded ? installing : undefined);
            lines.push(...verdict.lines);
            if (!verdict.ok) throw new DecisionError({ code: EXIT.conflict, lines });
          }
          const meta = readMetadata(files);
          effectiveTargets = [...new Set([...(previous?.targets ?? []), ...targets])];
          const entry: LockEntry = { name, kind: "skill", source: "local", ref: resolve(dir), digest, license: meta.license, licenseSource: meta.license ? "declared" : "unknown", targets: effectiveTargets, renderVersion: 1 };
          const at = new Date().toISOString();
          const dests = new Set(writes.map((w) => canonicalTarget(w.dest)));
          const recordsAfter: StateRecord[] = [
            ...state.records.filter((r) => !(dests.has(canonicalTarget(r.target)) && r.state === "committed")
              && !(basename(r.target) === name && r.projectRoot !== undefined && !existsSync(r.projectRoot))),
            ...writes.map((w) => ({ target: w.dest, digest, state: "committed" as const, at, kind: "skill" as const, ...(identity.authScope === "user" ? { real: canonicalTarget(w.dest) } : {}), ...projectMark(surface, scope) })),
          ];
          return {
            artifactKind: "skill" as const,
            force,
            lockAfter: { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] },
            recordsAfter,
            claimsAfter: state.serverClaims ?? [],
            entries: writes.map((w) => ({
              artifact: { name, kind: "skill" as const }, adapterId: w.id, target: w.dest, targetKind: "skill" as const,
              before: skillBeforeAt(w.dest, force), after: { kind: "dir" as const, digest },
              files,
            })),
            journal: { verb: verb === "update" ? "update" as const : "install" as const, name, digest, source: "local", targets: effectiveTargets },
            verifySource: () => {
              if (treeDigest(readSource(dir)) !== digest) throw new StoreError("the source changed during " + verb + ": " + dir);
            },
            writeStore: () => { const store = new Store(join(stateRoot(surface, scope), "store")); store.putTree(files); store.putMeta(digest, meta); },
          };
        }, { planOnly, expectedPlanDigest: request.expectedPlanDigest });
        const update: UpdateOutcome | undefined = verb === "update" ? { name, from: previousDigest ?? "", to: digest, unchanged: false } : undefined;
        if (planOnly) return { code: EXIT.clean, lines: [...lines, ...planPreviewLines(result.info)], plan: result.info, ...(update ? { update } : {}) };
        lines.push(`${verb === "update" ? "updated" : "installed"} ${name} → ${effectiveTargets.join(",")} (${digest.slice(0, 12)})`);
        return { code: EXIT.clean, lines, ...(update ? { update } : {}) };
      } catch (error) {
        if (error instanceof DecisionError) return error.decision;
        const code = exitFor(error);
        if (code !== null) return { code, lines: [...lines, (error as Error).message] };
        throw error;
      }
    });
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
}

export interface InstallServerRequest {
  name: string;
  dir: string;
  server: McpServer;
  targets: readonly string[];
  approved: boolean;
  planOnly?: boolean;
  expectedPlanDigest?: string;
  /** Replace a drifted entry this target already owns; foreign entries still conflict (A7). */
  force?: boolean;
  /** The CLI's `--show-env`: an env value reaches the terminal that asked, never a tool surface (S1.5). */
  showEnv?: boolean;
  /** See `InstallRequest.verb`: `hub_update` is the caller whose door has to ask `update` (D-109). */
  verb?: "install" | "update";}

/**
 * `install` for an `mcp_server`, as a use case: a registration is not a copy, so it keeps its own
 * transaction — the config entry per harness, the store record the preview reads, and the lock entry
 * that makes the entries the hub's. `packages/cli/src/index.ts:185-255` moved, not reinterpreted
 * (`A3.6a`, `D-9`): the same order, the same sentences, the same codes. The caller keeps what is the
 * verb's own — the `--target` validation's harness list, the name check, the manifest read and the
 * dispatch — and prints the lines this decides.
 */
type SiteRef = { id: string; site: ConfigTarget };

/** D-42: the refusal when a harness variable makes it read somewhere this write would not go, or null. */
function movedRefusal(adapterList: readonly Adapter[], surface: Surface, scope: Scope, ids: readonly string[], kind: "skill" | "mcp_server"): string | null {
  if (scope !== "user") return null;   // no variable here moves a project root
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  for (const id of ids) {
    const adapter = adapterList.find((a) => a.id === id);
    const moved = adapter?.moved;
    const value = moved && surface.env?.[moved.env];
    const relative = kind === "skill" ? moved?.skills : moved?.config;
    if (!adapter || !moved || !value || !relative) continue;
    const written = kind === "skill" ? adapter.targets(scope, opts)[0]?.base : adapter.config?.(scope, opts)?.file;
    const read = resolve(surface.projectRoot, value, relative);
    if (written && canonicalPath(read) !== canonicalPath(written)) {
      return `refused: ${moved.env} is set to ${value}, so ${id} reads ${read}, but the hub writes ${written}; nothing was written. The hub does not write there: use project scope, or unset ${moved.env} for both ${id} and the hub`;
    }
  }
  return null;
}

/** Refusal when a project-scope write at home would leave a harness with a second server file or skills directory. */
function homeProjectRefusal(surface: Surface, adapterList: readonly Adapter[], scope: Scope, ids: readonly string[], kind: "skill" | "mcp_server"): string | null {
  if (scope !== "project" || canonicalPath(surface.projectRoot) !== canonicalPath(surface.home)) return null;
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const split = ids.filter((id) => {
    const adapter = adapterList.find((a) => a.id === id);
    if (kind === "skill") {
      const user = adapter?.targets("user", opts)[0]?.base;
      const project = adapter?.targets("project", opts)[0]?.base;
      return !!user && !!project && canonicalPath(user) !== canonicalPath(project);
    }
    const user = adapter?.config?.("user", opts);
    const project = adapter?.config?.("project", opts);
    return !!user && !!project && siteKey(user) !== siteKey(project);
  });
  if (!split.length) return null;
  const what = kind === "skill" ? "skills directory" : "server file";
  return `refused: the project root is your home directory, and ${split.join(", ")} would keep a second ${what} there; drop --project (MCP: project: true)`;
}

function requiresClaims(surface: Surface, scope: Scope): boolean {
  const identity = resolveAuthIdentity(surface, scope);
  return identity.authScope === "project" || identity.shared || resolveAuthIdentity(surface, "project").shared;
}
/** D-225: what a shared root refuses for want of a claim, another directory can still record. */
/** The hint is printed only when a repair from another directory, which writes user sites only, can reach every refused site. */
function elsewhereHint(adapterList: readonly Adapter[], surface: Surface, scope: Scope, name: string, ids: readonly string[]): string {
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const reachable = ids.every((id) => {
    const adapter = adapterList.find((a) => a.id === id);
    const site = adapter?.config?.(scope, opts);
    const user = adapter?.config?.("user", opts);
    return !site || (!!user && siteKey(site) === siteKey(user));
  });
  return resolveAuthIdentity(surface, scope).shared && reachable ? `; this directory shares the user state: run installagents repair ${name} --confirm from another directory, without --project, to record the claim, then retry` : "";
}
function siteKey(site: ConfigTarget): string { return canonicalPath(site.file); }
function valueDigest(value: unknown): string { return sha256Hex(stable(value)); }
/** The expectation is this transaction's own read of the entry, so it is the "before" value. */
function entrySides(before: ConfigExpectation, after?: Record<string, unknown>): NonNullable<TxEntryInput["sides"]> {
  return { before: "expected" in before ? valueDigest(before.expected) : null, after: after ? valueDigest(after) : null };
}
function coveredClaim(adapterList: readonly Adapter[], surface: Surface, scope: Scope, targets: readonly string[], claim: ServerClaim): boolean {
  if (!targets.includes(claim.adapterId)) return false;
  const adapter = adapterList.find((a) => a.id === claim.adapterId);
  const site = adapter?.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot });
  return !!site && siteKey(site) === claim.siteFile;
}
/** D-225: a claim a write from the home directory left at the harness's project file, still matching the lock. */
function homeProjectClaim(adapterList: readonly Adapter[], surface: Surface, entry: LockEntry, claim: ServerClaim): boolean {
  const adapter = adapterList.find((a) => a.id === claim.adapterId);
  const project = adapter?.config?.("project", { home: surface.home, projectRoot: surface.home });
  const user = adapter?.config?.("user", { home: surface.home, projectRoot: surface.projectRoot });
  return !!project && siteKey(project) === claim.siteFile && (!user || siteKey(user) !== siteKey(project)) && claim.artifactDigest === entry.digest;
}
function makeClaim(name: string, digest: string, id: string, site: ConfigTarget, value: unknown, at: string): ServerClaim {
  return { kind: "mcp_server", name, artifactDigest: digest, adapterId: id, siteFile: siteKey(site), expectedFragmentDigest: valueDigest(value), state: "committed", at };
}
export async function installServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: InstallServerRequest,
): Promise<Decision> {
  const lines: string[] = [];
  const { name, dir, server, approved, force = false, verb = "install" } = request;
  let previousDigest: string | null = null;
  let effectiveTargets: string[] = [];
  const planOnly = request.planOnly === true;
  const targets = [...new Set(request.targets)];  // D-142: dedupe like installArtifact
  // A3.6a: this is the surface a second caller reaches without argv, so the three guards the CLI's
  // `install` case carries live here too — `installArtifact` takes the same ones for the same reason.
  // A name the CLI would refuse must not become a config key because a caller skipped `runCli`.
  try {
    assertArtifactName(name, "install");
  } catch (error) {
    if (!(error instanceof LockError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  if (!existsSync(dir) || !statSync(dir).isDirectory()) {
    return { code: EXIT.needsHuman, lines: ["install requires an existing directory"] };
  }
  if (!targets.length) {
    return { code: EXIT.needsHuman, lines: [`install requires --target: the harnesses this hub knows are ${adapterList.map((a) => a.id).join(", ")}`] };
  }
  // D-55: the door is asked before the tree is read, so only the manifest is read here to refuse a
  // source kind this hub does not take in before any dialog, journal line or write.
  const manifestPath = join(dir, "manifest.json");
  const manifestInfo = lstatSync(manifestPath, { throwIfNoEntry: false });
  const manifestOnly: TreeFile[] = manifestInfo?.isFile()
    ? [{ path: "manifest.json", mode: "file" as const, content: new Uint8Array(readFileSync(manifestPath)) }]
    : [];
  try { readArtifact(manifestOnly); } catch (error) { if (!(error instanceof ManifestError)) throw error; return { code: EXIT.needsHuman, lines: [error.message] }; }
  const loader = loaderEnvRefusal(server);
  if (loader) return { code: EXIT.needsHuman, lines: [loader] };
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const sites: { id: string; site: ConfigTarget }[] = [];
  for (const id of targets) {
    const adapter = adapterList.find((a) => a.id === id);
    if (!adapter) { lines.push(`unknown harness: ${id}`); return { code: EXIT.needsHuman, lines }; }
    const site = adapter.config?.(scope, opts);
    if (!site) { lines.push(`${id} has no MCP config file this hub can write`); return { code: EXIT.needsHuman, lines }; }
    sites.push({ id, site });
  }
  const moved = movedRefusal(adapterList, surface, scope, targets, "mcp_server");
  if (moved) return { code: EXIT.needsHuman, lines: [...lines, moved] };
  const atHome = homeProjectRefusal(surface, adapterList, scope, targets, "mcp_server");
  if (atHome) return { code: EXIT.needsHuman, lines: [...lines, atHome] };
  const destinations = sites.map((s) => s.site.file);
  const source = canonical(resolve(dir));
  const lockFile = lockPath(surface, scope);
  let previewServer = server;
  const answer = askDoor({ verb, name, scope, destinations, source, targets, ...previewLaunch(previewServer) }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, scope, { verb: "refusal", name, targets });
    for (const line of [
      ...previewLines(answer.preview, request.showEnv ? previewServer.env : undefined),
      ...refusalLinesFor(answer, `nothing was written; the lock is ${lockFile}. rerun with --confirm to write`),
    ]) lines.push(line);
    return { code: EXIT.needsHuman, lines };
  }
  try {
    try {
      return await writeAllowed(answer, async () => {
        try {
          let digest = "";
          let snapshotServer: McpServer | undefined;
          const result = await transact(adapterList, surface, scope, (state, lock, identity) => {
            const current = lock ?? { version: 1, entries: [] };
            const previous = current.entries.find((e) => e.name === name);
            const twin = current.entries.find((e) => e.name !== name && nameKey(e.name) === nameKey(name));
            if (twin) throw new DecisionError({ code: EXIT.conflict, lines: [...lines, `conflict: ${name} differs only by case from ${twin.name}, which is already installed; use that name or remove it first`] });
            previousDigest = previous?.digest ?? null;
            if (verb === "update" && !previous) throw new DecisionError({ code: EXIT.needsHuman, lines: [...lines, `not ours: ${name}`] });
            if (previous && previous.kind !== "mcp_server") throw new DecisionError({ code: EXIT.conflict, lines: [...lines, `conflict: ${name} is already installed as a ${previous.kind}`] });
            const existing = sites.map(({ id, site }) => {
              const entries = readConfigEntries(site);
              const expectation = Object.hasOwn(entries, name) ? { expected: entries[name] } : { absent: true as const };
              return { id, site, entries, expectation };
            });
            const files = readSource(dir);
            digest = treeDigest(files);
            refusePartialInstallContentChange(verb, scope, name, previous, targets, digest);
            refuseStrandedCopy(adapterList, surface, scope, state, name, previous, digest, existing.map(({ site }) => siteKey(site)));
            const meta = readMetadata(files);
            // One snapshot supplies the tree digest, stored bytes, rendered config and claims.
            const snapshot = readArtifact(files);
            if (snapshot.kind !== "mcp_server" || !snapshot.server) {
              throw new DecisionError({ code: EXIT.conflict, lines: [...lines, `conflict: ${name} no longer declares an mcp_server in ${dir}`] });
            }
            const freshServer = snapshot.server;
            // The manifest is read again here, and these are the bytes that reach the config.
            const freshLoader = loaderEnvRefusal(freshServer);
            if (freshLoader) throw new DecisionError({ code: EXIT.needsHuman, lines: [...lines, freshLoader] });
            snapshotServer = freshServer;
            const claims = state.serverClaims ?? [];
            const gone = (c: ServerClaim): boolean => c.projectRoot !== undefined && !existsSync(c.projectRoot);
            const mine = claims.filter((c) => c.name === name && !gone(c));
            const managed = requiresClaims(surface, scope);
            const covered = mine.filter((c) => coveredClaim(adapterList, surface, scope, targets, c));
            const uncovered = mine.filter((c) => !covered.includes(c));
            if (managed && uncovered.some((c) => c.artifactDigest !== digest)) {
              throw new SharedRootClaimConflictError(`shared root claim conflict: ${name} is still claimed at ${uncovered.map((c) => c.siteFile).join(", ")} with another digest; remove it from the scope that owns it or install the same artifact`);
            }
            const recorded = previous ? expectedEntries(adapterList, previous, scope, surface) : null;
            for (const { id, site, entries } of existing) {
              if (Object.hasOwn(entries, name) && !previous?.targets.includes(id)) {
                throw new DecisionError({ code: EXIT.conflict, lines: [...lines, `conflict: ${site.file} already holds a server named ${name} that the hub did not write`, `conflict: refusing to install ${name} over it; move it aside or remove it yourself`] });
              }
              if (Object.hasOwn(entries, name) && previous?.targets.includes(id)) {
                const expected = recorded?.find(({ site: recordedSite }) => siteKey(recordedSite) === siteKey(site));
                if (managed && previous && (!expected || !covered.some((c) => c.adapterId === id && c.siteFile === siteKey(site) && c.artifactDigest === previous.digest && c.expectedFragmentDigest === valueDigest(expected.value)))) {
                  throw new SharedRootClaimConflictError(`shared root claim conflict: ${site.file} holds ${name} without a matching signed claim for the recorded artifact; repair is refused${elsewhereHint(adapterList, surface, scope, name, [id])}`);
                }
                if ((!recorded || !expected) && !force) throw new DecisionError({ code: EXIT.needsHuman, lines: [...lines, replayGuidance(adapterList, previous, scope, surface)] });
                if (expected && !sameJson(entries[name], expected.value) && !force) {
                  throw new DecisionError({ code: EXIT.needsHuman, lines: [...lines, `config drift: ${site.file} holds a ${name} that differs from the recorded entry`, `run ${forceRepairCommand(name, scope)} to put it back, or rerun install with --force`] });
                }
              }
            }
            effectiveTargets = [...new Set([...(previous?.targets ?? []), ...targets])];
            const entry: LockEntry = {
              name, kind: "mcp_server", source: "local", ref: resolve(dir), digest,
              license: meta.license, licenseSource: meta.license ? "declared" : "unknown",
              targets: effectiveTargets, renderVersion: 1,
            };
            const at = new Date().toISOString();
            // D-225: every write records its claims; only a managed root requires them.
            const claimsAfter: ServerClaim[] = [
              ...claims.filter((c) => c.name !== name),
              ...uncovered.filter((c) => managed || previous?.targets.includes(c.adapterId)),
              ...existing.map(({ id, site }) => ({ ...makeClaim(name, digest, id, site, site.entry(freshServer), at), ...projectMark(surface, scope) })),
            ];
            const configOrigins: Record<string, ConfigOrigin> = {};
            return {
              artifactKind: "mcp_server" as const,
              force,
              lockAfter: { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] },
              recordsAfter: state.records,
              claimsAfter,
              configOrigins,
              entries: existing.map(({ id, site, expectation }) => {
                const value = site.entry(freshServer);
                const rendered = renderConfigWrite(site, name, value, expectation);
                if (rendered.origin) configOrigins[siteKey(site)] = rendered.origin;
                return {
                  sides: entrySides(expectation, value),
                  artifact: { name, kind: "mcp_server" as const }, adapterId: id, target: site.file, targetKind: "config" as const,
                  before: configBeforeInput(rendered), after: { kind: "file" as const, digest: rendered.afterDigest, mode: rendered.mode },
                  bytes: rendered.next,
                };
              }),
              journal: { verb: verb === "update" ? "update" as const : "install" as const, name, source: "local", targets: effectiveTargets },
              verifySource: () => {
                if (treeDigest(readSource(dir)) !== digest) throw new StoreError("the source changed during " + verb + ": " + dir);
              },
              writeStore: () => { const store = new Store(join(stateRoot(surface, scope), "store")); store.putTree(files); store.putMeta(digest, meta); },
            };
          }, { planOnly, expectedPlanDigest: request.expectedPlanDigest });
          const update: UpdateOutcome | undefined = verb === "update" ? { name, from: previousDigest ?? "", to: digest, unchanged: false } : undefined;
          if (planOnly) return { code: EXIT.clean, lines: [...lines, ...planPreviewLines(result.info)], plan: result.info, ...(update ? { update } : {}), server: snapshotServer };
          lines.push(`${verb === "update" ? "updated" : "installed"} ${name} → ${effectiveTargets.join(",")} (${digest.slice(0, 12)})`);
          return { code: EXIT.clean, lines, ...(update ? { update } : {}), server: snapshotServer };
        } catch (error) {
          if (error instanceof DecisionError) return error.decision;
          const code = exitFor(error);
          if (code !== null) return { code, lines: [...lines, (error as Error).message] };
          throw error;
        }
      });
    } catch (error) {
      const code = exitFor(error);
      if (code === null) throw error;
      lines.push((error as Error).message);
      return { code, lines };
    }
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    lines.push((error as Error).message);
    return { code, lines };
  }
}

export interface UpdateRequest {
  name: string;
  /** Harnesses to add; the recorded targets are always kept (D13: additive only). */
  targets?: readonly string[];
  approved: boolean;
  force?: boolean;
  planOnly?: boolean;
  expectedPlanDigest?: string;
}

export async function planUpdate(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: Omit<UpdateRequest, "planOnly" | "expectedPlanDigest">,
): Promise<Decision> {
  return updateArtifact(adapterList, surface, scope, { ...request, planOnly: true });
}

function markRecoveredAnswer(answer: Decision, recovered: boolean): Decision {
  if (!recovered) return answer;
  const plan = answer.plan ? (answer.plan.recovered ? answer.plan : { ...answer.plan, recovered: true }) : undefined;
  if (answer.lines.includes(RECOVERED_NOTE) && (!answer.plan || answer.plan.recovered)) return answer;
  const lines = [...answer.lines];
  if (!lines.includes(RECOVERED_NOTE)) {
    const at = lines.findIndex((line) => line.startsWith("plan: "));
    if (at >= 0) lines.splice(at, 0, RECOVERED_NOTE);
    else lines.unshift(RECOVERED_NOTE);
  }
  return { ...answer, lines, ...(plan ? { plan } : {}) };
}

/**
 * D13: update a recorded skill or mcp_server from its recorded source in every root that holds it.
 * Requested harnesses are additive; every recorded destination materializes the new bytes, and an
 * unchanged source with no new harness is a read-only no-op after recovery-first runs.
 */
export async function updateArtifact(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: UpdateRequest,
): Promise<Decision> {
  const { name, approved, force = false, planOnly = false, expectedPlanDigest } = request;
  try {
    assertArtifactName(name, "update");
  } catch (error) {
    if (!(error instanceof LockError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  const requested: string[] = [];
  for (const id of request.targets ?? []) {
    if (requested.includes(id)) return { code: EXIT.needsHuman, lines: [`duplicate target: ${id}`] };
    if (!adapterList.some((a) => a.id === id)) return { code: EXIT.needsHuman, lines: [`unknown harness: ${id}`] };
    requested.push(id);
  }
  if (request.targets !== undefined && requested.length === 0) return { code: EXIT.needsHuman, lines: ["update needs at least one harness target"] };
  let recovered: boolean;
  try { recovered = await recoverBeforeRead(adapterList, surface, scope); }
  catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [(error as Error).message] };
  }
  const lock = readLock(lockPath(surface, scope));
  const entry = lock?.entries.find((e) => e.name === name);
  if (!entry) return { code: EXIT.needsHuman, lines: [`not ours: ${name}`] };
  if (entry.targets.length === 0) {
    return { code: EXIT.needsHuman, lines: [`update needs the harnesses ${name} was installed for, and the lock names none; the harnesses this hub knows are ${adapterList.map((a) => a.id).join(", ")}`] };
  }
  // An older build stored the path as typed; read against this directory it can name another artifact.
  if (!isAbsolute(entry.ref)) {
    const project = scope === "project" ? " --project" : "";
    return { code: EXIT.needsHuman, lines: [
      `cannot update ${name}: the lock records its source as ${previewSafe(entry.ref)}, which is not an absolute path`,
      `install it again from its directory${scope === "project" ? ", run from the project root" : ""}: installagents install <dir> --name ${name} --target ${entry.targets.join(",")}${project} --confirm`,
    ] };
  }
  const mine = entryAt(adapterList, surface, scope, entry);
  if (typeof mine === "string") return { code: EXIT.needsHuman, lines: [mine] };
  const union = [...new Set([...mine.targets, ...requested.filter((id) => !mine.targets.includes(id))])];
  let files: TreeFile[];
  try {
    files = readSource(entry.ref);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    const cause = error.message.match(/: ([A-Z][A-Z0-9_]*)$/)?.[1] ?? error.message;
    return { code: EXIT.needsHuman, lines: [`cannot update ${name}: the source at ${entry.ref} cannot be read (${cause})`] };
  }
  let kind: string;
  let server: McpServer | null;
  try {
    const manifestInfo = lstatSync(join(entry.ref, "manifest.json"), { throwIfNoEntry: false });
    if (manifestInfo?.isSymbolicLink()) return { code: EXIT.needsHuman, lines: [`cannot read manifest.json in the tree at ${entry.ref}: it is a link, and a link is never followed`] };
    if (manifestInfo && !manifestInfo.isFile()) return { code: EXIT.needsHuman, lines: [`cannot read manifest.json in the tree at ${entry.ref}: it is not a regular file`] };
    const artifact = readArtifact(files);
    kind = artifact.kind;
    server = artifact.server;
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  if (kind !== "skill" && kind !== "mcp_server") return { code: EXIT.needsHuman, lines: [`cannot update ${name}: manifest kind ${kind} is not supported`] };
  const atHome = homeProjectRefusal(surface, adapterList, scope, union, kind);
  if (atHome) return { code: EXIT.needsHuman, lines: [atHome] };
  const digest = treeDigest(files);
  const added = union.some((id) => !mine.targets.includes(id));
  if (digest === entry.digest && !added) {
    return markRecoveredAnswer({ code: EXIT.clean, update: { name, from: entry.digest, to: entry.digest, unchanged: true }, lines: [`unchanged ${name} (${digest.slice(0, 12)})`] }, recovered);
  }
  if (kind === "mcp_server") {
    return markRecoveredAnswer(await installServer(adapterList, surface, scope, {
      name, dir: entry.ref, server: server!, targets: union, approved, force, verb: "update", planOnly, expectedPlanDigest,
    }), recovered);
  }
  return markRecoveredAnswer(await installArtifact(adapterList, surface, scope, {
    dir: entry.ref, name, targets: union, approved, force, verb: "update", planOnly, expectedPlanDigest,
  }), recovered);
}

export function configSites(adapterList: readonly Adapter[], entry: LockEntry, scope: Scope, surface: Surface): ConfigTarget[] {
  return entry.targets.flatMap((id) => {
    const site = adapterList.find((a) => a.id === id)?.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot });
    return site ? [site] : [];
  });
}

/** The entry each file should hold, read from the store's copy of the manifest; null when it cannot. */
export function expectedEntries(adapterList: readonly Adapter[], entry: LockEntry, scope: Scope, surface: Surface): { site: ConfigTarget; value: Record<string, unknown>; server: McpServer }[] | null {
  let server: ReturnType<typeof readStoredServer>;
  try { server = readStoredServer(join(stateRoot(surface, scope), "store"), entry.digest); } catch (error) {
    if (error instanceof UnreadableBlobError) return null;
    throw error;
  }
  if (!server) return null;
  return configSites(adapterList, entry, scope, surface).map((site) => ({ site, value: site.entry(server), server }));
}

/** The one executable invitation to replace a drifted config entry in this scope (A7/D9). */
function forceRepairCommand(name: string, scope: Scope): string {
  return `installagents repair ${name} --force --confirm${scope === "project" ? " --project" : ""}`;
}

/** No expected fragment can be derived, so neither force-repair nor adopting current config is offered. */
function replayGuidance(adapterList: readonly Adapter[], entry: LockEntry, scope: Scope, surface: Surface): string {
  const files = configSites(adapterList, entry, scope, surface).map((site) => site.file);
  return `the store cannot replay ${entry.name}; reinstall it from the original source with installagents install --force --confirm${scope === "project" ? " --project" : ""} after removing any unowned manual entry, or manually remove ${entry.name} from ${files.join(", ") || "the config file"}`;
}

/** A project config entry without a matching signed claim is never adopted or force-repaired. */
function unclaimedGuidance(adapterList: readonly Adapter[], entry: LockEntry, scope: Scope, surface: Surface): string {
  const files = configSites(adapterList, entry, scope, surface).map((site) => site.file);
  return `the entry is unclaimed or its signed claim does not match; reinstall ${entry.name} from the original source with installagents install --force --confirm${scope === "project" ? " --project" : ""} after removing any unowned manual entry, or manually remove ${entry.name} from ${files.join(", ") || "the config file"}`;
}

/** Recompute D9 ownership for one project server target from trusted state and the replayed manifest. */
function projectServerProven(adapterList: readonly Adapter[], surface: Surface, scope: Scope, entry: LockEntry, adapterId: string): boolean {
  if (scope !== "project" || entry.kind !== "mcp_server") return true;
  const adapter = adapterList.find((a) => a.id === adapterId);
  const site = adapter?.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot });
  if (!site) return false;
  let state: ReturnType<typeof readTrustedState>;
  try { state = readTrustedState(surface, scope); } catch { return false; }
  const claim = state.state.serverClaims?.find((c) => c.name === entry.name && c.adapterId === adapterId && c.artifactDigest === entry.digest && c.siteFile === canonicalPath(site.file));
  if (!claim) return false;
  try {
    const server = readStoredServer(join(stateRoot(surface, scope), "store"), entry.digest);
    return !!server && claim.expectedFragmentDigest === valueDigest(site.entry(server));
  } catch { return false; }
}

/**
 * The way out for an install whose recorded digest counts a Python cache (D-47), or null for any other. `update`
 * writes the tree without it; `repair` would replay it.
 */
function olderCacheAdvice(record: TreeRecord, digest: string, name: string, scope: Scope): string | null {
  const without = digestWithoutCaches(record, digest);
  if (without === null || without === digest) return null;
  return `an earlier build recorded it with a Python cache; run update ${name} --confirm${scope === "project" ? " --project" : ""}, or reinstall it from a source`;
}

/**
 * Whether a copy is the recorded tree, or that tree with execute added by hand, as on a copy an older build wrote
 * without the bit. An older build also recorded Python caches, which no reader counts now: the stored record,
 * which has to reproduce the recorded digest, says what the rest of that tree was (D-47).
 */
function holdsBytes(dest: string, digest: string, storeRoot: string): boolean {
  const files = readTree(dest, TREE_CEILING);
  const found = [treeDigest(files), treeDigest(files.map(withoutExecutable))];
  if (found.includes(digest)) return true;
  let record: TreeRecord | null;
  try { record = readTreeRecordAt(storeRoot, digest); } catch { return false; }   // no readable record: not provably ours
  const without = record && digestWithoutCaches(record, digest);
  return !!without && found.includes(without);
}

/** `remove` for an `mcp_server`: one config entry per harness, and the lock entry that named them. */
/** D-171: resolve what a removal would really touch before either surface opens its door. */
export type RemoveResolution =
  | { ok: false; lines: string[] }
  | {
      ok: true;
      wanted: string[];
      effective: string[];
      destinations: string[];
      /** Warning lines a person reads before the would-remove/remove line (D-174). */
      lines: string[];
      managed?: boolean;
      remainingTargets?: string[];
      scoped?: { id?: string; site: ConfigTarget; value: Record<string, unknown> }[];
      claimedSites?: string[];
      coveredClaims?: { adapterId: string; siteFile: string }[];
      skill?: {
        destinations: { adapter: Adapter; target: InstallTarget; dest: string; recordDigest: string | null }[];
        stale: string[];
      };
    };

export function resolveRemoveTargets(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  name: string,
  entry: LockEntry,
  targets?: readonly string[],
  force = false,
): RemoveResolution {
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const byId = (id: string): Adapter | undefined => adapterList.find((a) => a.id === id);
  const wanted = targets && targets.length ? [...new Set(targets)] : entry.targets;
  const narrowed = entry.targets.filter((id) => wanted.includes(id));
  const missing = [entry.targets.length === 0
    ? "not ours: " + name + " is not installed for any harness; the lock names none"
    : "not ours: " + name + " is not installed for " + wanted.join(", ") + "; the lock names " + entry.targets.join(", ")];
  if (wanted.some((id) => !entry.targets.includes(id))) return { ok: false, lines: missing };
  if (entry.kind === "mcp_server") {
    const identity = resolveAuthIdentity(surface, scope);
    const managed = requiresClaims(surface, scope);
    const expected = expectedEntries(adapterList, entry, scope, surface);
    if (!expected) return { ok: false, lines: [replayGuidance(adapterList, entry, scope, surface)] };
    if (!narrowed.length) return { ok: false, lines: missing };
    const hasConfig = (id: string): boolean => adapterList.some((a) => a.id === id && a.config?.(scope, opts));
    let effective = [...new Set(narrowed.filter(hasConfig))];
    if (!effective.length) {
      return { ok: false, lines: ["not ours: " + name + " is not installed for " + wanted.join(", ") + "; none of those harnesses declares an MCP config file in this scope"] };
    }
    let coveredClaims: ServerClaim[] | null = null;
    let remainingTargets: string[] = effective;
    let scopedSites: { id: string; site: ConfigTarget; value: Record<string, unknown> }[];
    if (managed) {
      const trusted = readTrustedState(surface, scope);
      const claims = (trusted.state.serverClaims ?? []).filter((cl) => cl.name === name);
      coveredClaims = claims.filter((cl) => coveredClaim(adapterList, surface, scope, effective, cl));
      if (!claims.length) throw new SharedRootClaimConflictError(`not ours: ${name} has no signed site claim in ${scope}; an unclaimed entry is foreign even with --force${elsewhereHint(adapterList, surface, scope, name, effective)}`);
      if (!coveredClaims.length) throw new SharedRootClaimConflictError(`shared root claim conflict: ${name} has no covered claim for the requested targets ${effective.join(", ")} in ${scope}; signed claims are at ${claims.map((cl) => cl.siteFile).join(", ")}${elsewhereHint(adapterList, surface, scope, name, effective)}`);
      remainingTargets = [...new Set(claims.filter((cl) => !coveredClaims!.includes(cl)).map((cl) => cl.adapterId))];
      scopedSites = [];
      for (const claim of coveredClaims) {
        const match = expected.find(({ site }) => siteKey(site) === claim.siteFile);
        if (!match || claim.artifactDigest !== entry.digest || claim.expectedFragmentDigest !== valueDigest(match.value) || claim.state !== "committed") {
          throw new SharedRootClaimConflictError(`shared root claim conflict: the claim for ${name} at ${claim.siteFile} does not match the recorded artifact; refusing to remove${elsewhereHint(adapterList, surface, scope, name, [claim.adapterId])}`);
        }
        const fileExists = lstatSync(match.site.file, { throwIfNoEntry: false }) !== undefined;
        const entries = readConfigEntries(match.site);
        if (!Object.hasOwn(entries, name)) {
          if (!fileExists) continue; // an absent covered file drops only that site's claim
          return { ok: false, lines: [`not ours: ${name} is not in ${match.site.file}`] };
        }
        if (!sameJson(entries[name], match.value)) {
          return { ok: false, lines: [
            "not ours: " + match.site.file + " holds a " + name + " that differs from the recorded entry",
            "run " + forceRepairCommand(name, scope) + " to put the recorded entry back, then remove",
          ] };
        }
        scopedSites.push({ id: claim.adapterId, site: match.site, value: match.value });
      }
      effective = scopedSites.length ? [...new Set(scopedSites.map(({ id }) => id))] : [...new Set(coveredClaims.map((cl) => cl.adapterId))];
    } else {
      const present = expected.filter(({ site }) => Object.hasOwn(readConfigEntries(site), name));
      const drifted = present.filter(({ site, value }) => !sameJson(readConfigEntries(site)[name], value));
      if (drifted.length) {
        return { ok: false, lines: [
          "not ours: " + drifted[0]!.site.file + " holds a " + name + " that differs from the recorded entry",
          "run " + forceRepairCommand(name, scope) + " to put the recorded entry back, then remove",
        ] };
      }
      const siteId = (file: string): string | undefined => entry.targets.find((t) => adapterList.find((x) => x.id === t)?.config?.(scope, opts)?.file === file);
      scopedSites = present.filter(({ site }) => { const id = siteId(site.file); return id !== undefined && effective.includes(id); }).map(({ site, value }) => ({ id: siteId(site.file)!, site, value }));
      if (!scopedSites.length) {
        const files = expected.filter(({ site }) => { const id = siteId(site.file); return id !== undefined && effective.includes(id); }).map(({ site }) => site.file);
        const at = files.length ? files : expected.map(({ site }) => site.file);
        return { ok: false, lines: ["not ours: " + name + " is not in " + at.join(", ")] };
      }
    }
    const scoped = scopedSites.map(({ id, site, value }) => ({ id, site, value }));
    const claimedSites = managed ? coveredClaims!.map((cl) => cl.siteFile) : scoped.map(({ site }) => site.file);
    const covered = managed ? coveredClaims!.map((cl) => ({ adapterId: cl.adapterId, siteFile: cl.siteFile })) : undefined;
    return { ok: true, wanted, effective, destinations: [...new Set(scoped.map(({ site }) => site.file))], lines: [], scoped, managed, remainingTargets, claimedSites, coveredClaims: covered };
  }
  // D-174: the skill preflight lives here so both surfaces refuse before either door opens.
  let state: UserState | null;
  try {
    state = readTrustedState(surface, scope).state;
  } catch (error) {
    if (error instanceof RecordError || exitFor(error) !== null) return { ok: false, lines: [(error as Error).message] };
    throw error;
  }
  if (!narrowed.length) return { ok: false, lines: missing };
  const repointed = repointedDestination(surface, scope, state, name, skillDests(adapterList, surface, scope, name, narrowed));
  if (repointed?.present && !force) return { ok: false, lines: [repointedLine(repointed, "remove", false)] };
  // Every destination is validated before the first delete, so a refused name cannot leave a
  // half-removal behind.
  const destinations: { adapter: Adapter; target: InstallTarget; dest: string; recordDigest: string | null }[] = [];
  for (const id of narrowed) {
    const adapter = byId(id);
    if (!adapter) continue;
    for (const target of adapter.targets(scope, opts)) {
      const dest = join(target.base, name);
      try {
        assertDirectChild(target.base, dest);
      } catch (error) {
        if (!(error instanceof LockError)) throw error;
        return { ok: false, lines: [error.message] };
      }
      if (destinations.some((d) => canonicalTarget(d.dest) === canonicalTarget(dest))) continue;
      // Ownership is a destination, not a name; absent bytes are skipped, and bytes that match the
      // lock's digest are the hub's evidence even when the dated record is gone (rule 25, D-57).
      // D-79: the record alone no longer proves it - the disk must still hash to the digest it carries.
      if (scope === "project" && !entry.targets.includes(id)) {
        if (pathPresent(dest)) return { ok: false, lines: [`not ours: ${dest} is not a destination the hub recorded`] };
        continue;
      }
      const committed = state?.records.find((r) => canonicalTarget(r.target) === canonicalTarget(dest) && r.state === "committed");
      let recordDigest = committed?.digest ?? null;
      let unreadableCause: string | null = null;
      if (!committed && pathPresent(dest)) {
        // D8: an unsigned project lock is never skill ownership evidence; rule 25 is user-private only.
        if (scope === "project") return { ok: false, lines: [`not ours: ${dest} is not a destination the hub recorded`] };
        try {
          recordDigest = holdsBytes(dest, entry.digest, join(stateRoot(surface, scope), "store")) ? entry.digest : null;
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
          unreadableCause = error.message;
        }
      }
      if (scope === "project" && committed && pathPresent(dest)) {
        if (committed.digest !== entry.digest) return { ok: false, lines: [`not ours: ${dest} is not the version the lock names`] };
        if (!force) {
          let same = false;
          try { same = holdsBytes(dest, committed.digest, join(stateRoot(surface, scope), "store")); } catch { same = false; }
          if (!same) return { ok: false, lines: [`refused: ${dest} has changed since it was recorded; rerun with --force to remove it, or move it aside`] };
        }
      }
      if (pathPresent(dest) && recordDigest === null) {
        const line = `not ours: ${dest} is not a destination the hub recorded`;
        return { ok: false, lines: unreadableCause ? [`${line}: ${unreadableCause}`] : [line] };
      }
      destinations.push({ adapter, target, dest, recordDigest });
    }
  }
  // D-169: the lock can name harnesses that never resolved to a destination (removed adapter, typo,
  // config-less server harness). Only what this removal actually takes back reaches the door,
  // lines, journal and lock write; a request resolving to nothing refuses before any of them.
  // A shared destination belongs to every harness that resolves it: removing the copy for one
  // takes it from the others too, so the lock must not keep an id whose copy just went away.
  const removedDests = new Set(destinations.map((d) => canonicalTarget(d.dest)));
  const effective = [...new Set([
    ...destinations.map((d) => d.adapter.id),
    ...entry.targets.filter((id) => {
      const ad = byId(id);
      return ad !== undefined && ad.targets(scope, opts).some((t) => removedDests.has(canonicalTarget(join(t.base, name))));
    }),
  ])];
  if (!effective.length) {
    return { ok: false, lines: ["not ours: " + name + " is not installed for " + wanted.join(", ") + "; none of those harnesses resolves a destination in this scope"] };
  }
  const lines: string[] = repointed ? [repointed.present ? repointedLine(repointed, "remove", true) : vacatedLine(repointed)] : [];
  // C2.1: remove takes back what the hub wrote. A destination holding only files the artifact never
  // named is the person's now, and deleting it would take their work with no undo.
  const removingByDigest = (() => {
    try {
      const root = join(stateRoot(surface, scope), "store");
      assertNoLink(join(root, "blobs"));
      assertNoLink(join(root, "trees"));
      return new Set((readTreeRecordAt(root, entry.digest) ?? []).map((f) => f.path));
    } catch {
      return new Set<string>();
    }
  })();
  for (const { dest, recordDigest } of destinations) {
    const verdict = canReplaceWithoutForce(recordDigest, dest, entry.digest, force, removingByDigest);
    lines.push(...verdict.lines);
    if (!verdict.ok) return { ok: false, lines };
  }
  // A destination the adapters no longer list keeps its record and still reads as ours. A partial
  // (D-100) removal is not that case: a copy still owned by a harness the lock names is not stale,
  // and this remove must not take it back - the lock entry keeps that harness.
  const listed = new Set(destinations.map((d) => d.dest));
  const kept = new Set(entry.targets.filter((id) => !effective.includes(id)).flatMap((id) => { const ad = byId(id); return ad ? ad.targets(scope, opts).map((t) => join(t.base, name)) : []; }));
  const listedCanonical = new Set([...listed].map(canonicalTarget));
  const keptCanonical = new Set([...kept].map(canonicalTarget));
  const stale: string[] = [];
  const excluded: string[] = [];
  const staleRecords = (state?.records ?? [])
    .filter((r) => {
      const targetKey = canonicalTarget(r.target);
      if (!(r.state === "committed" && basename(targetKey) === name && r.digest === entry.digest && !listedCanonical.has(targetKey) && !keptCanonical.has(targetKey))) return false;
      if (r.projectRoot !== undefined && !(scope === "project" && r.projectRoot === canonicalPath(surface.projectRoot))) return false;
      // D-281: on a shared root a user copy sits in the same state; a project remove says nothing about it.
      if (scope === "project" && isRegisteredSkillTarget(adapterList, surface, "user", r.target)) return false;
      if (isRegisteredSkillTarget(adapterList, surface, scope, r.target)) return true;
      if (!excluded.includes(r.target)) excluded.push(r.target);
      return false;
    });
  for (const record of staleRecords) {
    if (stale.some((target) => canonicalTarget(target) === canonicalTarget(record.target))) continue;
    const verdict = canReplaceWithoutForce(record.digest, record.target, entry.digest, force, removingByDigest);
    lines.push(...verdict.lines);
    if (!verdict.ok) return { ok: false, lines };
    stale.push(record.target);
  }
  return {
    ok: true,
    wanted,
    effective,
    destinations: [...new Set(destinations.map((d) => d.dest)), ...stale],
    lines: [...lines, ...excluded.map((target) => `left untouched: ${target} is outside the registered adapter roots`)],
    skill: { destinations, stale },
  };
}

export async function removeServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  name: string,
  entry: LockEntry,
  approved: boolean,
  targets?: string[],
  force = false,
  options: { planOnly?: boolean; expectedPlanDigest?: string } = {},
): Promise<Decision> {
  const lines: string[] = [];
  const planOnly = options.planOnly === true;
  let plan: RemoveResolution;
  try { plan = resolveRemoveTargets(adapterList, surface, scope, name, entry, targets, force); }
  catch (error) { const code = exitFor(error); if (code === null) throw error; return { code, lines: [...lines, (error as Error).message] }; }
  if (!plan.ok) return { code: EXIT.needsHuman, lines: plan.lines };
  const { effective, destinations } = plan;
  const scoped = plan.scoped!;
  const hasConfig = (id: string): boolean => adapterList.some((a) => a.id === id && a.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot }));
  // What this call takes back: the sites it edits, and a covered claim whose config file is already gone.
  const taken = new Set([...effective, ...(plan.coveredClaims ?? []).map((cl) => cl.adapterId)]);
  const requested = new Set(plan.wanted);
  // D-225: asked for, installed, and left in place because nothing here proves it is the hub's.
  const shared = resolveAuthIdentity(surface, scope).shared;
  const left = plan.managed && shared ? (targets?.length ? targets : entry.targets).filter((id) => entry.targets.includes(id) && !taken.has(id) && hasConfig(id)) : [];
  const lockFile = lockPath(surface, scope);
  const answer = askDoor({ verb: "remove", name, scope, destinations, targets: effective }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, scope, { verb: "refusal", name, targets: effective });
    return { code: EXIT.needsHuman, lines: [
      `would remove ${name} from ${answer.preview.destinations.join(", ")}`,
      ...refusalLinesFor(answer, `nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`),
    ] };
  }
  try {
    const result = await writeAllowed(answer, () => transact(adapterList, surface, scope, async (state) => {
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      const claims = state.serverClaims ?? [];
      const lockTargets = current.entries.find((e) => e.name === name)?.targets ?? [];
      const deadClaims = claims.filter((cl) => cl.name === name && cl.projectRoot !== undefined && !existsSync(cl.projectRoot));
      // D-225: a shared root drops only the claims this call takes back. An unmanaged call drops every claim of a harness it takes,
      // except a home project claim that still matches the lock; a harness it leaves keeps its claim while the lock names it and it has a config.
      const removedClaim = (cl: ServerClaim): boolean => cl.name === name && (plan.managed
        ? (plan.coveredClaims ?? []).some((cc) => cc.adapterId === cl.adapterId && cc.siteFile === cl.siteFile)
        : projectOnlyClaim(adapterList, surface, cl) ? false : requested.has(cl.adapterId) ? !homeProjectClaim(adapterList, surface, entry, cl) : !(lockTargets.includes(cl.adapterId) && hasConfig(cl.adapterId)));
      const claimsAfter = claims.filter((cl) => !removedClaim(cl) && !deadClaims.includes(cl));
      const claimed = claimsAfter.filter((cl) => cl.name === name && (plan.managed || lockTargets.includes(cl.adapterId))).map((cl) => cl.adapterId);
      // D-225: a harness this call did not take back stays recorded, claimed or not.
      // In a project of its own claims are always required, so there the lock follows the claims as before.
      const unclaimed = plan.managed && !shared ? [] : lockTargets.filter((id) => !taken.has(id) && hasConfig(id)
        && !(deadClaims.some((cl) => cl.adapterId === id) && !claimsAfter.some((cl) => cl.name === name && cl.adapterId === id)));
      const remaining = [...new Set([...claimed, ...unclaimed])];
      const lockAfter = { version: 1 as const, entries: current.entries.flatMap((e) => (e.name !== name ? [e] : remaining.length ? [{ ...e, targets: remaining }] : [])) };
      const configOrigins: Record<string, null> = {};
      const entries = scoped.filter((row, index) => scoped.findIndex((other) => siteKey(other.site) === siteKey(row.site)) === index).map(({ id, site, value }) => {
        const rendered = renderConfigRemoval(site, name, { expected: value }, state.configOrigins?.[siteKey(site)]);
        if (!rendered.removed) throw new ConfigError(`${site.file} does not hold a ${name} entry`);
        if (rendered.emptied) configOrigins[siteKey(site)] = null;
        return { artifact: { name, kind: "mcp_server" as const }, adapterId: id!, target: site.file, targetKind: "config" as const,
          sides: entrySides({ expected: value }), before: configBeforeInput(rendered)!,
          ...(rendered.next === null
            ? { after: { kind: "absent" as const } }
            : { after: { kind: "file" as const, digest: rendered.afterDigest!, mode: rendered.mode }, bytes: rendered.next }) };
      });
      return { artifactKind: "mcp_server", force, lockAfter, recordsAfter: state.records, claimsAfter, configOrigins, entries,
        journal: { verb: "remove", name, targets: effective, digest: entry.digest, source: entry.source } };
    }, { planOnly, expectedPlanDigest: options.expectedPlanDigest }));
    if (planOnly) return { code: EXIT.clean, lines: [...lines, ...planPreviewLines(result.info)], plan: result.info };
  } catch (error) {
    if (error instanceof DecisionError) return error.decision;
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  const sites = scoped.length ? [...new Set(scoped.map(({ site }) => site.file))] : [...new Set(plan.claimedSites ?? [])];
  if (left.length) lines.push(`${name} stays installed for ${left.join(", ")}: no signed claim for it here; run remove from another directory, without --project`);
  return { code: EXIT.clean, lines: [...lines, `removed ${name} from: ${sites.join(", ")}`] };
}

/** `repair` for an `mcp_server`: put the recorded entry back into every config file the lock names. */
async function repairServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  name: string,
  entry: LockEntry,
  approved: boolean,
  force = false,
  options: { planOnly?: boolean; expectedPlanDigest?: string } = {},
): Promise<Decision> {
  const lines: string[] = [];
  const planOnly = options.planOnly === true;
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  let identity: AuthIdentity;
  let managedExpected: Array<{ site: ConfigTarget; value: Record<string, unknown>; server: McpServer }> | null = null;
  let managedCovered: ServerClaim[] | null = null;
  try {
    identity = resolveAuthIdentity(surface, scope);
    const expected = expectedEntries(adapterList, entry, scope, surface);
    if (!expected) throw new UnreplayableManifestError(replayGuidance(adapterList, entry, scope, surface));
    if (!expected.length) return { code: EXIT.needsHuman, lines: [`repair cannot write ${name}: the lock names ${entry.targets.join(", ")}, and none of those harnesses declares an MCP config file in this scope`] };
    if (requiresClaims(surface, scope)) {
      const state = readTrustedState(surface, scope).state;
      const claims = (state.serverClaims ?? []).filter((cl) => cl.name === name);
      if (!claims.length) throw new SharedRootClaimConflictError(`not ours: ${name} has no signed site claim in ${scope}; an unclaimed entry is foreign even with --force${elsewhereHint(adapterList, surface, scope, name, entry.targets)}`);
      const covered = claims.filter((cl) => coveredClaim(adapterList, surface, scope, entry.targets, cl));
      if (!covered.length) throw new SharedRootClaimConflictError(`shared root claim conflict: ${name} is claimed only outside this repair; refusing to touch it`);
      managedCovered = covered;
      managedExpected = covered.map((cl) => {
        const match = expected.find(({ site }) => siteKey(site) === cl.siteFile && adapterList.find((a) => a.id === cl.adapterId)?.config?.(scope, opts)?.file === site.file);
        if (!match || cl.artifactDigest !== entry.digest || cl.expectedFragmentDigest !== valueDigest(match.value) || cl.state !== "committed") {
          throw new SharedRootClaimConflictError(`shared root claim conflict: the claim for ${name} at ${cl.siteFile} does not match the recorded artifact; repair is refused${elsewhereHint(adapterList, surface, scope, name, [cl.adapterId])}`);
        }
        return match;
      });
    }
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  const expected = managedExpected ?? expectedEntries(adapterList, entry, scope, surface)!;
  // The launch the dialog names comes from the same read as the values the entries are written from.
  const server = expected[0]?.server;
  const plans = expected.map(({ site, value }) => {
    const entries = readConfigEntries(site);
    if (!Object.hasOwn(entries, name)) return { site, value, state: "missing" as const, expectation: { absent: true as const } };
    if (sameJson(entries[name], value)) return { site, value, state: "equal" as const, expectation: { expected: entries[name] } };
    return { site, value, state: "drift" as const, expectation: { expected: entries[name] } };
  });
  const drifted = plans.filter((p) => p.state === "drift");
  if (drifted.length && !force) {
    return { code: EXIT.needsHuman, lines: [
      ...drifted.map((p) => `config drift: ${p.site.file} holds a ${name} that differs from the recorded entry`),
      `run ${forceRepairCommand(name, scope)} to put the recorded entry back`,
    ] };
  }
  const todo = plans.filter((p) => p.state !== "equal");
  const lockFile = lockPath(surface, scope);
  const resolved = [...new Set(entry.targets.filter((id) => adapterList.some((a) => a.id === id && a.config?.(scope, opts))))];
  const scopedPlans = plans.filter((p) => { const id = entry.targets.find((t) => adapterList.find((a) => a.id === t)?.config?.(scope, opts)?.file === p.site.file); return managedExpected ? doorClaimTargets(adapterList, surface, scope, entry.targets, name, p.site).includes(id ?? "") : id !== undefined; });
  const doorTargets = [...new Set(scopedPlans.map((p) => entry.targets.find((t) => adapterList.find((a) => a.id === t)?.config?.(scope, opts)?.file === p.site.file)).filter((id): id is string => !!id))];
  const answer = askDoor({ verb: "repair", name, scope, destinations: (todo.length ? todo : plans).map(({ site }) => site.file), targets: doorTargets }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, scope, { verb: "refusal", name, targets: doorTargets });
    return { code: EXIT.needsHuman, needsConfirmation: true, lines: [
      `would repair ${name} into ${answer.preview.destinations.join(", ")}`,
      ...refusalLinesFor(answer, `nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`),
    ] };
  }
  try {
    const result = await writeAllowed(answer, () => transact(adapterList, surface, scope, async (state) => {
      const current = readLock(lockFile) ?? { version: 1 as const, entries: [] };
      const at = new Date().toISOString();
      const claims = state.serverClaims ?? [];
      let claimsAfter = claims;
      if (managedCovered) {
        claimsAfter = claims.map((cl) => {
          if (!managedCovered!.some((c) => c.name === cl.name && c.adapterId === cl.adapterId && c.siteFile === cl.siteFile)) return cl;
          const match = plans.find(({ site }) => siteKey(site) === cl.siteFile);
          return match ? { ...cl, artifactDigest: entry.digest, expectedFragmentDigest: valueDigest(match.value), state: "committed" as const, at } : cl;
        });
      } else {
        // D-225: a repaired harness keeps only a home project claim that still matches the lock; a harness this repair does not write loses its claim.
        claimsAfter = [...claims.filter((cl) => cl.name !== name || projectOnlyClaim(adapterList, surface, cl) || (resolved.includes(cl.adapterId) && homeProjectClaim(adapterList, surface, entry, cl))), ...plans.map(({ site, value }) => {
          const id = entry.targets.find((t) => adapterList.find((a) => a.id === t)?.config?.(scope, opts)?.file === site.file)!;
          return makeClaim(name, entry.digest, id, site, value, at);
        })];
      }
      const configOrigins: Record<string, ConfigOrigin> = {};
      const entries = todo.map(({ site, value, expectation }) => {
        const rendered = renderConfigWrite(site, name, value, expectation);
        if (rendered.origin) configOrigins[siteKey(site)] = rendered.origin;
        const adapterId = entry.targets.find((id) => adapterList.find((a) => a.id === id)?.config?.(scope, opts)?.file === site.file) ?? "";
        if (!adapterId) throw new ConfigError(`no harness in the lock owns the config file ${site.file}`);
        return { artifact: { name, kind: "mcp_server" as const }, adapterId, target: site.file, targetKind: "config" as const,
          sides: entrySides(expectation, value), before: configBeforeInput(rendered)!, after: { kind: "file" as const, digest: rendered.afterDigest!, mode: rendered.mode }, bytes: rendered.next };
      });
      return { artifactKind: "mcp_server", force, lockAfter: current, recordsAfter: state.records, claimsAfter, configOrigins, entries,
        journal: { verb: "repair", name, targets: doorTargets, digest: entry.digest, source: entry.source } };
    }, { planOnly, expectedPlanDigest: options.expectedPlanDigest }));
    if (planOnly) return { code: EXIT.clean, lines: [...lines, ...planPreviewLines(result.info)], plan: result.info, server };
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `repaired ${name}`] };
}

function doorClaimTargets(adapterList: readonly Adapter[], surface: Surface, scope: Scope, targets: readonly string[], name: string, site: ConfigTarget): string[] {
  return targets.filter((id) => coveredClaim(adapterList, surface, scope, [id], { kind: "mcp_server", name, artifactDigest: "", adapterId: id, siteFile: siteKey(site), expectedFragmentDigest: "", state: "committed", at: "" }));
}

export interface RepairRequest {
  name: string;
  approved: boolean;
  planOnly?: boolean;
  expectedPlanDigest?: string;
  /** `--force` is the way past a destination holding files the hub never wrote. */
  force: boolean;
}

/**
 * `repair`, as a use case: put back the bytes the lock pinned, in both shapes - a skills copy
 * rebuilt from the store record, and an `mcp_server` entry rewritten into the file the lock names.
 *
 * A3.6b (`D-9`): behaviour is the old CLI branch moved, not reinterpreted - the store is opened only
 * once the entry is known, every destination is validated before the first write, and `openJournal`
 * runs inside the writer lock before the first write in both shapes, as in every other writer.
 */
export async function repair(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: RepairRequest,
): Promise<Decision> {
  return afterRecovery(adapterList, surface, scope, () => repairRecovered(adapterList, surface, scope, request));
}

async function repairRecovered(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: RepairRequest,
): Promise<Decision> {
  const lines: string[] = [];
  const { name, approved, force } = request;
  const planOnly = request.planOnly === true;
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const byId = (id: string): Adapter | undefined => adapterList.find((a) => a.id === id);

  let lock: Lockfile | null;
  try {
    lock = readLock(lockPath(surface, scope));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [(error as Error).message] };
  }
  const entry = (lock ?? { version: 1, entries: [] as LockEntry[] }).entries.find((e) => e.name === name);
  if (!entry) return { code: EXIT.needsHuman, lines: [`not ours: ${name}`] };
  // S1.12 as in update: an entry that names no harness has nothing to repair into (D-159).
  if (entry.targets.length === 0) return { code: EXIT.needsHuman, lines: [`repair needs the harnesses ${name} was installed for, and the lock names none; the harnesses this hub knows are ${adapterList.map((a) => a.id).join(", ")}`] };
  const mine = entryAt(adapterList, surface, scope, entry);
  if (typeof mine === "string") return { code: EXIT.needsHuman, lines: [mine] };
  const known = mine.targets.filter((id) => byId(id) !== undefined);
  if (known.length === 0) {
    return { code: EXIT.needsHuman, lines: [`repair cannot use ${name}: the lock names unknown harness ${entry.targets.join(", ")}; the harnesses this hub knows are ${adapterList.map((a) => a.id).join(", ")}`] };
  }

  const moved = movedRefusal(adapterList, surface, scope, known, entry.kind);
  if (moved) return { code: EXIT.needsHuman, lines: [moved] };

  if (entry.kind === "mcp_server") {
    try { return await repairServer(adapterList, surface, scope, name, mine, approved, force, { planOnly, expectedPlanDigest: request.expectedPlanDigest }); }
    catch (error) {
      const code = exitFor(error);
      if (code === null) throw error;
      return { code, lines: [(error as Error).message] };
    }
  }
  // The store is opened only once the name and the entry are known: a refused verb still leaves
  // no directory behind (D-10).
  let record: ReturnType<Store["readTreeRecord"]>;
  try {
    const storeRoot = join(stateRoot(surface, scope), "store");
    assertNoLink(join(storeRoot, "blobs"));
    assertNoLink(join(storeRoot, "trees"));
    record = readTreeRecordAt(storeRoot, entry.digest);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  if (!record) return { code: EXIT.needsHuman, lines: [`the store cannot replay ${name}'s tree; reinstall from a source`] };
  // A blob that exists and cannot be read is not a missing blob: `store.get` names the cause now,
  // so it is answered here with the same sentence a damaged record gets.
  let files: TreeFile[];
  try {
    files = [];
    for (const f of record) {
      if (f.mode === "symlink") { files.push({ path: f.path, mode: "symlink", target: f.target ?? "" }); continue; }
      const content = readBlobAt(join(stateRoot(surface, scope), "store"), f.digest!);
      if (content === null) throw new StoreError(`the store is missing a file this install needs: ${f.path} (${f.digest})`);
      files.push({ path: f.path, mode: "file", content, ...(f.executable ? { executable: true as const } : {}) });
    }
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    // The store's own sentence names the file and the digest that is missing; the generic line
    // follows it so the person has both the cause and the way out (C2.3).
    return { code: EXIT.needsHuman, lines: [error.message, `the store cannot replay ${name}'s tree; reinstall from a source`] };
  }
  // The record has to reproduce the tree the lock pinned; one that does not is not a repair.
  if (treeDigest(files) !== entry.digest) return { code: EXIT.needsHuman, lines: [`the stored tree no longer matches ${name}'s digest` ] };
  // Replaying such a record stages a tree with the cache, which no reader counts, so it could only fail later.
  const advice = olderCacheAdvice(record, entry.digest, name, scope);
  if (advice) return { code: EXIT.needsHuman, lines: [`repair cannot replay ${name}: ${advice}`] };
  // Every destination is validated before the first write, so a refused one cannot leave a
  // half-repair behind.
  const destinations: { adapter: Adapter; target: InstallTarget; dest: string }[] = [];
  const seenDest = new Set<string>();
  const resolved: string[] = [];
  for (const id of mine.targets) {
    const adapter = byId(id);
    if (!adapter) continue;
    for (const target of adapter.targets(scope, opts)) {
      const dest = join(target.base, name);
      try {
        assertDirectChild(target.base, dest);
      } catch (error) {
        if (!(error instanceof LockError)) throw error;
        return { code: EXIT.needsHuman, lines: [error.message] };
      }
      if (!resolved.includes(adapter.id)) resolved.push(adapter.id);
      const key = canonicalTarget(dest);
      if (seenDest.has(key)) continue;
      seenDest.add(key);
      destinations.push({ adapter, target, dest });
    }
  }
  // C2.1, D-79 (ticket 02): `repair` puts back a damaged copy of this artifact, so a mismatched
  // digest is expected. A destination holding only files the artifact never named is not that
  // copy, and a committed record whose digest no longer matches the bytes on disk proves nothing
  // either - so the fingerprint (canReplaceWithoutForce) reads the disk itself. The repairing
  // set stays: it is the D-31 edited-copy path, our copy edited in place.
  const repairing = new Set(record.map((f) => f.path));
  let state: UserState | null;
  try {
    state = readTrustedState(surface, scope).state;
  } catch (error) {
    if (error instanceof RecordError || exitFor(error) !== null) return { code: EXIT.needsHuman, lines: [(error as Error).message] };
    throw error;
  }
  const managedProject = scope === "project" && requiresClaims(surface, scope);
  const repointed = repointedDestination(surface, scope, state, name, skillDests(adapterList, surface, scope, name, mine.targets));
  if (repointed?.present && !force) return { code: EXIT.needsHuman, lines: [repointedLine(repointed, "repair", false)] };
  if (repointed?.present) lines.push(repointedLine(repointed, "repair", true));
  else if (repointed) lines.push(vacatedLine(repointed));
  for (const { dest } of destinations) {
    const committed = state?.records.find((r) => canonicalTarget(r.target) === canonicalTarget(dest) && r.state === "committed");
    if (managedProject) {
      if (!committed || committed.digest !== entry.digest) return { code: EXIT.needsHuman, lines: [`not ours: ${dest} is not a destination the hub recorded`] };
      if (!force) {
        let diskDigest: string | null = null;
        try { diskDigest = pathPresent(dest) ? treeDigest(readTree(dest, TREE_CEILING)) : committed.digest; } catch { diskDigest = null; }
        if (diskDigest !== committed.digest) return { code: EXIT.needsHuman, lines: [`config drift: ${dest} has changed since it was recorded`, `run ${forceRepairCommand(name, scope)} to put the recorded copy back`] };
      }
    }
    const verdict = canReplaceWithoutForce(committed?.digest ?? null, dest, entry.digest, force, repairing);
    lines.push(...verdict.lines);
    if (!verdict.ok) return { code: EXIT.needsHuman, lines };
  }
  const lockFile = lockPath(surface, scope);
  // Same floor as install: the destinations are named, nothing is replaced until the call says so.
  const answer = askDoor({ verb: "repair", name, scope, destinations: destinations.map((d) => d.dest), targets: resolved }, { approved: approved || planOnly });
  if (!answer.allowed) {
    await appendEventLocked(surface, scope, { verb: "refusal", name, targets: resolved });
    return {
      code: EXIT.needsHuman,
      needsConfirmation: true,
      lines: [...lines,
        `would repair ${name} into ${answer.preview.destinations.join(", ")}`,
        ...refusalLinesFor(answer, `nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`)],
    };
  }
  try {
    const result = await writeAllowed(answer, () => transact(adapterList, surface, scope, (state, currentLock, identity) => {
      const current = currentLock ?? { version: 1 as const, entries: [] };
      const fresh = current.entries.find((e) => e.name === name);
      if (!fresh || fresh.kind !== "skill" || fresh.digest !== entry.digest) throw new StoreError(`not ours: ${name} changed before repair; rerun the command`);
      const entries: TxEntryInput[] = [];
      for (const { adapter, dest } of destinations) {
        const targetKey = canonicalTarget(dest);
        const before = skillBeforeAt(dest, force);
        if (managedProject) {
          const committed = state.records.find((rec) => canonicalTarget(rec.target) === targetKey && rec.state === "committed");
          if (!committed || committed.digest !== entry.digest) throw new StoreError(`not ours: ${dest} is not a destination the hub recorded`);
          if (!force && before.kind !== "absent" && before.digest !== committed.digest) throw new StoreError(`config drift: ${dest} has changed since it was recorded`);
        }
        entries.push({
          artifact: { name, kind: "skill" }, adapterId: adapter.id, target: dest, targetKind: "skill",
          before, after: { kind: "dir", digest: entry.digest }, files,
        });
      }
      const destKeys = new Set(destinations.map((d) => canonicalTarget(d.dest)));
      const at = new Date().toISOString();
      const recordsAfter: StateRecord[] = [
        ...state.records.filter((rec) => !(destKeys.has(canonicalTarget(rec.target)) && rec.state === "committed")),
        ...destinations.map((d) => ({ target: d.dest, digest: entry.digest, state: "committed" as const, at, kind: "skill" as const, ...(identity.authScope === "user" ? { real: canonicalTarget(d.dest) } : {}), ...projectMark(surface, scope) })),
      ];
      return {
        artifactKind: "skill", force, lockAfter: { version: 1, entries: current.entries },
        recordsAfter, claimsAfter: state.serverClaims ?? [], entries,
        journal: { verb: "repair", name, digest: entry.digest, source: entry.source, targets: resolved },
      };
    }, { planOnly, expectedPlanDigest: request.expectedPlanDigest }));
    if (planOnly) return { code: EXIT.clean, lines: [...lines, ...planPreviewLines(result.info)], plan: result.info };
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;   // a held writer lock is a sentence, not a stack
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `repaired ${name}`] };
}
