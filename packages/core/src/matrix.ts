import { existsSync, lstatSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join, sep } from "node:path";
import type { Adapter, Conformance, InstallTarget, Scope } from "./adapter.js";
import { readConfigEntries, sameJson } from "./config.js";
import type { LockEntry } from "./lock.js";
import { readStoredServer, stable, UnreadableBlobError } from "./manifest.js";
import { canonicalPath, isTxSlotName, ownership, type UserState, claimedAt } from "./state.js";
import { assertTreeReadable, StoreError, specialKind, readTree, TREE_CEILING, treeDigest } from "./store.js";

/**
 * Every state a row can carry, in the type's own order, and the type read off the list: a surface
 * that counts states iterates this, so no state can be added to the type and missed by a summary
 * (D-59, S1.13).
 */
export const ROW_STATES = ["symlink", "copy", "missing", "drift", "unreadable"] as const;
export type RowState = (typeof ROW_STATES)[number];

/**
 * D-59: what counts as a failing row. One predicate instead of six copies of
 * `state === "drift" || state === "missing"`, so a new state cannot be added to the type and forgotten by a
 * surface — which is what an unreadable row would otherwise be.
 */
export const failingState = (state: RowState): boolean => state !== "symlink" && state !== "copy";
export interface MatrixRow {
  name: string; harness: string; path: string; state: RowState; origin: "hub" | "foreign";
  /**
   * Why this row cannot be proven — the store's own sentence, printed verbatim (D-59). Present only on an
   * `unreadable` row, so a surface never has to invent a reason for one.
   */
  reason?: string;
  /**
   * The root the row was read under. `buildMatrix` always sets it; it is optional for the same
   * reason `conformance` is — a `MatrixRow` is also written by hand in fixtures outside this package,
   * and requiring it there would force edits for a field those rows are not displaying.
   */
  scope?: Scope;
  /**
   * What the row's harness declares, carried from its adapter so a surface can label it honestly
   * (queue OP-1). Data beside the row, never a column: docs/DESIGN.md 8.2 fixes the installed
   * table's five columns, and this one is not among them. Optional because a `MatrixRow` is also
   * written by hand in fixtures outside this package, and requiring it would force edits there for
   * a field those rows are not displaying.
   */
  conformance?: Conformance;
  /**
   * What the lock holds this name as. Data beside the row like `conformance`: an MCP entry is one
   * more artifact row, not a new column (docs/DESIGN.md 8.2).
   */
  kind?: LockEntry["kind"];
  /**
   * buildMatrix sets it only where ownership is hub AND the disk digest matches the lock
   * digest: the row a bare repair may replace. Absent on every other row buildMatrix emits,
   * and on hand-built rows, so a surface must not read absence as proof.
   */
  proven?: boolean;
}
export interface LockLike { entries: { name: string; digest: string; targets: string[]; kind?: LockEntry["kind"] }[] }

/** Whether the dated state holds any record — intent or committed — for a destination. */
const hasRecord = (state: UserState | null, path: string): boolean => state?.records.some((r) => r.target === path) ?? false;

