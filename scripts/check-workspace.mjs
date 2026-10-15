#!/usr/bin/env node
// The workspace gate: it keeps the AGENTS.md command table tied to measured truth.
//
// It asserts structure, never prose:
//   1. every row of the `Verification commands` table in AGENTS.md names a command
//      that scripts/verification-commands.json records as measured to pass, and
//      every entry of that file is named by a row — byte for byte, both ways;
//   2. the cell after the command cell ("Runs") is byte for byte the script body
//      the contract records for that command, and that body in turn must equal the
//      package.json scripts.* entry it claims — one chain, not three claims;
//   3. every entry was measured with exit code 0;
//   4. the numbers the contract recomputes from the tree must appear in the cells
//      after the Runs cell of the row that claims them, so a cell reading "29
//      TypeScript sources" cannot become false without the run failing;
//   5. every backticked repository path AGENTS.md names resolves on disk;
//   6. AGENTS.md and the docs/agents/ ledger carry no TBD/FIXME/XXX placeholder;
//   7. AGENTS.md and the four ledger files it names exist and are not empty;
//   8. the static counters recorded in the contract (29 sources, 12 test files,
//      17 built modules) still describe the tree.
//
// It checks the command cell, the Runs cell and the recomputed numbers of every
// row. The rest of the measured prose — 42 tests, 20 tarball files, 8 tools — is
// recorded, not recomputed, and AGENTS.md says so in the same paragraph.
//
// What it does NOT do: it never runs one of the verification commands, never
// opens a socket, and never writes outside its own temporary directory. It cannot
// prove that a command passes; it proves that the table and the measured list
// still agree, which is the one thing no human review can keep true.
//
// Two rules exist because their absence was measured to certify nothing:
//   - `pnpm test` is `vitest run --passWithNoTests`. On zero test files vitest
//     prints "No test files found, exiting with code 0" and exits 0, so a
//     vanished test set passes green. The test-set size is therefore checked as
//     a NUMBER (counters.packagesTestFiles), never inferred from an exit code.
//   - a table row below a blank line is a row a naive parser skips. The parser
//     here scans every line of the section rather than a contiguous table, and
//     the self-test's intact fixture carries a blank line between two rows: a
//     parser that required adjacency would parse four commands, not five, and the
//     control would refuse to certify the run.
//
// A positive control runs first, on inline near-misses: a checker that cannot
// refuse a fixture it was built to refuse has no business reporting success.
//
// Usage:
//   node scripts/check-workspace.mjs                    check this repository
//   node scripts/check-workspace.mjs --self-test        control + broken fixtures
//   node scripts/check-workspace.mjs --root <dir>       check another tree
//
// Standard library only. Exit code 0 only when nothing failed.

