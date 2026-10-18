import { describe, expect, it } from "vitest";
import { adapters } from "../src/registry.js";

const CONFORMANCE = ["declared", "structurally-compatible"] as const;

/**
 * Both roots every row must reach. The project half is the one no test asserted before this file
 * grew it: user-only coverage cannot see a row whose `projectDir` points somewhere the harness does
 * not read, because a project install simply lands in the wrong directory and nothing complains.
 */
const expected: Record<string, { user: string; project: string }> = {
  "claude-code": { user: ".claude/skills", project: ".claude/skills" },
  codex: { user: ".agents/skills", project: ".agents/skills" },
  cursor: { user: ".cursor/skills", project: ".cursor/skills" },
  opencode: { user: ".config/opencode/skills", project: ".opencode/skills" },
  dsh: { user: ".dsh/skills", project: ".dsh/skills" },
  "windsurf-devin": { user: ".config/devin/skills", project: ".devin/skills" },
  openhands: { user: ".agents/skills", project: ".agents/skills" },
};

const byId = (id: string) => adapters.find((a) => a.id === id)!;

describe("adapter matrix", () => {
  it("covers seven harnesses", () => {
    expect(adapters.map((a) => a.id).sort()).toEqual(Object.keys(expected).sort());
  });

  for (const [id, roots] of Object.entries(expected)) {
    it(`${id} user target ends with ${roots.user}`, () => {
      expect(byId(id).targets("user", { home: "/home/u" })[0]!.base).toBe(`/home/u/${roots.user}`);
    });
    it(`${id} project target ends with ${roots.project}`, () => {
      expect(byId(id).targets("project", { home: "/home/u", projectRoot: "/proj" })[0]!.base).toBe(`/proj/${roots.project}`);
    });
  }

  // AGENTS.md §Constraints: "Every adapter row carries the URL of its primary source in code; a row
  // without it is not accepted." The field lives on `Adapter` precisely so this can be asserted —
  // before it did, the rule was unenforceable and D-7 was found by a human reading the file.
  for (const id of Object.keys(expected)) {
    it(`${id} carries an https primary source`, () => {
      expect(byId(id).sourceUrl).toMatch(/^https:\/\//);
    });
    it(`${id} conforms inside the closed set`, () => {
      expect(CONFORMANCE).toContain(byId(id).conformance);
    });
  }

  it("cites a source of its own for every row", () => {
    // Seven rows, seven documents: catches the copy-paste that a shape-only check would pass.
    expect(new Set(adapters.map((a) => a.sourceUrl)).size).toBe(adapters.length);
  });

  it("marks dsh, and only dsh, as structurally compatible", () => {
    // OP-1: dsh is never claimed as supporting Agent Skills. It reaches the same roots and file
    // shape, but its harness does not declare the layout the hub materializes.
    expect(adapters.filter((a) => a.conformance === "structurally-compatible").map((a) => a.id)).toEqual(["dsh"]);
    expect(adapters.filter((a) => a.conformance === "declared").length).toBe(6);
  });
});
