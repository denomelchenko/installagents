#!/usr/bin/env node
// Renders docs/styleguide.html from packages/web/src/tokens.css.
//
// This file owns the token model, because rendering the styleguide is what forces every field of a
// token to be read: the name, the declared value, the resolved value, the purpose comment and the
// measured ratio. generate-tokens.mjs imports that model rather than parsing the stylesheet a
// second time, so the two generated artifacts cannot disagree about what a token says.
//
// The model is a THEME PAIR. The sheet states the light mapping on :root and the dark mapping twice,
// once behind the system preference and once behind data-theme; a ratio is a property of a theme,
// not of the sheet, so every contrast figure on the page and in packages/web/tests/tokens.test.ts is
// computed through `ratioOn(theme, token, ground)` and the page prints both themes.
//
// The three layer blocks and the restatements between them (the dark mapping twice, the frame's two
// re-values, the reduced-motion block) are inlined VERBATIM, byte for byte, into the page's single
// style element. The token tables and every contrast ratio on the page are computed here from that
// same source, so the page cannot print a value the stylesheet does not carry, and a hand edit to
// either file is caught by `--check` instead of being trusted.
//
// Usage:
//   node scripts/generate-styleguide.mjs           write docs/styleguide.html
//   node scripts/generate-styleguide.mjs --check   verify it, exit 1 on the first divergence
//   node scripts/generate-styleguide.mjs --stdout  print it, write nothing
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The single source of truth. Both generated artifacts are a pure function of this file. */
export const CSS_PATH = join(root, "packages/web/src/tokens.css");
export const STYLEGUIDE_PATH = join(root, "docs/styleguide.html");

export const src = readFileSync(CSS_PATH, "utf8");

/* ------------------------------------------------------------------ extraction */

const MARK = {
  primitive: "LAYER 1 of 3 - PRIMITIVE",
  semantic: "LAYER 2 of 3 - SEMANTIC",
  component: "LAYER 3 of 3 - COMPONENT",
};

/** The exact text of the :root block that follows a layer marker. */
function layerBlock(marker) {
  const at = src.indexOf(marker);
  const open = src.indexOf(":root {", at);
  const close = src.indexOf("\n}\n", open);
  return src.slice(open, close + 3).trimEnd();
}

/** name, value, purpose, measure for every declaration in a slice. */
function tokensIn(slice) {
  const out = [];
  for (const m of slice.matchAll(/^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/gm)) {
    const before = slice.slice(0, m.index);
    const close = before.lastIndexOf("*/");
    const open = before.lastIndexOf("/*", close);
    const cmt = close > -1 && open > -1 && before.slice(close + 2).trim() === "" ? before.slice(open, close) : "";
    const flat = cmt.replace(/\s*\n\s*/g, " ");
    // The comment contract has exactly two keys. `flat` collapses the line break between them to
    // one space, so a `\s{2,}[a-z]+:` terminator can never match; each key ends at the other one.
    const grab = (k) => {
      const ends = ["purpose", "measure"].filter((key) => key !== k).join("|");
      const r = new RegExp(`${k}:\\s*([\\s\\S]*?)(?=\\s+(?:${ends}):|$)`).exec(flat);
      return r ? r[1].replace(/\s+/g, " ").trim() : "";
    };
    out.push({ name: m[1], value: m[2].replace(/\s+/g, " ").trim(), purpose: grab("purpose"), measure: grab("measure") });
  }
  return out;
}

export const BLOCK = { primitive: layerBlock(MARK.primitive), semantic: layerBlock(MARK.semantic), component: layerBlock(MARK.component) };
export const TOKENS = {
  primitive: tokensIn(BLOCK.primitive),
  semantic: tokensIn(BLOCK.semantic),
  component: tokensIn(BLOCK.component),
};

/**
 * The restatements between the semantic block and the component block: the dark mapping twice, the
 * explicit light theme, the frame's two re-values and the reduced-motion block. They are inlined
 * with the layers, in source order, because they are what makes the inlined copy render the page.
 */
function restatedSlice() {
  const from = src.indexOf(BLOCK.semantic) + BLOCK.semantic.length;
  const to = src.indexOf(BLOCK.component);
  return src.slice(from, to).trim();
}
export const RESTATED = restatedSlice();

/** Every declaration of a slice as name -> value, first declaration of a name winning. */
const declarationsIn = (text) => {
  const out = new Map();
  for (const m of text.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)) if (!out.has(m[1])) out.set(m[1], m[2].replace(/\s+/g, " ").trim());
  return out;
};

/**
 * The theme pair. `light` is the sheet as :root states it, `dark` is that plus the mapping behind the
 * system preference, which packages/web/tests/tokens.test.ts proves equal to the one behind
 * data-theme. Both maps carry every layer, so a var() chain resolves to a literal inside one theme.
 */
const SHEET_VALUES = new Map([...TOKENS.primitive, ...TOKENS.semantic, ...TOKENS.component].map((t) => [t.name, t.value]));
/** The declared value of every name in the sheet, the later layer winning as it does in a browser. */
export const VALUE = SHEET_VALUES;
const darkMapping = () => /@media \(prefers-color-scheme: dark\)[\s\S]*?\{([\s\S]*?)\n  \}/.exec(src)?.[1] ?? "";
export const THEME = {
  light: SHEET_VALUES,
  dark: new Map([...SHEET_VALUES, ...declarationsIn(darkMapping())]),
};

/** The value a name resolves to inside one theme, or "" when the sheet does not declare it. */
const resolveIn = (map, value, depth = 0) => {
  if (typeof value !== "string") return "";
  if (depth > 12 || !value.includes("var(")) return value;
  const next = value.replace(/var\((--[a-z0-9-]+)\)/g, (_, n) => map.get(n) ?? _);
  return next === value ? value : resolveIn(map, next, depth + 1);
};

/** Follow var() references to a literal in the light theme, or give up and return the original. */
export function resolve(value, depth = 0) {
  if (value === undefined) throw new Error("resolve() called with an unknown token");
  return resolveIn(THEME.light, value, depth);
}

/** The three grounds, per theme, resolved from the sheet rather than copied beside it. */
const groundsOf = (theme) => ({ sheet: resolveIn(THEME[theme], "--sheet"), field: resolveIn(THEME[theme], "--field"), raised: resolveIn(THEME[theme], "--raised") });
export const GROUNDS = { light: groundsOf("light"), dark: groundsOf("dark") };

/** The WCAG 2.x ratio of a token against a ground token, in one theme, to two decimals. */
export function ratioOn(theme, token, ground) {
  const map = THEME[theme];
  return Number(ratio(resolveIn(map, map.get(token)), resolveIn(map, map.get(ground))).toFixed(2));
}

/** The WCAG 2.x ratio between any two colours of one theme, to two decimals. */
export function ratioBetween(theme, foreground, background) {
  const map = THEME[theme];
  return Number(ratio(resolveIn(map, map.get(foreground)), resolveIn(map, map.get(background))).toFixed(2));
}

/* ------------------------------------------------------------------ colour maths */

const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
};
export const ratio = (a, b) => {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
};
export const r2 = (a, b) => ratio(a, b).toFixed(2);
export const isHex = (v) => /^#[0-9a-fA-F]{6}$/.test(v);

/**
 * The three layers must be three blocks. A marker that does not move parses the same block three
 * times, and every count on this page then agrees with itself while measuring nothing: that is the
 * silent mis-parse the counts in tokens.test.ts exist to refuse, and this is the loud half of it.
 */
export function assertDistinctLayers() {
  const layers = ["primitive", "semantic", "component"];
  for (const layer of layers) {
    if (TOKENS[layer].length === 0) {
      throw new Error(`layer ${layer} reads no declaration: its marker no longer names a :root block of packages/web/src/tokens.css`);
    }
  }
  for (const [a, b] of [["primitive", "semantic"], ["primitive", "component"], ["semantic", "component"]]) {
    if (BLOCK[a] === BLOCK[b]) {
      throw new Error(`the ${a} and the ${b} layers inline the same block: the two markers resolve to one declaration block, so every count on this page would be that block's count twice`);
    }
    const [namesA, namesB] = [TOKENS[a], TOKENS[b]].map((tokens) => tokens.map((t) => t.name).join("\n"));
    if (namesA === namesB) {
      throw new Error(`the ${a} and the ${b} layers declare the same ${TOKENS[a].length} names: the markers resolve to one block, and the layer counts cannot tell a parse from a copy`);
    }
  }
}

/* ------------------------------------------------------------------ html helpers */

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const code = (s) => `<code>${esc(s)}</code>`;

/** One row per token: swatch, name, declared value, purpose and measure. */
function tokenRows(layer) {
  return TOKENS[layer]
    .map((t) => {
      const resolved = resolve(t.value);
      const swatch = isHex(resolved)
        ? `<span class="sg-swatch" style="background: var(${t.name})" aria-hidden="true"></span>`
        : "";
      const shown = resolved === t.value ? code(t.value) : `${code(t.value)}<br><span class="sg-resolved">${esc(resolved)}</span>`;
      return `<tr><td class="sg-col-swatch">${swatch}</td><td>${code(t.name)}</td><td>${shown}</td><td>${esc(t.purpose)}</td><td class="sg-col-measure">${esc(t.measure)}</td></tr>`;
    })
    .join("\n");
}

