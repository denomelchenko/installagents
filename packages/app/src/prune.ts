import { existsSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { listStore, readTreeRecordAt } from "../../core/src/store.js";
import { withWriterLock } from "../../core/src/writerlock.js";
import type { Scope } from "../../core/src/adapter.js";
import { EXIT, type UseCaseResult } from "./result.js";
import { lockPath, stateRoot, type Context } from "./context.js";

/**
 * Pruning the stores (1.2): the versions nothing names any more. The reference set is both
 * locks even when only one store is visited, and the deletes run behind the writer locks,
 * user scope before project scope (1.1). A preview — no confirmation — deletes nothing and
 * says what it would delete.
 */
export interface PruneRequest {
  scope: Scope | "all";
  confirmed: boolean;
}

export interface PruneData {
  files: number;
  bytes: number;
}

export async function pruneUseCase(ctx: Context, request: PruneRequest): Promise<UseCaseResult<PruneData>> {
  const { deps } = ctx;
  const done = (exit: number, data: PruneData): UseCaseResult<PruneData> => ({ exit, lines: ctx.lines, data });
  if (!ctx.locks) return done(EXIT.needsHuman, { files: 0, bytes: 0 });
  // The store keeps a version nothing names any more, and no read path will ever ask for it:
  // `repair` and `replay` resolve a digest only out of a lock. A digest one scope's lock still
  // names is reachable from the other root's readers (`meta` is read in both), so the reference
  // set is both locks even when only one store is visited.
  const visited: Scope[] = request.scope === "all" ? ["user", "project"] : [request.scope];
  // A store that does not exist holds nothing and its lock file lives under the state root, so
  // taking that lock would write a directory into a home a preview promised to leave alone.
  const stores = visited.filter((which) => existsSync(join(stateRoot(deps, which), "store")));
  const run = async (): Promise<UseCaseResult<PruneData>> => {
    // Re-read behind the lock: an install that finished since the top of the verb has named a
    // digest this prune would otherwise delete.
    const user = ctx.readLockOrRefuse("user");
    const project = ctx.readLockOrRefuse("project");
    if (!user || !project) return done(EXIT.needsHuman, { files: 0, bytes: 0 });
    const named = new Set([...user.entries, ...project.entries].map((e) => e.digest));
    const records: string[] = []; // trees and meta: what no lock names
    const blobs: string[] = []; // blobs: what no readable tree a lock names names
    let unreadable: string | null = null;
    for (const which of stores) {
      const root = join(stateRoot(deps, which), "store");
      const held = listStore(root);
      const own = (which === "user" ? user : project).entries.map((e) => e.digest);
      const readable = new Set<string>();
      const reachable = new Set<string>();
      for (const digest of named) {
        const record = readTreeRecordAt(root, digest);
        if (!record) continue;
        readable.add(digest);
        for (const f of record) if (f.digest) reachable.add(f.digest);
      }
      // A digest this store's own lock names has to be replayable here: absent or damaged, its
      // blobs are unknown, so the blob half would be a guess. The other lock's digests are the
      // other store's business — it is where that entry's records live.
      for (const digest of own) if (!readable.has(digest)) unreadable ??= digest;
      for (const digest of held.meta) if (!named.has(digest)) records.push(join(root, "meta", `${digest}.json`));
      for (const digest of held.trees) if (!named.has(digest)) records.push(join(root, "trees", digest));
      for (const digest of held.blobs) if (!reachable.has(digest)) blobs.push(join(root, "blobs", digest));
    }
    // A tree names blobs and never the reverse, so trees and meta go first and an interrupted
    // prune leaves extra bytes, never a record pointing at a blob that is gone. A named record
    // that cannot be read hides the blobs it would name, so the blob half is a guess: keep it.
    const doomed = unreadable ? records : [...records, ...blobs];
    const bytes = doomed.reduce((sum, path) => sum + statSync(path).size, 0);
    if (!request.confirmed) {
      deps.out(`would delete ${doomed.length} files (${bytes} bytes); rerun with --confirm to prune`);
      return done(EXIT.needsHuman, { files: doomed.length, bytes });
    }
    for (const path of doomed) rmSync(path, { force: true });
    deps.out(`pruned ${doomed.length} files (${bytes} bytes)`);
    // The journal line lands under the same locks, right after the commit (1.4), one per
    // root whose store was pruned: an append that fails is the operation's error, and the
    // deletes above stand.
    for (const which of stores) {
      const journalError = await ctx.journal(which, { verb: "prune", name: null, targets: [], digest: null, by: "confirmation", result: "committed" });
      if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { files: doomed.length, bytes }); }
    }
    if (unreadable) {
      deps.out(`the store cannot read a tree a lock names (${unreadable.slice(0, 12)}); the blobs were left alone`);
      return done(EXIT.needsHuman, { files: doomed.length, bytes });
    }
    return done(EXIT.clean, { files: doomed.length, bytes });
  };
  // The race this has is with the writers that build a store, so it takes their lock — one per
  // store it visits, in the order the CLI reads the two roots. A lock someone else holds is the
  // answer every other writing verb gives: one sentence and exit 5, never a thrown stack.
  if (!stores.length) return await run();
  try {
    return stores.length === 2
      ? await withWriterLock(lockPath(deps, "user"), async () => await withWriterLock(lockPath(deps, "project"), run, ctx.writerOpts), ctx.writerOpts)
      : await withWriterLock(lockPath(deps, stores[0]!), run, ctx.writerOpts);
  } catch (error) {
    deps.out(error instanceof Error ? error.message : String(error));
    return done(EXIT.needsHuman, { files: 0, bytes: 0 });
  }
}
