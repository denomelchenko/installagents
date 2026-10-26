import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../src/store.js";

const mk = () => new Store(mkdtempSync(join(tmpdir(), "store-")));
const bytes = (s: string) => new TextEncoder().encode(s);

describe("Store", () => {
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
});