function tokenTable(layer, caption) {
  return `<div class="sg-scroll" tabindex="0" role="region" aria-label="Token table: ${esc(caption)}">
<table class="sg-table">
<caption>${esc(caption)}</caption>
<thead><tr><th scope="col">Sample</th><th scope="col">Token</th><th scope="col">Value</th><th scope="col">Purpose</th><th scope="col">Measured</th></tr></thead>
<tbody>
${tokenRows(layer)}
</tbody></table>
</div>`;
}

/** A role measured against every ground it may sit on, in one theme. The figure is never copied. */
function contrastRow(theme, token, floor, role) {
  const value = resolveIn(THEME[theme], THEME[theme].get(token));
  const on = (ground) => ratioOn(theme, token, `--${ground}`);
  const measured = [on("sheet"), on("field"), on("raised")];
  const verdict =
    floor === null
      ? "no floor: it is not a boundary"
      : measured.every((r) => r >= floor)
        ? "passes on all three grounds"
        : measured.some((r) => r >= floor)
          ? "passes on some grounds only"
          : "fails";
  const cells = measured.map((r) => `<td class="sg-num">${r.toFixed(2)}:1</td>`).join("");
  return `<tr><td>${code(token)}</td><td>${code(value)}</td><td>${esc(role)}</td>${cells}<td class="sg-num">${floor === null ? "none" : floor}</td><td>${esc(verdict)}</td></tr>`;
}

/** The text roles: measured on every ground, floor 4.5:1. */
const TEXT_ROLES = [
  ["--ink", 4.5, "body, headings, values, state words, and the action's fill"],
  ["--ink-2", 4.5, "secondary values, digests, and the action fill on hover"],
  ["--ink-3", 4.5, "evidence, labels, meta, an axis name and a table header"],
  ["--fault", 4.5, "the mark of drift, a failed axis's border, and a fault's own text"],
  ["--fault-deep", 4.5, "the deep form of the signal"],
];

/** The non-text roles: floor 3:1 where the thing is a boundary a reader operates, none where it is decoration. */
const NON_TEXT_ROLES = [
  ["--rule-strong", 3, "an input edge, a table frame, a dialog edge"],
  ["--mark", 3, "a tick, a hatch, a mark that carries no word"],
  ["--focus", 3, "every focus ring, drawn outside the control with a 2px offset"],
  ["--rule", null, "a rule between two groups. Decoration"],
  ["--rule-hair", null, "a rule between two rows. Decoration"],
];

/** Pairs whose background is a fill, not a ground: the label on the action, and a fault's own text. */
const FILL_PAIRS = [
  ["--action-label", "--action", 4.5, "the label on the primary action"],
  ["--action-label", "--action-hover", 4.5, "the label while the action is hovered or pressed"],
  ["--fault", "--fault-wash", 4.5, "a drift word on the wash a notice prints it on"],
  ["--ink-3", "--fault-wash", 4.5, "the supporting line inside that notice"],
];

function themeContrast(theme) {
  const grounds = GROUNDS[theme];
  return `<h3>The ${theme} theme</h3>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Semantic roles, ${theme} theme">
<table class="sg-table">
<caption>Layer 2, recomputed in the ${theme} theme. The grounds are ${code("--sheet")} ${esc(grounds.sheet)}, ${code("--field")} ${esc(grounds.field)} and ${code("--raised")} ${esc(grounds.raised)}.</caption>
<thead><tr><th scope="col">Token</th><th scope="col">Value</th><th scope="col">Role</th><th scope="col">On sheet</th><th scope="col">On field</th><th scope="col">On raised</th><th scope="col">Floor</th><th scope="col">Verdict</th></tr></thead>
<tbody>
${[...TEXT_ROLES, ...NON_TEXT_ROLES].map(([token, floor, role]) => contrastRow(theme, token, floor, role)).join("\n")}
</tbody>
</table>
</div>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Pairs against a fill, ${theme} theme">
<table class="sg-table">
<caption>Measured against the fill they sit on, not against a ground, in the ${theme} theme.</caption>
<thead><tr><th scope="col">Foreground</th><th scope="col">Background</th><th scope="col">Note</th><th scope="col">Ratio</th><th scope="col">Floor</th><th scope="col">Verdict</th></tr></thead>
<tbody>
${FILL_PAIRS.map(([fg, bg, floor, role]) => {
  const measured = ratioBetween(theme, fg, bg);
  const verdict = measured >= floor ? "passes" : "fails, so this pairing is banned";
  return `<tr><td>${code(fg)}</td><td>${code(bg)}</td><td>${esc(role)}</td><td class="sg-num">${measured.toFixed(2)}:1</td><td class="sg-num">${floor}</td><td>${esc(verdict)}</td></tr>`;
}).join("\n")}
</tbody>
</table>
</div>`;
}

/* ------------------------------------------------------------------ specimens */

const AXES = [
  { name: "Format", evidenceKind: "validator" },
  { name: "Provenance", evidenceKind: "source" },
  { name: "Scanned", evidenceKind: "scanner" },
  { name: "Signed", evidenceKind: "attestation" },
];

/** One axis element. state is reached | unreached | failed | unevidenced. */
function axis(name, stateWord, evidence, state) {
  const cls = { reached: "is-reached", unreached: "is-unreached", failed: "is-failed", unevidenced: "is-unreached" }[state];
  const word = state === "failed" ? `<dd class="sg-axis-state sg-axis-state-failed">${esc(stateWord)}</dd>` : `<dd class="sg-axis-state">${esc(stateWord)}</dd>`;
  return `<dl class="sg-axis ${cls}">
  <dt class="sg-axis-legend"><span class="sg-axis-mark" aria-hidden="true"></span>${esc(name)}</dt>
  ${word}
  <dd class="sg-axis-evidence">${esc(evidence)}</dd>
</dl>`;
}

const AXIS_GROUPS = [
  {
    title: "Filled: every axis reached with evidence",
    note: "The state of an artifact whose source published everything the four axes ask for. All four marks are filled, in ink: nothing healthy is coloured.",
    axes: [
      axis("Format", "parsed", "manifest parsed; sha256 digest present", "reached"),
      axis("Provenance", "licence declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c, licence Apache-2.0", "reached"),
      axis("Scanned", "scanned", "scanner gitleaks 8.18.0, input tree sha256-9ab3, finished 2026-10-14T09:12Z, findings 0", "reached"),
      axis("Signed", "attested", "verification result: attestation published by the source for revision 4f9c1ab", "reached"),
    ],
  },
  {
    title: "Unfilled: the honest default",
    note: "An unrun scan and an unstated signature are the normal case, not a fault. The marks are 1px outlines in the neutral mark colour, the borders and words are neutral, and the word error appears nowhere near them.",
    axes: [
      axis("Format", "parsed", "manifest parsed; sha256 digest present", "reached"),
      axis("Provenance", "licence declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c, licence Apache-2.0", "reached"),
      axis("Scanned", "not scanned", "The hub runs no scanner.", "unreached"),
      axis("Signed", "no attestation", "The hub reads no attestation yet.", "unreached"),
    ],
  },
  {
    title: "Failed: the format and scan axes",
    note: "A failed axis is filled in the signal colour, and its state word is the same colour. The rest of the page renders normally: the handoff block stays visible, because the product does not gate installation on its own format check.",
    axes: [
      axis("Format", "unreadable", "JSON parse error at line 12: expected a comma after the description field", "failed"),
      axis("Provenance", "licence declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c, licence Apache-2.0", "reached"),
      axis("Scanned", "scan failed", "scanner gitleaks 8.18.0 exited 1: the scanner could not read the input tree", "failed"),
      axis("Signed", "no attestation", "The hub reads no attestation yet.", "unreached"),
    ],
  },
  {
    title: "Missing evidence: the axis still prints its word",
    note: "An outline mark, an unreached border, and the state word printed as usual. The evidence line is the fixed sentence, because there is no data string to print.",
    axes: [
      axis("Format", "parsed", "manifest parsed; sha256 digest present", "reached"),
      axis("Provenance", "licence declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c, licence Apache-2.0", "reached"),
      axis("Scanned", "not scanned", "This source states nothing about this axis.", "unevidenced"),
      axis("Signed", "no attestation", "This source states nothing about this axis.", "unevidenced"),
    ],
  },
];

const VOCABULARY = [
  ["Format", "parsed", "reached", "filled, the ink the page is written in"],
  ["Format", "not parsed", "unreached", "outline, the neutral mark colour"],
  ["Format", "unreadable", "failed", "filled, the signal colour"],
  ["Provenance", "licence declared", "reached", "filled, the ink the page is written in"],
  ["Provenance", "not declared", "unreached", "outline, the neutral mark colour"],
  ["Provenance", "mismatch", "failed", "filled, the signal colour"],
  ["Scanned", "scanned", "reached", "filled, the ink the page is written in"],
  ["Scanned", "not scanned", "unreached", "outline, the neutral mark colour"],
  ["Scanned", "scan failed", "failed", "filled, the signal colour"],
  ["Signed", "attested", "reached", "filled, the ink the page is written in"],
  ["Signed", "no attestation", "unreached", "no failed state exists for this axis"],
];

const MARK_OF = { reached: "sg-mark-reached", unreached: "sg-mark-unreached", failed: "sg-mark-failed" };
const BORDER_OF = { reached: "sg-border-reached", unreached: "", failed: "sg-border-failed" };

const vocabularyRows = VOCABULARY.map(
  ([axisName, phrase, state, note]) =>
    `<tr><td>${esc(axisName)}</td><td><span class="sg-vocab-mark ${MARK_OF[state]}" aria-hidden="true"></span> <span class="sg-vocab-word ${state === "failed" ? "sg-axis-state-failed" : ""}">${esc(phrase)}</span></td><td><span class="sg-vocab-box ${BORDER_OF[state]}">${esc(note)}</span></td></tr>`,
).join("\n");

