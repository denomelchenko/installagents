# DESIGN.md

The normative design contract for the **installagents public catalog**: the pages rendered by
`packages/web/src/render.ts` and written or served by `packages/cli/src/site.ts`.

| | |
| --- | --- |
| Status | normative. Where this document and a rendered page disagree, the page is the defect, or this document is, and the difference goes to `docs/agents/AGENT-DEFECTS.md` |
| Surface | public catalog (`hub export`, GitHub Pages) and the local console (`hub serve`, loopback), which share one renderer and therefore one visual system |
| Audience | the implementing agent, the reviewing evaluator, and the person who owns the name and the palette |
| Revision measured | HEAD `daacae7` plus the working tree of 2026-10-16 19:11, node `v24.19.0` |
| Written against | `docs/superpowers/specs/2026-10-14-agents-mcp-site-design.md` section 3, section 4, section 6 criteria 5, 6, 8, 10, section 10 and 10.1; the P1 plan `docs/superpowers/plans/2026-10-15-p1-core-and-agent-path.md` Task 10 and Global Constraints; `design/PROPOSAL.md` section 5.1 and 5.3 |

### Where the sibling design artefacts live

`design/` is closed to agents: commit `ea69daf` records the owner's ruling that the design work runs
in a parallel session, so no agent writes under `design/` until the owner says that work is done
(`docs/agents/AGENT-DECISIONS-PENDING.md`). The artefacts that carry this document's values therefore
live under `docs/`, and every consumer must use these paths:

| Artefact | Path | What it carries |
| --- | --- | --- |
| This document | `docs/DESIGN.md` | the normative contract: tokens, type, space, shape, page map, components, states, copy rules |
| Visual styleguide | `docs/styleguide.html` | the rendered proof of the tokens and components of this document |
| Copy deck | `docs/public-site/copy-deck.md` | every visible string, per page, inside the budgets of section 8.6 and the rules of section 13 |
| Brand guidelines | `docs/brand-guidelines.md` | the voice, the name policy and the claim boundaries of section 13 |

A reference to `design/` anywhere in this document is a citation of an existing source, never a write
path.


Words are used as `CONTEXT.md` defines them: artifact, harness, install target, materialization,
drift, trust axis, provenance. "MUST" and "MUST NOT" mark a rule a reviewer can check on the
rendered page.

---

## 1. Design Read

**Reading this as: a public artifact catalog for two readers at once, a developer choosing a skill
or MCP server and an agent crawling the same pages, in a dark technical register whose spine is
evidence rather than decoration, leaning toward a dependency-free system of CSS custom properties
over native HTML elements, with one accent, one radius rule, and no webfont.**

Consequences, all of them normative elsewhere in this document:

- The reader arrives with a question ("what is this, who made it, has anyone checked it") and the
  page answers with evidence instead of adjectives.
- The agent arrives with a crawler and a context budget: `llms.txt`, stable URLs, JSON-LD per
  artifact, and text that survives being read out of order (section 8).
- The page carries no persuasion device this product cannot back with data (section 13).

## 2. Dials

| Dial | Value | Why this value and not the neighbouring one |
| --- | --- | --- |
| `DESIGN_VARIANCE` | **6** | Not 8 or 9: the surface is read in a hurry by a person comparing artifacts, and decoration that varies the composition per page costs comprehension. Not 3 or 4: the same reader has seen a hundred admin tables, and a catalog that looks like a generic dashboard reads as a commodity installer, which section 10 of the spec explicitly says we are not. The variance lives in three places only: the asymmetric hero (an 8 of 12 column copy block, 4 columns of white space, no centred composition), the trust axis rows on the artifact card, and the matrix's status marks. |
| `MOTION_INTENSITY` | **3** | Not 1: a link, a button and a focus ring need a state change a reader can see happen; two durations and no more. Not 5 or above: every moving element competes with the evidence a reader is meant to be reading, and this surface is also read by an agent, for which motion is noise. The budget is one authored moment (the handoff block, section 8.4) and state transitions; no entrance animation ships at all. |
| `VISUAL_DENSITY` | **5** | The middle, because one renderer serves two page classes with opposite needs: the installed matrix is a data table and wants density, the artifact card is a reading surface and wants air. The spec gives the local console 7 of 10 and the public catalog 4 of 10; since Q11 fixes one renderer, five is the only honest single number. Density is therefore spent per component, not per page: the matrix spends `--space-3` of cell padding on a 16px/26px name cell, and the card spends `--space-4` on its reading rows. Neither row height is declared as a constant, because a row's height is what its content makes it and a second number claiming otherwise would be a second thing to keep true (corrected 2026-10-16; see the note closing section 6). This is the only permitted deviation between the console and the catalog, and it is a component choice, not a page-level re-theme. |

## 3. Constraints this document cannot break

These are harder than any preference below. A rule that contradicts one of them is wrong and is
rewritten, not enforced.

1. **No build step at run time** (P1 plan, Global Constraints line 20). The renderer emits HTML by
   string concatenation. There is no Tailwind, no shadcn/ui, no component framework, no bundler, and
   no new runtime dependency. Styling is one authored `.css` file that the renderer inlines into a
   `<style>` element or links with `<link rel="stylesheet">`; its tokens are CSS custom properties.
   Both delivery paths are one artefact: the same file must work inlined and linked.
2. **Zero network calls without an explicit user command** (spec Q17). No webfont link, no CDN, no
   analytics, no favicon service, no `<script>` in any emitted page, no `<img>` that points off the
   site. The only network request a page makes is the one the browser makes for the page itself and
   the stylesheet when it is linked.
3. **The two named faces are not installed on the machine this document was measured on.** Checked
   2026-10-16 by listing `/Library/Fonts`, `/System/Library/Fonts` and `~/Library/Fonts`: no
   JetBrains Mono, no IBM Plex. The type specification resolves through a local stack and degrades
   in the open (section 5.1).
4. **The confirmed palette does not churn.** `#22c55e` 7.83:1 on `#0f172a`, body `#f8fafc` 17.06:1,
   muted `#94a3b8` 6.96:1, drift `#ef4444` 4.74:1 are confirmed values and stay. The one measured
   defect this document corrects is the border `#475569` (2.36:1 on the page ground, 1.93:1 on the
   raised ground), which fails the WCAG 2.2 AA non-text requirement of 3:1 for a boundary that
   carries information. Section 4.3 replaces it.
5. **One accent.** `#22c55e` is the only accent and carries the brand and the primary call to
   action. Red `#ef4444` is a status colour only, and an unreached trust axis is never red, because
   "the source states nothing" is not an error (section 9.4).
6. **No single trust badge.** The artifact card renders four axes as four separate elements, each
   with its own evidence string. Nothing on any page summarises them (section 9).

## 4. Colour

### 4.1 How every ratio in this document was produced

All ratios are WCAG 2.x contrast ratios, computed from the sRGB hex values with the standard
relative-luminance formula (linearize each channel, then `0.2126 R + 0.7152 G + 0.0722 B`, then
`(L1 + 0.05) / (L2 + 0.05)`). They are reproducible from the hex values alone, which is the point of
writing them down. Two grounds ship, and nothing else:

| Ground token | Value | Where it is used |
| --- | --- | --- |
| `--surface-page` | `#0f172a` | the document background, table rows, prose |
| `--surface-raised` | `#1e293b` | cards, the handoff block, the trust axis rows, the catalog result rows |

Every text and border pairing below is measured against **both** grounds, because the same token is
used on both and a rule that only holds on one of them is not a rule. A third surface (for example
`#334155`) is not permitted: `#334155` measures 1.72:1 on the page ground and anything drawn on it
would have to be re-measured.

### 4.2 The full semantic token table

`must` is the WCAG 2.2 AA threshold for the token's role: 4.5:1 for text below 24px (or 18.66px
bold), 3:1 for non-text boundaries and marks (1.4.11) and for large text.

