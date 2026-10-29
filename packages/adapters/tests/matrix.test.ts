import { describe, expect, it } from "vitest";
import { adapterById, adapters } from "../src/registry.js";
import type { McpServer } from "../../core/src/manifest.js";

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

describe("MCP config targets", () => {
  const server: McpServer = { command: "node", args: ["server.js"], env: { LOG: "debug" } };
  const opts = { home: "/home/u", projectRoot: "/work/p" };
  const five = ["claude-code", "codex", "cursor", "opencode", "windsurf-devin"];

  it("declares a user and a project file on the five documented rows", () => {
    const files = five.map((id) => {
      const adapter = adapterById(id)!;
      const user = adapter.config!("user", opts);
      const project = adapter.config!("project", opts);
      expect(user?.file.startsWith("/home/u/")).toBe(true);
      expect(project?.file.startsWith("/work/p/")).toBe(true);
      return [id, user!.file, project!.file];
    });
    expect(files).toEqual([
      ["claude-code", "/home/u/.claude.json", "/work/p/.mcp.json"],
      ["codex", "/home/u/.codex/config.toml", "/work/p/.codex/config.toml"],
      ["cursor", "/home/u/.cursor/mcp.json", "/work/p/.cursor/mcp.json"],
      ["opencode", "/home/u/.config/opencode/opencode.json", "/work/p/opencode.json"],
      ["windsurf-devin", "/home/u/.config/devin/mcp_config.json", "/work/p/.devin/mcp_config.json"],
    ]);
  });
  it("declares none on the two rows with no documented file", () => {
    for (const id of ["openhands", "dsh"]) expect(adapterById(id)!.config!("user", opts)).toBeNull();
  });
  it("shapes each entry the way the vendor documents it", () => {
    expect(adapterById("claude-code")!.config!("user", opts)!.entry(server)).toEqual(server);
    expect(adapterById("codex")!.config!("user", opts)!.entry(server)).toEqual(server);
    expect(adapterById("windsurf-devin")!.config!("user", opts)!.entry(server)).toEqual(server);
    expect(adapterById("cursor")!.config!("user", opts)!.entry(server)).toEqual({ type: "stdio", ...server });
    expect(adapterById("opencode")!.config!("user", opts)!.entry(server)).toEqual({
      type: "local", command: ["node", "server.js"], environment: { LOG: "debug" },
    });
  });
  it("cites an https primary source on every config target", () => {
    const urls = five.map((id) => adapterById(id)!.config!("user", opts)!.sourceUrl);
    expect(urls.every((url) => url.startsWith("https://"))).toBe(true);
    expect(new Set(urls).size).toBe(5);
  });
});