/** The five install states, closed. A sixth word is a defect, and colour never carries one alone. */
const STATES = [
  ["present", "the bytes on disk match the digest the lock records, at the path the lock records", "filled ink square"],
  ["drift", "the file is there and its bytes no longer match the recorded digest", "filled signal square"],
  ["missing", "the lock records a path and nothing answers at it", "neutral outline"],
  ["shadowed", "a second lock entry claims the same name and its digest is the one on disk", "half-filled, in the boundary colour"],
  ["unreadable", "the record could not be read at all, so no state can be stated about it", "filled signal square, marked by the empty word"],
];

const STATES_OF = new Map(STATES.map(([word]) => [word, word]));
const MARK_OF_STATE = { present: "sg-state-present", drift: "sg-state-drift", missing: "sg-state-missing", shadowed: "sg-state-shadowed", unreadable: "sg-state-unreadable" };

const stateCells = STATES.map(
  ([word, meaning, mark]) =>
    `<tr><td><span class="sg-mark ${MARK_OF_STATE[word]}" aria-hidden="true"></span> ${code(word)}</td><td>${esc(meaning)}</td><td>${esc(mark)}</td></tr>`,
).join("\n");

const MATRIX_ROWS = [
  ["demo-skill", "Claude Code", "present", "hub", "~/.agents/skills/demo-skill"],
  ["demo-mcp", "Codex", "present", "hub", "~/.agents/mcp/demo-mcp"],
  ["knocked-out", "Cursor", "missing", "hub", "~/.agents/skills/knocked-out"],
  ["edited-locally", "DSH", "drift", "hub", "~/.agents/skills/edited-locally"],
  ["hand-placed", "Windsurf", "present", "foreign (not ours)", "~/.codeium/windsurf/skills/hand-placed"],
  ["rival-copy", "OpenHands", "shadowed", "hub", "~/.agents/skills/rival-copy"],
  ["damaged-record", "Claude Code", "unreadable", "hub", "~/.agents/skills/damaged-record"],
];

/** The mark of a state, in the shape the five words carry. Colour is redundant with the word. */
function markCell(state) {
  if (!STATES_OF.has(state)) throw new Error(`the matrix names a state the sheet does not carry: ${state}`);
  return `<span class="sg-mark ${MARK_OF_STATE[state]}" aria-hidden="true"></span>`;
}

const matrixBody = MATRIX_ROWS.map(
  ([name, harness, state, origin, path]) => {
    const faulted = state === "drift" || state === "missing" || state === "unreadable";
    const cls = `sg-state ${faulted ? "sg-state-faulted" : "sg-state-settled"}`;
    const foreign = origin.startsWith("foreign") ? " sg-origin-foreign" : "";
    return `<tr><td>${esc(name)}</td><td>${esc(harness)}</td><td class="${cls}">${markCell(state)} ${esc(state)}</td><td class="sg-origin${foreign}">${esc(origin)}</td><td class="sg-mono sg-wrap">${esc(path)}</td></tr>`;
  },
).join("\n");

/* ------------------------------------------------------------------ the page */

const CSS_TEXT = [
  "/* =============================================================================",
  "   Duplication notice.",
  "   Everything between the NEXT line and the marker comment that closes the inlined",
  "   block below is inlined VERBATIM, byte for byte, from packages/web/src/tokens.css:",
  "   the three layer blocks, and between them the dark mapping twice, the frame's two",
  "   re-values and the reduced-motion block.",
  "   That file is the normative technical source; docs/DESIGN.md is the normative design",
  "   source; and this page exists because GitHub Pages has no build step, so it cannot",
  "   fetch the stylesheet as a separate file.",
  "   The copy lives at exactly one place: this style element, and nowhere else in this",
  "   document. There is no second copy, no partial copy and no restatement of a value.",
  "   Change packages/web/src/tokens.css and this page together, in one commit.",
  "   ============================================================================= */",
  "",
  BLOCK.primitive,
  "",
  BLOCK.semantic,
  "",
  RESTATED,
  "",
  BLOCK.component,
  "",
  "/* END OF INLINED TOKENS: everything below this line is this page's own presentation CSS.",
  "   No hex literal appears below this line; every colour, length and duration is a",
  "   reference to a token that was just inlined, or the direction's own intrinsic measure",
  "   stated once beside the rule that uses it. */",
].join("\n");

