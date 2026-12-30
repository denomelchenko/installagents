import { describe, expect, it, vi } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LockError, StaleLockError, UnlockError, WRITER, assertArtifactName, assertNoDates, assertUniqueCaseInsensitive, findCaseCollision, inspectWriterLock, nameKey, processStart, publishExclusiveOwner, readLock, unlockBreakPath, unlockCommand, unlockWriterLock, withWriterLock, writeLock, type LockEntry, type Lockfile, type WriterOwner } from "../src/lock.js";

/**
 * A clean entry: the eleven fields `LockEntry` declares, none of them a time. The lock records intent;
 * dates live in user state (`design/r-sources.md` 4.2), which is the rule this guard exists to hold.
 */
const entry = (): LockEntry => ({
  name: "demo", kind: "skill", source: "local", ref: "/tmp/demo",
  commit: "b".repeat(40), digest: "a".repeat(64), tree: "c".repeat(64), license: "MIT",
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

  // `license` is copied from the artifact, not written by the hub; its value may look like an
  // instant. The key rule and the top-level rule stay in force.
  it("accepts an ISO-8601 instant as the entry license value but not at the top level or under a date key", () => {
    const licensed = { ...clean(), entries: [{ ...entry(), license: ISO }] } as unknown as Lockfile;
    expect(() => assertNoDates(licensed)).not.toThrow();
    const topLevel = { ...clean(), license: ISO } as unknown as Lockfile;
    expect(() => assertNoDates(topLevel)).toThrow(`carries a date field at license:`);
    const dateKey = { ...clean(), entries: [{ ...entry(), licenseAt: ISO }] } as unknown as Lockfile;
    expect(() => assertNoDates(dateKey)).toThrow(/date field/);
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

  it("tightens the mode of the lock it replaces to hub-private 0600", () => {
    const path = join(mkdtempSync(join(tmpdir(), "lock-")), "lock.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o700);
    writeLock(path, clean());
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});

describe("withWriterLock release (D-105)", () => {
  it("does not delete a successor's writer file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-"));
    const lockFile = join(dir, "lock.json");
    await withWriterLock(lockFile, async () => {
      // A complete successor owner replaced ours: our finally must not rm theirs.
      rmSync(WRITER(lockFile), { force: true });
      writeFileSync(WRITER(lockFile), JSON.stringify({ version: 2, token: "successor-token", pid: process.pid, started: "successor start" }));
    });
    expect(JSON.parse(readFileSync(WRITER(lockFile), "utf8")).token).toBe("successor-token");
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
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const currentStarted = (): string => {
  const started = processStart(process.pid);
  if (started === null) throw new Error("no process start identity");
  return started;
};
const writeRaw = (value: unknown): string => {
  const dir = mkdtempSync(join(tmpdir(), "lock-raw-"));
  const path = join(dir, "lock.json");
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value, null, 2));
  return path;
};
const rejectLock = (mut: Record<string, unknown> | ((lock: Lockfile) => void)): void => {
  let lock = clean();
  if (typeof mut === "function") mut(lock);
  else lock = { ...clean(), entries: [{ ...entry(), ...mut }] } as unknown as Lockfile;
  expect(() => readLock(writeRaw(lock))).toThrow(LockError);
};

describe("A8/D14 case-insensitive artifact names", () => {
  it("nameKey lowercases; findCaseCollision returns the first colliding pair or null", () => {
    expect(nameKey("MySkill")).toBe("myskill");
    expect(findCaseCollision(["demo", "other", "Demo"])).toEqual(["demo", "Demo"]);
    expect(findCaseCollision(["demo", "demo"])).toEqual(["demo", "demo"]);
    expect(findCaseCollision(["demo", "other"])).toBeNull();
  });
  it("assertUniqueCaseInsensitive accepts distinct names and refuses collisions naming both", () => {
    expect(() => assertUniqueCaseInsensitive(["Alpha", "beta"], "lock entries")).not.toThrow();
    expect(() => assertUniqueCaseInsensitive(["Alpha", "beta", "alpha"], "lock entries")).toThrow(LockError);
    expect(() => assertUniqueCaseInsensitive(["Alpha", "beta", "alpha"], "lock entries")).toThrow(/"Alpha" and "alpha"/);
  });
  it("readLock rejects duplicate artifact names differing only by case or exactly", () => {
    for (const names of [["demo", "Demo"], ["demo", "demo"]]) {
      const lock = { version: 1, entries: names.map((name) => ({ ...entry(), name })) } as Lockfile;
      expect(() => readLock(writeRaw(lock))).toThrow(/unique ignoring case/);
    }
  });
  it("writeLock refuses case-folded collisions and writes nothing", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-collision-"));
    const path = join(dir, "lock.json");
    const lock = { version: 1, entries: [{ ...entry(), name: "Demo" }, { ...entry(), name: "demo" }] } as Lockfile;
    expect(() => writeLock(path, lock)).toThrow(LockError);
    expect(() => writeLock(path, lock)).toThrow(/"Demo" and "demo"/);
    expect(existsSync(path)).toBe(false);
  });
});

describe("D1 readLock schema and bounds", () => {
  it("rejects plugin and unknown kinds, bad digests, bad commits and bad trees", () => {
    rejectLock({ kind: "plugin" });
    rejectLock({ kind: "tool" });
    for (const digest of ["a".repeat(63), "A".repeat(64), "g".repeat(64), "", "../" + "a".repeat(61), 7]) rejectLock({ digest });
    for (const tree of ["c".repeat(40), "C".repeat(64), "c".repeat(63), 5, null]) rejectLock({ tree });
    for (const commit of ["b".repeat(39), "B".repeat(40), "z".repeat(40), "b".repeat(65), 4]) rejectLock({ commit });
    expect(() => readLock(writeRaw({ ...clean(), entries: [{ ...entry(), commit: "b".repeat(64) }] }))).not.toThrow();
  });
  it("rejects artifact names outside SEGMENT or longer than 128, and accepts the boundary", () => {
    for (const name of ["a".repeat(129), "../x", "a/b", ".hidden", "-lead", "a b", "a\0b"]) rejectLock({ name });
    expect(() => readLock(writeRaw({ ...clean(), entries: [{ ...entry(), name: "a".repeat(128) }] }))).not.toThrow();
  });
  it("rejects non-local source URLs that are not canonical credential-free https, and bounded strings", () => {
    for (const source of ["http://example.com/x", "https://user:pass@example.com/x", "https://example.com", "https://Example.com/x", "https://example.com/a b", "file:///tmp/x", "local\0", " local", "https://example.com/" + "a".repeat(2048)].concat(["a".repeat(2049)])) {
      rejectLock({ source });
    }
    for (const ref of ["a".repeat(2049), "/tmp/x\0y", 5]) rejectLock({ ref });
    const maxUrl = "https://example.com/" + "a".repeat(2028);
    expect(maxUrl.length).toBe(2048);
    for (const source of ["local", maxUrl, "https://example.com/x?y=1#z"]) {
      expect(() => readLock(writeRaw({ ...clean(), entries: [{ ...entry(), source, ref: "/tmp/" + "r".repeat(2043) }] }))).not.toThrow();
    }
    const dir = mkdtempSync(join(tmpdir(), "lock-nul-"));
    writeFileSync(join(dir, "lock.json"), JSON.stringify(clean()).replace("/tmp/demo", "/tmp/de\u0000mo"));
    expect(() => readLock(join(dir, "lock.json"))).toThrow(LockError);
  });
  it("validates targets as adapter ids and enforces at most 32 after deduplicating first occurrences", () => {
    for (const target of ["Codex", "-codex", "a".repeat(33), "a_b", "", "a/b", "a.b", "é", 5]) rejectLock({ targets: [target] });
    rejectLock({ targets: "codex" });
    rejectLock({ targets: Array.from({ length: 33 }, (_, i) => "a" + i) });
    const thirtyTwo = Array.from({ length: 32 }, (_, i) => "a" + i);
    expect(() => readLock(writeRaw({ ...clean(), entries: [{ ...entry(), targets: thirtyTwo }] }))).not.toThrow();
    const duplicated = { version: 1, entries: [{ ...entry(), targets: ["codex", "claude-code", "codex", "cursor", "claude-code", "codex"] }] } as Lockfile;
    expect(readLock(writeRaw(duplicated))?.entries[0]?.targets).toEqual(["codex", "claude-code", "cursor"]);
    const manyShared = { version: 1, entries: [{ ...entry(), targets: [...thirtyTwo, ...thirtyTwo.slice(0, 5)] }] } as Lockfile;
    expect(readLock(writeRaw(manyShared))?.entries[0]?.targets).toHaveLength(32);
  });
});

describe("D4 manual unlock and owner publication", () => {
  // D-226: `ps -o lstart=` prints in the caller's time zone and locale; the stored identity must not.
  it.skipIf(process.platform !== "darwin")("reads the same process start whatever TZ the caller has", async () => {
    const before = process.env.TZ;
    const startIn = async (zone: string) => {
      process.env.TZ = zone;
      vi.resetModules();   // a fresh module has an empty start cache
      return (await import("../src/lock.js")).processStart(process.pid);
    };
    try {
      const tokyo = await startIn("Asia/Tokyo");
      expect(tokyo).not.toBeNull();
      expect(tokyo).not.toMatch(/^lsof-sha256:/);
      expect(tokyo).toBe(await startIn("America/Lima"));
    } finally {
      if (before === undefined) delete process.env.TZ; else process.env.TZ = before;
      vi.resetModules();
    }
  });

  // D-44: there is no `installagents` on a clone's PATH; the text is pasted into a shell as it is.
  it("prints a quoted command for this build, with cd for the project scope", () => {
    const bin = fileURLToPath(new URL("../../../dist/cli/src/bin.js", import.meta.url));
    expect(unlockCommand("/s/lock.json")).toBe(`node '${bin}' unlock`);
    expect(unlockCommand("/a b/it's/.installagents/lock.json", "project")).toBe(`cd '/a b/it'\\''s' && node '${bin}' unlock --project`);
  });

  const childScript = [
    'const {writeFileSync}=require("fs");const {execFileSync}=require("child_process");',
    'const [ownerPath,ready]=process.argv.slice(1);',
    'let started=null;try{const o=execFileSync("ps",["-o","lstart=","-p",String(process.pid)],{encoding:"utf8",stdio:["ignore","pipe","ignore"],env:{...process.env,LC_ALL:"C",TZ:"UTC"}}).trim().replace(/\\s+/g," ");if(o)started=o;}catch{}',
    'if(started===null){const {createHash}=require("crypto");const o=execFileSync("lsof",["-p",String(process.pid),"-a","-d","cwd,txt","-Fn"],{encoding:"utf8",stdio:["ignore","pipe","ignore"],maxBuffer:1024*1024});const paths=o.split("\\n").filter((l)=>l.startsWith("n")).map((l)=>l.slice(1)).sort();if(paths.length===0)throw new Error("no start");started="lsof-sha256:"+createHash("sha256").update(paths.join("\\n")).digest("hex");}',
    'writeFileSync(ownerPath,JSON.stringify({version:2,token:"child-token",pid:process.pid,started})+"\\n");',
    'writeFileSync(ready,"ready");setInterval(()=>{},1000);',
  ].join("");

  it("refuses a killed writer fast with StaleLockError, then manual unlock lets the next writer in", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-kill-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    const ready = join(dir, "ready");
    const child = spawn(process.execPath, ["-e", childScript, ownerPath, ready], { stdio: "ignore" });
    try {
      const end = Date.now() + 5000;
      while (!existsSync(ready)) {
        if (Date.now() > end) throw new Error("child writer did not become ready");
        await sleep(10);
      }
      const pid = child.pid!;
      const exited = new Promise((resolve) => child.once("exit", resolve));
      process.kill(pid, "SIGKILL");
      await exited;
      const observed = readFileSync(ownerPath, "utf8");
      expect(JSON.parse(observed)).toMatchObject({ version: 2, token: "child-token", pid });
      const before = Date.now();
      let error: unknown;
      try { await withWriterLock(lockFile, async () => {}, { waitMs: 2000 }); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(StaleLockError);
      expect(Date.now() - before).toBeLessThan(1000);
      const message = (error as Error).message;
      expect(message).toContain("user writer lock");
      expect(message).toContain("pid " + pid);
      expect(message).toContain("started " + JSON.parse(observed).started);
      expect(message.endsWith(`run: ${unlockCommand(lockFile)}`), message).toBe(true);
      expect(message).not.toContain("--project");
      expect(readFileSync(ownerPath, "utf8")).toBe(observed);
      expect(unlockWriterLock(lockFile)).toEqual({ cleared: true });
      expect(existsSync(ownerPath)).toBe(false);
      expect(existsSync(unlockBreakPath(lockFile))).toBe(false);
      let held = false;
      await withWriterLock(lockFile, async () => { held = true; });
      expect(held).toBe(true);
      expect(readdirSync(dir).filter((name) => name.startsWith(".installagents-tmp-"))).toEqual([]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });

  it("names the project scope and exact --project unlock command for a dead legacy raw PID", async () => {
    const dead = spawnSync(process.execPath, ["-e", ""]);
    const pid = dead.pid;
    const dir = mkdtempSync(join(tmpdir(), "lock-legacy-"));
    const lockFile = join(dir, "lock.json");
    writeFileSync(WRITER(lockFile), String(pid));
    let error: unknown;
    try { await withWriterLock(lockFile, async () => {}, { waitMs: 2000, scope: "project" }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(StaleLockError);
    expect((error as Error).message).toContain("project writer lock");
    expect((error as Error).message).toContain("pid " + pid);
    expect((error as Error).message.endsWith(`run: ${unlockCommand(lockFile, "project")}`), (error as Error).message).toBe(true);
    expect(readFileSync(WRITER(lockFile), "utf8")).toBe(String(pid));
    expect(unlockWriterLock(lockFile, { scope: "project" })).toEqual({ cleared: true });
    expect(existsSync(WRITER(lockFile))).toBe(false);
  });

  it("keeps an empty, partial, malformed, unknown-version or oversized owner busy and intact", async () => {
    const fixtures: [string, string][] = [
      ["empty", ""],
      ["partial", '{"version":2,"token":"abc","pid":'],
      ["malformed", "999999abc"],
      ["unknown-version", JSON.stringify({ version: 3, token: "t", pid: process.pid, started: currentStarted() })],
      ["wrong-shape", JSON.stringify({ version: 2, token: "", pid: process.pid, started: "x" })],
      ["oversized", "x".repeat(5000)],
    ];
    for (const [label, raw] of fixtures) {
      const dir = mkdtempSync(join(tmpdir(), "lock-unknown-" + label + "-"));
      const lockFile = join(dir, "lock.json");
      const ownerPath = WRITER(lockFile);
      writeFileSync(ownerPath, raw);
      let error: unknown;
      const before = Date.now();
      try { await withWriterLock(lockFile, async () => {}, { waitMs: 30 }); } catch (e) { error = e; }
      expect(error, label).toBeInstanceOf(LockError);
      expect(error, label).not.toBeInstanceOf(StaleLockError);
      expect((error as Error).message, label).toMatch(/unreadable or unknown owner/);
      expect(Date.now() - before, label).toBeGreaterThanOrEqual(20);
      expect(readFileSync(ownerPath, "utf8"), label).toBe(raw);
      let unlockError: unknown;
      try { unlockWriterLock(lockFile); } catch (e) { unlockError = e; }
      expect(unlockError, label).toBeInstanceOf(UnlockError);
      expect(readFileSync(ownerPath, "utf8"), label).toBe(raw);
      expect(existsSync(unlockBreakPath(lockFile)), label).toBe(false);
    }
  });

  it("keeps an unreadable chmod-000 owner busy and untouched by unlock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-unreadable-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    writeFileSync(ownerPath, JSON.stringify({ version: 2, token: "hidden", pid: 424242, started: "then" }));
    chmodSync(ownerPath, 0o000);
    try {
      let error: unknown;
      try { await withWriterLock(lockFile, async () => {}, { waitMs: 20 }); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(LockError);
      expect(error).not.toBeInstanceOf(StaleLockError);
      expect((error as Error).message).toMatch(/unreadable or unknown owner/);
      expect(() => unlockWriterLock(lockFile)).toThrow(UnlockError);
      expect(existsSync(ownerPath)).toBe(true);
    } finally {
      chmodSync(ownerPath, 0o600);
    }
  });

  it("never evicts a live owner just because its file is old, and live waiters time out busy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-live-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    await withWriterLock(lockFile, async () => {
      const raw = readFileSync(ownerPath, "utf8");
      const owner = JSON.parse(raw) as WriterOwner;
      expect(owner.version).toBe(2);
      expect(owner.pid).toBe(process.pid);
      expect(owner.started.trim().length).toBeGreaterThan(0);
      expect(owner.token.length).toBeGreaterThan(10);
      expect(readdirSync(dir).filter((name) => name.startsWith(".installagents-tmp-"))).toEqual([]);
      expect(statSync(ownerPath).mode & 0o777).toBe(0o600);
      const old = new Date(Date.now() - 3_600_000);
      utimesSync(ownerPath, old, old);
      const before = Date.now();
      let error: unknown;
      try { await withWriterLock(lockFile, async () => {}, { waitMs: 40, scope: "project" }); } catch (e) { error = e; }
      expect(error).toBeInstanceOf(LockError);
      expect(error).not.toBeInstanceOf(StaleLockError);
      expect((error as Error).message).toMatch(/another install is running in project scope/);
      expect(Date.now() - before).toBeGreaterThanOrEqual(30);
      expect(readFileSync(ownerPath, "utf8")).toBe(raw);
      let unlockError: unknown;
      try { unlockWriterLock(lockFile); } catch (e) { unlockError = e; }
      expect(unlockError).toBeInstanceOf(UnlockError);
      expect((unlockError as Error).message).toMatch(/still running/);
      expect(existsSync(ownerPath)).toBe(true);
    });
    expect(existsSync(ownerPath)).toBe(false);
  });

  it("never evicts a live aged legacy raw PID owner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-legacy-live-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    writeFileSync(ownerPath, String(process.pid));
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(ownerPath, old, old);
    let error: unknown;
    try { await withWriterLock(lockFile, async () => {}, { waitMs: 30 }); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(LockError);
    expect(error).not.toBeInstanceOf(StaleLockError);
    expect(readFileSync(ownerPath, "utf8")).toBe(String(process.pid));
    expect(inspectWriterLock(ownerPath)).toMatchObject({ kind: "legacy", pid: process.pid, liveness: "live" });
  });

  it("ignores a peer temp left before publication and does not treat temps as owners", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-paused-link-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    mkdirSync(join(dir, ".installagents"), { mode: 0o700 });
    const pausedTemp = join(dir, ".installagents", ".installagents-tmp-paused");
    const peer = JSON.stringify({ version: 2, token: "paused-peer", pid: 424242, started: "then" });
    writeFileSync(pausedTemp, peer);
    await withWriterLock(lockFile, async () => {
      expect(inspectWriterLock(ownerPath)).toMatchObject({ kind: "v2", owner: { pid: process.pid }, liveness: "live" });
      expect(JSON.parse(readFileSync(ownerPath, "utf8")).token).not.toBe("paused-peer");
    });
    expect(existsSync(ownerPath)).toBe(false);
    expect(readFileSync(pausedTemp, "utf8")).toBe(peer);
  });

  it("refuses a second unlock while the break exists, reports the exact break path, and succeeds after manual removal", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-break-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    const breakPath = unlockBreakPath(lockFile);
    expect(breakPath).toBe(WRITER(lockFile) + ".unlock");
    expect(breakPath).toBe(join(dir, "lock.json.writer.unlock"));
    writeFileSync(ownerPath, "999999");
    writeFileSync(breakPath, JSON.stringify({ version: 2, token: "another-unlocker", pid: process.pid, started: currentStarted() }));
    let error: unknown;
    try { unlockWriterLock(lockFile); } catch (e) { error = e; }
    expect(error).toBeInstanceOf(UnlockError);
    expect((error as Error).message).toContain(breakPath);
    expect(readFileSync(ownerPath, "utf8")).toBe("999999");
    expect(existsSync(breakPath)).toBe(true);
    expect(() => unlockWriterLock(lockFile)).toThrow(UnlockError);
    expect(existsSync(ownerPath)).toBe(true);
    unlinkSync(breakPath);
    expect(unlockWriterLock(lockFile)).toEqual({ cleared: true });
    expect(existsSync(ownerPath)).toBe(false);
    expect(existsSync(breakPath)).toBe(false);
  });

  it("removes the break when no owner exists, leaving no lock behind", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-break-empty-"));
    const lockFile = join(dir, "lock.json");
    expect(unlockWriterLock(lockFile)).toEqual({ cleared: false });
    expect(existsSync(WRITER(lockFile))).toBe(false);
    expect(existsSync(unlockBreakPath(lockFile))).toBe(false);
  });

  it("a crash during unlock leaves the break for inspection; rerun after removing it clears the dead owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-crash-unlock-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    const breakPath = unlockBreakPath(lockFile);
    writeFileSync(ownerPath, "999999");
    writeFileSync(breakPath, JSON.stringify({ version: 2, token: "killed-unlocker", pid: process.pid, started: currentStarted() }));
    expect(() => unlockWriterLock(lockFile)).toThrow(UnlockError);
    expect(existsSync(ownerPath)).toBe(true);
    expect(existsSync(breakPath)).toBe(true);
    unlinkSync(breakPath);
    expect(unlockWriterLock(lockFile)).toEqual({ cleared: true });
    expect(existsSync(ownerPath)).toBe(false);
    expect(existsSync(breakPath)).toBe(false);
  });

  it("a second unlocker racing a paused unlocker fails on the break; the paused unlocker never touches a new owner", () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-paused-unlock-"));
    const lockFile = join(dir, "lock.json");
    const ownerPath = WRITER(lockFile);
    const breakPath = unlockBreakPath(lockFile);
    writeFileSync(ownerPath, "999999");
    let racingError: unknown;
    let sawBreak = false;
    const result = unlockWriterLock(lockFile, {
      hooks: {
        afterQuarantine: (quarantine) => {
          sawBreak = existsSync(breakPath);
          try { unlockWriterLock(lockFile); } catch (e) { racingError = e; }
          // A new acquirer starts while the first unlocker is paused after the rename.
          expect(publishExclusiveOwner(ownerPath, { version: 2, token: "new-owner", pid: process.pid, started: currentStarted() })).toBe(true);
          expect(existsSync(quarantine)).toBe(true);
        },
      },
    });
    expect(sawBreak).toBe(true);
    expect(racingError).toBeInstanceOf(UnlockError);
    expect((racingError as Error).message).toContain(breakPath);
    expect(result).toEqual({ cleared: true });
    expect(inspectWriterLock(ownerPath)).toMatchObject({ kind: "v2", owner: { token: "new-owner" }, liveness: "live" });
    expect(existsSync(breakPath)).toBe(false);
    expect(readdirSync(dir).filter((name) => name.startsWith(".installagents-tmp-"))).toEqual([]);
    unlinkSync(ownerPath);
  });

  it("lets only one contender into the writer lock at a time after a dead owner is cleared", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lock-contenders-"));
    const lockFile = join(dir, "lock.json");
    writeFileSync(WRITER(lockFile), "999999");
    unlockWriterLock(lockFile);
    let active = 0;
    let maxActive = 0;
    let entries = 0;
    const body = async () => {
      entries += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(40);
      active -= 1;
    };
    const results = await Promise.allSettled([
      withWriterLock(lockFile, body, { waitMs: 500 }),
      withWriterLock(lockFile, body, { waitMs: 500 }),
      withWriterLock(lockFile, body, { waitMs: 500 }),
    ]);
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    expect(entries).toBe(3);
    expect(maxActive).toBe(1);
    expect(existsSync(WRITER(lockFile))).toBe(false);
  });
});
