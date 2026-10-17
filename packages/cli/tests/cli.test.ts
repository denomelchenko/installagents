import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EXIT, runCli } from "../src/index.js";

interface World { home: string; projectRoot: string; skill: string; name: string; lines: string[] }
function world(): World {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  mkdirSync(join(skill, "scripts"), { recursive: true });
  writeFileSync(join(skill, "scripts", "run.sh"), "echo hi");
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()!, lines: [] };
}
const deps = (w: World) => ({ home: w.home, projectRoot: w.projectRoot, out: (l: string) => w.lines.push(l) });

describe("cli", () => {
  it("installs, verifies, lists, detects drift and removes", async () => {
    const w = world();
    expect(await runCli(["install", w.skill, "--target", "codex,claude-code"], deps(w))).toBe(EXIT.clean);
    expect(w.lines.join("\n")).toContain("installed");
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const rows = JSON.parse(w.lines.join("\n")) as { name: string; harness: string; origin: string }[];
    const mine = rows.filter((r) => r.name === w.name);
    expect(mine.length).toBe(3); // claude-code + codex + openhands all read the same .agents/skills bytes
    expect(mine.every((r) => r.origin === "hub")).toBe(true);
    writeFileSync(join(w.home, ".agents", "skills", w.name, "SKILL.md"), "# changed");
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.clean);
  });

  // The plan's Task 7 Step 1, verbatim: install <dir> --target codex → file on disk →
  // verify exit 0 → change one byte → verify exit 3 → remove takes back only its own.
  // Runs against a throwaway HOME (mkdtempSync); the real $HOME is only ever read, at
  // the end, to show the bytes did not land there.
  it("Plan Task 7 Step 1: install → verify 0 → one byte → verify 3 → remove only its own", async () => {
    const w = world();
    const ours = join(w.home, ".agents", "skills", w.name);

    // A foreign artifact in the same harness root: remove must not take it, and it is
    // not the hub's to remove. Seeded before the install so `verify` sees it too.
    const foreign = join(w.home, ".agents", "skills", "foreign-skill");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# foreign\n");

    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    expect(readFileSync(join(ours, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(join(ours, "scripts", "run.sh"), "utf8")).toBe("echo hi");

    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);

    writeFileSync(join(ours, "SKILL.md"), `${readFileSync(join(ours, "SKILL.md"), "utf8")}x`);
    w.lines = [];
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.drift);
    expect(w.lines.join("\n")).toContain("drift");

    w.lines = [];
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.clean);
    expect(existsSync(ours)).toBe(false);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign\n");

    // What remove refused to touch is still not ours.
    w.lines = [];
    expect(await runCli(["remove", "foreign-skill"], deps(w))).toBe(EXIT.needsHuman);
    expect(w.lines.join("\n")).toContain("not ours");
    expect(existsSync(join(foreign, "SKILL.md"))).toBe(true);

    // The lock is clean too: the hub no longer knows the artifact, only sees the foreign row.
    w.lines = [];
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    const rows = JSON.parse(w.lines.join("\n")) as { name: string; origin: string }[];
    expect(rows.some((r) => r.name === w.name)).toBe(false);
    expect(rows.find((r) => r.name === "foreign-skill")?.origin).toBe("foreign");

    // Read-only control: the cycle wrote into the throwaway home, never the operator's.
    const realHome = process.env["HOME"];
    if (realHome) {
      expect(existsSync(join(realHome, ".agents", "skills", w.name))).toBe(false);
      expect(existsSync(join(realHome, ".claude", "skills", w.name))).toBe(false);
    }
  });

  // Plan Task 7 exit codes: 2 is "changed/conflicting". A directory that is present under our
  // name, in a harness root, with no lock entry behind it is somebody else's — installing over it
  // used to exit 0 and replace the bytes. The bytes are compared before and after, not just the
  // code, because the point of the branch is that nothing was written.
  it("refuses to install over an artifact the hub does not own, and exits 2", async () => {
    const w = world();
    const foreign = join(w.home, ".agents", "skills", w.name);
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# foreign, not ours\n");

    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.conflict);
    expect(w.lines.join("\n")).toContain("conflict");
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign, not ours\n");
    expect(existsSync(join(foreign, "scripts"))).toBe(false); // the whole source tree stayed out

    // Nothing was recorded, so the artifact is still nobody's: a later install still refuses,
    // and remove still declines to touch it.
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    w.lines = [];
    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.conflict);
    expect(await runCli(["remove", w.name], deps(w))).toBe(EXIT.needsHuman);
    expect(readFileSync(join(foreign, "SKILL.md"), "utf8")).toBe("# foreign, not ours\n");

    // With the same name in the lock, the destination is ours to replace — including after its
    // bytes changed, because reinstall is the only repair `doctor` offers.
    const locked = world();
    expect(await runCli(["install", locked.skill, "--target", "codex"], deps(locked))).toBe(EXIT.clean);
    const ours = join(locked.home, ".agents", "skills", locked.name, "SKILL.md");
    writeFileSync(ours, "# changed underneath\n");
    locked.lines = [];
    expect(await runCli(["install", locked.skill, "--target", "codex"], deps(locked))).toBe(EXIT.clean);
    expect(readFileSync(ours, "utf8")).toBe("# demo");
  });

  // D-10, second half: `Store`'s constructor creates `blobs/` and `trees/`, and runCli built it
  // before it looked at the command — so every invocation, including a read-only one, wrote
  // `~/.installagents/store/` into the caller's home. The store is built where bytes are first
  // written now, so a read-only verb (and a bare call that only prints usage) leaves nothing.
  it("read-only verbs leave no store behind; the first write creates it", async () => {
    const w = world();
    const state = join(w.home, ".installagents");

    expect(await runCli(["list"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["list", "--json"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["verify"], deps(w))).toBe(EXIT.clean);
    expect(await runCli(["doctor"], deps(w))).toBe(EXIT.clean);
    expect(await runCli([], deps(w))).toBe(EXIT.needsHuman);
    expect(existsSync(state)).toBe(false);

    expect(await runCli(["install", w.skill, "--target", "codex"], deps(w))).toBe(EXIT.clean);
    expect(existsSync(join(state, "store", "blobs"))).toBe(true);
    expect(existsSync(join(state, "store", "trees"))).toBe(true);
    expect(existsSync(join(state, "lock.json"))).toBe(true);
  });

  // D-10, first half: `bin.ts` ended with `process.exit(code)`, which cut `serve` the moment
  // `runCli` resolved — `serveSite` resolves when the socket is bound, and the open socket is what
  // keeps the process alive afterwards. The decision is asserted from the source because
  // `pnpm test` runs before `pnpm build`: a vitest test that needs `dist/` would not be honest.
  // The process-level proof is the hand-run of `dist/cli/src/bin.js` recorded in the task output.
  it("the CLI entry records the exit code instead of forcing the process to exit", () => {
    const bin = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "bin.ts"), "utf8");
    expect(bin).not.toContain("process.exit(");
    expect(bin).toContain("process.exitCode");
  });
});
