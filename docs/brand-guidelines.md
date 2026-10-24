# Brand guidelines

The voice, the name policy and the banned copy tells for the **installagents** public catalog and
the local console. It is the copy contract for the surface that `docs/DESIGN.md` specifies
visually: that document owns colour, type, space, shape and component states; this one owns the
words.

| | |
| --- | --- |
| Status | normative for every visible string on the five pages of `docs/DESIGN.md` section 8, for `llms.txt`, and for page titles |
| Governed by | `docs/DESIGN.md` section 13 (copy rules), section 9 (the trust axis) and section 10 (state presentations); `CONTEXT.md` (the vocabulary); `AGENTS.md` (English everywhere) |
| Audience | the implementing agent, the reviewing evaluator, and the person who owns the name |
| Written against | HEAD `daacae7` plus the working tree of 2026-10-16 |

Where this document and a rendered page disagree, the page is the defect, or this document is, and
the difference goes to `docs/agents/AGENT-DEFECTS.md`.

---

## 1. Who is reading

Two readers arrive at the same page and both of them are reading for evidence.

**The developer.** They are mid-task, in a terminal, and comparing four artifacts before installing
one. They have seen a hundred admin tables and a hundred landing pages that promised quality without
defining it. They will scroll to the digest. They will not read a paragraph that does not tell them
something they can act on. Their question is: *what is this, who made it, has anyone checked it, and
what exactly happens if I run this*.

**The agent.** It arrives with a crawler and a context budget. It reads the page out of order, or
reads one JSON-LD document and never the page at all. Text that only means something next to the
paragraph above it is text it cannot use.

Three consequences for the copy, and every rule below follows from one of them:

1. **Evidence over adjectives.** A number, a digest, an exit code or a verbatim tool name, or
   nothing. `14 artifacts, 7 harnesses, 1 drifted` beats `a growing catalog of quality artifacts`.
2. **A sentence has to survive being quoted alone.** `These bytes no longer match the recorded
   digest.` means one thing in a page and the same thing in a search result.
3. **The product is not the subject.** The artifact and the reader's machine are the subject. The
   page never talks about how the page was made.

## 2. Voice and tone

**Voice** is the personality, and it does not change between pages: precise, unexcited, and willing
to say what is not known. **Tone** is how that voice adapts to what the reader is doing at that
moment, and it does change: the same voice is calm on the doctor page and brisk on the catalog page,
because the two readers arrive with different questions and different amounts of patience.

A voice guide that fixes only the personality leaves a writer guessing on every page. So this section
fixes both, and the tone shifts below are the only ones permitted.

### 2.1 The voice chart

| Trait | What it means here | Says | Never says |
| --- | --- | --- | --- |
| Precise | every sentence has a subject, a number, or a scope | `1 artifact is missing in the Claude Code target.` | `Some things could not be found.` |
| Unexcited | the product has nothing to exclaim about | `Scanned: not scanned` | `Not scanned yet, but you can change that` |
| Direct | the reader is mid-task and reading fast | `Run this in a terminal.` | `This command may be run in order to perform the install.` |
| Bounded | never claims more than the evidence carries | `Format: parsed. Evidence: manifest parsed; sha256 digest present.` | `This artifact is valid and safe to use.` |
| Honest about absence | an absent value is an absent line, not a filler word | the line is not rendered | `Version: unknown` |

### 2.2 Where the voice sits

Four spectra, and the position on each one is a decision rather than a default. Each position is
explained by the reader of section 1, who is a developer comparing artifacts mid-task.

