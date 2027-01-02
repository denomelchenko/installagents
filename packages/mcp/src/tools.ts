import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import type { MatrixRow } from "../../core/src/matrix.js";
import { cliCommand, mergeEntries, readLock, type LockEntry } from "../../core/src/lock.js";
import { readMeta, type TreeFile } from "../../core/src/store.js";
import { axesFor, ManifestError, readArtifact, type McpServer, type Metadata } from "../../core/src/manifest.js";
import { canonicalPath, projectStateLink, stateRoot, type Surface } from "../../core/src/state.js";
import { canonical, launchEntry, recordedSource, runOsApproval, type OsApprovalDecision, type OsApprovalRequest, type OsApprover } from "../../core/src/approval.js";
import type { Scope } from "../../core/src/adapter.js";
import { readApprovalChannel } from "../../core/src/terminal.js";
import { adapters, adapterById } from "../../adapters/src/registry.js";
import { EXIT, exitFor } from "../../core/src/exit.js";
import { appendEventLocked, MAX_TARGET_COUNT } from "../../core/src/journal.js";
import { previewLaunch } from "../../core/src/authorise.js";
import { diagnose, installArtifact, installServer, list, osRequestForPlan, planDigest, planUpdate, readRoots, RECOVERED_NOTE, recoverBeforeRead, remove, repair, updateArtifact, verify, type Decision, type TransactionPlanInfo, type UpdateOutcome } from "../../core/src/usecases.js";

export type ToolName =
  | "hub_search" | "hub_inspect" | "hub_install" | "hub_remove"
  | "hub_update" | "hub_verify" | "hub_list" | "hub_doctor" | "hub_repair";

export interface ToolSpec { name: ToolName; description: string }
export interface ToolResult { ok: boolean; exit: number; data: unknown; lines: string[] }
export interface HubDeps { home: string; projectRoot: string; env?: Readonly<Record<string, string | undefined>>; approveOs?: OsApprover }

const INSTALLED_LOCK_NOTE = "note: installed lock only; source catalog/search not implemented; hub_install requires an existing local dir + explicit targets";

/** Four independent axes; never collapsed into one badge (spec §3, design/r-trust.md). */
export interface TrustAxes {
  format: { ok: boolean; evidence: string };
  provenance: { ok: boolean; evidence: string };
  scanned: { ok: boolean; evidence: string };
  signed: { ok: boolean; evidence: string };
}

export const TOOLS: ToolSpec[] = [
  { name: "hub_search", description: "Call this to look up an installed artifact by name: it searches the installed lock only, not a source catalog. The data array lists matching entries; the lines carry a note about that limit." },
  { name: "hub_inspect", description: "Call this before installing anything: it returns the hub's record of an installed artifact — its lock entry, its four trust axes with evidence, and a row per harness it reached — so you can decide whether it is safe to use. It reads the installed lock only." },
  { name: "hub_install", description: "Call this when you have decided an artifact is needed for the task: it installs it from an existing local directory into the harness directories named by the required `target` argument and records a lock entry. It writes the user root unless `project` is true, which writes the project root. Every write asks for native OS approval at call time showing the plan digest, unless approval in the terminal is on; there are no persistent grants, and `force` is not accepted. Where no dialog can open, or approval in the terminal is on, nothing is written and the answer carries the command for the person to run." },
  { name: "hub_remove", description: "Call this to undo an install you made; it refuses to touch artifacts the hub did not record. `targets` names the harnesses to take the artifact back from; without it, every harness the lock names loses its copy. Every affected root is planned first and one native OS approval prompt is asked at call time for the aggregate plan digest; there are no persistent grants, and `force` is not accepted. Where no dialog can open, or approval in the terminal is on, nothing is written and the answer carries the command for the person to run." },
  { name: "hub_update", description: "Call this when the source of an installed artifact has changed and the user wants the newer bytes. Optional targets add harnesses without dropping the recorded ones, in every root that holds the name. Moving roots ask for native OS approval once at call time; there are no persistent grants, and `force` is not accepted. Where no dialog can open, or approval in the terminal is on, nothing is written and the answer carries the command for the person to run." },
  { name: "hub_verify", description: "Call this to check that installed bytes still match the lock: it reports drift and missing files." },
  { name: "hub_list", description: "Call this to see what is installed, in which harness, and whether it is a copy, a symlink, missing or drifted." },
  { name: "hub_doctor", description: "Call this when verify reported drift or missing files: it lists repairs to apply." },
  { name: "hub_repair", description: "Call this when verify or doctor reported drift or missing files you want put back: it rebuilds the installed copy from the hub's record. Every repair asks for native OS approval at call time showing the plan digest; there are no persistent grants. It refuses a destination holding files the hub never wrote; that replacement needs the CLI --force, and `force` is not accepted by a tool call. Where no dialog can open, or approval in the terminal is on, nothing is written and the answer carries the command for the person to run." },
];

type Plan = TransactionPlanInfo & { planDigest: string; recovered?: boolean };
/** What one tool call did before its answer; per call, because calls overlap. */
type Told = { recovered: boolean; unchecked: { scope: Scope; error: string }[] };
const PLAN_CHANGED = "the plan changed since it was previewed; rerun the command to preview the current plan";
/** How long the MCP dialog waits. A client may stop waiting at its own timeout (D-206); CLI keeps 120 s. */
export const MCP_APPROVAL_TIMEOUT_MS = 50_000;
const TERMINAL_ON = "approval in the terminal is on, so no dialog was asked; no new changes were applied";
const CANCELLED_LINE = osDeniedLine({ approved: false, reason: "cancelled" });

/** The sentence a cancel between roots answers with: what already changed, and what did not. */
function cancelledLine(changed: readonly Scope[], pending: readonly Scope[]): string {
  return changed.length ? `OS approval was cancelled; ${changed.join(", ")} already changed, ${pending.join(", ")} not changed` : CANCELLED_LINE;
}

