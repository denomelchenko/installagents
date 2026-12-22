import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  artifactPage,
  catalogPage,
  doctorPage,
  installedPage,
  journalPage,
  notFoundPage,
  overviewPage,
  stateErrorPage,
} from "../src/render.js";

/**
 * The accessibility invariants of the surface, as one runnable check — the test behind
 * `docs/a11y.md` (plan Task 11, Step 2).
 *
 * It renders every document the surface can emit and reads the two stylesheet sources as text, so a
 * claim in that report cannot go stale without a red test. It is not a browser: there is no layout,
 * no real focus traversal and no axe-core — this repository is offline and adds no dependency for it,
 * and the report names that limit. What it does hold is every criterion that is a property of the
 * emitted bytes or of the token sheet.
 */

/** The repository root, for the product documents a page claim is checked against. */
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const row = { name: "demo", harness: "codex", path: "/h/.agents/skills/demo", state: "drift" as const, origin: "hub" as const };
const entry = {
  name: "demo",
  kind: "skill" as const,
  source: "local",
  ref: "/tmp/demo",
  digest: "a".repeat(64),
  licenseSource: "unknown" as const,
  targets: ["codex"],
  renderVersion: 1,
};
const trust = { format: { ok: true, evidence: "format ok" }, scanned: { ok: false, evidence: "no scanner" } };

/** Every document the surface can emit, both modes: what the report's table is a statement about. */
const documents: ReadonlyArray<readonly [string, string]> = [
  ["overview/exported", overviewPage([row], "exported")],
  ["overview/served", overviewPage([row], "served")],
  ["overview/served, empty", overviewPage([], "served")],
  ["installed/exported", installedPage([row], { mode: "exported" })],
  ["installed/served, with a missing row", installedPage([{ ...row, state: "missing" as const, path: "" }], { mode: "served" })],
  ["installed/served, foreign artifact", installedPage([{ ...row, origin: "foreign" as const, state: "copy" as const }], { mode: "served" })],
  // The one case that carries the conformance marker, and therefore the only place a dash could hide
  // in an installed page. It is here so the dash rule below is not vacuous (docs/DESIGN.md 8.2).
  ["installed/served, structurally compatible", installedPage([{ ...row, harness: "dsh", path: "/h/.dsh/skills/demo", conformance: "structurally-compatible" as const }], { mode: "served" })],
  ["catalog/exported", catalogPage([entry], { mode: "exported" })],
  // The only document carrying a kind outside the vocabulary, and therefore the only place the
  // section `D-41` added to the exported catalog is measured (defect D-51).
  ["catalog/exported, an unknown kind", catalogPage([{ ...entry, name: "runner", kind: "agent" } as unknown as typeof entry], { mode: "exported" })],
  ["catalog/served", catalogPage([entry], { mode: "served" })],
  ["catalog/served, filtered", catalogPage([entry], { mode: "served", filters: { values: { name: "de", kind: "skill" } } })],
  ["catalog/served, empty", catalogPage([], { mode: "served" })],
  ["artifact/exported", artifactPage(entry, trust, { mode: "exported" })],
  ["overview/exported, journal included", overviewPage([row], "exported", true)],
  ["installed/exported, journal included", installedPage([row], { mode: "exported", includeJournal: true })],
  ["catalog/exported, journal included", catalogPage([entry], { mode: "exported", includeJournal: true })],
  ["artifact/exported, journal included", artifactPage(entry, trust, { mode: "exported", includeJournal: true })],
  ["404/exported", notFoundPage("exported")],
  ["artifact/served", artifactPage(entry, trust, { mode: "served", rows: [row] })],
  ["doctor/served, rows to repair", doctorPage([row], { mode: "served" })],
  ["doctor/served, nothing to repair", doctorPage([{ ...row, state: "copy" as const }], { mode: "served" })],
  ["journal/exported", journalPage([{ v: 1, at: "2026-12-12T10:00:00.000Z", verb: "install", name: "demo", scope: "user", by: "cli", result: "ok", targets: ["codex"] }], { mode: "exported" })],
  ["journal/served", journalPage([{ v: 1, at: "2026-12-12T10:00:00.000Z", verb: "refusal", name: "demo", scope: "user", by: "mcp", result: "refused", targets: [] }], { mode: "served" })],
  ["journal/served, empty", journalPage([], { mode: "served" })],
  ["404", notFoundPage("served")],
  ["state error", stateErrorPage("state.json is not readable", "served")],
];

