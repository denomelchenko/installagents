import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { canonical } from "../src/grant.js";
import { diagnose, installArtifact, installServer, list, matrixRows, readRoots, remove, repair, verify } from "../src/usecases.js";

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "uc-"));
  const home = join(root, "home");
  const skill = join(root, "skill");
  mkdirSync(home, { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { home, projectRoot: join(root, "project"), skill };
};

describe("installArtifact", () => {
  // A3.6: this is the surface a second caller reaches with no argv, so the guards the CLI case
  // carried have to live here. Today only `packages/cli/src/index.ts` calls it, which is exactly why
  // the hole stayed invisible: the escape below walked out of every harness root and wrote there.
  it("refuses an escaped name before it writes anything", async () => {
    const w = world();
    const answer = await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", {
      dir: w.skill,
      name: "../escape",
      targets: ["codex"],
      confirmed: true,
      force: false,
    });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`install refuses the artifact name "../escape"`);
    expect(existsSync(join(w.home, ".agents", "escape"))).toBe(false);
  });

  it("installs a directory with no argv and records what it wrote", async () => {
    const w = world();
    const answer = await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", {
      dir: w.skill,
      name: "demo",
      targets: ["codex"],
      confirmed: true,
      force: false,
    });
    expect(answer.code).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("installed demo");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === "demo")).toBe(true);
  });
});

describe("remove", () => {
  // I-1 (D-79 review): an unrecorded unreadable destination must answer the refusal as a
  // Decision, not throw the StoreError out of the use case - MCP callers see the throw.
  it("returns needsHuman instead of throwing for an unrecorded unreadable destination", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false,
    });
    expect(installed.code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    writeFileSync(join(dest, "big.bin"), "");
    truncateSync(join(dest, "big.bin"), 65 * 1024 * 1024);
    rmSync(join(w.home, ".installagents", "state.json"), { force: true });
    const answer = await remove(adapters, surface, "user", { name: "demo", confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    const out = answer.lines.join("\n");
    expect(out).toContain("not ours:");
    expect(out).toContain(dest);
    expect(out).toMatch(/larger than/);
    expect(existsSync(dest)).toBe(true);
  });
});

describe("diagnose", () => {
  // D-79 (ticket 03 tail): the row reads hub/drift for a swapped destination (the committed
  // record still names it), but the bytes are not the hub's, so the bare form cannot stand.
  it("advises --force where the hub cannot prove the destination (D-79)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false,
    });
    expect(installed.code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    expect(answer.code).toBe(EXIT.drift);
    const out = answer.lines.join("\n");
    expect(out).toContain("run repair demo --confirm --force");
    expect(out).toContain(dest);
    expect(out).toContain("cannot prove");
  });