| Semantic token | Value | Role | On `--surface-page` | On `--surface-raised` | Must | Passes |
| --- | --- | --- | --- | --- | --- | --- |
| `--text-primary` | `#f8fafc` | body, headings, state words, command text | 17.06:1 | 13.98:1 | 4.5 | yes |
| `--text-secondary` | `#cbd5e1` | lead paragraph, digests, values a reader compares | 12.02:1 | 9.85:1 | 4.5 | yes |
| `--text-muted` | `#94a3b8` | captions, axis names, meta, table headers, 13px evidence text | 6.96:1 | 5.71:1 | 4.5 | yes |
| `--cta-bg-disabled` | `--surface-raised` | the fill of an inert control | not text | not text | 3 | yes |
| `--cta-fg-disabled` | `--text-muted` | the label of an inert control | 6.96:1 | 5.71:1 | 4.5 | yes |
| `--cta-border-disabled` | `--border-separator` | the boundary of an inert control | 4.09:1 | 3.35:1 | 3 | yes |
| `--text-on-accent` | `#0f172a` | the label on the accent fill, and text inside a selection | 7.83:1 on `--accent`, 5.42:1 on `--accent-hover` | same | 4.5 | yes |
| `--accent` | `#22c55e` | links (text), the primary call to action (fill), the focus ring | 7.83:1 | 6.42:1 | 4.5 as text, 3 as ring | yes |
| `--accent-hover` | `#16a34a` | call to action fill on hover and on active. Never text | 5.42:1 | 4.44:1 | 3 as a fill against the ground | yes as a fill; the 4.44:1 on the raised ground is why it is never text |
| `--border-separator` | `#6b7a90` | table row rules, panel and block outlines. **Corrected border** | 4.09:1 | 3.35:1 | 3 | yes |
| `--border-input` | `#94a3b8` | the boundary of every text input and select. **Corrected border** | 6.96:1 | 5.71:1 | 3 | yes |
| `--border-status-healthy` | `#22c55e` | the boundary and the mark of a settled state (symlink, copy, a reached axis) | 7.83:1 | 6.42:1 | 3 | yes |
| `--border-status-drift` | `#ef4444` | the boundary and the mark of drift, of a missing row, of a failed format check | 4.74:1 | 3.89:1 | 3 | yes |
| `--border-status-unreached` | `#94a3b8` | the boundary and the mark of an unreached axis, and of a foreign row | 6.96:1 | 5.71:1 | 3 | yes |
| `--status-healthy` | `#22c55e` | the fill of a settled mark only. Never text | 7.83:1 | 6.42:1 | 3 | yes |
| `--status-drift` | `#ef4444` | the fill of a drift mark, and drift text on the page ground only | 4.74:1 | 3.89:1 | 4.5 as text, 3 as mark | yes as text on the page ground, 3.89 as a mark on the raised ground |
| `--status-drift-text` | `#f87171` | drift text wherever the ground is `--surface-raised` | 6.45:1 | 5.29:1 | 4.5 | yes |
| `--status-unreached` | `#94a3b8` | the boundary and mark of "the source states nothing" | 6.96:1 | 5.71:1 | 3 | yes |
| `--focus-ring` | `#22c55e` | every focus ring, drawn outside the control with a 2px offset (section 11.2) | 7.83:1 | 6.42:1 | 3 | yes |

`--status-drift-text` is an addition, not a change: drift text placed on a raised ground with
`#ef4444` measures 3.89:1, below the 4.5:1 that a 16px word needs, and a design that ignores that
number is a design that fails AA on the one status the product is built around.

### 4.3 The corrected borders, and why these values

`#475569` is the value the spec's palette and the current renderer carry, and it is the measured
defect this document exists to fix. Because a separator or an input boundary is information a reader
uses to tell one thing from another, it must clear 3:1 (WCAG 2.2 AA, 1.4.11).

| Candidate | On `--surface-page` | On `--surface-raised` | Verdict |
| --- | --- | --- | --- |
| `#475569` (the current value) | 2.36:1 | 1.93:1 | rejected: below 3:1 on both grounds |
| `#64748b` (the next ramp step up) | 3.75:1 | 3.07:1 | rejected: passes, but 2.3 percent above the floor leaves no headroom for a future surface step |
| `#6b7a90` (authored step) | 4.09:1 | 3.35:1 | **adopted** as `--border-separator` and `--border-status-unreached` is kept at `#94a3b8` |
| `#94a3b8` | 6.96:1 | 5.71:1 | **adopted** as `--border-input` and `--status-unreached` |

So: `--border-separator` = `#6b7a90` (4.09:1 page, 3.35:1 raised), `--border-input` = `#94a3b8`
(6.96:1 page, 5.71:1 raised), and the status border is the state colour itself at the values in the
table above, the weakest of which is `--border-status-drift` at 3.89:1 on the raised ground. The
input boundary is deliberately one ramp step brighter than the separator: a control the reader can
act on outranks a rule between two rows.

`#6b7a90` is an authored primitive, not a Tailwind step. It sits between `slate-500` `#64748b` and
`slate-400` `#94a3b8` because both neighbours are unusable for this role: the one below fails, the
one above is a text colour.

The table above carries a fourth group the surface earns by existing: the disabled treatment, added
2026-10-16 and authored by `visual-studio`, who recorded it as an addition rather than folding it
into the contract unannounced. Nothing in this document previously specified a disabled state, and
the brief for the styleguide required one, because a control set that shows only its happy states is
not a control set. An inert control is `--surface-raised` with a `--text-muted` label and a
`--border-separator` boundary; it is never an opacity fade, because fading the fill drags semantics
below the 3:1 non-text floor and leaves a boundary a reader cannot see.

### 4.4 Colour lock

- Green is the accent and nothing else. It appears as: a link's text colour, the primary call to
  action's fill, the focus ring, and the mark of a settled state. It is never a heading colour, never
  a background field for a whole section, never a gradient.
- Red is status and nothing else. It appears as: the drift mark and word, the missing mark and word,
  a failed format check, and the error presentation. It is never a call to action, never a link,
  never decoration. An unreached axis, an unrun scan and an unstated signature are **never** red.
- Colour never carries a state alone (WCAG 1.4.1). Every colour-coded state also carries a word: the
  matrix prints `symlink`, `copy`, `missing`, `drift`; each trust axis prints its state word
  (section 9.3).
- A hover state does not change a link's colour. `#16a34a` as text on the raised ground measures
  4.44:1, below the 4.5:1 a link needs, so the hover state is carried by the underline changing from
  1px to 2px at a 3px offset, and by nothing else.

### 4.5 Rejected values, with their measurements

Kept here so the same argument is not had twice.

| Value | Pairing | Measured | Why it is not in the palette |
| --- | --- | --- | --- |
| `#475569` | on `#0f172a` / on `#1e293b` | 2.36 / 1.93 | below the 3:1 non-text floor |
| `#334155` | on `#0f172a` | 1.72 | it is not a boundary; it is a third surface that would break the two-ground rule |
| `#15803d` | `#0f172a` text on it | 3.56 | below 4.5 for a 16px button label, so there is no third green step; the pressed state reuses the hover fill |
| `#f8fafc` | on `#22c55e` | 2.18 | white on the accent fails; the button label is `--text-on-accent` |
| `#16a34a` | as text on `#1e293b` | 4.44 | below 4.5; this is why a link's hover state is not a colour change |
| `#ef4444` | as text on `#1e293b` | 3.89 | below 4.5; `--status-drift-text` replaces it on raised grounds |

### 4.6 What the primitives are

