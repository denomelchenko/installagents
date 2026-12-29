# Copy deck: the installagents public catalog

| | |
| --- | --- |
| Status | normative for every user-visible string the five public pages render. A string that is not in this deck is not rendered, and a string in this deck is rendered as written here |
| Consumed by | `packages/web/src/render.ts` (the strings) and `packages/cli/src/site.ts` (which pages exist). The renderer cites a row by its ID |
| Governed by | `docs/DESIGN.md`: section 8 page map, section 8.6 hero budget, section 9 trust component, section 10 state presentations, section 13 copy rules. Also `docs/superpowers/specs/2026-10-14-agents-mcp-site-design.md` section 4 and section 6 criteria 5, 6, 8 and 10 |
| Vocabulary | `CONTEXT.md`: artifact, harness, install target, materialization, drift, trust axis, provenance. The page word is spelled `catalog` everywhere, matching the route and the page name |
| Surface | four pages exported by default (`index.html`, `installed.html`, `catalog.html`, `a/<name>.html`) plus `llms.txt`; `journal.html` with `journal.jsonl` is exported only with `--include-journal`, and the same pages are served on loopback with the journal always present |
| Pages in this deck | overview, installed matrix, catalog, artifact card, journal. The doctor page and the failure documents are served only and are listed in section 10 |
| Revision measured | HEAD `cebfda9` plus the working tree of 2026-10-16, node `v24.19.0` |

## How to read a row

| Column | Meaning |
| --- | --- |
| `ID` | a stable handle. The renderer and a test may cite it |
| Where it appears | the page, the element, and the state the string belongs to |
| String | the exact text, character for character, without the surrounding quotes |
| Cap | the character budget for this string, counted in Unicode code points |
| Ch | the count in that same string, in code points |
| Wd | the word count, whitespace separated; a `{placeholder}` counts as one token |

Counting rule: the text between the first and the last backtick of the String cell is the string, and nothing around it is counted. Emptiness, apostrophes and the full stop are characters and count. A template counts with its placeholder braces, because the renderer writes the braces and the value.

A cap is a budget, not a target. Where a string is shorter than its cap it stays shorter; it is not padded.

## The rules every string in this deck obeys

1. **English only**, in every visible string (P1 plan, Global Constraints line 23).
2. **No U+2014 and no U+2013** in this deck or in any emitted string. A sentence that needs a break gets a comma, a full stop, or a restructuring. This corrects the current `llms.txt` line, which separates the name from the digest with an em dash (DESIGN section 14, item 5).
3. **The vocabulary is `CONTEXT.md`'s.** Not "package", not "resource", not "marketplace", not "verified", not "safe". The status words a reader sees are the closed sets in section 7 and section 4 of this deck.
4. **One label per destination.** `Catalog` is the label in the nav, in the hero button, in the breadcrumb and in every link that leads to the catalog page. `Installed matrix` is the label everywhere the matrix page is linked. `llms.txt` is a literal file name and stays as it is.
5. **A control names its action.** `Show results`, `Clear filters`, `Catalog`. Never a generic submit label, never a link that says nothing about where it goes.
6. **No placeholder text**, in the HTML sense or the copy sense: no sample text, no unfinished marker, and no filler word standing in for an absent value. When the data carries nothing, the line is not rendered. The single exception is the explicit unfilled status word of a trust axis, which is a state and not filler (section 7).
7. **No claim to be first or only.** Nothing in this deck says or implies that this project was first with a lock, a digest or a catalogue, that it is the only installer, or that anything is quality scored (spec section 10 and section 10.1, DESIGN section 13.4).
8. **No persuasion word the product cannot back with data.** No axis, and no page, says an artifact is safe, secure, verified, trusted, passed or certified, and no percentage appears anywhere.
9. **No product version, build stamp or release-status label**, and no copyright year, in any string on any page.
10. **Every count is data.** A number in a rendered string comes from the matrix or the lock at render time. This deck fixes the words around a number and never its value; the worked numbers that appear in `docs/DESIGN.md` for illustration are not strings to render.
11. **The accessible name is the visible text.** An `aria-label` is used only where no visible text carries the name: the primary nav landmark, the filter form, and the matrix scroll region. It never replaces visible text (WCAG 2.2, 2.5.3).
12. **Four axes, always four.** No string in this deck summarises the four, ranks them, or names a combined level.

## What this deck does not contain

An eyebrow or kicker above a headline. A tagline under a call to action. A trust strip, a logo wall, a statistic block or a counter. An emoji, used as an icon or as decoration. A cue telling the reader to keep going down the page. A version or status label. A drawn screenshot, a chart or a decorative rule. A control the page cannot act on, which is why the handoff block has no copy button and the doctor page has no repair button (DESIGN sections 8.4, 8.5 and 8.6).

The wording of the two bans above is deliberate: the strings and the tokens a reviewer greps for are named in `design-taste-frontend` section 9.D and 9.F and in the task that produced this deck, and they are not reproduced here, so that this file passes the same grep it asks the renderer to pass.

---

## 1. Shared chrome

The nav, the footer and the skip link are shared by every rendered page. The journal nav link appears in served mode and in an export made with `--include-journal`; a default export omits it. The footer carries no version number, no build stamp and no year.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `CHR-01` | Skip link, first focusable element on all five pages | `Skip to content` | 24 | 15 | 3 |
| `CHR-02` | Primary nav landmark, aria-label, all five pages | `Primary` | 24 | 7 | 1 |
| `CHR-03` | Wordmark link to / in the nav, all five pages | `installagents` | 24 | 13 | 1 |
| `CHR-04` | Nav link, catalog page | `Catalog` | 24 | 7 | 1 |
| `CHR-05` | Nav link, installed matrix page | `Installed matrix` | 24 | 16 | 2 |
| `CHR-06` | Nav link, llms.txt | `llms.txt` | 24 | 8 | 1 |
| `CHR-07` | Nav link, doctor page, served mode only | `Doctor` | 24 | 6 | 1 |
| `CHR-08` | Footer, licence id, mono | `Apache-2.0` | 24 | 10 | 1 |
| `CHR-09` | Footer sentence, after the licence id | `No analytics, no cookies, no network calls.` | 60 | 43 | 7 |
| `CHR-10` | Footer link, llms.txt | `llms.txt` | 24 | 8 | 1 |
| `CHR-11` | Nav link, journal page, served mode or exported with --include-journal | `Journal` | 24 | 7 | 1 |

**Notes for the renderer.**

- One label per destination covers spelling: `Catalog`, not `catalogue`, not `Browse`.
- The nav keeps the wordmark and the four links on one row while they fit, and it wraps to a second line below that width rather than becoming a menu. There is no menu button, because no script exists to open one.
- `Journal` is the fifth link in served mode and in an opt-in export. A default export renders no journal nav link, no journal page, no artifact History section and no journal sitemap entry; nothing in its chrome claims that a journal is absent.
- `<html lang="en">` is on every document. It is an attribute, not a string, and it is listed here because a reviewer checks it with the copy.
- The footer sentence means what DESIGN section 3.2 says it means: the page requests the document and its stylesheet and nothing else. It is not a claim that the browser reached the page without a network.

