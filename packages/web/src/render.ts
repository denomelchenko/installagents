/**
 * The six public catalog pages, and the served-only documents, rendered from the lock and the
 * matrix. Normative design: docs/DESIGN.md. Normative copy: docs/public-site/copy-deck.md, cited by
 * row id in the comments below. The components themselves live in ./components.js; this module only
 * composes them.
 */
import { failingState, type MatrixRow } from "../../core/src/matrix.js";
import type { LockEntry } from "../../core/src/lock.js";
import type { JournalEvent } from "../../core/src/journal.js";
import {
  AXES,
  absoluteLink,
  COMMANDS,
  KINDS,
  catalogRow,
  commandBlock,
  dataValue,
  definitions,
  displayPath,
  emptyState,
  esc,
  href,
  installCommand,
  isPathReference,
  kindGroup,
  kindWord,
  layout,
  matrixTable,
  notice,
  pageHeader,
  printableReference,
  repairTable,
  sanitizeExportText,
  section,
  stateCell,
  table,
  trustAxes,
  type ExportTextContext,
  type Mode,
  type Trust,
} from "./components.js";

/** The applied filters of a catalog request, echoed above the rows (copy-deck CA-24, CA-25). */
export interface CatalogFilters {
  applied?: ReadonlyArray<{ label: string; value: string }>;
  values?: Record<string, string>;
  harnesses?: readonly string[];
  nextHref?: string;
}

const MODE = (mode: Mode | undefined): Mode => mode ?? "served";

/**
 * One sentence per document, taken verbatim from the copy deck: a description is a lookup, not new
 * prose (audit finding 17). The row id is the contract. The artifact card reuses OV-02 because the
 * deck carries no per-artifact sentence, and the failure documents use section 10's rows.
 */
const DESCRIPTION = {
  overview: "Every artifact shows four trust axes, each with the raw evidence behind it.", // OV-02
  installed: "What is installed on this machine, where it landed, and what drifted.", // OV-13
  catalog: "Everything the hub knows, with the four trust axes on every row.", // OV-12
  artifact: "Every artifact shows four trust axes, each with the raw evidence behind it.", // OV-02
  doctor: "Rows that need repair on this machine.", // ER-12
  notFound: "This address does not match a page here.", // ER-06
  error: "The hub could not read its state. Nothing was installed, changed or removed by this render.", // ER-01, ER-02
} as const;

/**
 * One count with its own two words, because English does not pluralise every noun by adding an `s`:
 * `harness` is `harnesses`, and the rule that appended an `s` printed `1 harnesses` and `5 harnesss`
 * in the hero of the first page a reader sees. The words come from docs/DESIGN.md sections 8.1 and
 * 8.6 and copy-deck rows OV-03 and OV-04, which fix the plural template as `{n} harnesses`; the
 * singular is the same sentence at a count of one, never a second template.
 */
function counted(n: number, singular: string, plural: string): string {
  return `${n} ${n === 1 ? singular : plural}`;
}

/** The caption of the matrix: the same table means two things, and a reader must be told which. */
function matrixCaption(mode: Mode): string {
  return mode === "served"
    ? "Read from this machine's harness roots."
    : "A snapshot taken by the machine that exported this site.";
}

/**
 * The overview: the page that answers "what is this and where do I start" in one viewport.
 * Four text elements in the hero and no more (DESIGN section 8.1): the h1 is the promise, and the
 * state line replaces the three big numbers the old page carried (copy-deck OV-01 to OV-05).
 */