const OWN_CSS = `
*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--sheet);
  color: var(--ink);
  font-family: var(--f-prose);
  font-size: var(--px-15);
  line-height: var(--lh-15);
}

.sg-skip {
  position: absolute;
  left: var(--s-4);
  top: var(--s-2);
  transform: translateY(-200%);
  display: inline-block;
  background: var(--action);
  color: var(--action-label);
  padding: 12px 16px;
  font-weight: var(--w-semi);
  text-decoration: none;
}
.sg-skip:focus-visible, .sg-skip.is-focus {
  outline: 2px solid var(--focus);
  outline-offset: 2px;
  transform: none;
  position: static;
}

.sg-wrap { max-width: var(--w-page); margin: 0 auto; padding: 0 var(--gutter); }
main > section { margin-top: var(--s-7); }
main > section > h2 { margin-top: 0; }

h1, h2, h3 { margin: 0; font-family: var(--f-prose); }
h1 { font-size: var(--px-44); line-height: var(--lh-44); font-weight: var(--w-semi); letter-spacing: var(--tr-44); }
h2 { font-size: var(--px-28); line-height: var(--lh-28); font-weight: var(--w-semi); letter-spacing: var(--tr-28); margin-top: 0; }
h3 { font-size: var(--px-15); line-height: var(--lh-15); font-weight: var(--w-semi); margin-top: var(--s-6); }
h4 { font-size: var(--px-13); line-height: var(--lh-13); font-weight: var(--w-semi); margin: var(--s-5) 0 0; }
p { max-width: var(--w-measure); }
p, ul, ol, dl { margin: var(--s-3) 0 0; }

a { color: var(--ink); text-decoration-line: underline; text-decoration-thickness: 1px; text-underline-offset: 3px; }
a:visited { color: var(--ink-3); }
a:hover { text-decoration-thickness: 2px; }
a:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }

code, .sg-mono { font-family: var(--f-data); font-variant-numeric: tabular-nums; }
code { font-size: var(--px-13); }
.sg-num { font-family: var(--f-data); font-variant-numeric: tabular-nums; white-space: nowrap; }
.sg-caption { color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); }
.sg-lead { color: var(--ink-2); font-size: var(--px-15); line-height: var(--lh-15); }

.sg-index { border-bottom: 1px solid var(--rule); padding: var(--s-4) 0; }
.sg-index ul { display: flex; flex-wrap: wrap; gap: var(--s-3); margin: 0; padding: 0; list-style: none; }
.sg-index a { font-size: var(--px-13); }

.sg-table { border-collapse: collapse; width: 100%; margin-top: var(--s-3); }
.sg-table caption { text-align: left; color: var(--ink-3); font-size: var(--px-13); padding-bottom: var(--s-1); }
.sg-table th, .sg-table td { border-bottom: 1px solid var(--rule-hair); padding: var(--cell-pad-y) var(--cell-pad-x); text-align: left; vertical-align: top; }
.sg-table th { color: var(--ink-3); font-size: var(--px-13); font-weight: var(--w-reg); }
.sg-table td { font-size: var(--px-13); line-height: var(--lh-13); }
.sg-col-swatch { width: 40px; }
.sg-col-measure { min-width: 220px; }
.sg-resolved { color: var(--ink-2); }

.sg-swatch { display: inline-block; width: 10px; height: 10px; vertical-align: middle; outline: 1px solid var(--rule-strong); }

.sg-specimen { background: var(--raised); border: 1px solid var(--rule); padding: var(--s-3); margin-top: var(--s-3); }
.sg-specimen > :first-child { margin-top: 0; }

.sg-row { display: flex; flex-wrap: wrap; gap: var(--s-3); align-items: center; margin-top: var(--s-3); }
.sg-grid { display: grid; gap: var(--s-3); margin-top: var(--s-3); grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }

.sg-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: 44px;
  padding: 0 var(--s-4);
  background: var(--action);
  color: var(--action-label);
  border: 1px solid var(--action);
  font-family: var(--f-prose);
  font-size: var(--px-15);
  font-weight: var(--w-semi);
  cursor: pointer;
  transition: background-color var(--dur-1) var(--ease);
}
.sg-btn:hover, .sg-btn.is-hover { background: var(--action-hover); color: var(--action-label); }
.sg-btn:active, .sg-btn.is-active { background: var(--action-hover); color: var(--action-label); }
.sg-btn:focus-visible, .sg-btn.is-focus { outline: 2px solid var(--focus); outline-offset: 2px; }
.sg-btn:disabled, .sg-btn.is-disabled { background: var(--raised); color: var(--ink-3); border-color: var(--rule-strong); cursor: not-allowed; }

.sg-link { color: var(--ink); text-decoration-line: underline; text-decoration-thickness: 1px; text-underline-offset: 3px; transition: text-decoration-thickness var(--dur-1) var(--ease); }
.sg-link:hover, .sg-link.is-hover { text-decoration-thickness: 2px; }
.sg-link:focus-visible, .sg-link.is-focus { outline: 2px solid var(--focus); outline-offset: 2px; }

.sg-field { display: block; margin-top: var(--s-3); }
.sg-field > span { display: block; color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); margin-bottom: var(--s-1); }
.sg-input, .sg-select {
  display: block; width: 100%; max-width: 320px;
  min-height: 44px;
  padding: 0 var(--s-2);
  background: var(--raised);
  color: var(--ink);
  border: 1px solid var(--rule-strong);
  font-family: var(--f-prose);
  font-size: var(--px-15);
  caret-color: var(--ink);
}
.sg-input:focus-visible, .sg-select:focus-visible, .sg-input.is-focus, .sg-select.is-focus { outline: 2px solid var(--focus); outline-offset: 2px; }
.sg-input:disabled, .sg-select:disabled { background: var(--field); color: var(--ink-3); border-color: var(--rule); }

.sg-nav { display: flex; flex-wrap: wrap; align-items: center; gap: var(--s-4); min-height: 64px; border-bottom: 1px solid var(--rule); }
.sg-wordmark { color: var(--ink); font-weight: var(--w-semi); text-decoration: none; font-size: var(--px-15); }
.sg-nav ul { display: flex; flex-wrap: wrap; gap: var(--s-4); margin: 0; padding: 0; list-style: none; }
.sg-nav li a { color: var(--ink); font-size: var(--px-15); }

.sg-footer { border-top: 1px solid var(--rule); margin-top: var(--s-8); padding: var(--s-4) 0 var(--s-6); color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); }
.sg-footer p { display: flex; flex-wrap: wrap; gap: var(--s-3); margin: 0; }

.sg-hero { padding-top: 64px; }
.sg-hero-h1 { margin: 0; max-width: none; font-size: var(--px-44); line-height: var(--lh-44); font-weight: var(--w-semi); letter-spacing: var(--tr-44); }
.sg-hero-sub { color: var(--ink-2); font-size: var(--px-15); line-height: var(--lh-15); margin-top: var(--s-3); }
.sg-hero-state { color: var(--ink-3); font-family: var(--f-data); font-variant-numeric: tabular-nums; font-size: var(--px-13); line-height: var(--lh-13); margin-top: var(--s-3); }
.sg-hero-action { margin-top: var(--s-4); }
.sg-state-line { color: var(--ink-3); font-family: var(--f-data); font-variant-numeric: tabular-nums; font-size: var(--px-13); line-height: var(--lh-13); }

.sg-scroll { overflow-x: auto; border: 1px solid var(--table-rule); margin-top: var(--s-3); }
.sg-scroll:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.sg-matrix { border-collapse: collapse; width: 100%; }
.sg-matrix th, .sg-matrix td { border-bottom: 1px solid var(--table-rule); padding: var(--cell-pad-y) var(--cell-pad-x); text-align: left; white-space: nowrap; }
.sg-matrix th { color: var(--ink-3); font-size: var(--px-13); font-weight: var(--w-reg); }
.sg-matrix td { font-size: var(--px-13); }
.sg-matrix td:nth-child(1) { color: var(--ink); font-family: var(--f-prose); font-size: var(--px-15); }
.sg-wrap-mono { white-space: normal; overflow-wrap: anywhere; font-family: var(--f-data); }

.sg-mark { display: inline-block; width: 10px; height: 10px; vertical-align: middle; }
.sg-state-present { background: var(--mark-present); }
.sg-state-drift { background: var(--mark-drift); }
.sg-state-missing { outline: 1px solid var(--mark-missing); }
.sg-state-shadowed { background: var(--mark-shadowed); }
.sg-state-unreadable { background: var(--mark-unreadable); }
.sg-state { white-space: nowrap; }
.sg-state-settled { color: var(--ink); }
.sg-state-faulted { color: var(--fault); }
.sg-origin { color: var(--ink-2); }
.sg-origin-foreign { color: var(--ink-3); }

.sg-mark-reached { background: var(--mark-present); }
.sg-mark-unreached { outline: 1px solid var(--mark-missing); }
.sg-mark-failed { background: var(--mark-unreadable); }

.sg-axis { display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: var(--s-1); row-gap: var(--s-1); align-items: baseline; margin: 0; background: var(--raised); border: 1px solid var(--rule); padding: var(--s-2) var(--s-3); }
.sg-axis + .sg-axis { margin-top: var(--s-2); }
.sg-axis.is-reached { border-color: var(--rule); }
.sg-axis.is-failed { border-color: var(--fault); }
.sg-axis-legend { display: inline-flex; align-items: center; gap: var(--s-1); color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); font-weight: var(--w-reg); }
.sg-axis-mark { display: inline-block; width: 10px; height: 10px; vertical-align: middle; }
.sg-axis.is-reached .sg-axis-mark { background: var(--mark-present); }
.sg-axis.is-failed .sg-axis-mark { background: var(--mark-unreadable); }
.sg-axis.is-unreached .sg-axis-mark { outline: 1px solid var(--mark-missing); }
.sg-axis-state { margin: 0; color: var(--ink); font-size: var(--px-15); line-height: var(--lh-15); font-weight: var(--w-semi); }
.sg-axis-state-failed { color: var(--fault); }
.sg-axis-evidence { grid-column: 2; margin: 0; color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); overflow-wrap: anywhere; }

.sg-vocab-mark { display: inline-block; width: 10px; height: 10px; vertical-align: middle; }
.sg-vocab-word { color: var(--ink); font-weight: var(--w-semi); }
.sg-vocab-box { display: inline-block; border: 1px solid var(--rule); padding: var(--s-1) var(--s-2); color: var(--ink-3); font-size: var(--px-13); }
.sg-border-reached { border-color: var(--rule-strong); }
.sg-border-failed { border-color: var(--fault); }

.sg-notice { border: 1px solid var(--fault); padding: var(--s-3); margin-top: var(--s-3); }
.sg-notice p { margin: 0; }
.sg-notice-word { color: var(--fault); font-weight: var(--w-semi); }

.sg-handoff { background: var(--raised); border: 1px solid var(--rule); padding: var(--s-3); margin-top: var(--s-3); }
.sg-handoff-command { font-family: var(--f-data); font-size: var(--px-15); line-height: var(--lh-15); color: var(--ink); user-select: all; overflow-wrap: anywhere; }
.sg-handoff p { margin: var(--s-2) 0 0; }
.sg-handoff p:first-child { margin-top: 0; }

.sg-result { background: var(--raised); border: 1px solid var(--rule); padding: var(--s-3); margin-top: var(--s-2); }
.sg-result-line1 { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s-2); }
.sg-result-name { font-size: var(--px-15); line-height: var(--lh-15); }
.sg-result-meta { color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); }
.sg-result-digest { color: var(--ink-2); font-family: var(--f-data); font-size: var(--px-13); overflow-wrap: anywhere; }
.sg-result-axes { display: flex; flex-wrap: wrap; gap: var(--s-3); margin-top: var(--s-1); }
.sg-result-axis { font-size: var(--px-13); line-height: var(--lh-13); }
.sg-result-axis .sg-axis-name { color: var(--ink-3); }
.sg-result-axis .sg-axis-word { color: var(--ink-2); }
.sg-result-axis .sg-axis-word-failed { color: var(--fault); }

.sg-empty { margin-top: var(--s-3); }
.sg-empty-sentence { color: var(--ink); font-size: var(--px-15); line-height: var(--lh-15); margin: 0; }
.sg-empty-support { color: var(--ink-3); font-size: var(--px-13); line-height: var(--lh-13); margin: var(--s-1) 0 0; }

.sg-type-sample { display: block; margin-top: var(--s-4); }
.sg-type-sample .sg-type-meta { color: var(--ink-3); font-family: var(--f-data); font-size: var(--px-13); line-height: var(--lh-13); display: block; margin-bottom: var(--s-1); }

.sg-space-track { display: block; background: var(--ink-3); height: var(--s-1); }
.sg-space-row { display: grid; grid-template-columns: max-content max-content 1fr; align-items: center; gap: var(--s-2); margin-top: var(--s-2); font-size: var(--px-13); color: var(--ink-2); }

.sg-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--s-1) var(--s-3); margin-top: var(--s-3); font-size: var(--px-13); }
.sg-kv dt { color: var(--ink-3); }
.sg-kv dd { margin: 0; font-family: var(--f-data); overflow-wrap: anywhere; }

.sg-motion-demo { display: inline-block; background: var(--action); color: var(--action-label); padding: var(--s-1) var(--s-3); transition: background-color var(--dur-2) var(--ease); }
.sg-motion-demo:hover { background: var(--action-hover); }

@media (min-width: 768px) {
  main > section { margin-top: var(--s-7); }
}
@media (min-width: 1024px) {
  .sg-hero-h1 { font-size: var(--px-60); line-height: var(--lh-60); letter-spacing: var(--tr-60); }
}
`;