## 2. Titles

The document title is read in the browser tab and in a search result. It is the page's subject, then the product name. The product's own version never appears in it.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `TIT-01` | Document title, overview page | `Agent skills and MCP servers - installagents` | 64 | 44 | 7 |
| `TIT-02` | Document title, catalog page | `Catalog - installagents` | 64 | 23 | 3 |
| `TIT-03` | Document title, installed page | `Installed - installagents` | 64 | 25 | 3 |
| `TIT-04` | Document title, artifact page, name from the manifest | `{artifact name} - installagents` | 64 | 31 | 4 |
| `TIT-05` | Document title, doctor page, served mode only | `Doctor - installagents` | 64 | 22 | 3 |
| `TIT-06` | Document title, journal page, served mode or exported with --include-journal | `Journal - installagents` | 64 | 23 | 3 |
| `TIT-07` | Meta description, journal page, served mode or exported with --include-journal | `Every write the hub committed, newest first.` | 160 | 44 | 7 |

## 3. Overview page

The page that answers what this is and where to start, in one viewport. The hero carries exactly four text elements: the heading, the subtext, the state line, and the action row. Nothing else, in that order.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `OV-01` | Hero, h1 | `Agent skills and MCP servers, with evidence attached` | 52 | 52 | 8 |
| `OV-02` | Hero, subtext paragraph | `Every artifact shows four trust axes, each with the raw evidence behind it.` | 110 | 75 | 13 |
| `OV-03` | Hero, state line, template; the three numbers are data | `{n} artifacts, {n} harnesses, {n} drifted` | 60 | 41 | 6 |
| `OV-04` | Hero, state line when every count is zero | `0 artifacts, 0 harnesses, 0 drifted` | 60 | 35 | 6 |
| `OV-05` | Hero, one primary button | `Catalog` | 24 | 7 | 1 |
| `OV-06` | Section 2, h2 over the axis definitions | `The four axes` | 60 | 13 | 3 |
| `OV-07` | Section 2, definition of the format axis | `Is this a valid artifact of its kind? Evidence: whether manifest.json or SKILL.md frontmatter parsed.` | 160 | 101 | 15 |
| `OV-08` | Section 2, definition of the provenance axis | `Where did these bytes come from, and under which licence? Evidence: the source path and the declared licence.` | 160 | 109 | 18 |
| `OV-09` | Section 2, definition of the scanned axis | `Did exactly these bytes go through an external scanner, and when? The hub runs no scanner: every artifact reads not scanned.` | 160 | 124 | 21 |
| `OV-10` | Section 2, definition of the signed axis | `Did the source attest this revision? The hub reads no attestation yet: every artifact reads no attestation.` | 160 | 107 | 17 |
| `OV-11` | Section 3, h2 over the three destination links | `Where to go next` | 60 | 16 | 4 |
| `OV-12` | Section 3, one line under the Catalog link | `Everything the hub knows, with the four trust axes on every row.` | 120 | 64 | 12 |
| `OV-13` | Section 3, one line under the Installed matrix link | `What is installed on this machine, where it landed, and what drifted.` | 120 | 69 | 12 |
| `OV-14` | Section 3, one line under the llms.txt link | `The same pages as plain text, for a crawler or an agent.` | 120 | 56 | 12 |

**Hero budget, against DESIGN section 8.6.** The headline is 52 characters and 8 words against a cap of 52 characters and 8 words. The subtext is 75 characters and 13 words against a cap of 110 characters and 20 words. The button label is 7 characters against a cap of 24. The state line template is within its cap of 60 and is one line of running text, never three numbers with three labels, never a card.

**The state line is data.** `{n}` three times is one template, filled from the matrix: the number of distinct artifacts, the number of harnesses represented, and the number of rows whose state is drift or missing, the rows the doctor page lists, so the two pages cannot disagree. The singular form for a count of one is `1 artifact`, `1 harness`, `1 drifted`. When the counts are all zero the line is the fixed string in row `OV-04`, and the rest of the page renders unchanged, because an empty catalog is not an error on this page.

**Axis definitions.** `OV-06` to `OV-10` define the vocabulary that the artifact card's component then uses. They are a definition list: the axis name is the term, the sentence is the definition. They are not a summary and they carry no state, so they render the same on a page whose artifact count is zero.

**Where to go next** carries three links with one line each. Each line is a sentence about the destination, not a second label for it, and it is not a second link.

## 4. Installed matrix page

The page that answers what is on this machine, where it landed, and what drifted. The mode caption is not optional: the same table means different things in the two modes.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `IN-01` | Page h1 | `Installed` | 60 | 9 | 1 |
| `IN-02` | Caption under the h1, served mode | `Read from this machine's harness roots.` | 90 | 39 | 6 |
| `IN-03` | Caption under the h1, exported mode | `A snapshot taken by the machine that exported this site.` | 90 | 56 | 10 |
| `IN-04` | Table, column 1 header | `Artifact` | 16 | 8 | 1 |
| `IN-05` | Table, column 2 header | `Harness` | 16 | 7 | 1 |
| `IN-06` | Table, column 3 header | `State` | 16 | 5 | 1 |
| `IN-07` | Table, column 4 header | `Origin` | 16 | 6 | 1 |
| `IN-08` | Table, column 5 header | `Path` | 16 | 4 | 1 |
| `IN-09` | Region label for the table below 768px, aria-label | `Installed artifacts` | 32 | 19 | 2 |
| `IN-10` | Empty state, sentence replacing the table | `No artifacts are installed in any harness root on this machine.` | 90 | 63 | 11 |
| `IN-11` | Empty state, line before the command, served mode only | `To install one, run this from a checkout:` | 60 | 41 | 8 |
| `IN-12` | Empty state, command line, served mode only | `node dist/cli/src/bin.js install <path/to/your-skill> --target claude-code,codex --confirm` | 120 | 90 | 7 |
| `IN-13` | State cell, target linked rather than copied | `symlink` | 16 | 7 | 1 |
| `IN-14` | State cell, bytes match the recorded digest | `copy` | 16 | 4 | 1 |
| `IN-15` | State cell, in the lock but not on disk | `missing` | 16 | 7 | 1 |
| `IN-16` | State cell, bytes changed since install | `drift` | 16 | 5 | 1 |
| `IN-17` | Origin cell, recorded by this hub | `hub` | 16 | 3 | 1 |
| `IN-18` | Origin cell, put there by something else | `foreign (not ours)` | 32 | 18 | 3 |

**Notes for the renderer.**

