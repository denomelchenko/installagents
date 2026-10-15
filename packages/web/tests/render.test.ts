import { describe, expect, it } from "vitest";
import { artifactPage, installedPage, jsonLd, llmsTxt, overviewPage } from "../src/render.js";

const row = { name: "demo", harness: "codex", path: "/h/.agents/skills/demo", state: "drift" as const, origin: "hub" as const };
const entry = { name: "demo", kind: "skill" as const, source: "local", ref: "/tmp/demo", digest: "a".repeat(64), licenseSource: "unknown" as const, targets: ["codex"], renderVersion: 1 };

describe("render", () => {
  it("renders without any script tag", () => {
    expect(installedPage([row])).not.toContain("<script");
    expect(overviewPage([row])).toContain("drifted");
  });
  it("marks foreign artifacts and drift", () => {
    const html = installedPage([row, { ...row, name: "other", origin: "foreign", state: "copy" }]);
    expect(html).toContain("not ours");
    expect(html).toContain("drift");
  });
  it("shows trust axes with evidence, never a single badge", () => {
    const html = artifactPage(entry, { format: { ok: true, evidence: "e1" }, scanned: { ok: false, evidence: "e2" } });
    expect(html).toContain("e1"); expect(html).toContain("e2");
    expect(html).toContain("npx installagents add demo");
  });
  it("emits llms.txt and JSON-LD", () => {
    expect(llmsTxt([entry])).toContain("demo (skill)");
    expect(JSON.parse(jsonLd(entry)).identifier).toBe(entry.digest);
  });
});
