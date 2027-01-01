/**
 * The components every public catalog page is built from.
 *
 * One home for: the document layout (skip link, nav, main, footer), the page header, the table and
 * its focusable scroll region, the catalog result row, the trust axis in its filled, unfilled and
 * failed states, the drift and foreign badges, the command block, the notices and the empty state.
 *
 * Template strings only. There is no framework, no JSX, no bundler and no runtime dependency: the
 * pages are concatenated text (docs/DESIGN.md section 3.1, P1 plan Global Constraints line 20), and
 * no emitted page contains a `<script>` (docs/DESIGN.md section 3.2, spec Q17).
 *
 * Every rule in COMPONENT_CSS references a custom property of packages/web/src/tokens.css. No
 * component rule carries a hex literal, a radius outside the three of section 7, or a spacing value
 * outside the nine of section 6 (docs/DESIGN.md section 16.8). The token layer itself is read from
 * that file at render time and inlined by `stylesheet()`; the reasoning is in the comment there.
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { LockEntry } from "../../core/src/lock.js";
import { failingState, type MatrixRow, type RowState } from "../../core/src/matrix.js";

/** How a page is delivered: read on the machine it describes, or published as a static snapshot. */
export type Mode = "served" | "exported";

export function esc(value: string): string {
  return value.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);
}

/** Where a page sits relative to the site root: the six pages, or one directory down under a/. */
export type Depth = "root" | "child";

/**
 * Every internal link this surface emits is relative.
 *
 * The export is a directory of files that has to work opened from the filesystem and under a
 * project-page host path, and a root-absolute `href="/installed.html"` works in neither: from
 * `file:///…/index.html` it points at the filesystem root, and under `https://host/<repo>/` it
 * points above the repository. A page in the root links with `.`, and a card under `a/` links with
 * `..`, which is also exactly how the served routes are shaped (/catalog.html and /a/<name>.html),
 * so one rule covers both delivery paths.
 */
export function href(depth: Depth, path: string): string {
  return `${depth === "child" ? ".." : "."}/${path}`;
}

/**
 * How the token layer reaches a page, and why it is inlined.
 *
 * `packages/web/src/tokens.css` is the one authored stylesheet of this surface (docs/DESIGN.md
 * section 3.1). This module reads those bytes and every emitted document carries them verbatim
 * inside one `<style>` element. Inlining is what makes the export self contained and offline: a page
 * published as a static file, or opened from the filesystem, still renders the design system, and it
 * makes no request for a stylesheet (section 3.2, spec Q17: no network call without an explicit
 * command). There is no second copy of a token anywhere: the file is read at render time, so the
 * page cannot drift from it.
 *
 * The file is resolved from this module's own URL, so both delivery paths read the same bytes: the
 * TypeScript source under `packages/web/src`, and the built module under `dist/web/src`, which
 * reaches the source through the repository root. A missing file is an error rather than a silent
 * degradation: a page rendered without its design system is not this surface.
 */
const TOKEN_FILES = ["./tokens.css", "../../../packages/web/src/tokens.css"] as const;

let cachedTokens: string | undefined;

export function tokens(): string {
  if (cachedTokens !== undefined) return cachedTokens;
  const tried: string[] = [];
  for (const candidate of TOKEN_FILES) {
    const resolved = fileURLToPath(new URL(candidate, import.meta.url));
    tried.push(resolved);
    if (existsSync(resolved)) {
      cachedTokens = readFileSync(resolved, "utf8");
      return cachedTokens;
    }
  }
  throw new Error(
    `tokens.css was not found, so the page cannot carry the design system. Looked in: ${tried.join(", ")}`,
  );
}

/**
 * The install commands this surface prints, in one place. A command is data, never copy.
 *
 * The command truth rule (docs/DESIGN.md section 8.4) is why the launcher below is the installed
 * bin: `npm i -g installagents` puts `installagents` on PATH, so the form every example prints
 * runs as printed, and the MCP entry is the `installagents-mcp` bin the same package installs.
 * The CLI implements `install <dir> --target <ids>` with no `add` verb (the gap is recorded in the
 * project's defect register). The spec's criterion 10 names the form `npx <name> add <artifact>`;
 * that form is printed only when a register-by-name verb ships, and this constant is the one place
 * that changes.
 */
export const COMMANDS = {
  launcher: "installagents",
  installVerb: "install",
  /** The template the copy deck fixes for a repair row whose source the matrix does not carry. */
  pathTemplate: "<path/to/artifact>",
  /** The example the empty matrix prints; the deck's row IN-12. */
  exampleTargets: ["claude-code", "codex"],
  examplePath: "<path/to/your-skill>",
  /** The stdio server has no network address, so the launch form is the address. */
  mcp: "installagents-mcp",
  doctor: "installagents doctor",
} as const;

/**
 * One command line, from the same data every other command comes from.
 *
 * The printed form carries `--confirm` because since D-28 the CLI refuses a write without it and
 * exits 5. A command a page prints must run as printed (docs/DESIGN.md section 8.4): the flag is
 * part of the command, not an instruction beside it.
 */
export function installCommand(targets: readonly string[], scope: "user" | "project" = "user"): string {
  // D-77: a guessed harness is a command for a harness the reader never chose; the same refusal
  // S1.12 made on the writing verbs. Callers pass "" to commandBlock, which renders MCP alone.
  if (!targets.length) return "";
  // D-355: an entry from the project lock installs into the project only with --project.
  return `${COMMANDS.launcher} ${COMMANDS.installVerb} ${COMMANDS.pathTemplate} --target ${targets.join(",")} --confirm${scope === "project" ? " --project" : ""}`;
}

/**
 * Whether a source reference is a path a reader can reach, which is what decides between the
 * handoff block and the MCP route alone (docs/public-site/copy-deck.md section 8, note 3).
 */
export function isPathReference(source: string, ref: string): boolean {
  if (source !== "local") return false;
  return !/^[a-z][a-z0-9+.-]*:\/\//i.test(ref) && !ref.startsWith("git@");
}