- `IN-18`, `foreign (not ours)`, is the visible form of the origin vocabulary. Foreign is neutral and is never rendered in the failure colour: an artifact somebody else put there is not a defect.
- The two captions in `IN-02` and `IN-03` are mutually exclusive. Exported pages render paths relative to the configured home (`~/...`) or project root (`./...`) and render every other absolute POSIX, Windows or UNC path as the fixed marker `(external path)`; an empty or trailing-separator path renders as `(path)`. A served page keeps its current absolute location display (DESIGN section 8.2, privacy rule). The command in `IN-12` comes from the README and is the only command this page prints.
- The state and origin words are always present as words. The colour mark beside them is redundant by design, which is what keeps the table readable in a single colour.

## 5. Catalog page

The page that lists what the hub knows. In served mode it filters with a plain form submit and no script; in exported mode it renders the complete list, grouped by kind, and says where the filters live. Both modes name the mode in a caption under the h1, on the same rule the matrix page follows in `IN-02` and `IN-03`.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `CA-01` | Page h1 | `Catalog` | 60 | 7 | 1 |
| `CA-02` | Filter form landmark, aria-label, served mode | `Filter the catalog` | 32 | 18 | 3 |
| `CA-03` | Filter form, label above the search input | `Search by name` | 32 | 14 | 3 |
| `CA-04` | Filter form, label above the kind select; artifact meta line | `Kind` | 24 | 4 | 1 |
| `CA-05` | Filter form, label above the harness select | `Harness` | 24 | 7 | 1 |
| `CA-06` | Filter form, label above the format select | `Format` | 24 | 6 | 1 |
| `CA-07` | Filter form, label above the provenance select | `Provenance` | 24 | 10 | 1 |
| `CA-08` | Filter form, label above the scanned select | `Scanned` | 24 | 7 | 1 |
| `CA-09` | Filter form, label above the signed select | `Signed` | 24 | 6 | 1 |
| `CA-10` | Filter form, submit button | `Show results` | 24 | 12 | 2 |
| `CA-11` | Filter form, link that clears the query string | `Clear filters` | 24 | 13 | 2 |
| `CA-12` | First option of every facet select, meaning no constraint | `Any` | 24 | 3 | 1 |
| `CA-13` | Exported mode, one line where the form would be | `Search and filters are available in the local console.` | 90 | 54 | 9 |
| `CA-14` | Exported mode, group heading for kind skill | `Skills` | 32 | 6 | 1 |
| `CA-15` | Exported mode, group heading for kind mcp_server | `MCP servers` | 32 | 11 | 2 |
| `CA-17` | Result row, label before the twelve-character digest handle | `sha256` | 16 | 6 | 1 |
| `CA-18` | Result row, kind word for kind skill | `Skill` | 24 | 5 | 1 |
| `CA-19` | Result row, kind word for kind mcp_server | `MCP server` | 24 | 10 | 2 |
| `CA-21` | Result row, licence value when the source declares none | `not declared` | 24 | 12 | 2 |
| `CA-22` | Result count above the rows, more than one match | `{n} artifacts match.` | 60 | 20 | 3 |
| `CA-23` | Result count above the rows, exactly one match | `1 artifact matches.` | 60 | 19 | 3 |
| `CA-24` | Applied filter echo, template appended to the count | `Filters: {label}: {value}, {label}: {value}.` | 120 | 44 | 5 |
| `CA-25` | Applied filter echo, worked example, labels as the selects show them | `Filters: Kind: Skill, Harness: codex.` | 120 | 37 | 5 |
| `CA-26` | Pagination link, rendered only above 50 rows | `Next 50` | 24 | 7 | 2 |
| `CA-27` | Empty state, sentence replacing the rows | `This catalog holds no artifacts yet.` | 90 | 36 | 6 |
| `CA-28` | Empty state, line before the command, served mode only | `To add one, run this from a checkout:` | 60 | 37 | 8 |
| `CA-29` | Result row, template for each of the four axis elements | `{Axis name}: {state word}` | 60 | 25 | 4 |
| `CA-30` | Caption under the h1, served mode | `Read from this machine's install lock.` | 90 | 38 | 6 |
| `CA-31` | Caption under the h1, exported mode | `A snapshot taken by the machine that exported this site.` | 90 | 56 | 10 |
| `CA-32` | Empty state, line after the sentence, exported mode only | `The export carries only what the exporting machine has installed.` | 90 | 65 | 10 |

**Facet vocabularies.** Each select offers the option in `CA-12` first and then its own closed set:

| Select | Options after `Any` | Option value |
| --- | --- | --- |
| Kind | `Skill`, `MCP server` (rows `CA-18`, `CA-19`) | `skill`, `mcp_server` |
| Harness | one per adapter registry id, rendered as the id itself: `claude-code`, `codex`, `cursor`, `opencode`, `dsh`, `windsurf-devin`, `openhands` | the registry id |
| Format | `parsed`, `not parsed`, `unreadable` | the state word |
| Provenance | `licence declared`, `not declared`, `mismatch` | the state word |
| Scanned | `scanned`, `not scanned`, `scan failed` | the state word |
| Signed | `attested`, `no attestation` | the state word |

The harness labels are the registry ids because the adapter interface carries no display name, and because the matrix column shows the same token: one label per thing. The kind option values are the manifest ids and the visible labels are the two words a reader uses, which is the one place in this deck where a value and its label differ, and it is deliberate.

**Plugin is not a supported kind.** This revision supports two kinds, `skill` and `mcp_server`. No Plugin option, group heading or row word is rendered, a lock that declares kind `plugin` is refused, and the catalog ignores an unknown kind query filter (including `plugin`) rather than showing an empty or failed result.

**The row handle.** The twelve-character digest beside the label in `CA-17` is a handle for telling two entries apart in a list, and the visible ellipsis is what says so. It is never the value a reader verifies against; the artifact card prints all 64 characters under the same label.

**Filter echo.** `CA-24` is a template: the count line, then `Filters: `, then each applied facet as `{label}: {value}`, separated by a comma and a space, closed with a full stop. Labels are the words the selects show. A facet left at `Any` is not echoed. With no filters applied the echo is not rendered at all.

## 6. Artifact card

