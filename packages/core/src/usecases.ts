import { existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { basename, delimiter, join } from "node:path";
import type { Adapter, ConfigTarget, InstallTarget, Scope } from "./adapter.js";
import { EXIT, exitFor } from "./exit.js";
import { Store, StoreError, assertOwnedTarget, readTree, readTreeRecordAt, treeDigest, TREE_CEILING, type TreeFile, type TreeRecord } from "./store.js";
import { readStoredServer } from "./manifest.js";
import { readConfigEntries, removeConfigEntry, sameJson } from "./config.js";
import { askDoor, grantedLineFor, refusalLinesFor, writeAllowed } from "./authorise.js";
import { LockError, WRITER, assertArtifactName, assertDirectChild, holderAlive, readLock, withWriterLock, writeLock, type LockEntry, type Lockfile } from "./lock.js";
import { GrantError, canonical, type Grant } from "./grant.js";
import { ROW_STATES, buildMatrix, failingState, type MatrixRow } from "./matrix.js";
import { RecordError, commitIntent, forgetTarget, grantPath, lockPath, ownership, readScopeGrant, readState, statePath, stateRoot, type Surface, type UserState } from "./state.js";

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
  let findings = 0;
  const note = (line: string): void => { findings += 1; lines.push(line); };
  const scopes: readonly Scope[] = scope === "all" ? ["user", "project"] : [scope];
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
  const wider = (label: string, path: string, limit: number): void => {
    const mode = statSync(path, { throwIfNoEntry: false })?.mode;
    if (mode === undefined || (mode & 0o777 & 0o077) === 0) return;
    note(`${label}: mode 0${(mode & 0o777).toString(8)} is wider than 0${limit.toString(8)}; chmod ${limit.toString(8)} ${path}`);
  };
  for (const which of scopes) {
    for (const [label, path] of [["grant", grantPath(surface, which)], ["lock", lockPath(surface, which)], ["state", statePath(surface, which)]] as const) {
      wider(`${label} (${which})`, path, 0o600);
    }
    const root = stateRoot(surface, which);
    const store = join(root, "store");
    for (const dir of [root, store, ...["blobs", "trees", "meta"].map((sub) => join(store, sub))]) wider(`directory (${which})`, dir, 0o700);
    const lock = roots.locks[which];
    for (const digest of new Set((lock?.entries ?? []).map((e) => e.digest))) {
      let record: TreeRecord | null;
      try { record = readTreeRecordAt(store, digest); } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        lines.push(error.message);
        return { code: EXIT.needsHuman, lines };
      }
      for (const file of record ?? []) if (file.digest) wider(`blob (${which})`, join(store, "blobs", file.digest), 0o600);
      wider(`tree (${which})`, join(store, "trees", digest), 0o600);
      wider(`meta (${which})`, join(store, "meta", `${digest}.json`), 0o600);
    }
    for (const entry of lock?.entries ?? []) {
      if (entry.kind !== "mcp_server") continue;
      const server = readStoredServer(store, entry.digest);
      if (!server) continue;
      if (!commandFound(server.command)) note(`server ${entry.name} (${which}): command ${server.command} not found - the harness cannot launch it`);
    }
  }
  for (const state of ROW_STATES) lines.push(`${state} ${rows.filter((r) => r.state === state).length}`);
  for (const path of new Set(rows.filter((row) => row.origin === "foreign").map((row) => row.path))) {
    note(`foreign: ${path} - the hub did not install this; the lock names nothing here, so no verb will touch it`);
  }
  const seen = new Set(rows.map((r) => r.path));
  const stale: string[] = [];
  for (const which of ["user", "project"] as const) {
    for (const record of roots.states[which]?.records ?? []) {
      if (record.state === "committed" && !seen.has(record.target) && existsSync(record.target)) stale.push(record.target);
    }
  }
  for (const path of stale) lines.push(`stale: ${path} - no adapter lists this root any more; remove its artifact --confirm takes it back`);
  // A killed install leaves a temporary sibling, an uncommitted intent and no lock entry, so nothing
  // else in this verb can reach it: `ownership` calls those bytes foreign.
  const interrupted = interruptedTemps(adapterList, surface, ["user", "project"]);
  for (const path of interrupted) lines.push(`interrupted: ${path} - a killed install left this; the next install in this base clears it, or delete the directory`);
  const bad = rows.filter((r) => failingState(r.state));
  if (!bad.length && !stale.length && !interrupted.length && !findings) { lines.push("nothing to repair"); return { code: EXIT.clean, lines }; }
  for (const r of bad) lines.push(`${r.state}: ${r.name} @ ${r.harness} - run repair ${r.name} --confirm${r.scope === "project" ? " --project" : ""}`);
  // D-103: a pass whose only finding is a temp file answered 1 (`missing`), and nothing was missing.
  // A finding is something to act on, which is the code `drift` already means for temp and stale.
  return { code: bad.some((r) => r.state === "drift") || stale.length || interrupted.length || findings ? EXIT.drift : EXIT.missing, lines };
}

