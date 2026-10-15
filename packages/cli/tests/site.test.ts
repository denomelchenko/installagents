import { describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCli, EXIT } from "../src/index.js";
import { exportSite, serveSite } from "../src/site.js";

async function seeded() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  const lines: string[] = [];
  await runCli(["install", skill, "--target", "codex"], { home, projectRoot, out: (l) => lines.push(l) });
  return { home, projectRoot, skill };
}

describe("site", () => {
  it("exports a static site with llms.txt and per-artifact pages", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const { files } = exportSite(deps, out);
    expect(files).toContain("installed.html");
    expect(files).toContain("llms.txt");
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toContain("(skill)");
    expect(readFileSync(join(out, "installed.html"), "utf8")).not.toContain("<script");
    expect(files.some((f) => f.startsWith("a/") && f.endsWith(".json"))).toBe(true);
  });
  it("exports through the CLI verb", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist2-"));
    const lines: string[] = [];
    const exit = await runCli(["export", "--out", out], { ...deps, out: (l) => lines.push(l) });
    expect(exit).toBe(EXIT.clean);
    expect(lines.join("")).toContain("exported");
  });
  it("serves the same pages on loopback", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(url)).text();
    expect(html).toContain("installagents");
    await close();
    expect(EXIT.clean).toBe(0);
  });
});
