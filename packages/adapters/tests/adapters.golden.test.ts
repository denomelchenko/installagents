import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeCode } from "../src/claude-code.js";
import { codex } from "../src/codex.js";

const enc = (s: string) => new TextEncoder().encode(s);
const artifact = (name: string) => ({ name, digest: "a".repeat(64), files: [{ path: "SKILL.md", mode: "file" as const, content: enc("# demo") }] });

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
