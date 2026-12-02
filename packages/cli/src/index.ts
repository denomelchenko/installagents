import { existsSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { StoreError, sourceTreeDigest } from "../../core/src/store.js";
import { LockError, isInstant } from "../../core/src/lock.js";
import { ConfigError } from "../../core/src/config.js";
import { RecordError } from "../../core/src/state.js";
import { WRITE_VERBS, type WriteVerb } from "../../core/src/authorise.js";
import { canonical, issueGrantRecord, revokeGrantRecords, writeGrant, type Grant } from "../../core/src/grant.js";
import { createContext, grantPath, TREE_CEILING } from "../../app/src/context.js";
import { EXIT } from "../../app/src/result.js";
import { doctorUseCase, listUseCase, verifyUseCase } from "../../app/src/read.js";
import { installUseCase } from "../../app/src/install.js";
import { removeUseCase } from "../../app/src/remove.js";
import { repairUseCase } from "../../app/src/repair.js";
import { pruneUseCase } from "../../app/src/prune.js";
export { EXIT };
import type { Scope } from "../../core/src/adapter.js";
import { adapterById } from "../../adapters/src/registry.js";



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
  /**
   * How long a writing verb waits on another writer before the retryable refusal. A real run
   * waits the core default of a minute; a test that holds a lock on purpose injects the wait it
   * can afford, so the refusal it is measuring is the lock's and not the clock's.
   */
  writerWaitMs?: number;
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
  /**
   * The shared ground (1.2): both locks, the grant, the door's inputs and the matrix rows live
   * in the app layer's context now, so the CLI and the MCP server run the same code. Every
   * verb but authorize, export and serve is a use case behind this context; a refused lock is
   * the one early return, its sentence already printed by the context.
   */
  const ctx = createContext(deps);
  if (!ctx.locks) return EXIT.needsHuman;
  const { grantsDir } = ctx;
  const migrateLegacyProjectGrant = (): void => ctx.migrateLegacyProjectGrant(scope);

  // D-34: the tree reader answers with its own named error, and the verbs that meet it must not turn
  // it back into a stack trace — `install` reads the artifact before any write, `remove` reads each
  // destination, and neither had a catch. One block, because every verb meets the same fact.
  try {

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
      const dir = rest[0];
      const targets = (flag("--target") ?? "codex").split(",").map((s) => s.trim()).filter(Boolean);
      return (await installUseCase(ctx, { dir: dir ?? "", targets, scope, confirmed })).exit;
    }
    case "list": {
      return listUseCase(ctx, { scope: readScope, grantScope: scope, json: rest.includes("--json") }).exit;
    }
    case "verify": {
      return verifyUseCase(ctx, { scope: readScope }).exit;
    }
    case "remove": {
      return (await removeUseCase(ctx, { name: rest[0] ?? "", scope, confirmed })).exit;
    }
    case "doctor": {
      return doctorUseCase(ctx, { scope: readScope }).exit;
    }
    case "repair": {
      return (await repairUseCase(ctx, { name: rest[0] ?? "", scope, confirmed })).exit;
    }
    case "prune": {
      return (await pruneUseCase(ctx, { scope: readScope, confirmed })).exit;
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