/** One line per document that fails the check, naming the document and what it broke. */
const failures = (check: (html: string) => string | undefined): string[] =>
  documents.flatMap(([name, html]) => {
    const why = check(html);
    return why ? [`${name}: ${why}`] : [];
  });

describe("every document", () => {
  it("declares its language, carries no script, and states one h1", () => {
    expect(
      failures((html) => {
        if (!html.includes('<html lang="en">')) return "no lang attribute";
        if (html.includes("<script")) return "carries a script";
        const headings = html.match(/<h1[\s>]/g)?.length ?? 0;
        if (headings !== 1) return `${headings} h1 headings`;
        return undefined;
      }),
    ).toEqual([]);
  });

  it("never skips a heading level", () => {
    expect(
      failures((html) => {
        const levels = [...new Set([...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1])))].sort();
        const expected = levels.map((_, index) => index + 1);
        return levels.join(",") === expected.join(",") ? undefined : `heading levels ${levels.join(",")}`;
      }),
    ).toEqual([]);
  });

  it("opens with a skip link to a focusable main", () => {
    expect(
      failures((html) => {
        if (!html.includes('class="skip" href="#content"')) return "no skip link";
        if (!html.includes('<main id="content" tabindex="-1">')) return "main is not a focus target";
        return undefined;
      }),
    ).toEqual([]);
  });

  it("makes every link focusable and every button named", () => {
    expect(
      failures((html) => {
        for (const link of html.matchAll(/<a\b[^>]*>/g)) {
          if (!/\shref="/.test(link[0])) return "a link without href";
        }
        for (const button of html.matchAll(/<button[^>]*>([\s\S]*?)<\/button>/g)) {
          if (!(button[1] ?? "").trim()) return "a button without text";
        }
        return undefined;
      }),
    ).toEqual([]);
  });

  it("labels every form control, and points every label at a control", () => {
    expect(
      failures((html) => {
        const ids = new Set([...html.matchAll(/<(?:input|select|textarea)[^>]*\sid="([^"]+)"/g)].map((m) => m[1]));
        for (const control of html.matchAll(/<(input|select|textarea)\b[^>]*>/g)) {
          const id = control[0].match(/\sid="([^"]+)"/)?.[1];
          if (!id) return `a ${control[1]} without an id`;
          if (!html.includes(`<label for="${id}">`)) return `${id} has no label`;
        }
        for (const label of html.matchAll(/<label for="([^"]+)"/g)) {
          if (!ids.has(label[1] ?? "")) return `a label for ${label[1]}, which no control carries`;
        }
        return undefined;
      }),
    ).toEqual([]);
  });

  it("names the scroll region of every table and scopes every column header", () => {
    expect(
      failures((html) => {
        for (const region of html.matchAll(/<div class="scroll"[^>]*>/g)) {
          if (!/aria-(label|labelledby)="[^"]+"/.test(region[0])) return "a scroll region with no accessible name";
        }
        for (const cell of html.matchAll(/<th(?:\s[^>]*)?>/g)) {
          if (!cell[0].includes('scope="col"')) return "a th without scope";
        }
        return undefined;
      }),
    ).toEqual([]);
  });

  it("carries no inline style, so nothing can opt out of the token sheet", () => {
    expect(failures((html) => (html.includes(' style="') ? "an inline style attribute" : undefined))).toEqual([]);
  });

  // docs/DESIGN.md 13.2 and 16.4: no em dash (U+2014) and no en dash (U+2013) in any visible string —
  // page text, llms.txt, titles, labels, button text, alt text. Read off the rendered documents rather
  // than off this file, because a dash in a source comment never reaches a reader and a dash in a
  // template always does.
  it("carries no em dash and no en dash", () => {
    expect(
      failures((html) => {
        const found = [...html.matchAll(/[\u2013\u2014]/g)].map((m) => m[0]);
        if (found.length === 0) return undefined;
        const kinds = [...new Set(found)].map((d) => (d === "\u2014" ? "U+2014 em dash" : "U+2013 en dash"));
        return `${found.length} banned dash(es): ${kinds.join(", ")} (first at offset ${html.search(/[\u2013\u2014]/)})`;
      }),
    ).toEqual([]);
  });

  // The check above certifies nothing on its own: it passes if the documents happen not to contain the
  // string a dash would sit in. This names the case that carries one, so a green result means the rule
  // was actually exercised (the same reason the test below it exists).
  it("scans a document that carries the conformance marker, so the dash rule is not vacuous", () => {
    expect(documents.filter(([, html]) => html.includes("structurally compatible")).length).toBeGreaterThan(0);
  });

  it("is not vacuously true: the documents do carry tables, links and the served filter form", () => {
    const all = documents.map(([, html]) => html).join("\n");
    expect(all.match(/<table>/g)?.length ?? 0).toBeGreaterThan(0);
    expect(all.match(/<a\b/g)?.length ?? 0).toBeGreaterThan(100);
    expect(documents.filter(([, html]) => html.includes('class="filters"')).length).toBeGreaterThan(0);
    expect(documents.filter(([, html]) => !html.includes('class="filters"')).length).toBeGreaterThan(0);
  });
});

