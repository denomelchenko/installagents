import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { WRITE_VERBS } from "../../core/src/authorise.js";
import { canonical, grantRecordId, issueGrantRecord } from "../../core/src/grant.js";
import { recordIntent } from "../../core/src/state.js";
import { sourceTreeDigest, treeDigest } from "../../core/src/store.js";
import { EXIT, runCli } from "../src/index.js";
import { createContext } from "../../app/src/context.js";
import { updateUseCase } from "../../app/src/install.js";

interface World { home: string; projectRoot: string; skill: string; name: string; lines: string[] }
function world(): World {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "scripts", "run.sh"), "echo hi");
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()!, lines: [] };
}
// The writer wait is injected short (1.1): a case that holds a lock on purpose measures the
// lock's refusal, not the minute a real run would wait.
const deps = (w: World) => ({ home: w.home, projectRoot: w.projectRoot, out: (l: string) => w.lines.push(l), writerWaitMs: 300 });

  // A flag that works but is undocumented is a flag nobody uses, and the refusal that guards the
  // other value is invisible too: `--scope all` on a writing verb is refused, and the usage line
  // said only `[--project]` about the four verbs that accept `--scope user|project`.
  it("documents the scope flag on every writing verb", async () => {
    const w = world();
    expect(await runCli(["nonsense"], deps(w))).toBe(EXIT.needsHuman);
    const usage = w.lines.join("\n").replace(/^usage: /, "");
    for (const verb of ["install", "remove", "repair", "authorize"]) {
      // ` | ` with spaces is the separator between verb segments; a bare `|` also splits the flag
      // value `--project|--scope user|project`, which would cut the segment before `--scope`.
      const segment = usage.split(" | ").find((s) => s.trim().startsWith(verb));
      expect(segment, verb).toBeDefined();
      expect(segment, verb).toMatch(/--scope user\|project/);
    }
    expect(usage).toMatch(/--scope all is refused/);
  });

  // `--scope` is the flag every read verb accepts, so a person carries it to a write verb. A write
  // verb that accepts it and then writes the user root deletes the wrong copy and says it succeeded.
  it("remove --scope project removes the project copy, not the user one", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm", "--scope", "project"], deps(w))).toBe(EXIT.clean);
    const project = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    const user = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(project.entries.some((e) => e.name === w.name)).toBe(false);   // the named root lost it
    expect(user.entries.some((e) => e.name === w.name)).toBe(true);       // the other root kept it
  });

  it("a writing verb refuses --scope all instead of guessing a root", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--scope", "all"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toMatch(/one root/);
    expect(existsSync(join(w.home, ".installagents", "state.json"))).toBe(false);   // nothing moved
  });

  // `remove` and `repair` exist to repair a state the person cannot edit by hand. A config that is
  // not parseable is exactly that state, so answering it with a stack is the one answer that helps
  // nobody — and `install` already answers it with a sentence.
  for (const verb of ["remove", "repair"] as const) {
    it(`${verb} of an mcp_server answers a damaged config with a sentence, not a stack`, async () => {
      const w = world();
      const artifact = mkdtempSync(join(tmpdir(), "h16-"));
      writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
        kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
        digest: "a".repeat(64), targets: ["codex"], provenance: { source: artifact },
        server: { command: "node", args: ["server.js"] },
      }));
      const name = artifact.split("/").filter(Boolean).pop()!;
      expect(await runCli(["install", artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
      writeFileSync(join(w.home, ".codex", "config.toml"), "not toml {{{ = =");
      w.lines = [];
      const code = await runCli([verb, name, "--confirm"], deps(w));
      const out = w.lines.join("\n");
      expect(code).toBe(EXIT.needsHuman);
      expect(out).toMatch(/cannot read the config/);
      expect(out).not.toMatch(/\n\s+at /);
    });
  }

  // The lock is what `list` and `verify` read. A config entry deleted while the lock still names it
  // makes those two verbs report a server that is not there, and nothing tells the person which half
  // of the removal happened.
  // `codex` writes `.codex/config.toml` and `cursor` writes `.cursor/mcp.json`, so a repair touches
  // two sites. A bare loop writes the first and throws on the second, leaving a config that half
  // agrees with the lock; each write hands back its undo, so the first can be put back.
  it("a repair that fails on the second site puts the first back", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "h24-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex", "cursor"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    const name = artifact.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", artifact, "--target", "codex,cursor", "--confirm"], deps(w))).toBe(EXIT.clean);
    const first = join(w.home, ".codex", "config.toml");
    const before = readFileSync(first, "utf8");
    writeFileSync(join(w.home, ".cursor", "mcp.json"), "{ not json");
    w.lines = [];
    expect(await runCli(["repair", name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).not.toMatch(/repaired/);
    expect(readFileSync(first, "utf8")).toBe(before);
  });

  it("a healthy repair still writes every site", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "h24b-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex", "cursor"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    const name = artifact.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", artifact, "--target", "codex,cursor", "--confirm"], deps(w))).toBe(EXIT.clean);
    rmSync(join(w.home, ".codex", "config.toml"));
    rmSync(join(w.home, ".cursor", "mcp.json"));
    w.lines = [];
    expect(await runCli(["repair", name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/repaired/);
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain(name);
    expect(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).toContain(name);
  });

  it("a failed lock write leaves the removed mcp_server in the config", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "h17-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    const name = artifact.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const configFile = join(w.home, ".codex", "config.toml");
    const before = readFileSync(configFile, "utf8");
    const stateDir = join(w.home, ".installagents");
    chmodSync(stateDir, 0o500);
    try {
      await expect(runCli(["remove", name, "--confirm"], deps(w))).rejects.toThrow();
    } finally {
      chmodSync(stateDir, 0o700);
    }
    expect(readFileSync(configFile, "utf8")).toBe(before);
    const lock = JSON.parse(readFileSync(join(stateDir, "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === name)).toBe(true);
  });

  it("removes an mcp_server from both the config and the lock when nothing fails", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "h17-ok-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    const name = artifact.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).not.toMatch(new RegExp(name));
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === name)).toBe(false);
  });

  // A skill whose stored blob cannot be read is the state `repair` exists to describe. The tree
  // record reads fine, so the failure comes from the blob — which used to leave `repair` with no
  // output at all, only a stack from bin.ts.
  it("repair answers an unreadable blob with a sentence, not a stack", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    const blobs = readdirSync(join(store, "blobs"));
    expect(blobs.length).toBeGreaterThan(0);
    const victim = join(store, "blobs", blobs[0]!);
    chmodSync(victim, 0o000);
    try {
      w.lines = [];
      const code = await runCli(["repair", w.name, "--confirm"], deps(w));
      const out = w.lines.join("\n");
      expect(code).toBe(EXIT.needsHuman);
      expect(out).toMatch(/cannot be read|cannot replay/);
      expect(out).not.toMatch(/\n\s+at /);
    } finally {
      chmodSync(victim, 0o644);
    }
  });

  it("answers an unreadable tree record with one sentence, not a stack", async () => {
    const w = world();
    const digest = "e".repeat(64);
    const tree = join(w.home, ".installagents", "store", "trees", digest);
    mkdirSync(dirname(tree), { recursive: true });
    writeFileSync(tree, JSON.stringify([{ path: "manifest.json", mode: "file", digest: "f".repeat(64) }]));
    // The matrix reads the store only for an mcp_server entry, and only once the harness config exists.
    mkdirSync(join(w.home, ".codex"), { recursive: true });
    writeFileSync(join(w.home, ".codex", "config.toml"), '[mcp_servers.x]\ncommand = "node"\n');
    writeFileSync(join(w.home, ".installagents", "lock.json"), JSON.stringify({
      version: 1,
      entries: [{ name: "x", kind: "mcp_server", source: "local", ref: "/tmp/x", targets: ["codex"], digest }],
    }));
    chmodSync(tree, 0o000);
    try {
      const code = await runCli(["list"], deps(w));
      const out = w.lines.join("\n");
      expect(code).toBe(EXIT.needsHuman);
      expect(out).toMatch(/cannot read the tree record/);
      expect(out).not.toMatch(/\n\s+at /);   // a sentence, not a stack
    } finally {
      chmodSync(tree, 0o644);
    }
  });

