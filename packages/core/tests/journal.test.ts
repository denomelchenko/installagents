import { describe, expect, it, vi } from "vitest";
import * as nodeFs from "node:fs";
import { randomUUID } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import {
  appendEvent, appendEventLocked, assertJournalReadable, journalFiles, journalPath, journalTxIds,
  JournalError, MAX_EVENT_BYTES, MAX_NAME_LENGTH, MAX_SEGMENT_BYTES, MAX_TARGET_COUNT, MAX_TEXT_BYTES,
  mergeJournalSnapshots, openJournal, pageJournal, readJournal, readJournalUnlocked, settleJournal, snapshotJournal, type JournalEvent,
} from "../src/journal.js";
import { withWriterLock } from "../src/lock.js";
import { Store } from "../src/store.js";
import { lockPath, stateRoot, writeTrustedState, type UserState } from "../src/state.js";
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
  it("writes one JSON object per line, oldest first, 0600 in a 0700 root", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "grant", name: "", targets: ["codex"] });
    await appendEventLocked(w.surface, "user", { verb: "refusal", name: "demo", targets: ["codex"] });
    await appendEventLocked({ ...w.surface, by: "mcp" }, "user", { verb: "install", name: "demo", targets: [] });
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
    const tree = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(tree.code).toBe(EXIT.clean);
    const server = join(w.root, "server");
    mkdirSync(server);
    writeFileSync(join(server, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "b".repeat(64), source: { kind: "local", ref: server }, server: { command: "node" } }));
    const registered = await installServer(adapters, w.surface, "user", { name: "srv", dir: server, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(registered.code).toBe(EXIT.clean);
    const gone = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: false });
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
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(existsSync(journalPath(w.surface, "user"))).toBe(false);   // §3.1: the append is below the catch
  });

  it("rotates once per UTC day and keeps the previous generation", async () => {
    const w = world();
    const path = journalPath(w.surface, "user");
    const yesterday = new Date("2026-12-11T10:00:00.000Z");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "yesterday", at: yesterday.toISOString() });
    utimesSync(path, yesterday, yesterday);   // mtime is the last append, and rotation reads no further than it
    await appendEventLocked(w.surface, "user", { verb: "install", name: "today", at: "2026-12-12T10:00:00.000Z" });
    expect(events(rotated(path)).map((e) => e.name)).toEqual(["yesterday"]);
    expect(events(path).map((e) => e.name)).toEqual(["today"]);
  });

  // A refusal must not bring a hub into a home that has none: a preview that writes nothing is the
  // promise `prune`'s own case holds, and the same line applies to every other verb's refusal.
  it("leaves a home with no hub alone when the verb is refused", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "refusal", name: "demo", targets: [] });
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    // With a root, the refusal is written like any other line.
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", targets: ["codex"] });
    await appendEventLocked(w.surface, "user", { verb: "refusal", name: "demo", targets: [] });
    expect(events(journalPath(w.surface, "user")).map((e) => e.verb)).toEqual(["install", "refusal"]);
  });

  // The line has to say which direction it went; `grant` for both could not be read.
  it("names a revoke as its own verb", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "revoke", name: "", targets: [] });
    expect(events(journalPath(w.surface, "user"))[0]!.verb).toBe("revoke");
  });

  it("drops a source outside the pattern instead of writing it", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", source: "/Users/someone/skill", targets: ["codex"] });
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", source: "local", targets: ["codex"] });
    const [bad, good] = readFileSync(journalPath(w.surface, "user"), "utf8").split("\n");
    expect(JSON.parse(bad!).source).toBeUndefined();
    expect(bad).not.toContain("/Users/someone/skill");
    expect(JSON.parse(good!).source).toBe("local");
  });

  // §6.3: the one thing `O_APPEND` cannot do by itself. A crash leaves a fragment; the next append must
  // drop it, not weld a good line onto it — a welded pair is damage in the middle of the file, which §4
  // refuses forever after.
  it("cuts a torn tail instead of welding the next line onto it", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", digest: "a".repeat(64) });
    const file = journalPath(w.surface, "user");
    appendFileSync(file, '{"v":1,"at":"2026-12-12T1');   // the crash: no newline, no end
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "demo", digest: "a".repeat(64) });
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(2);
    for (const line of lines) expect(() => JSON.parse(line) as unknown).not.toThrow();
    expect(lines.map((l) => (JSON.parse(l) as { verb: string }).verb)).toEqual(["install", "remove"]);
  });

  // §4's rotation input is the file's own last line, not its `mtime`: a refusal moves the clock without
  // entering the lock, and a restored hub carries the `mtime` of whatever day it was copied from.
  it("rotates on the last line's day, not on the file's mtime", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-11T23:00:00.000Z" });
    // Yesterday's bytes, today's clock: no rotation, because the file already says 12-11.
    utimesSync(file, new Date("2026-12-12T09:00:00.000Z"), new Date("2026-12-12T09:00:00.000Z"));
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "demo", at: "2026-12-11T23:30:00.000Z" });
    expect(existsSync(rotated(file))).toBe(false);
    expect(readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(2);
    // A new day on the file's own clock does rotate, whatever the mtime says.
    utimesSync(file, new Date("2026-12-11T09:00:00.000Z"), new Date("2026-12-11T09:00:00.000Z"));
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-12T00:10:00.000Z" });
    expect(readFileSync(rotated(file), "utf8").trimEnd().split("\n")).toHaveLength(2);
    expect(readFileSync(file, "utf8").trimEnd().split("\n")).toHaveLength(1);
  });

  // §6.6: a field that could carry free text is refused at the door, so no line can become a place a
  // path or an argv lands.
  it("refuses a name, a digest or a target that is not what the line may hold", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await expect(appendEventLocked(w.surface, "user", { verb: "install", name: "a\nb" })).rejects.toThrow(JournalError);
    await expect(appendEventLocked(w.surface, "user", { verb: "install", name: "demo", digest: "a".repeat(63) })).rejects.toThrow(JournalError);
    await expect(appendEventLocked(w.surface, "user", { verb: "install", name: "demo", targets: ["/etc/passwd"] })).rejects.toThrow(JournalError);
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
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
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
  it("drops and counts a torn tail", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo" });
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
  it("names the line a damaged segment sits on, and never its content", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo" });
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "demo" });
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
  it("reads the rotated generation first", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "install", name: "yesterday", at: "2026-12-11T10:00:00.000Z" });
    await appendEventLocked(w.surface, "user", { verb: "install", name: "today", at: "2026-12-12T10:00:00.000Z" });   // turns the generation
    expect(readJournal(w.surface, "user").events.map((e) => e.name)).toEqual(["yesterday", "today"]);
  });

  // §4: "a damaged journal blocks writes too". The guard is the first thing inside the writer lock, so
  // the refusal costs the exit code and nothing else on disk.
  it("refuses a write whose journal is damaged, before any destination exists", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo" });
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "demo" });
    const [first, second] = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(file, `${first}\n{"v":1,"verb":\n${second}\n`);
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "fresh", targets: ["codex"], approved: true, force: false });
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
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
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
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "demo" });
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
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const file = journalPath(w.surface, "user");
    chmodSync(file, 0o444);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const answer = await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("could not write the journal");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo v2");
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as { records: { state: string }[] };
    expect(state.records.every((r) => r.state === "committed")).toBe(true);
  });

  // F1 of the PR #17 review: a whole line the crash never closed, appended to on the next UTC day. The
  // newline it is owed belongs to the old file, so the fresh one starts with its own line — writing it
  // after the rotation made the next read throw on line 1, permanently.
  it("closes an unclosed line in its own file before the day turns", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "demo", at: "2026-12-11T23:00:00.000Z" });
    writeFileSync(file, readFileSync(file, "utf8").trimEnd());   // the crash: a whole line, no newline
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "demo", at: "2026-12-12T00:10:00.000Z" });
    expect(readFileSync(rotated(file), "utf8").trimEnd().split("\n")).toHaveLength(1);
    expect(readFileSync(file, "utf8").startsWith("{")).toBe(true);
    expect(readJournal(w.surface, "user").events.map((e) => e.verb)).toEqual(["install", "remove"]);
  });

  // D10: the wanted set is every committed record plus every committed pending transaction, not the
  // trail's floor. An aged signed record whose line is gone is recovered once at its own instant.
  it("recovers an aged committed record once when the trail no longer names it", async () => {
    const w = world();
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const statePath = join(w.home, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as UserState;
    for (const record of state.records) record.at = "2026-12-01T00:00:00.000Z";
    writeTrustedState(w.surface, "user", state);
    rmSync(journalPath(w.surface, "user"));
    expect(settleJournal(w.surface, "user")).toBe(1);
    expect(settleJournal(w.surface, "user")).toBe(0);
    expect(readJournal(w.surface, "user").events.map((e) => [e.verb, e.at])).toEqual([
      ["recovered", "2026-12-01T00:00:00.000Z"],
    ]);
    // The recovered line is not newer than the next day's append, so the trail keeps both generations.
    await appendEventLocked(w.surface, "user", { verb: "install", name: "fresh", at: "2026-12-12T09:00:00.000Z" });
    expect(readJournal(w.surface, "user").events.map((e) => e.verb)).toEqual(["recovered", "install"]);
  });
});