| Spectrum | Position | Why not the other end |
| --- | --- | --- |
| Formal to casual | **formal side of the middle** | The reader is at work and the subject is bytes on their disk. Casual register reads as a tool that does not take their machine seriously, and contractions of the "gonna" kind are the fastest way to look untrustworthy next to a digest. But full formality ("It is recommended that the operator...") costs a sentence where a verb would do, so the register stops at plain, complete sentences. |
| Simple to complex | **simple sentences carrying complex nouns** | The nouns are the reader's own and are not simplified: `harness`, `install target`, `materialization`, `provenance`, `digest`. Renaming them to everyday words would break the vocabulary table of section 4 and lose precision the reader needs. The sentence around them stays short and declarative. |
| Serious to playful | **fully serious** | Nothing on this surface is a joke. It reports what is on someone's machine, it names drift, and it offers a command that writes files. A playful tone near a failed format check reads as contempt for a real problem. |
| Reserved to expressive | **fully reserved** | There is no celebration and no apology. Nothing is "exciting", nothing is "unfortunate", and no sentence performs an emotion about a state the reader can see for themselves. |

### 2.3 Tone per page

The five pages share one voice and shift tone only in the ways below. A shift not in this table is a
defect.

| Page | Tone | What shifts | What does not |
| --- | --- | --- | --- |
| Overview | brisk and inviting | Shortest sentences on the site. The headline is the one place the product states its promise, and it does so in one sentence with no adjective. | No statistics block, no trust strip, no second action: the hero carries four text elements. |
| Installed matrix | flat and tabular | The fewest words of any page. Cell values are nouns, the state vocabulary is closed, and the caption does the one explanatory job. | Nothing is softened. `missing` and `drift` print as they are. |
| Catalog | brisk, then plain | One line of count, then rows. The count is a fact, not an invitation. | No sorting language, no "browse", no "discover", no promotional framing of an artifact. |
| Artifact card | direct and complete | The longest strings live here, because this is the page a reader decides from. Evidence is printed in full. | Nothing is summarised away. All four axes render, all 64 hex characters print. |
| Doctor | **the calmest page in the set** | The most deliberate tone shift on the surface. The subject is a fault, so the tone drops: the fault is named once per row, the sentence is short, and the reader leaves with a command rather than with alarm. `Nothing to repair` is written as a plain fact of relief, not as a celebration. | No urgency, no warning colour, no "attention", no count of healthy rows. An empty doctor page is not an error. |

Two rules follow from that table: **an error tone never spreads beyond the row that has the error**,
and **no page raises its tone above the artifact card**.

### 2.4 Sample rewrites

Before is the kind of sentence the register invites; after is the same fact in this voice. These are
the worked examples a writer should copy the shape of, not the words.

| Before | After |
| --- | --- |
| `We couldn't verify this artifact, so proceed with caution.` | `Scanned: not scanned. Evidence: This source states nothing about this axis.` |
| `Something went wrong while reading your installed artifacts.` | `The hub could not read its state.` |
| `Great news, nothing needs fixing!` | `Nothing to repair` |
| `This artifact is fully verified and safe to install.` | `Format: parsed, Provenance: declared, Scanned: scanned, Signed: attested`, each with its evidence line. |
| `Manage all your agent skills and MCP servers in one place.` | `Agent skills and MCP servers, with evidence attached` |
| `Click here to browse the catalog.` | `Catalog` |
| `No results found for your query.` | `0 artifacts match.` |
| `Hmm, that page doesn't seem to exist.` | `No such page` |

### 2.5 Voice testing

Anyone reviewing a string asks these four questions, in order. A no on any of them sends the string
back.

1. **Does this sound like the voice chart of 2.1?** Name the trait the sentence is failing: precision, composure, directness, boundedness, or honesty about absence.
2. **Would a competitor write this sentence?** If an unrelated installer could paste it onto its own page unchanged, it is not saying anything about this product and it is cut or replaced with a measurement.
3. **Can a reviewer point at the fact the sentence claims?** If the claim has no number, no digest, no exit code and no scope behind it, the claim goes and the fact takes its place.
4. **Is it consistent with the banned tells of section 5?** The list is mechanical on purpose, and the fastest check is to grep the rendered page for it.

Rules that hold on every page:

1. **Second person, present tense, active voice.** `Run this in your terminal.` Never `This command
   can be run`, never `The command will have been run`.
