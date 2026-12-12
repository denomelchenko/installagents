import { closeSync, constants, existsSync, fstatSync, fsyncSync, ftruncateSync, openSync, readSync, renameSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Scope } from "./adapter.js";
import { isInstant } from "./lock.js";
import { assertNoLink, privateDir, privateFile } from "./store.js";
import { stateRoot, type Surface, type SurfaceName } from "./state.js";

/**
 * The journal, write side (A3.3): one line per committed write, beside `state.json` and `lock.json`.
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
/** `assertArtifactName`'s rule, restated here so writing a line does not import the lock's error type. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const DIGEST = /^[0-9a-f]{64}$/;
const TARGET = /^[a-z][a-z0-9-]{0,31}$/;

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** A line is ~200 bytes; 4 KiB is twenty of them, so one read answers "what ends this file". */
const TAIL = 4096;

interface Tail {
  /** `at` of the last complete line, when the tail holds one. */
  lastAt?: string;
  /** Byte length to keep: set when the file ends in a fragment a crash left. */
  keep?: number;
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
function tail(path: string): Tail {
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
    // No newline in the window means no complete line in hand: keep the bytes, rotate nothing. A line
    // longer than the window would be a defect, and truncating it would destroy the history instead.
    if (cut < 0) return {};
    const keep = from + Buffer.byteLength(text.slice(0, cut + 1), "utf8");
    const lastLine = text.slice(text.lastIndexOf("\n", cut - 1) + 1, cut);
    let lastAt: string | undefined;
    try { lastAt = (JSON.parse(lastLine) as { at?: string }).at; } catch { lastAt = undefined; }
    return { lastAt: lastAt !== undefined && isInstant(lastAt) ? lastAt : undefined, keep: keep === size ? undefined : keep };
  } finally {
    closeSync(fd);
  }
}

/** `writeAtomic` fsyncs its directory after the rename; a journal's creation and rotation are dirent changes too. */
function fsyncDir(root: string): void {
  try { const fd = openSync(dirname(root), "r"); try { fsyncSync(fd); } finally { closeSync(fd); } } catch { /* a directory a platform will not open is not a failure the verb owns */ }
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
  if (!isInstant(at)) throw new JournalError(`could not write the journal at ${path}: ${JSON.stringify(at)} is not an ISO 8601 instant`);
  // §1 says these fields hold a bare name, a hub-side digest and known ids. The check is here, once, at
  // the only door a line comes through: a caller that drifts cannot put a path or an argv on a line.
  if (write.name !== "" && !NAME.test(write.name)) throw new JournalError(`could not write the journal at ${path}: ${JSON.stringify(write.name)} is not an artifact name`);
  if (write.digest !== undefined && !DIGEST.test(write.digest)) throw new JournalError(`could not write the journal at ${path}: the digest is not 64 lowercase hex characters`);
  if ((write.targets ?? []).some((id) => !TARGET.test(id))) throw new JournalError(`could not write the journal at ${path}: ${JSON.stringify(write.targets)} holds something that is not a harness id`);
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
  const line = `${JSON.stringify(event)}\n`;
  const root = stateRoot(surface, scope);
  // A refusal never *creates* the state root. On a machine with no hub, a preview must leave the home
  // as it found it — the line `prune`'s own test holds (`cli.test.ts`, "creates nothing when there is
  // no store to prune") — and there is no history to refuse into anyway.
  if (event.verb === "refusal" && !existsSync(root)) return null;
  try {
    assertNoLink(path);   // the guard `state.json` gets: a link at this name is a second door
    privateDir(root);
    const end = tail(path);
    // §4's torn tail, cut where it can still be a tail: a fragment left by a crash is dropped instead of
    // being welded to this line, which would move the damage into the middle of the file for good.
    if (end.keep !== undefined) {
      const cut = openSync(path, "r+");
      try { ftruncateSync(cut, end.keep); } finally { closeSync(cut); }
    }
    // Rotation keys on the file's last line, never on its `mtime`: a refusal moves the clock without
    // entering the lock, so `mtime` would never turn the generation, and a restored hub carries an old
    // `mtime` that would archive today's file over yesterday's. A refusal therefore does not rotate; the
    // next locked verb sees the same last line and does.
    if (event.verb !== "refusal" && end.lastAt !== undefined && day(Date.parse(end.lastAt)) !== day(Date.parse(at))) {
      renameSync(path, `${path.slice(0, -".jsonl".length)}.1.jsonl`);
      fsyncDir(root);
    }
    const fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDir(path);
    privateFile(path);
  } catch (error) {
    // §3.2: the verb exits 5 with this one sentence, and the state is already committed. The path and
    // the reason, never the line's content.
    const why = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    throw new JournalError(`could not write the journal at ${path}: ${why}`);
  }
  return event;
}
