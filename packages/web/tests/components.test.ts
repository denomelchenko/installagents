import { describe, expect, it } from "vitest";
import {
  AXES,
  axisWord,
  catalogRow,
  dataValue,
  displayPath,
  emptyState,
  esc,
  href,
  installCommand,
  KINDS,
  layout,
  matrixTable,
  stateCell,
  stateMark,
  stylesheet,
  notice,
  pageHeader,
  repairTable,
  sanitizeExportText,
  section,
  withNotice,
  type Depth,
  type LayoutOptions,
} from "../src/components.js";
import { artifactPage, catalogPage } from "../src/render.js";
import type { MatrixRow } from "../../core/src/matrix.js";

/** Every internal navigation link of a document, resolved the way a browser resolves it: against
 *  its address. A head `<link>` is a relationship rather than navigation (the canonical and the
 *  alternate JSON do not appear in the nav), so it is not part of the shell's navigable set. */
function linksOf(html: string, from: string): { raw: string; resolved: string }[] {
  const refs = [...html.replace(/<link\b[^>]*>/g, "").matchAll(/(?:href|src|action)="([^"]*)"/g)].map((m) => m[1] ?? "");
  return refs
    .filter((r) => r && !r.startsWith("#") && !/^[a-z]+:/i.test(r))
    .map((raw) => ({ raw, resolved: new URL(raw, from).pathname }));
}