export function overviewPage(rows: MatrixRow[], mode: Mode = "served", includeJournal = false): string {
  const artifacts = new Set(rows.map((r) => r.name)).size;
  const harnesses = new Set(rows.map((r) => r.harness)).size;
  // D-39: the third number is rows, not artifacts — copy-deck OV-11 fixes that noun — and it must
  // count what the doctor page lists, or the first number a reader sees points at a page that
  // disagrees with it.
  const drifted = rows.filter((r) => failingState(r.state)).length;
  const stateLine = `${counted(artifacts, "artifact", "artifacts")}, ${counted(harnesses, "harness", "harnesses")}, ${drifted} drifted`;

  const explainer = [
    { name: "Format", text: "Is this a valid artifact of its kind? Evidence: whether manifest.json or SKILL.md frontmatter parsed." },
    { name: "Provenance", text: "Where did these bytes come from, and under which licence? Evidence: the source path and the declared licence." },
    { name: "Scanned", text: "Did exactly these bytes go through an external scanner, and when? The hub runs no scanner: every artifact reads not scanned." },
    { name: "Signed", text: "Did the source attest this revision? The hub reads no attestation yet: every artifact reads no attestation." },
  ]
    .map(
      (axis) => `<div class="axis">
<dt class="axis__name">${esc(axis.name)}</dt>
<dd class="axis__body">
<span class="axis__evidence">${esc(axis.text)}</span>
</dd>
</div>`,
    )
    .join("\n");

  const next = [
    { path: "catalog.html", label: "Catalog", line: "Everything the hub knows, with the four trust axes on every row." },
    { path: "installed.html", label: "Installed matrix", line: "What is installed on this machine, where it landed, and what drifted." },
    { path: "llms.txt", label: "llms.txt", line: "The same pages as plain text, for a crawler or an agent." },
  ]
    .map((item) => `<li><a href="${esc(href("root", item.path))}">${esc(item.label)}</a> <span class="next__line">${esc(item.line)}</span></li>`)
    .join("\n");

  const body = `<div class="hero grid wrap">
<div class="hero__copy">
<h1>Agent skills and MCP servers, with evidence attached</h1>
<p class="hero__sub">Every artifact shows four trust axes, each with the raw evidence behind it.</p>
<p class="hero__state mono">${esc(stateLine)}</p>
<p class="hero__action"><a class="cta" href="${esc(href("root", "catalog.html"))}">Catalog</a></p>
</div>
</div>
${section("The four axes", `<dl class="axes axes--definitions">\n${explainer}\n</dl>`)}
${section("Where to go next", `<ul class="next">\n${next}\n</ul>`)}`;

  return layout({
    title: "Agent skills and MCP servers - installagents",
    description: DESCRIPTION.overview,
    // The export writes index.html; the console answers / (DESIGN section 8.1).
    canonical: href("root", mode === "exported" ? "index.html" : ""),
    mode,
    depth: "root",
    includeJournal,
    body,
  });
}

export interface InstalledOptions {
  mode?: Mode;
  home?: string;
  projectRoot?: string;
  includeJournal?: boolean;
}

/**
 * The installed matrix: what is on this machine, where it landed, what drifted. Origin is its own
 * column, the caption names the mode, and an exported page renders home-relative paths, because
 * publishing a publisher's home directory is an information disclosure (DESIGN section 8.2).
 */
export function installedPage(rows: MatrixRow[], opts: InstalledOptions = {}): string {
  const mode = MODE(opts.mode);
  const caption = matrixCaption(mode);
  const content = rows.length
    ? matrixTable(rows, { caption, mode, home: opts.home, projectRoot: opts.projectRoot })
    : mode === "served"
      ? emptyState({
          sentence: "No artifacts are installed in any harness root on this machine.",
          support: "To install one, run this:",
          command: installCommand(COMMANDS.exampleTargets),
        })
      : emptyState({ sentence: "No artifacts are installed in any harness root on this machine." });

  const head = rows.length ? pageHeader("Installed") : pageHeader("Installed", caption);
  return layout({
    title: "Installed - installagents",
    description: DESCRIPTION.installed,
    canonical: href("root", "installed.html"),
    mode,
    depth: "root",
    includeJournal: opts.includeJournal,
    body: `${head}\n<div class="wrap">\n${content}\n</div>`,
  });
}

