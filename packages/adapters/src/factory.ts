import { chmodSync, existsSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Adapter, Artifact, Conformance, InstallTarget, Materialization, Moved, Scope } from "../../core/src/adapter.js";
import type { ConfigFormat } from "../../core/src/config.js";
import type { McpServer } from "../../core/src/manifest.js";
import { claimedSibling } from "../../core/src/state.js";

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
  moved?: Moved;
}

export function makeDirAdapter(spec: DirAdapterSpec): Adapter {
  return {
    id: spec.id,
    // Both facts ride out of the spec onto the row: they are properties of the harness, so a caller
    // holding only an `Adapter` must be able to read them.
    sourceUrl: spec.sourceUrl,
    conformance: spec.conformance,
    ...(spec.moved ? { moved: spec.moved } : {}),
    targets(scope: Scope, opts): InstallTarget[] {
      const base = scope === "user" ? join(opts.home, spec.userDir) : join(opts.projectRoot ?? process.cwd(), spec.projectDir);
      return [{ harness: spec.id, scope, base, kind: "dir" }];
    },
    config(scope, opts) {
      if (!spec.config) return null;
      const rel = scope === "user" ? spec.config.user : spec.config.project;
      if (!rel) return null;
      const root = scope === "user" ? opts.home : (opts.projectRoot ?? process.cwd());
      // An existing `.jsonc` is the person's config; a second `.json` beside it would be a rival.
      const plain = join(root, rel);
      let file = plain;
      if (spec.config.format === "jsonc" && existsSync(`${plain}c`)) {
        // With both on disk the hub stays with its own entry (D-382).
        const surface = { home: opts.home, projectRoot: opts.projectRoot ?? process.cwd() };
        file = !existsSync(plain) ? `${plain}c` : claimedSibling(surface, scope, spec.id, [plain, `${plain}c`], spec.config.key) ?? plain;
      }
      return { file, ...(rel.includes("/") ? {} : { atRoot: true }), format: spec.config.format, key: spec.config.key, entry: spec.config.entry, sourceUrl: spec.config.sourceUrl };
    },
    async materialize(a: Artifact, t: InstallTarget): Promise<Materialization> {
      const dest = join(t.base, a.name);
      mkdirSync(dest, { recursive: true });
      const base = resolve(dest);
      for (const f of a.files) {
        const p = join(dest, f.path);
        // Second line of defence behind the record reader that validates a path: a name that resolves
        // outside the destination names no file this install may write (S1.2).
        if (!resolve(p).startsWith(`${base}/`)) throw new Error(`artifact path escapes the destination: ${f.path}`);
        mkdirSync(dirname(p), { recursive: true });
        if (f.mode === "file") {
          writeFileSync(p, f.content ?? new Uint8Array());
          // chmod, not a create mode: the umask must not strip the bit. Execute goes to whoever may read.
          if (f.executable) { const mode = statSync(p).mode & 0o777; chmodSync(p, mode | 0o100 | ((mode & 0o444) >> 2)); }
        } else {
          const target = f.target ?? "";
          const resolved = resolve(dest, target);
          if (!resolved.startsWith(`${base}/`)) throw new Error(`artifact link escapes the destination: ${f.path}`);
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
