import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readFileSync, readSync, renameSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { Scope } from "./adapter.js";
import { isInstant, readLock } from "./lock.js";
import { assertNoLink, privateDir, privateFile, type Store } from "./store.js";
import { lockPath, readState, statePath, stateRoot, type StateRecord, type Surface, type SurfaceName } from "./state.js";

/**
 * The journal (A3.3): one line per committed write, beside `state.json` and `lock.json`, and the reader
 * that hands the trail back, refuses a damaged one, and closes the one gap a kill can leave. The append
 * is durable against process death; `fsyncSync` on darwin is not `F_FULLFSYNC`, so no power-loss claim
 * is made (D-112).
 *
 * The file is not state. `state.json` is what the hub believes; the journal is the trail of how it got
 * there, so deleting it loses history and never ownership. One object per line, oldest first, so file
 * order is commit order — the append is the verb's last durable act, inside the writer lock that covers
 * its commits and outside the undo `try` (`docs/agents/plans/2026-12-09-03-journal-contract.md` §3).
 *
 * No field accepts free text (§1, §5): a bare name, a known target id, a hub-side digest, the declared
 * source. A lock's `source` is a free string, so a value outside the pattern is dropped rather than
 * copied — a line must never become a place a path or an argv can land.
 */
export class JournalError extends Error {}

/**
 * The plan's six, plus two the plan's own §3 row needs: `revoke`, because a line that says `grant` for
 * both directions tells a reader nothing, and `recovered`, a write nobody logged which crash settlement
 * closes (§3.3).
 */
export type JournalVerb = "grant" | "install" | "recovered" | "refusal" | "remove" | "repair" | "prune" | "revoke";

/** §1's eight, as the reader checks them: a segment naming anything else is not an event. */
const VERBS: readonly JournalVerb[] = ["grant", "install", "recovered", "refusal", "remove", "repair", "prune", "revoke"];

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
  targets: string[];
}

/** What a committed verb knows; `v`, `scope`, `by`, `result` and `at` are the file's own. */
export interface JournalWrite {
  verb: JournalVerb;
  /** The artifact's name, or `""` when the verb's subject is not an artifact (a grant, a revoke). */
  name: string;
  targets?: readonly string[];
  digest?: string;
  source?: string;
  at?: string;
}

export function journalPath(surface: Surface, scope: Scope): string {
  return join(stateRoot(surface, scope), "journal.jsonl");
}

