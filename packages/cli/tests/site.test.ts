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

  // D-10, first half, at the level the source owns: `serveSite`'s promise settles when the socket
  // is bound, and the server must keep answering afterwards — until it is closed, when the port
  // refuses. (This test was green before the fix: the defect lived in `bin.ts`, not in the server.
  // The entry decision is locked in cli.test.ts; the built bin is hand-run.)
  it("keeps answering after the promise resolves, and stops when closed", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const first = await fetch(url);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("installagents");
    const second = await fetch(new URL("/installed.html", url));
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("demo");
    await close();
    await expect(fetch(url)).rejects.toThrow();
  });
});