The page a reader lands on with one artifact in mind, and the page an agent fetches to decide about it. It is the only page with a handoff block, and the handoff block is the one authored moment of the surface.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `AR-01` | Breadcrumb, the single link on the page | `Catalog` | 32 | 7 | 1 |
| `AR-02` | Meta line under the h1, label | `Kind` | 24 | 4 | 1 |
| `AR-03` | Meta line under the h1, label rendered only when the manifest carries a version | `Version` | 24 | 7 | 1 |
| `AR-04` | Meta line and the Where it came from list, label | `Licence` | 24 | 7 | 1 |
| `AR-05` | h2 over the four axis elements | `Trust, as four axes` | 60 | 19 | 4 |
| `AR-06` | h2 over source, reference, revision, licence and digest | `Where it came from` | 60 | 18 | 4 |
| `AR-07` | Where it came from, list label | `Source kind` | 24 | 11 | 2 |
| `AR-08` | Where it came from, list label | `Reference` | 24 | 9 | 1 |
| `AR-09` | Where it came from, list label | `Revision` | 24 | 8 | 1 |
| `AR-10` | Where it came from, label before the full 64-character digest | `sha256` | 24 | 6 | 1 |
| `AR-11` | h2 over the artifact's own matrix rows, served mode only | `Local state` | 60 | 11 | 2 |
| `AR-12` | Link to the matrix page, in Local state and in both notices | `Installed matrix` | 32 | 16 | 2 |
| `AR-13` | h2 over the recorded observations, served mode or exported with --include-journal | `History` | 60 | 7 | 1 |
| `AR-14` | History when no observation is recorded for the artifact, served mode or exported with --include-journal | `Nothing has been recorded for this artifact yet.` | 90 | 48 | 8 |
| `AR-15` | Drift notice above the handoff block, the state word alone | `drift` | 16 | 5 | 1 |
| `AR-16` | Drift notice, sentence after the word | `These bytes no longer match the recorded digest.` | 90 | 48 | 8 |
| `AR-17` | Missing notice above the handoff block, the state word alone | `missing` | 16 | 7 | 1 |
| `AR-18` | Missing notice, sentence after the word | `The recorded file is no longer in the target.` | 90 | 45 | 9 |
| `AR-19` | Foreign artifact, one line where the handoff block would be | `This artifact was installed outside this hub, so the hub does not manage it.` | 120 | 76 | 14 |

**The four states of this page.**

| State | What renders |
| --- | --- |
| Drift | the notice word `AR-15`, the sentence `AR-16`, and the link `AR-12`, above the handoff block |
| Missing | the notice word `AR-17`, the sentence `AR-18`, and the link `AR-12`, in the same shape |
| Failed format | the format axis in its failed state from section 7 of this deck; the handoff block stays, because the product does not gate installation on its own format check |
| Foreign | no handoff block and no command at all; the single line `AR-19` instead |

**No copy button.** The command line is selectable in one click by CSS, and there is no button beside it, because a button without a script cannot copy and a control that cannot act is a lie. The same rule leaves the doctor page without a repair button.

**No filler for an absent value.** `AR-03` renders only when the manifest carries a version, and `AR-14` is the History section with nothing recorded. Where the data carries nothing, the line goes; a line is never rendered with a stand-in word.

**History is opt-in on an export.** In served mode the card renders `AR-13`, then the newest 100 matching observations, and a paragraph `Showing the newest {shown} of {total} events.` when more exist. A default export omits the History heading and section entirely, so it makes no empty-history claim and carries no event timestamps. An export with `--include-journal` renders the same newest-100 window and the same paragraph. Exported History values pass through the export sanitizer.

## 7. The trust axis component

Four axes, always four, always in the order format, provenance, scanned, signed, always as four separate elements. This section fixes the axis names, the eleven state phrases, and the evidence line each axis renders when it is not reached.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `AX-01` | Axis name, the dt on the overview and the label on the card | `Format` | 24 | 6 | 1 |
| `AX-02` | Axis name, the dt on the overview and the label on the card | `Provenance` | 24 | 10 | 1 |
| `AX-03` | Axis name, the dt on the overview and the label on the card | `Scanned` | 24 | 7 | 1 |
| `AX-04` | Axis name, the dt on the overview and the label on the card | `Signed` | 24 | 6 | 1 |
| `AX-05` | Format axis, reached state word | `parsed` | 24 | 6 | 1 |
| `AX-06` | Format axis, unfilled state word | `not parsed` | 24 | 10 | 2 |
| `AX-07` | Format axis, failed state word | `unreadable` | 24 | 10 | 1 |
| `AX-08` | Provenance axis, reached state word | `licence declared` | 24 | 16 | 2 |
| `AX-09` | Provenance axis, unfilled state word, and the licence value on a row | `not declared` | 24 | 12 | 2 |
| `AX-10` | Provenance axis, failed state word | `mismatch` | 24 | 8 | 1 |
| `AX-11` | Scanned axis, reached state word | `scanned` | 24 | 7 | 1 |
| `AX-12` | Scanned axis, unfilled state word | `not scanned` | 24 | 11 | 2 |
| `AX-13` | Scanned axis, failed state word | `scan failed` | 24 | 11 | 2 |
| `AX-14` | Signed axis, reached state word | `attested` | 24 | 8 | 1 |
| `AX-15` | Signed axis, unfilled state word | `no attestation` | 24 | 14 | 2 |
| `AX-16` | Format axis, evidence line when nothing has checked the bytes | `This artifact has not been through a format check.` | 90 | 50 | 9 |
| `AX-17` | Provenance axis, evidence line when the source declares nothing | `The source declares no provenance for these bytes.` | 90 | 50 | 8 |
| `AX-18` | Scanned axis, evidence line when no scan has run | `These bytes have not been through an external scanner.` | 90 | 54 | 9 |
| `AX-19` | Signed axis, evidence line when the source attests nothing | `The hub reads no attestation yet.` | 90 | 33 | 6 |
| `AX-20` | Any axis, evidence line when the source states nothing at all | `This source states nothing about this axis.` | 90 | 43 | 7 |

**The closed vocabulary.** Eleven state phrases and no twelfth. The unfilled column is the honest default in this product, not a fault: a scan that has not been run and a signature the source never made are ordinary, so those marks and words are neutral and the word for a fault appears nowhere near them.

**Evidence lines.** `AX-16` to `AX-20` are the fixed sentences. When the axis is reached, or when it failed, the evidence line is the data string as the source carries it, never shortened and never paraphrased. Served mode prints it verbatim; exported mode passes evidence, source, reference, revision and licence through the export sanitizer (D12): configured home and project-root prefixes become `~/...` and `./...`, other absolute POSIX, Windows or UNC paths become `(external path)`, URLs lose credentials, query and path and keep only scheme and host, and an unparseable URL becomes `(external link)`. `AX-20` is the last resort: it is what any axis renders when the source says nothing about it at all.

Two limits hold in every state (DESIGN section 9.1, both visible on the page): an attestation is reported only when the source itself publishes one, and explaining is not attesting. The evidence describes who ran what, against which bytes, and when.

## 8. The handoff block: the command and the MCP form

