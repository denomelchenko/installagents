import { describe, expect, it } from "vitest";
import {
  artifactPage,
  catalogPage,
  doctorPage,
  installedPage,
  jsonLd,
  llmsTxt,
  notFoundPage,
  overviewPage,
  renderPage,
  stateErrorPage,
} from "../src/render.js";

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
    expect(html).toContain("node dist/cli/src/bin.js install &lt;path/to/artifact&gt; --target codex");
  });

  // Finding 14: a lock's `ref` is never a shell command. The Reference row still prints it, as
  // escaped text in a data row, which is not something the page asks a reader to run.
  it("never prints a lock reference inside a shell command", () => {
    const trust = { format: { ok: true, evidence: "e1" } };
    const hostile = { ...entry, ref: "$(touch /tmp/pwned)" };
    const html = artifactPage(hostile, trust, { mode: "exported", home: "/Users/someone" });
    const command = /<pre class="command">([\s\S]*?)<\/pre>/.exec(html)?.[1] ?? "";
    expect(command).not.toContain("$(touch /tmp/pwned)");
    expect(command).not.toContain("/Users/someone");
    expect(command).toContain("&lt;path/to/artifact&gt;");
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

  // The catalog said what it lists but never what it is: a served page over a live lock and an
  // exported snapshot are different things, and a reader who cannot tell them apart is being misled
  // (docs/DESIGN.md section 8.3, finding 3).
  it("says what the catalog is, in both modes", () => {
    expect(catalogPage([entry], { mode: "served" })).toContain("Read from this machine's install lock.");
    expect(catalogPage([entry], { mode: "exported" })).toContain("A snapshot taken by the machine that exported this site.");
    expect(catalogPage([], { mode: "exported" })).toContain("The export carries only what the exporting machine has installed.");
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
    expect(renderPage("artifact", { entry, trust: { format: { ok: true, evidence: "e1" } } })).toContain("node dist/cli/src/bin.js install &lt;path/to/artifact&gt; --target codex");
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

// F-3 and F-6: a document's links must resolve from the address that document is actually delivered
// at. This is the class the delivered revision shipped — a call site passing the wrong `depth`, which
// put the artifact card's links one directory too high, and root-absolute links in every exported
// page, which break the moment the site is hosted under a project path.
describe("every document's links resolve from its own address", () => {
  // What each delivery actually contains, as the address a browser would ask for. The exported site
  // is mounted under a project path here, which is the case a root-absolute link cannot survive.
  const MOUNT = "/repo";
  const EXPORTED = new Set(
    ["/", "/catalog.html", "/installed.html", "/llms.txt", "/a/demo.html", "/a/demo.json"].map((p) => `${MOUNT}${p === "/" ? "/" : p}`),
  );
  const SERVED = new Set(["/", "/catalog.html", "/installed.html", "/llms.txt", "/doctor.html", "/a/demo.html", "/a/demo.json"]);

  const linksOf = (html: string, from: string): { raw: string; resolved: string }[] => {
    const refs = [...html.matchAll(/(?:href|src|action)="([^"]*)"/g)].map((m) => m[1] ?? "");
    return refs
      .filter((r) => r && !r.startsWith("#") && !/^[a-z]+:/i.test(r))
      .map((raw) => ({ raw, resolved: new URL(raw, from).pathname }));
  };

  // Exported addresses: what `exportSite` writes, and where each file sits.
  const exported: ReadonlyArray<readonly [string, string, string]> = [
    ["index.html", `https://host${MOUNT}/index.html`, overviewPage([row], "exported")],
    ["installed.html", `https://host${MOUNT}/installed.html`, installedPage([row], { mode: "exported" })],
    ["catalog.html", `https://host${MOUNT}/catalog.html`, catalogPage([entry], { mode: "exported" })],
    ["a/demo.html", `https://host${MOUNT}/a/demo.html`, artifactPage(entry, { format: { ok: true, evidence: "e" } }, { mode: "exported" })],
  ];

  for (const [name, address, html] of exported) {
    it(`${name} resolves every link under a project path, and carries none that is root-absolute`, () => {
      const links = linksOf(html, address);
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) {
        // Root-absolute would be "/catalog.html": it escapes the project path the site sits under.
        expect(link.raw.startsWith("/")).toBe(false);
        expect(EXPORTED.has(link.resolved)).toBe(true);
      }
    });
  }

  // Served addresses, including the documents reached through the dispatcher.
  const served: ReadonlyArray<readonly [string, string, string]> = [
    ["overview", "https://host/index.html", overviewPage([row], "served")],
    ["installed", "https://host/installed.html", installedPage([row], { mode: "served" })],
    ["catalog", "https://host/catalog.html", catalogPage([entry], { mode: "served" })],
    ["doctor", "https://host/doctor.html", doctorPage([row], { mode: "served" })],
    ["artifact", "https://host/a/demo.html", artifactPage(entry, {}, { mode: "served", rows: [row] })],
    ["no entry", "https://host/a/demo.html", renderPage("artifact", {})],
    ["unknown name", "https://host/index.html", renderPage("zebra", {})],
  ];

  for (const [name, address, html] of served) {
    it(`served ${name} resolves every link from ${new URL(address).pathname}`, () => {
      const links = linksOf(html, address);
      expect(links.length).toBeGreaterThan(0);
      for (const link of links) expect(SERVED.has(link.resolved)).toBe(true);
    });
  }

  // The two error documents answer addresses with no common depth, so they are resolved from three.
  for (const [name, html] of [["the 404", notFoundPage("served")], ["the state-error document", stateErrorPage("boom", "served")]] as const) {
    it(`${name} resolves from a root address and from under /a/`, () => {
      for (const address of ["https://host/x.html", "https://host/a/x.html", "https://host/a/b/x.html"]) {
        const links = linksOf(html, address);
        expect(links.length).toBeGreaterThan(0);
        expect(links.every((l) => SERVED.has(l.resolved))).toBe(true);
      }
    });
  }
});