import {
  readFileSync,
  existsSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  cpSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const SELF_PATH = fileURLToPath(import.meta.url);
const REPO_ROOT = resolve(dirname(SELF_PATH), '..');

const AGENTS = 'AGENTS.md';
const CONTRACT = 'scripts/verification-commands.json';
const LEDGER_FILES = [
  'docs/agents/AGENT-QUEUE.md',
  'docs/agents/AGENT-JOURNAL.md',
  'docs/agents/AGENT-DEFECTS.md',
  'docs/agents/AGENT-DECISIONS-PENDING.md',
];

// A table cell counts as a command cell only when it contains a backticked
// `pnpm <script>` token: no arguments, no flags, nothing after it. `pnpm install
// --frozen-lockfile` and a prose `` `pnpm` `` are therefore not commands, and the
// notes column cannot manufacture a row.
const PNPM_COMMAND = /^pnpm\s+[A-Za-z0-9:_-]+$/;
const TABLE_ROW = /^\s*\|(.+)\|\s*$/;
const TABLE_SEPARATOR = /^:?-{2,}:?$/;
const BACKTICKED = /`([^`]+)`/g;

// A path claim is a backticked token with a slash and a known extension. A bare
// name in prose ("package.json", the word "AGENTS.md") is a name, not a claim
// about where a file lives, and flagging those produces nothing but noise. The
// look-behind consumer below drops tokens that are the tail of an absolute path
// (`/Users/.../x.md`, `~/x/y.md`), which are not this repository's business.
const PATH_CLAIM = /`([A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+\.(?:md|mjs|cjs|js|ts|tsx|json|ya?ml|sh|py))`/g;

// A placeholder token, searched outside fenced blocks and inline code spans: the
// operating file has to be able to spell the rule that forbids them, and
// `` `TBD` `` is how a rule quotes a token. A bare TBD is a placeholder.
const PLACEHOLDER = /\b(?:TBD|FIXME|XXX)\b/;

// --- output ----------------------------------------------------------------

function makeRun(root) {
  return {
    root,
    ok: [],
    notes: [],
    problems: [],
    pass(msg) {
      this.ok.push(msg);
    },
    note(msg) {
      this.notes.push(msg);
    },
    bad(msg) {
      this.problems.push(msg);
    },
  };
}

const rel = (root, abs) => relative(root, abs).split('\\').join('/');

// --- parsers (pure, so the control exercises the same code the run does) ----

function headingOf(line) {
  const m = /^(#{1,6})\s+(.*\S)\s*$/.exec(line);
  return m ? { level: m[1].length, title: m[2] } : null;
}

function parseCommandTable(text) {
  const lines = text.split(/\r?\n/);
  let start = 0;
  let end = lines.length;
  let scope = 'the whole file (no heading matching /verification commands/i)';
  for (let i = 0; i < lines.length; i++) {
    const h = headingOf(lines[i]);
    if (!h || !/verification\s+commands/i.test(h.title)) continue;
    start = i + 1;
    end = lines.length;
    for (let j = start; j < lines.length; j++) {
      const hj = headingOf(lines[j]);
      if (hj && hj.level <= h.level) {
        end = j;
        break;
      }
    }
    scope = `section "${h.title}" (lines ${start + 1}-${end})`;
    break;
  }
  const rows = [];
  for (let i = start; i < end; i++) {
    const m = TABLE_ROW.exec(lines[i]);
    if (!m) continue;
    const cells = m[1].split('|').map((c) => c.trim());
    if (cells.every((c) => c === '' || TABLE_SEPARATOR.test(c))) continue;
    for (let c = 0; c < cells.length; c++) {
      const found = [...cells[c].matchAll(BACKTICKED)]
        .map((x) => x[1])
        .filter((t) => PNPM_COMMAND.test(t));
      if (found.length > 0) {
        // The cell right after the command carries the script body ("Runs"); what
        // follows it is the measured prose, where the recomputed numbers appear.
        rows.push({
          line: i + 1,
          cell: c + 1,
          command: found[0],
          runs: c + 1 < cells.length ? cells[c + 1] : null,
          rest: cells.slice(c + 2).join(' | '),
          text: lines[i].trim(),
        });
        break;
      }
    }
  }
  return { rows, scope };
}

// The table writes the script body as one backticked span; a bare cell is taken
// as written. Unwrapping the span is what makes the Runs check byte for byte
// rather than "looks similar".
function cellText(cell) {
  const text = (cell ?? '').trim();
  const m = /^`([^`]+)`$/.exec(text);
  return m ? m[1] : text;
}

// A recorded number counts only as a whole token: `129 sources` must not satisfy
// a counter of 29, and neither may `1.29`.
function statesNumber(cells, value) {
  return new RegExp(`(^|[^0-9])${value}([^0-9]|$)`).test(cells ?? '');
}

function pathClaims(text) {
  const claims = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    for (const m of lines[i].matchAll(PATH_CLAIM)) {
      if (lines[i][m.index - 1] === '/') continue; // tail of an absolute path
      claims.push({ line: i + 1, path: m[1] });
    }
  }
  return claims;
}

// Replace fenced blocks and inline spans with spaces of equal length, so a hit
// still points at the original line and column.
function maskCode(text) {
  const fenced = text.replace(/```[\s\S]*?(?:```|$)/g, (m) => m.replace(/[^\n]/g, ' '));
  return fenced.replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
}

function placeholderHits(text) {
  const masked = maskCode(text).split(/\r?\n/);
  const original = text.split(/\r?\n/);
  const hits = [];
  for (let i = 0; i < masked.length; i++) {
    if (!PLACEHOLDER.test(masked[i])) continue;
    const line = (original[i] ?? '').trim();
    hits.push({ line: i + 1, text: line.length > 120 ? `${line.slice(0, 117)}...` : line });
  }
  return hits;
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) walkFiles(abs, out);
    else if (entry.isFile()) out.push(abs);
  }
  return out;
}

// The static part of each recorded measurement, recomputed from the tree. A
// counter the script does not know how to recompute is refused rather than
// ignored: a check the gate cannot perform must not look like one that passed.
const COUNTERS = {
  packagesTsFiles: {
    of: 'pnpm typecheck',
    compute: (root) => walkFiles(join(root, 'packages')).filter((f) => f.endsWith('.ts')).length,
  },
  packagesTestFiles: {
    of: 'pnpm test',
    compute: (root) =>
      walkFiles(join(root, 'packages')).filter((f) => f.endsWith('.test.ts')).length,
  },
  distJsFiles: {
    of: 'pnpm build',
    compute: (root) =>
      existsSync(join(root, 'dist'))
        ? walkFiles(join(root, 'dist')).filter((f) => f.endsWith('.js')).length
        : null,
  },
};

// --- checks ----------------------------------------------------------------