/** The kind select offers the manifest ids, and the words the rows use come from the same table. */
const KINDS_FOR_FORM: ReadonlyArray<{ value: string; label: string }> = KINDS.map((kind) => ({ value: kind.id, label: kind.word }));

function options(values: ReadonlyArray<{ value: string; label: string }>, selected?: string): string {
  const any = `<option value="">Any</option>`;
  return [any, ...values.map((v) => `<option value="${esc(v.value)}"${v.value === selected ? ` selected` : ""}>${esc(v.label)}</option>`)].join("");
}

function select(name: string, label: string, values: ReadonlyArray<{ value: string; label: string }>, selected?: string): string {
  return `<div class="field">
<label for="f-${esc(name)}">${esc(label)}</label>
<select id="f-${esc(name)}" name="${esc(name)}">${options(values, selected)}</select>
</div>`;
}

/**
 * The filter form, in served mode only: a plain GET submit of the same page, so it works with no
 * script at all. A static page cannot process a query string, so the exported mode renders no form:
 * a control that cannot act is a lie (DESIGN section 8.3, copy-deck CA-02 to CA-12).
 */
function filterForm(filters: CatalogFilters, axisOptions: ReadonlyArray<{ name: string; states: ReadonlyArray<string> }>): string {
  const values = filters.values ?? {};
  const fields = [
    `<div class="field">
<label for="f-name">Search by name</label>
<input id="f-name" name="name" type="text" value="${esc(values.name ?? "")}">
</div>`,
    select("kind", "Kind", KINDS_FOR_FORM, values.kind),
    select("harness", "Harness", (filters.harnesses ?? []).map((id) => ({ value: id, label: id })), values.harness),
    ...axisOptions.map((axis) =>
      select(axis.name, axis.name.charAt(0).toUpperCase() + axis.name.slice(1), axis.states.map((state) => ({ value: state, label: state })), values[axis.name]),
    ),
    `<div class="field field--actions">
<button class="cta" type="submit">Show results</button>
<a href="${esc(href("root", "catalog.html"))}">Clear filters</a>
</div>`,
  ].join("\n");
  // The details element is the whole collapse: no script, closed unless a filter is applied, so a
  // narrow screen shows the first result before the filters. The width rules live in the stylesheet.
  return `<form method="get" action="${esc(href("root", "catalog.html"))}" aria-label="Filter the catalog">
<details class="filters"${filters.applied?.length ? " open" : ""}>
<summary>Filters</summary>
<div class="filters__fields">
${fields}
</div>
</details>
</form>`;
}

export interface CatalogOptions {
  mode?: Mode;
  home?: string;
  projectRoot?: string;
  includeJournal?: boolean;
  /** How many artifacts matched before paging. Defaults to the list's own length. */
  total?: number;
  /** The axes of one row, from the same trust data the artifact page renders. */
  trustFor?: (entry: LockEntry) => Trust;
  filters?: CatalogFilters;
}

/**
 * The catalog: everything the hub knows. Both modes name the mode in a caption under the h1, because
 * a live lock and a frozen snapshot are different things. In served mode it filters with a form
 * submit, in exported mode it renders the complete list grouped by kind and says where the filters
 * live (DESIGN 8.3).
 */
