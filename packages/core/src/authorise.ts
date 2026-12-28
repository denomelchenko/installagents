import type { McpServer } from "./manifest.js";
import type { TreeFile } from "./store.js";

/**
 * The one door every write passes. A request asks with the write it is about to perform and gets
 * either an answer it may act on or a refusal. The OS dialog belongs to the surface; a core caller
 * reaches this door only after that approval, or with planOnly to build a preview.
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
  /** The local source, for a verb that reads one. */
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
  executable?: true;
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

/** The reason a write was not approved. */
export type RefusalReason = "not-confirmed";

export interface Refusal {
  allowed: false;
  reason: RefusalReason;
  preview: WriteRequest;
}

/**
 * The only value a writing branch may act on. The constructor is private, so the only minting site
 * is `askDoor`. This is the internal execution permit: the CLI and MCP ask the OS dialog first.
 */
export class Allowed {
  readonly allowed: true = true;
  private constructor(readonly preview: WriteRequest) {}
}

/** The only minting site. Not exported. */
function mint(request: WriteRequest): Allowed {
  const Mint = Allowed as unknown as new (preview: WriteRequest) => Allowed;
  return new Mint(request);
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
      : { path: f.path, mode: "file" as const, size: f.content?.length ?? 0, ...(f.executable ? { executable: true as const } : {}) })),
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

const escapeChar = (c: string): string => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
/** An ESC, newline or bidi mark would forge a preview line or hide text: each becomes a `\uXXXX` escape. */
export function previewSafe(value: string): string {
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, escapeChar);
}

/**
 * The preview a person reads before saying yes: what lands where, every file with its size, the tree
 * digest, and a server's launch. `reveal` is the CLI's `--show-env`; a tool surface has no such option,
 * so an env value leaves only the terminal that asked for it (S1.5).
 */
export function previewLines(request: WriteRequest, reveal?: Readonly<Record<string, string>>): string[] {
  // Paths keep other non-ASCII so they stay readable; the launch is escaped in full, as in the approval
  // dialog, so homoglyphs show too.
  const safe = previewSafe;
  const strict = (value: string): string => value.replace(/[^\x20-\x7e]/g, escapeChar);
  const lines = [`would ${request.verb} ${safe(request.name)} ${PREPOSITION[request.verb]} ${request.destinations.map(safe).join(", ")}`];
  for (const file of request.tree?.files ?? []) {
    lines.push(file.mode === "symlink" ? `  ${safe(file.path)} symlink -> ${safe(file.target ?? "")}` : `  ${safe(file.path)} (${file.size ?? 0} bytes${file.executable ? ", executable" : ""})`);
  }
  if (request.tree) lines.push(`  tree ${request.tree.digest}`);
  if (request.command !== undefined) {
    lines.push(`  command ${strict(request.command)}`);
    for (const arg of request.args ?? []) lines.push(`  arg ${strict(arg)}`);
    for (const env of request.env ?? []) {
      const value = reveal?.[env.key];
      lines.push(`  env ${strict(env.key)}${value === undefined ? ` (${env.length} bytes)` : `=${safe(value)} (${env.length} bytes)`}`);
    }
  }
  return lines;
}

export type WriteAnswer = Allowed | Refusal;

/** Only an explicit approval, or a side-effect-free plan, opens the internal door. */
export function askDoor(request: WriteRequest, opts: { approved: boolean }): WriteAnswer {
  if (opts.approved) return mint(request);
  return { allowed: false, reason: "not-confirmed", preview: request };
}

/** The refusal sentence: a preview was planned, nothing moved, and confirmation asks the OS. */
export function refusalLinesFor(_answer: Refusal, nothing: string): string[] {
  return [nothing];
}
