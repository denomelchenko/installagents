import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync, type Stats } from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import type { Adapter, ConfigTarget, InstallTarget, Scope } from "./adapter.js";
import { EXIT, exitFor } from "./exit.js";
import { Store, StoreError, assertNoLink, canReplaceWithoutForce, privateFile, readBlobAt, readTree, readTreeRecordAt, treeDigest, writeAtomic, TREE_CEILING, type TreeFile, type TreeRecord } from "./store.js";
import { UnreadableBlobError, readMetadata, readStoredServer, type McpServer } from "./manifest.js";
import { ConfigError, readConfigEntries, removeConfigEntry, sameJson, writeConfigEntry } from "./config.js";
import { askDoor, grantedLineFor, previewLaunch, previewLines, previewTree, refusalLinesFor, writeAllowed } from "./authorise.js";
import { LockError, WRITER, assertArtifactName, assertDirectChild, holderAlive, readLock, withWriterLock, writeLock, type LockEntry, type Lockfile } from "./lock.js";
import { GrantError, canonical, type Grant } from "./grant.js";
import { appendEvent, openJournal, settleJournal } from "./journal.js";
import { ROW_STATES, buildMatrix, failingState, type MatrixRow } from "./matrix.js";
import { RecordError, commitIntent, forgetTarget, grantPath, lockPath, readScopeGrant, readState, recordIntent, statePath, stateRoot, writeState, type Surface, type UserState } from "./state.js";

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

function removeStalePath(path: string, force: boolean): void {
  try {
    rmSync(path, { recursive: true, force: true });
  } catch (error) {
    if (!force) throw error;
    makeRemovable(path);
    rmSync(path, { recursive: true, force: true });
  }
}

type StaleSnapshot =
  | { kind: "symlink"; target: string }
  | { kind: "file"; content: Uint8Array }
  | { kind: "dir"; files: TreeFile[] };

/** Best-effort copy of a stale path before a forced removal, so a later failure can put it back. */
function snapshotStale(path: string): StaleSnapshot | null {
  try {
    const info = lstatSync(path, { throwIfNoEntry: false });
    if (!info) return null;
    if (info.isSymbolicLink()) return { kind: "symlink", target: readlinkSync(path) };
    if (info.isFile()) return { kind: "file", content: new Uint8Array(readFileSync(path)) };
    if (info.isDirectory()) return { kind: "dir", files: readTree(path, TREE_CEILING) };
    return null;
  } catch {
    return null;
  }
}

function restoreStale(path: string, snap: StaleSnapshot): void {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(dirname(path), { recursive: true });
  if (snap.kind === "symlink") { symlinkSync(snap.target, path); return; }
  if (snap.kind === "file") { writeFileSync(path, snap.content); return; }
  mkdirSync(path, { recursive: true });
  for (const f of snap.files) {
    const p = join(path, f.path);
    mkdirSync(dirname(p), { recursive: true });
    if (f.mode === "file") writeFileSync(p, f.content ?? new Uint8Array());
    else symlinkSync(f.target ?? "", p);
  }
}

/** Both roots, read and not yet refused: a caller that has its own refusal keeps it. */
export function readRoots(surface: Surface): Roots {
  return {
    locks: { user: readLock(lockPath(surface, "user")), project: readLock(lockPath(surface, "project")) },
    states: { user: readState(statePath(surface, "user")), project: readState(statePath(surface, "project")) },
  };
}

export function matrixRows(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): MatrixRow[] {
  const rows = buildMatrix(adapterList, {
    home: surface.home,
    projectRoot: surface.projectRoot,
    locks: roots.locks,
    states: roots.states,
  });
  return scope === "all" ? rows : rows.filter((r) => r.scope === scope);
}

/**
 * A3.1: `list` as a use case, with the rows both surfaces print. The CLI prints `lines` for a person
 * and the rows for `--json`; the tool returns them too, so the two cannot disagree about what is
 * installed — which they did while the tool rebuilt the matrix on its own.
 *
 * The grant is not here. A read verb that does not write does not read it, and echoing it from the
 * caller made the two doors disagree about the same request and made a damaged `grant.json` cost a
 * human their rows.
 */
