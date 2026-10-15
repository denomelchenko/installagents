import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createHash } from "node:crypto";
import type { Adapter, InstallTarget } from "./adapter.js";

export type RowState = "symlink" | "copy" | "missing" | "drift";
export interface MatrixRow { name: string; harness: string; path: string; state: RowState; origin: "hub" | "foreign" }
export interface LockLike { entries: { name: string; digest: string; targets: string[] }[] }

/** Digest of a materialised directory: symlinks contribute an empty blob and are never followed. */
export function dirDigest(path: string, realPath?: string): string {
  const target = realPath ?? path;
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, entry.name);
      if (entry.isSymbolicLink()) files.push(`${relative(target, p)}\u0000symlink\u0000`);
      else if (entry.isDirectory()) walk(p);
      else files.push(`${relative(target, p)}\u0000file\u0000${createHash("sha256").update(readFileSync(p)).digest("hex")}`);
    }
  };
  walk(target);
  return createHash("sha256").update(files.join("\n")).digest("hex");
}

export function buildMatrix(adapters: readonly Adapter[], opts: { home: string; projectRoot?: string; lock: LockLike | null }): MatrixRow[] {
  const rows: MatrixRow[] = [];
  const scopeOpts = { home: opts.home, ...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}) };
  for (const adapter of adapters) {
    for (const scope of ["user", "project"] as const) {
      for (const target of adapter.targets(scope, scopeOpts) as InstallTarget[]) {
        if (!existsSync(target.base)) continue;
        for (const name of readdirSync(target.base).sort()) {
          const path = join(target.base, name);
          const entry = opts.lock?.entries.find((e) => e.name === name && e.targets.includes(adapter.id));
          const isLink = lstatSync(path).isSymbolicLink();
          const state: RowState = isLink
            ? "symlink"
            : !entry
              ? "copy"
              : dirDigest(path) === entry.digest
                ? "copy"
                : "drift";
          rows.push({ name, harness: adapter.id, path, state, origin: entry ? "hub" : "foreign" });
        }
      }
    }
  }
  for (const entry of opts.lock?.entries ?? []) {
    for (const harness of entry.targets) {
      if (!rows.some((r) => r.name === entry.name && r.harness === harness)) {
        const adapter = adapters.find((a) => a.id === harness);
        if (adapter) rows.push({ name: entry.name, harness, path: "", state: "missing", origin: "hub" });
      }
    }
  }
  return rows;
}