describe("cli", () => {
  // D-37: a killed install leaves a `.hub-*` sibling, an uncommitted intent and no lock entry, so
  // `remove` calls the bytes foreign and `doctor` reconciled nothing. The window is what separates
  // a killed install from one running now.
  // D-38: the door is asked before the tree is read, so a refused install cannot spend memory on it.
  // An unreadable file is the cheapest proof that nothing opened it.
  it("refuses an install before it reads the tree", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const unreadable = join(skill, "secret.md");
    writeFileSync(unreadable, "# s");
    chmodSync(unreadable, 0o000);
    try {
      const lines: string[] = [];
      expect(await runCli(["install", skill, "--target", "codex"], { home, projectRoot, out: (l) => lines.push(l) })).toBe(EXIT.needsHuman);
      expect(lines.join("\n")).toContain("would install");
    } finally {
      chmodSync(unreadable, 0o644);
    }
  });

  // D-37: the sweep waits until the install is committed to writing, so a refused call must leave
  // the evidence where it is — otherwise the retry erases what `doctor` was going to name.
  it("leaves a stale temp alone when the install is refused", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const leftover = join(home, ".agents", "skills", ".hub-00000000-0000-4000-8000-000000000000");
    mkdirSync(leftover, { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(leftover, old, old);
    const lines: string[] = [];
    expect(await runCli(["install", skill, "--target", "codex"], { home, projectRoot, out: (l) => lines.push(l) })).toBe(EXIT.needsHuman);
    expect(existsSync(leftover)).toBe(true);
  });

  it("names a stale install temp as an interrupted install", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const lines: string[] = [];
    const deps = { home, projectRoot, out: (l: string) => lines.push(l) };
    const leftover = join(home, ".claude", "skills", ".hub-00000000-0000-4000-8000-000000000000");
    mkdirSync(leftover, { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(leftover, old, old);
    expect(await runCli(["doctor"], deps)).toBe(EXIT.drift);
    expect(lines.join("\n")).toContain("interrupted");
    expect(lines.join("\n")).toContain(leftover);
  });

  it("installs, verifies, lists, detects drift and removes", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("installed");
    const stateFile = join(w.home, ".installagents", "state.json");
    const afterInstall = JSON.parse(readFileSync(stateFile, "utf8")) as { records: Array<{ target: string; state: string; at: string }> };
    expect(afterInstall.records.every((r) => r.state === "committed")).toBe(true);
    expect(afterInstall.records.some((r) => r.target.endsWith(w.name))).toBe(true);
    expect(afterInstall.records[0]!.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const { rows } = JSON.parse(w.lines.join("\n")) as { grant: unknown; rows: { name: string; harness: string; origin: string }[] };
    const mine = rows.filter((r) => r.name === w.name);
    expect(mine.length).toBe(3); // claude-code + codex + openhands all read the same .agents/skills bytes
    expect(mine.every((r) => r.origin === "hub")).toBe(true);
    writeFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "# changed");
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(JSON.parse(readFileSync(stateFile, "utf8")).records.some((r: { target: string }) => r.target.endsWith(w.name))).toBe(false);
  });

  // D-28: refusal is the default. The flag is the floor a grant will later replace (GR-1); until
  // the command says --confirm, a writing verb prints what it would do and writes nothing.
  it("writes nothing until the install is confirmed", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".agents/skills", w.name, "SKILL.md"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    expect(w.lines.join("\n")).toContain("confirm");
  });

  it("writes nothing until the remove is confirmed", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.needsHuman);
    expect(readFileSync(skill, "utf8")).toBe("# demo");
    expect(w.lines.join("\n")).toContain("confirm");
  });

  // The floor moved behind one door: these two cases pin the behaviour a caller already had, so a
  // refactor of the gate cannot widen it. They pass before the change and after it.
  it("refuses install and remove without a confirmation, naming what would change", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`would install ${w.name} into`);
    expect(w.lines.join("\n")).toContain("rerun with --confirm to write");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`would remove ${w.name} from`);
    expect(w.lines.join("\n")).toContain("rerun with --confirm to remove");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(true);
  });

  it("asks the door for every writing verb in its inventory", async () => {
    const w = world();
    // remove and repair can name nothing until a confirmed install has written the lock entry.
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    for (const verb of WRITE_VERBS) {
      if (verb === "update") continue; // no CLI verb: `update` is answered by the hub_update tool
      w.lines = [];
      const argv = verb === "install" ? ["install", w.skill, "--target", "codex"] : [verb, w.name];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain(`would ${verb} ${w.name} `);
    }
  });

  it("refuses to repair without a confirmation and leaves the damaged copy alone", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    writeFileSync(join(dest, "SKILL.md"), "# damaged");
    w.lines = [];
    expect(await runCli(["repair", w.name], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`would repair ${w.name} into`);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# damaged");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("prints advice the repair verb accepts", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "# damaged");
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    const advice = w.lines.find((l) => l.includes("run repair"))!;
    const argv = advice.slice(advice.indexOf("repair")).split(" ").filter((t) => t && t !== "--project");
    w.lines = [];
    expect(await runCli(argv, deps(w))).toBe(EXIT.clean);
  });

  // Finding 9: `doctor` told the operator to "reinstall to repair", which needs the source the
  // damaged destination was installed from. Once that source is gone the advice cannot be followed,
  // so the hub replays the tree it stored instead and `doctor` names the verb that exists.
  it("repairs a destination whose source is gone", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "tampered");
    rmSync(w.skill, { recursive: true, force: true }); // the source the reinstall would read
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain(`repair ${w.name}`);
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
  });

  // F1 of the Task 1 review: the Rule 25 shape. The lock names the destination and the dated state
  // holds no record of it, which is how a version-1 install looks. `findBlockingDest` admits it, so
  // the repair must admit it too; the guard refused it, and doctor's advice then could not be
  // followed for exactly that row.
  it("repairs a destination the lock vouches for when the state record is gone", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    writeFileSync(skill, "tampered");
    rmSync(join(w.home, ".installagents", "state.json")); // a version-1 install: the lock is the only record
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain(`repair ${w.name}`);
    w.lines = [];
    const code = await runCli(["repair", w.name, "--confirm"], deps(w));
    expect(w.lines.join("\n")).not.toContain("not ours");
    expect(code).toBe(EXIT.clean);
    expect(readFileSync(skill, "utf8")).toBe("# demo");
  });

  // The record format changed under installs made before it: their tree entries carry no per-file
  // digests. `repair` must refuse those with a sentence, not throw on the missing digest.
  it("refuses to repair a tree record the hub cannot replay", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: Array<{ digest: string }> };
    writeFileSync(join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest), JSON.stringify([{ path: "SKILL.md", mode: "file" }]));
    w.lines = [];
    expect(await runCli(["repair", w.name], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`the store cannot replay ${w.name}'s tree; reinstall from a source`);
  });

  // F2 of the Task 1 review: the digest re-check had no case, so deleting it left the suite green.
  // With the recorded bytes replaced in the store the reconstruction cannot equal the lock's digest,
  // and repair must refuse before it writes anything.
  it("refuses a repair whose stored bytes no longer match the lock", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const blobs = join(w.home, ".installagents", "store", "blobs");
    for (const blob of readdirSync(blobs)) writeFileSync(join(blobs, blob), "different bytes");
    const skill = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    writeFileSync(skill, "tampered");
    w.lines = [];
    expect(await runCli(["repair", w.name], deps(w))).toBe(EXIT.needsHuman);
    // 0.2: the refusal now lands at the read — a blob whose bytes do not hash to its name is
    // refused by the store itself, before the tree comparison this case used to reach.
    expect(w.lines.join("\n")).toContain("the store cannot replay");
    expect(readFileSync(skill, "utf8")).toBe("tampered");
  });

  // Finding 1 of the 2026-10-25 audit, re-measured at HEAD 97da7df: install hashed a globally
  // sorted path list while verify hashed readdir order, so `a/` beside `a.txt` was permanently red.
  it("verifies a clean install clean when a directory name is a prefix of a file name", async () => {
    const w = world();
    mkdirSync(join(w.skill, "a"), { recursive: true });
    writeFileSync(join(w.skill, "a", "x"), "x\n");
    writeFileSync(join(w.skill, "a.txt"), "t\n");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
  });

  // The plan's Task 7 Step 1, verbatim: install <dir> --target codex → file on disk →
  // verify exit 0 → change one byte → verify exit 3 → remove takes back only its own.
  // Runs against a throwaway HOME (mkdtempSync); the real $HOME is only ever read, at
  // the end, to show the bytes did not land there.
  it("Plan Task 7 Step 1: install → verify 0 → one byte → verify 3 → remove only its own", async () => {
    const w = world();
    const ours = join(w.home, ".agents", "skills", w.name);

    // A foreign artifact in the same harness root: remove must not take it, and it is
    // not the hub's to remove. Seeded before the install so `verify` sees it too.
    const foreign = join(w.home, ".agents", "skills", "foreign-skill");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# foreign\n");

    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(ours, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(ours, "scripts", "run.sh"), "utf8")).toBe("echo hi");

    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);

    writeFileSync(join(ours, "SKILL.md"), `${readFileSync(join(ours, "SKILL.md"), "utf8")}x`);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("drift");

    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(ours)).toBe(false);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign\n");

    // What remove refused to touch is still not ours.
    w.lines = [];
    expect(await runCli(["remove", "foreign-skill", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("not ours");
    expect(existsSync(join(foreign, "SKILL.md"))).toBe(true);

    // The lock is clean too: the hub no longer knows the artifact, only sees the foreign row.
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const { rows } = JSON.parse(w.lines.join("\n")) as { grant: unknown; rows: { name: string; origin: string }[] };
    expect(rows.some((r) => r.name === w.name)).toBe(false);
    expect(rows.find((r) => r.name === "foreign-skill")?.origin).toBe("foreign");

    // Read-only control: the cycle wrote into the throwaway home, never the operator's.
    const realHome = process.env["HOME"];
    if (realHome) {
      expect(existsSync(join(realHome, ".agents", "skills", w.name))).toBe(false);
      expect(existsSync(join(realHome, ".claude", "skills", w.name))).toBe(false);
    }
  });

  // Plan Task 7 exit codes: 2 is "changed/conflicting". A directory that is present under our
  // name, in a harness root, with no lock entry behind it is somebody else's — installing over it
  // used to exit 0 and replace the bytes. The bytes are compared before and after, not just the
  // code, because the point of the branch is that nothing was written.
  it("refuses to install over an artifact the hub does not own, and exits 2", async () => {
    const w = world();
    const foreign = join(w.home, ".agents", "skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# foreign, not ours\n");

    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(w.lines.join("\n")).toContain("conflict");
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign, not ours\n");
    expect(existsSync(join(foreign, "scripts"))).toBe(false); // the whole source tree stayed out

    // Nothing was recorded, so the artifact is still nobody's: a later install still refuses,
    // and remove still declines to touch it.
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign, not ours\n");

    // With the same name in the lock, the destination is ours to replace, including after its
    // bytes changed: drift does not make an owned artifact somebody else's.
    const locked = world();
    expect(await runCli(["install", locked.skill, "--target", "codex", "--confirm"], deps(locked))).toBe(EXIT.clean);
    const ours = join(locked.home, ".agents", "skills", locked.name, "SKILL.md");
    writeFileSync(ours, "# changed underneath\n");
    locked.lines = [];
    expect(await runCli(["install", locked.skill, "--target", "codex", "--confirm"], deps(locked))).toBe(EXIT.clean);
    expect(readFileSync(ours, "utf8")).toBe("# demo");
  });

  it("refuses a source link that points outside the artifact", async () => {
    const w = world();
    symlinkSync("/etc/hosts", join(w.skill, "leak"));
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("keeps an internal link and verifies it clean", async () => {
    const w = world();
    writeFileSync(join(w.skill, "real.md"), "r\n");
    symlinkSync("real.md", join(w.skill, "alias.md"));
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    expect(lstatSync(join(w.home, ".agents", "skills", w.name, "alias.md")).isSymbolicLink()).toBe(true);
  });

  it("installs and verifies an internal link when the source is a relative path", async () => {
    const w = world();
    writeFileSync(join(w.skill, "real.md"), "r\n");
    symlinkSync("real.md", join(w.skill, "alias.md"));
    const rel = relative(process.cwd(), w.skill);
    expect(await runCli(["install", rel, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
  });

  it("refuses a name that would leave the harness root", async () => {
    const w = world();
    const victim = join(w.home, ".claude", "skills", "victim");
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "file"), "keep\n");
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "lock.json"), JSON.stringify({
      version: 1,
      entries: [{ name: "..", kind: "skill", source: "local", ref: "/tmp/x", digest: "b".repeat(64), licenseSource: "unknown", targets: ["claude-code"], renderVersion: 1 }],
    }));
    expect(await runCli(["remove", "..", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(readFileSync(join(victim, "file"), "utf8")).toBe("keep\n");
  });

  // D-10, second half: `Store`'s constructor creates `blobs/` and `trees/`, and runCli built it
  // before it looked at the command — so every invocation, including a read-only one, wrote
  // `~/.installagents/store/` into the caller's home. The store is built where bytes are first
  // written now, so a read-only verb (and a bare call that only prints usage) leaves nothing.
  it("read-only verbs leave no store behind; the first write creates it", async () => {
    const w = world();
    const state = join(w.home, ".installagents");

    expect(await runCli(["list"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["repair"], deps(w))).toBe(EXIT.needsHuman);
    expect(await runCli([], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(state)).toBe(false);

    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(state, "store", "blobs"))).toBe(true);
    expect(existsSync(join(state, "store", "trees"))).toBe(true);
    expect(existsSync(join(state, "lock.json"))).toBe(true);
  });

  // D-10, first half: `bin.ts` ended with `process.exit(code)`, which cut `serve` the moment
  // `runCli` resolved — `serveSite` resolves when the socket is bound, and the open socket is what
  // keeps the process alive afterwards. The decision is asserted from the source because
  // `pnpm test` runs before `pnpm build`: a vitest test that needs `dist/` would not be honest.
  // The process-level proof is the hand-run of `dist/cli/src/bin.js` recorded in the task output.
  it("the CLI entry records the exit code instead of forcing the process to exit", () => {
    const bin = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "bin.ts"), "utf8");
    expect(bin).not.toContain("process.exit(");
    expect(bin).toContain("process.exitCode");
  });

  // t10's W-1, both halves, in the three positions a caller can write the flag. It used to be read
  // as `rest[i + 1]`, so the trailing form the usage line advertises had nothing after it and read
  // as absent — the scope stayed "user" and the bytes went to the caller's home while the command
  // reported success. Read in any other position it did set the project scope, and then died on
  // `writeLock` because `<projectRoot>/.installagents/` was never created.
  it("--project is read where it stands, and writes bytes and lock into the project", async () => {
    const positions: ReadonlyArray<readonly string[]> = [
      ["--project"],
      ["--target", "codex", "--project"],
      ["--project", "--target", "codex"],
    ];
    for (const tail of positions) {
      const w = world();
      expect(await runCli(["install", w.skill, "--confirm", ...tail], deps(w))).toBe(EXIT.clean);

      // The bytes and the lock are inside the project...
      expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
      expect(existsSync(join(w.projectRoot, ".installagents", "lock.json"))).toBe(true);
      // ...and the caller's home was not touched at all, which is the point of the flag.
      expect(existsSync(join(w.home, ".agents"))).toBe(false);
      expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    }
  });

  // The other scope, unchanged: no flag means the home directory is the root, as before.
  it("without --project, bytes and lock still land under the caller's home", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(true);
    expect(existsSync(join(w.projectRoot, ".agents"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".installagents"))).toBe(false);
  });

  // `verify` and `remove` follow the same scope, and `remove` reaches the second `writeLock` —
  // the path the install test above never touches. Same throwaways, same two roots asserted.
  it("--project scopes the read-only verbs and remove too", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--project", "--confirm"], deps(w))).toBe(EXIT.clean);

    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.clean);

    w.lines = [];
    expect(await runCli(["list", "--json", "--project"], deps(w))).toBe(EXIT.clean);
    const { rows } = JSON.parse(w.lines.join("\n")) as { grant: unknown; rows: { name: string; path: string }[] };
    expect(rows.some((r) => r.name === w.name && r.path.startsWith(w.projectRoot))).toBe(true);

    w.lines = [];
    expect(await runCli(["remove", w.name, "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
    // The lock stayed in the project across both writes; the home never grew the directory.
    expect(existsSync(join(w.projectRoot, ".installagents", "lock.json"))).toBe(true);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.home, ".agents"))).toBe(false);
  });

  // Finding 6: a read verb read only the user lock, so a project install was invisible to a plain
  // `verify` — it printed "ok: 0 hub entries verified" and exited 0 over a tampered project artifact.
  it("fails a tampered project artifact without a flag", async () => {
    const w = world();
    const lines: string[] = [];
    const projectDeps = { ...deps(w), out: (l: string) => lines.push(l) };
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], projectDeps)).toBe(EXIT.clean);
    writeFileSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"), "# tampered");
    lines.length = 0;
    const code = await runCli(["verify"], projectDeps);
    // The sentence, not only the code: the defect is that this line claims a clean hub.
    expect(lines.join("\n")).not.toContain("ok: 0 hub entries verified");
    expect(code).toBe(EXIT.drift);
    // F3 of the Task 1 review: the printed advice carries the scope flag that makes it runnable.
    lines.length = 0;
    expect(await runCli(["doctor"], projectDeps)).toBe(EXIT.drift);
    expect(lines.join("\n")).toContain(`repair ${w.name} --confirm --project`);
  });

  // The other half of finding 6: a row did not say which root it was found under, so two installs
  // of one name — one per scope — were indistinguishable in the JSON a surface reads.
  it("names the scope of every row", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const { rows } = JSON.parse(w.lines.join("\n")) as { grant: unknown; rows: { name: string; scope: string }[] };
    expect(new Set(rows.filter((r) => r.name === w.name).map((r) => r.scope))).toEqual(new Set(["user", "project"]));
  });

  it("answers a malformed lock with a sentence and a documented code", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "lock.json"), "{ this is not json");
    expect(await runCli(["list"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("cannot read the lock");
  });

  it("leaves nothing behind when the second target fails", async () => {
    const w = world();
    mkdirSync(join(w.home, ".claude"), { recursive: true });
    writeFileSync(join(w.home, ".claude", "skills"), "blocking file\n"); // ENOTDIR on the second target
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });

  it("keeps the first harness when the same name is installed for a second one", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.home, ".claude", "skills", w.name))).toBe(false);
  });

  it("refuses to run while another install holds the writer lock", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "lock.json.writer"), String(process.pid));
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("another install is running");
  });

  // D-31: the file carries the holder's pid and the mtime is set once, so a slow holder looks
  // exactly like a dead one. The pid decides; the window only covers a pid that cannot be probed.
  it("steals a writer file whose holder is gone, however old its mtime", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    // A child that has already exited: its pid is readable, and no process holds it any more.
    const gone = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(writer, String(gone.pid));
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(writer, old, old);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("keeps the lock of a live holder older than the stale window", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    writeFileSync(writer, String(process.pid));
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(writer, old, old);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("another install is running; try again in a moment");
    expect(existsSync(writer)).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("still steals an unreadable writer file once the window has passed", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    writeFileSync(writer, "a writer that wrote no pid\n");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(writer, old, old);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("answers a damaged metadata record with a sentence, not a stack", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const meta = join(w.home, ".installagents", "store", "meta");
    const first = readdirSync(meta)[0];
    if (first === undefined) throw new Error("the install wrote no meta record");
    writeFileSync(join(meta, first), "{");
    expect(await runCli(["export", "--out", join(w.home, "out")], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("not valid JSON");
  });

  it("does not overwrite a foreign directory that shares a name with one of ours", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const foreign = join(w.home, ".claude", "skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "FOREIGN\n");
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("FOREIGN\n");
  });
});

/** Every file under a scope's store, by `sub/name` and size: the set a prune is allowed to change. */
function storeFiles(root: string): Map<string, number> {
  const files = new Map<string, number>();
  for (const sub of ["blobs", "trees", "meta"]) {
    const dir = join(root, ".installagents", "store", sub);
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir).sort()) files.set(`${sub}/${name}`, statSync(join(dir, name)).size);
  }
  return files;
}
const storeFile = (root: string, sub: string, name: string): string => join(root, ".installagents", "store", sub, name);
const lockedDigest = (root: string): string =>
  (JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] }).entries[0]!.digest;

