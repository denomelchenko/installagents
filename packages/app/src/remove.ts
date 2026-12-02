import { existsSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { readTree, treeDigest } from "../../core/src/store.js";
import { assertArtifactName, assertDirectChild, readLock, writeLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { ConfigError, readConfigEntries, removeConfigEntry, sameJson } from "../../core/src/config.js";
import { forgetTarget, ownership, type UserState } from "../../core/src/state.js";
import { askDoor } from "../../core/src/authorise.js";
import { withWriterLock, WriterLockError } from "../../core/src/writerlock.js";
import type { InstallTarget, Scope } from "../../core/src/adapter.js";
import { adapterById } from "../../adapters/src/registry.js";
import { EXIT, type DoorRefusal, type UseCaseResult } from "./result.js";
import { lockPath, statePath, type Context } from "./context.js";
import { expectedEntries } from "./servers.js";

/**
 * Removing one artifact (1.2). The plan is made twice, as it was behind the CLI: once for
 * the preview the door answers, and once behind the writer lock against the lock and the
 * state re-read there (1.1). The refusal returns its preview in the data, like install's,
 * so a caller rendering its own refusal names the same destinations.
 */
export interface RemoveRequest {
  name: string;
  scope: Scope;
  confirmed: boolean;
}

export interface RemoveData {
  name?: string;
  destinations: string[];
  refusal?: DoorRefusal;
}

async function removeServer(ctx: Context, request: RemoveRequest, entry: LockEntry, current: Lockfile): Promise<UseCaseResult<RemoveData>> {
  const { deps } = ctx;
  const { name, scope, confirmed } = request;
  const lockFile = lockPath(deps, scope);
  const done = (exit: number, data: RemoveData): UseCaseResult<RemoveData> => ({ exit, lines: ctx.lines, data });
  const expected = expectedEntries(ctx, scope, entry);
  if (!expected) { deps.out(`the store cannot replay ${name}; reinstall it from a source before removing`); return done(EXIT.needsHuman, { name, destinations: [] }); }
  const present = expected.filter(({ site }) => Object.hasOwn(readConfigEntries(site), name));
  const drifted = present.filter(({ site, value }) => !sameJson(readConfigEntries(site)[name], value));
  if (drifted.length) {
    deps.out(`not ours: ${drifted[0]!.site.file} holds a ${name} that differs from the recorded entry`);
    deps.out(`run repair ${name} --confirm to put the recorded entry back, then remove`);
    return done(EXIT.needsHuman, { name, destinations: present.map(({ site }) => site.file) });
  }
  const destinations = present.map(({ site }) => site.file);
  const door = ctx.doorFor(scope);
  if (door === undefined) return done(EXIT.needsHuman, { name, destinations });
  const answer = askDoor({ verb: "remove", name, scope, destinations, targets: [...entry.targets] }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
  if (!answer.allowed) {
    deps.out(`would remove ${name} from ${answer.preview.destinations.join(", ")}`);
    if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
    deps.out(`nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`);
    const journalError = await ctx.journal(scope, { verb: "remove", name, targets: [...entry.targets], digest: entry.digest, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
    if (journalError) deps.out(journalError);
    return done(EXIT.needsHuman, { name, destinations, refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations } });
  }
  // The lock is what `list` and `verify` read, so a config entry deleted while the lock still names
  // it is a state that disagrees with itself. Each removal hands back its undo, so a failed lock
  // write puts the config back rather than leaving half a removal behind.
  const undone: Array<() => void> = [];
  try {
    for (const { site } of present) undone.push(removeConfigEntry(site, name).undo);
    writeLock(lockFile, { version: 1, entries: current.entries.filter((e) => e.name !== name) });
  } catch (error) {
    for (const undo of undone.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
    throw error;
  }
  // The journal line lands under the same lock, right after the commit (1.4): an append that
  // fails is the operation's error, and the removal above stands.
  const journalError = await ctx.journal(scope, { verb: "remove", name, targets: [...entry.targets], digest: entry.digest, by: answer.by, result: "committed" });
  if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { name, destinations }); }
  deps.out(`removed ${name}`);
  return done(EXIT.clean, { name, destinations });
}

export async function removeUseCase(ctx: Context, request: RemoveRequest): Promise<UseCaseResult<RemoveData>> {
  const { deps } = ctx;
  const { name, scope, confirmed } = request;
  const lockFile = lockPath(deps, scope);
  const done = (exit: number, data: RemoveData): UseCaseResult<RemoveData> => ({ exit, lines: ctx.lines, data });
  if (!ctx.locks) return done(EXIT.needsHuman, { destinations: [] });
  ctx.migrateLegacyProjectGrant(scope);
  if (!name) { deps.out("remove requires an artifact name"); return done(EXIT.needsHuman, { destinations: [] }); }
  if (ctx.refused(() => assertArtifactName(name, "remove"))) return done(EXIT.needsHuman, { name, destinations: [] });
  const entry = ctx.locks[scope].entries.find((e) => e.name === name);
  if (!entry) { deps.out(`not ours: ${name}`); return done(EXIT.needsHuman, { name, destinations: [] }); }
  // A config destination is the file itself, not a child of a skills root, so the directory
  // branch below does not apply and the dated state never records it.
  // A config the person cannot parse is the state `remove` exists to get them out of, so it is
  // answered with the sentence rather than thrown into `bin.ts`, which has no `catch`.
  if (entry.kind === "mcp_server") {
    // The removal runs behind the scope's writer lock (1.1), against the entry in the lock
    // re-read under it: what another writer changed since the top of the verb is what goes.
    try {
      return await withWriterLock(lockFile, async () => {
        const current = readLock(lockFile) ?? { version: 1, entries: [] };
        const fresh = current.entries.find((e) => e.name === name);
        if (!fresh || fresh.kind !== "mcp_server") { deps.out(`not ours: ${name}`); return done(EXIT.needsHuman, { name, destinations: [] }); }
        return await removeServer(ctx, request, fresh, current);
      }, ctx.writerOpts);
    } catch (error) {
      if (!(error instanceof ConfigError) && !(error instanceof WriterLockError)) throw error;
      deps.out(error.message);
      return done(EXIT.needsHuman, { name, destinations: [] });
    }
  }
  const opts = { home: deps.home, projectRoot: deps.projectRoot };
  // Every destination is validated before the first delete, so a refused name cannot leave a
  // half-removal behind. The plan is a function because it is made twice (1.1): once for the
  // preview the door answers, and once behind the writer lock against the lock and the state
  // re-read there, which are the copies the deletes answer to.
  const planRemoval = (forEntry: LockEntry, forState: UserState | null): { destinations: { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string }[]; stale: string[] } | null => {
    const destinations: { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string }[] = [];
    for (const id of forEntry.targets) {
      const adapter = adapterById(id);
      if (!adapter) continue;
      for (const target of adapter.targets(scope, opts)) {
        const dest = join(target.base, name);
        if (ctx.refused(() => assertDirectChild(target.base, dest))) return null;
        // Ownership is a destination, not a name: a same-name directory in another harness root is
        // not the hub's to delete just because the lock uses that name. Absent bytes are skipped —
        // there is nothing there to take, and `forgetTarget` still clears the record.
        // Rule 25: bytes that match the lock's digest are the hub's evidence even when the dated
        // record is gone, which is what an older, lock-only install looks like. Remove takes them
        // back directly instead of requiring a reinstall first.
        const matchesLock = existsSync(dest) && treeDigest(readTree(dest)) === forEntry.digest;
        if (existsSync(dest) && ownership(forState, dest) !== "hub" && !matchesLock) {
          deps.out(`not ours: ${dest} is not a destination the hub recorded`);
          return null;
        }
        destinations.push({ adapter, target, dest });
      }
    }
    // A destination the adapters no longer list keeps its record and still reads as ours. The
    // record names it; its bytes matching the lock's digest are what makes deleting it safe, so a
    // hand-edited record cannot point this at arbitrary files.
    const listed = new Set(destinations.map((d) => d.dest));
    const stale = (forState?.records ?? [])
      .filter((r) => r.state === "committed" && basename(r.target) === name && r.digest === forEntry.digest && !listed.has(r.target))
      .filter((r) => existsSync(r.target) && treeDigest(readTree(r.target)) === forEntry.digest)
      .map((r) => r.target);
    return { destinations, stale };
  };
  const state = ctx.stateAt(scope);
  if (state === undefined) return done(EXIT.needsHuman, { name, destinations: [] });
  const plan = planRemoval(entry, state);
  if (!plan) return done(EXIT.needsHuman, { name, destinations: [] });
  const previewDestinations = [...plan.destinations.map((d) => d.dest), ...plan.stale];
  // Same floor as install: the destinations are named, nothing is deleted until the call says so.
  const door = ctx.doorFor(scope);
  if (door === undefined) return done(EXIT.needsHuman, { name, destinations: previewDestinations });
  const answer = askDoor({ verb: "remove", name, scope, destinations: previewDestinations, targets: [...entry.targets] }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
  if (!answer.allowed) {
    deps.out(`would remove ${name} from ${answer.preview.destinations.join(", ")}`);
    if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
    deps.out(`nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`);
    const journalError = await ctx.journal(scope, { verb: "remove", name, targets: [...entry.targets], digest: entry.digest, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
    if (journalError) deps.out(journalError);
    return done(EXIT.needsHuman, { name, destinations: previewDestinations, refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations } });
  }
  ctx.grantedLine(answer.by, "remove", undefined, entry.targets);
  try {
    return await withWriterLock(lockFile, async () => {
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      const fresh = current.entries.find((e) => e.name === name);
      if (!fresh || fresh.kind === "mcp_server") { deps.out(`not ours: ${name}`); return done(EXIT.needsHuman, { name, destinations: [] }); }
      const lockedState = ctx.stateAt(scope);
      if (lockedState === undefined) return done(EXIT.needsHuman, { name, destinations: [] });
      const locked = planRemoval(fresh, lockedState);
      if (!locked) return done(EXIT.needsHuman, { name, destinations: [] });
      for (const { adapter, target, dest } of locked.destinations) {
        if (existsSync(dest)) await adapter.dematerialize({ target, dest, mode: "copy", digest: fresh.digest });
        forgetTarget(statePath(deps, scope), dest);
      }
      for (const path of locked.stale) {
        rmSync(path, { recursive: true, force: true });
        forgetTarget(statePath(deps, scope), path);
      }
      writeLock(lockFile, { version: 1, entries: current.entries.filter((e) => e.name !== name) });
      // The journal line lands under the same lock, right after the commit (1.4): an append
      // that fails is the operation's error, and the removal above stands.
      const journalError = await ctx.journal(scope, { verb: "remove", name, targets: [...fresh.targets], digest: fresh.digest, by: answer.by, result: "committed" });
      if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { name, destinations: previewDestinations }); }
      deps.out(`removed ${name}`);
      return done(EXIT.clean, { name, destinations: previewDestinations });
    }, ctx.writerOpts);
  } catch (error) {
    if (!(error instanceof WriterLockError)) throw error;
    deps.out(error.message);
    return done(EXIT.needsHuman, { name, destinations: [] });
  }
}
