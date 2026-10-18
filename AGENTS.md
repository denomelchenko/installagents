# installagents — agent rules

`/Users/denys/Projects/agents-mcp` is both the workspace root and the git repository root: one tree,
branch `master`. Sessions open on this directory.

## Layout and path roles

| Path | Role |
|---|---|
| `AGENTS.md` | this file — the binding rules |
| `docs/agents/AGENT-QUEUE.md` | the only ordered backlog; every row names its `Queue source:` |
| `docs/agents/AGENT-JOURNAL.md` | append-only record of what was measured: command, exit code, numbers |
| `docs/agents/AGENT-DEFECTS.md` | the only defect register, with one detail file per defect under `docs/agents/defects/` |
| `docs/agents/AGENT-DECISIONS-PENDING.md` | decisions reserved to the owner; nothing there is assumed |
| `packages/` | the code — five source trees: `packages/core/`, `packages/adapters/`, `packages/cli/`, `packages/mcp/`, `packages/web/` |
| `scripts/` | repository tooling: `scripts/verify-package.mjs`, `scripts/e2e-mcp.mjs`, `scripts/check-workspace.mjs` and the measured list `scripts/verification-commands.json` |
| `.github/workflows/ci.yml` | the gate that runs on every push and pull request |
| `docs/` | product documentation and plans: `docs/a11y.md`, the P1 plan `docs/superpowers/plans/2026-10-15-p1-core-and-agent-path.md` and its spec `docs/superpowers/specs/2026-10-14-agents-mcp-site-design.md` |
| `design/` | project documents in Ukrainian: the proposal `design/PROPOSAL.md`, the vision `design/VISION.md`, the name candidates `design/name-candidates.md`, seven source reports written as `r-<topic>.md` files, `design/open-points.md`, `design/env-baseline.md` |
| `research/` | source research and raw measurements |
| `clear/` | the runtime's store — ontology, knowledge, evidence, goals — written through the runtime's tools, never by hand; `clear/ontology/` is the person's |
| `CONTEXT.md` | the dictionary: what the words mean |
| `README.md` | what the product is, for a reader who has just arrived |
| `dist/`, `node_modules/` | build output and dependencies, both ignored by git |

There is no outer workspace: this repository and the working tree are the same directory, so a
document is versioned beside the code it describes. The boundary is by role, not by who typed it —
code in `packages/`, documents in `docs/`, `design/` and `research/`, and the runtime's own store in
`clear/`.

## Constraints

- Node ≥20 (`package.json` engines). No build step at run time: code runs from TypeScript sources or
  from the output built at publish time.
- Offline by default: no network call happens without an explicit command from the person (spec Q17).
- Apache-2.0 (`LICENSE`, `package.json`).
- English everywhere — code, comments, documents, tool names, UI. `design/` documents stay Ukrainian.
- Every adapter row carries the URL of its primary source in code; a row without it is not accepted.
- Symlink only where the harness documents it; copy everywhere else.
- Artifact scripts are never executed during an install; the package path uses
  `npm ci --ignore-scripts`.
- Pages meet WCAG 2.2 AA: 4.5:1 contrast, keyboard navigation, visible focus,
  `prefers-reduced-motion`.
- Commits: author and committer `Denys Omelchenko <denysomelchenko.dev@gmail.com>`, one conventional
  commit per logical step.
- Commits stay local: this repository has no remote, so there is nowhere to push. Adding one is the
  owner's decision (`docs/agents/AGENT-DECISIONS-PENDING.md`, D-4).
- `clear/` is not hand-edited. Long-lived infrastructure starts only when a plan step or the person
  asks for it.

Source: the P1 plan's Global Constraints,
`docs/superpowers/plans/2026-10-15-p1-core-and-agent-path.md` lines 20–28, plus the measured
identity of HEAD `86d829d`. That range carries every bullet above except the three named here, and
these three are stated as this repository's own rules rather than attributed to a source that does
not carry them:

- **One conventional commit per logical step** (the second half of the commit bullet): the plan fixes
  the author and committer identity (line 22) and says nothing about granularity. This rule is what
  the repository's own history shows — 26 commits before this set, every one carrying a conventional
  prefix — and the first commit that breaks it belongs in `docs/agents/AGENT-DEFECTS.md`.
- **Long-lived infrastructure starts only when a plan step or the person asks for it**: introduced by
  this operating file. `design/PROPOSAL.md:612` carries only the narrower half — that `clear/` is a
  research workspace rather than product state.
- **Commits stay local**: `git remote -v` is empty (measured 2026-10-15, `docs/agents/AGENT-JOURNAL.md`),
  so there is nowhere to push; adding a remote is the owner's decision,
  `docs/agents/AGENT-DECISIONS-PENDING.md` D-4.

## Verification commands

The six commands below are the ones measured to pass in this repository (2026-10-15, node v24.19.0,
HEAD `86d829d`, in the order CI runs them; the Tokens row was measured 2026-10-16 and CI runs it
since, between the build and the workspace gate). `scripts/check-workspace.mjs` reads this table row
by row and fails on each of these:

- every Command cell is byte for byte the invocation of one entry of
  `scripts/verification-commands.json`, and every entry of that file is named by a row — both
  directions, no extra row and no extra entry;
- every Runs cell is byte for byte the script body the same file records for that command, and that
  body must still equal the `package.json` script it claims — table, list and `package.json` are one
  chain, and a drifted body fails the run;
- the three numbers that file recomputes from the tree — 32 TypeScript sources, 14 test files, 18
  built modules — must appear in the measured cells of the row that claims them, so a cell cannot say
  33 where the tree holds 32;
- the four ledger files exist and are not empty, every backticked repository path resolves, and no
  `TBD`/`FIXME`/`XXX` marker stands in this file or the top-level ledger.

| Check | Command | Runs | Measured 2026-10-15, counters and test count re-measured 2026-10-17 |
|---|---|---|---|
| Types | `pnpm typecheck` | `tsc -p tsconfig.json --noEmit` | exit 0 — 0 errors over 32 TypeScript sources under `packages/` |
| Tests | `pnpm test` | `vitest run --passWithNoTests` | exit 0 — 14 test files, 119 tests, all passed |
| Build | `pnpm build` | `tsc -p tsconfig.build.json` | exit 0 — 18 built modules in `dist/`, test directories excluded |
| Package | `pnpm check:package` | `node scripts/verify-package.mjs` | exit 0 — 7 ok lines, 0 FAIL; the tarball holds 21 files |
| Agent path | `pnpm test:e2e` | `node scripts/e2e-mcp.mjs` | exit 0 — 10 ok lines, 0 FAIL; the built server advertises 8 tools |
| Tokens | `pnpm check:tokens` | `node scripts/generate-tokens.mjs --check` | exit 0 — both generated artifacts are byte-identical to `packages/web/src/tokens.css`, and a hand edit exits 1 |

Two numbers carry the weight:

- The test count, because the test command runs with `--passWithNoTests`: on zero test files vitest
  prints "No test files found, exiting with code 0" and exits 0, so a vanished suite passes green.
  The count is the evidence, and the workspace gate recomputes the file count from the tree.
- The build, because the package check and the agent path read the built output rather than the
  sources: both are valid only after a fresh build, and CI keeps that order.

Everything else this file states is recorded, not recomputed — the gate cannot re-derive it without
running commands it is not allowed to run: 14 test files and 119 tests, 7 and 10 `ok` lines, 21 tarball
files, 8 tools, 14 sample hooks, 26 commits before this set, five source trees, seven source reports,
the node version and HEAD. Those are dated measurements; a later run that disagrees with one of them is a finding for
`docs/agents/AGENT-DEFECTS.md`, not a gate failure. The gate never runs a command, so it can show that
the table and the measurements agree — never that a command passes.

The size of the tree is deliberately not stated anywhere in this file: every commit that adds a file
falsifies such a count, and this file has already been caught by its own rule that way. Measure it when
it is actually needed, with `git ls-files | wc -l`.

## Enforcement

