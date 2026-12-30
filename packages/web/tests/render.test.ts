import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  artifactPage,
  catalogJson,
  catalogPage,
  doctorPage,
  installedPage,
  journalPage,
  jsonLd,
  llmsTxt,
  notFoundPage,
  overviewPage,
  robotsTxt,
  sitemapXml,
  stateErrorPage,
} from "../src/render.js";

/** The repository root, for the absence case below: a deleted facade stays deleted. */
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const row = { name: "demo", harness: "codex", path: "/h/.agents/skills/demo", state: "drift" as const, origin: "hub" as const, kind: "skill" as const };
const entry = { name: "demo", kind: "skill" as const, source: "local", ref: "/tmp/demo", digest: "a".repeat(64), licenseSource: "unknown" as const, targets: ["codex"], renderVersion: 1 };

describe("render", () => {
  it("renders without any script tag", () => {
    expect(installedPage([row])).not.toContain("<script");
    expect(overviewPage([row])).toContain("drifted");
  });
  // D-215: the overview must not claim a validator run or a revision check the code does not make.
  it("claims only the evidence the pages carry (D-215)", () => {
    expect(overviewPage([])).not.toMatch(/validator|the revision and the licence/);
  });
  // D-39: a deleted recorded file is a row the doctor page lists, so the hero has to count it —
  // otherwise the first number a reader sees points at a page that disagrees with it.
  it("counts a missing row in the hero, as the doctor page lists it", () => {
    const gone = { ...row, name: "gone", state: "missing" as const };
    expect(overviewPage([gone])).toContain("1 artifact, 1 harness, 1 drifted");
    expect(doctorPage([gone])).toContain("gone");
  });

  it("marks foreign artifacts and drift", () => {
    const html = installedPage([row, { ...row, name: "other", origin: "foreign", state: "copy" }]);
    expect(html).toContain("not ours");
    expect(html).toContain("drift");
  });
  it("shows trust axes with evidence, never a single badge", () => {
    const html = artifactPage(entry, { format: { ok: true, evidence: "e1" }, scanned: { ok: false, evidence: "e2" } });
    expect(html).toContain("e1"); expect(html).toContain("e2");
    // D-28: the printed command runs as printed, so it carries the flag the CLI now requires.
    expect(html).toContain("installagents install &lt;path/to/artifact&gt; --target codex --confirm");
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
    expect(llmsTxt([entry])).toContain("[demo](./a/demo.html) (skill)");
    expect(JSON.parse(jsonLd(entry)).identifier).toBe(entry.digest);
  });
});

describe("installed-package commands on every page", () => {
  it("renders no served or exported page with a checkout path or checkout wording", () => {
    const trust = { format: { ok: true, evidence: "e1" } };
    const documents = [
      overviewPage([row], "served"),
      overviewPage([row], "exported"),
      installedPage([row], { mode: "served" }),
      installedPage([row], { mode: "exported" }),
      installedPage([], { mode: "served" }),
      installedPage([], { mode: "exported" }),
      catalogPage([entry], { mode: "served" }),
      catalogPage([entry], { mode: "exported" }),
      catalogPage([], { mode: "served" }),
      catalogPage([], { mode: "exported" }),
      artifactPage(entry, trust, { mode: "served" }),
      artifactPage(entry, trust, { mode: "exported" }),
      doctorPage([row], { mode: "served" }),
      doctorPage([], { mode: "served" }),
      journalPage([], { mode: "served" }),
      journalPage([], { mode: "exported" }),
      notFoundPage("served"),
      notFoundPage("exported"),
      stateErrorPage("boom", "served"),
    ];
    for (const html of documents) {
      for (const banned of ["dist/cli", "dist/mcp", "checkout"]) {
        expect(html).not.toContain(banned);
      }
    }
  });
});

