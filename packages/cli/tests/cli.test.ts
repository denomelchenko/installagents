import { describe, expect, it } from "vitest";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, readdirSync, renameSync, truncateSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { adapters } from "../../adapters/src/registry.js";
import { WRITE_VERBS } from "../../core/src/authorise.js";
import { canonical, type OsApprovalDecision, type OsApprovalRequest } from "../../core/src/approval.js";
import { canonicalPath, readTrustedState, recordIntent, writeTrustedState } from "../../core/src/state.js";
import { unlockCommand } from "../../core/src/lock.js";
import { readJournal } from "../../core/src/journal.js";
import { matrixRows, readRoots } from "../../core/src/usecases.js";
import { doctorPage } from "../../web/src/render.js";
import { EXIT, main, runCli } from "../src/index.js";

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
const deps = (w: World) => ({ home: w.home, projectRoot: w.projectRoot, out: (l: string) => w.lines.push(l), approveOs: async () => ({ approved: true as const }) });

  // A flag that works but is undocumented is a flag nobody uses, and the refusal that guards the
  // other value is invisible too: `--scope all` on a writing verb is refused, and the usage line
  // said only `[--project]` about the four verbs that accept `--scope user|project`.
  it("documents the scope flag on every writing verb", async () => {
    const w = world();
    expect(await runCli(["nonsense"], deps(w))).toBe(EXIT.needsHuman);
    const usage = w.lines.join("\n").replace(/^usage: /, "");
    for (const verb of ["install", "remove", "repair", "update", "prune"]) {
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

  it("refuses an empty --target list on remove and keeps both copies", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,cursor", "--confirm"], deps(w))).toBe(EXIT.clean);
    const codexDest = join(w.home, ".agents", "skills", w.name);
    const cursorDest = join(w.home, ".cursor", "skills", w.name);
    for (const argv of [["remove", w.name, "--target=", "--confirm"], ["remove", w.name, "--target", ",", "--confirm"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("the target list is empty; name a harness, or leave it out to remove from all");
      expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);
      expect(existsSync(join(cursorDest, "SKILL.md"))).toBe(true);
    }
    w.lines = [];
    expect(await runCli(["remove", w.name, "--target", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(cursorDest, "SKILL.md"))).toBe(true);
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(codexDest, "SKILL.md"))).toBe(false);
    expect(existsSync(join(cursorDest, "SKILL.md"))).toBe(false);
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
    expect(refused.split(codexDest).length - 1).toBe(2);   // D-117: the preview names it once, and the error names it once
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
    expect(refused.split(cursorDest).length - 1).toBe(2);   // D-117: the preview names it once, and the error names it once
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

  // D6: over the ceiling without --force refuses before touching the destination; --force removes it.
  it("removes a recorded destination that grew past the ceiling with --force", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    writeFileSync(join(dest, "big.bin"), "");
    truncateSync(join(dest, "big.bin"), 65 * 1024 * 1024);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(dest)).toBe(true);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/could not be read whole/);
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
      expect(await runCli(["remove", name, "--confirm"], deps(w))).toBe(EXIT.needsHuman);   // D-367: one sentence, not a raw EACCES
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
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);   // the hub created this file, so the removal took it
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
    const { rows } = JSON.parse(w.lines.join("\n")) as { rows: { name: string; harness: string; origin: string }[] };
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

  // D-28: refusal is the default. Until the command says --confirm, a writing verb prints what it
  // would do and writes nothing.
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
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect(await runCli(["install", w.skill, "--target", "claude-code,codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lockDigest = () => (JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { digest: string }[] }).entries[0]!.digest;
    const oldDigest = lockDigest();
    const codexDest = join(w.home, ".agents", "skills", w.name);
    const claudeDest = join(w.home, ".claude", "skills", w.name);
    const savedCodex = join(mkdtempSync(join(tmpdir(), "stale-codex-")), w.name);
    cpSync(codexDest, savedCodex, { recursive: true });
    const v2parent = mkdtempSync(join(tmpdir(), "demo2-"));
    const v2 = join(v2parent, w.name);
    mkdirSync(v2, { recursive: true });
    writeFileSync(join(v2, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", v2, "--target", "claude-code,codex", "--confirm", "--force"], deps(w))).toBe(EXIT.clean);
    expect(lockDigest()).not.toBe(oldDigest);
    expect(readFileSync(join(claudeDest, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(readFileSync(join(codexDest, "SKILL.md"), "utf8")).toBe("# demo v2");
    // Legacy half-updated state is seeded explicitly because install no longer produces it:
    // put the old codex tree back and restore only its committed record to the digest of its bytes.
    rmSync(codexDest, { recursive: true, force: true });
    cpSync(savedCodex, codexDest, { recursive: true });
    const trusted = readTrustedState(surface, "user");
    const records = trusted.state.records.map((record) => canonicalPath(record.target) === canonicalPath(codexDest) ? { ...record, digest: oldDigest } : record);
    expect(records.filter((record) => record.digest === oldDigest)).toHaveLength(1);
    expect(records.filter((record) => canonicalPath(record.target) === canonicalPath(claudeDest)).map((record) => record.digest)).toEqual([lockDigest()]);
    writeTrustedState(surface, "user", { ...trusted.state, records });
    expect(readFileSync(join(codexDest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(claudeDest, "SKILL.md"), "utf8")).toBe("# demo v2");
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

  it("holds the writer lock for remove and repair alike", { timeout: 15_000 }, async () => {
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
    const deps = { home, projectRoot: home, out: (_l: string) => {}, approveOs: async () => ({ approved: true as const }) };
    const lines: string[] = [];
    const d = { ...deps, out: (l: string) => lines.push(l) };
    expect(await runCli(["install", artifact, "--target", "codex", "--confirm", "--name", name], d)).toBe(EXIT.clean);
    const config = join(home, ".codex", "config.toml");
    expect(readFileSync(config, "utf8")).toContain('my.server');
    // The entry the hub wrote must be the entry it can find, or the remove is a silent no-op.
    expect(await runCli(["remove", name, "--confirm"], d)).toBe(EXIT.clean);
    expect(existsSync(config)).toBe(false);   // the hub created this file, so the removal took it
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
    const recorded = JSON.parse(readFileSync(stateFile, "utf8")) as { version: 1; auth?: unknown; records: { target: string; state: string }[] };
    recorded.records = recorded.records.map((r) => (r.target === dest ? { ...r, state: "intent" } : r));
    delete recorded.auth; // legacy unsigned user-state fixture; signed state cannot be edited by hand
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
    const recorded = JSON.parse(readFileSync(stateFile, "utf8")) as { version: 1; auth?: unknown; records: { target: string; state: string }[] };
    recorded.records = recorded.records.map((r) => (r.target === dest ? { ...r, state: "intent" } : r));
    delete recorded.auth; // legacy unsigned user-state fixture; signed state cannot be edited by hand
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

  // The doctor page names the doctor command, and that command reports every failing row.
  it("prints on the doctor page a command that reports user and project drift", async () => {
    const w = world();
    const other = mkdtempSync(join(tmpdir(), "other-"));
    writeFileSync(join(other, "SKILL.md"), "# other");
    const otherName = other.split("/").filter(Boolean).pop()!;
    const d = deps(w);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], d), w.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["install", other, "--target", "codex", "--project", "--confirm"], d), w.lines.join("\n")).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "edited");
    writeFileSync(join(w.projectRoot, ".agents", "skills", otherName, "SKILL.md"), "edited");
    const html = doctorPage(matrixRows(adapters, d, readRoots(d), "all"), { mode: "served" });
    const command = /installagents (doctor[^<]*)</.exec(html)?.[1];
    expect(command, "no runnable doctor command on the doctor page").toBeDefined();
    w.lines = [];
    const exit = await runCli(command!.split(" "), d);
    expect(exit, w.lines.join("\n")).toBe(EXIT.drift);
    const out = w.lines.join("\n");
    expect(out).toContain(`drift: ${w.name} @ codex`);
    expect(out).toContain(`drift: ${otherName} @ codex`);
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
    expect(w.lines.join("\n")).toMatch(/cannot read the blob at .*does not match the digest/);
    expect(w.lines.join("\n")).toContain(`the store cannot replay ${w.name}'s tree`);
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
    expect(w.lines).toEqual([`export output must be a directory: ${blocked}`]);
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
    expect(w.lines).toEqual([`export output must be a directory: ${file}`]);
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
    expect(await runCli(["export", "--out", out, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines[0]).toMatch(/^plan: export all to /);
    expect(w.lines.join("\n")).toContain("plan digest ");
    expect(w.lines.at(-1)).toMatch(/^exported \d+ files to /);
  });

  // The same policy one layer down: `install` caught every error it met and dressed it as one
  // sentence plus exit 5. Only the six named classes are the hub's to phrase; a store path that is a
  // file is none of them, so the defect reaches the caller instead of reading like a refusal.
  it("lets an unnamed error inside install escape instead of dressing it as a refusal", async () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "store"), "not a directory\n");
    await expect(runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).rejects.toThrow();
    expect(w.lines.join("\n")).toContain("plan digest");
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
      // ...and no artifact or lock was written to home. Project auth keys are user-private (D13),
      // so only ~/.installagents/keys is created there, never ~/.agents or project state.
      expect(existsSync(join(w.home, ".agents"))).toBe(false);
      expect(existsSync(join(w.projectRoot, ".installagents", "state.json"))).toBe(true);
      const keys = readdirSync(join(w.home, ".installagents", "keys"));
      expect(keys.some((name) => /^project-[0-9a-f]{64}\.key$/.test(name))).toBe(true);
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
    // The lock stayed in the project across both writes; home holds only the user-private key.
    expect(existsSync(join(w.projectRoot, ".installagents", "lock.json"))).toBe(true);
    expect(readdirSync(join(w.home, ".installagents"))).toEqual(["keys"]);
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
    expect(lines.join("\n")).toContain(`repair ${w.name} --confirm --force --project`);
    expect(lines.join("\n")).not.toContain("foreign:");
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

  // D4: a dead writer's complete owner is never taken over; only explicit unlock clears it.
  it("refuses a writer file whose holder is gone and names manual unlock", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    // A child that has already exited: its pid is readable, and no process holds it any more.
    const gone = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(writer, String(gone.pid));
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(writer, old, old);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toMatch(/belongs to a dead writer/);
    expect(w.lines.join("\n")).toContain(`run: ${unlockCommand(join(dir, "lock.json"))}`);
    expect(existsSync(writer)).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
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
    expect(w.lines.join("\n")).toContain(`another install is running in user scope (pid ${process.pid}); try again in a moment`);
    expect(existsSync(writer)).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("refuses an unreadable writer file and leaves it untouched", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    writeFileSync(writer, "a writer that wrote no pid\n");
    const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    utimesSync(writer, old, old);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unreadable or unknown owner");
    expect(existsSync(writer)).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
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
      expect(w.lines).toEqual([`another install is running in user scope (pid ${process.pid}); try again in a moment`]);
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
    expect(w.lines.join("\n")).toContain("pruned 0 files (0 bytes)");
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

  it("prunes a user store version that only the project lock names, and keeps the project store", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const project = storeFiles(w.projectRoot);
    w.lines = [];
    // The user lock no longer names the first version; the project lock naming it does not keep it in the user store (D-354).
    expect(await runCli(["prune", "--confirm", "--scope", "user"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
    expect(storeFiles(w.home).size).toBe(4);
    expect(storeFiles(w.projectRoot)).toEqual(project);
  });

  it("prunes a user store tree that only a project state record names, and keeps the project copy", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    const digest = lockedDigest(w.home);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    // The project lock no longer names the digest; the project state record names it, but only in the project store (D-354).
    writeFileSync(join(w.projectRoot, ".installagents", "lock.json"), JSON.stringify({ version: 1, entries: [] }));
    expect(existsSync(storeFile(w.projectRoot, "trees", digest))).toBe(true);
    w.lines = [];
    expect(await runCli(["prune", "--scope", "user", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(storeFile(w.home, "trees", digest))).toBe(false);
    expect(existsSync(storeFile(w.projectRoot, "trees", digest))).toBe(true);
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
    // recordIntent is the legacy unsigned-state writer; strip the stale MAC the install wrote so the
    // fixture is a valid private legacy user state rather than a tampered signed document (D7).
    const intentPath = join(w.home, ".installagents", "state.json");
    const intent = JSON.parse(readFileSync(intentPath, "utf8")) as Record<string, unknown>;
    delete intent.auth;
    writeFileSync(intentPath, `${JSON.stringify(intent, null, 2)}\n`);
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

  // Prune is its own verb: its preview names every path with its size, and --confirm asks the OS once
  // for the scope holding doomed files, never for a scope whose store is still wholly named.
  it("is its own verb, prunes only the scope with doomed files, and asks the OS once", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const superseded = lockedDigest(w.home);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    // The project root holds one live install and no superseded copy: its store exists and every byte
    // in it is still named, which is the shape a root an earlier prune visited keeps.
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const project = storeFiles(w.projectRoot);
    const before = storeFiles(w.home);
    const owed = [storeFile(w.home, "trees", superseded), storeFile(w.home, "meta", `${superseded}.json`)];
    const sized = owed.map((path) => `${path} (${statSync(path).size} bytes)`);
    const requests: OsApprovalRequest[] = [];
    const approved = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], approved)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    expect(request.verb).toBe("prune");
    expect(request.scope).toBe("all");
    expect(request.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(request.summary).toMatch(/^prune all \(\d+ files, \d+ bytes\)$/);
    const detail = request.detail ?? [];
    expect(detail).toContain("scope: all");
    expect(detail.some((line) => /^files: \d+ \(\d+ bytes\)$/.test(line))).toBe(true);
    for (const line of sized) expect(detail).toContain(line);
    const out = w.lines.join("\n");
    expect(out).toMatch(/^  plan digest [0-9a-f]{64}$/m);
    expect(request.digest).toBe(/^  plan digest ([0-9a-f]{64})$/m.exec(out)?.[1]);
    expect(out).toMatch(/^pruned 3 files \(\d+ bytes\)$/m);
    for (const line of sized) expect(out).toContain(line);
    for (const path of owed) expect(existsSync(path)).toBe(false);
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
  it("names the launch in the dialog and the terminal, and no env value (D-205)", async () => {
    const w = mcpWorld();
    const requests: OsApprovalRequest[] = [];
    const approved = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["install", w.artifact, "--target", "codex", "--confirm"], approved)).toBe(EXIT.clean);
    expect(requests.at(-1)?.launch?.[0]?.command).toBe("node");
    expect(w.lines).toContain(`  scope user will run: "node" "server.js"`);
    expect(w.lines).toContain(`  scope user with env: "LOG"`);
    expect(JSON.stringify(requests)).not.toContain("debug");
  });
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
  it("records the true kind and retains the signed empty state for a config entry", async () => {
    const w = mcpWorld();
    await runCli(["install", w.artifact, "--target", "codex", "--confirm"], deps(w));
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8"));
    expect(lock.entries[0].kind).toBe("mcp_server");
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as { version: number; records: unknown[]; pending?: unknown; auth?: { alg?: string; scope?: string } };
    expect(state.version).toBe(1);
    expect(state.records).toEqual([]);
    expect(state.pending).toBeUndefined();
    expect(state.auth).toMatchObject({ alg: "hmac-sha256", scope: "user" });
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
  it("asks the OS over the config files and writes only on approval", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "cursor"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(join(w.home, ".cursor", "mcp.json"));
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
    let asked = 0;
    w.lines = [];
    expect(await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], { ...deps(w), approveOs: async () => { asked++; return { approved: false as const, reason: "cancelled" as const }; } })).toBe(EXIT.needsHuman);
    expect(asked).toBe(1);
    expect(w.lines.join("\n")).toContain("OS approval was cancelled; no new changes were applied");
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], { ...deps(w), approveOs: async () => { asked++; return { approved: true as const }; } })).toBe(EXIT.clean);
    expect(asked).toBe(2);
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

describe("OS approval", () => {
  const grantPath = (w: World, scope: "user" | "project" = "user"): string =>
    scope === "user"
      ? join(w.home, ".installagents", "grant.json")
      : join(w.home, ".installagents", "projects", `${createHash("sha256").update(canonical(w.projectRoot)).digest("hex").slice(0, 12)}.json`);
  const writeGrantFile = (w: World, over: Record<string, unknown> = {}, scope: "user" | "project" = "user"): string => {
    const path = grantPath(w, scope);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["install", "update", "remove", "repair", "prune"],
      expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z", projectRoot: scope === "project" ? canonical(w.projectRoot) : null, ...over,
    }, null, 2)}\n`);
    chmodSync(path, 0o600);
    return path;
  };
  const readLock = (root: string) => JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string }[] };
  const sentence: Record<string, string> = {
    cancelled: "OS approval was cancelled; no new changes were applied",
    timeout: "OS approval timed out; no new changes were applied",
    unavailable: "OS approval is unavailable; no new changes were applied",
    error: "OS approval failed; no new changes were applied",
  };

  it("no longer offers the authorize command and writes no grant", async () => {
    const w = world();
    for (const argv of [["authorize", "--source", w.skill, "--targets", "codex"], ["authorize", "--revoke"], ["nonsense"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      const out = w.lines.join("\n");
      expect(out).toMatch(/^usage: /);
      expect(out).not.toContain("authorize");
    }
    expect(existsSync(join(w.home, ".installagents", "grant.json"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "projects"))).toBe(false);
  });

  it("leaves legacy user and project grant files inert and intact", async () => {
    const w = world();
    const userGrant = writeGrantFile(w);
    const projectGrant = writeGrantFile(w, {}, "project");
    const userBefore = readFileSync(userGrant);
    const projectBefore = readFileSync(projectGrant);
    let asked = 0;
    const denied = { ...deps(w), approveOs: async () => { asked++; return { approved: false as const, reason: "cancelled" as const }; } };
    expect(await runCli(["install", w.skill, "--target", "codex"], denied)).toBe(EXIT.needsHuman);
    expect(asked).toBe(0);
    const out = w.lines.join("\n");
    expect(out).toContain(`would install ${w.name} into ${join(w.home, ".agents", "skills", w.name)}`);
    expect(out).toContain("--confirm");
    for (const file of ["lock.json", "state.json", "store"]) expect(existsSync(join(w.home, ".installagents", file))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(readFileSync(userGrant)).toEqual(userBefore);
    expect(readFileSync(projectGrant)).toEqual(projectBefore);
    expect(statSync(userGrant).mode & 0o777).toBe(0o600);
    expect(statSync(projectGrant).mode & 0o777).toBe(0o600);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], denied)).toBe(EXIT.needsHuman);
    expect(asked).toBe(1);
    expect(w.lines.join("\n")).toContain(sentence.cancelled);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name))).toBe(false);
    expect(readFileSync(userGrant)).toEqual(userBefore);
    expect(readFileSync(projectGrant)).toEqual(projectBefore);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    expect(Object.keys(JSON.parse(w.lines.join("\n")) as Record<string, unknown>)).toEqual(["rows"]);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain("grant");
    expect(readFileSync(userGrant)).toEqual(userBefore);
    expect(readFileSync(projectGrant)).toEqual(projectBefore);
  });

  it("fails closed with exit 5 and zero writes for every OS denial reason and a thrown approver", async () => {
    const outcomes: { name: string; approveOs: () => Promise<OsApprovalDecision>; line: string }[] = [
      { name: "cancelled", approveOs: async () => ({ approved: false, reason: "cancelled" }), line: sentence.cancelled! },
      { name: "timeout", approveOs: async () => ({ approved: false, reason: "timeout", detail: "the dialog timed out" }), line: sentence.timeout! },
      { name: "unavailable", approveOs: async () => ({ approved: false, reason: "unavailable", detail: "no native approval dialog is available on freebsd" }), line: sentence.unavailable! },
      { name: "error", approveOs: async () => ({ approved: false, reason: "error", detail: "osascript exited with code 2" }), line: `${sentence.error!}: osascript exited with code 2` },
      { name: "thrown", approveOs: async () => { throw new Error("osascript could not start"); }, line: sentence.error! },
    ];
    for (const outcome of outcomes) {
      const w = world();
      let asked = 0;
      const code = await runCli(["install", w.skill, "--target", "codex", "--confirm"], { ...deps(w), approveOs: async () => { asked++; return outcome.approveOs(); } });
      expect(code, outcome.name).toBe(EXIT.needsHuman);
      const out = w.lines.join("\n");
      expect(out, outcome.name).toContain(`plan: install skill ${w.name} in user`);
      // Only a dialog that never opened is followed by the way to approve without one.
      expect(w.lines.at(outcome.name === "unavailable" ? -2 : -1), outcome.name).toBe(outcome.line);
      expect(asked, outcome.name).toBe(1);
      expect(existsSync(join(w.home, ".installagents")), outcome.name).toBe(false);
      expect(existsSync(join(w.home, ".agents")), outcome.name).toBe(false);
      expect(existsSync(join(w.projectRoot, ".installagents")), outcome.name).toBe(false);
    }
  });

  it("asks once with the full plan digest and writes only after approval", async () => {
    const w = world();
    const requests: OsApprovalRequest[] = [];
    const capture = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], capture)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const out = w.lines.join("\n");
    const digest = /^  plan digest ([0-9a-f]{64})$/m.exec(out)?.[1];
    expect(digest, out).toBeDefined();
    expect(request.verb).toBe("install");
    expect(request.name).toBe(w.name);
    expect(request.scope).toBe("user");
    expect(request.digest).toBe(digest);
    expect(request.summary).toContain(`install skill ${w.name} in user`);
    const detail = request.detail ?? [];
    expect(detail).toContain("targets: codex");
    expect(detail).toContain(`destinations: ${join(w.home, ".agents", "skills", w.name)}`);
    expect(detail).toContain(`source: ${canonical(w.skill)}`);
    expect(detail).toContain("force: false");
    expect(detail.some((line) => /^replacement: .+ \(adapter codex, skill, before unhashed, after [0-9a-f]{64}\)$/.test(line))).toBe(true);
    expect(out).not.toContain("type yes");
    expect(out).not.toContain("requires a terminal");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(existsSync(join(w.home, ".installagents", "grant.json"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "projects"))).toBe(false);
  });

  it("has no environment-variable self-approval and fails closed when no OS dialog is available", async () => {
    const w = world();
    const original = Object.getOwnPropertyDescriptor(process, "platform")!;
    const names = ["INSTALLAGENTS_APPROVE", "INSTALLAGENTS_OS_APPROVAL", "INSTALLAGENTS_YES", "INSTALLAGENTS_CONFIRM", "CI"];
    const saved = new Map(names.map((name) => [name, process.env[name]]));
    try {
      Object.defineProperty(process, "platform", { value: "freebsd", configurable: true, enumerable: true });
      for (const name of names) process.env[name] = "1";
      const code = await runCli(["install", w.skill, "--target", "codex", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (line: string) => w.lines.push(line) });
      expect(code).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain(`plan: install skill ${w.name} in user`);
      expect(w.lines.at(-2)).toBe(sentence.unavailable);
    } finally {
      Object.defineProperty(process, "platform", original);
      for (const [name, value] of saved) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
    }
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("asks for an update with from and to digests and writes on approval", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const from = readLock(w.home).entries[0]!.digest;
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const requests: OsApprovalRequest[] = [];
    w.lines = [];
    const capture = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["update", w.name, "--confirm"], capture)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    const out = w.lines.join("\n");
    const to = /^  to: ([0-9a-f]{64})$/m.exec(out)?.[1];
    expect(to, out).toBeDefined();
    expect(to).not.toBe(from);
    const request = requests[0]!;
    expect(request.verb).toBe("update");
    expect(request.name).toBe(w.name);
    expect(request.scope).toBe("user");
    expect(request.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(request.digest).not.toBe(to);
    expect(request.summary).toBe(`update skill ${w.name} in user`);
    expect(request.detail).toContain(`from: ${from}`);
    expect(request.detail).toContain(`to: ${to}`);
    expect(request.detail).toContain("force: false");
    expect(request.digest).toBe(/^  plan digest ([0-9a-f]{64})$/m.exec(out)?.[1]);
    expect(readLock(w.home).entries[0]!.digest).toBe(to);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# v2");
  });

  it("shows an old relative recorded source in the approval dialog as recorded", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    writeFileSync(lockFile, readFileSync(lockFile, "utf8").replace(JSON.stringify(w.skill), JSON.stringify("recorded/demo")));
    const requests: OsApprovalRequest[] = [];
    w.lines = [];
    const capture = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["remove", w.name, "--confirm"], capture)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.detail).toContain("source: recorded/demo");
    expect(requests[0]!.detail).not.toContain(`source: ${canonical("recorded/demo")}`);
  });

  it("asks the OS for export with the preview digest and outDir, denies without writing, writes on approval", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const out = join(w.home, "export-out");
    let deniedAsked = 0;
    w.lines = [];
    const denied = { ...deps(w), approveOs: async () => { deniedAsked++; return { approved: false as const, reason: "cancelled" as const }; } };
    expect(await runCli(["export", "--out", out, "--confirm"], denied)).toBe(EXIT.needsHuman);
    expect(deniedAsked).toBe(1);
    expect(w.lines.join("\n")).toContain("plan: export");
    expect(w.lines.at(-1)).toBe(sentence.cancelled);
    expect(existsSync(out)).toBe(false);
    const requests: OsApprovalRequest[] = [];
    w.lines = [];
    const capture = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["export", "--out", out, "--confirm"], capture)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    const request = requests[0]!;
    const printed = w.lines.join("\n");
    const digest = /^  plan digest ([0-9a-f]{64})$/m.exec(printed)?.[1];
    expect(digest, printed).toBeDefined();
    expect(request.verb).toBe("export");
    expect(request.digest).toBe(digest);
    expect(request.summary).toContain("export");
    expect(request.summary).toContain(canonical(out));
    expect(request.detail).toContain(`outDir: ${canonical(out)}`);
    expect(request.detail).toContain("scope: all");
    expect(existsSync(join(out, "index.html"))).toBe(true);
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
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const path = join(w.home, ".installagents", "state.json");
    chmodSync(path, 0o644);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.missing);
    expect(w.lines.join("\n")).toContain("0644");
    expect(w.lines.join("\n")).toContain(`chmod 600 ${path}`);
    expect(statSync(path).mode & 0o777).toBe(0o644);
  });

  it("ignores even a damaged legacy grant for list and doctor and never deletes it", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const path = join(w.home, ".installagents", "grant.json");
    writeFileSync(path, "{ not json");
    w.lines = [];
    expect(await runCli(["list"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(w.name);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const parsed = JSON.parse(w.lines.join("\n")) as { rows: unknown[] };
    expect(Object.keys(parsed)).toEqual(["rows"]);
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain("grant");
    expect(readFileSync(path, "utf8")).toBe("{ not json");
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
    ["state outside the enum", `{"version":1,"records":[{"target":"/x","digest":"${"a".repeat(64)}","state":"done","at":"2026-01-01T00:00:00Z"}]}`, /records\[0\]\.state/],
    ["at is not an instant", `{"version":1,"records":[{"target":"/x","digest":"${"a".repeat(64)}","state":"committed","at":"2026"}]}`, /records\[0\]\.at must be an ISO 8601 instant/],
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
    expect(w.lines.join("\n")).toContain("export output is not an installagents export this hub can verify; move it aside or choose another --out");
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
    expect(await runCli(["export", "--out", out, "--confirm"], deps(w))).toBe(EXIT.clean);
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

  it("keeps the committed pending transaction when the lock cannot be written, and recovers it on the next write", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const v1 = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const blocker = `${join(w.home, ".installagents", "lock.json")}.${process.pid}.tmp`;
    mkdirSync(blocker);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    // D7: the commit point is before the lock write. Post-commit failures never roll back bytes;
    // the signed pending record stays and the next writing command finishes publishing it.
    expect(readFileSync(installed(w, "SKILL.md"), "utf8")).toBe("# v2");
    const pendingState = JSON.parse(readFileSync(statePath(w), "utf8")) as { records: { target: string; digest: string }[]; pending?: { committedAt?: string; lockAfter: { entries: { digest: string }[] } } };
    expect(pendingState.pending?.committedAt).toBeDefined();
    expect(pendingState.records.find((r) => r.target.endsWith(w.name))?.digest).toBe(pendingState.pending!.lockAfter.entries[0]!.digest);
    expect(pendingState.pending!.lockAfter.entries[0]!.digest).not.toBe(v1.entries[0]!.digest);
    rmSync(blocker, { recursive: true, force: true });
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const recovered = JSON.parse(readFileSync(statePath(w), "utf8")) as { pending?: unknown };
    expect(recovered.pending).toBeUndefined();
    expect(JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).entries[0].digest).toBe(pendingState.pending!.lockAfter.entries[0]!.digest);
  });

  it("doctor names a stale record whose path is gone, and remove cleans exactly it", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", w.name);
    const stale = join(w.home, ".claude", "skills", w.name);
    const state = JSON.parse(readFileSync(statePath(w), "utf8")) as { auth?: unknown; records: { target: string; digest: string; state: string; at: string }[] };
    const record = state.records.find((r) => r.target === dest);
    state.records.push({ ...record!, target: stale });
    delete state.auth; // legacy unsigned user-state fixture; signed state cannot be edited by hand
    writeFileSync(statePath(w), JSON.stringify(state));
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("stale: " + stale);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(dest)).toBe(false);
    const cleaned = JSON.parse(readFileSync(statePath(w), "utf8")) as { records: unknown[] };
    expect(cleaned.records).toEqual([]);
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
    expect(await runCli(["export", "--out=" + out, "--confirm"], deps(w))).toBe(EXIT.clean);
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
    // An existing, readable journal from today whose bytes refuse the append: openJournal reads it
    // first (D10), then the refusal's append itself is the write that fails with exit 5.
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    const file = join(w.home, ".installagents", "journal.jsonl");
    writeFileSync(file, `${JSON.stringify({ v: 1, at: new Date().toISOString(), verb: "install", name: "seed", scope: "user", by: "cli", result: "ok", targets: [] })}\n`);
    chmodSync(file, 0o444);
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

describe("Stage 4 CLI surface contract", () => {
  const readLock = (root: string) => JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string; targets: string[]; ref?: string }[] };
  const readStateFile = (root: string) => JSON.parse(readFileSync(join(root, ".installagents", "state.json"), "utf8")) as { state?: unknown; records: unknown[]; serverClaims?: { kind: string; name: string; artifactDigest: string; adapterId: string; siteFile: string; state: string }[]; pending?: { lockAfter?: { entries: { digest: string }[] } }; auth?: { alg?: string; scope?: string } };
  const makeServer = (name = "srv", digest = "a".repeat(64), args = ["-e", "1"]) => {
    const base = mkdtempSync(join(tmpdir(), "srv-"));
    const dir = join(base, name);
    mkdirSync(dir);
    writeServer(dir, name, digest, args);
    return { dir, name };
  };
  const writeServer = (dir: string, name: string, digest: string, args: string[]) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    kind: "mcp_server", name, source: { kind: "local", ref: dir }, digest, targets: ["codex", "claude-code"],
    provenance: { source: dir }, server: { command: "node", args },
  }));
  const sharedWorld = (): World => {
    const root = mkdtempSync(join(tmpdir(), "shared-"));
    const skill = join(root, "skill");
    mkdirSync(skill);
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    return { home: root, projectRoot: root, skill, name: "skill", lines: [] };
  };
  it("previews a fresh install with every plan field, asks the OS once, and creates state only on approval", async () => {
    const w = world();
    for (const reason of ["cancelled", "timeout"] as const) {
      let asked = 0;
      const denied = { ...deps(w), approveOs: async () => { asked++; return { approved: false as const, reason }; } };
      expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], denied)).toBe(EXIT.needsHuman);
      expect(asked).toBe(1);
      const preview = w.lines.join("\n");
      expect(preview).toContain(`plan: install skill ${w.name} in user`);
      expect(preview).toContain("  targets: codex");
      expect(preview).toContain(`  destinations: ${join(w.home, ".agents", "skills", w.name)}`);
      expect(preview).toContain(`  source: ${canonical(w.skill)}`);
      expect(preview).toMatch(/^  digest: [0-9a-f]{64}$/m);
      expect(preview).toContain("  force: false");
      expect(preview).toMatch(/^  replacement: .+ \(adapter codex, skill, before unhashed, after [0-9a-f]{64}\)$/m);
      expect(preview).toMatch(/^  plan digest [0-9a-f]{64}$/m);
      expect(w.lines.at(-1)).toBe(reason === "cancelled" ? "OS approval was cancelled; no new changes were applied" : "OS approval timed out; no new changes were applied");
      expect(preview).not.toContain("requires a terminal");
      expect(existsSync(join(w.home, ".installagents"))).toBe(false);
      expect(existsSync(join(w.projectRoot, ".installagents"))).toBe(false);
      expect(existsSync(join(w.home, ".agents"))).toBe(false);
      w.lines = [];
    }
    let asked = 0;
    const approved = { ...deps(w), approveOs: async () => { asked++; return { approved: true as const }; } };
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], approved)).toBe(EXIT.clean);
    expect(asked).toBe(1);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("creates no state for fresh update/remove/repair refusals, approved or declined prune, or declined export", async () => {
    const w = world();
    for (const argv of [["update", "missing", "--confirm"], ["remove", "missing", "--confirm"], ["repair", "missing", "--confirm"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(existsSync(join(w.home, ".installagents"))).toBe(false);
      expect(existsSync(join(w.projectRoot, ".installagents"))).toBe(false);
    }
    w.lines = [];
    const denied = { ...deps(w), approveOs: async () => ({ approved: false as const, reason: "cancelled" as const }) };
    expect(await runCli(["prune", "--confirm"], denied)).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("plan: prune");
    expect(w.lines.at(-1)).toBe("OS approval was cancelled; no new changes were applied");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    let asked = 0;
    const approved = { ...deps(w), approveOs: async () => { asked++; return { approved: true as const }; } };
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], approved)).toBe(EXIT.clean);
    expect(asked).toBe(1);
    expect(w.lines.join("\n")).toContain("pruned 0 files (0 bytes)");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    const out = join(w.home, "..", `export-${process.pid}-${Date.now()}`);
    w.lines = [];
    expect(await runCli(["export", "--out", out, "--confirm"], denied)).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("plan: export");
    expect(w.lines.at(-1)).toBe("OS approval was cancelled; no new changes were applied");
    expect(existsSync(out)).toBe(false);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
  });

  it("refuses a fresh preview whose plan changed after OS approval without creating state or a target", async () => {
    const w = world();
    let asked = 0;
    const changed = {
      ...deps(w),
      approveOs: async () => {
        asked++;
        writeFileSync(join(w.skill, "SKILL.md"), "# changed");
        return { approved: true as const };
      },
    };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], changed)).toBe(EXIT.needsHuman);
    expect(asked).toBe(1);
    expect(w.lines.join("\n")).toContain("the plan changed since it was previewed; rerun the command to preview the current plan");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  const makePending = async (w: World): Promise<{ beforeDigest: string; afterDigest: string }> => {
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const beforeDigest = readLock(w.home).entries[0]!.digest;
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const blocker = `${join(w.home, ".installagents", "lock.json")}.${process.pid}.tmp`;
    mkdirSync(blocker);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(blocker)).toBe(true);
    rmSync(blocker, { recursive: true, force: true });
    const pending = readStateFile(w.home).pending;
    expect(pending?.lockAfter).toBeDefined();
    return { beforeDigest, afterDigest: pending!.lockAfter!.entries[0]!.digest };
  };

  it("recovers a signed pending transaction before a declined OS approval", async () => {
    const w = world();
    const { beforeDigest, afterDigest } = await makePending(w);
    expect(afterDigest).not.toBe(beforeDigest);
    w.lines = [];
    const declined = { ...deps(w), approveOs: async () => ({ approved: false as const, reason: "cancelled" as const }) };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], declined)).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("OS approval was cancelled; no new changes were applied");
    expect(w.lines.join("\n")).toContain("note: recovered previously interrupted work before this plan; the recovered state is already on disk");
    const state = readStateFile(w.home);
    expect(state.pending).toBeUndefined();
    expect(readLock(w.home).entries[0]!.digest).toBe(afterDigest);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("names the unwritable HOME before a project write and leaves the project untouched", async () => {
    const w = mcpWorld();
    chmodSync(w.home, 0o500);
    try {
      w.lines = [];
      expect(await runCli(["install", w.artifact, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
      const output = w.lines.join("\n");
      expect(output).toContain("cannot create the auth key at");
      expect(output).toContain("make the keys directory writable ($HOME must be writable); the hub refuses before mutating project state");
      expect(existsSync(join(w.projectRoot, ".installagents", "state.json"))).toBe(false);
      expect(existsSync(join(w.projectRoot, ".codex", "config.toml"))).toBe(false);
    } finally {
      chmodSync(w.home, 0o700);
    }
  });

  it("previews update with from/to digests and force, asks the OS once, declines cleanly, then updates on approval and reports unchanged", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const from = readLock(w.home).entries[0]!.digest;
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const updateEvents = (): number => readJournal(deps(w), "user").events.filter((e: { verb?: string }) => e.verb === "update").length;
    const beforeEvents = updateEvents();
    let asked = 0;
    const requests: OsApprovalRequest[] = [];
    const decline = {
      ...deps(w),
      approveOs: async (request: OsApprovalRequest) => { asked++; requests.push(request); return { approved: false as const, reason: "cancelled" as const }; },
    };
    w.lines = [];
    expect(await runCli(["update", w.name, "--confirm"], decline)).toBe(EXIT.needsHuman);
    expect(asked).toBe(1);
    const preview = w.lines.join("\n");
    expect(preview).toContain(`plan: update skill ${w.name} in user`);
    expect(preview).toContain("  targets: codex");
    expect(preview).toContain(`  destinations: ${join(w.home, ".agents", "skills", w.name)}`);
    expect(preview).toContain(`  source: ${canonical(w.skill)}`);
    expect(preview).toContain(`  from: ${from}`);
    const to = /^  to: ([0-9a-f]{64})$/m.exec(preview)?.[1];
    expect(to, preview).toBeDefined();
    expect(to).not.toBe(from);
    expect(preview).toContain(`  digest: ${to}`);
    expect(preview).toContain("  force: false");
    expect(preview).toMatch(/^  replacement: .+ \(adapter codex, skill, before [0-9a-f]{64}, after [0-9a-f]{64}\)$/m);
    expect(preview).toMatch(/^  plan digest [0-9a-f]{64}$/m);
    expect(w.lines.at(-1)).toBe("OS approval was cancelled; no new changes were applied");
    const request = requests[0]!;
    expect(request.verb).toBe("update");
    expect(request.name).toBe(w.name);
    expect(request.scope).toBe("user");
    expect(request.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(request.digest).not.toBe(to);
    expect(request.summary).toBe(`update skill ${w.name} in user`);
    expect(request.detail).toContain(`from: ${from}`);
    expect(request.detail).toContain(`to: ${to}`);
    expect(request.detail).toContain("force: false");
    expect(request.digest).toBe(/^  plan digest ([0-9a-f]{64})$/m.exec(preview)?.[1]);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readLock(w.home).entries[0]!.digest).toBe(from);
    w.lines = [];
    const forcedRequests: OsApprovalRequest[] = [];
    const forcedDecline = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { forcedRequests.push(request); return { approved: false as const, reason: "cancelled" as const }; } };
    expect(await runCli(["update", w.name, "--confirm", "--force"], forcedDecline)).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("  force: true");
    expect(forcedRequests[0]!.detail).toContain("force: true");
    expect(readLock(w.home).entries[0]!.digest).toBe(from);
    w.lines = [];
    let approvedAsked = 0;
    const approved = { ...deps(w), approveOs: async () => { approvedAsked++; return { approved: true as const }; } };
    expect(await runCli(["update", w.name, "--confirm"], approved)).toBe(EXIT.clean);
    expect(approvedAsked).toBe(1);
    expect(w.lines.join("\n")).toMatch(new RegExp(`^updated ${w.name} → codex \\([0-9a-f]{12}\\)$`, "m"));
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# v2");
    expect(readLock(w.home).entries[0]!.digest).toBe(to);
    expect(updateEvents()).toBe(beforeEvents + 1);
    expect(readJournal(deps(w), "user").events.at(-1)?.verb).toBe("update");
    w.lines = [];
    expect(await runCli(["update", w.name], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`unchanged ${w.name} (${to!.slice(0, 12)})`);
    expect(updateEvents()).toBe(beforeEvents + 1);
    w.lines = [];
    expect(await runCli(["update", w.name, "--scope", "all", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("a writing verb touches one root");
    expect(await runCli(["update", w.name, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unknown flag: --target");
  });
});

describe("Stage 4 CLI claims, shared roots and recovery", () => {
  const readLock = (root: string) => JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string; targets: string[] }[] };
  const readStateFile = (root: string) => JSON.parse(readFileSync(join(root, ".installagents", "state.json"), "utf8")) as { records: unknown[]; serverClaims?: { name: string; artifactDigest: string; adapterId: string; siteFile: string }[]; pending?: { lockAfter?: { entries: { digest: string }[] } }; auth?: { alg?: string; scope?: string } };
  const writeServer = (dir: string, name: string, digest: string, args: string[]) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    kind: "mcp_server", name, source: { kind: "local", ref: dir }, digest, targets: ["codex", "claude-code"],
    provenance: { source: dir }, server: { command: "node", args },
  }));
  const makeServer = (name = "srv", digest = "a".repeat(64), args = ["-e", "1"]) => {
    const base = mkdtempSync(join(tmpdir(), "srv-"));
    const dir = join(base, name);
    mkdirSync(dir);
    writeServer(dir, name, digest, args);
    return { dir, name };
  };
  const sharedWorld = (): World => {
    const root = mkdtempSync(join(tmpdir(), "shared-"));
    const skill = join(root, "skill");
    mkdirSync(skill);
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    return { home: root, projectRoot: root, skill, name: "skill", lines: [] };
  };
  const guidanceArgv = (lines: string[], prefix: string): string[] => {
    const line = lines.find((l) => l.startsWith(prefix));
    expect(line, lines.join("\n")).toBeDefined();
    const rest = line!.slice(prefix.length);
    const end = rest.indexOf(" to put");
    return (end >= 0 ? rest.slice(0, end) : rest).split(/\s+/);
  };

  it("installs, updates, guides repair of, rejects forged claims for, and removes a project server with signed state", async () => {
    const w = world();
    const A = "a".repeat(64);
    const B = "b".repeat(64);
    const s = makeServer("srv", A, ["-e", "1"]);
    expect(await runCli(["install", s.dir, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const projectRoot = w.projectRoot;
    let trusted = readTrustedState(deps(w), "project");
    expect(trusted.exists).toBe(true);
    expect(trusted.state.records).toEqual([]);
    expect(trusted.state.pending).toBeUndefined();
    expect(trusted.state.serverClaims).toHaveLength(1);
    const claim = trusted.state.serverClaims![0]!;
    const installedDigest = readLock(projectRoot).entries[0]!.digest;
    expect(claim).toMatchObject({ kind: "mcp_server", name: "srv", artifactDigest: installedDigest, adapterId: "codex", state: "committed" });
    const config = claim.siteFile;
    expect(config.startsWith(canonical(join(projectRoot, ".codex")))).toBe(true);
    expect(readFileSync(config, "utf8")).toContain("[mcp_servers.srv]");
    const rawState = readStateFile(projectRoot);
    expect(rawState.auth).toMatchObject({ alg: "hmac-sha256", scope: "project" });
    expect(existsSync(join(w.home, ".agents"))).toBe(false);
    expect(existsSync(join(w.home, ".codex"))).toBe(false);
    expect(readdirSync(join(w.home, ".installagents", "keys"))).toEqual([expect.stringMatching(/^project-[0-9a-f]{64}\.key$/)]);
    expect(readLock(projectRoot).entries[0]).toMatchObject({ name: "srv", digest: installedDigest, targets: ["codex"] });

    writeServer(s.dir, "srv", B, ["-e", "2"]);
    w.lines = [];
    expect(await runCli(["update", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const preview = w.lines.join("\n");
    expect(preview).toContain("plan: update mcp_server srv in project");
    expect(preview).toContain(`  source: ${canonical(s.dir)}`);
    expect(preview).toContain(`  from: ${installedDigest}`);
    const updatedDigest = readLock(projectRoot).entries[0]!.digest;
    expect(updatedDigest).not.toBe(installedDigest);
    expect(preview).toContain(`  to: ${updatedDigest}`);
    expect(readLock(projectRoot).entries[0]).toMatchObject({ digest: updatedDigest, targets: ["codex"] });
    trusted = readTrustedState(deps(w), "project");
    expect(trusted.state.serverClaims![0]!.artifactDigest).toBe(updatedDigest);
    expect(readFileSync(config, "utf8")).toContain("2");
    expect(readJournal(deps(w), "project").events.at(-1)?.verb).toBe("update");

    writeFileSync(config, "[mcp_servers.srv]\ncommand = \"wrong\"\n");
    w.lines = [];
    expect(await runCli(["repair", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("config drift:");
    const projectGuidance = guidanceArgv(w.lines, "run installagents ");
    expect(projectGuidance).toEqual(["repair", "srv", "--force", "--confirm", "--project"]);
    expect(readFileSync(config, "utf8")).toContain("wrong");
    w.lines = [];
    expect(await runCli(projectGuidance, deps(w))).toBe(EXIT.clean);
    expect(readFileSync(config, "utf8")).toContain("[mcp_servers.srv]");
    expect(readFileSync(config, "utf8")).toContain("\"node\"");

    const statePathNow = join(projectRoot, ".installagents", "state.json");
    const stateText = readFileSync(statePathNow, "utf8");
    const lockText = readFileSync(join(projectRoot, ".installagents", "lock.json"), "utf8");
    const configText = readFileSync(config, "utf8");
    trusted = readTrustedState(deps(w), "project");
    writeTrustedState(deps(w), "project", { ...trusted.state, serverClaims: [] });
    w.lines = [];
    expect(await runCli(["remove", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("has no signed site claim");
    expect(readFileSync(config, "utf8")).toBe(configText);
    expect(readFileSync(join(projectRoot, ".installagents", "lock.json"), "utf8")).toBe(lockText);
    w.lines = [];
    expect(await runCli(["repair", "srv", "--project", "--force", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("has no signed site claim");
    expect(readFileSync(config, "utf8")).toBe(configText);

    writeFileSync(statePathNow, stateText);
    w.lines = [];
    expect(await runCli(["remove", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(config)).toBe(false);   // the hub created this file, so the removal took it
    expect(readLock(projectRoot).entries).toEqual([]);
    const finalState = readStateFile(projectRoot);
    expect(finalState.records).toEqual([]);
    expect(finalState.serverClaims).toEqual([]);
    expect(finalState.pending).toBeUndefined();
    expect(finalState.auth).toMatchObject({ alg: "hmac-sha256", scope: "project" });
    expect(readdirSync(join(w.home, ".installagents", "keys"))).toEqual([expect.stringMatching(/^project-[0-9a-f]{64}\.key$/)]);
  });

  it("executes printed user and project drift commands in their reported scope only", async () => {
    const w = world();
    const s = makeServer("srv", "a".repeat(64), ["-e", "1"]);
    expect(await runCli(["install", s.dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", s.dir, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const userConfig = join(w.home, ".codex", "config.toml");
    const projectConfig = join(w.projectRoot, ".codex", "config.toml");
    writeFileSync(userConfig, "[mcp_servers.srv]\ncommand = \"user-wrong\"\n");
    writeFileSync(projectConfig, "[mcp_servers.srv]\ncommand = \"project-wrong\"\n");
    w.lines = [];
    expect(await runCli(["repair", "srv", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("config drift:");
    const userArgv = guidanceArgv(w.lines, "run installagents ");
    expect(userArgv).toEqual(["repair", "srv", "--force", "--confirm"]);
    expect(readFileSync(userConfig, "utf8")).toContain("user-wrong");
    w.lines = [];
    expect(await runCli(userArgv, deps(w))).toBe(EXIT.clean);
    expect(readFileSync(userConfig, "utf8")).toContain("\"node\"");
    expect(readFileSync(userConfig, "utf8")).not.toContain("user-wrong");
    expect(readFileSync(projectConfig, "utf8")).toContain("project-wrong");
    w.lines = [];
    expect(await runCli(["repair", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    const projectArgv = guidanceArgv(w.lines, "run installagents ");
    expect(projectArgv).toEqual(["repair", "srv", "--force", "--confirm", "--project"]);
    w.lines = [];
    expect(await runCli(projectArgv, deps(w))).toBe(EXIT.clean);
    expect(readFileSync(projectConfig, "utf8")).toContain("\"node\"");
    expect(readFileSync(projectConfig, "utf8")).not.toContain("project-wrong");
    expect(readFileSync(userConfig, "utf8")).not.toContain("project-wrong");
  });

  it("maintains signed shared-root claims across install, update repair and per-scope removal", async () => {
    const w = sharedWorld();
    const A = "a".repeat(64);
    const B = "b".repeat(64);
    const s = makeServer("srv", A, ["-e", "1"]);
    const root = w.home;
    expect(await runCli(["install", s.dir, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    let state = readStateFile(root);
    const installedDigest = readLock(root).entries[0]!.digest;
    expect(state.serverClaims).toHaveLength(1);
    expect(state.serverClaims![0]).toMatchObject({ adapterId: "claude-code", artifactDigest: installedDigest, state: "committed" });
    expect(state.auth).toMatchObject({ alg: "hmac-sha256", scope: "user" });
    const claudeConfig = state.serverClaims![0]!.siteFile;
    const claudeBefore = readFileSync(claudeConfig, "utf8");
    expect(claudeBefore).toContain("\"srv\"");

    writeServer(s.dir, "srv", B, ["-e", "2"]);
    const statePathNow = join(root, ".installagents", "state.json");
    const lockPathNow = join(root, ".installagents", "lock.json");
    const stateBefore = readFileSync(statePathNow, "utf8");
    const lockBefore = readFileSync(lockPathNow, "utf8");
    w.lines = [];
    expect(await runCli(["install", s.dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("srv is already installed for claude-code; install cannot replace its content for only codex");
    expect(readFileSync(statePathNow, "utf8")).toBe(stateBefore);
    expect(readFileSync(lockPathNow, "utf8")).toBe(lockBefore);
    expect(readFileSync(claudeConfig, "utf8")).toBe(claudeBefore);
    expect(existsSync(join(root, ".codex", "config.toml"))).toBe(false);

    writeServer(s.dir, "srv", A, ["-e", "1"]);
    w.lines = [];
    expect(await runCli(["install", s.dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const adaptersOf = () => (readStateFile(root).serverClaims ?? []).map((c) => c.adapterId).sort();
    expect(adaptersOf()).toEqual(["claude-code", "codex"]);
    expect([...readLock(root).entries[0]!.targets].sort()).toEqual(["claude-code", "codex"]);
    w.lines = [];
    expect(await runCli(["install", s.dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(adaptersOf()).toEqual(["claude-code", "codex"]);
    expect([...readLock(root).entries[0]!.targets].sort()).toEqual(["claude-code", "codex"]);

    const codexClaim = readStateFile(root).serverClaims!.find((c) => c.adapterId === "codex")!;
    writeFileSync(codexClaim.siteFile, "[mcp_servers.srv]\ncommand = \"broken\"\n");
    const claudeIntact = readFileSync(claudeConfig, "utf8");
    w.lines = [];
    expect(await runCli(["repair", "srv", "--force", "--confirm", "--project"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(codexClaim.siteFile, "utf8")).toContain("\"node\"");
    expect(readFileSync(codexClaim.siteFile, "utf8")).not.toContain("broken");
    expect(readFileSync(claudeConfig, "utf8")).toBe(claudeIntact);
    expect(adaptersOf()).toEqual(["claude-code", "codex"]);

    w.lines = [];
    expect(await runCli(["remove", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readLock(root).entries[0]!.targets).toEqual(["claude-code"]);
    expect(adaptersOf()).toEqual(["claude-code"]);
    expect(existsSync(codexClaim.siteFile)).toBe(false);   // the hub created this file, so the removal took it
    expect(readFileSync(claudeConfig, "utf8")).toContain("\"srv\"");
    w.lines = [];
    expect(await runCli(["remove", "srv", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readLock(root).entries).toEqual([]);
    state = readStateFile(root);
    expect(state.serverClaims).toEqual([]);
    expect(state.records).toEqual([]);
    expect(state.pending).toBeUndefined();
    expect(existsSync(claudeConfig)).toBe(false);   // the hub created this file, so the removal took it
  });

  it("refuses a project MCP server install at home for a split harness while the user-scope server still updates", async () => {
    const w = sharedWorld();
    const s = makeServer("srv", "a".repeat(64), ["-e", "1"]);
    const before = readdirSync(w.home).sort();
    w.lines = [];
    expect(await runCli(["install", s.dir, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("drop --project");
    expect(readdirSync(w.home).sort()).toEqual(before);
    expect(existsSync(join(w.home, ".claude.json"))).toBe(false);
    expect(existsSync(join(w.home, ".mcp.json"))).toBe(false);
    expect(await runCli(["install", s.dir, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeServer(s.dir, "srv", "b".repeat(64), ["-e", "2"]);
    w.lines = [];
    expect(await runCli(["update", "srv", "--confirm"], deps(w))).toBe(EXIT.clean);
  });

  it("removes only the requested shared-root server target and keeps every other claim, config, lock record and manifest", async () => {
    const w = sharedWorld();
    const s = makeServer("srv", "a".repeat(64), ["-e", "1"]);
    const root = w.home;
    expect(await runCli(["install", s.dir, "--target", "codex,cursor", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const codexPath = join(root, ".codex", "config.toml");
    const cursorPath = join(root, ".cursor", "mcp.json");
    const installed = readTrustedState(deps(w), "project").state;
    expect(installed.serverClaims?.map((claim) => claim.adapterId)).toEqual(["codex", "cursor"]);
    const digest = installed.serverClaims![0]!.artifactDigest;
    const metaPath = join(root, ".installagents", "store", "meta", digest + ".json");
    const cursorClaim = installed.serverClaims!.find((claim) => claim.adapterId === "cursor")!;
    const cursorBytes = readFileSync(cursorPath, "utf8");
    const statePath = join(root, ".installagents", "state.json");
    const lockPath = join(root, ".installagents", "lock.json");
    const stateRaw = readFileSync(statePath, "utf8");
    const lockRaw = readFileSync(lockPath, "utf8");
    expect(existsSync(metaPath)).toBe(true);

    w.lines = [];
    expect(await runCli(["remove", "srv", "--target", "codex", "--project"], deps(w))).toBe(EXIT.needsHuman);
    const preview = w.lines.join("\n");
    expect(preview).toContain("would remove srv from");
    expect(preview).toContain(".codex/config.toml");
    expect(preview).not.toContain(".cursor/mcp.json");
    expect(readFileSync(statePath, "utf8")).toBe(stateRaw);
    expect(readFileSync(lockPath, "utf8")).toBe(lockRaw);
    expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);

    w.lines = [];
    expect(await runCli(["remove", "srv", "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(codexPath)).toBe(false);   // the hub created this file, so the removal took it
    expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);
    const after = readTrustedState(deps(w), "project").state;
    expect(after.serverClaims).toEqual([cursorClaim]);
    expect(after.auth).toMatchObject({ alg: "hmac-sha256", scope: "user" });
    expect(after.pending).toBeUndefined();
    const lockAfter = readLock(root);
    expect(lockAfter.entries).toHaveLength(1);
    expect(lockAfter.entries[0]).toMatchObject({ name: "srv", digest, targets: ["cursor"] });
    expect(existsSync(metaPath)).toBe(true);
    expect(readJournal(deps(w), "project").events.at(-1)).toMatchObject({ verb: "remove", name: "srv", targets: ["codex"] });

    w.lines = [];
    expect(await runCli(["remove", "srv", "--target", "cursor", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(cursorPath)).toBe(false);   // the hub created this file, so the removal took it
    const cleared = readStateFile(root);
    expect(cleared.serverClaims).toEqual([]);
    expect(cleared.records).toEqual([]);
    expect(cleared.auth).toMatchObject({ alg: "hmac-sha256", scope: "user" });
    expect(cleared.pending).toBeUndefined();
    expect(readLock(root).entries).toEqual([]);
  });

  it("refuses a shared-root targeted removal when the requested target has no covered claim and changes no other site", async () => {
    const w = sharedWorld();
    const s = makeServer("srv", "b".repeat(64), ["-e", "2"]);
    const root = w.home;
    expect(await runCli(["install", s.dir, "--target", "codex,cursor", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const trusted = readTrustedState(deps(w), "project");
    const codexClaim = trusted.state.serverClaims!.find((claim) => claim.adapterId === "codex")!;
    writeTrustedState(deps(w), "project", { ...trusted.state, serverClaims: [codexClaim] });
    const codexPath = join(root, ".codex", "config.toml");
    const cursorPath = join(root, ".cursor", "mcp.json");
    const statePath = join(root, ".installagents", "state.json");
    const lockPath = join(root, ".installagents", "lock.json");
    const stateRaw = readFileSync(statePath, "utf8");
    const lockRaw = readFileSync(lockPath, "utf8");
    const codexBytes = readFileSync(codexPath, "utf8");
    const cursorBytes = readFileSync(cursorPath, "utf8");
    for (const argv of [
      ["remove", "srv", "--target", "cursor", "--project"],
      ["remove", "srv", "--target", "cursor", "--project", "--confirm"],
    ]) {
      w.lines = [];
      const code = await runCli(argv, deps(w));
      const out = w.lines.join("\n");
      expect(code, out).toBe(EXIT.needsHuman);
      expect(out).toContain("shared root claim conflict");
      expect(out).toContain("cursor");
      expect(readFileSync(statePath, "utf8")).toBe(stateRaw);
      expect(readFileSync(lockPath, "utf8")).toBe(lockRaw);
      expect(readFileSync(codexPath, "utf8")).toBe(codexBytes);
      expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);
    }
    expect(readTrustedState(deps(w), "project").state.serverClaims).toEqual([codexClaim]);
  });

  it("refuses to remove a shared-root server whose existing config file lost its named entry, even with --force", async () => {
    const w = sharedWorld();
    const s = makeServer("srv", "a".repeat(64), ["-e", "1"]);
    expect(await runCli(["install", s.dir, "--target", "claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claim = readStateFile(w.home).serverClaims![0]!;
    const stateBefore = readFileSync(join(w.home, ".installagents", "state.json"), "utf8");
    const lockBefore = readFileSync(join(w.home, ".installagents", "lock.json"), "utf8");
    writeFileSync(claim.siteFile, "{}");
    for (const argv of [["remove", "srv", "--confirm"], ["remove", "srv", "--force", "--confirm"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toMatch(/not ours: srv is not in \S*\.claude\.json/);
      expect(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")).toBe(stateBefore);
      expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(lockBefore);
      expect(readStateFile(w.home).serverClaims).toHaveLength(1);
      expect(readFileSync(claim.siteFile, "utf8")).toBe("{}");
    }
  });

  it("refuses a shared-root server whose signed claims were forged away, even with --force, leaving config and lock intact", async () => {
    const w = sharedWorld();
    const s = makeServer("srv", "a".repeat(64), ["-e", "1"]);
    expect(await runCli(["install", s.dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const claim = readStateFile(w.home).serverClaims![0]!;
    const configText = readFileSync(claim.siteFile, "utf8");
    const lockBefore = readFileSync(join(w.home, ".installagents", "lock.json"), "utf8");
    const trusted = readTrustedState(deps(w), "user");
    writeTrustedState(deps(w), "user", { ...trusted.state, serverClaims: [] });
    expect(readStateFile(w.home).serverClaims).toEqual([]);
    for (const argv of [["remove", "srv", "--force", "--confirm"], ["repair", "srv", "--force", "--confirm"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("has no signed site claim");
      expect(readFileSync(claim.siteFile, "utf8")).toBe(configText);
      expect(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")).toBe(lockBefore);
      expect(readStateFile(w.home).serverClaims).toEqual([]);
    }
  });

  const pendingShared = async (w: World): Promise<{ beforeDigest: string; afterDigest: string }> => {
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const beforeDigest = readLock(w.home).entries[0]!.digest;
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const blocker = `${join(w.home, ".installagents", "lock.json")}.${process.pid}.tmp`;
    mkdirSync(blocker);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    rmSync(blocker, { recursive: true, force: true });
    const pending = readStateFile(w.home).pending;
    expect(pending?.lockAfter).toBeDefined();
    return { beforeDigest, afterDigest: pending!.lockAfter!.entries[0]!.digest };
  };
  const pruneEvents = (w: World): number => readJournal(deps(w), "user").events.filter((e: { verb?: string }) => e.verb === "prune").length;

  it("prunes a shared home===projectRoot root once under its canonical user lock, recovering pending and appending one event", async () => {
    const w = sharedWorld();
    const { beforeDigest, afterDigest } = await pendingShared(w);
    expect(afterDigest).not.toBe(beforeDigest);
    const eventsBefore = pruneEvents(w);
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned [1-9]\d* files \(\d+ bytes\)$/m);
    expect(pruneEvents(w)).toBe(eventsBefore + 1);
    expect(readStateFile(w.home).pending).toBeUndefined();
    expect(readLock(w.home).entries[0]!.digest).toBe(afterDigest);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# v2");
    expect(existsSync(storeFile(w.home, "trees", beforeDigest))).toBe(false);
    expect(existsSync(storeFile(w.home, "meta", `${beforeDigest}.json`))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json.writer"))).toBe(false);
  });

  it("prunes an aliased project state root through --project once, without a self-deadlock or duplicate journal event", async () => {
    const w = world();
    const { beforeDigest, afterDigest } = await pendingShared(w);
    symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"), "dir");
    const eventsBefore = pruneEvents(w);
    w.lines = [];
    expect(await runCli(["prune", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^pruned [1-9]\d* files \(\d+ bytes\)$/m);
    expect(pruneEvents(w)).toBe(eventsBefore + 1);
    expect(readStateFile(w.home).pending).toBeUndefined();
    expect(readLock(w.home).entries[0]!.digest).toBe(afterDigest);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# v2");
    expect(existsSync(storeFile(w.home, "trees", beforeDigest))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "lock.json.writer"))).toBe(false);
  });

  it("requires unlock after a SIGKILL-held lock before the next write can run", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    const child = spawn(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(writer)}, String(process.pid)); process.stdout.write("locked\\n"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => {
      let seen = "";
      child.once("error", reject);
      child.stdout.on("data", (chunk: Buffer) => { seen += chunk.toString(); if (seen.includes("locked")) resolve(); });
    });
    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    expect(existsSync(writer)).toBe(true);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("belongs to a dead writer");
    expect(w.lines.join("\n")).toContain(`run: ${unlockCommand(join(dir, "lock.json"))}`);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    w.lines = [];
    expect(await runCli(["unlock"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`cleared the dead writer lock at ${writer}`);
    expect(existsSync(writer)).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("unlocks only dead writer locks, refuses a live holder intact, and wires --project to the project scope", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    w.lines = [];
    expect(await runCli(["unlock"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`no writer lock to clear at ${writer}`);
    expect(existsSync(writer)).toBe(false);
    writeFileSync(writer, String(process.pid));
    w.lines = [];
    expect(await runCli(["unlock"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("is still running; it was left intact");
    expect(readFileSync(writer, "utf8")).toBe(String(process.pid));
    const gone = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(writer, String(gone.pid));
    w.lines = [];
    expect(await runCli(["unlock"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`cleared the dead writer lock at ${writer}`);
    expect(existsSync(writer)).toBe(false);
    expect(existsSync(`${writer}.unlock`)).toBe(false);
    const projectDir = join(w.projectRoot, ".installagents");
    mkdirSync(projectDir, { recursive: true });
    const projectWriter = join(projectDir, "lock.json.writer");
    writeFileSync(projectWriter, String(gone.pid));
    w.lines = [];
    expect(await runCli(["unlock", "--project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^cleared the dead writer lock at \S+\.installagents\/lock\.json\.writer$/m);
    expect(w.lines.join("\n").trimEnd().endsWith(projectWriter)).toBe(true);
    expect(existsSync(projectWriter)).toBe(false);
  });
});

describe("--help and --version (D-214)", () => {
  it.each([["--help"], ["install", "--help"]])("prints usage and exits 0 for %s %s", async (...argv) => {
    const w = world();
    expect(await main(argv.filter(Boolean) as string[], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toMatch(/^usage: /);
  });
  it("prints the package version and exits 0, with no HOME too", async () => {
    const w = world();
    expect(await main(["--version"], { ...deps(w), home: "" })).toBe(EXIT.clean);
    expect(w.lines).toEqual([JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8")).version]);
  });
});

describe("mcp repair and update dialogs", () => {
  it("passes the registered launch to the repair dialog", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    const requests: OsApprovalRequest[] = [];
    const capture = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["repair", w.mcpName, "--confirm"], capture)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.launch?.[0]).toMatchObject({ command: "node", args: ["server.js"] });
  });

  it("passes the new launch to the update dialog", async () => {
    const w = mcpWorld();
    expect(await runCli(["install", w.artifact, "--target", "cursor", "--confirm"], deps(w))).toBe(EXIT.clean);
    const manifestPath = join(w.artifact, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as { server: { args: string[] } };
    manifest.server.args = ["server-v2.js"];
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const requests: OsApprovalRequest[] = [];
    const capture = { ...deps(w), approveOs: async (request: OsApprovalRequest) => { requests.push(request); return { approved: true as const }; } };
    expect(await runCli(["update", w.mcpName, "--confirm"], capture)).toBe(EXIT.clean);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.launch?.[0]).toMatchObject({ command: "node", args: ["server-v2.js"] });
  });
});

describe("a harness directory variable (D-42)", () => {
  it("refuses the CLI preview and names the variable", async () => {
    const w = world();
    const env = { CLAUDE_CONFIG_DIR: join(w.home, "elsewhere") };
    expect(await runCli(["install", w.skill, "--target", "claude-code"], { ...deps(w), env })).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("refused: CLAUDE_CONFIG_DIR is set to ");
  });
});

describe("install names the artifact from the resolved path (D-247)", () => {
  it.each(["/.", "/", "/scripts/.."])("install <dir>%s", async (tail) => {
    const w = world();
    expect(await runCli(["install", w.skill + tail, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });
});

describe("prune --scope all (D-248)", () => {
  it("is prune with no scope, in the preview and with --confirm", async () => {
    const w = world();
    for (const body of ["# demo", "# demo v2"]) {
      writeFileSync(join(w.skill, "SKILL.md"), body);
      expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
      expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    }
    w.lines = [];
    const code = await runCli(["prune"], deps(w));
    const preview = w.lines;
    w.lines = [];
    expect(await runCli(["prune", "--scope", "all"], deps(w))).toBe(code);
    expect(w.lines).toEqual(preview);
    w.lines = [];
    expect(await runCli(["prune", "--scope", "all", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain("would delete");
  });
});

describe("verify with an untrusted project state (D-249)", () => {
  it("never says ok, names the state file it skipped, and leaves a user-only verify alone", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const file = join(w.projectRoot, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(file, "utf8")) as { auth: { mac: string } };
    writeFileSync(file, JSON.stringify({ ...state, auth: { ...state.auth, mac: "0".repeat(64) } }));
    for (const argv of [["verify"], ["verify", "--project"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("not verified: the project state at ");
      expect(w.lines.join("\n")).toContain("state.json");
      expect(w.lines.join("\n")).not.toContain("ok:");
    }
    w.lines = [];
    expect(await runCli(["verify", "--scope", "user"], deps(w))).toBe(EXIT.clean);
  });

  // The key errors name the key, not the state file, so verify names it.
  it("names the state file when the project key is gone (D-249)", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const keys = join(w.home, ".installagents", "keys");
    for (const name of readdirSync(keys)) if (name.startsWith("project-")) rmSync(join(keys, name));
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("not verified: the project state at ");
    expect(w.lines.join("\n")).toContain("state.json was skipped: the auth key at ");
    expect(w.lines.join("\n")).not.toContain("ok:");
  });

  it("never says ok when the project lock lists entries but state.json is gone", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    rmSync(join(w.projectRoot, ".installagents", "state.json"));
    for (const argv of [["verify"], ["verify", "--project"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain("not verified: ");
      expect(w.lines.join("\n")).toContain("no project state at ");
      expect(w.lines.join("\n")).not.toContain("ok:");
    }
    w.lines = [];
    expect(await runCli(["verify", "--scope", "user"], deps(w))).toBe(EXIT.clean);
  });

  it("verify --project exits 5 naming a project lock entry no record covers", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const file = join(w.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: Record<string, unknown>[] };
    lock.entries.push({ name: "mate", kind: "skill", source: "local", ref: "/x", digest: (lock.entries[0] as { digest: string }).digest, licenseSource: "unknown", targets: ["codex"], renderVersion: 1 });
    writeFileSync(file, JSON.stringify(lock) + "\n");
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(`not verified: mate at ${join(w.projectRoot, ".agents", "skills", "mate")} - the project lock lists it and no record on this machine covers it`);
    expect(w.lines.join("\n")).not.toContain("ok:");
  });
});

describe("recovery commands projectUncovered prints run as printed", () => {
  const lockFile = (root: string) => join(root, ".installagents", "lock.json");
  const editLock = (root: string, edit: (lock: { entries: { name: string; kind: string; digest: string; targets: string[] }[] }) => void) => {
    const file = lockFile(root);
    const lock = JSON.parse(readFileSync(file, "utf8")) as { entries: { name: string; kind: string; digest: string; targets: string[] }[] };
    edit(lock);
    writeFileSync(file, JSON.stringify(lock) + "\n");
  };
  const writeServerManifest = (dir: string, name: string, args: string[]) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    kind: "mcp_server", name, source: { kind: "local", ref: dir }, digest: "a".repeat(64),
    targets: ["claude-code", "cursor"], provenance: { source: dir }, server: { command: "node", args },
  }));
  const serverSource = (name: string, args: string[]): string => {
    const dir = join(mkdtempSync(join(tmpdir(), "recover-srv-")), name);
    mkdirSync(dir);
    writeServerManifest(dir, name, args);
    return dir;
  };
  const recovery = (lines: string[], source: string): { line: string; argv: string[] } => {
    const line = lines.find((l) => l.startsWith("not verified: ") && l.includes("installagents install "));
    expect(line, lines.join("\n")).toBeDefined();
    const at = line!.indexOf("installagents install ") + "installagents ".length;
    const rest = line!.slice(at);
    const keep = rest.indexOf(" to keep it");
    const command = (keep >= 0 ? rest.slice(0, keep) : rest).replace(/<source of [^>]+>/, source);
    return { line: line!, argv: command.split(/\s+/) };
  };
  const fixFiles = (line: string, name: string): string[] => {
    const match = new RegExp(`delete the ${name} entry from (.*?)(?: to drop it| if it is there, then run|, then run)`).exec(line);
    expect(match, line).not.toBeNull();
    return match![1]!.split(", ");
  };
  const deleteEntry = (files: string[], name: string): void => {
    for (const file of files) {
      const doc = JSON.parse(readFileSync(file, "utf8")) as { mcpServers: Record<string, unknown> };
      delete doc.mcpServers[name];
      writeFileSync(file, JSON.stringify(doc) + "\n");
    }
  };

  it("recovers a server whose lock target shrank and whose other config entry is gone", async () => {
    const w = world();
    const source = serverSource("srv", ["server.js"]);
    expect(await runCli(["install", source, "--name", "srv", "--target", "claude-code,cursor", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    editLock(w.projectRoot, (lock) => { lock.entries[0]!.digest = "b".repeat(64); lock.entries[0]!.targets = ["claude-code"]; });
    const cursorFile = join(w.projectRoot, ".cursor", "mcp.json");
    deleteEntry([cursorFile], "srv");
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.needsHuman);
    const { line, argv } = recovery(w.lines, source);
    const mcp = join(w.projectRoot, ".mcp.json");
    expect(line).toContain(`delete the srv entry from ${mcp}, then run `);
    expect(argv[argv.indexOf("--name") + 1]).toBe("srv");
    expect(argv[argv.indexOf("--target") + 1]).toBe("claude-code,cursor");
    deleteEntry(fixFiles(line, "srv"), "srv");
    w.lines = [];
    expect(await runCli(argv, deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.clean);
  });

  it("recovers a server whose lock was deleted and whose source changed", async () => {
    const w = world();
    const source = serverSource("srv", ["server.js"]);
    expect(await runCli(["install", source, "--name", "srv", "--target", "claude-code,cursor", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    rmSync(lockFile(w.projectRoot));
    writeServerManifest(source, "srv", ["server-v2.js"]);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.needsHuman);
    const { line, argv } = recovery(w.lines, source);
    const mcp = join(w.projectRoot, ".mcp.json");
    const cursorFile = join(w.projectRoot, ".cursor", "mcp.json");
    expect(fixFiles(line, "srv").sort()).toEqual([mcp, cursorFile].sort());
    expect(argv[argv.indexOf("--name") + 1]).toBe("srv");
    expect(argv[argv.indexOf("--target") + 1]).toBe("claude-code,cursor");
    deleteEntry(fixFiles(line, "srv"), "srv");
    w.lines = [];
    expect(await runCli(argv, deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.clean);
  });

  it("recovers a skill installed under another name after its lock digest changed", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--name", "other", "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    editLock(w.projectRoot, (lock) => { lock.entries[0]!.digest = "b".repeat(64); });
    const dest = join(w.projectRoot, ".agents", "skills", "other");
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.drift);
    const { line, argv } = recovery(w.lines, w.skill);
    expect(line).toContain("installagents install <source of other> --name other --target codex --project --confirm");
    expect(argv[argv.indexOf("--name") + 1]).toBe("other");
    renameSync(dest, `${dest}.aside`);
    w.lines = [];
    expect(await runCli(argv, deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.clean);
  });

  it("recovers a skill in a fresh clone with no state", async () => {
    const installed = world();
    expect(await runCli(["install", installed.skill, "--target", "codex", "--project", "--confirm"], deps(installed))).toBe(EXIT.clean);
    const projectRoot = mkdtempSync(join(tmpdir(), "clone-"));
    cpSync(join(installed.projectRoot, ".agents"), join(projectRoot, ".agents"), { recursive: true });
    mkdirSync(join(projectRoot, ".installagents"), { recursive: true });
    cpSync(lockFile(installed.projectRoot), lockFile(projectRoot));
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const lines: string[] = [];
    const cloneDeps = { home, projectRoot, out: (line: string) => lines.push(line), approveOs: async () => ({ approved: true as const }) };
    expect(await runCli(["verify", "--project"], cloneDeps)).toBe(EXIT.needsHuman);
    const { line, argv } = recovery(lines, installed.skill);
    const dest = join(projectRoot, ".agents", "skills", installed.name);
    expect(line).toContain(`installagents install <source of ${installed.name}> --name ${installed.name} --target codex --project --confirm`);
    renameSync(dest, `${dest}.aside`);
    lines.length = 0;
    expect(await runCli(argv, cloneDeps)).toBe(EXIT.clean);
    lines.length = 0;
    expect(await runCli(["verify", "--project"], cloneDeps)).toBe(EXIT.clean);
  });

  it("recovers a server in a fresh clone with no state", async () => {
    const installed = world();
    const source = serverSource("srv", ["server.js"]);
    expect(await runCli(["install", source, "--name", "srv", "--target", "claude-code", "--project", "--confirm"], deps(installed))).toBe(EXIT.clean);
    const projectRoot = mkdtempSync(join(tmpdir(), "clone-"));
    mkdirSync(join(projectRoot, ".installagents"), { recursive: true });
    cpSync(lockFile(installed.projectRoot), lockFile(projectRoot));
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const lines: string[] = [];
    const cloneDeps = { home, projectRoot, out: (line: string) => lines.push(line), approveOs: async () => ({ approved: true as const }) };
    expect(await runCli(["verify", "--project"], cloneDeps)).toBe(EXIT.needsHuman);
    const mcp = join(projectRoot, ".mcp.json");
    expect(lines.join("\n")).toContain(`delete the srv entry from ${mcp} if it is there`);
    const { argv } = recovery(lines, source);
    lines.length = 0;
    expect(await runCli(argv, cloneDeps)).toBe(EXIT.clean);
    lines.length = 0;
    expect(await runCli(["verify", "--project"], cloneDeps)).toBe(EXIT.clean);
  });

  it("verify exits 0 after update of a project skill and a project server", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const source = serverSource("srv", ["server.js"]);
    expect(await runCli(["install", source, "--name", "srv", "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    writeServerManifest(source, "srv", ["server-v2.js"]);
    expect(await runCli(["update", w.name, "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["update", "srv", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("ok:");
  });

  it("names every copy in a fresh clone with two skills roots, and moving them all as printed verifies clean", async () => {
    const installed = world();
    expect(await runCli(["install", installed.skill, "--target", "claude-code,codex", "--project", "--confirm"], deps(installed))).toBe(EXIT.clean);
    const projectRoot = mkdtempSync(join(tmpdir(), "clone-"));
    cpSync(join(installed.projectRoot, ".claude"), join(projectRoot, ".claude"), { recursive: true });
    cpSync(join(installed.projectRoot, ".agents"), join(projectRoot, ".agents"), { recursive: true });
    mkdirSync(join(projectRoot, ".installagents"), { recursive: true });
    cpSync(lockFile(installed.projectRoot), lockFile(projectRoot));
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const lines: string[] = [];
    const cloneDeps = { home, projectRoot, out: (line: string) => lines.push(line), approveOs: async () => ({ approved: true as const }) };
    expect(await runCli(["verify", "--project"], cloneDeps)).toBe(EXIT.needsHuman);
    const first = lines.find((l) => l.startsWith("not verified: ") && l.includes("installagents install "));
    expect(first, lines.join("\n")).toBeDefined();
    const move = /; move (.*?) aside if it is there, then run /.exec(first!);
    expect(move, first).not.toBeNull();
    const claudeDest = join(projectRoot, ".claude", "skills", installed.name);
    const codexDest = join(projectRoot, ".agents", "skills", installed.name);
    expect(move![1]!.split(", ").sort()).toEqual([claudeDest, codexDest].sort());
    for (const dest of move![1]!.split(", ")) renameSync(dest, `${dest}.aside`);
    const { argv } = recovery(lines, installed.skill);
    lines.length = 0;
    expect(await runCli(argv, cloneDeps)).toBe(EXIT.clean);
    lines.length = 0;
    expect(await runCli(["verify", "--project"], cloneDeps)).toBe(EXIT.clean);
  });

  it.each(["store removed", "damaged blob"] as const)("verify reports a server whose stored manifest is %s and whose config entry changed", async (how) => {
    const w = world();
    const source = serverSource("srv", ["server.js"]);
    expect(await runCli(["install", source, "--name", "srv", "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const mcp = join(w.projectRoot, ".mcp.json");
    const doc = JSON.parse(readFileSync(mcp, "utf8")) as { mcpServers: Record<string, unknown> };
    doc.mcpServers.srv = { ...(doc.mcpServers.srv as Record<string, unknown>), args: ["changed.js"] };
    writeFileSync(mcp, JSON.stringify(doc) + "\n");
    const store = join(w.projectRoot, ".installagents", "store");
    if (how === "store removed") rmSync(store, { recursive: true, force: true });
    else {
      const lock = JSON.parse(readFileSync(lockFile(w.projectRoot), "utf8")) as { entries: { digest: string }[] };
      const record = JSON.parse(readFileSync(join(store, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
      writeFileSync(join(store, "blobs", record.find((f) => f.path === "manifest.json")!.digest!), "{ broken");
    }
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w)), w.lines.join("\n")).toBe(EXIT.needsHuman);
    const { line, argv } = recovery(w.lines, source);
    expect(line).toContain(`delete the srv entry from ${mcp}, then run `);
    deleteEntry(fixFiles(line, "srv"), "srv");
    w.lines = [];
    expect(await runCli(argv, deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
  });

  // D-300: with the project store gone, removing or renaming the config entry left verify exit 0.
  it.each(["removed", "renamed"] as const)("verify names a project server whose store is gone and whose config entry is %s, and the printed command ends with verify ok (D-300)", async (how) => {
    const w = world();
    const source = serverSource("srv", ["server.js"]);
    expect(await runCli(["install", source, "--name", "srv", "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const mcp = join(w.projectRoot, ".mcp.json");
    rmSync(join(w.projectRoot, ".installagents", "store"), { recursive: true, force: true });
    const doc = JSON.parse(readFileSync(mcp, "utf8")) as { mcpServers: Record<string, unknown> };
    if (how === "removed") delete doc.mcpServers["srv"];
    else { doc.mcpServers["srv2"] = doc.mcpServers["srv"]!; delete doc.mcpServers["srv"]; }
    writeFileSync(mcp, JSON.stringify(doc) + "\n");
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w)), w.lines.join("\n")).toBe(EXIT.needsHuman);
    const { line, argv } = recovery(w.lines, source);
    expect(line).toContain(`not verified: srv at ${mcp} - the stored manifest cannot be read and the config entry is missing; delete the srv entry from ${join(w.projectRoot, ".installagents", "lock.json")} to drop it, or delete the srv entry from ${mcp} if it is there, then run installagents install <source of srv> --name srv --target claude-code --project --confirm`);
    // The keep branch of the line; the drop branch edits lock.json and needs no command.
    deleteEntry(fixFiles(line.slice(line.indexOf(", or delete ")), "srv"), "srv");
    w.lines = [];
    expect(await runCli(argv, deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--project"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("ok:");
  });
});

describe("verify with a damaged user key", () => {
  const damage: Record<string, (keyPath: string) => void> = {
    truncated: (keyPath) => truncateSync(keyPath, 16),
    replaced: (keyPath) => writeFileSync(keyPath, randomBytes(32)),
    removed: (keyPath) => rmSync(keyPath),
  };
  it.each(Object.keys(damage))("verify exits 5 and names the user state when the user key is %s", async (how) => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    damage[how]!(join(w.home, ".installagents", "keys", "user.key"));
    const stateFile = join(w.home, ".installagents", "state.json");
    for (const argv of [["verify"], ["verify", "--scope", "user"]]) {
      w.lines = [];
      expect(await runCli(argv, deps(w)), argv.join(" ")).toBe(EXIT.needsHuman);
      const out = w.lines.join("\n");
      expect(out, argv.join(" ")).toContain(`not verified: the user state at ${stateFile} cannot be authenticated; run installagents doctor`);
      expect(out, argv.join(" ")).not.toContain("ok:");
    }
  });
});

describe("a project state link is never followed (CLI)", () => {
  const REFUSAL = "is a link and the hub does not follow a project's state link; remove it, or link .installagents to ~/.installagents";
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
  const snapshot = (dir: string) => {
    const stats = lstatSync(dir);
    const files = readdirSync(dir).sort().map((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      return { name, mode: info.mode & 0o7777, kind: info.isDirectory() ? "dir" : "file", bytes: info.isFile() ? readFileSync(path).toString("base64") : "" };
    });
    return { mode: stats.mode & 0o7777, files };
  };
  const writeVerbs = (w: World, name: string) => [
    ["install", w.skill, "--target", "codex", "--project", "--confirm"],
    ["update", name, "--project", "--confirm"],
    ["remove", name, "--project", "--confirm"],
    ["repair", name, "--project", "--confirm"],
    ["prune", "--project", "--confirm"],
    ["unlock", "--project"],
  ];

  it("refuses every project write verb when .installagents links to a victim, leaving its bytes and mode alone", async () => {
    const w = world();
    const victim = victimOf();
    symlinkSync(victim, join(w.projectRoot, ".installagents"));
    const before = snapshot(victim);
    for (const argv of writeVerbs(w, "demo")) {
      w.lines = [];
      expect(await runCli(argv, deps(w)), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n"), argv.join(" ")).toContain(REFUSAL);
    }
    expect(snapshot(victim)).toEqual(before);
    expect(lstatSync(join(w.projectRoot, ".installagents")).isSymbolicLink()).toBe(true);
  });

  it.each(["lock.json", "state.json", "journal.jsonl", "store"])("refuses every project write verb when %s is linked individually", async (name) => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const victim = victimOf();
    const pstate = join(w.projectRoot, ".installagents");
    rmSync(join(pstate, name), { recursive: true, force: true });
    symlinkSync(join(victim, name), join(pstate, name));
    const before = snapshot(victim);
    for (const argv of writeVerbs(w, w.name)) {
      w.lines = [];
      expect(await runCli(argv, deps(w)), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n"), argv.join(" ")).toContain(REFUSAL);
    }
    expect(snapshot(victim)).toEqual(before);
  });

  it.each(["store/blobs", "store/trees", "store/meta"])("refuses prune and install when %s is linked to a victim with files", async (name) => {
    const w = world();
    const victim = mkdtempSync(join(tmpdir(), "victim-"));
    const file = name === "store/meta" ? "a".repeat(64) + ".json" : "a".repeat(64);
    writeFileSync(join(victim, file), "victim");
    chmodSync(victim, 0o755);
    const before = snapshot(victim);
    const pstate = join(w.projectRoot, ".installagents");
    mkdirSync(join(pstate, "store"), { recursive: true });
    symlinkSync(victim, join(pstate, name));
    for (const argv of [
      ["prune", "--scope", "project", "--confirm"],
      ["prune", "--confirm"],
      ["install", w.skill, "--target", "codex", "--project", "--confirm"],
    ]) {
      w.lines = [];
      expect(await runCli(argv, deps(w)), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n"), argv.join(" ")).toContain(REFUSAL);
    }
    expect(snapshot(victim)).toEqual(before);
  });

  it("names the skipped project state in an export preview when .installagents is linked", async () => {
    const w = world();
    const victim = victimOf();
    symlinkSync(victim, join(w.projectRoot, ".installagents"));
    const out = join(mkdtempSync(join(tmpdir(), "out-")), "site");
    w.lines = [];
    expect(await runCli(["export", "--out", out, "--scope", "all"], deps(w))).toBe(EXIT.needsHuman);
    const text = w.lines.join("\n");
    expect(text).toContain(`Project state skipped: ${join(canonicalPath(w.projectRoot), ".installagents")} is a link.`);
    expect(text).not.toContain("planted-entry");
  });

  it("list, verify and doctor print skipped and not the planted entry", async () => {
    const w = world();
    const victim = victimOf("planted-entry");
    symlinkSync(victim, join(w.projectRoot, ".installagents"));
    for (const argv of [["list"], ["verify"], ["doctor"]]) {
      w.lines = [];
      await runCli(argv, deps(w));
      const out = w.lines.join("\n");
      expect(out, argv.join(" ")).toContain("skipped");
      expect(out, argv.join(" ")).not.toContain("planted-entry");
    }
  });

  it("runs user-scope verbs from a project whose .installagents links to a victim", async () => {
    const w = world();
    const victim = victimOf();
    symlinkSync(victim, join(w.projectRoot, ".installagents"));
    const before = snapshot(victim);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["verify", "--scope", "user"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["remove", w.name, "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["prune", "--scope", "user", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    expect(snapshot(victim)).toEqual(before);
  });

  it("refuses install at --project through a dangling link to ~/.installagents", async () => {
    const w = world();
    symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"));
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("is a link to ~/.installagents");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".agents", "skills", w.name, "SKILL.md"))).toBe(false);
  });
});

describe("install refuses a manifest whose source.kind is not local", () => {
  it("refuses install <dir> --target codex --confirm and writes nothing", async () => {
    const w = world();
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({
      kind: "skill", name: w.name, source: { kind: "git", ref: "https://example.invalid/r" },
    }));
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("manifest.json source.kind git is not supported; only local");
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });
});

describe("a project whose .installagents links to ~/.installagents takes no project writes", () => {
  const REFUSAL = "refused: this project's .installagents is a link to ~/.installagents, so it keeps no project install of its own; drop --project (MCP: project: true), or remove the link and retry";
  const linkProject = (w: World) => symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"));
  const serverSource = (command = "node") => {
    const dir = mkdtempSync(join(tmpdir(), "srv-"));
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: dir },
      digest: "a".repeat(64), targets: ["codex"], provenance: { source: dir },
      server: { command, args: ["server.js"] },
    }));
    return dir;
  };
  const bytes = (path: string) => readFileSync(path, "utf8");
  const projectDirs = (w: World) => [".agents", ".claude", ".codex", ".cursor"].map((d) => join(w.projectRoot, d)).filter((p) => existsSync(p));

  it("refuses --project install, update, repair and remove of a skill and leaves user state and directories unchanged", async () => {
    const w = world();
    linkProject(w);
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const stateFile = join(w.home, ".installagents", "state.json");
    const lock = bytes(lockFile);
    const state = bytes(stateFile);
    const skillFile = join(w.home, ".agents", "skills", w.name, "SKILL.md");
    const skill = bytes(skillFile);
    expect(projectDirs(w)).toEqual([]);
    for (const argv of [
      ["install", w.skill, "--target", "codex", "--project", "--confirm"],
      ["update", w.name, "--project", "--confirm"],
      ["repair", w.name, "--project", "--confirm"],
      ["remove", w.name, "--project", "--confirm"],
    ]) {
      w.lines = [];
      expect(await runCli(argv, deps(w)), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n"), argv.join(" ")).toContain(REFUSAL);
    }
    expect(bytes(lockFile)).toBe(lock);
    expect(bytes(stateFile)).toBe(state);
    expect(bytes(skillFile)).toBe(skill);
    expect(existsSync(join(w.home, ".claude", "skills", w.name, "SKILL.md"))).toBe(true);
    expect(projectDirs(w)).toEqual([]);
  });

  it("refuses --project install, update, repair and remove of a server and leaves config, lock and state unchanged", async () => {
    const w = world();
    linkProject(w);
    const dir = serverSource();
    const name = dir.split("/").filter(Boolean).pop()!;
    expect(await runCli(["install", dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const stateFile = join(w.home, ".installagents", "state.json");
    const configFile = join(w.home, ".codex", "config.toml");
    const lock = bytes(lockFile);
    const state = bytes(stateFile);
    const config = bytes(configFile);
    for (const argv of [
      ["install", dir, "--target", "codex", "--project", "--confirm"],
      ["update", name, "--project", "--confirm"],
      ["repair", name, "--project", "--confirm"],
      ["remove", name, "--project", "--confirm"],
    ]) {
      w.lines = [];
      expect(await runCli(argv, deps(w)), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n"), argv.join(" ")).toContain(REFUSAL);
    }
    expect(bytes(configFile)).toBe(config);
    expect(bytes(lockFile)).toBe(lock);
    expect(bytes(stateFile)).toBe(state);
    expect(projectDirs(w)).toEqual([]);
  });

  it("refuses install --project through a dangling link and does not create ~/.installagents", async () => {
    const w = world();
    linkProject(w);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain(REFUSAL);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(projectDirs(w)).toEqual([]);
  });

  it("verify and doctor from the linked project after a user install exit 0 and never print --project", async () => {
    const w = world();
    // A home reached through a link (macOS /var) reads as stale records on a shared root (D-295).
    w.home = realpathSync(w.home);
    linkProject(w);
    const bin = join(w.home, "run-server.sh");
    writeFileSync(bin, "#!/bin/sh\n");
    chmodSync(bin, 0o755);
    const dir = serverSource(bin);
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", dir, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    for (const argv of [["verify"], ["verify", "--project"], ["doctor"], ["doctor", "--project"]]) {
      w.lines = [];
      const code = await runCli(argv, deps(w));
      // doctor --project reports the user records as outside the project roots, as before D-82 (D-296).
      if (argv.join(" ") !== "doctor --project") expect(code, `${argv.join(" ")}: ${w.lines.join("\n")}`).toBe(EXIT.clean);
      const out = w.lines.join("\n");
      expect(out, argv.join(" ")).not.toContain("--project");
      expect(out, argv.join(" ")).not.toContain("missing:");
    }
  });

  it("both ways out of the refusal work and end with verify exit 0", async () => {
    for (const way of ["drop --project", "remove the link"] as const) {
      const w = world();
      linkProject(w);
      expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.needsHuman);
      expect(w.lines.join("\n")).toContain(REFUSAL);
      if (way === "drop --project") {
        expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
        w.lines = [];
        expect(await runCli(["verify"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
      } else {
        rmSync(join(w.projectRoot, ".installagents"));
        expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
        w.lines = [];
        expect(await runCli(["verify", "--project"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
      }
    }
  });

  it("home as project and an unlinked project still accept project writes", async () => {
    const home = world();
    const atHome = { ...deps(home), projectRoot: home.home };
    expect(await runCli(["install", home.skill, "--target", "codex", "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["update", home.name, "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["repair", home.name, "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["remove", home.name, "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code", "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["update", w.name, "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["repair", w.name, "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--project", "--confirm"], deps(w)), w.lines.join("\n")).toBe(EXIT.clean);
  });

  it("refuses --project remove and repair of an opencode user install at home, and plain remove leaves nothing", async () => {
    const home = world();
    const atHome = { ...deps(home), projectRoot: home.home };
    expect(await runCli(["install", home.skill, "--target", "opencode", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    const userDest = join(home.home, ".config", "opencode", "skills", home.name);
    const projectDest = join(home.home, ".opencode", "skills", home.name);
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
    const refusal = `refused: ${home.name} at ${userDest} is a user install; drop --project (MCP: project: true)`;
    for (const argv of [["remove", home.name, "--project", "--confirm"], ["repair", home.name, "--project", "--confirm"]]) {
      home.lines = [];
      expect(await runCli(argv, atHome), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(home.lines.join("\n"), argv.join(" ")).toContain(refusal);
    }
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
    expect(existsSync(projectDest)).toBe(false);
    home.lines = [];
    expect(await runCli(["remove", home.name, "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(userDest)).toBe(false);
    expect(existsSync(projectDest)).toBe(false);
    const lockFile = join(home.home, ".installagents", "lock.json");
    const lock = existsSync(lockFile) ? JSON.parse(readFileSync(lockFile, "utf8")) as { entries: unknown[] } : { entries: [] };
    expect(lock.entries).toEqual([]);
    const stateFile = join(home.home, ".installagents", "state.json");
    const state = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) as { records?: { target?: string }[] } : { records: [] };
    expect((state.records ?? []).filter((r) => r.target?.includes(home.name))).toEqual([]);
  });

  it.each(["kept", "deleted"] as const)("refuses a project remove at home when ~/.config was linked in later and the user copy is %s", async (copy) => {
    const home = world();
    const atHome = { ...deps(home), projectRoot: home.home };
    expect(await runCli(["install", home.skill, "--target", "opencode", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    renameSync(join(home.home, ".config"), join(home.home, "dotfiles"));
    symlinkSync(join(home.home, "dotfiles"), join(home.home, ".config"));
    if (copy === "deleted") rmSync(join(home.home, "dotfiles", "opencode", "skills", home.name), { recursive: true });
    home.lines = [];
    expect(await runCli(["remove", home.name, "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(home.lines.join("\n")).toContain("is a user install; drop --project");
    expect(await runCli(["remove", home.name, "--force", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
  });

  it("refuses a home project repair and remove when the user copy was deleted, and plain verbs restore and remove it", async () => {
    const home = world();
    const atHome = { ...deps(home), projectRoot: home.home };
    expect(await runCli(["install", home.skill, "--target", "opencode", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    const userDest = join(home.home, ".config", "opencode", "skills", home.name);
    rmSync(userDest, { recursive: true });
    for (const argv of [["repair", home.name, "--project", "--confirm"], ["remove", home.name, "--project", "--confirm"]]) {
      home.lines = [];
      expect(await runCli(argv, atHome), argv.join(" ")).toBe(EXIT.needsHuman);
      expect(home.lines.join("\n"), argv.join(" ")).toContain("is a user install; drop --project");
    }
    expect(existsSync(join(home.home, ".opencode"))).toBe(false);
    expect(await runCli(["repair", home.name, "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
    expect(await runCli(["remove", home.name, "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(userDest)).toBe(false);
  });

  it("allows --target claude-code alone on a project remove at home after an opencode user install", async () => {
    const home = world();
    const atHome = { ...deps(home), projectRoot: home.home };
    expect(await runCli(["install", home.skill, "--target", "claude-code", "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(await runCli(["install", home.skill, "--target", "opencode", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    const claudeDest = join(home.home, ".claude", "skills", home.name);
    const opencodeDest = join(home.home, ".config", "opencode", "skills", home.name);
    expect(existsSync(join(claudeDest, "SKILL.md"))).toBe(true);
    expect(existsSync(join(opencodeDest, "SKILL.md"))).toBe(true);
    home.lines = [];
    expect(await runCli(["remove", home.name, "--target", "claude-code", "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(claudeDest)).toBe(false);
    expect(existsSync(join(opencodeDest, "SKILL.md"))).toBe(true);
    home.lines = [];
    expect(await runCli(["remove", home.name, "--project", "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(home.lines.join("\n")).toContain(`refused: ${home.name} at ${opencodeDest} is a user install; drop --project (MCP: project: true)`);
    expect(existsSync(join(opencodeDest, "SKILL.md"))).toBe(true);
    home.lines = [];
    expect(await runCli(["remove", home.name, "--confirm"], atHome), home.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(opencodeDest)).toBe(false);
  });
});

// D-364: HOME is resolved once at the entry, so a relative HOME installs the same as an absolute one.
describe("entry points resolve a relative HOME (D-364)", () => {
  it("installs into a relative HOME after approval", async () => {
    const w = world();
    const relativeHome = relative(process.cwd(), w.home);
    expect(relativeHome.startsWith("/")).toBe(false);
    expect(await main(["install", w.skill, "--target", "codex", "--confirm"], { ...deps(w), home: relativeHome })).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain("is outside the user root");
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });
});

// D-366: the path is the one positional the parse guard counts, wherever a flag sits around it.
describe("install takes the path after a flag (D-366)", () => {
  it("installs when the flag comes before the path", async () => {
    const w = world();
    expect(await runCli(["install", "--target", "codex", w.skill, "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"))).toBe(true);
  });

  it("does not take a flag as the directory", async () => {
    const w = world();
    expect(await runCli(["install", "--confirm", "--target", "codex"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toBe("install requires an existing directory");
  });
});

// D-375: a name taken from the directory is refused with the flag that fixes it.
describe("install names --name when the directory name is refused (D-375)", () => {
  it("names --name for a directory with a space and accepts it with --name", async () => {
    const w = world();
    const spaced = join(dirname(w.skill), "my skill");
    cpSync(w.skill, spaced, { recursive: true });
    expect(await runCli(["install", spaced, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("--name");
    w.lines = [];
    expect(await runCli(["install", spaced, "--name", "my-skill", "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "my-skill", "SKILL.md"))).toBe(true);
  });
});

// D-368: unlock clears a dead writer lock without reading lock.json, so a damaged lock does not block it.
describe("unlock with a damaged lock.json (D-368)", () => {
  it("clears a dead writer lock while lock.json is not JSON, and still refuses a live holder", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const writer = join(dir, "lock.json.writer");
    writeFileSync(join(dir, "lock.json"), "{ not json");
    const gone = spawnSync(process.execPath, ["-e", ""]);
    writeFileSync(writer, String(gone.pid));
    expect(await runCli(["unlock"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain(`cleared the dead writer lock at ${writer}`);
    expect(existsSync(writer)).toBe(false);
    writeFileSync(writer, String(process.pid));
    w.lines = [];
    expect(await runCli(["unlock"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("is still running; it was left intact");
    expect(readFileSync(writer, "utf8")).toBe(String(process.pid));
  });
});

// D-377: a blank token inside a target list is refused like an unknown harness; a wholly blank list keeps its refusal.
describe("install refuses a blank token in --target (D-377)", () => {
  it("refuses codex,,cursor and installs nothing", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,,cursor", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("unknown harness: ");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
    expect(existsSync(join(w.home, ".cursor", "skills", w.name))).toBe(false);
  });

  it("keeps the refusal of a wholly blank list", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", ",", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("install requires --target");
  });
});

// D-367: a state directory the user cannot write answers one sentence and exit 5, never a raw EACCES.
describe("a read-only state directory (D-367)", () => {
  it("refuses install with one sentence and exit 5", async () => {
    const w = world();
    const state = join(w.home, ".installagents");
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o500);
    try {
      expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.needsHuman);
      expect(w.lines).toEqual([`cannot write the state directory ${state}: permission denied`]);
    } finally {
      chmodSync(state, 0o700);
    }
  });
});

// D-354: a digest named by one scope keeps no file alive in the other scope's store.
describe("prune reachability is per store (D-354)", () => {
  it("prunes a project store file that only the user lock names", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(storeFiles(w.projectRoot).size).toBeGreaterThan(0);
    const userBefore = storeFiles(w.home);
    w.lines = [];
    expect(await runCli(["prune", "--scope", "project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(storeFiles(w.projectRoot).size).toBe(0);
    expect(storeFiles(w.home)).toEqual(userBefore);
  });

  it("reports the same project store files as pruneable that prune deletes", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["remove", w.name, "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["doctor", "--scope", "project"], deps(w))).toBe(EXIT.clean);
    const reported = /^store \(project\): \d+ bytes, (\d+) pruneable files/m.exec(w.lines.join("\n"))?.[1];
    w.lines = [];
    expect(await runCli(["prune", "--scope", "project"], deps(w))).toBe(EXIT.needsHuman);
    const wouldDelete = /^would delete (\d+) files/m.exec(w.lines.join("\n"))?.[1];
    expect(Number(reported)).toBeGreaterThan(0);
    expect(reported).toBe(wouldDelete);
  });

  it("keeps the live project version that the project lock still names", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect(await runCli(["install", w.skill, "--target", "claude-code", "--project", "--confirm"], deps(w))).toBe(EXIT.clean);
    const live = lockedDigest(w.projectRoot);
    expect(await runCli(["prune", "--scope", "project", "--confirm"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(storeFile(w.projectRoot, "trees", live))).toBe(true);
    expect(existsSync(storeFile(w.projectRoot, "meta", `${live}.json`))).toBe(true);
  });
  // When home is the project root both scopes share one state root, so each scope's names count for both.
  it("keeps a file either scope names when home is the project root", async () => {
    const w = world();
    const shared = { ...deps(w), projectRoot: w.home };
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], shared)).toBe(EXIT.clean);
    const other = join(dirname(w.skill), "other-skill");
    cpSync(w.skill, other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    expect(await runCli(["install", other, "--target", "claude-code", "--project", "--confirm"], shared)).toBe(EXIT.clean);
    const before = storeFiles(w.home);
    w.lines = [];
    expect(await runCli(["prune", "--confirm"], shared)).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("pruned 0 files (0 bytes)");
    expect(storeFiles(w.home)).toEqual(before);
  });
});

describe("approval in the terminal", () => {
  type Answer = OsApprovalDecision | ((request: OsApprovalRequest) => OsApprovalDecision);
  const yes: OsApprovalDecision = { approved: true };
  const no = (reason: "cancelled" | "timeout" | "unavailable" | "error"): OsApprovalDecision => ({ approved: false, reason });
  function surface(w: World, os: Answer, tty: Answer) {
    const asked = { os: 0, tty: 0 };
    const ask = (which: "os" | "tty", answer: Answer) => async (request: OsApprovalRequest) => {
      asked[which]++;
      return typeof answer === "function" ? answer(request) : answer;
    };
    return { asked, deps: { ...deps(w), approveOs: ask("os", os), approveTerminal: ask("tty", tty) } };
  }
  const settings = (w: World) => join(w.home, ".installagents", "settings.json");
  const enable = async (w: World) => {
    expect(await runCli(["approvals", "terminal"], surface(w, yes, no("error")).deps)).toBe(EXIT.clean);
    w.lines = [];
  };

  it("is off by default and is turned on by the dialog where one opens", async () => {
    const w = world();
    expect(await runCli(["approvals"], deps(w))).toBe(EXIT.clean);
    expect(w.lines).toEqual(["approvals: dialog"]);
    const s = surface(w, yes, no("error"));
    expect(await runCli(["approvals", "terminal"], s.deps)).toBe(EXIT.clean);
    expect(s.asked).toEqual({ os: 1, tty: 0 });
    w.lines = [];
    expect(await runCli(["approvals"], deps(w))).toBe(EXIT.clean);
    expect(w.lines).toEqual(["approvals: terminal"]);
  });

  it("asks in the terminal to turn it on only where no dialog opens", async () => {
    const w = world();
    const s = surface(w, no("unavailable"), yes);
    expect(await runCli(["approvals", "terminal"], s.deps)).toBe(EXIT.clean);
    expect(s.asked).toEqual({ os: 1, tty: 1 });
    for (const reason of ["cancelled", "timeout", "error"] as const) {
      const other = world();
      const refused = surface(other, no(reason), yes);
      expect(await runCli(["approvals", "terminal"], refused.deps), reason).toBe(EXIT.needsHuman);
      expect(refused.asked, reason).toEqual({ os: 1, tty: 0 });
      expect(existsSync(settings(other)), reason).toBe(false);
    }
  });

  it("turns back to the dialog without asking, and refuses an unknown channel", async () => {
    const w = world();
    await enable(w);
    const s = surface(w, no("error"), no("error"));
    expect(await runCli(["approvals", "dialog"], s.deps)).toBe(EXIT.clean);
    expect(s.asked).toEqual({ os: 0, tty: 0 });
    w.lines = [];
    expect(await runCli(["approvals", "none"], s.deps)).toBe(EXIT.needsHuman);
    expect(w.lines).toEqual(["unknown approval channel: none; the channels are dialog and terminal"]);
  });

  it("carries install, remove and export through the terminal on a home that held nothing", async () => {
    const w = world();
    await enable(w);
    const s = surface(w, no("error"), yes);
    const out = join(mkdtempSync(join(tmpdir(), "out-")), "site");
    for (const argv of [["install", w.skill, "--target", "codex", "--confirm"], ["list"], ["verify"], ["export", "--out", out, "--confirm"], ["remove", w.name, "--confirm"]]) {
      expect(await runCli(argv, s.deps), `${argv[0]}: ${w.lines.join(" / ")}`).toBe(EXIT.clean);
    }
    expect(s.asked).toEqual({ os: 0, tty: 3 });
  });

  it("writes nothing when the terminal refuses, and names the terminal in the sentence", async () => {
    const sentences = {
      cancelled: "terminal approval was cancelled; no new changes were applied",
      timeout: "terminal approval timed out; no new changes were applied",
      unavailable: "terminal approval needs stdin and stdout to be a terminal; no new changes were applied",
      error: "terminal approval failed; no new changes were applied",
    } as const;
    for (const reason of Object.keys(sentences) as (keyof typeof sentences)[]) {
      const w = world();
      await enable(w);
      const s = surface(w, yes, no(reason));
      expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], s.deps), reason).toBe(EXIT.needsHuman);
      expect(w.lines.at(-1), reason).toBe(sentences[reason]);
      expect(s.asked, reason).toEqual({ os: 0, tty: 1 });
      expect(existsSync(join(w.home, ".agents")), reason).toBe(false);
    }
  });

  it("refuses a plan that changed while the person was reading it", async () => {
    const w = world();
    await enable(w);
    const s = surface(w, yes, () => { writeFileSync(join(w.skill, "SKILL.md"), "# other"); return yes; });
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], s.deps)).toBe(EXIT.needsHuman);
    expect(w.lines.at(-1)).toContain("the plan changed since it was previewed");
    expect(existsSync(join(w.home, ".agents", "skills", w.name))).toBe(false);
  });

  it("names the command when no dialog opens", async () => {
    const w = world();
    const s = surface(w, no("unavailable"), yes);
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], s.deps)).toBe(EXIT.needsHuman);
    expect(w.lines.slice(-2)).toEqual([
      "OS approval is unavailable; no new changes were applied",
      "to approve in this terminal instead, run: installagents approvals terminal",
    ]);
    expect(s.asked).toEqual({ os: 1, tty: 0 });
  });

  it("escapes control characters in the preview printed above the prompt", async () => {
    const w = world();
    await enable(w);
    const source = join(mkdtempSync(join(tmpdir(), "esc-")), "a\u001b[2Kb");
    mkdirSync(source);
    writeFileSync(join(source, "SKILL.md"), "# demo");
    expect(await runCli(["install", source, "--name", "demo", "--target", "codex", "--confirm"], surface(w, yes, no("cancelled")).deps)).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).not.toContain("\u001b");
    expect(w.lines.join("\n")).toContain(String.raw`a\u001b[2Kb`);
  });

  it("turns the terminal off past a damaged lock", async () => {
    const w = world();
    await enable(w);
    writeFileSync(join(w.home, ".installagents", "lock.json"), "{");
    expect(await runCli(["approvals", "dialog"], deps(w)), w.lines.join(" / ")).toBe(EXIT.clean);
    expect(w.lines).toEqual(["approvals: dialog"]);
  });

  it("answers a setting it cannot write with a sentence and exit 5", async () => {
    const w = world();
    mkdirSync(settings(w), { recursive: true });
    expect(await main(["approvals", "dialog"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.at(-1)).toContain("cannot write the setting");
  });

  it("shows the weaker channel in doctor, and a damaged setting", async () => {
    const w = world();
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).not.toContain("approvals:");
    await enable(w);
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.at(-1)).toBe("approvals: terminal; a write is approved by typing approve, and installagents approvals dialog restores the window");
    writeFileSync(settings(w), "{");
    w.lines = [];
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.at(-1)).toBe("approvals: ~/.installagents/settings.json cannot be read, so the dialog is used; remove it to clear this");
  });
});
