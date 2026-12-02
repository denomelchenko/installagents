import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JOURNAL_CEILING, JournalError, appendJournal, journalArchives, journalPath, readJournal, type JournalEntry } from "../src/journal.js";

/**
 * The journal's contract (1.4): append-only lines in order, a torn tail ignored and flagged,
 * rotation at the ceiling into a dated gzip archive that the reader folds back into the
 * chronology, and no append through a symlink.
 */
const root = () => mkdtempSync(join(tmpdir(), "journal-"));
const entry = (over: Partial<JournalEntry> = {}): JournalEntry => ({
  at: "2026-12-02T10:00:00.000Z", verb: "install", name: "demo", scope: "user",
  targets: ["codex"], digest: "a".repeat(64), grant: null, by: "confirmation", result: "committed",
  ...over,
});

describe("journal", () => {
  it("appends and reads back in order", () => {
    const dir = root();
    appendJournal(dir, entry({ name: "one" }));
    appendJournal(dir, entry({ verb: "remove", name: "one", at: "2026-12-02T11:00:00.000Z" }));
    const read = readJournal(dir);
    expect(read.torn).toBe(false);
    expect(read.entries.map((e) => `${e.verb}:${e.name}`)).toEqual(["install:one", "remove:one"]);
    expect(readFileSync(journalPath(dir), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("ignores a torn last line and flags it", () => {
    const dir = root();
    appendJournal(dir, entry());
    writeFileSync(journalPath(dir), `${readFileSync(journalPath(dir), "utf8")}{"at":"2026-12-02T12:0`, "utf8");
    const read = readJournal(dir);
    expect(read.entries).toHaveLength(1);
    expect(read.torn).toBe(true);
  });

  it("rotates at the ceiling into a dated archive and reads the whole history", () => {
    const dir = root();
    // A current file just under the ceiling, of valid lines dated 2026-11-30.
    const filler = entry({ at: "2026-11-30T09:00:00.000Z", name: "filler" });
    const line = `${JSON.stringify(filler)}\n`;
    // Just over one line short of the ceiling, so the next append must rotate.
    const count = Math.floor((JOURNAL_CEILING - line.length) / line.length) + 1;
    writeFileSync(journalPath(dir), line.repeat(count));
    appendJournal(dir, entry({ name: "fresh" }));
    expect(journalArchives(dir)).toEqual(["journal.2026-11-30.jsonl.gz"]);
    const current = readFileSync(journalPath(dir), "utf8").trim().split("\n");
    expect(current).toHaveLength(1);
    expect(JSON.parse(current[0]!).name).toBe("fresh");
    const read = readJournal(dir);
    expect(read.torn).toBe(false);
    expect(read.entries).toHaveLength(count + 1);
    expect(read.entries.at(-1)?.name).toBe("fresh");
  });

  it("refuses to append through a symlink", () => {
    const dir = root();
    const elsewhere = join(dir, "elsewhere.jsonl");
    writeFileSync(elsewhere, "");
    symlinkSync(elsewhere, journalPath(dir));
    expect(() => appendJournal(dir, entry())).toThrow(JournalError);
    expect(readFileSync(elsewhere, "utf8")).toBe("");
    expect(existsSync(journalPath(dir))).toBe(true);
  });
});