export function catalogPage(entries: LockEntry[], opts: CatalogOptions = {}): string {
  const mode = MODE(opts.mode);
  const trustFor = opts.trustFor ?? ((): Trust => ({}));
  const filters = opts.filters ?? {};
  const sorted = [...entries].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
  const total = opts.total ?? sorted.length;

  const caption =
    mode === "served"
      ? "Read from this machine's install lock."
      : "A snapshot taken by the machine that exported this site.";
  const head = `<div class="wrap head">
<h1>Catalog</h1>
<p class="caption">${esc(caption)}</p>
${mode === "served" ? filterForm(filters, AXIS_OPTIONS) : `<p class="caption">Search and filters are available in the local console.</p>`}
</div>`;

  if (!sorted.length) {
    // A filter that matched nothing is a different page from a catalog that holds nothing: the
    // second offers an install command, the first must not — and it needs a way back.
    // "Nothing to show" is not the same as "nothing exists": a page offset past the end of a non-empty
    // match set lands here with `total > 0` and no filter, and gets its own sentence.
    const firstPage = mode === "served" ? "/catalog.html" : href("root", "catalog.html");
    const empty = total === 0 && (filters.applied?.length ?? 0) > 0
      ? emptyState({
          sentence: "No artifacts match these filters.",
          support: "Clear a filter or widen the search.",
          link: { href: firstPage, label: "Show every artifact" },
        })
      : total > 0
        ? emptyState({ sentence: "This page holds no artifacts.", link: { href: firstPage, label: filters.applied?.length ? "Show every artifact" : "Show the first page" } })
      : mode === "served"
        ? emptyState({ sentence: "This catalog holds no artifacts yet.", support: "To add one, run this:", command: installCommand(COMMANDS.exampleTargets) })
        : emptyState({
            sentence: "This catalog holds no artifacts yet.",
            support: "The export carries only what the exporting machine has installed.",
          });
    return layout({
      title: "Catalog - installagents",
      description: DESCRIPTION.catalog,
      canonical: href("root", "catalog.html"),
      mode,
      depth: "root",
      includeJournal: opts.includeJournal,
      body: `${head}\n<div class="wrap">\n${empty}\n</div>`,
    });
  }

  // CA-22: the number is the matches, not the page. `total` is the pre-paging count.
  const count = total === 1 ? "1 artifact matches." : `${total} artifacts match.`;
  const echo = filters.applied?.length ? ` Filters: ${filters.applied.map((f) => `${f.label}: ${f.value}`).join(", ")}.` : "";
  const countLine = `<p class="note">${esc(count)}${esc(echo)}</p>`;

  // D-41: the export lists every entry the count line counts. An unknown kind used to fall through
  // every group, so the page said "1 artifact matches" above nothing.
  const textCtx = { home: opts.home, projectRoot: opts.projectRoot };
  const view = (e: LockEntry): LockEntry => mode === "exported" ? { ...e, kind: sanitizeExportText(e.kind, textCtx) as LockEntry["kind"], license: e.license === undefined ? undefined : sanitizeExportText(e.license, textCtx) } : e;
  const grouped = new Map<string, LockEntry[]>();
  for (const item of sorted.map(view)) grouped.set(item.kind, [...(grouped.get(item.kind) ?? []), item]);
  const kindOrder = [...KINDS.map((k) => k.id), ...[...grouped.keys()].filter((kind) => !KINDS.some((k) => k.id === kind))];
  const listing =
    mode === "served"
      ? `<ul class="rows">\n${sorted.map((entry) => catalogRow(entry, trustFor(entry), "root")).join("\n")}\n</ul>`
      : kindOrder
          .map((kind) => [kind, grouped.get(kind) ?? []] as const)
          .filter(([, list]) => list.length > 0)
          .map(([kind, list]) => section(kindGroup(kind), `<ul class="rows">\n${list.map((entry) => catalogRow(view(entry), trustFor(entry), "root")).join("\n")}\n</ul>`))
          .join("\n");
  const next = filters.nextHref ? `\n<p class="note"><a href="${esc(filters.nextHref)}">Next 50</a></p>` : "";

  return layout({
    title: "Catalog - installagents",
    description: DESCRIPTION.catalog,
    canonical: href("root", "catalog.html"),
    mode,
    depth: "root",
    includeJournal: opts.includeJournal,
    body: `${head}\n<div class="wrap">\n${countLine}\n${listing}${next}\n</div>`,
  });
}

/**
 * The closed state vocabulary of the four axes, for the filter form. It is derived from AXES, so a
 * twelfth phrase cannot be introduced here, and the form and the pages cannot disagree
 * (docs/DESIGN.md section 9.3).
 */