function checkRequiredFiles(root, run) {
  for (const file of [AGENTS, ...LEDGER_FILES]) {
    const abs = join(root, file);
    if (!existsSync(abs)) {
      run.bad(`missing required file: ${file}${file === AGENTS ? ' (the operating file itself)' : ' (a ledger AGENTS.md names)'}`);
      continue;
    }
    const size = statSync(abs).size;
    if (size === 0) {
      run.bad(`empty required file: ${file} (0 bytes) — a truncated ledger reads exactly like a complete one`);
      continue;
    }
    run.pass(`${file} exists (${size} bytes)`);
  }
}

function checkCounters(root, run, contract) {
  const declared = contract.counters ?? {};
  for (const [id, spec] of Object.entries(declared)) {
    const counter = COUNTERS[id];
    if (!counter) {
      run.bad(`${CONTRACT} declares counter "${id}", which this gate cannot recompute — an uncomputable counter must not look checked`);
      continue;
    }
    if (!Number.isInteger(spec?.value) || spec.value < 0) {
      run.bad(`${CONTRACT} counter "${id}" has no non-negative integer "value"`);
      continue;
    }
    const actual = counter.compute(root);
    if (actual === null) {
      run.note(`counter ${id} = ${spec.value} was NOT checked: dist/ is absent, so the built-module count cannot be recomputed — run \`pnpm build\` first (CI runs this gate after the build step)`);
      continue;
    }
    if (actual !== spec.value) {
      run.bad(
        `counter ${id}: ${CONTRACT} records ${spec.value} (measured for \`${counter.of}\` on ${contract.measuredAt ?? 'an unrecorded date'}) but the tree holds ${actual} — the recorded number is no longer true: re-measure, then update ${CONTRACT} and the AGENTS.md row together`,
      );
      continue;
    }
    run.pass(`counter ${id} = ${actual} matches the recorded measurement for \`${counter.of}\``);
  }
}

function checkPlaceholders(root, run, agentsText) {
  const files = [[AGENTS, agentsText]];
  const ledgerDir = join(root, 'docs/agents');
  if (existsSync(ledgerDir)) {
    for (const name of readdirSync(ledgerDir).sort()) {
      if (!name.endsWith('.md')) continue;
      files.push([`docs/agents/${name}`, readFileSync(join(ledgerDir, name), 'utf8')]);
    }
  }
  let linesExamined = 0;
  let hits = 0;
  for (const [file, text] of files) {
    linesExamined += text.split(/\r?\n/).length;
    for (const hit of placeholderHits(text)) {
      hits += 1;
      run.bad(`placeholder: ${file}:${hit.line} carries a TBD/FIXME/XXX token — ${hit.text}`);
    }
  }
  if (hits === 0) {
    run.pass(`no TBD/FIXME/XXX placeholder in ${files.length} file(s), ${linesExamined} line(s) (AGENTS.md + the docs/agents/ ledger, outside code spans)`);
  }
}

function checkPathClaims(root, run, agentsText) {
  const claims = pathClaims(agentsText);
  if (claims.length === 0) {
    run.bad(`${AGENTS} names no backticked repository path at all — a path rule that examines nothing certifies nothing`);
    return;
  }
  let missing = 0;
  for (const claim of claims) {
    const abs = join(root, claim.path);
    if (existsSync(abs)) {
      run.pass(`${AGENTS}:${claim.line} \`${claim.path}\` exists`);
    } else {
      missing += 1;
      run.bad(`${AGENTS}:${claim.line} names \`${claim.path}\`, which does not exist on disk`);
    }
  }
  if (missing === 0) run.pass(`all ${claims.length} backticked path claim(s) in ${AGENTS} resolve on disk`);
}