Criterion 10 of the spec is the point of this page: handing the work to the agent. The block has three elements, in this order: the command line in monospace with one-click selection, one instruction line, and the MCP line.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `HND-01` | Handoff block, install command, template | `node dist/cli/src/bin.js install <path/to/artifact> --target <harness-ids> --confirm` | 120 | 84 | 7 |
| `HND-02` | Handoff block, instruction line under the command | `Run this in your checkout, or hand it to your agent.` | 90 | 52 | 11 |
| `HND-03` | Handoff block, label on the MCP line | `MCP` | 24 | 3 | 1 |
| `HND-04` | Handoff block, MCP launch form | `installagents-mcp: node /absolute/path/to/installagents/dist/mcp/src/bin.js` | 120 | 75 | 3 |
| `HND-05` | Handoff block, line under the MCP launch form | `The server runs over stdio, so this launch form is the address.` | 90 | 63 | 12 |
| `HND-06` | Criterion 10 form. NOT RENDERED until Q15 is answered | `npx installagents add <artifact>` | 64 | 32 | 4 |

**Command truth.** A command is data, not copy, and it is printed only when the tree implements it at the moment the page is rendered (DESIGN section 8.4).

1. The launcher is the checkout's built entry point, `node dist/cli/src/bin.js`, which is the form the README uses for every example. The package is `"private": true`, so no `npx` form runs and none is printed.
2. `HND-01` is the template: the launcher, the verb `install`, the source reference from the manifest, then `--target` and the comma-separated harness ids. The spacing shown is the spacing rendered. The command also accepts no `--target`, and then it defaults to `codex`; the full form is the one this page prints, because a reader who runs it should see which harness received the bytes.
3. When the manifest carries a source reference a reader cannot reach as a path, the block renders no command line and no instruction line, and the MCP route below is the whole block. Printing a command that cannot run is the worst kind of lie on this surface, and the foreign state in section 6 applies the same rule.
4. The MCP line is the address: an stdio server has no network address, so the launch form is what the reader is given. `installagents-mcp` is the bin name in `package.json` and `dist/mcp/src/bin.js` is the file it points at, both of which the tree ships today.

**Criterion 10, and why its two forms are not rendered yet.** The spec's criterion 10 names a ready line and an MCP address. The MCP half is rendered (rows `HND-03` to `HND-05`). The line half is not:

| What the spec names | Status |
| --- | --- |
| `npx installagents add <artifact>` (row `HND-06`) | **not rendered.** The package is not published, `package.json` is `"private": true`, and the CLI has no `add` verb: its usage line lists `install`, `list`, `verify`, `remove`, `doctor`, `export` and `serve`. Defect D-9 records the measurement, and DESIGN section 8.4 makes the criterion 10 wording the target of the publication decision Q15 rather than a licence to print a command that does not run |
| the address of the MCP surface | **no network address exists.** The server is stdio. Printing a URL would be fiction, so the launch form in `HND-04` is what takes its place |

**Available for a client-specific form, not rendered by this card in this revision.** These are the README's own lines, byte for byte, kept here so a later page does not have to invent them:

```bash
claude mcp add --scope user installagents -- node /absolute/path/to/installagents/dist/mcp/src/bin.js
codex mcp add installagents -- node /absolute/path/to/installagents/dist/mcp/src/bin.js
```

```toml
[mcp_servers.installagents]
command = "node"
args = ["/absolute/path/to/installagents/dist/mcp/src/bin.js"]
```

## 9. Empty states on all five pages

| Page | What renders | What does not render |
| --- | --- | --- |
| Overview | the fixed state line `OV-04`, `0 artifacts, 0 harnesses, 0 drifted`; every other section unchanged | nothing is hidden, and no section is dropped |
| Installed matrix | the sentence `IN-10`; in served mode, the line `IN-11` and the command `IN-12` | the table is not rendered at all. A header-only table reads as a broken page |
| Catalog | the sentence `CA-27`; in served mode, the line `CA-28` and the command `IN-12`; in exported mode, the line `CA-32` | no zero-row list; in exported mode, no filter form, because a static page cannot process a query string |
| Artifact card | nothing: this page has no empty state. An artifact that is not in the data is answered by the 404 document. A default export omits the History section entirely | a blank card, a card with no name and no axes, a History heading with no events on a default export, and a redirect to the catalog |
| Journal | served mode or exported with --include-journal: the sentence `The journal holds no events.` and no table and no caption. A default export has no journal page and no journal nav link | a header-only table, and a caption over zero rows: the window sentence would state a range the trail does not hold. A default export writes no `journal.html` or `journal.jsonl` |

**Journal window.** Served mode and an export with `--include-journal` render at most the newest 100 events, newest first. When more exist the caption reads `Showing the newest {shown} of {total} events, since {oldest}.`; otherwise it reads `The last {counted} event(s), since {oldest}.` The `total` is the true count across the contributing trails, not the rendered window. `journal.jsonl` on an opt-in export carries the same canonical validated newest-100 events, one JSON object per line, newest first; a default export emits neither journal file.

An empty state never carries the accent colour and never carries the failure colour. Emptiness is not failure, and no page spends its alarm colour on a normal state. An error is never rendered as an empty state in the other direction either: a page that could not read the state renders the failure document of section 10, not a clean machine.

## 10. Served-only documents

These are not part of the five public pages. They ship in served mode, they are rendered by the same renderer, and their strings belong to the same deck so that nobody invents a second vocabulary for a failure.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `ER-01` | State-read failure, h1 | `The hub could not read its state` | 60 | 32 | 7 |
| `ER-02` | State-read failure, sentence after the verbatim error message | `Nothing was installed, changed or removed by this render.` | 90 | 57 | 9 |
| `ER-03` | State-read failure, label before the next command | `Next command` | 32 | 12 | 2 |
| `ER-04` | State-read failure, the command itself | `node dist/cli/src/bin.js doctor` | 64 | 31 | 3 |
| `ER-05` | 404 document, h1 | `No such page` | 60 | 12 | 3 |
| `ER-06` | 404 document, one explanation line | `This address does not match a page here.` | 90 | 40 | 8 |
| `ER-11` | Doctor page, h1, served only | `Doctor` | 60 | 6 | 1 |
| `ER-12` | Doctor page, caption under the h1 | `Rows that need repair on this machine.` | 90 | 38 | 7 |
| `ER-13` | Doctor page, last column header | `Next step` | 32 | 9 | 2 |
| `ER-14` | Doctor page, empty state literal | `Nothing to repair` | 60 | 17 | 3 |
| `ER-15` | Doctor page, empty state supporting line | `Nothing has drifted and nothing is missing.` | 90 | 43 | 7 |
| `ER-16` | Doctor page, Next step cell, command template; `{flags}` is `--force` when unproven and `--project` for a project row | `node dist/cli/src/bin.js repair {name} --confirm {flags}` | 90 | 56 | 6 |
| `ER-17` | Doctor page, Next step cell, note under an unproven command | `cannot prove this destination is ours; --force replaces it anyway` | 90 | 65 | 10 |
| `ER-18` | Doctor page, Next step cell, row no lock entry names | `the hub did not install this; move it aside or remove it yourself` | 90 | 65 | 13 |
| `ER-19` | Doctor page, skipped project state, empty state literal | `Project state not checked` | 60 | 25 | 4 |
| `ER-20` | Doctor page, skipped project state, supporting line; `{path}` is the skipped state file | `{path} is missing or untrusted, so this page says nothing about the project.` | 90 | 76 | 13 |

