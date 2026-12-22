import { closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, openSync, readSync, renameSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Scope } from "./adapter.js";
import { isInstant, readLock, withWriterLock } from "./lock.js";
import { assertNoLink, privateDir } from "./store.js";
import { lockPath, readTrustedState, stateRoot, UntrustedPendingError, type Surface, type SurfaceName } from "./state.js";

/**
 * The journal (A3.3, D10): one line per committed write, beside state.json and lock.json.
 * Every append runs under the scope writer lock. appendEvent is the synchronous held-lock path;
 * appendEventLocked is the only path that acquires the lock itself. Readers are split: the
 * *Unlocked functions do no locking, while snapshotJournal locks an existing root before reading.
 * A fresh HOME is never mutated by a read or a refusal.
 */
export class JournalError extends Error {}

export type JournalVerb = "grant" | "install" | "recovered" | "refusal" | "remove" | "repair" | "prune" | "revoke" | "update";

const VERBS: readonly JournalVerb[] = ["grant", "install", "recovered", "refusal", "remove", "repair", "prune", "revoke", "update"];

export interface JournalEvent {
  v: 1;
  at: string;
  verb: JournalVerb;
  name: string;
  scope: Scope;
  by: SurfaceName;
  result: "ok" | "refused";
  digest?: string;
  source?: string;
  ref?: string;
  targets: string[];
  /** D7 transaction id; optional on older lines. */
  tx?: string;
}

export interface JournalWrite {
  verb: JournalVerb;
  name: string;
  targets?: readonly string[];
  digest?: string;
  source?: string;
  ref?: string;
  at?: string;
  tx?: string;
}

export const MAX_EVENT_BYTES = 32 * 1024;
export const MAX_NAME_LENGTH = 128;
export const MAX_TARGET_COUNT = 32;
export const MAX_TEXT_BYTES = 2048;
export const MAX_SEGMENT_BYTES = 4 * 1024 * 1024;
export const JOURNAL_PAGE_LIMIT = 100;
const MAX_GENERATIONS = 7;
const READ_CHUNK = 64 * 1024;
const MANUAL_ARCHIVE = "the segment is larger than 4 MiB; a manual archive is required: move the journal file aside before continuing";

export function journalPath(surface: Surface, scope: Scope): string {
  return join(stateRoot(surface, scope), "journal.jsonl");
}

const SOURCE = /^[a-z][a-z0-9-]{0,15}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TARGET = /^[a-z][a-z0-9-]{0,31}$/;
const TX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function generationPath(path: string, generation: number): string {
  return path.slice(0, -".jsonl".length) + "." + generation + ".jsonl";
}

/** Oldest first: the seven rotated generations, then the file being appended to. */
export function journalFiles(surface: Surface, scope: Scope): string[] {
  const path = journalPath(surface, scope);
  const files: string[] = [];
  for (let generation = MAX_GENERATIONS; generation >= 1; generation--) files.push(generationPath(path, generation));
  files.push(path);
  return files;
}

function boundText(value: unknown, field: string): string | undefined {
  if (typeof value !== "string") return field + " must be a string";
  if (value.includes("\0")) return field + " must not contain NUL";
  if (Buffer.byteLength(value, "utf8") > MAX_TEXT_BYTES) return field + " is longer than " + MAX_TEXT_BYTES + " bytes";
  return undefined;
}

function fault(raw: unknown, scope: Scope): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "a segment must be a JSON object";
  const event = raw as Record<string, unknown>;
  if (event.v !== 1) return "v must be 1";
  if (!isInstant(event.at)) return "at must be an ISO 8601 instant";
  if (typeof event.verb !== "string" || !(VERBS as readonly string[]).includes(event.verb)) return "verb must be one of the journal's nine verbs";
  if (typeof event.name !== "string" || (event.name !== "" && !NAME.test(event.name))) return "the name is not an artifact name";
  if (event.scope !== "user" && event.scope !== "project") return "scope must be user or project";
  if (event.by !== "cli" && event.by !== "mcp") return "by must be cli or mcp";
  if (event.result !== (event.verb === "refusal" ? "refused" : "ok")) return "result must be ok, and refused only with a refusal";
  if (event.digest !== undefined && (typeof event.digest !== "string" || !DIGEST.test(event.digest))) return "the digest is not 64 lowercase hex characters";
  if (event.source !== undefined) {
    if (typeof event.source !== "string" || !SOURCE.test(event.source)) return "source must be a lowercase token";
  }
  if (event.ref !== undefined && (typeof event.ref !== "string" || event.ref.includes("\0"))) return "ref must be a string without NUL";
  const targets = event.targets;
  if (!Array.isArray(targets)) return "targets must be an array of harness ids";
  if (targets.some((id) => typeof id !== "string" || !TARGET.test(id))) return "targets must be an array of harness ids";
  if (event.tx !== undefined && (typeof event.tx !== "string" || !TX.test(event.tx))) return "tx must be a transaction UUID";
  return undefined;
}

