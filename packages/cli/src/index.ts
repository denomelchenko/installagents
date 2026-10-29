import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { Store, readTree, treeDigest, type TreeFile } from "../../core/src/store.js";
import { LockError, assertArtifactName, assertDirectChild, readLock, writeLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { buildMatrix } from "../../core/src/matrix.js";
import { readMetadata } from "../../core/src/manifest.js";
import { commitIntent, forgetTarget, ownership, readState, recordIntent, type UserState } from "../../core/src/state.js";
import { WRITE_VERBS, askDoor, type WriteVerb } from "../../core/src/authorise.js";
import { GrantError, canonical, readGrant, writeGrant, type Grant } from "../../core/src/grant.js";
import type { InstallTarget, Scope } from "../../core/src/adapter.js";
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
 * One writer at a time per scope. Two installs that both plan against the same lock and both merge
 * into it is how a destination outlives the entry that made it the hub's, so the whole read-plan-
 * write half runs behind this file. A lock left by a killed writer is stale after 30s and is taken.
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
      if (Date.now() - held > 30_000) { rmSync(path, { force: true }); continue; } // stale from a killed writer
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
  const scope = (bool("--project") ? "project" : "user") as "user" | "project";
  /**
   * D-28: a writing verb acts only when the call says so. The preview below runs before any byte
   * moves; GR-1 replaces this flag with a live grant, not with a different default.
   */
  const confirmed = bool("--confirm");
  // A read verb sees both roots unless one is named; `--project` is the alias for `--scope project`.
  const asked = bool("--project") ? "project" : flag("--scope");
  const readScope: Scope | "all" = asked === "user" || asked === "project" ? asked : "all";
  const lockFile = lockPath(deps, scope);
  /**
   * Called immediately before each write, so a read-only verb still leaves the caller's tree exactly
   * as it found it (D-10's second half). On the install path `Store` creates this directory itself,
   * because the store now lives under the same root; this guards the `remove` path, and any future
   * caller of `writeLock` that does not build a store first.
   */
  const ensureLockDir = (): void => { mkdirSync(dirname(lockFile), { recursive: true }); };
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
      return readGrant(grantPath(deps, which));
    } catch (error) {
      if (error instanceof GrantError) { deps.out(error.message); return undefined; }
      throw error;
    }
  };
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
  /** The matrix as the requested scope sees it: both roots by default, one when `--scope` names it. */
  const readRows = () => {
    const rows = buildMatrix(adapters, {
      home: deps.home,
      projectRoot: deps.projectRoot,
      locks,
      states: { user: readState(statePath(deps, "user")), project: readState(statePath(deps, "project")) },
    });
    return readScope === "all" ? rows : rows.filter((r) => r.scope === readScope);
  };

  switch (cmd) {
    case "authorize": {
      const file = grantPath(deps, scope);
      if (bool("--revoke")) {
        if (!existsSync(file)) { deps.out(`no grant to revoke at ${file}`); return EXIT.clean; }
        rmSync(file, { force: true });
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
      if (expiresAt !== null && Number.isNaN(Date.parse(expiresAt))) { deps.out("--expires must be an ISO 8601 instant"); return EXIT.needsHuman; }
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
      const value: Grant = { version: 1, sources: [root], targets, operations: operations as WriteVerb[], expiresAt, grantedAt: new Date().toISOString() };
      writeGrant(file, value);
      deps.out(`granted ${operations.join(",")} from ${root} to ${targets.join(",")} (${expiresAt === null ? "until revoked" : `until ${expiresAt}`})`);
      deps.out("a grant on a directory covers whatever is put in it later");
      return EXIT.clean;
    }
    case "install": {
      const dir = rest[0];
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return EXIT.needsHuman; }
      const name = dir.split("/").filter(Boolean).pop() ?? "artifact";
      if (refused(() => assertArtifactName(name, "install"))) return EXIT.needsHuman;
      const files = readTree(dir);
      const root = resolve(dir);
      for (const f of files) {
        if (f.mode !== "symlink") continue;
        const target = resolve(dirname(join(root, f.path)), f.target ?? "");
        if (target !== root && !target.startsWith(`${root}/`)) {
          deps.out(`refused: ${f.path} links outside the artifact (${f.target})`);
          return EXIT.needsHuman;
        }
      }
      const targets = (flag("--target") ?? "codex").split(",").map((s) => s.trim()).filter(Boolean);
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
      const answer = askDoor({ verb: "install", name, scope, destinations, source, targets }, { confirmed, grant });
      if (!answer.allowed) {
        deps.out(`would install ${name} into ${answer.preview.destinations.join(", ")}`);
        if (answer.reason.startsWith("grant-")) deps.out(`grant refused: ${answer.detail}`);
        deps.out(`nothing was written; the lock is ${lockFile}. rerun with --confirm to write`);
        return EXIT.needsHuman;
      }
      grantedLine(answer.by, "install", source, targets);
      try {
        return await withWriterLock(lockFile, async () => {
          // Re-read behind the lock: the copy read at the top of the verb may predate a writer that
          // has finished since, and a merge built on it would drop that writer's entry.
          const current = readLock(lockFile) ?? { version: 1, entries: [] };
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
          // Bytes are written from here on: the store is built on the first write, not by
          // construction, so a read-only verb — or an install this guard just refused — leaves the
          // caller's home untouched (the `Store` constructor creates `blobs/` and `trees/`).
          const store = new Store(join(stateRoot(deps, scope), "store"));
          store.putTree(files);
          // What the tree declares about itself, read once at install: the axes never re-parse.
          const meta = readMetadata(files);
          store.putMeta(digest, meta);
          const applied: { dest: string; base: string; tmp: string }[] = [];
          try {
            for (const { adapter, targets: plannedTargets } of planned) {
              for (const target of plannedTargets) {
                const dest = join(target.base, name);
                const tmp = join(target.base, `.hub-${randomUUID()}`);
                recordIntent(statePath(deps, scope), dest, digest);
                await adapter.materialize({ name: basename(tmp), files, digest }, target);
                // The adapter filled the temporary sibling; rename is what makes it visible.
                // rename() cannot replace a non-empty directory, so a reinstall clears the old
                // copy here — after the new one is complete, and before anything is committed.
                rmSync(dest, { recursive: true, force: true });
                renameSync(tmp, dest);
                applied.push({ dest, base: target.base, tmp });
                commitIntent(statePath(deps, scope), dest, digest);
              }
            }
          } catch (error) {
            for (const { dest, tmp } of applied) {
              rmSync(dest, { recursive: true, force: true });
              rmSync(tmp, { recursive: true, force: true });
              forgetTarget(statePath(deps, scope), dest);
            }
            throw error;
          }
          // Merged, never replaced: an install for one harness keeps the destinations an earlier
          // one recorded, so `remove` still reaches every copy the hub put down.
          const previous = current.entries.find((e) => e.name === name);
          const entry: LockEntry = { name, kind: "skill", source: "local", ref: dir, digest, license: meta.license, licenseSource: meta.license ? "declared" : "unknown", targets: [...new Set([...(previous?.targets ?? []), ...targets])], renderVersion: 1 };
          writeLock(lockFile, { version: 1, entries: [...current.entries.filter((e) => e.name !== name), entry] });
          deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
          return EXIT.clean;
        });
      } catch (error) {
        deps.out(error instanceof Error ? error.message : String(error));
        return EXIT.needsHuman;
      }
    }
    case "list": {
      const rows = readRows();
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
      const drift = rows.filter((r) => r.state === "drift");
      const missing = rows.filter((r) => r.state === "missing");
      if (drift.length) { for (const r of drift) deps.out(`drift: ${r.name} @ ${r.harness} → ${r.path}`); return EXIT.drift; }
      if (missing.length) { for (const r of missing) deps.out(`missing: ${r.name} @ ${r.harness}`); return EXIT.missing; }
      deps.out(`ok: ${rows.filter((r) => r.origin === "hub").length} hub entries verified`);
      return EXIT.clean;
    }
    case "remove": {
      const name = rest[0];
      if (!name) { deps.out("remove requires an artifact name"); return EXIT.needsHuman; }
      if (refused(() => assertArtifactName(name, "remove"))) return EXIT.needsHuman;
      const entry = locks[scope].entries.find((e) => e.name === name);
      if (!entry) { deps.out(`not ours: ${name}`); return EXIT.needsHuman; }
      const state = readState(statePath(deps, scope));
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
          if (existsSync(dest) && ownership(state, dest) !== "hub") {
            deps.out(`not ours: ${dest} is not a destination the hub recorded`);
            return EXIT.needsHuman;
          }
          destinations.push({ adapter, target, dest });
        }
      }
      // Same floor as install: the destinations are named, nothing is deleted until the call says so.
      const grant = grantAt(scope);
      if (grant === undefined) return EXIT.needsHuman;
      const answer = askDoor({ verb: "remove", name, scope, destinations: destinations.map((d) => d.dest), targets: entry.targets }, { confirmed, grant });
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
      ensureLockDir();
      writeLock(lockFile, { version: 1, entries: locks[scope].entries.filter((e) => e.name !== name) });
      deps.out(`removed ${name}`);
      return EXIT.clean;
    }
    case "doctor": {
      const rows = readRows();
      const grantScopes: readonly Scope[] = readScope === "all" ? ["user", "project"] : [readScope];
      for (const which of grantScopes) {
        const value = grantAt(which);
        if (value === undefined) return EXIT.needsHuman;
        deps.out(grantWords(value, which));
      }
      const bad = rows.filter((r) => r.state === "drift" || r.state === "missing");
      if (!bad.length) { deps.out("nothing to repair"); return EXIT.clean; }
      for (const r of bad) deps.out(`${r.state}: ${r.name} @ ${r.harness} - run repair ${r.name} --confirm${r.scope === "project" ? " --project" : ""}`);
      return bad.some((r) => r.state === "drift") ? EXIT.drift : EXIT.missing;
    }
    case "repair": {
      const name = rest[0];
      if (!name) { deps.out("repair requires an artifact name"); return EXIT.needsHuman; }
      const entry = locks[scope].entries.find((e) => e.name === name);
      if (!entry) { deps.out(`not ours: ${name}`); return EXIT.needsHuman; }
      // The store is opened only once the name and the entry are known: a refused verb still leaves
      // no directory behind (D-10).
      const store = new Store(join(stateRoot(deps, scope), "store"));
      const record = store.readTreeRecord(entry.digest);
      if (!record) { deps.out(`the store cannot replay ${name}'s tree; reinstall from a source`); return EXIT.needsHuman; }
      const files: TreeFile[] = record.map((f) =>
        f.mode === "symlink"
          ? { path: f.path, mode: "symlink", target: f.target ?? "" }
          : { path: f.path, mode: "file", content: store.get(f.digest!) ?? new Uint8Array() },
      );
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
      const grant = grantAt(scope);
      if (grant === undefined) return EXIT.needsHuman;
      const answer = askDoor({ verb: "repair", name, scope, destinations: destinations.map((d) => d.dest), targets: entry.targets }, { confirmed, grant });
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
    case "export": {
      const out = flag("--out") ?? "dist";
      const { exportSite } = await import("./site.js");
      try {
        const { files } = exportSite({ home: deps.home, projectRoot: deps.projectRoot }, out, readScope);
        deps.out(`exported ${files.length} files to ${out}`);
        return EXIT.clean;
      } catch (error) {
        if (!(error instanceof LockError)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "serve": {
      const { serveSite } = await import("./site.js");
      const port = Number(flag("--port") ?? 7317);
      const { url } = await serveSite({ home: deps.home, projectRoot: deps.projectRoot }, port, readScope);
      deps.out(`listening on ${url}`);
      return EXIT.clean;
    }
    default:
      deps.out("usage: install <dir> --target <ids> --confirm [--project] | list [--json] [--scope user|project|all] | verify [--scope ...] | remove <name> --confirm [--project] | doctor [--scope ...] | repair <name> --confirm [--project] | authorize --source <dir> --targets <ids> [--operations <verbs>] [--expires <iso>] [--revoke] [--project] | export --out <dir> [--scope ...] | serve [--port n] [--scope ...]");
      return EXIT.needsHuman;
  }
}
