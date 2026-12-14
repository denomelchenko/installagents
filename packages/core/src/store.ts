import { createHash } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import type { Metadata } from "./manifest.js";

export type Digest = string;
export type TreeFile = { path: string; mode: "file" | "symlink"; content?: Uint8Array; target?: string };
/** The replayable record of one tree: each file's blob digest, each link's target (finding 9). */
export type TreeRecord = { path: string; mode: "file" | "symlink"; digest?: Digest; target?: string }[];

const sha256 = (b: Uint8Array): Digest => createHash("sha256").update(b).digest("hex");

/**
 * A store file that exists but cannot be trusted. Every other damaged-record path in the tree answers with a
 * named error (`RecordError` in `state.ts`, `LockError` in `lock.ts`, `ManifestError` in `manifest.ts`); a raw
 * `SyntaxError` out of a public verb is the one shape that leaves a person with nothing to act on.
 */
export class StoreError extends Error {}

/**
 * The most any verb will read from a tree before refusing (D-38). One home, because three readers need the
 * same number: an install reads a source, `remove` reads a destination to prove it is the hub's, and the MCP
 * tool reads the entry's ref (D-57).
 */
export const TREE_CEILING = 64 * 1024 * 1024;

/**
 * What an entry that is neither a regular file nor a link is, in the words a refusal uses. A FIFO has
 * size 0 and a read on one waits for a writer that may never come, so this name is the whole answer a
 * person gets (S1.10).
 */
export function specialKind(stats: Stats): string {
  if (stats.isFIFO()) return "fifo";
  if (stats.isSocket()) return "socket";
  if (stats.isCharacterDevice()) return "character device";
  if (stats.isBlockDevice()) return "block device";
  if (stats.isDirectory()) return "directory";
  return "special file";
}

/**
 * Refuse to read a path that is not a regular file. A FIFO read waits for a writer that may never come,
 * so the kind is named before any `readFileSync` runs (D-78). `noun` is what the path claimed to be.
 */
export function assertRegularFile(path: string, noun = "blob"): void {
  const stats = statSync(path);
  if (!stats.isFile()) throw new StoreError(`cannot read ${path}: it is a ${specialKind(stats)}, and only a regular file is a ${noun}`);
}

/**
 * The one tree reader. A link is recorded as a link with its target and never followed, so the bytes
 * a link points at are not what an install copies (finding 4).
 */
export function readTree(dir: string, ceiling = Infinity): TreeFile[] {
  const files: TreeFile[] = [];
  let total = 0;
  const fail = (path: string, error: unknown): never => {
    const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new StoreError(`cannot read ${path} in the tree at ${dir}: ${cause}`);
  };
  const walk = (current: string): void => {
    const here = relative(dir, current) || ".";
    const entries = ((): Dirent[] => {
      try { return readdirSync(current, { withFileTypes: true }); } catch (error) { return fail(here, error); }
    })();
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(current, entry.name);
      const path = relative(dir, p);
      if (entry.isDirectory()) walk(p);
      else if (entry.isSymbolicLink()) {
        try { files.push({ path, mode: "symlink", target: readlinkSync(p) }); } catch (error) { fail(path, error); }
      } else {
        // The size is read before the bytes: a ceiling tested after `readFileSync` has already paid
        // for the file, so a 100 MB blob would peak above the ceiling it is meant to enforce.
        let stats: Stats;
        try { stats = statSync(p); } catch (error) { fail(path, error); return; }
        // A FIFO, a socket and a device are not tree entries, and `readFileSync` on a FIFO waits for a
        // writer that may never come — the size the ceiling reads is 0 (S1.10).
        assertRegularFile(p, "tree entry");
        const size = stats.size;
        if (total + size > ceiling) throw new StoreError(`cannot read the tree at ${dir}: it is larger than ${Math.round(ceiling / (1024 * 1024))} MB, and nothing was read past ${path}`);
        let content: Uint8Array;
        try { content = new Uint8Array(readFileSync(p)); } catch (error) { fail(path, error); return; }
        total += content.length;
        files.push({ path, mode: "file", content });
      }
    }
  };
  walk(dir);
  return files;
}

/**
 * Whether this destination is the hub's to replace, and what a replacement costs (`D-93`, 2026-12-08).
 *
 * It is ours when the bytes are exactly the ones about to be written (nothing dies), or when every
 * file under it is one the caller names — a damaged or older copy of our own install. A directory
 * holding a file we never wrote is somebody else's, whatever the record says; `--force` is the way
 * through, and it prints what it destroys first.
 *
 * Returns the lines a caller prints and whether the write may go ahead. Core never prints.
 */
