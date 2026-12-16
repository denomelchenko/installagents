import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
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

  it("treats a missing stored server manifest blob as unreadable, not drift (D-167)", async () => {
    const w = world();
    const { surface, blob } = await serverFixture(w);
    rmSync(blob);
    const roots = readRoots(surface);
    const row = matrixRows(adapters, surface, roots, "user").find((r) => r.name === "srv" && r.harness === "codex");
    expect(row?.state).toBe("unreadable");
    expect(row?.reason).toContain(blob);
    expect(row?.reason).toMatch(/ENOENT/);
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
    expect(doctorOut).toContain("unreadable 1");
    expect(doctorOut).not.toContain("drift 1");
    expect(doctorOut).not.toMatch(/^drift:/m);
    const repaired = await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("cannot replay");
    expect(repaired.needsConfirmation).not.toBe(true);
    const removed = await remove(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
    expect(removed.code).toBe(EXIT.needsHuman);
    expect(removed.lines.join("\n")).toContain("cannot replay");
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
  });

  it("removes only resolved skill targets and keeps no phantom target in the lock (D-169)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const preview = await remove(adapters, surface, "user", { name: "demo", confirmed: false, force: false });
    const previewOut = preview.lines.join("\n");
    expect(preview.code).toBe(EXIT.needsHuman);
    expect(previewOut).toContain("--targets codex");
    expect(previewOut).not.toContain("bogus");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    writeFileSync(join(w.home, ".installagents", "grant.json"), JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["remove"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: null,
    }));
    const granted = await remove(adapters, surface, "user", { name: "demo", confirmed: false, force: false });
    const out = granted.lines.join("\n");
    expect(granted.code).toBe(EXIT.clean);
    expect(out).toContain("authorised by grant (user): remove to codex");
    expect(out).not.toContain("bogus");
    expect(out).toContain("removed demo from");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
    const after = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { name: string }[] };
    expect(after.entries.find((e) => e.name === "demo")).toBeUndefined();
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
  });

  it("keeps the remaining server target in the lock after a partial removal (D-170)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    expect((await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex", "claude-code"], confirmed: true })).code).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toContain("srv");
    const removed = await remove(adapters, surface, "user", { name: "srv", targets: ["codex"], confirmed: true, force: false });
    expect(removed.code).toBe(EXIT.clean);
    expect(removed.lines.join("\n")).toContain("removed srv from");
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).not.toContain("srv");
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toContain("srv");
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    expect(lock.entries.find((e) => e.name === "srv")?.targets).toEqual(["claude-code"]);
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
    const checked = verify(adapters, surface, readRoots(surface), "user");
    const checkedOut = checked.lines.join("\n");
    expect(checkedOut).not.toMatch(/^(missing|drift): srv/m);
  });

  it("refuses a server removal that resolves no config site and drops phantom targets (D-170)", async () => {
    const w = world();
    const { surface } = await serverFixture(w);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["dsh", "bogus", "codex"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const journalBefore = journalOf(w.home).length;
    const none = await remove(adapters, surface, "user", { name: "srv", targets: ["dsh"], confirmed: true, force: false });
    const noneOut = none.lines.join("\n");
    expect(none.code).toBe(EXIT.needsHuman);
    expect(noneOut).toContain("not ours:");
    expect(noneOut).toContain("dsh");
    expect(noneOut).not.toContain("removed srv");
    expect(journalOf(w.home).length).toBe(journalBefore);
    expect(readFileSync(lockPath, "utf8")).toBe(JSON.stringify(lock));
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
    const removed = await remove(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
    const out = removed.lines.join("\n");
    expect(removed.code).toBe(EXIT.clean);
    expect(out).toContain("removed srv from");
    expect(out).not.toMatch(/dsh|bogus/);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).entries.find((e: { name: string }) => e.name === "srv")).toBeUndefined();
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).not.toContain("srv");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
  });
});