/** A structurally valid event, including legacy lines wider than today's writer bounds. */
const legacyEvent = (name: string, at = "2026-12-12T10:00:00.000Z", extra: Partial<JournalEvent> = {}): JournalEvent => ({
  v: 1, at, verb: "install", name, scope: "user", by: "cli", result: "ok", targets: ["codex"], ...extra,
});

describe("D10 writer bounds and byte-safe repair", () => {
  it("refuses every writer-bound overflow as JournalError and leaves the trail unchanged", async () => {
    const w = world();
    await appendEventLocked(w.surface, "user", { verb: "install", name: "kept", at: "2026-12-12T10:00:00.000Z" });
    const file = journalPath(w.surface, "user");
    const before = readFileSync(file);
    const invalid = [
      { verb: "install" as const, name: "a".repeat(MAX_NAME_LENGTH + 1) },
      { verb: "install" as const, name: "demo", targets: Array.from({ length: MAX_TARGET_COUNT + 1 }, () => "codex") },
      { verb: "install" as const, name: "demo", targets: ["../escape"] },
      { verb: "install" as const, name: "demo", targets: "codex" as unknown as string[] },
      { verb: "install" as const, name: "demo", source: "a".repeat(MAX_TEXT_BYTES + 1) },
      { verb: "install" as const, name: "demo", source: "local\0" },
      { verb: "install" as const, name: "demo", ref: "r".repeat(MAX_TEXT_BYTES + 1) },
      { verb: "install" as const, name: "demo", ref: "a\0b" },
      { verb: "install" as const, name: "demo", tx: "not-a-uuid" },
      { verb: "install" as const, name: "demo", at: "not-an-instant" },
      { verb: "install" as const, name: "demo", digest: "a".repeat(63) },
    ];
    for (const write of invalid) {
      await expect(appendEventLocked(w.surface, "user", write)).rejects.toThrow(JournalError);
      expect(readFileSync(file)).toEqual(before);
    }
    // Validation precedes both locking and root creation: a fresh HOME stays fresh.
    const fresh = world();
    for (const write of invalid) await expect(appendEventLocked(fresh.surface, "user", write)).rejects.toThrow(JournalError);
    expect(existsSync(join(fresh.home, ".installagents"))).toBe(false);
    // The upper boundary itself is accepted and still fits the 32 KiB serialized-line bound.
    const maxWrite = {
      verb: "install" as const, name: "a".repeat(MAX_NAME_LENGTH), digest: "b".repeat(64),
      targets: Array.from({ length: MAX_TARGET_COUNT }, (_, i) => `t${i}`),
      source: "a".repeat(16), ref: "é".repeat(MAX_TEXT_BYTES / 2), tx: randomUUID(), at: "2026-12-12T11:00:00.000Z",
    };
    const accepted = await appendEventLocked(w.surface, "user", maxWrite);
    const [kept, bounded] = events(file);
    expect(kept!.name).toBe("kept");
    expect(bounded).toEqual(accepted);
    expect(bounded).toMatchObject(maxWrite);
    expect(Buffer.byteLength(`${JSON.stringify(bounded)}\n`, "utf8")).toBeLessThanOrEqual(MAX_EVENT_BYTES);
  });

  it("accepts legacy lines up to 4 MiB across UTF-8 chunk boundaries and refuses larger segments untouched", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    const file = journalPath(w.surface, "user");
    mkdirSync(dir, { recursive: true });
    const third = JSON.stringify(legacyEvent("after", "2026-12-12T10:02:00.000Z"));
    const second = JSON.stringify(legacyEvent("unicode", "2026-12-12T10:01:00.000Z", { ref: "é".repeat(400) }));
    const firstBase = `${JSON.stringify(legacyEvent("before", "2026-12-12T10:00:00.000Z", { ref: "" }))}\n`;
    const secondPrefix = Buffer.byteLength(second.slice(0, second.indexOf("é")), "utf8");
    const pad = 65535 - Buffer.byteLength(firstBase, "utf8") - secondPrefix;
    expect(pad).toBeGreaterThan(0);
    const first = `${JSON.stringify(legacyEvent("before", "2026-12-12T10:00:00.000Z", { ref: " ".repeat(pad) }))}\n`;
    const raw = Buffer.from(`${first}${second}\n${third}\n`, "utf8");
    expect([raw[65535], raw[65536]]).toEqual([0xc3, 0xa9]);
    writeFileSync(file, raw);
    const read = readJournal(w.surface, "user");
    expect(read.events.map((event) => event.name)).toEqual(["before", "unicode", "after"]);
    expect(read.events[1]!.ref).toBe("é".repeat(400));
    expect(read.truncated).toBe(0);
    // Exactly 4 MiB is a valid legacy line (reader-only: the writer's bounds are not retroactive).
    const nameLength = MAX_SEGMENT_BYTES - Buffer.byteLength(JSON.stringify(legacyEvent("")));
    const exact = JSON.stringify(legacyEvent("a".repeat(nameLength)));
    expect(Buffer.byteLength(exact)).toBe(MAX_SEGMENT_BYTES);
    writeFileSync(file, `${exact}\n`);
    const boundary = readJournal(w.surface, "user");
    expect(boundary.events).toHaveLength(1);
    expect(boundary.events[0]!.name).toBe("a".repeat(nameLength));
    expect(boundary.truncated).toBe(0);
    // One byte over is a manual-archive error, never truncated, deleted or appended past.
    const oversized = `${JSON.stringify(legacyEvent("a".repeat(nameLength + 1)))}\n`;
    writeFileSync(file, oversized);
    const before = readFileSync(file);
    let message = "";
    try { readJournal(w.surface, "user"); } catch (error) {
      expect(error).toBeInstanceOf(JournalError);
      message = (error as Error).message;
    }
    expect(message).toContain("manual archive");
    expect(readFileSync(file).equals(before)).toBe(true);
    await expect(appendEventLocked(w.surface, "user", { verb: "install", name: "fresh" })).rejects.toThrow(/manual archive/);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it("closes valid unclosed legacy lines at 4 KiB and 64 KiB before appending", async () => {
    for (const size of [4096, 65536]) {
      const w = world();
      const dir = join(w.home, ".installagents");
      const file = journalPath(w.surface, "user");
      mkdirSync(dir, { recursive: true });
      const nameLength = size - Buffer.byteLength(JSON.stringify(legacyEvent("")));
      const name = "a".repeat(nameLength);
      const raw = JSON.stringify(legacyEvent(name, "2026-12-11T10:00:00.000Z"));
      expect(Buffer.byteLength(raw)).toBe(size);
      writeFileSync(file, raw);
      expect(readJournal(w.surface, "user").events.map((event) => event.name)).toEqual([name]);
      await appendEventLocked(w.surface, "user", { verb: "remove", name: "fresh", at: "2026-12-11T11:00:00.000Z" });
      expect(readJournal(w.surface, "user").events.map((event) => event.name)).toEqual([name, "fresh"]);
      expect(readJournal(w.surface, "user").truncated).toBe(0);
      expect(readFileSync(file, "utf8")).toContain(`${raw}\n`);
    }
  });

  it("truncates a torn UTF-8 tail longer than a read chunk at its byte offset", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    await appendEventLocked(w.surface, "user", { verb: "install", name: "whole", ref: "é".repeat(300), at: "2026-12-12T10:00:00.000Z" });
    const good = readFileSync(file);
    appendFileSync(file, `{"v":1,"ref":"${"é".repeat(40000)}`);
    expect(readJournal(w.surface, "user")).toMatchObject({ truncated: 1 });
    await appendEventLocked(w.surface, "user", { verb: "remove", name: "next", at: "2026-12-12T10:01:00.000Z" });
    const after = readFileSync(file);
    expect(after.subarray(0, good.length).equals(good)).toBe(true);
    expect(after.includes(Buffer.from("é".repeat(2)))).toBe(true);
    const read = readJournal(w.surface, "user");
    expect(read.events.map((event) => event.name)).toEqual(["whole", "next"]);
    expect(read.truncated).toBe(0);
  });

  it("refuses a symlink at the journal path and leaves its referent untouched", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    const file = journalPath(w.surface, "user");
    const victim = join(w.root, "outside.jsonl");
    mkdirSync(dir, { recursive: true });
    const content = `${JSON.stringify(legacyEvent("outside"))}\n`;
    writeFileSync(victim, content);
    symlinkSync(victim, file);
    expect(() => readJournal(w.surface, "user")).toThrow(JournalError);
    expect(() => openJournal(w.surface, "user")).toThrow(JournalError);
    await expect(appendEventLocked(w.surface, "user", { verb: "install", name: "demo" })).rejects.toThrow(JournalError);
    expect(readFileSync(victim, "utf8")).toBe(content);
    expect(lstatSync(file).isSymbolicLink()).toBe(true);
  });

  it("refuses a symlink swapped in just before torn-tail repair, leaving the referent untouched", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    const file = journalPath(w.surface, "user");
    const victim = join(w.root, "outside.jsonl");
    const parked = join(dir, "original.jsonl");
    mkdirSync(dir, { recursive: true });
    const victimContent = legacyEvent("outside") + "\n";
    writeFileSync(file, JSON.stringify(legacyEvent("whole")) + "\n{\"v\":1,\"torn\"");
    writeFileSync(victim, victimContent);
    let swapped = false;
    const repairFlags = nodeFs.constants.O_RDWR | nodeFs.constants.O_APPEND | nodeFs.constants.O_NOFOLLOW;
    const openSync = ((path: string, flags: number, mode?: number): number => {
      if (!swapped && path === file && flags === repairFlags) {
        swapped = true;
        renameSync(file, parked);
        symlinkSync(victim, file);
      }
      return nodeFs.openSync(path, flags, mode);
    }) as typeof nodeFs.openSync;
    try {
      vi.resetModules();
      vi.doMock("node:fs", () => ({ ...nodeFs, openSync }));
      const fresh = await import("../src/journal.js");
      await expect(fresh.appendEventLocked(w.surface, "user", { verb: "install", name: "demo" })).rejects.toThrow(fresh.JournalError);
      expect(swapped).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe(victimContent);
      expect(readFileSync(parked, "utf8")).toBe(JSON.stringify(legacyEvent("whole")) + "\n{\"v\":1,\"torn\"");
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
    } finally {
      vi.doUnmock("node:fs");
      vi.resetModules();
    }
  });
});

