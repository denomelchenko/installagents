import { randomUUID } from "node:crypto";
import { renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { Store, StoreError, treeDigest, type TreeFile } from "../../core/src/store.js";
import { assertDirectChild, readLock, type LockEntry } from "../../core/src/lock.js";
import { ConfigError, writeConfigEntry } from "../../core/src/config.js";
import { askDoor } from "../../core/src/authorise.js";
import { withWriterLock, WriterLockError } from "../../core/src/writerlock.js";
import type { InstallTarget, Scope } from "../../core/src/adapter.js";
import { adapterById } from "../../adapters/src/registry.js";
import { EXIT, type DoorRefusal, type UseCaseResult } from "./result.js";
import { lockPath, stateRoot, type Context } from "./context.js";
import { expectedEntries } from "./servers.js";

/**
 * Repairing one artifact (1.2): the store's copy of the tree is replayed into every
 * destination the lock names. Like remove, the plan is made twice — once for the preview
 * the door answers, once behind the writer lock against the entry re-read there (1.1) —
 * and a refusal returns its preview in the data.
 */
export interface RepairRequest {
  name: string;
  scope: Scope;
  confirmed: boolean;
}

export interface RepairData {
  name?: string;
  destinations: string[];
  refusal?: DoorRefusal;
}

async function repairServer(ctx: Context, request: RepairRequest, entry: LockEntry): Promise<UseCaseResult<RepairData>> {
  const { deps } = ctx;
  const { name, scope, confirmed } = request;
  const lockFile = lockPath(deps, scope);
  const done = (exit: number, data: RepairData): UseCaseResult<RepairData> => ({ exit, lines: ctx.lines, data });
  const expected = expectedEntries(ctx, scope, entry);
  if (!expected) { deps.out(`the store cannot replay ${name}; reinstall from a source`); return done(EXIT.needsHuman, { name, destinations: [] }); }
  const destinations = expected.map(({ site }) => site.file);
  const door = ctx.doorFor(scope);
  if (door === undefined) return done(EXIT.needsHuman, { name, destinations });
  const answer = askDoor({ verb: "repair", name, scope, destinations, targets: [...entry.targets] }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
  if (!answer.allowed) {
    deps.out(`would repair ${name} into ${answer.preview.destinations.join(", ")}`);
    if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
    deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`);
    const journalError = await ctx.journal(scope, { verb: "repair", name, targets: [...entry.targets], digest: entry.digest, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
    if (journalError) deps.out(journalError);
    return done(EXIT.needsHuman, { name, destinations, refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations } });
  }
  // A repair touches one site per harness, and each write hands back its undo. Without this, a
  // failure on the second site left the first written — a config that half agrees with the lock,
  // which is the same disagreement `removeServer` guards against from the other direction.
  const undone: Array<() => void> = [];
  try {
    for (const { site, value } of expected) undone.push(writeConfigEntry(site, name, value));
  } catch (error) {
    for (const undo of undone.reverse()) { try { undo(); } catch { /* the site that failed may be the one that cannot be written */ } }
    throw error;
  }
  // The journal line lands right after the commit (1.4): an append that fails is the
  // operation's error, and the repair above stands.
  const journalError = await ctx.journal(scope, { verb: "repair", name, targets: [...entry.targets], digest: entry.digest, by: answer.by, result: "committed" });
  if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { name, destinations }); }
  deps.out(`repaired ${name}`);
  return done(EXIT.clean, { name, destinations });
}

export async function repairUseCase(ctx: Context, request: RepairRequest): Promise<UseCaseResult<RepairData>> {
  const { deps } = ctx;
  const { name, scope, confirmed } = request;
  const lockFile = lockPath(deps, scope);
  const done = (exit: number, data: RepairData): UseCaseResult<RepairData> => ({ exit, lines: ctx.lines, data });
  if (!ctx.locks) return done(EXIT.needsHuman, { destinations: [] });
  ctx.migrateLegacyProjectGrant(scope);
  if (!name) { deps.out("repair requires an artifact name"); return done(EXIT.needsHuman, { destinations: [] }); }
  const entry = ctx.locks[scope].entries.find((e) => e.name === name);
  if (!entry) { deps.out(`not ours: ${name}`); return done(EXIT.needsHuman, { name, destinations: [] }); }
  // A config entry is repaired from the store's manifest too, but into the file the lock names.
  if (entry.kind === "mcp_server") {
    // The repair runs behind the scope's writer lock (1.1), against the entry in the lock
    // re-read under it, like every other writing verb.
    try {
      return await withWriterLock(lockFile, async () => {
        const current = readLock(lockFile) ?? { version: 1, entries: [] };
        const fresh = current.entries.find((e) => e.name === name);
        if (!fresh || fresh.kind !== "mcp_server") { deps.out(`not ours: ${name}`); return done(EXIT.needsHuman, { name, destinations: [] }); }
        return await repairServer(ctx, request, fresh);
      }, ctx.writerOpts);
    } catch (error) {
      if (!(error instanceof ConfigError) && !(error instanceof WriterLockError)) throw error;
      deps.out(error.message);
      return done(EXIT.needsHuman, { name, destinations: [] });
    }
  }
  // The store is opened only once the name and the entry are known: a refused verb still leaves
  // no directory behind (D-10).
  const store = new Store(join(stateRoot(deps, scope), "store"));
  let record: ReturnType<Store["readTreeRecord"]>;
  try {
    record = store.readTreeRecord(entry.digest);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    record = null;
  }
  if (!record) { deps.out(`the store cannot replay ${name}'s tree; reinstall from a source`); return done(EXIT.needsHuman, { name, destinations: [] }); }
  // A blob that exists and cannot be read is not a missing blob: `store.get` names the cause now,
  // so it is answered here with the same sentence a damaged record gets.
  let files: TreeFile[];
  try {
    files = record.map((f) =>
      f.mode === "symlink"
        ? { path: f.path, mode: "symlink", target: f.target ?? "" }
        : { path: f.path, mode: "file", content: store.get(f.digest!) ?? new Uint8Array() },
    );
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    deps.out(`the store cannot replay ${name}'s tree; reinstall from a source`);
    return done(EXIT.needsHuman, { name, destinations: [] });
  }
  // The record has to reproduce the tree the lock pinned; one that does not is not a repair.
  if (treeDigest(files) !== entry.digest) { deps.out(`the stored tree no longer matches ${name}'s digest`); return done(EXIT.needsHuman, { name, destinations: [] }); }
  const opts = { home: deps.home, projectRoot: deps.projectRoot };
  // Every destination is validated before the first write, so a refused one cannot leave a
  // half-repair behind. The plan is made twice (1.1): once for the preview, once behind the
  // writer lock against the entry in the lock re-read there.
  const planRepair = (forEntry: LockEntry): { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string }[] | null => {
    const planned: { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string }[] = [];
    for (const id of forEntry.targets) {
      const adapter = adapterById(id);
      if (!adapter) continue;
      for (const target of adapter.targets(scope, opts)) {
        const dest = join(target.base, name);
        if (ctx.refused(() => assertDirectChild(target.base, dest))) return null;
        planned.push({ adapter, target, dest });
      }
    }
    return planned;
  };
  const destinations = planRepair(entry);
  if (!destinations) return done(EXIT.needsHuman, { name, destinations: [] });
  const previewDestinations = destinations.map((d) => d.dest);
  // Same floor as install: the destinations are named, nothing is replaced until the call says so.
  const door = ctx.doorFor(scope);
  if (door === undefined) return done(EXIT.needsHuman, { name, destinations: previewDestinations });
  const answer = askDoor({ verb: "repair", name, scope, destinations: previewDestinations, targets: [...entry.targets] }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
  if (!answer.allowed) {
    deps.out(`would repair ${name} into ${answer.preview.destinations.join(", ")}`);
    if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
    deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`);
    const journalError = await ctx.journal(scope, { verb: "repair", name, targets: [...entry.targets], digest: entry.digest, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
    if (journalError) deps.out(journalError);
    return done(EXIT.needsHuman, { name, destinations: previewDestinations, refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations } });
  }
  ctx.grantedLine(answer.by, "repair", undefined, entry.targets);
  try {
    return await withWriterLock(lockFile, async () => {
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      const fresh = current.entries.find((e) => e.name === name);
      if (!fresh || fresh.kind === "mcp_server") { deps.out(`not ours: ${name}`); return done(EXIT.needsHuman, { name, destinations: [] }); }
      const locked = planRepair(fresh);
      if (!locked) return done(EXIT.needsHuman, { name, destinations: [] });
      for (const { adapter, target, dest } of locked) {
        // The adapter fills the temporary sibling; rename() cannot replace a non-empty directory,
        // so the damaged copy is deleted after the new one is complete and the sibling takes its name.
        const tmp = join(target.base, `.hub-${randomUUID()}`);
        await adapter.materialize({ name: basename(tmp), files, digest: fresh.digest }, target);
        rmSync(dest, { recursive: true, force: true });
        renameSync(tmp, dest);
      }
      // The journal line lands under the same lock, right after the commit (1.4): an append
      // that fails is the operation's error, and the repair above stands.
      const journalError = await ctx.journal(scope, { verb: "repair", name, targets: [...fresh.targets], digest: fresh.digest, by: answer.by, result: "committed" });
      if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { name, destinations: previewDestinations }); }
      deps.out(`repaired ${name}`);
      return done(EXIT.clean, { name, destinations: previewDestinations });
    }, ctx.writerOpts);
  } catch (error) {
    if (!(error instanceof WriterLockError)) throw error;
    deps.out(error.message);
    return done(EXIT.needsHuman, { name, destinations: [] });
  }
}
