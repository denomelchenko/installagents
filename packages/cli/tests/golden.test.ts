import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../src/index.js";

// H5.1: the snapshots in `tests/golden/` are the baseline the A3 refactor is judged against, and
// until this file existed nothing read them — a criterion "the golden output is unchanged" was
// satisfied by an empty comparison. One snapshot per verb, one world each: the fixture names the
// world, `$FIXTURE` is that world's root, so a snapshot carries no machine path.
const GOLDEN = fileURLToPath(new URL("../../../tests/golden/", import.meta.url));
// The printed unlock command names this checkout's build.
const REPO = fileURLToPath(new URL("../../../", import.meta.url));

// Confirmation snapshots stand on the OS approval seam: the injected approver approves and the
// captured lines are what the command prints around the native dialog.
const deps = (fixture: string) => ({
  home: join(fixture, "home"),
  projectRoot: join(fixture, "project"),
  out: () => {},
  approveOs: async () => ({ approved: true as const }),
});

function demoSkill(fixture: string): string {
  const skill = join(fixture, "demo-skill");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return skill;
}

/** Snapshots of an update, verify, or remove stand on an install that already happened. */
async function installed(fixture: string): Promise<void> {
  const skill = demoSkill(fixture);
  expect(await runCli(["install", skill, "--target", "codex", "--confirm"], deps(fixture)), "the install the snapshot stands on").toBe(0);
}

async function installedProject(fixture: string): Promise<void> {
  const skill = demoSkill(fixture);
  expect(await runCli(["install", skill, "--target", "codex", "--project", "--confirm"], deps(fixture)), "the project install the snapshot stands on").toBe(0);
}

// A setting-up is either a few sync writes or an install that has to finish first.
type Setup = (fixture: string) => unknown;
const worlds: Record<string, Setup> = {
  "list-empty": (fixture) => mkdirSync(join(fixture, "home"), { recursive: true }),
  "foreign-artifact": (fixture) => {
    // A skill directory the hub never wrote: `list` must name it foreign, which is the row that has
    // no lock record and no store bytes behind it.
    const theirs = join(fixture, "home", ".claude", "skills", "foreign-skill");
    mkdirSync(theirs, { recursive: true });
    writeFileSync(join(theirs, "SKILL.md"), "# theirs, not the hub's");
  },
  "broken-state": (fixture) => {
    mkdirSync(join(fixture, "home", ".installagents"), { recursive: true });
    writeFileSync(join(fixture, "home", ".installagents", "state.json"), "{ not json");
  },
  "install-confirmed": (fixture) => {
    mkdirSync(join(fixture, "home"), { recursive: true });
    demoSkill(fixture);
  },
  "verify-clean": installed,
  "remove-preview": installed,
  "remove-project-preview": installedProject,
  "unlock-cleared": (fixture) => {
    mkdirSync(join(fixture, "home", ".installagents"), { recursive: true });
    writeFileSync(join(fixture, "home", ".installagents", "lock.json.writer"), "999999\n");
  },
  "update-preview": async (fixture) => {
    await installed(fixture);
    writeFileSync(join(fixture, "demo-skill", "SKILL.md"), "# demo v2");
  },
  "update-scope-all": installed,
  "remove-scope-all": installed,
  "export-preview": (fixture) => mkdirSync(join(fixture, "home"), { recursive: true }),
  "export-replace-preview": (fixture) => {
    mkdirSync(join(fixture, "home"), { recursive: true });
    mkdirSync(join(fixture, "site"), { recursive: true });
    writeFileSync(join(fixture, "site", "theirs.txt"), "not ours\n");
  },
  // `doctor` prints a finding per thing a person must fix and answers exit 3 for any of them — a note
  // included, since D-103 found it answering 1 while printing `missing 0` — so the empty world and a
  // world with one stale writer lock are the two ends a move of this verb has to keep.
  "doctor-clean": (fixture) => mkdirSync(join(fixture, "home"), { recursive: true }),
  "doctor-stale-lock": (fixture) => {
    mkdirSync(join(fixture, "home", ".installagents"), { recursive: true });
    // A pid no process holds: the lock is stale, and only an explicit unlock clears it.
    writeFileSync(join(fixture, "home", ".installagents", "lock.json.writer"), "999999\n");
  },
};

interface Snapshot { argv: string[] }
function parse(text: string): Snapshot {
  const argvEnd = text.indexOf("\n");
  const body = text.slice(argvEnd + 1);
  const out = body.indexOf("--- stdout ---\n");
  const err = body.indexOf("--- stderr ---\n");
  const code = body.indexOf("--- exit code: ");
  expect(out, "a snapshot needs a stdout section").toBeGreaterThan(-1);
  expect(err, "a snapshot needs a stderr section").toBeGreaterThan(out);
  expect(code, "a snapshot needs an exit code").toBeGreaterThan(err);
  return { argv: text.slice("$ installagents".length, argvEnd).trim().split(/\s+/).filter(Boolean) };
}

// What the run produced, in the same shape the file is written in, so the comparison is the whole
// snapshot and not one field of it: a changed refusal sentence or a moved exit code both fail.
function render(command: string[], stdout: string[], stderr: string[], exit: number): string {
  // An empty section is one blank line, which is what the snapshots carry for `stderr`.
  const section = (name: string, lines: string[]) => `--- ${name} ---\n${lines.length ? lines.map((l) => `${l}\n`).join("") : "\n"}`;
  return `$ installagents ${command.join(" ")}\n${section("stdout", stdout)}${section("stderr", stderr)}--- exit code: ${exit}\n`;
}

describe("golden CLI snapshots", () => {
  for (const file of readdirSync(GOLDEN).filter((f) => f.endsWith(".txt")).sort()) {
    const name = file.slice(0, -".txt".length);
    it(name, async () => {
      const setup = worlds[name];
      if (!setup) throw new Error(`no world for ${file}: a snapshot nothing can run satisfies nothing`);
      const root = mkdtempSync(join(tmpdir(), `golden-${name}-`));
      try {
        const fixture = join(root, name);
        mkdirSync(fixture, { recursive: true });
        await setup(fixture);
        const expected = readFileSync(join(GOLDEN, file), "utf8");
        const { argv } = parse(expected);
        const command = argv.map((a) => a.split("$FIXTURE").join(root));

        const stdout: string[] = [];
        const stderr: string[] = [];
        const realWrite = process.stderr.write;
        process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof realWrite;
        let exit: number;
        try {
          exit = await runCli(command, { ...deps(fixture), out: (line) => { stdout.push(line); } });
        } finally {
          process.stderr.write = realWrite;
        }

        // The world's own tmp path goes back to the placeholder; anything else machine-specific is a
        // snapshot that cannot be compared on another machine, and it fails here rather than drifting.
        // `realpath` first: macOS hands out `/var/…` and the hub resolves it to `/private/var/…`.
        // The plan digest hashes canonical absolute paths under the random temp root, so its
        // value cannot be portable; normalizing only well-formed 64-hex lines keeps their shape checked.
        const got = render(argv, stdout, stderr, exit)
          .split(realpathSync(root)).join("$FIXTURE")
          .split(root).join("$FIXTURE")
          .split(REPO).join("$REPO/")
          .replace(/^(  plan digest )[0-9a-f]{64}$/gm, "$1$PLAN_DIGEST");
        // `GOLDEN_WRITE=1` rewrites the snapshot instead of comparing it. It exists because a
        // snapshot nobody can regenerate is one people stop trusting; a review reads the diff.
        if (process.env.GOLDEN_WRITE === "1") { writeFileSync(join(GOLDEN, file), got); return; }
        expect(got).toBe(expected);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  }
});
