import { describe, expect, it } from "vitest";
import { artifactPage, catalogPage, doctorPage, installedPage, jsonLd, llmsTxt, overviewPage, renderPage } from "../src/render.js";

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
    expect(html).toContain("node dist/cli/src/bin.js install /tmp/demo --target codex");
  });
  it("emits llms.txt and JSON-LD", () => {
    expect(llmsTxt([entry])).toContain("demo (skill)");
    expect(JSON.parse(jsonLd(entry)).identifier).toBe(entry.digest);
  });
});

describe("catalogue, doctor and the dispatcher", () => {
  it("catalogue lists what is available to install, without scripts", () => {
    const html = catalogPage([entry]);
    expect(html).toContain("demo");
    expect(html).toContain("skill");
    expect(html).toContain(entry.digest.slice(0, 12));
    expect(html).not.toContain("<script");
  });

  it("doctor lists only what needs repair, and says so when nothing does", () => {
    const html = doctorPage([row, { ...row, name: "clean", state: "copy" }]);
    expect(html).toContain("demo");
    expect(html).toContain("drift");
    expect(html).not.toContain("clean");
    expect(html).not.toContain("<script");
    expect(doctorPage([{ ...row, name: "clean", state: "copy" }])).toContain("Nothing to repair");
  });

  it("dispatcher returns the right page per name and states an unknown one", () => {
    expect(renderPage("overview", { rows: [row] })).toContain("installagents");
    expect(renderPage("installed", { rows: [row] })).toContain("Installed");
    expect(renderPage("catalog", { entries: [entry] })).toContain("demo");
    expect(renderPage("artifact", { entry, trust: { format: { ok: true, evidence: "e1" } } })).toContain("node dist/cli/src/bin.js install /tmp/demo --target codex");
    expect(renderPage("doctor", { rows: [row] })).toContain("Doctor");
    expect(renderPage("artifact", {})).toContain("No artifact was given");
    const unknown = renderPage("zebra", { rows: [row] });
    expect(unknown).toContain("zebra");
    expect(unknown).toContain("overview, installed, catalog, artifact, doctor");
    for (const name of ["overview", "installed", "catalog", "artifact", "doctor", "zebra"]) {
      expect(renderPage(name, { rows: [row], entries: [entry], entry, trust: {} })).not.toContain("<script");
    }
  });
});
