import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { Dirent } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { Store, StoreError, listStore, readTree, readTreeRecordAt, sourceFiles, sourceTreeDigest, treeDigest, type TreeFile } from "../../core/src/store.js";
import { LockError, assertArtifactName, assertDirectChild, isInstant, readLock, writeLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { buildMatrix, type MatrixRow } from "../../core/src/matrix.js";
import { ManifestError, readArtifact, readMetadata, readStoredServer, type Kind, type McpServer } from "../../core/src/manifest.js";
import { ConfigError, readConfigEntries, removeConfigEntry, sameJson, writeConfigEntry } from "../../core/src/config.js";
import { RecordError, commitIntent, forgetTarget, ownership, readState, recordIntent, writeState, type UserState } from "../../core/src/state.js";
import { WRITE_VERBS, askDoor, type WriteVerb } from "../../core/src/authorise.js";
import { GrantError, canonical, grantRecordId, issueGrantRecord, listGrantRecordIds, readGrant, resolveGrantRecord, revokeGrantRecords, writeGrant, type Grant } from "../../core/src/grant.js";
import type { ConfigTarget, InstallTarget, Scope } from "../../core/src/adapter.js";
import { adapters, adapterById } from "../../adapters/src/registry.js";

/** The largest source tree a single read will hold in memory, shared by install and grant issuance. */
const TREE_CEILING = 64 * 1024 * 1024;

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
export const EXIT = { clean: 0, missing: 1, conflict: 2, drift: 3, needsHuman: 5 } as const;

/**
 * Everything the hub records for a scope lives under one directory: the lock that says what was
 * installed, and the store that holds the bytes it was built from. They move together — a project
 * install whose lock sat in the project while its store sat in `$HOME` would be half-scoped, and
 * would still write into the caller's home, which is the one thing `--project` exists to prevent.
 */
function stateRoot(deps: CliDeps, scope: "user" | "project"): string {
  return scope === "user" ? join(deps.home, ".installagents") : join(deps.projectRoot, ".installagents");
}

function lockPath(deps: CliDeps, scope: Scope): string {
  return join(stateRoot(deps, scope), "lock.json");
}

function statePath(deps: CliDeps, scope: Scope): string {
  return join(stateRoot(deps, scope), "state.json");
}

function grantPath(deps: CliDeps, scope: Scope): string {
  return join(stateRoot(deps, scope), "grant.json");
}

const WRITER = (lockFile: string): string => `${lockFile}.writer`;

/**
 * Whether the pid written into a writer file is a live process. The pid is the only field that says
 * who holds the file — the mtime is set once at creation and never moves, so a slow holder's file
 * ages exactly like a killed writer's. Content that names no pid answers no, and the caller's
 * ageing rule decides that case on its own, as it always has.
 */
function holderAlive(path: string): boolean {
  let pid: number;
  try {
    pid = Number(readFileSync(path, "utf8").trim());
  } catch {
    return false; // released between the attempt and the read: the caller retries the take
  }
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM reads backwards: the pid exists under another user, so the holder is alive.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One writer at a time per scope. Two installs that both plan against the same lock and both merge
 * into it is how a destination outlives the entry that made it the hub's, so the whole read-plan-
 * write half runs behind this file. A lock left by a killed writer is stale after 30s — and its
 * pid is gone, which is what keeps a live holder that has run that long from being evicted.
 */
async function withWriterLock<T>(lockFile: string, body: () => Promise<T>): Promise<T> {
  const path = WRITER(lockFile);
  const deadline = Date.now() + 2000;
  for (;;) {
    try {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, String(process.pid), { flag: "wx" });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let held: number;
      try {
        held = statSync(path).mtimeMs;
      } catch {
        continue; // the holder released it between the attempt and the read: try to take it again
      }
      if (Date.now() - held > 30_000 && !holderAlive(path)) { rmSync(path, { force: true }); continue; } // a killed writer's file
      if (Date.now() > deadline) throw new Error("another install is running; try again in a moment");
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await body();
  } finally {
    rmSync(path, { force: true });
  }
}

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

/** The previous copy a failed install restores: the store already holds every blob it names. */
function replay(store: Store, digest: string): TreeFile[] | null {
  const record = store.readTreeRecord(digest);
  if (!record) return null;
  return record.map((f) =>
    f.mode === "symlink"
      ? { path: f.path, mode: "symlink" as const, target: f.target ?? "" }
      : { path: f.path, mode: "file" as const, content: store.get(f.digest!) ?? new Uint8Array() },
  );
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
   *
   * Phase 0.1: the project scope reads no grant file the project carries. A grant.json inside the
   * project was the hole the audit's first finding names — a cloned repository carried its own
   * permission and the agent's writes into that project were authorised by the project itself.
   * Project grants live as records in the user root instead (step 2, below).
   */
  /**
   * Phase 0.1 step 2: a project grant is a record in the user root's `grants/` directory, bound
   * to this project's canonical path and to the fingerprint of its source at issuance (decision
   * D1, variant B). The project itself still carries no readable grant; resolution looks only at
   * records in the person's own root. A damaged record prints one sentence and answers
   * `undefined`, which every writing verb treats as needsHuman for this scope alone.
   */
  const grantsDir = (): string => join(stateRoot(deps, "user"), "grants");
  interface ProjectGrantInfo { grant: Grant; id: string; ignored: string[] }
  const projectGrant = (): ProjectGrantInfo | null | undefined => {
    try {
      const resolved = resolveGrantRecord(grantsDir(), canonical(deps.projectRoot));
      return resolved ? { grant: resolved.active.grant, id: resolved.active.id, ignored: resolved.ignored } : null;
    } catch (error) {
      if (error instanceof GrantError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
  const grantAt = (which: Scope): Grant | null | undefined => {
    if (which === "project") {
      const info = projectGrant();
      return info === undefined ? undefined : info?.grant ?? null;
    }
    try {
      return readGrant(grantPath(deps, which));
    } catch (error) {
      if (error instanceof GrantError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
  /**
   * The door's inputs for one verb: the grant, and — when the verb carries a source and the
   * grant binds sources by fingerprint — the source root's current fingerprint. Reading a tree
   * that cannot be fingerprinted (a special file, an over-ceiling tree) is one sentence and
   * `undefined`: the write is refused, never guessed at.
   */
  const doorFor = (which: Scope, source?: string): { grant: Grant | null; fingerprints?: Record<string, string> } | undefined => {
    const grant = grantAt(which);
    if (grant === undefined) return undefined;
    if (!grant?.digests || source === undefined) return { grant };
    const root = grant.sources.find((r) => source === r || source.startsWith(`${r}/`));
    if (!root || grant.digests[root] === undefined) return { grant, fingerprints: {} };
    try {
      return { grant, fingerprints: { [root]: sourceTreeDigest(root, TREE_CEILING) } };
    } catch (error) {
      if (error instanceof StoreError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
  /**
   * One-time migration of a legacy project grant, CLI and terminal only (0.1): a grant file the
   * project carries is lifted into a record in the user root, fingerprinted as it stands, and
   * left in place but ignored. The MCP server never migrates; a person runs the CLI once.
   */
  let migrationDone = false;
  const migrateLegacyProjectGrant = (): void => {
    if (migrationDone || scope !== "project") return;
    migrationDone = true;
    const legacy = legacyProjectGrant();
    if (!existsSync(legacy)) return;
    if (projectGrant()) return;                     // a record already governs this project
    if (!(deps.isTTY ?? process.stdin.isTTY)) return;
    let old: Grant | null;
    try {
      old = readGrant(legacy);
    } catch {
      return;                                        // a damaged legacy file is named by doctor, not migrated
    }
    if (!old) return;
    const digests: Record<string, string> = {};
    try {
      for (const root of old.sources) digests[root] = sourceTreeDigest(root, TREE_CEILING);
    } catch (error) {
      if (error instanceof StoreError) { deps.out(error.message); return; }
      throw error;
    }
    const id = issueGrantRecord(grantsDir(), { ...old, project: canonical(deps.projectRoot), digests });
    deps.out(`migrated the project grant from ${legacy} into the user root (record ${id}); the file in the project is never read`);
  };
  /** The `.gitignore` block offered once, at the first project write (0.1). */
  const offerGitignore = (): void => {
    const gitignore = join(deps.projectRoot, ".gitignore");
    const held = existsSync(gitignore) ? readFileSync(gitignore, "utf8") : "";
    if (held.includes(".installagents/state.json")) return;
    deps.out("keep the hub's working files out of git; add to .gitignore:");
    deps.out(".installagents/state.json");
    deps.out(".installagents/journal.jsonl");
    deps.out(".installagents/store/");
  };
  /** The grant file a project may carry in its own tree. Never read; `doctor` names it instead. */
  const legacyProjectGrant = (): string => join(deps.projectRoot, ".installagents", "grant.json");
  /** The grant in words, one line, for `doctor`. */
  const grantWords = (value: Grant | null, which: Scope): string => {
    if (!value) return `grant (${which}): none; every write needs --confirm`;
    const until = value.expiresAt === null
      ? "until revoked"
      : Date.parse(value.expiresAt) <= Date.now() ? `expired at ${value.expiresAt}` : `until ${value.expiresAt}`;
    return `grant (${which}): ${value.operations.join(",")} from ${value.sources.join(", ")} to ${value.targets.join(",")}, ${until}`;
  };
  /** What allowed a write that was not confirmed, so the record answers why it happened by itself. */
  const grantedLine = (by: "confirmation" | "grant", verb: string, source?: string, targets?: readonly string[]): void => {
    if (by !== "grant") return;
    deps.out(`authorised by grant: ${verb}${source ? ` from ${source}` : ""}${targets && targets.length ? ` to ${targets.join(",")}` : ""}`);
  };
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
  const readRows = (): MatrixRow[] | null => {
    const user = stateAt("user");
    const project = stateAt("project");
    if (user === undefined || project === undefined) return null;
    try {
      const rows = buildMatrix(adapters, { home: deps.home, projectRoot: deps.projectRoot, locks, states: { user, project } });
      return readScope === "all" ? rows : rows.filter((r) => r.scope === readScope);
    } catch (error) {
      if (!(error instanceof ConfigError) && !(error instanceof StoreError)) throw error;
      deps.out(error.message);
      return null;
    }
  };

  /**
   * An MCP artifact is a registration, not a copy: one entry per harness, in the file the vendor
   * documents. Everything is read and validated before the first write, and a failure restores the
   * files already written from the undo each write returns.
   */
  const installServer = async (name: string, dir: string, files: TreeFile[], server: McpServer, targets: string[]): Promise<number> => {
    const firstProjectWrite = scope === "project" && !existsSync(lockFile);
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
    // When the granted root is the artifact itself, the fingerprint comes from the files already
    // read for this install: one read serves the check and the write (0.1).
    let fingerprints: Record<string, string> | undefined;
    if (grant?.digests?.[source] !== undefined) {
      fingerprints = { [source]: treeDigest(sourceFiles(files)) };
    } else {
      const door = doorFor(scope, source);
      if (door === undefined) return EXIT.needsHuman;
      fingerprints = door.fingerprints;
    }
    const answer = askDoor({ verb: "install", name, scope, destinations, source, targets }, { confirmed, grant, fingerprints });
    if (!answer.allowed) {
      deps.out(`would install ${name} into ${answer.preview.destinations.join(", ")}`);
      if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
      deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to write`);
      return EXIT.needsHuman;
    }
    grantedLine(answer.by, "install", source, targets);
    try {
      return await withWriterLock(lockFile, async () => {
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
        const digest = treeDigest(files);
        const store = new Store(join(stateRoot(deps, scope), "store"));
        store.putTree(files);
        if (grant?.digests?.[source] !== undefined && grant.digests[source] !== treeDigest(sourceFiles(files))) {
          throw new StoreError("the tree that reached the store does not match the fingerprint the grant was issued against; nothing was installed");
        }
        const meta = readMetadata(files);
        store.putMeta(digest, meta);
        const applied: Array<() => void> = [];
        try {
          for (const { site } of existing) applied.push(writeConfigEntry(site, name, site.entry(server)));
        } catch (error) {
          for (const undo of applied.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
          throw error;
        }
        const entry: LockEntry = {
          name, kind: "mcp_server", source: "local", ref: dir, digest,
          license: meta.license, licenseSource: meta.license ? "declared" : "unknown",
          targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1,
        };
        writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
        if (firstProjectWrite) offerGitignore();
        deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
        return EXIT.clean;
      });
    } catch (error) {
      deps.out(error instanceof Error ? error.message : String(error));
      return EXIT.needsHuman;
    }
  };

  /** The config files the lock entry's harnesses declare in this scope. Never `adapter.targets()`. */
  const configSites = (entry: LockEntry): ConfigTarget[] =>
    entry.targets.flatMap((id) => {
      const site = adapterById(id)?.config?.(scope, { home: deps.home, projectRoot: deps.projectRoot });
      return site ? [site] : [];
    });

  /** The entry each file should hold, read from the store's copy of the manifest; null when it cannot. */
  const expectedEntries = (entry: LockEntry): { site: ConfigTarget; value: Record<string, unknown> }[] | null => {
    let server: McpServer | null;
    try {
      server = readStoredServer(join(stateRoot(deps, scope), "store"), entry.digest);
    } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      server = null;   // an unreadable record cannot be replayed either, and `remove` already says so
    }
    if (!server) return null;
    return configSites(entry).map((site) => ({ site, value: site.entry(server) }));
  };

  const removeServer = async (name: string, entry: LockEntry): Promise<number> => {
    const expected = expectedEntries(entry);
    if (!expected) { deps.out(`the store cannot replay ${name}; reinstall it from a source before removing`); return EXIT.needsHuman; }
    const present = expected.filter(({ site }) => Object.hasOwn(readConfigEntries(site), name));
    const drifted = present.filter(({ site, value }) => !sameJson(readConfigEntries(site)[name], value));
    if (drifted.length) {
      deps.out(`not ours: ${drifted[0]!.site.file} holds a ${name} that differs from the recorded entry`);
      deps.out(`run repair ${name} --confirm to put the recorded entry back, then remove`);
      return EXIT.needsHuman;
    }
    const destinations = present.map(({ site }) => site.file);
    const door = doorFor(scope);
    if (door === undefined) return EXIT.needsHuman;
    const answer = askDoor({ verb: "remove", name, scope, destinations, targets: entry.targets }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
    if (!answer.allowed) {
      deps.out(`would remove ${name} from ${answer.preview.destinations.join(", ")}`);
      if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
      deps.out(`nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`);
      return EXIT.needsHuman;
    }
    // The lock is what `list` and `verify` read, so a config entry deleted while the lock still names
    // it is a state that disagrees with itself. Each removal hands back its undo, so a failed lock
    // write puts the config back rather than leaving half a removal behind.
    const undone: Array<() => void> = [];
    try {
      for (const { site } of present) undone.push(removeConfigEntry(site, name).undo);
      writeLock(lockFile, { version: 1, entries: locks[scope].entries.filter((e) => e.name !== name) });
    } catch (error) {
      for (const undo of undone.reverse()) { try { undo(); } catch { /* the one that failed may be the one that cannot be written */ } }
      throw error;
    }
    deps.out(`removed ${name}`);
    return EXIT.clean;
  };

  const repairServer = async (name: string, entry: LockEntry): Promise<number> => {
    const expected = expectedEntries(entry);
    if (!expected) { deps.out(`the store cannot replay ${name}; reinstall from a source`); return EXIT.needsHuman; }
    const door = doorFor(scope);
    if (door === undefined) return EXIT.needsHuman;
    const answer = askDoor({ verb: "repair", name, scope, destinations: expected.map(({ site }) => site.file), targets: entry.targets }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
    if (!answer.allowed) {
      deps.out(`would repair ${name} into ${answer.preview.destinations.join(", ")}`);
      if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
      deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`);
      return EXIT.needsHuman;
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
    deps.out(`repaired ${name}`);
    return EXIT.clean;
  };

  // D-34: the tree reader answers with its own named error, and the verbs that meet it must not turn
  // it back into a stack trace — `install` reads the artifact before any write, `remove` reads each
  // destination, and neither had a catch. One block, because every verb meets the same fact.
  try {
  // D-38: the most an install will read from its source before refusing.
  const INSTALL_CEILING = TREE_CEILING;

  // D-37: a `.hub-*` sibling older than the writer window is a killed install. A temp carries no pid,
  // so the timestamp is all this helper can read — and a slow install's temp looks the same. What
  // makes the sweep safe is where it runs, not this window: `install` sweeps only inside the writer
  // lock, which two installs cannot hold at once.
  const interruptedTemps = (scopes: readonly Scope[]): string[] => {
    const found: string[] = [];
    const scopeOpts = { home: deps.home, projectRoot: deps.projectRoot };
    for (const adapter of adapters) {
      for (const scope of scopes) {
        for (const target of adapter.targets(scope, scopeOpts) as InstallTarget[]) {
          if (!existsSync(target.base)) continue;
          let names: string[];
          try {
            // A base can exist and not be a directory — a file where a root should be is a state the
            // matrix already reports — and scanning it is not this verb's failure to raise.
            if (!statSync(target.base).isDirectory()) continue;
            names = readdirSync(target.base);
          } catch {
            continue;
          }
          for (const name of names) {
            if (!name.startsWith(".hub-")) continue;
            const path = join(target.base, name);
            try {
              if (Date.now() - statSync(path).mtimeMs < 30_000) continue;
            } catch {
              continue;
            }
            found.push(path);
          }
        }
      }
    }
    return [...new Set(found)];
  };

  switch (cmd) {
    case "authorize": {
      const file = grantPath(deps, scope);
      if (bool("--revoke")) {
        const record = flag("--record");
        if (record !== undefined) {
          const removed = revokeGrantRecords(grantsDir(), record);
          deps.out(removed ? `revoked the grant record ${record.replace(/\.json$/, "")}` : `no grant record matches ${record}`);
          return EXIT.clean;
        }
        if (scope === "project") {
          const removed = revokeGrantRecords(grantsDir(), canonical(deps.projectRoot));
          deps.out(removed ? `revoked ${removed} grant record${removed === 1 ? "" : "s"} for ${canonical(deps.projectRoot)}` : `no grant record for ${canonical(deps.projectRoot)}`);
          return EXIT.clean;
        }
        if (!existsSync(file)) { deps.out(`no grant to revoke at ${file}`); return EXIT.clean; }
        rmSync(file, { force: true });
        deps.out(`revoked the grant at ${file}`);
        return EXIT.clean;
      }
      // A terminal run of authorize is one of the two moments a legacy project grant migrates
      // (0.1); the issuing path below then replaces the migrated record if the person reissues.
      migrateLegacyProjectGrant();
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
      const targets = (flag("--targets") ?? "codex").split(",").map((s) => s.trim()).filter(Boolean);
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
      if (scope === "project") {
        // A project grant binds the source as it stands (0.1): the fingerprint is taken now, at
        // issuance, and a tree that cannot be fingerprinted is refused here rather than per use.
        let fingerprint: string;
        try {
          fingerprint = sourceTreeDigest(root, TREE_CEILING);
        } catch (error) {
          if (!(error instanceof StoreError)) throw error;
          deps.out(error.message);
          return EXIT.needsHuman;
        }
        const value: Grant = {
          version: 1, sources: [root], targets, operations: operations as WriteVerb[], expiresAt,
          grantedAt: new Date().toISOString(), project: canonical(deps.projectRoot), digests: { [root]: fingerprint },
        };
        const id = issueGrantRecord(grantsDir(), value);
        deps.out(`granted ${operations.join(",")} from ${root} to ${targets.join(",")} (${expiresAt === null ? "until revoked" : `until ${expiresAt}`}) for project ${canonical(deps.projectRoot)} (record ${id})`);
        deps.out("the grant is bound to the source as it stands; changing the source ends it until it is reissued");
        return EXIT.clean;
      }
      const value: Grant = { version: 1, sources: [root], targets, operations: operations as WriteVerb[], expiresAt, grantedAt: new Date().toISOString() };
      writeGrant(file, value);
      deps.out(`granted ${operations.join(",")} from ${root} to ${targets.join(",")} (${expiresAt === null ? "until revoked" : `until ${expiresAt}`})`);
      deps.out("a grant on a directory covers whatever is put in it later");
      return EXIT.clean;
    }
    case "install": {
      migrateLegacyProjectGrant();
      const firstProjectWrite = scope === "project" && !existsSync(lockFile);
      const dir = rest[0];
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return EXIT.needsHuman; }
      const name = dir.split("/").filter(Boolean).pop() ?? "artifact";
      if (refused(() => assertArtifactName(name, "install"))) return EXIT.needsHuman;
      const targets = (flag("--target") ?? "codex").split(",").map((s) => s.trim()).filter(Boolean);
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
      if (artifact.kind === "mcp_server" && artifact.server) return await installServer(name, dir, readTree(dir, INSTALL_CEILING), artifact.server, targets);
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
      if (escape) { deps.out(`refused: ${escape}`); return EXIT.needsHuman; }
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
      // A grant that binds this source by fingerprint reads the tree before the door, because the
      // fingerprint is computed from the install's own read: one read serves the check and the
      // write, so the tree cannot change between them (0.1). Any other grant keeps the door
      // first, and the tree is read only after it answers.
      let preRead: TreeFile[] | undefined;
      let fingerprints: Record<string, string> | undefined;
      if (grant?.digests?.[source] !== undefined) {
        preRead = readTree(dir, INSTALL_CEILING);
        fingerprints = { [source]: treeDigest(sourceFiles(preRead)) };
      } else {
        const door = doorFor(scope, source);
        if (door === undefined) return EXIT.needsHuman;
        fingerprints = door.fingerprints;
      }
      // Refusal is the floor, decided in one place: the door answers, this verb renders the answer.
      const answer = askDoor({ verb: "install", name, scope, destinations, source, targets }, { confirmed, grant, fingerprints });
      if (!answer.allowed) {
        deps.out(`would install ${name} into ${answer.preview.destinations.join(", ")}`);
        if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
        deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to write`);
        return EXIT.needsHuman;
      }
      grantedLine(answer.by, "install", source, targets);
      // The door has answered, so the tree is read now and not before: this is the memory the refusal
      // above no longer spends. A fingerprint-bound install already holds its read.
      const files = preRead ?? readTree(dir, INSTALL_CEILING);
      const root = resolve(dir);
      for (const f of files) {
        if (f.mode !== "symlink") continue;
        const linkTarget = resolve(dirname(join(root, f.path)), f.target ?? "");
        if (linkTarget !== root && !linkTarget.startsWith(`${root}/`)) {
          deps.out(`refused: ${f.path} links outside the artifact (${f.target})`);
          return EXIT.needsHuman;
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
            return EXIT.conflict;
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
            return EXIT.conflict;
          }
          // The sweep waits until here on purpose: a refused or previewed install must not delete a
          // temp that is the only evidence of what a killed install left, and the writer lock is
          // what makes a temp older than the window nobody's work in progress. A temp's mtime does
          // not advance while bytes go into an existing file, so a slow install looks killed — the
          // lock, not the timestamp, is the guarantee.
          for (const path of interruptedTemps([scope])) rmSync(path, { recursive: true, force: true });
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
          // Merged, never replaced: an install for one harness keeps the destinations an earlier
          // one recorded, so `remove` still reaches every copy the hub put down.
          const previous = current.entries.find((e) => e.name === name);
          const entry: LockEntry = { name, kind: "skill", source: "local", ref: dir, digest, license: meta.license, licenseSource: meta.license ? "declared" : "unknown", targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1 };
          // The lock is the claim, and the state commits only after it: a claim whose lock failed
          // would name bytes nothing can remove.
          writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
          for (const { dest } of applied) commitIntent(statePath(deps, scope), dest, digest);
          if (firstProjectWrite) offerGitignore();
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
            throw error;
          }
        });
      } catch (error) {
        deps.out(error instanceof Error ? error.message : String(error));
        return EXIT.needsHuman;
      }
    }
    case "list": {
      const rows = readRows();
      if (!rows) return EXIT.needsHuman;
      if (rest.includes("--json")) {
        const grant = grantAt(scope);
        if (grant === undefined) return EXIT.needsHuman;
        deps.out(JSON.stringify({ grant, rows }, null, 2));
        return EXIT.clean;
      }
      for (const r of rows) deps.out(`${r.origin === "hub" ? "•" : " "} ${r.name}\t${r.harness}\t${r.state}`);
      return EXIT.clean;
    }
    case "verify": {
      const rows = readRows();
      if (!rows) return EXIT.needsHuman;
      const drift = rows.filter((r) => r.state === "drift");
      const missing = rows.filter((r) => r.state === "missing");
      if (drift.length) { for (const r of drift) deps.out(`drift: ${r.name} @ ${r.harness} → ${r.path}`); return EXIT.drift; }
      if (missing.length) { for (const r of missing) deps.out(`missing: ${r.name} @ ${r.harness}`); return EXIT.missing; }
      deps.out(`ok: ${rows.filter((r) => r.origin === "hub").length} hub entries verified`);
      return EXIT.clean;
    }
    case "remove": {
      migrateLegacyProjectGrant();
      const name = rest[0];
      if (!name) { deps.out("remove requires an artifact name"); return EXIT.needsHuman; }
      if (refused(() => assertArtifactName(name, "remove"))) return EXIT.needsHuman;
      const entry = locks[scope].entries.find((e) => e.name === name);
      if (!entry) { deps.out(`not ours: ${name}`); return EXIT.needsHuman; }
      // A config destination is the file itself, not a child of a skills root, so the directory
      // branch below does not apply and the dated state never records it.
      // A config the person cannot parse is the state `remove` exists to get them out of, so it is
      // answered with the sentence rather than thrown into `bin.ts`, which has no `catch`.
      if (entry.kind === "mcp_server") {
        try { return await removeServer(name, entry); }
        catch (error) {
          if (!(error instanceof ConfigError)) throw error;
          deps.out(error.message);
          return EXIT.needsHuman;
        }
      }
      const state = stateAt(scope);
      if (state === undefined) return EXIT.needsHuman;
      const opts = { home: deps.home, projectRoot: deps.projectRoot };
      // Every destination is validated before the first delete, so a refused name cannot leave a
      // half-removal behind.
      const destinations: { adapter: NonNullable<ReturnType<typeof adapterById>>; target: InstallTarget; dest: string }[] = [];
      for (const id of entry.targets) {
        const adapter = adapterById(id);
        if (!adapter) continue;
        for (const target of adapter.targets(scope, opts)) {
          const dest = join(target.base, name);
          if (refused(() => assertDirectChild(target.base, dest))) return EXIT.needsHuman;
          // Ownership is a destination, not a name: a same-name directory in another harness root is
          // not the hub's to delete just because the lock uses that name. Absent bytes are skipped —
          // there is nothing there to take, and `forgetTarget` still clears the record.
          // Rule 25: bytes that match the lock's digest are the hub's evidence even when the dated
          // record is gone, which is what an older, lock-only install looks like. Remove takes them
          // back directly instead of requiring a reinstall first.
          const matchesLock = existsSync(dest) && treeDigest(readTree(dest)) === entry.digest;
          if (existsSync(dest) && ownership(state, dest) !== "hub" && !matchesLock) {
            deps.out(`not ours: ${dest} is not a destination the hub recorded`);
            return EXIT.needsHuman;
          }
          destinations.push({ adapter, target, dest });
        }
      }
      // A destination the adapters no longer list keeps its record and still reads as ours. The
      // record names it; its bytes matching the lock's digest are what makes deleting it safe, so a
      // hand-edited record cannot point this at arbitrary files.
      const listed = new Set(destinations.map((d) => d.dest));
      const stale = (state?.records ?? [])
        .filter((r) => r.state === "committed" && basename(r.target) === name && r.digest === entry.digest && !listed.has(r.target))
        .filter((r) => existsSync(r.target) && treeDigest(readTree(r.target)) === entry.digest)
        .map((r) => r.target);
      // Same floor as install: the destinations are named, nothing is deleted until the call says so.
      const door = doorFor(scope);
      if (door === undefined) return EXIT.needsHuman;
      const answer = askDoor({ verb: "remove", name, scope, destinations: [...destinations.map((d) => d.dest), ...stale], targets: entry.targets }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
      if (!answer.allowed) {
        deps.out(`would remove ${name} from ${answer.preview.destinations.join(", ")}`);
        if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
        deps.out(`nothing was deleted; the lock is ${lockFile}. rerun with --confirm to remove`);
        return EXIT.needsHuman;
      }
      grantedLine(answer.by, "remove", undefined, entry.targets);
      for (const { adapter, target, dest } of destinations) {
        if (existsSync(dest)) await adapter.dematerialize({ target, dest, mode: "copy", digest: entry.digest });
        forgetTarget(statePath(deps, scope), dest);
      }
      for (const path of stale) {
        rmSync(path, { recursive: true, force: true });
        forgetTarget(statePath(deps, scope), path);
      }
      writeLock(lockFile, { version: 1, entries: locks[scope].entries.filter((e) => e.name !== name) });
      deps.out(`removed ${name}`);
      return EXIT.clean;
    }
    case "doctor": {
      const rows = readRows();
      if (!rows) return EXIT.needsHuman;
      const grantScopes: readonly Scope[] = readScope === "all" ? ["user", "project"] : [readScope];
      for (const which of grantScopes) {
        if (which === "project") {
          const info = projectGrant();
          if (info === undefined) return EXIT.needsHuman;
          if (!info) { deps.out(grantWords(null, "project")); continue; }
          const value = info.grant;
          const until = value.expiresAt === null
            ? "until revoked"
            : Date.parse(value.expiresAt) <= Date.now() ? `expired at ${value.expiresAt}` : `until ${value.expiresAt}`;
          deps.out(`grant (project): ${value.operations.join(",")} from ${value.sources.join(", ")} to ${value.targets.join(",")}, ${until}, bound to ${value.project} (record ${info.id})`);
          for (const ignored of info.ignored) deps.out(`grant (project): record ${ignored} is ignored; only the newest record for this project is in force`);
          continue;
        }
        const value = grantAt(which);
        if (value === undefined) return EXIT.needsHuman;
        deps.out(grantWords(value, which));
      }
      // A grant file inside the project is never read (0.1): saying so plainly is what
      // turns a silent no-op into an instruction the person can act on.
      if (grantScopes.includes("project") && existsSync(legacyProjectGrant())) {
        deps.out(projectGrant()
          ? `grant (project): the grant file inside the project at ${legacyProjectGrant()} is never read; the record in the user root governs this project`
          : `grant (project): the grant file inside the project at ${legacyProjectGrant()} is never read and has no effect; a grant for this project is issued from a terminal with authorize --project`);
      }
      // Permissions are part of the boundary (0.1, D8): the state root and the records in it are
      // the person's own, and a wider mode is named here. Doctor reports; it does not tighten.
      {
        const userRoot = stateRoot(deps, "user");
        const warn = (path: string, what: string): void => {
          const mode = statSync(path, { throwIfNoEntry: false })?.mode;
          if (mode !== undefined && (mode & 0o077) !== 0) {
            deps.out(`permissions: ${path} is 0${(mode & 0o777).toString(8)}; ${what} is created 0${what === "the state root" || what === "the grants directory" ? "700" : "600"} and should not be readable by other users`);
          }
        };
        warn(userRoot, "the state root");
        warn(grantPath(deps, "user"), "a grant file");
        warn(grantsDir(), "the grants directory");
        for (const id of listGrantRecordIds(grantsDir())) warn(join(grantsDir(), `${id}.json`), "a grant record");
        for (const digest of listStore(join(userRoot, "store")).meta) warn(join(userRoot, "store", "meta", `${digest}.json`), "a meta record");
      }
      // Reconciliation on read: a committed record for a destination no row reaches is stale, and
      // saving it is not the same as it being current. Reported here rather than written on a read.
      const seen = new Set(rows.map((r) => r.path));
      const stale: string[] = [];
      for (const which of ["user", "project"] as const) {
        const value = stateAt(which);
        if (value === undefined) return EXIT.needsHuman;
        for (const record of value?.records ?? []) {
          if (record.state === "committed" && !seen.has(record.target) && existsSync(record.target)) stale.push(record.target);
        }
      }
      for (const path of stale) deps.out(`stale: ${path} - no adapter lists this root any more; remove its artifact --confirm takes it back`);
      // A killed install leaves a temporary sibling, an uncommitted intent and no lock entry, so
      // nothing else in this verb can reach it: `ownership` calls those bytes foreign.
      const interrupted = interruptedTemps(["user", "project"]);
      for (const path of interrupted) deps.out(`interrupted: ${path} - a killed install left this; the next install in this base clears it, or delete the directory`);
      const bad = rows.filter((r) => r.state === "drift" || r.state === "missing");
      if (!bad.length && !stale.length && !interrupted.length) { deps.out("nothing to repair"); return EXIT.clean; }
      for (const r of bad) deps.out(`${r.state}: ${r.name} @ ${r.harness} - run repair ${r.name} --confirm${r.scope === "project" ? " --project" : ""}`);
      return bad.some((r) => r.state === "drift") || stale.length || interrupted.length ? EXIT.drift : EXIT.missing;
    }
    case "repair": {
      migrateLegacyProjectGrant();
      const name = rest[0];
      if (!name) { deps.out("repair requires an artifact name"); return EXIT.needsHuman; }
      const entry = locks[scope].entries.find((e) => e.name === name);
      if (!entry) { deps.out(`not ours: ${name}`); return EXIT.needsHuman; }
      // A config entry is repaired from the store's manifest too, but into the file the lock names.
      if (entry.kind === "mcp_server") {
        try { return await repairServer(name, entry); }
        catch (error) {
          if (!(error instanceof ConfigError)) throw error;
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
        record = null;
      }
      if (!record) { deps.out(`the store cannot replay ${name}'s tree; reinstall from a source`); return EXIT.needsHuman; }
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
      // Same floor as install: the destinations are named, nothing is replaced until the call says so.
      const door = doorFor(scope);
      if (door === undefined) return EXIT.needsHuman;
      const answer = askDoor({ verb: "repair", name, scope, destinations: destinations.map((d) => d.dest), targets: entry.targets }, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
      if (!answer.allowed) {
        deps.out(`would repair ${name} into ${answer.preview.destinations.join(", ")}`);
        if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
        deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to repair`);
        return EXIT.needsHuman;
      }
      grantedLine(answer.by, "repair", undefined, entry.targets);
      for (const { adapter, target, dest } of destinations) {
        // The adapter fills the temporary sibling; rename() cannot replace a non-empty directory,
        // so the damaged copy is deleted after the new one is complete and the sibling takes its name.
        const tmp = join(target.base, `.hub-${randomUUID()}`);
        await adapter.materialize({ name: basename(tmp), files, digest: entry.digest }, target);
        rmSync(dest, { recursive: true, force: true });
        renameSync(tmp, dest);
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
      const run = async (): Promise<number> => {
        // Re-read behind the lock: an install that finished since the top of the verb has named a
        // digest this prune would otherwise delete.
        const user = readLockOrRefuse("user");
        const project = readLockOrRefuse("project");
        if (!user || !project) return EXIT.needsHuman;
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
        if (!confirmed) {
          deps.out(`would delete ${doomed.length} files (${bytes} bytes); rerun with --confirm to prune`);
          return EXIT.needsHuman;
        }
        for (const path of doomed) rmSync(path, { force: true });
        deps.out(`pruned ${doomed.length} files (${bytes} bytes)`);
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
        deps.out(error instanceof Error ? error.message : String(error));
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
        if (!(error instanceof LockError) && !(error instanceof RecordError) && !(error instanceof ConfigError) && !(error instanceof StoreError)) throw error;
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
      deps.out("usage: install <dir> --target <ids> --confirm [--project|--scope user|project] | list [--json] [--scope user|project|all] | verify [--scope ...] | remove <name> --confirm [--project|--scope user|project] | doctor [--scope ...] | repair <name> --confirm [--project|--scope user|project] | prune [--confirm] [--scope user|project|all] | authorize --source <dir> --targets <ids> [--operations <verbs>] [--expires <iso>] [--revoke [--record <id>]] [--project|--scope user|project] | export --out <dir> [--scope ...] | serve [--port n] [--scope ...] — a writing verb takes one root, so --scope all is refused");
      return EXIT.needsHuman;
  }
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    deps.out(error.message);
    return EXIT.needsHuman;
  }
}
