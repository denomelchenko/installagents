import type { ConfigFormat } from "./config.js";
import type { McpServer } from "./manifest.js";
import type { TreeFile } from "./store.js";

export type HarnessId = string;
export type Scope = "user" | "project";

export interface InstallTarget { harness: HarnessId; scope: Scope; base: string; kind: "dir" | "file" | "config" }
export interface Artifact { name: string; files: TreeFile[]; digest: string }
export interface Materialization { target: InstallTarget; dest: string; mode: "symlink" | "copy"; digest: string }

export interface ConfigTarget {
  file: string;
  format: ConfigFormat;
  key: string;
  entry(server: McpServer): Record<string, unknown>;
  sourceUrl: string;
  /** The file sits directly in its scope root, such as `~/.claude.json`. */
  atRoot?: boolean;
}

/**
 * Whether a harness's own documentation names the Agent Skills standard and the roots this hub
 * materializes.
 *
 * declared means the harness's own documentation names the Agent Skills standard and the roots, the
 * document the row's `sourceUrl` cites. structurally-compatible means the roots and the file shape
 * agree while that documentation names the roots and not the standard, so the row must never be
 * presented as supporting Agent Skills (queue OP-1). `dsh` is the only row in that second state.
 */
export type Conformance = "declared" | "structurally-compatible";

/** The variable that moves where a harness reads at user scope; `skills` and `config` are relative to it. */
export interface Moved { env: string; skills?: string; config?: string }

export interface Adapter {
  readonly id: HarnessId;
  readonly moved?: Moved;
  /**
   * The URL of this row's primary source: the document its roots and file shape were read from.
   * Required, because AGENTS.md §Constraints refuses a row without it, and it lives here so a test
   * can hold that rule instead of a reviewer having to notice its absence by eye (defect D-7).
   */
  readonly sourceUrl: string;
  readonly conformance: Conformance;
  targets(scope: Scope, opts: { home: string; projectRoot?: string }): InstallTarget[];
  config?(scope: Scope, opts: { home: string; projectRoot?: string }): ConfigTarget | null;
  materialize(a: Artifact, t: InstallTarget): Promise<Materialization>;
  dematerialize(m: Materialization): Promise<void>;
}
