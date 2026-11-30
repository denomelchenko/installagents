import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  artifactPage,
  catalogPage,
  doctorPage,
  installedPage,
  notFoundPage,
  overviewPage,
  stateErrorPage,
} from "../src/render.js";
import { ratio as ratioOf } from "../../../scripts/generate-styleguide.mjs";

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
  ["artifact/served", artifactPage(entry, trust, { mode: "served", rows: [row] })],
  ["doctor/served, rows to repair", doctorPage([row], { mode: "served" })],
  ["doctor/served, nothing to repair", doctorPage([{ ...row, state: "copy" as const }], { mode: "served" })],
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

  // D-11 answered "delete": the five page functions are the whole surface, so the map is checked
  // against them instead of through a dispatcher only tests could reach.
  it("every page function renders a document, and the site serves its route", () => {
    const pages = [overviewPage([row], "served"), installedPage([row], { mode: "served" }), catalogPage([entry], { mode: "served" }), artifactPage(entry, trust, { mode: "served" }), doctorPage([row], { mode: "served" })];
    for (const html of pages) expect(html).toContain("<html");
    const site = readFileSync(join(root, "packages/cli/src/site.ts"), "utf8");
    expect(site).toContain('"/catalog.html"');
    expect(site).toContain('"/doctor.html"');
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

/**
 * The WCAG 2.x contrast ratio between two tokens of the sheet, through their whole chains.
 *
 * The formula itself is not repeated here: `ratio` comes from the styleguide generator, which prints
 * the same numbers onto `docs/styleguide.html` (D-47). What stays local is the token chain, which is
 * this sheet's knowledge and not the generator's.
 */
function ratio(foreground: string, background: string): number {
  return ratioOf(valueOf(foreground), valueOf(background));
}

describe("contrast, computed from the token sheet (WCAG 2.2 AA: 4.5:1 text, 3:1 non-text)", () => {
  // ponytail: the pairs below are listed by hand — the surface's real foreground/background
  // combinations, read off the two sources. A pair the sheet uses and this list omits is not
  // measured; derive them from the parsed rules if a fourth token layer ever appears.
  const text: ReadonlyArray<readonly [string, string]> = [
    ["--text-primary", "--surface-page"],
    ["--text-secondary", "--surface-page"],
    ["--text-muted", "--surface-page"],
    ["--accent", "--surface-page"],
    ["--accent-hover", "--surface-page"],
    ["--status-drift", "--surface-page"],
    ["--text-primary", "--surface-raised"],
    ["--text-secondary", "--surface-raised"],
    ["--text-muted", "--surface-raised"],
    ["--status-drift-text", "--surface-raised"],
    ["--text-on-accent", "--accent"],
    ["--text-on-accent", "--accent-hover"],
  ];

  const boundary: ReadonlyArray<readonly [string, string]> = [
    ["--focus-ring", "--surface-page"],
    ["--focus-ring", "--surface-raised"],
    ["--border-separator", "--surface-page"],
    ["--border-separator", "--surface-raised"],
    ["--border-input", "--surface-raised"],
    ["--accent", "--surface-page"],
    ["--status-drift", "--surface-page"],
    ["--status-healthy", "--surface-page"],
    ["--status-unreached", "--surface-page"],
  ];

  it("keeps every text pair at 4.5:1 or better", () => {
    const below = text
      .map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: Number(ratio(fg, bg).toFixed(2)) }))
      .filter((measured) => measured.ratio < 4.5);
    expect(below).toEqual([]);
  });

  it("keeps every boundary, mark and ring at 3:1 or better", () => {
    const below = boundary
      .map(([fg, bg]) => ({ pair: `${fg} on ${bg}`, ratio: Number(ratio(fg, bg).toFixed(2)) }))
      .filter((measured) => measured.ratio < 3);
    expect(below).toEqual([]);
  });

  it("resolves the colours it measured to hex, so no pair was compared as a name", () => {
    const unmeasured = [...text, ...boundary]
      .flatMap(([fg, bg]) => [fg, bg])
      .filter((token) => !/^#[0-9a-f]{6}$/.test(valueOf(token)));
    expect([...new Set(unmeasured)]).toEqual([]);
  });
});

describe("the token sheet", () => {
  // F-1 of the independent verification (`docs/agents/reviews/2026-10-17-a11y-round-review.md`): the
  // resolver above takes the FIRST definition of a token — the base layer — while a browser takes the
  // last. That is safe only while the sole later definitions are the reduced-motion restatements, so a
  // duplicate outside that block is refused here instead of being measured silently.
  it("defines each token once outside the reduced-motion block", () => {
    const marker = "@media (prefers-reduced-motion: reduce)";
    const at = css.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    const base = css.slice(0, at);
    const overrides = css.slice(at);
    const declared = (text: string): string[] => [...text.matchAll(/(--[a-z0-9-]+)\s*:/g)].map((m) => m[1] ?? "");
    const repeated = (text: string): string[] => {
      const names = declared(text);
      return [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];
    };
    expect(repeated(base)).toEqual([]);
    const restated = declared(overrides);
    expect(restated.length).toBeGreaterThan(0);
    for (const name of new Set(restated)) {
      expect(declared(base)).toContain(name);
      expect(overrides).toMatch(new RegExp(`${name}\\s*:\\s*var\\(--primitive-duration-0\\)`));
    }
  });

  it("the installed table cannot collapse: its scroll region has a floor to scroll against", () => {
    expect(rules).toMatch(/\.scroll table \{[^}]*min-width: var\(--table-min-width\)/);
    expect(css).toMatch(/--table-min-width:\s*var\(--primitive-table-min\)/);
    const primitive = /--primitive-table-min:\s*(\d+)px/.exec(css);
    expect(primitive, "--primitive-table-min must be a px value").not.toBeNull();
    expect(Number(primitive![1])).toBeGreaterThanOrEqual(600);
    // A floor wider than the content column scrolls the table on a desktop too, which section 8.2
    // promises it does not (measured 1054 available at 1440px against a 1120px container).
    expect(Number(primitive![1])).toBeLessThanOrEqual(Number.parseFloat(valueOf("--primitive-container")));
  });
});

describe("focus and motion in the stylesheet", () => {
  it("draws a focus ring from the tokens, and removes none", () => {
    expect(css + rules).not.toMatch(/outline\s*:\s*(none|0)\b/);
    const rule = rules.match(/:focus-visible\s*\{([^}]*)\}/)?.[1] ?? "";
    expect(rule).toContain("outline:");
    expect(Number.parseFloat(valueOf("--focus-ring-width"))).toBeGreaterThanOrEqual(2);
    expect(Number.parseFloat(valueOf("--focus-ring-offset"))).toBeGreaterThan(0);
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
      if (!duration || !reduce.includes(`${duration}: var(--primitive-duration-0)`)) {
        uncollapsed.push(`${motion} → ${duration ?? "nothing"} is not collapsed by the media block`);
      }
    }
    expect(uncollapsed).toEqual([]);
    expect(reduce).toContain("transition-duration: var(--primitive-duration-0) !important");
    expect(reduce).toContain("animation: none !important");
  });

  it("ships no keyframes and no smooth scrolling", () => {
    expect(css + rules).not.toMatch(/@keyframes|scroll-behavior/);
  });

  it("declares the colour scheme and never hides a scrollbar", () => {
    expect(css).toContain("color-scheme: dark");
    expect(css + rules).not.toMatch(/scrollbar-width:\s*none/);
    expect(css + rules).not.toMatch(/::-webkit-scrollbar\s*\{[^}]*display:\s*none/);
  });
});
