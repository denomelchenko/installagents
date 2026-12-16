import { createServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildMatrix, type MatrixRow } from "../../core/src/matrix.js";
import { mergeEntries, readLock, type LockEntry } from "../../core/src/lock.js";
import { readJsonFile, readState } from "../../core/src/state.js";
import { readMeta } from "../../core/src/store.js";
import { journalFiles, JournalError, readJournal, type JournalEvent } from "../../core/src/journal.js";
import { axesFor, type Metadata } from "../../core/src/manifest.js";
import type { Scope } from "../../core/src/adapter.js";
import { AXES, KINDS, axisState, axisWord, displayPath, printableReference, type Mode, type Trust } from "../../web/src/components.js";
import {
  artifactPage,
  catalogJson,
  catalogPage,
  doctorPage,
  installedPage,
  journalPage,
  jsonLd,
  llmsTxt,
  notFoundPage,
  overviewPage,
  robotsTxt,
  sitemapXml,
  stateErrorPage,
  type CatalogFilters,
} from "../../web/src/render.js";
import { adapters } from "../../adapters/src/registry.js";

export interface SiteDeps { home: string; projectRoot: string }

/**
 * Every page reads both roots — the lock and the dated state of each, and the matrix built from
 * both — because a project install is installed (finding 6); a scope argument narrows the rows and
 * the entries to one root. Reading can fail, and that is a page.
 */
function data(deps: SiteDeps, scope: Scope | "all" = "all"): { rows: MatrixRow[]; entries: LockEntry[]; metaFor: (digest: string) => Metadata | null } {
  const stateDir = (which: Scope): string => join(which === "user" ? deps.home : deps.projectRoot, ".installagents");
  const locks = { user: readLock(join(stateDir("user"), "lock.json")), project: readLock(join(stateDir("project"), "lock.json")) };
  const states = { user: readState(join(stateDir("user"), "state.json")), project: readState(join(stateDir("project"), "state.json")) };
  const rows = buildMatrix(adapters, { home: deps.home, projectRoot: deps.projectRoot, locks, states }).filter((r) => scope === "all" || r.scope === scope);
  const entries = mergeEntries(locks, scope);
  // The record is keyed by the content digest, so either root answers for it: an entry no longer
  // carries the store it was installed from, and the same digest is the same metadata.
  const metaFor = (digest: string): Metadata | null => {
    for (const which of ["user", "project"] as const) {
      const meta = readMeta(join(stateDir(which), "store"), digest);
      if (meta) return meta;
    }
    return null;
  };
  return { rows, entries, metaFor };
}

/**
 * The trail both surfaces show: the roots' lines copied as they are, and the events `readJournal`
 * validated. The read is the guard and it runs first, so a damaged journal throws here — before the
 * export writes a file and before a route answers — and neither surface turns damage into an empty
 * trail (contract §4, §5.1).
 *
 * The lines are concatenated, never re-serialised, so an exported line is the state root's own
 * bytes; a file a crash left unterminated gets the newline the next line needs to stay a line. Both
 * roots are read in the contract's order, user then project.
 */
function journalOf(deps: SiteDeps, scope: Scope | "all"): { body: string; events: JournalEvent[] } {
  const events: JournalEvent[] = [];
  let body = "";
  const seen = new Set<string>();
  for (const which of scope === "all" ? (["user", "project"] as const) : ([scope] as const)) {
    const files = journalFiles(deps, which);
    // One directory can be both roots (`projectRoot` set to `home`), and its trail must not be
    // exported twice: the directory is the unit, not the scope argument. `realpath` because the same
    // directory reached by a link is the same trail, and comparing the strings would publish it twice.
    const dir = realOf(files[1]!);
    if (seen.has(dir)) continue;
    seen.add(dir);
    const read = readJournal(deps, which);
    events.push(...read.events);
    for (const file of files) {
      if (!existsSync(file)) continue;
      const text = readFileSync(file, "utf8");
      if (text === "") continue;
      // A fragment the reader dropped must not be published: copying it whole would put damage in the
      // middle of the exported file, which is the one shape its own reader refuses, and would make the
      // page count disagree with the file. The current file's copy ends at its last whole line.
      const whole = file === files[1] && read.truncated > 0 ? cutAtLastLine(text) : text;
      if (whole === "") continue;
      body += whole.endsWith("\n") ? whole : `${whole}\n`;
    }
  }
  // Newest first across both roots, not per root: the file keeps the contract's per-root order, the
  // page answers "what happened last". Instant strings are ISO 8601 `Z`, so they sort as text.
  events.sort((a, b) => (a.at === b.at ? 0 : a.at < b.at ? 1 : -1));
  return { body, events };
}