// --- the documents and the page map -------------------------------------------------------------

describe("the documents and the page map", () => {
  // Finding 16: section 14 of the design document read as a live defect list against a renderer the
  // tree no longer has. This is the regression case for the date that closed it.
  it("dates the renderer defect list as historical", () => {
    const design = readFileSync(join(root, "docs/DESIGN.md"), "utf8");
    expect(design).toContain("## 14. Renderer defects, as measured 2026-10-16 (historical)");
    expect(design).not.toContain("Each item is a task for the implementer");
  });

  // D-11 answered "delete": the six page functions are the whole surface, so the map is checked
  // against them instead of through a dispatcher only tests could reach.
  it("every page function renders a document, and the site serves its route", () => {
    const pages = [overviewPage([row], "served"), installedPage([row], { mode: "served" }), catalogPage([entry], { mode: "served" }), artifactPage(entry, trust, { mode: "served" }), doctorPage([row], { mode: "served" }), journalPage([], { mode: "served" })];
    for (const html of pages) expect(html).toContain("<html");
    const site = readFileSync(join(root, "packages/cli/src/site.ts"), "utf8");
    expect(site).toContain('"/catalog.html"');
    expect(site).toContain('"/doctor.html"');
    expect(site).toContain('"/journal.html"');
  });

  // D10: the served console always carries the journal feed first after the wordmark. Exported
  // pages carry it only when journal content was opted in; a default export is state-only.
  it("puts the journal in served and journal-opted-in exported navs, and omits it from default exports", () => {
    const navOf = (html: string): string => /<nav class="nav" aria-label="Primary">([\s\S]*?)<\/nav>/.exec(html)?.[1] ?? "";
    const withJournal = [
      overviewPage([row], "served"),
      installedPage([row], { mode: "served" }),
      catalogPage([entry], { mode: "served" }),
      artifactPage(entry, trust, { mode: "served" }),
      doctorPage([row], { mode: "served" }),
      journalPage([], { mode: "served" }),
      journalPage([], { mode: "exported" }),
      overviewPage([row], "exported", true),
      installedPage([row], { mode: "exported", includeJournal: true }),
      catalogPage([entry], { mode: "exported", includeJournal: true }),
      artifactPage(entry, trust, { mode: "exported", includeJournal: true }),
      notFoundPage("exported", true),
    ];
    for (const html of withJournal) expect(navOf(html)).toContain('journal.html">Journal<');
    const withoutJournal = [
      overviewPage([row], "exported"),
      installedPage([row], { mode: "exported" }),
      catalogPage([entry], { mode: "exported" }),
      artifactPage(entry, trust, { mode: "exported" }),
      notFoundPage("exported"),
    ];
    for (const html of withoutJournal) expect(navOf(html)).not.toContain("journal.html");
    const nav = navOf(overviewPage([row], "served"));
    expect(nav.indexOf(">Journal<")).toBeGreaterThan(nav.indexOf(">installagents<"));
    expect(nav.indexOf(">Journal<")).toBeLessThan(nav.indexOf(">Catalog<"));
  });
});

// --- the stylesheet -----------------------------------------------------------------------------

/**
 * Both sources carry more prose than rules — the token sheet documents every value in a comment —
 * so the rules are what is read: a comment saying "no `@keyframes` ships" is not a declaration.
 */
const withoutComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/^[ \t]*\/\/.*$/gm, " ");

const css = withoutComments(readFileSync(new URL("../src/tokens.css", import.meta.url), "utf8"));
const rules = withoutComments(readFileSync(new URL("../src/components.ts", import.meta.url), "utf8"));

