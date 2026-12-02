import { join } from "node:path";
import { StoreError } from "../../core/src/store.js";
import { readStoredServer, type McpServer } from "../../core/src/manifest.js";
import type { LockEntry } from "../../core/src/lock.js";
import type { ConfigTarget, Scope } from "../../core/src/adapter.js";
import { adapterById } from "../../adapters/src/registry.js";
import { stateRoot, type Context } from "./context.js";

/**
 * The config-file side of a server entry, shared by remove and repair (1.2): the sites the
 * lock entry's harnesses declare in a scope, and the entry each file should hold, read from
 * the store's copy of the manifest.
 */

/** The config files the lock entry's harnesses declare in this scope. Never `adapter.targets()`. */
export function configSites(ctx: Context, scope: Scope, entry: LockEntry): ConfigTarget[] {
  return entry.targets.flatMap((id) => {
    const site = adapterById(id)?.config?.(scope, { home: ctx.deps.home, projectRoot: ctx.deps.projectRoot });
    return site ? [site] : [];
  });
}

/** The entry each file should hold, read from the store's copy of the manifest; null when it cannot. */
export function expectedEntries(ctx: Context, scope: Scope, entry: LockEntry): { site: ConfigTarget; value: Record<string, unknown> }[] | null {
  let server: McpServer | null;
  try {
    server = readStoredServer(join(stateRoot(ctx.deps, scope), "store"), entry.digest);
  } catch (error) {
    if (!(error instanceof StoreError)) throw error;
    server = null;   // an unreadable record cannot be replayed either, and `remove` already says so
  }
  if (!server) return null;
  return configSites(ctx, scope, entry).map((site) => ({ site, value: site.entry(server) }));
}
