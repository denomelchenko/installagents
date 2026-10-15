import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHubTools, TOOLS } from "../src/tools.js";

function world() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()! };
}

describe("mcp tools", () => {
  it("exposes eight router-style tools", () => {
    expect(TOOLS).toHaveLength(8);
    expect(TOOLS.every((t) => t.description.startsWith("Call this"))).toBe(true);
  });
  it("installs, searches, inspects with trust axes, lists and verifies", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const install = await hub.call("hub_install", { path: w.skill, target: "codex,claude-code" });
    expect(install.exit).toBe(0);
    const search = await hub.call("hub_search", { query: w.name.slice(0, 6) });
    expect((search.data as { name: string }[]).some((r) => r.name === w.name)).toBe(true);
    const inspect = await hub.call("hub_inspect", { name: w.name });
    const trust = (inspect.data as { trust: Record<string, { ok: boolean }> }).trust;
    expect(Object.keys(trust)).toEqual(["format", "provenance", "scanned", "signed"]);
    expect(trust["scanned"]!.ok).toBe(false);
    expect((await hub.call("hub_list")).exit).toBe(0);
    expect((await hub.call("hub_verify")).exit).toBe(0);
  });
});