Rules that matter are held outside prose, or they are held nowhere. The workspace gate is
`scripts/check-workspace.mjs`, run as `pnpm check:workspace`; in CI it runs after the build.

| Rule | Held by | Honest limit |
|---|---|---|
| The six commands above | `.github/workflows/ci.yml`, job `gate`, on every push and pull request, on node 20 and 22 | CI has never run from this copy — there is no remote. The measurement above is local, on node v24.19.0, one run per command. All six are CI steps: `pnpm check:tokens` joined them on 2026-10-17, between the build and the workspace gate |
| This table against the measured list | the workspace gate, in both directions: every Command cell names a measured command and every measured command is named by a row; every Runs cell equals the body `scripts/verification-commands.json` records and `package.json` runs; the three numbers that file recomputes stand in the measured cells of the row that claims them | it proves that the table, the list and `package.json` agree; it never runs a command, so it cannot show that a command passes, and the numbers it does not recompute are recorded only |
| Numbers recorded as measurements | the same gate recomputes 32 TypeScript sources, 14 test files and 18 built modules from the tree and requires each number in the row that claims it | every other number in this file is recorded, not recomputed: 14 test files and 119 tests, 7 and 10 `ok` lines, 21 tarball files, 8 tools, 14 sample hooks, 26 commits before this set, five source trees, seven source reports, node v24.19.0 and HEAD `86d829d`. The tracked-file count is not among them, because this file does not state it at all — measure it with `git ls-files \| wc -l` |
| Every repository path this file names | the same gate resolves each backticked token that carries a slash and a known file extension | three kinds of token are outside it: absolute paths, bare file names, and directories, which carry no extension — `packages/core/`, `docs/agents/defects/` and `scripts/` are never resolved |
| Placeholder markers in this file and in the ledger | the same gate, over this file and the top-level files under `docs/agents/` | a marker inside a nested file under `docs/agents/defects/` is not read by it |
| The ledger files exist and carry content | the same gate | presence and non-emptiness, not truth |
| Commit identity and commit messages | nothing | `.git/hooks/` holds 14 sample files and no active hook, git config `core.hooksPath` is unset, there is no Husky installation, and `package.json` has no install-time hook. The identity rule above holds by convention |
| Plan checkboxes and queue statuses | nothing | a ticked box or a `DONE` row is a claim until a measurement sits in the journal |

## Definition of done

A step is done when all of this holds:

1. The commands that apply ran in this session, and their output is in the transcript. A claim
   without output is not evidence.
2. The numbers are recorded, not only the exit codes — for the test command, the test count.
3. A test was seen failing before it passed; a step with no runnable test (a document, a configuration
   file) says so instead of faking one. The workspace gate is not in that class: its test is
   `node scripts/check-workspace.mjs --self-test` — a positive control plus one fixture per refusal —
   and it is run whenever the gate changes.
4. One conventional commit (`feat:`, `fix:`, `test:`, `docs:`, `chore:`) with the identity from
   Constraints, and the work is committed rather than left in the tree.
5. An entry appended to `docs/agents/AGENT-JOURNAL.md` with what was measured.
6. The queue row, the plan checkbox and every document the change invalidates are updated in the same
   step. A citation that no longer points at the right line is a defect, and defects go to
   `docs/agents/AGENT-DEFECTS.md`.

## Work discovery

`docs/agents/AGENT-QUEUE.md` is the only ordered backlog: take the first row whose status is `TODO`.
Each row names its `Queue source:` — the P1 plan's checklists, `design/open-points.md`, or the
enforcement section above — together with the file and lines it came from. The plan carries the
per-step detail. A task that no plan, queue row or defect names is not worked on.

Decisions the person reserves to themselves live in `docs/agents/AGENT-DECISIONS-PENDING.md`: record
the question and the evidence there, assume no answer, and continue with the work that does not
depend on it. An owner's decision is recorded in that file, and nowhere else.

Defects live in `docs/agents/AGENT-DEFECTS.md`, with one detail file per defect under
`docs/agents/defects/`.

Before claiming done, run the workspace gate — `scripts/check-workspace.mjs` — and put its exit code
in the journal.
