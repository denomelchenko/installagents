import type { TreeFile } from "./store.js";

export type HarnessId = string;
export type Scope = "user" | "project";

export interface InstallTarget { harness: HarnessId; scope: Scope; base: string; kind: "dir" | "file" | "config" }
export interface Artifact { name: string; files: TreeFile[]; digest: string }
export interface Materialization { target: InstallTarget; dest: string; mode: "symlink" | "copy"; digest: string }

export interface Adapter {
  readonly id: HarnessId;
  readonly supportsSymlink: boolean;
  readonly removalAuthority: "hub" | "vendor" | "admin";
  readonly requiresReload: boolean;
  targets(scope: Scope, opts: { home: string; projectRoot?: string }): InstallTarget[];
  materialize(a: Artifact, t: InstallTarget): Promise<Materialization>;
  dematerialize(m: Materialization): Promise<void>;
}
