import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { adapters } from "../../adapters/src/registry.js";
import { runCli } from "../../cli/src/index.js";
import { EXIT } from "../../core/src/exit.js";
import { unlockWriterLock, withWriterLock } from "../../core/src/lock.js";
import { readTrustedState } from "../../core/src/state.js";
import { recordedSource, type OsApprovalRequest } from "../../core/src/approval.js";
import { installArtifact, installServer, recoverBeforeRead, recoverPendingUnderLock, RECOVERED_NOTE } from "../../core/src/usecases.js";
import { createHubTools } from "../src/tools.js";

// D-227: kill the MCP server during a write, unlock, call once.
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
  // With `until`, the child dies before the first file operation at which the disk shows that state.
  'const reached = () => {',
  '  const dir = resolve(p.until.scope === "user" ? p.home : p.projectRoot, ".installagents");',
  '  const read = (file) => { try { return JSON.parse(fs.readFileSync(resolve(dir, file), "utf8")); } catch { return undefined; } };',
  '  const pending = read("state.json")?.pending;',
  '  const locked = !!read("lock.json")?.entries.some((e) => e.name === "srv");',
  '  return !!pending && (pending.committedAt !== undefined) === p.until.committed && locked === p.until.locked;',
  '};',
  'for (const op of ["renameSync", "writeFileSync", "mkdirSync", "linkSync", "unlinkSync", "rmSync", "rmdirSync"]) {',
  '  const original = fs[op];',
  '  fs[op] = (...args) => { if (armed && (p.until ? reached() : ++seen === p.killAt)) process.kill(process.pid, "SIGKILL"); return original(...args); };',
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

const roots: string[] = [];
afterAll(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }); });