describe("catalogue, doctor and the page functions", () => {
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

  it("doctor lists only what needs repair, and says when no row is failing", () => {
    const html = doctorPage([row, { ...row, name: "clean", state: "copy" }]);
    expect(html).toContain("demo");
    expect(html).toContain("drift");
    expect(html).not.toContain("clean");
    expect(html).not.toContain("<script");
    const empty = doctorPage([{ ...row, name: "clean", state: "copy" }]);
    expect(empty).toContain("No row is failing");
    expect(empty).toContain("This page lists failing rows only; doctor checks the rest.");
    expect(empty).toContain("installagents doctor");
  });

  it("says the project state was skipped and that no row is failing", () => {
    const skipped = "/p/.installagents/state.json";
    const empty = doctorPage([], { skipped });
    expect(empty).toContain("Project state not checked");
    expect(empty).toContain(skipped);
    expect(empty).toContain("No row is failing");
    expect(empty).toContain("installagents doctor");
    expect(empty).toContain("Installed matrix");
    const failing = doctorPage([{ ...row, scope: "user" }], { skipped });
    expect(failing).toContain("demo");
    expect(failing).toContain("Project state not checked");
    const plain = doctorPage([]);
    expect(plain).toContain("No row is failing");
    expect(plain).not.toContain("Project state not checked");
  });

  it("names the skipped state file as missing or untrusted and prints verify", () => {
    const skipped = "/p/.installagents/state.json";
    const html = doctorPage([], { skipped });
    expect(html).toContain("/p/.installagents/state.json is missing or untrusted, so this page says nothing about the project.");
    expect(html).toContain("installagents verify");
  });

  it("names unverified project entries and still says no row is failing", () => {
    const only = doctorPage([], { notes: ["not verified: mate at /p"] });
    expect(only).toContain("Not verified");
    expect(only).toContain("mate");
    expect(only).toContain("No row is failing");
    const both = doctorPage([row], { notes: ["not verified: mate at /p"] });
    expect(both).toContain("demo");
    expect(both).toContain("Not verified");
    expect(both).toContain("mate");
    expect(both).not.toContain("No row is failing");
  });

  it("leaves out project rows when the project state was skipped", () => {
    const skipped = "/p/.installagents/state.json";
    const projectRow = { ...row, name: "alpha", scope: "project" as const };
    const userRow = { ...row, name: "beta", scope: "user" as const };
    const html = doctorPage([projectRow, userRow], { skipped });
    expect(html).toContain("Project state not checked");
    expect(html).toContain("beta");
    expect(html).not.toContain("alpha");
  });

  // D-79: a failing hub row on the doctor page names the doctor command that reports it, never a
  // computed repair command, its --force form or its unproven note; a row the hub did not install
  // keeps its note.
  it("prints the doctor command on the doctor page and no repair command or --force (D-79)", () => {
    const html = doctorPage([row, { ...row, name: "other", origin: "foreign" as const }]);
    expect(html).toContain("the hub did not install this");
    expect(html).not.toContain("repair other");
    expect(html).not.toContain("repair demo");
    expect(html).not.toContain("--force");
    expect(html).not.toContain("cannot prove");
    expect(html).toContain("installagents doctor");
    expect(html).not.toContain("install &lt;path/to/artifact&gt; --target codex --confirm");
    const proven = doctorPage([{ ...row, proven: true }]);
    expect(proven).toContain("installagents doctor");
    expect(proven).not.toContain("repair demo");
    expect(proven).not.toContain("--force");
  });

  // D-11, answered "delete": the page functions are the whole surface. The six page cases above are
  // what it certifies, so this checks the absence instead of re-testing them through a dispatcher that
  // existed only for tests (Phase B plan, Task 7, Step 2).
  it("exports every page through the page functions, with no test-only dispatcher", () => {
    const source = readFileSync(join(root, "packages/web/src/render.ts"), "utf8");
    expect(source).not.toContain("export function renderPage(");
  });
});

// The journal is a page of data the hub wrote, so a line is only as safe as the renderer: the
// writer's own name rule forbids `<`, and the page still escapes what it is handed, because a
// renderer that trusts its input is one refactor away from printing a line as markup (contract §6.17).
describe("the journal page", () => {
  const event = {
    v: 1 as const,
    at: "2026-12-12T10:00:00.000Z",
    verb: "install" as const,
    name: "<img src=x onerror=alert(1)>",
    scope: "user" as const,
    by: "cli" as const,
    result: "ok" as const,
    targets: ["<b>"],
  };

  it("escapes a name and a target instead of printing markup", () => {
    const html = journalPage([event]);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;img");
    expect(html).toContain("&lt;b&gt;");
  });

  it("states the empty trail rather than an empty table", () => {
    const html = journalPage([]);
    expect(html).toContain("The journal holds no events.");
    expect(html).not.toContain("<table>");
    expect(html).not.toContain("<script");
  });

  it("says the window and the count it read", () => {
    const html = journalPage([{ ...event, name: "demo" }, { ...event, at: "2026-12-12T11:00:00.000Z", name: "demo", verb: "remove" as const }]);
    expect(html).toContain("The last 2 events, since 2026-12-12T10:00:00.000Z.");
    // Newest first: the remove line above the install line.
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
    expect(body.indexOf("remove")).toBeLessThan(body.indexOf("install"));
  });

  it("states the true total when only the newest page is shown", () => {
    const html = journalPage([event, { ...event, at: "2026-12-12T11:00:00.000Z", name: "demo", verb: "remove" as const }], { mode: "exported", total: 250 });
    expect(html).toContain("Showing the newest 2 of 250 events, since 2026-12-12T10:00:00.000Z.");
    expect(html).not.toContain("The last 2 events");
    expect(journalPage([event], { mode: "served", total: 1 })).toContain("The last 1 event, since 2026-12-12T10:00:00.000Z.");
  });
});

