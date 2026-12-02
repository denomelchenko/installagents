import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { WRITE_VERBS, type WriteVerb } from "./authorise.js";
import { isInstant } from "./lock.js";
import { writeAtomic } from "./store.js";

/**
 * The capability a person grants once, deliberately. One file per scope, beside the lock and the
 * dated state: the four axes the spec names, plus the instant the act happened.
 *
 * The lock's no-dates rule does not reach this file. That rule exists so a lock is reproducible; a
 * grant is the record of a human act, so it carries `grantedAt` and may carry `expiresAt`.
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
  /**
   * Project grants only (0.1, decision D1 variant B): the canonical project root this grant is
   * bound to. A grant record lives in the user root and names its project; it is never read out
   * of the project itself.
   */
  project?: string;
  /**
   * Project grants only: the fingerprint of each granted source root at issuance, keyed by the
   * canonical root. A source whose tree no longer hashes to its fingerprint is outside the grant
   * until the person reissues it.
   */
  digests?: Record<string, string>;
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

export function readGrant(path: string): Grant | null {
  if (!existsSync(path)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    const cause = (error as NodeJS.ErrnoException).code;   // EACCES, EISDIR: not a parse failure
    throw new GrantError(`cannot read the grant at ${path}: ${cause ?? "it is not valid JSON"}`);
  }
  return parseGrant(raw, path);
}

/** The shape every grant answers to, from whichever file it was read. */
export function parseGrant(raw: unknown, path: string): Grant {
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
  const parsed: Grant = {
    version: 1,
    sources: (grant.sources as string[]).map(canonical),
    targets: [...(grant.targets as string[])],
    operations: [...(grant.operations as WriteVerb[])],
    expiresAt: grant.expiresAt as string | null,
    grantedAt: grant.grantedAt as string,
  };
  if (grant.project !== undefined) {
    if (typeof grant.project !== "string" || grant.project.length === 0) fail("project must be the canonical path of the project the grant is bound to");
    parsed.project = canonical(grant.project);
  }
  if (grant.digests !== undefined) {
    if (typeof grant.digests !== "object" || grant.digests === null || !Object.values(grant.digests).every((d) => typeof d === "string" && /^[0-9a-f]{64}$/.test(d))) {
      fail("digests must map each granted source to the sha256 fingerprint it was issued against");
    }
    parsed.digests = Object.fromEntries(Object.entries(grant.digests).map(([root, d]) => [canonical(root), d]));
  }
  return parsed;
}

export function writeGrant(path: string, grant: Grant): void {
  // The root a grant lives in is the person's own: it is created private, and the file is born
  // 0600 (0.1). `writeAtomic` keeps an existing file's mode, so tightening stays a person's act.
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeAtomic(path, `${JSON.stringify(grant, null, 2)}\n`, 0o600);
}

/**
 * Project grant records (0.1, D1 variant B). A project grant is a file in the `grants/` directory
 * of the user root, never in the project. The file's name is the record's identity: a hash of the
 * canonical project path, so one project's records are found without opening another's, and the
 * issuance instant, so a reissue is a new record and the newest is the one in force.
 */
export interface GrantRecord { id: string; grant: Grant }

const projectPrefix = (project: string): string =>
  `${createHash("sha256").update(project).digest("hex").slice(0, 16)}-`;

export function grantRecordId(project: string, grantedAt: string): string {
  const stamp = grantedAt.replace(/[^0-9]/g, "").slice(0, 17).padEnd(17, "0");
  return `${projectPrefix(project)}${stamp}`;
}

/** Issue a project grant: any earlier record for the same project is replaced, not accumulated. */
export function issueGrantRecord(dir: string, grant: Grant): string {
  if (typeof grant.project !== "string" || !grant.digests) {
    throw new GrantError("a grant record must carry its project and its source fingerprints");
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const prefix = projectPrefix(grant.project);
  for (const name of readdirSync(dir)) {
    if (name.startsWith(prefix) && name.endsWith(".json")) rmSync(join(dir, name), { force: true });
  }
  const id = grantRecordId(grant.project, grant.grantedAt);
  writeAtomic(join(dir, `${id}.json`), `${JSON.stringify(grant, null, 2)}\n`, 0o600);
  return id;
}

/**
 * The record in force for one project: the newest by `grantedAt`, the rest named as ignored.
 * Only files carrying this project's prefix are opened, so a damaged record closes its own
 * project's scope and no other: it throws `GrantError` here, and the other scope never looks.
 */
export function resolveGrantRecord(dir: string, project: string): { active: GrantRecord; ignored: string[] } | null {
  if (!existsSync(dir)) return null;
  const prefix = projectPrefix(project);
  const mine: GrantRecord[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
    const path = join(dir, name);
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      const cause = (error as NodeJS.ErrnoException).code;
      throw new GrantError(`cannot read the grant record at ${path}: ${cause ?? "it is not valid JSON"}`);
    }
    const grant = parseGrant(raw, path);
    if (grant.project !== project || !grant.digests) {
      throw new GrantError(`cannot read the grant record at ${path}: it does not name this project and its fingerprints`);
    }
    mine.push({ id: name.slice(0, -".json".length), grant });
  }
  if (!mine.length) return null;
  mine.sort((a, b) => Date.parse(b.grant.grantedAt) - Date.parse(a.grant.grantedAt));
  return { active: mine[0]!, ignored: mine.slice(1).map((r) => r.id) };
}

/** Every record id in the directory, for a doctor that reports what it cannot use. */
export function listGrantRecordIds(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length)).sort();
}

/** Revoke by record id, or by project path: the two names a person has for the same act. */
export function revokeGrantRecords(dir: string, idOrPath: string): number {
  if (!existsSync(dir)) return 0;
  const byId = join(dir, `${idOrPath.replace(/\.json$/, "")}.json`);
  if (existsSync(byId)) { rmSync(byId, { force: true }); return 1; }
  const prefix = projectPrefix(canonical(idOrPath));
  let removed = 0;
  for (const name of readdirSync(dir)) {
    if (name.startsWith(prefix) && name.endsWith(".json")) { rmSync(join(dir, name), { force: true }); removed++; }
  }
  return removed;
}
