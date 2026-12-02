import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runCli } from "../../cli/src/index.js";
import { canonical, issueGrantRecord } from "../../core/src/grant.js";
import { sourceTreeDigest } from "../../core/src/store.js";
import { createHubTools, TOOLS } from "../src/tools.js";

function world() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()! };
}

// D-33: the caller is the agent, so a write needs a grant a person wrote. Tests that write say
// which of their own paths a grant covers, and every test that must be refused simply grants none.
const ALL_TARGETS = ["codex", "claude-code", "cursor", "windsurf", "dsh", "devin", "opencode", "openhands"];
function grantFor(home: string, sources: string[], operations: ("install" | "remove" | "update")[] = ["install", "remove", "update"]) {
  const dir = join(home, ".installagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "grant.json"), JSON.stringify({
    version: 1, sources, targets: ALL_TARGETS, operations,
    expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
  }, null, 2));
}

// Phase 0.1 step 2: a project grant is a record in the user root, bound to the project's
// canonical path and to the fingerprint of each source as it stands. Written through the same
// core writer the CLI's authorize uses.
function projectGrantFor(home: string, projectRoot: string, sources: string[], operations: ("install" | "remove" | "update")[] = ["install", "remove", "update"]) {
  const digests: Record<string, string> = {};
  for (const s of sources) digests[canonical(s)] = sourceTreeDigest(canonical(s));
  issueGrantRecord(join(home, ".installagents", "grants"), {
    version: 1, sources: sources.map(canonical), targets: ALL_TARGETS, operations,
    expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    project: canonical(projectRoot), digests,
  });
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
  it("exposes eight router-style tools", () => {
    expect(TOOLS).toHaveLength(8);
    expect(TOOLS.every((t) => t.description.startsWith("Call this"))).toBe(true);
  });
  // The same directory can be both roots (`projectRoot: process.cwd()` with `home` set to it), and
  // then one lock backs both scopes: reinstalling there is the same-root path, not a second root.
  // Phase 0.1 step 2: the project half answers to the grant record bound to that directory.
  it("allows a project install when both roots are one directory", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    projectGrantFor(w.home, w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.home });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const second = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(second.ok).toBe(true);
    expect(second.exit).toBe(EXIT.clean);
  });
  // D-20: one name lives in one root. A second entry with the same name would be deleted by the
  // same `hub_remove` call that deletes the first, so the install is refused and the root is named.
  it("refuses a second root for a name it already holds, and names the root", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
  // Phase 0.1, the PoC fixture: a cloned repository carrying its own grant.json used to let
  // hub_install write into the project with no person involved (audit finding 1). The file is
  // never read now, on either surface.
  it("ignores a grant the project itself carries", async () => {
    const w = world();
    grantFor(w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    // The refusal names the one act that fixes it: migration is a terminal act (0.1).
    expect((answer.data as { hint?: string }).hint).toContain("run installagents once in a terminal");
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".installagents", "lock.json"))).toBe(false);
  });
  // Migration is a person's terminal act: the server names it in the refusal and never does it.
  it("never migrates a legacy project grant itself", async () => {
    const w = world();
    grantFor(w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(answer.ok).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "grants"))).toBe(false);
  });
  it("installs, searches, inspects with trust axes, lists and verifies", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
  // project root, so the door has to read that root's grant — asking the user root refuses a call the
  // CLI would allow, and the permission opens a door it cannot close. Seen red at `00aaa82`.
  // Phase 0.1 step 2: the grant is the record in the user root bound to this project.
  it("removes what a project-only grant installed", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    projectGrantFor(w.home, w.projectRoot, [w.skill], ["install", "remove"]);
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(installed.ok).toBe(true);
    expect(installed.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === w.name)).toBe(false);
  });

  it("removes an artifact that lives in the project root", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {} };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], cliDeps)).toBe(EXIT.clean);
    const listed = await hub.call("hub_list");
    expect((listed.data as { name: string; scope: string }[]).some((r) => r.name === w.name && r.scope === "project")).toBe(true);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    const after = await hub.call("hub_list");
    expect((after.data as { name: string }[]).some((r) => r.name === w.name)).toBe(false);
  });

  // `hub_list`, `hub_search`, `hub_update` and `hub_install` all put a reason in `data.error` when
  // they fail, so a caller can branch on it. `hub_verify` and `hub_doctor` returned `data: {}` and
  // left the sentence in `lines` only, which a client that does not render prose cannot act on.
  it("puts a reason in data when verify fails", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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

  // `hub_install` hard-coded the user root, so no MCP tool could create the project-scope artifact
  // that `hub_list` shows and `hub_remove` can already remove.
  // Phase 0.1 step 2: the write answers to the grant record bound to this project.
  it("installs into the project root when asked", async () => {
    const w = world();
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(answer.ok).toBe(true);
    expect(answer.exit).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === w.name)).toBe(true);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  // The preview is what a person reads before saying yes. If the scope reaches the write but not
  // the preview, the door names the wrong files and the guard certifies the wrong change.
  it("previews a project destination for a project install", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const preview = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    const destinations = (preview.data as { preview: { destinations: string[] } }).preview.destinations;
    expect(destinations.length).toBeGreaterThan(0);
    expect(destinations.every((d) => d.startsWith(w.projectRoot))).toBe(true);
    expect(destinations.some((d) => d.startsWith(w.home))).toBe(false);
  });

  it("claims a parse only when a parse happened", async () => {
    const w = world();
    grantFor(w.home, [w.skill]); // SKILL.md only, no manifest
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    await hub.call("hub_install", { path: w.skill, target: "codex" });
    const trust = ((await hub.call("hub_inspect", { name: w.name })).data as { trust: Record<string, { ok: boolean; evidence: string }> }).trust;
    expect(trust["format"]!.ok).toBe(false);
    expect(trust["format"]!.evidence).toContain("no manifest");
  });

  it("reports a refused install as refused, not as if the bytes landed", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const foreign = join(w.home, ".agents/skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# not the hub's");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const failed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(2);
    expect(failed.data).not.toHaveProperty("installed");
    expect(failed.data).toHaveProperty("error");
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# not the hub's");
  });

  it("reports a refused update as refused, not as if the newer bytes landed", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    rmSync(w.skill, { recursive: true, force: true }); // the source is gone: the reinstall fails before it writes
    const failed = await hub.call("hub_update", { name: w.name });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(5);
    expect(failed.data).not.toHaveProperty("updated");
    expect(failed.data).toHaveProperty("error");
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  // D-28: a writing tool refuses until the call says confirm, and answers a preview instead.
  // D-49: the door is asked before the tree is read, so a refused call never spends memory on it.
  // An unreadable file is the cheapest proof that nothing opened it.
  it("answers a preview without reading the tree", async () => {
    const w = world();
    grantFor(w.home, [w.skill], []);
    const unreadable = join(w.skill, "secret.md");
    writeFileSync(unreadable, "# s");
    chmodSync(unreadable, 0o000);
    try {
      const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
      const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
      expect(answer.ok).toBe(false);
      expect(answer.data).toMatchObject({ needsConfirmation: true });
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  it("answers an unconfirmed install with the preview and no bytes", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true });
    expect(existsSync(join(w.home, ".agents/skills", w.name, "SKILL.md"))).toBe(false);
  });

  it("answers a damaged state as a data error, not a thrown protocol error", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "state.json"), "{ not json");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_list");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(String((answer.data as { error: string }).error)).toContain("cannot read the record");
  });

  it("a covering grant lets the agent install without confirm", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "grant.json"), JSON.stringify({
      version: 1, sources: [w.skill], targets: ["codex"], operations: ["install", "update"],
      expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z",
    }, null, 2));
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("answers a remove its grant does not cover with the preview and no bytes", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const answer = await hub.call("hub_remove", { name: w.name });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true });
    expect(existsSync(skill)).toBe(true);
  });

  // Decision 16: the new digest comes from the source the entry's ref points at. An unchanged tree
  // is a clean no-op, and this case proves no write happened by deleting the store first: a
  // reinstall of the same tree would have rebuilt it.
  it("treats an unchanged update as a clean no-op that writes nothing", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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

  it("writes an update only when the grant covers the operation", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const refused = await hub.call("hub_update", { name: w.name });
    expect(refused.ok).toBe(false);
    expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.data).toMatchObject({ needsConfirmation: true });
    expect(readFileSync(skill, "utf8")).toBe("# demo");
    grantFor(w.home, [w.skill], ["install", "update"]);
    const written = await hub.call("hub_update", { name: w.name });
    expect(written.ok).toBe(true);
    const data = written.data as { from: string[]; to: string[]; unchanged: boolean };
    expect(data.from).not.toEqual(data.to);
    expect(data.unchanged).toBe(false);
    expect(readFileSync(skill, "utf8")).toBe("# changed");
  });
  it("reports a deleted MCP entry as unchanged, so update is not the recovery path", async () => {
    const { home, artifact, name } = mcpFixture();
    grantFor(home, [artifact]);
    const hub = createHubTools({ home, projectRoot: home });
    await hub.call("hub_install", { path: artifact, target: "cursor" });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    const answer = await hub.call("hub_update", { name });
    expect(answer.ok).toBe(true);
    expect((answer.data as { unchanged: boolean }).unchanged).toBe(true);
    expect(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers[name]).toBeUndefined();
  });
  it("previews the config file for an MCP artifact and installs it once a grant covers it", async () => {
    const { home, artifact, name } = mcpFixture();
    grantFor(home, [artifact], []);
    const hub = createHubTools({ home, projectRoot: home });
    const preview = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(preview.ok).toBe(false);
    expect(JSON.stringify(preview.data)).toContain(join(home, ".cursor", "mcp.json"));
    grantFor(home, [artifact], ["install"]);
    const done = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(done.exit).toBe(0);
    expect(JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers[name]).toBeTruthy();
  });
});
describe("preview parity between the MCP answer and the CLI lines (1.3)", () => {
  it("hub_install's preview destinations are the CLI's, verbatim", async () => {
    const w = world();
    const lines: string[] = [];
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: (l: string) => lines.push(l) };
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code"], cliDeps)).toBe(EXIT.needsHuman);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex,claude-code" });
    const destinations = (answer.data as { preview: { destinations: string[] } }).preview.destinations;
    expect(lines).toContain(`would install ${w.name} into ${destinations.join(", ")}`);
    expect(destinations).toEqual([
      join(w.home, ".agents", "skills", w.name),
      join(w.home, ".claude", "skills", w.name),
    ]);
  });

  it("hub_remove's preview destinations are the CLI's, verbatim", async () => {
    const w = world();
    const lines: string[] = [];
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: (l: string) => lines.push(l) };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    lines.length = 0;
    expect(await runCli(["remove", w.name], cliDeps)).toBe(EXIT.needsHuman);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_remove", { name: w.name });
    const destinations = (answer.data as { preview: { destinations: string[] } }).preview.destinations;
    expect(lines).toContain(`would remove ${w.name} from ${destinations.join(", ")}`);
  });

  it("the parity holds in the project scope too", async () => {
    const w = world();
    const lines: string[] = [];
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: (l: string) => lines.push(l) };
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], cliDeps)).toBe(EXIT.needsHuman);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    const destinations = (answer.data as { preview: { destinations: string[] } }).preview.destinations;
    expect(lines).toContain(`would install ${w.name} into ${destinations.join(", ")}`);
    expect(destinations).toEqual([join(w.projectRoot, ".agents", "skills", w.name)]);
  });
});
