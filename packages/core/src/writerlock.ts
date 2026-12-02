import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * One writer at a time per scope (1.1). Two installs that both plan against the same lock and both
 * merge into it is how a destination outlives the entry that made it the hub's, so every writing
 * verb runs its read-plan-write half behind this file: the lock file's own path with `.writer`
 * appended. This module owns the file, its shape and the waiting rules; the verbs own nothing of it.
 *
 * The owner file carries the holder's pid, a token minted at acquisition, the instant the lock was
 * taken and the instant of the last heartbeat. The pid is what decides life: a slow holder's file
 * ages exactly like a killed writer's, so age alone never evicts a live pid. The token is what a
 * waiter compares — a file whose token is not the one the waiter first read belongs to a newer
 * owner, however dead the pid it names, and is never stolen from under that owner.
 *
 * Waiting, per the critics' round: a busy lock is waited on, not refused — long operations and a
 * git clone otherwise fail every parallel call an agent makes. The wait is one minute, re-reading
 * the owner file as it goes; a holder that dies in the window is taken over, and a holder still
 * alive at the deadline is a refusal whose sentence says to try again, a different answer from a
 * grant refusal because the caller's right move is to retry the same call. A long holder refreshes
 * its heartbeat as it works, so the file a doctor reads says when its owner last moved.
 *
 * Nesting is by token: a process that already holds a path may enter it again (an update inside a
 * lock calls install), and no second file is written. The global order for nested locks on
 * different paths is fixed here and nowhere else: the user scope's lock is always taken before the
 * project scope's, and every verb that takes both — prune today, the rest as they come — follows it.
 */

/** The writer file one lock file carries, beside the lock itself. */
export const writerPathFor = (lockFile: string): string => `${lockFile}.writer`;

/** The refusal a waited-out lock gives. One sentence, and it says to retry: that is the state. */
export const WRITER_BUSY = "another install is running; try again in a moment";

export class WriterLockError extends Error {
  constructor() {
    super(WRITER_BUSY);
    this.name = "WriterLockError";
  }
}

/** What an owner file says, in whichever shape it was written. */
export interface WriterInfo {
  pid?: number;
  token?: string;
  /** ISO 8601: when the lock was taken. */
  startedAt?: string;
  /** ISO 8601: when the holder last proved it is still working. */
  heartbeatAt?: string;
}

/**
 * Read an owner file without judging it. A file this module wrote is one JSON object; a file from
 * before the token existed is a bare pid, and that shape is still answered. Anything else is a
 * file that names nobody: the pid is absent, and the caller's ageing rule decides that case.
 * A missing file answers null.
 */
export function readWriterInfo(lockFile: string): WriterInfo | null {
  let text: string;
  try {
    text = readFileSync(writerPathFor(lockFile), "utf8");
  } catch {
    return null;
  }
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return { pid: Number(trimmed) };
  try {
    const raw = JSON.parse(trimmed) as Partial<WriterInfo>;
    if (typeof raw !== "object" || raw === null) return {};
    return {
      ...(typeof raw.pid === "number" ? { pid: raw.pid } : {}),
      ...(typeof raw.token === "string" ? { token: raw.token } : {}),
      ...(typeof raw.startedAt === "string" ? { startedAt: raw.startedAt } : {}),
      ...(typeof raw.heartbeatAt === "string" ? { heartbeatAt: raw.heartbeatAt } : {}),
    };
  } catch {
    return {};
  }
}

/** Whether a pid is a live process. EPERM reads backwards: the pid exists under another user. */
export function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export interface WriterLockOptions {
  /** How long a waiter stays before the retryable refusal. A minute, unless a test injects less. */
  timeoutMs?: number;
  /** How often a waiter re-reads the owner file, and how often a steal is re-confirmed. */
  pollMs?: number;
  /** The age past which a file that names no pid is a killed writer's, as it always has been. */
  staleMs?: number;
  /** How often the holder refreshes its heartbeat while the body runs. */
  heartbeatMs?: number;
}

interface Held { token: string; depth: number; heartbeat: NodeJS.Timeout }
const held = new Map<string, Held>();

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export async function withWriterLock<T>(lockFile: string, body: () => Promise<T>, opts: WriterLockOptions = {}): Promise<T> {
  const path = writerPathFor(lockFile);
  const mine = held.get(path);
  if (mine) {
    // Nested entry by the token this process already holds: no second file, no second owner.
    mine.depth++;
    try {
      return await body();
    } finally {
      mine.depth--;
    }
  }
  const timeoutMs = opts.timeoutMs ?? 60_000;
  const pollMs = opts.pollMs ?? 100;
  const staleMs = opts.staleMs ?? 30_000;
  const token = randomUUID();
  const startedAt = new Date().toISOString();
  const writeOwner = (heartbeatAt: string): void => {
    writeFileSync(path, `${JSON.stringify({ pid: process.pid, token, startedAt, heartbeatAt })}\n`, { flag: "wx" });
  };
  const deadline = Date.now() + timeoutMs;
  // The owner a waiter first read, and the file as it then stood. A steal needs both halves of
  // the comparison: the pid dead now, and the file still the one that was seen — same token,
  // untouched since. A replaced file restarts the comparison against its own owner.
  let seen: { token?: string; mtimeMs: number } | undefined;
  for (;;) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeOwner(startedAt);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let mtimeMs: number;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {
        seen = undefined;
        continue; // the holder released it between the attempt and the read: try to take it again
      }
      const info = readWriterInfo(lockFile) ?? {};
      if (info.pid !== undefined && pidAlive(info.pid)) {
        seen = { token: info.token, mtimeMs }; // a live holder is waited on, at any age
      } else if (info.pid !== undefined) {
        // A dead holder: steal only the file that was seen, unchanged since it was seen.
        if (seen && seen.token === info.token && seen.mtimeMs === mtimeMs) {
          rmSync(path, { force: true });
          seen = undefined;
          continue;
        }
        seen = { token: info.token, mtimeMs };
      } else if (Date.now() - mtimeMs > staleMs) {
        rmSync(path, { force: true }); // a file that names no pid, past the window: a killed writer's
        seen = undefined;
        continue;
      } else {
        seen = { token: info.token, mtimeMs };
      }
      if (Date.now() >= deadline) throw new WriterLockError();
      await sleep(pollMs);
    }
  }
  const heartbeat = setInterval(() => {
    // The heartbeat moves only a file that is still ours: a token that no longer matches means
    // the file was taken over, and writing would forge a heartbeat for somebody else's lock.
    if (readWriterInfo(lockFile)?.token !== token) { clearInterval(heartbeat); return; }
    try {
      writeFileSync(path, `${JSON.stringify({ pid: process.pid, token, startedAt, heartbeatAt: new Date().toISOString() })}\n`);
    } catch { /* a file that cannot be refreshed is read by its pid, which is the deciding fact */ }
  }, opts.heartbeatMs ?? 5_000);
  heartbeat.unref();
  held.set(path, { token, depth: 1, heartbeat });
  try {
    return await body();
  } finally {
    const entry = held.get(path);
    if (entry) {
      entry.depth--;
      if (entry.depth <= 0) {
        held.delete(path);
        clearInterval(entry.heartbeat);
        // Release only the file that is still ours; a file carrying another token is its owner's.
        if (readWriterInfo(lockFile)?.token === token) rmSync(path, { force: true });
      }
    }
  }
}