// D-149: doctor names a server whose stored manifest blob is corrupt instead of skipping it.
  it("names a corrupt stored server manifest (D-149)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], confirmed: true });
    expect(registered.code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const treePath = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(treePath, "utf8")) as { path: string; digest?: string }[];
    const blob = record.find((f) => f.path === "manifest.json")!.digest!;
    chmodSync(join(w.home, ".installagents", "store", "blobs", blob), 0o600);
    writeFileSync(join(w.home, ".installagents", "store", "blobs", blob), "[]");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("srv");
    expect(out).toMatch(/store cannot replay|manifest/);
    expect(answer.code).not.toBe(EXIT.clean);
  });

  it("keeps the bare advice for a hub copy whose recorded file was edited (D-79)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false,
    });
    expect(installed.code).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "# edited");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("run repair demo --confirm\n");
    expect(out).not.toContain("--force");
    expect(out).not.toContain("cannot prove");
  });

  // D-152: an unreadable or non-regular stored server blob is a named finding, not an abort.
  const serverBlob = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], confirmed: true });
    expect(registered.code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const treePath = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(treePath, "utf8")) as { path: string; digest?: string }[];
    const blob = join(w.home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    return { surface, blob };
  };
  it("names an unreadable stored server blob instead of aborting doctor (D-152)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    chmodSync(blob, 0o000);
    try {
      const answer = diagnose(adapters, surface, readRoots(surface), "user");
      const out = answer.lines.join("\n");
      expect(out).toContain("srv");
      expect(out).toMatch(/cannot read the blob|EACCES/);
      expect(answer.code).not.toBe(EXIT.clean);
    } finally { chmodSync(blob, 0o600); }
    rmSync(blob, { force: true }); mkdirSync(blob);
    const dir = diagnose(adapters, surface, readRoots(surface), "user");
    const text = dir.lines.join("\n");
    expect(text).toContain("srv");
    expect(text).toMatch(/directory|regular file/);
    expect(dir.code).not.toBe(EXIT.clean);
  });
  // D-153: a server the store cannot replay is told to reinstall, never to run repair.
  it("does not advise repair for a server whose stored manifest cannot be replayed (D-153)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    chmodSync(blob, 0o600); writeFileSync(blob, "[]");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("reinstall");
    expect(out).not.toContain("run repair srv");
  });
  // D-156: an unreadable blobs directory is a named unreadable row and doctor finding, not drift or a stack.
  it("marks a server unreadable and names the blob cause when the blobs directory cannot be read (D-156)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    const blobs = dirname(blob);
    const roots = readRoots(surface);
    chmodSync(blobs, 0o000);
    try {
      const row = matrixRows(adapters, surface, roots, "user").find((r) => r.name === "srv" && r.harness === "codex");
      expect(row?.state).toBe("unreadable");
      expect(row?.reason).toMatch(/EACCES/);
      const answer = diagnose(adapters, surface, roots, "user");
      const out = answer.lines.join("\n");
      expect(out).toContain("srv");
      expect(out).toMatch(/EACCES/);
      expect(answer.code).not.toBe(EXIT.clean);
    } finally { chmodSync(blobs, 0o700); }
  });
  // D-157: chmod 600 does not make a directory a regular file, so doctor must not advise it.
  it("does not advise chmod on a blob that is a directory (D-157)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    rmSync(blob, { force: true }); mkdirSync(blob, { mode: 0o755 });
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("srv");
    expect(out).toMatch(/directory|regular file/);
    expect(out).not.toContain(`chmod 600 ${blob}`);
    expect(out).not.toMatch(/blob \(user\): mode/);
  });

  // D-160: an unreadable trees directory is a named store failure, never reinstall advice or drift.
  it("names an unreadable tree store in repair and matrix reads (D-160)", async () => {
    const w = world();
    const { surface } = await serverBlob(w);
    const trees = join(w.home, ".installagents", "store", "trees");
    chmodSync(trees, 0o000);
    try {
      const answer = await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      const out = answer.lines.join("\n");
      expect(out).toMatch(/cannot read the tree record/);
      expect(out).toMatch(/EACCES/);
      expect(out).not.toMatch(/reinstall/);
      expect(() => diagnose(adapters, surface, readRoots(surface), "user")).toThrow(/cannot read the tree record/);
    } finally { chmodSync(trees, 0o700); }
  });

  // D-162: an unreadable store root reaches repair as one named sentence, not a raw lstat throw.
  it("names an unreadable store root in repair (D-162)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    chmodSync(store, 0o000);
    try {
      const answer = await repair(adapters, surface, "user", { name: "demo", confirmed: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      const out = answer.lines.join("\n");
      expect(out).toMatch(/cannot check/);
      expect(out).toMatch(/EACCES/);
      expect(out).not.toMatch(/EACCES: EACCES/);
    } finally { chmodSync(store, 0o700); }
  });

  // D-164: repair refuses unknown-only targets and config-less server targets before any preview or write.
  it("refuses repair targets no known adapter resolves (D-164)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    for (const confirmed of [false, true]) {
      const answer = await repair(adapters, surface, "user", { name: "demo", confirmed, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toMatch(/unknown harness/);
      expect(out).toContain("bogus");
      expect(out).not.toMatch(/would repair|repaired demo/);
      expect(answer.needsConfirmation).not.toBe(true);
    }
    writeFileSync(lockPath, original);
    expect((await repair(adapters, surface, "user", { name: "demo", confirmed: true, force: false })).lines).toContain("repaired demo");
  });

  it("refuses a server repair whose known harness has no MCP config (D-164)", async () => {
    const w = world();
    const { surface } = await serverBlob(w);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const unknown = await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
    expect(unknown.code).toBe(EXIT.needsHuman);
    expect(unknown.lines.join("\n")).toMatch(/unknown harness/);
    expect(unknown.needsConfirmation).not.toBe(true);
    lock.entries[0]!.targets = ["dsh"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const noConfig = await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
    const out = noConfig.lines.join("\n");
    expect(noConfig.code).toBe(EXIT.needsHuman);
    expect(out).toMatch(/MCP config file/);
    expect(out).toContain("dsh");
    expect(out).not.toMatch(/would repair|repaired srv/);
    expect(noConfig.needsConfirmation).not.toBe(true);
    writeFileSync(lockPath, original);
    expect((await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false })).lines).toContain("repaired srv");
  });
});