/** A home, a project, a server source, a config with somebody else's entry, and the server installed unless told not to. */
async function world(scope: Scope, install: boolean) {
  const root = mkdtempSync(join(tmpdir(), "rec-"));
  roots.push(root);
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

type World = Awaited<ReturnType<typeof world>>;
type Kind = "server" | "skill";
type Until = { scope: Scope; committed: boolean; locked: boolean };
const SCOPES = ["user", "project"] as const;
const baseOf = (w: World, scope: Scope) => (scope === "user" ? w.surface.home : w.surface.projectRoot);
const lockOf = (w: World, scope: Scope) => join(baseOf(w, scope), ".installagents", "lock.json");
const namesIn = (w: World, scope: Scope): string[] =>
  existsSync(lockOf(w, scope)) ? (JSON.parse(readFileSync(lockOf(w, scope), "utf8")) as { entries: { name: string }[] }).entries.map((e) => e.name) : [];
const pendingIn = (w: World, scope: Scope) => readTrustedState(w.surface, scope).state.pending;

/** A world whose source is a skill when asked: `srv` is the name either way. */
async function kindWorld(kind: Kind): Promise<World> {
  const w = await world("user", false);
  if (kind === "skill") {
    rmSync(join(w.source, "manifest.json"));
    writeFileSync(join(w.source, "SKILL.md"), "# srv");
  }
  return w;
}

async function put(w: World, scope: Scope, kind: Kind, name = "srv", dir = w.source) {
  const request = { name, dir, targets: ["claude-code"], approved: true, force: false };
  const answer = kind === "skill"
    ? await installArtifact(adapters, w.surface, scope, request)
    : await installServer(adapters, w.surface, scope, { ...request, server: { command: "node", args: ["one"] } });
  expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
}

/** Kill `verb` at the state `until` names, then clear the dead writer's lock. */
async function crash(w: World, verb: "hub_install" | "hub_remove", project: boolean, until: Until) {
  const child = await runChild({ verb, ...w.surface, source: w.source, project, until });
  expect(child.signal, child.stderr).toBe("SIGKILL");
  unlockWriterLock(lockOf(w, until.scope), { scope: until.scope });
  expect(pendingIn(w, until.scope), "the kill left no pending record").toBeDefined();
}

async function call(w: World, verb: "hub_install" | "hub_remove" | "hub_repair" | "hub_update", args: Record<string, unknown> = {}, approve = true) {
  const requests: OsApprovalRequest[] = [];
  const hub = createHubTools({ ...w.surface, approveOs: async (request) => { requests.push(request); return approve ? { approved: true } : { approved: false, reason: "cancelled" }; } });
  const answer = await hub.call(verb, { name: "srv", ...args });
  return { ...answer, requests, why: answer.lines.join(" | ") };
}

/** A user install of `srv` that committed and never reached the lock: only a recovery names it. */
async function unlocked(kind: Kind = "server") {
  const w = await kindWorld(kind);
  await crash(w, "hub_install", false, { scope: "user", committed: true, locked: false });
  return w;
}

describe("recovery before a write verb (D-227 follow-up)", () => {
  it("says nothing was recovered when another writer finished it during the lock wait", async () => {
    const w = await unlocked();
    let waiting!: Promise<boolean>;
    const first = await withWriterLock(lockOf(w, "user"), async () => {
      waiting = recoverBeforeRead(adapters, w.surface, "user");   // reads the pending record, then waits
      return recoverPendingUnderLock(adapters, w.surface, "user");
    });
    expect(first).toBe(true);
    expect(await waiting).toBe(false);
  }, 60_000);

  it.each([
    ["hub_repair", "server", { project: true }],
    ["hub_update", "skill", {}],
    ["hub_remove", "skill", {}],
  ] as const)("%s finishes the other root's killed install of the same %s", async (verb, kind, args) => {
    const w = await kindWorld(kind);
    await crash(w, "hub_install", true, { scope: "project", committed: true, locked: false });
    await put(w, "user", kind);
    const answer = await call(w, verb, args);
    expect(answer.ok, answer.why).toBe(true);
    expect(answer.lines, answer.why).toContain(RECOVERED_NOTE);
    expect(pendingIn(w, "project")).toBeUndefined();
    for (const scope of SCOPES) expect(namesIn(w, scope), answer.why).toEqual(verb === "hub_remove" ? [] : ["srv"]);
  }, 60_000);

  it("removes both roots when the killed removal left the first lock stale", async () => {
    const w = await kindWorld("server");
    await put(w, "user", "server");
    await put(w, "project", "server");
    await crash(w, "hub_remove", false, { scope: "user", committed: true, locked: true });
    const answer = await call(w, "hub_remove");
    expect(answer.ok, answer.why).toBe(true);
    expect(answer.lines, answer.why).toContain(RECOVERED_NOTE);
    for (const scope of SCOPES) expect(namesIn(w, scope), answer.why).toEqual([]);
    expect(JSON.parse(readFileSync(w.config, "utf8"))).toEqual(OTHER);
    expect(existsSync(join(w.surface.projectRoot, ".mcp.json"))).toBe(false);
  }, 60_000);

  it.each([
    ["an unchanged update", "hub_update", {}, true, true],
    ["a target that is not installed", "hub_remove", { targets: ["codex"] }, true, false],
    ["the wrong scope", "hub_repair", { project: true }, true, false],
    ["a denied remove", "hub_remove", {}, false, false],
    ["a denied repair", "hub_repair", {}, false, false],
  ] as const)("says so on %s", async (_label, verb, args, approve, ok) => {
    const w = await unlocked();
    const answer = await call(w, verb, args, approve);
    expect(answer.ok, answer.why).toBe(ok);
    expect(answer.lines, answer.why).toContain(RECOVERED_NOTE);
    // A refused dialog still says it, and so does the preview it hands back.
    for (const request of answer.requests) expect(request.detail).toContain(RECOVERED_NOTE);
    if (!approve) expect(JSON.stringify(answer.data)).toContain('"recovered":true');
  }, 60_000);

  it.each([["succeeds", true], ["is refused", false]] as const)("says so after an install that finished its own root's killed write and %s", async (_label, ok) => {
    const w = await unlocked();
    const other = join(w.surface.home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "SKILL.md"), "# other");
    if (!ok) {
      // Somebody else's directory sits where the install would go.
      mkdirSync(join(w.surface.home, ".claude", "skills", "other"), { recursive: true });
      writeFileSync(join(w.surface.home, ".claude", "skills", "other", "mine.txt"), "mine");
    }
    const answer = await call(w, "hub_install", { path: other, target: "claude-code" });
    expect(answer.ok, answer.why).toBe(ok);
    expect(answer.lines, answer.why).toContain(RECOVERED_NOTE);
    if (ok) expect(answer.requests[0]?.detail).toContain(RECOVERED_NOTE);
  }, 60_000);

  it("shows the CLI dialog the source the recovery put into the lock", async () => {
    const w = await unlocked();
    const requests: OsApprovalRequest[] = [];
    await runCli(["repair", "srv", "--confirm"], { ...w.surface, out: () => {}, approveOs: async (request) => { requests.push(request); return { approved: false, reason: "cancelled" }; } });
    expect(requests[0]?.detail).toContain(`source: ${recordedSource(w.source)}`);
  }, 60_000);

  it("takes no lock and creates nothing for an unknown name when nothing is pending", async () => {
    const w = await kindWorld("server");
    await put(w, "user", "server");
    const answer = await withWriterLock(lockOf(w, "user"), () => call(w, "hub_remove", { name: "typo" }));
    expect(answer.lines).toEqual(["not ours: typo"]);
    expect(existsSync(join(w.surface.projectRoot, ".installagents"))).toBe(false);
  }, 60_000);

  it("lets a root that cannot be read stop only the names no other root has", async () => {
    const w = await kindWorld("server");
    const other = join(w.surface.home, "other");
    mkdirSync(other);
    writeFileSync(join(other, "SKILL.md"), "# other");
    await put(w, "user", "server");
    await put(w, "project", "skill", "other", other);
    const statePath = join(w.surface.projectRoot, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { auth: { mac: string } };
    state.auth.mac = "0".repeat(64);
    writeFileSync(statePath, JSON.stringify(state));
    const unknown = await call(w, "hub_remove", { name: "typo" });
    expect(unknown.lines[0], unknown.why).toBe("not ours: typo");
    expect(unknown.lines[1], unknown.why).toContain("untrusted");
    const damaged = await call(w, "hub_remove", { name: "other" });
    expect(damaged.ok, damaged.why).toBe(false);
    expect(damaged.why).toContain("untrusted");
    const healthy = await call(w, "hub_remove");
    expect(healthy.ok, healthy.why).toBe(true);
    // The project root could not be checked, and the answer that did not need it says so.
    expect(healthy.lines[0], healthy.why).toMatch(/^note: could not check the project root for an interrupted write: .*untrusted/);
    // The healthy root recovers and says so even though the other one fails.
    await crash(w, "hub_install", false, { scope: "user", committed: false, locked: false });
    const both = await call(w, "hub_remove", { name: "typo" });
    expect(both.lines.slice(0, 2), both.why).toEqual([RECOVERED_NOTE, "not ours: typo"]);
    expect(both.lines[2], both.why).toContain("untrusted");
  }, 60_000);
});
