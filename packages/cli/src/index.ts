import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { Store, StoreError, TREE_CEILING, assertNoLink, listStore, privateDir, readTree, readTreeRecordAt, treeDigest, type TreeFile } from "../../core/src/store.js";
import { LockError, assertArtifactName, assertDirectChild, isInstant, readLock, withWriterLock, writeLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { diagnose, installArtifact, installServer, list, remove, repair, verify } from "../../core/src/usecases.js";
import { ManifestError, readArtifact, readMetadata, type Kind, type McpServer } from "../../core/src/manifest.js";
import { ConfigError, readConfigEntries, writeConfigEntry } from "../../core/src/config.js";
import { RecordError, grantPath, lockPath, readScopeGrant, readState, statePath, stateRoot, type UserState } from "../../core/src/state.js";
import { EXIT, NO_HOME, isNamedError } from "../../core/src/exit.js";
import { WRITE_VERBS, askDoor, authorizeCommand, grantedLineFor, previewLines, refusalLinesFor, writeAllowed, type Allowed, type PreviewDelete, type Refusal, type WriteVerb } from "../../core/src/authorise.js";
import { GrantError, canonical, writeGrant, type Grant } from "../../core/src/grant.js";
import { appendEvent, openJournal } from "../../core/src/journal.js";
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

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  // D-121: both spellings carry the value. `--target codex` and `--target=codex` read alike.
  const flag = (name: string): string | undefined => {
    const inline = rest.find((tok) => tok.startsWith(name + "="));
    if (inline) return inline.slice(name.length + 1);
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
  /**
   * D-116/D-121: the first parse refusal in `rest` as a full line, or null. An unknown flag
   * names the flag; a value on a bool flag refuses; a value flag seen again in either spelling
   * refuses, because taking the first in silence would act on a destination nobody chose. A
   * positional past the verb's count refuses too (D-122): the first surplus token is named,
   * because a second word taken in silence is a destination nobody chose either.
   */
  const valueFlags = new Set(["--name", "--target", "--scope", "--out", "--port", "--source", "--targets", "--operations", "--expires"]);
  const parseGuard = (allowed: ReadonlySet<string>, expectedPositionals: number): string | null => {
    const seen = new Set<string>();
    let positionals = 0;
    for (let i = 0; i < rest.length; i++) {
      const tok = rest[i]!;
      if (!tok.startsWith("--")) {
        positionals++;
        if (positionals > expectedPositionals) return "unexpected argument: " + tok;
        continue;
      }
      const eq = tok.indexOf("=");
      const name = eq >= 0 ? tok.slice(0, eq) : tok;
      if (!allowed.has(name)) return "unknown flag: " + name;
      if (eq >= 0 && !valueFlags.has(name)) return "unexpected value for " + name;
      if (valueFlags.has(name)) {
        if (seen.has(name)) return "flag " + name + " given twice";
        seen.add(name);
        // D-122: the token after a value flag is its value, not a positional, unless it is a flag.
        if (eq < 0) {
          if (rest[i + 1] === undefined || rest[i + 1]!.startsWith("--")) return "flag " + name + " requires a value";
          i++;
        }
      }
    }
    return null;
  };
  // A read verb sees both roots unless one is named; `--project` is the alias for `--scope project`.
  if (bool("--project") && rest.some((tok) => tok === "--scope" || tok.startsWith("--scope="))) {
    deps.out("--project and --scope cannot be used together; name one root");
    return EXIT.needsHuman;
  }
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


  // D-34: the tree reader answers with its own named error, and the verbs that meet it must not turn
  // it back into a stack trace — `install` reads the artifact before any write, `remove` reads each
  // destination, and neither had a catch. One block, because every verb meets the same fact.
  try {

  // D-37: a `.hub-*` sibling older than the writer window is a killed install. A temp carries no pid,
  // so the timestamp is all this helper can read — and a slow install's temp looks the same. What
  // makes the sweep safe is where it runs, not this window: `install` sweeps only inside the writer
  // lock, which two installs cannot hold at once.

  switch (cmd) {
    case "authorize": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--revoke', '--source', '--targets', '--operations', '--expires']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const file = grantPath(deps, scope);
      if (bool("--revoke")) {
        if (!existsSync(file)) { deps.out(`no grant to revoke at ${file}`); return EXIT.clean; }
        await withWriterLock(join(stateRoot(deps, scope), "lock.json"), async () => {
          openJournal(deps, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
          rmSync(file, { force: true });
          // §3: the revoke's last act. Its own verb, because a line that says `grant` for both
          // directions cannot be read; the targets went with the file, so none are named.
          appendEvent(deps, scope, { verb: "revoke", name: "", targets: [] });
        });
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
      const targets = [...new Set((flag("--targets") ?? "").split(",").map((s) => s.trim()).filter(Boolean))];
      if (!targets.length) {
        deps.out(`authorize requires --targets: the harnesses this hub knows are ${adapters.map((a) => a.id).join(", ")}`);
        return EXIT.needsHuman;
      }
      const unknownTarget = targets.filter((id) => !adapterById(id));
      if (unknownTarget.length) { deps.out(`unknown harness: ${unknownTarget.join(",")}`); return EXIT.needsHuman; }
      const operations = [...new Set((flag("--operations") ?? "install,update").split(",").map((s) => s.trim()).filter(Boolean))];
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
      await withWriterLock(join(stateRoot(deps, scope), "lock.json"), async () => {
        openJournal(deps, scope);   // §4: a damaged trail refuses the verb, and a gap the crash left is closed
        writeGrant(file, value);
        // §3: after the grant write, inside the same lock. The targets are the harness ids it grants;
        // the source is a path, which the journal drops rather than copies (§1).
        appendEvent(deps, scope, { verb: "grant", name: "", targets: value.targets });
      });
      deps.out(`granted ${operations.join(",")} from ${root} to ${targets.join(",")} (${expiresAt === null ? "until revoked" : `until ${expiresAt}`})`);
      deps.out("a grant on a directory covers whatever is put in it later");
      return EXIT.clean;
    }
    case "install": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--name', '--target', '--show-env', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const dir = rest[0];
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return EXIT.needsHuman; }
      // A3.6/A3.6a: both use cases validate the same three things for a caller that reaches them with
      // no argv. These stay because this case is the surface a person types into, and it reads the
      // manifest before either use case is called.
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
      // A3.6a: a registration is a transaction of its own (`installServer`), so it is a core use case
      // too and no surface builds argv for it. A3.1: the directory copy is `installArtifact`.
      if (artifact.kind === "mcp_server" && artifact.server) {
        const answer = await installServer(adapters, deps, scope, { name, dir, server: artifact.server, targets, confirmed, showEnv: bool("--show-env") });
        for (const line of answer.lines) deps.out(line);
        return answer.code;
      }
      const answer = await installArtifact(adapters, deps, scope, { dir, name, targets, confirmed, force: bool("--force") });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "list": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--json']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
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
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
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
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--target', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      if (!name) return EXIT.needsHuman;
      // A3.1/A3.6: the removal is a core use case, so `hub_remove` calls it instead of building argv
      // (D-9, 2026-12-09). The verb answers 0 or 5, and refuses before the first delete.
      const targets = (flag("--target") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
      const answer = await remove(adapters, deps, scope, { name, confirmed, force: bool("--force"), ...(targets.length ? { targets } : {}) });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "doctor": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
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
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--force']), 1);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      if (!name) return EXIT.needsHuman;
      // A3.6b: the repair is a core use case, as install and remove already are (D-9); both shapes
      // live in usecases.ts, and this case parses, calls, and prints the Decision.
      const answer = await repair(adapters, deps, scope, { name, confirmed, force: bool("--force") });
      for (const line of answer.lines) deps.out(line);
      return answer.code;
    }
    case "prune": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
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
        const answers: { answer: Allowed; grant: Grant | null; which: Scope }[] = [];
        for (const which of answering) {
          const files = doomed.filter((f) => f.scope === which).map(({ path, size }) => ({ path, size }));
          const grant = grantAt(which);
          if (grant === undefined) return EXIT.needsHuman;
          const answer = askDoor(
            { verb: "prune", name: "", scope: which, source: canonical(join(stateRoot(deps, which), "store")), destinations: files.map((f) => f.path), deletes: files },
            { confirmed, grant },
          );
          if (!answer.allowed) {
            const owed = answer.preview.deletes ?? [];
            const targets = [...new Set((which === "user" ? user : project).entries.flatMap((e) => e.targets))];
            const total = `would delete ${owed.length} files (${owed.reduce((sum, f) => sum + f.size, 0)} bytes); rerun with --confirm to prune`;
            // A prune that would delete nothing asked for nothing: appending here would create the very
            // state root its own sentence promises to leave alone (S1.6's "creates nothing"). The line
            // lands before the sentence is printed, so a journal failure is what the person reads (§3.2).
            if (owed.length) appendEvent(deps, which, { verb: "refusal", name: "", targets });
            for (const line of pruneLines(owed, total).slice(0, -1)) deps.out(line);   // every file, then the sentence
            for (const line of refusalLines(answer, grant, total, { targets })) deps.out(line);
            return EXIT.needsHuman;
          }
          answers.push({ answer, grant, which });
        }
        for (const { answer, grant, which } of answers) {
          // A destructive verb that ran by itself answers why it was allowed, as install, remove and
          // repair do.
          grantedLine(answer, grant);
          writeAllowed(answer, (allowed) => {
            const deleted = allowed.preview.deletes ?? [];
            // §4: the root this sweep is about to change is read first, under this root's lock, so damage
            // refuses the prune instead of deleting past a trail it cannot append to. It sits here and not
            // at the top of the verb: a preview deletes nothing, and a root with nothing doomed writes
            // nothing — refusing those on damage would answer a question the run never asked.
            if (deleted.length) openJournal(deps, which);
            for (const file of deleted) rmSync(file.path, { force: true });
            // §2/§3: one line per root this sweep changed — `prune` is the verb that touches both. A
            // root whose store held nothing is not a change and appends none.
            if (deleted.length) appendEvent(deps, which, { verb: "prune", name: "", targets: [] });
          });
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
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--out']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const out = flag("--out");
      // D-126 (F5): no inferred ./dist - the site is written where --out names or not at all.
      if (!out) { deps.out("export needs --out <dir>: the site is written there, never ./dist by surprise"); return EXIT.needsHuman; }
      const { exportSite } = await import("./site.js");
      try {
        const { files } = exportSite({ home: deps.home, projectRoot: deps.projectRoot }, out, readScope);
        deps.out(`exported ${files.length} files to ${out}`);
        return EXIT.clean;
      } catch (error) {
        // D-123: an out path the filesystem refuses (a file where the directory belongs, a file as
        // its parent) names the path and the OS code in one sentence; a defect still escapes.
        const cause = (error as NodeJS.ErrnoException).code;
        if (cause) {
          deps.out(`cannot export to ${out}: ${cause}`);
          return EXIT.needsHuman;
        }
        if (!named(error)) throw error;
        deps.out(error.message);
        return EXIT.needsHuman;
      }
    }
    case "serve": {
      const bad = parseGuard(new Set(['--project', '--scope', '--confirm', '--port']), 0);
      if (bad) { deps.out(bad); return EXIT.needsHuman; }
      const { serveSite } = await import("./site.js");
      // D-123: refuse an unusable port before binding, with the raw value named; the default stands.
      const rawPort = flag("--port");
      const port = rawPort === undefined ? 7317 : /^[1-9]\d{0,4}$/.test(rawPort) ? Number(rawPort) : NaN;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        deps.out(`invalid port: ${rawPort}`);
        return EXIT.needsHuman;
      }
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
      deps.out("usage: install <dir> --target <ids> --confirm [--name <name>] [--show-env] [--project|--scope user|project] | list [--json] [--scope user|project|all] | verify [--scope ...] | remove <name> --confirm [--target <ids>] [--project|--scope user|project] | doctor [--scope ...] | repair <name> --confirm [--project|--scope user|project] | prune [--confirm] [--scope user|project|all] | authorize --source <dir> --targets <ids> [--operations <verbs>] [--expires <iso>] [--revoke] [--project|--scope user|project] | export --out <dir> [--scope ...] | serve [--port n] [--scope ...] — install, remove, repair and authorize take one root, so --scope all is refused there");
      return EXIT.needsHuman;
  }
  } catch (error) {
    // D-138: a named refusal the hub phrases (a journal that will not write included) is answered
    // here with its sentence and exit 5, as main answers it; an unnamed defect still throws to main.
    if (!named(error)) throw error;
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
    deps.out(NO_HOME);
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
