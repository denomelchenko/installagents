import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { Store, type TreeFile } from "../../core/src/store.js";
import { Journal } from "../../core/src/journal.js";
import { readLock, writeLock, type LockEntry, type Lockfile } from "../../core/src/lock.js";
import { buildMatrix } from "../../core/src/matrix.js";
import { adapters, adapterById } from "../../adapters/src/registry.js";

export interface CliDeps { home: string; projectRoot: string; out: (line: string) => void }
export const EXIT = { clean: 0, missing: 1, conflict: 2, drift: 3, needsHuman: 5 } as const;

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function readTree(dir: string): TreeFile[] {
  const files: TreeFile[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const p = join(current, entry.name);
      const rel = relative(dir, p);
      if (entry.isDirectory()) walk(p);
      else files.push({ path: rel, mode: "file", content: new Uint8Array(readFileSync(p)) });
    }
  };
  walk(dir);
  return files;
}

function statePath(deps: CliDeps, scope: "user" | "project"): string {
  return scope === "user" ? join(deps.home, ".installagents", "lock.json") : join(deps.projectRoot, ".installagents", "lock.json");
}

export async function runCli(argv: string[], deps: CliDeps): Promise<number> {
  const [cmd, ...rest] = argv;
  const store = new Store(join(deps.home, ".installagents", "store"));
  const journal = new Journal();
  const flag = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  const scope = (flag("--project") !== undefined ? "project" : "user") as "user" | "project";
  const lockPath = statePath(deps, scope);
  const lock: Lockfile = readLock(lockPath) ?? { version: 1, entries: [] };

  switch (cmd) {
    case "install": {
      const dir = rest[0];
      if (!dir || !existsSync(dir) || !statSync(dir).isDirectory()) { deps.out("install requires an existing directory"); return EXIT.needsHuman; }
      const name = dir.split("/").filter(Boolean).pop() ?? "artifact";
      const files = readTree(dir);
      const digest = store.putTree(files);
      const targets = (flag("--target") ?? "codex").split(",").map((s) => s.trim()).filter(Boolean);
      const opts = { home: deps.home, projectRoot: deps.projectRoot };
      for (const id of targets) {
        const adapter = adapterById(id);
        if (!adapter) { deps.out(`unknown harness: ${id}`); return EXIT.needsHuman; }
        for (const target of adapter.targets(scope, opts)) {
          const txn = journal.recordIntent("install", join(target.base, name), digest);
          const m = await adapter.materialize({ name, files, digest }, target);
          journal.apply(txn, m.digest);
          journal.commit(txn);
        }
      }
      const entry: LockEntry = { name, kind: "skill", source: "local", ref: dir, digest, licenseSource: "unknown", targets, renderVersion: 1 };
      writeLock(lockPath, { version: 1, entries: [...lock.entries.filter((e) => e.name !== name), entry] });
      deps.out(`installed ${name} → ${targets.join(",")} (${digest.slice(0, 12)})`);
      return EXIT.clean;
    }
    case "list": {
      const rows = buildMatrix(adapters, { home: deps.home, projectRoot: deps.projectRoot, lock });
      if (rest.includes("--json")) { deps.out(JSON.stringify(rows, null, 2)); return EXIT.clean; }
      for (const r of rows) deps.out(`${r.origin === "hub" ? "•" : " "} ${r.name}\t${r.harness}\t${r.state}`);
      return EXIT.clean;
    }
    case "verify": {
      const rows = buildMatrix(adapters, { home: deps.home, projectRoot: deps.projectRoot, lock });
      const drift = rows.filter((r) => r.state === "drift");
      const missing = rows.filter((r) => r.state === "missing");
      if (drift.length) { for (const r of drift) deps.out(`drift: ${r.name} @ ${r.harness} → ${r.path}`); return EXIT.drift; }
      if (missing.length) { for (const r of missing) deps.out(`missing: ${r.name} @ ${r.harness}`); return EXIT.missing; }
      deps.out(`ok: ${rows.filter((r) => r.origin === "hub").length} hub entries verified`);
      return EXIT.clean;
    }
    case "remove": {
      const name = rest[0];
      if (!name) { deps.out("remove requires an artifact name"); return EXIT.needsHuman; }
      const entry = lock.entries.find((e) => e.name === name);
      if (!entry) { deps.out(`not ours: ${name}`); return EXIT.needsHuman; }
      const opts = { home: deps.home, projectRoot: deps.projectRoot };
      for (const id of entry.targets) {
        const adapter = adapterById(id);
        if (!adapter) continue;
        for (const target of adapter.targets(scope, opts)) {
          const dest = join(target.base, name);
          if (journal.owns(dest, entry.digest) || existsSync(dest)) await adapter.dematerialize({ target, dest, mode: "copy", digest: entry.digest });
        }
      }
      writeLock(lockPath, { version: 1, entries: lock.entries.filter((e) => e.name !== name) });
      deps.out(`removed ${name}`);
      return EXIT.clean;
    }
    case "doctor": {
      const rows = buildMatrix(adapters, { home: deps.home, projectRoot: deps.projectRoot, lock });
      const bad = rows.filter((r) => r.state === "drift" || r.state === "missing");
      if (!bad.length) { deps.out("nothing to repair"); return EXIT.clean; }
      for (const r of bad) deps.out(`${r.state}: ${r.name} @ ${r.harness} — reinstall to repair`);
      return bad.some((r) => r.state === "drift") ? EXIT.drift : EXIT.missing;
    }
    case "export": {
      const out = flag("--out") ?? "dist";
      const { exportSite } = await import("./site.js");
      const { files } = exportSite({ home: deps.home, projectRoot: deps.projectRoot }, out);
      deps.out(`exported ${files.length} files to ${out}`);
      return EXIT.clean;
    }
    case "serve": {
      const { serveSite } = await import("./site.js");
      const port = Number(flag("--port") ?? 7317);
      const { url } = await serveSite({ home: deps.home, projectRoot: deps.projectRoot }, port);
      deps.out(`listening on ${url}`);
      return EXIT.clean;
    }
    default:
      deps.out("usage: install <dir> --target <ids> [--project] | list [--json] | verify | remove <name> | doctor | export --out <dir> | serve [--port n]");
      return EXIT.needsHuman;
  }
}

void enc; void mkdirSync;
