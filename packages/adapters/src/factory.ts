import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Adapter, Artifact, Conformance, InstallTarget, Materialization, Scope } from "../../core/src/adapter.js";
import type { ConfigFormat } from "../../core/src/config.js";
import type { McpServer } from "../../core/src/manifest.js";

export interface ConfigSpec {
  user: string;
  project?: string;
  format: ConfigFormat;
  key: string;
  entry(server: McpServer): Record<string, unknown>;
  sourceUrl: string;
}

export interface DirAdapterSpec {
  id: string;
  userDir: string;
  projectDir: string;
  sourceUrl: string;
  conformance: Conformance;
  config?: ConfigSpec;
}

export function makeDirAdapter(spec: DirAdapterSpec): Adapter {
  return {
    id: spec.id,
    // Both facts ride out of the spec onto the row: they are properties of the harness, so a caller
    // holding only an `Adapter` must be able to read them.
    sourceUrl: spec.sourceUrl,
    conformance: spec.conformance,
    targets(scope: Scope, opts): InstallTarget[] {
      const base = scope === "user" ? join(opts.home, spec.userDir) : join(opts.projectRoot ?? process.cwd(), spec.projectDir);
      return [{ harness: spec.id, scope, base, kind: "dir" }];
    },
    config(scope, opts) {
      if (!spec.config) return null;
      const rel = scope === "user" ? spec.config.user : spec.config.project;
      if (!rel) return null;
      const root = scope === "user" ? opts.home : (opts.projectRoot ?? process.cwd());
      return { file: join(root, rel), format: spec.config.format, key: spec.config.key, entry: spec.config.entry, sourceUrl: spec.config.sourceUrl };
    },
    async materialize(a: Artifact, t: InstallTarget): Promise<Materialization> {
      const dest = join(t.base, a.name);
      mkdirSync(dest, { recursive: true });
      const root = resolve(dest);
      for (const f of a.files) {
        const p = join(dest, f.path);
        // A record path is data (0.2): wherever it came from, it is resolved against the
        // destination and refused when it lands outside, before a byte or a link is written.
        const resolvedPath = resolve(p);
        if (resolvedPath !== root && !resolvedPath.startsWith(`${root}/`)) {
          throw new Error(`artifact path escapes the destination: ${f.path}`);
        }
        mkdirSync(dirname(p), { recursive: true });
        if (f.mode === "file") writeFileSync(p, f.content ?? new Uint8Array());
        else {
          const target = f.target ?? "";
          const resolved = resolve(dest, target);
          if (!resolved.startsWith(`${resolve(dest)}/`)) throw new Error(`artifact link escapes the destination: ${f.path}`);
          symlinkSync(target, p);
        }
      }
      return { target: t, dest, mode: "copy", digest: a.digest };
    },
    async dematerialize(m: Materialization): Promise<void> {
      rmSync(m.dest, { recursive: true, force: true });
    },
  };
}