/** The cells of each rendered row, in column order — read off the table's own output. */
function cellsOf(html: string): string[][] {
  return [...html.matchAll(/<tr>([\s\S]*?)<\/tr>/g)]
    .map((m) => [...(m[1] ?? "").matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map((c) => c[1] ?? ""))
    .filter((cells) => cells.length > 0);
}

/** One matrix row, with the conformance the caller chooses — the name never decides. */
const matrixRow = (harness: string, conformance: MatrixRow["conformance"]): MatrixRow => ({
  name: "demo", harness, path: `/h/${harness}/demo`, state: "copy", origin: "hub", conformance,
});

const MARKER = "structurally compatible, conformance not declared";

/** One lock entry, the catalog's input; the served page needs one to render its filter form. */
const entry = {
  name: "demo", kind: "skill" as const, source: "local", ref: "/tmp/demo",
  digest: "a".repeat(64), licenseSource: "unknown" as const, targets: ["codex"], renderVersion: 1,
};

const shell = (over: Partial<LayoutOptions> = {}): string =>
  layout({ title: "T - installagents", description: "T", canonical: "./t.html", mode: "exported", depth: "root", body: "<p>body</p>", ...over });

describe("components", () => {
  // F-6: the pure helper every page depends on. A wrong depth here is the break the delivered
  // revision shipped — links one directory too high on the artifact card.
  // The copy deck (CA-22) defines the number as the number of matches. A page holds at most 50, so
  // reading the page tells a reader with 60 artifacts that 50 match — beside a "Next 50" link that
  // contradicts it.
  it("counts matches, not the page", () => {
    const page = catalogPage([entry], { mode: "served", total: 60, filters: { nextHref: "/catalog.html?offset=50" } });
    expect(page).toMatch(/60 artifacts match\./);
    expect(page).not.toMatch(/1 artifact matches\./);
    expect(page).toMatch(/Next 50/);
  });

  it("still says one artifact when exactly one matched", () => {
    const page = catalogPage([entry], { mode: "served", total: 1 });
    expect(page).toMatch(/1 artifact matches\./);
  });

  it("says nothing matched when a filter excluded everything", () => {
    const html = catalogPage([], { mode: "served", total: 0, filters: { applied: [{ label: "Search by name", value: "zzz" }], values: { name: "zzz" }, harnesses: ["codex"] } });
    expect(html).toMatch(/No artifacts match/);
    expect(html).not.toMatch(/This catalog holds no artifacts yet/);
    expect(html).not.toMatch(/class="command"/);
    expect(html).toMatch(/href="\/catalog\.html"/);
  });

  it("still says the catalog is empty when nothing is installed", () => {
    const html = catalogPage([], { mode: "served" });
    expect(html).toMatch(/This catalog holds no artifacts yet/);
    expect(html).not.toMatch(/No artifacts match/);
  });

  it("href is relative at both depths, and never absolute", () => {
    expect(href("root", "catalog.html")).toBe("./catalog.html");
    expect(href("child", "catalog.html")).toBe("../catalog.html");
    expect(href("root", "")).toBe("./");
    expect(href("child", "")).toBe("../");
    for (const depth of ["root", "child"] as const) {
      expect(href(depth, "a/b.html").startsWith("/")).toBe(false);
    }
  });

  it("resolves each depth against the address that depth describes", () => {
    // The property that matters: the string a depth produces must land on the page it names.
    expect(new URL(href("root", "catalog.html"), "https://h/index.html").pathname).toBe("/catalog.html");
    expect(new URL(href("child", "catalog.html"), "https://h/a/card.html").pathname).toBe("/catalog.html");
    expect(new URL(href("child", "installed.html"), "https://h/a/card.html").pathname).toBe("/installed.html");
    expect(new URL(href("root", "llms.txt"), "https://h/index.html").pathname).toBe("/llms.txt");
  });

  // Why `depth` is a required field and not a default: a missing value is indistinguishable from
  // "root" here, so the omission is silent at run time. This test documents that hazard — the guard
  // against it is `pnpm typecheck`, which refuses a `layout` call without a `depth` (measured red).
  it("treats an absent depth as root, which is why the type checker is the guard against omission", () => {
    expect(href(undefined as unknown as Depth, "catalog.html")).toBe("./catalog.html");
    expect(shell({ depth: undefined as unknown as Depth })).toContain('href="./catalog.html"');
  });

  it("renders the shell in both modes, and only served mode carries the doctor entry", () => {
    const exported = shell({ mode: "exported" });
    const served = shell({ mode: "served" });
    for (const html of [exported, served]) {
      expect(html).toContain('<main id="content"');
      expect(html).toContain('class="skip" href="#content"');
      expect(html).toContain("No analytics, no cookies, no network calls.");
      expect(html).toContain("Apache-2.0");
      expect(html.match(/<h1/g)).toBeNull(); // the shell never invents an h1; the body carries one
    }
    expect(exported).not.toContain("doctor.html");
    expect(served).toContain("doctor.html");
  });

  it("emits a relative shell at root and at child, and absolute only when asked", () => {
    const root = shell({ depth: "root" });
    const child = shell({ depth: "child" });
    const absolute = shell({ absoluteLinks: true });

    expect(linksOf(root, "https://h/index.html").map((l) => l.resolved)).toEqual([
      "/", "/catalog.html", "/installed.html", "/llms.txt", "/llms.txt",
    ]);
    expect(linksOf(child, "https://h/a/card.html").map((l) => l.resolved)).toEqual([
      "/", "/catalog.html", "/installed.html", "/llms.txt", "/llms.txt",
    ]);
    // The two error documents are served at addresses with no fixed depth, so their shell is
    // absolute; it must resolve the same from a root address and from one level down.
    for (const address of ["https://h/x.html", "https://h/a/x.html", "https://h/a/b/x.html"]) {
      expect(linksOf(absolute, address).map((l) => l.resolved)).toEqual([
        "/", "/catalog.html", "/installed.html", "/llms.txt", "/llms.txt",
      ]);
    }
    // And the relative forms are exactly what would break one of those: this is the F-1 defect.
    expect(new URL(href("root", "catalog.html"), "https://h/a/x.html").pathname).toBe("/a/catalog.html");
  });

  it("omits the Journal link from a default export and restores it for journal opt-in or served mode", () => {
    const exported = shell({ mode: "exported" });
    expect(exported).not.toContain("journal.html");
    const withJournal = shell({ mode: "exported", includeJournal: true });
    expect(linksOf(withJournal, "https://h/index.html").map((l) => l.resolved)).toContain("/journal.html");
    const served = shell({ mode: "served" }) as string;
    expect(linksOf(served, "https://h/index.html").map((l) => l.resolved)).toContain("/journal.html");
  });

  it("offers only the kinds the product supports: no Plugin vocabulary", () => {
    expect(KINDS.map((k) => k.id)).toEqual(["skill", "mcp_server"]);
    const html = catalogPage([entry], { mode: "served", filters: { values: {}, harnesses: ["codex"] } });
    expect(html).not.toContain('value="plugin"');
    expect(html).not.toContain(">Plugin<");
  });

  it("redacts exported paths to project-relative, home-relative, or a fixed external marker", () => {
    expect(displayPath("/Users/den/skill", "exported", "/Users/den")).toBe("~/skill");
    expect(displayPath("/Users/den", "exported", "/Users/den")).toBe("~");
    expect(displayPath("/work/proj/.agents/skills/demo", "exported", "/Users/den", "/work/proj")).toBe("./.agents/skills/demo");
    expect(displayPath("/work/proj", "exported", "/Users/den", "/work/proj")).toBe(".");
    expect(displayPath("/Users/denys/skill", "exported", "/Users/den")).toBe("(external path)");
    expect(displayPath("/work/proj-other/x", "exported", "/Users/den", "/work/proj")).toBe("(external path)");
    expect(displayPath("/home/alice/secret", "exported")).toBe("(external path)");
    expect(displayPath("C:\\Users\\alice\\skill", "exported", "C:\\Users\\alice")).toBe("~/skill");
    expect(displayPath("C:\\Users\\alice\\skill", "exported", "/Users/den")).toBe("(external path)");
    expect(displayPath("\\\\server\\share\\dir", "exported")).toBe("(external path)");
    expect(displayPath("/", "exported")).toBe("(external path)");
    expect(displayPath("", "exported")).toBe("(path)");
    expect(displayPath("/Users/alice/", "exported")).toBe("(path)");
    expect(displayPath(".agents/skills/demo", "exported")).toBe(".agents/skills/demo");
    // Served keeps the absolute location.
    expect(displayPath("/Users/den/skill", "served", "/Users/den")).toBe("/Users/den/skill");
  });

  it("sanitizes absolute paths, configured prefixes and URL credentials in exported text", () => {
    const ctx = { home: "/Users/den", projectRoot: "/work/proj" };
    for (const raw of ["/Users/alice/secret", "/home/bob/x", "C:\\Users\\alice\\x", "\\\\server\\share\\x", "/"]) {
      const out = sanitizeExportText(`evidence at ${raw} end`, ctx);
      expect(out, raw).not.toContain(raw);
      expect(out, raw).toContain("(external path)");
    }
    expect(sanitizeExportText("read /Users/den/proj/notes.txt", ctx)).toContain("~/proj/notes.txt");
    expect(sanitizeExportText("read /work/proj/notes.txt", ctx)).toContain("./notes.txt");
    const url = sanitizeExportText("from https://alice:secret@example.com/org/repo?token=abc", ctx);
    expect(url).not.toContain("alice");
    expect(url).not.toContain("secret");
    expect(url).not.toContain("/org/repo");
    expect(url).not.toContain("token");
    expect(url).toContain("https://example.com");
    expect(sanitizeExportText(".agents/skills/demo", ctx)).toBe(".agents/skills/demo");
  });

  it("redacts absolute paths after colons, commas and punctuation without touching relative labels or URLs", () => {
    const ctx = { home: "/Users/den", projectRoot: "/work/proj" };
    for (const [raw, expected] of [
      ["owner:/Users/bob/private/token", "owner:(external path)"],
      ["file:/home/bob/private", "file:(external path)"],
      ["x:C:\\Users\\bob\\secret", "x:(external path)"],
      ["repo:C:/Users/bob/secret.git", "repo:(external path)"],
      ["\\\\server\\share\\secret.txt", "(external path)"],
    ] as const) {
      const out = sanitizeExportText(raw, ctx);
      expect(out, raw).toBe(expected);
    }
    const list = sanitizeExportText("MIT, /Users/bob/private/token, C:\\Users\\bob\\secret, end", ctx);
    expect(list).not.toMatch(/Users|bob|private|secret/);
    expect(list).toContain("MIT, ");
    expect(list).toBe("MIT, (external path)");
    expect(sanitizeExportText("owner:C:\\Users\\bob\\secret", ctx)).toBe("owner:(external path)");
    expect(sanitizeExportText("node:fs and .agents/skills/demo", ctx)).toBe("node:fs and .agents/skills/demo");
    expect(sanitizeExportText("https://example.com", ctx)).toBe("https://example.com");
    expect(sanitizeExportText("(see /Users/bob/private)", ctx)).not.toContain("bob");
  });

  it("redacts complete absolute paths with embedded spaces, punctuation and UNC slashes", () => {
    const ctx = { home: "/Users/den", projectRoot: "/work/proj" };
    const probes = [
      ["//server/share/secret", "(external path)"],
      ["/home/bob/My Project/secret", "(external path)"],
      ["/home/bob/a,b/secret", "(external path)"],
      ["/home/bob/a;b/secret", "(external path)"],
      ["C:\\Users\\bob\\My Project\\secret", "(external path)"],
      ["\\\\server\\share\\a,b\\secret", "(external path)"],
    ] as const;
    for (const [raw, expected] of probes) {
      expect(sanitizeExportText(raw, ctx), raw).toBe(expected);
      const withTail = sanitizeExportText("label: " + raw + " trailing words", ctx);
      expect(withTail, raw).toBe("label: (external path)");
      expect(withTail, raw).not.toContain("trailing");
      expect(withTail, raw).not.toContain("secret");
    }
    expect(sanitizeExportText(".agents/skills/demo and ./a/demo.html", ctx)).toBe(".agents/skills/demo and ./a/demo.html");
    expect(sanitizeExportText("https://example.com/a/b?q=1", ctx)).toBe("https://example.com");
    expect(sanitizeExportText("https://alice:secret@example.com/private/path", ctx)).toBe("https://example.com");
  });

  it("strips userinfo, path and query from http(s) URLs, with or without //", () => {
    const ctx = { home: "/Users/den", projectRoot: "/work/proj" };
    expect(sanitizeExportText("https:u:tok@host/x", ctx)).toBe("https://host");
    expect(sanitizeExportText("see http://u:tok@host/x?y=1 now", ctx)).toBe("see http://host now");
  });

  it("replaces every non-http(s) URL with (external link), and keeps prose that only looks like a scheme", () => {
    const ctx = { home: "/Users/den", projectRoot: "/work/proj" };
    expect(sanitizeExportText("ftp://evil.example/path", ctx)).toBe("(external link)");
    expect(sanitizeExportText("from git+ssh://u:tok@host/repo end", ctx)).toBe("from (external link) end");
    expect(sanitizeExportText("node:fs and owner: text", ctx)).toBe("node:fs and owner: text");
  });

  it("sanitizes matrix names in an export and leaves them raw in a served page", () => {
    const row = { name: "demo", harness: "codex", path: "/h/.agents/skills/demo", state: "copy" as const, origin: "hub" as const };
    const ctx = { home: "/Users/alice", projectRoot: "/work/proj" };
    for (const name of ["/Users/alice/secret", "https://u:tok@host/x"]) {
      const exported = matrixTable([{ ...row, name }], { caption: "c", mode: "exported", ...ctx });
      expect(exported, name).not.toContain("alice/secret");
      expect(exported, name).not.toContain("tok");
      expect(matrixTable([{ ...row, name }], { caption: "c", mode: "served", ...ctx })).toContain(name);
    }
  });

  it("says no artifacts match only when a filter is applied, not for a page past the end", () => {
    const past = catalogPage([], { mode: "served", total: 1, filters: {} });
    expect(past).not.toContain("match these filters");
    expect(past).toContain("This page holds no artifacts.");
    const filtered = { applied: [{ label: "Name", value: "x" }] };
    expect(catalogPage([], { mode: "served", total: 0, filters: filtered })).toContain("No artifacts match these filters.");
    expect(catalogPage([], { mode: "served", total: 1, filters: filtered })).toContain("This page holds no artifacts.");
    // The link leaves the filters behind, so its label must not promise the first page of this search.
    expect(catalogPage([], { mode: "served", total: 1, filters: filtered })).toContain("Show every artifact");
  });

  it("prints --project in the install command of a project-scope artifact page only", () => {
    const entry = { name: "demo", kind: "skill" as const, source: "local", ref: "demo", digest: "a".repeat(64), targets: ["codex"], renderVersion: 1, licenseSource: "unknown" as const };
    expect(artifactPage(entry, {}, { mode: "exported", installScope: "project" })).toContain("--target codex --confirm --project");
    expect(artifactPage(entry, {}, { mode: "exported", installScope: "user" })).not.toContain("--project");
    expect(artifactPage(entry, {}, { mode: "exported" })).not.toContain("--project");
  });

  it("says the history is unreadable, not that nothing was recorded, when the journal cannot be read", () => {
    const entry = { name: "demo", kind: "skill" as const, source: "local", ref: "demo", digest: "a".repeat(64), targets: ["codex"], renderVersion: 1, licenseSource: "unknown" as const };
    const trust = {};
    const unreadable = artifactPage(entry, trust, { mode: "served", events: [], journalUnreadable: true });
    expect(unreadable).toContain("The journal cannot be read");
    expect(unreadable).not.toContain("Nothing has been recorded");
    expect(artifactPage(entry, trust, { mode: "served", events: [] })).toContain("Nothing has been recorded");
  });

  it("links an artifact's alternate document where asked", () => {
    const html = shell({ depth: "child", alternate: "demo.json" });
    expect(html).toContain('<link rel="alternate" type="application/ld+json" href="demo.json">');
    expect(shell({ alternate: undefined })).not.toContain("application/ld+json");
  });

  it("escapes text once, in every helper that emits it", () => {
    expect(esc('<script>&"')).toBe("&lt;script&gt;&amp;&quot;");
    expect(section("A & B", "<p>x</p>")).toContain("A &amp; B");
    expect(pageHeader("A & B")).toContain("A &amp; B");
    expect(dataValue("a&b")).toContain("a&amp;b");
    // No helper emits a script tag: the surface is HTML-only (DESIGN section 8).
    expect(emptyState({ sentence: "s" })).not.toContain("<script");
    expect(notice("drift", "s", "child")).not.toContain("<script");
    expect(installCommand(["codex"])).not.toContain("<script");
  });

  // D-28: a writing verb acts only when the call says `--confirm` (Task 2), so the command this
  // surface prints carries the flag. Without it the reader's command exits 5, which is the drift
  // between the page and the CLI that the command truth rule exists to prevent (DESIGN 8.4).
  it("prints the install command with the confirmation flag the CLI requires", () => {
    expect(installCommand(["codex"])).toBe("installagents install <path/to/artifact> --target codex --confirm");
    expect(installCommand(["claude-code", "codex"])).toContain("--target claude-code,codex");
  });

  // D-77: no named harness means no command. A guessed harness prints a runnable-looking line for a
  // harness the reader never chose, the last silent default after S1.12 made the verbs refuse.
  it("prints no command without a named harness (D-77)", () => {
    expect(installCommand([])).toBe("");
  });

  // The two call sites the depth refactor touched: both take a depth, and both must honour it.
  it("puts the skipped-project notice inside main, escaped and once", () => {
    const page = shell({ mode: "served" });
    const sentence = "Project state skipped: /tmp/<proj>/.installagents is a link.";
    const html = withNotice(page, sentence);
    const mainStart = html.indexOf('<main id="content" tabindex="-1">\n');
    const mainEnd = html.indexOf("</main>");
    const noticeAt = html.indexOf("Project state skipped");
    expect(mainStart).toBeGreaterThanOrEqual(0);
    expect(noticeAt).toBeGreaterThan(mainStart);
    expect(noticeAt).toBeLessThan(mainEnd);
    expect(html).toContain("Project state skipped: /tmp/&lt;proj&gt;/.installagents is a link.");
    expect(html).not.toContain("<proj>");
    expect(html.split("Project state skipped").length - 1).toBe(1);
    const expected = `<div class="wrap">\n<div class="notice notice--missing">\n<p class="notice__line"><span>Project state skipped: /tmp/&lt;proj&gt;/.installagents is a link.</span></p>\n</div>\n</div>\n`;
    const at = html.indexOf('<div class="wrap">', mainStart);
    const block = html.slice(at, at + expected.length);
    expect(block).toBe(expected);
    expect(block).toContain("Project state skipped: /tmp/&lt;proj&gt;/.installagents is a link.");
    expect(block).not.toContain("<a ");
    expect(block).not.toContain("badge");
  });

  it("renders a catalog row and a notice at the depth they are given", () => {
    const trust = { format: { ok: true, evidence: "e" } };
    for (const depth of ["root", "child"] as const) {
      const from = depth === "root" ? "https://h/catalog.html" : "https://h/a/card.html";
      expect(linksOf(catalogRow(entry, trust, depth), from).every((l) => l.resolved === "/a/demo.html")).toBe(true);
      expect(linksOf(notice("drift", "s", depth), from).every((l) => l.resolved === "/installed.html")).toBe(true);
    }
  });

  // OP-1. The marker says which claim is made about the harness and which is not: compatible in
  // structure, conformance not declared. It is never a claim that the harness supports Agent Skills,
  // and it is not a trust axis — trust is about an artifact, this is about a harness.
  it("marks a structurally-compatible harness in the matrix, and only that one", () => {
    const html = matrixTable(
      [matrixRow("codex", "declared"), matrixRow("dsh", "structurally-compatible")],
      { caption: "Installed artifacts", mode: "served" },
    );
    const cells = cellsOf(html);
    const harnessOf = (id: string) => cells.find((c) => c[1]!.startsWith(id))![1]!;

    expect(harnessOf("dsh")).toContain(MARKER);
    expect(harnessOf("codex")).not.toContain(MARKER);
    expect(html.match(new RegExp(MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"))).toHaveLength(1);
    // Inside the harness cell only — never in the artifact, state, origin or path cell.
    for (const row of cells) {
      for (const [index, cell] of row.entries()) {
        if (index !== 1) expect(cell).not.toContain(MARKER);
      }
    }
  });

  it("drives the marker from the row's conformance, never from the harness name", () => {
    // Same name, both values: `dsh` unmarked while it declares, and marked when it does not.
    const declaredDsh = cellsOf(matrixTable([matrixRow("dsh", "declared")], { caption: "c", mode: "served" }));
    expect(declaredDsh[0]![1]).toBe("dsh");
    // A harness that is not dsh, structurally compatible: marked, because the value decides.
    const structuralCursor = cellsOf(matrixTable([matrixRow("cursor", "structurally-compatible")], { caption: "c", mode: "served" }));
    expect(structuralCursor[0]![1]).toContain(MARKER);
  });

  it("keeps the installed matrix at its five columns, the marker included", () => {
    const html = matrixTable([matrixRow("dsh", "structurally-compatible")], { caption: "c", mode: "served" });
    expect(html.match(/<th[\s>]/g)).toHaveLength(5);
    expect(cellsOf(html)[0]).toHaveLength(5);
  });

  // D-79: the Next-step cell names the doctor command for every hub row, never a computed repair
  // command, its --force form or its unproven note; a foreign row says the hub did not install it.
  // D-250: a row no lock entry names has no command of ours; a project row carries the same doctor
  // command as a user row.
  it("prints no command for a row the lock does not name, and the doctor command for a hub row (D-250)", () => {
    const stray = { ...matrixRow("codex", "declared"), state: "unreadable" as const };
    const project = { ...matrixRow("codex", "declared"), name: "other", state: "drift" as const, scope: "project" as const, kind: "skill" as const };
    const html = repairTable([stray, project], { caption: "c" });
    expect(html).not.toContain("repair demo");
    expect(html).toContain("the hub did not install this");
    expect(html).not.toContain("repair other");
    expect(html).not.toContain("--force");
    expect(html).not.toContain("cannot prove");
    expect(html).toContain("installagents doctor");
  });

  it("prints no command for a row the hub did not install, even when the lock names its kind", () => {
    const foreign = { ...matrixRow("codex", "declared"), name: "foreign", state: "drift" as const, origin: "foreign" as const, proven: true, kind: "skill" as const };
    const html = repairTable([foreign], { caption: "c" });
    expect(html).toContain("the hub did not install this");
    expect(html).not.toContain("repair foreign");
  });

  it("shows a next-step note on its own line and wraps a long empty-state support path", () => {
    const css = stylesheet();
    expect(css).toMatch(/\n\.cell-note \{\n  display: block;/);
    expect(css).toMatch(/\.empty__support \{[^}]*overflow-wrap: var\(--digest-wrap\);/);
    // The skipped-project notice names an absolute path; without a wrap it left its box at 375 px.
    expect(css).toMatch(/\.notice__line \{[^}]*overflow-wrap: var\(--digest-wrap\);/);
  });

  it("prints the doctor command in the repair table, with no --force or unproven note (D-79)", () => {
    const hubDrift = { ...matrixRow("codex", "declared"), state: "drift" as const, proven: true, kind: "skill" as const };
    const swapped = { ...hubDrift, name: "swapped", proven: undefined };
    const foreign = { ...hubDrift, name: "foreign", origin: "foreign" as const, proven: undefined };
    const unreadable = { ...hubDrift, name: "unreadable", state: "unreadable" as const, reason: "cannot read it", proven: undefined };
    const html = repairTable([hubDrift, swapped, foreign, unreadable], { caption: "c" });
    const cells = cellsOf(html);
    const nextStepOf = (name: string) => cells.find((c) => c[0]!.includes(name))![4]!;

    for (const name of ["demo", "swapped", "unreadable"]) {
      expect(nextStepOf(name)).toContain("installagents doctor");
      expect(nextStepOf(name)).not.toContain("repair ");
      expect(nextStepOf(name)).not.toContain("--force");
      expect(nextStepOf(name)).not.toContain("cannot prove");
    }
    expect(nextStepOf("foreign")).toContain("the hub did not install this");
    expect(nextStepOf("foreign")).not.toContain("repair foreign");
    expect(html).not.toContain("cannot prove");
    expect(html.match(/<th[\s>]/g)).toHaveLength(5);
    for (const row of cells) expect(row).toHaveLength(5);
  });
});

describe("the catalog page", () => {
  // Finding 18: below 768 CSS px the filters must not push the first result off the first screen.
  // The collapse is markup, not script: a details element, closed unless a filter is applied. The
  // grid that puts the controls four to a row from 768px is a stylesheet rule (components.ts).
  it("collapses the filters on a narrow screen", () => {
    const html = catalogPage([entry], { mode: "served", filters: { applied: [], values: {}, harnesses: ["codex"] } });
    expect(html).toContain('<details class="filters"');
    expect(html).toContain("<summary>Filters</summary>");
    expect(html).toContain('<details class="filters">'); // no open attribute while nothing is applied
    const filtered = catalogPage([entry], { mode: "served", filters: { applied: [{ label: "Kind", value: "skill" }] } });
    expect(filtered).toContain('<details class="filters" open>');
  });
});

describe("unreadable state rendering (D-158)", () => {
  it("carries unreadable classes, not drift, for an unreadable row", () => {
    expect(stateMark("unreadable")).toContain("mark--unreadable");
    expect(stateMark("unreadable")).not.toContain("mark--drift");
    const cell = stateCell("unreadable");
    expect(cell).toContain("state--unreadable");
    expect(cell).not.toContain("state--drift");
  });
  it("keeps drift and settled classes and defines the unreadable rules", () => {
    expect(stateCell("drift")).toContain("state--drift");
    expect(stateCell("copy")).toContain("state--settled");
    const css = stylesheet();
    expect(css).toContain(".mark--unreadable");
    expect(css).toContain("var(--mark-unreadable)");
    expect(css).toContain(".state--unreadable");
  });
});

describe("the reached provenance word (D-40)", () => {
  it("claims a declared licence and nothing more", () => {
    const provenance = AXES.find((a) => a.key === "provenance")!;
    expect(axisWord(provenance, "reached")).toBe("licence declared");
    expect(axisWord(provenance, "unreached")).toBe("not declared");
  });
});