/**
 * The source reference a page may print, or nothing.
 *
 * No emitted page carries a URL: docs/DESIGN.md section 16.3 checks every page for `http://` or
 * `https://` outside the JSON-LD `@context`, because this surface is offline and promises no
 * network call. A reference that is not a path a reader can reach is therefore not printed, and the
 * source kind carries the line instead, which is the same rule the handoff block follows: nothing
 * is printed that the tree cannot honour (section 8.4, the command truth rule).
 */
export function printableReference(source: string, ref: string): string | undefined {
  return isPathReference(source, ref) ? ref : undefined;
}

// ---------------------------------------------------------------------------------------------
// The trust axis vocabulary: four axes, eleven state phrases, five fixed evidence lines.
// docs/DESIGN.md section 9.3 fixes the phrases and section 9.4 the states; never a twelfth phrase.
// ---------------------------------------------------------------------------------------------

export interface TrustAxisData {
  ok: boolean;
  evidence: string;
  /** A checked axis that failed: the third state of section 9.3. Absent means reached or unfilled. */
  failed?: boolean;
}

export type Trust = Record<string, TrustAxisData>;

export type AxisState = "reached" | "unreached" | "failed";

export interface AxisSpec {
  readonly key: string;
  readonly name: string;
  readonly reached: string;
  readonly unreached: string;
  /** The signed axis has no failed state: the hub verifies a source's claim, it never makes one. */
  readonly failed?: string;
  readonly noEvidence: string;
}

export const AXES: readonly AxisSpec[] = [
  {
    key: "format",
    name: "Format",
    reached: "parsed",
    unreached: "not parsed",
    failed: "unreadable",
    noEvidence: "This artifact has not been through a format check.",
  },
  {
    key: "provenance",
    name: "Provenance",
    reached: "licence declared",
    unreached: "not declared",
    failed: "mismatch",
    noEvidence: "The source declares no provenance for these bytes.",
  },
  {
    key: "scanned",
    name: "Scanned",
    reached: "scanned",
    unreached: "not scanned",
    failed: "scan failed",
    noEvidence: "These bytes have not been through an external scanner.",
  },
  {
    key: "signed",
    name: "Signed",
    reached: "attested",
    unreached: "no attestation",
    noEvidence: "The hub reads no attestation yet.",
  },
];

/** What any axis renders when the source states nothing about it at all (copy-deck AX-20). */
export const NO_AXIS_EVIDENCE = "This source states nothing about this axis.";

/**
 * The axis's state, from the data and from nothing else.
 *
 * A state word is a claim (docs/DESIGN.md section 10.2.4: no element may claim a state it does not
 * have), so an axis with no data, and an axis whose evidence string is empty, are both unreached:
 * the element renders unfilled with the axis's own sentence, and the word never contradicts the
 * line under it. Before the adversarial review (C-2) a reached axis with a blank evidence string
 * printed `parsed` above "This source states nothing about this axis."
 */
export function axisState(spec: AxisSpec, data: TrustAxisData | undefined): AxisState {
  if (!data) return "unreached";
  if (!data.evidence.trim()) return "unreached";
  if (data.failed === true) return "failed";
  return data.ok ? "reached" : "unreached";
}

/** The state word, from the axis's own closed vocabulary and from nowhere else. */
export function axisWord(spec: AxisSpec, state: AxisState): string {
  if (state === "reached") return spec.reached;
  if (state === "failed") return spec.failed ?? spec.unreached;
  return spec.unreached;
}

/**
 * The evidence line, from DESIGN section 9.4's four rows, in the document's own order:
 * a data string is printed verbatim in every state; no data at all is the missing-evidence row and
 * prints AX-20; data that says not-reached without a string is the not-reached row and prints the
 * axis's fixed sentence. C-2 of the adversarial review: these two were inverted, so an axis with no
 * data was given an axis-specific sentence and an axis with data could be given AX-20.
 */
export function axisEvidence(spec: AxisSpec, state: AxisState, data: TrustAxisData | undefined): string {
  const carried = data?.evidence?.trim();
  if (carried) return carried;
  return data === undefined ? NO_AXIS_EVIDENCE : spec.noEvidence;
}

/** A mark is decorative: the word beside it carries the state, so colour is never the only marker. */
function mark(kind: "settled" | "drift" | "unreached" | "unreadable"): string {
  return `<span class="mark mark--${kind}" aria-hidden="true"></span>`;
}

export function stateMark(state: RowState): string {
  if (state === "symlink" || state === "copy") return mark("settled");
  return state === "unreadable" ? mark("unreadable") : mark("drift");
}

/** The state cell of the matrix and of a repair row: a mark plus the word, always the word. */
export function stateCell(state: RowState): string {
  const tone = state === "unreadable" ? "state--unreadable" : failingState(state) ? "state--drift" : "state--settled";
  return `${stateMark(state)}<span class="${tone}">${esc(state)}</span>`;
}

/** The origin cell: `hub`, or `foreign (not ours)`. Foreign is neutral and never red. */
export function originCell(origin: MatrixRow["origin"]): string {
  if (origin === "hub") return `<span class="state--settled">hub</span>`;
  return foreignBadge();
}

/** The drift badge of section 8.4: the word, in the failure colour, on the page ground. */
export function driftBadge(word: string): string {
  return `${mark("drift")}<span class="notice__state">${esc(word)}</span>`;
}

/** The foreign badge: neutral, outline mark, never the failure colour. */
export function foreignBadge(): string {
  return `${mark("unreached")}<span class="badge__foreign">foreign (not ours)</span>`;
}

/**
 * The kind vocabulary, in one place: the manifest id, the word a reader sees on a row and on a
 * card, and the group heading the exported catalog uses (copy-deck CA-14 to CA-20).
 */
export const KINDS: ReadonlyArray<{ id: LockEntry["kind"]; word: string; group: string }> = [
  { id: "skill", word: "Skill", group: "Skills" },
  { id: "mcp_server", word: "MCP server", group: "MCP servers" },
];

/** A kind outside the vocabulary is named by itself: the lock reader does not validate it, so the pages must not pretend it cannot exist. */
export function kindWord(kind: string): string {
  return KINDS.find((k) => k.id === kind)?.word ?? kind;
}

