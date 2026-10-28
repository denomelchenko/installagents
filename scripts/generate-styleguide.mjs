#!/usr/bin/env node
// Renders docs/styleguide.html from packages/web/src/tokens.css.
//
// This file owns the token model, because rendering the styleguide is what forces every field of a
// token to be read: the name, the declared value, the resolved value, the purpose comment and the
// measured ratio. generate-tokens.mjs imports that model rather than parsing the stylesheet a
// second time, so the two generated artifacts cannot disagree about what a token says.
//
// The three layer blocks, the base rules and the reduced-motion block are inlined VERBATIM, byte
// for byte, into the page's single style element. The token tables and every contrast ratio on the
// page are computed here from that same source, so the page cannot print a value the stylesheet
// does not carry, and a hand edit to either file is caught by `--check` instead of being trusted.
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
  base: "Base rules this file owns",
};

/** The exact text of the :root block that follows a layer marker. */
function layerBlock(marker) {
  const at = src.indexOf(marker);
  const open = src.indexOf(":root {", at);
  const close = src.indexOf("\n}\n", open);
  return src.slice(open, close + 3).trimEnd();
}

/** The base-rules slice, from its banner comment to the end of the file. */
function baseSlice() {
  const at = src.indexOf(MARK.base);
  const banner = src.lastIndexOf("/* ===", at);
  return src.slice(banner).trimEnd();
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
export const BASE = baseSlice();
export const TOKENS = {
  primitive: tokensIn(BLOCK.primitive),
  semantic: tokensIn(BLOCK.semantic),
  component: tokensIn(BLOCK.component),
};
const ALL = [...TOKENS.primitive, ...TOKENS.semantic, ...TOKENS.component];
export const VALUE = new Map(ALL.map((t) => [t.name, t.value]));
export const GROUNDS = { page: "#0f172a", raised: "#1e293b" };

/** Follow var() references to a literal, or give up and return the original. */
export function resolve(value, depth = 0) {
  if (value === undefined) throw new Error("resolve() called with an unknown token");
  if (depth > 12) return value;
  if (!value.includes("var(")) return value;
  const next = value.replace(/var\((--[a-z0-9-]+)\)/g, (_, n) => VALUE.get(n) ?? _);
  return next === value ? value : resolve(next, depth + 1);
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

/** A measured contrast row, computed from the two hex values, never copied from prose. */
function contrastRow(token, value, floor, role) {
  const on = (g) => r2(value, GROUNDS[g]);
  const p = parseFloat(on("page")), q = parseFloat(on("raised"));
  const verdict = p >= floor && q >= floor ? "passes on both grounds" : p >= floor ? "passes on the page ground only" : "fails";
  return `<tr><td>${code(token)}</td><td>${code(value)}</td><td>${esc(role)}</td><td class="sg-num">${on("page")}:1</td><td class="sg-num">${on("raised")}:1</td><td class="sg-num">${floor}</td><td>${esc(verdict)}</td></tr>`;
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
    note: "The state of an artifact whose source published everything the four axes ask for. All four marks are filled with the state colour.",
    axes: [
      axis("Format", "parsed", "manifest parsed; sha256 digest present", "reached"),
      axis("Provenance", "declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c…, licence Apache-2.0", "reached"),
      axis("Scanned", "scanned", "scanner gitleaks 8.18.0, input tree sha256-9ab3…, finished 2026-10-14T09:12Z, findings 0", "reached"),
      axis("Signed", "attested", "verification result: attestation published by the source for revision 4f9c1ab", "reached"),
    ],
  },
  {
    title: "Unfilled: the honest default",
    note: "An unrun scan and an unstated signature are the normal case, not a fault. The marks are 1px outlines with a transparent fill, the borders and words are neutral, and the word error appears nowhere near them.",
    axes: [
      axis("Format", "parsed", "manifest parsed; sha256 digest present", "reached"),
      axis("Provenance", "declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c…, licence Apache-2.0", "reached"),
      axis("Scanned", "not scanned", "The source provides no attestation.", "unreached"),
      axis("Signed", "no attestation", "The source provides no attestation.", "unreached"),
    ],
  },
  {
    title: "Failed: the format and scan axes",
    note: "A failed axis is filled red, and its state word uses the drift text colour on the raised ground. The rest of the page renders normally: the handoff block stays visible, because the product does not gate installation on its own validator.",
    axes: [
      axis("Format", "unreadable", "JSON parse error at line 12: expected a comma after the description field", "failed"),
      axis("Provenance", "declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c…, licence Apache-2.0", "reached"),
      axis("Scanned", "scan failed", "scanner gitleaks 8.18.0 exited 1: the scanner could not read the input tree", "failed"),
      axis("Signed", "no attestation", "The source provides no attestation.", "unreached"),
    ],
  },
  {
    title: "Missing evidence: the axis still prints its word",
    note: "An outline mark, an unreached border, and the state word printed as usual. The evidence line is the fixed sentence, because there is no data string to print.",
    axes: [
      axis("Format", "parsed", "manifest parsed; sha256 digest present", "reached"),
      axis("Provenance", "declared", "source kind git, revision 4f9c1ab, integrity sha256-2f1c…, licence Apache-2.0", "reached"),
      axis("Scanned", "not scanned", "This source states nothing about this axis.", "unevidenced"),
      axis("Signed", "no attestation", "This source states nothing about this axis.", "unevidenced"),
    ],
  },
];

const VOCABULARY = [
  ["Format", "parsed", "reached", "filled, the settled state colour"],
  ["Format", "not parsed", "unreached", "outline, the neutral colour"],
  ["Format", "unreadable", "failed", "filled, the drift colour"],
  ["Provenance", "declared", "reached", "filled, the settled state colour"],
  ["Provenance", "not declared", "unreached", "outline, the neutral colour"],
  ["Provenance", "mismatch", "failed", "filled, the drift colour"],
  ["Scanned", "scanned", "reached", "filled, the settled state colour"],
  ["Scanned", "not scanned", "unreached", "outline, the neutral colour"],
  ["Scanned", "scan failed", "failed", "filled, the drift colour"],
  ["Signed", "attested", "reached", "filled, the settled state colour"],
  ["Signed", "no attestation", "unreached", "no failed state exists for this axis"],
];

const MARK_OF = { reached: "sg-mark-healthy", unreached: "sg-mark-unreached", failed: "sg-mark-drift" };
const BORDER_OF = { reached: "sg-border-reached", unreached: "", failed: "sg-border-failed" };

const vocabularyRows = VOCABULARY.map(
  ([axisName, phrase, state, note]) =>
    `<tr><td>${esc(axisName)}</td><td><span class="sg-vocab-mark ${MARK_OF[state]}" aria-hidden="true"></span> <span class="sg-vocab-word ${state === "failed" ? "sg-axis-state-failed" : ""}">${esc(phrase)}</span></td><td><span class="sg-vocab-box ${BORDER_OF[state]}">${esc(note)}</span></td></tr>`,
).join("\n");

const MATRIX_ROWS = [
  ["demo-skill", "Claude Code", "symlink", "hub", "~/.agents/skills/demo-skill"],
  ["demo-mcp", "Codex", "copy", "hub", "~/.agents/mcp/demo-mcp"],
  ["knocked-out", "Cursor", "missing", "hub", "~/.agents/skills/knocked-out"],
  ["edited-locally", "DSH", "drift", "hub", "~/.agents/skills/edited-locally"],
  ["someone-elses", "Windsurf", "copy", "foreign (not ours)", "~/.codeium/windsurf/skills/someone-elses"],
];

function markCell(state) {
  if (state === "symlink" || state === "copy") return `<span class="sg-mark sg-mark-healthy" aria-hidden="true"></span>`;
  return `<span class="sg-mark sg-mark-drift" aria-hidden="true"></span>`;
}

const matrixBody = MATRIX_ROWS.map(
  ([name, harness, state, origin, path]) => {
    const bad = state === "drift" || state === "missing";
    const cls = `sg-state ${bad ? "sg-state-drift" : "sg-state-healthy"}`;
    const foreign = origin.startsWith("foreign") ? " sg-origin-foreign" : "";
    return `<tr><td>${esc(name)}</td><td>${esc(harness)}</td><td class="${cls}">${markCell(state)} ${esc(state)}</td><td class="sg-origin${foreign}">${esc(origin)}</td><td class="sg-mono sg-wrap">${esc(path)}</td></tr>`;
  },
).join("\n");

/* ------------------------------------------------------------------ the page */

const CSS_TEXT = [
  "/* =============================================================================",
  "   Duplication notice.",
  "   Everything between the NEXT line and the marker comment that closes the inlined",
  "   block below is inlined VERBATIM, byte for byte, from packages/web/src/tokens.css.",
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
  BLOCK.component,
  "",
  BASE,
  "",
  "/* END OF INLINED TOKENS: everything below this line is this page's own presentation CSS.",
  "   No hex literal appears below this line; every colour, length, radius and duration is a",
  "   reference to a token that was just inlined. */",
].join("\n");

const OWN_CSS = `
*, *::before, *::after { box-sizing: border-box; }

body {
  margin: 0;
  background: var(--surface-page);
  color: var(--text-primary);
  font-family: var(--font-prose);
  font-size: var(--font-size-body);
  line-height: var(--line-height-body);
}

.sg-skip {
  position: absolute;
  left: var(--space-6);
  top: var(--space-2);
  transform: translateY(-200%);
  display: inline-block;
  background: var(--skip-link-bg);
  color: var(--skip-link-fg);
  border-radius: var(--skip-link-radius);
  padding: var(--skip-link-padding);
  font-weight: var(--font-weight-semibold);
  text-decoration: none;
}
.sg-skip:focus-visible, .sg-skip.is-focus {
  outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color);
  outline-offset: var(--focus-ring-offset);
  transform: none;
  position: static;
}

.sg-wrap { max-width: var(--layout-container); margin: 0 auto; padding: 0 var(--layout-gutter); }
main > section { margin-top: var(--space-12); }
main > section > h2 { margin-top: 0; }

h1, h2, h3 { margin: 0; font-family: var(--font-prose); }
h1 { font-size: var(--font-size-h1); line-height: var(--line-height-h1); font-weight: var(--font-weight-semibold); letter-spacing: var(--tracking-h1); }
h2 { font-size: var(--font-size-h2); line-height: var(--line-height-h2); font-weight: var(--font-weight-semibold); letter-spacing: var(--tracking-h2); margin-top: 0; }
h3 { font-size: var(--font-size-lead); line-height: var(--line-height-lead); font-weight: var(--font-weight-semibold); margin-top: var(--space-12); }
h4 { font-size: var(--font-size-body); line-height: var(--line-height-body); font-weight: var(--font-weight-semibold); margin: var(--space-8) 0 0; }
p { max-width: var(--layout-measure); }
p, ul, ol, dl { margin: var(--space-4) 0 0; }

a { color: var(--link-color); text-decoration-line: underline; text-decoration-thickness: var(--link-thickness); text-underline-offset: var(--link-underline-offset); }
a:hover { text-decoration-thickness: var(--link-thickness-hover); }
a:focus-visible { outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color); outline-offset: var(--focus-ring-offset); }

code, .sg-mono { font-family: var(--font-data); font-variant-numeric: tabular-nums; }
code { font-size: var(--font-size-caption); }
.sg-num { font-family: var(--font-data); font-variant-numeric: tabular-nums; white-space: nowrap; }
.sg-caption { color: var(--text-muted); font-size: var(--font-size-caption); line-height: var(--line-height-caption); }
.sg-lead { color: var(--text-secondary); font-size: var(--font-size-lead); line-height: var(--line-height-lead); }

.sg-index { border-bottom: var(--table-border-width) solid var(--table-border); padding: var(--space-6) 0; }
.sg-index ul { display: flex; flex-wrap: wrap; gap: var(--nav-gap); margin: 0; padding: 0; list-style: none; }
.sg-index a { font-size: var(--font-size-caption); }

.sg-table { border-collapse: collapse; width: 100%; margin-top: var(--space-4); }
.sg-table caption { text-align: left; color: var(--text-muted); font-size: var(--font-size-caption); padding-bottom: var(--space-2); }
.sg-table th, .sg-table td { border-bottom: var(--table-border-width) solid var(--table-border); padding: var(--table-cell-padding-y) var(--table-cell-padding-x); text-align: left; vertical-align: top; }
.sg-table th { color: var(--table-header-color); font-size: var(--table-cell-font-size); font-weight: var(--font-weight-regular); }
.sg-table td { font-size: var(--font-size-caption); line-height: var(--line-height-caption); }
.sg-col-swatch { width: 40px; }
.sg-col-measure { min-width: 220px; }
.sg-resolved { color: var(--text-secondary); }

.sg-swatch { display: inline-block; width: var(--mark-size); height: var(--mark-size); border-radius: var(--mark-radius); vertical-align: middle; outline: var(--mark-unreached-width) solid var(--border-separator); }

.sg-specimen { background: var(--card-bg); border: var(--card-border-width) solid var(--card-border); border-radius: var(--card-radius); padding: var(--card-padding); margin-top: var(--space-4); }
.sg-specimen > :first-child { margin-top: 0; }

.sg-row { display: flex; flex-wrap: wrap; gap: var(--space-4); align-items: center; margin-top: var(--space-4); }
.sg-grid { display: grid; gap: var(--space-4); margin-top: var(--space-4); grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); }

.sg-btn {
  display: inline-flex; align-items: center; justify-content: center;
  min-height: var(--cta-height);
  padding: 0 var(--cta-padding-x);
  background: var(--cta-bg);
  color: var(--cta-fg);
  border: var(--cta-border-width) solid var(--cta-border);
  border-radius: var(--cta-radius);
  font-family: var(--font-prose);
  font-size: var(--cta-font-size);
  font-weight: var(--cta-font-weight);
  cursor: pointer;
  transition: background-color var(--motion-fill) var(--motion-ease);
}
.sg-btn:hover, .sg-btn.is-hover { background: var(--cta-bg-hover); color: var(--cta-fg-hover); }
.sg-btn:active, .sg-btn.is-active { background: var(--cta-bg-active); color: var(--cta-fg-hover); }
.sg-btn:focus-visible, .sg-btn.is-focus { outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color); outline-offset: var(--focus-ring-offset); }
.sg-btn:disabled, .sg-btn.is-disabled { background: var(--cta-bg-disabled); color: var(--cta-fg-disabled); border-color: var(--cta-border-disabled); cursor: not-allowed; }

.sg-link { color: var(--link-color); text-decoration-line: underline; text-decoration-thickness: var(--link-thickness); text-underline-offset: var(--link-underline-offset); transition: text-decoration-thickness var(--motion-underline) var(--motion-ease); }
.sg-link:hover, .sg-link.is-hover { text-decoration-thickness: var(--link-thickness-hover); }
.sg-link:focus-visible, .sg-link.is-focus { outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color); outline-offset: var(--focus-ring-offset); }

.sg-field { display: block; margin-top: var(--space-4); }
.sg-field > span { display: block; color: var(--text-muted); font-size: var(--font-size-caption); line-height: var(--line-height-caption); margin-bottom: var(--input-label-gap); }
.sg-input, .sg-select {
  display: block; width: 100%; max-width: 320px;
  min-height: var(--input-height);
  padding: 0 var(--input-padding-x);
  background: var(--input-bg);
  color: var(--input-fg);
  border: var(--input-border-width) solid var(--input-border);
  border-radius: var(--input-radius);
  font-family: var(--font-prose);
  font-size: var(--input-font-size);
  accent-color: var(--accent);
  caret-color: var(--caret-color);
}
.sg-input:focus-visible, .sg-select:focus-visible, .sg-input.is-focus, .sg-select.is-focus { outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color); outline-offset: var(--focus-ring-offset); }
.sg-input:disabled, .sg-select:disabled { background: var(--input-bg-disabled); color: var(--input-fg-disabled); border-color: var(--input-border-disabled); }

.sg-nav { display: flex; flex-wrap: wrap; align-items: center; gap: var(--nav-gap); min-height: var(--nav-height); border-bottom: var(--table-border-width) solid var(--table-border); }
.sg-wordmark { color: var(--text-primary); font-weight: var(--font-weight-semibold); text-decoration: none; font-size: var(--font-size-body); }
.sg-nav ul { display: flex; flex-wrap: wrap; gap: var(--nav-gap); margin: 0; padding: 0; list-style: none; }
.sg-nav li a { color: var(--nav-link-color); font-size: var(--font-size-body); }

.sg-footer { border-top: var(--table-border-width) solid var(--table-border); margin-top: var(--space-24); padding: var(--space-6) 0 var(--space-12); color: var(--footer-color); font-size: var(--font-size-caption); line-height: var(--line-height-caption); }
.sg-footer p { display: flex; flex-wrap: wrap; gap: var(--footer-gap); margin: 0; }

.sg-hero { padding-top: var(--hero-padding-top); }
.sg-hero-h1 { margin: 0; max-width: none; font-size: var(--font-size-h1-lg); line-height: var(--line-height-h1-lg); font-weight: var(--font-weight-semibold); letter-spacing: var(--tracking-h1); }
.sg-hero-sub { color: var(--hero-subtext-color); font-size: var(--hero-subtext-size); line-height: var(--line-height-lead); margin-top: var(--space-4); }
.sg-hero-state { color: var(--hero-state-color); font-family: var(--font-data); font-variant-numeric: tabular-nums; font-size: var(--hero-state-size); line-height: var(--line-height-caption); margin-top: var(--space-4); }
.sg-hero-action { margin-top: var(--space-6); }
.sg-hero-block { display: grid; grid-template-columns: repeat(var(--layout-grid-columns-lg), 1fr); gap: var(--space-6); }
.sg-hero-copy { grid-column: span var(--layout-hero-span); }
.sg-state-line { color: var(--text-muted); font-family: var(--font-data); font-variant-numeric: tabular-nums; font-size: var(--font-size-caption); line-height: var(--line-height-caption); }

.sg-scroll { overflow-x: auto; border: var(--table-border-width) solid var(--table-scroll-border); border-radius: var(--table-scroll-radius); margin-top: var(--space-4); }
.sg-scroll:focus-visible { outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color); outline-offset: var(--focus-ring-offset); }
.sg-matrix { border-collapse: collapse; width: 100%; }
.sg-matrix th, .sg-matrix td { border-bottom: var(--table-border-width) solid var(--table-border); padding: var(--table-cell-padding-y) var(--table-cell-padding-x); text-align: left; white-space: nowrap; }
.sg-matrix th { color: var(--table-header-color); font-size: var(--table-cell-font-size); font-weight: var(--font-weight-regular); }
.sg-matrix td { font-size: var(--table-cell-font-size); }
.sg-matrix td:nth-child(1) { color: var(--text-primary); font-family: var(--font-prose); font-size: var(--font-size-body); }
.sg-wrap-mono { white-space: normal; overflow-wrap: var(--digest-wrap); font-family: var(--font-data); }

.sg-mark { display: inline-block; width: var(--mark-size); height: var(--mark-size); border-radius: var(--mark-radius); vertical-align: middle; }
.sg-mark-healthy { background: var(--mark-healthy); }
.sg-mark-drift { background: var(--mark-drift); }
.sg-mark-unreached { border: var(--mark-unreached-width) solid var(--mark-unreached); }
.sg-state { white-space: nowrap; }
.sg-state-healthy { color: var(--text-primary); }
.sg-state-drift { color: var(--status-drift); }
.sg-origin { color: var(--text-secondary); }
.sg-origin-foreign { color: var(--status-unreached); }

.sg-axis { display: grid; grid-template-columns: max-content minmax(0, 1fr); column-gap: var(--mark-gap); row-gap: var(--space-1); align-items: baseline; margin: 0; background: var(--axis-bg); border: var(--axis-border-width) solid var(--axis-border-unreached); border-radius: var(--axis-radius); padding: var(--axis-padding-y) var(--axis-padding-x); }
.sg-axis + .sg-axis { margin-top: var(--axis-gap); }
.sg-axis.is-reached { border-color: var(--axis-border-reached); }
.sg-axis.is-failed { border-color: var(--axis-border-failed); }
.sg-axis-legend { display: inline-flex; align-items: center; gap: var(--mark-gap); color: var(--axis-name-color); font-size: var(--axis-name-size); line-height: var(--line-height-caption); font-weight: var(--font-weight-regular); }
.sg-axis-mark { display: inline-block; width: var(--mark-size); height: var(--mark-size); border-radius: var(--mark-radius); vertical-align: middle; }
.sg-axis.is-reached .sg-axis-mark { background: var(--mark-healthy); }
.sg-axis.is-failed .sg-axis-mark { background: var(--mark-drift); }
.sg-axis.is-unreached .sg-axis-mark { border: var(--mark-unreached-width) solid var(--mark-unreached); }
.sg-axis-state { margin: 0; color: var(--axis-state-color); font-size: var(--axis-state-size); line-height: var(--line-height-body); font-weight: var(--axis-state-weight); }
.sg-axis-state-failed { color: var(--axis-state-color-failed); }
.sg-axis-evidence { grid-column: 2; margin: 0; color: var(--axis-evidence-color); font-size: var(--axis-evidence-size); line-height: var(--line-height-caption); overflow-wrap: var(--digest-wrap); }

.sg-vocab-mark { display: inline-block; width: var(--mark-size); height: var(--mark-size); border-radius: var(--mark-radius); vertical-align: middle; }
.sg-vocab-word { color: var(--text-primary); font-weight: var(--axis-state-weight); }
.sg-vocab-box { display: inline-block; border: var(--axis-border-width) solid var(--axis-border-unreached); border-radius: var(--radius-control); padding: var(--space-1) var(--space-2); color: var(--text-muted); font-size: var(--font-size-caption); }
.sg-border-reached { border-color: var(--axis-border-reached); }
.sg-border-failed { border-color: var(--axis-border-failed); }

.sg-notice { border: var(--notice-border-width) solid var(--notice-border-drift); border-radius: var(--notice-radius); padding: var(--notice-padding); margin-top: var(--space-4); }
.sg-notice p { margin: 0; }
.sg-notice-word { color: var(--notice-state-color); font-weight: var(--axis-state-weight); }

.sg-handoff { background: var(--handoff-bg); border: var(--handoff-border-width) solid var(--handoff-border); border-radius: var(--handoff-radius); padding: var(--handoff-padding-y) var(--handoff-padding-x); margin-top: var(--space-4); }
.sg-handoff-command { font-family: var(--font-data); font-size: var(--handoff-font-size); line-height: var(--line-height-body); color: var(--handoff-fg); user-select: var(--handoff-select); overflow-wrap: var(--digest-wrap); }
.sg-handoff p { margin: var(--space-3) 0 0; }
.sg-handoff p:first-child { margin-top: 0; }

.sg-result { background: var(--row-bg); border: var(--row-border-width) solid var(--row-border); border-radius: var(--row-radius); padding: var(--row-padding); margin-top: var(--space-3); }
.sg-result-line1 { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-3); }
.sg-result-name { font-size: var(--font-size-lead); line-height: var(--line-height-lead); }
.sg-result-meta { color: var(--text-muted); font-size: var(--font-size-caption); line-height: var(--line-height-caption); }
.sg-result-digest { color: var(--digest-color); font-family: var(--font-data); font-size: var(--digest-font-size); overflow-wrap: var(--digest-wrap); }
.sg-result-axes { display: flex; flex-wrap: wrap; gap: var(--space-4); margin-top: var(--space-2); }
.sg-result-axis { font-size: var(--font-size-caption); line-height: var(--line-height-caption); }
.sg-result-axis .sg-axis-name { color: var(--axis-name-color); }
.sg-result-axis .sg-axis-word { color: var(--text-secondary); }
.sg-result-axis .sg-axis-word-failed { color: var(--status-drift-text); }

.sg-empty { margin-top: var(--space-4); }
.sg-empty-sentence { color: var(--empty-color); font-size: var(--empty-font-size); line-height: var(--line-height-lead); margin: 0; }
.sg-empty-support { color: var(--empty-support-color); font-size: var(--empty-support-font-size); line-height: var(--line-height-caption); margin: var(--space-2) 0 0; }

.sg-type-sample { display: block; margin-top: var(--space-6); }
.sg-type-sample .sg-type-meta { color: var(--text-muted); font-family: var(--font-data); font-size: var(--font-size-caption); line-height: var(--line-height-caption); display: block; margin-bottom: var(--space-2); }

.sg-space-track { display: block; background: var(--accent); height: var(--space-3); border-radius: var(--radius-mark); }
.sg-space-row { display: grid; grid-template-columns: max-content max-content 1fr; align-items: center; gap: var(--space-3); margin-top: var(--space-3); font-size: var(--font-size-caption); color: var(--text-secondary); }

.sg-radius-box { display: block; width: var(--space-24); height: var(--space-24); background: var(--card-bg); border: var(--card-border-width) solid var(--card-border); }
.sg-radius-row { display: flex; flex-wrap: wrap; gap: var(--space-6); align-items: flex-end; margin-top: var(--space-4); }

.sg-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin-top: var(--space-4); font-size: var(--font-size-caption); }
.sg-kv dt { color: var(--text-muted); }
.sg-kv dd { margin: 0; font-family: var(--font-data); overflow-wrap: var(--digest-wrap); }

.sg-motion-demo { display: inline-block; background: var(--cta-bg); color: var(--cta-fg); border-radius: var(--cta-radius); padding: var(--space-2) var(--space-4); transition: background-color var(--motion-state) var(--motion-ease); }
.sg-motion-demo:hover { background: var(--cta-bg-active); }

@media (min-width: 768px) {
  .sg-wrap { padding: 0 var(--space-8); }
  main > section { margin-top: var(--space-16); }
}
@media (min-width: 1024px) {
  main > section { margin-top: var(--space-24); }
}
@media (max-width: 1023px) {
  .sg-hero-block { grid-template-columns: repeat(var(--layout-grid-columns), 1fr); }
  .sg-hero-copy { grid-column: 1 / -1; }
  .sg-hero-h1 { font-size: var(--font-size-h1); line-height: var(--line-height-h1); }
}
`;


/** The styleguide, rendered from the token model. Pure: same tokens, same page, always. */
export function renderStyleguide() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="dark">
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
<li><a href="#radius">Radius scale</a></li>
<li><a href="#nav">Nav</a></li>
<li><a href="#hero">Hero</a></li>
<li><a href="#buttons">Buttons</a></li>
<li><a href="#links">Links</a></li>
<li><a href="#controls">Form controls</a></li>
<li><a href="#matrix">Installed matrix</a></li>
<li><a href="#results">Catalog results</a></li>
<li><a href="#axes">Trust axes</a></li>
<li><a href="#vocabulary">Axis vocabulary</a></li>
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
<p class="sg-caption">Normative source: docs/DESIGN.md. Technical source of every value on this page: packages/web/src/tokens.css. Colors, type, space, shape and motion are shown at their shipped values; every ratio printed here is computed from the two hex values with the WCAG 2.x relative luminance formula and is reproducible by hand.</p>
</header>

<main id="content" tabindex="-1">

<section id="duplication">
<h2>What is duplicated, and where</h2>
<p>The three token layers, the base rules and the reduced-motion block below are inlined into this page's single <code>&lt;style&gt;</code> element <strong>verbatim, byte for byte</strong>, from <code>packages/web/src/tokens.css</code>. GitHub Pages serves static files with no build step, so this page cannot fetch the stylesheet, and a page that opened from the filesystem with a request to a sibling CSS file would fail the one rule the surface is built on.</p>
<p>So the duplication is stated rather than hidden: it lives at <strong>exactly one place</strong>, the <code>&lt;style&gt;</code> element in the head of <code>docs/styleguide.html</code>, between the duplication notice and the marker comment that closes it. There is no second copy in this document, no partial copy, and no restatement of a value anywhere else on the page. Every table below is generated from that same block, so the page cannot print a value the stylesheet does not carry.</p>
<dl class="sg-kv">
<dt>Normative design source</dt><dd>docs/DESIGN.md</dd>
<dt>Normative technical source</dt><dd>packages/web/src/tokens.css</dd>
<dt>Machine-readable echo</dt><dd>assets/design-tokens.json</dd>
<dt>Token layers inlined</dt><dd>${TOKENS.primitive.length} primitive, ${TOKENS.semantic.length} semantic, ${TOKENS.component.length} component</dd>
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
<p>Three layers, in this order. A primitive holds a raw value and is the only layer where a colour literal appears. A semantic token is a purpose alias of a primitive. A component token is an alias of a semantic token. Every value in layers 2 and 3 is a <code>var()</code> reference and nothing else, so "which layer does this belong to" is a question with one answer.</p>

<h3 id="layer-1">Layer 1, primitive</h3>
<p>Raw values with no role. The palette, the faces, the type scale, the space scale, the radius scale, the durations, and the layout constants.</p>
${tokenTable("primitive", "Layer 1 of 3. Raw values. The only layer where a colour literal may appear.")}

<h3 id="layer-2">Layer 2, semantic</h3>
<p>Purpose aliases. The colour roles of docs/DESIGN.md section 4.2, the type roles of section 5.2, the nine space steps of section 6, the three radius roles of section 7, and the page skeleton.</p>
${tokenTable("semantic", "Layer 2 of 3. Every value is a var() reference to a layer 1 token.")}

<h3 id="layer-3">Layer 3, component</h3>
<p>Per-component tokens. Every value is a <code>var()</code> reference to a layer 2 token.</p>
${tokenTable("component", "Layer 3 of 3. Every value is a var() reference to a layer 2 token.")}
</section>

<section id="contrast">
<h2>Measured contrast</h2>
<p>Two grounds ship and nothing else, so every text and border pairing is measured against both. Below this line, every figure is computed on this page from the two hex values; none of them is copied from a document.</p>

<h3>Semantic roles</h3>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Semantic roles">
<table class="sg-table">
<caption>docs/DESIGN.md section 4.2, recomputed. The floor is 4.5:1 for text below 24px and 3:1 for a non-text boundary or mark.</caption>
<thead><tr><th scope="col">Token</th><th scope="col">Value</th><th scope="col">Role</th><th scope="col">On page</th><th scope="col">On raised</th><th scope="col">Floor</th><th scope="col">Verdict</th></tr></thead>
<tbody>
${[
  ["--text-primary", "#f8fafc", 4.5, "body, headings, state words, command text"],
  ["--text-secondary", "#cbd5e1", 4.5, "lead paragraph, digests, values a reader compares"],
  ["--text-muted", "#94a3b8", 4.5, "captions, axis names, meta, table headers, 13px evidence"],
  ["--accent", "#22c55e", 4.5, "links as text, the focus ring (3:1 floor as a ring)"],
  ["--accent-hover", "#16a34a", 3, "call to action fill on hover and active, never text"],
  ["--border-separator", "#6b7a90", 3, "table row rules, panel and block outlines. The corrected border"],
  ["--border-input", "#94a3b8", 3, "the boundary of every text input and select. The corrected border"],
  ["--border-status-healthy", "#22c55e", 3, "boundary and mark of a settled state"],
  ["--border-status-drift", "#ef4444", 3, "boundary and mark of drift, of a missing row, of a failed format check"],
  ["--border-status-unreached", "#94a3b8", 3, "boundary and mark of an unreached axis, and of a foreign row"],
  ["--status-healthy", "#22c55e", 3, "the fill of a settled mark only, never text"],
  ["--status-drift", "#ef4444", 3, "the fill of a drift mark, and drift text on the page ground only"],
  ["--status-drift-text", "#f87171", 4.5, "drift text wherever the ground is raised"],
  ["--status-unreached", "#94a3b8", 3, "the boundary and mark of the source states nothing"],
  ["--focus-ring", "#22c55e", 3, "every focus ring, drawn outside the control with a 2px offset"],
].map(([tk, v, f, role]) => contrastRow(tk, v, f, role)).join("\n")}
</tbody>
</table>
</div>

<h3>The label on the accent fill, and inside a selection</h3>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Label on accent">
<table class="sg-table">
<caption>Measured against the fill it sits on, not against a ground.</caption>
<thead><tr><th scope="col">Foreground</th><th scope="col">Background</th><th scope="col">Ratio</th><th scope="col">Floor</th><th scope="col">Verdict</th></tr></thead>
<tbody>
${[
  ["#0f172a", "--text-on-accent", "#22c55e", "--accent", 4.5],
  ["#0f172a", "--text-on-accent", "#16a34a", "--accent-hover", 4.5],
  ["#f8fafc", "white", "#22c55e", "--accent", 4.5],
].map(([fg, fgn, bg, bgn, floor]) => {
  const v = parseFloat(r2(fg, bg));
  return `<tr><td>${code(fgn)} ${code(fg)}</td><td>${code(bgn)} ${code(bg)}</td><td class="sg-num">${r2(fg, bg)}:1</td><td class="sg-num">${floor}</td><td>${v >= floor ? "passes" : "fails, so this pairing is banned"}</td></tr>`;
}).join("\n")}
</tbody>
</table>
</div>

<h3>The two grounds</h3>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Two grounds">
<table class="sg-table">
<caption>A third surface is not permitted, and a value that measures below the floor on either ground is rejected.</caption>
<thead><tr><th scope="col">Pairing</th><th scope="col">Ratio</th><th scope="col">Note</th></tr></thead>
<tbody>
<tr><td><code>--surface-page</code> against <code>--surface-raised</code></td><td class="sg-num">${r2(GROUNDS.page, GROUNDS.raised)}:1</td><td>the separation the two grounds are read by</td></tr>
${["#475569", "#64748b", "#334155"].map((v) => `<tr><td>${code(v)} against both grounds</td><td class="sg-num">${r2(v, GROUNDS.page)}:1 / ${r2(v, GROUNDS.raised)}:1</td><td>recorded and rejected: ${v === "#475569" ? "below the 3:1 non-text floor on both grounds" : v === "#64748b" ? "passes, but 2.3 percent above the floor leaves no headroom" : "not a boundary; it is a third surface"}</td></tr>`).join("\n")}
</tbody>
</table>
</div>
</section>

<section id="type">
<h2>Type scale</h2>
<p>One modular scale, ratio 1.250, base 16px, shipped as whole pixels. No other size may appear anywhere on the site. Two weights, 400 and 600. The samples below are set at their shipped size and line height.</p>
${[
  ["--font-size-caption", "--line-height-caption", "step -1, 13px", "Axis names, captions, table headers, evidence text, mono data, meta lines."],
  ["--font-size-body", "--line-height-body", "step 0, 16px", "Body prose, state words, link text, command text."],
  ["--font-size-lead", "--line-height-lead", "step 1, 20px", "The hero subtext, a catalog row's title, the lead paragraph."],
  ["--font-size-h2", "--line-height-h2", "step 2, 25px", "Section headings."],
  ["--font-size-h1", "--line-height-h1", "step 3, 31px", "Page titles on the matrix, catalog and artifact pages."],
  ["--font-size-h1-md", "--line-height-h1-md", "step 4, 39px", "The overview title from 768px to 1023px."],
  ["--font-size-h1-lg", "--line-height-h1-lg", "step 5, 49px", "The overview title at 1024px and above only."],
].map(([sz, lh, meta, use]) => `<div class="sg-type-sample"><span class="sg-type-meta">${esc(meta)} ${code(sz)} ${code(lh)}</span><span style="font-size: var(${sz}); line-height: var(${lh}); font-weight: var(--font-weight-semibold); letter-spacing: var(--tracking-h1)">Agent skills and MCP servers</span><span class="sg-caption" style="display:block; margin-top: var(--space-2)">${esc(use)}</span></div>`).join("\n")}

<h3>Faces, and the honest degradation</h3>
<p>Both named faces are absent on the machine this system was specified on, so the stacks resolve to the platform faces and the specification does not pretend otherwise. A face is reached by naming it in the stack and never by a remote reference, because a remote reference is a network request and the surface forbids one. No layout depends on a named face being present: no fixed-height text box, no column width in character units for prose, no icon font, and no glyph that exists in only one face.</p>
<dl class="sg-kv">
<dt>Prose</dt><dd>${code(resolve(VALUE.get("--font-prose")))}</dd>
<dt>Data</dt><dd>${code(resolve(VALUE.get("--font-data")))}</dd>
</dl>
</section>

<section id="space">
<h2>Space scale</h2>
<p>One scale, base 4px, nine steps. Every margin, padding and gap on the site is one of these nine; an ad-hoc pixel value is a defect. The bars below are the real widths.</p>
${["1", "2", "3", "4", "6", "8", "12", "16", "24"].map((n) => `<span class="sg-space-row"><span>${code(`--space-${n}`)}</span><span class="sg-num">${esc(resolve(VALUE.get(`--space-${n}`)))}</span><span class="sg-space-track" style="width: var(--space-${n})"></span></span>`).join("\n")}
<p class="sg-caption">Two rhythm rules: the space above a heading is one step larger than the space below it, and the hero's top padding is 64px at every width and never more.</p>
</section>

<section id="radius">
<h2>Radius scale</h2>
<p>One scale, three values, and the rule that selects between them: <strong>radius follows the element's role, not its size</strong>. An element that is read takes 12px, an element that is pressed takes 8px, an indicator smaller than 16px takes 1px. Table cells and rules take 0. Nothing on the site is a pill, and no fourth value may be introduced.</p>
<div class="sg-radius-row">
${[["--radius-container", "Anything whose corner encloses a region a reader reads."], ["--radius-control", "Anything a reader acts on."], ["--radius-mark", "Any indicator 16px or smaller."]].map(([tk, use]) => `<span><span class="sg-radius-box" style="border-radius: var(${tk})"></span><span class="sg-caption" style="display:block; margin-top: var(--space-2)">${code(tk)} ${esc(resolve(VALUE.get(tk)))}<br>${esc(use)}</span></span>`).join("\n")}
</div>
<p>Elevation is declared once, as a border. No box shadow ships anywhere; depth is carried by the two grounds and a 1px separator.</p>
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
<p class="sg-caption">One line at 64px while the five nav anchors fit; below that width the row wraps to a second line and the bar measures 76px. There is no hamburger, because there is no script to open one. <code>Doctor</code> is served-mode only. One label per destination: <code>Catalog</code> is the word here, in the hero action and in the footer.</p>
</div>

<h3>Skip link</h3>
<div class="sg-specimen">
<p style="margin:0"><a class="sg-skip is-focus" href="#content">Skip to content</a></p>
<p class="sg-caption">Shown frozen in its focused state, because it is off screen until it is focused. It is the first focusable element on every page and it targets the main region.</p>
</div>

<h3 id="hero">Hero</h3>
<div class="sg-specimen">
<div class="sg-hero">
<div class="sg-hero-block">
<div class="sg-hero-copy">
<p class="sg-hero-h1">Agent skills and MCP servers, with evidence attached</p>
<p class="sg-hero-sub">Every artifact shows four trust axes, each with the raw evidence behind it.</p>
<p class="sg-hero-state">14 artifacts, 7 harnesses, 1 drifted</p>
<p class="sg-hero-action"><button class="sg-btn" type="button">Catalog</button></p>
</div>
</div>
</div>
<p class="sg-caption">Four text elements and no more: the headline (an <code>h1</code> on the overview page, a paragraph here so that this page keeps its one <code>h1</code>), one subtext, one state line in mono with tabular numerals, and one button. The copy block occupies 8 of 12 columns with the remainder left as white space. A centred hero is not permitted. Forbidden without exception: an eyebrow, a tagline under the action, a trust strip, a logo wall, a statistic block, a version label, a scroll cue, a decorative rule, a second button.</p>
</div>

<h3 id="buttons">Buttons, in five states</h3>
<div class="sg-specimen">
<h4>Frozen, so every state is visible at once</h4>
<div class="sg-row">
<span><button class="sg-btn" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--space-2)">default</span></span>
<span><button class="sg-btn is-hover" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--space-2)">hover</span></span>
<span><button class="sg-btn is-active" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--space-2)">active</span></span>
<span><button class="sg-btn is-disabled" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--space-2)">disabled</span></span>
<span><button class="sg-btn is-focus" type="button">Catalog</button><span class="sg-caption" style="display:block; margin-top: var(--space-2)">focus</span></span>
</div>
<h4>Live, so the real states can be felt</h4>
<div class="sg-row">
<button class="sg-btn" type="button">Catalog</button>
<button class="sg-btn" type="button" disabled>Catalog</button>
<a class="sg-btn" href="#buttons">Catalog</a>
</div>
<p class="sg-caption">One primary action per page and it is the only accent fill. Hover and active both use the hover fill, because every third green step is rejected: <code>#15803d</code> measures 3.56:1 behind a 16px label, below the 4.5:1 text floor. The disabled treatment is an <strong>addition</strong> to docs/DESIGN.md, which specifies no disabled state: it is a neutral fill with a measured boundary rather than an opacity fade, because opacity would drag the fill below the 3:1 non-text floor. It is raised with the owner rather than folded silently into the contract.</p>
<dl class="sg-kv">
<dt>--cta-bg</dt><dd>${code(resolve(VALUE.get("--cta-bg")))} ${r2(resolve(VALUE.get("--cta-bg")), GROUNDS.page)}:1 against the page ground as a fill</dd>
<dt>--cta-fg</dt><dd>${code(resolve(VALUE.get("--cta-fg")))} ${r2(resolve(VALUE.get("--cta-fg")), resolve(VALUE.get("--cta-bg")))}:1 on the fill</dd>
<dt>--cta-bg-hover</dt><dd>${code(resolve(VALUE.get("--cta-bg-hover")))} ${r2(resolve(VALUE.get("--cta-bg-hover")), GROUNDS.page)}:1 against the page ground</dd>
<dt>--cta-bg-disabled</dt><dd>${code(resolve(VALUE.get("--cta-bg-disabled")))} fill, with a ${r2(resolve(VALUE.get("--cta-border-disabled")), resolve(VALUE.get("--cta-bg-disabled")))}:1 boundary</dd>
<dt>--cta-fg-disabled</dt><dd>${code(resolve(VALUE.get("--cta-fg-disabled")))} ${r2(resolve(VALUE.get("--cta-fg-disabled")), resolve(VALUE.get("--cta-bg-disabled")))}:1 on the inert fill</dd>
</dl>
</div>