export function list(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): { code: number; lines: string[]; data: MatrixRow[] } {
  const rows = matrixRows(adapterList, surface, roots, scope);
  const lines = rows.map((r) => `${r.origin === "hub" ? "\u2022" : " "} ${r.name}\t${r.harness}\t${r.state}`);
  return { code: EXIT.clean, lines, data: rows };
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
): { code: number; lines: string[] } {
  const rows = matrixRows(adapterList, surface, roots, scope);
  const drift = rows.filter((r) => r.state === "drift");
  const missing = rows.filter((r) => r.state === "missing");
  const unreadable = rows.filter((r) => r.state === "unreadable");
  const lines = [
    ...drift.map((r) => `drift: ${r.name} @ ${r.harness} → ${r.path}`),
    ...missing.map((r) => `missing: ${r.name} @ ${r.harness}`),
    ...unreadable.map((r) => `unreadable: ${r.name} @ ${r.harness}${r.reason ? ` — ${r.reason}` : ""}`),
  ];
  if (drift.length) return { code: EXIT.drift, lines };
  if (missing.length || unreadable.length) return { code: EXIT.missing, lines };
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

/** How a grant is named in one line: its root, and for a project grant the checkout it speaks for. */
function grantWords(value: Grant | null, which: Scope): string {
  if (!value) return `grant (${which}): none; every write needs --confirm`;
  const tag = value.projectRoot ? `project ${value.projectRoot}` : which;
  const until = value.expiresAt === null
    ? "until revoked"
    : Date.parse(value.expiresAt) <= Date.now() ? `expired at ${value.expiresAt}` : `until ${value.expiresAt}`;
  return `grant (${tag}): ${value.operations.join(",")} from ${value.sources.join(", ")} to ${value.targets.join(",")}, ${until}`;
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
  for (const which of scopes) {
    try { lines.push(grantWords(readScopeGrant(surface, which), which)); } catch (error) {
      // A grant that breaks a rule is one sentence, and the lines before it already said something.
      lines.push(error instanceof Error ? error.message : String(error));
      return { code: EXIT.needsHuman, lines };
    }
  }
  const writers = scopes.map((which) => WRITER(lockPath(surface, which))).filter((path) => existsSync(path));
  if (!writers.length) lines.push("writer lock: none");
  for (const path of writers) {
    let pid = 0;
    try { pid = Number(readFileSync(path, "utf8").trim()); } catch { /* released between the two reads */ }
    const who = Number.isInteger(pid) && pid > 0 ? `pid ${pid}` : "no pid";
    if (holderAlive(path)) lines.push(`writer lock: ${path} ${who} live - an install holds it`);
    else note(`writer lock: ${path} ${who} stale - a killed writer left it; the next install in this base clears it`);
  }
  for (const which of scopes) {
    const dir = stateRoot(surface, which);
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    const temps = names.filter((name) => name.endsWith(".tmp"));
    if (temps.length) note(`temp files: ${temps.length} in ${dir} - a killed writer left them; the next install in this base clears them`);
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
    for (const [label, path] of [["grant", grantPath(surface, which)], ["lock", lockPath(surface, which)], ["state", statePath(surface, which)]] as const) {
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
        note(`server ${entry.name} (${which}): ${error.message}; the store cannot replay its manifest; reinstall it from a source`);
        unreplayable.add(`${which}:${entry.name}`);
        continue;
      }
      if (!server) { note(`server ${entry.name} (${which}): the store cannot replay its manifest; reinstall it from a source`); unreplayable.add(`${which}:${entry.name}`); continue; }  // D-149: never silent-skip a corrupt stored server
      if (!commandFound(server.command)) note(`server ${entry.name} (${which}): command ${server.command} not found - the harness cannot launch it`);
    }
  }
  for (const state of ROW_STATES) lines.push(`${state} ${rows.filter((r) => r.state === state).length}`);
  for (const path of new Set(rows.filter((row) => row.origin === "foreign").map((row) => row.path))) {
    note(`foreign: ${path} - the hub did not install this; the lock names nothing here, so no verb will touch it`);
  }
  const seen = new Set(rows.map((r) => r.path));
  const stale: { name: string; target: string; force: boolean; scope: Scope }[] = [];
  const staleSeen = new Set<string>();
  for (const which of scopes) {
    const lock = roots.locks[which];
    for (const record of roots.states[which]?.records ?? []) {
      if (record.state !== "committed" || seen.has(record.target) || staleSeen.has(record.target)) continue;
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
      const record = roots.states[which]?.records.find((x) => x.target === target && x.state === "committed");
      if (record) return record.digest;
    }
    return null;
  };
  const provable = (r: MatrixRow): boolean => {
    if (r.origin !== "hub" || r.state === "unreadable") return false;
    if (r.kind === "mcp_server" || !r.path) return true;
    const scope = r.scope ?? "user";
    const digest = roots.locks[scope]?.entries.find((e) => e.name === r.name)?.digest;
    if (!digest) return true;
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
    // D-153: repair refuses a stored manifest the store cannot replay even with --confirm, so
    // advising it would send the person to a dead end; reinstall is the way back.
    if (unreplayable.has(`${r.scope ?? "user"}:${r.name}`)) {
      const what = r.kind === "mcp_server" ? "manifest" : "tree";
      lines.push(`${r.state}: ${r.name} @ ${r.harness} - the store cannot replay its ${what}; reinstall it from a source`);
      continue;
    }
    const proven = provable(r);
    lines.push(`${r.state}: ${r.name} @ ${r.harness} - run repair ${r.name} --confirm${proven ? "" : " --force"}${r.scope === "project" ? " --project" : ""}`);
    if (!proven) lines.push(`cannot prove ${r.path || r.name} is ours - the hub cannot prove the destination is its own; --force replaces it anyway`);
  }
  // D-103: a pass whose only finding is a temp file answered 1 (`missing`), and nothing was missing.
  // A finding is something to act on, which is the code `drift` already means for temp and stale.
  // R3 (D-119): that drift class is stale lock, temp, stale record, interrupted sibling, server
  // command and foreign destination — never a wider mode, which is a note (`modeNote`) and falls
  // through to `missing` when it is the only thing wrong.
  return { code: bad.some((r) => r.state === "drift") || stale.length || interrupted.length || findings ? EXIT.drift : EXIT.missing, lines };
}

