// Targets per https://learn.chatgpt.com/docs/customization/overview (user: ~/.agents/skills, project:
// .agents/skills) — Codex reads that root as well, so it is the shared target for 6 of 7 harnesses
// (see design/r-adapters.md). The same URL is carried on the row itself, so the rule that every row
// cites its source is testable rather than left to a reader noticing its absence (defect D-7).
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Adapter, Artifact, InstallTarget, Materialization, Scope } from "../../core/src/adapter.js";

export const codex: Adapter = {
  id: "codex",
  sourceUrl: "https://learn.chatgpt.com/docs/customization/overview",
  conformance: "declared",
  supportsSymlink: false,
  removalAuthority: "hub",
  requiresReload: false,
  targets(scope: Scope, opts): InstallTarget[] {
    const base = scope === "user" ? join(opts.home, ".agents", "skills") : join(opts.projectRoot ?? process.cwd(), ".agents", "skills");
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