**Notes for the renderer.**

- `ER-04` is the runnable form of the next command. DESIGN section 10.3 writes the same instruction in its prose name for the launcher; the literal is fixed here so that the printed command is one the tree implements, which is the same rule the handoff block follows.
- The failure document carries the error message verbatim, escaped like any other string, and no stack trace: a stack leaks local paths and tells a reader nothing they can act on.
- The doctor page lists repair rows only. A healthy row is not rendered, not counted and not named there, and the phrase `Nothing to repair` is fixed because a reader, a test and a script all look for it.
- The unknown-name document echoes the name it was given, escaped, and prints the closed list of names in one line. Echoing is the point: a caller that sent the wrong name can see which one it sent.

## 11. llms.txt

The machine-readable index, linked from the nav and the footer on every page. It obeys the copy rules: English, no em dash, and the full name of nothing truncated except the handle, which carries a visible ellipsis.

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `LLM-01` | llms.txt, first line | `# installagents` | 64 | 15 | 2 |
| `LLM-02` | llms.txt, line before the list | `Artifacts known to this hub:` | 64 | 28 | 5 |
| `LLM-03` | llms.txt, template for one artifact line | `- [{name}](./a/{name}.html) ({kind}) - {first 12 hex of sha256}...` | 90 | 66 | 9 |

An artifact line links to its card with a site-relative URL beginning `./a/`, so the exported site works from any subpath; the name in the address is percent-encoded and the visible name, kind and digest are data. The default export has no journal line and no journal sitemap entry; an export with `--include-journal` adds `journal.html` to the sitemap. `sitemap.xml` and `robots.txt` carry site-relative addresses for the same reason, and every exported text field passes through the sanitizer.

The per-artifact JSON-LD is data, not copy: its `@context`, `@type` and `identifier` values are serialized from the manifest and no sentence in it is authored here. `catalog.json` and JSON-LD carry no local paths.

## 12. Accessible names for every interactive control

The full set. Every row is a control a reader can reach with the Tab key.

| Control | Where | Element | Accessible name | How the name is supplied |
| --- | --- | --- | --- | --- |
| Skip link | all five pages | `a` | `Skip to content` | visible text |
| Wordmark, links to `/` | all five pages | `a` | `installagents` | visible text |
| Nav link, catalog | all five pages | `a` | `Catalog` | visible text |
| Nav link, matrix | all five pages | `a` | `Installed matrix` | visible text |
| Nav link, index file | all five pages | `a` | `llms.txt` | visible text |
| Nav link, journal | served mode, and exported with --include-journal; first after the wordmark | `a` | `Journal` | visible text |
| Nav link, doctor | served mode only | `a` | `Doctor` | visible text |
| Footer link, index file | all five pages | `a` | `llms.txt` | visible text |
| Primary nav landmark | all five pages | `nav` | `Primary` | `aria-label`; no visible text carries this |
| Hero action | overview | `button` | `Catalog` | visible text |
| Three destination links | overview, section 3 | `a` | `Catalog`, `Installed matrix`, `llms.txt` | visible text |
| Matrix scroll region | installed, below 768px | `region` with `tabindex="0"` | `Installed artifacts` | `aria-label`; no visible text carries this |
| Filter form | catalog, served mode | `form` | `Filter the catalog` | `aria-label`; no visible text carries this |
| Search field | catalog, served mode | `input type="text"` | `Search by name` | `label` element, above the control |
| Kind select | catalog, served mode | `select` | `Kind` | `label` element, above the control |
| Harness select | catalog, served mode | `select` | `Harness` | `label` element, above the control |
| Format select | catalog, served mode | `select` | `Format` | `label` element, above the control |
| Provenance select | catalog, served mode | `select` | `Provenance` | `label` element, above the control |
| Scanned select | catalog, served mode | `select` | `Scanned` | `label` element, above the control |
| Signed select | catalog, served mode | `select` | `Signed` | `label` element, above the control |
| Submit | catalog, served mode | `button type="submit"` | `Show results` | visible text |
| Clear link | catalog, served mode | `a` | `Clear filters` | visible text |
| Result name link, one per row | catalog | `a` | the artifact name | visible text, from the data |
| Pagination link, above 50 rows | catalog | `a` | `Next 50` | visible text |
| Breadcrumb link | artifact card | `a` | `Catalog` | visible text |
| Matrix link, in Local state and in both notices | artifact card | `a` | `Installed matrix` | visible text |
| Catalog link | 404 document, no-entry artifact, unknown name | `a` | `Catalog` | visible text |
| Matrix link, in the empty state | doctor page | `a` | `Installed matrix` | visible text |

Controls that deliberately do not exist, and are not to be added without a script: a menu button in the nav, a copy button beside the command, a repair button on the doctor page, and a sort control on the matrix. The install command, the MCP launch form and the repair commands are text, not controls: they carry no role, no name and no tab stop, and a reader selects them with the browser's own selection.

## 13. Strings in the tree today that this deck replaces

Each of these is emitted by `packages/web/src/render.ts` and none of them survives this deck. DESIGN section 14 carries the full list of divergences; these are the ones that are copy.

| Current string or shape | Where | Replaced by |
| --- | --- | --- |
| `npx installagents add <name>` | `render.ts` artifact page and catalog page | `HND-01`, and nothing at all in the foreign state |
| an em dash between the name and the twelve-character digest | `render.ts` `llmsTxt()` | `LLM-03`, which uses a plain hyphen |
| `yes` and `no` in a `reached` column of the trust table | `render.ts` `artifactPage()` | the eleven phrases in section 7, one per axis per state |
| `Nothing is available to install: the hub knows no artifacts yet.` | `render.ts` `catalogPage()` | `CA-27` |
| the doctor page's lead sentence, which carries an em dash | `render.ts` `doctorPage()` | `ER-12` and the `Next step` column, which names the repair per row |
| `Install into your agent:` | `render.ts` `artifactPage()` | `HND-02` |

## 14. Conflicts this deck creates, and the corrections it makes

