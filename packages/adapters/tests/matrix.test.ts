import { describe, expect, it } from "vitest";
import { adapters } from "../src/registry.js";

const expected: Record<string, string> = {
  "claude-code": ".claude/skills",
  codex: ".agents/skills",
  cursor: ".cursor/skills",
  opencode: ".config/opencode/skills",
  dsh: ".dsh/skills",
  "windsurf-devin": ".config/devin/skills",
  openhands: ".agents/skills",
};

describe("adapter matrix", () => {
  it("covers seven harnesses", () => {
    expect(adapters.map((a) => a.id).sort()).toEqual(Object.keys(expected).sort());
  });
  for (const [id, dir] of Object.entries(expected)) {
    it(`${id} user target ends with ${dir}`, () => {
      const a = adapters.find((x) => x.id === id)!;
      expect(a.targets("user", { home: "/home/u" })[0]!.base).toBe(`/home/u/${dir}`);
    });
  }
});