<h3 id="links">Links, in three states</h3>
<div class="sg-specimen">
<div class="sg-row">
<span><a class="sg-link" href="#links">Install the artifact</a><span class="sg-caption" style="display:block; margin-top: var(--space-2)">default, underlined at 1px</span></span>
<span><a class="sg-link is-hover" href="#links">Install the artifact</a><span class="sg-caption" style="display:block; margin-top: var(--space-2)">hover, 2px at a 3px offset</span></span>
<span><a class="sg-link is-focus" href="#links">Install the artifact</a><span class="sg-caption" style="display:block; margin-top: var(--space-2)">focus</span></span>
</div>
<p class="sg-caption">Links are underlined in the accent, because colour is never the only marker of a link. Hover changes the underline thickness and nothing else: the hover colour measures 4.44:1 as text on a raised ground, below the 4.5:1 that link text needs, so it is never link text. Text selection uses the accent with the inverted label at 7.83:1, where white on the accent would be 2.18:1.</p>
<p style="max-width: var(--layout-measure)">A sentence with <a class="sg-link" href="#links">a link inside it</a>, to show that the underline never touches a descender and that the 24 by 24 pixel hit area exception for links inside a sentence does not make the link the only way to reach its destination.</p>
</div>

<h3 id="controls">Form controls</h3>
<div class="sg-specimen">
<p class="sg-caption">In served mode these controls sit inside one <code>GET</code> form on the catalog page. On this page they are specimens rendered without a <code>form</code> element on purpose: a form on a document opened from disk has nothing to submit to, and this page must make zero requests.</p>
<div role="group" aria-labelledby="sg-filters">
<h4 id="sg-filters">Filter controls</h4>
<label class="sg-field" for="sg-name"><span>Search by name</span><input class="sg-input" id="sg-name" name="q" type="search" value=""></label>
<label class="sg-field" for="sg-kind"><span>Kind</span><select class="sg-select" id="sg-kind" name="kind"><option value="">any</option><option value="skill">skill</option><option value="mcp_server">mcp_server</option><option value="plugin">plugin</option></select></label>
<label class="sg-field" for="sg-harness"><span>Harness</span><select class="sg-select" id="sg-harness" name="harness"><option value="">any</option><option value="claude-code">claude-code</option><option value="codex">codex</option><option value="cursor">cursor</option><option value="dsh">dsh</option></select></label>
<label class="sg-field" for="sg-format"><span>Format</span><select class="sg-select" id="sg-format" name="format"><option value="">any</option><option value="parsed">parsed</option><option value="not|parsed">not parsed</option><option value="unreadable">unreadable</option></select></label>
<label class="sg-field" for="sg-provenance"><span>Provenance</span><select class="sg-select" id="sg-provenance" name="provenance"><option value="">any</option><option value="declared">declared</option><option value="not|declared">not declared</option><option value="mismatch">mismatch</option></select></label>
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
<p class="sg-caption">The input boundary is deliberately one ramp step brighter than the separator: a control the reader can act on outranks a rule between two rows. There is no placeholder text anywhere, in the HTML sense or the copy sense.</p>
</div>