/** The styleguide, rendered from the token model. Pure: same tokens, same page, always. */
export function renderStyleguide() {
  assertDistinctLayers();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Styleguide - installagents</title>
<style>
${CSS_TEXT}

${OWN_CSS}
</style>
</head>
<body>
<a class="sg-skip" href="#content">Skip to content</a>
<div class="sg-wrap">

<header>
<nav class="sg-index" aria-label="Styleguide sections">
<ul>
<li><a href="#duplication">What is duplicated</a></li>
<li><a href="#layer-1">Layer 1, primitive</a></li>
<li><a href="#layer-2">Layer 2, semantic</a></li>
<li><a href="#layer-3">Layer 3, component</a></li>
<li><a href="#contrast">Measured contrast</a></li>
<li><a href="#type">Type scale</a></li>
<li><a href="#space">Space scale</a></li>
<li><a href="#radius">Radius</a></li>
<li><a href="#nav">Nav</a></li>
<li><a href="#hero">Hero</a></li>
<li><a href="#buttons">Buttons</a></li>
<li><a href="#links">Links</a></li>
<li><a href="#controls">Form controls</a></li>
<li><a href="#matrix">Installed matrix</a></li>
<li><a href="#results">Catalog results</a></li>
<li><a href="#axes">Trust axes</a></li>
<li><a href="#vocabulary">Axis vocabulary</a></li>
<li><a href="#states">State vocabulary</a></li>
<li><a href="#notices">Notices</a></li>
<li><a href="#handoff">Handoff</a></li>
<li><a href="#artifact">Artifact card</a></li>
<li><a href="#empty">Empty states</a></li>
<li><a href="#errors">Error presentations</a></li>
<li><a href="#motion">Motion</a></li>
<li><a href="#checks">Checks</a></li>
</ul>
</nav>
<h1>Styleguide</h1>
<p class="sg-lead">Every token and every component state of the public catalog design system, rendered by one page that makes no network request and runs no script.</p>
<p class="sg-caption">Normative source: docs/DESIGN.md. Technical source of every value on this page: packages/web/src/tokens.css. Colors, type, space, shape and motion are shown at their shipped values; every ratio printed here is computed from the two hex values with the WCAG 2.x relative luminance formula, for the theme named above the table, and is reproducible by hand.</p>
</header>

<main id="content" tabindex="-1">

<section id="duplication">
<h2>What is duplicated, and where</h2>
<p>The three token layers and the restatements between them are inlined into this page's single <code>&lt;style&gt;</code> element <strong>verbatim, byte for byte</strong>, from <code>packages/web/src/tokens.css</code>. GitHub Pages serves static files with no build step, so this page cannot fetch the stylesheet, and a page that opened from the filesystem with a request to a sibling CSS file would fail the one rule the surface is built on.</p>
<p>So the duplication is stated rather than hidden: it lives at <strong>exactly one place</strong>, the <code>&lt;style&gt;</code> element in the head of <code>docs/styleguide.html</code>, between the duplication notice and the marker comment that closes it. There is no second copy in this document, no partial copy, and no restatement of a value anywhere else on the page. Every table below is generated from that same block, so the page cannot print a value the stylesheet does not carry.</p>
<dl class="sg-kv">
<dt>Normative design source</dt><dd>docs/DESIGN.md</dd>
<dt>Normative technical source</dt><dd>packages/web/src/tokens.css</dd>
<dt>Machine-readable echo</dt><dd>assets/design-tokens.json</dd>
<dt>Token layers inlined</dt><dd>${TOKENS.primitive.length} primitive, ${TOKENS.semantic.length} semantic, ${TOKENS.component.length} component</dd>
<dt>Themes stated</dt><dd>light on <code>:root</code>, dark twice: behind the system preference and behind <code>data-theme</code></dd>
<dt>Change rule</dt><dd>both files change in one commit</dd>
</dl>

<h3>Authority, in order</h3>
<p>Naming a source is not the same as ranking it, so the ranking is written down. Where two of these disagree, the earlier one wins and the later one is the defect.</p>
<ol>
<li><code>docs/DESIGN.md</code> is the normative design contract. It wins over everything below it.</li>
<li><code>packages/web/src/tokens.css</code> is the normative technical source of every value this page repeats. Where this page and that file disagree, the file is right and this page is the defect.</li>
<li><code>assets/design-tokens.json</code> is a machine-readable echo generated from that file. It carries no independent authority and is not edited by hand.</li>
<li>This page, <code>docs/styleguide.html</code>, carries no authority at all. It is a rendering, and it is only ever as correct as the block it inlined.</li>
</ol>
<p>So the audit of the duplication is one mechanical rule and needs no judgement: extract the block below the duplication notice, diff it against <code>packages/web/src/tokens.css</code>, and let the file win on every difference. The page states that rule here because a reader who trusts the rendering over the source has the order backwards.</p>
</section>

<section id="tokens">
<h2>Tokens</h2>
<p>Three layers, in this order. A primitive holds a raw value and is the only layer where a colour literal appears. Layer 2 declares the roles, and each value is a <code>var()</code> of a layer 1 name except the measures the direction states directly: a line height, a tracking, a page width, a duration. Layer 3 is the twelve roles the rules compose from, written as <code>var()</code> of a layer 1 or 2 name and nothing else. A measure a component owns (a 10px mark, a 44px control, a 2px focus ring) is a literal beside the rule that uses it, not a token, because a primitive that exists for one component is a token wearing the wrong layer's clothes.</p>

<h3 id="layer-1">Layer 1, primitive</h3>
<p>Raw values with no role: the neutral ramp, the one signal, the two faces, six type steps, eight space steps, the radius, and the collapsed duration.</p>
${tokenTable("primitive", "Layer 1 of 3. Raw values. The only layer where a colour literal may appear.")}

<h3 id="layer-2">Layer 2, semantic</h3>
<p>The roles: the three grounds, three ink tiers, three rule weights, the action, the signal, focus, the type roles, the layout constants and the two durations. Every colour here states the ratio it was chosen by.</p>
${tokenTable("semantic", "Layer 2 of 3. The roles every rule reads.")}

<h3 id="layer-3">Layer 3, component</h3>
<p>The twelve roles the composition needs, each a <code>var()</code> of a layer 2 name. The remaining rows are the compat block: the old sheet's names, re-pointed at the value that means the same thing, so the shipped rules keep rendering until stage 6 rewrites them. They carry no purpose or measure because they state no promise of their own, and the whole block is deleted in that stage.</p>
${tokenTable("component", "Layer 3 of 3. Twelve roles, then the compat block.")}
</section>

<section id="contrast">
<h2>Measured contrast</h2>
<p>Three grounds ship and nothing else: the sheet, the field and the raised ground. A role is measured against every ground it may sit on, in both themes, and below this line every figure is computed on this page from the two hex values; none of them is copied from a document. The floor is 4.5:1 for text below 24px and 3:1 for a non-text boundary or a mark. The dark theme's ratios are printed beside the light theme's because a themed sheet that states one theme's numbers is stating half a contract.</p>
${themeContrast("light")}
${themeContrast("dark")}
</section>

<section id="type">
<h2>Type scale</h2>
<p>Six steps in two registers with a void between them: <strong>11, 13 and 15</strong> for what a reader compares, then nothing at all until <strong>28</strong>, then <strong>28, 44 and 60</strong> for what a page asserts. The void is the hierarchy, and it is why this is not a modular scale: a single ratio makes a zero-radius page read as a template. Every size on the site is one of the six, and every line height is the one paired with it.</p>
${[
  ["--px-11", "--lh-11", "11 / 15", "A label: an axis name, a table header, a meta line.", "--w-reg"],
  ["--px-13", "--lh-13", "13 / 19", "A caption: evidence, mono data, a table cell.", "--w-reg"],
  ["--px-15", "--lh-15", "15 / 24", "Body prose, a state word, a command line.", "--w-reg"],
  ["--px-28", "--lh-28", "28 / 32", "A section heading.", "--w-semi"],
  ["--px-44", "--lh-44", "44 / 46", "A page title.", "--w-semi"],
  ["--px-60", "--lh-60", "60 / 58", "The cover's one claim, at 1024 and above only.", "--w-semi"],
].map(([size, line, meta, use, weight]) => `<div class="sg-type-sample"><span class="sg-type-meta">${esc(meta)} ${code(size)} ${code(line)}</span><span style="font-size: var(${size}); line-height: var(${line}); font-weight: var(${weight})">Agent skills and MCP servers</span><span class="sg-caption" style="display:block; margin-top: var(--s-1)">${esc(use)}</span></div>`).join("\n")}

<h3>Faces, and the honest degradation</h3>
<p>No face is loaded and no address is reached: both stacks start at the platform's own face, so every machine renders the same faces and the screenshots are reproducible. No layout depends on a named face being present: no fixed-height text box, no column width in character units for prose, no icon font, and no glyph that exists in only one face.</p>
<dl class="sg-kv">
<dt>Prose</dt><dd>${code(resolve(VALUE.get("--f-prose")))}</dd>
<dt>Data</dt><dd>${code(resolve(VALUE.get("--f-data")))}</dd>
</dl>
</section>

<section id="space">
<h2>Space scale</h2>
<p>One scale, base 6px, eight steps: 6, 12, 18, 24, 36, 54, 84, 132. Every margin, padding and gap on the site is one of these eight, and an ad-hoc pixel value in a rule is a defect. The bars below are the real widths.</p>
${["1", "2", "3", "4", "5", "6", "7", "8"].map((n) => `<span class="sg-space-row"><span>${code(`--s-${n}`)}</span><span class="sg-num">${esc(resolve(VALUE.get(`--s-${n}`)))}</span><span class="sg-space-track" style="width: var(--s-${n})"></span></span>`).join("\n")}
<p class="sg-caption">Two rhythm rules: the space above a heading is one step larger than the space below it, and the gutter is one step of this scale re-valued twice, to 36px at 768 and 54px at 1024.</p>
</section>

<section id="radius">
<h2>Radius</h2>
<p>One value, and it is zero: <strong>a measured sheet has corners</strong>. Every corner on the site takes ${code("--r")} ${esc(resolve(VALUE.get("--r")))}, nothing is a pill, and no second radius may be introduced. Elevation is declared once, as a rule in the boundary weight: no box shadow ships anywhere, and depth is carried by the three grounds and a one-pixel rule.</p>
</section>

<section id="components">
<h2>Components</h2>
<p>Each specimen is the component at a named state of docs/DESIGN.md. Where a state is normally triggered by interaction, it is also rendered frozen, so every state is visible without touching the page: the frozen class shares its declaration block with the real pseudo-class and cannot drift from it.</p>

<h3 id="nav">Nav</h3>
<div class="sg-specimen">
<nav class="sg-nav" aria-label="Catalog site navigation specimen">
<a class="sg-wordmark" href="#nav">installagents</a>
<ul>
<li><a href="#nav" class="sg-link">Catalog</a></li>
<li><a href="#nav" class="sg-link">Installed matrix</a></li>
<li><a href="#nav" class="sg-link">llms.txt</a></li>
<li><a href="#nav" class="sg-link">Doctor</a></li>
</ul>
</nav>
<p class="sg-caption">One line at 64px while the five nav anchors fit; below that width the row wraps to a second line. There is no hamburger, because there is no script to open one. <code>Doctor</code> is served-mode only. One label per destination: <code>Catalog</code> is the word here, in the hero action and in the footer.</p>
</div>

<h3>Skip link</h3>
<div class="sg-specimen">
<p style="margin:0"><a class="sg-skip is-focus" href="#content">Skip to content</a></p>
<p class="sg-caption">Shown frozen in its focused state, because it is off screen until it is focused. It is the first focusable element on every page and it targets the main region.</p>
</div>

<h3 id="hero">Hero</h3>
<div class="sg-specimen">
<div class="sg-hero">
<div class="sg-hero-copy">
<p class="sg-hero-h1">Agent skills and MCP servers, with evidence attached</p>
<p class="sg-hero-sub">Every artifact shows four trust axes, each with the raw evidence behind it.</p>
<p class="sg-hero-state">14 artifacts, 7 harnesses, 1 drifted</p>
<p class="sg-hero-action"><button class="sg-btn" type="button">Catalog</button></p>
</div>
</div>
<p class="sg-caption">Four text elements and no more: the headline (an <code>h1</code> on the overview page, a paragraph here so that this page keeps its one <code>h1</code>), one subtext, one state line in mono with tabular numerals, and one button. The claim takes the 60px step at 1024 and above and the 44px step below it. Forbidden without exception: an eyebrow, a tagline under the action, a trust strip, a logo wall, a statistic block, a version label, a scroll cue, a decorative rule, a second button.</p>
</div>

<h3 id="buttons">Buttons, in five states</h3>
<div class="sg-specimen">
<h4>Frozen, so every state is visible at once</h4>
<div class="sg-row">
<span><button class="sg-btn" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--s-1)">default</span></span>
<span><button class="sg-btn is-hover" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--s-1)">hover</span></span>
<span><button class="sg-btn is-active" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--s-1)">active</span></span>
<span><button class="sg-btn is-disabled" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--s-1)">disabled</span></span>
<span><button class="sg-btn is-focus" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--s-1)">focus</span></span>
</div>
<h4>Live, so the real states can be felt</h4>
<div class="sg-row">
<button class="sg-btn" type="button">Catalog</button>
<button class="sg-btn" type="button" disabled>Catalog</button>
<a class="sg-btn" href="#buttons">Catalog</a>
</div>
<p class="sg-caption">One primary action per page, and its fill is ink: a button is a black rectangle because a button is not news. Hover and active both use the ink-2 step, because a coloured hover would spend the signal colour on something that is not a fault. The disabled state is a neutral fill with a measured boundary rather than an opacity fade, because opacity would drag the fill below the 3:1 non-text floor.</p>
<dl class="sg-kv">
<dt>--action</dt><dd>${code(resolve(VALUE.get("--action")))} fill ${ratioOn("light", "--action-label", "--action").toFixed(2)}:1 behind its label</dd>
<dt>--action-label</dt><dd>${code(resolve(VALUE.get("--action-label")))} ${ratioOn("light", "--action-label", "--action-hover").toFixed(2)}:1 on the hover fill</dd>
</dl>
</div>