const journalOf = (home: string): { verb: string; targets?: string[] }[] =>
  readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string; targets?: string[] });

describe("repair effective targets", () => {
  const serverFixture = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], confirmed: true });
    expect(registered.code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const treePath = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(treePath, "utf8")) as { path: string; digest?: string }[];
    const blob = join(w.home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    return { surface, blob };
  };

  it("passes only resolved skill targets to the door, grant lines and journal (D-165)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const preview = await repair(adapters, surface, "user", { name: "demo", confirmed: false, force: false });
    const previewOut = preview.lines.join("\n");
    expect(preview.code).toBe(EXIT.needsHuman);
    expect(previewOut).toContain("--targets codex");
    expect(previewOut).not.toContain("bogus");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    writeFileSync(join(w.home, ".installagents", "grant.json"), JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["repair"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: null,
    }));
    const granted = await repair(adapters, surface, "user", { name: "demo", confirmed: false, force: false });
    const out = granted.lines.join("\n");
    expect(granted.code).toBe(EXIT.clean);
    expect(out).toContain("authorised by grant (user): repair to codex");
    expect(out).not.toContain("bogus");
    expect(out).toContain("repaired demo");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "repair", targets: ["codex"] });
  });

  it("passes only harnesses with MCP config to the door, grant lines and journal (D-165)", async () => {
    const w = world();
    const { surface } = await serverFixture(w);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus", "dsh", "codex"];
    writeFileSync(lockPath, JSON.stringify(lock));
    writeFileSync(join(w.home, ".installagents", "grant.json"), JSON.stringify({
      version: 1, sources: [canonical(w.home)], targets: ["codex"], operations: ["repair"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: null,
    }));
    const granted = await repair(adapters, surface, "user", { name: "srv", confirmed: false, force: false });
    const out = granted.lines.join("\n");
    expect(granted.code).toBe(EXIT.clean);
    expect(out).toContain("authorised by grant (user): repair to codex");
    expect(out).not.toMatch(/bogus|dsh/);
    expect(out).toContain("repaired srv");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "repair", targets: ["codex"] });
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
  });

  it("treats an unparseable stored server manifest as unreadable instead of drift (D-166)", async () => {
    const w = world();
    const { surface, blob } = await serverFixture(w);
    writeFileSync(blob, "{ broken");
    const roots = readRoots(surface);
    const row = matrixRows(adapters, surface, roots, "user").find((r) => r.name === "srv" && r.harness === "codex");
    expect(row?.state).toBe("unreadable");
    expect(row?.reason).toContain(blob);
    expect(row?.reason).toMatch(/not valid JSON/);
    const listed = list(adapters, surface, roots, "user");
    expect(listed.data.find((r) => r.name === "srv" && r.harness === "codex")?.state).toBe("unreadable");
    const checked = verify(adapters, surface, roots, "user");
    const checkedOut = checked.lines.join("\n");
    expect(checked.code).toBe(EXIT.missing);
    expect(checkedOut).toContain("unreadable: srv @ codex");
    expect(checkedOut).toContain(blob);
    expect(checkedOut).not.toMatch(/^drift:/m);
    const doctor = diagnose(adapters, surface, roots, "user");
    const doctorOut = doctor.lines.join("\n");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctorOut).toContain("reinstall");
    expect(doctorOut).not.toContain("run repair srv");
    const repaired = await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("cannot replay");
    expect(repaired.needsConfirmation).not.toBe(true);
  });
});