export function assertOwnedTarget(
  dest: string,
  expected: string,
  force: boolean,
  owned?: ReadonlySet<string>,
): { ok: boolean; lines: string[] } {
  if (!existsSync(dest)) return { ok: true, lines: [] };
  let present: TreeFile[];
  try {
    present = readTree(dest, TREE_CEILING);
  } catch (error) {
    // D-97: an unreadable destination is not an absent one. Mapping every failure to "empty" made the
    // catch below answer "nothing there to take" for a FIFO, a mode-000 subdirectory or a tree over the
    // ceiling — and the caller then deleted a directory nobody could read. The ceiling keeps its own
    // answer (D-57 pinned it): a recorded destination that grew too large is still replaced, because the
    // record already proves it is the hub's and refusing would strand it. Every other read failure is a
    // refusal that names the cause, with `--force` the way through.
    if (!(error instanceof StoreError)) throw error;
    const cause = error.message;
    if (/it is larger than/.test(cause)) {
      return { ok: true, lines: [`replacing ${dest}: it could not be read whole (${cause})`] };
    }
    if (force) return { ok: true, lines: [`replacing ${dest}: it could not be read, and the hub cannot put it back`] };
    return {
      ok: false,
      lines: [`refused: ${dest} cannot be read, so the hub cannot prove it is ours: ${cause}; pass --force to replace it anyway`],
    };
  }
  if (present.length === 0) return { ok: true, lines: [] };
  if (treeDigest(present) === expected) return { ok: true, lines: [] };
  const ours = owned ? present.every((f) => owned.has(f.path)) : false;
  if (!ours && !force) {
    return { ok: false, lines: [`refused: ${dest} holds files the hub never wrote; pass --force to replace it, or move it aside`] };
  }
  // Either way a person sees what dies: their edit of an installed copy reads as ours, and silence is
  // the thing that costs them the work.
  return {
    ok: true,
    lines: [ours
      ? `replacing ${dest}: ${present.length} file(s) that differ from the copy this write makes`
      : `replacing ${dest}: ${present.length} file(s), and the hub cannot put them back`],
  };
}

/**
 * The owner fingerprint (D-79): whether the destination may be replaced without --force when the
 * record is the only proof of ownership, a committed record whose digest still matches the bytes
 * on disk, or bytes that are already the ones about to be written. The disk is read here, never
 * trusted from a caller, so a record naming bytes somebody else wrote grants nothing.
 */
export function canReplaceWithoutForce(
  recordDigest: string | null,
  dest: string,
  newDigest: string,
  force: boolean,
  owned?: ReadonlySet<string>,
): { ok: boolean; lines: string[] } {
  if (!existsSync(dest)) return { ok: true, lines: [] };
  let present: TreeFile[];
  try {
    present = readTree(dest, TREE_CEILING);
  } catch (error) {
    // D-97: an unreadable destination is not an absent one; same handling as assertOwnedTarget.
    if (!(error instanceof StoreError)) throw error;
    const cause = error.message;
    if (/it is larger than/.test(cause)) {
      return { ok: true, lines: [`replacing ${dest}: it could not be read whole (${cause})`] };
    }
    if (force) return { ok: true, lines: [`replacing ${dest}: it could not be read, and the hub cannot put it back`] };
    return {
      ok: false,
      lines: [`refused: ${dest} cannot be read, so the hub cannot prove it is ours: ${cause}; pass --force to replace it anyway`],
    };
  }
  if (present.length === 0) return { ok: true, lines: [] };
  const diskDigest = treeDigest(present);
  if ((recordDigest !== null && recordDigest === diskDigest) || diskDigest === newDigest) return { ok: true, lines: [] };
  const ours = owned ? present.every((f) => owned.has(f.path)) : false;
  if (!ours && !force) {
    return { ok: false, lines: [`refused: ${dest} holds files the hub never wrote; pass --force to replace it, or move it aside`] };
  }
  return {
    ok: true,
    lines: [ours
      ? `replacing ${dest}: ${present.length} file(s) that differ from the copy this write makes`
      : `replacing ${dest}: ${present.length} file(s), and the hub cannot put them back`],
  };
}

