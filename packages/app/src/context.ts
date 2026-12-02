import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Store, StoreError, sourceTreeDigest, type TreeFile } from "../../core/src/store.js";
import { LockError, readLock, type Lockfile } from "../../core/src/lock.js";
import { buildMatrix, type MatrixRow } from "../../core/src/matrix.js";
import { ConfigError } from "../../core/src/config.js";
import { RecordError, ownership, readState, type UserState } from "../../core/src/state.js";
import { askDoor, type WriteAnswer } from "../../core/src/authorise.js";
import { appendJournal, type JournalEntry } from "../../core/src/journal.js";
import { withWriterLock } from "../../core/src/writerlock.js";
import { GrantError, canonical, issueGrantRecord, readGrant, resolveGrantRecord, type Grant } from "../../core/src/grant.js";
import type { InstallTarget, Scope } from "../../core/src/adapter.js";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "./result.js";

/** The largest source tree a single read will hold in memory, shared by install and grant issuance. */
export const TREE_CEILING = 64 * 1024 * 1024;

/**
 * What a use case runs against: the person's home, the project root, and where its lines go.
 * The CLI passes its own deps through unchanged; the MCP server passes a sink of its own, so
 * the same code serves both and a line is never printed twice and never lost.
 */
export interface AppDeps {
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
  /**
   * How long a writing verb waits on another writer before the retryable refusal. A real run
   * waits the core default of a minute; a test that holds a lock on purpose injects the wait it
   * can afford, so the refusal it is measuring is the lock's and not the clock's.
   */
  writerWaitMs?: number;
}

/**
 * Everything the hub records for a scope lives under one directory: the lock that says what was
 * installed, and the store that holds the bytes it was built from. They move together — a project
 * install whose lock sat in the project while its store sat in `$HOME` would be half-scoped, and
 * would still write into the caller's home, which is the one thing `--project` exists to prevent.
 */
export function stateRoot(deps: AppDeps, scope: "user" | "project"): string {
  return scope === "user" ? join(deps.home, ".installagents") : join(deps.projectRoot, ".installagents");
}

export function lockPath(deps: AppDeps, scope: Scope): string {
  return join(stateRoot(deps, scope), "lock.json");
}

export function statePath(deps: AppDeps, scope: Scope): string {
  return join(stateRoot(deps, scope), "state.json");
}

