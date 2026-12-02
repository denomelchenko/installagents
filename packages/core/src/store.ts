import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, readlinkSync, renameSync, rmSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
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
 * The one tree reader. A link is recorded as a link with its target and never followed, so the bytes
 * a link points at are not what an install copies (finding 4).
 *
 * A source read (`excludeGenerated`, `refuseSpecial`) is the same walk with the closed exclusion
 * list a grant fingerprint is defined over (0.1): generated directories and lockfiles are not
 * content a person granted, and a special file is a refusal rather than a hang — `readFileSync` on
 * a FIFO blocks forever, which is a worse answer than a sentence.
 */
export const SOURCE_EXCLUDED_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);
export const SOURCE_EXCLUDED_FILES: ReadonlySet<string> = new Set(["package-lock.json"]);

export interface ReadTreeOptions {
  /** Skip generated directories and lockfiles, at any depth. */
  excludeGenerated?: boolean;
}

export function readTree(dir: string, ceiling = Infinity, opts: ReadTreeOptions = {}): TreeFile[] {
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
      // A name with a newline or a NUL byte cannot survive the digest's line format or a record,
      // and a special file has no bytes to hold: both are refused in every read (0.2), because a
      // FIFO answered a plain read by hanging on it.
      if (entry.name.includes("\n") || entry.name.includes("\0")) {
        throw new StoreError(`cannot read the tree at ${dir}: the name ${JSON.stringify(entry.name)} under ${here} contains a newline or NUL byte`);
      }
      if (entry.isDirectory()) {
        if (opts.excludeGenerated && SOURCE_EXCLUDED_DIRS.has(entry.name)) continue;
        walk(p);
      }
      else if (entry.isSymbolicLink()) {
        try { files.push({ path, mode: "symlink", target: readlinkSync(p) }); } catch (error) { fail(path, error); }
      } else {
        if (opts.excludeGenerated && SOURCE_EXCLUDED_FILES.has(entry.name)) continue;
        if (!entry.isFile()) {
          throw new StoreError(`cannot read the tree at ${dir}: ${path} is not a file, a directory or a link, and no tree this product holds can contain one`);
        }
        // The size is read before the bytes: a ceiling tested after `readFileSync` has already paid
        // for the file, so a 100 MB blob would peak above the ceiling it is meant to enforce.
        let size: number;
        try { size = statSync(p).size; } catch (error) { fail(path, error); return; }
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
 * The fingerprint view of a file list read without exclusions: the same set `readTree` with
 * `excludeGenerated` would have returned, so a fingerprint computed from an install's single read
 * and one computed from a fresh source read agree (0.1's one-read invariant).
 */
export function sourceFiles(files: TreeFile[]): TreeFile[] {
  return files.filter((f) => {
    const segments = f.path.split("/");
    if (segments.slice(0, -1).some((s) => SOURCE_EXCLUDED_DIRS.has(s))) return false;
    return !SOURCE_EXCLUDED_FILES.has(segments[segments.length - 1]!);
  });
}

/** The digest a project grant binds its source by: the source tree, generated content excluded. */
export function sourceTreeDigest(dir: string, ceiling = Infinity): Digest {
  return treeDigest(readTree(dir, ceiling, { excludeGenerated: true }));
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
 * A digest becomes a path segment on every store read and write, so its format is validated
 * before it is joined to anything (0.2): a value like `../../grant` is refused here, by format,
 * and never reaches the filesystem as a path.
 */
export function assertDigest(digest: string): void {
  if (!/^[0-9a-f]{64}$/.test(digest)) {
    throw new StoreError(`"${digest}" is not a sha256 digest, and no store path is built from it`);
  }
}

/**
 * The one validation every record path answers to (0.2): relative, no parent segments, no empty
 * segments, no control bytes. A record is data; data does not get to name a path outside the
 * destination it will be replayed into.
 */
export function assertRecordPath(path: string): void {
  const bad = path.length === 0
    || path.startsWith("/")
    || path.includes("\n") || path.includes("\0")
    || path.split("/").some((s) => s === ".." || s === "");
  if (bad) {
    throw new StoreError(`a stored record path ${JSON.stringify(path)} is not a relative path inside its destination`);
  }
}

/**
 * The metadata record of one tree, read without building a `Store`: a page or a tool that only
 * looks must not create `blobs/` and `trees/` in someone's home, and both readers know only roots.
 */
export function readMeta(root: string, digest: Digest): Metadata | null {
  assertDigest(digest);
  const path = join(root, "meta", `${digest}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Metadata;
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    throw new StoreError(`cannot read the metadata record at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
}

/** The replay record at `trees/<digest>`, read without opening a `Store` (which creates directories). */
export function readTreeRecordAt(root: string, digest: Digest): TreeRecord | null {
  assertDigest(digest);
  const path = join(root, "trees", digest);
  if (!existsSync(path)) return null;
  try {
    const record = JSON.parse(readFileSync(path, "utf8")) as TreeRecord;
    // A record from before the per-file digests existed, or a damaged one, cannot be replayed.
    if (!record.every((f) => f.mode === "symlink" || typeof f.digest === "string")) return null;
    for (const f of record) assertRecordPath(f.path);
    return record;
  } catch (error) {
    if (error instanceof StoreError) throw error;
    const cause = (error as NodeJS.ErrnoException).code;
    // A record that will not parse cannot be replayed, which is this function's answer. A record that
    // could not be opened is a different fact, and the caller has to be able to tell them apart.
    if (cause === undefined || cause === "ENOENT") return null;
    throw new StoreError(`cannot read the tree record at ${path}: ${cause}`);
  }
}

export function readBlobAt(root: string, digest: Digest): Uint8Array | null {
  assertDigest(digest);
  const path = join(root, "blobs", digest);
  if (!existsSync(path)) return null;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(path));
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a missing file
    throw new StoreError(`cannot read the blob at ${path}: ${cause ?? "the read failed"}`);
  }
  // The store's index is the name, so the name is verified on every read (0.2): bytes that do
  // not hash to it are not the blob, whoever put them there. This covers every read path,
  // including the server config a repair replays.
  if (sha256(bytes) !== digest) {
    throw new StoreError(`the blob at ${path} does not hash to ${digest}; the store copy is not the bytes its name claims`);
  }
  return bytes;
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
 * A durable write that either lands whole or leaves the previous file alone. Writing straight to the final
 * path leaves a short file under a name that claims a hash it no longer holds, and every later reader
 * believes it — the store's whole indexing scheme is "the name is the digest".
 */
export function writeAtomic(path: string, data: string | Uint8Array, createMode?: number): void {
  // A service file is never written through a symlink (0.3), in any scope and without exceptions:
  // a lock, a state record, a grant or a store record that is a link is refused as a final path,
  // dangling or not. The bytes a record claims must land at the path that claims them; writing
  // through a link planted in a cloned tree aimed the write outside the root it served.
  if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new StoreError(`refusing to write ${path}: it is a symlink, and a service file is never written through one; replace the link with a real file`);
  }
  const dest = path;
  const tmp = `${dest}.${process.pid}.tmp`;
  // A rename puts the temporary's inode at the path, so the destination's mode has to travel with it: without
  // this, a grant.json a person tightened to 0600 comes back 0644 on the next write, silently.
  const kept = statSync(dest, { throwIfNoEntry: false })?.mode ?? null; // one syscall, and a vanished file cannot throw
  try {
    writeFileSync(tmp, data);
    if (kept !== null) chmodSync(tmp, kept & 0o777); // permission bits only: the file-type bits are not a mode
    else if (createMode !== undefined) chmodSync(tmp, createMode); // a new service file is born with its mode (0.1: grants and meta are 0600)
    renameSync(tmp, dest);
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
    mkdirSync(join(root, "blobs"), { recursive: true, mode: 0o700 });
    mkdirSync(join(root, "trees"), { recursive: true, mode: 0o700 });
  }
  private blobPath(d: Digest): string { return join(this.root, "blobs", d); }
  /** `put` is where a torn file is noticed and rewritten; `get` verifies bytes against their name (0.2). */
  put(bytes: Uint8Array): Digest {
    const d = sha256(bytes);
    const path = this.blobPath(d);
    const held = existsSync(path) ? new Uint8Array(readFileSync(path)) : null;
    if (held === null || sha256(held) !== d) writeAtomic(path, bytes);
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
    writeAtomic(join(this.root, "trees", d), JSON.stringify(record));
    return d;
  }
  /** The record `putTree` wrote for this digest, or null when the store holds none it can replay. */
  readTreeRecord(d: Digest): TreeRecord | null { return readTreeRecordAt(this.root, d); }
  /** Keyed by the tree digest, so a reader that resolves a digest resolves the same record. */
  putMeta(digest: Digest, meta: Metadata): void {
    assertDigest(digest);
    const path = join(this.root, "meta", `${digest}.json`);
    mkdirSync(dirname(path), { recursive: true });
    writeAtomic(path, JSON.stringify(meta), 0o600);
  }
}