<h3 id="links">Links, in three states</h3>
<div class="sg-specimen">
<div class="sg-row">
<span><a class="sg-link" href="#links">Install the artifact</a><span class="sg-caption" style="display:block; margin-top: var(--s-1)">default, underlined at 1px</span></span>
<span><a class="sg-link is-hover" href="#links">Install the artifact</a><span class="sg-caption" style="display:block; margin-top: var(--s-1)">hover, 2px at a 3px offset</span></span>
<span><a class="sg-link is-focus" href="#links">Install the artifact</a><span class="sg-caption" style="display:block; margin-top: var(--s-1)">focus</span></span>
</div>
<p class="sg-caption">Links are ink and underlined, because colour is never the only marker of a link and a link is never the signal. Hover changes the underline thickness and nothing else. A visited link takes the third ink tier, which is this sheet's deliberate replacement for the browser's violet.</p>
<p style="max-width: var(--w-measure)">A sentence with <a class="sg-link" href="#links">a link inside it</a>, to show that the underline never touches a descender and that the 24 by 24 pixel hit area exception for links inside a sentence does not make the link the only way to reach its destination.</p>
</div>

<h3 id="controls">Form controls</h3>
<div class="sg-specimen">
<p class="sg-caption">In served mode these controls sit inside one <code>GET</code> form on the catalog page. On this page they are specimens rendered without a <code>form</code> element on purpose: a form on a document opened from disk has nothing to submit to, and this page must make zero requests.</p>
<div role="group" aria-labelledby="sg-filters">
<h4 id="sg-filters">Filter controls</h4>
<label class="sg-field" for="sg-name"><span>Search by name</span><input class="sg-input" id="sg-name" name="q" type="search" value=""></label>
<label class="sg-field" for="sg-kind"><span>Kind</span><select class="sg-select" id="sg-kind" name="kind"><option value="">any</option><option value="skill">skill</option><option value="mcp_server">mcp_server</option></select></label>
<label class="sg-field" for="sg-harness"><span>Harness</span><select class="sg-select" id="sg-harness" name="harness"><option value="">any</option><option value="claude-code">claude-code</option><option value="codex">codex</option><option value="cursor">cursor</option><option value="dsh">dsh</option></select></label>
<label class="sg-field" for="sg-format"><span>Format</span><select class="sg-select" id="sg-format" name="format"><option value="">any</option><option value="parsed">parsed</option><option value="not|parsed">not parsed</option><option value="unreadable">unreadable</option></select></label>
<label class="sg-field" for="sg-provenance"><span>Provenance</span><select class="sg-select" id="sg-provenance" name="provenance"><option value="">any</option><option value="licence declared">licence declared</option><option value="not|declared">not declared</option><option value="mismatch">mismatch</option></select></label>
<label class="sg-field" for="sg-scanned"><span>Scanned</span><select class="sg-select" id="sg-scanned" name="scanned"><option value="">any</option><option value="scanned">scanned</option><option value="not|scanned">not scanned</option><option value="scan|failed">scan failed</option></select></label>
<label class="sg-field" for="sg-signed"><span>Signed</span><select class="sg-select" id="sg-signed" name="signed"><option value="">any</option><option value="attested">attested</option><option value="no|attestation">no attestation</option></select></label>
<div class="sg-row">
<button class="sg-btn" type="button">Show results</button>
<a class="sg-link" href="#controls">Clear filters</a>
</div>
<p class="sg-caption">One select per trust axis and never one combined trust level, because a combined facet would put a roll-up back on the screen. No control updates the page before the reader submits it. Every control is 44px tall and every label sits above the control it names.</p>
</div>
<h4>Frozen focus and disabled states</h4>
<div class="sg-grid">
<label class="sg-field" for="sg-demo-focus" style="margin-top:0"><span>Search by name, focus state</span><input class="sg-input is-focus" id="sg-demo-focus" name="demo-focus" type="search" value="demo"></label>
<label class="sg-field" for="sg-demo-disabled" style="margin-top:0"><span>Search by name, disabled</span><input class="sg-input" id="sg-demo-disabled" name="demo-disabled" type="search" value="demo" disabled></label>
<label class="sg-field" for="sg-demo-select-disabled" style="margin-top:0"><span>Kind, disabled</span><select class="sg-select" id="sg-demo-select-disabled" name="demo-select-disabled" disabled><option>skill</option></select></label>
</div>
<p class="sg-caption">The input's boundary is the strongest rule in the sheet, because a control the reader can act on outranks a rule between two rows. There is no placeholder text anywhere, in the HTML sense or the copy sense.</p>
</div>

<h3 id="matrix">Installed matrix</h3>
<p>Columns: Artifact, Harness, State, Origin, Path. The state vocabulary is closed to the five words below, and each state cell carries a 10px mark plus the word, so colour is redundant. Origin is its own column, and a foreign artifact is neutral, never red: someone else's artifact is not a defect.</p>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Installed artifacts">
<table class="sg-matrix">
<caption class="sg-caption" style="text-align:left; color: var(--ink-3); padding: var(--s-1) var(--cell-pad-x)">A snapshot taken by the machine that exported this site. Exported pages render the path relative to the home directory.</caption>
<thead><tr><th scope="col">Artifact</th><th scope="col">Harness</th><th scope="col">State</th><th scope="col">Origin</th><th scope="col">Path</th></tr></thead>
<tbody>
${matrixBody}
</tbody>
</table>
</div>
<p class="sg-caption">The region scrolls horizontally below 899px, where the table transposes into a stack of labelled rows instead of collapsing a column. It carries the focus ring like any other control, so a keyboard reader can scroll it. There is no sticky header, no fixed footer and no overlay: a focused cell is never covered.</p>

