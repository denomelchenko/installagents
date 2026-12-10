import { statSync } from "node:fs";
import { canonical, type Grant } from "./grant.js";
import type { McpServer } from "./manifest.js";
import type { Scope } from "./adapter.js";
import type { TreeFile } from "./store.js";

/**
 * The one door every write passes. A verb asks with the write it is about to perform and gets either
 * an answer it may act on or a refusal that names the axis which failed.
 *
 * A confirmation always works and consults nothing. A grant removes the need to ask until it expires
 * or is revoked. The decision itself lives here and only here; `grant.ts` owns the file and the
 * canonical-path comparison.
 */
export type WriteVerb = "install" | "remove" | "repair" | "update" | "prune";

/** The door's inventory, in the order the usage line names the verbs. */
export const WRITE_VERBS: readonly WriteVerb[] = ["install", "remove", "repair", "update", "prune"];

export interface WriteRequest {
  verb: WriteVerb;
  name: string;
  scope: "user" | "project";
  /** Absolute paths the verb would create, replace or delete, already validated by the caller. */
  destinations: readonly string[];
  /** The local source, for a verb that reads one. Canonical when a door is asked. */
  source?: string;
  /** The harness ids the write targets, for a surface that names them. */
  targets?: readonly string[];
  /** The tree the write would copy. Absent for a registration, which copies nothing (S1.5). */
  tree?: PreviewTree;
  /** The records a verb that empties a store would delete, each with its size (S1.6). */
  deletes?: readonly PreviewDelete[];
  /** The launch an `mcp_server` artifact registers; `env` carries lengths, never values (S1.5). */
  command?: string;
  args?: readonly string[];
  env?: readonly PreviewEnv[];
}

/** One file a write would put down: its size in bytes, and where a link points. */
export interface PreviewFile {
  path: string;
  mode: "file" | "symlink";
  size?: number;
  target?: string;
}

/** A tree as a preview shows it: every file, and the one digest of the whole. */
export interface PreviewTree {
  files: readonly PreviewFile[];
  digest: string;
}

/** A record a store-wide verb would delete: its path, and its size in bytes. */
export interface PreviewDelete {
  path: string;
  size: number;
}

/** An env key and the length of its value. The value never enters the preview a surface keeps. */
export interface PreviewEnv {
  key: string;
  length: number;
}

/** The axis that refused, or the floor itself. The CLI prints one sentence per value. */
export type RefusalReason = "not-confirmed" | "grant-expired" | "grant-source" | "grant-target" | "grant-operation";

export interface Refusal {
  allowed: false;
  reason: RefusalReason;
  preview: WriteRequest;
  /** The refused value, so the person can fix the grant in one edit. */
  detail?: string;
}

/**
 * One word as the shell needs it: quoted only when it would otherwise be split. A path with a space
 * is one argument, and the line stays something a person can paste (S1.14).
 */
const shellWord = (value: string): string => (/^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, `'\\''`)}'`);

/**
 * The command that would authorise the write a door just refused, with the paths and lists that
 * write asked for (S1.14). `fill` supplies an axis a request carries none of — a `remove` names no
 * source, a `prune` no harness — and null is the honest answer when the command would not run:
 * `authorize` requires an existing *directory* as its source, and a grant naming no harness grants
 * nothing.
 *
 * A project grant is filed under the directory `authorize` is run in, and a project-scope write is
 * answered by the grant filed for its project, so the line moves there first: pasted from any other
 * checkout it would silently grant that one, and this project's write would stay refused.
 */