/** §1's declared-source vocabulary: `local`, `npm`, `git` or a registry token. */
const SOURCE = /^[a-z][a-z0-9-]{0,15}$/;
/** The `at` a segment names, when it names a usable one. */
function atOf(raw: string): string | undefined {
  try {
    const at = (JSON.parse(raw) as { at?: unknown }).at;
    return typeof at === "string" && isInstant(at) ? at : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a segment is one `readJournal` would accept — the only definition, used by both sides. */
function parses(raw: string, scope: Scope): boolean {
  try { return fault(JSON.parse(raw) as unknown, scope) === undefined; } catch { return false; }
}

/** `assertArtifactName`'s rule, restated here so writing a line does not import the lock's error type. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TARGET = /^[a-z][a-z0-9-]{0,31}$/;

/** §4's one rotated generation, beside the current file. */
function rotatedPath(path: string): string {
  return `${path.slice(0, -".jsonl".length)}.1.jsonl`;
}

/**
 * The generation pair, oldest first: the rotated file, then the one being appended to. Exported
 * because a surface that copies the trail verbatim must copy the same two files the reader walks,
 * and the `.1.jsonl` name is a rule this module owns (§5.1).
 */
export function journalFiles(surface: Surface, scope: Scope): string[] {
  const path = journalPath(surface, scope);
  return [rotatedPath(path), path];
}

/**
 * §1's field rules, one list: the writer refuses to write an event that fails one and the reader refuses
 * to read a segment that does, so the two cannot drift apart. `undefined` means the fields are one event;
 * otherwise the reason, which names the field and the rule and never the value — §4 promises a reader the
 * path and the reason, never the line's content, and a line is the one place a path or an argv could have
 * come from.
 *
 * `scope` is the root the line sits in, so a line copied from the other root is not an event here.
 */
function fault(raw: unknown, scope: Scope): string | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "a segment must be a JSON object";
  const event = raw as Record<string, unknown>;
  if (event.v !== 1) return "v must be 1";
  if (!isInstant(event.at)) return "at must be an ISO 8601 instant";
  if (typeof event.verb !== "string" || !(VERBS as readonly string[]).includes(event.verb)) return "verb must be one of the journal's eight verbs";
  if (typeof event.name !== "string" || (event.name !== "" && !NAME.test(event.name))) return "the name is not an artifact name";
  // Not `=== scope`: one directory can be both roots (`projectRoot` set to `home`), and then one file
  // legitimately carries both scopes — the path, not the line, decides what a read covers.
  if (event.scope !== "user" && event.scope !== "project") return "scope must be user or project";
  if (event.by !== "cli" && event.by !== "mcp") return "by must be cli or mcp";
  // §1: `refused` only with a refusal, `ok` with everything else — the pair the writer derives and a
  // segment may not disagree with.
  if (event.result !== (event.verb === "refusal" ? "refused" : "ok")) return "result must be ok, and refused only with a refusal";
  if (event.digest !== undefined && (typeof event.digest !== "string" || !DIGEST.test(event.digest))) return "the digest is not 64 lowercase hex characters";
  if (event.source !== undefined && (typeof event.source !== "string" || !SOURCE.test(event.source))) return "source must be a lowercase token";
  const targets = event.targets;
  if (!Array.isArray(targets) || targets.some((id) => typeof id !== "string" || !TARGET.test(id))) return "targets must be an array of harness ids";
  return undefined;
}

/** The event a permitted segment is: §1's fields only, so nothing else a line held travels with it. */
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
    targets: [...(raw.targets as string[])],
  };
}

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A line is ~200 bytes; 4 KiB is twenty of them, so one read answers "what ends this file". */
const TAIL = 4096;

interface Tail {
  /** Size `tail()` stat'ed: the truncate re-stats against it, so a size that moved skips the cut (D-111). */
  size?: number;
  /** `at` of the newest line, when the tail holds one — a torn fragment counts when it parses. */
  lastAt?: string;
  /** Byte length to keep: set when the file ends in a fragment a crash left. */
  keep?: number;
  /** The file ends in a whole line the crash never closed: the append owes it a newline first. */
  closeWithLf?: boolean;
  /** The tail is wider than the read window and holds no newline, so no safe cut exists. */
  oversize?: boolean;
}

/**
 * Read what the file ends with, before appending to it.
 *
 * The append is the only writer that cannot use `writeAtomic`, so it is the only one that can meet a
 * torn tail — and `O_APPEND` would weld the next line onto the fragment, turning a droppable last
 * segment into damage in the middle of the file, which §4 refuses from then on. So the fragment is cut
 * back to the last newline here, and the same read answers rotation: the file's own last line, not its
 * `mtime`, which a restored or copied hub carries from the day it was made.
 */