/** Every file's bytes under a directory, keyed by its relative path. */
function treeFiles(dir: string): Map<string, string> {
  const files = new Map<string, string>();
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) walk(path);
      else files.set(relative(dir, path), readFileSync(path, "utf8"));
    }
  };
  walk(dir);
  return files;
}

// The store keeps every version it was ever built from, and nothing removes one: the superseded
// bytes stay until a person confirms a prune. What a prune may not touch is the whole design.
describe("prune", () => {
  // Every other writing verb answers a held lock with one sentence and exit 5; a throw out of
  // `runCli` is a stack trace to the person and exit 1, which is not an answer.
  // The case waits out the writer deadline twice by design (the wait is injected short in `deps`,
  // core/writerlock.ts), so it needs a budget above vitest's 5000ms default rather than most of it.
  it("answers a held writer lock with one sentence, not a stack trace", { timeout: 15_000 }, async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".installagents", "lock.json.writer"), String(process.pid));
    for (const argv of [["prune"], ["prune", "--confirm"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines).toEqual(["another install is running; try again in a moment"]);
    }
  });

  // A preview promises to write nothing, and the state root is a write: the lock file lives in it.
  // On a verb that deletes, a typo must not widen the blast radius to both roots in silence.
  it("refuses a scope it does not know instead of reading it as both", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(storeFiles(w.home).size).toBe(7);
    expect(storeFiles(w.projectRoot).size).toBe(7);
    w.lines = [];
    expect(await runCli(["prune", "--confirm", "--scope", "projet"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toBe("unknown scope: projet; the scopes are user, project and all");
    expect(storeFiles(w.home).size).toBe(7);
    expect(storeFiles(w.projectRoot).size).toBe(7);
  });

  it("creates nothing when there is no store to prune", async () => {
    const w = world();
    expect(await runCli(["prune"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toBe("would delete 0 files (0 bytes); rerun with --confirm to prune");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".installagents"))).toBe(false);
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toBe("pruned 0 files (0 bytes)");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".installagents"))).toBe(false);
  });

  it("deletes nothing without --confirm and says what it would take", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const before = storeFiles(w.home);
    w.lines = [];
    expect(await runCli(["prune"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toMatch(/^would delete 3 files \(\d+ bytes\); rerun with --confirm to prune$/);
    expect(storeFiles(w.home)).toEqual(before);
  });

  it("runs in a store a stray file was dropped into", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    // What Finder leaves behind when a person opens the store to look at it.
    writeFileSync(join(w.home, ".installagents", "store", "meta", ".DS_Store"), "");
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/);
    expect(existsSync(storeFile(w.home, "meta", ".DS_Store"))).toBe(true); // not a record of ours
  });

  it("deletes the superseded version and still lets repair replay", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const superseded = lockedDigest(w.home);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/);
    expect(existsSync(storeFile(w.home, "trees", superseded))).toBe(false);
    expect(existsSync(storeFile(w.home, "meta", `${superseded}.json`))).toBe(false);
    expect(storeFiles(w.home).size).toBe(4);
    // The case that proves the prune did not eat a read path: the live version still replays.
    rmSync(join(w.home, ".agents", "skills", w.name), { recursive: true, force: true });
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "scripts", "run.sh"), "utf8")).toBe("echo hi");
  });

  it("empties the store once every artifact is removed", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(storeFiles(w.home).size).toBe(7); // remove reclaims nothing; the bytes stay until a prune
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned 7 files \(\d+ bytes\)$/);
    expect(storeFiles(w.home).size).toBe(0);
  });

  it("deletes no blob when a lock names a tree record it cannot read", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const superseded = lockedDigest(w.home);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const live = lockedDigest(w.home);
    writeFileSync(storeFile(w.home, "trees", live), "{ not json");
    const blobs = [...storeFiles(w.home)].filter(([name]) => name.startsWith("blobs/"));
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`the store cannot read a tree a lock names (${live.slice(0, 12)}); the blobs were left alone`);
    expect([...storeFiles(w.home)].filter(([name]) => name.startsWith("blobs/"))).toEqual(blobs);
    expect(existsSync(storeFile(w.home, "trees", superseded))).toBe(false);
    expect(existsSync(storeFile(w.home, "meta", `${superseded}.json`))).toBe(false);
  });

  // The same rule as a damaged record: an absent one names no blobs, so pruning on the guess that
  // it named none is how a destination ends up replayed as empty bytes.
  it("deletes no blob when the store has lost a tree record a lock names", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const superseded = lockedDigest(w.home);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const live = lockedDigest(w.home);
    rmSync(storeFile(w.home, "trees", live));
    const blobs = [...storeFiles(w.home)].filter(([name]) => name.startsWith("blobs/"));
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`the store cannot read a tree a lock names (${live.slice(0, 12)}); the blobs were left alone`);
    expect([...storeFiles(w.home)].filter(([name]) => name.startsWith("blobs/"))).toEqual(blobs);
    expect(existsSync(storeFile(w.home, "trees", superseded))).toBe(false); // the dead records still went
  });

  it("keeps a digest only the other scope's lock names", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const user = storeFiles(w.home);
    const project = storeFiles(w.projectRoot);
    w.lines = [];
    // The user lock no longer names the first version, the project lock still does: the reference
    // set is both locks, so that version's user-store records survive.
    expect(await runCli(["prune", "--confirm", "--scope", "user"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toBe("pruned 0 files (0 bytes)");
    expect(storeFiles(w.home)).toEqual(user);
    expect(storeFiles(w.projectRoot)).toEqual(project);
  });

  it("touches nothing outside the store", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const skills = join(w.home, ".agents", "skills");
    mkdirSync(join(skills, ".hub-00000000-0000-0000-0000-000000000000"), { recursive: true });
    writeFileSync(join(skills, ".hub-00000000-0000-0000-0000-000000000000", "SKILL.md"), "# leftover\n");
    recordIntent(join(w.home, ".installagents", "state.json"), join(skills, w.name), lockedDigest(w.home));
    const before = {
      skills: treeFiles(skills),
      lock: readFileSync(join(w.home, ".installagents", "lock.json"), "utf8"),
      state: readFileSync(join(w.home, ".installagents", "state.json"), "utf8"),
    };
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/);
    expect(treeFiles(skills)).toEqual(before.skills);
    expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(before.lock);
    expect(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")).toBe(before.state);
  });
});

