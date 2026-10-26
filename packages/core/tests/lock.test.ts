import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockError, assertArtifactName, assertNoDates, readLock, writeLock, type LockEntry, type Lockfile } from "../src/lock.js";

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

describe("assertNoDates", () => {
  it("accepts a clean lock, so the refusals below are not vacuous", () => {
    const lock = clean();
    expect(Object.keys(lock.entries[0]!)).toHaveLength(11);
    expect(() => assertNoDates(lock)).not.toThrow();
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