function tail(path: string, scope: Scope): Tail {
  let fd: number;
  try { fd = openSync(path, "r"); } catch { return {}; }   // absent: nothing to keep and nothing to rotate
  try {
    const size = fstatSync(fd).size;
    if (size === 0) return {};
    const from = Math.max(0, size - TAIL);
    const buffer = Buffer.alloc(size - from);
    readSync(fd, buffer, 0, buffer.length, from);
    const text = buffer.toString("utf8");
    const cut = text.lastIndexOf("\n");
    if (cut < 0) {
      // The window holds no newline, so either the file is one unclosed line or a line runs past the
      // window. The first is the crash's own case and parses like any other; a line longer than 4 KiB is
      // a defect, and truncating it would destroy history instead of finishing it.
      if (from > 0) return { oversize: true };   // a segment wider than the window: cut blind or refuse
      const at = atOf(text);
      return parses(text, scope) ? { closeWithLf: true, lastAt: at } : { keep: 0 };
    }
    const keep = from + Buffer.byteLength(text.slice(0, cut + 1), "utf8");
    const closed = text.slice(text.lastIndexOf("\n", cut - 1) + 1, cut);
    // What follows the last newline is a line the crash did not close. If it parses it is a line the
    // reader keeps, and cutting it would lose an event the trail already shows; the append only owes it
    // the newline. If it does not parse it is the crash's fragment, and it is cut.
    const fragment = text.slice(cut + 1);
    const whole = fragment !== "" && parses(fragment, scope);
    const lastAt = atOf(whole ? fragment : closed);
    return {
      size,
      lastAt,
      keep: keep === size || whole ? undefined : keep,
      closeWithLf: whole,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * `writeAtomic` fsyncs its directory after the rename; a journal's creation and rotation are dirent
 * changes too. The argument is the directory itself (D-112): rotation syncs the state root, the append
 * syncs the state root (`dirname(path)`), and creation syncs the parent once. Only a platform that will
 * not open a directory fd is tolerated (EPERM/ENOTSUP/EINVAL); anything else propagates into the
 * caller's JournalError — a refusing filesystem must not become a silent durability claim. fsyncSync on
 * darwin is not F_FULLFSYNC, so what this buys is process death, not power loss.
 */
function fsyncDir(dir: string): void {
  let fd: number;
  try { fd = openSync(dir, "r"); } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "ENOTSUP" || code === "EINVAL") return;
    throw error;
  }
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

/**
 * Append one event and return it, or `null` when the verb was refused on a machine with no hub and
 * nothing was written. `O_APPEND` + `fsync`, never `writeAtomic`: a rename would replace the whole
 * history, so the intent — "a crash never leaves a half-written document" — is the reader's torn tail,
 * not a new destination (§3.4).
 */
export function appendEvent(surface: Surface, scope: Scope, write: JournalWrite): JournalEvent | null {
  const path = journalPath(surface, scope);
  const at = write.at ?? new Date().toISOString();
  const event: JournalEvent = {
    v: 1, at, verb: write.verb, name: write.name, scope,
    by: surface.by ?? "cli",
    // `refused` only ever names a refusal, so it is derived and not passed: a pair the contract does
    // not have cannot be written.
    result: write.verb === "refusal" ? "refused" : "ok",
    ...(write.digest === undefined ? {} : { digest: write.digest }),
    ...(write.source !== undefined && SOURCE.test(write.source) ? { source: write.source } : {}),
    targets: [...(write.targets ?? [])],
  };
  // §1 says these fields hold a bare name, a hub-side digest and known ids. The check is here, once, at
  // the only door a line comes through, and it is the reader's own: a caller that drifts cannot put a
  // path or an argv on a line, and a line the writer accepts is one the reader will read back.
  const why = fault(event, scope);
  if (why !== undefined) throw new JournalError(`could not write the journal at ${path}: ${why}`);
  const line = `${JSON.stringify(event)}\n`;
  const root = stateRoot(surface, scope);
  // A refusal never *creates* the state root. On a machine with no hub, a preview must leave the home
  // as it found it — the line `prune`'s own test holds (`cli.test.ts`, "creates nothing when there is
  // no store to prune") — and there is no history to refuse into anyway.
  if (event.verb === "refusal" && !existsSync(root)) return null;
  try {
    assertNoLink(path);   // the guard `state.json` gets: a link at this name is a second door
    const freshRoot = !existsSync(root);
    privateDir(root);
    if (freshRoot) fsyncDir(dirname(root));   // D-112: the root's own entry, once, at creation
    const end = tail(path, scope);
    // A refusal appends without the writer lock, so it cannot cut, rotate or repair: it meets a torn
    // tail, keeps its own line out of the file rather than welding it on, and the next locked verb fixes
    // the file. Losing one refusal line is the cheapest of the possible outcomes.
    const locked = event.verb !== "refusal";
    if (end.oversize) throw new JournalError(`could not write the journal at ${path}: the last segment is longer than the read window and cannot be cut`);
    if (!locked && end.keep !== undefined) return null;
    // §4's torn tail, cut where it can still be a tail: a fragment left by a crash is dropped instead of
    // being welded to this line, which would move the damage into the middle of the file for good.
    if (end.keep !== undefined) {
      const cut = openSync(path, "r+");
      // D-111: the read and the cut are two syscalls and another writer is free between them — re-stat
      // and skip when the size moved; the next locked verb cuts what is left. The same guard keeps a
      // rotated-and-recreated shorter file from being zero-extended.
      try { if (end.size === undefined || fstatSync(cut).size === end.size) ftruncateSync(cut, end.keep); } finally { closeSync(cut); }
    }
    // A whole line the crash never closed gets the newline it is owed *in its own file*, before any
    // rename. Writing it after the rotation put a leading blank line in the fresh file, which the reader
    // refuses — the writer producing a file it then cannot read, found by all three reviews of PR #17.
    if (end.closeWithLf) {
      const older = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW);
      try { writeSync(older, "\n"); fsyncSync(older); } finally { closeSync(older); }
    }
    // Rotation keys on the file's last line, never on its `mtime`: a refusal moves the clock without
    // entering the lock, so `mtime` would never turn the generation, and a restored hub carries an old
    // `mtime` that would archive today's file over yesterday's. A refusal therefore does not rotate; the
    // next locked verb sees the same last line and does. `recovered` carries the crashed transaction's
    // own instant, so it re-dates the head of the trail and must not turn the generation either.
    if (locked && event.verb !== "recovered" && end.lastAt !== undefined && day(Date.parse(end.lastAt)) !== day(Date.parse(at))) {
      renameSync(path, rotatedPath(path));
      fsyncDir(root);
    }
    const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDir(dirname(path));
    privateFile(path);
  } catch (error) {
    // §3.2: the verb exits 5 with this one sentence, and the state is already committed. The path and
    // the reason, never the line's content.
    const why = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    throw new JournalError(`could not write the journal at ${path}: ${why}`);
  }
  return event;
}

/**
 * §3.3's whole sentence: a writing verb reads the trail before it touches a destination, and closes any
 * gap a killed transaction left. One call at each lock site, so "the next writing verb" is every verb and
 * not only `install` — the gap a crash leaves is not remembered until an install happens to come along.
 */
export function openJournal(surface: Surface, scope: Scope): void {
  assertJournalReadable(surface, scope);
  settleJournal(surface, scope);
}

/** What a reader gets: §1's events oldest first, and how many segments the current file lost at its end. */
export interface JournalRead { events: JournalEvent[]; truncated: number }

/**
 * One generation's segments, in file order. An absent or empty file has none: §4's fresh hub.
 *
 * A journal that cannot be opened at all — a directory at its name, a mode the process cannot read — is
 * not an empty trail either, and there is no line to name, so the reason is the errno alone.
 */
function readSegments(file: string): { segments: string[]; terminated: boolean } {
  assertNoLink(file);   // §2: the guard `state.json` gets, on every read as on every append
  if (!existsSync(file)) return { segments: [], terminated: true };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    throw new JournalError(`cannot read the journal at ${file}: ${(error as NodeJS.ErrnoException).code ?? (error as Error).message}`);
  }
  if (text === "") return { segments: [], terminated: true };
  const segments = text.split("\n");
  const terminated = text.endsWith("\n");
  if (terminated) segments.pop();   // the terminator, not a segment
  return { segments, terminated };
}