/** Every custom property of the token sheet: name → value, the base layer winning over a later one. */
function tokenSheet(source: string): Map<string, string> {
  const sheet = new Map<string, string>();
  for (const [, name, value] of source.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    if (name && value && !sheet.has(name)) sheet.set(name, value.trim());
  }
  return sheet;
}

const sheet = tokenSheet(css);

/** The var() chain behind a token: `--motion-underline → --duration-fast → --primitive-duration-0`. */
function chain(name: string): string[] {
  const names = [name];
  while (names.length < 8) {
    const next = sheet.get(names[names.length - 1] ?? "")?.match(/^var\((--[a-z0-9-]+)\)$/)?.[1];
    if (!next) break;
    names.push(next);
  }
  return names;
}

/** The literal a token resolves to, wherever the chain ends. */
function valueOf(name: string): string {
  const names = chain(name);
  return (sheet.get(names[names.length - 1] ?? "") ?? "").trim();
}

// The contrast pairs moved to packages/web/tests/tokens.test.ts: a ratio is a property of a theme,
// and the old list here measured one theme against one pair of grounds. That suite asks the sheet's
// own model for both themes and for every ground a role may sit on (16 text pairs and 8 boundary
// pairs, each measured twice), which is the same claim with the themes it needs.

describe("the token sheet", () => {
  // F-1 of the independent verification (found by the independent accessibility review): the resolver
  // above takes the FIRST definition of a token, while a browser takes the last. The old form refused
  // every duplicate outside the reduced-motion block. The theme pair makes that form impossible by
  // construction, because nineteen roles are stated twice on purpose, so the assertion becomes its
  // inverse: a restatement belongs to a block allowed to restate, and a name stated twice states the
  // same value unless the block it sits in is one of the theme's own.
  it("restates a role only in a dark block, a min-width block or the reduced-motion block", () => {
    const declared = (text: string): ReadonlyArray<readonly [string, string]> =>
      [...text.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.replace(/\s+/g, " ").trim()] as const);
    const darkMedia = /@media \(prefers-color-scheme: dark\)[\s\S]*?\{([\s\S]*?)\n  \}/.exec(css)?.[1] ?? "";
    const darkAttr = /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    // The comments are stripped from `css`, so a layer marker cannot delimit a block: the brace below
    // is what ends the reduced-motion block, and it stays right when another block is appended.
    const blockFrom = (at: number): string => {
      const open = css.indexOf("{", at);
      let depth = 0;
      for (let i = open; i < css.length; i += 1) {
        if (css[i] === "{") depth += 1;
        else if (css[i] === "}" && --depth === 0) return css.slice(open, i + 1);
      }
      return css.slice(open);
    };
    const reduceStart = css.indexOf("@media (prefers-reduced-motion: reduce)");
    const reduce = blockFrom(reduceStart);
    const resized = css.slice(css.indexOf("@media (min-width: 768px)"), reduceStart);
    expect(darkMedia.length).toBeGreaterThan(0);
    expect(darkAttr.length).toBeGreaterThan(0);
    expect(resized.length).toBeGreaterThan(0);
    expect(reduce).not.toBe(css);

    // The light mapping is the block every other value is measured from, so nothing in it repeats.
    const light = css.slice(0, css.indexOf("@media (prefers-color-scheme: dark)"));
    const lightNames = declared(light).map(([name]) => name);
    expect([...new Set(lightNames.filter((name, index) => lightNames.indexOf(name) !== index))]).toEqual([]);

    // The two dark blocks state the same roles, so a reader gets one theme and not two.
    expect(declared(darkAttr)).toEqual(declared(darkMedia));

    // A dark, min-width or reduced-motion restatement always touches a name the light mapping declares.
    for (const name of [...declared(darkMedia), ...declared(resized), ...declared(reduce)].map(([n]) => n)) {
      expect(lightNames).toContain(name);
    }

    // F-1, in the form the theme pair leaves it: a name stated more than once is either a role the
    // theme restates, a length the frame re-values, or a name every declaration of which agrees.
    const all = declared(css);
    const occurrences = new Map<string, Array<readonly [string, string]>>();
    for (const pair of all) occurrences.set(pair[0], [...(occurrences.get(pair[0]) ?? []), pair]);
    const themed = new Set([...declared(darkMedia), ...declared(resized), ...declared(reduce)].map(([n]) => n));
    for (const [name, pairs] of occurrences) {
      if (pairs.length < 2 || themed.has(name)) continue;
      expect(new Set(pairs.map(([, value]) => value)).size, `${name} is stated ${pairs.length} times outside the theme pair`).toBe(1);
    }
  });

  // The installed table's floor is retired with its token: the matrix transposes at 899px instead of
  // scrolling, the rule that pinned the floor leaves the stylesheet in stage 3, and the case that
  // replaces this one (the same 71 cells at both widths) arrives with the transposed matrix in
  // stages 8 and 9. Until then the matrix is unchanged and needs no floor, so there is nothing here
  // to hold.
});

