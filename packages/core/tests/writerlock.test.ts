import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WRITER_BUSY, WriterLockError, pidAlive, readWriterInfo, withWriterLock, writerPathFor } from "../src/writerlock.js";

/**
 * The writer lock's contract (1.1): one writer per scope, a waiter that holds out for the
 * deadline, a steal that only ever takes a dead owner's file, and an owner record that carries
 * the pid, the token and the start, so `doctor` and the next waiter can tell a live write from
 * the remains of one. Every case here uses the real filesystem and real pids.
 */
const root = () => mkdtempSync(join(tmpdir(), "writerlock-"));
const lockFile = () => join(root(), "lock.json");

const DEAD_PID = 2_000_000; // far above any pid this machine hands out

describe("writer lock", () => {
  it("runs the body and removes the owner file on release", async () => {
    const file = lockFile();
    await withWriterLock(file, async () => {
      expect(existsSync(writerPathFor(file))).toBe(true);
    });
    expect(existsSync(writerPathFor(file))).toBe(false);
  });

  it("records the pid, a token and the start in the owner file", async () => {
    const file = lockFile();
    await withWriterLock(file, async () => {
      const info = readWriterInfo(file);
      expect(info?.pid).toBe(process.pid);
      expect(typeof info?.token).toBe("string");
      expect(info?.token?.length).toBeGreaterThan(8);
      expect(info?.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
  });

  it("waits for a live holder and proceeds once it releases", async () => {
    const file = lockFile();
    // A foreign owner, written by hand: a holder acquired through this same process would be a
    // nested acquisition by token, not a wait. Its pid is this process's, so it reads as alive.
    writeFileSync(writerPathFor(file), JSON.stringify({ pid: process.pid, token: "foreign", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
    const second = withWriterLock(file, async () => "second", { timeoutMs: 5000, pollMs: 25 });
    await new Promise((resolve) => setTimeout(resolve, 150));
    rmSync(writerPathFor(file), { force: true });
    await expect(second).resolves.toBe("second");
  });

  it("answers a live holder past the deadline with the busy sentence", async () => {
    const file = lockFile();
    writeFileSync(writerPathFor(file), JSON.stringify({ pid: process.pid, token: "foreign", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
    await expect(withWriterLock(file, async () => "never", { timeoutMs: 200, pollMs: 25 }))
      .rejects.toMatchObject({ name: "WriterLockError", message: WRITER_BUSY });
    rmSync(writerPathFor(file), { force: true });
  });

  it("steals a dead owner's file without waiting out the deadline", async () => {
    const file = lockFile();
    const writer = writerPathFor(file);
    writeFileSync(writer, JSON.stringify({ pid: DEAD_PID, token: "dead-token", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
    const started = Date.now();
    await withWriterLock(file, async () => "took it", { timeoutMs: 30_000, pollMs: 25 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(readWriterInfo(file)).toBeNull();
  });

  it("never steals a file a live owner replaced mid-wait", async () => {
    const file = lockFile();
    const writer = writerPathFor(file);
    // A dead owner's record, replaced by a live one between the waiter's two confirmation
    // reads: the token it confirmed dead no longer matches, so the file under it is a different
    // owner's and stays. The poll is slow on purpose, so the replacement lands mid-confirmation.
    writeFileSync(writer, JSON.stringify({ pid: DEAD_PID, token: "first-token", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
    const attempt = withWriterLock(file, async () => "stole", { timeoutMs: 1200, pollMs: 250 });
    await new Promise((resolve) => setTimeout(resolve, 100));
    writeFileSync(writer, JSON.stringify({ pid: process.pid, token: "second-token", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
    await expect(attempt).rejects.toBeInstanceOf(WriterLockError);
    expect(readWriterInfo(file)?.token).toBe("second-token");
  });

  it("nests in one process by token, and releases only at the outermost frame", async () => {
    const file = lockFile();
    await withWriterLock(file, async () => {
      await withWriterLock(file, async () => {
        expect(existsSync(writerPathFor(file))).toBe(true);
      });
      expect(existsSync(writerPathFor(file))).toBe(true);
    });
    expect(existsSync(writerPathFor(file))).toBe(false);
  });

  it("heartbeats the owner file while a long body runs", async () => {
    const file = lockFile();
    await withWriterLock(file, async () => {
      const before = readWriterInfo(file)?.heartbeatAt;
      await new Promise((resolve) => setTimeout(resolve, 350));
      const after = readWriterInfo(file)?.heartbeatAt;
      expect(after).not.toBe(before);
    }, { heartbeatMs: 50 });
  });

  it("reads a legacy bare-pid owner file, steals a dead one and waits on a live one", async () => {
    const file = lockFile();
    const writer = writerPathFor(file);
    writeFileSync(writer, `${DEAD_PID}\n`);
    expect(readWriterInfo(file)?.pid).toBe(DEAD_PID);
    await withWriterLock(file, async () => "took the legacy file", { timeoutMs: 2000, pollMs: 25 });
    writeFileSync(writer, `${process.pid}\n`);
    await expect(withWriterLock(file, async () => "never", { timeoutMs: 200, pollMs: 25 }))
      .rejects.toBeInstanceOf(WriterLockError);
    rmSync(writer, { force: true });
  });

  it("steals a pid-less owner file once it is older than the stale window", async () => {
    const file = lockFile();
    const writer = writerPathFor(file);
    writeFileSync(writer, "garbage, not an owner record");
    const old = new Date(Date.now() - 60_000);
    utimesSync(writer, old, old);
    await withWriterLock(file, async () => "took it", { timeoutMs: 2000, pollMs: 25, staleMs: 1000 });
    expect(readWriterInfo(file)).toBeNull();
  });

  it("leaves a foreign owner file in place when the body throws", async () => {
    const file = lockFile();
    await expect(withWriterLock(file, async () => {
      // Another writer took the file over mid-run (its owner died, in its own telling): the
      // release must not delete a file that is no longer this run's.
      writeFileSync(writerPathFor(file), JSON.stringify({ pid: process.pid, token: "someone-else", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
      throw new Error("boom");
    })).rejects.toThrow("boom");
    expect(readWriterInfo(file)?.token).toBe("someone-else");
  });

  it("knows this process is alive", () => {
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(DEAD_PID)).toBe(false);
  });
});
