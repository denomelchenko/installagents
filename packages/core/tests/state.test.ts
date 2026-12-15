import { describe, expect, it, vi } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecordError, commitIntent, forgetTarget, ownership, readJsonFile, readState, recordIntent } from "../src/state.js";
import { assertNoDates, type Lockfile } from "../src/lock.js";
import { EXIT, exitFor, isNamedError } from "../src/exit.js";
import { StoreError } from "../src/store.js";
import { ConfigError } from "../src/config.js";
import { GrantError } from "../src/grant.js";
import { LockError } from "../src/lock.js";
import { ManifestError } from "../src/manifest.js";

const statePath = (): string => join(mkdtempSync(join(tmpdir(), "state-")), "state.json");
const AT = "2026-10-18T09:00:00.000Z";
const TARGET = "/home/u/.agents/skills/demo";
const DIGEST = "a".repeat(64);

describe("user state", () => {
  it("answers foreign while the intent is uncommitted", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    expect(readState(p)?.records).toHaveLength(1);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
  });

  it("answers hub after a commit whose digest matches, and keeps the date", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    expect(commitIntent(p, TARGET, DIGEST, AT)).toBe(true);
    const state = readState(p);
    expect(ownership(state, TARGET)).toBe("hub");
    expect(state?.records[0]?.at).toBe(AT);
    expect(readFileSync(p, "utf8")).toContain(AT);
  });

  it("stays foreign when the committed bytes hash differently", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    expect(commitIntent(p, TARGET, "b".repeat(64), AT)).toBe(false);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
  });

  it("answers the same to a later reader of the same file", async () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    commitIntent(p, TARGET, DIGEST, AT);
    // A fresh module registry is the closest a single process gets to a second invocation; the
    // answer itself comes from the file, not from anything held in memory.
    vi.resetModules();
    const fresh = (await import("../src/state.js")) as typeof import("../src/state.js");
    expect(fresh.ownership(fresh.readState(p), TARGET)).toBe("hub");
    expect(fresh.ownership(fresh.readState(p), "/home/u/.agents/skills/other")).toBe("foreign");
    expect(fresh.readState(join(p, "..", "absent.json"))).toBeNull();
  });

  it("a removed destination stops being ours", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    commitIntent(p, TARGET, DIGEST, AT);
    expect(ownership(readState(p), TARGET)).toBe("hub");
    forgetTarget(p, TARGET);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
  });

  it("answers a truncated file with a sentence, and the absent one with null", () => {
    const p = statePath();
    expect(readState(p)).toBeNull();
    writeFileSync(p, "{ not json");
    expect(() => readState(p)).toThrow(RecordError);
    expect(() => readState(p)).toThrow(/cannot read the record/);
  });

  it("forgetting one target keeps the other record", () => {
    const p = statePath();
    const other = "/home/u/.claude/skills/other";
    recordIntent(p, TARGET, DIGEST, AT);
    commitIntent(p, TARGET, DIGEST, AT);
    recordIntent(p, other, "b".repeat(64), AT);
    commitIntent(p, other, "b".repeat(64), AT);
    forgetTarget(p, TARGET);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
    expect(ownership(readState(p), other)).toBe("hub");
  });

  it("keeps the date out of the lock", () => {
    const lock: Lockfile = {
      version: 1,
      entries: [{ name: "demo", kind: "skill", source: "local", ref: "/tmp/demo", digest: DIGEST, licenseSource: "declared", targets: ["codex"], renderVersion: 1 }],
    };
    expect(() => assertNoDates(lock)).not.toThrow();
    expect(() => assertNoDates({ ...lock, entries: [{ ...lock.entries[0], committedAt: AT } as never] })).toThrow(/date field/);
  });

  it("reports a record it cannot read as that, not as bad JSON", () => {
    const path = join(mkdtempSync(join(tmpdir(), "unreadable-state-")), "state.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o000);
    expect(() => readState(path)).toThrow(RecordError);
    expect(() => readState(path)).toThrow(/EACCES/);
    chmodSync(path, 0o600);
  });
});

// D-32: one list of the refusals the hub names. A seventh class is typed once, and the CLI's `named`
// reads this answer instead of retyping it — the split `A3.3` would otherwise reopen silently.
describe("named refusals", () => {
  it("answers exit 5 for every class the hub names", () => {
    for (const error of [new StoreError("x"), new RecordError("x"), new LockError("x"), new GrantError("x"), new ManifestError("x"), new ConfigError("x")]) {
      expect(exitFor(error)).toBe(EXIT.needsHuman);
      expect(isNamedError(error)).toBe(true);
    }
  });

  it("answers null for a defect, so main rethrows it with its stack", () => {
    expect(exitFor(new Error("boom"))).toBe(null);
    expect(exitFor(new TypeError("boom"))).toBe(null);
    expect(exitFor("not even an error")).toBe(null);
    expect(isNamedError(new Error("boom"))).toBe(false);
  });
});

describe("state reads on an unreadable parent (D-155)", () => {
  it("names EACCES for readJsonFile and readState instead of answering absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "state-parent-"));
    mkdirSync(join(dir, "sub"), { recursive: true });
    chmodSync(dir, 0o000);
    const path = join(dir, "sub", "state.json");
    try {
      expect(() => readJsonFile(path)).toThrow(RecordError);
      expect(() => readJsonFile(path)).toThrow(/EACCES/);
      expect(() => readState(path)).toThrow(RecordError);
      expect(() => readState(path)).toThrow(/EACCES/);
    } finally { chmodSync(dir, 0o700); }
  });
});
