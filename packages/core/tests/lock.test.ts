import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockError, WRITER, assertArtifactName, assertNoDates, readLock, withWriterLock, writeLock, type LockEntry, type Lockfile } from "../src/lock.js";

/**
 * A clean entry: the eleven fields `LockEntry` declares, none of them a time. The lock records intent;
 * dates live in user state (`design/r-sources.md` 4.2), which is the rule this guard exists to hold.
 */
const entry = (): LockEntry => ({
  name: "demo", kind: "skill", source: "local", ref: "/tmp/demo",
  commit: "b".repeat(40), digest: "a".repeat(64), tree: "c".repeat(40), license: "MIT",
  licenseSource: "declared", targets: ["codex"], renderVersion: 1,
});

const clean = (): Lockfile => ({ version: 1, entries: [entry()] });

/** An instant the spec names, and the eight spellings the key rule does not know. */
const ISO = "2026-10-18T09:00:00Z";
const FUTURE = ["date", "time", "timestamp", "created", "modified", "when", "epoch", "updated"] as const;

describe("assertNoDates", () => {
  it("accepts a clean lock and the strings that only look like a date", () => {
    const lock = clean();
    expect(Object.keys(lock.entries[0]!)).toHaveLength(11);
    expect(() => assertNoDates(lock)).not.toThrow();

    // The false-positive control, four positions: a version, a bare year, a URL that carries an
    // instant, and an instant-shaped string that does not parse. None is an instant, so none is a date.
    const lookalikes: [string, string][] = [
      ["ref", "v2026.10.18"],
      ["ref", "2026"],
      ["source", "https://example.com/2026-10-18T09:00:00Z"],
      ["ref", "2026-13-45T99:99Z"],
    ];
    for (const [key, value] of lookalikes) {
      const shaped = { ...clean(), entries: [{ ...entry(), [key]: value }] } as unknown as Lockfile;
      expect(() => assertNoDates(shaped)).not.toThrow();
    }
  });

  it("refuses the `...At` entry keys it has always refused", () => {
    for (const key of ["installedAt", "committedAt"]) {
      const lock = { ...clean(), entries: [{ ...entry(), [key]: "2026-10-18" }] } as unknown as Lockfile;
      expect(() => assertNoDates(lock)).toThrow(/date field/);
    }
  });

  // `at` is the exact name state.ts gives its own date (`StateRecord.at`), and it is the one the old
  // guard read as clean: `endsWith("At")` is case-sensitive, so a lowercase `at` slipped through.
  it("refuses an entry key named `at`", () => {
    const lock = { ...clean(), entries: [{ ...entry(), at: "2026-10-18" }] } as unknown as Lockfile;
    expect(() => assertNoDates(lock)).toThrow(/date field/);
  });

  // The rule is about the lock, not only about its entries: a date parked at the top level is the
  // same defect one layer up, and it was accepted silently.
  it("refuses a date-shaped key at the lock's own top level", () => {
    const lock = { ...clean(), updatedAt: "2026-10-18" } as unknown as Lockfile;
    expect(() => assertNoDates(lock)).toThrow(/date field/);
  });

  // The key rule knows two spellings; a date can arrive under any name. These are the eight the spec
  // names, at the two levels the guard already visits, and the message must carry the field path.
  it("refuses an ISO-8601 instant in an entry field the key rule does not know", () => {
    for (const key of FUTURE) {
      const lock = { ...clean(), entries: [{ ...entry(), [key]: ISO }] } as unknown as Lockfile;
      expect(() => assertNoDates(lock)).toThrow(`carries a date field at entries[0].${key}:`);
    }
  });

  it("refuses an ISO-8601 instant at the lock's own top level, naming the field", () => {
    for (const key of FUTURE) {
      const lock = { ...clean(), [key]: ISO } as unknown as Lockfile;
      expect(() => assertNoDates(lock)).toThrow(`carries a date field at ${key}:`);
    }
  });
});

describe("writeLock and readLock", () => {
  it("refuses to write a lock that carries a date", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lock-")), "lock.json");
    const dated = { ...clean(), entries: [{ ...entry(), committedAt: "2026-10-18" }] } as unknown as Lockfile;
    expect(() => writeLock(path, dated)).toThrow(/date field/);
    expect(existsSync(path)).toBe(false);
  });

  it("reports a malformed lock as a sentence, not a parse error", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lock-")), "lock.json");
    writeFileSync(path, "{ this is not json");
    expect(() => readLock(path)).toThrow(LockError);
    expect(() => readLock(path)).toThrow(/cannot read the lock/);
  });

  // Moved here when the journal module was deleted: the lock's own round trip had no case.
  it("round-trips a clean lock and carries no dates", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lock-")), "lock.json");
    const lock = clean();
    writeLock(path, lock);
    expect(readLock(path)).toEqual(lock);
    expect(() => assertNoDates(lock)).not.toThrow();
    expect(() => assertNoDates({ ...lock, entries: [{ ...lock.entries[0], installedAt: "x" } as never] })).toThrow(/date field/);
  });

  // 0o700, not 0o644: `0o666 & ~umask` produces no execute bit under any umask, so a default write can
  // never reach this mode. The same reason `store.test.ts`'s mode case uses it.
  it("keeps the mode of the lock it replaces", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lock-")), "lock.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o700);
    writeLock(path, clean());
    expect(statSync(path).mode & 0o777).toBe(0o700);
  });
});

describe("withWriterLock release (D-105)", () => {
  it("does not delete a successor's writer file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const lockFile = join(dir, "lock.json");
    await withWriterLock(lockFile, async () => {
      // A successor took the file while we held it (stale eviction): our finally must not rm theirs.
      rmSync(WRITER(lockFile), { force: true });
      writeFileSync(WRITER(lockFile), "999999");
    });
    expect(readFileSync(WRITER(lockFile), "utf8").trim()).toBe("999999");
  });

  it("removes its own writer file on release", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const lockFile = join(dir, "lock.json");
    await withWriterLock(lockFile, async () => {});
    expect(existsSync(WRITER(lockFile))).toBe(false);
  });
});

describe("assertArtifactName", () => {
  it("refuses a name that is not one path segment", () => {
    for (const name of ["..", ".", "a/b", "a\\b", "", "-x", "a\u0000b"]) {
      expect(() => assertArtifactName(name, "lock entry")).toThrow(/one path segment/);
    }
    for (const name of ["demo", "demo-skill", "demo_2", "2demo", "a.b"]) {
      expect(() => assertArtifactName(name, "lock entry")).not.toThrow();
    }
  });
});

describe("readLock error causes (D-151)", () => {
  it("names EISDIR for a directory lock instead of calling it invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const path = join(dir, "lock.json");
    mkdirSync(path);
    expect(() => readLock(path)).toThrow(/EISDIR/);
  });
  it("names EACCES for a chmod-000 lock instead of calling it invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const path = join(dir, "lock.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o000);
    try { expect(() => readLock(path)).toThrow(/EACCES/); } finally { chmodSync(path, 0o600); }
  });
});

describe("readLock on an unreadable parent (D-155)", () => {
  it("names EACCES from the parent directory instead of answering absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-parent-"));
    mkdirSync(join(dir, "sub"));
    chmodSync(dir, 0o000);
    try {
      expect(() => readLock(join(dir, "sub", "lock.json"))).toThrow(LockError);
      expect(() => readLock(join(dir, "sub", "lock.json"))).toThrow(/EACCES/);
    } finally { chmodSync(dir, 0o700); }
  });
});