export const AXIS_OPTIONS: ReadonlyArray<{ name: string; states: ReadonlyArray<string> }> = AXES.map((spec) => ({
  name: spec.key,
  states: [spec.reached, spec.unreached, ...(spec.failed ? [spec.failed] : [])],
}));

export interface ArtifactOptions {
  mode?: Mode;
  home?: string;
  projectRoot?: string;
  /** The artifact's own rows from the matrix, rendered as Local state in served mode only. */
  rows?: readonly MatrixRow[];
  /** The journal events; History shows the ones recorded for this artifact. */
  events?: readonly JournalEvent[];
  /** The scope the entry was installed under; a project entry's install command carries --project (D-355). */
  installScope?: "user" | "project";
  /** The journal could not be read: History says so instead of "nothing recorded" (D-370). */
  journalUnreadable?: boolean;
  /** An artifact the hub does not manage renders no handoff block at all (DESIGN section 8.4). */
  foreign?: boolean;
  /** D10: exported pages omit History unless the journal was included in the export. */
  includeJournal?: boolean;
}

/**
 * The artifact card: the page a reader lands on with one artifact in mind. The handoff block is the
 * one authored moment, and it prints a command only when the tree implements one for this source
 * (the command truth rule, DESIGN section 8.4).
 */
export function artifactPage(
  entry: LockEntry,
  trust: Record<string, { ok: boolean; evidence: string; failed?: boolean }>,
  opts: ArtifactOptions = {},
): string {
  const mode = MODE(opts.mode);
  const rows = opts.rows ?? [];
  const exported = mode === "exported";
  const textCtx = { home: opts.home, projectRoot: opts.projectRoot };
  const text = (value: string): string => (exported ? sanitizeExportText(value, textCtx) : value);
  const drift = rows.find((r) => r.state === "drift");
  const missing = rows.find((r) => r.state === "missing");
  const blocks: string[] = [];

  blocks.push(`<div class="wrap head">
<p class="crumb"><a href="${esc(href("child", "catalog.html"))}">Catalog</a></p>
<h1>${esc(entry.name)}</h1>
<p class="meta"><span>Kind ${esc(text(kindWord(entry.kind)))}</span><span>Licence ${dataValue(text(entry.license ?? "not declared"))}</span></p>
</div>`);

  if (mode === "served" && drift) blocks.push(`<div class="wrap">\n${notice("drift", "These bytes no longer match the recorded digest.", "child")}\n</div>`);
  if (mode === "served" && !drift && missing) blocks.push(`<div class="wrap">\n${notice("missing", "The recorded file is no longer in the target.", "child")}\n</div>`);

  if (opts.foreign) {
    blocks.push(`<div class="wrap">\n<p>This artifact was installed outside this hub, so the hub does not manage it.</p>\n</div>`);
  } else if (isPathReference(entry.source, entry.ref)) {
    blocks.push(
      `<div class="wrap">\n${commandBlock({
        command: installCommand(entry.targets, opts.installScope),
        instruction: "Run this in a terminal, or hand it to your agent.",
      })}\n</div>`,
    );
  } else {
    blocks.push(`<div class="wrap">\n${commandBlock({})}\n</div>`);
  }

  const viewTrust: typeof trust = {};
  for (const [key, axis] of Object.entries(trust)) viewTrust[key] = exported ? { ...axis, evidence: text(axis.evidence) } : axis;
  blocks.push(section("Trust, as four axes", trustAxes(viewTrust)));
  const reference = printableReference(entry.source, entry.ref);
  const referenceText = reference ? displayPath(reference, mode, opts.home, opts.projectRoot) : reference;
  blocks.push(
    section(
      "Where it came from",
      definitions([
        { label: "Source kind", value: text(entry.source) },
        ...(referenceText ? [{ label: "Reference", value: referenceText }] : []),
        ...(entry.commit ? [{ label: "Revision", value: text(entry.commit) }] : []),
        { label: "Licence", value: text(entry.license ?? "not declared") },
        { label: "sha256", value: entry.digest },
      ]),
    ),
  );

  if (mode === "served" && rows.length) {
    const body = rows
      .map(
        (r) => `<tr>
<td>${esc(r.harness)}</td>
<td>${stateCell(r.state)}</td>
<td class="path">${dataValue(r.path)}</td>
</tr>`,
      )
      .join("\n");
    blocks.push(
      `<section class="section wrap">
<h2 id="local-state">Local state</h2>
${table({ labelledBy: "local-state", head: ["Harness", "State", "Path"], rows: body })}
<p class="note"><a href="${esc(href("child", "installed.html"))}">Installed matrix</a></p>
</section>`,
    );
  }

  if (mode === "served" || opts.includeJournal === true) {
    const history = [...(opts.events ?? [])]
      .filter((event) => event.name === entry.name)
      .sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1));
    const shown = history.slice(0, 100);
    const historyBody = shown.length
      ? table({
        regionLabel: "History",
        head: ["At", "Verb", "Targets", "Surface", "Result"],
        rows: shown
          .map(
            (event) => `<tr>
<td>${dataValue(text(event.at))}</td>
<td>${esc(text(event.verb))}</td>
<td>${event.targets.length === 0 ? `<span>none</span>` : dataValue(text(event.targets.join(", ")))}</td>
<td>${esc(text(event.by))}</td>
<td>${esc(text(event.result))}</td>
</tr>`,
          )
          .join("\n"),
      })
      : opts.journalUnreadable
        ? `<p>The journal cannot be read, so this artifact's history is not shown.</p>`
        : `<p>Nothing has been recorded for this artifact yet.</p>`;
    const more = history.length > shown.length ? `\n<p class="note">Showing the newest ${shown.length} of ${history.length} events.</p>` : "";
    blocks.push(section("History", historyBody + more));
  }

  return layout({
    title: `${entry.name} - installagents`,
    description: DESCRIPTION.artifact,
    // The card sits under a/, so its own address is the file in that directory, not `../`.
    canonical: href("root", `${encodeURIComponent(entry.name)}.html`),
    mode,
    depth: "child",
    alternate: `${encodeURIComponent(entry.name)}.json`,
    includeJournal: exported && opts.includeJournal === true,
    body: blocks.join("\n"),
  });
}

