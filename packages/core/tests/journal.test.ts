import { describe, expect, it } from "vitest";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { appendEvent, journalPath, JournalError, readJournal, settleJournal, type JournalEvent } from "../src/journal.js";
import { Store } from "../src/store.js";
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
  // journal that cannot be written costs the exit code and nothing else. Since §4's guard, a journal
  // that cannot even be *read* answers before the first destination is named, so this fixture measures
  // the guard's I/O arm; the committed-bytes half of §3.2 has no seam-free fixture left (the guard
  // reads both generations first, and every way to make the append fail without one touches the read).
  it("refuses a journal it cannot read, before it writes anything", async () => {
    const w = world();
    mkdirSync(journalPath(w.surface, "user"), { recursive: true });   // a directory where the line goes
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`cannot read the journal at ${journalPath(w.surface, "user")}: EISDIR`);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "state.json"))).toBe(false);
  });
});

/**
 * §4's "what a reader sees", answered by the reader: the trail read back, the one segment a crash may
 * leave, the damage that refuses a verb, and the single gap a kill between commit and append leaves.
 */
describe("the journal, read side", () => {
  // The writer cuts a torn tail before it appends (§3.4), so a reader meets one only when the crash hit
  // and no later write happened. The licence is the *file's own end*: a fragment, or a complete segment
  // that fails §1's rules, is dropped and counted — the trail is short, not damaged.
  it("drops and counts a torn tail", () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    appendEvent(w.surface, "user", { verb: "install", name: "demo" });
    appendFileSync(file, '{"v":1,"at":"2026-12-12T1');   // the crash: no newline, no end
    const read = readJournal(w.surface, "user");
    expect(read.events.map((e) => e.name)).toEqual(["demo"]);
    expect(read.truncated).toBe(1);
    // D-113: the licence is keyed on shape, not position. A terminated line that parses but is not
    // an event is damage like any other — only a segment with no terminating newline is torn.
    const [line] = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(file, `${line}\n{"v":2,"verb":"install"}\n`);
    expect(() => readJournal(w.surface, "user")).toThrow(`cannot read the journal at ${file}:2: `);
    // The same invalid bytes without the trailing newline are the crash's shape: still licensed.
    writeFileSync(file, `${line}\n{"v":2,"verb":"install"}`);
    expect(readJournal(w.surface, "user")).toMatchObject({ truncated: 1 });
    expect(readJournal(w.surface, "user").events).toHaveLength(1);
    // An absent file is a fresh hub: no events and no error, never a damaged trail.
    expect(readJournal(w.surface, "project")).toEqual({ events: [], truncated: 0 });
  });

  // §4: the path and the reason, never the line's content. A segment is the one place a path or an argv
  // could have come from, so echoing it would print it straight back.
  it("names the line a damaged segment sits on, and never its content", () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    appendEvent(w.surface, "user", { verb: "install", name: "demo" });
    appendEvent(w.surface, "user", { verb: "remove", name: "demo" });
    const [first, second] = readFileSync(file, "utf8").trimEnd().split("\n");
    // The middle segment: not the file's end, so the torn-tail licence does not reach it.
    writeFileSync(file, `${first}\n{"v":1,"name":"/etc/SECRET-mark\n${second}\n`);
    let message = "";
    try { readJournal(w.surface, "user"); } catch (error) {
      expect(error).toBeInstanceOf(JournalError);
      message = (error as Error).message;
    }
    expect(message).toBe(`cannot read the journal at ${file}:2: it is not valid JSON`);
    expect(message).not.toContain("SECRET");
    // §1's rules are the reader's too: a segment that parses can still not be an event.
    writeFileSync(file, `${first}\n{"v":1,"at":"2026-12-12T00:00:00.000Z","verb":"explode","name":"","scope":"user","by":"cli","result":"ok","targets":[]}\n${second}\n`);
    expect(() => readJournal(w.surface, "user")).toThrow(/^cannot read the journal at .*journal\.jsonl:2: /);
    // The rotated generation gets no torn-tail licence: the writer renames a whole file, so no crash can
    // leave a fragment there — a segment that does not parse there is damage, not a tail.
    writeFileSync(rotated(file), `${first}\n{"v":1,"verb":\n`);
    expect(() => readJournal(w.surface, "user")).toThrow(/^cannot read the journal at .*journal\.1\.jsonl:2: /);
  });

  // §4: oldest first, and the generations say which is older. A reader that read the current file first
  // would hand the feed yesterday's events at the top of today.
  it("reads the rotated generation first", () => {
    const w = world();
    appendEvent(w.surface, "user", { verb: "install", name: "yesterday", at: "2026-12-11T10:00:00.000Z" });
    appendEvent(w.surface, "user", { verb: "install", name: "today", at: "2026-12-12T10:00:00.000Z" });   // turns the generation
    expect(readJournal(w.surface, "user").events.map((e) => e.name)).toEqual(["yesterday", "today"]);
  });

  // §4: "a damaged journal blocks writes too". The guard is the first thing inside the writer lock, so
  // the refusal costs the exit code and nothing else on disk.
  it("refuses a write whose journal is damaged, before any destination exists", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    appendEvent(w.surface, "user", { verb: "install", name: "demo" });
    appendEvent(w.surface, "user", { verb: "remove", name: "demo" });
    const [first, second] = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(file, `${first}\n{"v":1,"verb":\n${second}\n`);
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "fresh", targets: ["codex"], confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`cannot read the journal at ${file}:2: it is not valid JSON`);
    expect(existsSync(join(w.home, ".agents", "skills", "fresh"))).toBe(false);
    expect(existsSync(join(w.home, ".installagents", "state.json"))).toBe(false);
  });

  // §3.3: a kill between the last commit and the append leaves a committed record with no line. The
  // recovered line carries the transaction's own instant, so it sorts where the write happened, and the
  // digest it names is what makes the next run append nothing.
  it("fills exactly one gap, once", async () => {
    const w = world();
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.clean);
    const file = journalPath(w.surface, "user");
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as { records: { digest: string; at: string; state: string }[] };
    expect(state.records).toHaveLength(1);
    writeFileSync(file, "");   // the crash: the record committed, its line never landed
    const store = new Store(join(w.home, ".installagents", "store"));
    expect(settleJournal(w.surface, "user")).toBe(1);
    const lines = events(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      v: 1, verb: "recovered", name: "demo", scope: "user", by: "cli", result: "ok",
      digest: state.records[0]!.digest, targets: ["codex"], at: state.records[0]!.at,
    });
    expect(settleJournal(w.surface, "user")).toBe(0);
    expect(events(file)).toHaveLength(1);
  });

  // The writer and the reader disagreed here: `O_APPEND` would glue the next line onto a *whole* line the
  // crash left unclosed, while `readJournal` keeps it. A line the reader shows is not the crash's, so it
  // stays and the append supplies the newline instead.
  it("keeps a whole line the crash never closed, and separates it", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const whole = JSON.stringify({ v: 1, at: "2026-12-12T10:00:00.000Z", verb: "install", name: "demo", scope: "user", by: "cli", result: "ok", targets: ["codex"] });
    writeFileSync(join(dir, "journal.jsonl"), whole);   // no trailing newline: the crash's last act
    appendEvent(w.surface, "user", { verb: "remove", name: "demo" });
    const read = readJournal(w.surface, "user");
    expect(read.truncated).toBe(0);
    expect(read.events.map((e) => e.verb)).toEqual(["install", "remove"]);
    expect(read.events[0]!.at).toBe("2026-12-12T10:00:00.000Z");
  });

  // §3.2: the append is the verb's last act and sits outside the undo try. The guard reads first, so the
  // only way to fail here is a journal that reads and will not take a line — a read-only file, with its
  // directory still writable. The installed bytes and the `committed` record must survive the exit 5.
  it("keeps the committed bytes when the journal will not take a line", async () => {
    const w = world();
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const file = journalPath(w.surface, "user");
    chmodSync(file, 0o444);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("could not write the journal");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo v2");
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as { records: { state: string }[] };
    expect(state.records.every((r) => r.state === "committed")).toBe(true);
  });

  // F1 of the PR #17 review: a whole line the crash never closed, appended to on the next UTC day. The
  // newline it is owed belongs to the old file, so the fresh one starts with its own line — writing it
  // after the rotation made the next read throw on line 1, permanently.
  it("closes an unclosed line in its own file before the day turns", () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    appendEvent(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-11T23:00:00.000Z" });
    writeFileSync(file, readFileSync(file, "utf8").trimEnd());   // the crash: a whole line, no newline
    appendEvent(w.surface, "user", { verb: "remove", name: "demo", at: "2026-12-12T00:10:00.000Z" });
    expect(readFileSync(rotated(file), "utf8").trimEnd().split("\n")).toHaveLength(1);
    expect(readFileSync(file, "utf8").startsWith("{")).toBe(true);
    expect(readJournal(w.surface, "user").events.map((e) => e.verb)).toEqual(["install", "remove"]);
  });

  // F2 of the same review: a deleted journal means history starts today, so a record older than the
  // trail's own first line is not a write the trail lost. Without the floor every install re-append
  // `recovered` for every aged record, and the past `at` rotated the day's file out of existence.
  it("leaves an aged record alone when the trail is newer than it", async () => {
    const w = world();
    // A committed record and its line, then the record aged: this is what any hub older than a day
    // looks like to a reader whose window is two files.
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], confirmed: true, force: false })).code).toBe(EXIT.clean);
    const statePath = join(w.home, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { records: { at: string }[] };
    for (const record of state.records) record.at = "2026-12-01T00:00:00.000Z";
    writeFileSync(statePath, JSON.stringify(state));
    rmSync(journalPath(w.surface, "user"));
    appendEvent(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-12T09:00:00.000Z" });
    expect(settleJournal(w.surface, "user")).toBe(0);
    expect(readJournal(w.surface, "user").events.map((e) => e.verb)).toEqual(["install"]);
  });
});