export function kindGroup(kind: string): string {
  return KINDS.find((k) => k.id === kind)?.group ?? kind;
}

/** A value a reader transcribes: mono, and breakable, so a long digest or command never widens the page. */
export function dataValue(value: string): string {
  return `<span class="mono value">${esc(value)}</span>`;
}

// ---------------------------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------------------------

export interface LayoutOptions {
  /** The page's subject, then the product name: `Catalog - installagents` (copy-deck TIT rows). */
  title: string;
  /**
   * One sentence the document states about itself, verbatim from a copy-deck row: what a search
   * result or a link preview shows (audit finding 17). Required, so no page can ship without one.
   */
  description: string;
  /**
   * The document's own address, relative to itself, so it resolves wherever the site is mounted: an
   * exported file opened from disk, or a page hosted under a project path. A document answered at
   * whatever address was asked carries the absolute form instead (see `absoluteLinks`).
   */
  canonical: string;
  /** Served mode adds the Doctor nav entry; the exported site has no doctor page (DESIGN 8.5). */
  mode: Mode;
  /** Where the page sits, so every link it emits is relative to it (see `href`). */
  depth: Depth;
  /** The page's one h1 and everything under it, in DOM order. */
  body: string;
  /** An artifact's companion JSON-LD document, linked relatively (DESIGN section 8.4 item 8). */
  alternate?: string;
  /** Export the Journal nav entry only when the journal page was included in the site (D10). */
  includeJournal?: boolean;
  /**
   * Root-absolute shell links instead of relative ones, for a document that is served and never
   * exported. The 404 and the 500 answer whatever address was asked, so they have no fixed depth to
   * be relative to: `../catalog.html` is right from `/a/x.html` and `./catalog.html` is right from
   * `/x.html`, and one document cannot carry both. Absolute is right from every address, and it is
   * legal here only because these two documents never reach the export — `exportSite` writes
   * index.html, installed.html, catalog.html, llms.txt and `a/<name>.{html,json}`, and no error
   * document — and because the served console is mounted at the root of its own loopback origin.
   * An exported page must stay relative, which is why this is an opt-in and not a third `Depth`.
   */
  absoluteLinks?: boolean;
}

/**
 * The absolute link form: the served console is mounted at the root of its own loopback origin, while
 * an exported page must stay relative because the export is a directory that mounts anywhere.
 */
export const absoluteLink = (path: string): string => `/${path}`;

/**
 * The document shell. DOM order is reading order: skip link, nav, main, footer. Every page has one
 * h1, one `<main id="content">`, a skip link as its first focusable element and a footer
 * (docs/DESIGN.md section 8).
 */
export function layout(o: LayoutOptions): string {
  /** The one place the shell's link form is decided; see `absoluteLinks` for when it is absolute. */
  const link = (path: string): string => (o.absoluteLinks ? absoluteLink(path) : href(o.depth, path));
  const nav = [
    `<a class="wordmark" href="${esc(link(""))}">installagents</a>`,
    // D10: the console always serves the journal; a static export carries it only on opt-in.
    ...(o.mode === "served" || o.includeJournal === true ? [`<a href="${esc(link("journal.html"))}">Journal</a>`] : []),
    `<a href="${esc(link("catalog.html"))}">Catalog</a>`,
    `<a href="${esc(link("installed.html"))}">Installed matrix</a>`,
    `<a href="${esc(link("llms.txt"))}">llms.txt</a>`,
    ...(o.mode === "served" ? [`<a href="${esc(link("doctor.html"))}">Doctor</a>`] : []),
  ].join("\n      ");
  const alternate = o.alternate ? `<link rel="alternate" type="application/ld+json" href="${esc(o.alternate)}">\n` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(o.title)}</title>
<meta name="description" content="${esc(o.description)}">
<link rel="canonical" href="${esc(o.canonical)}">
${alternate}${stylesheet()}
</head>
<body>
<a class="skip" href="#content">Skip to content</a>
<nav class="nav" aria-label="Primary">
      ${nav}
</nav>
<main id="content" tabindex="-1">
${o.body}
</main>
<footer class="foot">
<div class="foot__inner">
${dataValue("Apache-2.0")}
<span>No analytics, no cookies, no network calls.</span>
<a href="${esc(link("llms.txt"))}">llms.txt</a>
</div>
</footer>
</body>
</html>
`;
}

/**
 * Insert a notice directly after the opening main landmark layout() emits. The notice component
 * escapes the sentence itself, and a document without the marker is returned unchanged.
 */
export function withNotice(html: string, sentence: string): string {
  const marker = `<main id="content" tabindex="-1">\n`;
  const at = html.indexOf(marker);
  if (at === -1) return html;
  const block = `<div class="wrap">\n<div class="notice notice--missing">\n<p class="notice__line"><span>${esc(sentence)}</span></p>\n</div>\n</div>\n`;
  return html.slice(0, at + marker.length) + block + html.slice(at + marker.length);
}

/**
 * The page header: one h1, plus the caption line in a paragraph when no table carries it.
 * A caption is always rendered, as the table's `<caption>` or as this line, never dropped.
 */
export function pageHeader(title: string, caption?: string): string {
  const line = caption ? `\n<p class="caption">${esc(caption)}</p>` : "";
  return `<div class="wrap head">
<h1>${esc(title)}</h1>${line}
</div>`;
}

/** A section with a heading. The space above the heading is one step larger than the space below. */
export function section(heading: string, body: string): string {
  return `<section class="section wrap">
<h2>${esc(heading)}</h2>
${body}
</section>`;
}

export interface TableOptions {
  /** The caption line, rendered as the table's `<caption>` (copy-deck IN-02, IN-03, ER-12). */
  caption?: string;
  /** The id of an existing heading that names the table, when no caption string belongs to it. */
  labelledBy?: string;
  /** The scroll region's accessible name, when the visible caption is not enough (copy-deck IN-09). */
  regionLabel?: string;
  head: readonly string[];
  rows: string;
}

/** A table inside a focusable, labelled scroll region so a keyboard reader can scroll it. */
export function table(o: TableOptions): string {
  const head = o.head.map((cell) => `<th scope="col">${esc(cell)}</th>`).join("");
  const caption = o.caption ? `<caption id="table-caption">${esc(o.caption)}</caption>\n` : "";
  const name = o.caption ? "table-caption" : o.labelledBy;
  const label = o.regionLabel ? ` aria-label="${esc(o.regionLabel)}"` : name ? ` aria-labelledby="${esc(name)}"` : "";
  return `<div class="scroll" role="region" tabindex="0"${label}>