export interface DoctorOptions {
  mode?: Mode;
  skipped?: string;
  notes?: string[];
}

/**
 * The doctor page, served only: the one page whose subject is a fault, and deliberately the calmest
 * page in the set. A healthy row is not rendered, not counted and not named (DESIGN section 8.5).
 * Unverified project lock entries are named above the table and never filter its rows (ER-22).
 */
export function doctorPage(rows: MatrixRow[], opts: DoctorOptions = {}): string {
  const mode = MODE(opts.mode);
  const bad = rows.filter((r) => failingState(r.state) && !(opts.skipped && r.scope === "project"));
  const caption = "Rows that need repair on this machine.";
  const notes = opts.notes ?? [];
  const notesBlock = notes.length
    ? `${emptyState({ sentence: "Not verified", command: `${COMMANDS.launcher} verify` })}\n${notes.map((line) => `<p class="empty__support">${esc(line)}</p>`).join("\n")}`
    : null;
  const skipped = opts.skipped
    ? emptyState({
        sentence: "Project state not checked",
        support: `${opts.skipped} is missing or untrusted, so this page says nothing about the project.`,
        command: `${COMMANDS.launcher} verify`,
      })
    : null;
  const empty = emptyState({
    sentence: "No row is failing",
    support: "This page lists failing rows only; doctor checks the rest.",
    command: COMMANDS.doctor,
    link: { href: href("root", "installed.html"), label: "Installed matrix" },
  });
  const content = [
    skipped,
    notesBlock,
    bad.length ? repairTable(bad, { caption }) : empty,
  ]
    .filter((part): part is string => part !== null)
    .join("\n");
  const head = bad.length ? pageHeader("Doctor") : pageHeader("Doctor", caption);
  return layout({
    title: "Doctor - installagents",
    description: DESCRIPTION.doctor,
    canonical: href("root", "doctor.html"),
    mode,
    depth: "root",
    body: `${head}\n<div class="wrap">\n${content}\n</div>`,
  });
}