/** The sentence a refused OS dialog answers with; every reason fails closed and applies no new changes. */
function osDeniedLine(decision: Extract<OsApprovalDecision, { approved: false }>): string {
  if (decision.detail === TERMINAL_ON) return TERMINAL_ON;
  const sentences: Record<typeof decision.reason, string> = {
    cancelled: "OS approval was cancelled; no new changes were applied",
    timeout: "OS approval timed out; no new changes were applied",
    unavailable: "OS approval is unavailable; no new changes were applied",
    error: "OS approval failed; no new changes were applied",
  };
  // An error names its cause, e.g. a launch that does not fit: the person must see why it was refused.
  return decision.reason === "error" && decision.detail ? `${sentences.error}: ${decision.detail}` : sentences[decision.reason];
}

export function createHubTools(deps: HubDeps) {
  // A3.3 §1: the surface every use case below answers from, filled once. A tool call has nothing else
  // to say who wrote the line, so `by` is set here and the journal records `mcp` for every verb.
  const surface: Surface = { home: deps.home, projectRoot: deps.projectRoot, by: "mcp", ...(deps.env ? { env: deps.env } : {}) };
  const approveOs = deps.approveOs ?? ((request: OsApprovalRequest, signal?: AbortSignal) => runOsApproval(request, { timeoutMs: MCP_APPROVAL_TIMEOUT_MS, signal }));
  // A client that stopped waiting (its cancel, or its stdin closed) must not get a write: an approval
  // that arrives after the abort is answered as cancelled.
  const askOs = async (request: OsApprovalRequest, signal?: AbortSignal): Promise<OsApprovalDecision> => {
    // The server has no terminal of its own: stdin carries the protocol, so it never reads an answer.
    if (readApprovalChannel(deps.home).channel === "terminal") return { approved: false, reason: "unavailable", detail: TERMINAL_ON };
    let verdict: OsApprovalDecision;
    try {
      verdict = await approveOs(request, signal);
    } catch {
      verdict = { approved: false, reason: "error" };
    }
    return signal?.aborted ? { approved: false, reason: "cancelled" } : verdict;
  };
  /** A refusal nobody could answer names what the person runs; one they answered names nothing. */
  const refused = (verdict: Extract<OsApprovalDecision, { approved: false }>, writes: readonly (readonly string[])[]): { data: { command?: string }; lines: string[] } => {
    const lines = [osDeniedLine(verdict)];
    if (verdict.reason !== "unavailable") return { data: {}, lines };
    // Only the write, never the channel switch: the person's terminal may well open the window, and
    // where it cannot, the CLI names the switch itself. One line, so no command answers a prompt.
    const calls = writes.map((args) => cliCommand(args, deps.projectRoot, deps.home));
    if (!calls.every((call) => call !== null)) {
      return { data: {}, lines: [...lines, "no command is printed because a value holds a control character; ask the person to run the write from their own terminal"] };
    }
    const command = calls.join(" && ");
    return { data: { command }, lines: [...lines, "ask the person to run this in their own terminal:", command] };
  };
  const inRoot = (scope: Scope): string[] => (scope === "project" ? ["--project"] : []);
  const journalRefusal = (scope: Scope, name: string, targets: readonly string[]): Promise<unknown> =>
    appendEventLocked(surface, scope, { verb: "refusal", name, targets: [...targets] });
  // Only the between-roots cancels use this: an unrecordable refusal must not replace the report of what changed.
  const journalCancelled = async (roots: readonly { scope: Scope; plan: { targets: readonly string[] } }[], name: string): Promise<string[]> => {
    try {
      for (const r of roots) await journalRefusal(r.scope, name, r.plan.targets);
      return [];
    } catch (error) {
      return [`the refusal could not be recorded: ${error instanceof Error ? error.message : String(error)}`];
    }
  };
  const stateDir = (scope: Scope): string => stateRoot(surface, scope);
  const scopes = (scope: Scope | "all"): readonly Scope[] => (scope === "all" ? ["user", "project"] : [scope]);
  // Both roots are read, default and explicit scope alike: a project install is installed, and a
  // matrix built from the home lock alone hid it from every tool (finding 6).
  const entries = (scope: Scope | "all" = "all"): LockEntry[] =>
    mergeEntries({
      user: readLock(join(stateDir("user"), "lock.json")),
      project: projectStateLink(surface) ? null : readLock(join(stateDir("project"), "lock.json")),
    }, scope);
  /**
   * The entries a name has, one per physical root: with `home === projectRoot` both scopes read one
   * lock file, and a second copy of the entry would ask a second door — and drive a second write —
   * for a tree the first one already covered. One OS prompt binds all physical roots that remain.
   */
  /**
   * D-49: only the manifest decides where an entry lands and what shape it is, so it is read alone —
   * the rest of the tree costs memory and a refused call must not spend it. Both write handlers ask
   * here, so an `mcp_server` is recognised from the source the ref points at now, not from the lock
   * field an earlier install wrote (D-108).
   */
  function manifestOf(dir: string): { artifact: ReturnType<typeof readArtifact> } | { message: string } {
    const manifest = join(dir, "manifest.json");
    let only: TreeFile[] = [];
    if (existsSync(manifest)) {
      try {
        if (lstatSync(manifest).isSymbolicLink()) {
          return { message: `cannot read manifest.json in the tree at ${dir}: it is a link, and a link is never followed` };
        }
        only = [{ path: "manifest.json", mode: "file", content: new Uint8Array(readFileSync(manifest)) }];
      } catch (error) {
        const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
        return { message: `cannot read manifest.json in the tree at ${dir}: ${cause}` };
      }
    }
    try {
      return { artifact: readArtifact(only) };
    } catch (error) {
      if (error instanceof ManifestError) return { message: error.message };
      throw error;
    }
  }

  // One physical root is one directory, whichever spelling of home or project names it.
  const physicalRoots = (): Scope[] => {
    const seen = new Set<string>();
    return scopes("all").filter((s) => {
      if (s === "project" && projectStateLink(surface)) return false;
      const physical = canonicalPath(stateDir(s));
      if (seen.has(physical)) return false;
      seen.add(physical);
      return true;
    });
  };
  const foundFor = (name: string): { scope: Scope; entry: LockEntry }[] =>
    physicalRoots().flatMap((s) => entries(s).filter((e) => e.name === name).map((entry) => ({ scope: s, entry })));
  // Keyed by the content digest, so either root answers: an entry no longer carries its store.
  const metaFor = (digest: string): Metadata | null => {
    for (const which of scopes("all")) {
      if (which === "project" && projectStateLink(surface)) continue;
      const meta = readMeta(join(stateDir(which), "store"), digest);
      if (meta) return meta;
    }
    return null;
  };
  const trustFor = (entry: LockEntry): TrustAxes => axesFor(metaFor(entry.digest), entry, `${entry.ref}${entry.commit ? ` (${entry.commit.slice(0, 12)})` : ""}`);
  /**
   * A3.6/A3.6a: the use case's own `Decision`, or — when it throws before its inner `try` — the
   * sentence in the same shape a refusal takes. Only the codes the hub phrases become a refusal;
   * anything else is a defect and belongs to the top-level caller.
   */
  async function safe(decide: () => Promise<Decision>): Promise<Decision> {
    try {
      return await decide();
    } catch (error) {
      const code = exitFor(error);
      if (code === null) throw error;
      return { code, lines: [(error as Error).message] };
    }
  }

  /**
   * D-227: a killed write can leave the lock of either root behind it (a removed entry still named, an
   * installed one not yet), so a write verb finishes both roots before it reads them. A root that cannot
   * recover stops the verb only through a name it holds, or when no root holds the name.
   */
  const lookUp = async (name: string, told: Told): Promise<{ found: { scope: Scope; entry: LockEntry }[]; refusal?: ToolResult }> => {
    const failed: { scope: Scope; error: string }[] = [];
    for (const s of physicalRoots()) {
      // Whatever the failure, it must not stop a verb whose name is in the other root.
      try { told.recovered = (await recoverBeforeRead(adapters, surface, s)) || told.recovered; }
      catch (error) { failed.push({ scope: s, error: error instanceof Error ? error.message : String(error) }); }
    }
    const found = foundFor(name);
    // A refusal below already lists the errors, so they are noted on the found path only.
    if (found.length) { told.unchecked.push(...failed); return { found }; }
    const lines = ["not ours: " + name, ...failed.map((f) => f.error)];
    return { found, refusal: { ok: false, exit: EXIT.needsHuman, data: { error: lines.join("; "), name }, lines } };
  };

  async function run(name: ToolName, args: Record<string, unknown>, told: Told, signal?: AbortSignal): Promise<ToolResult> {
    const lines: string[] = [];
    // Core marks a plan it recovered for; here the recovery ran before the plan, so the plan is marked by hand.
    const marked = (plan: Plan): Plan => (told.recovered ? { ...plan, recovered: true } : plan);
    // Writes are authorised only by the native OS dialog asked at call time. A wire argument is
    // never approval, and force is never taken from the call.
    switch (name) {
      case "hub_search": {
        const q = String(args["query"] ?? "").toLowerCase();
        const found = entries().filter((e) => e.name.toLowerCase().includes(q)).map((e) => ({ name: e.name, kind: e.kind, digest: e.digest, installedFor: e.targets }));
        return { ok: true, exit: EXIT.clean, data: found, lines: [INSTALLED_LOCK_NOTE] };
      }
      case "hub_inspect": {
        const entry = entries().find((e) => e.name === args["name"]);
        return entry
          ? { ok: true, exit: EXIT.clean, data: { entry, trust: trustFor(entry), rows: list(adapters, surface, readRoots(surface), "all").data.filter((r) => r.name === entry.name) }, lines: [INSTALLED_LOCK_NOTE] }
          : { ok: false, exit: EXIT.missing, data: { error: `no such artifact: ${String(args["name"])}` }, lines: [`no such artifact: ${String(args["name"])}`, INSTALLED_LOCK_NOTE] };
      }
      case "hub_install": {
        const dir = String(args["path"] ?? "");
        // D-136: a file (or a missing path) answers the CLI's sentence, not an ENOTDIR from the tree read.
        if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) return { ok: false, exit: EXIT.needsHuman, data: { error: "install requires an existing directory" }, lines: ["install requires an existing directory"] };
        const targets = typeof args["target"] === "string" ? args["target"] : "";
        const parts = targets.split(",").map((s) => s.trim());  // D-377: a blank token is refused as an unknown harness, not dropped
        const ids = parts.every((s) => !s) ? [] : [...new Set(parts)];  // D-146: one harness once, in preview, journal and success alike
        // S1.12: the caller names the harness; a default would write into one nobody named.
        if (!ids.length) {
          const error = `hub_install requires target: the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        if (ids.length > MAX_TARGET_COUNT) {
          const error = `hub_install accepts at most ${MAX_TARGET_COUNT} targets; got ${ids.length}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        const unknown = ids.filter((id) => !adapterById(id));
        if (unknown.length) {
          // D-137: name only the first unknown harness, as the CLI does.
          const error = `unknown harness: ${unknown[0]}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        const name = basename(resolve(dir));
        // The same rule the CLI applies: a writing verb touches one root, and the caller says which.
        const scope: Scope = args["project"] === true ? "project" : "user";
        // D-227: finished here rather than inside the plan, so a refusal discloses it too.
        told.recovered = await recoverBeforeRead(adapters, surface, scope);
        // D-20: one name lives in one root.
        const elsewhere = scopes("all").find(
          (s) => s !== scope && canonicalPath(stateDir(s)) !== canonicalPath(stateDir(scope)) && entries(s).some((e) => e.name === name),
        );
        if (elsewhere) {
          return {
            ok: false,
            exit: EXIT.needsHuman,
            data: { error: `already installed in the ${elsewhere} root: install it under a different name, or hub_remove it first`, name, installedIn: elsewhere },
            lines: [`already installed in the ${elsewhere} root: install it under a different name, or hub_remove it first`],
          };
        }
        const read = manifestOf(dir);
        if ("message" in read) return { ok: false, exit: EXIT.needsHuman, data: { error: read.message }, lines: [read.message] };
        const artifact = read.artifact;
        if (artifact.server) {
          for (const id of ids) {
            const adapter = adapterById(id);
            if (!adapter?.config?.(scope, { home: deps.home, projectRoot: deps.projectRoot })) {
              const error = `${id} has no MCP config file this hub can write`;
              return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
            }
          }
        }
        // Plan only first: nothing is written and no OS dialog is shown until the plan exists.
        const planInstall = async (): Promise<{ decision: Decision; server?: McpServer }> => {
          const fresh = manifestOf(dir);
          if ("message" in fresh) return { decision: { code: EXIT.needsHuman, lines: [fresh.message] } };
          const server = fresh.artifact.server;
          const decision = await safe(() => server
            ? installServer(adapters, surface, scope, { name, dir, server, targets: ids, approved: false, force: false, planOnly: true })
            : installArtifact(adapters, surface, scope, { dir, name, targets: ids, approved: false, force: false, planOnly: true }));
          // Core returns the launch parsed from the same snapshot as the planned digest.
          return { decision, ...(decision.server ? { server: decision.server } : {}) };
        };
        const planned = await planInstall();
        const planDecision = planned.decision;
        const plan = planDecision.plan && marked(planDecision.plan);
        if (planDecision.code !== EXIT.clean || !plan) {
          return { ok: false, exit: planDecision.code, data: { error: planDecision.lines.join("; ") || `install exited ${planDecision.code}` }, lines: planDecision.lines };
        }
        const verdict = await askOs(osRequestForPlan(plan, undefined, canonical(dir), planned.server, true), signal);
        if (!verdict.approved) {
          await journalRefusal(scope, name, ids);
          // S1.5: keep the launch in the preview, with env values reduced to byte lengths.
          const launch = planned.server ? previewLaunch(planned.server) : {};
          const manual = refused(verdict, [["install", resolve(dir), "--name", name, "--target", ids.join(","), "--confirm", ...inRoot(scope)]]);
          return {
            ok: false,
            exit: EXIT.needsHuman,
            data: {
              needsConfirmation: true, reason: "not-confirmed", approval: verdict.reason, ...manual.data,
              preview: { path: dir, target: ids.join(","), ...plan, ...launch }, planDigest: plan.planDigest,
            },
            lines: [...planDecision.lines, ...manual.lines],
          };
        }
        // After the person-approved dialog, plan again and bind execution to the exact digest shown.
        const fresh = await planInstall();
        const freshDecision = fresh.decision;
        if (freshDecision.code !== EXIT.clean || !freshDecision.plan) {
          await journalRefusal(scope, name, ids);
          return { ok: false, exit: freshDecision.code, data: { error: freshDecision.lines.join("; ") || `install exited ${freshDecision.code}`, name, scope, needsConfirmation: freshDecision.needsConfirmation === true }, lines: freshDecision.lines };
        }
        if (freshDecision.plan.planDigest !== plan.planDigest) {
          await journalRefusal(scope, name, ids);
          return {
            ok: false, exit: EXIT.needsHuman,
            data: { needsConfirmation: true, reason: "not-confirmed", error: PLAN_CHANGED, preview: { path: dir, target: ids.join(","), ...freshDecision.plan }, planDigest: freshDecision.plan.planDigest },
            lines: [PLAN_CHANGED],
          };
        }
        if (signal?.aborted) {
          await journalRefusal(scope, name, ids);
          const launch = fresh.server ? previewLaunch(fresh.server) : {};
          return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", name, scope, preview: { path: dir, target: ids.join(","), ...plan, ...launch }, planDigest: plan.planDigest }, lines: [CANCELLED_LINE] };
        }
        const decision = await safe(() => fresh.server
          ? installServer(adapters, surface, scope, { name, dir, server: fresh.server, targets: ids, approved: true, force: false, expectedPlanDigest: plan.planDigest })
          : installArtifact(adapters, surface, scope, { dir, name, targets: ids, approved: true, force: false, expectedPlanDigest: plan.planDigest }));
        lines.push(...decision.lines);
        return decision.code === EXIT.clean
          ? { ok: true, exit: decision.code, data: { installed: dir, targets: ids.join(","), scope }, lines }
          // D-134: data.error carries the worded refusal lines, never a bare `install exited N`.
          : { ok: false, exit: decision.code, data: { error: lines.join("; ") || `install exited ${decision.code}` }, lines };
      }
      case "hub_remove": {
        const name = String(args["name"] ?? "");
        const { found, refusal } = await lookUp(name, told);
        // D-124 (F7): the CLI remove answers exit 5 with this sentence for a name the lock does not know.
        if (refusal) return refusal;
        // D-141 reversed: an empty or blank target list is a refusal, not a widening; only an
        // absent list (a non-array) means every target.
        const askedRaw = args["targets"];
        const asked = Array.isArray(askedRaw) ? [...new Set(askedRaw.map((s) => String(s).trim()).filter(Boolean))] : undefined;
        // Plan every physical root before any dialog: a failure in any root refuses with no prompt and no journal.
        const planned: { scope: Scope; plan: Plan; lines: string[] }[] = [];
        for (const { scope } of found) {
          const decision = await safe(() => remove(adapters, surface, scope, { name, approved: false, force: false, planOnly: true, ...(asked ? { targets: asked } : {}) }));
          if (decision.code !== EXIT.clean || !decision.plan) {
            return { ok: false, exit: decision.code, data: { error: decision.lines.join("; ") || `remove exited ${decision.code}`, name, scope }, lines: decision.lines };
          }
          planned.push({ scope, plan: marked(decision.plan), lines: decision.lines });
        }
        const aggregate = planDigest({ verb: "remove", name, plans: planned.map((p) => ({ scope: p.scope, planDigest: p.plan.planDigest })) });
        const osScope: Scope | "all" = planned.length > 1 ? "all" : planned[0]!.scope;
        const unionTargets = [...new Set(planned.flatMap((p) => p.plan.targets))];
        const unionDestinations = [...new Set(planned.flatMap((p) => p.plan.destinations))];
        const preview = {
          verb: "remove" as const, name, scope: osScope, targets: unionTargets, destinations: unionDestinations,
          plans: planned.map((p) => ({ ...p.plan, scope: p.scope })),
        };
        const verdict = await askOs({
          verb: "remove", name, scope: osScope, digest: aggregate,
          summary: `remove ${planned[0]!.plan.kind} ${name} in ${osScope}`,
          detail: [
            ...(planned.some((p) => p.plan.recovered) ? [RECOVERED_NOTE] : []),
            `targets: ${unionTargets.join(", ") || "none"}`,
            `destinations: ${unionDestinations.join(", ") || "none"}`,
            ...planned.flatMap((p) => [
              `scope ${p.scope}: plan digest ${p.plan.planDigest}`,
              `scope ${p.scope} targets: ${p.plan.targets.join(", ") || "none"}`,
              `scope ${p.scope} destinations: ${p.plan.destinations.join(", ") || "none"}`,
            ]),
          ],
        }, signal);
        if (!verdict.approved) {
          for (const p of planned) await journalRefusal(p.scope, name, p.plan.targets);
          const manual = refused(verdict, planned.map((p) => ["remove", name, "--confirm", ...(asked ? ["--target", asked.join(",")] : []), ...inRoot(p.scope)]));
          return {
            ok: false, exit: EXIT.needsHuman,
            data: { needsConfirmation: true, reason: "not-confirmed", approval: verdict.reason, ...manual.data, name, scope: osScope, preview, planDigest: aggregate },
            lines: [...planned.flatMap((p) => p.lines), ...manual.lines],
          };
        }
        // Re-plan every root after approval and require every digest to match before executing ANY.
        const fresh: { scope: Scope; decision: Decision }[] = [];
        for (const p of planned) {
          const decision = await safe(() => remove(adapters, surface, p.scope, { name, approved: false, force: false, planOnly: true, ...(asked ? { targets: asked } : {}) }));
          fresh.push({ scope: p.scope, decision });
        }
        const failedIndex = fresh.findIndex((f) => f.decision.code !== EXIT.clean || !f.decision.plan);
        if (failedIndex >= 0) {
          for (const p of planned) await journalRefusal(p.scope, name, p.plan.targets);
          const bad = fresh[failedIndex]!;
          return {
            ok: false, exit: bad.decision.code,
            data: { error: bad.decision.lines.join("; ") || `remove exited ${bad.decision.code}`, needsConfirmation: bad.decision.needsConfirmation === true, name, scope: bad.scope },
            lines: bad.decision.lines,
          };
        }
        const freshPlans = fresh.map((f, i) => ({ ...f.decision.plan!, scope: planned[i]!.scope }));
        const differs = freshPlans.some((plan, i) => plan.planDigest !== planned[i]!.plan.planDigest);
        if (differs) {
          for (const [i, p] of planned.entries()) await journalRefusal(p.scope, name, freshPlans[i]!.targets);
          const freshTargets = [...new Set(freshPlans.flatMap((p) => p.targets))];
          const freshDestinations = [...new Set(freshPlans.flatMap((p) => p.destinations))];
          const freshAggregate = planDigest({ verb: "remove", name, plans: freshPlans.map((p) => ({ scope: p.scope, planDigest: p.planDigest })) });
          return {
            ok: false, exit: EXIT.needsHuman,
            data: {
              needsConfirmation: true, reason: "not-confirmed", error: PLAN_CHANGED, name, scope: osScope,
              preview: { verb: "remove", name, scope: osScope, targets: freshTargets, destinations: freshDestinations, plans: freshPlans },
              planDigest: freshAggregate,
            },
            lines: [PLAN_CHANGED],
          };
        }
        const completed: Scope[] = [];
        for (let i = 0; i < planned.length; i++) {
          const scope = planned[i]!.scope;
          // Checked between roots: a cancel after one root was removed stops the rest, and says so.
          if (signal?.aborted) {
            const pending = planned.slice(i).map((p) => p.scope);
            const refusal = await journalCancelled(planned.slice(i), name);
            const line = cancelledLine(completed, pending);
            return { ok: false, exit: EXIT.needsHuman, data: { error: line, name, scope, completed, pending, ...(completed.length ? { partial: true } : { needsConfirmation: true, approval: "cancelled" }) }, lines: [...lines, ...refusal, line] };
          }
          const decision = await safe(() => remove(adapters, surface, scope, { name, approved: true, force: false, expectedPlanDigest: fresh[i]!.decision.plan!.planDigest, ...(asked ? { targets: asked } : {}) }));
          lines.push(...decision.lines);
          if (decision.code !== EXIT.clean) {
            return {
              ok: false, exit: decision.code,
              data: { error: lines.join("; ") || `remove exited ${decision.code}`, name, scope, completed, pending: planned.slice(i).map((p) => p.scope), ...(completed.length ? { partial: true } : {}) },
              lines,
            };
          }
          completed.push(scope);
        }
        return { ok: true, exit: EXIT.clean, data: { name, scopes: planned.map((p) => p.scope) }, lines };
      }
      case "hub_repair": {
        const name = String(args["name"] ?? "");
        const explicit = args["project"] === true;
        const scope: Scope = explicit ? "project" : "user";
        const { found, refusal } = await lookUp(name, told);
        // D-124 (F7): as in hub_remove, an unknown name mirrors the CLI exit 5 and sentence.
        if (refusal) return refusal;
        const named = found.find((f) => f.scope === scope);
        // An explicit scope with no entry refuses here: falling back to found[0] would repair the
        // other root the caller did not name. The default call keeps the fallback.
        if (!named && explicit) {
          const error = `hub_repair was asked for the ${scope} root, but ${name} is installed only in: ${found.map((f) => f.scope).join(", ")}`;
          return { ok: false, exit: EXIT.needsHuman, data: { error, name, scope, foundScopes: found.map((f) => f.scope) }, lines: [error] };
        }
        const target = named ?? found[0]!;
        // Plan only: a drift, manifest or casing refusal answers before any OS dialog is shown.
        const planDecision = await safe(() => repair(adapters, surface, target.scope, { name, approved: false, force: false, planOnly: true }));
        const plan = planDecision.plan && marked(planDecision.plan);
        if (planDecision.code !== EXIT.clean || !plan) {
          // D-134: the joined error is the refusal lines themselves, without the `repair exited N:` prefix.
          return { ok: false, exit: planDecision.code, data: { error: planDecision.lines.join("; ") || `repair exited ${planDecision.code}`, needsConfirmation: planDecision.needsConfirmation === true, name, scope: target.scope }, lines: planDecision.lines };
        }
        const verdict = await askOs(osRequestForPlan(plan, undefined, recordedSource(target.entry.ref), planDecision.server, true), signal);
        if (!verdict.approved) {
          await journalRefusal(target.scope, name, plan.targets);
          const manual = refused(verdict, [["repair", name, "--confirm", ...inRoot(target.scope)]]);
          return {
            ok: false, exit: EXIT.needsHuman,
            data: { needsConfirmation: true, reason: "not-confirmed", approval: verdict.reason, ...manual.data, name, scope: target.scope, preview: { ...plan }, planDigest: plan.planDigest },
            lines: [...planDecision.lines, ...manual.lines],
          };
        }
        const fresh = await safe(() => repair(adapters, surface, target.scope, { name, approved: false, force: false, planOnly: true }));
        if (fresh.code !== EXIT.clean || !fresh.plan) {
          await journalRefusal(target.scope, name, plan.targets);
          return { ok: false, exit: fresh.code, data: { error: fresh.lines.join("; ") || `repair exited ${fresh.code}`, needsConfirmation: fresh.needsConfirmation === true, name, scope: target.scope }, lines: fresh.lines };
        }
        if (fresh.plan.planDigest !== plan.planDigest) {
          await journalRefusal(target.scope, name, plan.targets);
          return {
            ok: false, exit: EXIT.needsHuman,
            data: { needsConfirmation: true, reason: "not-confirmed", error: PLAN_CHANGED, name, scope: target.scope, preview: { ...fresh.plan }, planDigest: fresh.plan.planDigest },
            lines: [PLAN_CHANGED],
          };
        }
        if (signal?.aborted) {
          await journalRefusal(target.scope, name, plan.targets);
          return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", name, scope: target.scope, preview: { ...plan }, planDigest: plan.planDigest }, lines: [CANCELLED_LINE] };
        }
        const decision = await safe(() => repair(adapters, surface, target.scope, { name, approved: true, force: false, expectedPlanDigest: plan.planDigest }));
        lines.push(...decision.lines);
        return decision.code === EXIT.clean
          ? { ok: true, exit: decision.code, data: { repaired: name, scope: target.scope }, lines }
          : { ok: false, exit: decision.code, data: { error: decision.lines.join("; ") || `repair exited ${decision.code}`, needsConfirmation: decision.needsConfirmation === true, name, scope: target.scope }, lines };
      }
      case "hub_update": {
        const name = String(args["name"] ?? "");
        const { found, refusal } = await lookUp(name, told);
        if (refusal) return refusal;
        const rawTargets = args["targets"];
        if (rawTargets !== undefined && (!Array.isArray(rawTargets) || rawTargets.some((t) => typeof t !== "string"))) {
          const error = "update targets must be an array of harness ids";
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        const requested = rawTargets as string[] | undefined;
        if (requested !== undefined) {
          if (!requested.length) {
            const error = "update needs at least one harness target";
            return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
          }
          for (const id of requested) {
            if (!id.trim()) {
              const error = "update targets must be non-empty harness ids";
              return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
            }
            if (requested.indexOf(id) !== requested.lastIndexOf(id)) {
              const error = `duplicate target: ${id}`;
              return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
            }
            if (!adapters.some((a) => a.id === id)) {
              const error = `unknown harness: ${id}`;
              return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
            }
          }
        }
        type Moving = { scope: Scope; unchanged: false; plan: Plan; update: UpdateOutcome; lines: string[]; server?: McpServer };
        type Still = { scope: Scope; unchanged: true; outcome: UpdateOutcome; lines: string[] };
        type PlannedUpdate = Moving | Still;
        const updateRequest = (scope: Scope): { name: string; targets?: readonly string[]; approved: boolean; force: boolean } =>
          ({ name, ...(requested !== undefined ? { targets: requested } : {}), approved: false, force: false });
        // Plan every physical root first; unchanged roots need no dialog, and any failure refuses before writes.
        const planned: PlannedUpdate[] = [];
        for (let i = 0; i < found.length; i++) {
          const scope = found[i]!.scope;
          const decision = await safe(() => planUpdate(adapters, surface, scope, updateRequest(scope)));
          if (decision.code !== EXIT.clean || !decision.update || (!decision.update.unchanged && !decision.plan)) {
            return {
              ok: false, exit: decision.code,
              data: { error: decision.lines.join("; ") || `update exited ${decision.code}`, name, scope, completed: [], pending: found.slice(i).map((f) => f.scope) },
              lines: decision.lines,
            };
          }
          if (decision.update.unchanged) planned.push({ scope, unchanged: true, outcome: decision.update, lines: decision.lines });
          else planned.push({ scope, unchanged: false, plan: marked(decision.plan!), update: decision.update, lines: decision.lines, server: decision.server });
        }
        const moving = planned.filter((p): p is Moving => !p.unchanged);
        const from = planned.map((p) => (p.unchanged ? p.outcome.from : p.update.from));
        const to = planned.map((p) => (p.unchanged ? p.outcome.to : p.update.to));
        // All-unchanged is a clean read-only no-op: no OS dialog and no writes.
        if (!moving.length) {
          return { ok: true, exit: EXIT.clean, data: { name, from, to, unchanged: true }, lines: planned.flatMap((p) => p.lines) };
        }
        const osScope: Scope | "all" = found.length > 1 ? "all" : moving[0]!.scope;
        const aggregate = planDigest({ verb: "update", name, plans: moving.map((m) => ({ scope: m.scope, planDigest: m.plan.planDigest })) });
        const preview = {
          verb: "update" as const, name, scope: osScope,
          destinations: [...new Set(planned.flatMap((p) => (p.unchanged ? [] : p.plan.destinations)))],
          targets: [...new Set(planned.flatMap((p) => (p.unchanged ? [] : p.plan.targets)))],
          from, to,
          plans: moving.map((m) => ({ ...m.plan, scope: m.scope })),
        };
        const roots = moving.map((m) => ({ m, detail: osRequestForPlan(m.plan, m.update, recordedSource(found.find((f) => f.scope === m.scope)!.entry.ref)).detail ?? [] }));
        // The names go once, last: a long list must not hide a line of either root.
        const isList = (line: string): boolean => /^(executable files|file names): /.test(line);
        // D-235: the dialog is cut at a fixed length, so nothing is printed twice. A line both roots share
        // is printed once; paths and digests the combined lines already carry are not repeated per root.
        const combined = [
          `targets: ${preview.targets.join(", ") || "none"}`,
          `destinations: ${preview.destinations.join(", ") || "none"}`,
          `from: ${from.join(", ") || "absent"}`,
          `to: ${to.join(", ") || "absent"}`,
        ];
        const own = roots.map(({ detail }) => detail.filter((line) => !isList(line) && !/^(destinations|from|to): /.test(line) && !combined.includes(line)));
        const common = (own[0] ?? []).filter((line) => !line.startsWith("files: ") && own.every((lines) => lines.includes(line)));
        const verdict = await askOs({
          verb: "update", name, scope: osScope, digest: aggregate,
          summary: `update ${moving[0]!.plan.kind} ${name} in ${osScope}`,
          launch: moving.flatMap((m) => (m.server ? [launchEntry(m.server, m.scope)] : [])),
          detail: [
            ...(moving.some((m) => m.plan.recovered) ? [RECOVERED_NOTE] : []),
            ...combined,
            ...common,
            ...roots.flatMap(({ m }, index) => [
              `scope ${m.scope}: plan digest ${m.plan.planDigest}`,
              ...own[index]!.filter((line) => !common.includes(line)).map((line) => `scope ${m.scope} ${line}`),
            ]),
            ...new Set(roots.flatMap((r) => r.detail.filter(isList))),
          ],
        }, signal);
        if (!verdict.approved) {
          for (const m of moving) await journalRefusal(m.scope, name, m.plan.targets);
          const manual = refused(verdict, moving.map((m) => {
            // Update adds no harness on the CLI, so that is one install from the recorded source, over
            // every recorded harness too: the refused call would have restored them.
            const entry = found.find((f) => f.scope === m.scope)!.entry;
            const added = (requested ?? []).filter((id) => !entry.targets.includes(id));
            return added.length
              ? ["install", entry.ref, "--name", name, "--target", [...entry.targets, ...added].join(","), "--confirm", ...inRoot(m.scope)]
              : ["update", name, "--confirm", ...inRoot(m.scope)];
          }));
          return {
            ok: false, exit: EXIT.needsHuman,
            data: { needsConfirmation: true, reason: "not-confirmed", approval: verdict.reason, ...manual.data, name, from, to, scope: osScope, preview, planDigest: aggregate },
            lines: [...planned.flatMap((p) => p.lines), ...manual.lines],
          };
        }
        // Re-plan every found root after approval, including ones reported unchanged, so a success
        // report and every returned digest describe fresh state. Any change blocks execution in all roots.
        const fresh: { scope: Scope; decision: Decision }[] = [];
        for (const p of planned) {
          const decision = await safe(() => planUpdate(adapters, surface, p.scope, updateRequest(p.scope)));
          fresh.push({ scope: p.scope, decision });
        }
        const failedIndex = fresh.findIndex((f) => f.decision.code !== EXIT.clean || !f.decision.update);
        if (failedIndex >= 0) {
          for (let i = 0; i < planned.length; i++) {
            const entry = planned[i]!;
            if (!entry.unchanged || i === failedIndex) await journalRefusal(entry.scope, name, (fresh[i]!.decision.plan ?? (entry.unchanged ? undefined : entry.plan))?.targets ?? []);
          }
          const bad = fresh[failedIndex]!;
          return {
            ok: false, exit: bad.decision.code,
            data: { error: bad.decision.lines.join("; ") || `update exited ${bad.decision.code}`, needsConfirmation: bad.decision.needsConfirmation === true, name, scope: bad.scope },
            lines: bad.decision.lines,
          };
        }
        const outcomes = fresh.map((f) => f.decision.update!);
        const stillUnchanged = planned.map((entry, i) => entry.unchanged && outcomes[i]!.unchanged);
        const sameApproved = planned.map((entry, i) => !entry.unchanged
          && !outcomes[i]!.unchanged
          && fresh[i]!.decision.plan?.planDigest === entry.plan.planDigest);
        if (planned.some((_, i) => !stillUnchanged[i] && !sameApproved[i])) {
          for (let i = 0; i < planned.length; i++) {
            const entry = planned[i]!;
            if (!stillUnchanged[i]) await journalRefusal(entry.scope, name, (fresh[i]!.decision.plan ?? (entry.unchanged ? undefined : entry.plan))?.targets ?? []);
          }
          const freshFrom = outcomes.map((u) => u.from);
          const freshTo = outcomes.map((u) => u.to);
          const freshPlans = fresh.flatMap((f, i) => !outcomes[i]!.unchanged && f.decision.plan ? [{ ...f.decision.plan, scope: f.scope }] : []);
          const freshTargets = [...new Set(freshPlans.flatMap((p) => p.targets))];
          const freshDestinations = [...new Set(freshPlans.flatMap((p) => p.destinations))];
          const freshAggregate = planDigest({ verb: "update", name, plans: freshPlans.map((p) => ({ scope: p.scope, planDigest: p.planDigest })) });
          return {
            ok: false, exit: EXIT.needsHuman,
            data: {
              needsConfirmation: true, reason: "not-confirmed", error: PLAN_CHANGED, name,
              from: freshFrom, to: freshTo, scope: osScope, planDigest: freshAggregate,
              preview: { verb: "update", name, scope: osScope, destinations: freshDestinations, targets: freshTargets, from: freshFrom, to: freshTo, plans: freshPlans },
            },
            lines: [PLAN_CHANGED],
          };
        }
        // An initially unchanged root stayed unchanged: it has no fresh plan digest and is not written.
        for (let i = 0; i < planned.length; i++) {
          if (!stillUnchanged[i]) continue;
          const check = verify(adapters, surface, readRoots(surface), planned[i]!.scope, name);
          if (check.code !== EXIT.clean) {
            await journalRefusal(planned[i]!.scope, name, found[i]!.entry.targets);
            return {
              ok: false, exit: check.code,
              data: { error: check.lines.join("; ") || `update exited ${check.code}`, name, scope: planned[i]!.scope, completed: [], pending: planned.map((p) => p.scope) },
              lines: check.lines,
            };
          }
        }
        const digestFor = new Map(fresh.map((f) => [f.scope, f.decision.plan?.planDigest]));
        const completed: { scope: Scope; from: string; to: string; unchanged: boolean }[] = [];
        const doneFrom: string[] = [];
        const doneTo: string[] = [];
        const flags: boolean[] = [];
        for (let i = 0; i < planned.length; i++) {
          const entry = planned[i]!;
          const scope = entry.scope;
          if (entry.unchanged) {
            const done = outcomes[i]!;
            lines.push(...fresh[i]!.decision.lines);
            completed.push({ scope, from: done.from, to: done.to, unchanged: true });
            doneFrom.push(done.from); doneTo.push(done.to); flags.push(true);
            continue;
          }
          // Checked between roots, as in hub_remove: an unchanged root above was not written.
          if (signal?.aborted) {
            const changed = completed.filter((c) => !c.unchanged).map((c) => c.scope);
            const pending = planned.slice(i).map((p) => p.scope);
            const refusal = await journalCancelled(planned.slice(i).filter((p) => !p.unchanged), name);
            const line = cancelledLine(changed, pending);
            return { ok: false, exit: EXIT.needsHuman, data: { error: line, name, scope, completed, pending, ...(changed.length ? { partial: true } : { needsConfirmation: true, approval: "cancelled" }) }, lines: [...lines, ...refusal, line] };
          }
          const decision = await safe(() => updateArtifact(adapters, surface, scope, { name, ...(requested !== undefined ? { targets: requested } : {}), approved: true, force: false, expectedPlanDigest: digestFor.get(scope)! }));
          lines.push(...decision.lines);
          if (decision.code !== EXIT.clean || !decision.update) {
            return {
              ok: false, exit: decision.code,
              data: {
                error: lines.join("; ") || `update exited ${decision.code}`, name, scope, completed,
                pending: planned.slice(i).map((p) => p.scope), ...(completed.length ? { partial: true } : {}),
              },
              lines,
            };
          }
          const done = decision.update;
          completed.push({ scope, from: done.from, to: done.to, unchanged: done.unchanged });
          doneFrom.push(done.from); doneTo.push(done.to); flags.push(done.unchanged);
        }
        return { ok: true, exit: EXIT.clean, data: { name, from: doneFrom, to: doneTo, unchanged: flags.every(Boolean) }, lines };
      }
      case "hub_verify": {
        // A3.1: the same use case the CLI answers from, so the tool and the verb cannot disagree.
        let answer: { code: number; lines: string[] };
        try {
          answer = verify(adapters, surface, readRoots(surface), "all");
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          return { ok: false, exit: EXIT.needsHuman, data: { error: why }, lines: [why] };
        }
        const out = answer.lines;
        return { ok: answer.code === EXIT.clean, exit: answer.code, data: answer.code === EXIT.clean ? {} : { error: out.join("; ") || `verify exited ${answer.code}` }, lines: out };
      }
      case "hub_list": {
        // A3.1: one use case for both surfaces, so the two cannot disagree about what is installed.
        // `data` is the row array; the `{ rows }` envelope is `list --json`'s own.
        const which = (args.scope as Scope | "all" | undefined) ?? "all";
        // D-124 (F5): the CLI refuses a scope it does not know rather than reading it as "all"; mirror it.
        if (which !== "user" && which !== "project" && which !== "all") {
          const error = "unknown scope: " + String(args.scope) + "; the scopes are user, project and all";
          return { ok: false, exit: EXIT.needsHuman, data: { error }, lines: [error] };
        }
        let answer: { code: number; lines: string[]; data: MatrixRow[] };
        try {
          answer = list(adapters, surface, readRoots(surface), which);
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          return { ok: false, exit: EXIT.needsHuman, data: { error: why }, lines: [why] };
        }
        return { ok: true, exit: answer.code, data: answer.data, lines: answer.lines };
      }
      case "hub_doctor": {
        // A3.1: the findings come from the same use case `doctor` answers from, so the tool and the
        // verb cannot disagree — and a damaged record is a sentence here, not a CLI exit code.
        let answer: { code: number; lines: string[] };
        try {
          answer = diagnose(adapters, surface, readRoots(surface), "all");
        } catch (error) {
          const why = error instanceof Error ? error.message : String(error);
          return { ok: false, exit: EXIT.needsHuman, data: { error: why }, lines: [why] };
        }
        // D-125 (F1): ok mirrors hub_verify - true only on a clean diagnosis.
        return { ok: answer.code === EXIT.clean, exit: answer.code, data: answer.code === EXIT.clean ? {} : { error: answer.lines.join("; ") || `doctor exited ${answer.code}` }, lines: answer.lines };
      }
      default: return { ok: false, exit: EXIT.needsHuman, data: { error: `unknown tool ${name}` }, lines: [`unknown tool ${name}`] };
    }
  }

  /**
   * One place where a thrown filesystem error becomes a tool result. Before this, a missing source
   * or a blocked directory reached the client as a protocol error it could not read as data
   * (finding 11).
   */
  async function call(name: ToolName, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<ToolResult> {
    // D-227: a call that recovered says so in whatever it answers, refusals and errors included.
    const told: Told = { recovered: false, unchecked: [] };
    const disclose = (result: ToolResult): ToolResult => {
      const notes = [
        ...(told.recovered && !result.lines.includes(RECOVERED_NOTE) ? [RECOVERED_NOTE] : []),
        ...told.unchecked.map((u) => `note: could not check the ${u.scope} root for an interrupted write: ${u.error}`),
      ];
      return notes.length ? { ...result, lines: [...notes, ...result.lines] } : result;
    };
    try {
      return disclose(await run(name, args, told, signal));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      const errorText = code ? `${code}: ${(error as Error).message}` : error instanceof Error ? error.message : String(error);
      return disclose({ ok: false, exit: EXIT.needsHuman, data: { error: errorText }, lines: [errorText] });
    }
  }
  return { tools: TOOLS, call };
}