function eventOf(raw: Record<string, unknown>): JournalEvent {
  return {
    v: 1,
    at: raw.at as string,
    verb: raw.verb as JournalVerb,
    name: raw.name as string,
    scope: raw.scope as Scope,
    by: raw.by as SurfaceName,
    result: raw.result as "ok" | "refused",
    ...(raw.digest === undefined ? {} : { digest: raw.digest as string }),
    ...(raw.source === undefined ? {} : { source: raw.source as string }),
    ...(raw.ref === undefined ? {} : { ref: raw.ref as string }),
    targets: [...(raw.targets as string[])],
    ...(raw.tx === undefined ? {} : { tx: raw.tx as string }),
  };
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
const errnoReason = (error: unknown): string => (error as NodeJS.ErrnoException).code ?? (error as Error).message;

function fsyncDir(dir: string): void {
  let fd: number;
  try { fd = openSync(dir, "r"); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EINVAL") return;
    throw error;
  }
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

interface Prepared {
  path: string;
  root: string;
  event: JournalEvent;
  line: string;
  bytes: number;
}

function prepareEvent(surface: Surface, scope: Scope, write: JournalWrite): Prepared {
  const path = journalPath(surface, scope);
  const at = write.at ?? new Date().toISOString();
  if (write.targets !== undefined && !Array.isArray(write.targets)) {
    throw new JournalError("could not write the journal at " + path + ": targets must be an array of harness ids");
  }
  let source: string | undefined;
  if (write.source !== undefined) {
    const why = boundText(write.source, "source");
    if (why !== undefined) throw new JournalError("could not write the journal at " + path + ": " + why);
    if (SOURCE.test(write.source)) source = write.source;
  }
  if (write.ref !== undefined) {
    const why = boundText(write.ref, "ref");
    if (why !== undefined) throw new JournalError("could not write the journal at " + path + ": " + why);
  }
  const event: JournalEvent = {
    v: 1, at, verb: write.verb, name: write.name, scope,
    by: surface.by ?? "cli",
    result: write.verb === "refusal" ? "refused" : "ok",
    ...(write.digest === undefined ? {} : { digest: write.digest }),
    ...(source === undefined ? {} : { source }),
    ...(write.ref === undefined ? {} : { ref: write.ref }),
    targets: [...(write.targets ?? [])],
    ...(write.tx === undefined ? {} : { tx: write.tx }),
  };
  const why = fault(event, scope);
  if (why !== undefined) throw new JournalError("could not write the journal at " + path + ": " + why);
  if (event.name.length > MAX_NAME_LENGTH) throw new JournalError("could not write the journal at " + path + ": the name is longer than 128 characters");
  if (event.targets.length > MAX_TARGET_COUNT) throw new JournalError("could not write the journal at " + path + ": targets must hold at most 32 harness ids");
  const line = JSON.stringify(event) + "\n";
  const bytes = Buffer.byteLength(line, "utf8");
  if (bytes > MAX_EVENT_BYTES) throw new JournalError("could not write the journal at " + path + ": the event line is longer than 32 KiB");
  return { path, root: stateRoot(surface, scope), event, line, bytes };
}

/** One segment of a generation, as byte offsets: [start, end), without its LF. */
interface Segment { start: number; end: number; terminated: boolean }

/** Chunked backward newline scan: yields byte offsets only, so an oversized line is never allocated. */
function* segmentBounds(fd: number, size: number): Generator<Segment> {
  if (size <= 0) return;
  const chunk = Buffer.allocUnsafe(READ_CHUNK);
  let lineEnd = size;
  let lastSegment = true;
  let endedWithLf = false;
  let trimmed = false;
  for (let chunkEnd = size; chunkEnd > 0;) {
    const chunkStart = Math.max(0, chunkEnd - chunk.length);
    const length = chunkEnd - chunkStart;
    let offset = 0;
    while (offset < length) {
      const n = readSync(fd, chunk, offset, length - offset, chunkStart + offset);
      if (n <= 0) throw new Error("the journal ended while it was being read");
      offset += n;
    }
    for (let i = length - 1; i >= 0; i--) {
      if (chunk[i] !== 0x0a) continue;
      const newline = chunkStart + i;
      if (!trimmed && newline === size - 1) {
        trimmed = true;
        endedWithLf = true;
        lineEnd = newline;
        continue;
      }
      yield { start: newline + 1, end: lineEnd, terminated: lastSegment ? endedWithLf : true };
      lastSegment = false;
      lineEnd = newline;
    }
    chunkEnd = chunkStart;
  }
  yield { start: 0, end: lineEnd, terminated: lastSegment ? endedWithLf : true };
}

function readRange(fd: number, start: number, length: number): Buffer {
  const buffer = Buffer.allocUnsafe(length);
  let offset = 0;
  while (offset < length) {
    const n = readSync(fd, buffer, offset, length - offset, start + offset);
    if (n <= 0) throw new Error("the journal ended while it was being read");
    offset += n;
  }
  return buffer;
}

function lineNumberAt(fd: number, byteOffset: number): number {
  if (byteOffset <= 0) return 1;
  const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK, byteOffset));
  let position = 0;
  let line = 1;
  while (position < byteOffset) {
    const length = Math.min(buffer.length, byteOffset - position);
    const n = readSync(fd, buffer, 0, length, position);
    if (n <= 0) break;
    for (let i = 0; i < n; i++) if (buffer[i] === 0x0a) line++;
    position += n;
  }
  return line;
}