1. **The frozen test asserts a string this deck forbids.** `packages/web/tests/render.test.ts` asserts `npx installagents add demo` in two places. The page and the test change in the same commit, and the honest choice is the command that runs (DESIGN section 14, item 4). A test that pins a string this deck replaces must be updated with it, not worked around.
2. **DESIGN section 10.3 names a command as `hub doctor`.** The deck renders `ER-04` instead, because `hub` is the design's prose name for the product rather than a launcher the tree ships. The rule that decides it is DESIGN's own command truth rule, section 8.4.
3. **Two grammar corrections to the axis questions in DESIGN section 9.1.** The scanned question is written there in a form whose subject and verb do not agree; rows `OV-09` and `AX-03` fix the agreement and keep the meaning. The provenance question reads `under what licence` in prose; `OV-08` renders `under which licence`. Both keep the sense and the length. A reviewer who prefers the design's exact wording over its grammar should say so in one place, not in the renderer.
4. **The licence value when a source declares none is `not declared`** (rows `CA-21` and `AX-09`), not a spelling of the word for an unknown, which DESIGN section 13.7 forbids as filler. The words come from the provenance axis's own unfilled state, so the row and the axis agree.
5. **The harness facet shows the registry ids**, because no display name exists in the adapter interface and the matrix column shows the same token.
6. **The artifact command's path is data.** `HND-01` fixes the words and the spacing; the path is the reference the manifest carries, and the source reference is subject to the privacy rule of DESIGN section 8.2 wherever it is a home-relative path.
7. **`docs/DESIGN.md` section 8.6's worked example is illustrative.** Its three counts are not strings and must not be rendered as literal values.
8. **Journal and History are opt-in on an export, and plugin is not a supported kind.** A default export omits the journal page, its nav link, artifact History and its sitemap entry; `--include-journal` restores the canonical validated newest-100 view with the true total. Served mode always carries the journal. The Plugin option, heading, row word and kind filter value are removed; locks declaring `plugin` are refused and unknown kind filters are ignored.
9. **Exported text uses path markers and relative links.** D12 sanitization replaces external absolute paths with `(external path)`, empty or trailing-separator paths with `(path)`, and unparseable URLs with `(external link)`; `llms.txt`, `sitemap.xml`, `robots.txt` and page links are relative to the site root so an export works under a subpath.

## 15. How to check this deck

Each check is mechanical and is meant to run against this file, not to be read.

1. **Dashes and script.** No U+2014, no U+2013, and no Cyrillic code point anywhere in this file or in a rendered string:

   ```bash
   node -e 'const s=require("fs").readFileSync("docs/public-site/copy-deck.md","utf8");for(const[n,re]of[["em dash",/\u2014/],["en dash",/\u2013/],["Cyrillic",/[\u0400-\u04FF]/]])console.log(n,s.match(re)?"FOUND":"none")'
   ```

