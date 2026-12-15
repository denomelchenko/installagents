import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { WRITE_VERBS, type WriteVerb } from "./authorise.js";
import { isInstant } from "./lock.js";
import { assertNoLink, privateDir, privateFile, writeAtomic } from "./store.js";

/**
 * The capability a person grants once, deliberately. One file per scope, beside the lock and the
 * dated state: the four axes the spec names, plus the instant the act happened.
 *
 * The lock's no-dates rule does not reach this file. That rule exists so a lock is reproducible; a
 * grant is the record of a human act, so it carries `grantedAt` and may carry `expiresAt`.
 *
 * A project grant is the one record that may be read by a write into a directory it does not sit in,
 * so it names the one project it was granted for: a file that ships inside a repository cannot speak
 * for the project it arrived in (S1.1).
 *
 * This module owns the file and the comparison-on-canonical-paths rule. The decision itself stays in
 * `askDoor`, so no verb can grow its own version of it.
 */
export interface Grant {
  version: 1;
  /** Canonical absolute roots: a granted root, or a path under it. */
  sources: string[];
  /** Harness ids this grant may write to. */
  targets: string[];
  /** The writing verbs it covers. `authorize` defaults to install and update. */
  operations: WriteVerb[];
  /** ISO 8601 instant after which the grant is dead, or null for "until revoked". */
  expiresAt: string | null;
  /** ISO 8601 instant the person acted. */
  grantedAt: string;
  /** The canonical project root this grant is bound to, or null for a grant on the user root. */
  projectRoot: string | null;
}

export class GrantError extends Error {}

/**
 * Resolve a path the way the comparison resolves it. `realpath` collapses a symlink; a path that
 * does not exist yet falls back to `resolve`, so validation never depends on the filesystem having
 * the file.
 */
export function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * The grant at `path`, or null when there is none. `boundTo` is the canonical project root the caller
 * writes in — null for the user root — and a grant bound to another project answers null rather than
 * an error: a permission for one checkout must not speak for another, and that is not a damaged file
 * (S1.1). A file with no `projectRoot` predates the binding and reads as a user-root grant.
 */
export function readGrant(path: string, boundTo: string | null = null): Grant | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    throw new GrantError(`cannot read the grant at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
  const grant = raw as Partial<Grant>;
  const fail = (why: string): never => {
    throw new GrantError(`cannot read the grant at ${path}: ${why}`);
  };
  if (grant?.version !== 1) fail("version 1 is required");
  if (!Array.isArray(grant.sources) || grant.sources.length === 0 || !grant.sources.every((s) => typeof s === "string" && s.length > 0)) {
    fail("sources must be a non-empty array of paths");
  }
  if (!Array.isArray(grant.targets) || grant.targets.length === 0 || !grant.targets.every((t) => typeof t === "string" && t.length > 0)) {
    fail("targets must be a non-empty array of harness ids");
  }
  if (!Array.isArray(grant.operations) || !grant.operations.every((o) => (WRITE_VERBS as readonly string[]).includes(o))) {
    fail("operations must name writing verbs");
  }
  if (grant.expiresAt !== null && !isInstant(grant.expiresAt)) {
    fail("expiresAt must be null or an ISO 8601 instant with a time and a zone, like 2026-11-01T00:00:00Z; a bare date expires at 00:00 UTC on the day it names");
  }
  if (typeof grant.grantedAt !== "string" || Number.isNaN(Date.parse(grant.grantedAt))) {
    fail("grantedAt must be an ISO 8601 instant");
  }
  const bound = grant.projectRoot ?? null;
  if (bound !== null && (typeof bound !== "string" || bound.length === 0)) {
    fail("projectRoot must be null or a project path");
  }
  const projectRoot = bound === null ? null : canonical(bound);
  if (projectRoot !== (boundTo === null ? null : canonical(boundTo))) return null;
  return {
    version: 1,
    sources: [...new Set((grant.sources as string[]).map(canonical))],
    targets: [...new Set(grant.targets as string[])],
    operations: [...new Set(grant.operations as WriteVerb[])],
    expiresAt: grant.expiresAt as string | null,
    grantedAt: grant.grantedAt as string,
    projectRoot,
  };
}

export function writeGrant(path: string, grant: Grant): void {
  assertNoLink(path);
  privateDir(dirname(path));
  writeAtomic(path, `${JSON.stringify(grant, null, 2)}\n`);
  privateFile(path);
}
