import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export type Digest = string;
export type TreeFile = { path: string; mode: "file" | "symlink"; content?: Uint8Array; target?: string };

const sha256 = (b: Uint8Array): Digest => createHash("sha256").update(b).digest("hex");

export class Store {
  readonly root: string;
  constructor(root: string) {
    this.root = root;
    mkdirSync(join(root, "blobs"), { recursive: true });
    mkdirSync(join(root, "trees"), { recursive: true });
  }
  private blobPath(d: Digest): string { return join(this.root, "blobs", d); }
  put(bytes: Uint8Array): Digest {
    const d = sha256(bytes);
    if (!existsSync(this.blobPath(d))) writeFileSync(this.blobPath(d), bytes);
    return d;
  }
  get(d: Digest): Uint8Array | null { return existsSync(this.blobPath(d)) ? new Uint8Array(readFileSync(this.blobPath(d))) : null; }
  has(d: Digest): boolean { return existsSync(this.blobPath(d)); }

  /** Symlinks are recorded by path and contribute an EMPTY blob: the link is never followed. */
  treeDigest(files: TreeFile[]): Digest {
    const lines = [...files]
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
      .map((f) => `${f.path}\u0000${f.mode}\u0000${f.mode === "symlink" ? "" : sha256(f.content ?? new Uint8Array())}\n`)
      .join("");
    return sha256(new TextEncoder().encode(lines));
  }
  putTree(files: TreeFile[]): Digest {
    for (const f of files) if (f.mode === "file") this.put(f.content ?? new Uint8Array());
    const d = this.treeDigest(files);
    if (!existsSync(join(this.root, "trees", d))) writeFileSync(join(this.root, "trees", d), JSON.stringify(files.map((f) => ({ ...f, content: undefined }))));
    return d;
  }
}