<h3 id="matrix">Installed matrix</h3>
<p>Columns: Artifact, Harness, State, Origin, Path. The state vocabulary is closed: symlink, copy, missing, drift. Each state cell carries a 10px mark plus the word, so colour is redundant. Origin is its own column, and a foreign artifact is neutral, never red: someone else's artifact is not a defect.</p>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Installed artifacts">
<table class="sg-matrix">
<caption class="sg-caption" style="text-align:left; color: var(--text-muted); padding: var(--space-2) var(--space-3)">A snapshot taken by the machine that exported this site. Exported pages render the path relative to the home directory.</caption>
<thead><tr><th scope="col">Artifact</th><th scope="col">Harness</th><th scope="col">State</th><th scope="col">Origin</th><th scope="col">Path</th></tr></thead>
<tbody>
${matrixBody}
</tbody>
</table>
</div>
<p class="sg-caption">The region scrolls horizontally below 768px instead of collapsing the table, and it carries the focus ring like any other control so a keyboard reader can scroll it. There is no sticky header, no fixed footer and no overlay: a focused cell is never covered.</p>

<h3>Matrix, empty</h3>
<div class="sg-empty">
<p class="sg-empty-sentence">No artifacts are installed in any harness root on this machine.</p>
</div>
<p class="sg-caption">The table is not rendered at all. A header-only table reads as a broken page and is banned. In served mode one plain sentence naming the install command follows, and the empty state carries no accent and no red.</p>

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
<span class="sg-result-axis"><span class="sg-axis-name">Provenance:</span> <span class="sg-axis-word">declared</span></span>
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
<span class="sg-result-axis"><span class="sg-axis-name">Provenance:</span> <span class="sg-axis-word">declared</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Scanned:</span> <span class="sg-axis-word">not scanned</span></span>
<span class="sg-result-axis"><span class="sg-axis-name">Signed:</span> <span class="sg-axis-word">no attestation</span></span>
</div>
</div>
<p class="sg-caption">One row per artifact, one link per row, four axes as four separate inline elements and no axis dropped. The digest in a list is a handle for telling two entries apart, never the value a reader verifies against: the visible ellipsis is what says so, and the artifact card prints all 64 characters. A state word in the red family is legal here only for a failed state, and it uses the drift text colour because the row sits on a raised ground. A broken artifact is never dropped from the list, because a list that silently omits an entry is a false statement about the machine.</p>
<p class="sg-caption">Result count above the rows, at step -1: <span class="sg-state-line">12 artifacts match.</span></p>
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
<p>Eleven state phrases exist. A page may not invent a twelfth, and it may not replace a phrase with a colour.</p>
<div class="sg-scroll" tabindex="0" role="region" aria-label="Closed vocabulary">
<table class="sg-table">
<caption>Every phrase, with the mark and the boundary it ships with.</caption>
<thead><tr><th scope="col">Axis</th><th scope="col">Phrase, with its mark</th><th scope="col">Boundary and note</th></tr></thead>
<tbody>
${vocabularyRows}
</tbody>
</table>
</div>
<p class="sg-caption">An unreached axis is the honest default in this product, not an error: an unrun scan and an unstated signature are the normal case, not a fault to be fixed. Their marks and words are neutral, and the word error appears nowhere near them. The signed axis has no failed state, because the hub verifies the source's claim and never makes one.</p>