The three-layer split is deliberate (primitive, semantic, component) because the palette is a
commitment and the roles are the design: `slate-900 #0f172a`, `slate-800 #1e293b`,
`slate-700 #334155`, `slate-500 #64748b`, `slate-450 #6b7a90` (authored), `slate-400 #94a3b8`,
`slate-300 #cbd5e1`, `slate-50 #f8fafc`, `green-500 #22c55e`, `green-600 #16a34a`,
`green-700 #15803d` (measured and unused), `red-500 #ef4444`, `red-400 #f87171`. A component
references a semantic token, never a primitive: `--cta-bg: var(--accent)`, never
`--cta-bg: #22c55e`. A raw hex inside a component rule is a defect.

## 5. Type

### 5.1 Faces, and the honest degradation

Both named faces are absent on the machine this document was measured on (section 3.3), so the spec
is written as a stack that resolves to whichever face is present and never lies about it:

| Role | Stack, in order |
| --- | --- |
| Prose | `"IBM Plex Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif` |
| Data | `"JetBrains Mono", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "Liberation Mono", monospace` |

Measured on this machine: `ui-monospace` and `system-ui` resolve through the platform font files
`/System/Library/Fonts/SFNSMono.ttf` and `/System/Library/Fonts/SFNS.ttf` (both present), with
`Menlo.ttc` present as the next step. Neither named face resolves here.

Rules that make the degradation honest rather than accidental:

1. No `@font-face` may declare a `url()`. A face is reached by naming it in the stack, or by an
   `@font-face` whose `src` holds only `local()` entries. This is not a style preference: a `url()`
   is a network call, which Q17 forbids.
2. No layout may depend on a face being present: no fixed-height text box, no column width in `ch`
   for prose, no icon font, no glyph that exists only in one face.
3. Metrics are not faked. If a future revision self-hosts a subsetted face as a local file, that is
   an owner decision recorded in section 15, and it must ship with the file, not with a `url()`.
4. A reader whose machine has IBM Plex Sans installed gets IBM Plex Sans. A reader whose machine has
   neither gets the platform sans. Both are correct renderings of this specification.

### 5.2 The scale

One modular scale, ratio **1.250** (a major third), base **16px**. Values are computed as
`16 x 1.25^n`, shipped as whole pixels, and no other size may appear anywhere on the site.

| Step | Computed | Shipped | Deviation | Line height | Where it is legal | Tracking |
| --- | --- | --- | --- | --- | --- | --- |
| -1 | 12.80px | 13px | +1.6 percent | 20px (1.54) | axis names, captions, table headers, evidence text, mono data, meta lines | 0 |
| 0 | 16px | 16px | 0 | 26px (1.63) | body prose, state words, link text, command text | 0 |
| 1 | 20.00px | 20px | 0 | 30px (1.50) | the hero subtext, a catalog row's title, the lead paragraph | 0 |
| 2 | 25.00px | 25px | 0 | 32px (1.28) | section headings (`h2`) | -0.01em |
| 3 | 31.25px | 31px | -0.8 percent | 38px (1.23) | page titles (`h1`) on the matrix, catalog and artifact pages; the overview `h1` below 768px | -0.02em |
| 4 | 39.06px | 39px | -0.2 percent | 46px (1.18) | the overview `h1` from 768px to 1023px | -0.02em |
| 5 | 48.83px | 49px | +0.3 percent | 54px (1.10) | the overview `h1` at 1024px and above only | -0.02em |

There is no step 6. The largest type on the site is 49px, which is under the 96px display ceiling and
keeps every heading inside the hero viewport budget of section 8.1. Tracking stops at -0.02em, inside
the -0.04em floor.

### 5.3 Type rules

1. **Measure.** Prose is capped at 68 characters per line. This is a hard cap: the text column is
   `min(100%, 68ch)` inside a 1120px container, so a wide viewport buys white space, not longer
   lines.
2. **Mono is for transcription, not for flavour.** Monospace is legal for: a command line, a digest,
   a path, a file name, a version string, a licence identifier, and numerals that a reader compares
   column-wise. It is illegal for: headings, body prose, axis names, state words, link labels. The
   current renderer's `.mono` on a state word is corrected by this rule.
3. **Numerals.** Any table cell, count or state line that a reader compares uses
   `font-variant-numeric: tabular-nums`.
4. **Weight.** Two weights only: 400 and 600. Headings at step 3 and above are 600; body and data are
   400. No 700, no 300.
5. **Links** are underlined in `--accent`, with `text-underline-offset: 3px` and
   `text-decoration-thickness: 1px` (2px on hover only). Colour is never the only marker of a link.
6. **No italics** ship anywhere in the interface.

## 6. Space

One scale, base **4px**. Every margin, padding and gap is one of these nine steps; an ad-hoc pixel
value is a defect.

| Token | Value | Typical use |
| --- | --- | --- |
| `--space-1` | 4px | the gap between an axis mark and its label |
| `--space-2` | 8px | inside a control, between a label and its value |
| `--space-3` | 12px | the gap between stacked axis rows, the cell padding in the compact matrix |
| `--space-4` | 16px | paragraph spacing, the padding of a catalog row, the reading cell padding |
| `--space-6` | 24px | between blocks inside a section, the page gutter below 768px |
| `--space-8` | 32px | the gap between a heading and the block after it, the page gutter at 768px and above. It is a gap and a gutter value, not a row height: a matrix row is not this number and cannot be, see the correction below |
| `--space-12` | 48px | between sections below 768px, the reading row height of the artifact card |
| `--space-16` | 64px | between sections from 768px to 1023px, the hero's top padding |
| `--space-24` | 96px | between sections at 1024px and above |

Two rhythm rules, both checkable on the rendered page:

1. The space above a heading is one step larger than the space below it. A heading is never centred
   in equal space.
2. The hero's top padding is 64px at every width. It is never more: a hero that floats halfway down
   the viewport reads as a layout fault, not as luxury.

*Correction 2026-10-16, from a measurement rather than a reading.* This section and section 2 both
described the matrix's compact row as 32px, and that was never reachable. At 1440px the verifier
measured a row at 51px, decomposing as a 26px content box (one 16px/26px line) plus 12px of cell
padding twice plus a 1px rule, and the last row at 50.5px because it drops the rule. Two cells of
`--space-3` plus a rule already spend 25px before any text is drawn, so 32px was impossible, and
`td { height: 32px }` has no effect at any width. The row height is therefore what its content
makes it, not a number this document declares, and the density claim in section 2 stands on the
cell padding and the line height rather than on a row constant.

## 7. Shape and elevation

One radius scale for the whole page, three values, and the rule that selects between them:

| Token | Value | Applies to |
| --- | --- | --- |
| `--radius-container` | 12px | anything whose corner encloses a region a reader reads: cards, panels, the handoff block, a trust axis row, a catalog row, the table's scroll region |
| `--radius-control` | 8px | anything a reader acts on: buttons, text inputs, selects, the skip link |
| `--radius-mark` | 1px | any indicator 16px or smaller: the 10px status squares, so they stay square instead of becoming circles |

The stated rule: **radius follows the element's role, not its size.** An element that is read takes
12px, an element that is pressed takes 8px, an indicator smaller than 16px takes 1px. Table cells and
rules take 0. Nothing on the site is a pill (a radius of 999px or the "full" keyword is banned), and
no fourth value may be introduced.

**Elevation is declared once, as a border.** No `box-shadow` ships anywhere; depth is carried by the
two grounds and a 1px `--border-separator`. A card that needs a shadow is a card that has not decided
what it is.

## 8. Layout and page map

Container 1120px, centred, gutters from section 6. A 12-column grid at 1024px and above, 6 columns
from 768px, one column below. Every page has: one `h1`, one `<main id="content">`, a skip link as the
first focusable element, and a footer. Every page's DOM order equals its reading order.

Site-wide chrome, identical on all four pages:

- **Nav** (one line, 64px tall while the five nav anchors fit; below that width it wraps to a second
  line and the bar grows to 76px, measured on 2026-10-24: 64px at 1440, 76px at 485 and 390): the
  wordmark `installagents` as a link to `/`, then the links `Catalog`, `Installed matrix`, `llms.txt`,
  and, in served mode only, `Doctor`. Below 768px the nav keeps the wordmark and the same links in one
  wrapping row rather than collapsing them into a menu; there is no hamburger, because there is no
  script to open one.
- **Footer**: one line: `Apache-2.0` and the sentence `No analytics, no cookies, no network calls.`
  plus the `llms.txt` link. No version number, no build stamp, no copyright year.

One label per destination: the label `Catalog` is used for the catalog page in the nav, in the
hero's primary call to action, and in the footer. Two different verbs for one destination is a
defect.

**Page names are a closed vocabulary.** One dispatcher renders all five pages from one name and one
data object, and the name is the unit a caller and a route share:

| Name | Page | Written by `hub export` | Served at |
| --- | --- | --- | --- |
| `overview` | 8.1 | yes, as `index.html` | `/` |
| `installed` | 8.2 | yes, as `installed.html` | `/installed.html` |
| `catalog` | 8.3 | yes, as `catalog.html` | `/catalog.html` |
| `artifact` | 8.4 | yes, one page per entry, as `a/<name>.html`, plus `a/<name>.json` | `/a/<name>.html` |
| `doctor` | 8.5 | **no** | `/doctor.html` |

The doctor page is served only, and that is a rule with a reason: repair acts on the machine the page
is read from, and a published doctor page would name the publisher's drift and offer actions a reader
cannot take. The exported site is the four public pages plus `llms.txt` and the per-artifact JSON
data. An unknown page name is not a crash and not a redirect: the dispatcher renders a complete
document whose `h1` states the name it was given, escaped, and whose body prints the list of names it
knows, in one line: `overview, installed, catalog, artifact, doctor`.


### 8.1 Overview (`index.html`, served at `/`)

The page that answers "what is this and where do I start" in one viewport.

Section order, and nothing else:

1. **Hero** (top padding 64px). Exactly four text elements, in this order:
   - `h1`: the promise, step 5 at 1024px and above, step 4 at 768px to 1023px, step 3 below 768px.
   - Subtext: one paragraph at step 1, `--text-secondary`.
   - State line: one line at step -1 in mono with tabular numerals, `--text-muted`: the count of
     artifacts, harnesses and drifted rows, for example `14 artifacts, 7 harnesses, 1 drifted`. It
     is one line of running text, never three big numbers with small labels, never a card, never
     accented.
   - Action row: one button, label `Catalog`, accent fill, `--text-on-accent` label, `--radius-control`,
     44px tall. One primary action only; there is no secondary link in the hero.
   The hero occupies 8 of 12 columns and is left aligned. The remaining 4 columns are white space at
   1024px and above. A centred hero is not permitted.
2. **The four axes** (`h2`): a definition list that explains, in the reader's words, what each axis
   answers and what counts as evidence for it. This section does not use the trust axis component
   (section 9); it defines the vocabulary the component then uses.
3. **Where to go next** (`h2`): three links with one line each, `Catalog`, `Installed matrix`,
   `llms.txt`. This is wayfinding for a human and a cheap map for a crawler.
4. **Footer.**

States: with zero artifacts the state line reads `0 artifacts, 0 harnesses, 0 drifted`; the rest of
the page renders unchanged, because an empty catalog is not an error state on this page (the
catalog page carries the action).

### 8.2 Installed matrix (`installed.html`)

The page that answers "what is on this machine, where did it land, what drifted".

1. `h1`: `Installed`.
2. One caption line at step -1, `--text-muted`, naming the mode:
   - served: `Read from this machine's harness roots.`
   - exported: `A snapshot taken by the machine that exported this site.`
   This line is not optional: the same table means different things in the two modes, and a reader
   who cannot tell them apart is being misled.
3. The table. Columns, in this order: `Artifact` (`--text-primary`, 16px, prose face), `Harness`,
   `State`, `Origin`, `Path` (mono 13px, `overflow-wrap: anywhere`).
   - `Harness` names the harness the row is about. One row appends a marker inside this cell, in the
     muted caption style and after the name: `structurally compatible, conformance not declared`.
     That row's harness reaches the same roots and the same file shape without its own documentation
     declaring the Agent Skills layout the hub materializes; every other row declares it. The marker
     is deliberately not a claim that the harness supports Agent Skills, and it is not one of the
     four trust axes, which describe an artifact's format, provenance, scanned and signed state,
     while this describes a harness. It adds no column and no colour of its own: state stays the
     `State` column's word. A comma carries the clause, never a dash: section 13.2 refuses U+2014 and
     U+2013 in every visible string, and this marker is one.
   - `State` vocabulary, closed: `symlink`, `copy`, `missing`, `drift`. Each state cell renders a
     10px mark (`--radius-mark`) plus the word. `symlink` and `copy` use `--status-healthy`;
     `missing` and `drift` use `--status-drift` and, on the page ground, `--status-drift` text;
     the words are always present, so colour is redundant.
   - `Origin` vocabulary, closed: `hub`, and `foreign (not ours)` for an artifact this hub did not
     install. Foreign is neutral, never red: someone else's artifact is not a defect.
   - Sorting: by artifact name (case-insensitive), then by harness. Stable, no sort control.

   The table carries `--table-min-width` (640px) and its scroll region carries the overflow below
   that width. A data table is the case WCAG 2.2 AA 1.4.10 exempts from reflow, so the break-anywhere
   rule on the Path cell stays a last resort for a single long token and is not the mechanism that
   fits the table: the mechanism is the floor.

4. No sticky header, no fixed footer, no overlay: a focused cell must never be covered (WCAG 2.2,
   2.4.11).
5. Below 768px the table stays a table and scrolls horizontally inside a focusable, labelled region
   (`tabindex="0"`, `role="region"`, `aria-label="Installed artifacts"`), which carries the focus ring
   like any other control, so a keyboard reader can scroll it (2.1.1). It has something to scroll
   exactly while the floor is wider than the space the region has: 640px plus two 24px gutters and two
   1px borders puts that boundary at 690 CSS px viewport width. Measured: `scrollWidth` 640 against
   `clientWidth` 340 at 390px and 435 at 485px, where the region scrolls, and 1054 against 1054 at
   1440px, where the container is wider than the floor and the floor never binds. Between 690px and
   767px the table fits the column, so the region does not scroll there; the rule that the table stays
   a table below 768px is unchanged at every width in that range.

Privacy rule, and it is a rule, not a nicety: an **exported** page renders the path relative to the
home directory (`~/.agents/skills/demo`). A **served** page renders the absolute path, because the
reader is looking at the machine it names. Publishing a publisher's home directory is an information
disclosure, not a detail.

Empty state: the table is not rendered at all. Instead: the sentence `No artifacts are installed in
any harness root on this machine.` and, in served mode, one plain sentence naming the command that
installs one. A header-only table reads as a broken page and is banned.

### 8.3 Catalog (`catalog.html`)

1. `h1`: `Catalog`.
2. **Served mode**: a filter form, submitted with `GET` to the same page, so it works with no script.
   Controls, all labelled above the control, all 44px tall, all `--radius-control`:
   - `Search by name` (text input, `--border-input`).
   - `Kind` (select: any, skill, mcp_server, plugin).
   - `Harness` (select: any, then one entry per adapter registry id).
   - One select per trust axis: `Format`, `Provenance`, `Scanned`, `Signed`, each offering its own
     closed state vocabulary (section 9.3) plus `any`.
   - One submit button labelled `Show results`, and one link `Clear filters`.
   No control updates the page before the reader submits it. A filter that needs a round trip and
   pretends not to is banned.
