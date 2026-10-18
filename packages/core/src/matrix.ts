import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import type { Adapter, Conformance, InstallTarget } from "./adapter.js";

export type RowState = "symlink" | "copy" | "missing" | "drift";
export interface MatrixRow {
  name: string; harness: string; path: string; state: RowState; origin: "hub" | "foreign";
  /**
   * What the row's harness declares, carried from its adapter so a surface can label it honestly
   * (queue OP-1). Data beside the row, never a column: docs/DESIGN.md 8.2 fixes the installed
   * table's five columns, and this one is not among them. Optional because a `MatrixRow` is also
   * written by hand in fixtures outside this package, and requiring it would force edits there for
   * a field those rows are not displaying.
   */
  conformance?: Conformance;
}
export interface LockLike { entries: { name: string; digest: string; targets: string[] }[] }

/** Byte-identical to Store.treeDigest: sorted paths, "path\0mode\0sha\n" joined from empty string. */
export function dirDigest(path: string): string {
  const lines: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(dir, entry.name);
      if (entry.isSymbolicLink()) lines.push(`${relative(path, p)}\u0000symlink\u0000\n`);
      else if (entry.isDirectory()) walk(p);
      else lines.push(`${relative(path, p)}\u0000file\u0000${createHash("sha256").update(readFileSync(p)).digest("hex")}\n`);
    }
  };
  walk(path);
  return createHash("sha256").update(lines.join("")).digest("hex");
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
          const isLink = lstatSync(path).isSymbolicLink();
          const digest = isLink ? null : dirDigest(path);
          // Ownership is by NAME (the lock records intent) and health by DIGEST:
          // a shared base (.agents/skills) makes our bytes visible to several harnesses,
          // and changed bytes must read as drift, not as a foreign artifact.
          const entry = opts.lock?.entries.find((e) => e.name === name);
          const state: RowState = isLink ? "symlink" : !entry ? "copy" : digest === entry.digest ? "copy" : "drift";
          rows.push({ name, harness: adapter.id, path, state, origin: entry ? "hub" : "foreign", conformance: adapter.conformance });
        }
      }
    }
  }
  for (const entry of opts.lock?.entries ?? []) {
    for (const harness of entry.targets) {
      if (!rows.some((r) => r.name === entry.name && r.harness === harness)) {
        const adapter = adapters.find((a) => a.id === harness);
        if (adapter) rows.push({ name: entry.name, harness, path: "", state: "missing", origin: "hub", conformance: adapter.conformance });
      }
    }
  }
  return rows;
}