function checkCommandTable(root, run, agentsText, contractText, contract) {
  const parsed = parseCommandTable(agentsText);
  const entries = Array.isArray(contract.commands) ? contract.commands : [];
  if (parsed.rows.length === 0) {
    run.bad(
      `${AGENTS} documents no command row in ${parsed.scope} — a table the gate cannot parse is a table it cannot check (expected rows of the form | Check | \`pnpm <script>\` | \`<script body>\` | measured … |)`,
    );
    return { entries, rows: [] };
  }
  run.pass(`command table: ${parsed.rows.length} row(s) parsed from ${AGENTS} ${parsed.scope}`);

  const tableLines = new Map();
  const duplicated = new Set();
  for (const row of parsed.rows) {
    if (tableLines.has(row.command)) {
      duplicated.add(row.command);
      continue;
    }
    tableLines.set(row.command, row.line);
  }
  for (const command of duplicated) {
    run.bad(`${AGENTS} documents \`${command}\` twice (first at line ${tableLines.get(command)}) — one row per command`);
  }

  const contractNames = new Set();
  for (const entry of entries) {
    if (typeof entry?.name !== 'string' || !PNPM_COMMAND.test(entry.name)) {
      run.bad(`${CONTRACT} holds an entry whose "name" is not a \`pnpm <script>\` invocation: ${JSON.stringify(entry?.name)}`);
      continue;
    }
    contractNames.add(entry.name);
  }

  const lineOfName = (name) => {
    const needle = `"name": ${JSON.stringify(name)}`;
    const at = contractText.indexOf(needle);
    if (at < 0) return null;
    return contractText.slice(0, at).split('\n').length;
  };

  for (const [command, line] of tableLines) {
    if (contractNames.has(command)) continue;
    run.bad(
      `${AGENTS}:${line} documents \`${command}\`, which ${CONTRACT} does not list as a command measured to pass`,
    );
  }
  // A row that spells the invocation differently (`pnpm run test`) is a near
  // miss, not an absence, and the two want different fixes — so the failure names
  // the token AGENTS.md actually wrote.
  const nearMiss = (name) => {
    const script = name.replace(/^pnpm\s+/, '');
    for (const m of agentsText.matchAll(BACKTICKED)) {
      const token = m[1];
      if (token === name || !token.startsWith('pnpm ')) continue;
      if (token.trim().split(/\s+/).pop() === script) return token;
    }
    return null;
  };
  for (const name of contractNames) {
    if (tableLines.has(name)) continue;
    const at = lineOfName(name);
    const similar = nearMiss(name);
    run.bad(
      `${CONTRACT}${at ? `:${at}` : ''} lists \`${name}\`, which no row of the ${AGENTS} command table documents` +
        (similar ? ` — ${AGENTS} writes \`${similar}\`, and the table must use the measured invocation \`${name}\` byte for byte` : ''),
    );
  }

  const both = [...contractNames].filter((n) => tableLines.has(n));
  if (both.length === tableLines.size && both.length === contractNames.size) {
    run.pass(
      `two-way match: the table and ${CONTRACT} name the same ${both.length} command(s) byte for byte (${both.join(', ')})`,
    );
  }
  return { entries, rows: parsed.rows };
}

// The Runs cell and the recomputed numbers of each row. The two-way check above
// already refused a row that names a command the contract does not hold, so this
// one can look entries up by name.
function checkRowBodies(run, rows, entries, contract) {
  const byName = new Map(entries.filter((e) => typeof e?.name === 'string').map((e) => [e.name, e]));
  const counters = Object.entries(contract.counters ?? {}).filter(([id]) => COUNTERS[id]);
  const checked = new Set();
  for (const row of rows) {
    const entry = byName.get(row.command);
    if (!entry) continue;
    if (row.runs === null) {
      run.bad(
        `${AGENTS}:${row.line} carries no cell after \`${row.command}\`: the Runs column must hold the script body, because that is the cell the gate compares with ${CONTRACT}`,
      );
    } else {
      const runs = cellText(row.runs);
      if (runs === entry.script) {
        run.pass(`${AGENTS}:${row.line} Runs cell matches the contract: \`${runs}\``);
      } else {
        run.bad(
          `${AGENTS}:${row.line} Runs cell is \`${runs}\`, but ${CONTRACT} records the body of \`${entry.name}\` as \`${entry.script}\``,
        );
      }
    }
    for (const [id, spec] of counters) {
      if (spec?.command !== entry.name) continue;
      checked.add(id);
      if (statesNumber(row.rest, spec.value)) {
        run.pass(`${AGENTS}:${row.line} states ${spec.value} in the measured cells (counter ${id})`);
      } else {
        run.bad(
          `${AGENTS}:${row.line} does not state ${spec.value} in the cells after the Runs cell, but ${CONTRACT} records counter ${id} = ${spec.value} for \`${entry.name}\` — the number in the table and the number the tree holds must be the same`,
        );
      }
    }
  }
  const unclaimed = counters.map(([id]) => id).filter((id) => !checked.has(id));
  if (unclaimed.length > 0) {
    run.bad(
      `no table row claims counter(s) ${unclaimed.join(', ')} — a recomputed number no row carries is not tied to the table`,
    );
  }
}