export function authorizeCommand(
  request: WriteRequest,
  fill: { source?: string; targets?: readonly string[]; projectRoot?: string } = {},
): string | null {
  const source = request.source ?? fill.source;
  const targets = request.targets?.length ? request.targets : fill.targets;
  if (source === undefined || statSync(source, { throwIfNoEntry: false })?.isDirectory() !== true) return null;
  if (!targets?.length) return null;
  const command = `installagents authorize --source ${shellWord(source)} --targets ${shellWord(targets.join(","))} --operations ${request.verb} --scope ${request.scope}`;
  if (request.scope !== "project") return command;
  if (fill.projectRoot === undefined) return null;   // a line naming no project would grant the wrong one
  return `cd ${shellWord(canonical(fill.projectRoot))} && ${command}`;
}

/**
 * The only value a writing branch may act on. The constructor is private, so the one place an
 * `Allowed` is minted is `askDoor`, and `writeAllowed` needs one: a write that goes through it cannot
 * be built without an answer. It does not follow that no verb can write unasked — a call to `rmSync`
 * compiles — so the type is the shape of the answer, not a proof that everyone asked. It carries the
 * preview it was asked about, so the branch that acts and the branch that refuses render the same
 * answer.
 */
export class Allowed {
  readonly allowed: true = true;
  private constructor(readonly by: "confirmation" | "grant", readonly preview: WriteRequest) {}
}

/** The only minting site. Not exported: an exported factory would hand the brand back to every caller. */
function mint(request: WriteRequest, by: "confirmation" | "grant"): Allowed {
  // A private constructor is callable only inside the class body, so the single minting site names it
  // through one local cast; nothing outside this function can.
  const Mint = Allowed as unknown as new (by: "confirmation" | "grant", preview: WriteRequest) => Allowed;
  return new Mint(by, request);
}

/**
 * The one way a caller may reach a write. Its argument is the door's answer, so a call site that never
 * asked has nothing to pass and a refusal has nothing it may act on; the body runs with the answer in
 * hand, and `preview` is what a person was shown.
 */
export function writeAllowed<T>(answer: Allowed, body: (allowed: Allowed) => T): T {
  return body(answer);
}

/** The preview of a tree: each file's size in bytes, a link's target, and the digest of the whole. */
export function previewTree(files: readonly TreeFile[], digest: string): PreviewTree {
  return {
    digest,
    files: files.map((f) => (f.mode === "symlink"
      ? { path: f.path, mode: "symlink" as const, target: f.target ?? "" }
      : { path: f.path, mode: "file" as const, size: f.content?.length ?? 0 })),
  };
}

/** The preview of a launch: the command and args verbatim, and each env key with the length of its value. */
export function previewLaunch(server: McpServer): { command: string; args: readonly string[]; env: readonly PreviewEnv[] } {
  return {
    command: server.command,
    args: server.args ?? [],
    env: Object.entries(server.env ?? {}).map(([key, value]) => ({ key, length: Buffer.byteLength(value) })),
  };
}

const PREPOSITION: Record<WriteVerb, string> = { install: "into", remove: "from", repair: "into", update: "into", prune: "from" };

/**
 * The preview a person reads before saying yes: what lands where, every file with its size, the tree
 * digest, and a server's launch. `reveal` is the CLI's `--show-env`; a tool surface has no such option,
 * so an env value leaves only the terminal that asked for it (S1.5).
 */
export function previewLines(request: WriteRequest, reveal?: Readonly<Record<string, string>>): string[] {
  const lines = [`would ${request.verb} ${request.name} ${PREPOSITION[request.verb]} ${request.destinations.join(", ")}`];
  for (const file of request.tree?.files ?? []) {
    lines.push(file.mode === "symlink" ? `  ${file.path} symlink -> ${file.target ?? ""}` : `  ${file.path} (${file.size ?? 0} bytes)`);
  }
  if (request.tree) lines.push(`  tree ${request.tree.digest}`);
  if (request.command !== undefined) {
    lines.push(`  command ${request.command}`);
    for (const arg of request.args ?? []) lines.push(`  arg ${arg}`);
    for (const env of request.env ?? []) {
      const value = reveal?.[env.key];
      lines.push(`  env ${env.key}${value === undefined ? ` (${env.length} bytes)` : `=${value} (${env.length} bytes)`}`);
    }
  }
  return lines;
}

