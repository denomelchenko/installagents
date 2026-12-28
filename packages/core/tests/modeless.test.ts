import { describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { installArtifact, readRoots, remove, repair, updateArtifact, verify } from "../src/usecases.js";

// An exFAT or FAT mount: every file under a `.agents` directory reads executable, whatever mode it was given.
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const statSync = ((path: string, options?: never) => {
    const stats = fs.statSync(path, options) as import("node:fs").Stats | undefined;
    if (stats?.isFile() && String(path).includes("/.agents/")) stats.mode |= 0o100;
    return stats;
  }) as typeof fs.statSync;
  return { ...fs, statSync, default: { ...fs, statSync } };
});

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "modeless-"));
  const src = join(root, "src");
  mkdirSync(src);
  writeFileSync(join(src, "SKILL.md"), "# demo");
  writeFileSync(join(src, "run.sh"), "#!/bin/sh\n");
  return { surface: { home: join(root, "home"), projectRoot: join(root, "project") }, src };
};

describe("a skills directory that does not keep modes (D-46)", () => {
  it.each(["no", "every"])("installs, verifies, updates, repairs and removes a source with %s file executable", async (which) => {
    const { surface, src } = world();
    if (which === "every") for (const name of ["SKILL.md", "run.sh"]) chmodSync(join(src, name), 0o755);
    const installed = await installArtifact(adapters, surface, "user", { dir: src, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    expect((await updateArtifact(adapters, surface, "user", { name: "demo", approved: true })).update?.unchanged).toBe(true);
    expect((await repair(adapters, surface, "user", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await remove(adapters, surface, "user", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
  });

  it("refuses a source where only some files are executable, says why and leaves nothing behind", async () => {
    const { surface, src } = world();
    chmodSync(join(src, "run.sh"), 0o755);
    const answer = await installArtifact(adapters, surface, "user", { dir: src, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("does not keep the executable bit, and demo has files that need it");
    const skills = join(surface.home, ".agents", "skills");
    expect(existsSync(skills) ? readdirSync(skills) : []).toEqual([]);
    expect(readRoots(surface).locks.user?.entries ?? []).toEqual([]);
  });
});
