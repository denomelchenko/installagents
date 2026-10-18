// Targets per https://code.claude.com/docs/en/skills (user: ~/.claude/skills, project: .claude/skills).
// The same URL is carried on the row itself, so the rule that every row cites its source is testable.
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Adapter, Artifact, InstallTarget, Materialization, Scope } from "../../core/src/adapter.js";

export const claudeCode: Adapter = {
  id: "claude-code",
  sourceUrl: "https://code.claude.com/docs/en/skills",
  conformance: "declared",
  supportsSymlink: true,
  removalAuthority: "vendor",
  requiresReload: false,
  targets(scope: Scope, opts): InstallTarget[] {
    const base = scope === "user" ? join(opts.home, ".claude", "skills") : join(opts.projectRoot ?? process.cwd(), ".claude", "skills");
    return [{ harness: this.id, scope, base, kind: "dir" }];
  },
  async materialize(a: Artifact, t: InstallTarget): Promise<Materialization> {
    const dest = join(t.base, a.name);
    mkdirSync(dest, { recursive: true });
    for (const f of a.files) {
      const p = join(dest, f.path);
      mkdirSync(dirname(p), { recursive: true });
      if (f.mode === "file") writeFileSync(p, f.content ?? new Uint8Array());
      else symlinkSync(f.target ?? "", p);
    }
    return { target: t, dest, mode: "copy", digest: a.digest };
  },
  async dematerialize(m: Materialization): Promise<void> {
    rmSync(m.dest, { recursive: true, force: true });
  },
};