// Finding 17: the export said nothing about itself to a crawler or a link preview, and llms.txt was
// a list of bare names. Every document now states one sentence and its own address, and the index
// links each artifact to its card (found by the full audit).
describe("discovery: a description, a canonical, an index with links", () => {
  it("lists an entry whose kind the vocabulary does not know, because the count line counts it", () => {
    const runner = { ...entry, name: "runner", kind: "agent" } as unknown as typeof entry;
    const html = catalogPage([runner], { mode: "exported" });
    expect(html).toContain("1 artifact matches.");
    expect(html).toContain("runner");
    expect(html).toContain(">agent<");
  });

  it("redacts a reference outside home to a fixed marker when home is only a string prefix", () => {
    const local = { ...entry, source: "local" as const, ref: "/Users/denys/skill" };
    const outside = artifactPage(local, {}, { mode: "exported", home: "/Users/den" });
    expect(outside).toContain("(external path)");
    expect(outside).not.toContain("/Users/denys/skill");
    expect(outside).not.toContain("~ys/skill");
    // The rule still shortens a reference home really contains, or the fix would have deleted it.
    expect(artifactPage(local, {}, { mode: "exported", home: "/Users/denys" })).toContain("~/skill");
  });

  it("hides the exporting project root from exported paths, and keeps it when served", () => {
    const projectRow = { ...row, path: "/work/proj/.agents/skills/demo" };
    const exported = installedPage([projectRow], { mode: "exported", home: "/Users/denys", projectRoot: "/work/proj" });
    expect(exported).toContain("./.agents/skills/demo");
    expect(exported).not.toContain("/work/proj");
    const served = installedPage([projectRow], { mode: "served", home: "/Users/denys", projectRoot: "/work/proj" });
    expect(served).toContain("/work/proj/.agents/skills/demo");
    // A sibling directory sharing the prefix is not inside the project root.
    const sibling = installedPage([{ ...projectRow, path: "/work/proj-other/.agents/skills/demo" }], { mode: "exported", home: "/Users/denys", projectRoot: "/work/proj" });
    expect(sibling).toContain("(external path)");
    expect(sibling).not.toContain("/work/proj-other/.agents/skills/demo");
  });

  it("shows the journal events recorded for an artifact, newest first, and the placeholder only when none exist", () => {
    const event = {
      v: 1 as const, at: "2026-12-12T10:00:00.000Z", verb: "install" as const, name: "demo", scope: "user" as const,
      by: "cli" as const, result: "ok" as const, targets: ["codex"],
    };
    const other = { ...event, name: "other", at: "2026-12-12T11:00:00.000Z" };
    const newer = { ...event, verb: "remove" as const, at: "2026-12-12T12:00:00.000Z", targets: [] as string[] };
    const html = artifactPage(entry, {}, { mode: "served", events: [event, other, newer] });
    expect(html).not.toContain("Nothing has been recorded for this artifact yet.");
    expect(html).toContain("History");
    expect(html).toContain("2026-12-12T12:00:00.000Z");
    expect(html).toContain("2026-12-12T10:00:00.000Z");
    expect(html).not.toContain("2026-12-12T11:00:00.000Z");
    expect(html.indexOf("2026-12-12T12:00:00.000Z")).toBeLessThan(html.indexOf("2026-12-12T10:00:00.000Z"));
    expect(html).toContain("<span>none</span>");
    expect(artifactPage(entry, {}, { mode: "served" })).toContain("Nothing has been recorded for this artifact yet.");
  });

  it("omits History from a default export, including the empty claim, and includes it on journal opt-in", () => {
    const event = { v: 1 as const, at: "2026-12-12T10:00:00.000Z", verb: "install" as const, name: "demo", scope: "user" as const, by: "cli" as const, result: "ok" as const, targets: ["codex"] };
    const plain = artifactPage(entry, {}, { mode: "exported", events: [event] });
    expect(plain).not.toContain("History");
    expect(plain).not.toContain("Nothing has been recorded for this artifact yet.");
    expect(plain).not.toContain("2026-12-12T10:00:00.000Z");
    const optIn = artifactPage(entry, {}, { mode: "exported", events: [event], includeJournal: true });
    expect(optIn).toContain("History");
    expect(optIn).toContain("2026-12-12T10:00:00.000Z");
  });

  it("caps artifact History at the newest 100 events and states the true total", () => {
    const events = Array.from({ length: 105 }, (_, i) => ({
      v: 1 as const, at: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(), verb: "install" as const, name: "demo", scope: "user" as const, by: "cli" as const, result: "ok" as const, targets: ["codex"],
    }));
    const html = artifactPage(entry, {}, { mode: "served", events });
    const rows = [...(/<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "").matchAll(/<tr>/g)].length;
    expect(rows).toBe(100);
    expect(html).toContain("newest 100 of 105");
    expect(html.indexOf("2026-01-01T00:01:44.000Z")).toBeLessThan(html.indexOf("2026-01-01T00:00:05.000Z"));
    expect(html).not.toContain("2026-01-01T00:00:04.000Z");
  });

  it("redacts untrusted exported evidence, licence and reference but keeps served evidence verbatim", () => {
    const ctx = { home: "/Users/den" };
    const hostile = {
      ...entry, ref: "/Users/alice/secret", license: "see /home/bob/LICENSE",
    };
    const trust = { format: { ok: true, evidence: "read C:\\Users\\alice\\x and \\\\server\\share\\y" }, scanned: { ok: false, evidence: "checked /Users/alice/notes" } };
    const exported = artifactPage(hostile, trust, { mode: "exported", ...ctx });
    for (const leak of ["/Users/alice", "/home/bob", "C:\\Users", "\\\\server\\share"]) expect(exported, leak).not.toContain(leak);
    expect(exported).toContain("(external path)");
    const served = artifactPage(hostile, trust, { mode: "served" });
    expect(served).toContain("C:\\Users\\alice\\x");
  });

  it("describes every page and links the catalog from llms.txt", () => {
    const html = catalogPage([entry], { mode: "exported" });
    expect(html).toContain('<meta name="description"');
    expect(html).toContain('<link rel="canonical"');
    const txt = llmsTxt([entry]);
    expect(txt.startsWith("# ")).toBe(true);
    expect(txt).toContain(`(./a/${entry.name}.html)`);
  });

  it("names its own address in the form its delivery uses", () => {
    // Exported: a file in a directory, opened from disk or hosted under a project path.
    expect(catalogPage([entry], { mode: "exported" })).toContain('<link rel="canonical" href="./catalog.html">');
    expect(overviewPage([], "exported")).toContain('<link rel="canonical" href="./index.html">');
    expect(artifactPage(entry, {}, { mode: "exported" })).toContain('<link rel="canonical" href="./demo.html">');
    // The exported 404 is a file at the site root, so its own address is relative too.
    expect(notFoundPage("exported")).toContain('<link rel="canonical" href="./404.html">');
    // Served: the console's own address for the same page, and the root for the overview.
    expect(overviewPage([], "served")).toContain('<link rel="canonical" href="./">');
    expect(installedPage([], { mode: "served" })).toContain('<link rel="canonical" href="./installed.html">');
    // The two documents answered at whatever address was asked cannot be relative (see `absoluteLinks`).
    expect(notFoundPage("served")).toContain('<link rel="canonical" href="/404.html">');
    expect(stateErrorPage("boom", "served")).toContain('<link rel="canonical" href="/">');
  });

  it("gives every document a description and a canonical, in every mode it has", () => {
    const documents = [
      overviewPage([row], "served"),
      overviewPage([row], "exported"),
      installedPage([row], { mode: "served" }),
      installedPage([row], { mode: "exported" }),
      catalogPage([entry], { mode: "served" }),
      catalogPage([entry], { mode: "exported" }),
      artifactPage(entry, {}, { mode: "served" }),
      artifactPage(entry, {}, { mode: "exported" }),
      doctorPage([row], { mode: "served" }),
      journalPage([], { mode: "served" }),
      journalPage([], { mode: "exported" }),
      notFoundPage("served"),
      notFoundPage("exported"),
      stateErrorPage("boom", "served"),
    ];
    for (const html of documents) {
      expect(html).toMatch(/<meta name="description" content="[^"]+">/);
      expect(html).toMatch(/<link rel="canonical" href="[^"]*">/);
    }
  });

  it("writes llms.txt as a heading, a summary and one link per artifact", () => {
    const txt = llmsTxt([entry]);
    // LLM-01 and LLM-02 are the deck's own strings; the artifact line gains the link and nothing else.
    expect(txt.split("\n")[0]).toBe("# installagents");
    expect(txt).toContain("Artifacts known to this hub:");
    expect(txt).toContain("- [demo](./a/demo.html) (skill) - aaaaaaaaaaaa...");
    expect(llmsTxt([]).startsWith("# ")).toBe(true);
  });

  it("redacts every probed absolute path in exported artifact HTML and llms.txt, keeping relative controls", () => {
    const ctx = { home: "/Users/den", projectRoot: "/work/proj" };
    const probes = [
      "//server/share/secret",
      "/home/bob/My Project/secret",
      "/home/bob/a,b/secret",
      "/home/bob/a;b/secret",
      "C:\\Users\\bob\\My Project\\secret",
      "\\\\server\\share\\a,b\\secret",
    ];
    for (const raw of probes) {
      const hostile = { ...entry, license: "owner: " + raw + " tailSecret", ref: "label: " + raw + " tailSecret", kind: raw } as unknown as typeof entry;
      const html = artifactPage(hostile, { format: { ok: true, evidence: raw + " tailSecret" } }, { mode: "exported", ...ctx });
      expect(html, raw).toContain("owner: (external path)");
      expect(html, raw).toContain("(external path)");
      expect(html, raw).not.toContain("tailSecret");
      expect(html, raw).not.toContain("Project");
      const txt = llmsTxt([hostile], ctx);
      expect(txt, raw).toContain("- [demo](./a/demo.html) ((external path)) - aaaaaaaaaaaa...");
      expect(txt, raw).not.toContain("tailSecret");
      expect(txt, raw).not.toContain("share/secret");
    }
    const ok = artifactPage({ ...entry, license: "MIT", ref: ".agents/skills/demo" }, {}, { mode: "exported", ...ctx });
    expect(ok).toContain("MIT");
    expect(ok).toContain(".agents/skills/demo");
    expect(llmsTxt([entry], ctx)).toContain("- [demo](./a/demo.html) (skill)");
  });

  it("lists every exported page in a sitemap, and names the sitemap in robots.txt", () => {
    const xml = sitemapXml(["index.html", "catalog.html", "a/demo.html"]);
    for (const page of ["index.html", "catalog.html", "a/demo.html"]) expect(xml).toContain(`<loc>./${page}</loc>`);
    expect(xml.startsWith('<?xml version="1.0" encoding="utf-8"?>')).toBe(true);
    expect(robotsTxt()).toContain("User-agent: *");
    expect(robotsTxt()).toContain("Sitemap: ./sitemap.xml");
  });

  it("serialises the catalog in the shape hub_search returns", () => {
    // The array `hub_search` returns: name, kind, digest and the install targets of each artifact.
    expect(JSON.parse(catalogJson([entry]))).toEqual([{ name: "demo", kind: "skill", digest: entry.digest, installedFor: ["codex"] }]);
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
    ["/", "/index.html", "/catalog.html", "/installed.html", "/llms.txt", "/journal.html", "/a/demo.html", "/a/demo.json", "/404.html"].map((p) => `${MOUNT}${p === "/" ? "/" : p}`),
  );
  const SERVED = new Set(["/", "/404.html", "/catalog.html", "/installed.html", "/llms.txt", "/journal.html", "/doctor.html", "/a/demo.html", "/a/demo.json"]);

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
    ["journal.html", `https://host${MOUNT}/journal.html`, journalPage([], { mode: "exported" })],
    // The 404 is a file in the export from now on (finding 17), so it obeys the same rule as a page.
    ["404.html", `https://host${MOUNT}/404.html`, notFoundPage("exported")],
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

  // Served addresses: one per page function, each at the address its route serves.
  const served: ReadonlyArray<readonly [string, string, string]> = [
    ["overview", "https://host/index.html", overviewPage([row], "served")],
    ["installed", "https://host/installed.html", installedPage([row], { mode: "served" })],
    ["catalog", "https://host/catalog.html", catalogPage([entry], { mode: "served" })],
    ["doctor", "https://host/doctor.html", doctorPage([row], { mode: "served" })],
    ["artifact", "https://host/a/demo.html", artifactPage(entry, {}, { mode: "served", rows: [row] })],
    ["journal", "https://host/journal.html", journalPage([], { mode: "served" })],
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
