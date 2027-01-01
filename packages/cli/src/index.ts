import { existsSync, lstatSync, readFileSync, rmSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { StoreError, listStore, readTreeRecordAt, type TreeFile } from "../../core/src/store.js";
import { LockError, assertArtifactName, readLock, unlockWriterLock, withWriterLock, type Lockfile } from "../../core/src/lock.js";
import { RECOVERED_NOTE, diagnose, installArtifact, installServer, list, osRequestForPlan, planDigest, planUpdate, recoverPendingUnderLock, remove, repair, updateArtifact, verify, type Decision, type PlanInfo, type TransactionPlanInfo } from "../../core/src/usecases.js";
import { ManifestError, readArtifact, type Kind, type McpServer } from "../../core/src/manifest.js";
import { ConfigError } from "../../core/src/config.js";
import { RecordError, lockPath, projectStateLink, readState, readTrustedState, resolveAuthIdentity, statePath, stateRoot, type UserState } from "../../core/src/state.js";
import { EXIT, NO_HOME, isNamedError } from "../../core/src/exit.js";
import { askDoor, previewSafe, refusalLinesFor, writeAllowed, type Allowed, type PreviewDelete, type Refusal } from "../../core/src/authorise.js";
import { canonical, launchEntry, launchLines, recordedSource, requestOsApproval, type OsApprovalDecision, type OsApprovalRequest, type OsApprover } from "../../core/src/approval.js";
import { readApprovalChannel, runTtyApproval, writeApprovalChannel, type ApprovalChannel } from "../../core/src/terminal.js";
import { appendEvent, appendEventLocked, openJournal } from "../../core/src/journal.js";
import type { Scope } from "../../core/src/adapter.js";
import { adapters } from "../../adapters/src/registry.js";

export interface CliDeps {
  home: string;
  projectRoot: string;
  env?: Readonly<Record<string, string | undefined>>;
  out: (line: string) => void;
  /** Test seam: production asks the native OS dialog through requestOsApproval. */
  approveOs?: OsApprover;
  /** Test seam: production asks on this process's terminal, when the person turned that on. */
  approveTerminal?: OsApprover;
}
export { EXIT } from "../../core/src/exit.js";

/**
 * Whether the hub named this error — core's one list (`isNamedError`), so a seventh refusal is typed
 * once. Anything else is a defect and belongs to `main`, which rethrows it (S1.9, S1.14).
 */
function named(error: unknown): error is Error {
  return isNamedError(error);
}

const USAGE = "usage: install <dir> --target <ids> [--confirm] [--name <name>] [--show-env] [--force] [--project|--scope user|project] | update <name> [--confirm] [--force] [--project|--scope user|project] | list [--json] [--scope user|project|all] | verify [--scope ...] | remove <name> [--confirm] [--target <ids>] [--force] [--project|--scope user|project] | doctor [--scope ...] | repair <name> [--confirm] [--force] [--project|--scope user|project] | prune [--confirm] [--scope user|project|all] | unlock [--project|--scope project] | approvals [dialog|terminal] | export --out <dir> [--confirm] [--include-journal] [--scope ...] | serve [--port n] [--scope ...] — install, update, remove and repair take one root, so --scope all is refused there";

type Plan = PlanInfo;

/** D3 full preview: every field a person confirms, then the digest bound to that plan. */
function previewPlan(plan: Plan, update?: Decision["update"], canonicalSource?: string, server?: McpServer): string[] {
  const lines = [
    `plan: ${plan.verb} ${plan.kind} ${plan.name} in ${plan.scope}`,
    `  targets: ${plan.targets.join(", ") || "none"}`,
    `  destinations: ${plan.destinations.join(", ") || "none"}`,
    `  source: ${canonicalSource ?? plan.source ?? "not applicable"}`,
    ...(server ? launchLines([launchEntry(server, plan.scope)]).map((line) => `  ${line}`) : []),
    `  digest: ${plan.digest ?? "not applicable"}`,
    ...(update ? [`  from: ${update.from || "absent"}`, `  to: ${update.to || "absent"}`] : []),
    `  force: ${plan.force}`,
  ];
  if (!plan.replacements.length) lines.push("  replacement: none");
  for (const r of plan.replacements) {
    lines.push(`  replacement: ${r.summary} (adapter ${r.adapterId}, ${r.targetKind}, before ${r.beforeDigest ?? "unhashed"}, after ${r.afterDigest ?? "absent"})`);
  }
  lines.push(`  summary: ${plan.verb} ${plan.kind} ${plan.name} in ${plan.scope} for ${plan.targets.join(", ") || "no targets"}`);
  lines.push(`  plan digest ${plan.planDigest}`);
  // A path can hold an escape sequence, and this is printed above the prompt a person answers.
  return lines.map(previewSafe);
}

/** Warnings core gathered before the plan line, followed by the full preview. */
function planPreview(answer: Decision, canonicalSource?: string): string[] {
  if (!answer.plan) return answer.lines;
  const at = answer.lines.findIndex((line) => line.startsWith("plan: "));
  return [...(at > 0 ? answer.lines.slice(0, at).map(previewSafe) : []), ...previewPlan(answer.plan as Plan, answer.update, canonicalSource, answer.server)];
}

/** The sentence a refused approval prints; every reason fails closed with exit 5. */
function deniedLine(channel: ApprovalChannel, decision: Extract<OsApprovalDecision, { approved: false }>): string {
  const who = channel === "terminal" ? "terminal" : "OS";
  const sentences: Record<typeof decision.reason, string> = {
    cancelled: `${who} approval was cancelled; no new changes were applied`,
    timeout: `${who} approval timed out; no new changes were applied`,
    unavailable: channel === "terminal"
      ? "terminal approval needs stdin and stdout to be a terminal; no new changes were applied"
      : "OS approval is unavailable; no new changes were applied",
    error: `${who} approval failed; no new changes were applied`,
  };
  // An error names its cause, e.g. a launch that does not fit: the person must see why it was refused.
  return decision.reason === "error" && decision.detail ? `${sentences.error}: ${decision.detail}` : sentences[decision.reason];
}
const TERMINAL_HINT = "to approve in this terminal instead, run: installagents approvals terminal";

/**
 * Everything the hub records for a scope lives under one directory: the lock that says what was
 * installed, and the store that holds the bytes it was built from. They move together — a project
 * install whose lock sat in the project while its store sat in `$HOME` would be half-scoped, and
 * would still write into the caller's home, which is the one thing `--project` exists to prevent.
 */
export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  // D-121: both spellings carry the value. `--target codex` and `--target=codex` read alike.
  const flag = (name: string): string | undefined => {
    const inline = rest.find((tok) => tok.startsWith(name + "="));
    if (inline) return inline.slice(name.length + 1);
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  // A flag that carries no value is not "the next token": `--project` prints in trailing position
  // in the usage line below, has nothing after it, and read as absent until now. Presence is the
  // question for this one, so it is asked directly.
  const bool = (name: string): boolean => rest.includes(name);
  /**
   * D-104: a verb's first word, refused when it is a flag. `repair --confirm` read the flag as the
   * artifact's name and answered `not ours: --confirm`, which names the wrong thing.
   */
  const positional = (verb: string, what: string): string | undefined => {
    const value = rest[0];
    if (value && !value.startsWith("--")) return value;
    deps.out(value ? `${verb}: ${what} comes first, before any flag` : `${verb} requires ${what}`);
    return undefined;
  };
  /**
   * D-116/D-121: the first parse refusal in `rest` as a full line, or null. An unknown flag
   * names the flag; a value on a bool flag refuses; a value flag seen again in either spelling
   * refuses, because taking the first in silence would act on a destination nobody chose. A
   * positional past the verb's count refuses too (D-122): the first surplus token is named,
   * because a second word taken in silence is a destination nobody chose either.
   */
  const valueFlags = new Set(["--name", "--target", "--scope", "--out", "--port", "--source", "--targets", "--operations", "--expires"]);
  const parseGuard = (allowed: ReadonlySet<string>, expectedPositionals: number): string | null => {
    const seen = new Set<string>();
    let positionals = 0;
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!;
      if (!tok.startsWith("--")) {
        positionals++;
        if (positionals > expectedPositionals) return "unexpected argument: " + tok;
        continue;
      }
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      if (!allowed.has(name)) return "unknown flag: " + name;
      if (eq >= 0 && !valueFlags.has(name)) return "unexpected value for " + name;
      if (valueFlags.has(name)) {
        if (seen.has(name)) return "flag " + name + " given twice";
        seen.add(name);
        // D-122: the token after a value flag is its value, not a positional, unless it is a flag.
        if (eq < 0) {
          if (rest[i + 1] === undefined || rest[i + 1]!.startsWith("--")) return "flag " + name + " requires a value";
          i++;
        }
      }
    }
    return null;
  };
  // A read verb sees both roots unless one is named; `--project` is the alias for `--scope project`.
  if (bool("--project") && rest.some((tok) => tok === "--scope" || tok.startsWith("--scope="))) {
    deps.out("--project and --scope cannot be used together; name one root");
    return EXIT.needsHuman;
  }
  const asked = bool("--project") ? "project" : flag("--scope");
  // A value this does not know is refused, never read as "all": on a verb that deletes, a typo
  // would widen the blast radius across both roots in silence.
  if (asked !== undefined && asked !== "user" && asked !== "project" && asked !== "all") {
    deps.out(`unknown scope: ${asked}; the scopes are user, project and all`);
    return EXIT.needsHuman;
  }
  /** D-28: a writing verb acts only when the call says so; --confirm asks the native OS dialog. */
  const confirmed = bool("--confirm");
  // A writing verb touches one root, so `--scope` answers it exactly as `--project` does. `--scope
  // all` names two roots and a write has one, so it is refused rather than narrowed in silence.
  const writes = cmd === "install" || cmd === "remove" || cmd === "repair" || cmd === "update" || cmd === "prune";
  // `prune` alone may name both: with no scope it already visits both roots.
  if (((writes && cmd !== "prune") || cmd === "unlock") && asked === "all") {
    deps.out(`a writing verb touches one root: name it with --project or --scope project`);
    return EXIT.needsHuman;
  }
  const scope = (asked === "project" ? "project" : "user") as "user" | "project";
  const readScope: Scope | "all" = asked === "user" || asked === "project" ? asked : "all";
  const lockFile = lockPath(deps, scope);
  const projectLinkRefusal = (link: string): string =>
    `refused: ${link} is a link and the hub does not follow a project's state link; remove it, or link .installagents to ~/.installagents`;
  /**
   * Both locks are read before the verb — `install` re-reads its own behind the writer lock — so a
   * lock naming a path, or a document that is not one, is refused here rather than at each sink:
   * one sentence and exit 5, never a stack trace. Neither root is the default: a project install
   * must be visible to a plain `verify` and a plain `list` (finding 6).
   */
  const readLockOrRefuse = (which: Scope): Lockfile | null => {
    // D-368: unlock clears a dead writer lock and reads no entry, so a damaged lock.json must not stop it.
    if (cmd === "unlock" || cmd === "approvals" || (which === "project" && projectStateLink(deps))) return { version: 1, entries: [] };
    try {
      return readLock(lockPath(deps, which)) ?? { version: 1, entries: [] };
    } catch (error) {
      deps.out(error instanceof LockError ? error.message : `cannot read the lock: ${String(error)}`);
      return null;
    }
  };
  /** A refused name or destination is one message and exit 5; anything else is not ours to swallow. */
  const refused = (check: () => void): boolean => {
    try {
      check();
      return false;
    } catch (error) {
      if (!(error instanceof LockError)) throw error;
      deps.out(error.message);
      return true;
    }
  };
  const userLock = readLockOrRefuse("user");
  const projectLock = readLockOrRefuse("project");
  if (!userLock || !projectLock) return EXIT.needsHuman;
  const locks = { user: userLock, project: projectLock };
  /** The tail every refusal shares — core's `refusalLinesFor` with this CLI's nothing sentence. */
  const refusalLines = (answer: Refusal, nothing: string): string[] => refusalLinesFor(answer, nothing);
  const approveOs = deps.approveOs ?? requestOsApproval;
  const approveTerminal = deps.approveTerminal ?? ((request: OsApprovalRequest) => runTtyApproval(request, { input: process.stdin, output: process.stdout }));
  const ask = async (approver: OsApprover, request: OsApprovalRequest): Promise<OsApprovalDecision> => {
    try {
      return await approver(request);
    } catch {
      return { approved: false, reason: "error" };
    }
  };
  /** Ask once on the channel the person chose; any refusal prints its sentence and never falls through to a write. */
  const askOs = async (request: OsApprovalRequest): Promise<boolean> => {
    const { channel } = readApprovalChannel(deps.home);
    const decision = await ask(channel === "terminal" ? approveTerminal : approveOs, request);
    if (decision.approved) return true;
    deps.out(deniedLine(channel, decision));
    if (channel === "dialog" && decision.reason === "unavailable") deps.out(TERMINAL_HINT);
    return false;
  };
  /** After OS approval, re-plan before core executes; a fresh root stays pure (no key, state root or journal). */
  const recheckedPlan = (planned: Decision, fresh: Decision): number | null => {
    if (fresh.plan && fresh.plan.planDigest === planned.plan?.planDigest) return null;
    if (fresh.plan) {
      deps.out("the plan changed since it was previewed; rerun the command to preview the current plan");
      return EXIT.needsHuman;
    }
    for (const line of fresh.lines) deps.out(line);
    return fresh.code;
  };
  /** D3: the preview names the artifact's canonical source directory, not the journal's "local" tag. */
  const lockedSource = (name: string): string | undefined => {
    // Read again, not from `locks`: the plan before this dialog may have recovered an interrupted write.
    if (scope === "project" && projectStateLink(deps)) return undefined;
    const entry = readLock(lockPath(deps, scope))?.entries.find((e) => e.name === name);
    return entry ? recordedSource(entry.ref) : undefined;
  };
  /** A damaged record is one sentence and exit 5, exactly like a malformed lock. */
  const stateAt = (which: Scope): UserState | null | undefined => {
    if (which === "project" && projectStateLink(deps)) return null;
    try {
      return readState(statePath(deps, which));
    } catch (error) {
      if (error instanceof RecordError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
  /** The matrix as the requested scope sees it: both roots by default, one when `--scope` names it. */


  // D-34: the tree reader answers with its own named error, and the verbs that meet it must not turn
  // it back into a stack trace — `install` reads the artifact before any write, `remove` reads each
  // destination, and neither had a catch. One block, because every verb meets the same fact.
  try {

  // D-37: a `.hub-*` sibling older than the writer window is a killed install. A temp carries no pid,
  // so the timestamp is all this helper can read — and a slow install's temp looks the same. What
  // makes the sweep safe is where it runs, not this window: `install` sweeps only inside the writer
  // lock, which two installs cannot hold at once.

  switch (cmd) {
    case "unlock": {
      const bad = parseGuard(new Set(['--project', '--scope']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const link = scope === "project" ? projectStateLink(deps) : null;
      if (link) { deps.out(projectLinkRefusal(link)); return EXIT.needsHuman; }
      const result = unlockWriterLock(lockPath(deps, scope), { scope });
      deps.out(result.cleared ? `cleared the dead writer lock at ${lockFile}.writer` : `no writer lock to clear at ${lockFile}.writer`);
      return EXIT.clean;
    }
    case "approvals": {
      const bad = parseGuard(new Set(), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const wanted = rest[0];
      const current = readApprovalChannel(deps.home).channel;
      if (wanted === undefined) { deps.out(`approvals: ${current}`); return EXIT.clean; }
      if (wanted !== "dialog" && wanted !== "terminal") {
        deps.out(`unknown approval channel: ${previewSafe(wanted)}; the channels are dialog and terminal`);
        return EXIT.needsHuman;
      }
      // Turning the terminal on asks the dialog first, and the terminal only where no dialog opens.
      // It slows an agent down and does not stop one: the file is the user's own to write.
      if (wanted === "terminal" && current !== "terminal") {
        const request: OsApprovalRequest = { verb: "approvals", name: wanted, scope: "user", digest: "not applicable", summary: "let writes be approved by typing in a terminal instead of this window" };
        let channel: ApprovalChannel = "dialog";
        let decision = await ask(approveOs, request);
        if (!decision.approved && decision.reason === "unavailable") {
          channel = "terminal";
          decision = await ask(approveTerminal, request);
        }
        if (!decision.approved) { deps.out(deniedLine(channel, decision)); return EXIT.needsHuman; }
      }
      writeApprovalChannel(deps.home, wanted);
      deps.out(`approvals: ${wanted}`);
      return EXIT.clean;
    }
    case "install": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--name', '--target', '--show-env', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      // D-366: the first token that is not a flag or a flag's value is the path, wherever it sits.
      const dir = (() => {
        for (let i = 0; i < rest.length; i++) {
          if (!rest[i]!.startsWith("--")) return rest[i];
          if (valueFlags.has(rest[i]!)) i++;
        }
        return undefined;
      })();
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return EXIT.needsHuman; }
      // A3.6/A3.6a: both use cases validate the same three things for a caller that reaches them with
      // no argv. These stay because this case is the surface a person types into, and it reads the
      // manifest before either use case is called.
      // S1.7: the name is the artifact's identity in the lock, so a caller that already holds it —
      // `hub_update`, reinstalling from a ref whose basename is not the entry's — names it here
      // instead of letting the directory decide. `assertArtifactName` judges the value either way.
      const name = flag("--name") ?? (basename(resolve(dir)) || "artifact");
      if (refused(() => assertArtifactName(name, flag("--name") === undefined ? "install (the name comes from the directory: pass --name)" : "install"))) return EXIT.needsHuman;
      // S1.12: a write names the harness it lands in. A default would write into one nobody named.
      // D-377: a blank token inside a list reaches the unknown-harness refusal; a wholly blank list stays "requires --target".
      const parts = (flag("--target") ?? "").split(",").map((s) => s.trim());
      const targets = parts.every((s) => !s) ? [] : parts;
      if (!targets.length) {
        deps.out(`install requires --target: the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`);
        return EXIT.needsHuman;
      }
      // D-38: only the manifest decides the shape of this install, so only the manifest is read before
      // the door — the rest of the tree costs memory, and a refused install must not spend it.
      const manifest = join(dir, "manifest.json");
      // A link is not a file to `readArtifact`, and an unreadable manifest is a sentence, not a stack:
      // both rules the store's own reader already keeps.
      let only: TreeFile[] = [];
      if (existsSync(manifest)) {
        try {
          if (lstatSync(manifest).isSymbolicLink()) throw new StoreError(`cannot read manifest.json in the tree at ${dir}: it is a link, and a link is never followed`);
          only = [{ path: "manifest.json", mode: "file" as const, content: new Uint8Array(readFileSync(manifest)) }];
        } catch (error) {
          if (!(error instanceof StoreError)) {
            const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
            throw new StoreError(`cannot read manifest.json in the tree at ${dir}: ${cause}`);
          }
          throw error;
        }
      }
      let artifact: { kind: Kind; server: McpServer | null };
      try { artifact = readArtifact(only); }
      catch (error) {
        if (!(error instanceof ManifestError)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
      // A3.6a: a registration is a transaction of its own (`installServer`), so it is a core use case
      // too and no surface builds argv for it. A3.1: the directory copy is `installArtifact`.
      const force = bool("--force");
      if (artifact.kind === "mcp_server" && artifact.server) {
        const showEnv = bool("--show-env");
        if (!confirmed) {
          const answer = await installServer(adapters, deps, scope, { name, dir, server: artifact.server, targets, approved: false, force, showEnv });
          for (const line of answer.lines) deps.out(line);
          return answer.code;
        }
        const planned = await installServer(adapters, deps, scope, { name, dir, server: artifact.server, targets, approved: false, force, showEnv, planOnly: true });
        if (!planned.plan) { for (const line of planned.lines) deps.out(line); return planned.code; }
        for (const line of planPreview(planned, canonical(dir))) deps.out(line);
        if (!(await askOs(osRequestForPlan(planned.plan, planned.update, canonical(dir), planned.server)))) return EXIT.needsHuman;
        const changed = recheckedPlan(planned, await installServer(adapters, deps, scope, { name, dir, server: artifact.server, targets, approved: false, force, showEnv, planOnly: true }));
        if (changed !== null) return changed;
        const answer = await installServer(adapters, deps, scope, { name, dir, server: artifact.server, targets, approved: true, force, showEnv, expectedPlanDigest: planned.plan.planDigest });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      }
      if (!confirmed) {
        const answer = await installArtifact(adapters, deps, scope, { dir, name, targets, approved: false, force });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      }
      const planned = await installArtifact(adapters, deps, scope, { dir, name, targets, approved: false, force, planOnly: true });
      if (!planned.plan) { for (const line of planned.lines) deps.out(line); return planned.code; }
      for (const line of planPreview(planned, canonical(dir))) deps.out(line);
      if (!(await askOs(osRequestForPlan(planned.plan, planned.update, canonical(dir), planned.server)))) return EXIT.needsHuman;
      const changed = recheckedPlan(planned, await installArtifact(adapters, deps, scope, { dir, name, targets, approved: false, force, planOnly: true }));
      if (changed !== null) return changed;
      const answer = await installArtifact(adapters, deps, scope, { dir, name, targets, approved: true, force, expectedPlanDigest: planned.plan.planDigest });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "list": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--json']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      // A3.1: the rows come from the use case, so `hub_list` cannot answer differently.
      const user = stateAt("user");
      const project = stateAt("project");
      if (user === undefined || project === undefined) return EXIT.needsHuman;
      try {
        const answer = list(adapters, deps, { locks, states: { user, project } }, readScope);
        if (rest.includes("--json")) {
          deps.out(JSON.stringify({ rows: answer.data }, null, 2));
        }
        else for (const line of answer.lines) deps.out(line);
        return answer.code;
      } catch (error) {
        // A damaged config or record is a sentence and exit 5, as it was when the rows were read here.
        if (!named(error)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "verify": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      // A3.1: the verb's decision lives in `core/src/usecases.ts`, so an MCP tool reads it without
      // building argv. The CLI keeps what is its own — the refusal below and the printing.
      const user = stateAt("user");
      const project = stateAt("project");
      if (user === undefined || project === undefined) return EXIT.needsHuman;
      try {
        const answer = verify(adapters, deps, { locks, states: { user, project } }, readScope);
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      } catch (error) {
        if (!(error instanceof ConfigError) && !(error instanceof StoreError)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "remove": {
      const name = positional("remove", "an artifact name");
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--target', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      if (!name) return EXIT.needsHuman;
      // A3.1/A3.6: the removal is a core use case, so `hub_remove` calls it instead of building argv
      // (D-9, 2026-12-09). The verb answers 0 or 5, and refuses before the first delete.
      const raw = flag("--target");
      const targets = raw === undefined ? undefined : raw.split(",").map((s) => s.trim()).filter(Boolean);
      const force = bool("--force");
      const planRequest = { name, force, ...(targets ? { targets } : {}) };
      if (confirmed) {
        const planned = await remove(adapters, deps, scope, { ...planRequest, approved: false, planOnly: true });
        if (!planned.plan) { for (const line of planned.lines) deps.out(line); return planned.code; }
        for (const line of planPreview(planned, lockedSource(name))) deps.out(line);
        if (!(await askOs(osRequestForPlan(planned.plan, planned.update, lockedSource(name))))) return EXIT.needsHuman;
        const changed = recheckedPlan(planned, await remove(adapters, deps, scope, { ...planRequest, approved: false, planOnly: true }));
        if (changed !== null) return changed;
        const answer = await remove(adapters, deps, scope, { ...planRequest, approved: true, expectedPlanDigest: planned.plan.planDigest });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      }
      const answer = await remove(adapters, deps, scope, { ...planRequest, approved: false });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "doctor": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      // A3.1: the findings are a core use case, so `hub_doctor` reads them instead of building argv.
      // What stays here is the CLI's own: refusing a damaged record and printing.
      const user = stateAt("user");
      const project = stateAt("project");
      if (user === undefined || project === undefined) return EXIT.needsHuman;
      try {
        const answer = diagnose(adapters, deps, { locks, states: { user, project } }, readScope);
        for (const line of answer.lines) deps.out(line);
        const approvals = readApprovalChannel(deps.home);
        if (approvals.damaged) deps.out("approvals: ~/.installagents/settings.json cannot be read, so the dialog is used; remove it to clear this");
        else if (approvals.channel === "terminal") deps.out("approvals: terminal; a write is approved by typing approve, and installagents approvals dialog restores the window");
        return answer.code;
      } catch (error) {
        if (!named(error)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }

    case "repair": {
      const name = positional("repair", "an artifact name");
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      if (!name) return EXIT.needsHuman;
      // A3.6b: the repair is a core use case, as install and remove already are (D-9); both shapes
      // live in usecases.ts, and this case parses, calls, and prints the Decision.
      const force = bool("--force");
      if (confirmed) {
        const planned = await repair(adapters, deps, scope, { name, approved: false, force, planOnly: true });
        if (!planned.plan) { for (const line of planned.lines) deps.out(line); return planned.code; }
        for (const line of planPreview(planned, lockedSource(name))) deps.out(line);
        if (!(await askOs(osRequestForPlan(planned.plan, planned.update, lockedSource(name), planned.server)))) return EXIT.needsHuman;
        const changed = recheckedPlan(planned, await repair(adapters, deps, scope, { name, approved: false, force, planOnly: true }));
        if (changed !== null) return changed;
        const answer = await repair(adapters, deps, scope, { name, approved: true, force, expectedPlanDigest: planned.plan.planDigest });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      }
      const answer = await repair(adapters, deps, scope, { name, approved: false, force });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "update": {
      const name = positional("update", "an artifact name");
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      if (!name) return EXIT.needsHuman;
      const force = bool("--force");
      if (confirmed) {
        const planned = await planUpdate(adapters, deps, scope, { name, approved: false, force });
        if (!planned.plan) { for (const line of planned.lines) deps.out(line); return planned.code; }
        for (const line of planPreview(planned, lockedSource(name))) deps.out(line);
        if (!(await askOs(osRequestForPlan(planned.plan, planned.update, lockedSource(name), planned.server)))) return EXIT.needsHuman;
        const changed = recheckedPlan(planned, await planUpdate(adapters, deps, scope, { name, approved: false, force }));
        if (changed !== null) return changed;
        const answer = await updateArtifact(adapters, deps, scope, { name, approved: true, force, expectedPlanDigest: planned.plan.planDigest });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      }
      const answer = await updateArtifact(adapters, deps, scope, { name, approved: false, force });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "prune": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const shared = resolveAuthIdentity(deps, "user").stateRoot === resolveAuthIdentity(deps, "project").stateRoot;
      const visited: Scope[] = shared ? ["user"] : readScope === "all" ? ["user", "project"] : [readScope];
      const lockOrder: Scope[] = shared ? ["user"] : readScope === "all" ? ["user", "project"] : [readScope];
      const link = visited.includes("project") ? projectStateLink(deps) : null;
      if (link) { deps.out(projectLinkRefusal(link)); return EXIT.needsHuman; }
      type PruneUnit = { scope: Scope; files: PreviewDelete[]; answer: Allowed | Refusal; targets: string[] };
      type PrunePlan = {
        digest: string; scope: Scope | "all"; files: { scope: Scope; path: string; size: number }[];
        targets: string[]; lines: string[]; units: PruneUnit[]; refused: (PruneUnit & { answer: Refusal })[]; unreadable: string | null;
      };
      const runLocked = async <T>(body: () => Promise<T> | T): Promise<T> => {
        const toLock = lockOrder.filter((which) => existsSync(stateRoot(deps, which)));
        const step = async (index: number): Promise<T> => {
          if (index >= toLock.length) return await body();
          const which = toLock[index]!;
          const lockScope: Scope = shared ? "user" : which;
          return await withWriterLock(lockPath(deps, which), () => step(index + 1), { scope: lockScope });
        };
        return await step(0);
      };
      const compute = async (doorApproved: boolean): Promise<{ failed: true } | { failed: false; plan: PrunePlan }> => {
        let recovered = false;
        for (const which of visited) {
          if (existsSync(stateRoot(deps, which))) recovered = (await recoverPendingUnderLock(adapters, deps, which)) || recovered;
        }
        const user = readLockOrRefuse("user");
        const project = readLockOrRefuse("project");
        if (!user || !project) return { failed: true };
        // D-354: a digest keeps files alive only in the store of the scope that names it; a shared root holds both scopes.
        const namedBy: Record<Scope, Set<string>> = { user: new Set(), project: new Set() };
        for (const which of ["user", "project"] as const) {
          for (const entry of (which === "user" ? user : project).entries) namedBy[which].add(entry.digest);
          if (which === "project" && projectStateLink(deps)) continue;
          const trusted = readTrustedState(deps, which);
          for (const record of trusted.state.records) namedBy[which].add(record.digest);
          for (const claim of trusted.state.serverClaims ?? []) namedBy[which].add(claim.artifactDigest);
        }
        const namedIn = (which: Scope): Set<string> => shared ? new Set([...namedBy.user, ...namedBy.project]) : namedBy[which];
        const doomedByScope = new Map<Scope, PreviewDelete[]>();
        let unreadable: string | null = null;
        for (const which of visited) {
          const stateRootAt = stateRoot(deps, which);
          const root = join(stateRootAt, "store");
          if (!existsSync(root)) continue;
          const held = listStore(root);
          const namedDigests = namedIn(which);
          const own = (which === "user" ? user : project).entries.map((e) => e.digest);
          const readable = new Set<string>();
          const reachable = new Set<string>();
          for (const digest of namedDigests) {
            const record = readTreeRecordAt(root, digest);
            if (!record) continue;
            readable.add(digest);
            for (const f of record) if (f.digest) reachable.add(f.digest);
          }
          for (const digest of own) if (!readable.has(digest)) unreadable ??= digest;
          const records: { path: string }[] = [];
          const blobs: { path: string }[] = [];
          for (const digest of held.meta) if (!namedDigests.has(digest)) records.push({ path: join(root, "meta", `${digest}.json`) });
          for (const digest of held.trees) if (!namedDigests.has(digest)) records.push({ path: join(root, "trees", digest) });
          for (const digest of held.blobs) if (!reachable.has(digest)) blobs.push({ path: join(root, "blobs", digest) });
          // A tree names blobs and never the reverse: trees and meta go first, and a missing named tree keeps blobs.
          const doomed = (unreadable ? records : [...records, ...blobs])
            .map((f) => ({ path: f.path, size: statSync(f.path).size }));
          if (doomed.length) doomedByScope.set(which, doomed);
        }
        const targetsFor = (which: Scope): string[] => [...new Set((which === "user" ? user : project).entries.flatMap((e) => e.targets))];
        const defaultScope: Scope = shared ? "user" : readScope === "all" ? "user" : readScope;
        const unitScopes: Scope[] = doomedByScope.size ? visited.filter((which) => doomedByScope.has(which)) : [defaultScope];
        const units: PruneUnit[] = [];
        for (const which of unitScopes) {
          const files = doomedByScope.get(which) ?? [];
          const answer = askDoor(
            { verb: "prune", name: "", scope: which, source: canonical(join(stateRoot(deps, which), "store")), destinations: files.map((f) => f.path), deletes: files },
            { approved: doorApproved },
          );
          units.push({ scope: which, files, answer, targets: targetsFor(which) });
        }
        const allFiles = units.flatMap((u) => u.files.map((f) => ({ scope: u.scope, path: f.path, size: f.size })));
        const bytes = allFiles.reduce((sum, f) => sum + f.size, 0);
        const targets = [...new Set(units.flatMap((u) => u.targets))];
        const base = { verb: "prune", scope: readScope, files: allFiles, targets, force: false, summary: `delete ${allFiles.length} files (${bytes} bytes)` };
        const digest = planDigest(base);
        const lines = [
          ...(recovered ? [RECOVERED_NOTE] : []),
          `plan: prune ${readScope} (${allFiles.length} files)`,
          `  targets: ${targets.join(",") || "none"}`,
          `  source: ${units[0] ? canonical(join(stateRoot(deps, units[0].scope), "store")) : "no store"}`,
          "  force: false",
          ...allFiles.map((f) => `  ${f.path} (${f.size} bytes)`),
          `  summary: ${base.summary}`,
          `  plan digest ${digest}`,
        ];
        return { failed: false, plan: { digest, scope: readScope, files: allFiles, targets, lines, units, refused: units.filter((u): u is PruneUnit & { answer: Refusal } => !u.answer.allowed), unreadable } };
      };
      const preview = await runLocked(() => compute(false));
      if (preview.failed) return EXIT.needsHuman;
      const plan = preview.plan;
      if (!confirmed && plan.lines.includes(RECOVERED_NOTE)) deps.out(RECOVERED_NOTE);
      if (confirmed) {
        for (const line of plan.lines) deps.out(previewSafe(line));
        const bytes = plan.files.reduce((sum, f) => sum + f.size, 0);
        const shown = plan.files.slice(0, 20).map((f) => `${f.path} (${f.size} bytes)`);
        if (plan.files.length > shown.length) shown.push(`... ${plan.files.length - shown.length} more files`);
        if (!(await askOs({
          verb: "prune", name: "", scope: plan.scope, digest: plan.digest,
          summary: `prune ${plan.scope} (${plan.files.length} files, ${bytes} bytes)`,
          detail: [`scope: ${plan.scope}`, `targets: ${plan.targets.join(", ") || "none"}`, `files: ${plan.files.length} (${bytes} bytes)`, ...shown],
        }))) return EXIT.needsHuman;
      }
      const refusalText = (u: PruneUnit): { total: string; files: PreviewDelete[] } => {
        const files = [...(u.answer.preview.deletes ?? u.files)];
        return { files, total: `would delete ${files.length} files (${files.reduce((sum, f) => sum + f.size, 0)} bytes); rerun with --confirm to prune` };
      };
      if (!confirmed && plan.refused.length) {
        for (const u of plan.refused) {
          const { files, total } = refusalText(u);
          if (files.length) await appendEventLocked(deps, u.scope, { verb: "refusal", name: "", targets: u.targets });
          for (const file of files) deps.out(`  ${file.path} (${file.size} bytes)`);
          for (const line of refusalLines(u.answer, total)) deps.out(line);
        }
        return EXIT.needsHuman;
      }
      const executed = await runLocked(async () => {
        const fresh = await compute(confirmed);
        if (fresh.failed) return null;
        if (fresh.plan.digest !== plan.digest) {
          return { code: EXIT.needsHuman, lines: ["the plan changed since it was previewed; rerun the command to preview the current plan"] };
        }
        if (!confirmed && fresh.plan.refused.length) {
          const lines: string[] = [];
          for (const u of fresh.plan.refused) {
            const { files, total } = refusalText(u);
            if (files.length) appendEvent(deps, u.scope, { verb: "refusal", name: "", targets: u.targets });
            for (const file of files) lines.push(`  ${file.path} (${file.size} bytes)`);
            lines.push(...refusalLines(u.answer, total));
          }
          return { code: EXIT.needsHuman, lines };
        }
        const allowed = fresh.plan.units.filter((u): u is PruneUnit & { answer: Allowed } => u.answer.allowed);
        const lines: string[] = [];
        for (const u of allowed) {
          const deleted = u.answer.preview.deletes ?? u.files;
          writeAllowed(u.answer, () => {
            if (deleted.length) openJournal(deps, u.scope);
            for (const file of deleted) rmSync(file.path, { force: true });
            if (deleted.length) appendEvent(deps, u.scope, { verb: "prune", name: "", targets: [] });
          });
        }
        const taken = allowed.flatMap((u) => u.answer.preview.deletes ?? u.files);
        lines.push(`pruned ${taken.length} files (${taken.reduce((sum, f) => sum + f.size, 0)} bytes)`);
        if (fresh.plan.unreadable) lines.push(`the store cannot read a tree a lock names (${fresh.plan.unreadable.slice(0, 12)}); the blobs were left alone`);
        return { code: fresh.plan.unreadable ? EXIT.needsHuman : EXIT.clean, lines };
      });
      if (!executed) return EXIT.needsHuman;
      for (const line of executed.lines) deps.out(line);
      return executed.code;
    }
    case "export": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--out', '--include-journal']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const out = flag("--out");
      // D-126 (F5): no inferred ./dist - the site is written where --out names or not at all.
      if (!out) { deps.out("export needs --out <dir>: the site is written there, never ./dist by surprise"); return EXIT.needsHuman; }
      const { exportSite, previewExport } = await import("./site.js");
      const includeJournal = bool("--include-journal");
      const site = { home: deps.home, projectRoot: deps.projectRoot };
      try {
        const preview = await previewExport(site, out, readScope, { includeJournal });
        for (const line of preview.lines) deps.out(previewSafe(line));
        if (!confirmed) return EXIT.needsHuman;
        const info = preview.info;
        const destinations = info.destinations.slice(0, 20);
        if (info.destinations.length > destinations.length) destinations.push(`... ${info.destinations.length - destinations.length} more destinations`);
        if (!(await askOs({
          verb: "export", name: info.outDir, scope: readScope, digest: info.planDigest,
          summary: `export ${info.files.length} files to ${info.outDir}`,
          detail: [
            `outDir: ${info.outDir}`, `scope: ${readScope}`, `includeJournal: ${info.includeJournal}`,
            `files: ${info.files.length}`, ...destinations,
          ],
        }))) return EXIT.needsHuman;
        const answer = await exportSite(site, out, readScope, { includeJournal, approved: true, expectedPlanDigest: info.planDigest });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      } catch (error) {
        // D-123: an out path the filesystem refuses (a file where the directory belongs, a file as
        // its parent) names the path and the OS code in one sentence; a defect still escapes.
        const cause = (error as NodeJS.ErrnoException).code;
        if (cause) {
          deps.out(`cannot export to ${out}: ${cause}`);
          return EXIT.needsHuman;
        }
        if (!named(error)) throw error;
        // D-123: a directory refusal names the path the person asked for.
        deps.out(error.message === "export output must be a directory" ? `${error.message}: ${out}` : error.message);
        return EXIT.needsHuman;
      }
    }
    case "serve": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--port']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const { serveSite } = await import("./site.js");
      // D-123: refuse an unusable port before binding, with the raw value named; the default stands.
      const rawPort = flag("--port");
      const port = rawPort === undefined ? 7317 : /^[1-9]\d{0,4}$/.test(rawPort) ? Number(rawPort) : NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        deps.out(`invalid port: ${rawPort}`);
        return EXIT.needsHuman;
      }
      try {
        const { url } = await serveSite({ home: deps.home, projectRoot: deps.projectRoot }, port, readScope);
        deps.out(`listening on ${url}`);
        return EXIT.clean;
      } catch (error) {
        // A port that cannot be bound is a fact about the machine, not a defect in the hub: one
        // sentence, and the exit a person can act on.
        const cause = (error as NodeJS.ErrnoException).code;
        // A refused bind is ours to answer; anything else is not ours to swallow (index.ts:191).
        if (!cause) throw error;
        deps.out(cause === "EADDRINUSE" ? `port ${port} is already in use: stop the process holding it, or pass --port` : `serve could not start on port ${port}: ${cause}`);
        return EXIT.needsHuman;
      }
    }
    default:
      deps.out(USAGE);
      return EXIT.needsHuman;
  }
  } catch (error) {
    // D-138: a named refusal the hub phrases (a journal that will not write included) is answered
    // here with its sentence and exit 5, as main answers it; an unnamed defect still throws to main.
    if (!named(error)) throw error;
    deps.out(error.message);
    return EXIT.needsHuman;
  }
}

/**
 * The process-level door. A refusal the hub named — the only errors whose message is a sentence a
 * person can act on — answers here as one line and exit 5; everything else is rethrown, so a defect
 * still exits 1 with its stack instead of being dressed as a refusal (S1.9).
 */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  // D-214: --help and --version answer before HOME is read, so they work without a hub.
  if (argv.includes("--help")) {
    deps.out(USAGE);
    return EXIT.clean;
  }
  if (argv[0] === "--version") {
    // src/ and dist/ sit at the same depth below package.json.
    deps.out((JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version: string }).version);
    return EXIT.clean;
  }
  // D-101: with HOME unset every verb read an empty hub and answered clean — `list` said nothing was
  // installed, `verify` said nothing was wrong. The state lives under HOME, so a missing one is a
  // sentence and exit 5, not an empty answer.
  if (!deps.home) {
    deps.out(NO_HOME);
    return EXIT.needsHuman;
  }
  try {
    // D-364: a relative HOME joins relative targets that the user root check cannot match, so it is resolved here, once.
    // An unset HOME stays empty and refuses as before; resolve("") would name the current directory.
    return await runCli(argv, { ...deps, home: deps.home && resolve(deps.home) });
  } catch (error) {
    if (!named(error)) throw error;
    deps.out(error.message);
    return EXIT.needsHuman;
  }
}