function mcpWorld() {
  const w = world();
  const artifact = mkdtempSync(join(tmpdir(), "mcp-"));
  writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
    kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
    digest: "a".repeat(64), targets: ["codex"], provenance: { source: artifact },
    server: { command: "node", args: ["server.js"], env: { LOG: "debug" } },
  }));
  return { ...w, artifact, mcpName: artifact.split("/").filter(Boolean).pop()! };
}

describe("mcp install", () => {
  it("writes one entry into each of the five documented config files", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "claude-code,codex,cursor,opencode,windsurf-devin", "--confirm"], deps(w))).toBe(EXIT.clean);
    const read = (p: string) => readFileSync(p, "utf8");
    expect(JSON.parse(read(join(w.home, ".claude.json"))).mcpServers[w.mcpName]).toEqual({ command: "node", args: ["server.js"], env: { LOG: "debug" } });
    expect(read(join(w.home, ".codex", "config.toml"))).toContain(`[mcp_servers.${w.mcpName}]`);
    expect(JSON.parse(read(join(w.home, ".cursor", "mcp.json"))).mcpServers[w.mcpName]).toEqual({ type: "stdio", command: "node", args: ["server.js"], env: { LOG: "debug" } });
    expect(JSON.parse(read(join(w.home, ".config", "opencode", "opencode.json"))).mcp[w.mcpName]).toEqual({ type: "local", command: ["node", "server.js"], environment: { LOG: "debug" } });
    expect(JSON.parse(read(join(w.home, ".config", "devin", "mcp_config.json"))).mcpServers[w.mcpName]).toEqual({ command: "node", args: ["server.js"], env: { LOG: "debug" } });
  });
  it("records the true kind and writes no dated state for a config entry", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "codex", "--confirm"], deps(w));
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8"));
    expect(lock.entries[0].kind).toBe("mcp_server");
    expect(existsSync(join(w.home, ".installagents", "state.json"))).toBe(false);
  });
  it("keeps a server the hub did not write and refuses to overwrite it", async () => {
    const w = mcpWorld();
    mkdirSync(join(w.home, ".cursor"), { recursive: true });
    writeFileSync(join(w.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [w.mcpName]: { command: "user-made" } } }));
    expect(await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(w.lines.join("\n")).toContain("conflict");
  });
  it("refuses a harness with no documented config file, and a mixed list refuses whole", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "openhands", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("openhands");
    w.lines = [];
    expect(await runCli(["install", w.artifact, "--target", "codex,openhands", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);
  });
  it("refuses a damaged config file and writes nothing", async () => {
    const w = mcpWorld();
    mkdirSync(join(w.home, ".cursor"), { recursive: true });
    writeFileSync(join(w.home, ".cursor", "mcp.json"), "{ not json");
    expect(await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).toBe("{ not json");
  });
  it("refuses an mcp artifact without a valid server block", async () => {
    const w = mcpWorld();
    writeFileSync(join(w.artifact, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "files", source: { kind: "local", ref: w.artifact }, digest: "a".repeat(64) }));
    expect(await runCli(["install", w.artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);
  });
  it("refuses to install an mcp artifact over a skill of the same name", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const sameName = join(w.home, "elsewhere", w.name);
    cpSync(w.artifact, sameName, { recursive: true });
    expect(await runCli(["install", sameName, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
  });
  it("refuses to install a skill over an mcp artifact of the same name", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const sameName = join(w.home, "elsewhere-skill", w.mcpName);
    cpSync(w.skill, sameName, { recursive: true });
    expect(await runCli(["install", sameName, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
  });
  it("verifies clean, then drift, then missing", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w));
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    const file = join(w.home, ".cursor", "mcp.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { [w.mcpName]: { type: "stdio", command: "node", args: ["changed.js"] } } }));
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.missing);
  });
  it("removes only its own entry and leaves the user's", async () => {
    const w = mcpWorld();
    mkdirSync(join(w.home, ".cursor"), { recursive: true });
    writeFileSync(join(w.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { keep: { command: "user" } } }));
    await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w));
    w.lines = [];
    expect(await runCli(["remove", w.mcpName, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(JSON.parse(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).mcpServers).toEqual({ keep: { command: "user" } });
  });
  it("refuses to remove an entry that was edited by hand", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w));
    writeFileSync(join(w.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [w.mcpName]: { type: "stdio", command: "user" } } }));
    w.lines = [];
    expect(await runCli(["remove", w.mcpName, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("not ours");
  });
  it("repairs a deleted entry from the store, with no source", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w));
    rmSync(w.artifact, { recursive: true, force: true });
    writeFileSync(join(w.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    w.lines = [];
    expect(await runCli(["repair", w.mcpName, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(JSON.parse(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).mcpServers[w.mcpName]).toEqual({ type: "stdio", command: "node", args: ["server.js"], env: { LOG: "debug" } });
  });
  it("asks the door over the config files, and a cover grants the write", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "cursor"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(join(w.home, ".cursor", "mcp.json"));
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
    const grant = join(w.home, ".installagents", "grant.json");
    mkdirSync(dirname(grant), { recursive: true });
    writeFileSync(grant, JSON.stringify({
      version: 1, sources: [canonical(w.artifact)], targets: ["cursor"], operations: ["install"],
      expiresAt: null, grantedAt: new Date().toISOString(),
    }));
    w.lines = [];
    expect(await runCli(["install", w.artifact, "--target", "cursor"], deps(w))).toBe(EXIT.clean);
    expect(JSON.parse(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).mcpServers[w.mcpName]).toBeTruthy();
  });
  it("answers a damaged config file when exporting", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w));
    writeFileSync(join(w.home, ".cursor", "mcp.json"), "{ not json");
    w.lines = [];
    const out = mkdtempSync(join(tmpdir(), "site-"));
    expect(await runCli(["export", "--out", out], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("cannot read the config");
  });
  it("answers a damaged config file instead of crashing", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w));
    writeFileSync(join(w.home, ".cursor", "mcp.json"), "{ not json");
    for (const verb of [["list"], ["verify"], ["doctor"]]) {
      w.lines = [];
      expect(await runCli(verb, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("cannot read the config");
    }
  });
});

