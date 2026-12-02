import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Scope } from "./adapter.js";

/**
 * The event journal (1.4): an append-only `journal.jsonl` in each scope's state root, one
 * line per committed operation and one per door refusal. The lock says what is installed
 * now; the journal is the history that got it there — what was allowed, by what authority,
 * and what was refused. Env values are never written: a line names targets and digests,
 * never the contents of a config the write produced.
 *
 * A line is appended under the operation's writer lock, right after the commit and before
 * the lock is released, so a line's absence means the commit did not happen, and a commit
 * missing from the journal is the gap `doctor` reports. An append that fails after the
 * commit is the operation's error (exit 5) and never rolls the write back.
 */
export interface JournalEntry {
  /** ISO instant the operation committed or was refused. */
  at: string;
  verb: string;
  /** The artifact's name; null for an operation that names none, like prune. */
  name: string | null;
  scope: Scope;
  targets: string[];
  /** The tree digest the operation committed, or the one it removed or repaired; null when none. */
  digest: string | null;
  /** The id of the grant record that governed a project write (0.1); null in the user scope. */
  grant: string | null;
  /** What allowed the write; a refusal is always `none`. */
  by: "grant" | "confirmation" | "none";
  result: "committed" | "refused";
  /** The door's reason, on a refusal. */
  reason?: string;
  /** The door's detail, on a refusal that gave one. */
  detail?: string;
}

export class JournalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "JournalError";
  }
}

/** The rotation threshold: at 10 MB the current file is archived and a fresh one begins. */
export const JOURNAL_CEILING = 10 * 1024 * 1024;

export function journalPath(root: string): string {
  return join(root, "journal.jsonl");
}

const ARCHIVE = /^journal\.(\d{4}-\d{2}-\d{2})\.jsonl\.gz$/;

/** The archive names in a state root, oldest first: the date is in the name, so name order is time order. */
export function journalArchives(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root).filter((name) => ARCHIVE.test(name)).sort();
}

/**
 * Append one line, rotating first when the line would carry the file past the ceiling: the
 * current file is gzipped to `journal.<date>.jsonl.gz` beside it — the date is the day the
 * archived file began, read from its first line — and every archive is kept. A journal path
 * that is a link is refused, like every service file (0.3): an append never writes through
 * a symlink.
 */
export function appendJournal(root: string, entry: JournalEntry): void {
  const path = journalPath(root);
  if (existsSync(path) && lstatSync(path).isSymbolicLink()) {
    throw new JournalError(`the journal at ${path} is a link, and a link is never followed`);
  }
  const line = `${JSON.stringify(entry)}\n`;
  mkdirSync(dirname(path), { recursive: true });
  const size = existsSync(path) ? statSync(path).size : 0;
  if (size > 0 && size + Buffer.byteLength(line) > JOURNAL_CEILING) {
    const held = readFileSync(path, "utf8");
    const first = held.split("\n", 1)[0] ?? "";
    let day = entry.at.slice(0, 10);
    try {
      const parsed = JSON.parse(first) as { at?: string };
      if (parsed.at) day = parsed.at.slice(0, 10);
    } catch { /* a torn first line names no day; the new entry's day names the archive */ }
    const archive = join(root, `journal.${day}.jsonl.gz`);
    if (existsSync(archive)) throw new JournalError(`the journal archive ${archive} already exists; the journal was not rotated`);
    writeFileSync(archive, gzipSync(held));
    rmSync(path, { force: true });
  }
  appendFileSync(path, line, "utf8");
}

export interface JournalRead {
  entries: JournalEntry[];
  /** A line that does not parse — the torn tail a kill -9 leaves mid-append. Ignored, and reported. */
  torn: boolean;
}

/**
 * The whole history in chronology: every archive, oldest first, then the current file.
 * A line that does not parse is skipped and flags the read as torn; only a kill in the
 * middle of an append produces one, and it is the last line of the current file.
 */
export function readJournal(root: string): JournalRead {
  const entries: JournalEntry[] = [];
  let torn = false;
  const take = (text: string): void => {
    for (const line of text.split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as JournalEntry);
      } catch {
        torn = true;
      }
    }
  };
  for (const name of journalArchives(root)) {
    take(gunzipSync(readFileSync(join(root, name))).toString("utf8"));
  }
  const path = journalPath(root);
  if (existsSync(path)) take(readFileSync(path, "utf8"));
  return { entries, torn };
}