<table>
${caption}<thead><tr>${head}</tr></thead>
<tbody>${o.rows}</tbody>
</table>
</div>`;
}

/**
 * The Path cell of a row.
 *
 * A `missing` row is one the lock records and the filesystem does not have, so there is no path to
 * print: `buildMatrix` gives it an empty string. Rendering that as an empty cell reads as a broken
 * table, so the cell says in words what is absent (C-4 of the adversarial review). The words are
 * the deck's IN-19; the cell is prose, not a mono value, because there is nothing to transcribe.
 */
export function pathCell(row: MatrixRow, mode: Mode, home?: string, projectRoot?: string): string {
  if (row.path === "") return `<span>not in the target</span>`;
  return dataValue(displayPath(row.path, mode, home, projectRoot));
}

/**
 * The conformance marker of a harness cell, or nothing.
 *
 * `declared` is the unmarked case: the harness's own documentation names the roots and the file
 * shape the hub materializes, which is the document the row's source URL cites. A row is marked when
 * the roots and the file shape agree while the harness does not declare that layout — the DSH case,
 * and the only one (queue OP-1). The words carry the distinction the marker exists for: compatible
 * in structure, conformance not declared. It never reads as support for Agent Skills; it is not one
 * of the four trust axes, which are about an artifact while this is about a harness; and it borrows
 * the muted caption style rather than introducing a colour or a state of its own — state is the
 * `State` column's word, and this cell is not it.
 */
function conformanceMarker(conformance: MatrixRow["conformance"]): string {
  if (conformance !== "structurally-compatible") return "";
  return ` <span class="row__meta">structurally compatible, conformance not declared</span>`;
}

/** The installed matrix: five columns, sorted by artifact name then harness (docs/DESIGN.md 8.2). */
export function matrixTable(rows: readonly MatrixRow[], o: { caption: string; mode: Mode; home?: string; projectRoot?: string }): string {
  const ctx = { home: o.home, projectRoot: o.projectRoot };
  const body = [...rows]
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.harness.localeCompare(b.harness))
    .map(
      (r) => `<tr>
<td class="cell-name">${esc(o.mode === "exported" ? sanitizeExportText(r.name, ctx) : r.name)}</td>
<td>${esc(r.harness)}${conformanceMarker(r.conformance)}</td>
<td class="cell-state">${stateCell(r.state)}${r.reason ? `<span class="cell-note">${esc(o.mode === "exported" ? sanitizeExportText(r.reason, ctx) : r.reason)}</span>` : ""}</td>
<td>${originCell(r.origin)}</td>
<td class="path">${pathCell(r, o.mode, o.home, o.projectRoot)}</td>
</tr>`,
    )
    .join("\n");
  return table({
    caption: o.caption,
    regionLabel: "Installed artifacts",
    head: ["Artifact", "Harness", "State", "Origin", "Path"],
    rows: body,
  });
}

/**
 * The doctor table: failing rows only, and the last column names the command that reports what is
 * wrong. A row no lock entry names, or one with origin other than `hub`, gets prose instead and
 * says the hub did not install it. Every other row carries the `doctor` command (D-250).
 */
/** D-250: the printed step is a command the CLI parses, or prose when no command of ours would act. */
function nextStep(r: MatrixRow): string {
  // A row no lock entry names, or one the hub did not install, is not the hub's: `repair` would answer "not ours".
  if (!r.kind || r.origin !== "hub") return `<span class="cell-note">the hub did not install this; move it aside or remove it yourself</span>`;
  return dataValue(COMMANDS.doctor);
}

export function repairTable(rows: readonly MatrixRow[], o: { caption: string }): string {
  const body = [...rows]
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.harness.localeCompare(b.harness))
    .map(
      (r) => `<tr>
<td class="cell-name">${esc(r.name)}</td>
<td>${esc(r.harness)}</td>
<td class="cell-state">${stateCell(r.state)}${r.reason ? `<span class="cell-note">${esc(r.reason)}</span>` : ""}</td>
<td class="path">${pathCell(r, "served")}</td>
<td class="path">${nextStep(r)}</td>
</tr>`,
    )
    .join("\n");
  return table({
    caption: o.caption,
    head: ["Artifact", "Harness", "State", "Path", "Next step"],
    rows: body,
  });
}

/**
 * The privacy rule of docs/DESIGN.md section 8.2: an exported page renders a path relative to the
 * home directory, a served page renders the absolute path. Publishing a publisher's home directory
 * is an information disclosure, not a detail.
 */
export function displayPath(path: string, mode: Mode, home?: string, projectRoot?: string): string {
  if (mode !== "exported") return path;
  if (path === "") return "(path)";
  const norm = path.replace(/\\/g, "/");
  if (norm === "/" || /^[A-Za-z]:\/$/.test(norm)) return "(external path)";
  if (norm.endsWith("/")) return "(path)";
  if (!norm.startsWith("/") && !/^[A-Za-z]:\//.test(norm)) return sanitizeExportText(norm, { home, projectRoot });
  const roots: ReadonlyArray<readonly [string | undefined, string]> = [
    [projectRoot, "."],
    [home, "~"],
  ];
  for (const [root, prefix] of roots) {
    if (!root) continue;
    const base = root.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
    if (base === "/") continue;
    if (norm === base) return prefix;
    if (norm.startsWith(`${base}/`)) return `${prefix}${norm.slice(base.length)}`;
  }
  return "(external path)";
}

export interface ExportTextContext {
  home?: string;
  projectRoot?: string;
}

/** An http(s) URL keeps its origin only; any other scheme is not printed (README: `(external link)`). */
function originOnly(raw: string): string {
  try {
    const url = new URL(raw);
    return /^https?:$/.test(url.protocol) ? `${url.protocol}//${url.host}` : "(external link)";
  } catch {
    return "(external link)";
  }
}

