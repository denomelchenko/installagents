import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../src/journal.js";
import { assertNoDates, readLock, writeLock, type Lockfile } from "../src/lock.js";

describe("Journal", () => {
  it("grants no authority before commit", () => {
    const j = new Journal();
    const id = j.recordIntent("install", "/h/skills/demo", "d1");
    expect(j.owns("/h/skills/demo", "d1")).toBe(false);
    j.apply(id, "d1");
    expect(j.owns("/h/skills/demo", "d1")).toBe(false);
    j.commit(id);
    expect(j.owns("/h/skills/demo", "d1")).toBe(true);
  });
  it("refuses a commit whose applied bytes differ", () => {
    const j = new Journal();
    const id = j.recordIntent("install", "/h/skills/demo", "d1");
    j.apply(id, "d2");
    expect(() => j.commit(id)).toThrow(/digest mismatch/);
  });
});

describe("Lockfile", () => {
  it("round-trips and carries no dates", () => {
    const p = join(mkdtempSync(join(tmpdir(), "lock-")), "lock.json");
    const lock: Lockfile = { version: 1, entries: [{ name: "demo", kind: "skill", source: "local", ref: "/tmp/demo", digest: "a".repeat(64), licenseSource: "declared", targets: ["codex"], renderVersion: 1 }] };
    writeLock(p, lock);
    expect(readLock(p)).toEqual(lock);
    expect(() => assertNoDates(lock)).not.toThrow();
    expect(() => assertNoDates({ ...lock, entries: [{ ...lock.entries[0], installedAt: "x" } as never] })).toThrow(/date field/);
  });
});