3. **Exported mode**: no form is rendered. A control that cannot act is a lie, and a static page
   cannot process a query string. Instead the page renders the complete list, grouped by kind with an
   `h2` per group (`Skills`, `MCP servers`, `Plugins`), alphabetical inside each group, plus one line
   at step -1: `Search and filters are available in the local console.`
4. **Result rows.** One row per artifact, `--radius-container`, `--border-separator`, padding 16px.
   - Line 1: the name as a link (the only link in the row), then the kind and the licence at
     `--text-muted` 13px.
   - Line 1 also carries the listing handle: the label `sha256`, then the first 12 hexadecimal
     characters of the digest in mono, then a literal ellipsis, as in `sha256 a1b2c3d4e5f6...`. It is
     a handle for telling two entries apart in a list, and it is never the value a reader verifies
     against: the artifact card prints all 64 characters, and the visible ellipsis is what says so.
   - Line 2: the four axes as four separate inline elements, each reading `Format: parsed`,
     `Provenance: declared`, `Scanned: not scanned`, `Signed: no attestation` at 13px. The axis name
     is `--text-muted`, the state word `--text-secondary`. No axis is dropped and no two axes are
     merged into one element. Evidence text belongs to the artifact card, not to this row.
   - A state word in the red family is legal here only for a failed state, and uses
     `--status-drift-text`.
5. **Result count**, above the rows, at step -1: `12 artifacts match.` plus an echo of the applied
   filters. With no matches: the empty state (section 10.1).
6. Pagination only above 50 rows: a `Next 50` link carrying the same query. Below 50 rows, all of
   them.
7. **Mode caption**: both modes render one caption line under the `h1`, at step -1 in `--text-muted`,
   naming the mode, the same rule section 8.2 carries:
   - served: `Read from this machine's install lock.`
   - exported: `A snapshot taken by the machine that exported this site.`
   This line is not optional: the catalog lists a live lock in one mode and a frozen snapshot in the
   other, and a reader who cannot tell them apart is being misled about how current the list is.

The spec names a trust-level facet. It is realised here as one facet per axis, because Q10 forbids a
combined trust level wherever a reader can see one, and a facet that combines the axes would put one
back on the screen. This resolution is deliberate and recorded for the owner.

### 8.4 Artifact card (`a/<name>.html`)

The page a reader lands on with one artifact already in mind, and the page an agent fetches to decide
about it.

1. **Breadcrumb**: one line, the single link `Catalog`.
2. **Header**: `h1` at step 3, the artifact name in the prose face. Then a meta line at 13px:
   `Kind`, `Version` when the manifest carries one, `Licence`. Identifiers a reader might transcribe
   (version, licence id) are mono; the words around them are prose.
3. **Handoff block** (the primary action, and the one authored moment of the surface):
   - The install command, one line, mono 16px, on `--surface-raised` with a 1px
     `--border-separator`, `--radius-container`, padding `--space-4` `--space-4` (16px 16px),
     `user-select: all` so that one click selects the whole command. That is the no-script copy
     affordance; a "copy" button is not rendered, because without a script it cannot copy and a
     control that cannot act is a lie.
     *Correction 2026-10-16:* this line previously read `padding 16px 20px`, and 20px is not one of
     the nine steps of section 6, which names an ad-hoc pixel value a defect. Section 6 is the rarer
     kind of rule, one that constrains every surface, so it governs here and the horizontal padding
     moves to the nearest step, `--space-4`. Recorded by `visual-studio`, which reproduced the
     original value exactly rather than resolving the contradiction silently.
   - One instruction line at step 0: whether to run it in a terminal or to hand it to an agent.
   - The MCP line, mono 13px, labelled `MCP`, carrying the stdio launch form the tree actually ships
     (`installagents-mcp`, `dist/mcp/src/bin.js`). The MCP surface has no network address; printing
     one would be fiction.
   - **Command truth rule.** Every command printed here must be a command the tree implements at the
     time the page is rendered, and it is data, never copy. At HEAD `449a844` the CLI implements
     `install <dir> --target <ids>` and `package.json` is `"private": true`, so no
     `npx installagents ...` line may be rendered, and the spec's criterion 10 wording
     (`npx <name> add <artifact>`) is the target of the publication decision Q15, not a licence to
     print a command that does not run. Divergence D-9 records the measurement.
4. **Trust, as four axes** (`h2`): the component of section 9, four elements, in the fixed order
   format, provenance, scanned, signed.
5. **Where it came from** (`h2`): a definition list of source kind, reference, revision and licence,
   values in mono. The full 64 hex digest is printed, never truncated, with `overflow-wrap: anywhere`
   on `--surface-raised` at `--text-secondary` 13px: a truncated digest is not a pin and cannot be
   checked by the reader it exists for.
6. **Local state** (`h2`): served mode only. The artifact's rows from the matrix (harness, state,
   path) and one link to the matrix page. In exported mode the section is not rendered: the state of
   the publisher's disk is not the reader's business, and the snapshot already lives on the matrix
   page with its caption.
7. **History** (`h2`): the observations recorded for the artifact. A date is printed only when the
   data carries one; the lockfile carries no dates by design, and the page never prints a placeholder
   such as `unknown` or `n/a` to fill the gap.
8. **Data for crawlers**: a `<link rel="alternate" type="application/ld+json" href="<name>.json">`
   in the head, next to the existing JSON-LD document for the artifact.

States on this page:

- **Drift**: one bordered notice above the handoff block, `--border-status-drift`, `--radius-container`,
  the word `drift` and the sentence `These bytes no longer match the recorded digest.`, plus a link
  to the matrix page. It is a 1px full border, never a thick left bar.
- **Missing**: the same notice shape with the word `missing` and the sentence `The recorded file is
  no longer in the target.`
- **Failed format**: the format axis renders its failed state (section 9.4) and the handoff block
  stays visible, because the product does not gate installation on its own validator.
- **Foreign**: no handoff block and no install command at all. Instead one line: `This artifact was
  installed outside this hub, so the hub does not manage it.` Offering an install command for a file
  the hub will not overwrite is the worst kind of lie on this surface.

### 8.5 Doctor (`doctor.html`, served only)

The page that answers "what needs repair, and what do I run". It is the one page whose subject is a
fault, and it is deliberately the calmest page in the set: the fault is named once per row, and the
reader leaves with a command rather than with alarm.

1. `h1`: `Doctor`.
2. One caption line at step -1, `--text-muted`: `Rows that need repair on this machine.`
3. **The list contains repair rows only.** A row appears when its state is `drift` or `missing`.
   `symlink` and `copy` rows are not rendered, not counted and not named: a page that lists healthy
   rows buries the two that matter, and the name of a healthy artifact on this page would read as a
   fault. This is the one page where omission is the correct behaviour, and it is safe here only
   because section 8.2 lists everything.
   - Columns: `Artifact`, `Harness`, `State`, `Path`, `Next step`, the last carrying the command that
     repairs that row, in mono, one line, `user-select: all`, and the same command-truth rule as
     section 8.4: the printed command must be one the CLI implements.
   - The drift row's state word uses `--status-drift` on the page ground and `--status-drift-text`
     where the row sits on `--surface-raised`; the state word is always present, so colour is
     redundant.
4. **The empty state is a sentence, not an empty table**: when no row needs repair, the page renders
   the literal text `Nothing to repair` at step 1 in `--text-primary`, one supporting line at step -1
   (`Nothing has drifted and nothing is missing.`), and a link to the matrix page. The list is not
   rendered at all. The phrase is fixed because a reader, a test and a script all look for it.
5. No action is offered that the page cannot perform: the repair command is text, and there is no
   button, because without a script a button cannot run anything.

### 8.6 Hero copy budget