interface ScanResult { truncated: number }

/**
 * Scan one generation backward, handing valid events to visit newest first. Errors name the file,
 * line and reason, never the line's bytes. Only an unterminated invalid tail of the current file
 * is licensed as a torn tail; an oversized segment is always a manual-archive error and is untouched.
 */
function scanFile(file: string, scope: Scope, isCurrent: boolean, visit: (event: JournalEvent) => void): ScanResult {
  let fd: number;
  try {
    assertNoLink(file);
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { truncated: 0 };
    if (error instanceof JournalError) throw error;
    throw new JournalError("cannot read the journal at " + file + ": " + errnoReason(error));
  }
  try {
    const stats = fstatSync(fd);
    if (stats.isDirectory()) throw new JournalError("cannot read the journal at " + file + ": EISDIR");
    if (!stats.isFile()) throw new JournalError("cannot read the journal at " + file + ": not a regular file");
    let truncated = 0;
    let first = true;
    let failure: { offset: number; why: string } | undefined;
    for (const segment of segmentBounds(fd, stats.size)) {
      const length = segment.end - segment.start;
      let why: string | undefined;
      let event: JournalEvent | undefined;
      if (length > MAX_SEGMENT_BYTES) {
        why = MANUAL_ARCHIVE;
      } else {
        try {
          const raw: unknown = JSON.parse(length === 0 ? "" : readRange(fd, segment.start, length).toString("utf8"));
          why = fault(raw, scope);
          if (why === undefined) event = eventOf(raw as Record<string, unknown>);
        } catch {
          why = "it is not valid JSON";
        }
      }
      if (event) {
        visit(event);
        first = false;
        continue;
      }
      if (isCurrent && first && !segment.terminated && why !== MANUAL_ARCHIVE) {
        truncated++;
        first = false;
        continue;
      }
      if (failure === undefined || segment.start < failure.offset) failure = { offset: segment.start, why: why as string };
      first = false;
    }
    if (failure) throw new JournalError("cannot read the journal at " + file + ":" + lineNumberAt(fd, failure.offset) + ": " + failure.why);
    return { truncated };
  } finally {
    closeSync(fd);
  }
}

export interface JournalRead { events: JournalEvent[]; truncated: number }

/** Unlocked reader: the caller already holds the scope writer lock (or is a pure diagnostic). */
export function readJournalUnlocked(surface: Surface, scope: Scope): JournalRead {
  const files = journalFiles(surface, scope);
  const events: JournalEvent[] = [];
  let truncated = 0;
  files.forEach((file, index) => {
    const backward: JournalEvent[] = [];
    const result = scanFile(file, scope, index === files.length - 1, (event) => backward.push(event));
    truncated += result.truncated;
    for (let i = backward.length - 1; i >= 0; i--) events.push(backward[i] as JournalEvent);
  });
  return { events, truncated };
}