describe("removal and config write errors", () => {
  const serverFixture = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], confirmed: true });
    expect(registered.code).toBe(EXIT.clean);
    return { surface, config: join(w.home, ".codex", "config.toml") };
  };

  it("refuses to remove a server whose config entry is already absent, naming the file (D-173)", async () => {
    const w = world();
    const { surface, config } = await serverFixture(w);
    writeFileSync(config, "\n");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const journalBefore = journalOf(w.home).length;
    for (const confirmed of [false, true]) {
      const answer = await remove(adapters, surface, "user", { name: "srv", confirmed, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toContain("not ours: srv is not in " + config);
      expect(out).not.toContain("would remove srv from");
      expect(out).not.toContain("removed srv from");
    }
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(config, "utf8")).toBe("\n");
    expect(journalOf(w.home).length).toBe(journalBefore);
  });

  it("names read-only config write failures in repair without a stack (D-172)", async () => {
    const w = world();
    const { surface, config } = await serverFixture(w);
    writeFileSync(config, "\n");
    const dir = join(w.home, ".codex");
    chmodSync(dir, 0o500);
    try {
      const answer = await repair(adapters, surface, "user", { name: "srv", confirmed: true, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toContain("cannot write the config for srv at " + config + " (EACCES)");
      expect(out.split(config).length - 1).toBe(1);
      expect(out).not.toContain("Permission denied");
      expect(readFileSync(config, "utf8")).toBe("\n");
      expect(journalOf(w.home).some((e) => e.verb === "repair")).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("names read-only config write failures in install and rolls back (D-172)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = join(w.home, ".codex");
    const config = join(dir, "config.toml");
    mkdirSync(dir, { recursive: true });
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    chmodSync(dir, 0o500);
    try {
      const answer = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], confirmed: true });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toContain("cannot write the config for srv at " + config + " (EACCES)");
      expect(out.split(config).length - 1).toBe(1);
      expect(out).not.toContain("Permission denied");
      const lockAfter = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: unknown[] };
      expect(lockAfter.entries).toEqual([]);
      expect(existsSync(config)).toBe(false);
      const journalPath = join(w.home, ".installagents", "journal.jsonl");
      expect(existsSync(journalPath) ? journalOf(w.home).some((e) => e.verb === "install") : false).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("D-175 and D-176 regressions", () => {
  it("does not advise repair for a skill whose stored tree record is missing (D-175)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    rmSync(join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest));
    rmSync(join(w.home, ".agents", "skills", "demo"), { recursive: true, force: true });
    const missing = diagnose(adapters, surface, readRoots(surface), "user");
    const missingOut = missing.lines.join("\n");
    expect(missingOut).toContain("reinstall");
    expect(missingOut).not.toContain("run repair demo");
    expect(missing.code).not.toBe(EXIT.clean);
    // The destination is back, but the record the store would replay is still gone.
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const lock2 = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    rmSync(join(w.home, ".installagents", "store", "trees", lock2.entries[0]!.digest));
    const intact = diagnose(adapters, surface, readRoots(surface), "user");
    const intactOut = intact.lines.join("\n");
    expect(intactOut).toContain("reinstall");
    expect(intactOut).not.toContain("nothing to repair");
    expect(intactOut).not.toContain("run repair demo");
    expect(intact.code).not.toBe(EXIT.clean);
  });

  it("failed update removes a newly added destination instead of restoring the old version into it (D-176)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const cursorBase = join(w.home, ".cursor", "skills");
    mkdirSync(cursorBase, { recursive: true });
    chmodSync(cursorBase, 0o555);
    try {
      const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "claude-code", "cursor"], confirmed: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
      expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
      const lockAfter = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { targets: string[] }[] };
      expect(lockAfter.entries[0]!.targets).toEqual(["codex"]);
      expect(existsSync(join(w.home, ".agents", "skills", ".hub-tmp"))).toBe(false);
    } finally {
      chmodSync(cursorBase, 0o755);
    }
  });
});

