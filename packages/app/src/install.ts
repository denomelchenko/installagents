import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Store, StoreError, readTree, sourceFiles, treeDigest, type TreeFile } from "../../core/src/store.js";
import { assertArtifactName, readLock, writeLock, type LockEntry } from "../../core/src/lock.js";
import { ManifestError, readArtifact, readMetadata, type Kind, type McpServer } from "../../core/src/manifest.js";
import { readConfigEntries, writeConfigEntry } from "../../core/src/config.js";
import { commitIntent, readState, recordIntent, writeState } from "../../core/src/state.js";
import { askDoor } from "../../core/src/authorise.js";
import { canonical } from "../../core/src/grant.js";
import { withWriterLock } from "../../core/src/writerlock.js";
import type { ConfigTarget, InstallTarget, Scope } from "../../core/src/adapter.js";
import { adapterById } from "../../adapters/src/registry.js";
import { EXIT, type DoorRefusal, type UseCaseResult } from "./result.js";
import { TREE_CEILING, findBlockingDest, lockPath, replay, statePath, stateRoot, type Context } from "./context.js";

// D-38: the most an install will read from its source before refusing.
const INSTALL_CEILING = TREE_CEILING;

/**
 * Installing one artifact (1.2): a skill directory copied into the harnesses' roots, or an
 * MCP server registered in their config files. The use case asks the door exactly once,
 * returns the preview destinations in its data on every path — written or refused — and
 * prints the preview lines before any byte moves, which is what 1.3 holds the CLI and the
 * MCP server to: the same destinations, verbatim, from the same computation.
 */
export interface InstallRequest {
  /** The source directory, as the caller named it. */
  dir: string;
  targets: string[];
  scope: Scope;
  confirmed: boolean;
  /** The verb the door is asked with: `install`, or `update` when an update drives the write. */
  verb?: "install" | "update";
}

export interface InstallData {
  name?: string;
  kind?: Kind;
  destinations: string[];
  digest?: string;
  /** Set when the door refused: the reason, its detail, and the preview it refused. */
  refusal?: DoorRefusal;
}

/** A door answer an update computed for this install, so the write is not asked twice (1.2). */
interface Preset {
  grant: Parameters<typeof askDoor>[1]["grant"];
  fingerprints?: Record<string, string>;
  answer: ReturnType<typeof askDoor>;
}

/**
 * An MCP artifact is a registration, not a copy: one entry per harness, in the file the vendor
 * documents. Everything is read and validated before the first write, and a failure restores the
 * files already written from the undo each write returns.
 */