describe("D10 rotation and retention", () => {
  it("rotates on the UTC day and retains current plus seven generations oldest first", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    const dir = join(w.home, ".installagents");
    const names: string[] = [];
    for (let n = 1; n <= 10; n++) {
      const name = `day${String(n).padStart(2, "0")}`;
      names.push(name);
      await appendEventLocked(w.surface, "user", { verb: "install", name, at: `2026-12-${String(n).padStart(2, "0")}T10:00:00.000Z` });
    }
    const files = journalFiles(w.surface, "user");
    expect(files).toEqual([7, 6, 5, 4, 3, 2, 1].map((g) => join(dir, `journal.${g}.jsonl`)).concat(file));
    expect(files.map((path) => existsSync(path))).toEqual(Array(8).fill(true));
    expect(readJournal(w.surface, "user").events.map((event) => event.name)).toEqual(names.slice(2));
    expect(events(file).map((event) => event.name)).toEqual(["day10"]);
    expect(events(rotated(file)).map((event) => event.name)).toEqual(["day09"]);
    expect(events(files[0]!).map((event) => event.name)).toEqual(["day03"]);
  });

  it("shifts a legacy .1 generation to .2 before rotating and keeps it", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    const file = journalPath(w.surface, "user");
    mkdirSync(dir, { recursive: true });
    writeFileSync(rotated(file), `${JSON.stringify(legacyEvent("older", "2026-12-10T10:00:00.000Z"))}\n`);
    writeFileSync(file, `${JSON.stringify(legacyEvent("yesterday", "2026-12-11T10:00:00.000Z"))}\n`);
    await appendEventLocked(w.surface, "user", { verb: "install", name: "today", at: "2026-12-12T10:00:00.000Z" });
    expect(journalFiles(w.surface, "user").filter((path) => existsSync(path)).map((path) => events(path).map((event) => event.name)))
      .toEqual([["older"], ["yesterday"], ["today"]]);
    expect(events(join(dir, "journal.2.jsonl")).map((event) => event.name)).toEqual(["older"]);
  });

  it("finishes an interrupted rotation without shifting off the oldest retained generation", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    const file = journalPath(w.surface, "user");
    mkdirSync(dir, { recursive: true });
    for (let generation = 2; generation <= 7; generation++) {
      writeFileSync(join(dir, `journal.${generation}.jsonl`), `${JSON.stringify(legacyEvent(`gen${generation}`, "2026-12-10T10:00:00.000Z"))}\n`);
    }
    writeFileSync(file, `${JSON.stringify(legacyEvent("previous", "2026-12-11T10:00:00.000Z"))}\n`);
    await appendEventLocked(w.surface, "user", { verb: "install", name: "current", at: "2026-12-12T10:00:00.000Z" });
    expect(readJournal(w.surface, "user").events.map((event) => event.name))
      .toEqual(["gen7", "gen6", "gen5", "gen4", "gen3", "gen2", "previous", "current"]);
    expect(existsSync(join(dir, "journal.1.jsonl"))).toBe(true);
  });

  it("rotates before a line that would carry the current segment past 4 MiB", async () => {
    const w = world();
    const dir = join(w.home, ".installagents");
    const file = journalPath(w.surface, "user");
    mkdirSync(dir, { recursive: true });
    const nameLength = MAX_SEGMENT_BYTES - 100 - Buffer.byteLength(JSON.stringify(legacyEvent("")));
    const legacyName = "a".repeat(nameLength);
    const legacy = JSON.stringify(legacyEvent(legacyName, "2026-12-11T10:00:00.000Z"));
    expect(Buffer.byteLength(legacy)).toBe(MAX_SEGMENT_BYTES - 100);
    writeFileSync(file, `${legacy}\n`);
    await appendEventLocked(w.surface, "user", { verb: "install", name: "next", at: "2026-12-11T11:00:00.000Z" });
    expect(existsSync(rotated(file))).toBe(true);
    expect(events(rotated(file)).map((event) => event.name)).toEqual([legacyName]);
    expect(events(file).map((event) => event.name)).toEqual(["next"]);
    expect(readJournal(w.surface, "user").events.map((event) => event.name)).toEqual([legacyName, "next"]);
  });

  it("resumes a rotation killed after any number of generation shifts without losing or duplicating history", async () => {
    for (let n = 1; n <= 7; n++) {
      const maxSteps = n === 7 ? 6 : n;
      for (let killed = 0; killed <= maxSteps; killed++) {
        const w = world();
        try {
          const dir = join(w.home, ".installagents");
          const file = journalPath(w.surface, "user");
          mkdirSync(dir, { recursive: true });
          for (let generation = 1; generation <= n; generation++) {
            writeFileSync(join(dir, `journal.${generation}.jsonl`), `${JSON.stringify(legacyEvent(`g${generation}`, "2026-12-10T10:00:00.000Z"))}\n`);
          }
          writeFileSync(file, `${JSON.stringify(legacyEvent("previous", "2026-12-11T10:00:00.000Z"))}\n`);
          let shifted = 0;
          for (let generation = 7; generation >= 2 && shifted < killed; generation--) {
            const older = join(dir, `journal.${generation - 1}.jsonl`);
            if (existsSync(older)) {
              renameSync(older, join(dir, `journal.${generation}.jsonl`));
              shifted++;
            }
          }
          expect(shifted).toBe(killed);
          await appendEventLocked(w.surface, "user", { verb: "install", name: "current", at: "2026-12-12T10:00:00.000Z" });
          const retained = n === 7 ? [6, 5, 4, 3, 2, 1] : Array.from({ length: n }, (_, i) => n - i);
          expect(readJournal(w.surface, "user").events.map((event) => event.name), `n=${n} killed=${killed}`)
            .toEqual([...retained.map((generation) => `g${generation}`), "previous", "current"]);
          expect(events(join(dir, "journal.1.jsonl")).map((event) => event.name)).toEqual(["previous"]);
          for (let generation = 2; generation <= (n === 7 ? 7 : n + 1); generation++) {
            expect(events(join(dir, `journal.${generation}.jsonl`)).map((event) => event.name), `slot ${generation} n=${n} killed=${killed}`)
              .toEqual([`g${generation - 1}`]);
          }
        } finally {
          rmSync(w.root, { recursive: true, force: true });
        }
      }
    }
  });
});

