import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "../src/claude-code.js";
import { codex } from "../src/codex.js";
import { adapters } from "../src/registry.js";

const enc = (s: string) => new TextEncoder().encode(s);
const artifact = (name: string) => ({ name, digest: "a".repeat(64), files: [{ path: "SKILL.md", mode: "file" as const, content: enc("# demo") }] });

/**
 * Every file below a root the test owns, as a path relative to that root. Walking the root rather than
 * trusting `m.dest` is the point: a row can declare the right base and still write beside it.
 */
const written = (root: string) =>
  readdirSync(root, { encoding: "utf8", recursive: true })
    .filter((p) => statSync(join(root, p)).isFile())
    .sort();

/**
 * The tree each registry row must leave under the root the test owns, in both scopes. Hand-written, and
 * deliberately not shared with `matrix.test.ts`: deriving it from `targets()` would assert only that the
 * row agrees with itself, and an edit to one table must not move the other.
 */
const SHAPE: Record<string, { user: string; project: string }> = {
  "claude-code": { user: ".claude/skills", project: ".claude/skills" },
  codex: { user: ".agents/skills", project: ".agents/skills" },
  cursor: { user: ".cursor/skills", project: ".cursor/skills" },
  opencode: { user: ".config/opencode/skills", project: ".opencode/skills" },
  dsh: { user: ".dsh/skills", project: ".dsh/skills" },
  "windsurf-devin": { user: ".config/devin/skills", project: ".devin/skills" },
  openhands: { user: ".agents/skills", project: ".agents/skills" },
};

describe("golden targets", () => {
  it("claude-code user scope", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const [t] = claudeCode.targets("user", { home });
    const m = await claudeCode.materialize(artifact("demo"), t!);
    expect(m.dest).toBe(join(home, ".claude", "skills", "demo"));
    expect(readFileSync(join(m.dest, "SKILL.md"), "utf8")).toBe("# demo");
    await claudeCode.dematerialize(m);
    expect(existsSync(m.dest)).toBe(false);
  });
  it("codex user scope", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const [t] = codex.targets("user", { home });
    const m = await codex.materialize(artifact("demo"), t!);
    expect(m.dest).toBe(join(home, ".agents", "skills", "demo"));
    expect(existsSync(join(m.dest, "SKILL.md"))).toBe(true);
  });
});

describe("golden written shape", () => {
  for (const row of adapters) {
    for (const scope of ["user", "project"] as const) {
      it(`${row.id} ${scope} scope writes only its own tree`, async () => {
        const roots = SHAPE[row.id];
        if (!roots) throw new Error(`no expected shape for the registry row ${row.id}: add its two roots to SHAPE`);
        const home = mkdtempSync(join(tmpdir(), "home-"));
        const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
        const root = scope === "user" ? home : projectRoot;
        const [t] = row.targets(scope, { home, projectRoot });
        const m = await row.materialize(artifact("demo"), t!);
        expect(written(root)).toEqual([join(roots[scope], "demo", "SKILL.md")]);
        await row.dematerialize(m);
      });
    }
  }
});
