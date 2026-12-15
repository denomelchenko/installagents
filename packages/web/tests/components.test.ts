import { describe, expect, it } from "vitest";
import {
  catalogRow,
  dataValue,
  emptyState,
  esc,
  href,
  installCommand,
  layout,
  matrixTable,
  stateCell,
  stateMark,
  stylesheet,
  notice,
  pageHeader,
  repairTable,
  section,
  type Depth,
  type LayoutOptions,
} from "../src/components.js";
import { catalogPage } from "../src/render.js";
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
      "/", "/journal.html", "/catalog.html", "/installed.html", "/llms.txt", "/llms.txt",
    ]);
    expect(linksOf(child, "https://h/a/card.html").map((l) => l.resolved)).toEqual([
      "/", "/journal.html", "/catalog.html", "/installed.html", "/llms.txt", "/llms.txt",
    ]);
    // The two error documents are served at addresses with no fixed depth, so their shell is
    // absolute; it must resolve the same from a root address and from one level down.
    for (const address of ["https://h/x.html", "https://h/a/x.html", "https://h/a/b/x.html"]) {
      expect(linksOf(absolute, address).map((l) => l.resolved)).toEqual([
        "/", "/journal.html", "/catalog.html", "/installed.html", "/llms.txt", "/llms.txt",
      ]);
    }
    // And the relative forms are exactly what would break one of those: this is the F-1 defect.
    expect(new URL(href("root", "catalog.html"), "https://h/a/x.html").pathname).toBe("/a/catalog.html");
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
    expect(installCommand(["codex"])).toBe("node dist/cli/src/bin.js install <path/to/artifact> --target codex --confirm");
    expect(installCommand(["claude-code", "codex"])).toContain("--target claude-code,codex");
  });

  // D-77: no named harness means no command. A guessed harness prints a runnable-looking line for a
  // harness the reader never chose, the last silent default after S1.12 made the verbs refuse.
  it("prints no command without a named harness (D-77)", () => {
    expect(installCommand([])).toBe("");
  });

  // The two call sites the depth refactor touched: both take a depth, and both must honour it.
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

  // D-79 (ticket 03 tail): the Next-step cell recommends the force form only where the row
  // cannot prove ownership (foreign, unreadable, or hub-owned bytes the lock does not match);
  // a proven hub row keeps the install command.
  it("advises --force in the repair table only where ownership is unproven (D-79)", () => {
    const hubDrift = { ...matrixRow("codex", "declared"), state: "drift" as const, proven: true };
    const swapped = { ...hubDrift, name: "swapped", proven: undefined };
    const foreign = { ...hubDrift, name: "foreign", origin: "foreign" as const, proven: undefined };
    const unreadable = { ...hubDrift, name: "unreadable", state: "unreadable" as const, reason: "cannot read it", proven: undefined };
    const html = repairTable([hubDrift, swapped, foreign, unreadable], { caption: "c" });
    const cells = cellsOf(html);
    const nextStepOf = (name: string) => cells.find((c) => c[0]!.includes(name))![4]!;

    expect(nextStepOf("demo")).toContain("install &lt;path/to/artifact&gt; --target codex --confirm");
    expect(nextStepOf("demo")).not.toContain("--force");
    expect(nextStepOf("swapped")).toContain("repair swapped --confirm --force");
    expect(nextStepOf("swapped")).toContain("cannot prove");
    expect(nextStepOf("foreign")).toContain("repair foreign --confirm --force");
    expect(nextStepOf("foreign")).toContain("cannot prove");
    expect(nextStepOf("unreadable")).toContain("repair unreadable --confirm --force");
    expect(nextStepOf("unreadable")).toContain("cannot prove");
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