/** The previous copy a failed install restores: the store already holds every blob it names. */
export function replay(store: Store, digest: string): TreeFile[] | null {
  const record = store.readTreeRecord(digest);
  if (!record) return null;
  const files: TreeFile[] = [];
  for (const f of record) {
    if (f.mode === "symlink") { files.push({ path: f.path, mode: "symlink", target: f.target ?? "" }); continue; }
    // C2.3: a missing blob used to become `new Uint8Array()`, so a rollback wrote zero-byte files over a
    // working install. The store is the only copy; if it is gone, the rollback cannot happen at all.
    const content = store.get(f.digest!);
    if (content === null) throw new StoreError(`the store is missing a file this install needs: ${f.path} (${f.digest})`);
    files.push({ path: f.path, mode: "file", content });
  }
  return files;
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
): { dest: string; id: string; verdict?: string[] } | null {
  for (const { dest, id } of dests) {
    if (!pathPresent(dest)) continue;
    // D-79: the record alone no longer opens the door; the predicate reads the disk itself, with
    // the same force and path set the second gate uses, so an edited copy of ours (D-31) still
    // installs and a swapped destination still refuses. A destination in the state or vouched for
    // by the lock carries the predicate verdict so install prints fingerprint wording.
    const committed = state?.records.find((r) => r.target === dest && r.state === "committed");
    if (!committed) {
      const previous = lock.entries.find((e) => dest.endsWith(`/${e.name}`) && e.targets.includes(id) && e.digest === newDigest);
      if (!previous) return { dest, id };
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

/**
 * C2.6: a commit is only true for bytes that are still the bytes. `commitIntent` alone answers about the
 * record it finds, not about the disk, so the tree is re-hashed and the answer is required as well.
 */
export function commitApplied(statePath: string, dest: string, digest: string): boolean {
  let matches = false;
  try {
    matches = treeDigest(readTree(dest, TREE_CEILING)) === digest;
  } catch {
    matches = false;
  }
  // The bytes answer first: committing a record for bytes that changed under the write would leave a
  // claim no later verb can prove, which is worse than no claim at all.
  if (!matches) return false;
  return commitIntent(statePath, dest, digest);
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
export function settleIntents(surface: Surface, scope: Scope, store: Store): number {
  const state = readState(statePath(surface, scope));
  if (!state) return 0;
  let settled = 0;
  for (const record of [...state.records]) {
    if (record.state !== "intent") continue;
    let matches = false;
    try {
      matches = existsSync(record.target) && treeDigest(readTree(record.target, TREE_CEILING)) === record.digest;
    } catch {
      matches = false;
    }
    // A server's intent names a config file, not a tree, so the digest check does not apply to it.
    const present = existsSync(record.target);
    if (matches) {
      if (commitIntent(statePath(surface, scope), record.target, record.digest)) {
        settled++;
        // §3.3: a write that committed and never told the journal gets its line here, with the
        // transaction's own instant — so the trail is whole even though no verb ran to complete it.
        const entry = readLock(lockPath(surface, scope))?.entries.find((e) => record.target.endsWith(`/${e.name}`));
        appendEvent(surface, scope, {
          verb: "recovered", name: entry?.name ?? basename(record.target), digest: record.digest,
          targets: entry?.targets ?? [], at: record.at, source: entry?.source,
        });
      }
      continue;
    }
    if (!present) { forgetTarget(statePath(surface, scope), record.target); settled++; }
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

/** A verb's answer: the code the caller exits with, and the lines a person reads. */
export interface Decision {
  code: number;
  lines: string[];
  /** D-153: the refusal came from the confirmation door - confirming can change the answer. */
  needsConfirmation?: boolean;
}

export interface RemoveRequest {
  name: string;
  confirmed: boolean;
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
  const lines: string[] = [];
  const { name, confirmed, force, targets } = request;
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

  // A config destination is the file itself, not a child of a skills root, so the directory branch
  // does not apply and the dated state never records it.
  if (entry.kind === "mcp_server") {
    try { return await removeServer(adapterList, surface, scope, name, entry, confirmed, targets); }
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
  const plan = resolveRemoveTargets(adapterList, surface, scope, name, entry, targets, force);
  if (!plan.ok) return { code: EXIT.needsHuman, lines: plan.lines };
  const { effective, skill } = plan;
  const { destinations, stale } = skill!;
  lines.push(...plan.lines);

  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [...lines, error.message] };
  }
  const lockFile = lockPath(surface, scope);
  // Same floor as install: the destinations are named, nothing is deleted until the call says so.
  const answer = askDoor({ verb: "remove", name, scope, destinations: [...destinations.map((d) => d.dest), ...stale], targets: effective }, { confirmed, grant });
  if (!answer.allowed) {
    appendEvent(surface, scope, { verb: "refusal", name, targets: effective });
    return {
      code: EXIT.needsHuman,
      lines: [...lines,
        `would remove ${name} from ${answer.preview.destinations.join(", ")}`,
        ...refusalLinesFor(answer, grant, `nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`, surface.projectRoot, { source: canonical(entry.ref) })],
    };
  }
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  try {
    await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
      openJournal(surface, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
      const sp = statePath(surface, scope);
      const stateBefore = existsSync(sp) ? readFileSync(sp, "utf8") : null;
      // D-98: each destination is restored before the refusal is answered, the same shape the
      // mcp_server branch (removeServer) has always had. The store record rebuilds the bytes
      // (dematerialize is an rm, so the bytes are gone the moment it returns). D-184: the state
      // file is restored from its exact pre-removal bytes after the undo, so a failure never
      // resurrects an absent destination or rewrites a record timestamp.
      const undone: Array<() => Promise<void>> = [];
      const lost: string[] = [];
      let failedDest = "";
      try {
        for (const { adapter, target, dest } of destinations) {
          if (pathPresent(dest)) {
            // Registered before the delete: a dematerialize that throws partway may already
            // have taken some files, and this destination then needs its restore too.
            undone.push(async () => {
              const store = new Store(join(stateRoot(surface, scope), "store"));
              const files = replay(store, entry.digest);
              if (!files) { lost.push(dest); return; }
              try { rmSync(dest, { recursive: true, force: true }); } catch { /* a read-only parent leaves the directory; the files are rewritten in place below */ }
              await adapter.materialize({ name, files, digest: entry.digest }, target);
            });
            failedDest = dest;
            await adapter.dematerialize({ target, dest, mode: "copy", digest: entry.digest });
          }
          forgetTarget(sp, dest);
        }
        for (const path of stale) {
          failedDest = path;
          const snap = snapshotStale(path);
          if (snap) undone.push(async () => { restoreStale(path, snap); });
          removeStalePath(path, force);
          forgetTarget(sp, path);
        }
      } catch (error) {
        for (const undo of undone.reverse()) { try { await undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
        if (stateBefore !== null) {
          try {
            assertNoLink(sp);
            writeAtomic(sp, stateBefore);
            privateFile(sp);
          } catch { /* the undo already failed; the original error is the one to report */ }
        }
        // A raw fs error (EACCES from rm) is not a named refusal, so the catch below would rethrow
        // it as a defect stack; the removal already failed and the undo already ran, so phrase it.
        // D-117: error.message embeds the path twice, so name the destination from lost (or the one
        // that failed) + code; with neither, today's message stands.
        if (exitFor(error) === null && error instanceof Error) {
          const code = (error as NodeJS.ErrnoException).code ?? "unknown";
          throw new StoreError(lost.length ? `cannot undo the removal (${code}): could not restore: ${lost.join(", ")}` : failedDest ? `cannot undo the removal (${code}): ${failedDest}` : error.message);
        }
        throw error;
      }
      // C2.2: the entries are read again under the lock.
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      // D-100: a partial removal keeps the entry with the harnesses that still hold a copy. The
      // remaining set is read from the entries under the lock, not from the narrowing above, so a
      // writer that landed an install in between is not narrowed away by this removal.
      writeLock(lockFile, { version: 1, entries: current.entries.flatMap((e) => {
        if (e.name !== name) return [e];
        const remaining = e.targets.filter((id) => !effective.includes(id) && (byId(id)?.targets(scope, opts).length ?? 0) > 0);
        return remaining.length ? [{ ...e, targets: remaining }] : [];
      }) });
      // A3.3 §3: the append is the verb's last durable act, at the end of this body and after the last
      // commit — nothing below it can undo the removal, and a journal failure leaves state committed.
      appendEvent(surface, scope, { verb: "remove", name, digest: entry.digest, source: entry.source, targets: effective });
    }));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `removed ${name} from: ${[...destinations.map((d) => d.dest), ...stale].join(", ")}`] };
}

export interface InstallRequest {
  dir: string;
  name: string;
  targets: readonly string[];
  confirmed: boolean;
  /** `--force` is the way past a destination holding files the hub never wrote. */
  force: boolean;
  /**
   * Which granted operation this write is. `hub_update` is the one caller that is not an install, so
   * the door has to ask the verb the person granted (D-109): asking `install` while the tool asked
   * `update` sent the person to grant the other name, and back again.
   */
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
  const { dir, name, confirmed, force, verb = "install" } = request;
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
  const files = readTree(dir, TREE_CEILING);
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
  // Two harnesses can share one skills root (codex and openhands both use .agents/skills).
  // The lock keeps both ids, but the physical destination is written once.
  const writes: { id: string; adapter: Adapter; target: InstallTarget; dest: string }[] = [];
  const seenDest = new Set<string>();
  for (const p of planned) {
    for (const t of p.targets) {
      const dest = join(t.base, name);
      if (seenDest.has(dest)) continue;
      seenDest.add(dest);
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
  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  // Refusal is the floor, decided in one place: the door answers, this verb renders the answer.
  const answer = askDoor({ verb, name, scope, destinations, source, targets, tree: previewTree(files, digest) }, { confirmed, grant });
  if (!answer.allowed) {
    appendEvent(surface, scope, { verb: "refusal", name, targets });
    for (const line of [
      ...previewLines(answer.preview),
      ...refusalLinesFor(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to write`, surface.projectRoot),
    ]) lines.push(line);
    return { code: EXIT.needsHuman, lines };
  }
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  try {
    return await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
      // §4: a damaged journal refuses this verb before it touches a destination, because a line appended
      // past damage could not show that its own is intact. First thing under the lock, as in every writer.
      openJournal(surface, scope);
      // Re-read behind the lock: the copy read at the top of the verb may predate a writer that
      // has finished since, and a merge built on it would drop that writer's entry.
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      // One name is one artifact: a name the lock holds as another kind owns the other copy,
      // and two kinds must never share one lock entry.
      const previousEntry = current.entries.find((e) => e.name === name);
      if (previousEntry && previousEntry.kind !== "skill") {
        lines.push(`conflict: ${name} is already installed as a ${previousEntry.kind}`);
        return { code: EXIT.conflict, lines };
      }
      const state = readState(statePath(surface, scope));
      const installing = new Set(files.map((f) => f.path));
      // Decide before writing anything: one conflicting destination means none of them move.
      const blocked = findBlockingDest(
        writes.map((w) => ({ dest: w.dest, id: w.id })),
        current,
        state,
        digest,
        force,
        installing,
      );
      if (blocked) {
        // A recorded destination that drifted keeps the fingerprint verdict; only an unrecorded
        // one is called unrecorded.
        if (blocked.verdict) lines.push(...blocked.verdict);
        else lines.push(`conflict: ${blocked.dest} is not a destination the hub recorded`);
        lines.push(`conflict: refusing to install ${name} over ${blocked.id}; move it aside or remove it yourself`);
        return { code: EXIT.conflict, lines };
      }
      // C2.1: a recorded destination is not a permission to overwrite its contents.
      for (const { dest } of writes) {
        const committed = state?.records.find((r) => r.target === dest && r.state === "committed");
        const verdict = canReplaceWithoutForce(committed?.digest ?? null, dest, digest, force, installing);
        lines.push(...verdict.lines);
        if (!verdict.ok) return { code: EXIT.conflict, lines };
      }
      // The sweep waits until here on purpose: a refused or previewed install must not delete a
      // temp that is the only evidence of what a killed install left, and the writer lock is
      // what makes a temp older than the window nobody's work in progress. A temp's mtime does
      // not advance while bytes go into an existing file, so a slow install looks killed — the
      // lock, not the timestamp, is the guarantee.
      for (const path of interruptedTemps(adapterList, surface, [scope], 0)) rmSync(path, { recursive: true, force: true });
      sweepTemps(surface, [scope]);
      settleIntents(surface, scope, new Store(join(stateRoot(surface, scope), "store")));
      // Bytes are written from here on: the store is built on the first write, not by
      // construction, so a read-only verb — or an install this guard just refused — leaves the
      // caller's home untouched (the `Store` constructor creates `blobs/` and `trees/`).
      const store = new Store(join(stateRoot(surface, scope), "store"));
      store.putTree(files);
      // What the tree declares about itself, read once at install: the axes never re-parse.
      const meta = readMetadata(files);
      store.putMeta(digest, meta);
      // The copy these bytes replace, so a failure can put it back: the store already holds its
      // blobs, and a lock-only install has none.
      const previousDigest = current.entries.find((e) => e.name === name)?.digest;
      const previousFiles = previousDigest === undefined ? null : replay(store, previousDigest);
      const lockBefore = existsSync(lockFile) ? readFileSync(lockFile, "utf8") : null;
      let lockWritten = false;
      const applied: { adapter: Adapter; target: InstallTarget; dest: string; tmp: string; restorePrevious: boolean }[] = [];
      try {
        for (const { adapter, target, dest } of writes) {
          const tmp = join(target.base, `.hub-${randomUUID()}`);
          recordIntent(statePath(surface, scope), dest, digest);
          // D-176: only a destination that existed before this transaction gets the old version back.
          applied.push({ adapter, target, dest, tmp, restorePrevious: existsSync(dest) });
          await adapter.materialize({ name: basename(tmp), files, digest }, target);
          // The adapter filled the temporary sibling; rename is what makes it visible.
          // rename() cannot replace a non-empty directory, so a reinstall clears the old
          // copy here — after the new one is complete.
          rmSync(dest, { recursive: true, force: true });
          renameSync(tmp, dest);
        }
      // Merged, never replaced: an install for one harness keeps the destinations an earlier
      // one recorded, so `remove` still reaches every copy the hub put down.
      const previous = current.entries.find((e) => e.name === name);
      const entry: LockEntry = { name, kind: "skill", source: "local", ref: dir, digest, license: meta.license, licenseSource: meta.license ? "declared" : "unknown", targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1 };
      // The lock is the claim, and the state commits only after it: a claim whose lock failed
      // would name bytes nothing can remove.
      writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
      lockWritten = true;
      // C2.6: the intent commits only when the destination still hashes to what was written. The
      // store's answer was dropped, and nothing hashed the bytes, so an install whose destination
      // changed under it printed `installed` with no ownership ever recorded.
      for (const { dest } of applied) {
        if (!commitApplied(statePath(surface, scope), dest, digest)) {
          throw new StoreError(`the bytes at ${dest} changed while they were being written; nothing was recorded for it`);
        }
      }
      lines.push(`${verb === "update" ? "updated" : "installed"} ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
      } catch (error) {
        // Either the copy is restored or nothing is left: a failed write never costs the working
        // install, and its own temporary sibling and intent records go with it. Recovery is best
        // effort per destination, because the one that failed may be the one that cannot be written.
        for (const { adapter, target, dest, tmp, restorePrevious } of applied) {
          try {
            rmSync(tmp, { recursive: true, force: true });
            rmSync(dest, { recursive: true, force: true });
            if (previousFiles && restorePrevious) await adapter.materialize({ name, files: previousFiles, digest: previousDigest! }, target);
          } catch {
            // this destination cannot be recovered; the others still are
          }
        }
        if (state) writeState(statePath(surface, scope), state);
        else rmSync(statePath(surface, scope), { force: true });
        if (lockWritten) {
          try {
            if (lockBefore !== null) { assertNoLink(lockFile); writeAtomic(lockFile, lockBefore); privateFile(lockFile); }
            else rmSync(lockFile, { force: true });
          } catch { /* the lock restore is best effort, like the destination restore above */ }
        }
        // The verb met this one at its own copy — a directory that refuses the write, a rename it
        // cannot do — so it phrases it here: a named error goes up to the catch that answers the
        // same way, and an unnamed one would otherwise reach `main` as a stack (S1.14).
        if (exitFor(error) !== null) throw error;
        lines.push(error instanceof Error ? error.message : String(error));
        return { code: EXIT.needsHuman, lines };
      }
      // A3.3 §3: a write that fails or conflicts appends nothing (§3.1) because the append is below
      // that catch, and it is outside the undo `try` above: a journal failure must never un-write bytes
      // that are already committed (§3.2). It is the verb's last durable act inside this lock. A door
      // refusal is the other case and it appended above, by design (§6.12).
      appendEvent(surface, scope, { verb: "install", name, digest, source: "local", targets });
      return { code: EXIT.clean, lines };
    }));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;   // a store that is not a directory, a bug: `main` exits 1
    return { code, lines: [...lines, (error as Error).message] };
  }
}

export interface InstallServerRequest {
  name: string;
  dir: string;
  server: McpServer;
  targets: readonly string[];
  confirmed: boolean;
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
export async function installServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  request: InstallServerRequest,
): Promise<Decision> {
  const lines: string[] = [];
  const { name, dir, server, confirmed, verb = "install" } = request;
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
  const opts = { home: surface.home, projectRoot: surface.projectRoot };
  const sites: { id: string; site: ConfigTarget }[] = [];
  for (const id of targets) {
    const adapter = adapterList.find((a) => a.id === id);
    if (!adapter) { lines.push(`unknown harness: ${id}`); return { code: EXIT.needsHuman, lines }; }
    const site = adapter.config?.(scope, opts);
    if (!site) { lines.push(`${id} has no MCP config file this hub can write`); return { code: EXIT.needsHuman, lines }; }
    sites.push({ id, site });
  }
  const destinations = sites.map((s) => s.site.file);
  const source = canonical(resolve(dir));
  // A grant that will not parse is a sentence, not a stack: the same rule `installArtifact` keeps.
  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    lines.push(error.message);
    return { code: EXIT.needsHuman, lines };
  }
  const lockFile = lockPath(surface, scope);
  const answer = askDoor({ verb, name, scope, destinations, source, targets, ...previewLaunch(server) }, { confirmed, grant });
  if (!answer.allowed) {
    appendEvent(surface, scope, { verb: "refusal", name, targets });
    for (const line of [
      ...previewLines(answer.preview, request.showEnv ? server.env : undefined),
      ...refusalLinesFor(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to write`, surface.projectRoot),
    ]) lines.push(line);
    return { code: EXIT.needsHuman, lines };
  }
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  try {
    return await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
      openJournal(surface, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      const previous = current.entries.find((e) => e.name === name);
      if (previous && previous.kind !== "mcp_server") {
        lines.push(`conflict: ${name} is already installed as a ${previous.kind}`);
        return { code: EXIT.conflict, lines };
      }
      const existing = sites.map(({ id, site }) => ({ id, site, entries: readConfigEntries(site) }));
      for (const { id, site, entries } of existing) {
        if (Object.hasOwn(entries, name) && !previous?.targets.includes(id)) {
          lines.push(`conflict: ${site.file} already holds a server named ${name} that the hub did not write`);
          lines.push(`conflict: refusing to install ${name} over it; move it aside or remove it yourself`);
          return { code: EXIT.conflict, lines };
        }
      }
      // The door has answered, so the tree is read now and not before: this is the memory the refusal
      // above no longer spends.
      const files = readTree(dir, TREE_CEILING);
      const digest = treeDigest(files);
      const store = new Store(join(stateRoot(surface, scope), "store"));
      store.putTree(files);
      const meta = readMetadata(files);
      store.putMeta(digest, meta);
      const applied: Array<() => void> = [];
      let currentFile = "";
      try {
        const entry: LockEntry = {
          name, kind: "mcp_server", source: "local", ref: dir, digest,
          license: meta.license, licenseSource: meta.license ? "declared" : "unknown",
          targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1,
        };
        // D-94: the lock write is what makes the config entries the hub's, so it belongs inside the
        // try. It sat after it, and a refused lock left the entry in the harness config. D-110 then
        // puts it *first*: the entry is the file intent this transaction has, so a kill between it and
        // the config bytes leaves an install `verify` calls missing and `repair` rebuilds, instead of
        // config bytes nothing names.
        writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
        applied.push(() => writeLock(lockFile, current));
        for (const { site } of existing) { currentFile = site.file; applied.push(writeConfigEntry(site, name, site.entry(server))); }
      } catch (error) {
        for (const undo of applied.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
        if (error instanceof Error && exitFor(error) === null) throw new ConfigError(currentFile ? "cannot write the config for " + name + " at " + currentFile + " (" + ((error as NodeJS.ErrnoException).code ?? "unknown") + ")" : "cannot write the config for " + name + ": " + error.message);
        throw error;
      }
      lines.push(`${verb === "update" ? "updated" : "installed"} ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
      // §3.5: a registration's line is the same `install`, with no digest — the config entry, not a
      // tree, is what this commit wrote. §3: it sits after the config loop and outside its undo `try`.
      appendEvent(surface, scope, { verb: "install", name, source: "local", targets });
      return { code: EXIT.clean, lines };
    }));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;   // the six the hub phrases; a defect belongs to `main` (S1.14)
    lines.push((error as Error).message);
    return { code, lines };
  }
}

/** The config files the lock entry's harnesses declare in this scope. Never `adapter.targets()`. */
export function configSites(adapterList: readonly Adapter[], entry: LockEntry, scope: Scope, surface: Surface): ConfigTarget[] {
  return entry.targets.flatMap((id) => {
    const site = adapterList.find((a) => a.id === id)?.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot });
    return site ? [site] : [];
  });
}

/** The entry each file should hold, read from the store's copy of the manifest; null when it cannot. */
export function expectedEntries(adapterList: readonly Adapter[], entry: LockEntry, scope: Scope, surface: Surface): { site: ConfigTarget; value: Record<string, unknown> }[] | null {
  let server: ReturnType<typeof readStoredServer>;
  try { server = readStoredServer(join(stateRoot(surface, scope), "store"), entry.digest); } catch (error) {
    if (error instanceof UnreadableBlobError) return null;
    throw error;
  }
  if (!server) return null;
  return configSites(adapterList, entry, scope, surface).map((site) => ({ site, value: site.entry(server) }));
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
      scoped?: { site: ConfigTarget; value: Record<string, unknown> }[];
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
    const expected = expectedEntries(adapterList, entry, scope, surface);
    if (!expected) return { ok: false, lines: ["the store cannot replay " + name + "; reinstall it from a source before removing"] };
    const present = expected.filter(({ site }) => Object.hasOwn(readConfigEntries(site), name));
    const drifted = present.filter(({ site, value }) => !sameJson(readConfigEntries(site)[name], value));
    if (drifted.length) {
      return { ok: false, lines: [
        "not ours: " + drifted[0]!.site.file + " holds a " + name + " that differs from the recorded entry",
        "run repair " + name + " --confirm to put the recorded entry back, then remove",
      ] };
    }
    if (!narrowed.length) return { ok: false, lines: missing };
    const hasConfig = (id: string): boolean => adapterList.some((a) => a.id === id && a.config?.(scope, opts));
    const effective = [...new Set(narrowed.filter(hasConfig))];
    if (!effective.length) {
      return { ok: false, lines: ["not ours: " + name + " is not installed for " + wanted.join(", ") + "; none of those harnesses declares an MCP config file in this scope"] };
    }
    const siteId = (file: string): string | undefined => entry.targets.find((t) => adapterList.find((x) => x.id === t)?.config?.(scope, opts)?.file === file);
    const scoped = present.filter(({ site }) => { const id = siteId(site.file); return id !== undefined && effective.includes(id); });
    if (!scoped.length) {
      const files = expected.filter(({ site }) => { const id = siteId(site.file); return id !== undefined && effective.includes(id); }).map(({ site }) => site.file);
      const at = files.length ? files : expected.map(({ site }) => site.file);
      return { ok: false, lines: ["not ours: " + name + " is not in " + at.join(", ")] };
    }
    return { ok: true, wanted, effective, destinations: scoped.map(({ site }) => site.file), lines: [], scoped };
  }
  // D-174: the skill preflight lives here so both surfaces refuse before either door opens.
  let state: UserState | null;
  try {
    state = readState(statePath(surface, scope));
  } catch (error) {
    if (!(error instanceof RecordError)) throw error;
    return { ok: false, lines: [error.message] };
  }
  if (!narrowed.length) return { ok: false, lines: missing };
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
      if (destinations.some((d) => d.dest === dest)) continue;
      // Ownership is a destination, not a name; absent bytes are skipped, and bytes that match the
      // lock's digest are the hub's evidence even when the dated record is gone (rule 25, D-57).
      // D-79: the record alone no longer proves it - the disk must still hash to the digest it carries.
      const committed = state?.records.find((r) => r.target === dest && r.state === "committed");
      let recordDigest = committed?.digest ?? null;
      let unreadableCause: string | null = null;
      if (!committed && pathPresent(dest)) {
        try {
          recordDigest = treeDigest(readTree(dest, TREE_CEILING)) === entry.digest ? entry.digest : null;
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
          unreadableCause = error.message;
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
  // config-less server harness). Only what this removal actually takes back reaches the door, grant
  // lines, journal and lock write; a request resolving to nothing refuses before any of them.
  // A shared destination belongs to every harness that resolves it: removing the copy for one
  // takes it from the others too, so the lock must not keep an id whose copy just went away.
  const removedDests = new Set(destinations.map((d) => d.dest));
  const effective = [...new Set([
    ...destinations.map((d) => d.adapter.id),
    ...entry.targets.filter((id) => {
      const ad = byId(id);
      return ad !== undefined && ad.targets(scope, opts).some((t) => removedDests.has(join(t.base, name)));
    }),
  ])];
  if (!effective.length) {
    return { ok: false, lines: ["not ours: " + name + " is not installed for " + wanted.join(", ") + "; none of those harnesses resolves a destination in this scope"] };
  }
  const lines: string[] = [];
  // C2.1: remove takes back what the hub wrote. A destination holding only files the artifact never
  // named is the person's now, and deleting it would take their work with no undo.
  const removingByDigest = (() => {
    try {
      return new Set((new Store(join(stateRoot(surface, scope), "store")).readTreeRecord(entry.digest) ?? []).map((f) => f.path));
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
  const stale: string[] = [];
  const staleRecords = (state?.records ?? [])
    .filter((r) => r.state === "committed" && basename(r.target) === name && r.digest === entry.digest && !listed.has(r.target) && !kept.has(r.target));
  for (const record of staleRecords) {
    if (stale.includes(record.target)) continue;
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
    lines,
    skill: { destinations, stale },
  };
}

async function removeServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  name: string,
  entry: LockEntry,
  confirmed: boolean,
  targets?: string[],
): Promise<Decision> {
  const lines: string[] = [];
  const plan = resolveRemoveTargets(adapterList, surface, scope, name, entry, targets);
  if (!plan.ok) return { code: EXIT.needsHuman, lines: plan.lines };
  const { effective, destinations } = plan;
  const scoped = plan.scoped!;
  const hasConfig = (id: string): boolean => adapterList.some((a) => a.id === id && a.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot }));
  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  const lockFile = lockPath(surface, scope);
  const answer = askDoor({ verb: "remove", name, scope, destinations, targets: effective }, { confirmed, grant });
  if (!answer.allowed) {
    appendEvent(surface, scope, { verb: "refusal", name, targets: effective });
    return {
      code: EXIT.needsHuman,
      lines: [
        `would remove ${name} from ${answer.preview.destinations.join(", ")}`,
        ...refusalLinesFor(answer, grant, `nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`, surface.projectRoot, { source: canonical(entry.ref) }),
      ],
    };
  }
  // The lock is what `list` and `verify` read, so a config entry deleted while the lock still names it
  // is a state that disagrees with itself. Each removal hands back its undo.
  const undone: Array<() => void> = [];
  let currentFile = "";
  await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
    openJournal(surface, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
    try {
      for (const { site } of scoped) { currentFile = site.file; undone.push(removeConfigEntry(site, name).undo); }
      const current = readLock(lockFile) ?? { version: 1, entries: [] };   // C2.2: re-read under the lock
      // D-170: a partial removal keeps the entry with the config sites that remain, never the target
      // just removed; a full removal of every real target deletes the entry even if phantoms were listed.
      writeLock(lockFile, { version: 1, entries: current.entries.flatMap((e) => {
        if (e.name !== name) return [e];
        const remaining = e.targets.filter((id) => !effective.includes(id) && hasConfig(id));
        return remaining.length ? [{ ...e, targets: remaining }] : [];
      }) });
    } catch (error) {
      for (const undo of undone.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
      // A raw fs failure (EACCES on a read-only config directory) is not a named refusal, so it would
      // climb as a stack; the undo has run, so the sentence is one a person can act on (D-99).
      // D-117: error.message embeds the file path twice, so name the failed file once, with the code.
      if (error instanceof Error && exitFor(error) === null) throw new ConfigError(currentFile ? `cannot write the config for ${name} at ${currentFile} (${(error as NodeJS.ErrnoException).code ?? "unknown"})` : `cannot write the config for ${name}: ${error.message}`);
      throw error;
    }
    appendEvent(surface, scope, { verb: "remove", name, digest: entry.digest, source: entry.source, targets: effective });
  }));
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  return { code: EXIT.clean, lines: [...lines, `removed ${name} from: ${scoped.map(({ site }) => site.file).join(", ")}`] };
}

/** `repair` for an `mcp_server`: put the recorded entry back into every config file the lock names. */
async function repairServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  name: string,
  entry: LockEntry,
  confirmed: boolean,
): Promise<Decision> {
  const lines: string[] = [];
  const expected = expectedEntries(adapterList, entry, scope, surface);
  if (!expected) return { code: EXIT.needsHuman, lines: [`the store cannot replay ${name}; reinstall from a source`] };
  if (!expected.length) {
    return { code: EXIT.needsHuman, lines: [`repair cannot write ${name}: the lock names ${entry.targets.join(", ")}, and none of those harnesses declares an MCP config file in this scope`] };
  }
  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  const lockFile = lockPath(surface, scope);
  const resolved = [...new Set(entry.targets.filter((id) => adapterList.some((a) => a.id === id && a.config?.(scope, { home: surface.home, projectRoot: surface.projectRoot }))))];
  const answer = askDoor({ verb: "repair", name, scope, destinations: expected.map(({ site }) => site.file), targets: resolved }, { confirmed, grant });
  if (!answer.allowed) {
    appendEvent(surface, scope, { verb: "refusal", name, targets: resolved });
    return {
      code: EXIT.needsHuman,
      needsConfirmation: true,
      lines: [
        `would repair ${name} into ${answer.preview.destinations.join(", ")}`,
        ...refusalLinesFor(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`, surface.projectRoot, { source: canonical(entry.ref) }),
      ],
    };
  }
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  // A repair touches one site per harness, and each write hands back its undo. Without this, a
  // failure on the second site left the first written - a config that half agrees with the lock,
  // which is the same disagreement `removeServer` guards against from the other direction.
  const undone: Array<() => void> = [];
  // D-90: the writer lock is what makes "no other verb is mid-write in this scope" true, and this
  // branch wrote a harness config without it while `remove` and the directory branch took it.
  try {
    await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
      openJournal(surface, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
      let currentFile = "";
      try {
        for (const { site, value } of expected) { currentFile = site.file; undone.push(writeConfigEntry(site, name, value)); }
      } catch (error) {
        for (const undo of undone.reverse()) { try { undo(); } catch { /* the site that failed may be the one that cannot be written */ } }
        if (error instanceof Error && exitFor(error) === null) throw new ConfigError(currentFile ? "cannot write the config for " + name + " at " + currentFile + " (" + ((error as NodeJS.ErrnoException).code ?? "unknown") + ")" : "cannot write the config for " + name + ": " + error.message);
        throw error;
      }
      // A3.3 §3: the append is outside that undo `try` and inside the lock, so a repaired site that was
      // rolled back appends nothing and a journal failure leaves the configs committed.
      appendEvent(surface, scope, { verb: "repair", name, digest: entry.digest, source: entry.source, targets: resolved });
    }));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;   // a held writer lock is a sentence, not a stack
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `repaired ${name}`] };
}

export interface RepairRequest {
  name: string;
  confirmed: boolean;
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
  const lines: string[] = [];
  const { name, confirmed, force } = request;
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
  const known = entry.targets.filter((id) => byId(id) !== undefined);
  if (known.length === 0) {
    return { code: EXIT.needsHuman, lines: [`repair cannot use ${name}: the lock names unknown harness ${entry.targets.join(", ")}; the harnesses this hub knows are ${adapterList.map((a) => a.id).join(", ")}`] };
  }

  if (entry.kind === "mcp_server") {
    try { return await repairServer(adapterList, surface, scope, name, entry, confirmed); }
    catch (error) {
      const code = exitFor(error);
      if (code === null) throw error;
      return { code, lines: [(error as Error).message] };
    }
  }
  // The store is opened only once the name and the entry are known: a refused verb still leaves
  // no directory behind (D-10).
  let store: Store;
  let record: ReturnType<Store["readTreeRecord"]>;
  try {
    store = new Store(join(stateRoot(surface, scope), "store"));
    record = store.readTreeRecord(entry.digest);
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
      const content = store.get(f.digest!);
      if (content === null) throw new StoreError(`the store is missing a file this install needs: ${f.path} (${f.digest})`);
      files.push({ path: f.path, mode: "file", content });
    }
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    // The store's own sentence names the file and the digest that is missing; the generic line
    // follows it so the person has both the cause and the way out (C2.3).
    return { code: EXIT.needsHuman, lines: [error.message, `the store cannot replay ${name}'s tree; reinstall from a source`] };
  }
  // The record has to reproduce the tree the lock pinned; one that does not is not a repair.
  if (treeDigest(files) !== entry.digest) return { code: EXIT.needsHuman, lines: [`the stored tree no longer matches ${name}'s digest` ] };
  // Every destination is validated before the first write, so a refused one cannot leave a
  // half-repair behind.
  const destinations: { adapter: Adapter; target: InstallTarget; dest: string }[] = [];
  for (const id of entry.targets) {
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
    state = readState(statePath(surface, scope));
  } catch (error) {
    if (!(error instanceof RecordError)) throw error;   // a record the store cannot read is a sentence, not a defect
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  for (const { dest } of destinations) {
    const committed = state?.records.find((r) => r.target === dest && r.state === "committed");
    const verdict = canReplaceWithoutForce(committed?.digest ?? null, dest, entry.digest, force, repairing);
    lines.push(...verdict.lines);
    if (!verdict.ok) return { code: EXIT.needsHuman, lines };
  }
  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [...lines, error.message] };
  }
  const lockFile = lockPath(surface, scope);
  const resolved = [...new Set(destinations.map((d) => d.adapter.id))];
  // Same floor as install: the destinations are named, nothing is replaced until the call says so.
  const answer = askDoor({ verb: "repair", name, scope, destinations: destinations.map((d) => d.dest), targets: resolved }, { confirmed, grant });
  if (!answer.allowed) {
    appendEvent(surface, scope, { verb: "refusal", name, targets: resolved });
    return {
      code: EXIT.needsHuman,
      needsConfirmation: true,
      lines: [...lines,
        `would repair ${name} into ${answer.preview.destinations.join(", ")}`,
        ...refusalLinesFor(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`, surface.projectRoot, { source: canonical(entry.ref) })],
    };
  }
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  try {
    await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
      openJournal(surface, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
      const applied: { dest: string; backup: string | null }[] = [];
      let currentDest = "";
      let currentTmp = "";
      let currentBackup: string | null = null;
      try {
        for (const { adapter, target, dest } of destinations) {
          // The adapter fills the temporary sibling; rename() cannot replace a non-empty directory,
          // so the previous destination is moved aside after the new copy is complete and restored on
          // failure (D-179). A backup shares the base's .hub- prefix so a killed repair is swept.
          currentDest = dest;
          currentTmp = join(target.base, `.hub-${randomUUID()}`);
          currentBackup = null;
          await adapter.materialize({ name: basename(currentTmp), files, digest: entry.digest }, target);
          if (pathPresent(dest)) {
            const backup = join(target.base, `.hub-${randomUUID()}`);
            renameSync(dest, backup);
            currentBackup = backup;
          }
          renameSync(currentTmp, dest);
          applied.push({ dest, backup: currentBackup });
          currentTmp = "";
          currentBackup = null;
        }
      } catch (error) {
        for (const { dest, backup } of applied.reverse()) {
          try { rmSync(dest, { recursive: true, force: true }); } catch { /* the failed copy may be the one that cannot be written */ }
          if (backup) { try { renameSync(backup, dest); } catch { /* best effort per destination */ } }
        }
        if (currentBackup) {
          try { if (pathPresent(currentDest)) rmSync(currentDest, { recursive: true, force: true }); } catch { /* nothing more to restore */ }
          try { renameSync(currentBackup, currentDest); } catch { /* best effort */ }
        }
        if (currentTmp) { try { rmSync(currentTmp, { recursive: true, force: true }); } catch { /* nothing to clean */ } }
        if (exitFor(error) === null && error instanceof Error) {
          const code = (error as NodeJS.ErrnoException).code ?? "unknown";
          throw new StoreError(`cannot repair ${name} at ${currentDest} (${code})`);
        }
        throw error;
      }
      for (const { backup } of applied) {
        if (backup) { try { rmSync(backup, { recursive: true, force: true }); } catch { /* a leftover backup is swept next install */ } }
      }
      // A3.3 §3: after the last destination rewrite, inside the lock it ran under.
      appendEvent(surface, scope, { verb: "repair", name, digest: entry.digest, source: entry.source, targets: resolved });
    }));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;   // a held writer lock is a sentence, not a stack
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `repaired ${name}`] };
}