Exact, countable, and enforced by review of the rendered page. The arithmetic behind the character
caps: the hero copy block is at most 747px wide (8 of 12 columns of the 1120px container, before
gutters), and a humanist sans at weight 600 averages about 0.50em per character including spaces,
which is 24.5px at 49px type, so the block holds about 30 characters per line. A 52 character
headline then needs at most two lines: the first line breaks at 22 characters or later unless a
single word is longer than 30 characters, and any remainder of 30 characters or fewer fits the
second line. The line count itself is not assumed. It is measured on the rendered page at 1280x800,
at 768px and at 360px, and copy that exceeds its line cap is cut rather than set at a smaller step.

| Element | Cap | Line cap | Notes |
| --- | --- | --- | --- |
| Headline | 52 characters, 20 words | 2 lines at every width of 768px and above, 3 lines below | one sentence, no trailing full stop |
| Subtext | 110 characters, 20 words | 2 lines at 1024px and above, 3 lines at 768px, 4 lines below | one paragraph |
| Call to action label | 24 characters | 1 line at every width, including 320px | sentence case, names its destination |
| State line | 60 characters | 1 line at 1024px and above, 2 below | mono, tabular numerals |

Forbidden in the hero, without exception: an eyebrow or kicker above the headline, a tagline under
the call to action, a trust strip, a logo wall, a statistic block, a version or status label, a scroll
cue, a decorative rule, more than one button. The hero carries four text elements and no more
(section 8.1).

Approved example copy, each string counted:

- Headline, 52 characters exactly, 8 words: `Agent skills and MCP servers, with evidence attached`
- Subtext, 75 characters, 13 words: `Every artifact shows four trust axes, each with the raw evidence
  behind it.`
- Call to action, 9 characters: `Catalog`
- State line, 36 characters: `14 artifacts, 7 harnesses, 1 drifted`

## 9. The trust axis component

The spine of the surface. Four axes, always four, always in the order format, provenance, scanned,
signed, always as separate elements, never combined.

### 9.1 What each axis means, in the reader's words

| Axis | The question it answers | What counts as evidence |
| --- | --- | --- |
| Format | Is this a valid artifact of its kind? | the validator's exit code and output, the tool and its version, the tree digest of the validated bytes |
| Provenance | Where did these bytes come from, and under what licence? | source kind and reference, the full revision, the integrity value, the licence as declared by that revision, or the explicit status `license: unknown` |
| Scanned | Was exactly these bytes through an external scanner, and when? | scanner name and version, the digest of the scanned input tree, start and finish times, findings, the report digest |
| Signed | Did the source attest this revision? | a verification result for an attestation the source itself published |

Two hard limits, both from `design/PROPOSAL.md` section 5.1 and 5.3, both visible on the page:

- **L3 is never invented.** The signed axis reports an attestation only when the source publishes
  one. For a skill in a git repository that is not a defect and not a pending task; the axis renders
  its unfilled state with the evidence `The source provides no attestation.`
- **Explaining is not attesting.** Evidence text describes who ran what, against which bytes, when.
  Nothing in this component may say `safe`, `secure`, `verified`, `trusted`, `passed`, `certified`,
  `score`, or a percentage, and no colour may imply those words. A signed malicious package is a
  normal situation, and the page must not read as though it were not.

### 9.2 Anatomy

Each axis is one element, a sibling of the other three, inside one list on the artifact card:

```
[mark 10px] Format            parsed
            manifest parsed; sha256 digest present
```

- The mark: 10px square, `--radius-mark`, 8px from the label. **Filled** with the state colour when
  the axis is reached with evidence; a 1px outline in the state colour with a transparent fill when
  it is not reached.
- The axis name: step -1, `--text-muted`, sentence case, at the left of the first line. Not uppercase,
  not letter-spaced.
- The state word: step 0, weight 600, `--text-primary`.
- The evidence: step -1, `--text-muted`, on its own line, wrapped, never truncated, never paraphrased,
  printed exactly as the data carries it.
- The element's border: 1px, in the state colour (`--border-status-healthy`,
  `--border-status-drift`, `--border-status-unreached`), `--radius-container`, padding 12px 16px,
  12px between elements.

Semantically the four form a definition list (`dl`, `dt` for the axis name, `dd` for the state word
and the evidence), inside a section whose heading is `Trust, as four axes`.

### 9.3 Closed state vocabulary

Eleven state phrases exist: three per axis for format, provenance and scanned, and two for signed,
which has no failed state of its own. A page may not invent a twelfth, and it may not replace a
phrase with a colour.

| Axis | Reached (filled) | Not reached (unfilled) | Failed (filled, red) |
| --- | --- | --- | --- |
| Format | `parsed` | `not parsed` | `unreadable` |
| Provenance | `declared` | `not declared` | `mismatch` |
| Scanned | `scanned` | `not scanned` | `scan failed` |
| Signed | `attested` | `no attestation` | not applicable: the hub verifies the source's claim, it never makes one |

The unfilled states are the honest default in this product, not an error: an unrun scan and an
unstated signature are the normal case, not a fault to be fixed. Their marks and words are neutral
(`--status-unreached`, `--text-primary`), and the word `error` appears nowhere near them.

### 9.4 The component's states

| State | Mark | Border | State word | Evidence line |
| --- | --- | --- | --- | --- |
| Reached | filled `--status-healthy` | `--border-status-healthy` | `--text-primary` | the data string, verbatim |
| Not reached | outline `--status-unreached` | `--border-status-unreached` | `--text-primary` | the fixed sentence for that axis, or the data string when there is one |
| Failed | filled `--status-drift` | `--border-status-drift` | `--status-drift-text` on a raised ground, `--status-drift` on the page ground | the failure's own message, verbatim |
| Missing evidence | outline `--status-unreached` | `--border-status-unreached` | the state word still prints | `This source states nothing about this axis.` |

Rules that hold in every state:

1. Four elements render, always. No artifact renders three axes: a missing axis is a defect, not a
   layout decision.
2. No element summarises the other three. There is no roll-up, no average, no "trust level", no
   combined badge, and no ordering or grouping that reads as one.
3. The evidence string is never merged across axes, and never shortened. If it is long, it wraps.
4. The component is never collapsed, never behind a disclosure, and never loaded on demand: a reader
   and a crawler both see all four in the served HTML.

## 10. State presentations

### 10.1 Empty

| Page | What renders | What does not |
| --- | --- | --- |
| Overview | the state line with zeros; every other section unchanged | nothing is hidden |
| Catalog | `This catalog holds no artifacts yet.` at step 1, plus, in served mode only, the command that adds one | no header-only list, no zero-row table, no filter form in exported mode |
| Matrix | `No artifacts are installed in any harness root on this machine.` plus, in served mode only, the command that installs one | no header-only table |
| Doctor | `Nothing to repair` at step 1, one supporting line, and a link to the matrix page | the list is not rendered at all; no healthy artifact is named |
| Artifact | not reachable for a missing artifact: the server answers 404 with the document of 10.3 | a blank page, a redirect to the catalog |

An empty state never carries the accent and never carries red. Emptiness is not failure, and the page
must not spend its alarm colour on a normal state.

### 10.2 Loading without script

There is no loading state, and this is a decision rather than an omission.

1. No spinner, no skeleton, no progress bar, no `aria-busy`, no element whose text is `Loading`, and
   no meta refresh ships anywhere. The document arrives complete or it does not arrive.
2. The served console renders each page from the hub's state in process, before the first byte is
   written, so the browser's own progress indication is the only loading signal and it is always
   accurate.
3. A filter form is a normal document submit. The browser's own navigation feedback is the feedback;
   the page does not fake one, and it does not need a script to be honest about the wait.
4. No element may claim a state it does not have: an empty table must not render as "loading", and a
   region that has no data must say so in words that mean empty.

### 10.3 Error

1. **An error is never rendered as an empty state, and an empty state never renders red.** Both
   directions of this rule are checked on the rendered page. An unreadable state that renders as
   "nothing installed" is the single worst failure mode this surface can have, because it tells a
   reader their machine is clean when the tool simply could not look.
