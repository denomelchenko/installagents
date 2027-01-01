import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { Metadata } from "./manifest.js";
import { previewSafe } from "./authorise.js";

export type Digest = string;
export type TreeFile = { path: string; mode: "file" | "symlink"; content?: Uint8Array; target?: string; executable?: true };
/** The replayable record of one tree: each file's blob digest, each link's target (finding 9). */
export type TreeRecord = { path: string; mode: "file" | "symlink"; digest?: Digest; target?: string; executable?: true }[];

const sha256 = (b: Uint8Array): Digest => createHash("sha256").update(b).digest("hex");

// Tree buffers are treated as immutable, so the same bytes read once are hashed once per process.
const contentDigests = new WeakMap<Uint8Array, Digest>();
const contentDigest = (b: Uint8Array): Digest => {
  let d = contentDigests.get(b);
  if (d === undefined) { d = sha256(b); contentDigests.set(b, d); }
  return d;
};

/**
 * A store file that exists but cannot be trusted. Every other damaged-record path in the tree answers with a
 * named error (`RecordError` in `state.ts`, `LockError` in `lock.ts`, `ManifestError` in `manifest.ts`); a raw
 * `SyntaxError` out of a public verb is the one shape that leaves a person with nothing to act on.
 */
export class StoreError extends Error {}

/** A tree that is larger than the ceiling of bytes a reader will spend on it (D-38, D6). */
export class TreeTooLargeError extends StoreError {}

const LOWER_HEX_64 = /^[0-9a-f]{64}$/;

/** The one digest shape the store names files by: 64 lowercase hex. */
export function assertDigest(digest: string, what = "digest"): void {
  if (typeof digest !== "string" || !LOWER_HEX_64.test(digest)) {
    throw new StoreError(`refused: ${what} ${JSON.stringify(digest)} is not 64 lowercase hex`);
  }
}

/** Every store path is built from named segments under its resolved root, never from a caller-supplied path. */
export function storePath(root: string, ...parts: string[]): string {
  for (const part of parts) {
    if (typeof part !== "string" || part.length === 0 || part === "." || part === ".." || /[/\\\u0000]/.test(part)) {
      throw new StoreError(`refused: ${JSON.stringify(part)} is not a store path segment`);
    }
  }
  const base = resolve(root);
  const full = resolve(base, ...parts);
  if (full !== base && !full.startsWith(base.endsWith(sep) ? base : base + sep)) {
    throw new StoreError(`refused: the store path ${full} leaves the store root ${base}`);
  }
  return full;
}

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

/** Names that may hold a secret. Refused in a source, never in a tree already installed or stored (D-41). */
const SECRET_NAME = /^(\.env(?!\.(example|sample)$).*|\.npmrc|.*\.(pem|key|p12|pfx)|id_(rsa|dsa|ecdsa|ed25519)(_sk)?)$/s;

/**
 * A Python cache is a real directory named `__pycache__` holding only regular `.pyc` files. Python writes one
 * into a skill that ran, so the tree reader leaves it out of a source and of an installed copy alike (D-228):
 * what the digest does not cover is never copied, and it goes with the directory when the copy is replaced or
 * removed. Only recovery reads a cache, to match a digest an earlier build recorded (D-47).
 */
const CACHE_DIR = "__pycache__";
function isPyCache(dir: string): boolean {
  try { return readdirSync(dir, { withFileTypes: true }).every((f) => f.isFile() && f.name.endsWith(".pyc")); }
  catch { return false; }   // unreadable: the walk reads it next and names the cause
}

/**
 * The digest a record that reproduces `recorded` has without the Python caches an earlier build counted in it
 * (D-47), or null when the record is not the one `recorded` names.
 */
export function digestWithoutCaches(record: TreeRecord, recorded: Digest): Digest | null {
  if (treeDigestOf(record) !== recorded) return null;
  const parent = (path: string): string => path.slice(0, path.lastIndexOf("/") + 1);
  const isCache = (dir: string): boolean => /(^|\/)__pycache__\/$/.test(dir)
    && record.every((f) => !f.path.startsWith(dir) || (f.mode === "file" && parent(f.path) === dir && f.path.endsWith(".pyc")));
  return treeDigestOf(record.filter((f) => !isCache(parent(f.path))));
}

