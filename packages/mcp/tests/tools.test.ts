import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  it("claims a parse only when a parse happened", async () => {
    const w = world(); // SKILL.md only, no manifest
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    await hub.call("hub_install", { path: w.skill, target: "codex" });
    const trust = ((await hub.call("hub_inspect", { name: w.name })).data as { trust: Record<string, { ok: boolean; evidence: string }> }).trust;
    expect(trust["format"]!.ok).toBe(false);
    expect(trust["format"]!.evidence).toContain("no manifest");
  });

  it("reports a refused install as refused, not as if the bytes landed", async () => {
    const w = world();
    const foreign = join(w.home, ".agents/skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# not the hub's");
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    const failed = await hub.call("hub_install", { path: w.skill, target: "codex" });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(2);
    expect(failed.data).not.toHaveProperty("installed");
    expect(failed.data).toHaveProperty("error");
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# not the hub's");
  });

  it("reports a refused update as refused, not as if the newer bytes landed", async () => {
    const w = world();
    const hub = createHubTools({ home: w.home, projectRoot: w.projectRoot });
    expect((await hub.call("hub_install", { path: w.skill, target: "codex" })).exit).toBe(0);
    rmSync(w.skill, { recursive: true, force: true }); // the source is gone: the reinstall fails before it writes
    const failed = await hub.call("hub_update", { name: w.name });
    expect(failed.ok).toBe(false);
    expect(failed.exit).toBe(5);
    expect(failed.data).not.toHaveProperty("updated");
    expect(failed.data).toHaveProperty("error");
    expect(readFileSync(join(w.home, ".agents/skills", w.name, "SKILL.md"), "utf8")).toBe("# demo");
  });
});
