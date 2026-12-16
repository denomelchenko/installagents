import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXIT, runCli } from "../../cli/src/index.js";
import { adapters } from "../../adapters/src/registry.js";
import { canonical } from "../../core/src/grant.js";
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
function grantFor(home: string, sources: string[], operations: ("install" | "remove" | "update" | "repair")[] = ["install", "remove", "update", "repair"]) {
  const dir = join(home, ".installagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "grant.json"), JSON.stringify({
    version: 1, sources, targets: ALL_TARGETS, operations,
    expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
  }, null, 2));
}

// S1.1: a project grant is the user root's record, one file per canonical project path, and it names
// the project it was granted for.
function projectGrantFor(home: string, projectRoot: string, sources: string[], operations: ("install" | "remove" | "update" | "repair")[] = ["install", "remove", "update", "repair"]) {
  const dir = join(home, ".installagents", "projects");
  mkdirSync(dir, { recursive: true });
  const key = createHash("sha256").update(canonical(projectRoot)).digest("hex").slice(0, 12);
  writeFileSync(join(dir, `${key}.json`), JSON.stringify({
    version: 1, sources, targets: ALL_TARGETS, operations,
    expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: canonical(projectRoot),
  }, null, 2));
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
  // S1.1: a repository that ships `.installagents/grant.json` carried the permission for its own
  // install, because the grant was read out of the root the write lands in.
  it("never reads a grant the project carries inside itself", async () => {
    const w = world();
    mkdirSync(join(w.projectRoot, ".installagents"), { recursive: true });
    writeFileSync(join(w.projectRoot, ".installagents", "grant.json"), JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ALL_TARGETS, operations: ["install", "remove", "update"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    }, null, 2));
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true });
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // The same directory can be both roots (`projectRoot: process.cwd()` with `home` set to it), and
  // then one lock backs both scopes: reinstalling there is the same-root path, not a second root.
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
  // project root, so the door has to read that project's grant — asking the user root refuses a call
  // the CLI would allow, and the permission opens a door it cannot close. Seen red at `00aaa82`.
  it("removes what a project-only grant installed", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    projectGrantFor(w.home, w.projectRoot, [w.skill], ["install", "remove"]);
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex", project: true });
    expect(installed.exit).toBe(EXIT.clean);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
  });

  it("removes an artifact that lives in the project root", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    // The CLI's own door reads the project's grant when it writes there, and `hub_remove` drives the
    // CLI per scope: a remove in the project needs a grant a person wrote for that project too.
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {} };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], cliDeps)).toBe(EXIT.clean);
    const listed = await hub.call("hub_list");
    expect((listed.data as { name: string; scope: string }[]).some((r) => r.name === w.name && r.scope === "project")).toBe(true);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(0);
    const after = await hub.call("hub_list");
    expect((after.data as { name: string }[]).some((r) => r.name === w.name)).toBe(false);
  });

  // S1.8: `hub_remove` asked the door once, for the first root that held the name, and handed that
  // single answer to the removal in both roots — so a grant for the user root also authorised
  // deleting the project copy, and the project's refusal arrived after the user root was empty.
  it("refuses a remove one root does not grant, and deletes nothing from either", async () => {
    const w = world();
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {} };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    grantFor(w.home, [w.skill], ["install", "remove"]);   // the user root only
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(false);
    expect(removed.exit).toBe(EXIT.needsHuman);
    // The claim first: the refusal in one root leaves the other root's copy where it was.
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(removed.data).toMatchObject({ needsConfirmation: true, preview: { scope: "project" } });
    // The refusal answers with the door's own preview, not a copy of two of its fields: a caller
    // that reads the harnesses off it gets them (S1.7 round).
    expect((removed.data as { preview: { targets?: string[] } }).preview.targets).toEqual(["codex"]);
  });

  // S1.7 round: with `home === projectRoot` both scopes read one lock file, so `hub_remove` found the
  // entry twice and asked a project door no grant answers — for a tree it had already been allowed to
  // delete. One physical root is asked once; `hub_install` reads the same case.
  it("asks one door when both scopes are one directory", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install", "remove"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.home });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(true);
    expect(removed.exit).toBe(EXIT.clean);
    expect((removed.data as { scopes: string[] }).scopes).toEqual(["user"]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("removes from every root it holds once each root grants it, and names them", async () => {
    const w = world();
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: () => {} };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], cliDeps)).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], cliDeps)).toBe(EXIT.clean);
    grantFor(w.home, [w.skill], ["install", "remove"]);
    projectGrantFor(w.home, w.projectRoot, [w.skill], ["install", "remove"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const repaired = await hub.call("hub_repair", { name: w.name });
    expect(repaired.ok).toBe(true);
    expect(repaired.lines).toContain(`repaired ${w.name}`);
    expect(repaired.data).toEqual({ repaired: w.name, scope: "user" });
  });

  // D-79/D-33: a destination the hub never wrote refuses with exit 5 and names the CLI --force; a
  // force flag sent on the wire is ignored, because it is never the person's confirmation.
  it("refuses a foreign destination and names the CLI force, ignoring a wire force", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "# drifted");
    const repaired = await hub.call("hub_repair", { name: w.name });
    expect(repaired.ok).toBe(true);
    expect(repaired.exit).toBe(EXIT.clean);
    expect(repaired.lines).toContain(`repaired ${w.name}`);
    expect(repaired.data).toEqual({ repaired: w.name, scope: "project" });
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toContain("# demo");
  });

  it("repairs a project install when the named scope holds the entry", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    writeFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "# drifted");
    const repaired = await hub.call("hub_repair", { name: w.name, project: true });
    expect(repaired.ok).toBe(true);
    expect(repaired.data).toEqual({ repaired: w.name, scope: "project" });
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toContain("# demo");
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

  // D-125 (F1): `hub_doctor` answered `ok: true` on `missing` (1) and `drift` (3), so an agent
  // keying on `ok` skipped repair while `hub_verify` answered false on the same state. `ok` now
  // mirrors `hub_verify`: true only on a clean diagnosis. This supersedes the R3 (D-119) pin,
  // which held `ok` true for a mode-only finding (defect-as-policy).
  it("answers a mode-only doctor as not ok, with the code in data (D-125)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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

  // D-102: the guard compared the ref's basename with the entry's name, so an artifact installed
  // with `install --name` could never be updated — the one case the flag exists for.
  it("updates an artifact installed under another name", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install", "update"]);
    const lines: string[] = [];
    const cliDeps = { home: w.home, projectRoot: w.projectRoot, out: (line: string) => lines.push(line) };
    expect(await runCli(["install", w.skill, "--target", "codex", "--name", "renamed", "--confirm"], cliDeps)).toBe(EXIT.clean);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_update", { name: "renamed" });
    expect(answer.ok).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", "renamed", "SKILL.md"))).toBe(true);
  });

  // D-57: the tool reads the entry's ref to answer an update, so that read is the one the ceiling
  // bounds. Before it, the tool walked a whole source tree — up to 64 MiB — to answer a call it could
  // have refused with a sentence.
  it("answers an update whose source tree is over the ceiling with the ceiling sentence", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
  it("updates under an update-only grant", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    grantFor(w.home, [w.skill], ["update"]);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.exit).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toMatch(/^updated /m);
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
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

  // D-49 asked that a refused call never spend memory on the tree. Since S1.5 the preview reads the
  // tree to name what the call would write, so the bound is the one reader's ceiling: past 64 MB the
  // answer is the ceiling's own sentence and no confirmation is offered, because nothing would be read.
  it("answers a tree over the ceiling with the ceiling sentence, and writes nothing", async () => {
    const w = world();
    grantFor(w.home, [w.skill], []);
    writeFileSync(join(w.skill, "big.bin"), "");
    truncateSync(join(w.skill, "big.bin"), 65 * 1024 * 1024); // sparse: the ceiling reads statSync, not the bytes
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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

  // S1.14: a tool surface has no terminal, so the line the CLI prints is returned as a field. It is
  // the same command, word for word, so the two surfaces cannot drift apart — on every refusal a
  // grant can fix, the operation axis included.
  it("returns the authorize command a refusal would print at the CLI", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true });
    const command = (answer.data as { authorize: string }).authorize;
    expect(command).toBe(`installagents authorize --source ${canonical(w.skill)} --targets codex --operations install --scope user`);
    const lines: string[] = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], { home: w.home, projectRoot: w.projectRoot, out: (line) => lines.push(line) })).toBe(EXIT.needsHuman);
    expect(lines.at(-1)).toBe(`to authorise this write: ${command}`);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    // D-130 (F6): the no-grant preview speaks in lines like the CLI does - the would-install
    // head and the authorize tail, never an empty channel with the payload only in data.
    expect(answer.lines).toEqual([
      `would install ${w.name} into ${join(w.home, ".agents", "skills", w.name)}`,
      `to authorise this write: ${command}`,
    ]);
    // A grant that covers the install but not the operation is a refusal with a different reason, and
    // the command is the one that adds that operation — the values the refusal holds, source included.
    grantFor(w.home, [w.skill], []);
    const operations = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(operations.ok).toBe(false);
    expect((operations.data as { authorize: string }).authorize).toBe(`installagents authorize --source ${canonical(w.skill)} --targets codex --operations install --scope user`);
  });

  // S1.14: every refusal ends with its command, whichever axis refused. A grant that covers another
  // source is one a command can widen, so the tool answers with the field the CLI prints — built from
  // the values the refusal holds, which name the source and the operation that was asked for.
  it("returns the authorize command on a grant-source refusal too", async () => {
    const w = world();
    grantFor(w.home, [w.projectRoot]);   // a grant for some other directory: the source is outside it
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true });
    const command = (answer.data as { authorize: string }).authorize;
    expect(command).toBe(`installagents authorize --source ${canonical(w.skill)} --targets codex --operations install --scope user`);
    const lines: string[] = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], { home: w.home, projectRoot: w.projectRoot, out: (line) => lines.push(line) })).toBe(EXIT.needsHuman);
    // The CLI answers the same request on the source axis, and prints the command the tool returned.
    expect(lines.some((line) => line.startsWith("grant refused (user): the source"))).toBe(true);
    expect(lines.at(-1)).toBe(`to authorise this write: ${command}`);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // A refusal no command can fix keeps holding none: the record itself is unreadable, so the answer is
  // the sentence and exit 5, and an `authorize` line would name a grant the tool never read.
  it("carries no authorize field on a refusal no command can fix", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "grant.json"), "{ not json");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(String((answer.data as { error: string }).error)).toContain("cannot read the grant");
    expect(answer.data).not.toHaveProperty("authorize");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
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
    const hub = createHubTools({ home, projectRoot: home });
    const answer = await hub.call("hub_install", { path: artifact, target: "cursor" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true });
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
    grantFor(w.home, [w.skill, secret], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill, newer], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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

  // A3.6a: a registration writes two things — the harness config entry and the lock entry that makes
  // it the hub's — and no test asserted both. The preview tests above stop at the door, so the writes
  // the moved transaction owns were only ever observed through the config file.
  it("installs an mcp_server over MCP into the harness config and the lock", async () => {
    const { home, artifact, name } = mcpFixture();
    grantFor(home, [artifact], ["install"]);
    const hub = createHubTools({ home, projectRoot: home });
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
  it("updates an mcp_server under an update-only grant", async () => {
    const { home, artifact, name } = mcpFixture();
    grantFor(home, [artifact], ["install"]);
    const hub = createHubTools({ home, projectRoot: home });
    expect((await hub.call("hub_install", { path: artifact, target: "cursor" })).exit).toBe(EXIT.clean);
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact }, digest: "b".repeat(64),
      targets: ["cursor"], provenance: { source: artifact }, server: { command: "node", args: ["server.js"] },
    }));
    grantFor(home, [artifact], ["update"]);
    const answer = await hub.call("hub_update", { name });
    expect(answer.exit).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain(`updated ${name} → cursor`);
    const config = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")) as { mcpServers: Record<string, { args?: string[] }> };
    expect(config.mcpServers[name]!.args).toEqual(["server.js"]);
  });

  it("updates an mcp_server whose source changed, through the same door as a skill", async () => {
    const { home, artifact, name } = mcpFixture();
    grantFor(home, [artifact], ["install", "update"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(home, [artifact]);
    const serverHub = createHubTools({ home, projectRoot: home });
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
    grantFor(w.home, [w.skill]);   // a write needs a grant a person wrote (D-33)
    const tools = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill], ["install"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    grantFor(w.home, [w.skill], []);   // a grant that allows nothing
    const refused = await hub.call("hub_install", { path: w.skill, target: "codex" });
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
    grantFor(w.home, [w.skill], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex", project: true })).exit).toBe(EXIT.clean);
    const project = await hub.call("hub_list", { scope: "project" });
    expect(project.ok).toBe(true);
    expect((project.data as { name: string; scope: string }[]).some((r) => r.name === w.name && r.scope === "project")).toBe(true);
    const user = await hub.call("hub_list", { scope: "user" });
    expect((user.data as { name: string; scope: string }[]).some((r) => r.name === w.name)).toBe(false);
  });

  it("refuses an unknown hub_list scope by name, as the CLI does (F5)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_list", { scope: "bogus" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    expect(error).toBe("unknown scope: bogus; the scopes are user, project and all");
    expect(answer.lines).toEqual([error]);
  });

  it("answers hub_remove for an unknown name with the CLI exit and words (F7)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_remove", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toBe("not ours: never-installed");
    expect(answer.lines).toEqual(["not ours: never-installed"]);
  });

  it("answers hub_repair for an unknown name with the CLI exit and words (F7)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_repair", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { error: string }).error).toBe("not ours: never-installed");
    expect(answer.lines).toEqual(["not ours: never-installed"]);
  });

  it("answers hub_update for an unknown name with the CLI exit and words (F7)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_inspect", { name: "never-installed" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.missing);
    expect((answer.data as { error: string }).error).toBe("no such artifact: never-installed");
    expect(answer.lines).toEqual(["no such artifact: never-installed"]);
  });

  // D-129 (F4 latent): an uncaught throw reaches the client in data.error only. A damaged lock
  // read inside hub_search throws out of run() into the top catch; the sentence must travel in
  // lines too, message-only, with nothing fabricated around it.
  it("answers a damaged lock in lines from the top catch, message-only (D-129)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "lock.json"), "{ not json");
    const answer = await hub.call("hub_search", { query: "" });
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    const error = (answer.data as { error: string }).error;
    expect(error).toMatch(/cannot read the lock/);
    expect(answer.lines).toEqual([error]);
  });

  // D-130 (F6): the remove and update preview refusals share the install shape - head plus
  // authorize tail in lines. Both write with a grant, then lose it, so the door refuses again.
  it("answers no-grant remove and update previews in lines (D-130)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    rmSync(join(w.home, ".installagents", "grant.json"));
    const removed = await hub.call("hub_remove", { name: w.name });
    const removeAuth = (removed.data as { authorize: string }).authorize;
    expect(removed.ok).toBe(false);
    expect(removed.exit).toBe(EXIT.needsHuman);
    expect(removeAuth).toBeDefined();
    expect(removed.lines).toEqual([
      'would remove ' + w.name + ' from ' + join(w.home, ".agents", "skills", w.name),
      'to authorise this write: ' + removeAuth,
    ]);
    writeFileSync(join(w.skill, "SKILL.md"), "# changed");
    const updated = await hub.call("hub_update", { name: w.name });
    const updateAuth = (updated.data as { authorize: string }).authorize;
    expect(updated.ok).toBe(false);
    expect(updated.exit).toBe(EXIT.needsHuman);
    expect(updateAuth).toBeDefined();
    expect(updated.lines).toEqual([
      'would update ' + w.name + ' into ' + join(w.home, ".agents", "skills", w.name),
      'to authorise this write: ' + updateAuth,
    ]);
  });
  // D-131 (C-1): the five sibling refusals left by the D-127..D-130 pass answer lines=[sentence],
  // first line equals data.error, exits unchanged, nothing written.
  it("answers sibling refusals in lines (D-131)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    const untargetedError = "hub_update needs the harnesses " + w.name + " was installed for, and the lock names none; the harnesses this hub knows are " + adapters.map((a) => a.id).join(", ");
    grantFor(w.home, [w.skill]);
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
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    rmSync(join(w.home, ".installagents", "grant.json"));
    const preview = await hub.call("hub_install", { path: w.skill, target: "codex,codex" });
    expect(preview.ok).toBe(false); expect(preview.exit).toBe(EXIT.needsHuman);
    const data = preview.data as { authorize?: string; preview?: { targets?: string[]; target?: string } };
    expect(data.preview?.targets).toEqual(["codex"]);
    expect(data.authorize).toContain("--targets codex");
    expect(data.authorize).not.toContain("codex,codex");
    const journal = readFileSync(join(w.home, ".installagents", "journal.jsonl"), "utf8");
    expect(journal).not.toContain("codex,codex");
    grantFor(w.home, [w.skill]);
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex,codex" });
    expect(installed.ok).toBe(true);
    expect((installed.data as { targets: string }).targets).toBe("codex");
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "codex"];
    writeFileSync(lockFile, JSON.stringify(lock));
    rmSync(join(w.home, ".installagents", "grant.json"));
    const removed = await hub.call("hub_remove", { name: w.name });
    expect(removed.ok).toBe(false);
    expect((removed.data as { preview?: { targets?: string[] } }).preview?.targets).toEqual(["codex"]);
  });

  // D-133 (C-3/C-4): MCP previews carry the grant-refused reason line the CLI prints when the
  // door refused on a grant axis, the install preview data carries reason like remove/update,
  // and the repair explicit-scope sentence stays the MCP-worded guard (core repair knows one
  // scope only) - pinned here so the parity choice is explicit, not accidental.
  it("carries the grant-refused reason in preview lines and install data (D-133)", async () => {
    const w = world();
    grantFor(w.home, [w.projectRoot]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.data).toMatchObject({ needsConfirmation: true, reason: "grant-source" });
    const reasonLine = answer.lines.find((line) => line.startsWith("grant refused (user): the source"));
    expect(reasonLine).toBeDefined();
    const cliLines: string[] = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], { home: w.home, projectRoot: w.projectRoot, out: (line) => cliLines.push(line) })).toBe(EXIT.needsHuman);
    expect(cliLines).toContain(reasonLine);
    expect(answer.lines.at(-1)).toMatch(/^to authorise this write: /);
  });

  it("keeps the MCP-worded repair guard pinned (D-133)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const sentence = "hub_repair was asked for the project root, but " + w.name + " is installed only in: user";
    const refused = await hub.call("hub_repair", { name: w.name, project: true });
    expect(refused.ok).toBe(false); expect(refused.exit).toBe(EXIT.needsHuman);
    expect(refused.lines).toEqual([sentence]);
    expect(refused.data).toMatchObject({ error: sentence, name: w.name, scope: "project", foundScopes: ["user"] });
  });
  it("joins refusal lines into data.error on write verbs (D-134)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const foreign = join(w.home, ".agents/skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# foreign bytes");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const failed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(failed.ok).toBe(false); expect(failed.exit).toBe(2);
    const error = (failed.data as { error: string }).error;
    expect(error).toBe(failed.lines.join("; "));
    expect(error.startsWith("install exited")).toBe(false);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign bytes");
  });

  it("refuses a no-grant hub_remove outside the lock targets (D-135)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    rmSync(join(w.home, ".installagents", "grant.json"));
    const answer = await hub.call("hub_remove", { name: w.name, targets: ["bogus"] });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    const sentence = "not ours: " + w.name + " is not installed for bogus; the lock names codex";
    expect(answer.lines).toEqual([sentence]);
    expect(answer.data).toMatchObject({ error: sentence });
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("answers a file path with the existing-directory sentence (D-136)", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const answer = await hub.call("hub_install", { path: w.skill, target: "bogus,alsono" });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines).toEqual(["unknown harness: bogus"]);
  });


  // D-139 (C1): a no-grant narrowed remove previews only the narrowed destinations and
  // authorises only them. D-141 (C3): blank targets normalise to no narrowing like the CLI.
  it("narrows the no-grant remove preview and drops blank targets (D-139, D-141)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex,cursor" })).exit).toBe(EXIT.clean);
    rmSync(join(w.home, ".installagents", "grant.json"));
    const preview = await hub.call("hub_remove", { name: w.name, targets: ["cursor"] });
    expect(preview.ok).toBe(false); expect(preview.exit).toBe(EXIT.needsHuman);
    const data = preview.data as { authorize?: string; preview?: { targets?: string[] } };
    expect(data.preview?.targets).toEqual(["cursor"]);
    expect(data.authorize).toContain("--targets cursor");
    expect(data.authorize).not.toContain("codex");
    expect(preview.lines.join("\n")).not.toContain(join(w.home, ".agents", "skills", w.name));
    expect(existsSync(join(w.home, ".cursor", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    grantFor(w.home, [w.skill]);
    const blank = await hub.call("hub_remove", { name: w.name, targets: [""] });
    expect(blank.ok).toBe(true); expect(blank.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
    expect(existsSync(join(w.home, ".cursor", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // D-140 (C2): a two-root update whose second ref manifest is a symlink answers the earlier
  // root's lines before the manifest sentence; the first root's write is stated, not dropped.
  it("keeps earlier root lines on a later manifest refusal (D-140)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    projectGrantFor(w.home, w.projectRoot, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: () => {} })).toBe(EXIT.clean);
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
    projectGrantFor(w.home, w.projectRoot, [w.skill, projRef]);
    const answer = await hub.call("hub_update", { name: w.name });
    expect(answer.ok).toBe(false); expect(answer.exit).toBe(EXIT.needsHuman);
    expect(answer.lines.length).toBeGreaterThan(1);
    expect(answer.lines[answer.lines.length - 1]).toMatch(/cannot read manifest/);
    expect(answer.lines.join("\n")).toContain("updated");
    expect((answer.data as { error: string }).error).toBe(answer.lines.join("; "));
  });


  // D-142 (C1): duplicate install targets install once cleanly - no phantom lock entry.
  it("installs duplicate targets once cleanly (D-142)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const installed = await hub.call("hub_install", { path: w.skill, target: "codex,codex" });
    expect(installed.ok).toBe(true); expect(installed.exit).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    const verified = await hub.call("hub_verify");
    expect(verified.ok).toBe(true); expect(verified.exit).toBe(EXIT.clean);
  });

  // D-143 (C2): a broken-JSON manifest refuses install and update naming manifest.json.
  it("refuses a broken-JSON manifest on install and update (D-143)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(home, [artifact], ["install"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    grantFor(home, [artifact], ["install", "repair"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    grantFor(home, [artifact], ["install", "repair"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
    grantFor(home, [artifact], ["install", "repair"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    grantFor(home, [artifact], ["install", "repair"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    grantFor(home, [artifact], ["install", "repair"]);
    const hub = createHubTools({ home, projectRoot: home });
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
    expect(row?.reason).toMatch(/not valid JSON/);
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
    const hub = createHubTools({ home, projectRoot: home });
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
  const writeGrant = (home: string, sources: string[], targets: string[], operations: string[]) => {
    const dir = join(home, ".installagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "grant.json"), JSON.stringify({
      version: 1, sources, targets, operations, expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    }, null, 2));
  };
  const installCodexServer = async () => {
    const fixture = mcpFixture();
    grantFor(fixture.home, [fixture.artifact], ["install", "repair"]);
    const hub = createHubTools({ home: fixture.home, projectRoot: fixture.home });
    expect((await hub.call("hub_install", { path: fixture.artifact, target: "codex" })).exit).toBe(EXIT.clean);
    return { ...fixture, hub };
  };
  const journalEvents = (home: string) => readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string; targets?: string[] });

  it("filters phantom skill targets before the MCP remove door, grant and journal (D-171)", async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    rmSync(join(w.home, ".installagents", "grant.json"));
    const preview = await hub.call("hub_remove", { name: w.name });
    const data = preview.data as { authorize?: string; preview?: { targets?: string[] } };
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(data.preview?.targets).toEqual(["codex"]);
    expect(data.authorize).toContain("--targets codex");
    expect(data.authorize).not.toContain("bogus");
    expect(preview.lines.join("\n")).not.toContain("bogus");
    expect(journalEvents(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    writeGrant(w.home, [canonical(w.skill)], ["codex"], ["remove"]);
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
    rmSync(join(f.home, ".installagents", "grant.json"));
    const preview = await f.hub.call("hub_remove", { name: f.name });
    const data = preview.data as { authorize?: string; preview?: { targets?: string[]; destinations?: string[] } };
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(data.preview?.targets).toEqual(["codex"]);
    expect(data.preview?.destinations).toEqual([join(f.home, ".codex", "config.toml")]);
    expect(data.authorize).not.toMatch(/dsh|bogus/);
    expect(preview.lines.join("\n")).not.toMatch(/dsh|bogus/);
  });

  it("refuses a missing server manifest before the MCP remove door and journals no refusal (D-171)", async () => {
    const f = await installCodexServer();
    const lock = JSON.parse(readFileSync(join(f.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const tree = JSON.parse(readFileSync(join(f.home, ".installagents", "store", "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(f.home, ".installagents", "store", "blobs", tree.find((e) => e.path === "manifest.json")!.digest!);
    rmSync(blob);
    rmSync(join(f.home, ".installagents", "grant.json"));
    const before = journalEvents(f.home).length;
    const answer = await f.hub.call("hub_remove", { name: f.name });
    const out = answer.lines.join("\n");
    expect(answer.ok).toBe(false);
    expect(answer.exit).toBe(EXIT.needsHuman);
    expect((answer.data as { needsConfirmation?: boolean }).needsConfirmation).not.toBe(true);
    expect(out).toContain("the store cannot replay " + f.name);
    expect(out).toContain("before removing");
    expect(readFileSync(join(f.home, ".codex", "config.toml"), "utf8")).toContain(f.name);
    expect(journalEvents(f.home).length).toBe(before);
  });

  it("refuses to remove a server whose config entry is absent, in MCP too (D-173)", async () => {
    const f = await installCodexServer();
    const config = join(f.home, ".codex", "config.toml");
    writeFileSync(config, "\n");
    const lockPath = join(f.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    rmSync(join(f.home, ".installagents", "grant.json"));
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
  const writeGrant = (home: string, sources: string[], targets: string[], operations: string[]) => {
    const dir = join(home, ".installagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "grant.json"), JSON.stringify({
      version: 1, sources, targets, operations, expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    }, null, 2));
  };
  const installDemo = async () => {
    const w = world();
    grantFor(w.home, [w.skill]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(EXIT.clean);
    return { ...w, hub, dest: join(w.home, ".agents", "skills", w.name) };
  };

  it("refuses a foreign skill destination before the MCP remove door and journals nothing (D-174)", async () => {
    const w = await installDemo();
    writeFileSync(join(w.dest, "foreign.txt"), "not the hub's\n");
    rmSync(join(w.home, ".installagents", "grant.json"));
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
    writeGrant(w.home, [canonical(w.skill)], ["codex"], ["remove"]);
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
    rmSync(join(w.home, ".installagents", "grant.json"));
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

  it("warns about an edited owned skill before the MCP no-grant remove preview (D-174)", async () => {
    const w = await installDemo();
    writeFileSync(join(w.dest, "SKILL.md"), "# edited by the person\n");
    rmSync(join(w.home, ".installagents", "grant.json"));
    const before = journalEvents(w.home).length;
    const warning = "replacing " + w.dest + ": 1 file(s) that differ from the copy this write makes";
    const preview = await w.hub.call("hub_remove", { name: w.name });
    const data = preview.data as { needsConfirmation?: boolean; authorize?: string; preview?: { destinations?: string[] } };
    expect(preview.ok).toBe(false);
    expect(preview.exit).toBe(EXIT.needsHuman);
    expect(data.needsConfirmation).toBe(true);
    expect(data.authorize).toBeDefined();
    expect(data.preview?.destinations).toEqual([w.dest]);
    expect(preview.lines[0]).toBe(warning);
    expect(preview.lines[1]).toBe("would remove " + w.name + " from " + w.dest);
    expect(preview.lines[2]).toContain("to authorise this write: ");
    expect(journalEvents(w.home).length).toBe(before + 1);
    expect(journalEvents(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    writeGrant(w.home, [canonical(w.skill)], ["codex"], ["remove"]);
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
    rmSync(join(w.home, ".installagents", "grant.json"));
    const legacy = join(w.home, ".legacy", "skills", w.name);
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(w.dest, legacy);
    const statePath = join(w.home, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === w.dest)!;
    state.records.push({ ...record, target: legacy });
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
    grantFor(home, [artifact], ["install"]);
    const hub = createHubTools({ home, projectRoot: home });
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

  it("names the entry and scope when hub_update finds a corrupt manifest", async () => {
    const w = world();
    grantFor(w.home, [w.skill], ["install", "update"]);
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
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