/**
 * §4's read: `journal.1.jsonl` then `journal.jsonl`, oldest first, decoding nothing that a line does not
 * say. An absent file is no events and no error.
 *
 * The last segment of the *current* file that does not parse or fails §1 is the crash the writer had no
 * later append to cut, so it is dropped and counted. Any other one — a middle segment, or the last
 * segment of the rotated file, which no crash can leave — is a `JournalError` naming the file, the line
 * and the reason. A damaged journal is never reported as empty: an empty trail and an unreadable one say
 * different things, and only one of them means "nothing was ever written".
 */
export function readJournal(surface: Surface, scope: Scope): JournalRead {
  const files = journalFiles(surface, scope);
  const events: JournalEvent[] = [];
  let truncated = 0;
  files.forEach((file, generation) => {
    const { segments, terminated } = readSegments(file);
    segments.forEach((segment, index) => {
      let why: string | undefined;
      let event: JournalEvent | undefined;
      try {
        const raw: unknown = JSON.parse(segment);
        why = fault(raw, scope);
        if (why === undefined) event = eventOf(raw as Record<string, unknown>);
      } catch {
        why = "it is not valid JSON";
      }
      if (event) { events.push(event); return; }
      // D-113: the licence is keyed on shape, not position — a segment with no terminating newline is
      // torn; a terminated invalid line is damage like any other, wherever it sits.
      if (generation === files.length - 1 && index === segments.length - 1 && !terminated) { truncated++; return; }   // §4's torn tail
      throw new JournalError(`cannot read the journal at ${file}:${index + 1}: ${why}`);
    });
  });
  return { events, truncated };
}