function checkScriptBodies(root, run, entries, pkg) {
  const scripts = pkg?.scripts ?? {};
  const tabulated = new Set();
  for (const entry of entries) {
    if (typeof entry?.name !== 'string') continue;
    const m = /^pnpm\s+(.+)$/.exec(entry.name);
    if (!m) continue;
    const scriptName = m[1];
    tabulated.add(scriptName);
    if (!(scriptName in scripts)) {
      run.bad(`package.json declares no script "${scriptName}", so \`${entry.name}\` cannot run at all`);
      continue;
    }
    if (scripts[scriptName] !== entry.script) {
      run.bad(
        `${CONTRACT} records \`${entry.name}\` as \`${entry.script}\` but package.json script "${scriptName}" is \`${scripts[scriptName]}\``,
      );
      continue;
    }
    run.pass(`script body matches: ${entry.name} → ${entry.script}`);
    if (entry.exitCode !== 0) {
      run.bad(
        `${CONTRACT} records \`${entry.name}\` with exit code ${entry.exitCode}; the verification table documents only commands measured to pass`,
      );
      continue;
    }
    run.pass(`exit code recorded as 0: ${entry.name}${entry.measured ? ` (measured: ${entry.measured})` : ''}`);
  }
  const extra = Object.keys(scripts).filter((s) => !tabulated.has(s));
  if (extra.length > 0) {
    run.note(
      `package.json declares ${Object.keys(scripts).length} script(s); not in the verification table: ${extra.join(', ')} — only measured commands belong in the table, so this is reported, not failed`,
    );
  }
}

function loadJson(root, file, run) {
  const abs = join(root, file);
  if (!existsSync(abs)) {
    run.bad(`missing ${file}` + (file === CONTRACT ? ` — the measured command list this gate compares the table against` : ''));
    return null;
  }
  try {
    return JSON.parse(readFileSync(abs, 'utf8'));
  } catch (error) {
    run.bad(`${file} is not valid JSON: ${error.message}`);
    return null;
  }
}

function checkContractShape(run, contract) {
  for (const key of ['measuredAt', 'source', 'commands', 'counters']) {
    if (contract[key] === undefined) run.bad(`${CONTRACT} has no "${key}" — a measurement with no date or source cannot be re-checked`);
  }
  if (!Array.isArray(contract.commands) || contract.commands.length === 0) {
    run.bad(`${CONTRACT} lists no commands — an empty canonical list matches every table, which is the false guarantee this gate exists to prevent`);
  }
}

// --- the positive control --------------------------------------------------

function positiveControl() {
  const table = [
    '## Verification commands',
    '',
    '| Check | Command | Notes |',
    '|---|---|---|',
    '| One | `pnpm one` | measured |',
    '',
    '| Two | `pnpm two` | same shape as `pnpm one` |',
    '',
  ].join('\n');
  const parsed = parseCommandTable(table);
  if (parsed.rows.length !== 2) {
    return `the table parser found ${parsed.rows.length} of 2 rows in a fixture with a blank line between them (a row below a blank line must not be skipped)`;
  }
  if (parsed.rows[0].command !== 'pnpm one' || parsed.rows[1].command !== 'pnpm two') {
    return `the table parser read ${JSON.stringify(parsed.rows.map((r) => r.command))} instead of ["pnpm one","pnpm two"]`;
  }
  const notesOnly = parseCommandTable('| Check | Notes |\n|---|---|\n| One | see `pnpm install --frozen-lockfile` and `pnpm` |\n');
  if (notesOnly.rows.length !== 0) {
    return 'the table parser accepted a prose mention of pnpm as a command row';
  }
  if (!PLACEHOLDER.test(maskCode('Status: TBD'))) return 'the placeholder rule missed a bare TBD';
  if (PLACEHOLDER.test(maskCode('Never leave `TBD` or a fenced ```TBD``` marker'))) {
    return 'the placeholder rule flagged a token quoted inside a code span';
  }
  const claims = pathClaims('see `/Users/someone/elsewhere/x.md` and `docs/a/b.md`');
  if (claims.length !== 1 || claims[0].path !== 'docs/a/b.md') {
    return `the path rule returned ${JSON.stringify(claims.map((c) => c.path))} instead of ["docs/a/b.md"]`;
  }
  if (!statesNumber('29 TypeScript sources', 29)) {
    return 'the recorded-number rule missed 29 in "29 TypeScript sources"';
  }
  if (statesNumber('129 TypeScript sources', 29)) {
    return 'the recorded-number rule read 129 as 29 — a substring is not the number the tree measured';
  }
  if (cellText('`tsc -p tsconfig.json`') !== 'tsc -p tsconfig.json') {
    return 'the Runs-cell rule did not unwrap a backticked cell';
  }
  if (cellText(' tsc -p tsconfig.json ') !== 'tsc -p tsconfig.json') {
    return 'the Runs-cell rule mangled a bare cell';
  }
  const fourCells = parseCommandTable('| A | `pnpm a` | `tsc -p x.json` | measured: 2 things |\n');
  if (fourCells.rows.length !== 1) return 'the table parser found no row in a four-cell fixture';
  if (fourCells.rows[0].runs !== '`tsc -p x.json`') {
    return `the table parser read the Runs cell as ${JSON.stringify(fourCells.rows[0].runs)} instead of the cell after the command`;
  }
  if (!statesNumber(fourCells.rows[0].rest, 2)) {
    return `the table parser put ${JSON.stringify(fourCells.rows[0].rest)} after the Runs cell instead of the measured cells`;
  }
  return null;
}

