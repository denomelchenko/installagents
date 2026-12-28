import { describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../../core/src/exit.js";
import { unlockWriterLock } from "../../core/src/lock.js";
import { readTrustedState } from "../../core/src/state.js";
import type { OsApprovalRequest } from "../../core/src/approval.js";
import { installServer, RECOVERED_NOTE } from "../../core/src/usecases.js";
import { createHubTools } from "../src/tools.js";

// D-227: kill the MCP server before each file operation that follows the approval, unlock, call once.
const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const childSource = [
  'import { registerHooks, syncBuiltinESMExports } from "node:module";',
  'import { existsSync } from "node:fs";',
  'import { fileURLToPath, pathToFileURL } from "node:url";',
  'import { dirname, resolve } from "node:path";',
  'registerHooks({ resolve(spec, ctx, next) { if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".js") && ctx.parentURL && ctx.parentURL.startsWith("file:")) { const candidate = resolve(dirname(fileURLToPath(ctx.parentURL)), spec.slice(0, -3) + ".ts"); if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true }; } return next(spec, ctx); } });',
  'const p = JSON.parse(process.env.IA_CHILD);',
  'const fs = (await import("node:fs")).default;',
  'let armed = false; let seen = 0;',
  'for (const op of ["renameSync", "writeFileSync", "mkdirSync", "linkSync", "unlinkSync", "rmSync", "rmdirSync"]) {',
  '  const original = fs[op];',
  '  fs[op] = (...args) => { if (armed && ++seen === p.killAt) process.kill(process.pid, "SIGKILL"); return original(...args); };',
  '}',
  'syncBuiltinESMExports();',
  'const { createHubTools } = await import(pathToFileURL(p.repo + "/packages/mcp/src/tools.ts").href);',
  'const hub = createHubTools({ home: p.home, projectRoot: p.projectRoot, approveOs: async () => { armed = true; return { approved: true }; } });',
  'const answer = await hub.call(p.verb, p.verb === "hub_install" ? { path: p.source, target: "claude-code", project: p.project } : { name: "srv" });',
  'if (!answer.ok) { console.error(answer.lines.join("\\n")); process.exit(2); }',
].join("\n");

const runChild = (payload: Record<string, unknown>) => new Promise<{ code: number | null; signal: string | null; stderr: string }>((done, reject) => {
  const child = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", childSource], {
    env: { ...process.env, IA_CHILD: JSON.stringify({ repo, ...payload }) }, stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  child.on("error", reject);
  child.on("close", (code, signal) => done({ code, signal, stderr }));
});

type Scope = "user" | "project";
const OTHER = { keep: 1, mcpServers: { mine: { command: "x" } } };

/** A home, a project, a server source, a config with somebody else's entry, and the server installed unless told not to. */
async function world(scope: Scope, install: boolean) {
  const root = mkdtempSync(join(tmpdir(), "rec-"));
  const home = join(root, "home"), projectRoot = join(root, "project"), source = join(root, "srv");
  for (const dir of [home, projectRoot, source]) mkdirSync(dir);
  const manifest = (arg: string) => writeFileSync(join(source, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: source }, server: { command: "node", args: [arg] } }));
  manifest("one");
  const base = scope === "user" ? home : projectRoot;
  const config = join(base, scope === "user" ? ".claude.json" : ".mcp.json");
  writeFileSync(config, JSON.stringify(OTHER));
  const surface = { home, projectRoot };
  if (install) {
    const answer = await installServer(adapters, surface, scope, { name: "srv", dir: source, server: { command: "node", args: ["one"] }, targets: ["claude-code"], approved: true, force: false });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
  }
  return { surface, base, config, source, manifest };
}

async function killAt(verb: "hub_install" | "hub_remove" | "hub_update", scope: Scope, first: "hub_remove" | "hub_repair", point: number) {
  const w = await world(scope, verb !== "hub_install");
  if (verb === "hub_update") w.manifest("two");
  const child = await runChild({ verb, ...w.surface, source: w.source, project: scope === "project", killAt: point });
  if (child.signal === null) {
    expect(child.code, child.stderr).toBe(0);   // past the last file operation: the sweep is over
    return { done: true, pending: false };
  }
  const lockFile = join(w.base, ".installagents", "lock.json");
  if (existsSync(lockFile + ".writer")) unlockWriterLock(lockFile, { scope });
  const pending = readTrustedState(w.surface, scope).state.pending !== undefined;
  const requests: OsApprovalRequest[] = [];
  const hub = createHubTools({ ...w.surface, approveOs: async (request) => { requests.push(request); return { approved: true }; } });
  const at = `${verb} ${scope} killed at ${point}, then ${first}`;
  const answer = await hub.call(first, { name: "srv", ...(first === "hub_repair" && scope === "project" ? { project: true } : {}) });
  // A recovery is never silent: the dialog, or the answer when no dialog opens, says it ran.
  if (pending) expect([...(requests[0]?.detail ?? []), ...answer.lines], `${at}: ${answer.lines.join(" | ")}`).toContain(RECOVERED_NOTE);
  if (first === "hub_repair") expect(answer.ok, `${at}: ${answer.lines.join(" | ")}`).toBe(true);
  const removed = first === "hub_remove" ? answer : await hub.call("hub_remove", { name: "srv" });
  const why = `${at}: ${removed.lines.join(" | ")}`;
  expect(readTrustedState(w.surface, scope).state.pending, why).toBeUndefined();
  // A rolled-back first install never created the lock file.
  expect(existsSync(lockFile) ? (JSON.parse(readFileSync(lockFile, "utf8")) as { entries: unknown[] }).entries : [], why).toEqual([]);
  expect(JSON.parse(readFileSync(w.config, "utf8")), why).toEqual(OTHER);
  expect(readdirSync(w.base).filter((n) => n.includes(".installagents-tx-")), why).toEqual([]);
  return { done: false, pending };
}

describe("a killed MCP write (D-227)", () => {
  it.each([
    ["hub_remove", "user", "hub_remove"],
    ["hub_remove", "project", "hub_remove"],
    ["hub_update", "user", "hub_remove"],
    ["hub_update", "project", "hub_remove"],
    ["hub_update", "project", "hub_repair"],
    ["hub_install", "user", "hub_remove"],
    ["hub_install", "project", "hub_remove"],
  ] as const)("%s in %s scope, killed at every file operation: one %s call settles it", async (verb, scope, first) => {
    let pending = 0;
    for (let from = 1; ; from += 4) {
      expect(from, "the sweep did not end").toBeLessThan(200);
      const batch = await Promise.all(Array.from({ length: 4 }, (_, i) => killAt(verb, scope, first, from + i)));
      pending += batch.filter((r) => r.pending).length;
      if (batch.some((r) => r.done)) break;
    }
    expect(pending, "no kill point left a pending record, so the sweep tested nothing").toBeGreaterThan(0);
  }, 180_000);
});