/**
 * The journal: what the hub committed, newest first (contract §5, DESIGN 8.7). It is the one page
 * whose subject is the trail rather than the state, so it states the window it read and never
 * implies more than the two generations hold. A verb with no artifact (`grant`, `revoke`) carries
 * the empty name that `§1` gives it, and the cell says `none` rather than reading as broken.
 *
 * One row per event, six fields, and no column for the root the line sits in: the contract fixes
 * the fields, and a line copied here stays the event the JSONL export carries.
 */
export function journalPage(
  events: readonly JournalEvent[],
  opts: { mode?: Mode; total?: number; home?: string; projectRoot?: string } = {},
): string {
  const mode = MODE(opts.mode);
  // The page sorts rather than trusting the caller: the export merges roots and files, so append order
  // is not time order, and the caption's "since" has to name the event that actually is oldest.
  const sorted = [...events].sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1));
  const ordered = sorted.slice(0, 100);
  const total = Math.max(opts.total ?? sorted.length, ordered.length);
  const oldest = ordered.at(-1)?.at;
  const caption = ordered.length
    ? total > ordered.length
      ? `Showing the newest ${ordered.length} of ${total} events, since ${oldest}.`
      : `The last ${counted(ordered.length, "event", "events")}, since ${oldest}.`
    : "";
  const textCtx = { home: opts.home, projectRoot: opts.projectRoot };
  const text = (value: string): string => (mode === "exported" ? sanitizeExportText(value, textCtx) : value);
  const rows = ordered
    .map(
      (event) => `<tr>
<td>${dataValue(text(event.at))}</td>
<td>${esc(text(event.verb))}</td>
<td>${event.name === "" ? `<span>none</span>` : dataValue(text(event.name))}</td>
<td>${event.targets.length === 0 ? `<span>none</span>` : dataValue(text(event.targets.join(", ")))}</td>
<td>${esc(text(event.by))}</td>
<td>${esc(text(event.result))}</td>
</tr>`,
    )
    .join("\n");
  const content = events.length
    ? table({ caption, regionLabel: "Journal events", head: ["At", "Verb", "Artifact", "Targets", "Surface", "Result"], rows })
    : emptyState({ sentence: "The journal holds no events." });
  return layout({
    title: "Journal - installagents",
    description: "Every write the hub committed, newest first.",
    canonical: href("root", "journal.html"),
    mode,
    depth: "root",
    includeJournal: true,
    body: `${pageHeader("Journal")}\n<div class="wrap">\n${content}\n</div>`,
  });
}

/**
 * llms.txt: the machine readable index, with the handle the copy deck fixes (copy-deck LLM-01 to
 * LLM-03). The deck's first line and summary are kept verbatim and the only addition is the link:
 */
export function llmsTxt(entries: LockEntry[], ctx: ExportTextContext = {}): string {
  const lines = ["# installagents", "", "Artifacts known to this hub:", ""];
  for (const e of entries) {
    const name = sanitizeExportText(e.name, ctx);
    const kind = sanitizeExportText(e.kind, ctx);
    lines.push(`- [${name}](./a/${encodeURIComponent(e.name)}.html) (${kind}) - ${e.digest.slice(0, 12)}...`);
  }
  return `${lines.join("\n")}\n`;
}

// shortcut: the sitemap protocol expects absolute <loc> values and robots.txt an absolute Sitemap
// URL, and the export carries no origin, so both carry site-relative paths; upgrade when the export
// learns its own origin.
/**
 * sitemap.xml: every exported page, one entry each. The paths are relative like every other link
 * this surface emits, because the export has no origin: it is a directory that is opened from disk
 * or hosted under a project path. A publisher that knows its own origin prefixes the locations.
 */
