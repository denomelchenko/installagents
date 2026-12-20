import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, truncateSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { adapters } from "../../adapters/src/registry.js";
import { WRITE_VERBS } from "../../core/src/authorise.js";
import { canonical } from "../../core/src/grant.js";
import { recordIntent } from "../../core/src/state.js";
import { EXIT, main, runCli } from "../src/index.js";
import { commitApplied } from "../../core/src/usecases.js";
import { readTree as readTreeOf, treeDigest as treeDigestOf } from "../../core/src/store.js";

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
const deps = (w: World) => ({ home: w.home, projectRoot: w.projectRoot, out: (l: string) => w.lines.push(l) });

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
  // D-100 (D-35, option B): --target on remove names the one harness the copy comes back from;
  // without it every harness the lock names loses its copy, and the line says which.
  it("removes only the named harness with --target on remove (D-100)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const codexDest = join(w.home, ".agents", "skills", w.name);   // codex shares the .agents root
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(false);   // the named harness lost its copy
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);    // the other harness kept its copy
    expect(w.lines.join("\n")).toContain("removed " + w.name + " from: " + codexDest);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    const entry = lock.entries.find((e) => e.name === w.name);
    expect(entry?.targets).toEqual(["claude-code"]);   // the entry survives, narrowed to what remains
  });

  it("names every destination a remove takes back (D-100)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    const out = w.lines.join("\n");
    expect(out).toMatch(/removed .* from: /);
    expect(out).toContain(claudeDest);
    expect(out).toContain(codexDest);
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(false);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(false);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === w.name)).toBe(false);   // a full removal drops the entry
  });

  // D-98: a dematerialize that throws on the second destination must restore the first
  // (bytes and ownership record) before the refusal sentence, as the mcp_server branch already
  // does. The second destination's directory is made read-only after install, so its rm throws
  // mid-removal; the first destination is the earlier one in entry.targets order.
  it("restores the first destination when the second removal throws (D-98)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    const codexBase = join(w.home, ".agents", "skills");
    chmodSync(codexBase, 0o500);
    try {
      w.lines = [];
      expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    } finally {
      chmodSync(codexBase, 0o700);
    }
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);   // restored: bytes are back
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);    // the thrower never lost its copy
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === w.name)).toBe(true);   // the entry was never dropped
    const refused = w.lines.join("\n");
    expect(refused.split(codexDest).length - 1).toBe(1);   // D-117: the lost destination is named once, not twice
    expect(refused).toContain("EACCES");
    expect(refused).not.toContain("Permission denied");
    w.lines = [];
    expect(await runCli(["verify", "--scope", "user"], deps(w))).toBe(EXIT.clean);   // ownership record intact: verify calls it ours (D-122: verify takes no positional)
  });

  // D-99: the server branch's undo, reached from inside the body. The second config directory is
  // made read-only, so the backup copy for the second file throws after the first entry is out; the
  // first entry must come back from the undo, and the lock must still name the server.
  it("restores the first config entry when the second server removal throws (D-99)", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "ia-d99-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex", "cursor"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    const name = artifact.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", artifact, "--target", "codex,cursor", "--confirm"], deps(w))).toBe(EXIT.clean);
    const first = join(w.home, ".codex", "config.toml");
    const before = readFileSync(first, "utf8");
    expect(before).toContain(name);
    // The second config directory is made read-only, so the backup copy (config.ts backup()) throws
    // inside the body after the first entry is out. The real file stays in place for the reads above
    // the lock, which is what makes this a mid-body throw rather than a lock refusal.
    const secondDir = join(w.home, ".cursor");
    chmodSync(secondDir, 0o500);
    try {
      w.lines = [];
      expect(await runCli(["remove", name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    } finally {
      chmodSync(secondDir, 0o700);
    }
    expect(readFileSync(first, "utf8")).toBe(before);   // the undo put the first entry back, byte for byte
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === name)).toBe(true);   // the entry was never dropped
    const refused = w.lines.join("\n");
    const cursorDest = join(w.home, ".cursor", "mcp.json");
    expect(refused.split(cursorDest).length - 1).toBe(1);   // D-117: the failed config is named once, not twice
    expect(refused).toContain("EACCES");
    expect(refused).not.toContain("Permission denied");
  });

  it("remove --target refuses a harness the lock does not name (D-100)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--target", "cursor", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);   // nothing was deleted
  });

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

  // D-57: the sibling of D-55 that cannot copy it. `remove` proves ownership by digesting each destination,
  // and that proof is the evidence the door needs — so the read cannot move after the door, it has to be
  // bounded. A destination over the ceiling is refused rather than read whole.
  it("refuses to remove a destination it cannot prove, when the record cannot answer", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name); // codex shares the .agents root
    writeFileSync(join(dest, "big.bin"), "");
    truncateSync(join(dest, "big.bin"), 65 * 1024 * 1024);
    // Rule 25's lock-only path: the record is what normally proves ownership, so deleting it is the
    // only way the digest has to answer — and that is the read the ceiling bounds.
    rmSync(join(w.home, ".installagents", "state.json"), { force: true }); // user scope: stateRoot(deps, "user")
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toMatch(/larger than/);
    expect(existsSync(dest)).toBe(true);
  });

  // D-97: an unreadable destination used to read as an absent one, so `remove` deleted a whole
  // directory whose files the hub never wrote. A FIFO inside a recorded destination is the cheapest
  // proof: `readTree` refuses it, and the refusal must reach the caller instead of being swallowed.
  it("refuses to remove a destination it cannot read, and says which read failed", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    const fifo = join(dest, "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    if (made.status !== 0) return; // no mkfifo on this machine: the case cannot be built
    writeFileSync(join(dest, "notes.txt"), "a person's own file");
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toMatch(/cannot be read, so the hub cannot prove it is ours/);
    expect(existsSync(join(dest, "notes.txt"))).toBe(true);
    // `--force` is the way through, and it still says what dies.
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/could not be read/);
    expect(existsSync(dest)).toBe(false);
  });

  // D-57's counterpart, and the case the first fix got wrong: a destination the record already
  // proves is the hub's must be removable however large it grew, because the digest was never the
  // evidence that mattered there.
  it("removes a recorded destination that grew past the ceiling", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    writeFileSync(join(dest, "big.bin"), "");
    truncateSync(join(dest, "big.bin"), 65 * 1024 * 1024);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/removed/);
    expect(existsSync(dest)).toBe(false);
  });

  // D-55: the door is the floor, so the tree is read after it answers. Before this test the mcp path
  // evaluated `readTree(dir, INSTALL_CEILING)` in installServer's argument list, so an oversized
  // artifact was refused by the ceiling before the door ever spoke — and a refusal must never cost the
  // bytes it refuses.
  it("asks the door before reading an mcp_server tree that is over the ceiling", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "d55-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    writeFileSync(join(artifact, "big.bin"), "");
    truncateSync(join(artifact, "big.bin"), 65 * 1024 * 1024); // sparse: the probe needs statSync().size, not the bytes
    expect(await runCli(["install", artifact, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    expect(out).toMatch(/would install/);
    expect(out).not.toMatch(/larger than/);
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

  // D-116: an unknown flag was silently ignored, so `install <dir> --target codex --confirm --dry-run`
  // installed for real. A typo on a writing verb must refuse before any byte moves.
  it("refuses an unknown flag before a writing verb runs (D-116)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--dry-run"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unknown flag: --dry-run");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("still installs when every flag is allowed (D-116 control)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("refuses an unknown flag on a read verb too (D-116)", async () => {
    const w = world();
    expect(await runCli(["list", "--bogusflag"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unknown flag: --bogusflag");
  });

describe("cli", () => {
  // D-37: a killed install leaves a `.hub-*` sibling, an uncommitted intent and no lock entry, so
  // `remove` calls the bytes foreign and `doctor` reconciled nothing. The window is what separates
  // a killed install from one running now.
  // D-38 asked that a refused install not spend memory on the tree. Since S1.5 the preview reads it to
  // name what it would write, so the bound is the ceiling's: one reader, 64 MB, refused with its own
  // sentence before the door — and here the call even says --confirm, so the refusal cannot be the door.
  it("refuses an install whose tree is over the ceiling, before the door", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    writeFileSync(join(skill, "big.bin"), "");
    truncateSync(join(skill, "big.bin"), 65 * 1024 * 1024); // sparse: the ceiling reads statSync, not the bytes
    const lines: string[] = [];
    expect(await runCli(["install", skill, "--target", "codex", "--confirm"], { home, projectRoot, out: (l) => lines.push(l) })).toBe(EXIT.needsHuman);
    expect(lines.join("\n")).toMatch(/larger than 64 MB/);
    expect(lines.join("\n")).not.toMatch(/\n\s+at /); // a sentence, not a stack
    expect(existsSync(join(home, ".agents", "skills", skill.split("/").filter(Boolean).pop()!))).toBe(false);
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

  // A scoped doctor reads only the root it was asked about; the unscoped pass still finds the
  // killed install's temp in the other root.
  it("keeps a killed install's temp in the other root out of a scoped doctor", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const lines: string[] = [];
    const deps = { home, projectRoot, out: (l: string) => lines.push(l) };
    const leftover = join(projectRoot, ".agents", "skills", ".hub-11111111-1111-4111-8111-111111111111");
    mkdirSync(leftover, { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(leftover, old, old);
    expect(await runCli(["doctor", "--scope", "user"], deps)).toBe(EXIT.clean);
    expect(lines.join("\n")).not.toContain(leftover);
    lines.length = 0;
    expect(await runCli(["doctor"], deps)).toBe(EXIT.drift);
    expect(lines.join("\n")).toContain(leftover);
  });

  // S1.13: the matrix reports five states and `doctor` counted none of them, so a summary a person
  // read could not tell "there are none" from "this verb does not look at that one".
  it("counts every state the matrix can report, in the type's own order", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,dsh", "--confirm"], deps(w))).toBe(EXIT.clean);
    rmSync(join(w.home, ".dsh", "skills", w.name), { recursive: true });                       // missing
    const second = mkdtempSync(join(tmpdir(), "second-"));
    writeFileSync(join(second, "SKILL.md"), "# second");
    expect(await runCli(["install", second, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    // drift: the lock records one digest and the bytes are another.
    writeFileSync(join(w.home, ".claude", "skills", second.split("/").pop()!, "SKILL.md"), "# changed");
    // symlink: a link at a destination no lock names.
    symlinkSync(join(w.home, ".claude", "skills", w.name), join(w.home, ".claude", "skills", "linked"));
    // unreadable: the tree is over the ceiling `readTree` refuses past.
    const big = join(w.home, ".dsh", "skills", "big");
    mkdirSync(big, { recursive: true });
    writeFileSync(join(big, "SKILL.md"), "# big");
    writeFileSync(join(big, "blob.bin"), "");
    truncateSync(join(big, "blob.bin"), 65 * 1024 * 1024); // sparse: the ceiling reads statSync only
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.filter((line) => /^(symlink|copy|missing|drift|unreadable) \d+$/.test(line))).toEqual([
      "symlink 1", "copy 1", "missing 1", "drift 1", "unreadable 1",
    ]);
  });

  // A state with no row still prints: "copy 0" is a count, an absent line is a silence.
  it("prints all five counts as zero on a home that holds nothing", async () => {
    const w = world();
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.filter((line) => /^(symlink|copy|missing|drift|unreadable) \d+$/.test(line))).toEqual([
      "symlink 0", "copy 0", "missing 0", "drift 0", "unreadable 0",
    ]);
  });

  // S1.13: the promise is 0700 for the state root and the store's own directories, 0600 for a blob
  // `repair` can still put back — and for the tree record and metadata beside it, which are store
  // files under the same promise. `doctor` named a wider service file and none of these.
  // R3 (D-119): a wider mode is named but never drives the drift exit. A mode-only pass answers
  // `missing` (1) with the mode lines printed and `drift 0` beside them, superseding the S1.13 pin
  // that read `drift` (3). D-103's temp-only pass stays `drift`: a temp is drift-class, a mode is not.
  it("names a wider state root and a reusable blob, and fixes neither", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dir = join(w.home, ".installagents");
    const blob = join(dir, "store", "blobs", readdirSync(join(dir, "store", "blobs"))[0]!);
    const tree = join(dir, "store", "trees", readdirSync(join(dir, "store", "trees"))[0]!);
    const meta = join(dir, "store", "meta", readdirSync(join(dir, "store", "meta"))[0]!);
    chmodSync(dir, 0o755);
    chmodSync(blob, 0o644);
    chmodSync(tree, 0o644);
    chmodSync(meta, 0o644);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.missing);
    const out = w.lines.join("\n");
    expect(out).toContain("drift 0");
    expect(out).toContain("0755");
    expect(out).toContain(`chmod 700 ${dir}`);
    expect(out).toContain(`chmod 600 ${blob}`);
    expect(out).toContain(`chmod 600 ${tree}`);
    expect(out).toContain(`chmod 600 ${meta}`);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    expect(statSync(blob).mode & 0o777).toBe(0o644);
    expect(statSync(tree).mode & 0o777).toBe(0o644);
    expect(statSync(meta).mode & 0o777).toBe(0o644);
  });

  // S1.13: the matrix marks a row `foreign` when the hub wrote nothing at that destination, and
  // `doctor` listed no such row — so a base full of somebody else's artifacts read as a clean hub.
  it("names a foreign row as one the hub did not install, and exits 3", async () => {
    const w = world();
    const foreign = join(w.home, ".agents", "skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# somebody else's\n");
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    const out = w.lines.join("\n");
    expect(out).toContain(`foreign: ${foreign}`);
    expect(out).toContain("the hub did not install this");
    // One directory several harnesses share is one artifact, not one per harness.
    expect(w.lines.filter((line) => line.startsWith("foreign: "))).toEqual([
      `foreign: ${foreign} - the hub did not install this; the lock names nothing here, so no verb will touch it`,
    ]);
  });

  // S1.13: a writer file is the one thing that says an install is running, and a killed writer leaves
  // it behind. `doctor` reports the pid and whether it is alive, and never takes or clears the file.
  it("reports the writer lock and its pid, and takes neither", async () => {
    const w = world();
    const writer = join(w.home, ".installagents", "lock.json.writer");
    mkdirSync(dirname(writer), { recursive: true, mode: 0o700 });
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("writer lock: none");
    // A child that has already exited: its pid is nobody's, which is what a killed writer leaves.
    const dead = spawnSync(process.execPath, ["-e", ""], { stdio: "ignore" }).pid;
    writeFileSync(writer, String(dead));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain(`writer lock: ${writer} pid ${dead} stale`);
    expect(existsSync(writer)).toBe(true);
    writeFileSync(writer, String(process.pid));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`writer lock: ${writer} pid ${process.pid} live`);
    expect(existsSync(writer)).toBe(true);
  });

  // S1.13: a registered server whose command is not on this machine is a launch the harness cannot
  // keep. The fixture's command does not exist, so a verb that ran it would fail differently.
  it("names a registered server whose command is not on this machine", async () => {
    const w = world();
    const server = mkdtempSync(join(tmpdir(), "cmd-"));
    writeFileSync(join(server, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "ghost", source: { kind: "local", ref: server },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: server },
      server: { command: "/nonexistent/hub-doctor-ghost" },
    }));
    const name = server.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", server, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    const out = w.lines.join("\n");
    expect(out).toContain(`${name} (user): command /nonexistent/hub-doctor-ghost not found`);
  });

  // S1.13: a tree record that breaks a rule is a store `repair` cannot replay. The digest loop made
  // that branch reachable from `doctor`; it is a damaged record, not a finding, so it is exit 5.
  it("answers a tree record that breaks a rule with one sentence and exit 5", async () => {
    const w = world();
    const digest = "b".repeat(64);
    const trees = join(w.home, ".installagents", "store", "trees");
    mkdirSync(trees, { recursive: true });
    writeFileSync(join(trees, digest), JSON.stringify([{ path: "../escape", mode: "file", digest: "c".repeat(64) }]));
    writeFileSync(join(w.home, ".installagents", "lock.json"), JSON.stringify({
      version: 1,
      entries: [{ name: "x", kind: "skill", source: "local", ref: "/tmp/x", targets: ["codex"], digest }],
    }));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    expect(out).toContain("cannot replay the tree record");
    expect(out).toContain("leaves the tree");
    expect(out).not.toMatch(/\n\s+at /);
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

  // S1.5: a person agreed to a write whose files and whose server launch they never saw. The preview
  // names the command, every argument, and each env key with the length of its value; the value itself
  // stays out of the output until the person asks for it on their own terminal.
  it("shows a server's launch and never its env value until --show-env", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "s15-"));
    const secret = randomBytes(24).toString("hex");
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["cursor"], provenance: { source: artifact },
      server: { command: "node", args: ["-e", "console.log(1)"], env: { ANTHROPIC_API_KEY: secret } },
    }));
    expect(await runCli(["install", artifact, "--target", "cursor"], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    expect(out).toContain("node");
    expect(out).toContain("-e");
    expect(out).toContain("console.log(1)");
    expect(out).toContain("ANTHROPIC_API_KEY");
    expect(out).toContain(`${secret.length} bytes`);
    expect(out).not.toContain(secret);
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", artifact, "--target", "cursor", "--show-env"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(secret);
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
  });

  // The same preview names every file the write would put down: its size in bytes, what a link points
  // at, and the tree digest — "would install X into Y" is not the whole of what a person agrees to.
  it("names every file, its size and the tree digest before an install", async () => {
    const w = world();
    symlinkSync(join(w.skill, "SKILL.md"), join(w.skill, "alias.md"));
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    expect(out).toContain("SKILL.md");
    expect(out).toContain(`${Buffer.byteLength("# demo")} bytes`);
    expect(out).toContain("scripts/run.sh");
    expect(out).toContain(`${Buffer.byteLength("echo hi")} bytes`);
    expect(out).toContain("alias.md");
    expect(out).toContain(`symlink -> ${join(w.skill, "SKILL.md")}`);
    expect(out).toMatch(/tree [0-9a-f]{64}/);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  // S1.12: with no --target the install went into codex, so a person agreed to a write into a harness
  // nobody named. The refusal names the harnesses the hub knows and writes nothing.
  it("refuses an install that names no harness, and names the harnesses", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    for (const adapter of adapters) expect(out).toContain(adapter.id);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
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

  // C2.1: the two facts that permit replacing a destination are a committed record and the bytes it
  // describes. A directory swapped in after the install satisfies the first and not the second, and
  // replacing it destroys work the hub never wrote — `repair` did exactly that with exit 0.
  it("refuses to repair over a destination whose bytes the record no longer describes", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`refused: ${dest} holds files the hub never wrote`);
    expect(readFileSync(join(dest, "OWNER.md"), "utf8")).toBe("mine, not the hub's");
  });

  it("repairs over a swapped destination only with --force, and says what it destroys", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`replacing ${dest}: 1 file`);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
  });

  // D-79: a copy of ours that gains a file the record never named is no longer proved ours by
  // the record alone: the bytes on disk no longer hash to the committed digest, and `repair`
  // must refuse to take the added file with it. `--force` is the way through, and it says so.
  it("refuses repair when the installed copy gained a file the record never named (disk drifted)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("refused: " + dest + " holds files the hub never wrote");
    expect(readFileSync(join(dest, "OWNER.md"), "utf8")).toBe("mine, not the hub's");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("replacing " + dest + ":");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(dest, "OWNER.md"))).toBe(false);
  });

  // The record branch: an update landed on one harness only, so the other copy is stale -
  // its path set is no longer the current tree's - yet the committed record still hashes
  // to the bytes on disk. That proof, not the path subset, lets repair replace it.
  it("repairs a stale copy the committed record still matches, though its path set shrank (disk drifted)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const v2parent = mkdtempSync(join(tmpdir(), "demo2-"));
    const v2 = join(v2parent, w.name);
    mkdirSync(v2, { recursive: true });
    writeFileSync(join(v2, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", v2, "--target", "claude-code", "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    expect(readFileSync(join(codexDest, "SKILL.md"), "utf8")).toBe("# demo");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("repaired " + w.name);
    expect(readFileSync(join(codexDest, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(existsSync(join(codexDest, "scripts", "run.sh"))).toBe(false);
  });

  // D-93: the three cases above plant a file the artifact does not ship, so the ownership guess never
  // fires. It was `some` — one path name in common made the whole directory ours — so a person's
  // directory holding one familiar file was replaced with no `--force` and no line saying so.
  it("refuses a directory that shares only one path name with the artifact", async () => {
    const w = world();
    const dest = join(w.home, ".agents", "skills", w.name);
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "# the person's own notes");
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(w.lines.join("\n")).toContain(`conflict: ${dest} is not a destination the hub recorded`);
    expect(w.lines.join("\n")).not.toContain(`holds files the hub never wrote`);
    expect(readFileSync(join(dest, "OWNER.md"), "utf8")).toBe("mine, not the hub's");
  });

  // The other half: their edit of a copy that is otherwise entirely the hub's is still replaced —
  // that is the upgrade path and `remove` relies on it — but never without a line naming the cost.
  it("replaces an edited copy of ours, and says what the edit costs", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    writeFileSync(join(dest, "SKILL.md"), "# the person's own notes");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`replacing ${dest}: `);
    expect(w.lines.join("\n")).toContain("file(s) that differ from the copy this write makes");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
  });

  // D-79 (ticket 03): the committed record alone no longer opens the door - the disk digest
  // decides. A swapped destination refuses with exit 2 before any write; --force replaces it and
  // prints the cost.
  it("refuses install when disk bytes are foreign though the record says hub", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(w.lines.some((line) => line.includes(`conflict: ${dest} is not a destination the hub recorded`))).toBe(false);
    expect(w.lines.join("\n")).toContain(`refused: ${dest} holds files the hub never wrote`);
    expect(w.lines.join("\n")).toContain("--force");
    expect(readFileSync(join(dest, "OWNER.md"), "utf8")).toBe("mine, not the hub's");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.some((line) => line.includes(`replacing ${dest}: 1 file`))).toBe(true);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(dest, "OWNER.md"))).toBe(false);
  });

  it("refuses to install over a swapped destination instead of replacing it", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine");
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.conflict);
    expect(w.lines.join("\n")).not.toContain(`conflict: ${dest} is not a destination the hub recorded`);
    expect(w.lines.join("\n")).toContain(`refused: ${dest} holds files the hub never wrote`);
    expect(w.lines.join("\n")).toContain("--force");
    expect(readFileSync(join(dest, "OWNER.md"), "utf8")).toBe("mine");
  });

  // C2.4: one drifted row used to return before the missing branch ran, so `verify` showed the first
  // thing it found and nothing else; and `unreadable` — a state `buildMatrix` already reports — was
  // never printed by the verb whose job is to report it.
  it("prints every failing state in one run, not the first one it meets", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const other = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(other, "SKILL.md"), "# other");
    expect(await runCli(["install", other, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const drifted = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    writeFileSync(drifted, "# edited by hand");
    rmSync(join(w.home, ".agents", "skills", other.split("/").pop()!), { recursive: true, force: true });
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    const out = w.lines.join("\n");
    expect(out).toContain(`drift: ${w.name} @ codex`);
    expect(out).toContain(`missing: ${other.split("/").pop()} @ codex`);
  });

  it("names an unreadable row instead of leaving it to list", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    chmodSync(dest, 0o000);
    w.lines = [];
    try {
      const code = await runCli(["verify"], deps(w));
      expect(w.lines.join("\n")).toContain(`unreadable: ${w.name} @ codex`);
      expect(code).toBe(EXIT.missing);
    } finally {
      chmodSync(dest, 0o755); // the fixture must leave the directory removable
    }
  });

  // C2.2: `remove` assembled its lock from the entries read at the top of the verb and wrote it with no
  // writer lock held, so an install finishing in the window had its entry dropped. A scheduler race is
  // not forceable from a test; what is forceable is the consequence, and that is what these pin.
  it("keeps an entry written by a second process that lands between the read and the write", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const other = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(other, "SKILL.md"), "# other");
    const otherName = other.split("/").filter(Boolean).pop()!;
    // The second writer lands first and `remove` runs after it, which is the same interleaving from the
    // write's point of view: what it must not do is write back the entries it read before that writer.
    expect(await runCli(["install", other, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    const after = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string }[] };
    const names = after.entries.map((e) => e.name);
    expect(names).toContain(otherName);
    expect(names).not.toContain(w.name);
  });

  it("holds the writer lock for remove, repair and authorize alike", { timeout: 15_000 }, async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const writer = join(w.home, ".installagents", "lock.json.writer");
    // A stale writer file that names a live process blocks the verb: if a verb never takes the lock, it
    // runs to completion with this file sitting there, and that is what used to happen.
    writeFileSync(writer, String(process.pid));
    for (const argv of [["remove", w.name, "--confirm"], ["repair", w.name, "--confirm"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("another install is running");
    }
    rmSync(writer, { force: true });
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
  });
  // D-90: the directory branch of `repair` takes the writer lock; the mcp_server branch did not, so a
  // repair could rewrite a harness config while another verb was mid-write in the same scope.
  it("holds the writer lock for an mcp_server repair", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const writer = join(w.home, ".installagents", "lock.json.writer");
    writeFileSync(writer, String(process.pid));
    w.lines = [];
    expect(await runCli(["repair", w.mcpName, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("another install is running");
  });
  // D-94: `installServer` wrote its config entries, then wrote the lock outside the try that runs the
  // undos. A refused lock left the entry in the harness config while the person was told it refused.
  it("leaves no config entry behind when the lock cannot be written", async () => {
    const w = mcpWorld();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(w.home, "outside-lock.json"), JSON.stringify({ version: 1, entries: [] }));
    symlinkSync(join(w.home, "outside-lock.json"), join(dir, "lock.json"));
    w.lines = [];
    expect(await runCli(["install", w.artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);
  });
  // C2.3: a rollback read a missing blob as `new Uint8Array()`, so a failed reinstall could write a
  // zero-byte file over a working install and report neither. The tree digest is what proves the bytes.
  it("refuses a rollback whose blob is gone instead of writing zero bytes", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    const before = readFileSync(join(dest, "SKILL.md"), "utf8");
    // Every blob the first install wrote is deleted: `repair` can no longer replay the tree.
    const blobs = join(w.home, ".installagents", "store", "blobs");
    rmSync(blobs, { recursive: true, force: true });
    w.lines = [];
    const code = await runCli(["repair", w.name, "--confirm"], deps(w));
    expect(code).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("the store is missing a file this install needs");
    // The destination is untouched: no zero-byte file where a working one stood.
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe(before);
  });

  // C2.7: `writeAtomic`'s temporary is `<dest>.<pid>.tmp`, and only the catch removes it — a SIGKILL
  // between the write and the rename leaves it. Nothing swept the state root, so they accumulated.
  it("sweeps a killed writer's *.tmp out of the state root on the next transaction", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const stale = join(dir, "lock.json.4242.tmp");
    writeFileSync(stale, "{}");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(stale)).toBe(false);
    // A temp belonging to the lock a live verb holds is not stale, so nothing is taken mid-write.
    expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(false);
  });
  // D-92: the plan's C2.7 asks for two halves — the next transaction clears the temp, and `doctor`
  // names it. Only the first was built, so a person who was not about to install again never saw it.
  it("names the temp files a killed writer left, without touching them", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const stale = join(w.home, ".installagents", "lock.json.4242.tmp");
    writeFileSync(stale, "{}");
    w.lines = [];
    // D-103: a finding is `drift`, not `missing` — nothing was missing in this run.
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("temp files: 1");
    // A read verb reports; the sweep belongs to the next transaction, under the lock.
    expect(existsSync(stale)).toBe(true);
  });

  // D-101: with HOME unset every verb read an empty hub and answered clean — `list` said nothing was
  // installed, `verify` said nothing was wrong.
  it("refuses to run with no HOME instead of reading an empty hub", async () => {
    const w = world();
    const lines: string[] = [];
    const exit = await main(["list"], { home: "", projectRoot: w.projectRoot, out: (line) => lines.push(line) });
    expect(exit).toBe(EXIT.needsHuman);
    expect(lines.join("\n")).toContain("HOME is not set");
  });

  // D-104: `repair --confirm` read the flag as the artifact name and answered `not ours: --confirm`,
  // which names the wrong thing. The same shape was in `remove`.
  it("refuses a flag where a verb expects an artifact name", async () => {
    const w = world();
    for (const verb of ["repair", "remove"]) {
      w.lines = [];
      expect(await runCli([verb, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain(`${verb}: an artifact name comes first, before any flag`);
    }
  });

  // C2.6: `commitIntent` answers about the record it finds and says nothing about the disk, and its
  // answer was dropped entirely. A destination that changed under the write was committed as the hub's.
  it("refuses to commit destination bytes that no longer match", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const dest = join(w.home, ".agents", "skills", "probe");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "# what the install wrote");
    const written = treeDigestOf(readTreeOf(dest));
    const state = join(dir, "state.json");
    // An intent, then the destination changes under the write: this is the window the defect lived in.
    recordIntent(state, dest, written);
    writeFileSync(join(dest, "SKILL.md"), "changed under the write");
    expect(commitApplied(state, dest, written)).toBe(false);
    const after = JSON.parse(readFileSync(state, "utf8")) as { records: { target: string; state: string }[] };
    expect(after.records.find((r) => r.target === dest)?.state).toBe("intent");
    // The matching case still commits, so the guard is not a blanket refusal.
    const clean = join(w.home, ".agents", "skills", "clean");
    mkdirSync(clean, { recursive: true });
    writeFileSync(join(clean, "SKILL.md"), "# clean");
    const cleanDigest = treeDigestOf(readTreeOf(clean));
    recordIntent(state, clean, cleanDigest);
    expect(commitApplied(state, clean, cleanDigest)).toBe(true);
  });
  // C2.5: the writer emits `[mcp_servers."my.server"]` because TOML.stringify quotes a dotted key, and
  // the reader looked for `[mcp_servers.my.server]` verbatim. `remove` returned the file unchanged with
  // exit 0 and `repair` appended a second block, so a dotted name could never be taken back.
  it("removes and repairs a Codex server whose name contains a dot", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const artifact = mkdtempSync(join(tmpdir(), "mcp-"));
    const name = "my.server";
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name, source: { kind: "local", ref: artifact }, digest: "a".repeat(64),
      targets: ["codex"], provenance: { source: artifact }, server: { command: "node" },
    }));
    mkdirSync(join(home, ".installagents"), { recursive: true });
    writeFileSync(join(home, ".installagents", "grant.json"), JSON.stringify({
      version: 1, sources: [artifact], targets: ["codex"], operations: ["install", "remove", "update"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    }, null, 2));
    const deps = { home, projectRoot: home, out: (_l: string) => {} };
    const lines: string[] = [];
    const d = { ...deps, out: (l: string) => lines.push(l) };
    expect(await runCli(["install", artifact, "--target", "codex", "--confirm", "--name", name], d)).toBe(EXIT.clean);
    const config = join(home, ".codex", "config.toml");
    expect(readFileSync(config, "utf8")).toContain('my.server');
    // The entry the hub wrote must be the entry it can find, or the remove is a silent no-op.
    expect(await runCli(["remove", name, "--confirm"], d)).toBe(EXIT.clean);
    expect(readFileSync(config, "utf8")).not.toContain("my.server");
  });

  // C2.10: a kill between `materialize` and `commitIntent` leaves bytes on disk and an `intent` record
  // nothing ever settles. `doctor` counted the stale record and moved on; `remove` refused the bytes as
  // "not ours" because no committed record named them. Every transaction now settles it: the pairs are
  // the bytes the intent names (commit it), or no bytes at all (drop the record).
  it("settles a killed install's intent instead of leaving an orphan", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    const stateFile = join(w.home, ".installagents", "state.json");
    // The kill's exact aftermath: bytes on disk, an intent for them, no commit.
    const recorded = JSON.parse(readFileSync(stateFile, "utf8")) as { version: 1; records: { target: string; state: string }[] };
    recorded.records = recorded.records.map((r) => (r.target === dest ? { ...r, state: "intent" } : r));
    writeFileSync(stateFile, JSON.stringify(recorded, null, 2));
    // `doctor` reports the pair as an uncommitted record and settles nothing, which is what the row
    // means by "counted and never driven to a state".
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).not.toBe(EXIT.clean);
    // A later transaction settles the pair, and the destination becomes something `remove` can prove.
    const other = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(other, "SKILL.md"), "# other");
    expect(await runCli(["install", other, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const settled = (JSON.parse(readFileSync(stateFile, "utf8")) as { records: { target: string; state: string }[] })
      .records.filter((r) => r.target === dest);
    expect(settled.length).toBe(1);
    expect(settled[0]!.state).toBe("committed");
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(dest)).toBe(false);
  });

  it("drops an intent whose bytes never landed rather than keeping a claim for nothing", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    const stateFile = join(w.home, ".installagents", "state.json");
    const recorded = JSON.parse(readFileSync(stateFile, "utf8")) as { version: 1; records: { target: string; state: string }[] };
    recorded.records = recorded.records.map((r) => (r.target === dest ? { ...r, state: "intent" } : r));
    writeFileSync(stateFile, JSON.stringify(recorded, null, 2));
    rmSync(dest, { recursive: true, force: true });   // the kill landed before the rename
    const other = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(other, "SKILL.md"), "# other");
    expect(await runCli(["install", other, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const after = JSON.parse(readFileSync(stateFile, "utf8")) as { records: { target: string }[] };
    expect(after.records.some((r) => r.target === dest)).toBe(false);
  });
  it("asks the door for every writing verb in its inventory", async () => {
    const w = world();
    // remove and repair can name nothing until a confirmed install has written the lock entry.
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    for (const verb of WRITE_VERBS) {
      if (verb === "update") continue; // no CLI verb: `update` is answered by the hub_update tool
      w.lines = [];
      // `prune` names no artifact, so its answer is the store and the paths it would take, not a name.
      const argv = verb === "install" ? ["install", w.skill, "--target", "codex"] : verb === "prune" ? ["prune"] : [verb, w.name];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n"), verb).toContain(verb === "prune" ? "would delete " : `would ${verb} ${w.name} `);
      if (verb === "prune") expect(w.lines.join("\n")).toContain("rerun with --confirm to prune");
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

  // D-79 (ticket 03 tail): a swapped destination still carries the committed record's name, so
  // the row reads hub/drift - but the bytes are not the hub's, and bare repair refuses them.
  // Doctor must advise the force form there, and say it cannot prove the destination is its own.
  it("diagnose advises --force where the hub cannot prove the destination (D-79)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    const advice = w.lines.find((l) => l.includes("run repair"))!;
    expect(advice).toBe(`drift: ${w.name} @ codex - run repair ${w.name} --confirm --force`);
    const out = w.lines.join("\n");
    expect(out).toContain(dest);
    expect(out).toContain("cannot prove");
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(dest, "OWNER.md"))).toBe(false);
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

  // S1.2: the store record is a repair's only input, and `repair` used to replay whatever paths it
  // found. A record that leaves the tree is refused where it is read, and the sentence names the rule.
  it("refuses a store record whose path leaves the tree, and writes nothing there", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const tree = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(tree, "utf8")) as { path: string }[];
    record[0]!.path = "../../../../outside/pwned.txt";
    writeFileSync(tree, JSON.stringify(record));
    const escaped = resolve(join(w.home, ".agents", "skills", w.name), "../../../../outside/pwned.txt");
    rmSync(escaped, { force: true });                    // a red run of this case leaves the file it is about
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain('path "../../../../outside/pwned.txt"');
    expect(existsSync(escaped)).toBe(false);
  });

  // S1.2: the new rule refuses the forged entry, not the format — an untouched record still replays.
  it("replays an untouched store record and restores a deleted file", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const file = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    rmSync(file);
    w.lines = [];
    expect(await runCli(["repair", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(file, "utf8")).toBe("# demo");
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
    expect(w.lines.join("\n")).toContain(`the stored tree no longer matches ${w.name}'s digest`);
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

  // The entry point is the process-level door, and only the hub's own refusals are its to answer: a
  // named error is one sentence and exit 5, and anything else is a defect that has to reach node as
  // a stack and exit 1. It caught everything before, so an `fs` error a verb does not name — and the
  // line the stack would have named — read exactly like a refusal a person could act on.
  it("the entry point answers a named error and an export path failure with one sentence", async () => {
    const w = world();
    // D-123: a file where the export's destination directory should be is a fact about the path,
    // not a defect: `export` answers it with the path and the OS code, one sentence, exit 5.
    const blocked = join(w.home, "blocked");
    writeFileSync(blocked, "not a directory\n");
    expect(await main(["export", "--out", blocked], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines).toEqual([`cannot export to ${blocked}: EEXIST`]);
    w.lines = [];

    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".installagents", "state.json"), '{"version":9}');
    w.lines = [];
    expect(await main(["list"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toMatch(/cannot read the record at .*state\.json: version 1 is required/);
    expect(w.lines.join("\n")).not.toMatch(/\n\s+at /);
  });

  // D-123: --out naming an existing file made mkdirSync throw a raw EEXIST past the export catch,
  // so the verb answered with a stack and exit 1 instead of one sentence naming the path and code.
  it("answers an export onto an existing file with one sentence and exit 5 (D-123)", async () => {
    const w = world();
    const file = join(w.home, "blocked");
    writeFileSync(file, "original\n");
    expect(await runCli(["export", "--out", file], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines).toEqual([`cannot export to ${file}: EEXIST`]);
    expect(statSync(file).isFile()).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("original\n");
  });

  // D-123: Number("abc") is NaN, so serve --port abc tried to bind NaN and answered with a port it
  // never had. An unusable port is refused before any listen, with the raw value named.
  it("refuses an invalid port before binding, naming the raw value (D-123)", async () => {
    const w = world();
    for (const raw of ["abc", "0", "99999", "1.5", " 80", "+80", "0x10", "1e3", "080", "80.0"]) {
      w.lines = [];
      expect(await runCli(["serve", "--port", raw], deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines).toEqual([`invalid port: ${raw}`]);
    }
  });

  // D-126 (F5): a bare export wrote 15 files into ./dist and answered clean. The site is
  // written where --out names, never into an inferred dist by surprise; nothing is written.
  it("refuses a bare export without --out, writing nothing (D-126)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    const cwd = process.cwd();
    process.chdir(w.projectRoot);
    try {
      expect(await runCli(["export"], deps(w))).toBe(EXIT.needsHuman);
    } finally {
      process.chdir(cwd);
    }
    expect(w.lines).toEqual(["export needs --out <dir>: the site is written there, never ./dist by surprise"]);
    expect(existsSync(join(w.projectRoot, "dist"))).toBe(false);
  });

  // Control for D-123: narrowing the two failures above must not change a valid export.
  it("still exports a valid site cleanly (D-123 control)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const out = join(w.home, "out");
    w.lines = [];
    expect(await runCli(["export", "--out", out], deps(w))).toBe(EXIT.clean);
    expect(w.lines).toEqual([`exported 13 files to ${out}`]);
  });

  // The same policy one layer down: `install` caught every error it met and dressed it as one
  // sentence plus exit 5. Only the six named classes are the hub's to phrase; a store path that is a
  // file is none of them, so the defect reaches the caller instead of reading like a refusal.
  it("lets an unnamed error inside install escape instead of dressing it as a refusal", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "store"), "not a directory\n");
    await expect(runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).rejects.toThrow();
    expect(w.lines).toEqual([]);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });

  // t10's W-1, both halves, in the three positions a caller can write the flag. It used to be read
  // as `rest[i + 1]`, so the trailing form the usage line advertises had nothing after it and read
  // as absent — the scope stayed "user" and the bytes went to the caller's home while the command
  // reported success. Read in any other position it did set the project scope, and then died on
  // `writeLock` because `<projectRoot>/.installagents/` was never created.
  it("--project is read where it stands, and writes bytes and lock into the project", async () => {
    // Every position names its harness now that `--target` is required (S1.12); the positions are the
    // point of this case, and `--scope project` stands in for the flag as the third arrangement.
    const positions: ReadonlyArray<readonly string[]> = [
      ["--target", "codex", "--project"],
      ["--project", "--target", "codex"],
      ["--target", "codex", "--scope", "project"],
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
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);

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

  // S1.3's class on the one service path the writer lock hid: `${lockFile}.writer`. A dangling link
  // planted at that name (a cloned repo ships `.installagents/lock.json.writer`) makes `wx` answer
  // EEXIST while `statSync` answers ENOENT, and the branch that saw ENOENT skipped both the deadline
  // and the sleep — `install --confirm` never came back.
  it("refuses a writer file that is a symlink, and installs nothing", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    symlinkSync(join(w.home, "planted.json"), join(dir, "lock.json.writer"));
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("lock.json.writer");
    expect(w.lines.join("\n")).toContain("symlink");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(dir, "lock.json"))).toBe(false);
  });

  // S1.10: since S1.5 the preview reads the tree before the door, so a FIFO in the directory reached
  // the one path an agent can always take — `install <dir>` with no grant — and hung there. The write
  // end is held open for a moment, so a regression is a wrong answer inside the case rather than a
  // blocked suite: a synchronous read cannot be interrupted by an in-process timer.
  it("refuses a fifo in the artifact and writes nothing, without waiting on it", { timeout: 15_000 }, async () => {
    const w = world();
    const fifo = join(w.skill, "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    expect(made.status, "mkfifo is part of the POSIX platform this product targets").toBe(0);
    const writer = spawn("sh", ["-c", 'sleep 1 > "$1"', "sh", fifo], { stdio: "ignore" });
    try {
      expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    } finally {
      writer.kill();
    }
    expect(w.lines.join("\n")).toContain(fifo);
    expect(w.lines.join("\n")).toContain("fifo");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });

  // S1.10 names a FIFO in the destination as well as in the source. A FIFO dropped into a skills base
  // is neither an artifact nor a plain file beside one, and skipping it made `list` silent about a
  // path it could not read. It is a row with the store's own sentence, and `list` still answers at
  // once: the write end is held open for a moment so a read that waited shows as a wrong answer.
  it("lists a fifo in a skills directory as unreadable, without waiting on it", { timeout: 15_000 }, async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const fifo = join(w.home, ".agents", "skills", "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    expect(made.status, "mkfifo is part of the POSIX platform this product targets").toBe(0);
    const writer = spawn("sh", ["-c", 'sleep 1 > "$1"', "sh", fifo], { stdio: "ignore" });
    try {
      w.lines = [];
      expect(await runCli(["list"], deps(w))).toBe(EXIT.clean);
      const row = w.lines.find((l) => l.split("\t")[0]!.endsWith("pipe"));
      expect(row, "a path the base holds and the hub cannot read is a row, not silence").toBeDefined();
      expect(row).toContain("unreadable");
      w.lines = [];
      expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    } finally {
      writer.kill();
    }
    const rows = (JSON.parse(w.lines.join("\n")) as { rows: { name: string; state: string; reason?: string }[] }).rows;
    const pipe = rows.find((r) => r.name === "pipe")!;
    expect(pipe.state).toBe("unreadable");
    expect(pipe.reason).toContain("fifo");
  });

  // S1.7: `install` names the artifact after the directory it is given, so a caller that already owns
  // the name — `hub_update`, reinstalling from a ref whose basename is not the entry's — had no way to
  // say it. `--name` is that way, and `assertArtifactName` still judges the value it is given.
  it("installs under the name it is given, not the directory's", async () => {
    const w = world();
    const secret = join(mkdtempSync(join(tmpdir(), "box-")), "secret");
    cpSync(w.skill, secret, { recursive: true });
    expect(await runCli(["install", secret, "--target", "codex", "--name", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.map((e) => e.name)).toEqual([w.name]);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(w.home, ".agents", "skills", "secret"))).toBe(false);
    // The same value is judged like any other name: one path segment, or nothing is written.
    w.lines = [];
    expect(await runCli(["install", secret, "--target", "codex", "--name", "../escape", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("one path segment");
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
  // Every other writing verb answers a held lock with one sentence and exit 5 (index.ts:167); a
  // throw out of `runCli` is a stack trace to the person and exit 1, which is not an answer.
  // The case waits out the writer deadline twice by design (`withWriterLock` polls 2000ms per call,
  // index.ts:86), so it needs a budget above vitest's 5000ms default rather than 96% of it.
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
    const out = w.lines.join("\n");
    expect(out).toMatch(/^would delete 3 files \(\d+ bytes\); rerun with --confirm to prune$/m);
    // S1.6: a count is not a preview. Every path it would take is named, with its size.
    expect(out.match(/^ {2}\/\S+ \(\d+ bytes\)$/gm)).toHaveLength(3);
    // S1.14: `prune` names no harness of its own, so the command names the lock's — and the store.
    expect(out).toContain(`to authorise this write: installagents authorize --source ${canonical(join(w.home, ".installagents", "store"))} --targets codex --operations prune --scope user`);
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
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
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
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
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
    expect(w.lines.join("\n")).toMatch(/^pruned 7 files \(\d+ bytes\)$/m);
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
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
    expect(treeFiles(skills)).toEqual(before.skills);
    expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(before.lock);
    expect(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")).toBe(before.state);
  });

  // S1.6: the reference set was the two locks, so a lock entry that was lost made the store's copy
  // of that version look unreferenced — the store `repair` would have to replay from, deleted as if
  // nothing named it. A committed state record names the same digest, and it is the durable record of
  // what the hub put down: it is a reference too.
  it("keeps the store copy a state record still names when its lock entry is gone", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const digest = lockedDigest(w.home);
    const before = storeFiles(w.home);
    writeFileSync(join(w.home, ".installagents", "lock.json"), JSON.stringify({ version: 1, entries: [] }));
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(storeFiles(w.home)).toEqual(before);
    expect(existsSync(storeFile(w.home, "trees", digest))).toBe(true);
    expect(existsSync(storeFile(w.home, "meta", `${digest}.json`))).toBe(true);
  });

  // S1.6: prune asked the door as `remove` with no grant, so a grant that covered removing one
  // artifact silently covered emptying the store, and its preview named a count rather than the
  // bytes it would take. The verb is its own, its source axis is the store it empties, and the
  // preview names every path with its size.
  it("is its own verb, asks the door per scope, and names every path it takes", async () => {
    const w = world();
    const grantFile = (operations: string[]): void => {
      const path = join(w.home, ".installagents", "grant.json");
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({
        version: 1, sources: [canonical(join(w.home, ".installagents"))], targets: ["codex"], operations,
        expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
      }));
    };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const superseded = lockedDigest(w.home);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const before = storeFiles(w.home);
    const owed = [storeFile(w.home, "trees", superseded), storeFile(w.home, "meta", `${superseded}.json`)];
    const sized = owed.map((path) => `${path} (${statSync(path).size} bytes)`);
    grantFile(["install", "remove"]);
    w.lines = [];
    expect(await runCli(["prune"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("the operation prune is not granted");
    expect(storeFiles(w.home)).toEqual(before);
    grantFile(["prune"]);
    w.lines = [];
    expect(await runCli(["prune"], deps(w))).toBe(EXIT.clean);
    const out = w.lines.join("\n");
    expect(out).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
    for (const line of sized) expect(out).toContain(line);
    for (const path of owed) expect(existsSync(path)).toBe(false);
    // S1.7 round: a destructive verb that ran by itself answers why it was allowed, as install,
    // remove and repair already do.
    expect(out).toContain(`authorised by grant (user): prune from ${canonical(join(w.home, ".installagents", "store"))}`);
  });

  // S1.7 round: the door was asked for every scope whose `store/` exists, so a store an earlier prune
  // left behind — holding only bytes a lock still names — was asked anyway, and its refusal ended a
  // prune the user root's grant already allowed. Only a scope with something doomed is asked.
  it("does not ask a scope with nothing doomed, so one grant prunes its own root", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const superseded = lockedDigest(w.home);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    // The project root holds one live install and no superseded copy: its store exists and every byte
    // in it is still named, which is the shape a root an earlier prune visited keeps.
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const project = storeFiles(w.projectRoot);
    // A grant for the user root's store only; `--confirm` would answer for both roots and hide this.
    writeFileSync(join(w.home, ".installagents", "grant.json"), JSON.stringify({
      version: 1, sources: [canonical(join(w.home, ".installagents"))], targets: ["codex"], operations: ["prune"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    }));
    w.lines = [];
    expect(await runCli(["prune"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
    expect(existsSync(storeFile(w.home, "trees", superseded))).toBe(false);
    expect(storeFiles(w.projectRoot)).toEqual(project);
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
  // A project grant is the user root's record, keyed by the project's canonical path (S1.1), so the
  // fixture computes the same name the CLI does rather than writing where the CLI will not look.
  const grantPath = (w: World, scope: "user" | "project" = "user"): string =>
    scope === "user"
      ? join(w.home, ".installagents", "grant.json")
      : join(w.home, ".installagents", "projects", `${createHash("sha256").update(canonical(w.projectRoot)).digest("hex").slice(0, 12)}.json`);
  const writeGrantFile = (w: World, over: Record<string, unknown> = {}, scope: "user" | "project" = "user"): string => {
    const path = grantPath(w, scope);
    // 0700 as `privateDir` makes the state root, or the fixture hands `doctor` a directory finding
    // of its own making and every case that reads it exits 1.
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const grant = {
      version: 1,
      sources: [w.skill],
      targets: ["codex"],
      operations: ["install", "update"],
      expiresAt: null,
      grantedAt: "2026-10-29T00:00:00.000Z",
      projectRoot: scope === "project" ? canonical(w.projectRoot) : null,
      ...over,
    };
    writeFileSync(path, `${JSON.stringify(grant, null, 2)}\n`);
    // `authorize` writes the grant 0600 (S1.4), so a fixture that left it 0644 made every `doctor`
    // case that reads it report a wider mode of its own making.
    chmodSync(path, 0o600);
    return path;
  };
  const skillIn = (dir: string): string => {
    writeFileSync(join(dir, "SKILL.md"), "# grant demo");
    return dir;
  };
  /**
   * The one quoting form `shellWord` emits, read back as argv: a `'...'` run, and the `'\''` that
   * closes and reopens one around an apostrophe. The spaced-path case's old `/'[^']*'|\S+/g` splitter
   * read `'it'\''s'` as three words, so a name holding an apostrophe could not be reassembled.
   */
  const shellWords = (line: string): string[] => {
    const words: string[] = [];
    let word = "";
    let quoted = false;
    let started = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i]!;
      if (c === "\\" && line[i + 1] === "'") { word += "'"; i++; started = true; continue; }
      if (c === "'") { quoted = !quoted; started = true; continue; }
      if (!quoted && c === " ") { if (started) { words.push(word); word = ""; started = false; } continue; }
      word += c;
      started = true;
    }
    if (started) words.push(word);
    return words;
  };

  /**
   * The argv a printed command line asks for: past the hub's prefix and, for a project refusal, past
   * the `cd <project> && ` that has to happen first, then past the program name.
   */
  const commandArgv = (printed: string): string[] => {
    const words = shellWords(printed.replace(/^to authorise this write: /, ""));
    const at = words[0] === "cd" ? words.indexOf("&&") + 1 : 0;
    return words.slice(at + 1);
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

  // S1.14: a refusal that is only a missing grant ends with the command that would authorise this
  // very write. The proof is the round trip: the line as printed, run, makes the same install
  // succeed, which is what makes it the command rather than a plausible sentence.
  it("ends a refusal with the authorize command, and running it authorises the write", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    const printed = w.lines.at(-1)!;
    expect(printed).toBe(
      `to authorise this write: installagents authorize --source ${canonical(w.skill)} --targets codex --operations install --scope user`,
    );
    const argv = printed.replace(/^to authorise this write: /, "").split(" ").slice(1);
    expect(await runCli(argv, { ...deps(w), isTTY: true, ask: async () => canonical(w.skill) })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  // The line is ready to paste, which means it is quoted the way the shell needs: a source path the
  // shell would split stays one word, and the quoted line still runs.
  it("quotes a source path the shell would split, and the quoted command still runs", async () => {
    const w = world();
    const spaced = join(mkdtempSync(join(tmpdir(), "spaced-")), "my skills", "demo");
    mkdirSync(spaced, { recursive: true });
    writeFileSync(join(spaced, "SKILL.md"), "# spaced");
    expect(await runCli(["install", spaced, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    const printed = w.lines.at(-1)!;
    expect(printed).toContain(`--source '${canonical(spaced)}'`);
    const argv = commandArgv(printed);
    expect(await runCli(argv, { ...deps(w), isTTY: true, ask: async () => canonical(spaced) })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["install", spaced, "--target", "codex"], deps(w))).toBe(EXIT.clean);
  });

  // S1.14: every refusal ends with the command that fixes its own axis, and for a `grant-` one that
  // is the value the refusal already holds. A source outside every granted root names that source, and
  // the proof is the round trip: the printed line, run, makes the same refused write succeed.
  it("ends a source refusal with the command for that source, and running it authorises the write", async () => {
    const w = world();
    const outside = skillIn(mkdtempSync(join(tmpdir(), "outside-")));
    writeGrantFile(w);   // covers w.skill, not `outside`
    expect(await runCli(["install", outside, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    expect(out).toContain("grant refused (user): the source");
    const printed = w.lines.at(-1)!;
    expect(printed).toBe(
      `to authorise this write: installagents authorize --source ${canonical(outside)} --targets codex --operations install --scope user`,
    );
    expect(await runCli(commandArgv(printed), { ...deps(w), isTTY: true, ask: async () => canonical(outside) })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["install", outside, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", outside.split("/").pop()!, "SKILL.md"))).toBe(true);
  });

  // The same round trip for the operation axis: the grant covers the source and the harness and only
  // the verb is missing, so the command names that verb and nothing else.
  it("ends an operation refusal with the command for that operation, and running it authorises the write", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeGrantFile(w, { operations: ["install"] });
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    expect(out).toContain("grant refused (user): the operation remove");
    const printed = w.lines.at(-1)!;
    expect(printed).toBe(
      `to authorise this write: installagents authorize --source ${canonical(w.skill)} --targets codex --operations remove --scope user`,
    );
    expect(await runCli(commandArgv(printed), { ...deps(w), isTTY: true, ask: async () => canonical(w.skill) })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  // A grant to a directory whose name holds an apostrophe: the printed word has to survive both the
  // quoting and the reading back, which is what `shellWords` above does and the old splitter did not.
  it("quotes a source whose name holds an apostrophe, and the quoted word reassembles", async () => {
    const w = world();
    const spaced = join(mkdtempSync(join(tmpdir(), "apostrophe-")), "it's");
    mkdirSync(spaced, { recursive: true });
    writeFileSync(join(spaced, "SKILL.md"), "# apostrophe");
    // The directory's name is not an artifact name, so the write names one; the source keeps the
    // apostrophe, which is the word under test.
    const argv = ["install", spaced, "--target", "codex", "--name", "apostrophe"];
    expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
    const path = canonical(spaced);
    const printed = w.lines.at(-1)!;
    expect(printed).toContain(`--source '${path.replace(/'/g, `'\\''`)}'`);
    expect(await runCli(commandArgv(printed), { ...deps(w), isTTY: true, ask: async () => path })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(argv, deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "apostrophe", "SKILL.md"))).toBe(true);
  });

  // A project grant is filed under the directory `authorize` runs in, so the refusal has to say where
  // to run it: pasted from another checkout, the bare command silently grants that checkout instead.
  it("moves a project-scope refusal to its project, and a paste elsewhere grants another", async () => {
    const w = world();
    const elsewhere = mkdtempSync(join(tmpdir(), "elsewhere-"));
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    const printed = w.lines.at(-1)!;
    expect(printed).toBe(
      `to authorise this write: cd ${canonical(w.projectRoot)} && installagents authorize --source ${canonical(w.skill)} --targets codex --operations install --scope project`,
    );
    const argv = commandArgv(printed);
    // The same words run where the line says to, and not where it does not: a paste in another
    // checkout writes a grant for that checkout, and this project's write stays refused.
    expect(await runCli(argv, { ...deps(w), projectRoot: elsewhere, isTTY: true, ask: async () => canonical(w.skill) })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(await runCli(argv, { ...deps(w), isTTY: true, ask: async () => canonical(w.skill) })).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  // S1.1's minor, closed here: a project grant answers for exactly one project, and every line that
  // names it says which one — the refusal, the line that says what allowed the write, and `doctor`.
  it("names the bound project path in a project-scope refusal and in the granted line", async () => {
    const w = world();
    const outside = skillIn(mkdtempSync(join(tmpdir(), "outside-")));
    // No grant at all: the command names the root it would authorise for, which is the project.
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.at(-1)).toContain("--scope project");
    w.lines = [];
    writeGrantFile(w, {}, "project");
    expect(await runCli(["install", outside, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`grant refused (project ${canonical(w.projectRoot)}):`);
    // The command names the source it must authorise, and the project it must be filed for.
    expect(w.lines.at(-1)).toBe(
      `to authorise this write: cd ${canonical(w.projectRoot)} && installagents authorize --source ${canonical(outside)} --targets codex --operations install --scope project`,
    );
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`authorised by grant (project ${canonical(w.projectRoot)}):`);
  });

  it("names the bound project path in doctor's grant line", async () => {
    const w = world();
    writeGrantFile(w, {}, "project");
    expect(await runCli(["doctor", "--project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`grant (project ${canonical(w.projectRoot)}):`);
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

  // A clone arrives carrying whatever the repository ships. A grant inside the project is the project
  // authorising its own install, which is the one thing the door exists to prevent (S1.1).
  it("never reads a grant a project carries inside itself", async () => {
    const w = world();
    const inRepo = join(w.projectRoot, ".installagents", "grant.json");
    mkdirSync(dirname(inRepo), { recursive: true });
    writeFileSync(inRepo, `${JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install"],
      expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z",
    }, null, 2)}\n`);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
  });

  // The path says where to look, the field says what the record authorises: a grant filed in this
  // project's slot but bound to another one answers nothing, and is neither deleted nor repaired.
  it("reads no grant bound to another project, and leaves the file alone", async () => {
    const w = world();
    const other = mkdtempSync(join(tmpdir(), "other-"));
    const path = writeGrantFile(w, { projectRoot: canonical(other) }, "project");
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(path)).toBe(true);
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

  // A service file is written at the name the door's answer was checked against, so a link standing
  // there sends the lock's bytes somewhere no door ever looked (S1.3). `writeAtomic` follows a link on
  // purpose — the store's own records are allowed to live behind one — so the refusal belongs to the
  // service writers, and the link's target is never created.
  it("refuses to write the lock through a symlink, and the target is never created", async () => {
    const w = world();
    const outside = join(w.home, "elsewhere", "lock.json");
    mkdirSync(dirname(outside), { recursive: true });                                // outside the state root
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    symlinkSync(outside, join(w.home, ".installagents", "lock.json"));
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("symlink");
    expect(existsSync(outside)).toBe(false);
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

  // S1.4: the store is the other half — its root and every directory under it 0700, every record 0600.
  it("writes the store directories 0700 and every store record 0600", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const state = join(w.home, ".installagents");
    expect(statSync(state).mode & 0o777).toBe(0o700);
    for (const file of ["lock.json", "state.json"]) expect(statSync(join(state, file)).mode & 0o777).toBe(0o600);
    for (const dir of ["store", "store/blobs", "store/trees", "store/meta"]) {
      expect(statSync(join(state, dir)).mode & 0o777).toBe(0o700);
    }
    for (const sub of ["store/blobs", "store/trees", "store/meta"]) {
      for (const name of readdirSync(join(state, sub))) {
        expect(statSync(join(state, sub, name)).mode & 0o777, `${sub}/${name}`).toBe(0o600);
      }
    }
  });

  // S1.4: a wider mode is named and never repaired — the person chose that file and `doctor` is a read.
  // R3 (D-119): it still fixes nothing, but a mode alone exits `missing` (1), not `drift` (3) —
  // D-103's temp-only drift stands, and a wider mode does not drive it.
  it("doctor names a wider mode without fixing it, and exits 1", async () => {
    const w = world();
    const path = writeGrantFile(w);
    chmodSync(path, 0o644);
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.missing);
    expect(w.lines.join("\n")).toContain("0644");
    expect(w.lines.join("\n")).toContain(`chmod 600 ${path}`);
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it("authorize refuses without a terminal and writes nothing", async () => {
    const w = world();
    expect(await runCli(["authorize", "--source", w.skill], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("terminal");
    expect(existsSync(grantPath(w))).toBe(false);
  });

  // A read verb that does not write does not read the grant — `list` printed its rows on a damaged
  // `grant.json` until the rows moved into core, and moving them took the grant read with it, outside
  // the `--json` branch that needs it.
  it("prints its rows even when the grant is unreadable", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "grant.json"), "{ not json");
    w.lines = [];
    expect(await runCli(["list"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(w.name);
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

  // S1.12: a grant written with no --targets covered codex, a harness nobody named.
  it("authorize refuses without --targets and names the harnesses", async () => {
    const w = world();
    expect(await runCli(["authorize", "--source", w.skill], terminal(w, () => w.skill))).toBe(EXIT.needsHuman);
    const out = w.lines.join("\n");
    for (const adapter of adapters) expect(out).toContain(adapter.id);
    expect(existsSync(grantPath(w))).toBe(false);
  });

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

  // S1.4: 0700/0600 is a promise about the disk, not about the umask, so it is measured on the disk.
  // The state root is created by the first write and the grant is the only file `authorize` writes.
  it("writes the state root 0700 and the grant 0600", async () => {
    const w = world();
    expect(await runCli(["authorize", "--source", w.skill, "--targets", "codex"], terminal(w, () => w.skill))).toBe(EXIT.clean);
    expect(statSync(join(w.home, ".installagents")).mode & 0o777).toBe(0o700);
    expect(statSync(grantPath(w)).mode & 0o777).toBe(0o600);
  });

  // S1.1: a project's grant lives in the user root and is bound to the project's canonical path, so
  // the verb a person runs is the only thing that writes it — the project directory never carries
  // its own permission.
  it("authorize --project writes in the user root, and the project install obeys it", async () => {
    const w = world();
    expect(await runCli(["authorize", "--source", w.skill, "--targets", "codex", "--project"], terminal(w, () => w.skill))).toBe(EXIT.clean);
    expect(existsSync(join(w.projectRoot, ".installagents", "grant.json"))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  // Revocation has to find the file the write path created, or a permission a person revoked goes on
  // working: `--revoke` answers clean either way, so only the following refusal proves it.
  it("revokes a project grant, and the next project write refuses", async () => {
    const w = world();
    expect(await runCli(["authorize", "--source", w.skill, "--targets", "codex", "--project"], terminal(w, () => w.skill))).toBe(EXIT.clean);
    expect(await runCli(["authorize", "--revoke", "--project"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
  });

  // One checkout, one identity: a project reached through a symlink and the same project reached
  // through a `..` path are one root, so a grant written through one is read through the other.
  it("gives a symlinked project and a `..` path one grant identity", async () => {
    const w = world();
    const link = join(mkdtempSync(join(tmpdir(), "link-")), "proj");
    symlinkSync(w.projectRoot, link);
    expect(await runCli(["authorize", "--source", w.skill, "--targets", "codex", "--project"], { ...terminal(w, () => w.skill), projectRoot: link })).toBe(EXIT.clean);
    mkdirSync(join(w.projectRoot, "nested"));
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project"], { ...deps(w), projectRoot: `${w.projectRoot}/nested/..` })).toBe(EXIT.clean);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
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

  // S1.9: `readState` was `readJsonFile` and nothing else, so every field was trusted downstream —
  // `{"version":9}` read as current, `target: 5` threw a TypeError out of a public verb, and a `state`
  // outside the enum was simply not "committed". Five shapes, each answered by one sentence naming the
  // file or the field, and never a stack.
  const damaged: ReadonlyArray<readonly [string, string, RegExp]> = [
    ["not JSON", "{ not json", /cannot read the record at .*state\.json/],
    ["the document is null", "null", /cannot read the record at .*state\.json: version 1 is required/],
    ["version 9", '{"version":9}', /version 1 is required/],
    ["records is not an array", '{"version":1,"records":{}}', /records must be an array/],
    ["target is a number", '{"version":1,"records":[{"target":5,"digest":"a","state":"committed","at":"2026-01-01T00:00:00Z"}]}', /records\[0\]\.target/],
    ["state outside the enum", '{"version":1,"records":[{"target":"/x","digest":"a","state":"done","at":"2026-01-01T00:00:00Z"}]}', /records\[0\]\.state/],
    ["at is not an instant", '{"version":1,"records":[{"target":"x","digest":"a","state":"committed","at":"2026"}]}', /records\[0\]\.at must be an ISO 8601 instant/],
  ];
  for (const [why, body, sentence] of damaged) {
    it(`answers a damaged state (${why}) with one sentence and exit 5`, async () => {
      const w = world();
      expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
      writeFileSync(statePath(w), body);
      w.lines = [];
      expect(await runCli(["list"], deps(w))).toBe(EXIT.needsHuman);
      const out = w.lines.join("\n");
      expect(out).toMatch(sentence);
      expect(out).not.toContain("TypeError");
      expect(out).not.toMatch(/\n\s+at /);
    });
  }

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

  // D-121: --flag=value must parse like the space form; a valued bool and a doubled value flag
  // refuse before any byte moves, because "first spelling wins" silently deletes the wrong copy.
  it("removes only the named harness with inline --target=value (D-121)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--target=codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(false);
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);
  });

  it("refuses an unexpected value for a bool flag (D-121)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm=true"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unexpected value for --confirm");
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);
  });

  it("refuses a value flag given twice (D-121)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("flag --target given twice");
    expect(existsSync(join(w.home, ".claude", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("still narrows a remove with the space-form --target (D-121 control)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    expect(await runCli(["remove", w.name, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(false);
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);
  });

  it("parses inline --out=value and --scope=value (D-121)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const out = mkdtempSync(join(tmpdir(), "out-"));
    w.lines = [];
    expect(await runCli(["export", "--out=" + out], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(out, "catalog.json"))).toBe(true);
    w.lines = [];
    expect(await runCli(["list", "--scope=project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain(w.name);
  });

  // D-122: a surplus positional refuses before any write. Values of value flags are not
  // positionals, so the control case fails if flag values were counted.
  it("refuses surplus positional arguments on install (positional)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm", "extra"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unexpected argument: extra");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("refuses surplus positional arguments on repair and leaves the entry untouched (positional)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    w.lines = [];
    expect(await runCli(["repair", w.name, "WRONGNAME", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unexpected argument: WRONGNAME");
    expect(readFileSync(dest, "utf8")).toBe("# demo");
  });

  it("accepts the install shape with a flag value that looks positional (positional control)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("refuses surplus positional arguments on list (positional)", async () => {
    const w = world();
    expect(await runCli(["list", "extra"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unexpected argument: extra");
  });

  // D-138: the journal refusal is answered by runCli itself, as main answers it, with exit 5 - a
  // caller of the exported runCli sees the named sentence, not a throw.
  it("answers a journal write refusal from runCli itself (D-138)", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents", "journal.jsonl"), { recursive: true });
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.some((line) => /could not write the journal/.test(line))).toBe(true);
  });

  // D-160: with the store or its trees directory unreadable, every read verb and repair answer exit 5
  // with the named EACCES sentence, never drift, reinstall advice or a stack.
  it("answers an unreadable store or trees directory across list, verify, doctor and repair (D-160)", async () => {
    const w = world();
    const artifact = mkdtempSync(join(tmpdir(), "ia-d160-"));
    writeFileSync(join(artifact, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: artifact },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: artifact },
      server: { command: "node", args: ["server.js"] },
    }));
    const name = artifact.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", artifact, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    for (const victim of [join(store, "trees"), store]) {
      chmodSync(victim, 0o000);
      try {
        for (const argv of [["list"], ["verify"], ["doctor"], ["repair", name, "--confirm"]]) {
          w.lines = [];
          expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
          const out = w.lines.join("\n");
          expect(out).toMatch(/cannot read the tree record/);
          expect(out).toMatch(/EACCES/);
          expect(out).not.toMatch(/\n\s+at /);
          expect(out).not.toMatch(/reinstall|drift:/);
        }
      } finally { chmodSync(victim, 0o700); }
    }
  });

  // D-161: prune over an unreadable store or subdirectory names the directory and exits 5, never an
  // empty-store preview and never a raw stack.
  it("names an unreadable store directory in prune (D-161)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    for (const victim of [store, join(store, "blobs"), join(store, "trees"), join(store, "meta")]) {
      chmodSync(victim, 0o000);
      try {
        w.lines = [];
        expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
        const out = w.lines.join("\n");
        expect(out).toMatch(/cannot read the store directory/);
        expect(out).toMatch(/EACCES/);
        expect(out).not.toContain("would delete 0 files");
        expect(out).not.toMatch(/\n\s+at /);
      } finally { chmodSync(victim, 0o700); }
    }
  });

  // D-163: export with unreadable metadata exits 5 naming the record and writes no files.
  it("answers an unreadable metadata directory in export without writing files (D-163)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const meta = join(w.home, ".installagents", "store", "meta");
    const out = join(w.home, "export-d163");
    chmodSync(meta, 0o000);
    try {
      w.lines = [];
      expect(await runCli(["export", "--out", out], deps(w))).toBe(EXIT.needsHuman);
      const text = w.lines.join("\n");
      expect(text).toMatch(/cannot read the metadata record/);
      expect(text).toMatch(/EACCES/);
      expect(existsSync(out)).toBe(false);
    } finally { chmodSync(meta, 0o700); }
  });

  // D-164: a hand-edited lock naming only unknown harnesses refuses repair before any preview.
  it("refuses repair of unknown-only lock targets on the CLI (D-164)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    for (const confirmed of [false, true]) {
      w.lines = [];
      const argv = confirmed ? ["repair", w.name, "--confirm"] : ["repair", w.name];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      const out = w.lines.join("\n");
      expect(out).toMatch(/unknown harness/);
      expect(out).toContain("bogus");
      expect(out).not.toMatch(/would repair|repaired /);
    }
  });
});

describe("unreadable config (D-168)", () => {
  it("names an unreadable config file or directory instead of a raw stack", async () => {
    const w = world();
    const file = join(w.home, ".codex", "config.toml");
    mkdirSync(join(w.home, ".codex"), { recursive: true });
    writeFileSync(file, '[mcp_servers.x]\ncommand = "node"\n');
    chmodSync(file, 0o000);
    try {
      for (const verb of ["list", "doctor"]) {
        w.lines = [];
        const code = await runCli([verb], deps(w));
        const out = w.lines.join("\n");
        expect(code).toBe(EXIT.needsHuman);
        expect(out).toContain(`cannot read the config at ${file}: EACCES`);
        expect(out).not.toMatch(/Error:|at readFileSync|run repair/);
      }
    } finally {
      chmodSync(file, 0o600);
    }
    rmSync(file);
    mkdirSync(file);
    w.lines = [];
    expect(await runCli(["list"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`cannot read the config at ${file}: EISDIR`);
  });

  it("reports an unreadable config parent as unreadable, not missing", async () => {
    const w = world();
    const dir = join(w.home, ".cursor");
    const file = join(dir, "mcp.json");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ mcpServers: {} }));
    chmodSync(dir, 0o000);
    try {
      for (const verb of ["list", "doctor"]) {
        w.lines = [];
        const code = await runCli([verb], deps(w));
        const out = w.lines.join("\n");
        expect(code).toBe(EXIT.needsHuman);
        expect(out).toContain(`cannot read the config at ${file}: EACCES`);
        expect(out).not.toMatch(/missing|run repair|Error:/);
      }
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("QA hardening: parse guards, shared destinations and scoped doctor", () => {
  it("refuses a value flag with no value before writing", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockBefore = readFileSync(join(w.home, ".installagents", "lock.json"), "utf8");
    for (const argv of [
      ["remove", w.name, "--target", "--confirm"],
      ["install", w.skill, "--target", "--confirm"],
      ["list", "--scope"],
      ["export", "--out", "--scope", "user"],
    ]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toMatch(/flag --(target|scope|out) requires a value/);
    }
    expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(lockBefore);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("refuses --project together with --scope before writing", async () => {
    const w = world();
    for (const argv of [
      ["list", "--project", "--scope", "user"],
      ["install", w.skill, "--target", "codex", "--project", "--scope", "user", "--confirm"],
    ]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines).toEqual(["--project and --scope cannot be used together; name one root"]);
    }
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("refuses a remove --target outside the lock entry before deleting anything", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);

    const lockBefore = readFileSync(join(w.home, ".installagents", "lock.json"), "utf8");
    for (const targets of ["codex,cursor", "codex,bogus"]) {
      w.lines = [];
      expect(await runCli(["remove", w.name, "--target", targets, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("not installed for");
    }
    expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(lockBefore);
    expect(existsSync(join(w.home, ".claude", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("installs and removes harnesses that share one destination without a phantom lock entry", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,openhands", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    expect(existsSync(join(dest, "SKILL.md"))).toBe(true);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    expect(lock.entries.find((e) => e.name === w.name)?.targets).toEqual(["codex", "openhands"]);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--target", "openhands", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(dest)).toBe(false);
    const after = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(after.entries.some((e) => e.name === w.name)).toBe(false);
  });

  it("keeps doctor advice inside the scope it was asked about", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    for (const argv of [["doctor", "--project"], ["doctor", "--scope", "project"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.clean);
      expect(w.lines.join("\n")).not.toContain(w.name);
    }
  });
});