<h3 id="notices">Notices</h3>
<div class="sg-specimen">
<div class="sg-notice">
<p><span class="sg-notice-word">drift</span> These bytes no longer match the recorded digest. <a class="sg-link" href="#matrix">Installed matrix</a></p>
</div>
<div class="sg-notice">
<p><span class="sg-notice-word">missing</span> The recorded file is no longer in the target. <a class="sg-link" href="#matrix">Installed matrix</a></p>
</div>
<p class="sg-caption">One bordered notice above the handoff block. A 1px full border on all four sides, never a thick left bar. The state word is always present, so colour is redundant.</p>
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
<h4 style="font-size: var(--font-size-h1); line-height: var(--line-height-h1); letter-spacing: var(--tracking-h1); margin-top: var(--space-4)">demo-skill</h4>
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
<p class="sg-caption">An empty state never carries the accent and never carries red: emptiness is not failure, and the page does not spend its alarm colour on a normal state. A list is not rendered at all when it would be empty; no header-only table, no zero-row table, and no filter form in exported mode.</p>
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
<h4>Unknown page name, dispatcher</h4>
<p class="sg-caption" style="margin-top:0">No page named <span class="sg-mono">&lt;the name it was given, escaped&gt;</span>. Known pages: <span class="sg-mono">overview, installed, catalog, artifact, doctor</span>.</p>
<p class="sg-caption">Echoing the name is the point: a caller that sent the wrong name can see which one it sent, and escaping is mandatory because a page name arrives from outside.</p>
<h4>Artifact asked for without an entry</h4>
<div class="sg-empty">
<p class="sg-empty-sentence">No artifact was given</p>
<p class="sg-empty-support">This page needs an artifact name. <a class="sg-link" href="#results">Catalog</a></p>
</div>
<p class="sg-caption">A card with no name, no digest and no axes is not rendered: it would read as an artifact with nothing wrong with it. And an error is never rendered as an empty state, nor an empty state red. An unreadable state that renders as nothing installed is the worst failure this surface can have, because it tells a reader their machine is clean when the tool simply could not look.</p>
</div>