/**
 * The one tree reader. A link is recorded as a link with its target and never followed, so the bytes
 * a link points at are not what an install copies (finding 4).
 *
 * `source` is for the directory an install or update takes from: `.git` is left out and a secret name is
 * refused. An installed or stored tree keeps both, so an older install that has them still verifies and
 * removes. A Python cache is left out of either unless `whole` asks for it.
 */
export function readTree(dir: string, ceiling = Infinity, source = false, whole = false): TreeFile[] {
  const files: TreeFile[] = [];
  let total = 0;
  const fail = (path: string, error: unknown): never => {
    const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
    throw new StoreError(`cannot read ${path} in the tree at ${dir}: ${cause}`);
  };
  if (source && existsSync(dir) && realpathSync(dir).split(sep).some((part) => part.toLowerCase() === ".git")) {
    throw new StoreError(`refused: ${previewSafe(dir)} is inside a .git directory and is not installed`);
  }
  const walk = (current: string): void => {
    const here = relative(dir, current) || ".";
    const entries = ((): Dirent[] => {
      try { return readdirSync(current, { withFileTypes: true }); } catch (error) { return fail(here, error); }
    })();
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(current, entry.name);
      const path = relative(dir, p);
      if (source) {
        // Lower-cased: macOS is case-insensitive, so git reads `.GIT` as `.git`.
        const name = entry.name.toLowerCase();
        if (name === ".git") continue;
        if (SECRET_NAME.test(name)) throw new StoreError(`refused: ${previewSafe(p)} may hold a secret (.env*, a key file or .npmrc) and is not installed; move it out of ${previewSafe(dir)}`);
      }
      if (entry.isDirectory()) { if (whole || entry.name !== CACHE_DIR || !isPyCache(p)) walk(p); }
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
        if (total + size > ceiling) throw new TreeTooLargeError(`cannot read the tree at ${dir}: it is larger than ${Math.round(ceiling / (1024 * 1024))} MB, and nothing was read past ${path}`);
        let content: Uint8Array;
        try { content = new Uint8Array(readFileSync(p)); } catch (error) { fail(path, error); return; }
        total += content.length;
        files.push({ path, mode: "file", content, ...(stats.mode & 0o100 ? { executable: true as const } : {}) });
      }
    }
  };
  walk(dir);
  return files;
}

export const withoutExecutable = ({ executable: _, ...file }: TreeFile): TreeFile => file;

/**
 * Prove a tree is readable and within its ceiling without reading file bytes or hashing anything.
 * Matrix rows for a directory no lock owns need that proof, and nothing else.
 */
export function assertTreeReadable(dir: string, ceiling = Infinity): void {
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
        try { readlinkSync(p); } catch (error) { fail(path, error); }
      } else {
        let stats: Stats;
        try { stats = statSync(p); } catch (error) { fail(path, error); return; }
        assertRegularFile(p, "tree entry");
        if (total + stats.size > ceiling) throw new TreeTooLargeError(`cannot read the tree at ${dir}: it is larger than ${Math.round(ceiling / (1024 * 1024))} MB, and nothing was read past ${path}`);
        total += stats.size;
      }
    }
  };
  walk(dir);
}

/**
 * The owner fingerprint (D-79): whether the destination may be replaced without --force when the
 * record is the only proof of ownership, a committed record whose digest still matches the bytes
 * on disk, or bytes that are already the ones about to be written. The disk is read here, never
 * trusted from a caller, so a record naming bytes somebody else wrote grants nothing.
 *
 * D6: lstat comes first. A symlink or regular file is classified without following or reading it;
 * force may replace dir, file and symlink, never a FIFO, socket or device, and never an unreadable
 * or over-ceiling destination without force.
 */