export function buildMatrix(
  adapters: readonly Adapter[],
  opts: {
    home: string;
    projectRoot?: string;
    locks: { user: LockLike | null; project: LockLike | null };
    states?: { user: UserState | null; project: UserState | null };
    /** Which scope states passed whole-state verification; project ownership never trusts the lock alone. */
    authenticated?: { user?: boolean; project?: boolean };
    /** Restrict the rows to these scopes; omitted means both, in the usual order. */
    scopes?: readonly Scope[];
    /** Restrict artifact and config rows to these names; missing rows for other names are omitted too. */
    names?: ReadonlySet<string>;
  },
): MatrixRow[] {
  const rows: MatrixRow[] = [];
  const scopeOpts = { home: opts.home, ...(opts.projectRoot ? { projectRoot: opts.projectRoot } : {}) };
  const scopes = (["user", "project"] as const).filter((scope) => !opts.scopes || opts.scopes.includes(scope));
  const wanted = opts.names;
  const canon = new Map<string, string>();
  const canonical = (path: string): string => {
    let found = canon.get(path);
    if (found === undefined) { found = canonicalPath(path); canon.set(path, found); }
    return found;
  };
  // A cloned project may link its harness paths anywhere; readers stay inside it, as writes do.
  const leavesProject = (path: string): boolean => {
    if (!opts.projectRoot || canonical(opts.projectRoot) === canonical(opts.home)) return false;
    const top = canonical(opts.projectRoot);
    const at = canonical(path);
    return at !== top && !at.startsWith(top.endsWith(sep) ? top : top + sep);
  };
  // A record names one spelling of a destination; a linked skills root gives it a second one.
  // A link keeps its own leaf; anything else takes the spelling on disk, so a case-only rename still matches.
  const destKey = (path: string): string => {
    let link = true;
    try { link = lstatSync(path).isSymbolicLink(); } catch { /* absent: keep the given leaf */ }
    return link ? join(canonical(dirname(path)), basename(path)) : canonical(path);
  };
  // Indexes are built once per request: a shared root or a shared config file is read once, not once
  // per adapter, and lock lookups no longer scan every entry for every name.
  const lockByName = new Map<Scope, Map<string, LockLike["entries"][number]>>();
  const recordsByScope = new Map<Scope, { committedTargets: Set<string>; anyTargets: Set<string>; projectDigests: Map<string, Set<string>> }>();
  for (const scope of ["user", "project"] as const) {
    const entries = new Map<string, LockLike["entries"][number]>();
    for (const entry of opts.locks[scope]?.entries ?? []) entries.set(entry.name, entry);
    lockByName.set(scope, entries);
    const dated = opts.states?.[scope] ?? null;
    const committedTargets = new Set<string>();
    const anyTargets = new Set<string>();
    const projectDigests = new Map<string, Set<string>>();
    for (const record of dated?.records ?? []) {
      anyTargets.add(destKey(record.target));
      if (record.state !== "committed") continue;
      committedTargets.add(destKey(record.target));
      if (scope === "project" && record.digest !== undefined) {
        const key = canonical(record.target);
        let digests = projectDigests.get(key);
        if (!digests) { digests = new Set<string>(); projectDigests.set(key, digests); }
        digests.add(record.digest);
      }
    }
    recordsByScope.set(scope, { committedTargets, anyTargets, projectDigests });
  }
  // A base listing is shared by every adapter whose target resolves to the same directory.
  const listings = new Map<string, string[] | StoreError>();
  const listBase = (base: string): string[] => {
    const key = canonical(base);
    let found = listings.get(key);
    if (found === undefined) {
      try { found = readdirSync(base).sort(); }
      catch (error) {
        const cause = (error as NodeJS.ErrnoException).code ?? "unknown";
        found = new StoreError(`cannot read the base at ${base}: ${cause}`);
      }
      listings.set(key, found);
    }
    if (found instanceof StoreError) throw found;
    return found;
  };
  // A directory named by a lock is hashed; an unowned one is only proved readable (D-59 reasons stay).
  const digestProbes = new Map<string, { digest: string | null; reason?: string }>();
  const metaProbes = new Map<string, string | undefined>();
  const probeDigest = (path: string): { digest: string | null; reason?: string } => {
    const key = canonical(path);
    let found = digestProbes.get(key);
    if (found === undefined) {
      try { found = { digest: treeDigest(readTree(path, TREE_CEILING)) }; }
      catch (error) {
        if (!(error instanceof StoreError)) throw error;
        found = { digest: null, reason: error.message };
      }
      digestProbes.set(key, found);
    }
    return found;
  };
  const probeMeta = (path: string): string | undefined => {
    const key = canonical(path);
    if (metaProbes.has(key)) return metaProbes.get(key);
    let reason: string | undefined;
    try { assertTreeReadable(path, TREE_CEILING); } catch (error) {
      if (!(error instanceof StoreError)) throw error;
      reason = error.message;
    }
    metaProbes.set(key, reason);
    return reason;
  };
  const adaptersById = new Map(adapters.map((adapter) => [adapter.id, adapter]));
  // Rows carry the lock's names where it has them, so `verify <name>` still sees the refusal.
  const refused = new Set<string>();
  const refuse = (adapter: Adapter, path: string, server: boolean): void => {
    const held = [...lockByName.get("project")!.values()].filter((e) => e.targets.includes(adapter.id) && (e.kind === "mcp_server") === server).map((e) => e.name);
    for (const name of held.length ? held : [basename(path)]) {
      if (wanted && !wanted.has(name)) continue;
      refused.add(`${name}\u0000${adapter.id}`);
      rows.push({ name, harness: adapter.id, path, state: "unreadable", origin: "foreign", scope: "project", reason: `refused: ${path} leads outside the project root`, conformance: adapter.conformance });
    }
  };
  for (const adapter of adapters) {
    for (const scope of scopes) {
      const lock = lockByName.get(scope)!;
      const recordIndex = recordsByScope.get(scope)!;
      const dated = opts.states?.[scope] ?? null;
      const trusted = scope !== "project" || opts.authenticated?.project === true;
      for (const target of adapter.targets(scope, scopeOpts) as InstallTarget[]) {
        if (!existsSync(target.base)) continue;
        if (scope === "project" && leavesProject(target.base)) { refuse(adapter, target.base, false); continue; }
        const names = listBase(target.base);
        for (const found of names) {
          if (isTxSlotName(found)) continue;
          const path = join(target.base, found);
          // The lock's spelling wins where the volume says both names are this one directory.
          const name = lock.has(found) ? found : [...lock.keys()].find((key) => key.toLowerCase() === found.toLowerCase() && canonical(join(target.base, key)) === canonical(path)) ?? found;
          if (wanted && !wanted.has(name)) continue;
          const stat = lstatSync(path);
          const isLink = stat.isSymbolicLink();
          if (!isLink && !stat.isDirectory()) {
            if (!stat.isFile()) {
              rows.push({ name, harness: adapter.id, path, state: "unreadable", origin: recordIndex.committedTargets.has(destKey(path)) ? "hub" : "foreign", scope, reason: `cannot read ${path}: it is a ${specialKind(stat)}, and only a directory or a link is an artifact`, conformance: adapter.conformance });
            }
            continue;
          }
          const named = lock.get(name);
          const key = destKey(path);
          const writes = !!named && named.kind !== "mcp_server" && (recordIndex.committedTargets.has(key) || !named.targets.some((id) => adaptersById.has(id)) || named.targets.some((id) =>
            (adaptersById.get(id)?.targets(scope, scopeOpts) as InstallTarget[] | undefined)?.some((t) => destKey(join(t.base, name)) === key)));
          const entry = writes ? named : undefined;
          let digest: string | null = null;
          let reason: string | undefined;
          if (!isLink) {
            if (entry) {
              const probed = probeDigest(path);
              digest = probed.digest;
              reason = probed.reason;
            } else {
              reason = probeMeta(path);
            }
          }
          // Ownership is by destination and health by digest: shared bases and same-name foreign
          // directories keep the meaning they had before memoization (findings 6, 7).
          const owned = scope === "project"
            ? trusted && (recordIndex.committedTargets.has(destKey(path)) || recordIndex.committedTargets.has(canonical(path)))
            : recordIndex.committedTargets.has(destKey(path)) || (!recordIndex.anyTargets.has(destKey(path)) && !!entry && digest === entry.digest);
          const link = entry ? "drift" : "symlink";
          const state: RowState =
            reason !== undefined
              ? "unreadable"
              : isLink
                ? link
                : !entry
                  ? "copy"
                  : digest === entry.digest
                    ? "copy"
                    : "drift";
          rows.push({ name, harness: adapter.id, path, state, origin: owned ? "hub" : "foreign", scope, ...(reason ? { reason } : {}), ...(owned && entry && digest === entry.digest ? { proven: true } : {}), conformance: adapter.conformance, kind: entry?.kind });
        }
      }
    }
  }
  // Config entries are rows too: the file is read once per physical site per request.
  const configCache = new Map<string, ReturnType<typeof readConfigEntries>>();
  const storedServers = new Map<string, { server: ReturnType<typeof readStoredServer>; reason?: string }>();
  const readServer = (scope: Scope, digest: string): { server: ReturnType<typeof readStoredServer>; reason?: string } => {
    const storeRoot = join(scope === "user" ? opts.home : (opts.projectRoot ?? process.cwd()), ".installagents", "store");
    const key = `${scope}\u0000${canonical(storeRoot)}\u0000${digest}`;
    let found = storedServers.get(key);
    if (found === undefined) {
      try { found = { server: readStoredServer(storeRoot, digest) }; }
      catch (error) {
        if (!(error instanceof UnreadableBlobError)) throw error;
        found = { server: null, reason: error.message };
      }
      storedServers.set(key, found);
    }
    return found;
  };
  for (const adapter of adapters) {
    for (const scope of scopes) {
      const site = adapter.config?.(scope, scopeOpts);
      if (!site) continue;
      const lock = lockByName.get(scope)!;
      const dated = opts.states?.[scope] ?? null;
      const siteFile = canonical(site.file);
      const configKey = `${siteFile}\u0000${site.format}\u0000${site.key}`;
      if (scope === "project" && leavesProject(site.file)) { refuse(adapter, site.file, true); continue; }
      let entries = configCache.get(configKey);
      if (entries === undefined) {
        entries = readConfigEntries({ file: site.file, format: site.format, key: site.key }, true);
        configCache.set(configKey, entries);
      }
      for (const [name, value] of Object.entries(entries)) {
        if (wanted && !wanted.has(name)) continue;
        const owned = lock.get(name);
        const ownsHere = !!owned && owned.targets.includes(adapter.id);
        let hub: boolean = ownsHere && owned?.kind === "mcp_server";
        let server: ReturnType<typeof readStoredServer> = null;
        let reason: string | undefined;
        if (hub && owned) {
          const stored = readServer(scope, owned.digest);
          server = stored.server;
          reason = stored.reason;
        }
        if (hub && scope === "project") {
          const claim = owned && opts.authenticated?.project === true
            ? dated?.serverClaims?.find((c) => c.kind === "mcp_server" && c.name === name && c.adapterId === adapter.id && c.artifactDigest === owned.digest && claimedAt(c.siteFile, site.file))
            : undefined;
          const fragment = server ? createHash("sha256").update(stable(site.entry(server))).digest("hex") : null;
          // A claimed entry whose manifest is gone is still the hub's; its health is what cannot be read.
          if (!claim || (fragment !== null && claim.expectedFragmentDigest !== fragment)) hub = false;
          else if (fragment === null) reason ??= "its stored manifest is missing";
        }
        const state: RowState = !hub ? "copy" : reason ? "unreadable" : server && sameJson(site.entry(server), value) ? "copy" : "drift";
        rows.push({ name, harness: adapter.id, path: site.file, state, origin: hub ? "hub" : "foreign", scope, conformance: adapter.conformance, kind: hub ? "mcp_server" : undefined, ...(reason ? { reason } : {}) });
      }
    }
  }
  const seen = new Set(rows.map((r) => `${r.name}\u0000${r.harness}\u0000${r.scope}\u0000${r.kind ?? ""}`));
  for (const scope of scopes) {
    const trusted = scope !== "project" || opts.authenticated?.project === true;
    const recordIndex = recordsByScope.get(scope)!;
    const validClaim = (entry: { name: string; digest: string; kind?: LockEntry["kind"] }, adapter: Adapter): boolean => {
      if (scope !== "project") return true;
      if (!trusted || entry.kind !== "mcp_server") return false;
      const site = adapter.config?.("project", scopeOpts);
      if (!site) return false;
      const claim = recordIndex && opts.states?.project?.serverClaims?.find((c) => c.kind === "mcp_server" && c.name === entry.name && c.adapterId === adapter.id && c.artifactDigest === entry.digest && claimedAt(c.siteFile, site.file));
      if (!claim) return false;
      try {
        const stored = readServer("project", entry.digest);
        return !!stored.server && claim.expectedFragmentDigest === createHash("sha256").update(stable(site.entry(stored.server))).digest("hex");
      } catch { return false; }
    };
    for (const entry of opts.locks[scope]?.entries ?? []) {
      if (wanted && !wanted.has(entry.name)) continue;
      for (const harness of entry.targets) {
        // The scope and kind belong to the key: a foreign config entry cannot hide a missing skill,
        // and a name installed in both roots is two rows.
        if (seen.has(`${entry.name}\u0000${harness}\u0000${scope}\u0000${entry.kind ?? ""}`)) continue;
        if (scope === "project" && refused.has(`${entry.name}\u0000${harness}`)) continue;
        const adapter = adaptersById.get(harness);
        if (!adapter) continue;
        if (scope === "project") {
          if (entry.kind === "mcp_server") { if (!validClaim(entry, adapter)) continue; }
          else {
            const committed = (adapter.targets(scope, scopeOpts) as InstallTarget[]).some((t) => recordIndex.projectDigests.get(canonical(join(t.base, entry.name)))?.has(entry.digest));
            if (!trusted || !committed) continue;
          }
        }
        rows.push({ name: entry.name, harness, path: "", state: "missing", origin: "hub", scope, conformance: adapter.conformance, kind: entry.kind });
      }
    }
  }
  return rows;
}