/** Public unlocked read kept synchronous for callers; it never acquires a lock. */
export function readJournal(surface: Surface, scope: Scope): JournalRead {
  return readJournalUnlocked(surface, scope);
}

export function journalTxIds(surface: Surface, scope: Scope): Set<string> {
  return new Set(readJournalUnlocked(surface, scope).events.flatMap((event) => (event.tx === undefined ? [] : [event.tx])));
}

export function assertJournalReadableUnlocked(surface: Surface, scope: Scope): void {
  readJournalUnlocked(surface, scope);
}

export function assertJournalReadable(surface: Surface, scope: Scope): void {
  assertJournalReadableUnlocked(surface, scope);
}

interface TailScan {
  exists: boolean;
  dev?: number;
  ino?: number;
  size: number;
  lastAt?: string;
  keep?: number;
  closeWithLf?: boolean;
}

function scanTail(path: string, scope: Scope): TailScan {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false, size: 0 };
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error(stats.isDirectory() ? "EISDIR" : "not a regular file");
    const info: TailScan = { exists: true, dev: stats.dev, ino: stats.ino, size: stats.size };
    if (stats.size === 0) return info;
    let index = 0;
    for (const segment of segmentBounds(fd, stats.size)) {
      const length = segment.end - segment.start;
      if (length > MAX_SEGMENT_BYTES && index === 0) {
        throw new JournalError("could not write the journal at " + path + ": " + MANUAL_ARCHIVE);
      }
      let validAt: string | undefined;
      if (length > 0 && length <= MAX_SEGMENT_BYTES) {
        try {
          const raw: unknown = JSON.parse(readRange(fd, segment.start, length).toString("utf8"));
          if (fault(raw, scope) === undefined) validAt = (raw as { at: string }).at;
        } catch {
          // Invalid tail lines are handled by openJournal; tail() only needs repair shape and the last instant.
        }
      }
      if (index === 0) {
        if (validAt !== undefined) {
          info.lastAt = validAt;
          if (!segment.terminated) info.closeWithLf = true;
          return info;
        }
        if (!segment.terminated) info.keep = segment.start;
      } else {
        if (validAt !== undefined && info.lastAt === undefined) info.lastAt = validAt;
        return info;
      }
      index++;
    }
    return info;
  } finally {
    closeSync(fd);
  }
}

function repairTail(path: string, scanned: TailScan): void {
  const check = (): void => {
    const stats = lstatSync(path);
    if (!stats.isFile()) throw new Error("the journal is no longer a regular file");
    if (stats.dev !== scanned.dev || stats.ino !== scanned.ino || stats.size !== scanned.size) {
      throw new Error("the journal changed while it was being repaired");
    }
  };
  check();
  const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw new Error("the journal is not a regular file");
    if (stats.dev !== scanned.dev || stats.ino !== scanned.ino || stats.size !== scanned.size) {
      throw new Error("the journal changed while it was being repaired");
    }
    check();
    const after = fstatSync(fd);
    if (after.dev !== stats.dev || after.ino !== stats.ino || after.size !== stats.size) {
      throw new Error("the journal changed while it was being repaired");
    }
    if (scanned.keep !== undefined) ftruncateSync(fd, scanned.keep);
    else if (scanned.closeWithLf) writeSync(fd, "\n");
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncDir(dirname(path));
}

function rotate(path: string, root: string): void {
  // A killed shift leaves one gap below the shifted block. Resuming from the gap moves each
  // remaining older file once; restarting at .7 would shift already-moved files over their neighbours.
  let top = 0;
  for (let generation = 1; generation <= MAX_GENERATIONS; generation++) {
    if (existsSync(generationPath(path, generation))) top = generation;
  }
  let gap = 0;
  for (let generation = top - 1; generation >= 1; generation--) {
    if (!existsSync(generationPath(path, generation))) {
      gap = generation;
      break;
    }
  }
  const start = gap > 0 ? gap : top < MAX_GENERATIONS ? top + 1 : MAX_GENERATIONS;
  for (let generation = start; generation >= 2; generation--) {
    const older = generationPath(path, generation - 1);
    if (existsSync(older)) renameSync(older, generationPath(path, generation));
  }
  if (existsSync(path)) renameSync(path, generationPath(path, 1));
  fsyncDir(root);
}