/**
 * D12: text from locks, manifests and skill metadata is untrusted in a published export. URLs keep
 * their scheme and host only; configured roots shorten to ~ or .; every other absolute POSIX,
 * Windows or UNC path becomes a fixed marker, never a basename.
 */
export function sanitizeExportText(value: string, ctx: ExportTextContext = {}): string {
  // At least two scheme letters, so C:// is treated as a drive path, never a URL.
  let out = value.replace(/\b[a-z][a-z0-9+.-]+:\/\/[^\s"'<>]+/gi, originOnly);
  // http(s) written without // carries the same userinfo, so it is reduced too; other schemes without // stay prose or paths.
  out = out.replace(/\bhttps?:(?!\/\/)[^\s"'<>]+/gi, (raw) => originOnly(raw.replace(/^(https?):/i, "$1://")));
  const roots: ReadonlyArray<readonly [string | undefined, string]> = [
    [ctx.projectRoot, "."],
    [ctx.home, "~"],
  ];
  for (const [root, replacement] of roots) {
    if (!root) continue;
    const variants = new Set([root, root.replace(/\\/g, "/"), root.replace(/\//g, "\\"), root.replace(/\\/g, "\\\\")]);
    for (const variant of variants) {
      const trimmed = variant.length > 1 ? variant.replace(/[\\/]+$/, "") : variant;
      if (!trimmed) continue;
      const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      out = out.replace(new RegExp(`${escaped}(?=$|[^A-Za-z0-9_.-])`, "g"), replacement);
    }
  }
  // A path can begin after any delimiter. Paths may contain spaces, commas, semicolons, parentheses and
  // backslashes, so once an absolute prefix is recognised there is no safe place to resume prose: redact
  // through the end of the field. Over-redaction is deliberate; retaining a tail would leak path bytes.
  for (let i = 0; i < out.length; i += 1) {
    const prev = i === 0 ? "" : out[i - 1]!;
    if (i > 0 && /[A-Za-z0-9_./\\~]/.test(prev)) continue;
    const ch = out[i]!;
    const next = out[i + 1];
    const drive = /[A-Za-z]/.test(ch) && next === ":" && (out[i + 2] === "/" || out[i + 2] === "\\");
    const backslashUnc = ch === "\\" && next === "\\";
    const forwardUnc = ch === "/" && next === "/" && !(prev === ":" && /[A-Za-z][A-Za-z0-9+.-]+$/.test(out.slice(0, i - 1)));
    const posix = ch === "/" && next !== "/";
    if (drive || backslashUnc || forwardUnc || posix) return out.slice(0, i) + "(external path)";
  }
  return out;
}

/** The listing handle: sha256, the first twelve hex characters, and a visible ellipsis (CA-17). */
export function digestHandle(digest: string): string {
  return `${esc("sha256")} ${dataValue(`${digest.slice(0, 12)}...`)}`;
}

/** One catalog result row: the name link, kind, licence and handle, then the four axes (DESIGN 8.3). */
export function catalogRow(entry: LockEntry, trust: Trust, depth: Depth): string {
  const axes = AXES.map((spec) => {
    const state = axisState(spec, trust[spec.key]);
    return `<span class="row__axis"><span class="row__meta">${esc(spec.name)}</span>: <span class="row__state">${esc(axisWord(spec, state))}</span></span>`;
  }).join("\n      ");
  const licence = entry.license ?? "not declared";
  return `<li class="row" data-kind="${esc(entry.kind)}">
<p class="row__line">
<a href="${esc(href(depth, `a/${encodeURIComponent(entry.name)}.html`))}">${esc(entry.name)}</a>
<span class="row__meta">${esc(kindWord(entry.kind))}</span>
<span class="row__meta">Licence ${dataValue(licence)}</span>
<span class="row__meta">${digestHandle(entry.digest)}</span>
</p>
<p class="row__axes">
      ${axes}
</p>
</li>`;
}

/** The four axes as four separate elements, always four, always in the fixed order (DESIGN 9). */
export function trustAxes(trust: Trust): string {
  const items = AXES.map((spec) => {
    const data = trust[spec.key];
    const state = axisState(spec, data);
    const tone = state === "reached" ? "settled" : state === "failed" ? "drift" : "unreached";
    return `<div class="axis axis--${state}">
<dt class="axis__name">${mark(tone)}${esc(spec.name)}</dt>
<dd class="axis__body">
<span class="axis__state">${esc(axisWord(spec, state))}</span>
<span class="axis__evidence">${esc(axisEvidence(spec, state, data))}</span>
</dd>
</div>`;
  }).join("\n");
  return `<dl class="axes">
${items}
</dl>`;
}

/** A definition list for the values a reader transcribes: source, reference, revision, digest. */
export function definitions(pairs: ReadonlyArray<{ label: string; value?: string }>): string {
  const items = pairs
    .filter((p) => p.value !== undefined)
    .map((p) => `<dt>${esc(p.label)}</dt><dd>${dataValue(p.value ?? "")}</dd>`)
    .join("\n");
  return `<dl class="kv">\n${items}\n</dl>`;
}

/** A notice: a full 1px border in the state colour, never a thick left bar (DESIGN section 8.4). */
export function notice(kind: "drift" | "missing", sentence: string, depth: Depth): string {
  return `<div class="notice notice--${kind}">
<p class="notice__line">${driftBadge(kind)} <span>${esc(sentence)}</span></p>
<p class="notice__next"><a href="${esc(href(depth, "installed.html"))}">Installed matrix</a></p>
</div>`;
}

export interface CommandBlockOptions {
  /** The command line, when the tree implements one for this source; absent renders the MCP route. */
  command?: string;
  /** The instruction line, printed only beside a command. */
  instruction?: string;
}

/**
 * The handoff block, the one authored moment of the surface: the command line selects in one click,
 * and there is no copy button, because a button without a script cannot copy (DESIGN section 8.4).
 */
export function commandBlock(o: CommandBlockOptions): string {
  const command = o.command
    ? `<pre class="command">${esc(o.command)}</pre>
<p>${esc(o.instruction ?? "")}</p>`
    : "";
  return `<div class="handoff">
${command}
<p class="handoff__mcp"><span class="handoff__label">MCP</span> ${dataValue(COMMANDS.mcp)}</p>
<p class="handoff__note">The server runs over stdio, so this launch form is the address.</p>
</div>`;
}

/** The empty state: a sentence, an optional supporting line and link, and never an empty table. */
export function emptyState(o: { sentence: string; support?: string; command?: string; link?: { href: string; label: string } }): string {
  const support = o.support ? `\n<p class="empty__support">${esc(o.support)}</p>` : "";
  const command = o.command ? `\n<pre class="command">${esc(o.command)}</pre>` : "";
  const link = o.link ? `\n<p><a href="${esc(o.link.href)}">${esc(o.link.label)}</a></p>` : "";
  return `<p class="empty">${esc(o.sentence)}</p>${support}${command}${link}`;
}

// ---------------------------------------------------------------------------------------------
// The component rules. Tokens only: no hex, no radius and no spacing outside the scales.
// ---------------------------------------------------------------------------------------------

const COMPONENT_CSS = `
/* --- document ------------------------------------------------------------ */

*,
*::before,
*::after {
  box-sizing: border-box;
}

body {
  margin: 0;
  background: var(--surface-page);
  color: var(--text-primary);
  font-family: var(--font-prose);
  font-size: var(--font-size-body);
  line-height: var(--line-height-body);
  font-weight: var(--font-weight-regular);
}

h1 {
  margin: 0;
  font-size: var(--font-size-h1);
  line-height: var(--line-height-h1);
  letter-spacing: var(--tracking-h1);
  font-weight: var(--font-weight-semibold);
  /* An artifact name is data and may carry no break opportunity at all: measured at 375px, a name
     of 57 unbroken characters pushed this heading and the whole document to 1024px, where a name
     with hyphens in it broke and fitted. The heading breaks anywhere it must, and nowhere it must
     not (WCAG 2.2 AA 1.4.10). */
  overflow-wrap: var(--digest-wrap);
}

h2 {
  margin: 0 0 var(--space-8);
  font-size: var(--font-size-h2);
  line-height: var(--line-height-h2);
  letter-spacing: var(--tracking-h2);
  font-weight: var(--font-weight-semibold);
}

p {
  margin: 0 0 var(--space-4);
  max-width: var(--layout-measure);
}

ul {
  margin: 0;
  padding: 0;
  list-style: none;
}

a {
  color: var(--link-color);
  text-decoration-thickness: var(--link-thickness);
  text-underline-offset: var(--link-underline-offset);
  transition: text-decoration-thickness var(--motion-underline) var(--motion-ease);
}

a:hover {
  text-decoration-thickness: var(--link-thickness-hover);
}

:root {
  /* docs/DESIGN.md section 12: scrollbars are themed where the platform allows, and never hidden.
     The thumb is the corrected separator, so it clears the 3:1 non-text floor on the page ground. */
  scrollbar-color: var(--border-separator) var(--surface-page);
}

:focus-visible {
  outline: var(--focus-ring-width) var(--focus-ring-style) var(--focus-ring-color);
  outline-offset: var(--focus-ring-offset);
}

.mono {
  font-family: var(--font-data);
  font-variant-numeric: tabular-nums;
}

.wrap {
  max-width: var(--layout-container);
  margin: 0 auto;
  padding: 0 var(--layout-gutter);
}

/* The two roles that carry a value a reader transcribes: a table cell and an inline data span. Both
   break anywhere, so no path, digest or command can widen the page at any viewport (WCAG 2.2 AA
   1.4.10 Reflow). The class "value" is what dataValue() emits; the span used to be "mono" plus the
   container class "wrap", and the container rule above gives a max-width rather than a break rule,
   so the MCP launch line overflowed its 293px box at 375px. */
.path,
.value {
  overflow-wrap: var(--digest-wrap);
}

/* --- skip link ----------------------------------------------------------- */

.skip {
  position: absolute;
  top: var(--space-2);
  left: var(--space-4);
  display: inline-block;
  padding: var(--skip-link-padding);
  border-radius: var(--skip-link-radius);
  background: var(--skip-link-bg);
  color: var(--skip-link-fg);
  font-weight: var(--font-weight-semibold);
  text-decoration: none;
  transform: translateY(-300%);
}

.skip:focus {
  transform: none;
}

/* --- nav ----------------------------------------------------------------- */

.nav {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--nav-gap);
  min-height: var(--nav-height);
  max-width: var(--layout-container);
  margin: 0 auto;
  padding: 0 var(--layout-gutter);
}

.nav a {
  color: var(--nav-link-color);
}

.nav .wordmark {
  color: var(--text-primary);
  font-weight: var(--font-weight-semibold);
}

/* --- grid and rhythm ------------------------------------------------------ */

.grid {
  display: grid;
  grid-template-columns: repeat(var(--layout-grid-columns), minmax(0, 1fr));
  gap: var(--layout-gutter);
}

main {
  display: block;
  padding-bottom: var(--space-16);
}

.section {
  margin-top: var(--space-12);
}

.head {
  padding-top: var(--space-8);
}

.caption {
  margin: var(--space-2) 0 0;
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.crumb {
  margin: 0 0 var(--space-4);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.meta {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-6);
  margin: var(--space-2) 0 0;
  max-width: none;
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.note {
  margin: 0 0 var(--space-4);
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.next {
  display: grid;
  gap: var(--space-4);
}

.next li {
  display: grid;
  gap: var(--space-1);
}

.next__line {
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

@media (min-width: 768px) {
  :root {
    --layout-gutter: var(--space-8);
    --layout-grid-columns: var(--layout-grid-columns-md);
  }

  .section {
    margin-top: var(--space-16);
  }

  .head {
    padding-top: var(--space-12);
  }
}

@media (min-width: 1024px) {
  :root {
    --layout-grid-columns: var(--layout-grid-columns-lg);
  }

  .section {
    margin-top: var(--space-24);
  }
}

/* --- hero ---------------------------------------------------------------- */

.hero {
  padding-top: var(--hero-padding-top);
}

.hero__copy {
  grid-column: 1 / -1;
}

@media (min-width: 1024px) {
  .hero__copy {
    grid-column: 1 / span var(--layout-hero-span);
  }
}

@media (min-width: 768px) {
  .hero h1 {
    font-size: var(--font-size-h1-md);
    line-height: var(--line-height-h1-md);
  }
}

@media (min-width: 1024px) {
  .hero h1 {
    font-size: var(--font-size-h1-lg);
    line-height: var(--line-height-h1-lg);
  }
}

.hero__sub {
  margin-top: var(--space-4);
  font-size: var(--hero-subtext-size);
  line-height: var(--line-height-lead);
  color: var(--hero-subtext-color);
}

.hero__state {
  margin-top: var(--space-4);
  font-size: var(--hero-state-size);
  line-height: var(--line-height-caption);
  color: var(--hero-state-color);
}

.hero__action {
  margin-top: var(--space-6);
}

/* --- the primary call to action ------------------------------------------ */

.cta {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: var(--cta-height);
  padding: 0 var(--cta-padding-x);
  border: var(--cta-border-width) solid var(--cta-border);
  border-radius: var(--cta-radius);
  background: var(--cta-bg);
  color: var(--cta-fg);
  font-family: var(--font-prose);
  font-size: var(--cta-font-size);
  font-weight: var(--cta-font-weight);
  text-decoration: none;
  cursor: pointer;
  transition: background-color var(--motion-fill) var(--motion-ease);
}

.cta:hover,
.cta:active {
  background: var(--cta-bg-hover);
  color: var(--cta-fg-hover);
}

/* --- tables -------------------------------------------------------------- */

.scroll {
  max-width: 100%;
  overflow-x: auto;
  border: var(--table-border-width) solid var(--table-scroll-border);
  border-radius: var(--table-scroll-radius);
}

/* A data table is the case WCAG 2.2 AA 1.4.10 exempts from reflow: below this floor the scroll
   region carries the overflow, which is what docs/DESIGN.md section 8.2 promises. */
.scroll table {
  min-width: var(--table-min-width);
}

table {
  border-collapse: collapse;
  width: 100%;
}

caption {
  padding: var(--table-cell-padding-y) var(--table-cell-padding-x);
  color: var(--table-header-color);
  font-size: var(--table-cell-font-size);
  line-height: var(--line-height-caption);
  text-align: left;
}

th {
  padding: var(--table-cell-padding-y) var(--table-cell-padding-x);
  border-bottom: var(--table-border-width) solid var(--table-border);
  color: var(--table-header-color);
  font-size: var(--table-cell-font-size);
  line-height: var(--line-height-caption);
  font-weight: var(--font-weight-regular);
  text-align: left;
  white-space: nowrap;
}

td {
  padding: var(--table-cell-padding-y) var(--table-cell-padding-x);
  border-bottom: var(--table-border-width) solid var(--table-border);
  font-size: var(--table-cell-font-size);
  line-height: var(--line-height-caption);
  font-variant-numeric: tabular-nums;
  vertical-align: top;
}

/* The artifact name is prose at step 0, and the state word is a step 0 word: the two roles
   docs/DESIGN.md section 5.2 names for 16px. Every other cell is data at step -1. */
td.cell-name {
  overflow-wrap: var(--digest-wrap);
  color: var(--text-primary);
  font-size: var(--font-size-body);
  line-height: var(--line-height-body);
}

td.cell-state {
  font-size: var(--font-size-body);
  line-height: var(--line-height-body);
  white-space: nowrap;
}

.cell-note {
  display: block;
}

/* D-59: the sentence a row cannot carry in a nowrap cell wraps under its state word instead. */
td.cell-state .cell-note {
  display: block;
  white-space: normal;
  color: var(--text-muted);
}

tbody tr:last-child td {
  border-bottom: 0;
}

/* --- the status mark, and the words that repeat it ------------------------ */

.mark {
  display: inline-block;
  width: var(--mark-size);
  height: var(--mark-size);
  margin-right: var(--mark-gap);
  border-radius: var(--mark-radius);
  vertical-align: middle;
}

.mark--settled {
  background: var(--mark-healthy);
}

.mark--drift {
  background: var(--mark-drift);
}

.mark--unreadable {
  background: var(--mark-unreadable);
}

.mark--unreached {
  border: var(--mark-unreached-width) solid var(--mark-unreached);
}

.state--settled {
  color: var(--text-primary);
}

.state--drift {
  color: var(--status-drift);
  font-weight: var(--font-weight-semibold);
}

.state--unreadable {
  color: var(--status-drift);
  font-weight: var(--font-weight-semibold);
}

.badge__foreign {
  color: var(--text-secondary);
}

/* --- the trust axis component -------------------------------------------- */

.axes {
  display: grid;
  gap: var(--axis-gap);
  margin: 0;
}

@media (min-width: 768px) {
  .axes {
    grid-template-columns: repeat(2, 1fr);
  }
}

.axes--definitions .axis {
  border-color: var(--axis-border-unreached);
}

.axis {
  display: grid;
  gap: var(--space-1);
  background: var(--axis-bg);
  border: var(--axis-border-width) solid var(--axis-border-unreached);
  border-radius: var(--axis-radius);
  padding: var(--axis-padding-y) var(--axis-padding-x);
  transition: border-color var(--motion-state) var(--motion-ease);
}

.axis--reached {
  border-color: var(--axis-border-reached);
}

.axis--failed {
  border-color: var(--axis-border-failed);
}

.axis__name {
  display: flex;
  align-items: baseline;
  font-size: var(--axis-name-size);
  line-height: var(--line-height-caption);
  color: var(--axis-name-color);
}

.axis__body {
  display: grid;
  gap: var(--space-1);
  margin: 0;
}

.axis__state {
  font-size: var(--axis-state-size);
  line-height: var(--line-height-body);
  font-weight: var(--axis-state-weight);
  color: var(--axis-state-color);
}

.axis--failed .axis__state {
  color: var(--axis-state-color-failed);
}

.axis__evidence {
  color: var(--axis-evidence-color);
  font-size: var(--axis-evidence-size);
  line-height: var(--line-height-caption);
  overflow-wrap: var(--digest-wrap);
}

/* --- definition lists ----------------------------------------------------- */

.kv {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: var(--space-2) var(--space-6);
  margin: 0;
  align-items: baseline;
}

.kv dt {
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.kv dd {
  margin: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
  overflow-wrap: var(--digest-wrap);
}

/* --- the command block ---------------------------------------------------- */

.handoff {
  background: var(--handoff-bg);
  border: var(--handoff-border-width) solid var(--handoff-border);
  border-radius: var(--handoff-radius);
  padding: var(--handoff-padding-y) var(--handoff-padding-x);
}

/* The command stays complete: nothing here truncates or clips it, and a reader can select all of it
   with one click. white-space: pre-wrap is what lets the line break where it must, because the
   user-agent default for a pre element is white-space: pre, which forbids the wrap that overflow-wrap
   asks for: at 375px the command measured 800px wide inside a 293px box (WCAG 2.2 AA 1.4.10). */
.command {
  margin: 0 0 var(--space-4);
  font-family: var(--font-data);
  font-size: var(--handoff-font-size);
  line-height: var(--line-height-body);
  color: var(--handoff-fg);
  white-space: pre-wrap;
  overflow-wrap: var(--digest-wrap);
  -webkit-user-select: var(--handoff-select);
  user-select: var(--handoff-select);
}

.handoff__mcp,
.handoff__note {
  margin: var(--space-3) 0 0;
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
  color: var(--text-secondary);
}

.handoff p {
  margin: var(--space-3) 0 0;
}

.handoff__mcp {
  color: var(--text-primary);
}

.handoff__label {
  margin-right: var(--mark-gap);
  color: var(--text-muted);
  font-size: var(--font-size-caption);
}

/* --- notices -------------------------------------------------------------- */

.notice {
  border: var(--notice-border-width) solid var(--notice-border-drift);
  border-radius: var(--notice-radius);
  padding: var(--notice-padding);
  margin-bottom: var(--space-6);
}

.notice--missing {
  border-color: var(--notice-border-missing);
}

.notice__line {
  margin: 0;
  color: var(--text-primary);
  /* A notice names a path, which has no break point of its own on a narrow screen. */
  overflow-wrap: var(--digest-wrap);
}

.notice__state {
  color: var(--notice-state-color);
  font-weight: var(--font-weight-semibold);
}

.notice__next {
  margin: var(--space-2) 0 0;
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

/* --- catalog: the filter form and the result rows ------------------------- */

.filters {
  margin-bottom: var(--space-6);
  border: 0;
  border-radius: var(--card-radius);
  padding: var(--card-padding);
}

/* The grid sits on the wrapper, not on the details element: a browser builds the content of a
   details element inside its own box (::details-content), so the controls would be one grid item. */
.filters__fields {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: var(--space-4);
}

@media (min-width: 480px) {
  .filters__fields {
    grid-template-columns: 1fr 1fr;
  }
}

@media (min-width: 768px) {
  .filters__fields {
    grid-template-columns: repeat(4, 1fr);
  }
}

.field {
  display: grid;
  gap: var(--input-label-gap);
  /* A grid item's floor is its min-content width, and a select's is the widest option it holds: at
     480-520px the two columns could not shrink and pushed the page into a horizontal scroll. */
  min-width: 0;
}

.field label {
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

input[type="text"],
select {
  min-height: var(--input-height);
  border: var(--input-border-width) solid var(--input-border);
  border-radius: var(--input-radius);
  background: var(--input-bg);
  color: var(--input-fg);
  font-family: var(--font-prose);
  font-size: var(--input-font-size);
  padding: 0 var(--input-padding-x);
  caret-color: var(--caret-color);
  accent-color: var(--accent);
}

.field--actions {
  /* Two max-content columns never shrink, and below ~1120px the last cell is narrower than the
     button plus the link: they wrap here instead of pushing the page into a horizontal scroll. */
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-4);
}

.rows {
  display: grid;
  gap: var(--space-4);
}

.row {
  background: var(--row-bg);
  border: var(--row-border-width) solid var(--row-border);
  border-radius: var(--row-radius);
  padding: var(--row-padding);
  min-height: var(--row-height);
}

.row__line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2) var(--space-4);
  margin: 0;
  max-width: none;
}

.row__line a {
  font-size: var(--font-size-lead);
  line-height: var(--line-height-lead);
  /* The same data-driven name as the artifact heading, and the same reason (WCAG 2.2 AA 1.4.10). */
  overflow-wrap: var(--digest-wrap);
}

.row__meta {
  color: var(--text-muted);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.row__axes {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-6);
  margin: var(--space-2) 0 0;
  max-width: none;
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}

.row__state {
  color: var(--text-secondary);
}

/* --- empty states --------------------------------------------------------- */

.empty {
  margin: 0 0 var(--space-4);
  color: var(--empty-color);
  font-size: var(--empty-font-size);
  line-height: var(--line-height-lead);
}

.empty__support {
  margin: 0 0 var(--space-4);
  color: var(--empty-support-color);
  font-size: var(--empty-support-font-size);
  line-height: var(--line-height-caption);
  overflow-wrap: var(--digest-wrap);
}

/* --- footer --------------------------------------------------------------- */

.foot {
  border-top: var(--table-border-width) solid var(--table-border);
}

.foot__inner {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--footer-gap);
  max-width: var(--layout-container);
  margin: 0 auto;
  padding: var(--space-6) var(--layout-gutter);
  color: var(--footer-color);
  font-size: var(--font-size-caption);
  line-height: var(--line-height-caption);
}
`;

/** The complete stylesheet of one page: the token layer verbatim, then the component rules. */
export function stylesheet(): string {
  return `<style>
/* installagents public catalog. The block that follows is packages/web/src/tokens.css, inlined
   byte for byte at render time: one authored token file, read from disk so the page cannot drift
   from it, and no stylesheet request, so the export is self contained and offline
   (docs/DESIGN.md sections 3.1 and 3.2, spec Q17). The block after it is this surface's component
   rules, which reference those tokens and no raw value (section 16.8). */
${tokens()}
${COMPONENT_CSS}
</style>`;
}