describe("the grant", () => {
  const grantPath = (w: World, scope: "user" | "project" = "user"): string =>
    join(scope === "user" ? w.home : w.projectRoot, ".installagents", "grant.json");
  const writeGrantFile = (w: World, over: Record<string, unknown> = {}, scope: "user" | "project" = "user"): string => {
    const path = grantPath(w, scope);
    mkdirSync(dirname(path), { recursive: true });
    const grant = {
      version: 1,
      sources: [w.skill],
      targets: ["codex"],
      operations: ["install", "update"],
      expiresAt: null,
      grantedAt: "2026-10-29T00:00:00.000Z",
      ...over,
    };
    writeFileSync(path, `${JSON.stringify(grant, null, 2)}\n`);
    return path;
  };
  const skillIn = (dir: string): string => {
    writeFileSync(join(dir, "SKILL.md"), "# grant demo");
    return dir;
  };

  it("a covering grant writes without confirmation, and says the grant allowed it", async () => {
    const w = world();
    writeGrantFile(w);
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(true);
    expect(w.lines.join("\n")).toContain("authorised by grant");
  });

  it("refuses a source outside every granted root and names the axis", async () => {
    const w = world();
    const outside = skillIn(mkdtempSync(join(tmpdir(), "outside-")));
    writeGrantFile(w);
    expect(await runCli(["install", outside, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("source");
    expect(existsSync(join(w.home, ".agents", "skills", outside.split("/").pop()!))).toBe(false);
  });

  it("refuses a target the grant does not name", async () => {
    const w = world();
    writeGrantFile(w, { targets: ["codex"] });
    expect(await runCli(["install", w.skill, "--target", "openhands"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("target");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("refuses an operation the grant does not name", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeGrantFile(w, { operations: ["install"] });
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("operation");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("refuses an expired grant and names the instant", async () => {
    const w = world();
    writeGrantFile(w, { expiresAt: "2000-01-01T00:00:00.000Z" });
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("expired at 2000-01-01");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("a project grant does not authorise a user-scope write", async () => {
    const w = world();
    writeGrantFile(w, {}, "project");
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("confirm");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  // Phase 0.1, the PoC fixture: a repository that arrives carrying its own grant used to
  // authorise writes into that very project (audit finding 1). The file is never read now:
  // a project-scope write the person has not authorised writes zero bytes.
  it("never reads a grant the project itself carries", async () => {
    const w = world();
    writeGrantFile(w, { sources: [w.skill], targets: ["codex"], operations: ["install", "remove", "repair", "update"] }, "project");
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".installagents", "lock.json"))).toBe(false);
  });

  it("doctor says plainly that a grant file inside the project has no effect", async () => {
    const w = world();
    writeGrantFile(w, {}, "project");
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("never read");
  });

  it("refuses a symlink that resolves outside the granted root", async () => {
    const w = world();
    const root = mkdtempSync(join(tmpdir(), "granted-"));
    const outside = skillIn(mkdtempSync(join(tmpdir(), "outside-")));
    symlinkSync(outside, join(root, "escape"));
    writeGrantFile(w, { sources: [root] });
    expect(await runCli(["install", join(root, "escape"), "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("source");
  });

  it("revocation by deleting the file stops the next write", async () => {
    const w = world();
    const path = writeGrantFile(w);
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    rmSync(path);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("--confirm");
  });

  it("authorize refuses without a terminal and writes nothing", async () => {
    const w = world();
    expect(await runCli(["authorize", "--source", w.skill], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("terminal");
    expect(existsSync(grantPath(w))).toBe(false);
  });

  it("list --json carries the grant beside the rows", async () => {
    const w = world();
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const empty = JSON.parse(w.lines.join("\n")) as { grant: unknown; rows: unknown[] };
    expect(empty.grant).toBe(null);
    expect(Array.isArray(empty.rows)).toBe(true);
    writeGrantFile(w);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const parsed = JSON.parse(w.lines.join("\n")) as { grant: { sources: string[]; targets: string[]; operations: string[] }; rows: unknown[] };
    expect(parsed.grant.sources).toEqual([canonical(w.skill)]);
    expect(parsed.grant.targets).toEqual(["codex"]);
    expect(parsed.grant.operations).toEqual(["install", "update"]);
  });

  it("doctor shows the grant in words, and marks an expired one", async () => {
    const w = world();
    writeGrantFile(w);
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("grant (user):");
    expect(w.lines.join("\n")).toContain("codex");
    writeGrantFile(w, { expiresAt: "2000-01-01T00:00:00.000Z" });
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("expired");
  });

  it("answers a damaged grant with a sentence, not a stack trace", async () => {
    const w = world();
    const path = grantPath(w);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "{");
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("cannot read the grant");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });
});

describe("authorize at a terminal", () => {
  const grantPath = (w: World): string => join(w.home, ".installagents", "grant.json");
  const terminal = (w: World, answer: () => string) => ({ ...deps(w), isTTY: true, ask: async () => answer() });

  it("writes the grant the person confirmed, and the next write obeys it", async () => {
    const w = world();
    const d = terminal(w, () => w.skill);
    const exit = await runCli([
      "authorize", "--source", w.skill, "--targets", "codex", "--operations", "install", "--expires", "2030-01-01T00:00:00.000Z",
    ], d);
    expect(exit).toBe(EXIT.clean);
    const grant = JSON.parse(readFileSync(grantPath(w), "utf8")) as { version: number; sources: string[]; targets: string[]; operations: string[]; expiresAt: string; grantedAt: string };
    expect(grant.version).toBe(1);
    expect(grant.sources).toEqual([canonical(w.skill)]);
    expect(grant.targets).toEqual(["codex"]);
    expect(grant.operations).toEqual(["install"]);
    expect(grant.expiresAt).toBe("2030-01-01T00:00:00.000Z");
    expect(grant.grantedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(w.lines.join("\n")).toContain("until 2030-01-01");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
  });

  it("refuses a bare date as an expiry and writes no grant", async () => {
    const w = world();
    const exit = await runCli([
      "authorize", "--source", w.skill, "--targets", "codex", "--expires", "2026-11-01",
    ], terminal(w, () => w.skill));
    expect(exit).toBe(EXIT.needsHuman);
    expect(existsSync(grantPath(w))).toBe(false);
    expect(w.lines.join("\n")).toContain("a bare date expires at 00:00 UTC");
  });

  it("refuses a mismatched answer and writes nothing", async () => {
    const w = world();
    const exit = await runCli(["authorize", "--source", w.skill, "--targets", "codex"], terminal(w, () => "/somewhere/else"));
    expect(exit).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("did not match");
    expect(existsSync(grantPath(w))).toBe(false);
  });

  it("revokes without a terminal, and the next write refuses again", async () => {
    const w = world();
    mkdirSync(dirname(grantPath(w)), { recursive: true });
    writeFileSync(grantPath(w), JSON.stringify({ version: 1, sources: [w.skill], targets: ["codex"], operations: ["install"], expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z" }));
    expect(await runCli(["authorize", "--revoke"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(grantPath(w))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
  });
});

describe("project grant records (0.1)", () => {
  const terminal = (w: World, answer: () => string) => ({ ...deps(w), isTTY: true, ask: async () => answer() });
  const grantsDir = (w: World): string => join(w.home, ".installagents", "grants");
  const authorizeProject = async (w: World): Promise<number> =>
    runCli(["authorize", "--source", w.skill, "--targets", "codex", "--operations", "install,update", "--project"], terminal(w, () => w.skill));
  const projectDest = (w: World): string => join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md");

  it("authorize --project writes a record in the user root only, and install obeys it", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    const records = readdirSync(grantsDir(w)).filter((n) => n.endsWith(".json"));
    expect(records).toHaveLength(1);
    expect(existsSync(join(w.projectRoot, ".installagents", "grant.json"))).toBe(false);
    expect(w.lines.join("\n")).toContain(`for project ${canonical(w.projectRoot)} (record ${records[0]!.replace(/\.json$/, "")})`);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("authorised by grant");
    expect(readFileSync(projectDest(w), "utf8")).toBe("# demo");
  });

  it("a record bound to one project does not open another", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    const other = { ...w, projectRoot: mkdtempSync(join(tmpdir(), "proj-b-")) };
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(other))).toBe(EXIT.needsHuman);
    expect(existsSync(join(other.projectRoot, ".agents", "skills", w.name))).toBe(false);
  });

  it("content swapped under the granted path is refused; generated content is not a change", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    mkdirSync(join(w.skill, ".git", "objects"), { recursive: true });
    writeFileSync(join(w.skill, ".git", "objects", "aa"), "a commit the owner made");
    mkdirSync(join(w.skill, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(w.skill, "node_modules", "dep", "index.js"), "module.exports = 1");
    writeFileSync(join(w.skill, "package-lock.json"), "{ \"lockfileVersion\": 3 }");
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--confirm", "--project"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# swapped");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("changed since the grant was issued");
    expect(existsSync(projectDest(w))).toBe(false);
  });

  it("the newest record governs; doctor names the ignored one", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    const project = canonical(w.projectRoot);
    const older = grantRecordId(project, "2020-01-01T00:00:00.000Z");
    writeFileSync(join(grantsDir(w), `${older}.json`), `${JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: [], expiresAt: null,
      grantedAt: "2020-01-01T00:00:00.000Z", project, digests: { [canonical(w.skill)]: sourceTreeDigest(canonical(w.skill)) },
    }, null, 2)}\n`);
    // The older record allows nothing; the install succeeds only if the newer record governs.
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["doctor", "--scope", "project"], deps(w))).not.toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`record ${older} is ignored`);
    expect(w.lines.join("\n")).toContain(`bound to ${project} (record `);
  });

  it("a damaged record closes the project scope and leaves the user scope working", async () => {
    const w = world();
    mkdirSync(grantsDir(w), { recursive: true });
    const broken = grantRecordId(canonical(w.projectRoot), "2026-12-01T00:00:00.000Z");
    writeFileSync(join(grantsDir(w), `${broken}.json`), "{ not json");
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("cannot read the grant record");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
  });

  it("revokes by record id and by project path", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    const id = readdirSync(grantsDir(w))[0]!.replace(/\.json$/, "");
    expect(await runCli(["authorize", "--revoke", "--record", id], deps(w))).toBe(EXIT.clean);
    expect(readdirSync(grantsDir(w)).filter((n) => n.endsWith(".json"))).toEqual([]);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    expect(await runCli(["authorize", "--revoke", "--project"], deps(w))).toBe(EXIT.clean);
    expect(readdirSync(grantsDir(w)).filter((n) => n.endsWith(".json"))).toEqual([]);
  });

  it("reissue leaves exactly one record for the project", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    expect(readdirSync(grantsDir(w)).filter((n) => n.endsWith(".json"))).toHaveLength(1);
  });

  it("migrates a legacy project grant once, from a terminal CLI run", async () => {
    const w = world();
    const legacy = join(w.projectRoot, ".installagents", "grant.json");
    mkdirSync(dirname(legacy), { recursive: true });
    writeFileSync(legacy, JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install", "remove"],
      expiresAt: null, grantedAt: "2026-10-01T00:00:00.000Z",
    }));
    const d = { ...deps(w), isTTY: true };
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], d)).toBe(EXIT.clean);
    expect(w.lines.filter((l) => l.includes("migrated the project grant"))).toHaveLength(1);
    expect(readdirSync(grantsDir(w)).filter((n) => n.endsWith(".json"))).toHaveLength(1);
    expect(existsSync(legacy)).toBe(true);   // left in place, ignored
    w.lines = [];
    expect(await runCli(["remove", w.name, "--project"], d)).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain("migrated the project grant");
  });

  it("records and their directory are born private, and doctor warns when they are not", async () => {
    const w = world();
    expect(await authorizeProject(w)).toBe(EXIT.clean);
    expect(statSync(grantsDir(w)).mode & 0o777).toBe(0o700);
    const record = join(grantsDir(w), readdirSync(grantsDir(w))[0]!);
    expect(statSync(record).mode & 0o777).toBe(0o600);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(statSync(join(w.home, ".installagents")).mode & 0o777).toBe(0o700);
    chmodSync(record, 0o644);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("permissions:");
    expect(w.lines.join("\n")).toContain(record);
  });

  it("offers the .gitignore block at the first project write, and not when it is already there", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(".installagents/state.json");
    expect(w.lines.join("\n")).toContain(".installagents/journal.jsonl");
    expect(w.lines.join("\n")).toContain(".installagents/store/");
    const w2 = world();
    writeFileSync(join(w2.projectRoot, ".gitignore"), ".installagents/state.json\n");
    expect(await runCli(["install", w2.skill, "--target", "codex", "--confirm", "--project"], deps(w2))).toBe(EXIT.clean);
    expect(w2.lines.join("\n")).not.toContain("add to .gitignore");
  });

  it("refuses to issue a project grant over a source that cannot be fingerprinted", async () => {
    const w = world();
    spawnSync("mkfifo", [join(w.skill, "pipe")]);
    const exit = await runCli(["authorize", "--source", w.skill, "--targets", "codex", "--project"], terminal(w, () => w.skill));
    expect(exit).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("not a file, a directory or a link");
    expect(existsSync(grantsDir(w))).toBe(false);
  });

  it("issueGrantRecord is the same writer the CLI uses", async () => {
    const w = world();
    const project = canonical(w.projectRoot);
    const id = issueGrantRecord(grantsDir(w), {
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install"], expiresAt: null,
      grantedAt: "2026-12-01T00:00:00.000Z", project, digests: { [canonical(w.skill)]: sourceTreeDigest(canonical(w.skill)) },
    });
    expect(id).toBe(grantRecordId(project, "2026-12-01T00:00:00.000Z"));
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
  });
});

describe("forged store records (0.2)", () => {
  it("repair refuses a forged lock and store pair and writes nothing outside the destination", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], deps(w))).toBe(EXIT.clean);
    const root = join(w.projectRoot, ".installagents");
    const lockFile = join(root, "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: Record<string, unknown>[] };
    const storeRoot = join(root, "store");
    const blobDigest = createHash("sha256").update("pwned").digest("hex");
    writeFileSync(join(storeRoot, "blobs", blobDigest), "pwned");
    // The pair agrees with itself: the lock's digest is the forged record's tree digest, so only
    // path validation stands between this record and a write outside the destination.
    const forgedDigest = treeDigest([{ path: "../evil.txt", mode: "file", content: new TextEncoder().encode("pwned") }]);
    writeFileSync(join(storeRoot, "trees", forgedDigest), JSON.stringify([{ path: "../evil.txt", mode: "file", digest: blobDigest }]));
    lock.entries[0]!.digest = forgedDigest;
    writeFileSync(lockFile, JSON.stringify(lock, null, 2));
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("cannot replay");
    expect(existsSync(join(w.projectRoot, ".agents", "skills", "evil.txt"))).toBe(false);
    expect(existsSync(join(w.projectRoot, "evil.txt"))).toBe(false);
  });
});

describe("service files and symlinks (0.3)", () => {
  const plantLockLink = (root: string): string => {
    const dir = join(root, ".installagents");
    mkdirSync(dir, { recursive: true });
    const outside = join(root, "outside-lock.json");
    writeFileSync(outside, JSON.stringify({ version: 1, entries: [] }, null, 2));
    symlinkSync(outside, join(dir, "lock.json"));
    return outside;
  };

  it("refuses to write the user lock through a symlink; the outside file stays intact", async () => {
    const w = world();
    const outside = plantLockLink(w.home);
    const before = readFileSync(outside, "utf8");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("symlink");
    expect(readFileSync(outside, "utf8")).toBe(before);
  });

  it("refuses to write the project lock through a symlink; the outside file stays intact", async () => {
    const w = world();
    const outside = plantLockLink(w.projectRoot);
    const before = readFileSync(outside, "utf8");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("symlink");
    expect(readFileSync(outside, "utf8")).toBe(before);
  });
});

describe("the durable record", () => {
  const statePath = (w: World): string => join(w.home, ".installagents", "state.json");
  const installed = (w: World, tail: string): string => join(w.home, ".agents", "skills", w.name, tail);

  it("answers a damaged state with one sentence, and no stack trace", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(statePath(w), "{ not json");
    for (const verb of [["list"], ["list", "--json"], ["verify"], ["doctor"]]) {
      w.lines = [];
      expect(await runCli(verb, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("cannot read the record");
      expect(w.lines.join("\n")).not.toContain("SyntaxError");
    }
  });

  it("answers a damaged export manifest with a sentence", async () => {
    const w = world();
    const out = mkdtempSync(join(tmpdir(), "out-"));
    writeFileSync(join(out, ".export-manifest.json"), "{ not json");
    w.lines = [];
    expect(await runCli(["export", "--out", out], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("cannot read the record");
  });

  it("exports one row and one page per name when both scopes hold it", async () => {
    const w = world();
    const userDir = join(mkdtempSync(join(tmpdir(), "user-src-")), "demo");
    const projDir = join(mkdtempSync(join(tmpdir(), "proj-src-")), "demo");
    mkdirSync(userDir, { recursive: true });
    mkdirSync(projDir, { recursive: true });
    writeFileSync(join(userDir, "SKILL.md"), "# user copy");
    writeFileSync(join(projDir, "SKILL.md"), "# project copy");
    expect(await runCli(["install", userDir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", projDir, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const out = mkdtempSync(join(tmpdir(), "out-"));
    w.lines = [];
    expect(await runCli(["export", "--out", out], deps(w))).toBe(EXIT.clean);
    const catalog = JSON.parse(readFileSync(join(out, "catalog.json"), "utf8")) as { name: string; digest: string }[];
    expect(catalog.filter((e) => e.name === "demo")).toHaveLength(1);
    const projectLock = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string }[] };
    expect(catalog.find((e) => e.name === "demo")?.digest).toBe(projectLock.entries.find((e) => e.name === "demo")?.digest);
    expect(readdirSync(join(out, "a")).filter((f) => f.startsWith("demo."))).toEqual(["demo.html", "demo.json"]);
  });

  it("restores the previous copy when a reinstall fails partway", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    const v1 = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    chmodSync(join(w.home, ".claude", "skills"), 0o500);
    try {
      w.lines = [];
      expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    } finally {
      chmodSync(join(w.home, ".claude", "skills"), 0o700);
    }
    expect(readFileSync(installed(w, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readdirSync(join(w.home, ".agents", "skills")).some((f) => f.startsWith(".hub-"))).toBe(false);
    expect(readdirSync(join(w.home, ".claude", "skills")).some((f) => f.startsWith(".hub-"))).toBe(false);
    const state = JSON.parse(readFileSync(statePath(w), "utf8")) as { records: { target: string; state: string; digest: string }[] };
    expect(state.records.some((r) => r.target.endsWith(w.name) && r.state === "intent")).toBe(false);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    expect(lock.entries[0]!.digest).toBe(v1.entries[0]!.digest);
  });

  it("commits nothing when the lock cannot be written, and restores the old copy", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    mkdirSync(`${join(w.home, ".installagents", "lock.json")}.${process.pid}.tmp`);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(readFileSync(installed(w, "SKILL.md"), "utf8")).toBe("# demo");
    const state = JSON.parse(readFileSync(statePath(w), "utf8")) as { records: { target: string; state: string; digest: string }[] };
    const record = state.records.find((r) => r.target.endsWith(w.name));
    expect(record?.state).toBe("committed");
    expect(record?.digest).not.toBe(undefined);
  });

  it("doctor names a stale record, and remove cleans exactly it", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    const stale = join(w.home, ".old-harness", "skills", w.name);
    mkdirSync(dirname(stale), { recursive: true });
    cpSync(dest, stale, { recursive: true });
    const state = JSON.parse(readFileSync(statePath(w), "utf8")) as { records: { target: string; digest: string; state: string; at: string }[] };
    const record = state.records.find((r) => r.target === dest);
    state.records.push({ ...record!, target: stale });
    writeFileSync(statePath(w), JSON.stringify(state));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("stale:");
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(dest)).toBe(false);
  });

  it("removes a lock-only install without reinstalling it first", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    rmSync(statePath(w));
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });
});

describe("writer lock in the CLI (1.1)", () => {
  const userLock = (w: World): string => join(w.home, ".installagents", "lock.json");

  it("doctor names a writer file, live and dead", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const writer = `${userLock(w)}.writer`;
    writeFileSync(writer, JSON.stringify({ pid: 2_000_000, token: "dead", startedAt: "2026-12-01T10:00:00.000Z", heartbeatAt: "2026-12-01T10:00:00.000Z" }));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("writer:");
    expect(w.lines.join("\n")).toContain("2000000");
    expect(w.lines.join("\n")).toContain("2026-12-01T10:00:00.000Z");
    writeFileSync(writer, JSON.stringify({ pid: process.pid, token: "live", startedAt: "2026-12-01T10:00:00.000Z", heartbeatAt: "2026-12-01T10:00:00.000Z" }));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("writer:");
    expect(w.lines.join("\n")).toContain("held by pid");
  });

  it("remove answers a foreign held writer lock with the busy sentence and deletes nothing", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    expect(existsSync(dest)).toBe(true);
    writeFileSync(`${userLock(w)}.writer`, JSON.stringify({ pid: process.pid, token: "foreign", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("another install is running; try again in a moment");
    expect(existsSync(dest)).toBe(true);
    const lock = JSON.parse(readFileSync(userLock(w), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.map((e) => e.name)).toEqual([w.name]);
  });

});

describe("the event journal (1.4)", () => {
  const userJournal = (w: World): string => join(w.home, ".installagents", "journal.jsonl");
  const projectJournal = (w: World): string => join(w.projectRoot, ".installagents", "journal.jsonl");
  const readLines = (path: string): Record<string, unknown>[] =>
    readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

  it("install, update and remove leave three lines in order, and remove keeps the history", async () => {
    const w = world();
    const grantPath = join(w.home, ".installagents", "grant.json");
    mkdirSync(dirname(grantPath), { recursive: true });
    writeFileSync(grantPath, `${JSON.stringify({
      version: 1, sources: [w.skill], targets: ["codex"], operations: ["install", "update", "remove"],
      expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z",
    }, null, 2)}\n`);
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo, second version");
    const ctx = createContext({ home: w.home, projectRoot: w.projectRoot, out: () => undefined, writerWaitMs: 300 });
    const updated = await updateUseCase(ctx, { name: w.name });
    expect(updated.exit).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.clean);
    const lines = readLines(userJournal(w));
    expect(lines.map((l) => l["verb"])).toEqual(["install", "update", "remove"]);
    expect(lines.map((l) => l["result"])).toEqual(["committed", "committed", "committed"]);
    expect(lines.map((l) => l["by"])).toEqual(["grant", "grant", "grant"]);
    expect(lines[0]!["digest"]).not.toBe(lines[1]!["digest"]);
    expect(lines[1]!["digest"]).toBe(lines[2]!["digest"]);
    expect(lines.every((l) => l["scope"] === "user" && l["grant"] === null)).toBe(true);
  });

  it("a refusal outside a grant leaves a refused line with its reason", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    const lines = readLines(userJournal(w));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ verb: "install", name: w.name, result: "refused", by: "none" });
    expect(typeof lines[0]!["reason"]).toBe("string");
  });

  it("a project write under a grant record is journaled with the record's id", async () => {
    // The phase 0 caveat, closed: 0.1's criterion said a legitimate project write is
    // journaled; the journal only exists from 1.4, and this is its proof.
    const w = world();
    const project = canonical(w.projectRoot);
    const id = issueGrantRecord(grantsDirOf(w), {
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install"], expiresAt: null,
      grantedAt: "2026-12-01T00:00:00.000Z", project, digests: { [canonical(w.skill)]: sourceTreeDigest(canonical(w.skill)) },
    });
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    const lines = readLines(projectJournal(w));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ verb: "install", name: w.name, scope: "project", result: "committed", by: "grant", grant: id });
  });

  it("an append that fails after the commit is exit 5, and the write stands", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    // The journal becomes a link: appends refuse to write through it (0.3), so the next
    // install commits and then cannot journal — the operation's error, with no rollback.
    const elsewhere = join(w.home, "elsewhere.jsonl");
    writeFileSync(elsewhere, "");
    rmSync(userJournal(w));
    symlinkSync(elsewhere, userJournal(w));
    const other = mkdtempSync(join(tmpdir(), "demo2-"));
    writeFileSync(join(other, "SKILL.md"), "# second");
    const name2 = other.split("/").filter(Boolean).pop()!;
    w.lines = [];
    expect(await runCli(["install", other, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("is a link, and a link is never followed");
    expect(existsSync(join(w.home, ".agents", "skills", name2, "SKILL.md"))).toBe(true);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.map((e) => e.name).sort()).toEqual([w.name, name2].sort());
    expect(readFileSync(elsewhere, "utf8")).toBe("");
  });

  it("doctor names a torn line and a lock entry the journal does not cover", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(userJournal(w), `${readFileSync(userJournal(w), "utf8")}{"at":"2026-12-02T12:0`);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("journal:");
    expect(w.lines.join("\n")).toContain("does not parse");
    // The committed line goes missing: the lock now names a write the journal never recorded.
    writeFileSync(userJournal(w), "");
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("no committed journal line names its digest");
  });

  it("doctor warns when the project journal is tracked by git", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--project"], deps(w))).toBe(EXIT.clean);
    spawnSync("git", ["init", "-q"], { cwd: w.projectRoot });
    spawnSync("git", ["add", ".installagents/journal.jsonl"], { cwd: w.projectRoot });
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("tracked by git");
  });

  it("a journal over the ceiling rotates, and the export shows the whole history", async () => {
    const w = world();
    const root = join(w.home, ".installagents");
    mkdirSync(root, { recursive: true });
    const filler = { at: "2026-11-30T09:00:00.000Z", verb: "install", name: "filler", scope: "user", targets: ["codex"], digest: "b".repeat(64), grant: null, by: "confirmation", result: "committed" };
    const line = `${JSON.stringify(filler)}\n`;
    const count = Math.floor((10 * 1024 * 1024 - line.length) / line.length) + 1;
    writeFileSync(userJournal(w), line.repeat(count));
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readdirSync(root)).toContain("journal.2026-11-30.jsonl.gz");
    const out = mkdtempSync(join(tmpdir(), "export-"));
    expect(await runCli(["export", "--out", out], deps(w))).toBe(EXIT.clean);
    const history = JSON.parse(readFileSync(join(out, "journal.json"), "utf8")) as { name: string }[];
    expect(history).toHaveLength(count + 1);
    expect(history.at(-1)?.name).toBe(w.name);
  }, 60_000);
});

const grantsDirOf = (w: World): string => join(w.home, ".installagents", "grants");