/**
 * A `SIGKILL` between `writeAtomic` and its rename leaves `<base>/.hub-<name>.<pid>` behind. A base
 * that is not a directory, or a path that vanishes between the two reads, is a state the matrix
 * already reports — not this scan's failure to raise.
 */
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

/** A destination the lock does not vouch for at this digest, and that no record claims: the install refuses. */
export function findBlockingDest(
  dests: { dest: string; id: string }[],
  lock: Lockfile,
  state: UserState | null,
  newDigest: string,
): { dest: string; id: string } | null {
  for (const { dest, id } of dests) {
    if (!existsSync(dest)) continue;
    if (ownership(state, dest) === "hub") continue;
    const previous = lock.entries.find((e) => dest.endsWith(`/${e.name}`) && e.targets.includes(id) && e.digest === newDigest);
    if (!previous) return { dest, id };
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
    if (matches) { if (commitIntent(statePath(surface, scope), record.target, record.digest)) settled++; continue; }
    if (!present) { forgetTarget(statePath(surface, scope), record.target); settled++; }
  }
  return settled;
}

export function interruptedTemps(adapterList: readonly Adapter[], surface: Surface, scopes: readonly Scope[]): string[] {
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
            if (Date.now() - statSync(path).mtimeMs < 30_000) continue;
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
}

