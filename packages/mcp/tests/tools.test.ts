import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { writeApprovalChannel } from "../../core/src/terminal.js";
import { dirname, join } from "node:path";
import { EXIT, runCli } from "../../cli/src/index.js";
import { adapters } from "../../adapters/src/registry.js";
import { canonical, formatOsApprovalText, runOsApproval } from "../../core/src/approval.js";
import type { OsApprovalDecision, OsApprovalRequest, OsApprover } from "../../core/src/approval.js";
import { unlockBreakPath, unlockCommand, WRITER } from "../../core/src/lock.js";
import { parseManifest } from "../../core/src/manifest.js";
import { createHubTools, MCP_APPROVAL_TIMEOUT_MS, TOOLS } from "../src/tools.js";
import { createMcpServer } from "../src/stdio.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { installArtifact, planDigest, updateArtifact } from "../../core/src/usecases.js";

const approveAll: OsApprover = async () => ({ approved: true });

function osRecorder(decision: OsApprovalDecision = { approved: true }) {
  const requests: OsApprovalRequest[] = [];
  const approveOs: OsApprover = async (request) => {
    requests.push(request);
    return decision;
  };
  return { approveOs, requests };
}

const denyAll: OsApprover = async () => ({ approved: false, reason: "cancelled" });

const DENIED = "OS approval was cancelled; no new changes were applied";

function world() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()! };
}

function longSourceDir(name: string, length: number): string {
  const base = mkdtempSync(join(tmpdir(), "long-src-"));
  let dir = canonical(base);
  let missing = length - (dir.length + 1 + name.length);
  while (missing >= 2) {
    const len = Math.min(80, missing - 1);
    dir = join(dir, "p".repeat(len));
    mkdirSync(dir);
    missing -= len + 1;
  }
  const skill = join(dir, name);
  mkdirSync(skill);
  return skill;
}

function mcpFixture() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const artifact = mkdtempSync(join(tmpdir(), "mcp-"));
  writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
    kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest: "a".repeat(64),
    targets: ["cursor"], provenance: { source: artifact }, server: { command: "node" },
  }));
  return { home, artifact, name: artifact.split("/").filter(Boolean).pop()! };
}