2. **The hero budget.** Row `OV-01` is at most 8 words and at most 52 characters. Row `OV-02` is at most 20 words and at most 110 characters. Both counts stand in the Wd and Ch columns.
3. **Every row is inside its cap.** No `Ch` value exceeds its `Cap` value, and the two counts are recomputable from the String cell by splitting on whitespace and counting code points:

   ```bash
   node -e 'const t=require("fs").readFileSync("docs/public-site/copy-deck.md","utf8").split("\n");let bad=0,n=0;for(const l of t){const m=l.match(/^\| `((?:CHR|TIT|OV|IN|CA|AR|HND|AX|ER|EX|DR|LLM)-\d\d)` \| [^|]+ \| `([^`]*)` \| (\d+) \| (\d+) \| (\d+) \|$/);if(!m)continue;n++;const ch=[...m[2]].length,wd=m[2].split(/\s+/).filter(Boolean).length;if(+m[4]!==ch||+m[5]!==wd||ch>+m[3]){bad++;console.log("row",m[1],"cap",m[3],"chars",ch,"words",wd)}}console.log("rows "+n+", rows outside their cap or miscounted: "+bad)'
   ```

   The last run of it reports `rows 178, rows outside their cap or miscounted: 0`.
4. **Every control has a name.** The control list in section 12 is complete for the four pages, and each name in it appears as a visible string in the page sections or is one of the three landmarks labelled by `aria-label`.
5. **No capability that the README and the spec do not state.** Every claim in a string traces to `README.md` or to the spec, and the four claims spec section 10 forbids appear nowhere.
6. **The banned tokens.** The gate's own pattern runs over this file and over every emitted string, and this file is written so that the pattern finds nothing in it.

## 16. CLI diagnostics and export handoff (not page copy)

These strings are printed to the terminal by the CLI, not rendered into a page, and they are
normative here for the same reason as the served-only rows: a reader meets them in the same
vocabulary. Counts follow the rule above. The doctor CLI rows `DR-01` to `DR-11` are emitted by
the core doctor command; the served web doctor page is not wired to them and still renders
`ER-16` and the install command for a proven row (DESIGN section 8.5 records the measured
divergence).

| ID | Where it appears | String | Cap | Ch | Wd |
| --- | --- | --- | --- | --- | --- |
| `EX-01` | Export preview, output line, no existing output | `no existing output; a new directory will be created` | 90 | 51 | 9 |
| `EX-02` | Export preview, output line, existing empty directory | `the existing empty directory will be used` | 90 | 41 | 7 |
| `EX-03` | Export preview, output line, verified owned output without --replace | `existing output verified as an installagents export and will be replaced` | 110 | 72 | 11 |
| `EX-04` | Export preview, output line, any existing non-empty output with --replace | `the existing tree will be moved wholesale to backup and replaced; contents not enumerated` | 140 | 89 | 14 |
| `EX-05` | Export preview or export, foreign, edited, legacy or unregistered non-empty output without --replace | `export output is not owned by installagents or does not match its verified manifest; use export --replace to move it wholesale to backup` | 200 | 136 | 23 |
| `EX-06` | Export preview or export, refused outDir overlapping a hub-private path | `refusing to export into a hub-private path or one of its parents/children: {target}` | 120 | 83 | 13 |
| `EX-07` | Export preview or export, refused outDir equal to or above a home or project root | `refusing to export over a home or project root: {target}` | 120 | 56 | 10 |
| `EX-08` | Export, missing --out | `export needs --out <dir>: the site is written there, never ./dist by surprise` | 120 | 77 | 13 |
| `EX-09` | Export, OS approval refused because the plan digest changed | `the plan changed since it was previewed; rerun the command to preview the current plan` | 120 | 86 | 15 |
| `EX-10` | Export, OS approval without a previewed plan | `approval needs the previewed plan; run export again to preview` | 100 | 62 | 10 |
| `EX-11` | Export, success line | `exported {count} files to {outDir}` | 90 | 34 | 5 |
| `EX-12` | Export preview, first plan line | `plan: export {scope} to {outDir}` | 90 | 32 | 5 |
| `EX-13` | Export preview or export, symlink or non-directory output | `export output must be a real directory` | 90 | 38 | 7 |
| `EX-14` | Stale writer lock after a crash, retry guidance | `the {scope} writer lock at {path} belongs to a dead writer (pid {pid}, started {started}); to clear it, then retry, run: {command}` | 180 | 130 | 22 |
| `EX-15` | Manual unlock, holder still alive | `refused to unlock {scope} scope: the writer lock at {path} holder pid {pid} is still running; it was left intact` | 180 | 112 | 20 |
| `EX-16` | Manual unlock, unreadable or unknown owner | `refused to unlock {scope} scope: the writer lock at {path} has an unreadable or unknown owner ({reason}); it was left intact; inspect it by hand, then retry` | 200 | 156 | 27 |
| `EX-17` | Manual unlock, break file already held | `another unlock is already in progress for {scope} scope; if no unlock is running, inspect and remove {breakPath} by hand, then retry` | 180 | 132 | 22 |
| `EX-18` | Manual unlock, writer changed during unlock | `the writer lock changed while unlocking; the quarantined file is at {quarantine}; inspect it by hand` | 140 | 100 | 16 |
| `EX-19` | Manual unlock, break file cannot be created | `cannot create the unlock break at {breakPath}: {message}` | 140 | 56 | 8 |
| `EX-20` | CLI write, native OS approval cancelled | `OS approval was cancelled; no new changes were applied` | 80 | 54 | 9 |
| `EX-21` | CLI write, native OS approval timed out | `OS approval timed out; no new changes were applied` | 80 | 50 | 9 |
| `EX-22` | CLI write, native OS approval unavailable (no graphical dialog or unsupported platform) | `OS approval is unavailable; no new changes were applied` | 80 | 55 | 9 |
| `EX-23` | CLI write, native OS approval failed | `OS approval failed; no new changes were applied` | 80 | 47 | 8 |
| `DR-01` | Doctor CLI, provable user-scope drift or missing row | `run repair {name} --confirm` | 90 | 27 | 4 |
| `DR-02` | Doctor CLI, unproven user-scope skill drift or missing row | `run repair {name} --confirm --force` | 90 | 35 | 5 |
| `DR-03` | Doctor CLI, provable project-scope drift or missing row | `run repair {name} --confirm --project` | 90 | 37 | 5 |
| `DR-04` | Doctor CLI, unproven project-scope skill drift or missing row | `run repair {name} --confirm --force --project` | 90 | 45 | 6 |
| `DR-05` | Doctor CLI, unproven user-scope MCP server row | `installagents repair {name} --force --confirm` | 90 | 45 | 5 |
| `DR-06` | Doctor CLI, unproven project-scope MCP server row | `installagents repair {name} --force --confirm --project` | 90 | 55 | 6 |
| `DR-07` | Doctor CLI, second line after an unproven row | `cannot prove {path} is ours - the hub cannot prove the destination is its own; --force replaces it anyway` | 160 | 105 | 19 |
| `DR-08` | Doctor CLI, skill row the store cannot replay | `the store cannot replay its tree; reinstall it from a source` | 120 | 60 | 11 |
| `DR-09` | Doctor CLI, server row the store cannot replay, files are data | `the store cannot replay {name}; reinstall {name} from the original source with installagents install --force --confirm after removing any unowned manual entry, or manually remove {name} from {files}` | 300 | 198 | 28 |
| `DR-10` | Doctor CLI, project server entry unclaimed or claim mismatch, files are data | `the entry is unclaimed or its signed claim does not match; reinstall {name} from the original source with installagents install --force --confirm after removing any unowned manual entry, or manually remove {name} from {files}` | 300 | 225 | 34 |
| `DR-11` | Doctor CLI, server row with no stored entry | `the entry is unclaimed; reinstall {name} from the original source with installagents install --force --confirm after removing any unowned manual entry, or manually remove {name} from the config file` | 320 | 198 | 29 |

**Export handoff and recovery notes.**

- `installagents export --out <dir>` prints the preview first and exits `5` until `--confirm` is
  passed. `--confirm` only requests the native OS approval dialog at action time; it never
  authorizes a write by itself. The dialog shows a concise action summary and the full plan
  digest, and the hub rechecks the digest under the writer lock before exporting. The preview
  lists the plan digest and every file the export will write; a changed plan between preview and
  approval is refused with `EX-09`.
- Every CLI write run with `--confirm` and every MCP write tool asks for the native OS approval
  dialog at action time. Planning is recovery-first: an interrupted transaction already on disk
  is recovered before the prompt and the preview carries a recovery note. Cancelled, timed out,
  unavailable and failed dialogs fail closed. A denial applies no new changes to installed
  targets, lock, state or store content and appends no journal success event. On the CLI a denial
  exits `5` and prints `EX-20` to `EX-23`; on MCP a denial
  records only the refusal journal entry (verb `refusal`, artifact name, targets, scope) and
  returns `needsConfirmation` with the preview, plan and approval reason. If the state root is
  fresh, the refusal creates nothing. Planning an export may create hub-private lock or state
  bookkeeping; a refused export writes no export files. An unavailable dialog covers a platform
  with no graphical dialog and a platform the hub does not support. A plan whose digest changed
  is refused without applying new changes to installed targets or writing export files. There
  are no persistent grants and no `authorize` command; a legacy
  `grant.json` or `projects/*.json` file is inert, never read as authority and never deleted
  automatically. OS approval is not a boundary against code running as the same OS user.
- Ownership comes from the hub-private registry at `~/.installagents/exports/registry.json` and
  the per-file manifest inside the exported tree. Without `--replace`, a new or empty directory
  is accepted, a registered owned export is verified and every file hashed before replacement
  (`EX-03`), and any other non-empty tree, including a legacy export without a registry entry, is
  refused with `EX-05` without reading its file contents.
- With `--replace`, preview states `EX-04` for any existing non-empty output, owned or foreign:
  the old tree is moved wholesale to backup and replaced, its contents are never enumerated,
  read, hashed or listed. The refusal rules `EX-06` and `EX-07` apply with and without `--replace`.
- The journal is opt-in: only `--include-journal` writes `journal.html` and `journal.jsonl` and
  adds the Journal nav link and artifact History. A default export writes neither file.
- Nested output directories are created as needed. If an export is interrupted, the next export
  or console run recovers from the write-ahead marker before reading state: it restores an
  interrupted swap or removes a stage and the directories it created, including a parent created
  before the marker was updated (tracked conservatively as not yet created, so recovery leaves a
  surviving empty parent in place rather than removing a directory someone else may now use).
- A crashed writer leaves a stale writer lock. `node dist/cli/src/bin.js unlock` clears the user
  lock and `node <clone>/dist/cli/src/bin.js unlock --project`, run in the project directory, clears the
  project lock, refusing a live or unknown owner and
  holding the exact break file `<stateRoot>/lock.json.writer.unlock` while it works. If an unlock
  itself crashed and the break file remains, `EX-17` names it: inspect that no unlock is running,
  remove that exact break file by hand, then retry the unlock and then the export. The next
  export after unlock recovers the interrupted export before taking its snapshot.
- `EX-14` through `EX-19` are the lock and unlock diagnostics a reader acts on; exit `5` means
  the hub needs a human decision or repair, not that the requested write was applied.
