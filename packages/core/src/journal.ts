import { closeSync, existsSync, fsyncSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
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

const day = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * §4: rotation is the first locked append of a new UTC day. The current file's `mtime` day differs from
 * the appending line's, so one `statSync` answers it however long the file is — the previous generation
 * is replaced, and there is no byte ceiling and no flag.
 */
function rotate(path: string, at: string): void {
  const previous = statSync(path, { throwIfNoEntry: false });
  if (!previous) return;
  if (day(previous.mtimeMs) === day(Date.parse(at))) return;
  renameSync(path, `${path.slice(0, -".jsonl".length)}.1.jsonl`);
}

/**
 * Append one event and return it. `O_APPEND` + `fsync`, never `writeAtomic`: a rename would replace the
 * whole history, so the intent — "a crash never leaves a half-written document" — is the reader's torn
 * tail, not a new destination (§3.4).
 */
export function appendEvent(surface: Surface, scope: Scope, write: JournalWrite): JournalEvent {
  const path = journalPath(surface, scope);
  const at = write.at ?? new Date().toISOString();
  if (!isInstant(at)) throw new JournalError(`could not write the journal at ${path}: ${JSON.stringify(at)} is not an ISO 8601 instant`);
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
  if (event.verb === "refusal" && !existsSync(root)) return event;
  try {
    assertNoLink(path);   // the guard `state.json` gets: a link at this name is a second door
    privateDir(root);
    // A refusal appends without the writer lock, so it never rotates; the next locked verb does.
    if (event.verb !== "refusal") rotate(path, at);
    const fd = openSync(path, "a", 0o600);   // O_APPEND: every writer lands at the end
    try { writeSync(fd, line); fsyncSync(fd); } finally { closeSync(fd); }
    privateFile(path);
  } catch (error) {
    // §3.2: the verb exits 5 with this one sentence, and the state is already committed. The path and
    // the reason, never the line's content.
    const why = (error as NodeJS.ErrnoException).code ?? (error as Error).message;
    throw new JournalError(`could not write the journal at ${path}: ${why}`);
  }
  return event;
}