describe("D10 locking, snapshots and pages", () => {
  it("lets a lock holder open, settle, read and append without reacquiring the writer lock", async () => {
    const w = world();
    const lock = lockPath(w.surface, "user");
    await withWriterLock(lock, async () => {
      openJournal(w.surface, "user");
      expect(settleJournal(w.surface, "user")).toBe(0);
      expect(assertJournalReadable(w.surface, "user")).toBeUndefined();
      expect([...journalTxIds(w.surface, "user")]).toEqual([]);
      appendEvent(w.surface, "user", { verb: "install", name: "held", at: "2026-12-12T10:00:00.000Z" });
      expect(readJournalUnlocked(w.surface, "user").events.map((event) => event.name)).toEqual(["held"]);
    }, { scope: "user" });
    await withWriterLock(lock, async () => {
      openJournal(w.surface, "user");
      appendEvent(w.surface, "user", { verb: "remove", name: "held", at: "2026-12-12T10:01:00.000Z" });
      expect(readJournalUnlocked(w.surface, "user").events.map((event) => event.name)).toEqual(["held", "held"]);
    }, { scope: "user" });
  });

  it("returns empty snapshots for a fresh HOME without creating a root, lock, key or temp", async () => {
    const w = world();
    const before = readdirSync(w.home);
    expect(await snapshotJournal(w.surface, "user")).toEqual({ events: [], total: 0, hasMore: false, truncated: 0 });
    expect(await snapshotJournal(w.surface, "project")).toEqual({ events: [], total: 0, hasMore: false, truncated: 0 });
    expect(readdirSync(w.home)).toEqual(before);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(w.projectRoot)).toBe(false);
  });

  it("serialises concurrent refusal and writer appends without losing or duplicating a line", async () => {
    const fresh = world();
    const refusal = appendEventLocked(fresh.surface, "user", { verb: "refusal", name: "demo", targets: [] });
    const install = appendEventLocked(fresh.surface, "user", { verb: "install", name: "demo", targets: ["codex"], at: "2026-12-12T10:00:00.000Z" });
    expect(await refusal).toBeNull();
    expect(await install).not.toBeNull();
    expect(readJournal(fresh.surface, "user").events.map((event) => event.verb)).toEqual(["install"]);
    const both = await Promise.all([
      appendEventLocked(fresh.surface, "user", { verb: "refusal", name: "demo", targets: [], at: "2026-12-12T10:01:00.000Z" }),
      appendEventLocked(fresh.surface, "user", { verb: "install", name: "second", targets: ["codex"], at: "2026-12-12T10:02:00.000Z" }),
    ]);
    expect(both).toEqual([expect.anything(), expect.anything()]);
    expect(readJournal(fresh.surface, "user").events.map((event) => event.verb)).toEqual(["install", "refusal", "install"]);
  });

  it("snapshots an existing root with newest hundred events, true total, hasMore and configurable limits", async () => {
    const w = world();
    const base = Date.parse("2026-12-12T00:00:00.000Z");
    for (let n = 0; n < 130; n++) {
      await appendEventLocked(w.surface, "user", { verb: "install", name: `n${String(n).padStart(3, "0")}`, at: new Date(base + n * 1000).toISOString() });
    }
    const snap = await snapshotJournal(w.surface, "user");
    expect(snap.total).toBe(130);
    expect(snap.hasMore).toBe(true);
    expect(snap.truncated).toBe(0);
    expect(snap.events).toHaveLength(100);
    expect(snap.events[0]!.name).toBe("n129");
    expect(snap.events[99]!.name).toBe("n030");
    const all = await snapshotJournal(w.surface, "user", { limit: Infinity });
    expect(all).toMatchObject({ total: 130, hasMore: false, truncated: 0 });
    expect(all.events).toHaveLength(130);
    expect(all.events[129]!.name).toBe("n000");
    const small = await snapshotJournal(w.surface, "user", { limit: 5 });
    expect(small).toMatchObject({ total: 130, hasMore: true });
    expect(small.events.map((event) => event.name)).toEqual(["n129", "n128", "n127", "n126", "n125"]);
  });

  it("recovers a committed record into a new journal inside an existing root", async () => {
    const w = world();
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const file = journalPath(w.surface, "user");
    rmSync(file);
    expect(existsSync(file)).toBe(false);
    const snap = await snapshotJournal(w.surface, "user");
    expect(snap).toMatchObject({ total: 1, hasMore: false, truncated: 0 });
    expect(snap.events[0]).toMatchObject({ verb: "recovered", name: "demo" });
    expect(existsSync(file)).toBe(true);
  });

  it("runs a single-lock shared-root prune path for both home aliases without re-entering", async () => {
    for (const style of ["same-home", "root-symlink"] as const) {
      const w = world();
      const home = w.home;
      if (style === "root-symlink") {
        mkdirSync(w.projectRoot, { recursive: true });
        mkdirSync(join(home, ".installagents"), { recursive: true });
        symlinkSync(join(home, ".installagents"), join(w.projectRoot, ".installagents"), "dir");
      }
      const surface = style === "same-home" ? { home, projectRoot: home } : w.surface;
      expect(stateRoot(surface, "project")).toBe(stateRoot(surface, "user"));
      expect(lockPath(surface, "project")).toBe(lockPath(surface, "user"));
      await withWriterLock(lockPath(surface, "user"), async () => {
        openJournal(surface, "user");
        openJournal(surface, "project");
        appendEvent(surface, "project", { verb: "prune", name: "demo", targets: ["codex"], at: "2026-12-12T10:00:00.000Z" });
        expect(readJournalUnlocked(surface, "user").events.map((event) => event.verb)).toEqual(["prune"]);
        expect(readJournalUnlocked(surface, "project").events.map((event) => event.verb)).toEqual(["prune"]);
        expect(settleJournal(surface, "user")).toBe(0);
      }, { scope: "user" });
    }
  });

  it("pages newest first with true totals and stable input order for equal instants", () => {
    const list: JournalEvent[] = [
      legacyEvent("old", "2026-12-12T10:00:00.000Z"),
      legacyEvent("tieFirst", "2026-12-12T11:00:00.000Z"),
      legacyEvent("tieSecond", "2026-12-12T11:00:00.000Z"),
      legacyEvent("newest", "2026-12-12T12:00:00.000Z"),
    ];
    const page = pageJournal(list, 2);
    expect(page).toMatchObject({ total: 4, hasMore: true });
    expect(page.events.map((event) => event.name)).toEqual(["newest", "tieFirst"]);
    const all = pageJournal(list, Infinity);
    expect(all).toMatchObject({ total: 4, hasMore: false });
    expect(all.events.map((event) => event.name)).toEqual(["newest", "tieFirst", "tieSecond", "old"]);
    expect(pageJournal(list).events).toHaveLength(4);
    const merged = mergeJournalSnapshots([
      { events: [list[3]!, list[1]!], total: 130, hasMore: true, truncated: 0 },
      { events: [list[2]!, list[0]!], total: 3, hasMore: false, truncated: 1 },
    ], 2);
    expect(merged).toMatchObject({ total: 133, hasMore: true, truncated: 1 });
    expect(merged.events.map((event) => event.name)).toEqual(["newest", "tieFirst"]);
  });
});