// --- the run ---------------------------------------------------------------

function runChecks(root) {
  const run = makeRun(root);
  checkRequiredFiles(root, run);

  const agentsText = existsSync(join(root, AGENTS)) ? readFileSync(join(root, AGENTS), 'utf8') : null;
  const contract = loadJson(root, CONTRACT, run);
  const contractText = existsSync(join(root, CONTRACT)) ? readFileSync(join(root, CONTRACT), 'utf8') : '';
  const pkg = loadJson(root, 'package.json', run);

  if (contract) checkContractShape(run, contract);
  if (agentsText !== null && contract && contractText) {
    const table = checkCommandTable(root, run, agentsText, contractText, contract);
    checkRowBodies(run, table.rows, table.entries, contract);
    checkScriptBodies(root, run, table.entries, pkg);
  }
  if (agentsText !== null) checkPathClaims(root, run, agentsText);
  if (agentsText !== null) checkPlaceholders(root, run, agentsText);
  if (contract) checkCounters(root, run, contract);
  return run;
}

function printRun(run, stream = process.stdout) {
  for (const line of run.ok) stream.write(`ok   ${line}\n`);
  for (const line of run.notes) stream.write(`note ${line}\n`);
  for (const line of run.problems) process.stderr.write(`FAIL ${line}\n`);
  stream.write(
    `\ncheck-workspace: ${run.ok.length} passed, ${run.notes.length} noted, ${run.problems.length} failed — root ${run.root}\n`,
  );
}

// --- the self-test ---------------------------------------------------------
//
// A checker is only as good as its refusals, and a refusal is only as good as
// the fixture that provokes it. Every case below is a fresh copy of the intact
// control fixture with one thing broken; the case passes only when the real
// entry point exits non-zero AND the failure names what was broken, so a case
// cannot pass on an unrelated crash.

const FIXTURE_AGENTS = [
  '# AGENTS.md (self-test fixture)',
  '',
  'A fixture for `node scripts/check-workspace.mjs --self-test`. It names files the',
  'harness creates, and it deliberately breaks its table with a blank line between',
  'two rows: a parser that required adjacency would read four commands, not five.',
  '',
  '## Layout',
  '',
  '- `packages/core/src/index.ts` — the only source file',
  '- `packages/core/tests/index.test.ts` — the only test file',
  '- `dist/index.js` — the only build artifact',
  '- `scripts/verify-package.mjs` — the packaging helper',
  '- `scripts/e2e-mcp.mjs` — the end-to-end helper',
  '- `docs/agents/AGENT-QUEUE.md` — the queue',
  '- `docs/agents/AGENT-JOURNAL.md` — the journal',
  '- `docs/agents/AGENT-DEFECTS.md` — the defect register',
  '- `docs/agents/AGENT-DECISIONS-PENDING.md` — the pending decisions',
  '',
  '## Verification commands',
  '',
  '| Check | Command | Runs | Measured 2026-10-15 |',
  '|---|---|---|---|',
  '| Types | `pnpm typecheck` | `tsc -p tsconfig.json --noEmit` | measured: 0 errors over 2 TypeScript sources |',
  '| Unit tests | `pnpm test` | `vitest run --passWithNoTests` | measured: 1 test file, 1 test |',
  '',
  '| Build | `pnpm build` | `tsc -p tsconfig.build.json` | measured: 1 module in `dist/` |',
  '| Package | `pnpm check:package` | `node scripts/verify-package.mjs` | measured: 7 ok lines |',
  '| End to end | `pnpm test:e2e` | `node scripts/e2e-mcp.mjs` | measured: 10 ok lines |',
  '',
  '## Enforcement',
  '',
  '`node scripts/check-workspace.mjs` compares this table with',
  '`scripts/verification-commands.json`.',
  '',
].join('\n');

const FIXTURE_PKG = {
  name: 'check-workspace-fixture',
  private: true,
  type: 'module',
  scripts: {
    typecheck: 'tsc -p tsconfig.json --noEmit',
    test: 'vitest run --passWithNoTests',
    build: 'tsc -p tsconfig.build.json',
    'check:package': 'node scripts/verify-package.mjs',
    'test:e2e': 'node scripts/e2e-mcp.mjs',
  },
};