function appendPrepared(surface: Surface, scope: Scope, prepared: Prepared): JournalEvent | null {
  const { path, root, event, line, bytes } = prepared;
  if (event.verb === "refusal" && !existsSync(root)) return null;
  try {
    assertNoLink(path);
    const freshRoot = !existsSync(root);
    privateDir(root);
    if (freshRoot) fsyncDir(dirname(root));
    const end = scanTail(path, scope);
    if (end.exists && (end.keep !== undefined || end.closeWithLf)) repairTail(path, end);
    const baseSize = end.exists ? (end.keep !== undefined ? end.keep : end.size + (end.closeWithLf ? 1 : 0)) : 0;
    const dayChanged = event.verb !== "recovered" && end.lastAt !== undefined && day(Date.parse(end.lastAt)) !== day(Date.parse(event.at));
    if (dayChanged || (end.exists && baseSize + bytes > MAX_SEGMENT_BYTES)) rotate(path, root);
    const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, line); fchmodSync(fd, 0o600); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDir(dirname(path));
  } catch (error) {
    if (error instanceof JournalError) throw error;
    throw new JournalError("could not write the journal at " + path + ": " + errnoReason(error));
  }
  return event;
}

/** Synchronous held-lock append: the caller owns the scope writer lock and must not acquire it again. */
export function appendEvent(surface: Surface, scope: Scope, write: JournalWrite): JournalEvent | null {
  return appendPrepared(surface, scope, prepareEvent(surface, scope, write));
}

/** The only locking append path, for callers that hold no lock. Never call under the same scope lock. */
export async function appendEventLocked(surface: Surface, scope: Scope, write: JournalWrite): Promise<JournalEvent | null> {
  const prepared = prepareEvent(surface, scope, write);
  if (prepared.event.verb === "refusal" && !existsSync(prepared.root)) return null;
  return withWriterLock(lockPath(surface, scope), async () => {
    openJournalUnlocked(surface, scope);
    return appendPrepared(surface, scope, prepared);
  }, { scope });
}

/** Unlocked settle: the caller holds the scope writer lock and the state is authenticated. */
export function settleJournalUnlocked(surface: Surface, scope: Scope): number {
  const trusted = readTrustedState(surface, scope);
  if (!trusted.exists) return 0;
  const state = trusted.state;
  const files = journalFiles(surface, scope);
  const named = new Set<string>();
  const transactions = new Set<string>();
  for (let index = 0; index < files.length; index++) {
    const file = files[index] as string;
    try {
      scanFile(file, scope, index === files.length - 1, (event) => {
        if (event.digest !== undefined) named.add(event.digest);
        if (event.tx !== undefined) transactions.add(event.tx);
      });
    } catch (error) {
      // An absent journal is not damage: a commit whose very first append never landed is still a gap.
      if (error instanceof JournalError && error.message === "cannot read the journal at " + file + ": ENOENT") continue;
      throw error;
    }
  }
  let settled = 0;
  const pending = state.pending;
  if (pending && pending.committedAt !== undefined && pending.journalEvent) {
    const recorded = pending.journalEvent.event;
    if ((recorded.scope !== "user" && recorded.scope !== "project") || (recorded.scope !== scope && !trusted.identity.shared)) {
      throw new UntrustedPendingError("the pending transaction's journal event belongs to another scope; inspect installagents doctor and remove the pending metadata manually");
    }
    const digest = typeof recorded.digest === "string" ? recorded.digest : undefined;
    if (!transactions.has(pending.id)) {
      if (digest !== undefined) named.add(digest);
      appendEvent({ ...surface, by: recorded.by as SurfaceName }, recorded.scope as Scope, {
        verb: recorded.verb as JournalVerb,
        name: recorded.name as string,
        targets: recorded.targets as string[],
        ...(digest === undefined ? {} : { digest }),
        ...(typeof recorded.source === "string" ? { source: recorded.source } : {}),
        ...(typeof recorded.ref === "string" ? { ref: recorded.ref } : {}),
        at: recorded.at as string,
        tx: pending.id,
      });
      settled++;
    } else if (digest !== undefined) {
      named.add(digest);
    }
  }
  const lock = readLock(lockPath(surface, scope));
  for (const record of state.records) {
    if (record.state !== "committed" || named.has(record.digest)) continue;
    named.add(record.digest);
    const entry = lock?.entries.find((candidate) => candidate.digest === record.digest);
    appendEvent(surface, scope, {
      verb: "recovered",
      name: entry?.name ?? basename(record.target),
      digest: record.digest,
      targets: entry?.targets ?? [],
      source: entry?.source,
      at: record.at,
    });
    settled++;
  }
  return settled;
}