describe("D-177, D-178 and D-179 regressions", () => {
  it("doctor names a missing or unreadable skill blob as unreplayable (D-177)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const storeRoot = join(w.home, ".installagents", "store");
    const record = JSON.parse(readFileSync(join(storeRoot, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; mode: string; digest?: string }[];
    const blob = join(storeRoot, "blobs", record.find((f) => f.mode === "file")!.digest!);
    rmSync(blob);
    const missing = diagnose(adapters, surface, readRoots(surface), "user");
    const missingOut = missing.lines.join("\n");
    expect(missing.code).not.toBe(EXIT.clean);
    expect(missingOut).toContain("skill demo (user)");
    expect(missingOut).toContain("reinstall");
    expect(missingOut).not.toContain("nothing to repair");
    expect(missingOut).not.toContain("run repair demo");
    // A drifted destination plus a lost blob must not send the person to a repair that refuses.
    writeFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "# tampered");
    const drifted = diagnose(adapters, surface, readRoots(surface), "user");
    expect(drifted.code).not.toBe(EXIT.clean);
    expect(drifted.lines.join("\n")).not.toContain("run repair demo");
    expect(drifted.lines.join("\n")).toContain("reinstall");
    // Restore the blob by reinstalling the same bytes, then make it unreadable.
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    chmodSync(blob, 0o000);
    try {
      const unreadable = diagnose(adapters, surface, readRoots(surface), "user");
      const unreadableOut = unreadable.lines.join("\n");
      expect(unreadable.code).not.toBe(EXIT.clean);
      expect(unreadableOut).toContain("skill demo (user)");
      expect(unreadableOut).toContain("EACCES");
      expect(unreadableOut).toContain("reinstall");
      expect(unreadableOut).not.toContain("nothing to repair");
      expect(unreadableOut).not.toContain("run repair demo");
    } finally {
      chmodSync(blob, 0o600);
    }
  });

  it("refuses a dangling symlink destination on remove and install, and --force removes it (D-178)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    rmSync(dest, { recursive: true, force: true });
    symlinkSync(join(w.home, "no-such-target"), dest);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const statePath = join(w.home, ".installagents", "state.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const stateBefore = readFileSync(statePath, "utf8");
    const journalBefore = journalOf(w.home).length;
    const refused = await remove(adapters, surface, "user", { name: "demo", confirmed: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("symbolic link");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(statePath, "utf8")).toBe(stateBefore);
    expect(journalOf(w.home).length).toBe(journalBefore);
    const overlay = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(overlay.code).toBe(EXIT.conflict);
    expect(overlay.lines.join("\n")).toContain("symbolic link");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    const doctor = diagnose(adapters, surface, readRoots(surface), "user");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctor.lines.join("\n")).not.toContain("nothing to repair");
    const removed = await remove(adapters, surface, "user", { name: "demo", confirmed: true, force: true });
    expect(removed.code).toBe(EXIT.clean);
    expect(() => lstatSync(dest)).toThrow();
    const lockAfter = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: unknown[] };
    expect(lockAfter.entries).toEqual([]);
  });

  it("rolls back a failed multi-destination skill repair and names one sentence (D-179)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const codexFile = join(w.home, ".agents", "skills", "demo", "SKILL.md");
    const claudeFile = join(w.home, ".claude", "skills", "demo", "SKILL.md");
    const codexBase = join(w.home, ".agents", "skills");
    const claudeBase = join(w.home, ".claude", "skills");
    writeFileSync(codexFile, "# tampered codex");
    writeFileSync(claudeFile, "# tampered claude");
    chmodSync(claudeBase, 0o555);
    try {
      const answer = await repair(adapters, surface, "user", { name: "demo", confirmed: true, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(answer.lines.filter((line) => line.includes("cannot repair demo at " + join(claudeBase, "demo")))).toEqual(["cannot repair demo at " + join(claudeBase, "demo") + " (EACCES)"]);
      expect(out.split("EACCES").length - 1).toBe(1);
      expect(out).not.toContain("Permission denied");
      expect(out).not.toContain("Error:");
      expect(readFileSync(codexFile, "utf8")).toBe("# tampered codex");
      expect(readFileSync(claudeFile, "utf8")).toBe("# tampered claude");
      expect(journalOf(w.home).some((e) => e.verb === "repair")).toBe(false);
      for (const base of [codexBase, claudeBase]) {
        expect(readdirSync(base).filter((name) => name.startsWith(".hub-"))).toEqual([]);
      }
    } finally {
      chmodSync(claudeBase, 0o755);
    }
    const retry = await repair(adapters, surface, "user", { name: "demo", confirmed: true, force: false });
    expect(retry.code).toBe(EXIT.clean);
    expect(readFileSync(codexFile, "utf8")).toBe("# demo");
    expect(readFileSync(claudeFile, "utf8")).toBe("# demo");
    expect(journalOf(w.home).filter((e) => e.verb === "repair").length).toBe(1);
  });
});
describe("stale record remove and doctor parity", () => {
  const setup = async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    const statePath = join(w.home, ".installagents", "state.json");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const addRecord = (target: string) => {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as { records: Record<string, unknown>[] };
      const record = state.records.find((r) => r.target === dest)!;
      state.records.push({ ...record, target });
      writeFileSync(statePath, JSON.stringify(state));
    };
    return { ...w, surface, dest, statePath, lockPath, addRecord };
  };

  it("refuses a stale symlink without --force and --force removes only the link (D-180)", async () => {
    const w = await setup();
    const external = join(w.home, "external-demo");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "# demo");
    const legacy = join(w.home, ".legacy", "skills", "demo");
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(external, legacy);
    w.addRecord(legacy);
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const journalBefore = journalOf(w.home).length;
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.lines.join("\n")).toContain("stale: " + legacy);
    expect(doctor.lines.join("\n")).toContain("remove demo --confirm --force");
    const refused = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("symbolic link");
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
    expect(journalOf(w.home).length).toBe(journalBefore);
    const forced = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: true });
    expect(forced.code).toBe(EXIT.clean);
    expect(forced.lines.join("\n")).toContain("symbolic link");
    expect(() => lstatSync(legacy)).toThrow();
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("# demo");
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
  });

  it("shows a dangling stale symlink and refuses remove without --force (D-181)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".legacy", "skills", "demo");
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(join(w.home, "missing-target"), legacy);
    w.addRecord(legacy);
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctor.lines.join("\n")).toContain("stale: " + legacy);
    expect(doctor.lines.join("\n")).toContain("remove demo --confirm --force");
    const refused = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
    const forced = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: true });
    expect(forced.code).toBe(EXIT.clean);
    expect(() => lstatSync(legacy)).toThrow();
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
    expect(diagnose(adapters, w.surface, readRoots(w.surface), "user").lines.join("\n")).toContain("nothing to repair");
  });

  it("refuses a stale dir holding foreign files, keeps the lock, and --force takes it (D-181)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".legacy", "skills", "demo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "# demo");
    writeFileSync(join(legacy, "keep.txt"), "mine");
    w.addRecord(legacy);
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    const out = doctor.lines.join("\n");
    expect(out).toContain("stale: " + legacy);
    expect(out).toContain("remove demo --confirm --force");
    const refused = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("holds files the hub never wrote");
    expect(readFileSync(join(legacy, "keep.txt"), "utf8")).toBe("mine");
    expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
    const forced = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: true });
    expect(forced.code).toBe(EXIT.clean);
    expect(forced.lines.join("\n")).toContain("replacing " + legacy);
    expect(() => lstatSync(legacy)).toThrow();
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
  });

  it("cleans a stale record whose path is already gone (D-181)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".legacy", "skills", "demo");
    w.addRecord(legacy);
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.lines.join("\n")).toContain("stale: " + legacy);
    const cleaned = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: false });
    expect(cleaned.code).toBe(EXIT.clean);
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
    expect(diagnose(adapters, w.surface, readRoots(w.surface), "user").lines.join("\n")).toContain("nothing to repair");
  });

  it("names --project in project-scope stale advice and keeps user installs untouched (D-182)", async () => {
    const w = await setup();
    mkdirSync(w.projectRoot, { recursive: true });
    const installedProject = await installArtifact(adapters, w.surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(installedProject.code).toBe(EXIT.clean);
    const projectDest = join(w.projectRoot, ".agents", "skills", "demo");
    const legacy = join(w.projectRoot, ".legacy", "skills", "demo");
    const projectState = join(w.projectRoot, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(projectState, "utf8")) as { records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === projectDest)!;
    rmSync(projectDest, { recursive: true, force: true });
    writeFileSync(projectState, JSON.stringify({ version: 1, records: [{ ...record, target: legacy }] }));
    const plain = diagnose(adapters, w.surface, readRoots(w.surface), "all").lines.join("\n");
    expect(plain).toContain("stale: " + legacy);
    expect(plain).toContain("remove its artifact --confirm --project takes it back");
    const external = join(w.projectRoot, "external-demo");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "# demo");
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(external, legacy);
    const forced = diagnose(adapters, w.surface, readRoots(w.surface), "all").lines.join("\n");
    expect(forced).toContain("remove demo --confirm --force --project");
    const userDest = join(w.home, ".agents", "skills", "demo");
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
    const removed = await remove(adapters, w.surface, "project", { name: "demo", confirmed: true, force: true });
    expect(removed.code).toBe(EXIT.clean);
    expect(() => lstatSync(legacy)).toThrow();
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
  });

  it("removes an unreadable stale directory with --force and clears its record (D-183)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".legacy", "skills", "demo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "# demo");
    const state = JSON.parse(readFileSync(w.statePath, "utf8")) as { records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === w.dest)!;
    rmSync(w.dest, { recursive: true, force: true });
    writeFileSync(w.statePath, JSON.stringify({ version: 1, records: [{ ...record, target: legacy }] }));
    chmodSync(legacy, 0o000);
    try {
      const forced = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: true });
      expect(forced.code).toBe(EXIT.clean);
      expect(forced.lines.join("\n")).toContain("replacing " + legacy);
      expect(() => lstatSync(legacy)).toThrow();
      expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
      expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
    } finally {
      try { chmodSync(legacy, 0o755); } catch { /* already removed */ }
    }
  });

  it("leaves state.json byte-identical when a forced stale removal fails (D-184)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".legacy", "skills", "demo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "# demo");
    w.addRecord(legacy);
    const legacyParent = dirname(dirname(legacy));
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const journalBefore = journalOf(w.home).length;
    chmodSync(legacyParent, 0o000);
    try {
      const failed = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: true });
      expect(failed.code).toBe(EXIT.needsHuman);
      expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
      expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
      expect(journalOf(w.home).length).toBe(journalBefore);
      expect(readFileSync(join(w.dest, "SKILL.md"), "utf8")).toBe("# demo");
    } finally {
      chmodSync(legacyParent, 0o755);
    }
    expect(existsSync(join(legacy, "SKILL.md"))).toBe(true);
  });

  it("restores a stale directory already removed when a later stale removal fails", async () => {
    const w = await setup();
    const legacyA = join(w.home, ".legacy", "skills", "demo");
    const legacyB = join(w.home, ".legacy2", "skills", "demo");
    for (const path of [legacyA, legacyB]) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "SKILL.md"), "# demo"); }
    w.addRecord(legacyA);
    w.addRecord(legacyB);
    const parent = dirname(dirname(legacyB));
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const stateBefore = readFileSync(w.statePath, "utf8");
    chmodSync(parent, 0o000);
    try {
      const failed = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: true });
      expect(failed.code).toBe(EXIT.needsHuman);
      expect(existsSync(legacyA)).toBe(true);
      expect(readFileSync(join(legacyA, "SKILL.md"), "utf8")).toBe("# demo");
      expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
      expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    } finally { chmodSync(parent, 0o755); }
  });
});

