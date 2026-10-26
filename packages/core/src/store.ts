import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";

export type Digest = string;
export type TreeFile = { path: string; mode: "file" | "symlink"; content?: Uint8Array; target?: string };

const sha256 = (b: Uint8Array): Digest => createHash("sha256").update(b).digest("hex");

/**
 * The one tree reader. A link is recorded as a link with its target and never followed, so the bytes
 * a link points at are not what an install copies (finding 4).
 */
export function readTree(dir: string): TreeFile[] {
  const files: TreeFile[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(current, entry.name);
      const path = relative(dir, p);
      if (entry.isDirectory()) walk(p);
      else if (entry.isSymbolicLink()) files.push({ path, mode: "symlink", target: readlinkSync(p) });
      else files.push({ path, mode: "file", content: new Uint8Array(readFileSync(p)) });
    }
  };
  walk(dir);
  return files;
}

/** One digest for a tree, used by install and by every reader of the installed copy. */
export function treeDigest(files: TreeFile[]): Digest {
  const lines = [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${f.mode}\u0000${f.mode === "symlink" ? (f.target ?? "") : sha256(f.content ?? new Uint8Array())}\n`)
    .join("");
  return sha256(new TextEncoder().encode(lines));
}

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

  /** Delegates to the one digest above, so an install and a verify hash the same preimage. */
  treeDigest(files: TreeFile[]): Digest { return treeDigest(files); }
  putTree(files: TreeFile[]): Digest {
    for (const f of files) if (f.mode === "file") this.put(f.content ?? new Uint8Array());
    const d = this.treeDigest(files);
    if (!existsSync(join(this.root, "trees", d))) writeFileSync(join(this.root, "trees", d), JSON.stringify(files.map((f) => ({ ...f, content: undefined }))));
    return d;
  }
}
