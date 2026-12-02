import { describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Store, listStore, readBlobAt, readMeta, readTree, readTreeRecordAt, StoreError, writeAtomic } from "../src/store.js";

// A rename that cannot fail proves nothing. `vi.hoisted` keeps the flag readable from the hoisted
// factory; every other `node:fs` export is the real one, so the rest of this file runs unmocked.
const fsControl = vi.hoisted(() => ({ failRename: false }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsControl.failRename) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      return actual.renameSync(...args);
    },
  };
});

const mk = () => new Store(mkdtempSync(join(tmpdir(), "store-")));
const bytes = (s: string) => new TextEncoder().encode(s);

describe("Store", () => {
it("keeps the mode of the file it replaces", () => {
    const dir = mkdtempSync(join(tmpdir(), "mode-"));
    const path = join(dir, "grant.json");
    writeFileSync(path, "old");
    chmodSync(path, 0o700);          // an x bit: 0o666 & ~umask can never produce one, so this is umask-independent
    writeAtomic(path, "new");
    expect(statSync(path).mode & 0o777).toBe(0o700);
    expect(readFileSync(path, "utf8")).toBe("new");
  });

  it("repairs a blob whose bytes do not hash to its name", () => {
    const s = mk();
    const data = new TextEncoder().encode("# demo\n");
    const d = s.put(data);
    truncateSync(join(s.root, "blobs", d), 2);   // what a crash mid-write leaves
    expect(s.put(data)).toBe(d);                  // the second put must notice and rewrite
    expect(new TextDecoder().decode(s.get(d)!)).toBe("# demo\n");
  });

  // "No record" and "a record I cannot open" are different answers: the matrix renders the first as
  // absent and the second as drift, so collapsing them makes the page claim something it never saw.
  // D-38: the ceiling is what a wrong path costs instead of the whole tree.
  it("refuses a tree larger than the ceiling instead of reading it", () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-"));
    writeFileSync(join(dir, "big.bin"), Buffer.alloc(1024 * 1024));
    expect(() => readTree(dir, 1024)).toThrow(StoreError);
    expect(() => readTree(dir, 1024)).toThrow(/larger than/);
  });

  // D-34: a shared base holds directories other tools wrote, so one unreadable directory is a fact
  // about that directory, not a crash for every verb that builds the matrix.
  it("reports an unreadable directory inside a tree as a store error naming the path", () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-"));
    writeFileSync(join(dir, "SKILL.md"), "# demo");
    mkdirSync(join(dir, "sub"));
    writeFileSync(join(dir, "sub", "x.md"), "# x");
    chmodSync(join(dir, "sub"), 0o000);
    try {
      expect(() => readTree(dir)).toThrow(StoreError);
      expect(() => readTree(dir)).toThrow(/EACCES/);
      expect(() => readTree(dir)).toThrow(/sub/);
    } finally {
      chmodSync(join(dir, "sub"), 0o755);   // so the temp directory can be removed on any platform
    }
  });

  it("reports an unreadable tree record as unreadable, not as absent", () => {
    const root = mkdtempSync(join(tmpdir(), "record-"));
    mkdirSync(join(root, "trees"), { recursive: true });
    const digest = "b".repeat(64);
    const path = join(root, "trees", digest);
    writeFileSync(path, JSON.stringify([{ path: "a", mode: "file", digest: "c".repeat(64) }]));
    chmodSync(path, 0o000);
    try {
      expect(() => readTreeRecordAt(root, digest)).toThrow(StoreError);
      expect(() => readTreeRecordAt(root, digest)).toThrow(/EACCES/);
    } finally {
      chmodSync(path, 0o644);   // so the temp directory can be removed on any platform
    }
  });

  // The blob reader is the last one in this file that answered an unreadable file with an unnamed
  // error: its sibling `readMeta` has always named the cause, and `readTreeRecordAt` now does too.
  // 0.2: the fixture stores its bytes under their real digest — a blob under a name its bytes do
  // not hash to is refused by verification before permissions are ever reached.
  it("reports an unreadable blob as a StoreError carrying its reason", () => {
    const root = mkdtempSync(join(tmpdir(), "blob-"));
    const digest = new Store(root).put(new TextEncoder().encode("hello"));
    const path = join(root, "blobs", digest);
    expect(new TextDecoder().decode(readBlobAt(root, digest)!)).toBe("hello");
    expect(readBlobAt(root, "b".repeat(64))).toBeNull();   // absent is still null, not an error
    chmodSync(path, 0o000);
    try {
      expect(() => readBlobAt(root, digest)).toThrow(StoreError);
      expect(() => readBlobAt(root, digest)).toThrow(/EACCES/);
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it("still answers a tree record that will not parse with null", () => {
    const root = mkdtempSync(join(tmpdir(), "record-damaged-"));
    mkdirSync(join(root, "trees"), { recursive: true });
    const digest = "b".repeat(64);
    writeFileSync(join(root, "trees", digest), "{ not json");
    expect(readTreeRecordAt(root, digest)).toBeNull();            // it cannot be replayed, which is this function's answer
    expect(readTreeRecordAt(root, "d".repeat(64))).toBeNull();    // and an absent one is still absent
  });

  // `writeAtomic` promises "lands whole or leaves the previous file alone". That promise is untested
  // unless the rename can fail, so this file wraps exactly one `node:fs` export and delegates the rest.
  it("leaves the previous record alone when the rename fails", () => {
    const s = mk();
    const digest = "a".repeat(64);
    const dest = join(s.root, "meta", `${digest}.json`);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, "previous");            // the bytes a reader gets before the write is attempted
    fsControl.failRename = true;
    try {
      expect(() => s.putMeta(digest, { format: "absent", evidence: "test" })).toThrow(/EPERM/);
    } finally {
      fsControl.failRename = false;             // one flag for the whole file: never leave it set
    }
    expect(readFileSync(dest, "utf8")).toBe("previous");
    expect(readdirSync(dirname(dest)).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  // A directory sitting where the temporary goes stops `writeFileSync` before it writes a byte. The
  // cleanup then tries to remove that directory, which fails too — and the person must be told about
  // the write, not about the removal.
  it("reports the write's own failure, not its cleanup's", () => {
    const dir = mkdtempSync(join(tmpdir(), "cleanup-error-"));
    const dest = join(dir, "record.json");
    writeFileSync(dest, "previous");
    mkdirSync(`${dest}.${process.pid}.tmp`);
    let thrown: NodeJS.ErrnoException | null = null;
    try { writeAtomic(dest, "next"); } catch (error) { thrown = error as NodeJS.ErrnoException; }
    expect(thrown).not.toBeNull();
    expect(thrown!.code).toBe("EISDIR");
    expect(thrown!.syscall).toBe("open");   // the write failed at open; the cleanup would report syscall "rm"
    expect(readFileSync(dest, "utf8")).toBe("previous");
  });

  it("stores identical bytes once", () => {
    const s = mk();
    const a = s.put(bytes("hello"));
    expect(s.put(bytes("hello"))).toBe(a);
    expect(s.get(a)).toEqual(bytes("hello"));
  });
  it("is order-independent", () => {
    const s = mk();
    const a = { path: "a.txt", mode: "file" as const, content: bytes("a") };
    const b = { path: "b.txt", mode: "file" as const, content: bytes("b") };
    expect(s.treeDigest([a, b])).toBe(s.treeDigest([b, a]));
  });
  it("folds a link's target into the digest, and still never follows it", () => {
    const s = mk();
    const passwd = { path: "link", mode: "symlink" as const, target: "/etc/passwd" };
    const hosts = { path: "link", mode: "symlink" as const, target: "/etc/hosts" };
    expect(s.treeDigest([passwd])).not.toBe(s.treeDigest([hosts]));
    expect(s.treeDigest([passwd])).toBe(s.treeDigest([{ ...passwd }]));
  });
  it("detects an added byte", () => {
    const s = mk();
    const one = [{ path: "a", mode: "file" as const, content: bytes("x") }];
    const two = [{ path: "a", mode: "file" as const, content: bytes("xy") }];
    expect(s.treeDigest(one)).not.toBe(s.treeDigest(two));
  });
  it("detects a same-size substitution", () => {
    const s = mk();
    const one = [{ path: "a", mode: "file" as const, content: bytes("x") }];
    const two = [{ path: "a", mode: "file" as const, content: bytes("y") }];
    expect(s.treeDigest(one)).not.toBe(s.treeDigest(two));
  });
  // Finding 9: a repair replays the stored tree, so the record carries each file's blob digest and
  // each link's target. A record that names only the paths says what the tree was, not how to
  // produce it again.
  it("records a tree per file so a repair can replay it", () => {
    const s = mk();
    const files = [
      { path: "SKILL.md", mode: "file" as const, content: bytes("# demo") },
      { path: "alias.md", mode: "symlink" as const, target: "SKILL.md" },
    ];
    const d = s.putTree(files);
    const record = s.readTreeRecord(d);
    expect(record?.length).toBe(2);
    const replayed = (record ?? []).map((f) =>
      f.mode === "symlink"
        ? { path: f.path, mode: "symlink" as const, target: f.target ?? "" }
        : { path: f.path, mode: "file" as const, content: s.get(f.digest!) ?? new Uint8Array() },
    );
    expect(s.treeDigest(replayed)).toBe(d);
    expect(s.readTreeRecord("f".repeat(64))).toBeNull();
    // A record written before the per-file digests existed cannot be replayed, and neither can a
    // damaged one: both read as no record so the caller can refuse with a sentence. (0.2: the
    // record names are real digests now; a name that is not one is refused by format instead.)
    writeFileSync(join(s.root, "trees", "a".repeat(64)), JSON.stringify([{ path: "SKILL.md", mode: "file" }]));
    writeFileSync(join(s.root, "trees", "b".repeat(64)), "{ not json");
    expect(s.readTreeRecord("a".repeat(64))).toBeNull();
    expect(s.readTreeRecord("b".repeat(64))).toBeNull();
  });
  // A store nothing prunes holds every version it was built from: the listing, not a lock, is
  // what says which records exist.
  it("lists every record it holds, whether or not a lock names it", () => {
    const s = mk();
    const d = s.putTree([{ path: "SKILL.md", mode: "file" as const, content: bytes("# demo") }]);
    s.putMeta(d, { format: "absent", evidence: "none" });
    writeFileSync(join(s.root, "trees", "unreferenced"), "[]");
    writeFileSync(join(s.root, "meta", ".DS_Store"), "");
    const held = listStore(s.root);
    expect(held.trees).toEqual([d, "unreferenced"].sort());
    expect(held.meta).toEqual([d]);
    expect(held.blobs.length).toBe(1);
    expect(listStore(mkdtempSync(join(tmpdir(), "empty-")))).toEqual({ trees: [], blobs: [], meta: [] });
  });

  it("names the file when a meta record cannot be read", () => {
    const root = mkdtempSync(join(tmpdir(), "meta-"));
    mkdirSync(join(root, "meta"), { recursive: true });
    const path = join(root, "meta", `${"a".repeat(64)}.json`);
    writeFileSync(path, '{"license":');           // half a record: what a torn write used to leave
    expect(() => readMeta(root, "a".repeat(64))).toThrow(StoreError);
    expect(() => readMeta(root, "a".repeat(64))).toThrow(path);
  });

  // 0.3: a service file is never written through a symlink, in any scope and without exceptions.
  // The file a lock or a grant claims must receive its bytes at its own path; a link planted in
  // a cloned tree is how a write was aimed outside the root it claimed to serve.
  it("refuses to write through a file-level symlink", () => {
    const dir = mkdtempSync(join(tmpdir(), "link-"));
    const target = join(dir, "dotfiles-state.json");
    const path = join(dir, "state.json");
    writeFileSync(target, "old");
    symlinkSync(target, path);      // no `type` argument: it is Windows-only and ignored on POSIX
    expect(() => writeAtomic(path, "new")).toThrow(StoreError);
    expect(() => writeAtomic(path, "new")).toThrow(/symlink/);
    expect(lstatSync(path).isSymbolicLink()).toBe(true);          // the link survives, untouched
    expect(readFileSync(target, "utf8")).toBe("old");             // and so do the bytes behind it
  });

  it("refuses a dangling symlink as the destination too", () => {
    const dir = mkdtempSync(join(tmpdir(), "link-"));
    const path = join(dir, "state.json");
    symlinkSync(join(dir, "nowhere.json"), path);
    expect(() => writeAtomic(path, "new")).toThrow(StoreError);
    expect(existsSync(join(dir, "nowhere.json"))).toBe(false);
  });

  it("reports a record it cannot read as that, not as bad JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "unreadable-"));
    mkdirSync(join(root, "meta"), { recursive: true });
    const path = join(root, "meta", `${"a".repeat(64)}.json`);
    writeFileSync(path, "{}");
    chmodSync(path, 0o000);
    expect(() => readMeta(root, "a".repeat(64))).toThrow(StoreError);
    expect(() => readMeta(root, "a".repeat(64))).toThrow(/EACCES/);
    chmodSync(path, 0o600);                       // leave the fixture removable
  });
});

describe("record paths and digests (0.2)", () => {
  const valid = "a".repeat(64);

  it("refuses a digest that is not sha256 hex before it becomes a path", () => {
    const s = mk();
    for (const bad of ["../../grant", "abc", "A".repeat(64), "g".repeat(64), ""]) {
      expect(() => readBlobAt(s.root, bad)).toThrow(StoreError);
      expect(() => readBlobAt(s.root, bad)).toThrow(/not a sha256 digest/);
      expect(() => readMeta(s.root, bad)).toThrow(StoreError);
      expect(() => readTreeRecordAt(s.root, bad)).toThrow(StoreError);
      expect(() => s.get(bad)).toThrow(StoreError);
      expect(() => s.readTreeRecord(bad)).toThrow(StoreError);
      expect(() => s.putMeta(bad, { format: "absent", evidence: "none" })).toThrow(StoreError);
    }
    expect(existsSync(join(s.root, "meta", "..", "..", "grant.json"))).toBe(false);
  });

  it("verifies a blob against its name on every read", () => {
    const s = mk();
    const d = s.put(bytes("honest bytes"));
    writeFileSync(join(s.root, "blobs", d), "swapped bytes");
    expect(() => s.get(d)).toThrow(StoreError);
    expect(() => s.get(d)).toThrow(/does not hash to/);
    expect(() => readBlobAt(s.root, d)).toThrow(StoreError);
  });

  it("refuses a tree record whose paths leave the destination", () => {
    const s = mk();
    const blob = s.put(bytes("pwned"));
    for (const path of ["../evil.txt", "/abs.txt", "a/../../b.txt", "a//b.txt", ""]) {
      writeFileSync(join(s.root, "trees", valid), JSON.stringify([{ path, mode: "file", digest: blob }]));
      expect(() => s.readTreeRecord(valid)).toThrow(StoreError);
      expect(() => s.readTreeRecord(valid)).toThrow(/record path/);
    }
    writeFileSync(join(s.root, "trees", valid), JSON.stringify([{ path: "sub/ok.txt", mode: "file", digest: blob }]));
    expect(s.readTreeRecord(valid)).toHaveLength(1);
  });

  it("refuses a special file in any tree read, not only in a source read", () => {
    const dir = mkdtempSync(join(tmpdir(), "fifo-"));
    writeFileSync(join(dir, "SKILL.md"), "# demo");
    execFileSync("mkfifo", [join(dir, "pipe")]);
    expect(() => readTree(dir)).toThrow(StoreError);
    expect(() => readTree(dir)).toThrow(/not a file, a directory or a link/);
  });

  it("refuses a file name carrying a newline", () => {
    const dir = mkdtempSync(join(tmpdir(), "names-"));
    writeFileSync(join(dir, "a\nb"), "x");
    expect(() => readTree(dir)).toThrow(StoreError);
    expect(() => readTree(dir)).toThrow(/newline/);
  });
});