/** The same directory however it is spelled; `realpath` is the only comparison that holds through a link. */
function realOf(dir: string): string {
  try { return realpathSync(dir); } catch { return dir; }
}

/** What is left of a file once the fragment a crash left is dropped. */
function cutAtLastLine(text: string): string {
  const cut = text.lastIndexOf("\n");
  return cut < 0 ? "" : text.slice(0, cut + 1);
}

/**
 * The four axes of one artifact, as the local console can measure them. The axes themselves are
 * built once, in `axesFor`, from the record the install stored. The evidence is data, not copy: it
 * is printed verbatim on the artifact card and shortened into a state word on a catalog row
 * (docs/public-site/copy-deck.md section 7). The reference goes through the privacy rule of
 * docs/DESIGN.md section 8.2 first, so an exported page never prints a publisher's home directory.
 */
function trustStub(entry: LockEntry, meta: Metadata | null, opts: { mode: Mode; home?: string; projectRoot?: string }): Trust {
  const reference = printableReference(entry.source, entry.ref);
  const where = reference ? displayPath(reference, opts.mode, opts.home, opts.projectRoot) : entry.source;
  return axesFor(meta, entry, where);
}

const served = { mode: "served" } as const;

/**
 * Export the static public site: the six public pages, one card and one JSON-LD document per
 * artifact, the journal's raw trail and its page, and the documents a crawler or an agent reads:
 * llms.txt, sitemap.xml, robots.txt, catalog.json and 404.html. The doctor page is not exported and
 * that is a rule with a reason: repair acts on the machine the page is read from, and a published
 * doctor page would name the publisher's drift and offer actions a reader cannot take (docs/DESIGN.md
 * section 8.5).
 *
 * Every page is built before anything is written, so a render that fails aborts the export and
 * leaves no half-written site behind (docs/DESIGN.md section 10.3.5).
 *
 * A second export into the same directory replaces what the first produced and keeps everything the
 * manifest did not name, so a stale artifact page never survives a re-export. The manifest lives in
 * the export and its paths are resolved inside it: a hand-edited entry outside the root removes
 * nothing.
 */
export function exportSite(deps: SiteDeps, outDir: string, scope: Scope | "all" = "all"): { files: string[] } {
  const { rows, entries, metaFor } = data(deps, scope);
  // The trail joins the pages before anything is written: a damaged journal throws here, so the
  // export exits 5 with no file on disk rather than publishing an empty page (contract §5.1).
  const journal = journalOf(deps, scope);
  const files: Record<string, string> = {
    "index.html": overviewPage(rows, "exported"),
    "installed.html": installedPage(rows, { mode: "exported", home: deps.home, projectRoot: deps.projectRoot }),
    "catalog.html": catalogPage(entries, { mode: "exported", trustFor: (entry) => trustStub(entry, metaFor(entry.digest), { mode: "exported", home: deps.home, projectRoot: deps.projectRoot }) }),
    "llms.txt": llmsTxt(entries),
    // The lines as the state root holds them, and the same trail as a page: the export is the one
    // surface where the raw file is reachable, so the console serves no `/journal.jsonl` route.
    "journal.jsonl": journal.body,
    "journal.html": journalPage(journal.events, { mode: "exported" }),
  };
  for (const entry of entries) {
    files[`a/${encodeURIComponent(entry.name)}.html`] = artifactPage(entry, trustStub(entry, metaFor(entry.digest), { mode: "exported", home: deps.home, projectRoot: deps.projectRoot }), {
      mode: "exported",
      home: deps.home,
      projectRoot: deps.projectRoot,
      events: journal.events,
    });
    files[`a/${encodeURIComponent(entry.name)}.json`] = jsonLd(entry);
  }
  // The discovery files (finding 17). The sitemap names every HTML page this export writes and never
  // the 404, because an error document is not a page to index; the robots file names the sitemap;
  // and the not-found document and the JSON index come from the same functions the console serves,
  // so the two modes stay one renderer.
  files["sitemap.xml"] = sitemapXml(Object.keys(files).filter((name) => name.endsWith(".html")));
  files["robots.txt"] = robotsTxt();
  files["404.html"] = notFoundPage("exported");
  files["catalog.json"] = catalogJson(entries);
  mkdirSync(outDir, { recursive: true });
  // `JSON` in this module is the content type; the manifest needs the global one.
  const manifestPath = join(outDir, ".export-manifest.json");
  const previous = readJsonFile<{ files: string[] }>(manifestPath)?.files ?? [];
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(outDir, name.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(join(outDir, name), body);
  }
  for (const stale of previous.filter((f) => !(f in files))) {
    const target = resolve(outDir, stale);
    if (!target.startsWith(`${resolve(outDir)}/`)) continue;
    rmSync(target, { force: true });
  }
  const manifest = `${globalThis.JSON.stringify({ version: 1, files: [...Object.keys(files), ".export-manifest.json"].sort() }, null, 2)}\n`;
  files[".export-manifest.json"] = manifest;
  writeFileSync(manifestPath, manifest);
  return { files: Object.keys(files) };
}