export function sitemapXml(pages: readonly string[]): string {
  const urls = pages.map((page) => `<url><loc>${esc(href("root", page))}</loc></url>`).join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}

/** robots.txt: everything here is public, and the sitemap is named where a crawler looks for it. */
export function robotsTxt(): string {
  return `User-agent: *\nAllow: /\n\nSitemap: ${href("root", "sitemap.xml")}\n`;
}

/**
 * catalog.json: the lock's entries as the array `hub_search` returns, so an agent can read the
 * catalog as data instead of scraping the page. There is no shared serialiser: `hub_search` builds
 * the shape inline (packages/mcp/src/tools.ts), so this is its second copy, and the two move
 * together.
 */
export function catalogJson(entries: LockEntry[]): string {
  return `${JSON.stringify(entries.map((e) => ({ name: e.name, kind: e.kind, digest: e.digest, installedFor: e.targets })), null, 2)}\n`;
}

/** The per-artifact JSON-LD document, served and written on export next to the card. */
export function jsonLd(entry: LockEntry): string {
  return JSON.stringify({ "@context": "https://schema.org", "@type": "SoftwareApplication", name: entry.name, applicationCategory: "DeveloperApplication", identifier: entry.digest });
}

/**
 * The 404 document: an unknown address is answered, not redirected (DESIGN section 10.3.4).
 *
 * It is delivered two ways, and they need opposite link forms. The console answers it for every
 * unmatched address (an unknown `/a/<name>.html`, any unmatched `/a/...`, and the switch's default),
 * addresses with no common depth, so the served copy carries absolute shell links (see `layout`'s
 * `absoluteLinks`); a relative shell was measured pointing at `/a/catalog.html` from `/a/x.html`.
 * The export writes it as one file at the site root, so the exported copy is relative like every
 * other exported page and still resolves under the project path a static host mounts it at.
 * `depth` stays "root" as the document's nominal position for readers of this code.
 */
export function notFoundPage(mode: Mode = "served", includeJournal = false): string {
  const served = mode === "served";
  const catalog = served ? absoluteLink("catalog.html") : href("root", "catalog.html");
  return layout({
    title: "No such page - installagents",
    description: DESCRIPTION.notFound,
    // The console answers the document itself at /404.html; the export writes that file.
    canonical: served ? absoluteLink("404.html") : href("root", "404.html"),
    mode,
    depth: "root",
    absoluteLinks: served,
    includeJournal,
    body: `${pageHeader("No such page")}\n<div class="wrap">\n<p>This address does not match a page here.</p>\n<p><a href="${esc(catalog)}">Catalog</a></p>\n</div>`,
  });
}

/**
 * The page-level failure document: what happened, verbatim and escaped, then the next command.
 * No stack trace is printed into the page: it leaks local paths and tells a reader nothing they can
 * act on (DESIGN section 10.3.2).
 *
 * Absolute shell links for the same reason as the 404: `site.ts` answers this document with status
 * 500 for whatever path was asked, so it too has no fixed depth, and it is never exported.
 */
export function stateErrorPage(message: string, mode: Mode = "served", includeJournal = false): string {
  return layout({
    title: "The hub could not read its state - installagents",
    description: DESCRIPTION.error,
    // A failure has no address of its own, so the console root is the only address it can name.
    canonical: mode === "served" ? absoluteLink("") : href("root", ""),
    mode,
    depth: "root",
    absoluteLinks: true,
    includeJournal,
    body: `${pageHeader("The hub could not read its state")}
<div class="wrap">
<p>${esc(message)}</p>
<p>Nothing was installed, changed or removed by this render.</p>
${definitions([{ label: "Next command", value: COMMANDS.doctor }])}
</div>`,
  });
}