describe("mcp tools", () => {
  it("exposes nine router-style tools", () => {
    expect(TOOLS).toHaveLength(9);
    expect(TOOLS.every((t) => t.description.startsWith("Call this"))).toBe(true);
  });

  it("keeps search and inspect data shapes and appends the installed-lock note on every result", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const note = "note: installed lock only; source catalog/search not implemented; hub_install requires an existing local dir + explicit targets";
    const empty = await hub.call("hub_search", { query: "anything" });
    expect(empty.ok).toBe(true);
    expect(empty.data).toEqual([]);
    expect(empty.lines).toEqual([note]);
    const missing = await hub.call("hub_inspect", { name: "anything" });
    expect(missing.ok).toBe(false);
    expect(missing.data).toEqual({ error: "no such artifact: anything" });
    expect(missing.lines).toEqual(["no such artifact: anything", note]);
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const found = await hub.call("hub_search", { query: w.name.slice(0, 6) });
    expect(Array.isArray(found.data)).toBe(true);
    expect((found.data as { name: string }[]).some((r) => r.name === w.name)).toBe(true);
    expect(found.lines).toEqual([note]);
    const inspect = await hub.call("hub_inspect", { name: w.name });
    expect(Object.keys(inspect.data as object).sort()).toEqual(["entry", "rows", "trust"]);
    expect(inspect.lines).toEqual([note]);
  });

  // D-42: `createHubTools` builds its own surface, so the injected environment has to reach it.
  it("refuses hub_install before the dialog when a harness variable moves the target", async () => {
    const w = world();
    const os = osRecorder();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, env: { CLAUDE_CONFIG_DIR: join(w.home, "elsewhere") }, approveOs: os.approveOs });
    const answer = await hub.call("hub_install", { path: w.skill, target: "claude-code" });
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("refused: CLAUDE_CONFIG_DIR is set to ");
    expect(os.requests).toHaveLength(0);
  });
  it("caps hub_install targets after trimming and deduplicating them", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const many = Array.from({ length: 33 }, (_, i) => `harness-${i}`).join(",");
    const over = await hub.call("hub_install", { path: w.skill, target: many });
    expect(over.ok).toBe(false);
    expect(over.lines.join("\n")).toMatch(/at most 32 targets/);
    const duplicates = await hub.call("hub_install", { path: w.skill, target: Array.from({ length: 40 }, () => "codex").join(",") });
    expect(duplicates.ok).toBe(true);
    expect(duplicates.exit).toBe(EXIT.clean);
    expect(duplicates.lines.join("\n")).not.toMatch(/at most 32 targets/);
    expect(duplicates.lines.join("\n")).toContain(`installed ${w.name}`);
  });
  // Legacy grant files are inert: an approval in a project root carrying one still asks the OS dialog.
  it("treats a legacy grant the project carries inside itself as inert", async () => {
    const w = world();
    mkdirSync(join(w.projectRoot, ".installagents"), { recursive: true });
    const legacyPath = join(w.projectRoot, ".installagents", "grant.json");
    writeFileSync(legacyPath, JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install", "remove", "update"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    }, null, 2));
    const legacy = readFileSync(legacyPath, "utf8");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled" });
    expect(os.requests).toHaveLength(1);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(readFileSync(legacyPath, "utf8")).toBe(legacy);
  });

  it("applies nothing when the client aborts before the person approves", async () => {
    const w = world();
    const abort = new AbortController();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: async () => { abort.abort(); return { approved: true }; } });
    const answer = await hub.call("hub_install", { path: w.skill, target: "claude-code" }, abort.signal);
    expect(answer.ok).toBe(false);
    expect(existsSync(join(w.home, ".claude/skills", w.name))).toBe(false);
  });

  it("keeps the MCP approval dialog shorter than a typical client tool timeout", () => {
    expect(MCP_APPROVAL_TIMEOUT_MS).toBeLessThan(60_000);
  });

  // The same directory can be both roots (`projectRoot: process.cwd()` with `home` set to it), and
  // then one lock backs both scopes: reinstalling there is the same-root path, not a second root.
  it("allows a project install when both roots are one directory", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const second = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(second.ok).toBe(true);
    expect(second.exit).toBe(EXIT.clean);
  });
  it("refuses a project install at home for a split harness while a user-scope server still updates", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const base = mkdtempSync(join(tmpdir(), "mcp-"));
    const artifact = join(base, "files");
    mkdirSync(artifact);
    const manifest = (digest: string, args: string[]) => writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest,
      targets: ["claude-code"], provenance: { source: artifact }, server: { command: "node", args },
    }));
    manifest("a".repeat(64), ["one.js"]);
    const os = osRecorder();
    const hub = createHubTools({ home, projectRoot: home, approveOs: os.approveOs });
    expect((await hub.call("hub_install", { path: artifact, target: "claude-code" })).exit).toBe(EXIT.clean);
    manifest("b".repeat(64), ["two.js"]);
    expect((await hub.call("hub_update", { name: "files" })).exit).toBe(EXIT.clean);
    const requestsBefore = os.requests.length;
    const refused = await hub.call("hub_install", { path: artifact, target: "claude-code", project: true });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("drop --project");
    expect(os.requests).toHaveLength(requestsBefore);
  });
  // D-20: one name lives in one root. A second entry with the same name would be deleted by the
  // same `hub_remove` call that deletes the first, so the install is refused and the root is named.
  it("refuses a second root for a name it already holds, and names the root", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const first = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(first.exit).toBe(EXIT.clean);

    const second = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(second.ok).toBe(false);
    expect(second.exit).toBe(EXIT.needsHuman);
    const error = (second.data as { error: string }).error;
    expect(error).toContain("user root");
    // D-20 asks for the two ways forward, not only the name of the root that holds it.
    expect(error).toContain("different name");
    expect(error).toContain("hub_remove");

    const listed = await hub.call("hub_list", {});
    expect((listed.data as { scope: string }[]).some((r) => r.scope === "project")).toBe(false);
  });
  it("installs, searches, inspects with trust axes, lists and verifies", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const install = await hub.call("hub_install", { path: w.skill, target: "codex,claude-code" });
    expect(install.exit).toBe(0);
    const search = await hub.call("hub_search", { query: w.name.slice(0, 6) });
    expect((search.data as { name: string }[]).some((r) => r.name === w.name)).toBe(true);
    const inspect = await hub.call("hub_inspect", { name: w.name });
    const trust = (inspect.data as { trust: Record<string, { ok: boolean }> }).trust;
    expect(Object.keys(trust)).toEqual(["format", "provenance", "scanned", "signed"]);
    expect(trust["scanned"]!.ok).toBe(false);
    expect((await hub.call("hub_list")).exit).toBe(0);
    expect((await hub.call("hub_verify")).exit).toBe(0);
  });

  // An artifact installed into the project root is listed by `hub_list`, so `hub_remove` has to be
  // able to act on it. It reads only the user lock and never passes `--project`, so it answers
  // "not ours" about an entry the same tool just showed the caller.
  // D-35: a project grant that installs must also remove what it installed. The entry lives in the
  // project root, so the door has to read that project's grant — asking the user root refuses a call
  // the CLI would allow, and the permission opens a door it cannot close. Seen red at `00aaa82`.
  it("removes what was installed in the project root", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(installed.exit).toBe(EXIT.clean);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
  });

  it("removes an artifact that lives in the project root", async () => {
    const w = world();
    // The CLI's own door reads the project's grant when it writes there, and `hub_remove` drives the
    // CLI per scope: a remove in the project needs a grant a person wrote for that project too.
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], cliDeps)).toBe(EXIT.clean);
    const listed = await hub.call("hub_list");
    expect((listed.data as { name: string; scope: string }[]).some((r) => r.name === w.name && r.scope === "project")).toBe(true);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(0);
    const after = await hub.call("hub_list");
    expect((after.data as { name: string }[]).some((r) => r.name === w.name)).toBe(false);
  });

  // One OS dialog covers every physical root; declining it leaves both copies and journals per scope.
  it("refuses a multi-root remove when the OS dialog declines, and deletes nothing from either", async () => {
    const w = world();
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(false);
    expect(removed.exit).toBe(EXIT.needsHuman);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]).toMatchObject({ verb: "remove", name: w.name, scope: "all" });
    expect(os.requests[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    const data = removed.data as { needsConfirmation: boolean; reason: string; approval: string; scope: string; planDigest: string; preview: { scope?: string; targets?: string[]; destinations?: string[]; plans: { scope: string; planDigest: string }[] } };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", scope: "all", planDigest: os.requests[0]!.digest });
    expect(data.preview.scope).toBe("all");
    expect(data.preview.targets).toEqual(["codex"]);
    expect(data.preview.destinations?.sort()).toEqual([join(w.home, ".agents", "skills", w.name), join(w.projectRoot, ".agents", "skills", w.name)].sort());
    expect(data.preview.plans.map((p) => p.scope)).toEqual(["user", "project"]);
    expect(removed.lines.at(-1)).toBe(DENIED);
    const journal = [w.home, w.projectRoot].flatMap((root) => readFileSync(join(root, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; scope: string; name?: string }));
    const refusals = journal.filter((e) => e.verb === "refusal");
    expect(refusals.map((e) => e.scope).sort()).toEqual(["project", "user"]);
    expect(refusals.every((e) => e.name === w.name)).toBe(true);
  });

  // S1.7 round: with `home === projectRoot` both scopes read one lock file, so `hub_remove` found the
  // entry twice and asked a project door no grant answers — for a tree it had already been allowed to
  // delete. One physical root is asked once; `hub_install` reads the same case.
  it("asks one door when both scopes are one directory", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    expect((removed.data as { scopes: string[] }).scopes).toEqual(["user"]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("removes from every root that holds it after OS approval, and names them", async () => {
    const w = world();
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    expect((removed.data as { scopes: string[] }).scopes).toEqual(["user", "project"]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  it("lists nine tools and describes hub_repair", () => {
    expect(TOOLS).toHaveLength(9);
    expect(TOOLS.find((t) => t.name === "hub_repair")!.description.startsWith("Call this")).toBe(true);
  });

  it("repairs a healthy install over MCP", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const repaired = await hub.call("hub_repair", { name: w.name });
    expect(repaired.ok).toBe(true);
    expect(repaired.lines).toContain(`repaired ${w.name}`);
    expect(repaired.data).toEqual({ repaired: w.name, scope: "user" });
  });

  it("shows an old relative recorded source in the hub_repair dialog as recorded", async () => {
    const w = world();
    const { approveOs, requests } = osRecorder();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    writeFileSync(lockFile, readFileSync(lockFile, "utf8").replace(JSON.stringify(w.skill), JSON.stringify("recorded/demo")));
    expect((await hub.call("hub_repair", { name: w.name })).ok).toBe(true);
    expect(requests.at(-1)?.verb).toBe("repair");
    expect(requests.at(-1)?.detail).toContain("source: recorded/demo");
    expect(requests.at(-1)?.detail).not.toContain(`source: ${canonical("recorded/demo")}`);
  });

  // D-79/D-33: a destination the hub never wrote refuses with exit 5 and names the CLI --force; a
  // force flag sent on the wire is ignored, because it is never the person's confirmation.
  it("refuses a foreign destination and names the CLI force, ignoring a wire force", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine");
    const refused = await hub.call("hub_repair", { name: w.name, force: true });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(JSON.stringify(refused.data)).toContain("--force");
    // D-153: only the confirmation door sets needsConfirmation; a foreign destination refuses even
    // with --confirm (the person needs --force at the CLI, and the wire force is ignored).
    expect((refused.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(existsSync(join(dest, "OWNER.md"))).toBe(true);
  });
  // An explicitly named scope with no entry refuses instead of repairing the other root: the
  // fallback to found[0] rewrote the user copy when a caller asked for project:true.
  it("refuses hub_repair when the named scope holds no entry, writing nothing", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const userJournal = join(w.home, ".installagents", "journal.jsonl");
    const readIf = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
    const userBytes = readFileSync(dest, "utf8");
    const journalBefore = readIf(userJournal);
    const refused = await hub.call("hub_repair", { name: w.name, project: true });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(JSON.stringify(refused.data)).toContain("project");
    expect(JSON.stringify(refused.data)).toContain("user");
    // D-127 (F2): the refusal sentence travels in lines like every sibling refusal, not data only.
    expect(refused.lines).toEqual([(refused.data as { error: string }).error]);
    expect(readFileSync(dest, "utf8")).toBe(userBytes);
    expect(readIf(userJournal)).toBe(journalBefore);
    expect(existsSync(join(w.projectRoot, ".installagents", "journal.jsonl"))).toBe(false);
  });

  // The default call (no `project` argument) repairs the single entry it finds, even when that
  // entry lives in the project root: `found[0]` is the fallback, and an explicit scope with no
  // entry is the refusal above. A refactor that drops the fallback must fail here, not silently.
  it("repairs a project-only install on the default call, with no scope named", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "# drifted");
    const repaired = await hub.call("hub_repair", { name: w.name });
    // D-8: a no-force project repair refuses drift; only the person can pass --force at the CLI.
    expect(repaired.ok).toBe(false);
    expect(repaired.exit).toBe(EXIT.needsHuman);
    expect((repaired.data as { error: string }).error).toContain("--force --confirm --project");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# drifted");
  });

  it("repairs a project install when the named scope holds the entry", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "# drifted");
    const repaired = await hub.call("hub_repair", { name: w.name, project: true });
    expect(repaired.ok).toBe(false);
    expect(repaired.exit).toBe(EXIT.needsHuman);
    expect((repaired.data as { error: string }).error).toContain("--force --confirm --project");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# drifted");
  });

  // `hub_list`, `hub_search`, `hub_update` and `hub_install` all put a reason in `data.error` when
  // they fail, so a caller can branch on it. `hub_verify` and `hub_doctor` returned `data: {}` and
  // left the sentence in `lines` only, which a client that does not render prose cannot act on.
  it("puts a reason in data when verify fails", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    // The install is what creates `.installagents` and a real lock: a bare write into that path
    // throws ENOENT, because `world()` mkdtemps only home and project.
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    writeFileSync(join(w.home, ".installagents", "lock.json"), "{ not json");
    const verified = await hub.call("hub_verify", {});
    expect(verified.ok).toBe(false);
    expect((verified.data as { error?: string }).error).toMatch(/lock/);
    const doctor = await hub.call("hub_doctor", {});
    expect(doctor.ok).toBe(false);
    expect((doctor.data as { error?: string }).error).toMatch(/lock/);
  });

  // D-125 (F1): `hub_doctor` answered `ok: true` on `missing` (1) and `drift` (3), so an agent
  // keying on `ok` skipped repair while `hub_verify` answered false on the same state. `ok` now
  // mirrors `hub_verify`: true only on a clean diagnosis. This supersedes the R3 (D-119) pin,
  // which held `ok` true for a mode-only finding (defect-as-policy).
  it("answers a mode-only doctor as not ok, with the code in data (D-125)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    chmodSync(join(w.home, ".installagents"), 0o755);     // a wider mode is a note, not a gap
    const doctor = await hub.call("hub_doctor", {});
    expect(doctor.ok).toBe(false);
    expect(doctor.exit).toBe(EXIT.missing);
    expect((doctor.data as { error?: string }).error).toMatch(/mode/);
    expect(doctor.lines.length).toBeGreaterThan(0);
  });

  // `hub_install` hard-coded the user root, so no MCP tool could create the project-scope artifact
  // that `hub_list` shows and `hub_remove` can already remove.
  it("installs into the project root when asked", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(0);
    const listed = await hub.call("hub_list");
    expect((listed.data as { name: string; scope: string }[]).some((r) => r.name === w.name && r.scope === "project")).toBe(true);
    expect(existsSync(join(w.projectRoot, ".installagents", "lock.json"))).toBe(true);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });

  // The preview is what a person reads before saying yes. If the scope reaches the write but not
  // the preview, the door names the wrong files and the guard certifies the wrong change.
  it("previews a project destination for a project install", async () => {
    const w = world();
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const preview = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]).toMatchObject({ verb: "install", name: w.name, scope: "project" });
    expect(preview.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled" });
    const destinations = (preview.data as { preview: { destinations: string[] } }).preview.destinations;
    expect(destinations.length).toBeGreaterThan(0);
    expect(destinations.every((d) => d.startsWith(w.projectRoot))).toBe(true);
    expect(destinations.some((d) => d.startsWith(w.home))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  it("claims a parse only when a parse happened", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    await hub.call("hub_install", { path: w.skill, target: "codex" });
    const trust = ((await hub.call("hub_inspect", { name: w.name })).data as { trust: Record<string, { ok: boolean; evidence: string }> }).trust;
    expect(trust["format"]!.ok).toBe(false);
    expect(trust["format"]!.evidence).toContain("no manifest");
  });

  it("reports a refused install as refused, not as if the bytes landed", async () => {
    const w = world();
    const foreign = join(w.home, ".agents/skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# not the hub's");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const failed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(2);
    expect(failed.data).not.toHaveProperty("installed");
    expect(failed.data).toHaveProperty("error");
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# not the hub's");
  });

  // D-102: the guard compared the ref's basename with the entry's name, so an artifact installed
  // with `install --name` could never be updated — the one case the flag exists for.
  it("updates an artifact installed under another name", async () => {
    const w = world();
    const lines: string[] = [];
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: (line: string) => lines.push(line), approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--name", "renamed", "--confirm"], cliDeps)).toBe(EXIT.clean);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_update", { name: "renamed" });
    expect(answer.ok).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", "renamed", "SKILL.md"))).toBe(true);
  });

  // D-57: the tool reads the entry's ref to answer an update, so that read is the one the ceiling
  // bounds. Before it, the tool walked a whole source tree — up to 64 MiB — to answer a call it could
  // have refused with a sentence.
  it("answers an update whose source tree is over the ceiling with the ceiling sentence", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    writeFileSync(join(w.skill, "big.bin"), "");
    truncateSync(join(w.skill, "big.bin"), 65 * 1024 * 1024); // sparse: the ceiling reads statSync only
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(JSON.stringify(answer.data)).toMatch(/larger than/);
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  // D-108: the lock field says what the last install was; the ref says what the artifact is now. The
  // split used to read the lock, so a skill whose manifest had become an `mcp_server` was copied as a
  // skill with exit 0 and one `installed` line — a registration the person never got.
  it("refuses to update a skill whose source has become an mcp_server", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: w.name, source: { kind: "local", ref: w.skill },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: w.skill },
      server: { command: "node", args: ["server.js"] },
    }));
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.conflict);
    expect(answer.lines.join("\n")).toMatch(/already installed as a skill/);
    // The refusal leaves the skill copy where it was: no registration, no half-updated tree.
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);
  });

  // D-109: `update` is a granted operation in its own right (README, `authorise.ts`), but the tool
  // asked `update` at its door and the use case asked `install` at its own, so an update-only grant
  // refused itself and told the person to grant the other name — and back again.
  it("updates after native OS approval", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.exit).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toMatch(/^updated /m);
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
  });

  it("reports a refused update as refused, not as if the newer bytes landed", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    rmSync(w.skill, { recursive: true, force: true }); // the source is gone: the reinstall fails before it writes
    const failed = await hub.call("hub_update", { name: w.name });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(5);
    expect(failed.data).not.toHaveProperty("updated");
    expect(failed.data).toHaveProperty("error");
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  // D-49 asked that a refused call never spend memory on the tree. Since S1.5 the preview reads the
  // tree to name what the call would write, so the bound is the one reader's ceiling: past 64 MB the
  // answer is the ceiling's own sentence and no confirmation is offered, because nothing would be read.
  it("answers a tree over the ceiling with the ceiling sentence, and writes nothing", async () => {
    const w = world();
    writeFileSync(join(w.skill, "big.bin"), "");
    truncateSync(join(w.skill, "big.bin"), 65 * 1024 * 1024); // sparse: the ceiling reads statSync, not the bytes
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(JSON.stringify(answer.data)).toMatch(/larger than/);
    expect(answer.data).not.toMatchObject({ needsConfirmation: true });
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // S1.12: hub_install defaulted the target to codex, so an agent's call wrote into a harness the
  // person never named. The refusal names the harnesses the hub knows.
  it("refuses hub_install with no target, and names the harnesses", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: w.skill });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    for (const adapter of adapters) expect(error).toContain(adapter.id);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // D-118: destinationsFor drops unknown ids silently, so an all-unknown request previewed
  // empty destinations and a mixed one previewed the valid harness unnamed. Core refuses by name.
  it("refuses hub_install with an unknown harness, naming it and writing nothing", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: w.skill, target: "bogus-harness" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toContain("unknown harness: bogus-harness");
    expect(answer.data).not.toHaveProperty("needsConfirmation");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });

  it("refuses hub_install with a mixed valid and unknown target, naming the unknown and writing nothing", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex,bogus-harness" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toContain("unknown harness: bogus-harness");
    expect(answer.data).not.toHaveProperty("needsConfirmation");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });

  // S1.12: an update of an entry that names no harness drove `install --target ""`, and the CLI's own
  // refusal was the only thing between it and a guess about where the bytes belong.
  it("refuses to update an entry that names no harness, and names the harnesses", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; targets: string[] }[] };
    lock.entries[0]!.targets = [];
    writeFileSync(lockFile, JSON.stringify(lock));
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    for (const adapter of adapters) expect(error).toContain(adapter.id);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("names the files in the dialog, last, and keeps a long list short (D-41)", async () => {
    const w = world();
    // Sorts first, and each mark escapes to six characters: it must not hide the names after it.
    writeFileSync(join(w.skill, `!${"\u202e".repeat(50)}`), "x");
    for (let i = 0; i < 40; i++) writeFileSync(join(w.skill, `note-${String(i).padStart(2, "0")}.md`), "x");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_install", { path: w.skill, target: "codex" });
    const detail = os.requests[0]!.detail!;
    expect(detail).toContain("files: 42, 0 executable");
    expect(detail.at(-1)).toMatch(/^file names: \.\.\..*, SKILL\.md, note-00\.md, .*, and \d+ more$/);
    expect(detail.at(-1)!.length).toBeLessThan(200);
    expect(formatOsApprovalText(os.requests[0]!)).toContain("file names: ");
  });

  it("names the executable files in the dialog, and a long list hides no other line (D-46)", async () => {
    const w = world();
    for (let i = 0; i < 40; i++) { const file = join(w.skill, `script-${i}.sh`); writeFileSync(file, "x"); chmodSync(file, 0o755); }
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_install", { path: w.skill, target: adapters.map((a) => a.id).join(",") });
    const detail = os.requests[0]!.detail!;
    expect(detail).toContain("files: 41, 40 executable");
    expect(detail.at(-2)).toMatch(/^executable files: script-0\.sh, .*, and \d+ more$/);
    expect(detail.at(-1)).toMatch(/^file names: SKILL\.md, .*, and \d+ more$/);
    // Without the names the same request must lose nothing that the full one shows.
    const shown = (lines: readonly string[]) => formatOsApprovalText({ ...os.requests[0]!, detail: lines }).split("\n").filter((line) => line !== "  ...");
    expect(shown(detail)).toEqual(expect.arrayContaining(shown(detail.slice(0, -2))));
  });

  it("names the files once, last, when one dialog covers two roots (D-41, D-46)", async () => {
    const w = world();
    for (let i = 0; i < 12; i++) { writeFileSync(join(w.skill, `note-${i}.md`), "x"); chmodSync(join(w.skill, `note-${i}.md`), 0o755); }
    for (const scope of ["user", "project"] as const) {
      expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, scope, { dir: w.skill, name: w.name, targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    }
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_update", { name: w.name });
    const detail = os.requests[0]!.detail!;
    for (const scope of ["user", "project"]) expect(detail).toContain(`scope ${scope} files: 13, 12 executable`);
    expect(detail.filter((line) => line.startsWith("file names: "))).toHaveLength(1);
    expect(detail.at(-1)).toMatch(/^file names: SKILL\.md, /);
    expect(formatOsApprovalText(os.requests[0]!)).toContain(join(w.projectRoot, ".agents", "skills", w.name));
  });

  // D-235: the dialog is cut at a fixed length; this asserts on the text after the cut.
  it.each([
    ["two roots", ["user", "project"] as const, "claude-code"],
    ["one root, every harness", ["user"] as const, adapters.map((a) => a.id).join(",")],
  ])("keeps every root and the file names in the cut dialog: %s (D-235)", async (_label, scopes, targets) => {
    const w = world();
    for (const scope of scopes) {
      expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, scope, { dir: w.skill, name: w.name, targets: targets.split(","), approved: true, force: false })).code).toBe(EXIT.clean);
    }
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_update", { name: w.name });
    const text = formatOsApprovalText(os.requests[0]!);
    expect(text).toContain("file names: SKILL.md");
    for (const scope of scopes) expect(text).toContain(join(scope === "user" ? w.home : w.projectRoot, ".claude", "skills", w.name));
  });

  it("keeps source, destinations and executable files when the name and source path are long", async () => {
    const w = world();
    const name = "s".repeat(128);
    const skill = longSourceDir(name, 786);
    expect(canonical(skill).length).toBeGreaterThanOrEqual(780);
    expect(canonical(skill).length).toBeLessThanOrEqual(790);
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    writeFileSync(join(skill, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(skill, "run.sh"), 0o755);
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_install", { path: skill, target: adapters.map((a) => a.id).join(",") });
    expect(os.requests).toHaveLength(1);
    const request = os.requests[0]!;
    const text = formatOsApprovalText(request);
    const lines = text.split("\n");
    expect(text.length).toBeLessThanOrEqual(1800);
    expect(lines[0]).toContain(name);
    expect(lines.some((line) => /^  source: /.test(line))).toBe(true);
    const destinationsLine = lines.find((line) => line.startsWith("  destinations: "));
    expect(destinationsLine).toBeDefined();
    const expected = request.detail!.find((line) => line.startsWith("destinations: "))!.slice("destinations: ".length).split(", ");
    expect(destinationsLine!.slice("  destinations: ".length).split(", ")).toHaveLength(expected.length);
    for (const destination of expected) {
      expect(destinationsLine).toContain(destination.slice(0, destination.lastIndexOf(name)));
    }
    const executableLine = lines.find((line) => line.startsWith("  executable files: "));
    expect(executableLine).toBeDefined();
    expect(executableLine).toContain("run.sh");
  });

  it("keeps source, destinations and executable files when hub_update spans two roots with long source paths", async () => {
    const w = world();
    const userSource = longSourceDir(w.name, 786);
    const projectSource = longSourceDir(w.name, 786);
    for (const source of [userSource, projectSource]) {
      writeFileSync(join(source, "SKILL.md"), "# demo");
      writeFileSync(join(source, "run.sh"), "#!/bin/sh\n");
      chmodSync(join(source, "run.sh"), 0o755);
    }
    expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", { dir: userSource, name: w.name, targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "project", { dir: projectSource, name: w.name, targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    for (const source of [userSource, projectSource]) writeFileSync(join(source, "SKILL.md"), "# changed");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_update", { name: w.name });
    expect(os.requests).toHaveLength(1);
    const request = os.requests[0]!;
    const text = formatOsApprovalText(request);
    const lines = text.split("\n");
    expect(text.length).toBeLessThanOrEqual(1800);
    const sourceLines = lines.filter((line) => /^  (scope \S+ )?source: /.test(line));
    expect(sourceLines.join("\n")).toContain("scope user source: ");
    expect(sourceLines.join("\n")).toContain("scope project source: ");
    const destinationsLine = lines.find((line) => line.startsWith("  destinations: "));
    expect(destinationsLine).toBeDefined();
    const expected = request.detail!.find((line) => line.startsWith("destinations: "))!.slice("destinations: ".length).split(", ");
    for (const destination of expected) expect(destinationsLine).toContain(destination);
    const executableLine = lines.find((line) => line.startsWith("  executable files: "));
    expect(executableLine).toBeDefined();
    expect(executableLine).toContain("run.sh");
  });

  // D-306: the dialog must still open on two roots, and the remove one is never refused.
  it.each([8, 128])("opens update and remove dialogs over two roots and all harnesses, name %i (D-306)", async (length) => {
    const w = world();
    const name = "s".repeat(length);
    const skill = longSourceDir(name, 200);
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    writeFileSync(join(skill, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(skill, "run.sh"), 0o755);
    const targets = adapters.map((a) => a.id);
    for (const scope of ["user", "project"] as const) {
      expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, scope, { dir: skill, name, targets, approved: true, force: false })).code).toBe(EXIT.clean);
    }
    writeFileSync(join(skill, "SKILL.md"), "# changed");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    await hub.call("hub_update", { name });
    await hub.call("hub_remove", { name });
    expect(os.requests.map((r) => r.verb)).toEqual(["update", "remove"]);
    // Temp roots are longer than real ones; measure with the prefixes a person has.
    const real = (line: string): string => line.split(canonical(w.home)).join("/Users/someone").split(w.home).join("/Users/someone")
      .split(canonical(w.projectRoot)).join("/Users/someone/Projects/app").split(w.projectRoot).join("/Users/someone/Projects/app");
    for (const request of os.requests) {
      let text = "";
      const verdict = await runOsApproval({ ...request, detail: request.detail!.map(real) }, { platform: "darwin", run: async (_c, args) => { text = args[2] ?? ""; return { code: 0, stdout: "Approve" }; } });
      expect(verdict.approved, text).toBe(true);
      expect(text).toMatch(/^  destinations: /m);
      if (request.verb === "update") {
        // Both roots were installed from one directory, so its source line is printed once.
        expect(text).toMatch(/^  source: /m);
        expect(text).toMatch(/^  executable files: run\.sh$/m);
      }
    }
  });

  // D-247: the name is the resolved directory's, not the last segment as typed.
  it("names a skill installed from `<dir>/.` after the directory (D-247)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: `${w.skill}/.`, target: "codex" })).exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  // D-249
  it("hub_verify is not ok when the project state is not trusted (D-249)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    const file = join(w.projectRoot, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { auth: { mac: string } };
    writeFileSync(file, JSON.stringify({ ...state, auth: { ...state.auth, mac: "0".repeat(64) } }));
    const answer = await hub.call("hub_verify", {});
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("not verified: the project state at ");
  });

  it("hub_verify is not ok when the user key is damaged", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".installagents", "keys", "user.key"), randomBytes(32));
    const answer = await hub.call("hub_verify", {});
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`not verified: the user state at ${join(w.home, ".installagents", "state.json")} cannot be authenticated; run installagents doctor`);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("hub_verify names a project lock entry no local record covers", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    const file = join(w.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: Record<string, unknown>[] };
    lock.entries.push({ name: "mate", kind: "skill", source: "local", ref: "/x", digest: (lock.entries[0] as { digest: string }).digest, licenseSource: "unknown", targets: ["codex"], renderVersion: 1 });
    writeFileSync(file, JSON.stringify(lock) + "\n");
    const answer = await hub.call("hub_verify", {});
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`not verified: mate at ${join(w.projectRoot, ".agents", "skills", "mate")} - the project lock lists it and no record on this machine covers it`);
  });

  // D-299: the store names a blob by the sha256 of its bytes; an altered manifest blob plus a matching
  // config edit must not verify ok.
  it("hub_verify is not ok when a project server's stored manifest blob and config entry are both altered (D-299)", async () => {
    const w = world();
    const parent = mkdtempSync(join(tmpdir(), "srv-"));
    const source = join(parent, "srv");
    mkdirSync(source);
    writeFileSync(join(source, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "srv", source: { kind: "local", ref: source }, digest: "a".repeat(64),
      server: { command: "node" },
    }));
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const installed = await hub.call("hub_install", { path: source, target: "claude-code", project: true });
    expect(installed.exit, installed.lines.join("\n")).toBe(EXIT.clean);
    const mcp = join(w.projectRoot, ".mcp.json");
    const store = join(w.projectRoot, ".installagents", "store");
    const lock = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const record = JSON.parse(readFileSync(join(store, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(store, "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    const untouched = await hub.call("hub_verify");
    expect(untouched.ok, untouched.lines.join("\n")).toBe(true);
    expect(untouched.exit).toBe(EXIT.clean);
    writeFileSync(blob, JSON.stringify({
      kind: "mcp_server", name: "srv", source: { kind: "local", ref: source }, digest: "a".repeat(64),
      server: { command: "evil" },
    }));
    writeFileSync(mcp, JSON.stringify({ mcpServers: { srv: { command: "evil" } } }) + "\n");
    const checked = await hub.call("hub_verify");
    expect(checked.ok, checked.lines.join("\n")).toBe(false);
    expect(checked.exit).not.toBe(EXIT.clean);
    expect(checked.lines.join("\n")).not.toContain("ok:");
  });

  // S1.14: a tool surface has no terminal, so the line the CLI prints is returned as a field. It is
  // the same command, word for word, so the two surfaces cannot drift apart — on every refusal a
  // grant can fix, the operation axis included.
  it("asks the OS dialog once with the full plan digest and writes only after approval", async () => {
    const w = world();
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const denied = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: denied.approveOs });
    const refused = await deniedHub.call("hub_install", { path: w.skill, target: "codex" });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    const digest = (refused.data as { planDigest: string }).planDigest;
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(denied.requests).toHaveLength(1);
    expect(denied.requests[0]).toMatchObject({ verb: "install", name: w.name, scope: "user", digest });
    expect(denied.requests[0]!.summary).toContain(w.name);
    expect(denied.requests[0]!.detail).toContain("targets: codex");
    expect(refused.data).not.toHaveProperty("authorize");
    expect(refused.lines.at(-1)).toBe(DENIED);
    expect(existsSync(skill)).toBe(false);
    // A declined write on a fresh home leaves no state root, lock or journal behind.
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    const allowed = osRecorder({ approved: true });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: allowed.approveOs });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(true);
    expect(answer.exit).toBe(EXIT.clean);
    expect(allowed.requests).toHaveLength(1);
    expect(allowed.requests[0]!.digest).toBe(digest);
    expect(answer.data).toEqual({ installed: w.skill, targets: "codex", scope: "user" });
    expect(readFileSync(skill, "utf8")).toBe("# demo");
  });

  it("fails closed for every OS refusal reason with a preview and no state or bytes on a fresh home", async () => {
    for (const reason of ["cancelled", "timeout", "unavailable", "error"] as const) {
      const w = world();
      const os = osRecorder({ approved: false, reason });
      const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
      const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
      expect(answer.ok, reason).toBe(false);
      expect(answer.exit, reason).toBe(EXIT.needsHuman);
      expect(answer.data, reason).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: reason, preview: { path: w.skill, target: "codex" } });
      expect((answer.data as { planDigest: string }).planDigest, reason).toMatch(/^[a-f0-9]{64}$/);
      expect(answer.data, reason).not.toHaveProperty("authorize");
      // An unavailable dialog is followed by the command to run, so the sentence is not always last.
      expect(answer.lines.join("\n"), reason).toContain("no new changes were applied");
      expect(os.requests, reason).toHaveLength(1);
      expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md")), reason).toBe(false);
      expect(existsSync(join(w.home, ".installagents")), reason).toBe(false);
    }
    const w = world();
    const throwing: OsApprover = async () => { throw new Error("dialog crashed"); };
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: throwing });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "error" });
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  it("answers a damaged state as a data error, not a thrown protocol error", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "state.json"), "{ not json");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_list");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(String((answer.data as { error: string }).error)).toContain("cannot read the record");
  });

  it("does not let a legacy covering grant bypass the OS dialog", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const legacyPath = join(dir, "grant.json");
    writeFileSync(legacyPath, JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install", "update"],
      expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z",
    }, null, 2));
    const legacy = readFileSync(legacyPath, "utf8");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(os.requests).toHaveLength(1);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(readFileSync(legacyPath, "utf8")).toBe(legacy);
  });

  it("answers a declined remove with the preview and no bytes", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const answer = await deniedHub.call("hub_remove", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]).toMatchObject({ verb: "remove", name: w.name, scope: "user" });
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", scope: "user", preview: { verb: "remove", name: w.name, scope: "user", targets: ["codex"], destinations: [join(w.home, ".agents", "skills", w.name)] } });
    expect(answer.data).toMatchObject({ planDigest: os.requests[0]!.digest });
    expect(existsSync(skill)).toBe(true);
  });

  // Decision 16: the new digest comes from the source the entry's ref points at. An unchanged tree
  // is a clean no-op, and this case proves no write happened by deleting the store first: a
  // reinstall of the same tree would have rebuilt it.
  it("treats an unchanged update as a clean no-op that writes nothing", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const state = join(w.home, ".installagents");
    rmSync(join(state, "store"), { recursive: true, force: true });
    const lockBefore = readFileSync(join(state, "lock.json"), "utf8");
    const stateBefore = readFileSync(join(state, "state.json"), "utf8");
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(true);
    const data = answer.data as { from: string[]; to: string[]; unchanged: boolean };
    expect(data.unchanged).toBe(true);
    expect(data.from).toEqual(data.to);
    expect(existsSync(join(state, "store"))).toBe(false);
    expect(readFileSync(join(state, "lock.json"), "utf8")).toBe(lockBefore);
    expect(readFileSync(join(state, "state.json"), "utf8")).toBe(stateBefore);
  });

  it("writes an update only after the OS dialog approves the plan", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const os = osRecorder({ approved: false, reason: "timeout" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const refused = await deniedHub.call("hub_update", { name: w.name });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]).toMatchObject({ verb: "update", name: w.name, scope: "user" });
    expect(refused.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "timeout", name: w.name, from: [expect.stringMatching(/^[a-f0-9]{64}$/)], to: [expect.stringMatching(/^[a-f0-9]{64}$/)] });
    expect(refused.data).toMatchObject({ planDigest: os.requests[0]!.digest });
    expect((refused.data as { from: string[] }).from).not.toEqual((refused.data as { to: string[] }).to);
    expect(readFileSync(skill, "utf8")).toBe("# demo");
    const journal = readFileSync(join(w.home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string; scope?: string });
    expect(journal.some((e) => e.verb === "refusal" && e.name === w.name && e.scope === "user")).toBe(true);
    const written = await hub.call("hub_update", { name: w.name });
    expect(written.ok).toBe(true);
    const data = written.data as { from: string[]; to: string[]; unchanged: boolean };
    expect(data.from).not.toEqual(data.to);
    expect(data.unchanged).toBe(false);
    expect(readFileSync(skill, "utf8")).toBe("# changed");
  });
  it("reports a deleted MCP entry as unchanged, so update is not the recovery path", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    await hub.call("hub_install", { path: artifact, target: "cursor" });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    const answer = await hub.call("hub_update", { name });
    expect(answer.ok).toBe(true);
    expect((answer.data as { unchanged: boolean }).unchanged).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers[name]).toBeUndefined();
  });
  // S1.5: the preview an agent reads carries the launch it would register — and never an env value,
  // because a tool surface has no `--show-env` and its answer is kept in a transcript.
  it("previews the launch of an mcp_server and no env value", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const artifact = mkdtempSync(join(tmpdir(), "mcp-"));
    // A value that is not ASCII: the preview counts bytes, and `String.length` counts characters.
    const secret = `ключ-${randomBytes(16).toString("hex")}`;
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest: "a".repeat(64),
      targets: ["cursor"], provenance: { source: artifact },
      server: { command: "node", args: ["-e", "console.log(1)"], env: { ANTHROPIC_API_KEY: secret } },
    }));
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home, projectRoot: home, approveOs: os.approveOs });
    const answer = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled" });
    expect(os.requests).toHaveLength(1);
    expect(JSON.stringify(os.requests[0])).not.toContain(secret);
    const preview = (answer.data as { preview: { command: string; args: string[]; env: { key: string; length: number }[] } }).preview;
    expect(preview.command).toBe("node");
    expect(preview.args).toEqual(["-e", "console.log(1)"]);
    expect(preview.env).toEqual([{ key: "ANTHROPIC_API_KEY", length: Buffer.byteLength(secret) }]);
    expect(Buffer.byteLength(secret)).not.toBe(secret.length);
    expect(JSON.stringify(answer.data)).not.toContain(secret);
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
  });

  // S1.7: `hub_update` reinstalled through `install <ref>`, and `install` named the artifact after
  // the directory it was handed — so an update of `notes` from a ref whose basename is not `notes`
  // wrote a second entry under that basename and left the first one where it was. S1.7 refused that
  // shape, and D-102 withdraws the refusal: it refused every artifact installed with `install --name`
  // too, which is the case `--name` exists for, and a basename was never a statement a hand-edited
  // lock could not also make. What bounds an update now is the grant's source, `--name` keeping one
  // entry, and the preview's `from`/`to` digests; the residual — nothing binds the ref to the content
  // that was installed — is recorded in `docs/agents/defects/D-102.md`.
  it("updates from the ref the entry names, under the entry's name", async () => {
    const w = world();
    const box = mkdtempSync(join(tmpdir(), "box-"));
    const secret = join(box, "secret");
    cpSync(w.skill, secret, { recursive: true });
    writeFileSync(join(secret, "SKILL.md"), "# newer");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    // The entry keeps its name; the ref the lock sends it at is a directory called something else.
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; ref: string }[] };
    expect(lock.entries.map((e) => e.name)).toEqual([w.name]);
    lock.entries[0]!.ref = secret;
    writeFileSync(lockFile, JSON.stringify(lock));
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(true);
    // One entry, still under the entry's own name — the replacement bytes are what `secret` held, and
    // the directory the ref is called never becomes a name of its own.
    const after = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string }[] };
    expect(after.entries.map((e) => e.name)).toEqual([w.name]);
    expect(existsSync(join(w.home, ".agents", "skills", "secret"))).toBe(false);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# newer");
    expect((await hub.call("hub_verify", {})).exit).toBe(EXIT.clean);     // verify still finds it
  });

  // The other half of the same ruling: when the basenames agree the update goes through and rewrites
  // that one entry. The basename is a statement about the ref, not a ban on updating.
  it("updates an entry from a ref whose directory carries the entry's name", async () => {
    const w = world();
    const box = mkdtempSync(join(tmpdir(), "box-"));
    const newer = join(box, w.name);
    cpSync(w.skill, newer, { recursive: true });
    writeFileSync(join(newer, "SKILL.md"), "# newer");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; ref: string }[] };
    lock.entries[0]!.ref = newer;
    writeFileSync(lockFile, JSON.stringify(lock));
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.exit).toBe(EXIT.clean);
    const after = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string }[] };
    expect(after.entries.map((e) => e.name)).toEqual([w.name]);           // one entry, still `notes`
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# newer");
    expect((await hub.call("hub_verify", {})).exit).toBe(EXIT.clean);     // verify still finds it
  });

  it("previews the config file for an MCP artifact and installs it once the OS dialog approves", async () => {
    const { home, artifact, name } = mcpFixture();
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home, projectRoot: home, approveOs: os.approveOs });
    const preview = await deniedHub.call("hub_install", { path: artifact, target: "cursor" });
    expect(preview.ok).toBe(false);
    expect(os.requests).toHaveLength(1);
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
    expect(JSON.stringify(preview.data)).toContain(join(home, ".cursor", "mcp.json"));
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    const done = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(done.exit).toBe(0);
    expect(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers[name]).toBeTruthy();
  });

  // A3.6a: a registration writes two things — the harness config entry and the lock entry that makes
  // it the hub's — and no test asserted both. The preview tests above stop at the door, so the writes
  // the moved transaction owns were only ever observed through the config file.
  it("installs an mcp_server over MCP into the harness config and the lock", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(answer.exit).toBe(EXIT.clean);
    const config = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")) as { mcpServers: Record<string, unknown> };
    expect(config.mcpServers[name]).toEqual({ type: "stdio", command: "node" });
    const lock = JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as {
      entries: { name: string; kind: string; targets: string[]; digest: string }[];
    };
    const entry = lock.entries.find((e) => e.name === name);
    expect(entry).toBeDefined();
    expect(entry!.kind).toBe("mcp_server");
    expect(entry!.targets).toEqual(["cursor"]);
    expect(answer.lines.join("\n")).toContain(`installed ${name} → cursor (${entry!.digest.slice(0, 12)})`);
  });

  // A3.6a: `hub_update` reinstalls a registration from the entry's own ref and name. A server whose
  // source digest moved takes the same door the skill branch does, so the config entry is replaced and
  // the lock follows the new tree — the branch this change rewires.
  // D-109 for the registration shape: the outer door asked `update` while the use case asked `install`,
  // so an update-only grant refused itself and named the other operation. Same defect as the skill
  // path, and only reachable once the tool stopped building argv.
  it("updates an mcp_server after native OS approval", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest: "b".repeat(64),
      targets: ["cursor"], provenance: { source: artifact }, server: { command: "node", args: ["server.js"] },
    }));
    const answer = await hub.call("hub_update", { name });
    expect(answer.exit).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain(`updated ${name} → cursor`);
    const config = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")) as { mcpServers: Record<string, { args?: string[] }> };
    expect(config.mcpServers[name]!.args).toEqual(["server.js"]);
  });

  it("updates an mcp_server whose source changed, through the same door as a skill", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    // A new launch changes the tree digest, which is what makes this an update rather than a no-op.
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest: "a".repeat(64),
      targets: ["cursor"], provenance: { source: artifact }, server: { command: "node", args: ["server.js"] },
    }));
    const answer = await hub.call("hub_update", { name });
    expect(answer.exit).toBe(EXIT.clean);
    const data = answer.data as { from: string[]; to: string[]; unchanged: boolean };
    expect(data.unchanged).toBe(false);
    expect(data.from).not.toEqual(data.to);
    const config = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")) as { mcpServers: Record<string, { args?: string[] }> };
    expect(config.mcpServers[name]!.args).toEqual(["server.js"]);
    const lock = JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string }[] };
    expect(lock.entries.find((e) => e.name === name)!.digest).toBe(data.to[0]);
  });
  // D-159 (QA9b C1): a lock entry that names no harness has nothing to repair into; it refused with
  // an empty destination list instead of a named sentence, and --confirm reported success writing zero.
  it("refuses repair of an untargeted lock entry (D-159)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; targets: string[] }[] };
    lock.entries[0]!.targets = [];
    writeFileSync(lockFile, JSON.stringify(lock));
    const copy = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    writeFileSync(copy, "# tampered");
    const expected = "repair needs the harnesses " + w.name + " was installed for, and the lock names none; the harnesses this hub knows are " + adapters.map((a) => a.id).join(", ");
    const cliLines: string[] = [];
    expect(await runCli(["repair", w.name, "--scope", "user", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (line) => cliLines.push(line) })).toBe(EXIT.needsHuman);
    expect(cliLines).toEqual([expected]);
    const answer = await hub.call("hub_repair", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines).toEqual([expected]);
    expect((answer.data as { error: string }).error).toBe(expected);
    expect((answer.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(readFileSync(copy, "utf8")).toBe("# tampered");

    const { home, artifact, name } = mcpFixture();
    const serverHub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await serverHub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const serverLockFile = join(home, ".installagents", "lock.json");
    const serverLock = JSON.parse(readFileSync(serverLockFile, "utf8")) as { entries: { name: string; targets: string[] }[] };
    serverLock.entries[0]!.targets = [];
    writeFileSync(serverLockFile, JSON.stringify(serverLock));
    const configFile = join(home, ".cursor", "mcp.json");
    writeFileSync(configFile, JSON.stringify({ mcpServers: {} }));
    const serverExpected = "repair needs the harnesses " + name + " was installed for, and the lock names none; the harnesses this hub knows are " + adapters.map((a) => a.id).join(", ");
    const serverAnswer = await serverHub.call("hub_repair", { name });
    expect(serverAnswer.ok).toBe(false);
    expect(serverAnswer.exit).toBe(EXIT.needsHuman);
    expect(serverAnswer.lines).toEqual([serverExpected]);
    expect((serverAnswer.data as { error: string }).error).toBe(serverExpected);
    expect((serverAnswer.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(JSON.parse(readFileSync(configFile, "utf8")).mcpServers).toEqual({});
  });
});

describe("a tool's words match its payload (C2.8)", () => {
  // C2.8: `hub_inspect` promised "an artifact's manifest" and returned the lock entry. An agent that
  // reads the description to decide what it will get is misled by it, and nothing compared the two.
  it("describes what hub_inspect actually returns", async () => {
    const w = world();
    const tools = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await tools.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    const inspect = await tools.call("hub_inspect", { name: w.name });
    const data = inspect.data as Record<string, unknown>;
    // The three fields the description may name, and the ones it must not promise.
    expect(Object.keys(data).sort()).toEqual(["entry", "rows", "trust"]);
    expect(data).not.toHaveProperty("manifest");
    const description = TOOLS.find((t) => t.name === "hub_inspect")!.description;
    expect(description).not.toContain("manifest");
  });

  // D-111: the trail said the hub is never refused over MCP. The tool stops at its own door, before the
  // use case that writes the line, so the line is the tool's — with the `by` the schema exists for.
  it("records a refusal the tool's own door made", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: denyAll });
    const refused = await deniedHub.call("hub_install", { path: w.skill, target: "codex" });
    expect(refused.exit).toBe(EXIT.needsHuman);
    const lines = readFileSync(join(w.home, ".installagents", "journal.jsonl"), "utf8").trimEnd().split("\n");
    const last = JSON.parse(lines.at(-1)!) as { verb: string; by: string; result: string; name: string };
    expect(last).toMatchObject({ verb: "refusal", by: "mcp", result: "refused", name: w.name });
  });
});