export function settleJournal(surface: Surface, scope: Scope): number {
  return settleJournalUnlocked(surface, scope);
}

export function openJournalUnlocked(surface: Surface, scope: Scope): void {
  assertJournalReadableUnlocked(surface, scope);
  settleJournalUnlocked(surface, scope);
}

/** Held-lock open: validate the trail, then close any commit-before-append gap. */
export function openJournal(surface: Surface, scope: Scope): void {
  openJournalUnlocked(surface, scope);
}

export interface JournalSnapshot {
  events: JournalEvent[];
  total: number;
  hasMore: boolean;
  truncated: number;
}

export interface JournalPage {
  events: JournalEvent[];
  total: number;
  hasMore: boolean;
}

/** Combine scope snapshots (one per physical root) into one newest-first page with true totals. */
export function mergeJournalSnapshots(snapshots: readonly JournalSnapshot[], limit: number = JOURNAL_PAGE_LIMIT): JournalSnapshot {
  const cap = normalizeLimit(limit);
  const events = snapshots.flatMap((snapshot) => snapshot.events).sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, cap);
  const total = snapshots.reduce((sum, snapshot) => sum + snapshot.total, 0);
  const truncated = snapshots.reduce((sum, snapshot) => sum + snapshot.truncated, 0);
  return { events, total, hasMore: total > events.length, truncated };
}

function normalizeLimit(limit: number | undefined): number {
  if (limit === undefined) return JOURNAL_PAGE_LIMIT;
  if (limit === Infinity) return Infinity;
  if (!Number.isFinite(limit) || limit < 1) return JOURNAL_PAGE_LIMIT;
  return Math.floor(limit);
}

/** Newest-first page over already-read events; input order is preserved for equal instants. */
export function pageJournal(events: readonly JournalEvent[], limit: number = JOURNAL_PAGE_LIMIT): JournalPage {
  const cap = normalizeLimit(limit);
  const sorted = [...events].sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  const page = sorted.slice(0, cap);
  return { events: page, total: sorted.length, hasMore: sorted.length > page.length };
}

/**
 * Public locked snapshot. A fresh HOME (no root, no journal) returns an empty snapshot without
 * creating a root, lock, key or temp file. An existing mutable root is locked, settled and read.
 */
export async function snapshotJournal(surface: Surface, scope: Scope, options: { limit?: number } = {}): Promise<JournalSnapshot> {
  const root = stateRoot(surface, scope);
  const file = journalPath(surface, scope);
  const rootEntry = lstatSync(root, { throwIfNoEntry: false });
  const fileEntry = lstatSync(file, { throwIfNoEntry: false });
  if (rootEntry === undefined && fileEntry === undefined) return { events: [], total: 0, hasMore: false, truncated: 0 };
  const cap = normalizeLimit(options.limit);
  return withWriterLock(lockPath(surface, scope), async () => {
    openJournalUnlocked(surface, scope);
    const files = journalFiles(surface, scope);
    const latest: { event: JournalEvent; order: number }[] = [];
    let total = 0;
    let truncated = 0;
    let seen = 0;
    const consider = (event: JournalEvent): void => {
      const order = seen++;
      total++;
      if (latest.length < cap) { latest.push({ event, order }); return; }
      let oldestIndex = 0;
      let oldest = latest[0]!;
      for (let i = 1; i < latest.length; i++) {
        const candidate = latest[i]!;
        if (Date.parse(candidate.event.at) < Date.parse(oldest.event.at) || (Date.parse(candidate.event.at) === Date.parse(oldest.event.at) && candidate.order > oldest.order)) { oldest = candidate; oldestIndex = i; }
      }
      // Traversal is newest-first, so an equal instant arriving later is older in stream order.
      if (Date.parse(event.at) > Date.parse(oldest.event.at)) latest[oldestIndex] = { event, order };
    };
    for (let i = files.length - 1; i >= 0; i--) {
      const fileIndex = i;
      const result = scanFile(files[fileIndex] as string, scope, fileIndex === files.length - 1, consider);
      truncated += result.truncated;
    }
    latest.sort((a, b) => Date.parse(b.event.at) - Date.parse(a.event.at) || a.order - b.order);
    return { events: latest.map((entry) => entry.event), total, hasMore: total > latest.length, truncated };
  }, { scope });
}
