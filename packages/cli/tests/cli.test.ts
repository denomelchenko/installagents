import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXIT, runCli } from "../src/index.js";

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

describe("cli", () => {
  it("installs, verifies, lists, detects drift and removes", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("installed");
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const rows = JSON.parse(w.lines.join("\n")) as { name: string; harness: string; origin: string }[];
    const mine = rows.filter((r) => r.name === w.name);
    expect(mine.length).toBe(3); // claude-code + codex + openhands all read the same .agents/skills bytes
    expect(mine.every((r) => r.origin === "hub")).toBe(true);
    writeFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "# changed");
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.clean);
  });
});
