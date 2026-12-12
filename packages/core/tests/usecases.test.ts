import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { installArtifact } from "../src/usecases.js";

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