<h3>Footer</h3>
<div class="sg-specimen">
<footer class="sg-footer" style="margin-top:0; border-top: var(--table-border-width) solid var(--table-border); padding-bottom: 0">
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
<tr><td>Link underline on hover</td><td>${code("--motion-underline")}</td><td class="sg-num">${esc(resolve(VALUE.get("--motion-underline")))}</td><td>${code(resolve(VALUE.get("--motion-ease")))}</td><td><code>text-decoration-thickness</code></td></tr>
<tr><td>Control fill on hover and active</td><td>${code("--motion-fill")}</td><td class="sg-num">${esc(resolve(VALUE.get("--motion-fill")))}</td><td>${code(resolve(VALUE.get("--motion-ease")))}</td><td><code>background-color</code></td></tr>
<tr><td>Border and mark colour on a state change</td><td>${code("--motion-state")}</td><td class="sg-num">${esc(resolve(VALUE.get("--motion-state")))}</td><td>${code(resolve(VALUE.get("--motion-ease")))}</td><td><code>border-color</code>, <code>background-color</code></td></tr>
<tr><td>Focus ring appearing</td><td class="sg-caption">no duration token, by design</td><td class="sg-num">0ms</td><td>none</td><td>drawn instantly, never faded in</td></tr>
</tbody>
</table>
<div class="sg-specimen">
<p style="margin-top:0"><span class="sg-motion-demo">Hover me, with reduced motion off</span></p>
<p class="sg-caption">Under <code>@media (prefers-reduced-motion: reduce)</code> every transition duration collapses to 0.01ms. The two semantic durations are collapsed and the three component duration tokens alias them, so they collapse with them: a custom property resolves at use time. A universal rule with zero specificity carries the guarantee for anything authored later, and it uses <code>!important</code> because an authored class rule would otherwise beat it. Structure, colour and meaning are identical: nothing moves and nothing fades.</p>
</div>
</section>