export function canReplaceWithoutForce(
  recordDigest: string | null,
  dest: string,
  newDigest: string,
  force: boolean,
  owned?: ReadonlySet<string>,
): { ok: boolean; lines: string[] } {
  let stats: Stats | undefined;
  try {
    stats = lstatSync(dest, { throwIfNoEntry: false });
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
    if (cause === "ENOENT" || cause === "ENOTDIR") return { ok: true, lines: [] };
    return { ok: false, lines: [`refused: ${dest} cannot be checked: cannot check ${dest}: ${cause}`] };
  }
  if (!stats) return { ok: true, lines: [] };
  if (stats.isSymbolicLink()) {
    if (force) return { ok: true, lines: [`replacing ${dest}: it is a symbolic link, and the hub cannot put it back`] };
    return { ok: false, lines: [`refused: ${dest} is a symbolic link, and the hub cannot prove it is its own; pass --force to replace it, or move it aside`] };
  }
  if (stats.isFile()) {
    if (force) return { ok: true, lines: [`replacing ${dest}: 1 file(s), and the hub cannot put them back`] };
    return { ok: false, lines: [`refused: ${dest} is a file, and the hub cannot prove it is its own; pass --force to replace it, or move it aside`] };
  }
  if (!stats.isDirectory()) {
    return { ok: false, lines: [`refused: ${dest} is a ${specialKind(stats)}, and the hub will not replace it, even with --force`] };
  }
  let present: TreeFile[];
  try {
    present = readTree(dest, TREE_CEILING);
  } catch (error) {
    // D-97: an unreadable destination is not an absent one.
    if (!(error instanceof StoreError)) throw error;
    const cause = error.message;
    if (error instanceof TreeTooLargeError) {
      if (force) return { ok: true, lines: [`replacing ${dest}: it could not be read whole (${cause})`] };
      return { ok: false, lines: [`refused: ${dest} cannot be read whole (${cause}); pass --force to replace it anyway`] };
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

/**
 * The owner executable bit in the preimage. It counts only when some file lacks it: exFAT and FAT report
 * every file executable, so a tree that reads that way must hash as the one written there.
 */
function digestModes(files: readonly { mode: string; executable?: true }[]): (f: { mode: string; executable?: true }) => string {
  const mixed = files.some((f) => f.mode === "file" && !f.executable);
  return (f) => (mixed && f.executable ? "file+x" : f.mode);
}

/** One digest for a tree, used by install and by every reader of the installed copy. */
export function treeDigest(files: TreeFile[]): Digest {
  const mode = digestModes(files);
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${mode(f)}\u0000${f.mode === "symlink" ? (f.target ?? "") : contentDigest(f.content ?? new Uint8Array())}\n`)
    .join("");
  return sha256(new TextEncoder().encode(lines));
}

/** The digest of a replay record, over the content digests already computed for its blobs. */
function treeDigestOf(record: TreeRecord): Digest {
  const mode = digestModes(record);
  const lines = [...record]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${mode(f)}\u0000${f.mode === "symlink" ? (f.target ?? "") : (f.digest ?? "")}\n`)
    .join("");
  return sha256(new TextEncoder().encode(lines));
}

/** Hash an open existing blob in fixed memory; never hold a second copy of its bytes. */
function streamDigest(fd: number): Digest {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  for (;;) {
    const n = readSync(fd, buffer, 0, buffer.length, null);
    if (n === 0) break;
    hash.update(buffer.subarray(0, n));
  }
  return hash.digest("hex");
}

/**
 * The metadata record of one tree, read without building a `Store`: a page or a tool that only
 * looks must not create `blobs/` and `trees/` in someone's home, and both readers know only roots.
 */
export function readMeta(root: string, digest: Digest): Metadata | null {
  assertDigest(digest, "metadata digest");
  const path = storePath(root, "meta", `${digest}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    if (cause === "ENOENT") return null;
    throw new StoreError(`cannot read the metadata record at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
  // Only the two fields the pages read unguarded: a wrong `evidence` type threw TypeError on every page (D-371).
  const shaped = raw !== null && typeof raw === "object" && !Array.isArray(raw)
    && ["parsed", "absent", "failed"].includes((raw as Metadata).format) && typeof (raw as Metadata).evidence === "string";
  if (!shaped) throw new StoreError(`cannot read the metadata record at ${path}: it does not have the metadata shape`);
  return raw as Metadata;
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
  if (entry.executable !== undefined && (entry.executable !== true || entry.mode !== "file")) return `entry ${index} executable is neither true on a file nor absent`;
  return null;
}

/** The replay record at `trees/<digest>`, read without opening a `Store` (which creates directories). */
export function readTreeRecordAt(root: string, digest: Digest): TreeRecord | null {
  assertDigest(digest, "tree digest");
  const path = storePath(root, "trees", digest);
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as TreeRecord;
    // A record from before the per-file digests existed, or a damaged one, cannot be replayed.
    if (!Array.isArray(record) || !record.every((f) => f?.mode === "symlink" || typeof f?.digest === "string")) return null;
    for (const [i, f] of record.entries()) {
      const problem = brokenRule(f, i);
      if (problem) throw new StoreError(`cannot replay the tree record at ${path}: ${problem}`);
    }
    // A record repointed at other well-named blobs no longer hashes to its own name (D-299).
    if (treeDigestOf(record) !== digest) return null;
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
  assertDigest(digest, "blob digest");
  const path = storePath(root, "blobs", digest);
  try {
    assertRegularFile(path);
    const bytes = new Uint8Array(readFileSync(path));
    if (sha256(bytes) !== digest) throw new StoreError(`cannot read the blob at ${path}: the content does not match the digest ${digest}`);
    return bytes;
  } catch (error) {
    if (error instanceof StoreError) throw error;
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a missing file
    if (cause === "ENOENT") return null;
    throw new StoreError(`cannot read the blob at ${path}: ${cause ?? "the read failed"}`);
  }
}

/** What one store holds, by subdirectory. No file indexes the store: the listing is the index. */
export type StoreContents = { trees: Digest[]; blobs: Digest[]; meta: Digest[] };

/** Every record a store holds, whether or not a lock still names it. A missing store is empty. */
export function listStore(root: string): StoreContents {
  const names = (sub: string): string[] => {
    const dir = join(root, sub);
    try {
      return readdirSync(dir).sort();
    } catch (error) {
      const cause = (error as NodeJS.ErrnoException).code;
      if (cause === "ENOENT") return [];
      throw new StoreError(`cannot read the store directory at ${dir}: ${cause ?? "the listing failed"}`);
    }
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
export function assertNoLink(path: string, what = "a service file the hub writes at its own path", atRoot = false): void {
  const root = serviceRoot(path);
  const chain = [path];
  // A file at the scope root itself has no directory below that root to be linked away.
  for (let at = resolve(dirname(path)); !atRoot; at = dirname(at)) {
    chain.push(at);
    if (at === root || dirname(at) === at) break;
  }
  for (const p of chain) {
    let found;
    try {
      found = lstatSync(p, { throwIfNoEntry: false });
    } catch (error) {
      const cause = (error as NodeJS.ErrnoException).code;
      // A path below a regular file is an unnamed defect, not a store refusal (install policy).
      if (cause === "ENOTDIR") throw error;
      throw new StoreError(`cannot check ${p}: ${cause ?? "the check failed"}`);
    }
    if (found?.isSymbolicLink()) {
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
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Tighten group/other bits an older hub or permissive umask left, but never reopen a directory its owner closed (S1.4).
  const mode = lstatSync(dir).mode & 0o777;
  if ((mode & 0o077) !== 0) chmodSync(dir, mode & ~0o077);
}

/**
 * A service file is its owner's alone. Group and other lose every bit; the owner's own choice is kept,
 * so a file a person tightened stays tightened and the mode that travelled through the rename is not
 * overwritten on every write (S1.4).
 */
export function privateFile(path: string): void {
  if ((statSync(path).mode & 0o777) !== 0o600) chmodSync(path, 0o600);
}

/**
 * A hub-private or staged write: unique sibling temp created 0600 with O_EXCL|O_NOFOLLOW, flushed,
 * chmodded to the destination mode before the rename, and the parent directory flushed after it.
 * Existing parent directories keep their mode; missing ones are born 0700 (D5).
 */
export function writePrivateAtomic(path: string, data: string | Uint8Array, mode: number = 0o600): void {
  assertNoLink(path);
  const dir = dirname(resolve(path));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.installagents-tmp-${randomUUID()}`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_WRONLY, 0o600);
    writeFileSync(fd, data);
    fchmodSync(fd, mode & 0o777);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmp, path);
    const entry = openSync(dir, "r");
    try { fsyncSync(entry); } finally { closeSync(entry); }
  } catch (error) {
    if (fd !== null) { try { closeSync(fd); } catch { /* already failed */ } }
    try { unlinkSync(tmp); } catch { /* nothing to add: the write already failed */ }
    throw error;
  }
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
  private blobPath(d: Digest): string { assertDigest(d, "blob digest"); return storePath(this.root, "blobs", d); }
  /** `put` is where a torn file is noticed and rewritten; `get` reads through `readBlobAt`, which refuses bytes that no longer hash to their name. */
  put(bytes: Uint8Array): Digest {
    const d = contentDigest(bytes);
    const path = this.blobPath(d);
    assertNoLink(path);
    if (existsSync(path)) assertRegularFile(path);
    let intact = false;
    let held: number | null = null;
    try {
      held = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (error) {
      const cause = (error as NodeJS.ErrnoException).code;
      if (cause !== "ENOENT") throw new StoreError(`cannot read the blob at ${path}: ${cause ?? "the open failed"}`);
    }
    if (held !== null) {
      try {
        const stats = fstatSync(held);
        if (!stats.isFile()) throw new StoreError(`cannot read ${path}: it is a ${specialKind(stats)}, and only a regular file is a blob`);
        intact = streamDigest(held) === d;
      } finally { closeSync(held); }
    }
    if (!intact) writePrivateAtomic(path, bytes);
    else privateFile(path);
    return d;
  }
  get(d: Digest): Uint8Array | null { return readBlobAt(this.root, d); }

  /** Delegates to the one digest above, so an install and a verify hash the same preimage. */
  treeDigest(files: TreeFile[]): Digest { return treeDigest(files); }
  putTree(files: TreeFile[]): Digest {
    const record: TreeRecord = files.map((f) =>
      f.mode === "symlink"
        ? { path: f.path, mode: "symlink", target: f.target ?? "" }
        : { path: f.path, mode: "file", digest: this.put(f.content ?? new Uint8Array()), ...(f.executable ? { executable: true as const } : {}) },
    );
    const d = treeDigestOf(record);
    const path = storePath(this.root, "trees", d);
    assertNoLink(path);
    let existing: TreeRecord | null = null;
    try { existing = readTreeRecordAt(this.root, d); } catch { existing = null; }
    if (existing !== null && JSON.stringify(existing) === JSON.stringify(record)) privateFile(path);
    else writePrivateAtomic(path, JSON.stringify(record));
    return d;
  }
  /** The record `putTree` wrote for this digest, or null when the store holds none it can replay. */
  readTreeRecord(d: Digest): TreeRecord | null { return readTreeRecordAt(this.root, d); }
  /** Keyed by the tree digest, so a reader that resolves a digest resolves the same record. */
  putMeta(digest: Digest, meta: Metadata): void {
    assertDigest(digest, "metadata digest");
    const path = storePath(this.root, "meta", `${digest}.json`);
    privateDir(dirname(path));
    assertNoLink(path);
    let existing: Metadata | null = null;
    try { existing = readMeta(this.root, digest); } catch { existing = null; }
    if (existing !== null && JSON.stringify(existing) === JSON.stringify(meta)) privateFile(path);
    else writePrivateAtomic(path, JSON.stringify(meta));
  }
}