2. **Sentence case** for headings, labels, controls and table headers: `Installed matrix`,
   `Search by name`, `Show results`, `not scanned`. Not Title Case, not UPPERCASE, and no title
   carrying a full stop.
3. **One label per destination.** `Catalog` is the word in the nav, in the hero's primary action and
   in the footer. Two verbs for one destination is a defect.
4. **Controls name their action.** `Show results`, `Clear filters`, `Catalog`. A control whose label
   does not say what pressing it does is a defect.
5. **Errors name the problem and the next step, in that order**, in the reader's words. Problem
   first, because a reader who is stuck wants to know whether they are stuck.
6. **Every state carries its word.** Colour never carries a state alone, so the copy must carry it:
   `symlink`, `copy`, `missing`, `drift`, `parsed`, `not parsed`, `unreadable`, `declared`,
   `not declared`, `mismatch`, `scanned`, `not scanned`, `scan failed`, `attested`, `no attestation`.
   That list is closed. A twelfth phrase is not invented and a phrase is not replaced by a colour.
7. **Nothing is summarised that the axes hold separately.** There is no combined trust level, no
   average and no badge, so there is no sentence that rolls the four axes into one. Four axes, four
   sentences, four evidence strings.
8. **No placeholder ever reaches the page.** No `lorem`, no `TODO`, no `Coming soon`, and no
   `unknown` or `n/a` used to fill a gap where the data is absent. An absent value means the line is
   not rendered at all.
9. **Units travel with numbers.** `13px`, `120ms`, `4.09:1`, `sha256`. A bare number in a sentence a
   reader acts on is a defect.
10. **Never claim a signature the source did not publish.** The signed axis reports an attestation
    only when the source publishes one. `The source provides no attestation.` is a complete and
    correct sentence, and it is never a defect to be fixed.

### 2.6 The four axes, in the reader's words

`docs/DESIGN.md` section 9.1 fixes these four questions. The copy repeats them; it does not improve
on them.

| Axis | The question it answers, in a sentence the page may print |
| --- | --- |
| Format | Is this a valid artifact of its kind? |
| Provenance | Where did these bytes come from, and under which licence? |
| Scanned | Was exactly these bytes through an external scanner, and when? |
| Signed | Did the source attest this revision? |

The evidence line under each axis describes **who ran what, against which bytes, when**. It is
printed exactly as the data carries it: never paraphrased, never shortened, never merged across
axes, and never rewritten into an adjective.

## 3. The naming rule

**The product name is an open decision reserved to the owner** (`docs/superpowers/specs/…-design`
section 9). Until that decision is recorded, every surface uses the **working name
`installagents`**, exactly as written.

The reason the rule is mechanical rather than tasteful: the name is expected to change, and a rename
must be one substitution, not an edit pass over every page.

1. **One token, all lowercase: `installagents`.** Never `InstallAgents`, never `Install Agents`,
   never `install-agents`, never `installagents.dev` inside a sentence. If the final name is two
   words, the second word is also lowercase and unhyphenated, and this rule is restated with it.
2. **The wordmark is the bare name**, and it is a link to `/`. No tagline sits under it, no version
   label, no status dot, no icon.
3. **The name is a subject, never a claim.** `installagents` is what the page is about; it is never
   the sentence's argument. Banned: `installagents is the only installer you need`,
   `the installagents marketplace`, `our catalog`, `nobody else does this`.
4. **Page titles are `<subject> - installagents`**, a plain hyphen with spaces around it. The fixed
   four: `Agent skills and MCP servers - installagents`, `Catalog - installagents`,
   `Installed - installagents`, `Doctor - installagents`, and `<artifact name> - installagents` for
   an artifact. An `h1` names the page, not the product, except on the overview where the `h1` is
   the promise.
5. **`llms.txt` begins with `# installagents`** on the first line, and lists one artifact per line as
   `- <name> (<kind>) - <digest prefix>`. A hyphen separates the parts. The file is data for a
   crawler, so it carries no adjective.
