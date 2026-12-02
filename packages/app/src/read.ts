import { existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { MatrixRow } from "../../core/src/matrix.js";
import type { Grant } from "../../core/src/grant.js";
import { listGrantRecordIds } from "../../core/src/grant.js";
import { listStore } from "../../core/src/store.js";
import { journalArchives, journalPath, readJournal } from "../../core/src/journal.js";
import { pidAlive, readWriterInfo } from "../../core/src/writerlock.js";
import type { Scope } from "../../core/src/adapter.js";
import { EXIT, type UseCaseResult } from "./result.js";
import { grantPath, lockPath, stateRoot, type Context } from "./context.js";

/**
 * The read-only use cases (1.2): list, verify, doctor. They write nothing, ask no door, and
 * return the matrix rows they read as data, so a caller that renders its own answer — the
 * MCP server's hub_list — reads the same rows the CLI prints.
 */
export interface ListRequest {
  /** The roots the rows come from. */
  scope: Scope | "all";
  /** The scope whose grant the JSON form carries; the CLI's write scope, as it always was. */
  grantScope: Scope;
  json: boolean;
}

export interface ListData {
  rows: MatrixRow[];
  grant?: Grant | null;
}

export function listUseCase(ctx: Context, request: ListRequest): UseCaseResult<ListData> {
  const rows = ctx.readRows(request.scope);
  if (!rows) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows: [] } };
  if (request.json) {
    const grant = ctx.grantAt(request.grantScope);
    if (grant === undefined) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows } };
    ctx.deps.out(JSON.stringify({ grant, rows }, null, 2));
    return { exit: EXIT.clean, lines: ctx.lines, data: { rows, grant } };
  }
  for (const r of rows) ctx.deps.out(`${r.origin === "hub" ? "•" : " "} ${r.name}\t${r.harness}\t${r.state}`);
  return { exit: EXIT.clean, lines: ctx.lines, data: { rows } };
}

export interface VerifyData {
  rows: MatrixRow[];
}

export function verifyUseCase(ctx: Context, request: { scope: Scope | "all" }): UseCaseResult<VerifyData> {
  const rows = ctx.readRows(request.scope);
  if (!rows) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows: [] } };
  const drift = rows.filter((r) => r.state === "drift");
  const missing = rows.filter((r) => r.state === "missing");
  if (drift.length) {
    for (const r of drift) ctx.deps.out(`drift: ${r.name} @ ${r.harness} → ${r.path}`);
    return { exit: EXIT.drift, lines: ctx.lines, data: { rows } };
  }
  if (missing.length) {
    for (const r of missing) ctx.deps.out(`missing: ${r.name} @ ${r.harness}`);
    return { exit: EXIT.missing, lines: ctx.lines, data: { rows } };
  }
  ctx.deps.out(`ok: ${rows.filter((r) => r.origin === "hub").length} hub entries verified`);
  return { exit: EXIT.clean, lines: ctx.lines, data: { rows } };
}

export interface DoctorData {
  rows: MatrixRow[];
}