interface Response { status: number; type: string; body: string }

const HTML = "text/html; charset=utf-8";
const JSON = "application/ld+json; charset=utf-8";
const DATA = "application/json; charset=utf-8";
const TEXT = "text/plain; charset=utf-8";

/** The page size of the catalog: pagination appears only above fifty rows (copy-deck CA-26). */
const PAGE_SIZE = 50;

function decodeName(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * The catalog request: the query string in, the rows and the echo out. It is a plain GET, so the
 * form works with no script, and the facet vocabularies are the axes' own closed sets
 * (docs/DESIGN.md section 8.3).
 */
function catalogRequest(entries: LockEntry[], trustFor: (entry: LockEntry) => Trust, url: URL): { list: LockEntry[]; filters: CatalogFilters; total: number } {
  const q = url.searchParams;
  const name = (q.get("name") ?? "").trim();
  // A value the product does not have is not a filter: keeping it emptied the list while the form
  // re-rendered with "Any" selected, so the page disagreed with itself about what was asked.
  const kindAsked = q.get("kind") ?? "";
  const kind = KINDS.some((k) => k.id === kindAsked) ? kindAsked : "";
  const harnessAsked = q.get("harness") ?? "";
  const harness = adapters.some((a) => a.id === harnessAsked) ? harnessAsked : "";
  const axisWanted = AXES.map((spec) => ({ spec, want: q.get(spec.key) ?? "" })).filter((a) => a.want !== "");

  const matched = entries.filter((entry) => {
    if (name && !entry.name.toLowerCase().includes(name.toLowerCase())) return false;
    if (kind && entry.kind !== kind) return false;
    if (harness && !entry.targets.includes(harness)) return false;
    const trust = trustFor(entry);
    return axisWanted.every(({ spec, want }) => axisWord(spec, axisState(spec, trust[spec.key])) === want);
  });

  const offset = Math.max(0, Number.parseInt(q.get("offset") ?? "0", 10) || 0);
  const list = matched.slice(offset, offset + PAGE_SIZE);

  const kindLabel = KINDS.find((k) => k.id === kind)?.word ?? "";
  const applied = [
    ...(name ? [{ label: "Search by name", value: name }] : []),
    ...(kindLabel ? [{ label: "Kind", value: kindLabel }] : []),
    ...(harness ? [{ label: "Harness", value: harness }] : []),
    ...axisWanted.map(({ spec, want }) => ({ label: spec.name, value: want })),
  ];

  const values: Record<string, string> = { name: q.get("name") ?? "", kind, harness };
  for (const spec of AXES) values[spec.key] = q.get(spec.key) ?? "";

  const next = new URLSearchParams(q);
  next.set("offset", String(offset + PAGE_SIZE));
  const filters: CatalogFilters = {
    applied,
    values,
    harnesses: adapters.map((a) => a.id),
    ...(matched.length > offset + PAGE_SIZE ? { nextHref: `/catalog.html?${next.toString()}` } : {}),
  };
  return { list, filters, total: matched.length };
}

/** One request, one page. The caller turns a thrown error into the failure document. */
function respond(deps: SiteDeps, url: URL, scope: Scope | "all" = "all"): Response {
  const { rows, entries, metaFor } = data(deps, scope);
  const path = url.pathname;
  const trustFor = (entry: LockEntry): Trust => trustStub(entry, metaFor(entry.digest), served);

  if (path === "/llms.txt") return { status: 200, type: TEXT, body: llmsTxt(entries) };
  if (path === "/catalog.json") return { status: 200, type: DATA, body: catalogJson(entries) };

  // The feed, and only as a page: a `/journal.jsonl` route would be a second door to the same bytes,
  // and the export is where the raw file is published (contract §5.2). Damage is this route's own
  // 500 with its own sentence, so the other routes keep rendering a readable state.
  if (path === "/journal.html") {
    // Only the read is caught: a renderer that throws is a defect, and reporting it as journal damage
    // would name the wrong cause in the one sentence this route exists to get right.
    let events: JournalEvent[];
    try {
      events = journalOf(deps, scope).events;
    } catch (error) {
      if (!(error instanceof JournalError)) throw error;
      return { status: 500, type: HTML, body: stateErrorPage("the hub could not read its journal", "served") };
    }
    return { status: 200, type: HTML, body: journalPage(events, { mode: "served" }) };
  }

  const jsonRoute = /^\/a\/(.+)\.json$/.exec(path);
  if (jsonRoute) {
    const entry = entries.find((e) => e.name === decodeName(jsonRoute[1] ?? ""));
    if (!entry) return { status: 404, type: HTML, body: notFoundPage("served") };
    return { status: 200, type: JSON, body: jsonLd(entry) };
  }

  const cardRoute = /^\/a\/(.+)\.html$/.exec(path);
  if (cardRoute) {
    const name = decodeName(cardRoute[1] ?? "");
    const entry = entries.find((e) => e.name === name);
    if (!entry) return { status: 404, type: HTML, body: notFoundPage("served") };
    const own = rows.filter((r) => r.name === entry.name);
    let events: JournalEvent[] = [];
    try { events = journalOf(deps, scope).events; } catch (error) { if (!(error instanceof JournalError)) throw error; }
    return { status: 200, type: HTML, body: artifactPage(entry, trustStub(entry, metaFor(entry.digest), served), { mode: "served", rows: own, events }) };
  }

  switch (path) {
    case "/":
    case "/index.html":
      return { status: 200, type: HTML, body: overviewPage(rows, "served") };
    case "/installed.html":
      return { status: 200, type: HTML, body: installedPage(rows, { mode: "served", home: deps.home }) };
    case "/doctor.html":
      return { status: 200, type: HTML, body: doctorPage(rows, { mode: "served" }) };
    case "/catalog.html": {
      const { list, filters, total } = catalogRequest(entries, trustFor, url);
      return { status: 200, type: HTML, body: catalogPage(list, { mode: "served", trustFor, filters, total }) };
    }
    // The document every unmatched address is answered with, at the address the export gives it.
    case "/404.html":
      return { status: 200, type: HTML, body: notFoundPage("served") };
    default:
      return { status: 404, type: HTML, body: notFoundPage("served") };
  }
}

/** The console answers loopback only: a rebound `Host` is refused before any state is read. */
const HOSTS = new Set(["127.0.0.1", "localhost"]);

/** On every served page (finding 13): no script, no referrer, no stored state, no sniffing. */
const HEADERS = {
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
} as const;

/** Local console: the same renderer, live data, loopback only, no telemetry. */
export function serveSite(deps: SiteDeps, port = 7317, scope: Scope | "all" = "all"): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (!HOSTS.has(host)) {
      res.writeHead(403, { "content-type": TEXT });
      res.end("this console answers loopback only\n");
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { ...HEADERS, "content-type": TEXT, allow: "GET, HEAD" });
      res.end("only GET and HEAD\n");
      return;
    }
    let response: Response;
    try {
      response = respond(deps, new URL(req.url ?? "/", "http://127.0.0.1"), scope);
    } catch (error) {
      // A failure to read the state is never rendered as an empty page; the message is verbatim and
      // escaped, with no stack trace (docs/DESIGN.md 10.3.2).
      response = { status: 500, type: HTML, body: stateErrorPage(error instanceof Error ? error.message : String(error), "served") };
    }
    res.writeHead(response.status, { ...HEADERS, "content-type": response.type });
    res.end(response.body);
  });
  return new Promise((resolve, reject) => {
    // A bind failure emits 'error' on the server, and a rejection is the only way `await serveSite` can
    // report it: without this listener the process dies with a stack and the promise never settles.
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : port;
      resolve({ url: `http://127.0.0.1:${bound}/`, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}