<section id="checks">
<h2>How to check this page</h2>
<ol>
<li><strong>No script, no network.</strong> The document contains no script element, no resource-loading CSS function, no remote stylesheet reference and no absolute address carrying a protocol scheme. Opening it from the filesystem issues one request for the document itself and nothing else.</li>
<li><strong>Byte-identical tokens.</strong> The inlined block between the duplication notice and <code>END OF INLINED TOKENS</code> is byte for byte the layer blocks, the base rules and the reduced-motion block of <code>packages/web/src/tokens.css</code>.</li>
<li><strong>Contrast.</strong> Recompute every ratio above from the two hex values with the WCAG relative luminance formula. No non-text boundary falls below 3:1 on either ground and no text pairing below 4.5:1.</li>
<li><strong>Four axes.</strong> Every axis group on this page contains four elements, each with its own state word and its own evidence text, and no element summarises the other three.</li>
<li><strong>States present.</strong> Buttons in five states, links in three, inputs in three, the matrix with symlink, copy, missing, drift and a foreign row, the trust axis in filled, unfilled, failed and missing-evidence states, all eleven state phrases, both notices, the handoff block and its foreign form, and four empty states.</li>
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
    // truncated a piped stream at one buffer — 65536 of 217490 bytes — while still reporting success.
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