async function installServer(ctx: Context, request: InstallRequest, name: string, files: TreeFile[], server: McpServer, preset?: Preset): Promise<UseCaseResult<InstallData>> {
  const { deps } = ctx;
  const { scope, confirmed, targets } = request;
  const verb = request.verb ?? "install";
  const lockFile = lockPath(deps, scope);
  const done = (exit: number, data: InstallData): UseCaseResult<InstallData> => ({ exit, lines: ctx.lines, data });
  const firstProjectWrite = scope === "project" && !existsSync(lockFile);
  const opts = { home: deps.home, projectRoot: deps.projectRoot };
  const sites: { id: string; site: ConfigTarget }[] = [];
  for (const id of targets) {
    const adapter = adapterById(id);
    if (!adapter) { deps.out(`unknown harness: ${id}`); return done(EXIT.needsHuman, { destinations: [] }); }
    const site = adapter.config?.(scope, opts);
    if (!site) { deps.out(`${id} has no MCP config file this hub can write`); return done(EXIT.needsHuman, { destinations: [] }); }
    sites.push({ id, site });
  }
  const destinations = sites.map((s) => s.site.file);
  const source = canonical(resolve(request.dir));
  const grant = ctx.grantAt(scope);
  if (grant === undefined) return done(EXIT.needsHuman, { name, kind: "mcp_server", destinations });
  // When the granted root is the artifact itself, the fingerprint comes from the files already
  // read for this install: one read serves the check and the write (0.1).
  let fingerprints: Record<string, string> | undefined;
  if (preset) {
    fingerprints = preset.fingerprints;
  } else if (grant?.digests?.[source] !== undefined) {
    fingerprints = { [source]: treeDigest(sourceFiles(files)) };
  } else {
    const door = ctx.doorFor(scope, source);
    if (door === undefined) return done(EXIT.needsHuman, { name, kind: "mcp_server", destinations });
    fingerprints = door.fingerprints;
  }
  const answer = preset?.answer ?? askDoor({ verb, name, scope, destinations, source, targets: [...targets] }, { confirmed, grant, fingerprints });
  if (!answer.allowed) {
    deps.out(`would install ${name} into ${answer.preview.destinations.join(", ")}`);
    if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
    deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to write`);
    const journalError = await ctx.journal(scope, { verb, name, targets: [...targets], digest: null, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
    if (journalError) deps.out(journalError);
    return done(EXIT.needsHuman, { name, kind: "mcp_server", destinations, refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations } });
  }
  ctx.grantedLine(answer.by, verb, source, targets);
  try {
    return await withWriterLock(lockFile, async () => {
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      const previous = current.entries.find((e) => e.name === name);
      if (previous && previous.kind !== "mcp_server") {
        deps.out(`conflict: ${name} is already installed as a ${previous.kind}`);
        return done(EXIT.conflict, { name, kind: "mcp_server", destinations });
      }
      const existing = sites.map(({ id, site }) => ({ id, site, entries: readConfigEntries(site) }));
      for (const { id, site, entries } of existing) {
        if (Object.hasOwn(entries, name) && !previous?.targets.includes(id)) {
          deps.out(`conflict: ${site.file} already holds a server named ${name} that the hub did not write`);
          deps.out(`conflict: refusing to install ${name} over it; move it aside or remove it yourself`);
          return done(EXIT.conflict, { name, kind: "mcp_server", destinations });
        }
      }
      const digest = treeDigest(files);
      const store = new Store(join(stateRoot(deps, scope), "store"));
      store.putTree(files);
      if (grant?.digests?.[source] !== undefined && grant.digests[source] !== treeDigest(sourceFiles(files))) {
        throw new StoreError("the tree that reached the store does not match the fingerprint the grant was issued against; nothing was installed");
      }
      const meta = readMetadata(files);
      store.putMeta(digest, meta);
      // The commit edge (1.1): the grant is re-read before the first config byte moves, so a
      // permission that ended while the tree was being stored stops the write with the configs
      // still untouched and nothing to roll back.
      ctx.recheckDoor({ verb, name, scope, destinations, source, targets }, source, confirmed);
      const applied: Array<() => void> = [];
      try {
        for (const { site } of existing) applied.push(writeConfigEntry(site, name, site.entry(server)));
      } catch (error) {
        for (const undo of applied.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
        throw error;
      }
      const entry: LockEntry = {
        name, kind: "mcp_server", source: "local", ref: request.dir, digest,
        license: meta.license, licenseSource: meta.license ? "declared" : "unknown",
        targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1,
      };
      writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
      // The journal line lands under the same lock, right after the commit (1.4): a failure
      // to append is the operation's error, and the config writes above stand.
      const journalError = await ctx.journal(scope, { verb, name, targets: [...targets], digest, by: answer.by, result: "committed" });
      if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { name, kind: "mcp_server", destinations, digest }); }
      if (firstProjectWrite) ctx.offerGitignore();
      deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
      return done(EXIT.clean, { name, kind: "mcp_server", destinations, digest });
    }, ctx.writerOpts);
  } catch (error) {
    deps.out(error instanceof Error ? error.message : String(error));
    return done(EXIT.needsHuman, { name, kind: "mcp_server", destinations });
  }
}

async function installLocal(ctx: Context, request: InstallRequest, preset?: Preset): Promise<UseCaseResult<InstallData>> {
  const { deps } = ctx;
  const { scope, confirmed, targets, dir } = request;
  const verb = request.verb ?? "install";
  const lockFile = lockPath(deps, scope);
  const done = (exit: number, data: InstallData): UseCaseResult<InstallData> => ({ exit, lines: ctx.lines, data });
  ctx.migrateLegacyProjectGrant(scope);
  const firstProjectWrite = scope === "project" && !existsSync(lockFile);
  if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return done(EXIT.needsHuman, { destinations: [] }); }
  const name = dir.split("/").filter(Boolean).pop() ?? "artifact";
  if (ctx.refused(() => assertArtifactName(name, "install"))) return done(EXIT.needsHuman, { name, destinations: [] });
  // D-38: only the manifest decides the shape of this install, so only the manifest is read before
  // the door — the rest of the tree costs memory, and a refused install must not spend it.
  const manifest = join(dir, "manifest.json");
  // A link is not a file to `readArtifact`, and an unreadable manifest is a sentence, not a stack:
  // both rules the store's own reader already keeps.
  let only: TreeFile[] = [];
  if (existsSync(manifest)) {
    try {
      if (lstatSync(manifest).isSymbolicLink()) throw new StoreError(`cannot read manifest.json in the tree at ${dir}: it is a link, and a link is never followed`);
      only = [{ path: "manifest.json", mode: "file" as const, content: new Uint8Array(readFileSync(manifest)) }];
    } catch (error) {
      if (!(error instanceof StoreError)) {
        const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
        throw new StoreError(`cannot read manifest.json in the tree at ${dir}: ${cause}`);
      }
      throw error;
    }
  }
  let artifact: { kind: Kind; server: McpServer | null };
  try { artifact = readArtifact(only); }
  catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    deps.out(error.message);
    return done(EXIT.needsHuman, { name, destinations: [] });
  }
  if (artifact.kind === "mcp_server" && artifact.server) return await installServer(ctx, request, name, readTree(dir, INSTALL_CEILING), artifact.server, preset);
  // The escape check runs here, before the door, on names only: a link's target is a `readlink`,
  // not a read, so refusing costs nothing — and a preview must not promise an install that
  // `--confirm` would refuse.
  const escape = ((): string | null => {
    const root = resolve(dir);
    const walk = (current: string): string | null => {
      let names: Dirent[];
      try { names = readdirSync(current, { withFileTypes: true }); } catch (error) {
        const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
        throw new StoreError(`cannot read ${relative(dir, current) || "."} in the tree at ${dir}: ${cause}`);
      }
      for (const entry of names) {
        const p = join(current, entry.name);
        if (entry.isDirectory()) { const nested = walk(p); if (nested) return nested; continue; }
        if (!entry.isSymbolicLink()) continue;
        const target = readlinkSync(p);
        const resolved = resolve(dirname(p), target);
        if (resolved !== root && !resolved.startsWith(`${root}/`)) return `${relative(dir, p)} links outside the artifact (${target})`;
      }
      return null;
    };
    return walk(dir);
  })();
  if (escape) { deps.out(`refused: ${escape}`); return done(EXIT.needsHuman, { name, kind: "skill", destinations: [] }); }
  const opts = { home: deps.home, projectRoot: deps.projectRoot };
  const planned: { id: string; adapter: NonNullable<ReturnType<typeof adapterById>>; targets: InstallTarget[] }[] = [];
  for (const id of targets) {
    const adapter = adapterById(id);
    if (!adapter) { deps.out(`unknown harness: ${id}`); return done(EXIT.needsHuman, { name, kind: "skill", destinations: [] }); }
    planned.push({ id, adapter, targets: adapter.targets(scope, opts) });
  }
  const destinations = planned.flatMap((p) => p.targets.map((t) => join(t.base, name)));
  const source = canonical(resolve(dir));
  const grant = preset?.grant !== undefined ? preset.grant : ctx.grantAt(scope);
  if (grant === undefined) return done(EXIT.needsHuman, { name, kind: "skill", destinations });
  // A grant that binds this source by fingerprint reads the tree before the door, because the
  // fingerprint is computed from the install's own read: one read serves the check and the
  // write, so the tree cannot change between them (0.1). Any other grant keeps the door
  // first, and the tree is read only after it answers.
  let preRead: TreeFile[] | undefined;
  let fingerprints: Record<string, string> | undefined;
  if (preset) {
    fingerprints = preset.fingerprints;
    if (grant?.digests?.[source] !== undefined) preRead = readTree(dir, INSTALL_CEILING);
  } else if (grant?.digests?.[source] !== undefined) {
    preRead = readTree(dir, INSTALL_CEILING);
    fingerprints = { [source]: treeDigest(sourceFiles(preRead)) };
  } else {
    const door = ctx.doorFor(scope, source);
    if (door === undefined) return done(EXIT.needsHuman, { name, kind: "skill", destinations });
    fingerprints = door.fingerprints;
  }
  // Refusal is the floor, decided in one place: the door answers, this verb renders the answer.
  const answer = preset?.answer ?? askDoor({ verb, name, scope, destinations, source, targets: [...targets] }, { confirmed, grant, fingerprints });
  if (!answer.allowed) {
    deps.out(`would install ${name} into ${answer.preview.destinations.join(", ")}`);
    if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
    deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to write`);
    const journalError = await ctx.journal(scope, { verb, name, targets: [...targets], digest: null, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
    if (journalError) deps.out(journalError);
    return done(EXIT.needsHuman, { name, kind: "skill", destinations, refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations } });
  }
  ctx.grantedLine(answer.by, verb, source, targets);
  // The door has answered, so the tree is read now and not before: this is the memory the refusal
  // above no longer spends. A fingerprint-bound install already holds its read.
  const files = preRead ?? readTree(dir, INSTALL_CEILING);
  const root = resolve(dir);
  for (const f of files) {
    if (f.mode !== "symlink") continue;
    const linkTarget = resolve(dirname(join(root, f.path)), f.target ?? "");
    if (linkTarget !== root && !linkTarget.startsWith(`${root}/`)) {
      deps.out(`refused: ${f.path} links outside the artifact (${f.target})`);
      return done(EXIT.needsHuman, { name, kind: "skill", destinations });
    }
  }
  try {
    return await withWriterLock(lockFile, async () => {
      // Re-read behind the lock: the copy read at the top of the verb may predate a writer that
      // has finished since, and a merge built on it would drop that writer's entry.
      const current = readLock(lockFile) ?? { version: 1, entries: [] };
      // One name is one artifact: a name the lock holds as another kind owns the other copy,
      // and two kinds must never share one lock entry.
      const previousEntry = current.entries.find((e) => e.name === name);
      if (previousEntry && previousEntry.kind !== "skill") {
        deps.out(`conflict: ${name} is already installed as a ${previousEntry.kind}`);
        return done(EXIT.conflict, { name, kind: "skill", destinations });
      }
      const state = readState(statePath(deps, scope));
      // `treeDigest` is the value `putTree` returns; taken before the store exists so a refused
      // install still leaves the caller's home untouched.
      const digest = treeDigest(files);
      // Decide before writing anything: one conflicting destination means none of them move.
      const blocked = findBlockingDest(
        planned.flatMap((p) => p.targets.map((t) => ({ dest: join(t.base, name), id: p.id }))),
        current,
        state,
        digest,
      );
      if (blocked) {
        deps.out(`conflict: ${blocked.dest} is not a destination the hub recorded`);
        deps.out(`conflict: refusing to install ${name} over ${blocked.id}; move it aside or remove it yourself`);
        return done(EXIT.conflict, { name, kind: "skill", destinations });
      }
      // The sweep waits until here on purpose: a refused or previewed install must not delete a
      // temp that is the only evidence of what a killed install left, and the writer lock is
      // what makes a temp older than the window nobody's work in progress. A temp's mtime does
      // not advance while bytes go into an existing file, so a slow install looks killed — the
      // lock, not the timestamp, is the guarantee.
      for (const path of ctx.interruptedTemps([scope])) rmSync(path, { recursive: true, force: true });
      // Bytes are written from here on: the store is built on the first write, not by
      // construction, so a read-only verb — or an install this guard just refused — leaves the
      // caller's home untouched (the `Store` constructor creates `blobs/` and `trees/`).
      const store = new Store(join(stateRoot(deps, scope), "store"));
      store.putTree(files);
      if (grant?.digests?.[source] !== undefined && grant.digests[source] !== treeDigest(sourceFiles(files))) {
        throw new StoreError("the tree that reached the store does not match the fingerprint the grant was issued against; nothing was installed");
      }
      // What the tree declares about itself, read once at install: the axes never re-parse.
      const meta = readMetadata(files);
      store.putMeta(digest, meta);
      // The copy these bytes replace, so a failure can put it back: the store already holds its
      // blobs, and a lock-only install has none.
      const previousDigest = current.entries.find((e) => e.name === name)?.digest;
      const previousFiles = previousDigest === undefined ? null : replay(store, previousDigest);
      const applied: { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string; tmp: string }[] = [];
      try {
        for (const { adapter, targets: plannedTargets } of planned) {
          for (const target of plannedTargets) {
            const dest = join(target.base, name);
            const tmp = join(target.base, `.hub-${randomUUID()}`);
            recordIntent(statePath(deps, scope), dest, digest);
            applied.push({ adapter, target, dest, tmp });
            await adapter.materialize({ name: basename(tmp), files, digest }, target);
            // The adapter filled the temporary sibling; rename is what makes it visible.
            // rename() cannot replace a non-empty directory, so a reinstall clears the old
            // copy here — after the new one is complete.
            rmSync(dest, { recursive: true, force: true });
            renameSync(tmp, dest);
          }
        }
        // The commit edge (1.1): the grant and the fingerprint are re-read now, after the
        // copies are down and before the lock claims them. A permission that ended during the
        // write throws here, and the rollback below restores what the copies replaced.
        ctx.recheckDoor({ verb, name, scope, destinations, source, targets }, source, confirmed);
        // Merged, never replaced: an install for one harness keeps the destinations an earlier
        // one recorded, so `remove` still reaches every copy the hub put down.
        const previous = current.entries.find((e) => e.name === name);
        const entry: LockEntry = { name, kind: "skill", source: "local", ref: dir, digest, license: meta.license, licenseSource: meta.license ? "declared" : "unknown", targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1 };
        // The lock is the claim, and the state commits only after it: a claim whose lock failed
        // would name bytes nothing can remove.
        writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
        for (const { dest } of applied) commitIntent(statePath(deps, scope), dest, digest);
        // The journal line lands under the same lock, right after the commit (1.4): the
        // append reports its failure as a sentence rather than throwing, so this return
        // bypasses the rollback below — an append that fails is the operation's error at
        // exit 5, and the committed write stands.
        const journalError = await ctx.journal(scope, { verb, name, targets: [...targets], digest, by: answer.by, result: "committed" });
        if (journalError) { deps.out(journalError); return done(EXIT.needsHuman, { name, kind: "skill", destinations, digest }); }
        if (firstProjectWrite) ctx.offerGitignore();
        deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
        return done(EXIT.clean, { name, kind: "skill", destinations, digest });
      } catch (error) {
        // Either the copy is restored or nothing is left: a failed write never costs the working
        // install, and its own temporary sibling and intent records go with it. Recovery is best
        // effort per destination, because the one that failed may be the one that cannot be written.
        for (const { adapter, target, dest, tmp } of applied) {
          try {
            rmSync(tmp, { recursive: true, force: true });
            rmSync(dest, { recursive: true, force: true });
            if (previousFiles) await adapter.materialize({ name, files: previousFiles, digest: previousDigest! }, target);
          } catch {
            // this destination cannot be recovered; the others still are
          }
        }
        if (state) writeState(statePath(deps, scope), state);
        else rmSync(statePath(deps, scope), { force: true });
        throw error;
      }
    }, ctx.writerOpts);
  } catch (error) {
    deps.out(error instanceof Error ? error.message : String(error));
    return done(EXIT.needsHuman, { name, kind: "skill", destinations });
  }
}

