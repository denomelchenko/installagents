import type { Grant } from "./grant.js";

/**
 * The one door every write passes. A verb asks with the write it is about to perform and gets either
 * an answer it may act on or a refusal that names the axis which failed.
 *
 * A confirmation always works and consults nothing. A grant removes the need to ask until it expires
 * or is revoked. The decision itself lives here and only here; `grant.ts` owns the file and the
 * canonical-path comparison.
 */
export type WriteVerb = "install" | "remove" | "repair" | "update";

/** The door's inventory, in the order the usage line names the verbs. */
export const WRITE_VERBS: readonly WriteVerb[] = ["install", "remove", "repair", "update"];

export interface WriteRequest {
  verb: WriteVerb;
  name: string;
  scope: "user" | "project";
  /** Absolute paths the verb would create, replace or delete, already validated by the caller. */
  destinations: readonly string[];
  /** The local source, for a verb that reads one. Canonical when a door is asked. */
  source?: string;
  /** The harness ids the write targets, for a surface that names them. */
  targets?: readonly string[];
}

/** The axis that refused, or the floor itself. The CLI prints one sentence per value. */
export type RefusalReason = "not-confirmed" | "grant-expired" | "grant-source" | "grant-target" | "grant-operation";

export interface Refusal {
  allowed: false;
  reason: RefusalReason;
  preview: WriteRequest;
  /** The refused value, so the person can fix the grant in one edit. */
  detail?: string;
}

/**
 * The only value a writing branch may act on. The constructor is private, so the one place an
 * `Allowed` is minted is `askDoor`; a new verb that writes without asking fails to compile instead of
 * shipping the way `repair` did.
 */
export class Allowed {
  readonly allowed: true = true;
  private constructor(readonly by: "confirmation" | "grant") {}
}

/** The only minting site. Not exported: an exported factory would hand the brand back to every caller. */
function mint(by: "confirmation" | "grant"): Allowed {
  // A private constructor is callable only inside the class body, so the single minting site names it
  // through one local cast; nothing outside this function can.
  const Mint = Allowed as unknown as new (by: "confirmation" | "grant") => Allowed;
  return new Mint(by);
}

export type WriteAnswer = Allowed | Refusal;

/**
 * One question, four axes in the order a refusal names them: confirmed, expiry, source, targets,
 * operation. The first failure is the axis reported, so a person fixes one edit at a time. A request
 * without a source or without targets skips the axis it cannot have; every writing verb passes the
 * targets it would write.
 */
export function askDoor(
  request: WriteRequest,
  opts: { confirmed: boolean; grant?: Grant | null; now?: Date; fingerprints?: Record<string, string> },
): WriteAnswer {
  // The floor: a deliberate confirmation never needs a grant, and a dead grant cannot take it away.
  if (opts.confirmed) return mint("confirmation");
  const grant = opts.grant;
  if (!grant) return { allowed: false, reason: "not-confirmed", preview: request };
  const now = (opts.now ?? new Date()).getTime();
  if (grant.expiresAt !== null && Date.parse(grant.expiresAt) <= now) {
    return { allowed: false, reason: "grant-expired", preview: request, detail: `the grant expired at ${grant.expiresAt}` };
  }
  if (request.source !== undefined) {
    const source = request.source;
    const root = grant.sources.find((r) => source === r || source.startsWith(`${r}/`));
    if (root === undefined) {
      return { allowed: false, reason: "grant-source", preview: request, detail: `the source ${source} is outside every granted root` };
    }
    // A project grant binds its source by the fingerprint it was issued against (0.1): content
    // swapped under the same path is a different source until the person reissues the grant.
    // The caller supplies the current fingerprint; an absent one cannot match.
    const recorded = grant.digests?.[root];
    if (recorded !== undefined && opts.fingerprints?.[root] !== recorded) {
      return { allowed: false, reason: "grant-source", preview: request, detail: `the source ${root} has changed since the grant was issued; reissue it from a terminal with authorize` };
    }
  }
  if (request.targets !== undefined && request.targets.length > 0) {
    const missing = request.targets.find((t) => !grant.targets.includes(t));
    if (missing !== undefined) {
      return { allowed: false, reason: "grant-target", preview: request, detail: `the target ${missing} is not granted` };
    }
  }
  if (!grant.operations.includes(request.verb)) {
    return { allowed: false, reason: "grant-operation", preview: request, detail: `the operation ${request.verb} is not granted` };
  }
  return mint("grant");
}