const FIXTURE_CONTRACT = {
  measuredAt: '2026-10-15',
  measuredBy: 'check-workspace.mjs --self-test fixture',
  source: 'the fixture package.json scripts.*',
  note: 'Fixture contract. Its counters describe the fixture tree, not the repository.',
  commands: [
    { name: 'pnpm typecheck', script: 'tsc -p tsconfig.json --noEmit', exitCode: 0, measured: '0 errors' },
    { name: 'pnpm test', script: 'vitest run --passWithNoTests', exitCode: 0, measured: '1 test file, 1 test' },
    { name: 'pnpm build', script: 'tsc -p tsconfig.build.json', exitCode: 0, measured: '1 module in dist/' },
    { name: 'pnpm check:package', script: 'node scripts/verify-package.mjs', exitCode: 0, measured: '7 ok lines' },
    { name: 'pnpm test:e2e', script: 'node scripts/e2e-mcp.mjs', exitCode: 0, measured: '10 ok lines' },
  ],
  counters: {
    packagesTsFiles: { value: 2, command: 'pnpm typecheck', how: 'the fixture has one source and one test file' },
    packagesTestFiles: { value: 1, command: 'pnpm test', how: 'the fixture has one *.test.ts' },
    distJsFiles: { value: 1, command: 'pnpm build', how: 'the fixture has one built module' },
  },
};

function writeFixture(target) {
  const files = {
    'AGENTS.md': FIXTURE_AGENTS,
    'package.json': `${JSON.stringify(FIXTURE_PKG, null, 2)}\n`,
    'scripts/verification-commands.json': `${JSON.stringify(FIXTURE_CONTRACT, null, 2)}\n`,
    'scripts/verify-package.mjs': '// fixture helper\n',
    'scripts/e2e-mcp.mjs': '// fixture helper\n',
    'packages/core/src/index.ts': 'export const fixture = true;\n',
    'packages/core/tests/index.test.ts': "import { test } from 'vitest';\ntest('fixture', () => {});\n",
    'dist/index.js': 'export const fixture = true;\n',
    'docs/agents/AGENT-QUEUE.md': '# Queue\n\n- nothing pending in the fixture\n',
    'docs/agents/AGENT-JOURNAL.md': '# Journal\n\n- the fixture was written\n',
    'docs/agents/AGENT-DEFECTS.md': '# Defects\n\n- none in the fixture\n',
    'docs/agents/AGENT-DECISIONS-PENDING.md': '# Pending decisions\n\n- none in the fixture\n',
  };
  for (const [file, body] of Object.entries(files)) {
    const abs = join(target, file);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, body);
  }
}

function readWrite(file, edit) {
  writeFileSync(file, edit(readFileSync(file, 'utf8')));
}

const CASES = [
  {
    what: 'a table row renamed to `pnpm test:unit`, absent from the canonical list',
    expect: 'pnpm test:unit',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) => text.replace('`pnpm test`', '`pnpm test:unit`')),
  },
  {
    what: 'a row that spells the invocation `pnpm run test`, which is not the measured `pnpm test`',
    expect: 'pnpm run test',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) => text.replace('`pnpm test`', '`pnpm run test`')),
  },
  {
    what: 'a Runs cell whose body drifted from the contract (`tsc -p tsconfig.json --noEmit` → `tsc -p tsconfig.json`)',
    expect: 'Runs cell is',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text.replace('`tsc -p tsconfig.json --noEmit` | measured', '`tsc -p tsconfig.json` | measured'),
      ),
  },
  {
    what: 'a row with no cell after the command, so the Runs check is handed nothing',
    expect: 'carries no cell after',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text.replace(
          '| Types | `pnpm typecheck` | `tsc -p tsconfig.json --noEmit` | measured: 0 errors over 2 TypeScript sources |',
          '| Types | `pnpm typecheck` |',
        ),
      ),
  },
  {
    what: 'the recomputed number in a Measured cell drifted (2 TypeScript sources → 3)',
    expect: 'counter packagesTsFiles',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text.replace('over 2 TypeScript sources', 'over 3 TypeScript sources'),
      ),
  },
  {
    what: 'the recomputed number in a Measured cell drifted (1 test file → 2 test files)',
    expect: 'counter packagesTestFiles',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text.replace('measured: 1 test file, 1 test |', 'measured: 2 test files, all passed |'),
      ),
  },
  {
    what: 'the recomputed number in a Measured cell drifted (1 module in `dist/` → 2 modules)',
    expect: 'counter distJsFiles',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text.replace('measured: 1 module in', 'measured: 2 modules in'),
      ),
  },
  {
    what: 'a command in the canonical list (`pnpm lint`) that no table row documents',
    expect: 'pnpm lint',
    break: (root) =>
      readWrite(join(root, CONTRACT), (text) =>
        text.replace(
          '"commands": [',
          '"commands": [\n    { "name": "pnpm lint", "script": "eslint .", "exitCode": 0, "measured": "invented" },',
        ),
      ),
  },
  {
    what: 'a backticked path AGENTS.md names that does not exist on disk',
    expect: 'does not exist on disk',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text.replace('## Enforcement', '- `docs/agents/AGENT-MISSING.md` — a file nothing creates\n\n## Enforcement'),
      ),
  },
  {
    what: 'a bare TBD placeholder in a ledger file',
    expect: 'TBD/FIXME/XXX',
    break: (root) =>
      readWrite(join(root, 'docs/agents/AGENT-QUEUE.md'), (text) => `${text}\nStatus: TBD\n`),
  },
  {
    what: 'a ledger file AGENTS.md names but that does not exist',
    expect: 'missing required file',
    break: (root) => rmSync(join(root, 'docs/agents/AGENT-DECISIONS-PENDING.md')),
  },
  {
    what: 'a ledger file truncated to zero bytes',
    expect: 'empty required file',
    break: (root) => writeFileSync(join(root, 'docs/agents/AGENT-DEFECTS.md'), ''),
  },
  {
    what: 'a canonical entry whose `script` no longer equals the package.json body',
    expect: 'package.json script "build" is',
    break: (root) =>
      readWrite(join(root, CONTRACT), (text) => text.replace('"script": "tsc -p tsconfig.build.json"', '"script": "tsc -p tsconfig.json"')),
  },
  {
    what: 'a test file deleted, so the recorded test-set size is no longer true',
    expect: 'counter packagesTestFiles',
    break: (root) => rmSync(join(root, 'packages/core/tests/index.test.ts')),
  },
  {
    what: 'AGENTS.md missing altogether',
    expect: 'missing required file',
    break: (root) => rmSync(join(root, AGENTS)),
  },
  {
    what: 'a table the parser cannot see, so no row documents anything',
    expect: 'no command row',
    break: (root) =>
      readWrite(join(root, AGENTS), (text) =>
        text
          .split('\n')
          .filter((line) => !/^\|\s*(?:Check\s*\||-{2,}\||Types\s*\||Unit tests\s*\||Build\s*\||Package\s*\||End to end\s*\|)/.test(line))
          .join('\n'),
      ),
  },
];

