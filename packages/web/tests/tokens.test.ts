import { describe, expect, it } from "vitest";
import { TOKENS, THEME, ratioOn, src } from "../../../scripts/generate-styleguide.mjs";

// `src` is the sheet text the generator read, and `TOKENS` is its three layers, extracted at import
// time by the generator's own `layerBlock`/`tokensIn`. Measuring those two means this test reads the
// same slices the styleguide prints, so the page cannot drift from the test that holds it.
const css = src;

describe("the sheet", () => {
  it("declares three distinct layers, and counts them", () => {
    expect(TOKENS.primitive).toHaveLength(44);
    expect(TOKENS.semantic).toHaveLength(43);
    expect(TOKENS.component).toHaveLength(162);
    expect(new Set([TOKENS.primitive.length, TOKENS.semantic.length, TOKENS.component.length]).size).toBe(3);
  });

  // The mock's own dark mapping is 19 declarations written twice; prose cannot hold them together.
  it("states the same 19 themed roles in both dark blocks", () => {
    const darkA = [...css.matchAll(/@media \(prefers-color-scheme: dark\)[\s\S]*?\{([\s\S]*?)\n  \}/g)];
    const attr = /:root\[data-theme="dark"\] \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    const declared = (block: string): Map<string, string> =>
      new Map([...block.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
    expect(darkA).toHaveLength(1);
    const media = declared(darkA[0]![1]!);
    const behind = declared(attr);
    expect(media.size).toBe(19);
    expect([...behind.entries()]).toEqual([...media.entries()]);
    for (const name of media.keys()) expect(THEME.light.has(name)).toBe(true);
  });

  // 1340 - 2 x 54 = 1232 at 1440; at 390 the same rule gives 390 - 2 x 18 = 354, and a missing
  // 1024 gutter is what leaves 1304 of content at 1440. The mock measured 1232/1232.
  it("re-values the rail and the gutter at 768 and 1024, so the frame is the mock's at 1440", () => {
    expect(THEME.light.get("--w-page")).toBe("1340px");
    expect(THEME.light.get("--rail")).toBe("168px");
    expect(THEME.light.get("--gutter")).toBe("var(--s-3)");
    expect(css).toMatch(/@media \(min-width: 768px\) \{\s*:root \{\s*--gutter: var\(--s-5\);\s*--rail: var\(--rail-wide\);/);
    expect(css).toMatch(/@media \(min-width: 1024px\) \{ :root \{ --gutter: var\(--s-6\); \} \}/);
    expect(Number(THEME.light.get("--w-page")!.replace("px", "")) - 2 * 54).toBe(1232);
    expect(Number(THEME.light.get("--w-page")!.replace("px", "")) - 2 * 18).toBe(1304);
  });
});

const text: ReadonlyArray<readonly [string, string]> = [
  ["--ink", "--sheet"], ["--ink", "--field"], ["--ink", "--raised"],
  ["--ink-2", "--sheet"], ["--ink-2", "--field"], ["--ink-2", "--raised"],
  ["--ink-3", "--sheet"], ["--ink-3", "--field"], ["--ink-3", "--raised"],
  ["--fault", "--sheet"], ["--fault", "--field"], ["--fault", "--raised"],
  ["--fault", "--fault-wash"], ["--action-label", "--action"],
  ["--action-label", "--action-hover"], ["--ink-3", "--fault-wash"],
];
const boundary: ReadonlyArray<readonly [string, string]> = [
  ["--rule-strong", "--sheet"], ["--rule-strong", "--field"], ["--rule-strong", "--raised"],
  ["--mark", "--sheet"], ["--mark", "--field"], ["--mark", "--raised"],
  ["--focus", "--sheet"], ["--focus", "--field"],
];

for (const theme of ["light", "dark"] as const) {
  for (const [fg, bg] of text) {
    it(`keeps ${fg} on ${bg} at 4.5:1 in ${theme}`, () => {
      expect(ratioOn(theme, fg, bg)).toBeGreaterThanOrEqual(4.5);
    });
  }
  for (const [fg, bg] of boundary) {
    it(`keeps ${fg} on ${bg} at 3:1 in ${theme}`, () => {
      expect(ratioOn(theme, fg, bg)).toBeGreaterThanOrEqual(3);
    });
  }
}

// The three numbers docs/DESIGN.md 4.3 will print, pinned so the document and the sheet cannot drift.
it("measures the strong rule as 3.98 on the sheet, 3.62 on the field, 4.32 on the raised", () => {
  expect([ratioOn("light", "--rule-strong", "--sheet"), ratioOn("light", "--rule-strong", "--field"), ratioOn("light", "--rule-strong", "--raised")])
    .toEqual([3.98, 3.62, 4.32]);
});

it("names no face it cannot load and reaches for nothing", () => {
  expect(css).not.toMatch(/@font-face|url\(|@import/);
  expect(css).not.toContain("\"Archivo\"");
});
