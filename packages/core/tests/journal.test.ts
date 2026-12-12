import { describe, expect, it } from "vitest";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { appendEvent, journalPath, JournalError, type JournalEvent } from "../src/journal.js";
import { installArtifact, installServer, remove } from "../src/usecases.js";

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "journal-"));
  const home = join(root, "home");
  const projectRoot = join(root, "project");
  const skill = join(root, "skill");
  mkdirSync(home, { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { root, home, projectRoot, skill, surface: { home, projectRoot } };
};

/** Every line, parsed: a torn line throws here, which is the write side's own promise (one per line). */
const events = (path: string): JournalEvent[] =>
  readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as JournalEvent);

const rotated = (path: string): string => `${path.slice(0, -".jsonl".length)}.1.jsonl`;

describe("the journal, write side", () => {
  it("writes one JSON object per line, oldest first, 0600 in a 0700 root", () => {
    const w = world();
    appendEvent(w.surface, "user", { verb: "grant", name: "", targets: ["codex"] });
    appendEvent(w.surface, "user", { verb: "refusal", name: "demo", targets: ["codex"] });
    appendEvent({ ...w.surface, by: "mcp" }, "user", { verb: "install", name: "demo", targets: [] });
    const path = journalPath(w.surface, "user");
    const [grant, refusal, install] = events(path);
    expect(grant).toMatchObject({ v: 1, verb: "grant", name: "", scope: "user", by: "cli", result: "ok", targets: ["codex"] });
    expect(refusal).toMatchObject({ verb: "refusal", name: "demo", result: "refused" });
    expect(install).toMatchObject({ verb: "install", by: "mcp" });   // §1: the surface fills `by`, not the command
    expect(Date.parse(grant!.at)).not.toBeNaN();
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(w.home, ".installagents")).mode & 0o777).toBe(0o700);
  });

  it("appends one line per committed verb", async () => {
    const w = world();
    const tree = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(tree.code).toBe(EXIT.clean);
    const server = join(w.root, "server");
    mkdirSync(server);
    const registered = await installServer(adapters, w.surface, "user", { name: "srv", dir: server, server: { command: "node" }, targets: ["codex"], confirmed: true });
    expect(registered.code).toBe(EXIT.clean);
    const gone = await remove(adapters, w.surface, "user", { name: "demo", confirmed: true, force: false });
    expect(gone.code).toBe(EXIT.clean);
    const lines = events(journalPath(w.surface, "user"));
    expect(lines.map((e) => e.verb)).toEqual(["install", "install", "remove"]);
    expect(lines.map((e) => e.name)).toEqual(["demo", "srv", "demo"]);
    expect(lines[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(lines[1]!.digest).toBeUndefined();   // §3.5: a registration's line carries no digest
    expect(lines[2]!.digest).toBe(lines[0]!.digest);
  });

  it("appends nothing for an install that rolls back", async () => {
    const w = world();
    mkdirSync(join(w.home, ".claude"), { recursive: true });
    writeFileSync(join(w.home, ".claude", "skills"), "blocking file\n");   // ENOTDIR on the second target
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(existsSync(journalPath(w.surface, "user"))).toBe(false);   // §3.1: the append is below the catch
  });

  it("rotates once per UTC day and keeps the previous generation", () => {
    const w = world();
    const path = journalPath(w.surface, "user");
    const yesterday = new Date("2026-12-11T10:00:00.000Z");
    appendEvent(w.surface, "user", { verb: "install", name: "yesterday", at: yesterday.toISOString() });
    utimesSync(path, yesterday, yesterday);   // mtime is the last append, and rotation reads no further than it
    appendEvent(w.surface, "user", { verb: "install", name: "today", at: "2026-12-12T10:00:00.000Z" });
    expect(events(rotated(path)).map((e) => e.name)).toEqual(["yesterday"]);
    expect(events(path).map((e) => e.name)).toEqual(["today"]);
  });

  // A refusal must not bring a hub into a home that has none: a preview that writes nothing is the
  // promise `prune`'s own case holds, and the same line applies to every other verb's refusal.
  it("leaves a home with no hub alone when the verb is refused", () => {
    const w = world();
    appendEvent(w.surface, "user", { verb: "refusal", name: "demo", targets: [] });
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    // With a root, the refusal is written like any other line.
    appendEvent(w.surface, "user", { verb: "install", name: "demo", targets: ["codex"] });
    appendEvent(w.surface, "user", { verb: "refusal", name: "demo", targets: [] });
    expect(events(journalPath(w.surface, "user")).map((e) => e.verb)).toEqual(["install", "refusal"]);
  });

  // The line has to say which direction it went; `grant` for both could not be read.
  it("names a revoke as its own verb", () => {
    const w = world();
    appendEvent(w.surface, "user", { verb: "revoke", name: "", targets: [] });
    expect(events(journalPath(w.surface, "user"))[0]!.verb).toBe("revoke");
  });

  it("drops a source outside the pattern instead of writing it", () => {
    const w = world();
    appendEvent(w.surface, "user", { verb: "install", name: "demo", source: "/Users/someone/skill", targets: ["codex"] });
    appendEvent(w.surface, "user", { verb: "install", name: "demo", source: "local", targets: ["codex"] });
    const [bad, good] = readFileSync(journalPath(w.surface, "user"), "utf8").split("\n");
    expect(JSON.parse(bad!).source).toBeUndefined();
    expect(bad).not.toContain("/Users/someone/skill");
    expect(JSON.parse(good!).source).toBe("local");
  });

  // §6.3: the one thing `O_APPEND` cannot do by itself. A crash leaves a fragment; the next append must
  // drop it, not weld a good line onto it — a welded pair is damage in the middle of the file, which §4
  // refuses forever after.
  it("cuts a torn tail instead of welding the next line onto it", () => {
    const w = world();
    appendEvent(w.surface, "user", { verb: "install", name: "demo", digest: "a".repeat(64) });
    const file = journalPath(w.surface, "user");
    appendFileSync(file, '{"v":1,"at":"2026-12-12T1');   // the crash: no newline, no end
    appendEvent(w.surface, "user", { verb: "remove", name: "demo", digest: "a".repeat(64) });
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(() => JSON.parse(line) as unknown).not.toThrow();
    expect(lines.map((l) => (JSON.parse(l) as { verb: string }).verb)).toEqual(["install", "remove"]);
  });

  // §4's rotation input is the file's own last line, not its `mtime`: a refusal moves the clock without
  // entering the lock, and a restored hub carries the `mtime` of whatever day it was copied from.
  it("rotates on the last line's day, not on the file's mtime", () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    appendEvent(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-11T23:00:00.000Z" });
    // Yesterday's bytes, today's clock: no rotation, because the file already says 12-11.
    utimesSync(file, new Date("2026-12-12T09:00:00.000Z"), new Date("2026-12-12T09:00:00.000Z"));
    appendEvent(w.surface, "user", { verb: "remove", name: "demo", at: "2026-12-11T23:30:00.000Z" });
    expect(existsSync(rotated(file))).toBe(false);
    expect(readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(2);
    // A new day on the file's own clock does rotate, whatever the mtime says.
    utimesSync(file, new Date("2026-12-11T09:00:00.000Z"), new Date("2026-12-11T09:00:00.000Z"));
    appendEvent(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-12T00:10:00.000Z" });
    expect(readFileSync(rotated(file), "utf8").trimEnd().split("\n")).toHaveLength(2);
    expect(readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(1);
  });

  // §6.6: a field that could carry free text is refused at the door, so no line can become a place a
  // path or an argv lands.
  it("refuses a name, a digest or a target that is not what the line may hold", () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    expect(() => appendEvent(w.surface, "user", { verb: "install", name: "a\nb" })).toThrow(JournalError);
    expect(() => appendEvent(w.surface, "user", { verb: "install", name: "demo", digest: "a".repeat(63) })).toThrow(JournalError);
    expect(() => appendEvent(w.surface, "user", { verb: "install", name: "demo", targets: ["/etc/passwd"] })).toThrow(JournalError);
    expect(existsSync(file)).toBe(false);
  });

  // §3.2 + §3.1 together: the append is the verb's last act and sits *outside* the undo `try`, so a
  // journal that cannot be written costs the exit code and nothing else. This is the test that fails
  // if the append is ever moved inside the rollback.
  it("keeps the committed bytes when the journal cannot be written", async () => {
    const w = world();
    mkdirSync(journalPath(w.surface, "user"), { recursive: true });   // a directory where the line goes
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("could not write the journal");
    // The verb's own sentence first: the write committed, the exit code is the journal's.
    expect(answer.lines.join("\n")).toContain("installed demo → codex");
    expect(existsSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"))).toBe(true);
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as { records: { state: string }[] };
    expect(state.records.every((r) => r.state === "committed")).toBe(true);
  });
});