export function doctorUseCase(ctx: Context, request: { scope: Scope | "all" }): UseCaseResult<DoctorData> {
  const { deps } = ctx;
  const rows = ctx.readRows(request.scope);
  if (!rows) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows: [] } };
  const grantScopes: readonly Scope[] = request.scope === "all" ? ["user", "project"] : [request.scope];
  for (const which of grantScopes) {
    if (which === "project") {
      const info = ctx.projectGrant();
      if (info === undefined) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows } };
      if (!info) { deps.out(ctx.grantWords(null, "project")); continue; }
      const value = info.grant;
      const until = value.expiresAt === null
        ? "until revoked"
        : Date.parse(value.expiresAt) <= Date.now() ? `expired at ${value.expiresAt}` : `until ${value.expiresAt}`;
      deps.out(`grant (project): ${value.operations.join(",")} from ${value.sources.join(", ")} to ${value.targets.join(",")}, ${until}, bound to ${value.project} (record ${info.id})`);
      for (const ignored of info.ignored) deps.out(`grant (project): record ${ignored} is ignored; only the newest record for this project is in force`);
      continue;
    }
    const value = ctx.grantAt(which);
    if (value === undefined) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows } };
    deps.out(ctx.grantWords(value, which));
  }
  // A grant file inside the project is never read (0.1): saying so plainly is what
  // turns a silent no-op into an instruction the person can act on.
  if (grantScopes.includes("project") && existsSync(ctx.legacyProjectGrant())) {
    deps.out(ctx.projectGrant()
      ? `grant (project): the grant file inside the project at ${ctx.legacyProjectGrant()} is never read; the record in the user root governs this project`
      : `grant (project): the grant file inside the project at ${ctx.legacyProjectGrant()} is never read and has no effect; a grant for this project is issued from a terminal with authorize --project`);
  }
  // Permissions are part of the boundary (0.1, D8): the state root and the records in it are
  // the person's own, and a wider mode is named here. Doctor reports; it does not tighten.
  {
    const userRoot = stateRoot(deps, "user");
    const warn = (path: string, what: string): void => {
      const mode = statSync(path, { throwIfNoEntry: false })?.mode;
      if (mode !== undefined && (mode & 0o077) !== 0) {
        deps.out(`permissions: ${path} is 0${(mode & 0o777).toString(8)}; ${what} is created 0${what === "the state root" || what === "the grants directory" ? "700" : "600"} and should not be readable by other users`);
      }
    };
    warn(userRoot, "the state root");
    warn(grantPath(deps, "user"), "a grant file");
    warn(ctx.grantsDir(), "the grants directory");
    for (const id of listGrantRecordIds(ctx.grantsDir())) warn(join(ctx.grantsDir(), `${id}.json`), "a grant record");
    for (const digest of listStore(join(userRoot, "store")).meta) warn(join(userRoot, "store", "meta", `${digest}.json`), "a meta record");
  }
  // A writer file is a write in progress or the remains of one (1.1): it is named here, with
  // the pid and the start its owner recorded, because a pid reused since a writer died makes
  // a dead lock look held forever, and the start time is what tells the two apart.
  const wedged: string[] = [];
  for (const which of ["user", "project"] as const) {
    const info = readWriterInfo(lockPath(deps, which));
    if (!info) continue;
    const file = `${lockPath(deps, which)}.writer`;
    if (info.pid !== undefined && pidAlive(info.pid)) {
      deps.out(`writer: ${file} is held by pid ${info.pid}${info.startedAt ? ` since ${info.startedAt}` : ""}`);
    } else if (info.pid !== undefined) {
      deps.out(`writer: ${file} names pid ${info.pid}, which is not running${info.startedAt ? `; the lock was taken at ${info.startedAt}` : ""}; the next write takes it over`);
      wedged.push(file);
    } else {
      deps.out(`writer: ${file} names no pid; the next write takes it over once it is older than the stale window`);
      wedged.push(file);
    }
  }
  // The journal against the lock (1.4): a committed write whose line is missing is a gap —
  // the commit landed and its history did not — and a line that does not parse is the torn
  // tail of a write cut off mid-append, ignored by every reader and named here. A scope
  // with no journal at all has no gap to report: its history starts with its next write.
  const journalGaps: string[] = [];
  for (const which of ["user", "project"] as const) {
    const root = stateRoot(deps, which);
    const { entries, torn } = readJournal(root);
    if (torn) deps.out(`journal: ${journalPath(root)} holds a line that does not parse and is ignored; a write was cut off mid-append`);
    if (!existsSync(journalPath(root)) && !journalArchives(root).length) continue;
    const committed = new Set(entries.filter((e) => e.result === "committed" && e.name !== null).map((e) => `${e.name}:${e.digest}`));
    for (const entry of ctx.locks?.[which].entries ?? []) {
      if (!committed.has(`${entry.name}:${entry.digest}`)) {
        deps.out(`journal: ${entry.name} is in the ${which} lock but no committed journal line names its digest; a write landed without its history`);
        journalGaps.push(entry.name);
      }
    }
  }
  // The project journal is the person's own history and stays out of git (1.4): the
  // .gitignore offer covers it, and a journal git already tracks is named here.
  const projectJournal = journalPath(stateRoot(deps, "project"));
  if (existsSync(projectJournal)) {
    try {
      execFileSync("git", ["-C", deps.projectRoot, "ls-files", "--error-unmatch", ".installagents/journal.jsonl"], { stdio: "pipe" });
      deps.out(`journal: ${projectJournal} is tracked by git; the journal is your own history — untrack it and let the .gitignore block cover it`);
    } catch { /* not tracked, or not a git repository: nothing to warn about */ }
  }
  // Reconciliation on read: a committed record for a destination no row reaches is stale, and
  // saving it is not the same as it being current. Reported here rather than written on a read.
  const seen = new Set(rows.map((r) => r.path));
  const stale: string[] = [];
  for (const which of ["user", "project"] as const) {
    const value = ctx.stateAt(which);
    if (value === undefined) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { rows } };
    for (const record of value?.records ?? []) {
      if (record.state === "committed" && !seen.has(record.target) && existsSync(record.target)) stale.push(record.target);
    }
  }
  for (const path of stale) deps.out(`stale: ${path} - no adapter lists this root any more; remove its artifact --confirm takes it back`);
  // A killed install leaves a temporary sibling, an uncommitted intent and no lock entry, so
  // nothing else in this verb can reach it: `ownership` calls those bytes foreign.
  const interrupted = ctx.interruptedTemps(["user", "project"]);
  for (const path of interrupted) deps.out(`interrupted: ${path} - a killed install left this; the next install in this base clears it, or delete the directory`);
  const bad = rows.filter((r) => r.state === "drift" || r.state === "missing");
  if (!bad.length && !stale.length && !interrupted.length && !wedged.length && !journalGaps.length) { deps.out("nothing to repair"); return { exit: EXIT.clean, lines: ctx.lines, data: { rows } }; }
  for (const r of bad) deps.out(`${r.state}: ${r.name} @ ${r.harness} - run repair ${r.name} --confirm${r.scope === "project" ? " --project" : ""}`);
  return { exit: bad.some((r) => r.state === "drift") || stale.length || interrupted.length || wedged.length || journalGaps.length ? EXIT.drift : EXIT.missing, lines: ctx.lines, data: { rows } };
}
