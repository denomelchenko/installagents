import { existsSync } from "node:fs";
import { basename, join } from "node:path";
import { buildMatrix, type MatrixRow } from "../../core/src/matrix.js";
import { mergeEntries, readLock, type LockEntry } from "../../core/src/lock.js";
import { readMeta } from "../../core/src/store.js";
import { axesFor, type Metadata } from "../../core/src/manifest.js";
import { readState } from "../../core/src/state.js";
import { canonical, readGrant, resolveGrantRecord, type Grant } from "../../core/src/grant.js";
import type { Scope } from "../../core/src/adapter.js";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../../app/src/result.js";
import { createContext } from "../../app/src/context.js";
import { installUseCase, updateUseCase } from "../../app/src/install.js";
import { removeUseCase } from "../../app/src/remove.js";
import { doctorUseCase, verifyUseCase } from "../../app/src/read.js";

export type ToolName =
  | "hub_search" | "hub_inspect" | "hub_install" | "hub_remove"
  | "hub_update" | "hub_verify" | "hub_list" | "hub_doctor";

export interface ToolSpec { name: ToolName; description: string }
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
  { name: "hub_search", description: "Call this when the user asks for a capability you do not have yet: it searches the local hub catalog for a skill or MCP server that covers the ask." },
  { name: "hub_inspect", description: "Call this before installing anything: it returns an artifact's manifest and its four trust axes with evidence, so you can decide whether it is safe to use." },
  { name: "hub_install", description: "Call this when you have decided an artifact is needed for the task: it installs it into the harness's own skill directory and records a lock entry. It writes the user root unless `project` is true, which writes the project root." },
  { name: "hub_remove", description: "Call this to undo an install you made; it refuses to touch artifacts the hub did not record." },
  { name: "hub_update", description: "Call this when the source of an installed artifact has changed and the user wants the newer bytes." },
  { name: "hub_verify", description: "Call this to check that installed bytes still match the lock: it reports drift and missing files." },
  { name: "hub_list", description: "Call this to see what is installed, in which harness, and whether it is a copy, a symlink, missing or drifted." },
  { name: "hub_doctor", description: "Call this when verify reported drift or missing files: it lists repairs to apply." },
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
  const entries = (scope: Scope | "all" = "all"): LockEntry[] =>
    mergeEntries({ user: readLock(join(stateDir("user"), "lock.json")), project: readLock(join(stateDir("project"), "lock.json")) }, scope);
  // Keyed by the content digest, so either root answers: an entry no longer carries its store.
  const metaFor = (digest: string): Metadata | null => {
    for (const which of scopes("all")) {
      const meta = readMeta(join(stateDir(which), "store"), digest);
      if (meta) return meta;
    }
    return null;
  };
  const trustFor = (entry: LockEntry): TrustAxes => axesFor(metaFor(entry.digest), entry, `${entry.ref}${entry.commit ? ` (${entry.commit.slice(0, 12)})` : ""}`);
  /**
   * The grant that authorises a write. The user scope reads its grant file; the project scope
   * resolves the record the person issued into the user root, bound to this project's canonical
   * path and to its source fingerprints (0.1, D1 variant B). A grant file inside the project is
   * never read; a damaged record throws, and `call` turns the throw into a sentence.
   */
  const grantsDir = (): string => join(stateDir("user"), "grants");
  const projectRecord = () => resolveGrantRecord(grantsDir(), canonical(deps.projectRoot));
  const grantAt = (scope: Scope = "user"): Grant | null =>
    scope === "user" ? readGrant(join(stateDir("user"), "grant.json")) : projectRecord()?.active.grant ?? null;
  /**
   * The sentence a project write owes the caller when the project carries a legacy grant file
   * and no record governs it: migration is a terminal act, so the tool names the act instead of
   * silently refusing (0.1).
   */
  const legacyHint = (scope: Scope): string | undefined =>
    scope === "project" && grantAt("project") === null && existsSync(join(stateDir("project"), "grant.json"))
      ? "this project carries a grant file that is never read; run installagents once in a terminal in this project to migrate it into the user root"
      : undefined;
  /**
   * A fresh use-case context for one call (1.2): the writes this server makes run through the
   * app layer's use cases, the same code the CLI delegates to, and the door is asked inside
   * them — never here. The context's lines are the call's lines; its `out` sink is empty
   * because the lines travel back in the tool result, not to a terminal.
   */
  const makeContext = () => createContext({ home: deps.home, projectRoot: deps.projectRoot, out: () => undefined });

  async function run(name: ToolName, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const lines: string[] = [];
    // D-33: refusal is the floor and a grant is the only authority. The caller is the agent, so an
    // argument it sends cannot be the confirmation; a person confirms at the CLI, or grants here.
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
        const ids = targets.split(",").map((s) => s.trim()).filter(Boolean);
        const name = basename(dir);
        // The same rule the CLI applies: a writing verb touches one root, and the caller says which.
        const scope: Scope = args["project"] === true ? "project" : "user";
        // D-20: one name lives in one root. A second entry with the same name is deleted by the same
        // `hub_remove` call as the first, so an install into the other root is refused and named.
        // A directory that is both roots shares one lock, so there the reinstall is the same root.
        const elsewhere = scopes("all").find(
          (s) => s !== scope && stateDir(s) !== stateDir(scope) && entries(s).some((e) => e.name === name),
        );
        if (elsewhere) {
          return {
            ok: false,
            exit: EXIT.needsHuman,
            data: { error: `already installed in the ${elsewhere} root: install it under a different name, or hub_remove it first`, name, installedIn: elsewhere },
            lines,
          };
        }
        // The use case asks the door itself and returns the preview in its data (1.2, 1.3): a
        // refusal here is rendered from that data, and its destinations are the ones the CLI
        // would print for the same fixture, because they are computed by the same code.
        const result = await installUseCase(makeContext(), { dir, targets: ids, scope, confirmed: false });
        if (result.data.refusal) {
          const hint = legacyHint(scope);
          return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, ...(hint ? { hint } : {}), preview: { path: dir, target: targets, destinations: result.data.refusal.destinations } }, lines };
        }
        lines.push(...result.lines);
        return result.exit === EXIT.clean
          ? { ok: true, exit: result.exit, data: { installed: dir, targets, scope }, lines }
          : { ok: false, exit: result.exit, data: { error: `install exited ${result.exit}` }, lines };
      }
      case "hub_remove": {
        const name = String(args["name"] ?? "");
        // A name can live in either lock — `hub_update` already searches both — so a remove that
        // read only the user root answered "not ours" about an entry `hub_list` had just shown.
        const found = scopes("all").flatMap((s) => entries(s).filter((e) => e.name === name).map((entry) => ({ scope: s, entry })));
        if (!found.length) return { ok: false, exit: EXIT.missing, data: { error: "not installed", name }, lines };
        // The first scope's refusal is the call's answer, rendered from the use case's data;
        // a later scope's failure is an error, as it was when the CLI answered it. A malformed
        // lock reaches the caller as a sentence in `lines`, through the use case's own refusal.
        for (const [index, { scope }] of found.entries()) {
          const result = await removeUseCase(makeContext(), { name, scope, confirmed: false });
          if (result.data.refusal && index === 0) {
            const hint = legacyHint(scope);
            return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: result.data.refusal.reason, ...(hint ? { hint } : {}), preview: { name, destinations: result.data.refusal.destinations } }, lines };
          }
          lines.push(...result.lines);
          if (result.exit !== EXIT.clean) return { ok: false, exit: result.exit, data: { error: `remove exited ${result.exit}`, name, scope }, lines };
        }
        return { ok: true, exit: EXIT.clean, data: { name, scopes: found.map((f) => f.scope) }, lines };
      }
      case "hub_update": {
        const name = String(args["name"] ?? "");
        // The use case reads the new digest from the entry's ref, asks each scope's door once
        // with the verb update and the source, and writes on those answers (1.2).
        const result = await updateUseCase(makeContext(), { name });
        if (result.exit === EXIT.missing) return { ok: false, exit: EXIT.missing, data: { error: "not installed" }, lines };
        if (result.data.refusal) {
          const hint = legacyHint(result.data.refusalScope ?? "user");
          return { ok: false, exit: EXIT.needsHuman, data: { needsConfirmation: true, reason: result.data.refusal.reason, ...(hint ? { hint } : {}), preview: { name, from: result.data.from, to: result.data.to } }, lines };
        }
        lines.push(...result.lines);
        if (result.exit !== EXIT.clean) return { ok: false, exit: result.exit, data: { error: `update exited ${result.exit}` }, lines };
        return { ok: true, exit: EXIT.clean, data: { name, from: result.data.from, to: result.data.to, unchanged: result.data.unchanged }, lines };
      }
      case "hub_verify": { const result = verifyUseCase(makeContext(), { scope: "all" }); lines.push(...result.lines); return { ok: result.exit === EXIT.clean, exit: result.exit, data: result.exit === EXIT.clean ? {} : { error: lines.join("; ") || `verify exited ${result.exit}` }, lines }; }
      case "hub_list": { const data = rows(); return { ok: true, exit: EXIT.clean, data, lines }; }
      case "hub_doctor": { const result = doctorUseCase(makeContext(), { scope: "all" }); lines.push(...result.lines); return { ok: result.exit === EXIT.clean, exit: result.exit, data: result.exit === EXIT.clean ? {} : { error: lines.join("; ") || `doctor exited ${result.exit}` }, lines }; }
      default: return { ok: false, exit: EXIT.needsHuman, data: { error: `unknown tool ${name}` }, lines };
    }
  }

  /**
   * One place where a thrown filesystem error becomes a tool result. Before this, a missing source
   * or a blocked directory reached the client as a protocol error it could not read as data
   * (finding 11).
   */
  async function call(name: ToolName, args: Record<string, unknown> = {}): Promise<ToolResult> {
    try {
      return await run(name, args);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      return { ok: false, exit: EXIT.needsHuman, data: { error: code ? `${code}: ${(error as Error).message}` : String(error) }, lines: [] };
    }
  }
  return { tools: TOOLS, call };
}