function runGate(root) {
  return spawnSync(process.execPath, [SELF_PATH, '--root', root], { encoding: 'utf8' });
}

function selfTest() {
  const dir = mkdtempSync(join(tmpdir(), 'check-workspace-selftest-'));
  let failed = 0;
  try {
    const control = join(dir, 'control');
    writeFixture(control);
    const controlRun = runGate(control);
    if (controlRun.status === 0) {
      console.log('ok   control: the intact fixture exits 0 (the checker accepts a consistent workspace)');
    } else {
      failed += 1;
      console.error(`FAIL control: the intact fixture exited ${controlRun.status} — the checker refuses a workspace with nothing wrong in it`);
      process.stderr.write(controlRun.stdout ?? '');
      process.stderr.write(controlRun.stderr ?? '');
    }

    CASES.forEach((testCase, index) => {
      const target = join(dir, `case-${index + 1}`);
      cpSync(control, target, { recursive: true });
      testCase.break(target);
      const result = runGate(target);
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      const named = output.includes(testCase.expect);
      if (result.status !== 0 && named) {
        console.log(`ok   case ${index + 1}: exit ${result.status} — ${testCase.what}; refused with "${testCase.expect}"`);
        return;
      }
      failed += 1;
      if (result.status === 0) {
        console.error(`FAIL case ${index + 1}: exited 0 — ${testCase.what}`);
      } else {
        console.error(
          `FAIL case ${index + 1}: exited ${result.status} but the output never says "${testCase.expect}" — ${testCase.what}`,
        );
      }
      process.stderr.write(output);
    });

    const negatives = CASES.length;
    if (failed > 0) {
      console.error(`\ncheck-workspace --self-test: ${failed} of ${negatives + 1} control(s) did not behave`);
    } else {
      console.log(
        `\ncheck-workspace --self-test: 1 intact control accepted, ${negatives} broken fixture(s) refused with non-zero exit codes`,
      );
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    console.log(
      existsSync(dir)
        ? `note self-test temporary directory NOT removed: ${dir}`
        : `ok   self-test temporary directory removed: ${dir}`,
    );
  }
  process.exit(failed === 0 ? 0 : 1);
}

// --- entry point -----------------------------------------------------------

const controlError = positiveControl();
if (controlError) {
  console.error(`check-workspace: POSITIVE CONTROL FAILED — ${controlError}`);
  console.error('check-workspace: refusing to certify anything while the checker is broken.');
  process.exit(1);
}

const args = process.argv.slice(2);
if (args.includes('--self-test')) {
  console.log('check-workspace: positive control holds (table parser, Runs cell, recorded-number rule, placeholder rule, path rule)');
  selfTest();
}

const rootFlag = args.indexOf('--root');
const root = rootFlag >= 0 && args[rootFlag + 1] ? resolve(args[rootFlag + 1]) : REPO_ROOT;
const run = runChecks(root);
printRun(run);
process.exit(run.problems.length === 0 ? 0 : 1);
