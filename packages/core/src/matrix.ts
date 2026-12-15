import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { Adapter, Conformance, InstallTarget, Scope } from "./adapter.js";
import { readConfigEntries, sameJson } from "./config.js";
import type { LockEntry } from "./lock.js";
import { readStoredServer, UnreadableBlobError } from "./manifest.js";
import { ownership, type UserState } from "./state.js";
import { StoreError, specialKind, readTree, TREE_CEILING, treeDigest } from "./store.js";

/**
 * Every state a row can carry, in the type's own order, and the type read off the list: a surface
 * that counts states iterates this, so no state can be added to the type and missed by a summary
 * (D-59, S1.13).
 */
export const ROW_STATES = ["symlink", "copy", "missing", "drift", "unreadable"] as const;
export type RowState = (typeof ROW_STATES)[number];

/**
 * D-59: what counts as a failing row. One predicate instead of six copies of
 * `state === "drift" || state === "missing"`, so a new state cannot be added to the type and forgotten by a
 * surface — which is what an unreadable row would otherwise be.
 */
export const failingState = (state: RowState): boolean => state !== "symlink" && state !== "copy";
export interface MatrixRow {
  name: string; harness: string; path: string; state: RowState; origin: "hub" | "foreign";
  /**
   * Why this row cannot be proven — the store's own sentence, printed verbatim (D-59). Present only on an
   * `unreadable` row, so a surface never has to invent a reason for one.
   */
  reason?: string;
  /**
   * The root the row was read under. `buildMatrix` always sets it; it is optional for the same
   * reason `conformance` is — a `MatrixRow` is also written by hand in fixtures outside this package,
   * and requiring it there would force edits for a field those rows are not displaying.
   */
  scope?: Scope;
  /**
   * What the row's harness declares, carried from its adapter so a surface can label it honestly
   * (queue OP-1). Data beside the row, never a column: docs/DESIGN.md 8.2 fixes the installed
   * table's five columns, and this one is not among them. Optional because a `MatrixRow` is also
   * written by hand in fixtures outside this package, and requiring it would force edits there for
   * a field those rows are not displaying.
   */
  conformance?: Conformance;
  /**
   * What the lock holds this name as. Data beside the row like `conformance`: an MCP entry is one
   * more artifact row, not a new column (docs/DESIGN.md 8.2).
   */
  kind?: LockEntry["kind"];
  /**
   * buildMatrix sets it only where ownership is hub AND the disk digest matches the lock
   * digest: the row a bare repair may replace. Absent on every other row buildMatrix emits,
   * and on hand-built rows, so a surface must not read absence as proof.
   */
  proven?: boolean;
}
export interface LockLike { entries: { name: string; digest: string; targets: string[]; kind?: LockEntry["kind"] }[] }

/** Whether the dated state holds any record — intent or committed — for a destination. */
const hasRecord = (state: UserState | null, path: string): boolean => state?.records.some((r) => r.target === path) ?? false;

