import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { diagnose, installArtifact, installServer, matrixRows, readRoots, remove } from "../src/usecases.js";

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
});