2. **Page-level failure (served).** HTTP 500 with a complete document: `h1` `The hub could not read
   its state`, the error message verbatim (escaped like any other string), one sentence saying that
   nothing was installed, changed or removed by the render, and the next command to run
   (`hub doctor`). No stack trace is printed into the page: it leaks local paths and tells a reader
   nothing they can act on. The stack stays on the terminal.
3. **Item-level failure.** An artifact whose manifest cannot be parsed still renders: its format axis
   is in the failed state with the parser's message as evidence, and the rest of the page renders
   normally. A broken artifact is never dropped from a list, because a list that silently omits an
   entry is a false statement about the machine.
4. **404 (served).** Status 404, `h1` `No such page`, one line of explanation, one link to the
   catalog.
5. **Unknown page name (dispatcher).** A name the dispatcher does not know renders a complete
   document with status 200 when it is asked for in process and 404 when it arrives over HTTP: the
   `h1` states the name it was given, escaped like any other string, and the body prints the closed
   list of names it knows in one line, `overview, installed, catalog, artifact, doctor`. Echoing the
   name is the point: a caller that sent the wrong name can see which one it sent, and escaping is
   mandatory because a page name arrives from outside.
6. **Artifact asked for without an entry.** The artifact renderer given no entry states the literal
   text `No artifact was given` at step 1, adds one line saying the page needs an artifact name, and
   links to the catalog. It does not render an empty artifact card: a card with no name, no digest
   and no axes reads as an artifact with nothing wrong with it.
7. **Exported.** The exporter writes only complete pages. If any page fails to build, the export
   aborts and the directory is not published; a half-written site is never left behind.

## 11. Focus, keyboard and motion

### 11.1 Keyboard

- The first focusable element on every page is the skip link `Skip to content`, visible when focused,
  targeting `<main id="content" tabindex="-1">`.
- DOM order equals visual order. No positive `tabindex` ships. No keyboard trap exists, because no
  script exists.
- Interactive elements are native: `a`, `button`, `input`, `select`, `summary`. A `div` with a click
  handler cannot exist here, and a `div` pretending to be a button is a defect.
- Standalone links and buttons have a hit area of at least 24 by 24 CSS pixels (WCAG 2.2, 2.5.8); the
  exception for links inside a sentence is respected, and those links are never the only way to reach
  their destination.
- Every control is 44px tall: the button, the inputs, the selects. That is a house rule well above
  the 24px floor.

### 11.2 Focus visible

- One ring, everywhere: `outline: 3px solid var(--focus-ring)` with `outline-offset: 2px`, on
  `:focus-visible` for every focusable element, including the table's scroll region.
- The ring is never removed, never replaced by a colour change, and never clipped: no ancestor of a
  focusable element may carry `overflow: hidden`.
- The 2px offset is a requirement, not decoration. Against the accent fill of the primary button the
  ring measures 1:1 (green on green); the offset puts 2px of `--surface-page` between them, and the
  ring then measures 7.83:1 against that ground and 6.42:1 on raised grounds.
- A focused element is never obscured by a sticky header, a fixed footer or an overlay: none of the
  three ships (WCAG 2.2, 2.4.11).

### 11.3 Motion

`MOTION_INTENSITY` is 3, so the budget is explicit and small.

| Motion | Duration | Easing | Property |
| --- | --- | --- | --- |
| Link underline on hover | 120ms | ease-out | `text-decoration-thickness` |
| Control fill on hover and on active | 120ms | ease-out | `background-color` |
| Border and mark colour on state change | 160ms | ease-out | `border-color`, `background-color` |
| Focus ring appearing | 0ms | none | drawn instantly, never faded in |

Rules:

1. No `@keyframes` ships. No entrance animation, no scroll-linked animation, no parallax, no
   auto-playing motion, no `scroll-behavior: smooth`. The page is readable the instant it is painted.
2. No motion is the only carrier of a state change: every transition ends in a state that is
   distinguishable when static.
3. One authored moment exists and it is not an animation: the handoff block's one-click selection
   (`user-select: all`), which is the surface's signature interaction.
4. `@media (prefers-reduced-motion: reduce)` sets every transition duration to 0.01ms. Structure,
   colour and meaning are identical; nothing moves and nothing fades.

## 12. Browser surfaces

The parts the design does not draw still belong to it. All of these ship, all are themed from the
palette, and all are checkable in the stylesheet:

| Surface | Rule | Measured |
| --- | --- | --- |
| Colour scheme | `color-scheme: dark` on the root so native widgets, scrollbars and form controls render dark | one theme, dark, on every page: there is no light variant and no `prefers-color-scheme` switch in this version |
| Text selection | `--accent` background with `--text-on-accent` text | 7.83:1, where white on the accent would be 2.18:1 |
| Caret | `caret-color: var(--accent)` | 7.83:1 on the page ground |
| Form controls | `accent-color: var(--accent)` for checkboxes and radios, when any exist | 7.83:1 |
| Scrollbars | themed where the platform allows, never hidden, never overlapping content | the table's scroll region keeps a visible scrollbar |
| Focus ring | section 11.2 | 7.83:1 page, 6.42:1 raised |
| Numerals in tables | `font-variant-numeric: tabular-nums` | columns line up |
| Link underline | `text-underline-offset: 3px` | the underline never touches a descender |

## 13. Copy rules

1. **English only**, in every string the reader sees (P1 plan, Global Constraints line 23).
2. **No em dash (U+2014) and no en dash (U+2013) in any visible string.** Use a plain hyphen, or
   restructure the sentence. This rule covers page text, `llms.txt`, titles, labels, button text and
   alt text. The current `llmsTxt` line separates the name from the digest with an em dash and is
   corrected to a hyphen by this rule.
3. **The vocabulary is `CONTEXT.md`'s**: artifact, harness, install target, materialization, drift,
   trust axis, provenance. Not "package", not "resource", not "marketplace", not "verified". The page
   word is spelled `catalog` in every visible string, matching the route `/catalog.html` and the page
   name `catalog`: one label per destination includes its spelling.
4. **Claims.** The page must not state or imply that this project was first with lock, digest or
   drift (spec section 10), that this is "our catalog", that this is the only installer (spec
   section 10.1), that anything is "safe", or that anything is quality-scored. What may be stated is
   what the measurements carry: which axes are reached, with which evidence.
5. **Controls name their action**: `Show results`, `Clear filters`, `Catalog`. Never `Submit`, never
   `Click here`, never `Learn more`.
6. **Errors name the problem and the next step**, in that order, in the reader's words.
7. **No placeholder text anywhere in the interface**, in the HTML sense or the copy sense: no
   `lorem`, no `TODO`, no `unknown` used as filler where data is absent. An absent value means the
   line is not rendered.
8. **Titles and headings**: the `h1` of the overview is the promise, not the product name; the `h1`
   of every other page names the page. The `<title>` is the page's subject, then the product name:
   `Agent skills and MCP servers - installagents` for the overview, `Catalog - installagents`,
   `Installed - installagents`, `Doctor - installagents`, and `<artifact name> - installagents` for
   an artifact. `llms.txt` begins with `# installagents`.

## 14. Where the current renderer disagrees with this document

Measured at HEAD `daacae7` and against the working tree on 2026-10-16 at 19:11. Each item is a task
for the implementer of `packages/web`. This section is a defect list, not a specification.

Two things changed under this document while it was being written, and both are recorded rather than
assumed. `packages/web/tests/render.test.ts` now imports `catalogPage`, `doctorPage` and `renderPage`
and passes 7 of 7 tests: those three exports exist in the working tree, and sections 8.3, 8.5 and 10.3
were written to agree with what the tests assert they do. The tests freeze a floor, not this document.
The last column of the table says which: a row marked "frozen" is asserted by a test and a row marked
"not frozen" is required here and is covered by nothing, so it can regress without a red test.