export function grantPath(deps: AppDeps, scope: Scope): string {
  return join(stateRoot(deps, scope), "grant.json");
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
export function findBlockingDest(dests: { dest: string; id: string }[], lock: Lockfile, state: UserState | null, newDigest: string): { dest: string; id: string } | null {
  for (const { dest, id } of dests) {
    if (!existsSync(dest)) continue;
    if (ownership(state, dest) === "hub") continue;
    const previous = lock.entries.find((e) => dest.endsWith(`/${e.name}`) && e.targets.includes(id) && e.digest === newDigest);
    if (!previous) return { dest, id };
  }
  return null;
}

/** The previous copy a failed install restores: the store already holds every blob it names. */
export function replay(store: Store, digest: string): TreeFile[] | null {
  const record = store.readTreeRecord(digest);
  if (!record) return null;
  return record.map((f) =>
    f.mode === "symlink"
      ? { path: f.path, mode: "symlink" as const, target: f.target ?? "" }
      : { path: f.path, mode: "file" as const, content: store.get(f.digest!) ?? new Uint8Array() },
  );
}

/** The record a project scope resolves in the user root (0.1, D1 variant B). */
export interface ProjectGrantInfo { grant: Grant; id: string; ignored: string[] }

/**
 * The shared ground every use case stands on (1.2): both locks read once and refused as one
 * sentence when malformed, the grant for a scope, the door's inputs, and the matrix rows.
 * A context is one call's worth of state — the lines it produced, in order — so the CLI and
 * the MCP server run the same code and differ only in where the lines go.
 */
export interface Context {
  /** The call's deps, with `out` collecting into `lines` as well as printing. */
  deps: AppDeps;
  /** Every line the call produced, in order. */
  lines: string[];
  /** Both locks, or null when one was refused; the refusal sentence is already in `lines`. */
  locks: { user: Lockfile; project: Lockfile } | null;
  refused: (check: () => void) => boolean;
  readLockOrRefuse: (which: Scope) => Lockfile | null;
  grantsDir: () => string;
  projectGrant: () => ProjectGrantInfo | null | undefined;
  grantAt: (which: Scope) => Grant | null | undefined;
  doorFor: (which: Scope, source?: string) => { grant: Grant | null; fingerprints?: Record<string, string> } | undefined;
  writerOpts: { timeoutMs?: number };
  recheckDoor: (request: Parameters<typeof askDoor>[0], source: string | undefined, confirmed: boolean) => void;
  migrateLegacyProjectGrant: (scope: "user" | "project") => void;
  offerGitignore: () => void;
  legacyProjectGrant: () => string;
  grantWords: (value: Grant | null, which: Scope) => string;
  grantedLine: (by: "confirmation" | "grant", verb: string, source?: string, targets?: readonly string[]) => void;
  stateAt: (which: Scope) => UserState | null | undefined;
  readRows: (readScope: Scope | "all") => MatrixRow[] | null;
  interruptedTemps: (scopes: readonly Scope[]) => string[];
  /**
   * Append one line to a scope's journal (1.4), under that scope's writer lock: nested by
   * token when the caller already holds it, a brief acquisition when it does not, so a
   * refusal written before any lock is taken is still serialized with the commits around
   * it. Resolves to the failure's sentence, or null when the line landed.
   */
  journal: (scope: Scope, fields: Omit<JournalEntry, "at" | "scope" | "grant">) => Promise<string | null>;
}

export function createContext(given: AppDeps): Context {
  const lines: string[] = [];
  const out = (line: string): void => { lines.push(line); given.out(line); };
  const deps: AppDeps = { ...given, out };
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
  /** The wait every writing verb in this run gives another writer (1.1): the core default, or a test's. */
  const writerOpts = deps.writerWaitMs !== undefined ? { timeoutMs: deps.writerWaitMs } : {};
  /**
   * The door asked again at the edge of the commit (1.1). The first answer let a long write
   * start; this one decides whether it may land. A grant revoked or expired, or a source whose
   * fingerprint moved, while the write was running ends it here — before the lock is written and
   * before any intent is committed — with the refusal as the thrown sentence, so the caller's
   * rollback and its one-line answer both happen. A confirmed write consults nothing, as always:
   * `askDoor` with `confirmed` set cannot refuse, so this is a grant path's check only.
   */
  const recheckDoor = (request: Parameters<typeof askDoor>[0], source: string | undefined, confirmed: boolean): void => {
    const door = doorFor(request.scope, source);
    if (door === undefined) throw new Error("the grant could not be re-read while the write was running; nothing was committed");
    const answer: WriteAnswer = askDoor(request, { confirmed, grant: door.grant, fingerprints: door.fingerprints });
    if (!answer.allowed) {
      throw new Error(`the grant changed while the write was running: ${answer.detail ?? answer.reason}; nothing was committed`);
    }
  };
  /**
   * One-time migration of a legacy project grant, CLI and terminal only (0.1): a grant file the
   * project carries is lifted into a record in the user root, fingerprinted as it stands, and
   * left in place but ignored. The MCP server never migrates; a person runs the CLI once.
   */
  let migrationDone = false;
  const migrateLegacyProjectGrant = (scope: "user" | "project"): void => {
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
  const readRows = (readScope: Scope | "all"): MatrixRow[] | null => {
    if (!locks) return null;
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
  const userLock = readLockOrRefuse("user");
  const projectLock = readLockOrRefuse("project");
  const locks = userLock && projectLock ? { user: userLock, project: projectLock } : null;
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
  const journal = async (scope: Scope, fields: Omit<JournalEntry, "at" | "scope" | "grant">): Promise<string | null> => {
    const entry: JournalEntry = {
      at: new Date().toISOString(),
      scope,
      grant: scope === "project" ? projectGrant()?.id ?? null : null,
      ...fields,
    };
    try {
      await withWriterLock(lockPath(deps, scope), async () => {
        appendJournal(stateRoot(deps, scope), entry);
      }, writerOpts);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  };
  return {
    deps, lines, locks, refused, readLockOrRefuse, grantsDir, projectGrant, grantAt, doorFor, writerOpts,
    recheckDoor, migrateLegacyProjectGrant, offerGitignore, legacyProjectGrant, grantWords,
    grantedLine, stateAt, readRows, interruptedTemps, journal,
  };
}