describe("focus and motion in the stylesheet", () => {
  // The sheet declares no focus-width token, because a ring is a component's own measure (D3). So the
  // case reads the rule source and resolves the names it uses through the sheet: the ring it draws is
  // 2px of the ink colour at a 2px offset, which is the direction's own value, and it removes none.
  it("draws a 2px focus ring in the ink colour, offset by 2px, and removes none", () => {
    expect(css + rules).not.toMatch(/outline\s*:\s*(none|0)\b/);
    const rule = rules.match(/:focus-visible\s*\{([^}]*)\}/)?.[1] ?? "";
    const intoHex = (declaration: string): string => declaration.replace(/var\((--[a-z0-9-]+)\)/g, (_, name: string) => valueOf(name));
    expect(intoHex(/outline:\s*([^;]+);/.exec(rule)?.[1] ?? "")).toBe(`2px solid ${valueOf("--focus")}`);
    expect(intoHex(/outline-offset:\s*([^;]+);/.exec(rule)?.[1] ?? "")).toBe("2px");
  });

  it("reveals the skip link on focus", () => {
    expect(rules).toMatch(/\.skip\s*\{[\s\S]*?transform:\s*translateY\(-300%\)/);
    expect(rules).toMatch(/\.skip:focus\s*\{[\s\S]*?transform:\s*none/);
  });

  it("collapses every authored transition under prefers-reduced-motion", () => {
    const declarations = rules.match(/transition:[^;]+;/g) ?? [];
    // Load-bearing: if the sheet lost its transitions this check would pass while measuring nothing.
    expect(declarations.length).toBeGreaterThan(0);
    const reduce = css.slice(css.indexOf("@media (prefers-reduced-motion: reduce)"));
    const uncollapsed: string[] = [];
    for (const declaration of declarations) {
      const motion = declaration.match(/var\((--motion-[a-z0-9-]+)\)/)?.[1];
      if (!motion) {
        uncollapsed.push(`${declaration.trim()} — a duration that is not a token`);
        continue;
      }
      const duration = chain(motion)[1];
      if (!duration || !reduce.includes(`${duration}: var(--dur-0)`)) {
        uncollapsed.push(`${motion} → ${duration ?? "nothing"} is not collapsed by the media block`);
      }
    }
    expect(uncollapsed).toEqual([]);
    expect(reduce).toContain("transition-duration: var(--dur-0) !important");
    expect(reduce).toContain("animation: none !important");
  });

  it("ships no keyframes and no smooth scrolling", () => {
    expect(css + rules).not.toMatch(/@keyframes|scroll-behavior/);
  });

  // The sheet ships two themes, so the scheme is a property of the block that states it: light on the
  // root, dark in both dark blocks, and light again on the explicit override. A block that states one
  // theme's values under the other theme's scheme is the defect this holds.
  it("declares the colour scheme in the block that states the theme, and never hides a scrollbar", () => {
    expect(css).toMatch(/:root \{\s*color-scheme: light;/);
    expect(/:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "").toContain("color-scheme: dark");
    expect(/@media \(prefers-color-scheme: dark\)[\s\S]*?:root:not\(\[data-theme="light"\]\) \{([\s\S]*?)\n  \}/.exec(css)?.[1] ?? "").toContain("color-scheme: dark");
    expect(css).toMatch(/:root\[data-theme="light"\] \{ color-scheme: light; \}/);
    expect(css + rules).not.toMatch(/scrollbar-width:\s*none/);
    expect(css + rules).not.toMatch(/::-webkit-scrollbar\s*\{[^}]*display:\s*none/);
  });

  // D-120: the scroll region is capped at the layout width and the table sizes to its content, so at
  // phone width the region — not the document — carries the overflow and every column is reachable.
  it("caps the scroll region and sizes every table to its content (D-120)", () => {
    expect(rules).toMatch(/\.scroll \{[^}]*max-width: 100%;/);
    expect(rules).toMatch(/\.scroll table \{[^}]*min-width: var\(--table-min-width\);/);
  });
});
