#!/usr/bin/env node
// Renders the two artifacts that repeat values from packages/web/src/tokens.css:
// assets/design-tokens.json, the machine-readable dictionary, and docs/styleguide.html, the page
// a reader and a design critic opens. Both are copies of one stylesheet, and a copy that nobody
// checks is a copy that drifts.
//
// So this file is both the generator and the guard:
//
//   node scripts/generate-tokens.mjs           write both artifacts
//   node scripts/generate-tokens.mjs --check   verify both, exit 1 on the first divergence
//   node scripts/generate-tokens.mjs --json    write only assets/design-tokens.json
//   node scripts/generate-tokens.mjs --stdout  print the JSON, write nothing
//
// --check is the point. Before it existed the invariant was held by whoever last ran a generator
// from a scratch directory, which is not a rule at all: a later change to tokens.css would leave
// the page inlining the old numbers, every other check in this repository would still pass, and
// the drift would surface as a stale figure on a page a reviewer trusts. This turns that into a
// red exit code instead.
//
// The token model lives in generate-styleguide.mjs, which owns it because rendering the styleguide
// is what forces every field of a token to be read. This file imports it rather than parsing the
// stylesheet again, so the two artifacts cannot disagree about what a token says.
import { readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { TOKENS, root, renderStyleguide, reportDrift } from "./generate-styleguide.mjs";

const JSON_PATH = "assets/design-tokens.json";

const isHex = (v) => /^#[0-9a-fA-F]{6}$/.test(v);

/** The DTCG-style type of a token, read off its declared value. */
function typeOf(token) {
  const v = token.value;
  if (isHex(v)) return "color";
  if (/^var\(--(f-|face-)/.test(v)) return "fontFamily";
  if (/^ui-(sans|serif|monospace)\b|^"/.test(v)) return "fontFamily";
  if (/ms$/.test(v)) return "duration";
  if (/px$|ch$/.test(v)) return "dimension";
  if (/^-?[\d.]+(em)?$/.test(v)) return /em$/.test(v) ? "dimension" : "number";
  if (/^var\(--/.test(v)) return "alias";
  return "keyword";
}

/** The three-layer dictionary, as it is committed. Pure: same tokens, same bytes, always. */
export function renderTokensJson() {
  const doc = {
    $description:
      "installagents public catalog design tokens. Generated from packages/web/src/tokens.css, which is the normative technical source; that file and this one are generated from docs/DESIGN.md and change together.",
    source: "docs/DESIGN.md",
    generatedFrom: "packages/web/src/tokens.css",
    inlinedBy: "docs/styleguide.html",
    layerOrder: ["primitive", "semantic", "component"],
    layerRule:
      "A primitive holds a raw value and is the only layer where a colour literal appears. Layer 2 declares the roles, and each value is a var() of a layer 1 name except the measures the direction states directly: a line height, a tracking, a page width, a duration. Layer 3 is var() references only: the twelve roles the rules compose from, followed until stage 6 by the compat block of old names.",
    measureRule:
      "For a colour, measure is the WCAG 2.x contrast ratio against each ground the token may sit on (sheet = --sheet, field = --field, raised = --raised), in both themes. For a length, duration, weight or keyword, measure is the token's own shipped value, because a contrast ratio does not apply to it.",
  };
  for (const layer of ["primitive", "semantic", "component"]) {
    const group = {};
    for (const t of TOKENS[layer]) group[t.name] = { $value: t.value, $type: typeOf(t), purpose: t.purpose, measure: t.measure };
    doc[layer] = group;
  }
  return JSON.stringify(doc, null, 2) + "\n";
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const flag = process.argv[2];
  const run = { problems: [], passed: [] };

  if (flag === "--stdout") {
    // Await the flush, then exit. Exiting beside the write rather than after it does not wait for
    // stdout to drain, so a piped reader got one 64 KiB buffer — 65536 bytes of a 71288-byte
    // artifact — and the script still exited 0. The write's callback resolves this promise once the
    // stream is flushed; the exit stays synchronous so nothing below it runs.
    await new Promise((flushed) => process.stdout.write(renderTokensJson(), flushed));
    process.exit(0);
  }
  if (flag && flag !== "--check" && flag !== "--json") {
    console.error(`unknown flag ${flag}; use --check, --json, --stdout, or no flag to write`);
    process.exit(2);
  }

  const json = renderTokensJson();
  const html = renderStyleguide();

  if (flag === "--check") {
    // Both artifacts, because they are two views of one stylesheet and either one can drift alone.
    reportDrift(run, JSON_PATH, json);
    reportDrift(run, "docs/styleguide.html", html);
    // Both artifacts are rendered from the model, so a purpose that swallowed its own measure
    // sentence agrees with itself and the drift check above stays green. The comment contract
    // gives each sentence one key; this is the case that refuses them overlapping.
    const leaked = ["primitive", "semantic", "component"].flatMap((layer) =>
      TOKENS[layer].filter((t) => t.measure !== "" && t.purpose.includes(t.measure)).map((t) => t.name),
    );
    if (leaked.length > 0) {
      run.problems.push(
        `${leaked.length} token(s) carry the measure sentence inside purpose (${leaked.slice(0, 3).join(", ")}${leaked.length > 3 ? `, and ${leaked.length - 3} more` : ""}); purpose holds the purpose sentence only`,
      );
    }
    const counts = `${TOKENS.primitive.length} primitive, ${TOKENS.semantic.length} semantic, ${TOKENS.component.length} component`;
    run.passed.push(`the token model reads ${counts} from packages/web/src/tokens.css`);
  } else {
    writeFileSync(JSON_PATH, json, "utf8");
    run.passed.push(`${JSON_PATH} written: ${json.split("\n").length} lines, ${Buffer.byteLength(json, "utf8")} bytes`);
    if (flag !== "--json") {
      writeFileSync(join(root, "docs/styleguide.html"), html, "utf8");
      run.passed.push(`docs/styleguide.html written: ${html.split("\n").length} lines, ${Buffer.byteLength(html, "utf8")} bytes`);
    }
  }

  for (const line of run.passed) console.log(`ok   ${line}`);
  for (const line of run.problems) console.error(`FAIL ${line}`);
  if (run.problems.length > 0) {
    console.error(`\nthe generated artifacts have drifted from packages/web/src/tokens.css, or the token model files one sentence under two keys; regenerate them in the same change that moved the token`);
  }
  process.exit(run.problems.length === 0 ? 0 : 1);
}
