import { existsSync } from "node:fs";
import { join } from "node:path";
import { buildMatrix, type MatrixRow } from "../../core/src/matrix.js";
import { readLock, type LockEntry } from "../../core/src/lock.js";
import { readMeta } from "../../core/src/store.js";
import { axesFor, type Metadata } from "../../core/src/manifest.js";
import { readState } from "../../core/src/state.js";
import type { Scope } from "../../core/src/adapter.js";
import { adapters, adapterById } from "../../adapters/src/registry.js";
import { EXIT, runCli } from "../../cli/src/index.js";

export type ToolName =
  | "hub_search" | "hub_inspect" | "hub_install" | "hub_remove"
  | "hub_update" | "hub_verify" | "hub_list" | "hub_doctor";

export interface ToolSpec { name: ToolName; description: string; input: Record<string, string> }
export interface ToolResult { ok: boolean; exit: number; data: unknown; lines: string[] }
export interface HubDeps { home: string; projectRoot: string }

/** Four independent axes; never collapsed into one badge (spec §3, design/r-trust.md). */
export interface TrustAxes {
  format: { ok: boolean; evidence: string };
  provenance: { ok: boolean; evidence: string };
  scanned: { ok: boolean; evidence: string };
  signed: { ok: boolean; evidence: string };
}

export const TOOLS: ToolSpec[] = [
  { name: "hub_search", description: "Call this when the user asks for a capability you do not have yet: it searches the local hub catalog for a skill or MCP server that covers the ask.", input: { query: "string" } },
  { name: "hub_inspect", description: "Call this before installing anything: it returns an artifact's manifest and its four trust axes with evidence, so you can decide whether it is safe to use.", input: { name: "string" } },
  { name: "hub_install", description: "Call this when you have decided an artifact is needed for the task: it installs it into the harness's own skill directory and records a lock entry.", input: { path: "string", target: "string" } },
  { name: "hub_remove", description: "Call this to undo an install you made; it refuses to touch artifacts the hub did not record.", input: { name: "string" } },
  { name: "hub_update", description: "Call this when the source of an installed artifact has changed and the user wants the newer bytes.", input: { name: "string" } },
  { name: "hub_verify", description: "Call this to check that installed bytes still match the lock: it reports drift and missing files.", input: {} },
  { name: "hub_list", description: "Call this to see what is installed, in which harness, and whether it is a copy, a symlink, missing or drifted.", input: {} },
  { name: "hub_doctor", description: "Call this when verify reported drift or missing files: it lists repairs to apply.", input: {} },
];

export function createHubTools(deps: HubDeps) {
  const stateDir = (scope: Scope): string => join(scope === "user" ? deps.home : deps.projectRoot, ".installagents");
  const scopes = (scope: Scope | "all"): readonly Scope[] => (scope === "all" ? ["user", "project"] : [scope]);
  // Both roots are read, default and explicit scope alike: a project install is installed, and a
  // matrix built from the home lock alone hid it from every tool (finding 6).
  const rows = (scope: Scope | "all" = "all"): MatrixRow[] =>
    buildMatrix(adapters, {
      home: deps.home,
      projectRoot: deps.projectRoot,
      locks: { user: readLock(join(stateDir("user"), "lock.json")), project: readLock(join(stateDir("project"), "lock.json")) },
      states: { user: readState(join(stateDir("user"), "state.json")), project: readState(join(stateDir("project"), "state.json")) },
    }).filter((r) => scope === "all" || r.scope === scope);
  const entries = (scope: Scope | "all" = "all"): LockEntry[] => scopes(scope).flatMap((s) => readLock(join(stateDir(s), "lock.json"))?.entries ?? []);
  // Keyed by the content digest, so either root answers: an entry no longer carries its store.
  const metaFor = (digest: string): Metadata | null => {
    for (const which of scopes("all")) {
      const meta = readMeta(join(stateDir(which), "store"), digest);
      if (meta) return meta;
    }
    return null;
  };
  const trustFor = (entry: LockEntry): TrustAxes => axesFor(metaFor(entry.digest), entry, `${entry.ref}${entry.commit ? ` (${entry.commit.slice(0, 12)})` : ""}`);

  async function call(name: ToolName, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const lines: string[] = [];
    const out = (l: string): void => void lines.push(l);
    const cli = async (argv: string[]): Promise<number> => runCli(argv, { home: deps.home, projectRoot: deps.projectRoot, out });
    switch (name) {
      case "hub_search": {
        const q = String(args["query"] ?? "").toLowerCase();
        const found = entries().filter((e) => e.name.toLowerCase().includes(q)).map((e) => ({ name: e.name, kind: e.kind, digest: e.digest, installedFor: e.targets }));
        return { ok: true, exit: EXIT.clean, data: found, lines };
      }
      case "hub_inspect": {
        const entry = entries().find((e) => e.name === args["name"]);
        return entry
          ? { ok: true, exit: EXIT.clean, data: { entry, trust: trustFor(entry), rows: rows().filter((r) => r.name === entry.name) }, lines }
          : { ok: false, exit: EXIT.missing, data: { error: `no such artifact: ${String(args["name"])}` }, lines };
      }
      case "hub_install": {
        const dir = String(args["path"] ?? "");
        if (!existsSync(dir)) return { ok: false, exit: EXIT.needsHuman, data: { error: "path does not exist" }, lines };
        const targets = String(args["target"] ?? "codex");
        const exit = await cli(["install", dir, "--target", targets]);
        return exit === EXIT.clean
          ? { ok: true, exit, data: { installed: dir, targets }, lines }
          : { ok: false, exit, data: { error: `install exited ${exit}` }, lines };
      }
      case "hub_remove": { const exit = await cli(["remove", String(args["name"] ?? "")]); return { ok: exit === EXIT.clean, exit, data: {}, lines }; }
      case "hub_update": {
        const name = String(args["name"] ?? "");
        // A name can live in both locks now; reinstall into each root that holds it, so an update
        // never writes a project artifact into the caller's home.
        const found = scopes("all").flatMap((s) => entries(s).filter((e) => e.name === name).map((entry) => ({ scope: s, entry })));
        if (!found.length) return { ok: false, exit: EXIT.missing, data: { error: "not installed" }, lines };
        for (const { scope, entry } of found) {
          const exit = await cli(["install", entry.ref, "--target", entry.targets.join(","), ...(scope === "project" ? ["--project"] : [])]);
          if (exit !== EXIT.clean) return { ok: false, exit, data: { error: `update exited ${exit}` }, lines };
        }
        return { ok: true, exit: EXIT.clean, data: { updated: name }, lines };
      }
      case "hub_verify": { const exit = await cli(["verify"]); return { ok: exit === EXIT.clean, exit, data: {}, lines }; }
      case "hub_list": { const data = rows(); return { ok: true, exit: EXIT.clean, data, lines }; }
      case "hub_doctor": { const exit = await cli(["doctor"]); return { ok: exit === EXIT.clean, exit, data: {}, lines }; }
      default: return { ok: false, exit: EXIT.needsHuman, data: { error: `unknown tool ${name}` }, lines };
    }
  }
  void adapterById;
  return { tools: TOOLS, call };
}