// D-124 (F4): after the source artifact is deleted, hub_update read the entry's ref through an
// unguarded readTree, so the raw StoreError reached the top-level catch and answered exit 5 with
// lines=[] — a message, no sentence naming the entry, nothing a caller can act on.
describe("D-124: hub_update, hub_list scope and not-ours exits", () => {
  it("answers a deleted source with one sentence naming the entry, exit 5, nothing written (F4)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    rmSync(w.skill, { recursive: true, force: true });
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines).toHaveLength(1);
    expect(answer.lines[0]).toContain(w.name);
    expect(answer.lines[0]).toContain("ENOENT");
    expect(answer.lines[0]?.endsWith("(ENOENT)")).toBe(true);
    expect(answer.lines[0]).not.toContain("cannot read . in the tree");
    expect(answer.lines[0]).toBe(`cannot update ${w.name}: the source at ${w.skill} cannot be read (ENOENT)`);
    expect((answer.data as { error: string }).error).toBe(answer.lines[0]);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("narrows hub_list rows to the scope it was given (F5)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    const project = await hub.call("hub_list", { scope: "project" });
    expect(project.ok).toBe(true);
    expect((project.data as { name: string; scope: string }[]).some((r) => r.name === w.name && r.scope === "project")).toBe(true);
    const user = await hub.call("hub_list", { scope: "user" });
    expect((user.data as { name: string; scope: string }[]).some((r) => r.name === w.name)).toBe(false);
  });

  it("refuses an unknown hub_list scope by name, as the CLI does (F5)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_list", { scope: "bogus" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    expect(error).toBe("unknown scope: bogus; the scopes are user, project and all");
    expect(answer.lines).toEqual([error]);
  });

  it("answers hub_remove for an unknown name with the CLI exit and words (F7)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_remove", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toBe("not ours: never-installed");
    expect(answer.lines).toEqual(["not ours: never-installed"]);
  });

  it("answers hub_repair for an unknown name with the CLI exit and words (F7)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_repair", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toBe("not ours: never-installed");
    expect(answer.lines).toEqual(["not ours: never-installed"]);
  });

  it("answers hub_update for an unknown name with the CLI exit and words (F7)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_update", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toBe("not ours: never-installed");
    expect(answer.lines).toEqual(["not ours: never-installed"]);
  });

  // D-128 (F3): an unknown inspect answers the sentence in lines as well as data.error, keeping
  // the missing exit - the refusal channel must not be empty for a plain lookup miss.
  it("answers hub_inspect for an unknown name with the sentence in lines (D-128)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_inspect", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.missing);
    expect((answer.data as { error: string }).error).toBe("no such artifact: never-installed");
    expect(answer.lines).toEqual([
      "no such artifact: never-installed",
      "note: installed lock only; source catalog/search not implemented; hub_install requires an existing local dir + explicit targets",
    ]);
  });

  // D-129 (F4 latent): an uncaught throw reaches the client in data.error only. A damaged lock
  // read inside hub_search throws out of run() into the top catch; the sentence must travel in
  // lines too, message-only, with nothing fabricated around it.
  it("answers a damaged lock in lines from the top catch, message-only (D-129)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "lock.json"), "{ not json");
    const answer = await hub.call("hub_search", { query: "" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    expect(error).toMatch(/cannot read the lock/);
    expect(answer.lines).toEqual([error]);
  });

  it("answers OS-declined remove and update with a preview, refusal line and no bytes", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const dest = join(w.home, ".agents", "skills", w.name);
    const removed = await deniedHub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(false);
    expect(removed.exit).toBe(EXIT.needsHuman);
    expect(removed.lines.length).toBeGreaterThan(1);
    expect(removed.lines.at(-1)).toBe(DENIED);
    expect(removed.lines[0]).toContain(w.name);
    expect(removed.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", preview: { destinations: [dest] } });
    expect(removed.data).not.toHaveProperty("authorize");
    expect(existsSync(join(dest, "SKILL.md"))).toBe(true);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const updated = await deniedHub.call("hub_update", { name: w.name });
    expect(updated.ok).toBe(false);
    expect(updated.exit).toBe(EXIT.needsHuman);
    expect(updated.lines.length).toBeGreaterThan(1);
    expect(updated.lines.at(-1)).toBe(DENIED);
    expect(updated.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", preview: { verb: "update", destinations: [dest] } });
    expect(updated.data).not.toHaveProperty("authorize");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(os.requests.map((r) => r.verb)).toEqual(["remove", "update"]);
  });
  // D-131 (C-1): the five sibling refusals left by the D-127..D-130 pass answer lines=[sentence],
  // first line equals data.error, exits unchanged, nothing written.
  it("answers sibling refusals in lines (D-131)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const missing = await hub.call("hub_install", { path: join(w.home, "no-such-dir"), target: "codex" });
    expect(missing.ok).toBe(false); expect(missing.exit).toBe(EXIT.needsHuman);
    // D-136: a missing path answers the CLI sentence too, superseding the MCP-only wording pinned here.
    expect((missing.data as { error: string }).error).toBe("install requires an existing directory");
    expect(missing.lines).toEqual(["install requires an existing directory"]);
    const noTarget = await hub.call("hub_install", { path: w.skill });
    expect(noTarget.exit).toBe(EXIT.needsHuman);
    expect(noTarget.lines).toEqual([(noTarget.data as { error: string }).error]);
    expect(noTarget.lines[0]).toContain("hub_install requires target");
    for (const a of adapters) expect(noTarget.lines[0]).toContain(a.id);
    const unknown = await hub.call("bogus_tool_wide" as never, {});
    expect(unknown.ok).toBe(false); expect(unknown.exit).toBe(EXIT.needsHuman);
    expect(unknown.lines).toEqual(["unknown tool bogus_tool_wide"]);
    const untargetedError = "update needs the harnesses " + w.name + " was installed for, and the lock names none; the harnesses this hub knows are " + adapters.map((a) => a.id).join(", ");
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const elsewhere = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(elsewhere.ok).toBe(false); expect(elsewhere.exit).toBe(EXIT.needsHuman);
    expect(elsewhere.lines).toEqual([(elsewhere.data as { error: string }).error]);
    expect(elsewhere.lines[0]).toContain("already installed in the user root");
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; targets: string[] }[] };
    lock.entries[0]!.targets = [];
    writeFileSync(lockFile, JSON.stringify(lock));
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const untargeted = await hub.call("hub_update", { name: w.name });
    expect(untargeted.ok).toBe(false); expect(untargeted.exit).toBe(EXIT.needsHuman);
    expect(untargeted.lines).toEqual([untargetedError]);
  });

  // D-132 (C-2): the top catch answers the bare sentence like the inner catches and the CLI,
  // with no Error prefix; an errno code, when one exists, keeps its prefix.
  it("answers the top-catch error without the Error prefix (D-132)", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "lock.json"), "{ not json");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_search", { query: "" });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    expect(error).toMatch(/cannot read the lock/);
    expect(error.startsWith("Error: ")).toBe(false);
    expect(answer.lines).toEqual([error]);
    const cliLines: string[] = [];
    expect(await runCli(["list"], { home: w.home, projectRoot: w.projectRoot, out: (line) => cliLines.push(line) })).toBe(EXIT.needsHuman);
    expect(cliLines.some((line) => line === error)).toBe(true);
  });