6. **Three names coexist and are not interchangeable.**
   - `installagents` is the product and the site.
   - `hub` is the program's own word for itself in the local console, where the reader runs it:
     `hub export`, `hub serve`, `hub doctor`, `hub` in a sentence about the running program. It is
     never capitalised into a brand and never becomes `Hub`.
   - `installagents-mcp` is the stdio binary an MCP client launches. It is printed in mono, as a
     path or a command, and never as a product name.
   A sentence that uses two of the three as though they were two products is a defect.
7. **The page word `catalog` is spelled `catalog`**, lowercase, in every visible string, matching
   the route `/catalog.html` and the page name `catalog`. Not `catalogue`, not `Catalog` mid
   sentence, not `storefront`.
8. **The name never appears where the artifact belongs.** A result row, a matrix row and a trust
   axis name the artifact, the harness, the state and the path. The product name does not appear in
   a row.
9. **A rename touches these places and no others**: the wordmark in the nav, the footer, the four
   `<title>` templates, `llms.txt`'s first line, the JSON-LD `name` field, and the package name.
   If a rename turns out to need a tenth place, that tenth place was a defect: it was reachable by
   the name and not by the token.

## 4. Vocabulary

`CONTEXT.md` is the dictionary. The page uses its words and no other word for the same thing.

| Use | Do not use | Because |
| --- | --- | --- |
| artifact | package, resource, asset, item | one word covers the three kinds; the kind is named when it matters |
| skill, plugin, MCP server | prompt, instruction, add-on, extension, tool, integration | the kinds are technical and specific |
| harness | client, agent, IDE, editor | the harness runs the agent; the agent is the model in a loop, and confusing the two is the product's central confusion |
| hub | server, registry, marketplace | the hub is a local module, not a service |
| install target | directory, location, folder | the target is the thing installs land in, at user or project level |
| materialization | install, deploy, copy step | creating the bytes in the target is one step, not the cycle |
| install | materialize, download, fetch | the full cycle: find, store, materialize, record |
| drift | error, corruption, out of sync, problem | drift is a state the product exists to show, not a fault |
| trust axis, provenance | trust level, badge, rating, score, verification | the four axes are separate and none of them is a grade |
| provenance | signature, attestation | provenance is where the bytes came from; a signature is a different axis |
| catalog | registry, index, listing | `catalog` is the page and the word the reader navigates by |
| source layer | catalog | the module resolving where an artifact comes from |
| manifest | metadata | the manifest is a fixed record with named fields |
| lock, state | database, config | the record of what the hub installed |
| digest | hash, checksum | the field is named `sha256` and the value is 64 hex characters |

The overview, the matrix and the artifact card may name a harness by its product name
(`Claude Code`, `Codex`, `Cursor`, `OpenCode`, `DSH`, `Windsurf`, `OpenHands`). That is a proper noun
and it is not translated, abbreviated or given a nickname.

## 5. The copy tells this project bans

Each entry is a tell: a phrase that makes a page sound like it was written by something that has not
measured anything. Banned in every visible string, including `llms.txt`, headings, labels, button
text, alt text and page titles.

### 5.1 Punctuation and typography

| Banned | Why | Instead |
| --- | --- | --- |
| em dash (U+2014) and en dash (U+2013) | the project's own anti-slop rule (`docs/DESIGN.md` 13.2, spec section 3); it is also the hardest habit to unlearn and the easiest tell to scan for | a plain hyphen with spaces, a comma, or a restructured sentence |
| an exclamation mark | the product has nothing to exclaim about | a full stop |
| ellipsis used as filler or as a fake progress indicator | there is no loading state, and a trailing `...` implies one | nothing; the document arrives complete |
| emoji, anywhere | the surface ships no icons and no drawn imagery (out of scope 8 and 9); an emoji is both | the word the emoji stood for |
| a trademark symbol | nothing here is trademarked | nothing |
| UPPERCASE emphasis, letter-spacing used as emphasis | the axis name is sentence case by specification | sentence case and the type scale |

### 5.2 Claims