export interface RemoveRequest {
  name: string;
  confirmed: boolean;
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
  const { name, confirmed, force } = request;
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
    try { return await removeServer(adapterList, surface, scope, name, entry, confirmed); }
    catch (error) {
      // A held writer lock, a config the person cannot parse, a record that will not read: all named,
      // all sentences a person can act on, none of them a stack (S1.9, S1.14).
      const code = exitFor(error);
      if (code === null) throw error;
      return { code, lines: [(error as Error).message] };
    }
  }

  let state: UserState | null;
  try {
    state = readState(statePath(surface, scope));
  } catch (error) {
    if (!(error instanceof RecordError)) throw error;   // a record the store cannot read is a sentence, not a defect
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  // Every destination is validated before the first delete, so a refused name cannot leave a
  // half-removal behind.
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
      // Ownership is a destination, not a name; absent bytes are skipped, and bytes that match the
      // lock's digest are the hub's evidence even when the dated record is gone (rule 25, D-57).
      const recorded = ownership(state, dest) === "hub";
      const matchesLock = !recorded && existsSync(dest) && treeDigest(readTree(dest, TREE_CEILING)) === entry.digest;
      if (existsSync(dest) && !recorded && !matchesLock) {
        return { code: EXIT.needsHuman, lines: [`not ours: ${dest} is not a destination the hub recorded`] };
      }
      destinations.push({ adapter, target, dest });
    }
  }
  // C2.1: `remove` takes back what the hub wrote. A destination holding only files the artifact never
  // named is the person's now, and deleting it would take their work with no undo.
  const removingByDigest = (() => {
    try {
      return new Set((new Store(join(stateRoot(surface, scope), "store")).readTreeRecord(entry.digest) ?? []).map((f) => f.path));
    } catch {
      return new Set<string>();
    }
  })();
  for (const { dest } of destinations) {
    const verdict = assertOwnedTarget(dest, entry.digest, force, removingByDigest);
    lines.push(...verdict.lines);
    if (!verdict.ok) return { code: EXIT.needsHuman, lines };
  }
  // A destination the adapters no longer list keeps its record and still reads as ours.
  const listed = new Set(destinations.map((d) => d.dest));
  const unreadable: string[] = [];
  const stale = (state?.records ?? [])
    .filter((r) => r.state === "committed" && basename(r.target) === name && r.digest === entry.digest && !listed.has(r.target))
    .filter((r) => {
      if (!existsSync(r.target)) return false;
      try {
        return treeDigest(readTree(r.target, TREE_CEILING)) === entry.digest;
      } catch {
        unreadable.push(r.target);
        return false;
      }
    })
    .map((r) => r.target);
  for (const path of unreadable) lines.push(`skipped ${path}: it could not be read to prove it is the hub's`);

  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [...lines, error.message] };
  }
  const lockFile = lockPath(surface, scope);
  // Same floor as install: the destinations are named, nothing is deleted until the call says so.
  const answer = askDoor({ verb: "remove", name, scope, destinations: [...destinations.map((d) => d.dest), ...stale], targets: entry.targets }, { confirmed, grant });
  if (!answer.allowed) {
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
      for (const { adapter, target, dest } of destinations) {
        if (existsSync(dest)) await adapter.dematerialize({ target, dest, mode: "copy", digest: entry.digest });
        forgetTarget(statePath(surface, scope), dest);
      }
      for (const path of stale) {
        rmSync(path, { recursive: true, force: true });
        forgetTarget(statePath(surface, scope), path);
      }
      // C2.2: the entries are read again under the lock.
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      writeLock(lockFile, { version: 1, entries: current.entries.filter((e) => e.name !== name) });
    }));
  } catch (error) {
    const code = exitFor(error);
    if (code === null) throw error;
    return { code, lines: [...lines, (error as Error).message] };
  }
  return { code: EXIT.clean, lines: [...lines, `removed ${name}`] };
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
  let server;
  try {
    server = readStoredServer(join(stateRoot(surface, scope), "store"), entry.digest);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    server = null;
  }
  if (!server) return null;
  return configSites(adapterList, entry, scope, surface).map((site) => ({ site, value: site.entry(server) }));
}

/** `remove` for an `mcp_server`: one config entry per harness, and the lock entry that named them. */
async function removeServer(
  adapterList: readonly Adapter[],
  surface: Surface,
  scope: Scope,
  name: string,
  entry: LockEntry,
  confirmed: boolean,
): Promise<Decision> {
  const lines: string[] = [];
  const expected = expectedEntries(adapterList, entry, scope, surface);
  if (!expected) return { code: EXIT.needsHuman, lines: [`the store cannot replay ${name}; reinstall it from a source before removing`] };
  const present = expected.filter(({ site }) => Object.hasOwn(readConfigEntries(site), name));
  const drifted = present.filter(({ site, value }) => !sameJson(readConfigEntries(site)[name], value));
  if (drifted.length) {
    return {
      code: EXIT.needsHuman,
      lines: [
        `not ours: ${drifted[0]!.site.file} holds a ${name} that differs from the recorded entry`,
        `run repair ${name} --confirm to put the recorded entry back, then remove`,
      ],
    };
  }
  const destinations = present.map(({ site }) => site.file);
  let grant: Grant | null | undefined;
  try {
    grant = readScopeGrant(surface, scope);
  } catch (error) {
    if (!(error instanceof GrantError)) throw error;
    return { code: EXIT.needsHuman, lines: [error.message] };
  }
  const lockFile = lockPath(surface, scope);
  const answer = askDoor({ verb: "remove", name, scope, destinations, targets: entry.targets }, { confirmed, grant });
  if (!answer.allowed) {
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
  await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
    try {
      for (const { site } of present) undone.push(removeConfigEntry(site, name).undo);
      const current = readLock(lockFile) ?? { version: 1, entries: [] };   // C2.2: re-read under the lock
      writeLock(lockFile, { version: 1, entries: current.entries.filter((e) => e.name !== name) });
    } catch (error) {
      for (const undo of undone.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
      throw error;
    }
  }));
  const granted = grantedLineFor(answer, grant);
  if (granted) lines.push(granted);
  return { code: EXIT.clean, lines: [...lines, `removed ${name}`] };
}