export function buildMatrix(
  adapters: readonly Adapter[],
  opts: {
    home: string;
    projectRoot?: string;
    locks: { user: LockLike | null; project: LockLike | null };
    states?: { user: UserState | null; project: UserState | null };
  },
): MatrixRow[] {
  const rows: MatrixRow[] = [];
  const scopeOpts = { home: opts.home, ...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}) };
  for (const adapter of adapters) {
    for (const scope of ["user", "project"] as const) {
      // Both roots are read on every call: a project install is an install, and a matrix built from
      // the home lock alone made it invisible to a plain `verify` (finding 6).
      const lock = opts.locks[scope];
      const dated = opts.states?.[scope] ?? null;
      for (const target of adapter.targets(scope, scopeOpts) as InstallTarget[]) {
        if (!existsSync(target.base)) continue;
        let names: string[];
        try {
          names = readdirSync(target.base).sort();
        } catch (error) {
          // A base the hub cannot read is the same fact as a tree it cannot read: one named error,
          // which is what every caller already turns into a sentence.
          const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
          throw new StoreError(`cannot read the base at ${target.base}: ${cause}`);
        }
        for (const name of names) {
          const path = join(target.base, name);
          const stat = lstatSync(path);
          const isLink = stat.isSymbolicLink();
          // A base is shared with the harness that owns it, so a plain file beside the artifacts is
          // not one: `~/.agents/skills` carries a sources note, and reading it as a tree crashed
          // every verb that builds the matrix. Anything else that is not a directory or a link — a
          // fifo, a socket, a device — cannot be read, and skipping it was the one answer `list` may
          // not give: it reported nothing where the base holds something unreadable (S1.10).
          if (!isLink && !stat.isDirectory()) {
            if (!stat.isFile()) {
              rows.push({ name, harness: adapter.id, path, state: "unreadable", origin: ownership(dated, path) === "hub" ? "hub" : "foreign", scope, reason: `cannot read ${path}: it is a ${specialKind(stat)}, and only a directory or a link is an artifact`, conformance: adapter.conformance });
            }
            continue;
          }
          // D-59: bounded, and the failure lands on the row. One directory the hub cannot read (over the
          // ceiling, or a permission it does not have) used to throw out of `buildMatrix` and remove the
          // whole view, including rows that were perfectly readable.
          let digest: string | null = null;
          let reason: string | undefined;
          if (!isLink) {
            try {
              digest = treeDigest(readTree(path, TREE_CEILING));
            } catch (error) {
              if (!(error instanceof StoreError)) throw error;
              reason = error.message;
            }
          }
          // Ownership is by DESTINATION (the state) and health by DIGEST: a shared base
          // (.agents/skills) makes our bytes visible to several harnesses, a same-name directory the
          // hub never wrote there is somebody else's (finding 7), and changed bytes must read as
          // drift, not as a foreign artifact.
          const entry = lock?.entries.find((e) => e.name === name);
          // Rule 25: an install made before the state existed has no record, so its bytes matching
          // the lock are the evidence that the destination is ours — reconciled on read, never written.
          const owned = ownership(dated, path) === "hub" || (!hasRecord(dated, path) && !!entry && digest === entry.digest);
          // A link at a destination the lock names is not the hub's work: install writes copies, so a
          // link there is a swap. It reads as drift, never as a healthy third state (finding 3).
          const link = entry ? "drift" : "symlink";
          const state: RowState =
            reason !== undefined
              ? "unreadable"
              : lstatSync(path).isSymbolicLink()
                ? link
                : !entry
                  ? "copy"
                  : digest === entry.digest
                    ? "copy"
                    : "drift";
          rows.push({ name, harness: adapter.id, path, state, origin: owned ? "hub" : "foreign", scope, ...(reason ? { reason } : {}), ...(owned && entry && digest === entry.digest ? { proven: true } : {}), conformance: adapter.conformance, kind: entry?.kind });
        }
      }
    }
  }
  // Config entries are rows too: the file is read, never readdir'd, and the store's copy of the
  // manifest is the only thing that can say an entry still matches what the hub wrote.
  for (const adapter of adapters) {
    for (const scope of ["user", "project"] as const) {
      const site = adapter.config?.(scope, scopeOpts);
      if (!site) continue;
      const lock = opts.locks[scope];
      const storeRoot = join(scope === "user" ? opts.home : (opts.projectRoot ?? process.cwd()), ".installagents", "store");
      const entries = readConfigEntries({ file: site.file, format: site.format, key: site.key });
      for (const [name, value] of Object.entries(entries)) {
        const owned = lock?.entries.find((e) => e.name === name && e.targets.includes(adapter.id));
        const hub = owned?.kind === "mcp_server";
        // D-152: a blob the store cannot read is one unreadable row, not an abort of the whole matrix.
        let server: ReturnType<typeof readStoredServer> = null;
        let reason: string | undefined;
        if (hub) {
          try { server = readStoredServer(storeRoot, owned.digest); } catch (error) {
            if (!(error instanceof UnreadableBlobError)) throw error;   // a damaged tree record still aborts, named
            reason = error.message;
          }
        }
        const state: RowState = !hub ? "copy" : reason ? "unreadable" : server && sameJson(site.entry(server), value) ? "copy" : "drift";
        rows.push({ name, harness: adapter.id, path: site.file, state, origin: hub ? "hub" : "foreign", scope, conformance: adapter.conformance, kind: hub ? "mcp_server" : undefined, ...(reason ? { reason } : {}) });
      }
    }
  }
  for (const scope of ["user", "project"] as const) {
    for (const entry of opts.locks[scope]?.entries ?? []) {
      for (const harness of entry.targets) {
        // The scope is part of the key: a name installed in both roots is two rows, and a missing
        // row belongs to the lock that named it, not to whichever row was seen first. The kind is
        // part of it too: a foreign config entry cannot hide a missing skill of the same name.
        if (!rows.some((r) => r.name === entry.name && r.harness === harness && r.scope === scope && r.kind === entry.kind)) {
          const adapter = adapters.find((a) => a.id === harness);
          if (adapter) rows.push({ name: entry.name, harness, path: "", state: "missing", origin: "hub", scope, conformance: adapter.conformance, kind: entry.kind });
        }
      }
    }
  }
  return rows;
}