/** One digest for a tree, used by install and by every reader of the installed copy. */
export function treeDigest(files: TreeFile[]): Digest {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${f.mode}\u0000${f.mode === "symlink" ? (f.target ?? "") : sha256(f.content ?? new Uint8Array())}\n`)
    .join("");
  return sha256(new TextEncoder().encode(lines));
}

/**
 * The metadata record of one tree, read without building a `Store`: a page or a tool that only
 * looks must not create `blobs/` and `trees/` in someone's home, and both readers know only roots.
 */
export function readMeta(root: string, digest: Digest): Metadata | null {
  const path = join(root, "meta", `${digest}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Metadata;
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    throw new StoreError(`cannot read the metadata record at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
}

/** One segment of a record's path: a name, never `.` or `..`, never a separator. */
function isName(segment: string): boolean {
  return segment.length > 0 && segment !== "." && segment !== ".." && !/[/\\\0]/.test(segment);
}

/**
 * Why one entry cannot be replayed, or null. A record is replayed with `join(dest, path)`, so its paths
 * are the one place it could leave the destination, its digests the one place it could name bytes no
 * blob holds, and its mode the one place it could call a file a link (S1.2).
 */
function brokenRule(entry: TreeRecord[number], index: number): string | null {
  if (!entry.path.split("/").every(isName)) {
    return `entry ${index} path "${entry.path}" leaves the tree: every segment is a name, with no .., no separator and no leading /`;
  }
  if (entry.mode !== "file" && entry.mode !== "symlink") return `entry ${index} mode "${String(entry.mode)}" is neither file nor symlink`;
  if (entry.mode === "file" && !/^[0-9a-f]{64}$/.test(entry.digest ?? "")) {
    return `entry ${index} digest "${String(entry.digest)}" is not 64 lowercase hex`;
  }
  return null;
}

/** The replay record at `trees/<digest>`, read without opening a `Store` (which creates directories). */
export function readTreeRecordAt(root: string, digest: Digest): TreeRecord | null {
  const path = join(root, "trees", digest);
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as TreeRecord;
    // A record from before the per-file digests existed, or a damaged one, cannot be replayed.
    if (!Array.isArray(record) || !record.every((f) => f?.mode === "symlink" || typeof f?.digest === "string")) return null;
    for (const [i, f] of record.entries()) {
      const problem = brokenRule(f, i);
      if (problem) throw new StoreError(`cannot replay the tree record at ${path}: ${problem}`);
    }
    return record;
  } catch (error) {
    // A record that breaks a rule is not a read that failed: the sentence it carries names the rule.
    if (error instanceof StoreError) throw error;
    const cause = (error as NodeJS.ErrnoException).code;
    // A record that will not parse cannot be replayed, which is this function's answer. A record that
    // could not be opened is a different fact, and the caller has to be able to tell them apart.
    if (cause === undefined || cause === "ENOENT") return null;
    throw new StoreError(`cannot read the tree record at ${path}: ${cause}`);
  }
}

export function readBlobAt(root: string, digest: Digest): Uint8Array | null {
  const path = join(root, "blobs", digest);
  if (!existsSync(path)) return null;
  assertRegularFile(path);
  try {
    return new Uint8Array(readFileSync(path));
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a missing file
    throw new StoreError(`cannot read the blob at ${path}: ${cause ?? "the read failed"}`);
  }
}

/** What one store holds, by subdirectory. No file indexes the store: the listing is the index. */
export type StoreContents = { trees: Digest[]; blobs: Digest[]; meta: Digest[] };

/** Every record a store holds, whether or not a lock still names it. A missing store is empty. */
export function listStore(root: string): StoreContents {
  const names = (sub: string): string[] => {
    const dir = join(root, sub);
    return existsSync(dir) ? readdirSync(dir).sort() : [];
  };
  // Only `meta/<digest>.json` is a record: a directory a person opened holds their own files too,
  // and this listing feeds a deletion, so anything else is left out rather than guessed at.
  return {
    trees: names("trees"),
    blobs: names("blobs"),
    meta: names("meta").filter((name) => name.endsWith(".json")).map((name) => name.slice(0, -".json".length)),
  };
}

/**
 * The directory a service file must stay inside: the state root above it, or its own when a caller
 * keeps its records elsewhere. A link *below* that line sends a `lock.json` somewhere no door granted,
 * so it is refused; a link above it — `/var` on macOS, a person's own symlinked home — is how the
 * machine is laid out, and refusing it would refuse every write on that machine (S1.3).
 */
function serviceRoot(path: string): string {
  const dir = resolve(dirname(path));
  for (let at = dir; dirname(at) !== at; at = dirname(at)) if (basename(at) === ".installagents") return at;
  return dir;
}

/**
 * A service file is written at its own name and nowhere else. `writeAtomic` deliberately follows a
 * symlink, because the store's records have to keep working behind one, so the refusal lives here,
 * where grant, lock, state and the store's own writes call it (S1.3). A parent directory that does
 * not exist yet is not a refusal: the caller's `mkdirSync` makes it a real directory.
 */
export function assertNoLink(path: string, what = "a service file the hub writes at its own path"): void {
  const root = serviceRoot(path);
  const chain = [path];
  for (let at = resolve(dirname(path)); ; at = dirname(at)) {
    chain.push(at);
    if (at === root || dirname(at) === at) break;
  }
  for (const p of chain) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new StoreError(`refused: ${p} is a symlink, and ${basename(path)} is ${what}`);
    }
  }
}

/**
 * A directory only its owner may enter: the state root and the store's own, whatever the umask is.
 * A write that reopened a directory the person had closed would be a write they did not ask for, so
 * only a directory this call creates is chmodded (S1.4).
 */
export function privateDir(dir: string): void {
  const created = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (created) chmodSync(dir, 0o700);   // a directory that already exists is the person's, not a default to correct
}

/**
 * A service file is its owner's alone. Group and other lose every bit; the owner's own choice is kept,
 * so a file a person tightened stays tightened and the mode that travelled through the rename is not
 * overwritten on every write (S1.4).
 */
export function privateFile(path: string): void {
  if ((statSync(path).mode & 0o777) & 0o077) chmodSync(path, 0o600);
}

/**
 * A durable write that either lands whole or leaves the previous file alone. Writing straight to the final
 * path leaves a short file under a name that claims a hash it no longer holds, and every later reader
 * believes it — the store's whole indexing scheme is "the name is the digest".
 */
export function writeAtomic(path: string, data: string | Uint8Array): void {
  // A rename replaces the directory entry it is given, so a symlink has to be resolved first or the link is
  // destroyed and the file it pointed at never receives the bytes. `realpathSync` follows the whole chain: one hop
  // would replace the middle link of `state.json -> a -> b` and leave b stale for good. On a dangling link it throws,
  // and the one-hop form keeps that case working — the bytes land at the name the link gives, and the link survives.
  const dest = (() => {
    try { return realpathSync(path); } catch { /* not a link, or a dangling one */ }
    try { return resolve(dirname(path), readlinkSync(path)); } catch { return path; }
  })();
  const tmp = `${dest}.${process.pid}.tmp`;
  // A rename puts the temporary's inode at the path, so the destination's mode has to travel with it: without
  // this, a grant.json a person tightened to 0600 comes back 0644 on the next write, silently.
  const kept = statSync(dest, { throwIfNoEntry: false })?.mode ?? null; // one syscall, and a vanished file cannot throw
  try {
    writeFileSync(tmp, data);
    if (kept !== null) chmodSync(tmp, kept & 0o777); // permission bits only: the file-type bits are not a mode
    // C2.9: a rename is atomic against a reader and not against a power loss, and the lock, the state,
    // the grant, the store's records and both harness configs all arrive this way. The bytes are flushed
    // before the rename, and the directory entry after it, or the rename itself can be the thing lost.
    const bytes = openSync(tmp, "r");
    try { fsyncSync(bytes); } finally { closeSync(bytes); }
    renameSync(tmp, dest);
    const entry = openSync(dirname(dest), "r");
    try { fsyncSync(entry); } finally { closeSync(entry); }
  } catch (error) {
    // The removal is the last thing that can throw; when it does, the write's error is still the one a
    // person needs, so the cleanup is not allowed to replace it.
    try { rmSync(tmp, { force: true }); } catch { /* nothing to add: the write already failed */ }
    throw error;
  }
}

export class Store {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    assertNoLink(join(root, "blobs"));
    assertNoLink(join(root, "trees"));
    privateDir(root);
    privateDir(join(root, "blobs"));
    privateDir(join(root, "trees"));
  }
  private blobPath(d: Digest): string { return join(this.root, "blobs", d); }
  /** `put` is where a torn file is noticed and rewritten; `get` returns bytes without re-hashing them. */
  put(bytes: Uint8Array): Digest {
    const d = sha256(bytes);
    const path = this.blobPath(d);
    assertNoLink(path);
    if (existsSync(path)) assertRegularFile(path);
    const held = existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
    if (held === null || sha256(held) !== d) { writeAtomic(path, bytes); privateFile(path); }
    return d;
  }
  get(d: Digest): Uint8Array | null { return readBlobAt(this.root, d); }

  /** Delegates to the one digest above, so an install and a verify hash the same preimage. */
  treeDigest(files: TreeFile[]): Digest { return treeDigest(files); }
  putTree(files: TreeFile[]): Digest {
    const record: TreeRecord = files.map((f) =>
      f.mode === "symlink"
        ? { path: f.path, mode: "symlink", target: f.target ?? "" }
        : { path: f.path, mode: "file", digest: this.put(f.content ?? new Uint8Array()) },
    );
    const d = this.treeDigest(files);
    const path = join(this.root, "trees", d);
    assertNoLink(path);
    writeAtomic(path, JSON.stringify(record));
    privateFile(path);
    return d;
  }
  /** The record `putTree` wrote for this digest, or null when the store holds none it can replay. */
  readTreeRecord(d: Digest): TreeRecord | null { return readTreeRecordAt(this.root, d); }
  /** Keyed by the tree digest, so a reader that resolves a digest resolves the same record. */
  putMeta(digest: Digest, meta: Metadata): void {
    const path = join(this.root, "meta", `${digest}.json`);
    assertNoLink(path);
    privateDir(dirname(path));
    writeAtomic(path, JSON.stringify(meta));
    privateFile(path);
  }
}