| Banned | Why | Instead |
| --- | --- | --- |
| `safe`, `secure`, `verified`, `trusted`, `passed`, `certified`, `score`, a percentage or a grade, in or near the trust axes | `docs/DESIGN.md` 9.1: explaining is not attesting. A signed malicious package is a normal situation | the axis's own state word and its evidence string |
| `the first`, `the only`, `nobody else`, `unlike other tools` | spec section 10 and 10.1 measured that multi-harness install and lock/digest/drift are commodity, and that a neighbouring project does an adjacent thing | what the measurement carries |
| `our catalog`, `we are building`, `we believe` | first-person product copy on a page whose subject is the reader's machine | the artifact and the reader |
| `production-ready`, `battle-tested`, `enterprise-grade`, `blazing fast` | unmeasurable | a number, or nothing |
| `may`, `might`, `should be` where the data is definite | hedging on a fact the page is showing the evidence for | the fact |
| an absolute claim where the data is scoped | the observation is scoped to bytes, time and tool | the scope, in the same sentence |
| `safe to install` on the handoff block | the install command is not a trust statement | the command, and the axes above it |

### 5.3 Marketing register

Banned outright: `powerful`, `seamless`, `effortlessly`, `easily`, `simply`, `just`, `robust`,
`cutting-edge`, `revolutionary`, `game-changing`, `next-generation`, `world-class`, `delightful`,
`unlock`, `supercharge`, `leverage` (as a verb), `empower`, `elevate`, `best-in-class`, `state of
the art`, `one-stop`, `all-in-one`, `at your fingertips`, `takes the pain out of`.

The test is one question: **can a reviewer point at the number that proves this word?** If not, the
word is cut and the number takes its place, or the sentence goes.

Related bans:

- `Stay tuned`, `Coming soon`, `We are working on it`, `More to come`. A page that does not have
  something does not mention it.
- `New!`, `Updated!`, `v2`, any badge or status pill announcing the product's own activity. There is
  no version number, no build stamp and no copyright year in the footer, by specification.
- A rhetorical question used as a heading (`Tired of untrusted skills?`). The reader's question is
  answered with evidence, not mirrored back at them.
- A one-sentence paragraph used as a drumbeat for rhythm rather than for content.
- Reassurance: `Don't worry`, `It's fine`, `No need to panic`. Especially near drift.
- `Trust but verify` and its family. It is a cliché, and here it is also imprecise: the axes are the
  verification.

### 5.4 Controls and states

| Banned label | Why | Instead |
| --- | --- | --- |
| `Submit` | it does not say what happens | `Show results` |
| `Click here`, `Learn more`, `Read more`, `More` | the link text is the only thing a screen reader announces out of context | the destination: `Catalog` |
| `OK`, `Yes`, `Confirm` on a control that performs a repair | the reader should not have to remember what they confirmed | the action: the command that repairs the row |
| `Copy` as a button label | without a script a button cannot copy, and a control that cannot act is a lie | the command line itself, with one-click selection |
| a control that is rendered but cannot act in the current mode | a control that cannot act is a lie | the line `Search and filters are available in the local console.` |
| `error` near an unreached axis, an unrun scan or an unstated signature | these are the normal case, not faults | `not scanned`, `no attestation` |
| red, or the word `error`, on an empty state | emptiness is not failure | `Nothing to repair`, `This catalog holds no artifacts yet.` |
| any loading wording: `Loading`, `Please wait`, `Fetching` | there is no loading state and no `aria-busy`; the document arrives complete | nothing |
| `unknown`, `n/a`, `-` as a value for absent data | a placeholder where data is absent | the line is not rendered |

### 5.5 Structure

- **An eyebrow or kicker above a headline.** Banned in the hero by specification, and a tell
  everywhere else.
- **A tagline under a call to action.** The hero carries four text elements and no more.
- **A statistic block**: three big numbers with small labels. The state line is one line of running
  text in mono, never a card and never accented.
- **A trust strip, a logo wall or a badge row.** The four axes are four elements; nothing summarises
  them.
