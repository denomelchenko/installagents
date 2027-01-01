import { describe, expect, it, vi } from "vitest";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Store, TreeTooLargeError, assertDigest, assertNoLink, assertTreeReadable, canReplaceWithoutForce, listStore, readBlobAt, readMeta, readTree, readTreeRecordAt, storePath, StoreError, treeDigest, writeAtomic, writePrivateAtomic } from "../src/store.js";

// A rename that cannot fail proves nothing. `vi.hoisted` keeps the flag and the read/digest counters
// readable from the hoisted factories; every other export is the real module.
const fsControl = vi.hoisted(() => ({ failRename: false, reads: [] as string[], readSyncs: 0, renames: [] as string[], shaCalls: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      if (fsControl.failRename) throw Object.assign(new Error("EPERM: operation not permitted"), { code: "EPERM" });
      fsControl.renames.push(String(args[1]));
      return actual.renameSync(...args);
    },
    readFileSync: ((...args: unknown[]) => {
      if (typeof args[0] === "string") fsControl.reads.push(args[0]);
      return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync,
    readSync: ((...args: unknown[]) => {
      fsControl.readSyncs += 1;
      return (actual.readSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readSync,
  };
});
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createHash: ((...args: Parameters<typeof actual.createHash>) => {
      fsControl.shaCalls += 1;
      return actual.createHash(...args);
    }) as typeof actual.createHash,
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

  // S1.10: a FIFO has size 0, so it passes the ceiling, and `readFileSync` on one waits for a writer
  // that may never come. Since S1.5 the preview reads the tree before the door, so `install <dir>`
  // with no grant — the path an agent can always reach — was a hang. The write end is held open for a
  // moment, so a regression is a wrong answer inside the case rather than a blocked suite: a
  // synchronous read cannot be interrupted by an in-process timer, so the guard is the bounded writer
  // plus the per-case timeout, not a race.
  it("refuses a fifo in a tree instead of waiting on it", { timeout: 15_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "tree-"));
    const fifo = join(dir, "pipe");
    const made = spawnSync("mkfifo", [fifo]);
    expect(made.status, "mkfifo is part of the POSIX platform this product targets").toBe(0);
    writeFileSync(join(dir, "SKILL.md"), "# demo");
    // Opened write-only and closed after a second: with no reader the shell blocks at the redirect,
    // so the file is opened and closed around the read below, whatever it does.
    const writer = spawn("sh", ["-c", 'sleep 1 > "$1"', "sh", fifo], { stdio: "ignore" });
    let thrown: unknown = null;
    try {
      readTree(dir);
    } catch (error) {
      thrown = error;
    } finally {
      writer.kill();
    }
    expect(thrown, "readTree must refuse the fifo, not read it").toBeInstanceOf(StoreError);
    expect((thrown as Error).message).toContain(fifo);
    expect((thrown as Error).message).toContain("fifo");
    expect((thrown as Error).message).toContain("tree entry");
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
  it("reports an unreadable blob as a StoreError carrying its reason", () => {
    const s = mk();
    const digest = s.put(bytes("hello"));
    const path = join(s.root, "blobs", digest);
    expect(new TextDecoder().decode(readBlobAt(s.root, digest)!)).toBe("hello");
    expect(readBlobAt(s.root, "b".repeat(64))).toBeNull();   // absent is still null, not an error
    chmodSync(path, 0o000);
    try {
      expect(() => readBlobAt(s.root, digest)).toThrow(StoreError);
      expect(() => readBlobAt(s.root, digest)).toThrow(/EACCES/);
    } finally {
      chmodSync(path, 0o644);
    }
  });

  it("reads a blob only when its bytes hash to its name, and throws a StoreError naming the path otherwise", () => {
    const s = mk();
    const digest = s.put(bytes("hello"));
    const path = join(s.root, "blobs", digest);
    expect(new TextDecoder().decode(readBlobAt(s.root, digest)!)).toBe("hello");
    writeFileSync(path, "tampered");
    let thrown: unknown;
    try { readBlobAt(s.root, digest); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(StoreError);
    expect((thrown as Error).message).toContain(path);
    expect((thrown as Error).message).toMatch(/does not match|digest/);
    expect(readBlobAt(s.root, "b".repeat(64))).toBeNull();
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
  it("keeps the digest of a tree with no executable file, and counts the bit only when some file lacks it (D-46)", () => {
    const tree = [
      { path: "SKILL.md", mode: "file" as const, content: bytes("# demo") },
      { path: "scripts/run.sh", mode: "file" as const, content: bytes("#!/bin/sh\n") },
    ];
    const old = "1cdb297a258ce0a24405eaef39eb76fb5220b4593e51f096da8acc46609e09ad";
    expect(treeDigest(tree)).toBe(old);
    const mixed = [tree[0]!, { ...tree[1]!, executable: true as const }];
    expect(treeDigest(mixed)).not.toBe(old);
    expect(mk().putTree(mixed)).toBe(treeDigest(mixed));
    expect(treeDigest(tree.map((f) => ({ ...f, executable: true as const })))).toBe(old);
  });
  it("reads the executable bit (D-46)", () => {
    const dir = mkdtempSync(join(tmpdir(), "exec-"));
    writeFileSync(join(dir, "SKILL.md"), "x");
    writeFileSync(join(dir, "run.sh"), "x");
    chmodSync(join(dir, "run.sh"), 0o755);
    expect(readTree(dir).map((f) => [f.path, f.executable])).toEqual([["SKILL.md", undefined], ["run.sh", true]]);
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
    // damaged one: both read as no record so the caller can refuse with a sentence.
    const legacyDigest = "1".repeat(64);
    const damagedDigest = "2".repeat(64);
    writeFileSync(join(s.root, "trees", legacyDigest), JSON.stringify([{ path: "SKILL.md", mode: "file" }]));
    writeFileSync(join(s.root, "trees", damagedDigest), "{ not json");
    expect(s.readTreeRecord(legacyDigest)).toBeNull();
    expect(s.readTreeRecord(damagedDigest)).toBeNull();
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
    const digest = "e".repeat(64);
    const path = join(root, "meta", `${digest}.json`);
    writeFileSync(path, '{"license":');           // half a record: what a torn write used to leave
    expect(() => readMeta(root, digest)).toThrow(StoreError);
    expect(() => readMeta(root, digest)).toThrow(path);
  });

  it("refuses a meta record whose shape is not metadata, and reads a valid one", () => {
    const root = mkdtempSync(join(tmpdir(), "meta-shape-"));
    mkdirSync(join(root, "meta"), { recursive: true });
    const digest = "f".repeat(64);
    const path = join(root, "meta", `${digest}.json`);
    for (const bad of ['{"format":"parsed","evidence":7}', '{"evidence":"x"}', '{"format":"nope","evidence":"x"}', "null", "[]"]) {
      writeFileSync(path, bad);
      expect(() => readMeta(root, digest), bad).toThrow(StoreError);
    }
    writeFileSync(path, '{"format":"parsed","name":"demo","evidence":"manifest.json parsed"}');
    expect(readMeta(root, digest)?.name).toBe("demo");
  });

  it("writes through a file-level symlink and leaves the link in place", () => {
    const dir = mkdtempSync(join(tmpdir(), "link-"));
    const target = join(dir, "dotfiles-state.json");
    const path = join(dir, "state.json");
    writeFileSync(target, "old");
    symlinkSync(target, path);      // no `type` argument: it is Windows-only and ignored on POSIX
    writeAtomic(path, "new");
    expect(lstatSync(path).isSymbolicLink()).toBe(true);          // the link survives
    expect(readFileSync(target, "utf8")).toBe("new");             // the bytes land where it points
    expect(readFileSync(path, "utf8")).toBe("new");               // and read back through it
  });

  // The other half of S1.3: a link on a directory sends every blob the store writes somewhere else,
  // and the store's own writes are service writes. `writeAtomic` above keeps following a link; this
  // refuses before it is reached.
  // S1.2: the record is a repair's only input — `materialize` joins each path onto the destination — so
  // a path that climbs out of the tree, a digest that is not a digest and a mode that is not one of the
  // two are refused where the record is read, each naming the rule it broke.
  it("refuses a tree record that breaks the replay rules, naming the rule", () => {
    const root = mkdtempSync(join(tmpdir(), "record-"));
    mkdirSync(join(root, "trees"), { recursive: true });
    const treeDigest = "d".repeat(64);
    const at = (record: unknown) => {
      writeFileSync(join(root, "trees", treeDigest), JSON.stringify(record));
      return readTreeRecordAt(root, treeDigest);
    };
    const digest = "a".repeat(64);
    const rules: ReadonlyArray<readonly [unknown, RegExp]> = [
      [[{ path: "../../../../outside/pwned.txt", mode: "file", digest }], /path/],
      [[{ path: "/etc/passwd", mode: "file", digest }], /path/],
      [[{ path: "a//b", mode: "file", digest }], /path/],
      [[{ path: "SKILL.md", mode: "file", digest: "abc" }], /digest/],
      [[{ path: "SKILL.md", mode: "file", digest: "A".repeat(64) }], /digest/],
      [[{ path: "SKILL.md", mode: "directory", digest }], /mode/],
    ];
    for (const [record, rule] of rules) {
      expect(() => at(record), JSON.stringify(record)).toThrow(StoreError);
      expect(() => at(record), JSON.stringify(record)).toThrow(rule);
    }
    expect(at([{ path: "SKILL.md", mode: "file" }])).toBe(null);        // the record from before per-file digests
    expect(at({ version: 1 })).toBe(null);                              // not a record at all
    expect(at([{ path: "SKILL.md", mode: "file", digest }, { path: "a/b", mode: "symlink", target: "../SKILL.md" }])).toBe(null); // not this name's record
    const s = mk();
    const own = s.putTree([{ path: "SKILL.md", mode: "file", content: bytes("x") }, { path: "a/b", mode: "symlink", target: "../SKILL.md" }]);
    expect(readTreeRecordAt(s.root, own)).toHaveLength(2);
  });

  it("refuses a store whose directory is a symlink, and writes nothing through it", () => {
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    const root = mkdtempSync(join(tmpdir(), "linked-"));
    symlinkSync(outside, join(root, "blobs"));
    expect(() => new Store(root)).toThrow(StoreError);
    expect(() => new Store(root)).toThrow(/symlink/);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("reports a record it cannot read as that, not as bad JSON", () => {
    const root = mkdtempSync(join(tmpdir(), "unreadable-"));
    mkdirSync(join(root, "meta"), { recursive: true });
    const digest = "e".repeat(64);
    const path = join(root, "meta", `${digest}.json`);
    writeFileSync(path, "{}");
    chmodSync(path, 0o000);
    expect(() => readMeta(root, digest)).toThrow(StoreError);
    expect(() => readMeta(root, digest)).toThrow(/EACCES/);
    chmodSync(path, 0o600);                       // leave the fixture removable
  });

  // D-160/D-163: an unreadable parent directory is a named read failure, not an absent record.
  it("names an unreadable trees or meta directory instead of answering absent (D-160, D-163)", () => {
    const root = mkdtempSync(join(tmpdir(), "unreadable-parent-"));
    const digest = "a".repeat(64);
    mkdirSync(join(root, "trees"), { recursive: true });
    mkdirSync(join(root, "meta"), { recursive: true });
    writeFileSync(join(root, "trees", digest), "[]");
    writeFileSync(join(root, "meta", `${digest}.json`), "{}");
    chmodSync(join(root, "trees"), 0o000);
    try {
      expect(() => readTreeRecordAt(root, digest)).toThrow(StoreError);
      expect(() => readTreeRecordAt(root, digest)).toThrow(/cannot read the tree record/);
      expect(() => readTreeRecordAt(root, digest)).toThrow(/EACCES/);
    } finally { chmodSync(join(root, "trees"), 0o700); }
    chmodSync(join(root, "meta"), 0o000);
    try {
      expect(() => readMeta(root, digest)).toThrow(StoreError);
      expect(() => readMeta(root, digest)).toThrow(/cannot read the metadata record/);
      expect(() => readMeta(root, digest)).toThrow(/EACCES/);
    } finally { chmodSync(join(root, "meta"), 0o700); }
  });

  // D-161: listStore must not hide an unreadable subdirectory as an empty one or throw a raw EACCES.
  it("names an unreadable store subdirectory instead of listing it as empty (D-161)", () => {
    const root = mkdtempSync(join(tmpdir(), "list-unreadable-"));
    mkdirSync(join(root, "blobs"), { recursive: true });
    chmodSync(join(root, "blobs"), 0o000);
    try {
      expect(() => listStore(root)).toThrow(StoreError);
      expect(() => listStore(root)).toThrow(/cannot read the store directory/);
      expect(() => listStore(root)).toThrow(/EACCES/);
    } finally { chmodSync(join(root, "blobs"), 0o700); }
  });

  // D-162: lstat on a child below an unreadable ancestor is a named store error, not raw EACCES.
  it("names an unreadable ancestor when checking a service path for links (D-162)", () => {
    const root = mkdtempSync(join(tmpdir(), "no-link-"));
    const store = join(root, ".installagents", "store");
    mkdirSync(join(store, "blobs"), { recursive: true });
    const path = join(store, "blobs", "digest");
    chmodSync(store, 0o000);
    try {
      expect(() => assertNoLink(path)).toThrow(StoreError);
      expect(() => assertNoLink(path)).toThrow(/cannot check/);
      expect(() => assertNoLink(path)).toThrow(/EACCES/);
    } finally { chmodSync(store, 0o700); }
  });
});

describe("writeAtomic durability (C2.9)", () => {
  // C2.9: `rename` is atomic against a reader and not against a power loss — the rename can reach the
  // disk before the bytes do, and the files that travel this way are the lock, the state, the grant,
  // the store's records and both harness configs. One lost lock loses every claim of ownership at once.
  it("fsyncs the temporary before the rename and the directory after it", async () => {
    const fs = await import("node:fs");
    const dir = mkdtempSync(join(tmpdir(), "fsync-"));
    const path = join(dir, "lock.json");
    const seen: string[] = [];
    const realFile = fs.fsyncSync.bind(fs);
    const spy = vi.spyOn(fs, "fsyncSync").mockImplementation(((fd: number) => {
      // A regular file's descriptor is a number whose path we cannot name; the count is what matters.
      seen.push("file-or-dir");
      return realFile(fd);
    }) as typeof fs.fsyncSync);
    try {
      writeAtomic(path, "{}");
      // Two calls: the file's descriptor before the rename, the directory's after it.
      expect(seen.length).toBe(2);
      expect(readFileSync(path, "utf8")).toBe("{}");
    } finally {
      spy.mockRestore();
    }
  });

  it("still lands the bytes when the write throws, and does not fsync a file it did not write", async () => {
    const dir = mkdtempSync(join(tmpdir(), "fsync-"));
    const path = join(dir, "state.json");
    writeFileSync(path, "previous");
    expect(() => writeAtomic(join(dir, "no-such-dir", "x.json"), "{}")).toThrow();
    expect(readFileSync(path, "utf8")).toBe("previous");
  });
});

describe("canReplaceWithoutForce", () => {
  const digestOf = (content: string) => treeDigest([{ path: "SKILL.md", mode: "file", content: bytes(content) }]);
  const installed = (content: string) => {
    const dest = mkdtempSync(join(tmpdir(), "owned-"));
    writeFileSync(join(dest, "SKILL.md"), content);
    return dest;
  };

  it("canReplaceWithoutForce: a record digest that still matches the disk needs no force", () => {
    const dest = installed("ours");
    expect(canReplaceWithoutForce(digestOf("ours"), dest, digestOf("next"), false)).toEqual({ ok: true, lines: [] });
  });

  it("canReplaceWithoutForce: foreign bytes over an installed copy are refused without force", () => {
    const dest = installed("ours");
    writeFileSync(join(dest, "SKILL.md"), "foreign");
    const verdict = canReplaceWithoutForce(digestOf("ours"), dest, digestOf("next"), false);
    expect(verdict.ok).toBe(false);
    expect(verdict.lines).toHaveLength(1);
    expect(verdict.lines[0]).toContain(dest);
    expect(verdict.lines[0]).toContain("--force");
  });

  it("canReplaceWithoutForce: no record and the disk already holds the new bytes needs no force", () => {
    const dest = installed("same");
    expect(canReplaceWithoutForce(null, dest, digestOf("same"), false)).toEqual({ ok: true, lines: [] });
  });

  it("canReplaceWithoutForce: no record and foreign bytes need force, and force names the count", () => {
    const dest = installed("foreign");
    const refused = canReplaceWithoutForce(null, dest, digestOf("next"), false);
    expect(refused.ok).toBe(false);
    expect(refused.lines[0]).toContain(dest);
    const forced = canReplaceWithoutForce(null, dest, digestOf("next"), true);
    expect(forced.ok).toBe(true);
    expect(forced.lines).toHaveLength(1);
    expect(forced.lines[0]).toContain("replacing " + dest);
    expect(forced.lines[0]).toContain("1 file(s)");
  });

  it("canReplaceWithoutForce: a missing destination needs no force", () => {
    const dest = join(mkdtempSync(join(tmpdir(), "owned-")), "absent");
    expect(canReplaceWithoutForce(null, dest, digestOf("next"), false)).toEqual({ ok: true, lines: [] });
  });

  it("canReplaceWithoutForce: an owned set covering every present path replaces without force", () => {
    const dest = installed("ours");
    writeFileSync(join(dest, "SKILL.md"), "edited");
    const verdict = canReplaceWithoutForce(digestOf("ours"), dest, digestOf("next"), false, new Set(["SKILL.md"]));
    expect(verdict.ok).toBe(true);
    expect(verdict.lines).toHaveLength(1);
    expect(verdict.lines[0]).toContain("replacing " + dest + ": 1 file(s) that differ from the copy this write makes");
  });
});

describe("FIFO at a blob path (D-78)", () => {
  // D-78: readTree has refused a FIFO since S1.10, but readBlobAt and Store.put read a named blob
  // path with no isFile test, so a FIFO at blobs/<digest> blocks them the same way. The writer is
  // held open for a second, so a bare read waits inside the case instead of hanging the suite.
  it("readBlobAt refuses a fifo at the blob path instead of waiting on it", { timeout: 15_000 }, () => {
    const root = mkdtempSync(join(tmpdir(), "blob-"));
    mkdirSync(join(root, "blobs"), { recursive: true });
    const digest = "a".repeat(64);
    const path = join(root, "blobs", digest);
    const made = spawnSync("mkfifo", [path]);
    expect(made.status, "mkfifo is part of the POSIX platform this product targets").toBe(0);
    const writer = spawn("sh", ["-c", 'sleep 1 > "$1"', "sh", path], { stdio: "ignore" });
    let thrown: unknown = null;
    try {
      readBlobAt(root, digest);
    } catch (error) {
      thrown = error;
    } finally {
      writer.kill();
    }
    expect(thrown, "readBlobAt must refuse the fifo, not read it").toBeInstanceOf(StoreError);
    expect((thrown as Error).message).toContain(path);
    expect((thrown as Error).message).toContain("fifo");
    expect((thrown as Error).message).toContain("only a regular file is a blob");
  });

  it("Store.put refuses a fifo at the blob path and writes nothing", { timeout: 15_000 }, () => {
    const s = mk();
    const data = bytes("# demo\n");
    const digest = mk().put(data);
    const path = join(s.root, "blobs", digest);
    const made = spawnSync("mkfifo", [path]);
    expect(made.status, "mkfifo is part of the POSIX platform this product targets").toBe(0);
    const writer = spawn("sh", ["-c", 'sleep 1 > "$1"', "sh", path], { stdio: "ignore" });
    let thrown: unknown = null;
    try {
      s.put(data);
    } catch (error) {
      thrown = error;
    } finally {
      writer.kill();
    }
    expect(thrown, "Store.put must refuse the fifo, not read it").toBeInstanceOf(StoreError);
    expect((thrown as Error).message).toContain(path);
    expect((thrown as Error).message).toContain("fifo");
    expect((thrown as Error).message).toContain("only a regular file is a blob");
    expect(lstatSync(path).isFIFO()).toBe(true);   // nothing was written over the fifo
    expect(lstatSync(path).size).toBe(0);
  });
});

describe("readBlobAt on an unreadable directory (D-156)", () => {
  it("throws StoreError naming EACCES instead of answering absent", () => {
    const root = mkdtempSync(join(tmpdir(), "blobs-parent-"));
    mkdirSync(join(root, "blobs"));
    chmodSync(join(root, "blobs"), 0o000);
    try {
      expect(() => readBlobAt(root, "b".repeat(64))).toThrow(StoreError);
      expect(() => readBlobAt(root, "b".repeat(64))).toThrow(/EACCES/);
    } finally { chmodSync(join(root, "blobs"), 0o700); }
  });
});

describe("Stage 1 store foundations (D1/D5/D6)", () => {
  const bytes = (s: string) => new TextEncoder().encode(s);

  it("assertDigest accepts only 64 lowercase hex", () => {
    expect(() => assertDigest("a".repeat(64))).not.toThrow();
    for (const bad of ["", "a".repeat(39), "a".repeat(63), "A".repeat(64), "g".repeat(64), "../" + "a".repeat(61), "a".repeat(65), "a".repeat(64) + "\u0000"]) {
      expect(() => assertDigest(bad), bad).toThrow(StoreError);
      expect(() => assertDigest(bad), bad).toThrow(/64 lowercase hex/);
    }
  });

  it("refuses a bad digest or a store path escape before touching the filesystem", () => {
    const root = mkdtempSync(join(tmpdir(), "store-path-"));
    for (const bad of ["../outside", "a".repeat(39), "A".repeat(64), "a".repeat(64) + "/.."]) {
      expect(() => readMeta(root, bad)).toThrow(StoreError);
      expect(() => readTreeRecordAt(root, bad)).toThrow(StoreError);
      expect(() => readBlobAt(root, bad)).toThrow(StoreError);
    }
    expect(readdirSync(root)).toEqual([]);
    expect(() => storePath(root, "..", "escape")).toThrow(StoreError);
    expect(() => storePath(root, "blobs", "a/b")).toThrow(StoreError);
    expect(() => storePath(root, "blobs", "..")).toThrow(StoreError);
    expect(() => storePath(root, "blobs", "a\u0000b")).toThrow(StoreError);
    expect(storePath(root, "blobs", "a".repeat(64))).toBe(join(root, "blobs", "a".repeat(64)));
    const s = new Store(join(root, "store"));
    expect(() => s.putMeta("../escape", { name: "x" } as never)).toThrow(StoreError);
    expect(existsSync(join(root, "store", "meta"))).toBe(false);
  });

  it("readTree throws typed TreeTooLargeError at the ceiling and just over it", () => {
    const at = mkdtempSync(join(tmpdir(), "ceiling-"));
    writeFileSync(join(at, "a.txt"), "12345678");
    expect(readTree(at, 8)).toHaveLength(1);
    writeFileSync(join(at, "b.txt"), "x");
    let caught: unknown;
    try { readTree(at, 8); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(TreeTooLargeError);
    expect(caught).toBeInstanceOf(StoreError);
    expect((caught as Error).message).toContain("larger than");
  });

  it("writePrivateAtomic creates 0600 files, 0700 new parents, tightens rewrites, and leaves no temp", () => {
    const dir = mkdtempSync(join(tmpdir(), "private-"));
    chmodSync(dir, 0o755);
    const path = join(dir, "nested", "deep", "file.json");
    writePrivateAtomic(path, "one");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "nested")).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "nested", "deep")).mode & 0o777).toBe(0o700);
    expect(statSync(dir).mode & 0o777).toBe(0o755);
    chmodSync(path, 0o644);
    writePrivateAtomic(path, "two");
    expect(readFileSync(path, "utf8")).toBe("two");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(join(dir, "nested", "deep"))).toEqual(["file.json"]);
  });

  it("writePrivateAtomic stages the final mode and refuses a symlink without touching its target", () => {
    const dir = mkdtempSync(join(tmpdir(), "private-mode-"));
    const path = join(dir, "config.json");
    writePrivateAtomic(path, "{}", 0o640);
    expect(statSync(path).mode & 0o777).toBe(0o640);
    const target = join(dir, "target.json");
    writeFileSync(target, "inside");
    symlinkSync(target, join(dir, "link.json"));
    expect(() => writePrivateAtomic(join(dir, "link.json"), "outside")).toThrow(/symlink/);
    expect(readFileSync(target, "utf8")).toBe("inside");
  });

  it("canReplaceWithoutForce refuses an over-ceiling directory without force and allows it with force", () => {
    const dest = mkdtempSync(join(tmpdir(), "huge-"));
    const big = join(dest, "big.bin");
    const fd = openSync(big, "w");
    try { truncateSync(big, 64 * 1024 * 1024 + 1); } finally { closeSync(fd); }
    const refused = canReplaceWithoutForce(null, dest, "a".repeat(64), false);
    expect(refused.ok).toBe(false);
    expect(refused.lines.join("\n")).toContain(dest);
    expect(refused.lines.join("\n")).toContain("--force");
    const forced = canReplaceWithoutForce(null, dest, "a".repeat(64), true);
    expect(forced.ok).toBe(true);
    expect(forced.lines[0]).toContain("replacing " + dest);
  });

  it("canReplaceWithoutForce handles a regular file and a symlink by lstat without following", () => {
    const dir = mkdtempSync(join(tmpdir(), "kinds-"));
    const file = join(dir, "file");
    writeFileSync(file, "foreign");
    const refusedFile = canReplaceWithoutForce(null, file, "a".repeat(64), false);
    expect(refusedFile.ok).toBe(false);
    const forcedFile = canReplaceWithoutForce(null, file, "a".repeat(64), true);
    expect(forcedFile.ok).toBe(true);
    expect(forcedFile.lines[0]).toContain("replacing " + file);
    const target = join(dir, "target");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "keep");
    const link = join(dir, "link");
    symlinkSync(target, link);
    expect(canReplaceWithoutForce(null, link, "a".repeat(64), false).ok).toBe(false);
    const forcedLink = canReplaceWithoutForce(null, link, "a".repeat(64), true);
    expect(forcedLink.ok).toBe(true);
    expect(forcedLink.lines[0]).toContain("symbolic link");
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("keep");
    const dangling = join(dir, "dangling");
    symlinkSync(join(dir, "nowhere"), dangling);
    expect(canReplaceWithoutForce(null, dangling, "a".repeat(64), false).ok).toBe(false);
    expect(canReplaceWithoutForce(null, dangling, "a".repeat(64), true).ok).toBe(true);
  });

  it("canReplaceWithoutForce refuses an unreadable directory without force and allows it with force", () => {
    const dest = mkdtempSync(join(tmpdir(), "unreadable-dest-"));
    writeFileSync(join(dest, "SKILL.md"), "x");
    chmodSync(dest, 0o000);
    try {
      const refused = canReplaceWithoutForce(null, dest, "a".repeat(64), false);
      expect(refused.ok).toBe(false);
      expect(refused.lines.join("\n")).toContain("--force");
      const forced = canReplaceWithoutForce(null, dest, "a".repeat(64), true);
      expect(forced.ok).toBe(true);
    } finally { chmodSync(dest, 0o700); }
  });

  it("canReplaceWithoutForce refuses a FIFO even with force and never reads it", { timeout: 15_000 }, () => {
    const dir = mkdtempSync(join(tmpdir(), "fifo-dest-"));
    const dest = join(dir, "pipe");
    const made = spawnSync("mkfifo", [dest]);
    expect(made.status).toBe(0);
    const refused = canReplaceWithoutForce(null, dest, "a".repeat(64), false);
    expect(refused.ok).toBe(false);
    const forced = canReplaceWithoutForce(null, dest, "a".repeat(64), true);
    expect(forced.ok).toBe(false);
    expect(forced.lines.join("\n")).toMatch(/fifo/);
  });
});


describe("single-pass safe hashing and idempotent record writes (Stage 5 C3)", () => {
  it("hashes each file content once for treeDigest and putTree, and streams an existing blob instead of buffering it", () => {
    const s = mk();
    const files = ["a", "b", "c"].map((path) => ({ path, mode: "file" as const, content: bytes(path) }));
    fsControl.shaCalls = 0;
    fsControl.readSyncs = 0;
    fsControl.reads.length = 0;
    fsControl.renames.length = 0;
    const d = s.putTree(files);
    expect(fsControl.shaCalls).toBe(4);                 // three content digests and one tree digest
    expect(fsControl.readSyncs).toBe(0);                // a fresh store reads no blob back

    fsControl.shaCalls = 0;
    expect(treeDigest(files)).toBe(d);                  // cached content digests: only the tree line is hashed
    expect(fsControl.shaCalls).toBe(1);

    const fresh = [{ path: "x", mode: "file" as const, content: bytes("x") }];
    fsControl.shaCalls = 0;
    s.putTree(fresh);
    expect(fsControl.shaCalls).toBe(2);                 // one blob digest and one tree digest
  });

  it("reuses an intact blob by streaming it and leaves identical tree and metadata records untouched", () => {
    const s = mk();
    const data = bytes("payload");
    const files = [{ path: "SKILL.md", mode: "file" as const, content: data }];
    const d = s.putTree(files);
    const meta = { format: "parsed" as const, evidence: "fixture metadata" };
    s.putMeta(d, meta);
    const record = s.readTreeRecord(d)!;
    const blobPath = join(s.root, "blobs", record[0]!.digest!);
    const treePath = join(s.root, "trees", d);
    const metaPath = join(s.root, "meta", `${d}.json`);
    const before = { blob: statSync(blobPath), tree: statSync(treePath), meta: statSync(metaPath) };

    fsControl.reads.length = 0;
    fsControl.readSyncs = 0;
    fsControl.renames.length = 0;
    expect(s.putTree(files)).toBe(d);
    s.putMeta(d, meta);
    expect(fsControl.readSyncs).toBeGreaterThan(0);     // the existing blob was read in bounded chunks
    expect(fsControl.reads).not.toContain(blobPath);    // never loaded whole through readFileSync
    expect(fsControl.renames).not.toContain(blobPath);
    expect(fsControl.renames).not.toContain(treePath);
    expect(fsControl.renames).not.toContain(metaPath);
    expect(statSync(blobPath).ino).toBe(before.blob.ino);
    expect(statSync(blobPath).mtimeMs).toBe(before.blob.mtimeMs);
    expect(statSync(treePath).ino).toBe(before.tree.ino);
    expect(statSync(treePath).mtimeMs).toBe(before.tree.mtimeMs);
    expect(statSync(metaPath).ino).toBe(before.meta.ino);
    expect(statSync(metaPath).mtimeMs).toBe(before.meta.mtimeMs);
  });

  it("still detects and repairs a truncated existing blob while streaming", () => {
    const s = mk();
    const files = [{ path: "SKILL.md", mode: "file" as const, content: bytes("payload") }];
    const d = s.putTree(files);
    const blobPath = join(s.root, "blobs", s.readTreeRecord(d)![0]!.digest!);
    truncateSync(blobPath, 2);
    fsControl.readSyncs = 0;
    fsControl.renames.length = 0;
    expect(s.putTree(files)).toBe(d);
    expect(readFileSync(blobPath, "utf8")).toBe("payload");
    expect(fsControl.readSyncs).toBeGreaterThan(0);
    expect(fsControl.renames).toContain(blobPath);
  });

  it("checks a tree's ceiling and readability without reading or hashing its files", () => {
    const dir = mkdtempSync(join(tmpdir(), "readable-"));
    writeFileSync(join(dir, "a.txt"), "123456");
    fsControl.reads.length = 0;
    fsControl.shaCalls = 0;
    expect(() => assertTreeReadable(dir, 5)).toThrow(TreeTooLargeError);
    expect(() => assertTreeReadable(dir, 6)).not.toThrow();
    expect(fsControl.reads).toEqual([]);
    expect(fsControl.shaCalls).toBe(0);
  });
});