describe("D10 settlement", () => {
  it("settles an absent journal from committed state records exactly once", async () => {
    const w = world();
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const file = journalPath(w.surface, "user");
    rmSync(file);
    expect(existsSync(file)).toBe(false);
    await withWriterLock(lockPath(w.surface, "user"), async () => {
      expect(settleJournal(w.surface, "user")).toBe(1);
      expect(settleJournal(w.surface, "user")).toBe(0);
    }, { scope: "user" });
    const lines = events(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ verb: "recovered", name: "demo", scope: "user", result: "ok" });
  });

  it("settles a committed pending transaction with its exact recorded journal event once", async () => {
    const w = world();
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const file = journalPath(w.surface, "user");
    chmodSync(file, 0o444);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    expect((await installArtifact(adapters, w.surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.needsHuman);
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as UserState;
    const pending = state.pending;
    expect(pending?.committedAt).toBeDefined();
    expect(pending?.journalEvent).toBeDefined();
    const recorded = pending!.journalEvent!.event;
    const tx = pending!.id;
    expect(readJournal(w.surface, "user").events.filter((event) => event.tx === tx)).toHaveLength(0);
    chmodSync(file, 0o600);
    await withWriterLock(lockPath(w.surface, "user"), async () => {
      expect(settleJournal(w.surface, "user")).toBe(1);
      expect(settleJournal(w.surface, "user")).toBe(0);
    }, { scope: "user" });
    const journaled = events(file).filter((event) => event.tx === tx);
    expect(journaled).toHaveLength(1);
    expect(journaled[0]).toEqual(recorded);
  });

  it("settles a config-only pending transaction with no records and no journal once", async () => {
    const w = world();
    const file = journalPath(w.surface, "user");
    const server = join(w.root, "server");
    mkdirSync(server);
    writeFileSync(join(server, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "b".repeat(64), source: { kind: "local", ref: server }, server: { command: "node" } }));
    await appendEventLocked(w.surface, "user", { verb: "install", name: "seed", targets: [] });
    chmodSync(file, 0o444);
    const answer = await installServer(adapters, w.surface, "user", { name: "srv", dir: server, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("could not write the journal");
    const state = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as UserState;
    expect(state.records).toEqual([]);
    const pending = state.pending;
    expect(pending?.committedAt).toBeDefined();
    const recorded = pending!.journalEvent!.event;
    expect(recorded.scope).toBe("user");
    expect(recorded.tx).toBe(pending!.id);
    expect(readJournal(w.surface, "user").events.filter((event) => event.tx === pending!.id)).toHaveLength(0);
    chmodSync(file, 0o600);
    rmSync(file);
    await withWriterLock(lockPath(w.surface, "user"), async () => {
      expect(settleJournal(w.surface, "user")).toBe(1);
      expect(settleJournal(w.surface, "user")).toBe(0);
    }, { scope: "user" });
    const lines = events(file);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual(recorded);
  });
});
