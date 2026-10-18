import type { TreeFile } from "./store.js";

export type HarnessId = string;
export type Scope = "user" | "project";

export interface InstallTarget { harness: HarnessId; scope: Scope; base: string; kind: "dir" | "file" | "config" }
export interface Artifact { name: string; files: TreeFile[]; digest: string }
export interface Materialization { target: InstallTarget; dest: string; mode: "symlink" | "copy"; digest: string }

/**
 * Whether the harness itself documents the Agent Skills layout this hub materializes.
 *
 * `declared` — the harness's own documentation names the roots and the file shape, which is the
 * document the row's `sourceUrl` cites. `structurally-compatible` — the roots and the file shape
 * agree, but the harness does not declare the layout, so the row must never be presented as
 * supporting Agent Skills (queue OP-1). `dsh` is the only row in that second state.
 */
export type Conformance = "declared" | "structurally-compatible";

export interface Adapter {
  readonly id: HarnessId;
  /**
   * The URL of this row's primary source: the document its roots and file shape were read from.
   * Required, because AGENTS.md §Constraints refuses a row without it, and it lives here so a test
   * can hold that rule instead of a reviewer having to notice its absence by eye (defect D-7).
   */
  readonly sourceUrl: string;
  readonly conformance: Conformance;
  readonly supportsSymlink: boolean;
  readonly removalAuthority: "hub" | "vendor" | "admin";
  readonly requiresReload: boolean;
  targets(scope: Scope, opts: { home: string; projectRoot?: string }): InstallTarget[];
  materialize(a: Artifact, t: InstallTarget): Promise<Materialization>;
  dematerialize(m: Materialization): Promise<void>;
}