export async function installUseCase(ctx: Context, request: InstallRequest): Promise<UseCaseResult<InstallData>> {
  if (!ctx.locks) return { exit: EXIT.needsHuman, lines: ctx.lines, data: { destinations: [] } };
  return installLocal(ctx, request);
}

export interface UpdateData {
  name: string;
  from: string[];
  to: string[];
  unchanged?: boolean;
  /** Set when a scope's door refused: the refusal, and the scope it belongs to. */
  refusal?: DoorRefusal;
  refusalScope?: Scope;
  /** Set when a scope's write failed after its door allowed: the scope that failed. */
  failedScope?: Scope;
}

/**
 * Updating one artifact (1.2): the new digest is read from the source the entry's ref points
 * at, before anything is written, so an unchanged tree is answered rather than reinstalled.
 * The door is asked once per scope here — with the verb `update` and the entry's source,
 * which the MCP path never passed before — and the install that follows runs on that answer
 * instead of asking again at the CLI door it used to drive.
 */
export async function updateUseCase(ctx: Context, request: { name: string }): Promise<UseCaseResult<UpdateData>> {
  const { name } = request;
  const done = (exit: number, data: UpdateData): UseCaseResult<UpdateData> => ({ exit, lines: ctx.lines, data });
  if (!ctx.locks) return done(EXIT.needsHuman, { name, from: [], to: [] });
  const locks = ctx.locks;
  // A name can live in both locks; reinstall into each root that holds it, so an update
  // never writes a project artifact into the caller's home.
  const found = (["user", "project"] as const).flatMap((scope) =>
    locks[scope].entries.filter((e) => e.name === name).map((entry) => ({ scope, entry })),
  );
  if (!found.length) return done(EXIT.missing, { name, from: [], to: [] });
  const plan = found.map(({ scope, entry }) => ({ scope, entry, from: entry.digest, to: treeDigest(readTree(entry.ref)) }));
  const from = plan.map((p) => p.from);
  const to = plan.map((p) => p.to);
  const unchanged = plan.every((p) => p.to === p.from);
  if (unchanged) return done(EXIT.clean, { name, from, to, unchanged });
  // Every door is asked before any write, as the two-call path asked them: one root's
  // refusal leaves both roots untouched.
  const presets = new Map<Scope, Preset>();
  for (const p of plan) {
    if (p.to === p.from) continue;
    const source = canonical(resolve(p.entry.ref));
    const door = ctx.doorFor(p.scope, source);
    if (door === undefined) return done(EXIT.needsHuman, { name, from, to, unchanged });
    const destinations = [...new Set(p.entry.targets)].flatMap((id) => {
      const adapter = adapterById(id);
      if (!adapter) return [];
      if (p.entry.kind === "mcp_server") {
        const site = adapter.config?.(p.scope, { home: ctx.deps.home, projectRoot: ctx.deps.projectRoot });
        return site ? [site.file] : [];
      }
      return adapter.targets(p.scope, { home: ctx.deps.home, projectRoot: ctx.deps.projectRoot }).map((t) => join(t.base, name));
    });
    const answer = askDoor({ verb: "update", name, scope: p.scope, destinations, source, targets: [...p.entry.targets] }, { confirmed: false, grant: door.grant, fingerprints: door.fingerprints });
    if (!answer.allowed) {
      const journalError = await ctx.journal(p.scope, { verb: "update", name, targets: [...p.entry.targets], digest: null, by: "none", result: "refused", reason: answer.reason, detail: answer.detail });
      if (journalError) ctx.deps.out(journalError);
      return done(EXIT.needsHuman, {
        name, from, to, unchanged,
        refusal: { reason: answer.reason, detail: answer.detail, destinations: answer.preview.destinations },
        refusalScope: p.scope,
      });
    }
    presets.set(p.scope, { grant: door.grant, fingerprints: door.fingerprints, answer });
  }
  for (const p of plan) {
    if (p.to === p.from) continue;
    const result = await installLocal(ctx, { dir: p.entry.ref, targets: [...p.entry.targets], scope: p.scope, confirmed: false, verb: "update" }, presets.get(p.scope));
    if (result.exit !== EXIT.clean) return done(result.exit, { name, from, to, unchanged, failedScope: p.scope });
  }
  return done(EXIT.clean, { name, from, to, unchanged });
}