<h3>Matrix, empty</h3>
<div class="sg-empty">
<p class="sg-empty-sentence">No artifacts are installed in any harness root on this machine.</p>
</div>
<p class="sg-caption">The table is not rendered at all. A header-only table reads as a broken page and is banned. In served mode one plain sentence naming the install command follows, and the empty state carries no signal colour and no red.</p>

<h3 id="results">Catalog result rows</h3>
<div class="sg-specimen">
<div class="sg-result">
<div class="sg-result-line1">
<a class="sg-link sg-result-name" href="#results">demo-skill</a>
<span class="sg-result-meta">skill, Apache-2.0</span>
<span class="sg-result-digest">sha256 a1b2c3d4e5f6...</span>
</div>
<div class="sg-result-axes">
<span class="sg-result-axis"><span class="sg-axis-name">Format:</span> <span class="sg-axis-word">parsed</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Provenance:</span> <span class="sg-axis-word">licence declared</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Scanned:</span> <span class="sg-axis-word">not scanned</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Signed:</span> <span class="sg-axis-word">no attestation</span></span>
</div>
</div>
<div class="sg-result">
<div class="sg-result-line1">
<a class="sg-link sg-result-name" href="#results">broken-manifest</a>
<span class="sg-result-meta">mcp_server, MIT</span>
<span class="sg-result-digest">sha256 9f8e7d6c5b4a...</span>
</div>
<div class="sg-result-axes">
<span class="sg-result-axis"><span class="sg-axis-name">Format:</span> <span class="sg-axis-word sg-axis-word-failed">unreadable</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Provenance:</span> <span class="sg-axis-word">licence declared</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Scanned:</span> <span class="sg-axis-word">not scanned</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Signed:</span> <span class="sg-axis-word">no attestation</span></span>
</div>
</div>
<p class="sg-caption">One row per artifact, one link per row, four axes as four separate inline elements and no axis dropped. The digest in a list is a handle for telling two entries apart, never the value a reader verifies against: the visible ellipsis is what says so, and the artifact card prints all 64 characters. A state word in the signal colour is legal here only for a failed state, and it uses the fault colour because the row sits on the raised ground. A broken artifact is never dropped from the list, because a list that silently omits an entry is a false statement about the machine.</p>
<p class="sg-caption">Result count above the rows, at the caption step: <span class="sg-state-line">12 artifacts match.</span></p>
</div>

<h3 id="axes">Trust axes</h3>
<p>The spine of the surface. Four axes, always four, always in the order format, provenance, scanned, signed, always as separate elements, never combined. Each is a definition list of its own: a mark, an axis name, a state word, and the evidence printed verbatim.</p>
${AXIS_GROUPS.map((g) => `<h4>${esc(g.title)}</h4>\n<div class="sg-specimen">\n${g.axes.join("\n")}\n<p class="sg-caption">${esc(g.note)}</p>\n</div>`).join("\n")}
<h4>Rules that hold in every state</h4>
<ul>
<li>Four elements render, always. No artifact renders three axes: a missing axis is a defect, not a layout decision.</li>
<li>No element summarises the other three. There is no roll-up, no average, no trust level, no combined badge, and no ordering that reads as one.</li>
<li>The evidence string is never merged across axes, never shortened and never paraphrased. If it is long, it wraps.</li>
<li>The component is never collapsed, never behind a disclosure and never loaded on demand: a reader and a crawler both see all four in the served HTML.</li>
<li>Explaining is not attesting. Nothing in this component says safe, secure, verified, trusted, passed, certified, score or a percentage, and no colour implies those words.</li>
</ul>

<h3 id="vocabulary">Axis vocabulary, closed</h3>
<p>Eleven axis phrases exist. A page may not invent a twelfth, and it may not replace a phrase with a colour.</p>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Closed axis vocabulary">
<table class="sg-table">
<caption>Every phrase, with the mark and the boundary it ships with.</caption>
<thead><tr><th scope="col">Axis</th><th scope="col">Phrase, with its mark</th><th scope="col">Boundary and note</th></tr></thead>
<tbody>
${vocabularyRows}
</tbody>
</table>
</div>
<p class="sg-caption">An unreached axis is the honest default in this product, not an error: an unrun scan and an unstated signature are the normal case, not a fault to be fixed. Their marks and words are neutral, and the word error appears nowhere near them. The signed axis has no failed state, because the hub verifies the source's claim and never makes one.</p>

<h3 id="states">State vocabulary, closed</h3>
<p>Five install states exist, and they are the matrix's whole vocabulary. A sixth word is a defect, and no state is carried by colour alone: every mark is printed beside its word.</p>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Closed state vocabulary">
<table class="sg-table">
<caption>Every state, with its mark and what it asserts. Two of the five take the signal colour, and both mean a person is needed.</caption>
<thead><tr><th scope="col">State</th><th scope="col">What it asserts</th><th scope="col">Mark</th></tr></thead>
<tbody>
${stateCells}
</tbody>
</table>
</div>
<p class="sg-caption">A shadowed row is not drift: the bytes on disk are the ones a lock entry records, and a second entry claims the same name. An unreadable row is not missing: nothing was read, so nothing can be stated, and the page prints that instead of guessing. The three neutral states never take the signal colour, because nothing about them needs a person.</p>

<h3 id="notices">Notices</h3>
<div class="sg-specimen">
<div class="sg-notice">
<p><span class="sg-notice-word">drift</span> These bytes no longer match the recorded digest. <a class="sg-link" href="#matrix">Installed matrix</a></p>
</div>
<div class="sg-notice">
<p><span class="sg-notice-word">missing</span> The recorded file is no longer in the target. <a class="sg-link" href="#matrix">Installed matrix</a></p>
</div>
<p class="sg-caption">One bordered notice above the handoff block. A one-pixel full border on all four sides in the fault colour, never a thick left bar. The state word is always present, so colour is redundant.</p>
</div>

<h3 id="handoff">Handoff block</h3>
<div class="sg-specimen">
<div class="sg-handoff">
<p class="sg-handoff-command">installagents install ~/.agents/skills/demo --confirm</p>
<p>Run this in a terminal, or hand it to your agent.</p>
<p class="sg-caption">MCP: <span class="sg-mono">installagents-mcp</span> <span class="sg-mono">dist/mcp/src/bin.js</span></p>
</div>
<p class="sg-caption">The one authored moment of the surface: the command is selected whole by one click, which is the no-script copy affordance. A copy button is not rendered, because without a script it cannot copy and a control that cannot act is a lie. Every command printed here must be a command the tree implements at the time the page is rendered: it is data, never copy. The MCP surface has no network address, and printing one would be fiction.</p>
</div>

<h3>Handoff block, foreign artifact</h3>
<div class="sg-specimen">
<p style="margin:0">This artifact was installed outside this hub, so the hub does not manage it.</p>
<p class="sg-caption">No handoff block is rendered and no install command is printed. Offering an install command for a file the hub will not overwrite is the worst kind of lie on this surface.</p>
</div>

<h3 id="artifact">Artifact card</h3>
<div class="sg-specimen">
<p class="sg-caption" style="margin-top:0"><a class="sg-link" href="#results">Catalog</a></p>
<h4 style="font-size: var(--px-44); line-height: var(--lh-44); letter-spacing: var(--tr-44); margin-top: var(--s-3)">demo-skill</h4>
<p class="sg-caption">Kind <span class="sg-mono">skill</span>, version <span class="sg-mono">1.4.0</span>, licence <span class="sg-mono">Apache-2.0</span></p>
<div class="sg-handoff">
<p class="sg-handoff-command">installagents install ~/.agents/skills/demo --confirm</p>
</div>
<h4>Where it came from</h4>
<dl class="sg-kv">
<dt>Source kind</dt><dd>git</dd>
<dt>Reference</dt><dd>${esc("git, example.invalid/demo-skill, tag v1.4.0")}</dd>
<dt>Revision</dt><dd>4f9c1ab8e2d4c6a05f3b7d19c8e6a2b4f0d3c7e9</dd>
<dt>Digest</dt><dd class="sg-wrap-mono">2f1c9a7e4b6d8035c2a1e9f7b4d6083a5c7e1f9b2d4a6803c5e7f1b9d2a4c6803</dd>
<dt>Licence</dt><dd>Apache-2.0</dd>
</dl>
<h4>History</h4>
<p class="sg-caption">A date is printed only when the data carries one. The lockfile carries no dates by design, and the page never prints a placeholder to fill the gap.</p>
</div>
<p class="sg-caption">The full 64 hex digest is printed, never truncated, and it wraps rather than widening the page: a truncated digest is not a pin and cannot be checked by the reader it exists for.</p>

<h3 id="empty">Empty states</h3>
<div class="sg-specimen">
<h4>Catalog</h4>
<div class="sg-empty">
<p class="sg-empty-sentence">This catalog holds no artifacts yet.</p>
<p class="sg-empty-support">Add one with the command the console prints, or run the hub against a source.</p>
</div>
<h4>Matrix</h4>
<div class="sg-empty">
<p class="sg-empty-sentence">No artifacts are installed in any harness root on this machine.</p>
</div>
<h4>Doctor</h4>
<div class="sg-empty">
<p class="sg-empty-sentence">Nothing to repair</p>
<p class="sg-empty-support">Nothing has drifted and nothing is missing. <a class="sg-link" href="#matrix">Installed matrix</a></p>
</div>
<h4>Overview</h4>
<div class="sg-empty">
<p class="sg-state-line">0 artifacts, 0 harnesses, 0 drifted</p>
</div>
<p class="sg-caption">An empty state never takes the signal colour: emptiness is not failure, and the page does not spend its alarm colour on a normal state. A list is not rendered at all when it would be empty; no header-only table, no zero-row table, and no filter form in exported mode.</p>
</div>

