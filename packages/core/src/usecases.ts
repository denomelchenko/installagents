import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import type { Adapter, InstallTarget, Scope } from "./adapter.js";
import { EXIT } from "./exit.js";
import { StoreError, readTreeRecordAt, type TreeRecord } from "./store.js";
import { readStoredServer } from "./manifest.js";
import type { Grant } from "./grant.js";
import { WRITER, holderAlive, readLock, type Lockfile } from "./lock.js";
import { ROW_STATES, buildMatrix, failingState, type MatrixRow } from "./matrix.js";
import { grantPath, lockPath, readScopeGrant, readState, statePath, stateRoot, type Surface, type UserState } from "./state.js";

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
  return { code: bad.some((r) => r.state === "drift") || stale.length || interrupted.length ? EXIT.drift : EXIT.missing, lines };
}

/**
 * A `SIGKILL` between `writeAtomic` and its rename leaves `<base>/.hub-<name>.<pid>` behind. A base
 * that is not a directory, or a path that vanishes between the two reads, is a state the matrix
 * already reports — not this scan's failure to raise.
 */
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