export type WriteAnswer = Allowed | Refusal;

/**
 * One question, four axes in the order a refusal names them: confirmed, expiry, source, targets,
 * operation. The first failure is the axis reported, so a person fixes one edit at a time. A request
 * without a source or without targets skips the axis it cannot have; every writing verb passes the
 * targets it would write.
 */
export function askDoor(
  request: WriteRequest,
  opts: { confirmed: boolean; grant?: Grant | null; now?: Date },
): WriteAnswer {
  // The floor: a deliberate confirmation never needs a grant, and a dead grant cannot take it away.
  if (opts.confirmed) return mint(request, "confirmation");
  const grant = opts.grant;
  if (!grant) return { allowed: false, reason: "not-confirmed", preview: request };
  const now = (opts.now ?? new Date()).getTime();
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= now) {
    return { allowed: false, reason: "grant-expired", preview: request, detail: `the grant expired at ${grant.expiresAt}` };
  }
  if (request.source !== undefined) {
    const source = request.source;
    if (!grant.sources.some((root) => source === root || source.startsWith(`${root}/`))) {
      return { allowed: false, reason: "grant-source", preview: request, detail: `the source ${source} is outside every granted root` };
    }
  }
  if (request.targets !== undefined && request.targets.length > 0) {
    const missing = request.targets.find((t) => !grant.targets.includes(t));
    if (missing !== undefined) {
      return { allowed: false, reason: "grant-target", preview: request, detail: `the target ${missing} is not granted` };
    }
  }
  if (!grant.operations.includes(request.verb)) {
    return { allowed: false, reason: "grant-operation", preview: request, detail: `the operation ${request.verb} is not granted` };
  }
  return mint(request, "grant");
}

/**
 * How a grant is named in one line: the root it authorises, and — for a project grant — the canonical
 * project it is bound to, which is the one thing that says which checkout it speaks for (S1.1). Every
 * line that names a grant reads it from here, so they cannot disagree.
 */
export function grantTag(which: Scope, value: Grant | null): string {
  return value?.projectRoot ? `project ${value.projectRoot}` : which;
}

/**
 * What allowed a write that was not confirmed, so the record answers why it happened by itself. Read
 * from the answer's own preview, which is the request the door was asked about: the branch that acts
 * and the branch that refuses render the same fields. `null` when the write was confirmed.
 */
export function grantedLineFor(answer: Allowed, grant: Grant | null): string | null {
  if (answer.by !== "grant") return null;
  const { verb, source, targets } = answer.preview;
  return `authorised by grant (${grantTag(answer.preview.scope, grant)}): ${verb}${source ? ` from ${source}` : ""}${targets && targets.length ? ` to ${targets.join(",")}` : ""}`;
}

/**
 * The tail every refusal shares: the axis a grant refused on — with the root, and for a project grant
 * the project, it refused for — the promise that nothing moved, and the command that would authorise
 * this very write (S1.14). Every axis a grant can refuse on is one a grant can carry, so the command
 * names the values the refusal holds; `null` answers a request no grant could fix (a source that is
 * not a directory any more), and then the sentence stands alone.
 */
export function refusalLinesFor(
  answer: Refusal,
  grant: Grant | null,
  nothing: string,
  projectRoot: string,
  fill: { source?: string; targets?: readonly string[] } = {},
): string[] {
  // `authorize` files a project grant under the directory it runs in, so the line carries the move.
  const command = authorizeCommand(answer.preview, { ...fill, projectRoot });
  return [
    ...(answer.reason.startsWith("grant-") ? [`grant refused (${grantTag(answer.preview.scope, grant)}): ${answer.detail ?? ""}`] : []),
    nothing,
    ...(command ? [`to authorise this write: ${command}`] : []),
  ];
}