/**
 * §4: a damaged journal blocks writes too. Every writing verb calls this inside its writer lock and
 * before the first destination, so a verb whose own line could not be counted is refused rather than
 * appended past damage it cannot show is intact. Recovery is a person moving the file aside: the state
 * is unaffected and the next write starts a fresh trail.
 *
 * Only the refusal matters here, so the read's answer is dropped. A refusal needs no guard: it writes no
 * destination, and a damaged trail must not take a person's own sentence away from them.
 */
export function assertJournalReadable(surface: Surface, scope: Scope): void {
  readJournal(surface, scope);
}

/**
 * §3.3's other half: a `committed` record whose line never landed — a kill between the last commit and
 * the append — gets its one `recovered` line here, carrying the transaction's own `at` so it sorts where
 * the write happened, and the digest that makes the next run append nothing.
 *
 * A deleted journal means "history starts today", so nothing is resurrected from the state. The store is
 * not consulted, exactly as in `settleIntents`: the record's own claim is the evidence, and a destination
 * that drifted is `verify`'s business, not a reason to hide a write that stayed committed.
 */
export function settleJournal(surface: Surface, scope: Scope): number {
  if (!existsSync(journalPath(surface, scope))) return 0;
  const events = readJournal(surface, scope).events;
  const named = new Set(events.flatMap((event) => (event.digest === undefined ? [] : [event.digest])));
  const state = readState(statePath(surface, scope));
  if (!state) return 0;
  // The trail's own first instant is the floor. A record older than it cannot be a write this trail
  // failed to record: either it predates the journal (a person deleted it, and §3.3 says history starts
  // today) or the file has rotated past it. Without the floor every install recovered every aged record
  // again, and a past `at` on the head of the trail made the day's file rotate out of existence — the
  // blocker all three reviews of PR #17 found.
  const floor = events[0]?.at;
  // One line per digest, not per record: two destinations of one install are one transaction, and the
  // first line is the one that justifies both.
  const missing = new Map<string, StateRecord>();
  for (const record of state.records) {
    if (record.state !== "committed" || named.has(record.digest) || missing.has(record.digest)) continue;
    if (floor !== undefined && Date.parse(record.at) < Date.parse(floor)) continue;
    missing.set(record.digest, record);
  }
  if (!missing.size) return 0;
  const lock = readLock(lockPath(surface, scope));
  for (const [digest, record] of missing) {
    const entry = lock?.entries.find((e) => e.digest === digest);
    appendEvent(surface, scope, {
      verb: "recovered", name: entry?.name ?? basename(record.target), digest,
      // The lock's targets are the harnesses the write named; a record outlives its entry, so a gap
      // older than the lock names none rather than inventing one.
      targets: entry?.targets ?? [], source: entry?.source, at: record.at,
    });
  }
  return missing.size;
}