| # | Where | What the document requires | What the tree does today | Frozen by a test |
| --- | --- | --- | --- | --- |
| 1 | `render.ts` `layout()` style block | `--border-separator` `#6b7a90` at 4.09:1 / 3.35:1 | `border-bottom: 1px solid #475569`, 2.36:1 / 1.93:1, below the 3:1 non-text floor | not frozen |
| 2 | `render.ts` `layout()` | a 3px focus ring, `--radius-container` cards, tokens as custom properties in one authored stylesheet | no focus rule (the native ring only), no cards, no tokens; a single inline style block | not frozen |
| 3 | `render.ts` `artifactPage()` | four axes as separate elements, closed state vocabulary, evidence verbatim | four table rows, but `yes` / `no` in a `reached` column, which carries no scope and is not the closed vocabulary | evidence text frozen; the vocabulary is not |
| 4 | `render.ts` `artifactPage()` | the command line must be a command the tree implements | prints `npx installagents add demo`; the CLI implements `install <dir> --target <ids>` and the package is private (D-9) | frozen, and the frozen string is the wrong one |
| 5 | `render.ts` `llmsTxt()` | no em dash in any visible string; the full digest | an em dash between the name and a 12-character digest prefix | not frozen |
| 6 | `render.ts` `installedPage()` | `Origin` as its own column, a mode caption, home-relative paths in export, a focusable scroll region | origin is folded into the state cell as `(not ours)`, no caption, absolute paths, no scroll region | two strings frozen, the rest not |
| 7 | `render.ts` `overviewPage()` | a state line plus a hero with a call to action and the four-axis explainer | one `<p>` with three bold numbers and a two-item list | the word `drifted` only |
| 8 | `render.ts` `catalogPage()` | section 8.3: per row the name, kind, licence, a labelled digest prefix with a visible ellipsis, and the four axes; a filter form in served mode; the complete list in export mode | exists and lists the name, kind, a bare 12-character digest prefix and the targets. The licence and the four axes are absent, the prefix carries no label and no ellipsis, there is no filter form, and the page prints `npx installagents add <name>`, which item 4 covers. `site.ts` writes no `catalog.html` and serves no `/catalog.html` | name, kind and prefix frozen; the rest not |
| 9 | `render.ts` `doctorPage()` | section 8.5: repair rows only, a `Next step` command per row, a mode caption, and the literal `Nothing to repair` when none need repair | exists and filters to `drift` and `missing`, states `Nothing to repair`, but has no `Next step` column and no mode caption, and `site.ts` does not serve `/doctor.html` | the filter and the phrase frozen |
| 10 | `render.ts` `renderPage()` | section 8: five names, an unknown name echoed with the closed list, and `No artifact was given` for an artifact call with no entry | matches the document on all three, and exposes `PAGE_NAMES` as the single source of the list | frozen |
| 11 | `site.ts` | `catalog.html` and `doctor.html` served, `a/<name>.json` served on `/a/<name>.json`, a 404 document, a 500 error document | neither page is routed; the JSON file is written on export but not served; every unknown path falls through to the overview | not frozen |
| 12 | `render.ts` `layout()` | `<main id="content">`, a skip link, a nav landmark, a footer | `<h1>` and body content directly in `<body>` | not frozen |
| 13 | `docs/a11y.md` | this document's measured values | records `#f8fafc` on `#0f172a` as about 16.9:1 and muted as about 7.0:1; the recomputed values are 17.06:1 and 6.96:1, so the report's approximations are replaced by the exact numbers when it is next revised | not frozen |

Items 8, 9 and 11 are the ones the tests cannot catch, because the tests assert a floor. Closing them
belongs to the same work that closes items 1 to 7, and none of it is a change to the contract in this
document.

Changing item 4 changes the string asserted in `packages/web/tests/render.test.ts`; the test and the
page change in the same commit, and the honest choice is the command that runs.

## 15. Out of scope

Not this document, and not this surface, in this revision:

1. **A light theme, and any theme switch.** The confirmed palette is one dark theme (spec section 3,
   Q16). A second theme would double every ratio in section 4.2 and is a separate document.
2. **Self-hosted webfonts.** A subsetted face shipped as a local file is not a network call and is
   therefore permitted by Q17, but it adds binary assets to the repository, and choosing the face is
   an owner decision. Until that decision is recorded, the stacks of section 5.1 stand.
3. **The name.** The product name is an open decision (spec section 9); this document uses the
   working name `installagents` in the wordmark, the footer and `llms.txt`.
4. **Publication.** Whether the package reaches a registry, and therefore whether an `npx` form
   exists, is decision Q15 and defect D-9. This document specifies only that the printed command must
   run.
5. **JavaScript, in any quantity.** Filters, confirmations and live updates belong to the served
   console only if they can be built as form submits; anything else is out of scope for this
   revision (spec Q11, criterion 6).
6. **The local console's own pages** that are not part of the five named pages of section 8:
   `settings` and the confirmation flows (spec section 4). They inherit this document's tokens,
   components and rules, but their page map is not specified here.
7. **Cloud harnesses** (Q8), **scanning as a gate** (Q5), **ratings, accounts and telemetry** (Q17):
   named by the spec as outside P1, and therefore absent from every page this document describes.
8. **Icons.** The renderer currently ships none, and this document specifies none: an icon family
   would be a new dependency (section 3.1). Every state that would use an icon carries a word
   instead, which is also the accessible answer.
9. **Images and illustration.** Zero network calls means no remote imagery; the surface is
   typographic by constraint, and no drawn "screenshot" or decorative SVG ships.
10. **The `design/` documents and the README.** They stay Ukrainian and English respectively, as
    `AGENTS.md` sets them; nothing here changes them, and per commit `ea69daf` no agent writes under
    `design/` at all (see the front matter for where this document's siblings live instead).

## 16. How to check this document

Each check is mechanical, and each is meant to be run against the rendered pages, not read.

The checks were renumbered on 2026-10-24, when the table floor was added as item 7: a citation of
16.7 to 16.9 written before that date names the check now numbered one higher.

1. **Contrast.** Recompute every ratio in section 4.2 from the hex values with the WCAG relative
   luminance formula. Every non-text boundary must be at or above 3:1 on both grounds; every text
   pairing at or above 4.5:1. The corrected border tokens measure 4.09:1 / 3.35:1 (separator),
   6.96:1 / 5.71:1 (input) and 3.89:1 or better (every status border).
2. **Four axes.** On every artifact page, count four axis elements, each with its own state word and
   its own evidence text; assert that no element contains a summary of the other three.
3. **No script, no network.** No emitted page contains `<script`, `url(`, `http://` or `https://`
   outside the JSON-LD `@context`, which is a string in a data file and not a request.
4. **Dashes.** The document and every emitted string contain no U+2014 and no U+2013.
5. **Language.** The document and every emitted string are English: no Cyrillic code points.
6. **Copy budget.** Count the characters and words of the hero's four elements against section 8.6,
   and count the lines at 1280x800, 768px and 360px with `getClientRects().length` on the heading and
   the subtext.
7. **The table floor.** `packages/web/tests/a11y.test.ts` refuses a stylesheet without
   `--table-min-width` on `.scroll table`; measured in a browser at 390 CSS px, `scrollWidth` on
   `div.scroll` (640) must exceed its `clientWidth` (340), so the region scrolls, and the Path column
   keeps its width.
8. **Tokens.** No raw hex outside the token file; no component references a primitive; no radius
   value outside the three in section 7; no spacing value outside the nine in section 6.
9. **Keyboard.** Tab from the top: the first stop is the skip link, every subsequent stop is visible
   and ringed, the table's scroll region is reachable below 768px, and nothing obscures a focused
   element.
10. **Error versus empty.** Force a state read failure in the served console and confirm the page
    says so in the error presentation, not as an empty matrix.