- **A decorative rule or divider** used for rhythm.
- **A table with a header row and no data rows.** A header-only table reads as a broken page.

## 6. The fixed strings

These strings are quoted by the specification and by tests. They are not rewritten, not
re-punctuated and not shortened. Each carries its source.

| Where | String |
| --- | --- |
| Footer | `No analytics, no cookies, no network calls.` |
| Matrix mode, served | `Read from this machine's harness roots.` |
| Matrix and catalog mode, exported | `A snapshot taken by the machine that exported this site.` |
| Catalog mode, served | `Read from this machine's install lock.` |
| Matrix empty | `No artifacts are installed in any harness root on this machine.` |
| Catalog empty | `This catalog holds no artifacts yet.` |
| Catalog empty, exported mode | `The export carries only what the exporting machine has installed.` |
| Catalog, exported mode | `Search and filters are available in the local console.` |
| Doctor empty | `Nothing to repair` |
| Doctor empty, supporting line | `Nothing has drifted and nothing is missing.` |
| Doctor caption | `Rows that need repair on this machine.` |
| Drift notice | `These bytes no longer match the recorded digest.` |
| Missing notice | `The recorded file is no longer in the target.` |
| Foreign row, artifact page | `This artifact was installed outside this hub, so the hub does not manage it.` |
| Origin column, foreign | `foreign (not ours)` |
| Signed axis, unfilled | `The source provides no attestation.` |
| Any axis, no evidence stated | `This source states nothing about this axis.` |
| Page-level failure | `The hub could not read its state` |
| 404 | `No such page` |
| Artifact page with no entry | `No artifact was given` |
| Unknown page name | the name it was given, escaped, then the closed list: `overview, installed, catalog, artifact, doctor` |

Two rules about this table:

1. It is a closed list of **fixed** strings. Every other sentence on the surface is authored to the
   rules above, not copied from here.
2. A string in this table is not a template. Adding an interpolation to one of them is a change to
   the specification, and it goes to `docs/agents/AGENT-DEFECTS.md` before it goes into a page.

### 6.1 Approved hero copy

Counted against the budget of `docs/DESIGN.md` section 8.6.

| Element | String | Count |
| --- | --- | --- |
| Headline | `Agent skills and MCP servers, with evidence attached` | 52 characters, 8 words |
| Subtext | `Every artifact shows four trust axes, each with the raw evidence behind it.` | 75 characters, 13 words |
| Call to action | `Catalog` | 9 characters |
| State line | `14 artifacts, 7 harnesses, 1 drifted` | 36 characters |

The hero carries these four elements and no more. No eyebrow, no tagline, no trust strip, no second
button, no scroll cue, no decorative rule.

## 7. Reviewing copy

A reviewer checks a rendered page, not a draft. Each item below is countable or greppable.

1. **Dashes.** No U+2014 and no U+2013 in any visible string.
2. **Language.** English only, no Cyrillic code points.
3. **Vocabulary.** Every noun in the table of section 4 appears in the "Use" column, and no "Do not
   use" word appears anywhere.
4. **Banned tells.** No phrase from section 5 appears in the rendered text.
5. **One label per destination.** `Catalog` is the word in the nav, the hero action and the footer.
6. **Controls.** Every control's label names what pressing it does. No `Submit`, no `Click here`, no
   `Learn more`.
7. **Fixed strings.** Every string in section 6 appears verbatim where the table says.
8. **Absence.** No `unknown`, no `n/a`, no empty cell, no `0` used as a placeholder for a value that
   is not known. An absent value means the line is not rendered.
9. **Claims.** Nothing states or implies that this project was first with lock, digest or drift,
   that the catalog is ours, that anything is safe, or that anything is quality-scored.
10. **Name.** `installagents` appears lowercase, in the places section 3 lists and no others, and
    `hub` never appears as a competing product name in the same sentence.
11. **Hero budget.** The four hero strings are counted against section 8.6 and their line counts are
    measured on the rendered page at 1280x800, 768px and 360px.