<h3 id="errors">Error presentations</h3>
<div class="sg-specimen">
<h4>Page-level failure, served, status 500</h4>
<div class="sg-notice">
<p><span class="sg-notice-word">error</span> The hub could not read its state</p>
</div>
<p class="sg-caption">Then the error message verbatim, escaped like any other string; one sentence saying that nothing was installed, changed or removed by the render; and the next command to run. No stack trace is printed into the page: it leaks local paths and tells a reader nothing they can act on.</p>
<h4>404, served</h4>
<div class="sg-empty">
<p class="sg-empty-sentence">No such page</p>
<p class="sg-empty-support">The address does not match any page this hub serves. <a class="sg-link" href="#results">Catalog</a></p>
</div>
</div>

<h3>Footer</h3>
<div class="sg-specimen">
<footer class="sg-footer" style="margin-top:0; border-top: 1px solid var(--rule); padding-bottom: 0">
<p><span>Apache-2.0</span><span>No analytics, no cookies, no network calls.</span><a class="sg-link" href="#results">llms.txt</a></p>
</footer>
<p class="sg-caption">One line. No version number, no build stamp, no copyright year. The page's own footer at the end of this document is the same component, not a second copy of the markup.</p>
</div>
</section>

<section id="motion">
<h2>Motion, and reduced motion</h2>
<p>Three authored transitions and no more. No <code>@keyframes</code> ships, no entrance animation, no scroll-linked animation, no parallax, no auto-playing motion and no smooth scrolling: the page is readable the instant it is painted. No motion is the only carrier of a state change.</p>
<table class="sg-table">
<caption>The whole motion budget.</caption>
<thead><tr><th scope="col">Motion</th><th scope="col">Token</th><th scope="col">Duration</th><th scope="col">Easing</th><th scope="col">Property</th></tr></thead>
<tbody>
<tr><td>Link underline on hover</td><td>${code("--dur-1")}</td><td class="sg-num">${esc(resolve(VALUE.get("--dur-1")))}</td><td>${code(resolve(VALUE.get("--ease")))}</td><td><code>text-decoration-thickness</code></td></tr>
<tr><td>Control fill on hover and active</td><td>${code("--dur-1")}</td><td class="sg-num">${esc(resolve(VALUE.get("--dur-1")))}</td><td>${code(resolve(VALUE.get("--ease")))}</td><td><code>background-color</code></td></tr>
<tr><td>Border and mark colour on a state change</td><td>${code("--dur-2")}</td><td class="sg-num">${esc(resolve(VALUE.get("--dur-2")))}</td><td>${code(resolve(VALUE.get("--ease")))}</td><td><code>border-color</code>, <code>background-color</code></td></tr>
<tr><td>Focus ring appearing</td><td class="sg-caption">no duration token, by design</td><td class="sg-num">0ms</td><td>none</td><td>drawn instantly, never faded in</td></tr>
</tbody>
</table>
<div class="sg-specimen">
<p style="margin-top:0"><span class="sg-motion-demo">Hover me, with reduced motion off</span></p>
<p class="sg-caption">Under <code>@media (prefers-reduced-motion: reduce)</code> both semantic durations are restated as ${code("--dur-0")} (${esc(resolve(VALUE.get("--dur-0")))}), and the component duration tokens alias them, so they collapse with them: a custom property resolves at use time. A universal rule with zero specificity carries the guarantee for anything authored later, and it uses <code>!important</code> because an authored class rule would otherwise beat it. Structure, colour and meaning are identical: nothing moves and nothing fades.</p>
</div>
</section>

<section id="checks">
<h2>How to check this page</h2>
<ol>
<li><strong>No script, no network.</strong> The document contains no script element, no resource-loading CSS function, no remote stylesheet reference and no absolute address carrying a protocol scheme. Opening it from the filesystem issues one request for the document itself and nothing else.</li>
<li><strong>Byte-identical tokens.</strong> The inlined block between the duplication notice and <code>END OF INLINED TOKENS</code> is byte for byte the three layer blocks and the restatements of <code>packages/web/src/tokens.css</code>.</li>
<li><strong>Three distinct layers.</strong> ${TOKENS.primitive.length} primitive, ${TOKENS.semantic.length} semantic and ${TOKENS.component.length} component declarations, read from three different blocks of one file. The renderer refuses to write the page when two markers resolve to the same block or the same token set, because three equal counts would then agree with each other and measure nothing.</li>
<li><strong>Contrast, in both themes.</strong> Recompute every ratio above from the two hex values with the WCAG relative luminance formula. No non-text boundary falls below 3:1 on any ground and no text pairing below 4.5:1, in either theme.</li>
<li><strong>Four axes.</strong> Every axis group on this page contains four elements, each with its own state word and its own evidence text, and no element summarises the other three.</li>
<li><strong>States present.</strong> Buttons in five states, links in three, inputs in three, the matrix with all five state words plus a foreign row, the trust axis in filled, unfilled, failed and missing-evidence states, all eleven axis phrases, both notices, the handoff block and its foreign form, and four empty states.</li>
<li><strong>Dashes and language.</strong> No U+2014, no U+2013, and no Cyrillic code point.</li>
<li><strong>Keyboard.</strong> Tab from the top: the first stop is the skip link, every subsequent stop is visible and ringed, the matrix scroll region is reachable, and nothing obscures a focused element.</li>
</ol>
</section>

</main>

<footer class="sg-footer">
<p><span>Apache-2.0</span><span>No analytics, no cookies, no network calls.</span><a class="sg-link" href="#results">llms.txt</a></p>
<p class="sg-caption">Styleguide for installagents. Tokens inlined from packages/web/src/tokens.css; design contract in docs/DESIGN.md.</p>
</footer>

</div>
</body>
</html>
`;
}

/* ------------------------------------------------------------------ the CLI */

/** The first line on which two texts differ, with the token it belongs to when it names one. */
export function firstDifference(expected, actual) {
  const a = expected.split("\n");
  const b = actual.split("\n");
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    // Name the token when the line carries it (the stylesheet) or when an earlier line opens it
    // (the JSON dictionary, where the token name is the enclosing key and the value is a field).
    const onLine = /^\s*(--[a-z0-9-]+)\s*:/.exec(a[i] ?? "") ?? /^\s*(--[a-z0-9-]+)\s*:/.exec(b[i] ?? "");
    let token = onLine?.[1] ?? null;
    if (!token) {
      for (let up = i - 1; up >= 0 && up > i - 8; up--) {
        const key = /^\s*"(--[a-z0-9-]+)"\s*:/.exec(a[up] ?? "");
        if (key) { token = key[1]; break; }
      }
    }
    return { line: i + 1, expected: a[i] ?? "(the file ends here)", actual: b[i] ?? "(the file ends here)", token };
  }
  return null;
}

/** Compare rendered text with what is on disk, and report the first divergence. */
export function reportDrift(run, file, rendered) {
  const abs = join(root, file);
  let committed;
  try {
    committed = readFileSync(abs, "utf8");
  } catch {
    run.problems.push(`${file} does not exist, so the invariant it carries cannot hold - regenerate with \`node scripts/generate-tokens.mjs\``);
    return false;
  }
  if (committed === rendered) {
    run.passed.push(`${file} is byte-identical to what packages/web/src/tokens.css renders (${Buffer.byteLength(rendered, "utf8")} bytes)`);
    return true;
  }
  const d = firstDifference(rendered, committed);
  run.problems.push(
    `${file} has drifted from packages/web/src/tokens.css` +
      (d ? ` at line ${d.line}` : "") +
      (d?.token ? `, token ${d.token}` : "") +
      (d ? `\n      rendered from tokens.css: ${JSON.stringify(d.expected)}\n      committed in the file:  ${JSON.stringify(d.actual)}` : "") +
      `\n      a hand edit to a generated file is the defect this check exists for; regenerate with \`node scripts/generate-tokens.mjs\``,
  );
  return false;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flag = process.argv[2];
  const run = { problems: [], passed: [] };
  const html = renderStyleguide();
  if (flag === "--check") {
    reportDrift(run, relative(root, STYLEGUIDE_PATH), html);
  } else if (flag === "--stdout") {
    // See the same branch in generate-tokens.mjs: exiting beside the write instead of after it
    // truncated a piped stream at one buffer while still reporting success.
    await new Promise((flushed) => process.stdout.write(html, flushed));
    process.exit(0);
  } else if (flag) {
    console.error(`unknown flag ${flag}; use --check, --stdout, or no flag to write`);
    process.exit(2);
  } else {
    writeFileSync(STYLEGUIDE_PATH, html, "utf8");
    run.passed.push(`${relative(root, STYLEGUIDE_PATH)} written: ${html.split("\n").length} lines, ${Buffer.byteLength(html, "utf8")} bytes`);
  }
  for (const line of run.passed) console.log(`ok   ${line}`);
  for (const line of run.problems) console.error(`FAIL ${line}`);
  process.exit(run.problems.length === 0 ? 0 : 1);
}
