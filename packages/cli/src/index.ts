import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Store, StoreError, TREE_CEILING, assertNoLink, assertOwnedTarget as ownedTarget, listStore, privateDir, readTree, readTreeRecordAt, treeDigest, type TreeFile } from "../../core/src/store.js";
import { LockError, assertArtifactName, assertDirectChild, isInstant, readLock, withWriterLock, writeLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { diagnose, expectedEntries as coreExpectedEntries, interruptedTemps, list, remove, verify } from "../../core/src/usecases.js";
import { ManifestError, readArtifact, readMetadata, type Kind, type McpServer } from "../../core/src/manifest.js";
import { ConfigError, readConfigEntries, writeConfigEntry } from "../../core/src/config.js";
import { RecordError, commitIntent, forgetTarget, grantPath, lockPath, ownership, readScopeGrant, readState, recordIntent, statePath, stateRoot, writeState, type UserState } from "../../core/src/state.js";
import { EXIT, isNamedError } from "../../core/src/exit.js";
import { WRITE_VERBS, askDoor, authorizeCommand, grantedLineFor, previewLaunch, previewLines, previewTree, refusalLinesFor, writeAllowed, type Allowed, type PreviewDelete, type Refusal, type WriteVerb } from "../../core/src/authorise.js";
import { GrantError, canonical, writeGrant, type Grant } from "../../core/src/grant.js";
import type { ConfigTarget, InstallTarget, Scope } from "../../core/src/adapter.js";
import { adapters, adapterById } from "../../adapters/src/registry.js";

export interface CliDeps {
  home: string;
  projectRoot: string;
  out: (line: string) => void;
  /**
   * The terminal a person grants from. A real run reads the process; a test that cannot allocate a
   * pty (this harness has none) injects the two facts it would have observed, so the branch that
   * writes a permission file is exercised rather than described.
   */
  isTTY?: boolean;
  ask?: (question: string) => Promise<string>;
}
export { EXIT } from "../../core/src/exit.js";

/**
 * Whether the hub named this error — core's one list (`isNamedError`), so a seventh refusal is typed
 * once. Anything else is a defect and belongs to `main`, which rethrows it (S1.9, S1.14).
 */
function named(error: unknown): error is Error {
  return isNamedError(error);
}

/**
 * Everything the hub records for a scope lives under one directory: the lock that says what was
 * installed, and the store that holds the bytes it was built from. They move together — a project
 * install whose lock sat in the project while its store sat in `$HOME` would be half-scoped, and
 * would still write into the caller's home, which is the one thing `--project` exists to prevent.
 */
/**
 * A project grant is the user root's record, not the project's: a permission sitting inside the
 * project would be a permission the project grants itself, so a clone would arrive carrying it
 * (S1.1). One file per canonical project path, so a symlinked checkout and a `..` path are one grant.
 */

/**
 * A destination may be written only when it is free or the hub's, and the hub's own record is the
 * dated state — a committed record for that exact path. A name is not a claim: `.claude/skills/x`
 * may exist while the lock's `x` only ever reached `.agents/skills/x`, and overwriting it would take
 * somebody else's directory (finding 7).
 *
 * Rule 25, the one exception: a destination the state holds no record of but whose bytes the lock's
 * matching entry vouches for (same harness, same digest) is a version-1 install, reconciled here so
 * the operator can still reinstall or repair it. A destination with no record and no such entry is
 * somebody else's: exit 2 and write nothing. Drifted bytes of an owned destination stay replaceable:
 * that is "changed", the same code, because the destination is already the hub's and replacing it
 * takes nothing from anybody.
 */
function findBlockingDest(dests: { dest: string; id: string }[], lock: Lockfile, state: UserState | null, newDigest: string): { dest: string; id: string } | null {
  for (const { dest, id } of dests) {
    if (!existsSync(dest)) continue;
    if (ownership(state, dest) === "hub") continue;
    const previous = lock.entries.find((e) => dest.endsWith(`/${e.name}`) && e.targets.includes(id) && e.digest === newDigest);
    if (!previous) return { dest, id };
  }
  return null;
}

/**
 * C2.6: a commit is only true for bytes that are still the bytes. `commitIntent` alone answers about the
 * record it finds, not about the disk, so the tree is re-hashed and the answer is required as well.
 */
export function commitApplied(statePath: string, dest: string, digest: string): boolean {
  let matches = false;
  try {
    matches = treeDigest(readTree(dest, TREE_CEILING)) === digest;
  } catch {
    matches = false;
  }
  // The bytes answer first: committing a record for bytes that changed under the write would leave a
  // claim no later verb can prove, which is worse than no claim at all.
  if (!matches) return false;
  return commitIntent(statePath, dest, digest);
}

/** The CLI's printing form of core's ownership rule (`assertOwnedTarget`), one rule in one place. */
function assertOwnedTarget(
  dest: string,
  expected: string,
  force: boolean,
  out: (line: string) => void,
  owned?: ReadonlySet<string>,
): boolean {
  const verdict = ownedTarget(dest, expected, force, owned);
  for (const line of verdict.lines) out(line);
  return verdict.ok;
}

/** The previous copy a failed install restores: the store already holds every blob it names. */
function replay(store: Store, digest: string): TreeFile[] | null {
  const record = store.readTreeRecord(digest);
  if (!record) return null;
  const files: TreeFile[] = [];
  for (const f of record) {
    if (f.mode === "symlink") { files.push({ path: f.path, mode: "symlink", target: f.target ?? "" }); continue; }
    // C2.3: a missing blob used to become `new Uint8Array()`, so a rollback wrote zero-byte files over a
    // working install. The store is the only copy; if it is gone, the rollback cannot happen at all.
    const content = store.get(f.digest!);
    if (content === null) throw new StoreError(`the store is missing a file this install needs: ${f.path} (${f.digest})`);
    files.push({ path: f.path, mode: "file", content });
  }
  return files;
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  // A flag that carries no value is not "the next token": `--project` prints in trailing position
  // in the usage line below, has nothing after it, and read as absent until now. Presence is the
  // question for this one, so it is asked directly.
  const bool = (name: string): boolean => rest.includes(name);
  /**
   * D-104: a verb's first word, refused when it is a flag. `repair --confirm` read the flag as the
   * artifact's name and answered `not ours: --confirm`, which names the wrong thing.
   */
  const positional = (verb: string, what: string): string | undefined => {
    const value = rest[0];
    if (value && !value.startsWith("--")) return value;
    deps.out(value ? `${verb}: ${what} comes first, before any flag` : `${verb} requires ${what}`);
    return undefined;
  };
  // A read verb sees both roots unless one is named; `--project` is the alias for `--scope project`.
  const asked = bool("--project") ? "project" : flag("--scope");
  // A value this does not know is refused, never read as "all": on a verb that deletes, a typo
  // would widen the blast radius across both roots in silence.
  if (asked !== undefined && asked !== "user" && asked !== "project" && asked !== "all") {
    deps.out(`unknown scope: ${asked}; the scopes are user, project and all`);
    return EXIT.needsHuman;
  }
  /**
   * D-28: a writing verb acts only when the call says so. The preview below runs before any byte
   * moves; GR-1 replaces this flag with a live grant, not with a different default.
   */
  const confirmed = bool("--confirm");
  // A writing verb touches one root, so `--scope` answers it exactly as `--project` does. `--scope
  // all` names two roots and a write has one, so it is refused rather than narrowed in silence.
  const writes = cmd === "install" || cmd === "remove" || cmd === "repair" || cmd === "authorize";
  if (writes && asked === "all") {
    deps.out(`a writing verb touches one root: name it with --project or --scope project`);
    return EXIT.needsHuman;
  }
  const scope = (asked === "project" ? "project" : "user") as "user" | "project";
  const readScope: Scope | "all" = asked === "user" || asked === "project" ? asked : "all";
  const lockFile = lockPath(deps, scope);
  /**
   * Both locks are read before the verb — `install` re-reads its own behind the writer lock — so a
   * lock naming a path, or a document that is not one, is refused here rather than at each sink:
   * one sentence and exit 5, never a stack trace. Neither root is the default: a project install
   * must be visible to a plain `verify` and a plain `list` (finding 6).
   */
  const readLockOrRefuse = (which: Scope): Lockfile | null => {
    try {
      return readLock(lockPath(deps, which)) ?? { version: 1, entries: [] };
    } catch (error) {
      deps.out(error instanceof LockError ? error.message : `cannot read the lock: ${String(error)}`);
      return null;
    }
  };
  /** A refused name or destination is one message and exit 5; anything else is not ours to swallow. */
  const refused = (check: () => void): boolean => {
    try {
      check();
      return false;
    } catch (error) {
      if (!(error instanceof LockError)) throw error;
      deps.out(error.message);
      return true;
    }
  };
  const userLock = readLockOrRefuse("user");
  const projectLock = readLockOrRefuse("project");
  if (!userLock || !projectLock) return EXIT.needsHuman;
  const locks = { user: userLock, project: projectLock };
  /**
   * The grant is read for the scope a verb writes, and a file the door cannot parse is refused like a
   * malformed lock: one sentence, exit 5, never a stack trace. A read verb that does not write does
   * not read it, so a damaged grant does not cost visibility.
   */
  const grantAt = (which: Scope): Grant | null | undefined => {
    try {
      return readScopeGrant(deps, which);
    } catch (error) {
      if (error instanceof GrantError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
  /** What allowed a write that was not confirmed, printed by the caller (core returns the sentence). */
  const grantedLine = (answer: Allowed, grant: Grant | null): void => {
    const line = grantedLineFor(answer, grant);
    if (line) deps.out(line);
  };
  /** The tail every refusal shares — core's `refusalLinesFor`, with this CLI's project root. */
  const refusalLines = (answer: Refusal, grant: Grant | null, nothing: string, fill: { source?: string; targets?: readonly string[] } = {}): string[] =>
    refusalLinesFor(answer, grant, nothing, deps.projectRoot, fill);
  /** A damaged record is one sentence and exit 5, exactly like a malformed lock. */
  const stateAt = (which: Scope): UserState | null | undefined => {
    try {
      return readState(statePath(deps, which));
    } catch (error) {
      if (error instanceof RecordError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
  /** The matrix as the requested scope sees it: both roots by default, one when `--scope` names it. */

  /**
   * An MCP artifact is a registration, not a copy: one entry per harness, in the file the vendor
   * documents. Everything is read and validated before the first write, and a failure restores the
   * files already written from the undo each write returns.
   */
  const installServer = async (name: string, dir: string, server: McpServer, targets: string[]): Promise<number> => {
    const opts = { home: deps.home, projectRoot: deps.projectRoot };
    const sites: { id: string; site: ConfigTarget }[] = [];
    for (const id of targets) {
      const adapter = adapterById(id);
      if (!adapter) { deps.out(`unknown harness: ${id}`); return EXIT.needsHuman; }
      const site = adapter.config?.(scope, opts);
      if (!site) { deps.out(`${id} has no MCP config file this hub can write`); return EXIT.needsHuman; }
      sites.push({ id, site });
    }
    const destinations = sites.map((s) => s.site.file);
    const source = canonical(resolve(dir));
    const grant = grantAt(scope);
    if (grant === undefined) return EXIT.needsHuman;
    const answer = askDoor({ verb: "install", name, scope, destinations, source, targets, ...previewLaunch(server) }, { confirmed, grant });
    if (!answer.allowed) {
      for (const line of [
        ...previewLines(answer.preview, bool("--show-env") ? server.env : undefined),
        ...refusalLines(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to write`),
      ]) deps.out(line);
      return EXIT.needsHuman;
    }
    grantedLine(answer, grant);
    try {
      return await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
        const current = readLock(lockFile) ?? { version: 1, entries: [] };
        const previous = current.entries.find((e) => e.name === name);
        if (previous && previous.kind !== "mcp_server") {
          deps.out(`conflict: ${name} is already installed as a ${previous.kind}`);
          return EXIT.conflict;
        }
        const existing = sites.map(({ id, site }) => ({ id, site, entries: readConfigEntries(site) }));
        for (const { id, site, entries } of existing) {
          if (Object.hasOwn(entries, name) && !previous?.targets.includes(id)) {
            deps.out(`conflict: ${site.file} already holds a server named ${name} that the hub did not write`);
            deps.out(`conflict: refusing to install ${name} over it; move it aside or remove it yourself`);
            return EXIT.conflict;
          }
        }
        // The door has answered, so the tree is read now and not before: this is the memory the refusal
        // above no longer spends.
        const files = readTree(dir, TREE_CEILING);
        const digest = treeDigest(files);
        const store = new Store(join(stateRoot(deps, scope), "store"));
        store.putTree(files);
        const meta = readMetadata(files);
        store.putMeta(digest, meta);
        const applied: Array<() => void> = [];
        try {
          for (const { site } of existing) applied.push(writeConfigEntry(site, name, site.entry(server)));
          const entry: LockEntry = {
            name, kind: "mcp_server", source: "local", ref: dir, digest,
            license: meta.license, licenseSource: meta.license ? "declared" : "unknown",
            targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1,
          };
          // D-94: the lock write is what makes the config entries the hub's, so it belongs inside the
          // try. It sat after it, and a refused lock left the entry in the harness config.
          writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
        } catch (error) {
          for (const undo of applied.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
          throw error;
        }
        deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
        return EXIT.clean;
      }));
    } catch (error) {
      if (!named(error)) throw error;   // the six the hub phrases; a defect belongs to `main` (S1.14)
      deps.out(error.message);
      return EXIT.needsHuman;
    }
  };

  const repairServer = async (name: string, entry: LockEntry): Promise<number> => {
    const expected = coreExpectedEntries(adapters, entry, scope, deps);
    if (!expected) { deps.out(`the store cannot replay ${name}; reinstall from a source`); return EXIT.needsHuman; }
    const grant = grantAt(scope);
    if (grant === undefined) return EXIT.needsHuman;
    const answer = askDoor({ verb: "repair", name, scope, destinations: expected.map(({ site }) => site.file), targets: entry.targets }, { confirmed, grant });
    if (!answer.allowed) {
      for (const line of [
        `would repair ${name} into ${answer.preview.destinations.join(", ")}`,
        ...refusalLines(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`, { source: canonical(entry.ref) }),
      ]) deps.out(line);
      return EXIT.needsHuman;
    }
    // A repair touches one site per harness, and each write hands back its undo. Without this, a
    // failure on the second site left the first written — a config that half agrees with the lock,
    // which is the same disagreement `removeServer` guards against from the other direction.
    const undone: Array<() => void> = [];
    // D-90: the writer lock is what makes "no other verb is mid-write in this scope" true, and this
    // branch wrote a harness config without it while `remove` and the directory branch above took it.
    await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
      try {
        for (const { site, value } of expected) undone.push(writeConfigEntry(site, name, value));
      } catch (error) {
        for (const undo of undone.reverse()) { try { undo(); } catch { /* the site that failed may be the one that cannot be written */ } }
        throw error;
      }
    }));
    deps.out(`repaired ${name}`);
    return EXIT.clean;
  };

  // D-34: the tree reader answers with its own named error, and the verbs that meet it must not turn
  // it back into a stack trace — `install` reads the artifact before any write, `remove` reads each
  // destination, and neither had a catch. One block, because every verb meets the same fact.
  try {

  // C2.7: `writeAtomic` writes `<dest>.<pid>.tmp` and removes it only when its own catch runs; a SIGKILL
  // between the write and the rename leaves it, and nothing swept them. Called only while the writer
  // lock is held, which is what makes "no live writer owns this" true rather than a guess.
  const sweepTemps = (scopes: readonly Scope[]): number => {
    let removed = 0;
    for (const scope of scopes) {
      const dir = stateRoot(deps, scope);
      let names: string[];
      try { names = readdirSync(dir); } catch { continue; }   // no root yet: nothing was killed there
      for (const name of names) {
        if (!name.endsWith(".tmp")) continue;
        try { rmSync(join(dir, name), { force: true }); removed++; } catch { /* another writer's file */ }
      }
    }
    return removed;
  };

  // C2.10: a kill between `materialize` and `commitIntent` leaves bytes on disk and an `intent` record
  // nothing ever settles. `doctor` counted it; `remove` refused the bytes as "not ours". Every
  // transaction now settles it: the intent's bytes are the bytes the intent names, so it is committed;
  // a destination that is gone, or that holds something else, has its record dropped rather than left
  // as a claim with nothing behind it. Runs beside `sweepTemps`, under the same writer lock.
  const settleIntents = (scope: Scope, store: Store): number => {
    const state = readState(statePath(deps, scope));
    if (!state) return 0;
    let settled = 0;
    for (const record of [...state.records]) {
      if (record.state !== "intent") continue;
      let matches = false;
      try {
        matches = existsSync(record.target) && treeDigest(readTree(record.target, TREE_CEILING)) === record.digest;
      } catch {
        matches = false;
      }
      // A server's intent names a config file, not a tree, so the digest check does not apply to it.
      const present = existsSync(record.target);
      if (matches) { if (commitIntent(statePath(deps, scope), record.target, record.digest)) settled++; continue; }
      if (!present) { forgetTarget(statePath(deps, scope), record.target); settled++; }
    }
    return settled;
  };

  // D-37: a `.hub-*` sibling older than the writer window is a killed install. A temp carries no pid,
  // so the timestamp is all this helper can read — and a slow install's temp looks the same. What
  // makes the sweep safe is where it runs, not this window: `install` sweeps only inside the writer
  // lock, which two installs cannot hold at once.

  switch (cmd) {
    case "authorize": {
      const file = grantPath(deps, scope);
      if (bool("--revoke")) {
        if (!existsSync(file)) { deps.out(`no grant to revoke at ${file}`); return EXIT.clean; }
        await withWriterLock(join(stateRoot(deps, scope), "lock.json"), async () => { rmSync(file, { force: true }); });
        deps.out(`revoked the grant at ${file}`);
        return EXIT.clean;
      }
      // A grant is a person's decision: an automated call can never write one through this verb.
      if (!(deps.isTTY ?? process.stdin.isTTY)) {
        deps.out("authorize requires a terminal: a grant is a person's decision, not an automated call");
        return EXIT.needsHuman;
      }
      const source = flag("--source");
      if (!source || !existsSync(source) || !statSync(source).isDirectory()) {
        deps.out("authorize requires --source <dir> naming an existing directory");
        return EXIT.needsHuman;
      }
      // S1.12: a grant covers the harnesses the person names, and a default covers one they did not.
      const targets = (flag("--targets") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!targets.length) {
        deps.out(`authorize requires --targets: the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`);
        return EXIT.needsHuman;
      }
      const unknownTarget = targets.filter((id) => !adapterById(id));
      if (unknownTarget.length) { deps.out(`unknown harness: ${unknownTarget.join(",")}`); return EXIT.needsHuman; }
      const operations = (flag("--operations") ?? "install,update").split(",").map((s) => s.trim()).filter(Boolean);
      const unknownOperation = operations.filter((op) => !(WRITE_VERBS as readonly string[]).includes(op));
      if (unknownOperation.length) {
        deps.out(`unknown operation: ${unknownOperation.join(",")}; writing verbs are ${WRITE_VERBS.join(", ")}`);
        return EXIT.needsHuman;
      }
      const expiresAt = flag("--expires") ?? null;
      if (expiresAt !== null && !isInstant(expiresAt)) {
        deps.out("--expires must be an ISO 8601 instant with a time and a zone, like 2030-01-01T00:00:00Z; a bare date expires at 00:00 UTC on the day it names");
        return EXIT.needsHuman;
      }
      const root = canonical(resolve(source));
      const question = `type the source path to grant ${root}: `;
      let reply: string;
      if (deps.ask) {
        reply = await deps.ask(question);
      } else {
        const { createInterface } = await import("node:readline/promises");
        const rl = createInterface({ input: process.stdin, output: process.stdout });
        reply = await rl.question(question);
        rl.close();
      }
      if (canonical(resolve(reply.trim())) !== root) { deps.out("the answer did not match; no grant was written"); return EXIT.needsHuman; }
      const value: Grant = {
        version: 1, sources: [root], targets, operations: operations as WriteVerb[], expiresAt,
        grantedAt: new Date().toISOString(),
        // The record says which project it was granted for: the file sits in the user root, and the
        // path it is filed under is what a write into that project is checked against (S1.1).
        projectRoot: scope === "project" ? canonical(deps.projectRoot) : null,
      };
      // C2.2: the grant file is written under the same writer lock as the lock and the state, so a
      // re-issue cannot interleave with a verb reading it, and two grants to one project cannot merge
      // half of each. It is a transaction like any other write.
      await withWriterLock(join(stateRoot(deps, scope), "lock.json"), async () => { writeGrant(file, value); });
      deps.out(`granted ${operations.join(",")} from ${root} to ${targets.join(",")} (${expiresAt === null ? "until revoked" : `until ${expiresAt}`})`);
      deps.out("a grant on a directory covers whatever is put in it later");
      return EXIT.clean;
    }
    case "install": {
      const dir = rest[0];
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return EXIT.needsHuman; }
      // S1.7: the name is the artifact's identity in the lock, so a caller that already holds it —
      // `hub_update`, reinstalling from a ref whose basename is not the entry's — names it here
      // instead of letting the directory decide. `assertArtifactName` judges the value either way.
      const name = flag("--name") ?? dir.split("/").filter(Boolean).pop() ?? "artifact";
      if (refused(() => assertArtifactName(name, "install"))) return EXIT.needsHuman;
      // S1.12: a write names the harness it lands in. A default would write into one nobody named.
      const targets = (flag("--target") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      if (!targets.length) {
        deps.out(`install requires --target: the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`);
        return EXIT.needsHuman;
      }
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
        return EXIT.needsHuman;
      }
      if (artifact.kind === "mcp_server" && artifact.server) return await installServer(name, dir, artifact.server, targets);
      // S1.5: a preview that cannot say what it will write is the defect this reads the tree for, and
      // D-38's memory worry is the ceiling's to hold now — 64 MB, refused before the door spends the
      // rest. A link is recorded, never followed, so the escape check reads names and never bytes.
      const files = readTree(dir, TREE_CEILING);
      // `treeDigest` is the value `putTree` returns; taken before the door and the store so a refused
      // install leaves the caller's home untouched and the preview names the same bytes the lock will.
      const digest = treeDigest(files);
      const root = resolve(dir);
      for (const f of files) {
        if (f.mode !== "symlink") continue;
        const linkTarget = resolve(dirname(join(root, f.path)), f.target ?? "");
        if (linkTarget !== root && !linkTarget.startsWith(`${root}/`)) {
          deps.out(`refused: ${f.path} links outside the artifact (${f.target})`);
          return EXIT.needsHuman;
        }
      }
      const opts = { home: deps.home, projectRoot: deps.projectRoot };
      const planned: { id: string; adapter: NonNullable<ReturnType<typeof adapterById>>; targets: InstallTarget[] }[] = [];
      for (const id of targets) {
        const adapter = adapterById(id);
        if (!adapter) { deps.out(`unknown harness: ${id}`); return EXIT.needsHuman; }
        planned.push({ id, adapter, targets: adapter.targets(scope, opts) });
      }
      const destinations = planned.flatMap((p) => p.targets.map((t) => join(t.base, name)));
      const source = canonical(resolve(dir));
      const grant = grantAt(scope);
      if (grant === undefined) return EXIT.needsHuman;
      // Refusal is the floor, decided in one place: the door answers, this verb renders the answer.
      const answer = askDoor({ verb: "install", name, scope, destinations, source, targets, tree: previewTree(files, digest) }, { confirmed, grant });
      if (!answer.allowed) {
        for (const line of [
          ...previewLines(answer.preview),
          ...refusalLines(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to write`),
        ]) deps.out(line);
        return EXIT.needsHuman;
      }
      grantedLine(answer, grant);
      try {
        return await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
          // Re-read behind the lock: the copy read at the top of the verb may predate a writer that
          // has finished since, and a merge built on it would drop that writer's entry.
          const current = readLock(lockFile) ?? { version: 1, entries: [] };
          // One name is one artifact: a name the lock holds as another kind owns the other copy,
          // and two kinds must never share one lock entry.
          const previousEntry = current.entries.find((e) => e.name === name);
          if (previousEntry && previousEntry.kind !== "skill") {
            deps.out(`conflict: ${name} is already installed as a ${previousEntry.kind}`);
            return EXIT.conflict;
          }
          const state = readState(statePath(deps, scope));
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
            return EXIT.conflict;
          }
          // C2.1: a recorded destination is not a permission to overwrite its contents.
          const installing = new Set(files.map((f) => f.path));
          for (const { dest } of planned.flatMap((p) => p.targets.map((t) => ({ dest: join(t.base, name) })))) {
            if (!assertOwnedTarget(dest, digest, bool("--force"), deps.out, installing)) return EXIT.conflict;
          }
          // The sweep waits until here on purpose: a refused or previewed install must not delete a
          // temp that is the only evidence of what a killed install left, and the writer lock is
          // what makes a temp older than the window nobody's work in progress. A temp's mtime does
          // not advance while bytes go into an existing file, so a slow install looks killed — the
          // lock, not the timestamp, is the guarantee.
          for (const path of interruptedTemps(adapters, deps, [scope])) rmSync(path, { recursive: true, force: true });
          sweepTemps([scope]);
          settleIntents(scope, new Store(join(stateRoot(deps, scope), "store")));
          // Bytes are written from here on: the store is built on the first write, not by
          // construction, so a read-only verb — or an install this guard just refused — leaves the
          // caller's home untouched (the `Store` constructor creates `blobs/` and `trees/`).
          const store = new Store(join(stateRoot(deps, scope), "store"));
          store.putTree(files);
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
          // Merged, never replaced: an install for one harness keeps the destinations an earlier
          // one recorded, so `remove` still reaches every copy the hub put down.
          const previous = current.entries.find((e) => e.name === name);
          const entry: LockEntry = { name, kind: "skill", source: "local", ref: dir, digest, license: meta.license, licenseSource: meta.license ? "declared" : "unknown", targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1 };
          // The lock is the claim, and the state commits only after it: a claim whose lock failed
          // would name bytes nothing can remove.
          writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
          // C2.6: the intent commits only when the destination still hashes to what was written. The
          // store's answer was dropped, and nothing hashed the bytes, so an install whose destination
          // changed under it printed `installed` with no ownership ever recorded.
          for (const { dest } of applied) {
            if (!commitApplied(statePath(deps, scope), dest, digest)) {
              throw new StoreError(`the bytes at ${dest} changed while they were being written; nothing was recorded for it`);
            }
          }
          deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
          return EXIT.clean;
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
            // The verb met this one at its own copy — a directory that refuses the write, a rename it
            // cannot do — so it phrases it here: a named error goes up to the catch that answers the
            // same way, and an unnamed one would otherwise reach `main` as a stack (S1.14).
            if (named(error)) throw error;
            deps.out(error instanceof Error ? error.message : String(error));
            return EXIT.needsHuman;
          }
        }));
      } catch (error) {
        if (!named(error)) throw error;   // a store that is not a directory, a bug: `main` exits 1
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "list": {
      // A3.1: the rows come from the use case, so `hub_list` cannot answer differently. The grant is
      // this verb's own: only `--json` prints it, and reading it earlier cost a person their rows.
      const user = stateAt("user");
      const project = stateAt("project");
      if (user === undefined || project === undefined) return EXIT.needsHuman;
      try {
        const answer = list(adapters, deps, { locks, states: { user, project } }, readScope);
        // The envelope `list --json` documents, built here: only this branch needs the grant, and a
        // damaged one must not cost a person the rows they asked for.
        if (rest.includes("--json")) {
          const grant = grantAt(scope);
          if (grant === undefined) return EXIT.needsHuman;
          deps.out(JSON.stringify({ grant, rows: answer.data }, null, 2));
        }
        else for (const line of answer.lines) deps.out(line);
        return answer.code;
      } catch (error) {
        // A damaged config or record is a sentence and exit 5, as it was when the rows were read here.
        if (!named(error)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "verify": {
      // A3.1: the verb's decision lives in `core/src/usecases.ts`, so an MCP tool reads it without
      // building argv. The CLI keeps what is its own — the refusal below and the printing.
      const user = stateAt("user");
      const project = stateAt("project");
      if (user === undefined || project === undefined) return EXIT.needsHuman;
      try {
        const answer = verify(adapters, deps, { locks, states: { user, project } }, readScope);
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      } catch (error) {
        if (!(error instanceof ConfigError) && !(error instanceof StoreError)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "remove": {
      const name = positional("remove", "an artifact name");
      if (!name) return EXIT.needsHuman;
      // A3.1/A3.6: the removal is a core use case, so `hub_remove` calls it instead of building argv
      // (D-9, 2026-12-09). The verb answers 0 or 5, and refuses before the first delete.
      const answer = await remove(adapters, deps, scope, { name, confirmed, force: bool("--force") });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "doctor": {
      // A3.1: the findings are a core use case, so `hub_doctor` reads them instead of building argv.
      // What stays here is the CLI's own: refusing a damaged record and printing.
      const user = stateAt("user");
      const project = stateAt("project");
      if (user === undefined || project === undefined) return EXIT.needsHuman;
      try {
        const answer = diagnose(adapters, deps, { locks, states: { user, project } }, readScope);
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      } catch (error) {
        if (!named(error)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }

    case "repair": {
      const name = positional("repair", "an artifact name");
      if (!name) return EXIT.needsHuman;
      const entry = locks[scope].entries.find((e) => e.name === name);
      if (!entry) { deps.out(`not ours: ${name}`); return EXIT.needsHuman; }
      // A config entry is repaired from the store's manifest too, but into the file the lock names.
      if (entry.kind === "mcp_server") {
        try { return await repairServer(name, entry); }
        catch (error) {
          if (!named(error)) throw error;   // D-90: the lock refusal this branch now can meet
          deps.out(error.message);
          return EXIT.needsHuman;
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
        deps.out(error.message);   // the rule the record broke, which the read already named
        return EXIT.needsHuman;
      }
      if (!record) { deps.out(`the store cannot replay ${name}'s tree; reinstall from a source`); return EXIT.needsHuman; }
      // A blob that exists and cannot be read is not a missing blob: `store.get` names the cause now,
      // so it is answered here with the same sentence a damaged record gets.
      let files: TreeFile[];
      try {
        files = [];
        for (const f of record) {
          if (f.mode === "symlink") { files.push({ path: f.path, mode: "symlink", target: f.target ?? "" }); continue; }
          const content = store.get(f.digest!);
          if (content === null) throw new StoreError(`the store is missing a file this install needs: ${f.path} (${f.digest})`);
          files.push({ path: f.path, mode: "file", content });
        }
      } catch (error) {
        if (!(error instanceof StoreError)) throw error;
        // The store's own sentence names the file and the digest that is missing; the generic line
        // follows it so the person has both the cause and the way out (C2.3).
        deps.out(error.message);
        deps.out(`the store cannot replay ${name}'s tree; reinstall from a source`);
        return EXIT.needsHuman;
      }
      // The record has to reproduce the tree the lock pinned; one that does not is not a repair.
      if (treeDigest(files) !== entry.digest) { deps.out(`the stored tree no longer matches ${name}'s digest`); return EXIT.needsHuman; }
      const opts = { home: deps.home, projectRoot: deps.projectRoot };
      // Every destination is validated before the first write, so a refused one cannot leave a
      // half-repair behind.
      const destinations: { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string }[] = [];
      for (const id of entry.targets) {
        const adapter = adapterById(id);
        if (!adapter) continue;
        for (const target of adapter.targets(scope, opts)) {
          const dest = join(target.base, name);
          if (refused(() => assertDirectChild(target.base, dest))) return EXIT.needsHuman;
          destinations.push({ adapter, target, dest });
        }
      }
      // C2.1: `repair` puts back a damaged copy of this artifact, so a mismatched digest is expected.
      // A destination holding only files the artifact never named is not that copy.
      const repairing = new Set(record.map((f) => f.path));
      for (const { dest } of destinations) {
        if (!assertOwnedTarget(dest, entry.digest, bool("--force"), deps.out, repairing)) return EXIT.needsHuman;
      }
      // Same floor as install: the destinations are named, nothing is replaced until the call says so.
      const grant = grantAt(scope);
      if (grant === undefined) return EXIT.needsHuman;
      const answer = askDoor({ verb: "repair", name, scope, destinations: destinations.map((d) => d.dest), targets: entry.targets }, { confirmed, grant });
      if (!answer.allowed) {
        for (const line of [
          `would repair ${name} into ${answer.preview.destinations.join(", ")}`,
          ...refusalLines(answer, grant, `nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`, { source: canonical(entry.ref) }),
        ]) deps.out(line);
        return EXIT.needsHuman;
      }
      grantedLine(answer, grant);
      try {
        await writeAllowed(answer, () => withWriterLock(lockFile, async () => {
          for (const { adapter, target, dest } of destinations) {
            // The adapter fills the temporary sibling; rename() cannot replace a non-empty directory,
            // so the damaged copy is deleted after the new one is complete and the sibling takes its name.
            const tmp = join(target.base, `.hub-${randomUUID()}`);
            await adapter.materialize({ name: basename(tmp), files, digest: entry.digest }, target);
            rmSync(dest, { recursive: true, force: true });
            renameSync(tmp, dest);
          }
        }));
      } catch (error) {
        if (!named(error)) throw error;   // a held writer lock is a sentence, not a stack
        deps.out(error.message);
        return EXIT.needsHuman;
      }
      deps.out(`repaired ${name}`);
      return EXIT.clean;
    }
    case "prune": {
      // The store keeps a version nothing names any more, and no read path will ever ask for it:
      // `repair` and `replay` resolve a digest only out of a lock. A digest one scope's lock still
      // names is reachable from the other root's readers (`meta` is read in both), so the reference
      // set is both locks even when only one store is visited.
      const visited: Scope[] = readScope === "all" ? ["user", "project"] : [readScope];
      // A store that does not exist holds nothing and its lock file lives under the state root, so
      // taking that lock would write a directory into a home a preview promised to leave alone.
      const stores = visited.filter((which) => existsSync(join(stateRoot(deps, which), "store")));
      /** The preview and the record of a prune: every path it takes with its size, then the total. */
      const pruneLines = (files: readonly PreviewDelete[], total: string): string[] =>
        [...files.map((f) => `  ${f.path} (${f.size} bytes)`), total];
      const run = async (): Promise<number> => {
        // Re-read behind the lock: an install that finished since the top of the verb has named a
        // digest this prune would otherwise delete.
        const user = readLockOrRefuse("user");
        const project = readLockOrRefuse("project");
        if (!user || !project) return EXIT.needsHuman;
        const namedDigests = new Set([...user.entries, ...project.entries].map((e) => e.digest));
        // A state record, committed or not, names the digest the hub put down, and it outlives the
        // lock entry it was written beside: that copy is the only one `repair` could ever replay, so
        // it is a reference too (S1.6).
        for (const which of ["user", "project"] as const) {
          const state = stateAt(which);
          if (state === undefined) return EXIT.needsHuman;
          for (const record of state?.records ?? []) namedDigests.add(record.digest);
        }
        const records: { scope: Scope; path: string }[] = []; // trees and meta: what nothing names
        const blobs: { scope: Scope; path: string }[] = []; // blobs: what no readable tree names
        let unreadable: string | null = null;
        for (const which of stores) {
          const root = join(stateRoot(deps, which), "store");
          const held = listStore(root);
          const own = (which === "user" ? user : project).entries.map((e) => e.digest);
          const readable = new Set<string>();
          const reachable = new Set<string>();
          for (const digest of namedDigests) {
            const record = readTreeRecordAt(root, digest);
            if (!record) continue;
            readable.add(digest);
            for (const f of record) if (f.digest) reachable.add(f.digest);
          }
          // A digest this store's own lock names has to be replayable here: absent or damaged, its
          // blobs are unknown, so the blob half would be a guess. The other lock's digests are the
          // other store's business — it is where that entry's records live.
          for (const digest of own) if (!readable.has(digest)) unreadable ??= digest;
          for (const digest of held.meta) if (!namedDigests.has(digest)) records.push({ scope: which, path: join(root, "meta", `${digest}.json`) });
          for (const digest of held.trees) if (!namedDigests.has(digest)) records.push({ scope: which, path: join(root, "trees", digest) });
          for (const digest of held.blobs) if (!reachable.has(digest)) blobs.push({ scope: which, path: join(root, "blobs", digest) });
        }
        // A tree names blobs and never the reverse, so trees and meta go first and an interrupted
        // prune leaves extra bytes, never a record pointing at a blob that is gone. A named record
        // that cannot be read hides the blobs it would name, so the blob half is a guess: keep it.
        const doomed = (unreadable ? records : [...records, ...blobs])
          .map((f) => ({ scope: f.scope, path: f.path, size: statSync(f.path).size }));
        // S1.6: `prune` is its own verb, asked once per scope that holds bytes, each against its own
        // root's grant, and nothing is deleted until every one of them has answered. The source axis
        // is the store it would empty — this write names no single artifact to name instead.
        // Only a scope with something doomed is asked: a store an earlier prune left behind holds
        // bytes every lock still names, and its refusal ended a prune another root's grant allowed.
        // With nothing doomed the named scope keeps the floor.
        const answering = doomed.length ? [...new Set(doomed.map((f) => f.scope))] : [scope];
        const answers: { answer: Allowed; grant: Grant | null }[] = [];
        for (const which of answering) {
          const files = doomed.filter((f) => f.scope === which).map(({ path, size }) => ({ path, size }));
          const grant = grantAt(which);
          if (grant === undefined) return EXIT.needsHuman;
          const answer = askDoor(
            { verb: "prune", name: "store", scope: which, source: canonical(join(stateRoot(deps, which), "store")), destinations: files.map((f) => f.path), deletes: files },
            { confirmed, grant },
          );
          if (!answer.allowed) {
            const owed = answer.preview.deletes ?? [];
            const targets = [...new Set((which === "user" ? user : project).entries.flatMap((e) => e.targets))];
            const total = `would delete ${owed.length} files (${owed.reduce((sum, f) => sum + f.size, 0)} bytes); rerun with --confirm to prune`;
            for (const line of pruneLines(owed, total).slice(0, -1)) deps.out(line);   // every file, then the sentence
            for (const line of refusalLines(answer, grant, total, { targets })) deps.out(line);
            return EXIT.needsHuman;
          }
          answers.push({ answer, grant });
        }
        for (const { answer, grant } of answers) {
          // A destructive verb that ran by itself answers why it was allowed, as install, remove and
          // repair do.
          grantedLine(answer, grant);
          writeAllowed(answer, (allowed) => { for (const file of allowed.preview.deletes ?? []) rmSync(file.path, { force: true }); });
        }
        // The record of what went is the list the doors allowed, not a second count of the same bytes.
        const taken = answers.flatMap(({ answer }) => answer.preview.deletes ?? []);
        for (const line of pruneLines(taken, `pruned ${taken.length} files (${taken.reduce((sum, f) => sum + f.size, 0)} bytes)`)) deps.out(line);
        if (unreadable) {
          deps.out(`the store cannot read a tree a lock names (${unreadable.slice(0, 12)}); the blobs were left alone`);
          return EXIT.needsHuman;
        }
        return EXIT.clean;
      };
      // The race this has is with the writers that build a store, so it takes their lock — one per
      // store it visits, in the order the CLI reads the two roots. A lock someone else holds is the
      // answer every other writing verb gives: one sentence and exit 5, never a thrown stack.
      if (!stores.length) return await run();
      try {
        return stores.length === 2
          ? await withWriterLock(lockPath(deps, "user"), async () => await withWriterLock(lockPath(deps, "project"), run))
          : await withWriterLock(lockPath(deps, stores[0]!), run);
      } catch (error) {
        if (!named(error)) throw error;   // a held writer lock is named; a defect belongs to `main`
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "export": {
      const out = flag("--out") ?? "dist";
      const { exportSite } = await import("./site.js");
      try {
        const { files } = exportSite({ home: deps.home, projectRoot: deps.projectRoot }, out, readScope);
        deps.out(`exported ${files.length} files to ${out}`);
        return EXIT.clean;
      } catch (error) {
        if (!named(error)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "serve": {
      const { serveSite } = await import("./site.js");
      const port = Number(flag("--port") ?? 7317);
      try {
        const { url } = await serveSite({ home: deps.home, projectRoot: deps.projectRoot }, port, readScope);
        deps.out(`listening on ${url}`);
        return EXIT.clean;
      } catch (error) {
        // A port that cannot be bound is a fact about the machine, not a defect in the hub: one
        // sentence, and the exit a person can act on.
        const cause = (error as NodeJS.ErrnoException).code;
        // A refused bind is ours to answer; anything else is not ours to swallow (index.ts:191).
        if (!cause) throw error;
        deps.out(cause === "EADDRINUSE" ? `port ${port} is already in use: stop the process holding it, or pass --port` : `serve could not start on port ${port}: ${cause}`);
        return EXIT.needsHuman;
      }
    }
    default:
      deps.out("usage: install <dir> --target <ids> --confirm [--name <name>] [--show-env] [--project|--scope user|project] | list [--json] [--scope user|project|all] | verify [--scope ...] | remove <name> --confirm [--project|--scope user|project] | doctor [--scope ...] | repair <name> --confirm [--project|--scope user|project] | prune [--confirm] [--scope user|project|all] | authorize --source <dir> --targets <ids> [--operations <verbs>] [--expires <iso>] [--revoke] [--project|--scope user|project] | export --out <dir> [--scope ...] | serve [--port n] [--scope ...] — install, remove, repair and authorize take one root, so --scope all is refused there");
      return EXIT.needsHuman;
  }
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    deps.out(error.message);
    return EXIT.needsHuman;
  }
}

/**
 * The process-level door. A refusal the hub named — the only errors whose message is a sentence a
 * person can act on — answers here as one line and exit 5; everything else is rethrown, so a defect
 * still exits 1 with its stack instead of being dressed as a refusal (S1.9).
 */
export async function main(argv: string[], deps: CliDeps): Promise<number> {
  // D-101: with HOME unset every verb read an empty hub and answered clean — `list` said nothing was
  // installed, `verify` said nothing was wrong. The state lives under HOME, so a missing one is a
  // sentence and exit 5, not an empty answer.
  if (!deps.home) {
    deps.out("refused: HOME is not set, and the hub keeps its state under it; set HOME and run again");
    return EXIT.needsHuman;
  }
  try {
    return await runCli(argv, deps);
  } catch (error) {
    if (!named(error)) throw error;
    deps.out(error.message);
    return EXIT.needsHuman;
  }
}