// QA regressions for the core adversarial, fuzz and round-19 reports.
describe("QA regressions: shared bases, scoped doctor and stale undo", () => {
  it("installs one shared skills destination for codex and openhands and keeps both targets", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "openhands"], confirmed: true, force: false });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { targets: string[] }[] };
    expect(lock.entries[0]!.targets).toEqual(["codex", "openhands"]);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "user", { name: "demo", targets: ["openhands"], confirmed: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(dest)).toBe(false);
    const after = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: unknown[] };
    expect(after.entries).toEqual([]);
  });
  it("removes the shared destination when only the first harness is named", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "openhands"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "user", { name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });
  it("restores the previous lock when a multi-destination install fails", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const lockFile = join(w.home, ".installagents", "lock.json");
    const claude = join(w.home, ".claude", "skills");
    mkdirSync(claude, { recursive: true });
    chmodSync(claude, 0o555);
    try {
      const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code", "codex"], confirmed: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(existsSync(lockFile)).toBe(false);
      expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    } finally { chmodSync(claude, 0o755); }
  });
  it("keeps a healthy user install out of a project-scoped doctor", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const project = diagnose(adapters, surface, readRoots(surface), "project");
    expect(project.code, project.lines.join("\n")).toBe(EXIT.clean);
    expect(project.lines.join("\n")).not.toContain("stale:");
  });
});