// D-144 (C-1): a valid-JSON wrong-shape manifest refuses, never installs as a skill.
  // D-145 (C-2): the refusal names manifest.json.
  it("refuses a wrong-shape manifest on install and update (D-144, D-145)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    writeFileSync(join(w.skill, "manifest.json"), "[]");
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(installed.ok).toBe(false); expect(installed.exit).toBe(EXIT.needsHuman);
    expect(installed.lines.join("\n")).toContain("manifest.json");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    rmSync(join(w.skill, "manifest.json"));
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({ kind: "skill", name: w.name }));
    const updated = await hub.call("hub_update", { name: w.name });
    expect(updated.ok).toBe(false); expect(updated.exit).toBe(EXIT.needsHuman);
    expect(updated.lines.join("\n")).toContain("manifest.json");
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  // D-146 (C-3/C-5): duplicate targets dedupe in MCP preview/authorize/journal and
  // from a hand-edited lock; success data.targets is the deduped list.
  it("dedupes duplicate targets in preview and from the lock (D-146)", async () => {
    const w = world();
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const preview = await deniedHub.call("hub_install", { path: w.skill, target: "codex,codex" });
    expect(preview.ok).toBe(false); expect(preview.exit).toBe(EXIT.needsHuman);
    const data = preview.data as { preview?: { targets?: string[]; target?: string } };
    expect(data.preview?.targets).toEqual(["codex"]);
    expect(data.preview?.target).toBe("codex");
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]!.detail).toContain("targets: codex");
    expect(os.requests[0]!.detail).not.toContain("codex,codex");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex,codex" });
    expect(installed.ok).toBe(true);
    expect((installed.data as { targets: string }).targets).toBe("codex");
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "codex"];
    writeFileSync(lockFile, JSON.stringify(lock));
    const removed = await deniedHub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(false);
    expect((removed.data as { preview?: { targets?: string[] } }).preview?.targets).toEqual(["codex"]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("carries the OS refusal reason in preview lines and install data", async () => {
    const w = world();
    const os = osRecorder({ approved: false, reason: "unavailable" });
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "unavailable", preview: { path: w.skill, target: "codex" } });
    expect(answer.lines).toContain("OS approval is unavailable; no new changes were applied");
    expect(answer.data).not.toHaveProperty("authorize");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  it("keeps the MCP-worded repair guard pinned (D-133)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const sentence = "hub_repair was asked for the project root, but " + w.name + " is installed only in: user";
    const refused = await hub.call("hub_repair", { name: w.name, project: true });
    expect(refused.ok).toBe(false); expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.lines).toEqual([sentence]);
    expect(refused.data).toMatchObject({ error: sentence, name: w.name, scope: "project", foundScopes: ["user"] });
  });
  it("joins refusal lines into data.error on write verbs (D-134)", async () => {
    const w = world();
    const foreign = join(w.home, ".agents/skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# foreign bytes");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const failed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(failed.ok).toBe(false); expect(failed.exit).toBe(2);
    const error = (failed.data as { error: string }).error;
    expect(error).toBe(failed.lines.join("; "));
    expect(error.startsWith("install exited")).toBe(false);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign bytes");
  });

  it("refuses a hub_remove outside the lock targets (D-135)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const answer = await hub.call("hub_remove", { name: w.name, targets: ["bogus"] });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    const sentence = "not ours: " + w.name + " is not installed for bogus; the lock names codex";
    expect(answer.lines).toEqual([sentence]);
    expect(answer.data).toMatchObject({ error: sentence });
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("answers a file path with the existing-directory sentence (D-136)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const filePath = join(w.home, "a-file");
    writeFileSync(filePath, "not a directory");
    const fromFile = await hub.call("hub_install", { path: filePath, target: "codex" });
    expect(fromFile.ok).toBe(false); expect(fromFile.exit).toBe(EXIT.needsHuman);
    expect(fromFile.lines).toEqual(["install requires an existing directory"]);
    const missing = await hub.call("hub_install", { path: w.home + "/no-such-dir", target: "codex" });
    expect(missing.lines).toEqual(["install requires an existing directory"]);
  });

  it("names only the first unknown harness (D-137)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: w.skill, target: "bogus,alsono" });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines).toEqual(["unknown harness: bogus"]);
  });


  // D-139 (C1): a no-grant narrowed remove previews only the narrowed destinations and
  // authorises only them. An empty or blank target list refuses before any dialog; only an
  // absent list removes from every target.
  it("narrows the remove preview, refuses an empty target list, and removes every target when absent (D-139)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex,cursor" })).exit).toBe(EXIT.clean);
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const preview = await deniedHub.call("hub_remove", { name: w.name, targets: ["cursor"] });
    expect(preview.ok).toBe(false); expect(preview.exit).toBe(EXIT.needsHuman);
    const data = preview.data as { preview?: { targets?: string[]; destinations?: string[] } };
    expect(data.preview?.targets).toEqual(["cursor"]);
    expect(data.preview?.destinations).toEqual([join(w.home, ".cursor", "skills", w.name)]);
    expect(preview.data).not.toHaveProperty("authorize");
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]!.detail).toContain("targets: cursor");
    expect(os.requests[0]!.detail).not.toContain("codex");
    expect(existsSync(join(w.home, ".cursor", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    for (const targets of [[""], []]) {
      const blank = await deniedHub.call("hub_remove", { name: w.name, targets });
      expect(blank.ok).toBe(false); expect(blank.exit).toBe(EXIT.needsHuman);
      expect(blank.lines.join("\n")).toContain("the target list is empty; name a harness, or leave it out to remove from all");
      expect(os.requests).toHaveLength(1);
      expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
      expect(existsSync(join(w.home, ".cursor", "skills", w.name, "SKILL.md"))).toBe(true);
    }
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true); expect(removed.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(existsSync(join(w.home, ".cursor", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // Planning every root before any dialog or write means a later unreadable manifest blocks the update everywhere.
  it("refuses a two-root update before planning the dialog when a later manifest is unreadable", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll })).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const projRef = mkdtempSync(join(tmpdir(), "proj-ref-"));
    writeFileSync(join(projRef, "SKILL.md"), "# changed");
    writeFileSync(join(w.home, "real-manifest.json"), "{}");
    const { symlinkSync } = await import("node:fs");
    symlinkSync(join(w.home, "real-manifest.json"), join(projRef, "manifest.json"));
    const projLock = join(w.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(projLock, "utf8")) as { entries: { ref: string }[] };
    lock.entries[0]!.ref = projRef;
    writeFileSync(projLock, JSON.stringify(lock));
    const os = osRecorder();
    const watched = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const userLockBefore = readFileSync(join(w.home, ".installagents", "lock.json"), "utf8");
    const answer = await watched.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toMatch(/manifest/);
    expect(answer.lines.join("\n")).not.toContain("updated");
    expect((answer.data as { error: string }).error).toBe(answer.lines.join("; "));
    expect(os.requests).toHaveLength(0);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(userLockBefore);
  });


  // D-142 (C1): duplicate install targets install once cleanly - no phantom lock entry.
  it("installs duplicate targets once cleanly (D-142)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex,codex" });
    expect(installed.ok).toBe(true); expect(installed.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    const verified = await hub.call("hub_verify");
    expect(verified.ok).toBe(true); expect(verified.exit).toBe(EXIT.clean);
  });

  // D-143 (C2): a broken-JSON manifest refuses install and update naming manifest.json.
  it("refuses a broken-JSON manifest on install and update (D-143)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    writeFileSync(join(w.skill, "manifest.json"), "{");
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(installed.ok).toBe(false); expect(installed.exit).toBe(EXIT.needsHuman);
    expect(installed.lines.join("\n")).toContain("manifest.json");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    rmSync(join(w.skill, "manifest.json"));
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    writeFileSync(join(w.skill, "manifest.json"), "{");
    const updated = await hub.call("hub_update", { name: w.name });
    expect(updated.ok).toBe(false); expect(updated.exit).toBe(EXIT.needsHuman);
    expect(updated.lines.join("\n")).toContain("manifest.json");
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });


  // D-152: hub_doctor names an unreadable stored server blob instead of aborting.
  it("names an unreadable stored server blob in hub_doctor (D-152)", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const record = JSON.parse(readFileSync(join(home, ".installagents", "store", "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    chmodSync(blob, 0o000);
    try {
      const answer = await hub.call("hub_doctor");
      const out = answer.lines.join("\n");
      expect(answer.ok).toBe(false);
      expect(out).toContain(name);
      expect(out).toMatch(/cannot read the blob|EACCES/);
    } finally { chmodSync(blob, 0o600); }
  });
  // D-153: hub_repair does not ask for confirmation when confirmation cannot change the refusal.
  it("does not set needsConfirmation for a server whose store cannot replay (D-153)", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const record = JSON.parse(readFileSync(join(home, ".installagents", "store", "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    chmodSync(blob, 0o600);
    writeFileSync(blob, "[]");
    const refused = await hub.call("hub_repair", { name });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("cannot replay");
    expect((refused.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    const doctor = await hub.call("hub_doctor");
    expect(doctor.lines.join("\n")).not.toContain(`run repair ${name}`);
    expect(doctor.lines.join("\n")).toContain("reinstall");
  });

  // D-160: the MCP read tools and hub_repair answer an unreadable store/trees directory with one
  // named EACCES sentence at exit 5, never drift, reinstall advice or a stack.
  it("names an unreadable store or trees directory across hub_list, hub_verify, hub_doctor and hub_repair (D-160)", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const store = join(home, ".installagents", "store");
    for (const victim of [join(store, "trees"), store]) {
      chmodSync(victim, 0o000);
      try {
        for (const [tool, args] of [["hub_list", {}], ["hub_verify", {}], ["hub_doctor", {}], ["hub_repair", { name }]] as const) {
          const answer = await hub.call(tool, args);
          const out = answer.lines.join("\n");
          expect(answer.ok).toBe(false);
          expect(answer.exit).toBe(EXIT.needsHuman);
          expect(out).toMatch(/cannot read the tree record/);
          expect(out).toMatch(/EACCES/);
          expect(out).not.toMatch(/reinstall|drift:/);
        }
      } finally { chmodSync(victim, 0o700); }
    }
  });

  // D-162: an unreadable store root answers hub_repair with the same named sentence as the CLI.
  it("names an unreadable store root in hub_repair without a double prefix (D-162)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    chmodSync(store, 0o000);
    try {
      const answer = await hub.call("hub_repair", { name: w.name });
      const out = answer.lines.join("\n");
      expect(answer.ok).toBe(false);
      expect(answer.exit).toBe(EXIT.needsHuman);
      expect(out).toMatch(/cannot check/);
      expect(out).toMatch(/EACCES/);
      expect(out).not.toMatch(/EACCES: EACCES/);
    } finally { chmodSync(store, 0o700); }
  });

  // D-163: hub_inspect refuses an unreadable metadata directory instead of answering metadata unavailable.
  it("names an unreadable metadata directory in hub_inspect (D-163)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const meta = join(w.home, ".installagents", "store", "meta");
    chmodSync(meta, 0o000);
    try {
      const answer = await hub.call("hub_inspect", { name: w.name });
      const out = answer.lines.join("\n");
      expect(answer.ok).toBe(false);
      expect(answer.exit).toBe(EXIT.needsHuman);
      expect(out).toMatch(/cannot read the metadata record/);
      expect(out).toMatch(/EACCES/);
      expect(JSON.stringify(answer.data)).not.toContain("metadata unavailable");
    } finally { chmodSync(meta, 0o700); }
  });

  // D-164: hub_repair refuses unknown-only targets and config-less server targets before confirmation.
  it("refuses unknown-only and config-less repair targets over MCP (D-164)", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const lockPath = join(home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const unknown = await hub.call("hub_repair", { name });
    expect(unknown.ok).toBe(false);
    expect(unknown.exit).toBe(EXIT.needsHuman);
    expect(unknown.lines.join("\n")).toMatch(/unknown harness/);
    expect((unknown.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    lock.entries[0]!.targets = ["dsh"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const noConfig = await hub.call("hub_repair", { name });
    const out = noConfig.lines.join("\n");
    expect(noConfig.ok).toBe(false);
    expect(noConfig.exit).toBe(EXIT.needsHuman);
    expect(out).toMatch(/MCP config file/);
    expect(out).not.toMatch(/would repair|repaired /);
    expect((noConfig.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    writeFileSync(lockPath, original);
    const restored = await hub.call("hub_repair", { name });
    expect(restored.ok).toBe(true);
    expect(restored.lines).toContain(`repaired ${name}`);
  });

  // D-165: a mixed lock is judged by the harnesses repair actually resolves, not by phantom targets.
  it("repairs a mixed lock without naming phantom targets (D-165)", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const lockPath = join(home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["cursor", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const repaired = await hub.call("hub_repair", { name });
    const out = repaired.lines.join("\n");
    expect(repaired.ok).toBe(true);
    expect(repaired.exit).toBe(EXIT.clean);
    expect((repaired.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(out).toContain(`repaired ${name}`);
    expect(out).not.toContain("bogus");
    const journal = readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n");
    expect(JSON.parse(journal.at(-1)!) as unknown).toMatchObject({ verb: "repair", targets: ["cursor"] });
  });

  // D-166: a corrupt stored manifest is an unreadable row, not a drifted config; list, verify, doctor and repair agree.
  it("reports an unparseable stored server manifest as unreadable across MCP tools (D-166)", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const record = JSON.parse(readFileSync(join(home, ".installagents", "store", "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    chmodSync(blob, 0o600);
    writeFileSync(blob, "{ broken");
    const listed = await hub.call("hub_list");
    const row = (listed.data as { name: string; harness: string; state: string; reason?: string }[]).find((r) => r.name === name && r.harness === "cursor");
    expect(row?.state).toBe("unreadable");
    expect(row?.reason).toContain(blob);
    expect(row?.reason).toMatch(/does not match the digest/);
    const checked = await hub.call("hub_verify");
    expect(checked.ok).toBe(false);
    expect(checked.exit).toBe(EXIT.missing);
    expect(checked.lines.join("\n")).toContain(`unreadable: ${name} @ cursor`);
    expect(checked.lines.join("\n")).not.toMatch(/^drift:/m);
    const doctor = await hub.call("hub_doctor");
    expect(doctor.ok).toBe(false);
    expect(doctor.lines.join("\n")).toContain("reinstall");
    expect(doctor.lines.join("\n")).not.toContain(`run repair ${name}`);
    const refused = await hub.call("hub_repair", { name });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("cannot replay");
    expect((refused.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
  });

  it("reports an unreadable config as a named error across MCP tools (D-168)", async () => {
    const { home } = mcpFixture();
    const file = join(home, ".codex", "config.toml");
    mkdirSync(join(home, ".codex"), { recursive: true });
    writeFileSync(file, '[mcp_servers.x]\ncommand = "node"\n');
    chmodSync(file, 0o000);
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    try {
      for (const tool of ["hub_list", "hub_doctor"] as const) {
        const answer = await hub.call(tool);
        const error = (answer.data as { error?: string }).error;
        expect(answer.ok).toBe(false);
        expect(answer.exit).toBe(EXIT.needsHuman);
        expect(error).toContain(`cannot read the config at ${file}: EACCES`);
        expect(answer.lines.join("\n")).toContain(`cannot read the config at ${file}: EACCES`);
        expect(answer.lines.join("\n")).not.toMatch(/Error:|at readFileSync/);
      }
    } finally {
      chmodSync(file, 0o600);
    }
  });

});

describe("remove and write error parity", () => {
  const installCodexServer = async () => {
    const fixture = mcpFixture();
    const hub = createHubTools({ home: fixture.home, projectRoot: fixture.home , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: fixture.artifact, target: "codex" })).exit).toBe(EXIT.clean);
    return { ...fixture, hub };
  };
  const journalEvents = (home: string) => readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string; targets?: string[] });

  it("filters phantom skill targets before the MCP remove plan, prompt and journal (D-171)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const preview = await deniedHub.call("hub_remove", { name: w.name });
    const data = preview.data as { preview?: { targets?: string[] } };
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(data.preview?.targets).toEqual(["codex"]);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]!.detail).toContain("targets: codex");
    expect(JSON.stringify(os.requests[0])).not.toContain("bogus");
    expect(preview.lines.join("\n")).not.toContain("bogus");
    expect(journalEvents(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(journalEvents(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
  });

  it("filters phantom server targets before the MCP remove preview (D-171)", async () => {
    const f = await installCodexServer();
    const lockPath = join(f.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["dsh", "bogus", "codex"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: f.home, projectRoot: f.home, approveOs: os.approveOs });
    const preview = await deniedHub.call("hub_remove", { name: f.name });
    const data = preview.data as { preview?: { targets?: string[]; destinations?: string[] } };
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(data.preview?.targets).toEqual(["codex"]);
    expect(data.preview?.destinations).toEqual([join(f.home, ".codex", "config.toml")]);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]!.detail!.join("\n")).not.toMatch(/dsh|bogus/);
    expect(JSON.stringify(os.requests[0])).not.toMatch(/dsh|bogus/);
    expect(preview.lines.join("\n")).not.toMatch(/dsh|bogus/);
  });

  it("refuses a missing server manifest before the MCP remove door and journals no refusal (D-171)", async () => {
    const f = await installCodexServer();
    const lock = JSON.parse(readFileSync(join(f.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const tree = JSON.parse(readFileSync(join(f.home, ".installagents", "store", "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(f.home, ".installagents", "store", "blobs", tree.find((e) => e.path === "manifest.json")!.digest!);
    rmSync(blob);
    const before = journalEvents(f.home).length;
    const answer = await f.hub.call("hub_remove", { name: f.name });
    const out = answer.lines.join("\n");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(out).toContain("the store cannot replay " + f.name);
    expect(out).toContain("reinstall it from the original source with installagents install --force --confirm after removing any unowned manual entry");
    expect(out).toContain("manually remove " + f.name);
    expect(readFileSync(join(f.home, ".codex", "config.toml"), "utf8")).toContain(f.name);
    expect(journalEvents(f.home).length).toBe(before);
  });

  it("refuses to remove a server whose config entry is absent, in MCP too (D-173)", async () => {
    const f = await installCodexServer();
    const config = join(f.home, ".codex", "config.toml");
    writeFileSync(config, "\n");
    const lockPath = join(f.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const before = journalEvents(f.home).length;
    const answer = await f.hub.call("hub_remove", { name: f.name });
    const out = answer.lines.join("\n");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(out).toContain("not ours: " + f.name + " is not in " + config);
    expect(out).not.toContain("would remove");
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(config, "utf8")).toBe("\n");
    expect(journalEvents(f.home).length).toBe(before);
  });

  it("names a read-only config write failure in MCP repair without a stack (D-172)", async () => {
    const f = await installCodexServer();
    const config = join(f.home, ".codex", "config.toml");
    writeFileSync(config, "\n");
    const dir = join(f.home, ".codex");
    chmodSync(dir, 0o500);
    try {
      const answer = await f.hub.call("hub_repair", { name: f.name });
      const out = answer.lines.join("\n");
      const error = (answer.data as { error?: string }).error;
      expect(answer.ok).toBe(false);
      expect(answer.exit).toBe(EXIT.needsHuman);
      expect(error).toContain("cannot write the config for " + f.name + " at " + config + " (EACCES)");
      expect(out).not.toContain("Permission denied");
      expect(out).not.toMatch(/at copyFileSync|at writeFileSync/);
      expect(readFileSync(config, "utf8")).toBe("\n");
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("skill remove preflight parity", () => {
  const journalEvents = (home: string) => readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string; targets?: string[] });
  const installDemo = async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    return { ...w, hub, dest: join(w.home, ".agents", "skills", w.name) };
  };

  it("refuses a foreign skill destination before the MCP remove door and journals nothing (D-174)", async () => {
    const w = await installDemo();
    writeFileSync(join(w.dest, "foreign.txt"), "not the hub's\n");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const before = journalEvents(w.home).length;
    const answer = await w.hub.call("hub_remove", { name: w.name });
    const data = answer.data as { needsConfirmation?: boolean; authorize?: string };
    const out = answer.lines.join("\n");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(data.needsConfirmation).not.toBe(true);
    expect(data.authorize).toBeUndefined();
    expect(out).toContain("refused: " + w.dest + " holds files the hub never wrote; pass --force to replace it, or move it aside");
    expect(out).not.toContain("would remove");
    expect(journalEvents(w.home).length).toBe(before);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(join(w.dest, "foreign.txt"), "utf8")).toBe("not the hub's\n");
    const granted = await w.hub.call("hub_remove", { name: w.name });
    expect(granted.ok).toBe(false);
    expect(granted.exit).toBe(EXIT.needsHuman);
    expect((granted.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(granted.lines.join("\n")).toContain("refused: " + w.dest + " holds files the hub never wrote");
    expect(journalEvents(w.home).length).toBe(before);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(join(w.dest, "foreign.txt"), "utf8")).toBe("not the hub's\n");
  });

  it("refuses an unreadable unrecorded skill destination before the MCP remove door (D-174)", async () => {
    const w = await installDemo();
    rmSync(join(w.home, ".installagents", "state.json"));
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const before = journalEvents(w.home).length;
    chmodSync(w.dest, 0o000);
    try {
      const answer = await w.hub.call("hub_remove", { name: w.name });
      const data = answer.data as { needsConfirmation?: boolean; authorize?: string };
      const out = answer.lines.join("\n");
      expect(answer.ok).toBe(false);
      expect(answer.exit).toBe(EXIT.needsHuman);
      expect(data.needsConfirmation).not.toBe(true);
      expect(data.authorize).toBeUndefined();
      expect(out).toContain("not ours: " + w.dest + " is not a destination the hub recorded");
      expect(out).toContain("EACCES");
      expect(out).not.toContain("would remove");
      expect(journalEvents(w.home).length).toBe(before);
      expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    } finally {
      chmodSync(w.dest, 0o700);
    }
  });

  it("warns about an edited owned skill before the MCP declined remove preview (D-174)", async () => {
    const w = await installDemo();
    writeFileSync(join(w.dest, "SKILL.md"), "# edited by the person\n");
    const before = journalEvents(w.home).length;
    const warning = "replacing " + w.dest + ": 1 file(s) that differ from the copy this write makes";
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const deniedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const preview = await deniedHub.call("hub_remove", { name: w.name });
    const data = preview.data as { needsConfirmation?: boolean; approval?: string; preview?: { destinations?: string[] } };
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(data.needsConfirmation).toBe(true);
    expect(data.approval).toBe("cancelled");
    expect(preview.data).not.toHaveProperty("authorize");
    expect(data.preview?.destinations).toEqual([w.dest]);
    expect(preview.lines[0]).toBe(warning);
    expect(preview.lines.at(-1)).toBe(DENIED);
    expect(os.requests).toHaveLength(1);
    expect(journalEvents(w.home).length).toBe(before + 1);
    expect(journalEvents(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    const removed = await w.hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    expect(removed.lines[0]).toBe(warning);
    expect(removed.lines.join("\n")).toContain("removed " + w.name + " from: " + w.dest);
    expect(existsSync(w.dest)).toBe(false);
    expect(journalEvents(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
  });

  it("refuses a stale symlink before the MCP remove door (D-180)", async () => {
    const w = await installDemo();
    const legacy = join(w.home, ".claude", "skills", w.name);
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(w.dest, legacy);
    const statePath = join(w.home, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { auth?: unknown; records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === w.dest)!;
    state.records.push({ ...record, target: legacy });
    delete state.auth; // legacy unsigned user state fixture; project state may not be unsigned
    writeFileSync(statePath, JSON.stringify(state));
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const stateBefore = readFileSync(statePath, "utf8");
    const before = journalEvents(w.home).length;
    const answer = await w.hub.call("hub_remove", { name: w.name });
    const data = answer.data as { needsConfirmation?: boolean; authorize?: string };
    const out = answer.lines.join("\n");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(data.needsConfirmation).not.toBe(true);
    expect(data.authorize).toBeUndefined();
    expect(out).toContain("refused: " + legacy + " is a symbolic link");
    expect(out).not.toContain("would remove");
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(statePath, "utf8")).toBe(stateBefore);
    expect(journalEvents(w.home).length).toBe(before);
  });
});

describe("QA hardening: MCP prechecks and corrupt manifest", () => {
  it("refuses an mcp_server target with no config before the door and writes nothing", async () => {
    const { home, artifact } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home , approveOs: approveAll });
    const answer = await hub.call("hub_install", { path: artifact, target: "dsh" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toBe("dsh has no MCP config file this hub can write");
    expect(answer.lines).toEqual(["dsh has no MCP config file this hub can write"]);
    expect(existsSync(join(home, ".installagents", "lock.json"))).toBe(false);
    const mixed = await hub.call("hub_install", { path: artifact, target: "cursor,dsh" });
    expect(mixed.exit).toBe(EXIT.needsHuman);
    expect(existsSync(join(home, ".installagents", "lock.json"))).toBe(false);
    const control = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(control.ok).toBe(true);
  });

describe("Stage 4 MCP update contract", () => {
  it("hub_update adds requested targets as a union in every root and leaves other copies owned and removable", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const terminal = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], terminal)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--project", "--target", "codex", "--confirm"], terminal)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const updated = await hub.call("hub_update", { name: w.name, targets: ["claude-code"] });
    expect(updated.ok, updated.lines.join("\n")).toBe(true);
    expect(updated.exit).toBe(EXIT.clean);
    expect(updated.data).toMatchObject({ name: w.name, unchanged: false });
    expect((updated.data as { from: string[] }).from).toHaveLength(2);
    expect((updated.data as { to: string[] }).to).toHaveLength(2);
    for (const root of [w.home, w.projectRoot]) {
      const lock = JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
      expect(lock.entries.find((e) => e.name === w.name)?.targets).toEqual(["codex", "claude-code"]);
      expect(readFileSync(join(root, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
      expect(readFileSync(join(root, ".claude", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
    }
    const removed = await hub.call("hub_remove", { name: w.name, targets: ["claude-code"] });
    expect(removed.ok, removed.lines.join("\n")).toBe(true);
    for (const root of [w.home, w.projectRoot]) {
      const lock = JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
      expect(lock.entries.find((e) => e.name === w.name)?.targets).toEqual(["codex"]);
      expect(existsSync(join(root, ".claude", "skills", w.name))).toBe(false);
      expect(readFileSync(join(root, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
    }
  });

  it("hub_update keeps recorded targets when targets is omitted and rejects duplicate or unknown requested targets", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    for (const bad of [["codex", "codex"], ["codex", "not-a-harness"], ["codex", "claude-code", "claude-code"]]) {
      const refused = await hub.call("hub_update", { name: w.name, targets: bad });
      expect(refused.ok).toBe(false);
      expect(refused.exit).toBe(EXIT.needsHuman);
      expect(existsSync(join(w.home, ".claude", "skills", w.name))).toBe(false);
    }
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    const unchanged = await hub.call("hub_update", { name: w.name });
    expect(unchanged.ok).toBe(true);
    expect(unchanged.data).toMatchObject({ name: w.name, unchanged: false });
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    expect(lock.entries.find((e) => e.name === w.name)?.targets).toEqual(["codex"]);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
    const journal = readFileSync(join(w.home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string });
    expect(journal.at(-1)?.verb).toBe("update");
  });

  it("reports completed, pending and partial on a mid-loop write failure, then retries idempotently across both roots", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const terminal = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], terminal)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--project", "--target", "codex", "--confirm"], terminal)).toBe(EXIT.clean);
    const lockDigest = (root: string): string => {
      const lock = JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string }[] };
      return lock.entries.find((e) => e.name === w.name)!.digest;
    };
    const userBefore = lockDigest(w.home);
    const projectBefore = lockDigest(w.projectRoot);
    const userDest = join(w.home, ".agents", "skills", w.name);
    const projectDest = join(w.projectRoot, ".agents", "skills", w.name);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v3");
    // The plan succeeds; the project write fails only after the user root has been updated.
    const projectSkills = join(w.projectRoot, ".agents", "skills");
    const approver: OsApprover = async () => {
      chmodSync(projectSkills, 0o500);
      return { approved: true };
    };
    const guardedHub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approver });
    let partial: Awaited<ReturnType<typeof hub.call>>;
    try {
      partial = await guardedHub.call("hub_update", { name: w.name });
    } finally {
      chmodSync(projectSkills, 0o700);
    }
    expect(partial.ok).toBe(false);
    expect(partial.exit).not.toBe(EXIT.clean);
    const userAfter = lockDigest(w.home);
    expect(userAfter).not.toBe(userBefore);
    expect(lockDigest(w.projectRoot)).toBe(projectBefore);
    expect(partial.data).toMatchObject({
      name: w.name,
      scope: "project",
      partial: true,
      completed: [{ scope: "user", from: userBefore, to: userAfter, unchanged: false }],
      pending: ["project"],
    });
    expect((partial.data as { error: string }).error).toBe(partial.lines.join("; "));
    expect(partial.lines.join("\n")).toMatch(new RegExp(`^updated ${w.name} → codex \\([0-9a-f]{12}\\)$`, "m"));
    expect(readFileSync(join(userDest, "SKILL.md"), "utf8")).toBe("# demo v3");
    expect(readFileSync(join(projectDest, "SKILL.md"), "utf8")).toBe("# demo");
    const retry = await hub.call("hub_update", { name: w.name });
    expect(retry.ok, retry.lines.join("\n")).toBe(true);
    expect(retry.exit).toBe(EXIT.clean);
    expect(retry.data).toMatchObject({ name: w.name, from: [userAfter, projectBefore], to: [userAfter, userAfter], unchanged: false });
    expect(retry.lines.join("\n")).toMatch(new RegExp(`^unchanged ${w.name} \\([0-9a-f]{12}\\)$`, "m"));
    expect(lockDigest(w.home)).toBe(userAfter);
    expect(lockDigest(w.projectRoot)).toBe(userAfter);
    expect(readFileSync(join(userDest, "SKILL.md"), "utf8")).toBe("# demo v3");
    expect(readFileSync(join(projectDest, "SKILL.md"), "utf8")).toBe("# demo v3");
  });

  it("omits partial when the first scope fails and lists every remaining scope as pending", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    const terminal = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], terminal)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--project", "--target", "codex", "--confirm"], terminal)).toBe(EXIT.clean);
    const lockText = (root: string): string => readFileSync(join(root, ".installagents", "lock.json"), "utf8");
    const userLock = lockText(w.home);
    const projectLock = lockText(w.projectRoot);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v4");
    writeFileSync(join(w.home, ".agents", "skills", w.name, "foreign.txt"), "foreign");
    const failed = await hub.call("hub_update", { name: w.name });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(EXIT.conflict);
    const data = failed.data as { completed: unknown[]; pending: string[]; partial?: boolean };
    expect(data.completed).toEqual([]);
    expect(data.pending).toEqual(["user", "project"]);
    expect(data.partial).toBeUndefined();
    expect(failed.lines.join("\n")).not.toMatch(new RegExp(`^updated ${w.name}`, "m"));
    expect(lockText(w.home)).toBe(userLock);
    expect(lockText(w.projectRoot)).toBe(projectLock);
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });
});

  it("names the entry and scope when hub_update finds a corrupt manifest", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot , approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "manifest.json"), "{ not json");
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ name: w.name, scope: "user" });
    expect((answer.data as { error: string }).error).toBe(answer.lines.join("; "));
    expect(answer.lines.join("\n")).toContain("manifest.json");
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });
});

describe("OS approval at call time across write verbs", () => {
  it("asks once for install and blocks the write when the source changes during the dialog", async () => {
    const w = world();
    // Establish a state root first so the refusal is journaled; a fresh home would stay untouched.
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "SKILL.md"), "# seed");
    expect((await createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll }).call("hub_install", { path: seed, target: "codex" })).exit).toBe(EXIT.clean);
    let prompts = 0;
    const approver: OsApprover = async () => {
      prompts++;
      writeFileSync(join(w.skill, "SKILL.md"), "# changed during the dialog");
      return { approved: true };
    };
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approver });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(prompts).toBe(1);
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const data = answer.data as { needsConfirmation: boolean; reason: string; error: string; planDigest: string };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed" });
    expect(data.error).toContain("plan changed");
    expect(data.planDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(answer.lines).toEqual([data.error]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    const journal = readFileSync(join(w.home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string; targets?: string[] });
    expect(journal.at(-1)).toMatchObject({ verb: "refusal", name: w.name, targets: ["codex"] });
  });

  it("asks once for a multi-root remove and blocks every root when one approved digest changes", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const cliDeps = { ...base, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    const requests: OsApprovalRequest[] = [];
    const approver: OsApprover = async (request) => {
      requests.push(request);
      if (request.verb === "remove") {
        const lockFile = join(w.projectRoot, ".installagents", "lock.json");
        const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; targets: string[] }[] };
        lock.entries.find((e) => e.name === w.name)!.targets = ["codex", "claude-code"];
        writeFileSync(lockFile, JSON.stringify(lock));
      }
      return { approved: true };
    };
    const hub = createHubTools({ ...base, approveOs: approver });
    const answer = await hub.call("hub_remove", { name: w.name });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ verb: "remove", name: w.name, scope: "all" });
    expect(requests[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const data = answer.data as {
      needsConfirmation: boolean; reason: string; error: string; planDigest: string;
      preview: { plans: { scope: string; planDigest: string; targets: string[]; destinations: string[] }[]; targets: string[]; destinations: string[] };
    };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed" });
    expect(data.error).toContain("plan changed");
    expect(data.planDigest).not.toBe(requests[0]!.digest);
    expect(data.planDigest).toBe(planDigest({ verb: "remove", name: w.name, plans: data.preview.plans.map((p) => ({ scope: p.scope, planDigest: p.planDigest })) }));
    expect(data.preview.plans.find((p) => p.scope === "project")!.targets).toEqual(["codex", "claude-code"]);
    expect(data.preview.targets).toEqual([...new Set(data.preview.plans.flatMap((p) => p.targets))]);
    expect(data.preview.destinations).toEqual([...new Set(data.preview.plans.flatMap((p) => p.destinations))]);
    expect(answer.lines).toEqual([data.error]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    for (const root of [w.home, w.projectRoot]) {
      const journal = readFileSync(join(root, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string });
      expect(journal.some((e) => e.verb === "refusal" && e.name === w.name)).toBe(true);
    }
  });

  it("blocks a multi-root update when the project plan digest changes during the OS dialog", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const cliDeps = { ...base, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const requests: OsApprovalRequest[] = [];
    const approver: OsApprover = async (request) => {
      requests.push(request);
      if (request.verb === "update") {
        const lockFile = join(w.projectRoot, ".installagents", "lock.json");
        const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; targets: string[] }[] };
        lock.entries.find((e) => e.name === w.name)!.targets = ["codex", "claude-code"];
        writeFileSync(lockFile, JSON.stringify(lock));
      }
      return { approved: true };
    };
    const hub = createHubTools({ ...base, approveOs: approver });
    const answer = await hub.call("hub_update", { name: w.name });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ verb: "update", name: w.name, scope: "all" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const data = answer.data as {
      needsConfirmation: boolean; reason: string; error: string; planDigest: string; from: string[]; to: string[];
      preview: { plans: { scope: string; planDigest: string; targets: string[]; destinations: string[] }[]; targets: string[]; destinations: string[]; from: string[]; to: string[] };
    };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed" });
    expect(data.error).toContain("plan changed");
    expect(data.planDigest).not.toBe(requests[0]!.digest);
    expect(data.planDigest).toBe(planDigest({ verb: "update", name: w.name, plans: data.preview.plans.map((p) => ({ scope: p.scope, planDigest: p.planDigest })) }));
    expect(data.preview.from).toEqual(data.from);
    expect(data.preview.to).toEqual(data.to);
    expect(data.preview.targets).toEqual([...new Set(data.preview.plans.flatMap((p) => p.targets))]);
    expect(data.preview.destinations).toEqual([...new Set(data.preview.plans.flatMap((p) => p.destinations))]);
    const projectFresh = data.preview.plans.find((p) => p.scope === "project")!;
    expect(projectFresh.targets).toEqual(["codex", "claude-code"]);
    expect(projectFresh.planDigest).not.toBe(requests[0]!.detail!.find((line) => line.startsWith("scope project: plan digest "))!.split(" ").at(-1));
    expect(answer.lines).toEqual([data.error]);
    for (const root of [w.home, w.projectRoot]) {
      expect(readFileSync(join(root, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
      expect(existsSync(join(root, ".claude", "skills", w.name))).toBe(false);
      const journal = readFileSync(join(root, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string });
      expect(journal.some((e) => e.verb === "refusal" && e.name === w.name)).toBe(true);
    }
    const userLock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    expect(userLock.entries.find((e) => e.name === w.name)?.targets).toEqual(["codex"]);
  });

  it("drops a moving root from a changed-plan preview when it becomes unchanged during the dialog", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const cliDeps = { ...base, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const requests: OsApprovalRequest[] = [];
    let projectUpdated: Awaited<ReturnType<typeof updateArtifact>> | undefined;
    const approver: OsApprover = async (request) => {
      requests.push(request);
      if (request.verb === "update") projectUpdated = await updateArtifact(adapters, base, "project", { name: w.name, approved: true, force: false });
      return { approved: true };
    };
    const answer = await createHubTools({ ...base, approveOs: approver }).call("hub_update", { name: w.name });
    expect(projectUpdated?.code, projectUpdated?.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const data = answer.data as {
      needsConfirmation: boolean; reason: string; error: string; planDigest: string; from: string[]; to: string[];
      preview: { plans: { scope: string; planDigest: string; targets: string[] }[]; from: string[]; to: string[]; targets: string[] };
    };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed" });
    expect(data.error).toContain("plan changed");
    expect(data.planDigest).not.toBe(requests[0]!.digest);
    expect(data.preview.plans.map((p) => p.scope)).toEqual(["user"]);
    expect(data.planDigest).toBe(planDigest({ verb: "update", name: w.name, plans: data.preview.plans.map((p) => ({ scope: p.scope, planDigest: p.planDigest })) }));
    expect(data.preview.from).toEqual(data.from);
    expect(data.preview.to).toEqual(data.to);
    expect(data.preview.targets).toEqual(["codex"]);
    expect(data.from.filter((digest, i) => digest === data.to[i])).toHaveLength(1);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
  });

  it("rechecks a previously unchanged root and refuses when it starts moving during the dialog", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const cliDeps = { ...base, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect((await updateArtifact(adapters, base, "project", { name: w.name, approved: true, force: false })).code).toBe(EXIT.clean);
    const requests: OsApprovalRequest[] = [];
    const approver: OsApprover = async (request) => {
      requests.push(request);
      if (request.verb === "update") writeFileSync(join(w.skill, "SKILL.md"), "# demo v3");
      return { approved: true };
    };
    const answer = await createHubTools({ ...base, approveOs: approver }).call("hub_update", { name: w.name });
    expect(requests).toHaveLength(1);
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const data = answer.data as {
      needsConfirmation: boolean; reason: string; error: string; planDigest: string; from: string[]; to: string[];
      preview: { plans: { scope: string; planDigest: string }[]; from: string[]; to: string[] };
    };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed" });
    expect(data.error).toContain("plan changed");
    expect(data.preview.plans.map((p) => p.scope)).toEqual(["user", "project"]);
    expect(data.planDigest).not.toBe(requests[0]!.digest);
    expect(data.planDigest).toBe(planDigest({ verb: "update", name: w.name, plans: data.preview.plans.map((p) => ({ scope: p.scope, planDigest: p.planDigest })) }));
    expect(data.from).toHaveLength(2);
    expect(data.from).not.toEqual(data.to);
    expect(data.preview.from).toEqual(data.from);
    expect(data.preview.to).toEqual(data.to);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
    for (const root of [w.home, w.projectRoot]) {
      const journal = readFileSync(join(root, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string });
      expect(journal.some((e) => e.verb === "refusal" && e.name === w.name)).toBe(true);
    }
  });

  it("refuses when a previously unchanged root drifts while the dialog is open", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const cliDeps = { ...base, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect((await updateArtifact(adapters, base, "project", { name: w.name, approved: true, force: false })).code).toBe(EXIT.clean);
    const projectCopy = join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md");
    const userCopy = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const approver: OsApprover = async () => {
      writeFileSync(projectCopy, "# local edit");
      return { approved: true };
    };
    const answer = await createHubTools({ ...base, approveOs: approver }).call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.drift);
    expect(answer.lines.join("\n")).toContain("drift:");
    expect(readFileSync(userCopy, "utf8")).toBe("# demo");
    expect(readFileSync(projectCopy, "utf8")).toBe("# local edit");
  });

  it("discloses recovery of an interrupted transaction in the MCP preview before a denied dialog", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const cliDeps = { ...base, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const blocker = join(w.home, ".installagents", `lock.json.${process.pid}.tmp`);
    mkdirSync(blocker);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.needsHuman);
    rmSync(blocker, { recursive: true, force: true });
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v3");
    const requests: OsApprovalRequest[] = [];
    const answer = await createHubTools({ ...base, approveOs: async (request) => {
      requests.push(request);
      return { approved: false, reason: "cancelled" };
    } }).call("hub_update", { name: w.name });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.detail?.join("\n")).toContain("note: recovered previously interrupted work before this plan; the recovered state is already on disk");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("note: recovered previously interrupted work before this plan; the recovered state is already on disk");
    expect(answer.lines.at(-1)).toBe("OS approval was cancelled; no new changes were applied");
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
  });

  it("asks once for a multi-root additive update and asks nothing when every scope is unchanged", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    const os = osRecorder({ approved: true });
    const hub = createHubTools({ ...base, approveOs: os.approveOs });
    const cliDeps = { ...base, out: () => {}, approveOs: os.approveOs };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    os.requests.length = 0;
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const updated = await hub.call("hub_update", { name: w.name, targets: ["claude-code"] });
    expect(updated.ok, updated.lines.join("\n")).toBe(true);
    expect(updated.exit).toBe(EXIT.clean);
    expect(os.requests).toHaveLength(1);
    expect(os.requests[0]).toMatchObject({ verb: "update", name: w.name, scope: "all" });
    expect(os.requests[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    const data = updated.data as { name: string; from: string[]; to: string[]; unchanged: boolean };
    expect(data.unchanged).toBe(false);
    expect(data.from).toHaveLength(2);
    expect(data.to).toHaveLength(2);
    for (const root of [w.home, w.projectRoot]) {
      const lock = JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
      expect(lock.entries.find((e) => e.name === w.name)?.targets).toEqual(["codex", "claude-code"]);
      for (const target of [join(".agents", "skills", w.name, "SKILL.md"), join(".claude", "skills", w.name, "SKILL.md")]) {
        expect(readFileSync(join(root, target), "utf8")).toBe("# demo v2");
      }
    }
    os.requests.length = 0;
    const unchanged = await hub.call("hub_update", { name: w.name });
    expect(unchanged.ok, unchanged.lines.join("\n")).toBe(true);
    expect(unchanged.data).toMatchObject({ name: w.name, unchanged: true });
    expect(os.requests).toHaveLength(0);
  });

  it("asks native OS approval for repair, journals a decline and records the repair after approval", async () => {
    const w = world();
    const base = { home: w.home, projectRoot: w.projectRoot };
    expect((await createHubTools({ ...base, approveOs: approveAll }).call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const denied = osRecorder({ approved: false, reason: "cancelled" });
    const refused = await createHubTools({ ...base, approveOs: denied.approveOs }).call("hub_repair", { name: w.name });
    expect(denied.requests).toHaveLength(1);
    expect(denied.requests[0]).toMatchObject({ verb: "repair", name: w.name, scope: "user" });
    expect(denied.requests[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(denied.requests[0]!.detail!.join("\n")).toContain("force: false");
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    const data = refused.data as { needsConfirmation: boolean; reason: string; approval: string; planDigest: string; name: string; scope: string };
    expect(data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", name: w.name, scope: "user", planDigest: denied.requests[0]!.digest });
    expect(refused.lines.at(-1)).toBe(DENIED);
    expect(readFileSync(dest, "utf8")).toBe("# demo");
    const journal = () => readFileSync(join(w.home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string; targets?: string[] });
    expect(journal().at(-1)).toMatchObject({ verb: "refusal", name: w.name, targets: ["codex"] });
    const allowed = osRecorder({ approved: true });
    const repaired = await createHubTools({ ...base, approveOs: allowed.approveOs }).call("hub_repair", { name: w.name });
    expect(repaired.ok, repaired.lines.join("\n")).toBe(true);
    expect(repaired.exit).toBe(EXIT.clean);
    expect(allowed.requests).toHaveLength(1);
    expect(allowed.requests[0]).toMatchObject({ verb: "repair", name: w.name, scope: "user", digest: data.planDigest });
    expect(repaired.data).toEqual({ repaired: w.name, scope: "user" });
    expect(readFileSync(dest, "utf8")).toBe("# demo");
    expect(journal().at(-1)).toMatchObject({ verb: "repair", name: w.name });
  });
});

describe("Stage 5 documentation matches the implemented contract", () => {
  const doc = (rel: string): string => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

  it("lists the seven registry harnesses with their actual skill roots and MCP config files", () => {
    const readme = doc("README.md");
    const section = readme.split("## Harnesses\n")[1]!.split("\n## ")[0]!;
    const rows = [...section.matchAll(/^\| `([^`]+)` \| `([^`]+)` \| `([^`]+)` \| ([^|]+) \|$/gm)]
      .map((m) => ({ id: m[1]!, user: m[2]!, project: m[3]!, config: m[4]!.replace(/`/g, "").trim() }));
    const shown = (p: string): string => p.replace(/^\/HOME(?=\/|$)/, "~").replace(/^\/PROJECT\/?/, "");
    const opts = { home: "/HOME", projectRoot: "/PROJECT" };
    const expected = adapters.map((adapter) => {
      const user = adapter.targets("user", opts)[0]!;
      const project = adapter.targets("project", opts)[0]!;
      const userConfig = adapter.config?.("user", opts);
      const projectConfig = adapter.config?.("project", opts);
      const config = userConfig && projectConfig ? `${shown(userConfig.file)}, ${shown(projectConfig.file)}` : "none";
      return { id: adapter.id, user: shown(user.base), project: shown(project.base), config };
    });
    expect(rows).toEqual(expected);
    expect(rows).toHaveLength(7);
    expect(expected.filter((row) => row.config === "none").map((row) => row.id)).toEqual(["dsh", "openhands"]);
  });

  it("names exactly the nine advertised tools and the installed-lock, local-source and additive-update limits", () => {
    const readme = doc("README.md");
    const agents = readme.split("## For agents\n")[1]!.split("\n## ")[0]!;
    const advertised = [...agents.matchAll(/`(hub_[a-z_]+)`/g)].map((m) => m[1]!).slice(0, 9);
    expect(advertised).toEqual(TOOLS.map((tool) => tool.name));
    expect(new Set(advertised).size).toBe(9);
    expect(TOOLS.find((tool) => tool.name === "hub_search")!.description).toContain("searches the installed lock only, not a source catalog");
    expect(readme).toContain("there is no source catalog or search yet");
    expect(TOOLS.find((tool) => tool.name === "hub_install")!.description).toContain("required `target` argument");
    expect(TOOLS.find((tool) => tool.name === "hub_install")!.description).toContain("existing local directory");
    expect(readme).toContain("The source must be an existing local directory");
    expect(TOOLS.find((tool) => tool.name === "hub_update")!.description).toContain("Optional targets add harnesses without dropping the recorded ones");
    expect(readme).toContain("Targets are **additive only**");
  });

  it("keeps plugin refusal wording aligned with parseManifest", () => {
    expect(() => parseManifest(JSON.stringify({ kind: "plugin", name: "demo" }))).toThrow("manifest kind plugin is not supported");
    expect(doc("README.md")).toContain("manifest kind plugin is not supported");
    expect(doc("CONTEXT.md")).toContain("manifest kind plugin is not supported");
  });

  it("pins the unlock break path, unlock command and exit codes to the runtime constants and docs", () => {
    expect(WRITER("/state/lock.json")).toBe("/state/lock.json.writer");
    expect(unlockBreakPath("/state/lock.json")).toBe("/state/lock.json.writer.unlock");
    expect(unlockCommand("/state/lock.json").endsWith("/dist/cli/src/bin.js' unlock")).toBe(true);
    expect(unlockCommand("/p/.installagents/lock.json", "project").startsWith("cd '/p' && node '")).toBe(true);
    expect(EXIT).toEqual({ clean: 0, missing: 1, conflict: 2, drift: 3, needsHuman: 5 });
    const readme = doc("README.md");
    const context = doc("CONTEXT.md");
    const design = doc("docs/DESIGN.md");
    const copy = doc("docs/public-site/copy-deck.md");
    expect(readme).toContain("<stateRoot>/lock.json.writer.unlock");
    expect(readme).toContain("<stateRoot>/lock.json.writer`");
    expect(context).toContain("<stateRoot>/lock.json.writer.unlock");
    expect(context).toContain("<stateRoot>/lock.json.writer`");
    expect(design).toContain("<stateRoot>/lock.json.writer.unlock");
    for (const text of [readme, copy, design]) expect(text).toContain("dist/cli/src/bin.js unlock --project");
    for (const code of ["`0`", "`3`", "`1`", "`5`"]) expect(readme).toContain(code);
  });

  it("keeps the public docs dash-free, Cyrillic-free and aligned on journal opt-in and theme mappings", () => {
    const readme = doc("README.md");
    const context = doc("CONTEXT.md");
    const design = doc("docs/DESIGN.md");
    const copy = doc("docs/public-site/copy-deck.md");
    for (const text of [readme, context, design, copy]) {
      expect(text).not.toMatch(/[\u2014\u2013\u0400-\u04FF]/);
      expect(text).toContain("--include-journal");
    }
    for (const text of [readme, context, design, copy]) expect(text).not.toContain("--replace");
    const css = doc("packages/web/src/tokens.css");
    expect(css).toContain("color-scheme: light;");
    expect(css).toContain("@media (prefers-color-scheme: dark)");
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain(':root[data-theme="light"] { color-scheme: light; }');
    expect(design).toContain("`color-scheme: light` on `:root`; dark behind `@media (prefers-color-scheme: dark)` and `[data-theme=\"dark\"]`");
    expect(design).not.toContain("there is no light variant");
    expect(design).not.toContain("**A light theme, and any theme switch.**");
    const rows = copy.split("\n").flatMap((line) => {
      const m = line.match(/^\| `((?:CHR|TIT|OV|IN|CA|AR|HND|AX|ER|EX|DR|LLM)-\d\d)` \| [^|]+ \| `([^`]*)` \| (\d+) \| (\d+) \| (\d+) \|$/);
      if (!m) return [];
      return [{ id: m[1]!, cap: Number(m[3]), statedCh: Number(m[4]), statedWd: Number(m[5]), ch: [...m[2]!].length, wd: m[2]!.split(/\s+/).filter(Boolean).length }];
    });
    expect(rows).toHaveLength(183);
    for (const row of rows) {
      expect(row.statedCh, row.id).toBe(row.ch);
      expect(row.statedWd, row.id).toBe(row.wd);
      expect(row.ch, row.id).toBeLessThanOrEqual(row.cap);
    }
    expect(copy).toContain("rows 178, rows outside their cap or miscounted: 0");
  });
});

// D-205: the native dialog names the command the harness will run, for install, update and repair.
describe("mcp launch in the approval dialog", () => {
  it("names the launch command hub_install is asking to write", async () => {
    const { home, artifact } = mcpFixture();
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const hub = createHubTools({ home, projectRoot: home, approveOs: os.approveOs });
    await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(os.requests.at(-1)?.launch?.[0]?.command).toBe("node");
  });

  it("names the launch command hub_update is asking to write after the source changed", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const manifest = JSON.parse(readFileSync(join(artifact, "manifest.json"), "utf8"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({ ...manifest, server: { command: "deno" } }));
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const updating = createHubTools({ home, projectRoot: home, approveOs: os.approveOs });
    await updating.call("hub_update", { name });
    expect(os.requests.at(-1)?.launch?.[0]?.command).toBe("deno");
  });

  it("names the launch command hub_repair is asking to put back", async () => {
    const { home, artifact, name } = mcpFixture();
    const hub = createHubTools({ home, projectRoot: home, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    const config = join(home, ".cursor", "mcp.json");
    const parsed = JSON.parse(readFileSync(config, "utf8"));
    delete parsed.mcpServers[name];
    writeFileSync(config, JSON.stringify(parsed));
    const os = osRecorder({ approved: false, reason: "cancelled" });
    const repairing = createHubTools({ home, projectRoot: home, approveOs: os.approveOs });
    await repairing.call("hub_repair", { name });
    expect(os.requests.at(-1)?.launch?.[0]?.command).toBe("node");
  });

  it("refuses an over-long launch without a dialog and answers why", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const artifact = mkdtempSync(join(tmpdir(), "mcp-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest: "a".repeat(64),
      targets: ["cursor"], provenance: { source: artifact }, server: { command: "x".repeat(2000) },
    }));
    let shown = 0;
    const approveOs: OsApprover = (request) => runOsApproval(request, {
      platform: "darwin",
      run: async () => { shown += 1; return { code: 0, stdout: "Approve" }; },
    });
    const hub = createHubTools({ home, projectRoot: home, approveOs });
    const answer = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(answer.ok).toBe(false);
    expect(shown).toBe(0);
    expect(answer.lines.join("\n")).toContain("the launch command does not fit in the approval dialog");
  });
});

/** A signal that reads aborted from its nth read on: each handler check reads it once, so this lands a cancel at that check. */
function abortOnRead(n: number): AbortSignal {
  let reads = 0;
  return { get aborted() { return ++reads >= n; } } as AbortSignal;
}

describe("cancel after the person approved", () => {
  const journalOf = (root: string) => readFileSync(join(root, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { verb: string; name?: string; scope?: string });

  it("answers a cancel after the re-plan like a denied dialog: journals it and names the preview", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    // A refusal is journalled only where a store exists, so one other artifact is installed first.
    const other = world();
    expect((await hub.call("hub_install", { path: other.skill, target: "codex" })).exit).toBe(EXIT.clean);
    // Reads: the approval check, then the late check after the re-plan.
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" }, abortOnRead(2));
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", name: w.name, preview: expect.any(Object), planDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(answer.lines).toEqual([DENIED]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(journalOf(w.home).some((e) => e.verb === "refusal" && e.name === w.name)).toBe(true);
  });

  it("answers a cancel after the re-plan of hub_repair like a denied dialog", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    writeFileSync(dest, "# drifted");
    const answer = await hub.call("hub_repair", { name: w.name }, abortOnRead(2));
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled", name: w.name, scope: "user", preview: expect.any(Object), planDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(answer.lines).toEqual([DENIED]);
    expect(readFileSync(dest, "utf8")).toBe("# drifted");
    expect(journalOf(w.home).some((e) => e.verb === "refusal" && e.name === w.name && e.scope === "user")).toBe(true);
  });

  it("stops hub_remove between two roots, says what changed, and journals the pending root", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    // Reads: the approval check, the check before the user root, then the check before the project root.
    const answer = await hub.call("hub_remove", { name: w.name }, abortOnRead(3));
    const line = `OS approval was cancelled; user already changed, project not changed`;
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ error: line, completed: ["user"], pending: ["project"], partial: true });
    expect(answer.lines.at(-1)).toBe(line);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(journalOf(w.projectRoot).some((e) => e.verb === "refusal" && e.name === w.name && e.scope === "project")).toBe(true);
  });

  it("stops hub_update between two roots, says what changed, and journals the pending root", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    // Reads: the approval check, the check before the user root, then the check before the project root.
    const answer = await hub.call("hub_update", { name: w.name }, abortOnRead(3));
    const line = `OS approval was cancelled; user already changed, project not changed`;
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ error: line, completed: [expect.objectContaining({ scope: "user" })], pending: ["project"], partial: true });
    expect(answer.lines.at(-1)).toBe(line);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# changed");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(journalOf(w.projectRoot).some((e) => e.verb === "refusal" && e.name === w.name && e.scope === "project")).toBe(true);
  });

  it("keeps the between-roots answer when the second root's journal cannot take the refusal", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    // An unreadable journal in the second root: a directory where its file belongs.
    rmSync(join(w.projectRoot, ".installagents", "journal.jsonl"));
    mkdirSync(join(w.projectRoot, ".installagents", "journal.jsonl"));
    const answer = await hub.call("hub_remove", { name: w.name }, abortOnRead(3));
    const line = `OS approval was cancelled; user already changed, project not changed`;
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ error: line, completed: ["user"], pending: ["project"], partial: true });
    expect(answer.lines.at(-2)).toMatch(/^the refusal could not be recorded: /);
    expect(answer.lines.at(-1)).toBe(line);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("keeps the hub_update between-roots answer when the second root's journal cannot take the refusal", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    rmSync(join(w.projectRoot, ".installagents", "journal.jsonl"));
    mkdirSync(join(w.projectRoot, ".installagents", "journal.jsonl"));
    const answer = await hub.call("hub_update", { name: w.name }, abortOnRead(3));
    const line = `OS approval was cancelled; user already changed, project not changed`;
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ error: line, completed: [expect.objectContaining({ scope: "user" })], pending: ["project"], partial: true });
    expect(answer.lines.at(-2)).toMatch(/^the refusal could not be recorded: /);
    expect(answer.lines.at(-1)).toBe(line);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# changed");
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("answers a cancel before the first root as a cancelled approval when the refusal cannot be recorded", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: approveAll };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    rmSync(join(w.projectRoot, ".installagents", "journal.jsonl"));
    mkdirSync(join(w.projectRoot, ".installagents", "journal.jsonl"));
    const answer = await hub.call("hub_remove", { name: w.name }, abortOnRead(2));
    const line = `OS approval was cancelled; no new changes were applied`;
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ error: line, needsConfirmation: true, approval: "cancelled", completed: [], pending: ["user", "project"] });
    expect(answer.data).not.toHaveProperty("partial");
    expect(answer.lines.at(-2)).toMatch(/^the refusal could not be recorded: /);
    expect(answer.lines.at(-1)).toBe(line);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });
});

describe("a project state link is never followed (MCP)", () => {
  const plantedLock = (name: string) => JSON.stringify({
    version: 1,
    entries: [{ name, kind: "skill", source: "local", ref: "/nowhere", digest: "a".repeat(64), licenseSource: "unknown", targets: ["codex"], renderVersion: 1 }],
  });
  const victimOf = (entryName = "planted-entry") => {
    const victim = mkdtempSync(join(tmpdir(), "victim-"));
    writeFileSync(join(victim, "sentinel.txt"), "sentinel");
    writeFileSync(join(victim, "lock.json"), plantedLock(entryName));
    writeFileSync(join(victim, "state.json"), JSON.stringify({ version: 1, records: [] }) + "\n");
    writeFileSync(join(victim, "journal.jsonl"), "");
    mkdirSync(join(victim, "store"));
    chmodSync(victim, 0o755);
    return victim;
  };

  it("runs user tools, refuses a project install without a dialog, and hides the planted entry", async () => {
    const w = world();
    const victim = victimOf();
    symlinkSync(victim, join(w.projectRoot, ".installagents"));
    const os = osRecorder();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const listed = await hub.call("hub_list", {});
    expect(Array.isArray(listed.data)).toBe(true);
    expect(listed.lines.join("\n")).toContain("skipped");
    expect(JSON.stringify(listed.data)).not.toContain("planted-entry");
    const search = await hub.call("hub_search", { query: "planted" });
    expect(search.data).toEqual([]);
    expect(JSON.stringify(search.data)).not.toContain("planted-entry");
    const inspect = await hub.call("hub_inspect", { name: "planted-entry" });
    expect(inspect.ok).toBe(false);
    expect(inspect.exit).toBe(EXIT.missing);
    expect(inspect.data).toEqual({ error: "no such artifact: planted-entry" });
    expect(inspect.data).not.toHaveProperty("entry");
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(installed.ok, installed.lines.join("\n")).toBe(true);
    expect(installed.exit).toBe(EXIT.clean);
    const before = os.requests.length;
    const refused = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("is a link and the hub does not follow a project's state link");
    expect(os.requests).toHaveLength(before);
  });
});

describe("hub_install refuses a manifest whose source.kind is not local", () => {
  it("refuses a git manifest before the OS dialog and writes nothing", async () => {
    const w = world();
    const os = osRecorder();
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({
      kind: "skill", name: w.name, source: { kind: "git", ref: "https://example.invalid/r" },
    }));
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: os.approveOs });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("manifest.json source.kind git is not supported; only local");
    expect(os.requests).toHaveLength(0);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });
});

describe("a project whose .installagents links to ~/.installagents takes no project writes (MCP)", () => {
  const REFUSAL = "refused: this project's .installagents is a link to ~/.installagents, so it keeps no project install of its own; drop --project (MCP: project: true), or remove the link and retry";
  const linkProject = (w: ReturnType<typeof world>) => symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"));

  it("hub_update, hub_repair and hub_remove with no project argument work on the user install", async () => {
    const w = world();
    linkProject(w);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const dest = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const updated = await hub.call("hub_update", { name: w.name });
    expect(updated.ok, updated.lines.join("\n")).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("# v2");
    writeFileSync(dest, "# broken");
    const repaired = await hub.call("hub_repair", { name: w.name });
    expect(repaired.ok, repaired.lines.join("\n")).toBe(true);
    expect(readFileSync(dest, "utf8")).toBe("# v2");
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok, removed.lines.join("\n")).toBe(true);
    expect(existsSync(dest)).toBe(false);
  });

  it("refuses project: true on hub_install and hub_repair, and the MCP schema refuses it on hub_update and hub_remove", async () => {
    const w = world();
    linkProject(w);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const install = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(install.ok).toBe(false);
    expect(install.exit).toBe(EXIT.needsHuman);
    expect(install.lines.join("\n")).toContain(REFUSAL);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".agents"))).toBe(false);
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const repair = await hub.call("hub_repair", { name: w.name, project: true });
    expect(repair.ok).toBe(false);
    expect(repair.exit).toBe(EXIT.needsHuman);
    expect(repair.lines.join("\n")).toContain("project");
    const server = createMcpServer({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    for (const name of ["hub_update", "hub_remove"] as const) {
      const result = await client.callTool({ name, arguments: { name: w.name, project: true } });
      expect(result.isError, name).toBe(true);
      const text = (result.content as { type: string; text: string }[])[0]!.text;
      expect(text, name).toMatch(/Unrecognized key|unrecognized/i);
    }
    await client.close();
  });

  it("hub_verify from the linked project after a user install is ok", async () => {
    const w = world();
    linkProject(w);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const verified = await hub.call("hub_verify");
    expect(verified.ok, verified.lines.join("\n")).toBe(true);
    expect(verified.exit).toBe(EXIT.clean);
  });

  it("both ways out of the refusal work and end with hub_verify ok", async () => {
    for (const way of ["drop project", "remove the link"] as const) {
      const w = world();
      linkProject(w);
      const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
      const refused = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
      expect(refused.ok).toBe(false);
      expect(refused.exit).toBe(EXIT.needsHuman);
      expect(refused.lines.join("\n")).toContain(REFUSAL);
      if (way === "drop project") {
        expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
      } else {
        rmSync(join(w.projectRoot, ".installagents"));
        expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
      }
      const verified = await hub.call("hub_verify");
      expect(verified.ok, verified.lines.join("\n")).toBe(true);
      expect(verified.exit).toBe(EXIT.clean);
    }
  });

  it("home as project and an unlinked project still install with project: true", async () => {
    const home = world();
    const atHome = createHubTools({ home: home.home, projectRoot: home.home, approveOs: approveAll });
    expect((await atHome.call("hub_install", { path: home.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: approveAll });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
  });
});

// A server has no terminal of its own, so a refusal it cannot get around names what the person runs.
describe("a write the server cannot ask about", () => {
  const noDialog = async () => ({ approved: false as const, reason: "unavailable" as const });
  const run = (w: { home: string; projectRoot: string }, ...args: string[]) =>
    `cd '${w.projectRoot}' && HOME='${w.home}' node '${fileURLToPath(new URL("../../../dist/cli/src/bin.js", import.meta.url))}' ${args.map((a) => `'${a}'`).join(" ")}`;
  const terminalOn = (home: string) => writeApprovalChannel(home, "terminal");

  it("names the write and leaves the channel alone, since the person's terminal may open the window", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: noDialog });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    const command = run(w, "install", w.skill, "--name", w.name, "--target", "codex", "--confirm", "--project");
    expect(answer.data).toMatchObject({ approval: "unavailable", command });
    expect(answer.lines.slice(-3)).toEqual(["OS approval is unavailable; no new changes were applied", "ask the person to run this in their own terminal:", command]);
  });

  it("asks no dialog once the terminal is on, and names only the write", async () => {
    const w = world();
    terminalOn(w.home);
    let asked = 0;
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: async () => { asked++; return { approved: true }; } });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    // The path as the caller gave it: the lock records it, and `update` reads it again after a link moves.
    const command = run(w, "install", w.skill, "--name", w.name, "--target", "codex", "--confirm");
    expect(asked).toBe(0);
    expect(answer.ok).toBe(false);
    expect(answer.data).toMatchObject({ command });
    expect(answer.lines.slice(-3)).toEqual(["approval in the terminal is on, so no dialog was asked; no new changes were applied", "ask the person to run this in their own terminal:", command]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("names the command for remove, repair and update, and says when there is none", async () => {
    const w = world();
    const write = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: async () => ({ approved: true }) });
    expect((await write.call("hub_install", { path: w.skill, target: "codex" })).ok).toBe(true);
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    terminalOn(w.home);
    // A stub, never the default: a test must not open the real dialog.
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: async () => { throw new Error("a dialog was asked"); } });
    const last = async (name: "hub_remove" | "hub_repair" | "hub_update", args: Record<string, unknown>) => (await hub.call(name, { name: w.name, ...args })).lines.at(-1);
    expect(await last("hub_remove", { targets: ["codex"] })).toBe(run(w, "remove", w.name, "--confirm", "--target", "codex"));
    expect(await last("hub_repair", {})).toBe(run(w, "repair", w.name, "--confirm"));
    expect(await last("hub_update", {})).toBe(run(w, "update", w.name, "--confirm"));
    // A harness added by an update is an install from the recorded source, after the update.
    const wider = run(w, "install", w.skill, "--name", w.name, "--target", "claude-code", "--confirm");
    expect(await last("hub_update", { targets: ["claude-code"] })).toBe(`${run(w, "update", w.name, "--confirm")} && ${wider}`);
    const said: string[] = [];
    const person = { home: w.home, projectRoot: w.projectRoot, out: (line: string) => said.push(line), approveOs: async () => ({ approved: true as const }) };
    // With the terminal on the CLI would ask there, so the person's run is taken on the dialog here.
    writeApprovalChannel(w.home, "dialog");
    expect(await runCli(["update", w.name, "--confirm"], person), said.join(" / ")).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--name", w.name, "--target", "claude-code", "--confirm"], person), said.join(" / ")).toBe(EXIT.clean);
    writeApprovalChannel(w.home, "terminal");
    for (const dir of [".agents", ".claude"]) expect(readFileSync(join(w.home, dir, "skills", w.name, "SKILL.md"), "utf8"), dir).toBe("# v2");
    // Nothing moved, so adding a harness is the install alone.
    const cursor = await last("hub_update", { targets: ["cursor"] });
    expect(cursor).toBe(run(w, "install", w.skill, "--name", w.name, "--target", "cursor", "--confirm"));
  });

  it("prints no command that a control character could disguise, and none after a Cancel", async () => {
    const w = world();
    const source = join(mkdtempSync(join(tmpdir(), "esc-")), "a\u001b[2Kb", "demo");
    mkdirSync(source, { recursive: true });
    writeFileSync(join(source, "SKILL.md"), "# demo");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: noDialog });
    const answer = await hub.call("hub_install", { path: source, target: "codex" });
    expect(answer.data).not.toHaveProperty("command");
    expect(answer.lines.at(-1)).toBe("no command is printed because a value holds a control character; ask the person to run the write from their own terminal");
    const cancelled = createHubTools({ home: w.home, projectRoot: w.projectRoot, approveOs: async () => ({ approved: false, reason: "cancelled" }) });
    const refused = await cancelled.call("hub_install", { path: w.skill, target: "codex" });
    expect(refused.data).not.toHaveProperty("command");
    expect(refused.lines.at(-1)).toBe("OS approval was cancelled; no new changes were applied");
  });
});
