/**
 * The one door every write passes. A verb asks with the write it is about to perform and gets either
 * an answer it may act on or a refusal that names what would have changed. Nothing here reads the
 * lock, the grant or the filesystem: only a surface knows its roots, so the caller resolves the
 * destinations and this module decides.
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
  /** The local source, for a verb that reads one. */
  source?: string;
  /** The harness ids the write targets, for a surface that names them. */
  targets?: readonly string[];
}

export interface Refusal {
  allowed: false;
  reason: "not-confirmed";
  preview: WriteRequest;
}

/**
 * The only value a writing branch may act on. The constructor is private, so the one place an
 * `Allowed` is minted is `askDoor`; a new verb that writes without asking fails to compile instead of
 * shipping the way `repair` did.
 */
export class Allowed {
  readonly allowed: true = true;
  private constructor(readonly by: "confirmation") {}
}

/** The only minting site. Not exported: an exported factory would hand the brand back to every caller. */
function mint(): Allowed {
  // A private constructor is callable only inside the class body, so the single minting site names it
  // through one local cast; nothing outside this function can.
  const Mint = Allowed as unknown as new (by: "confirmation") => Allowed;
  return new Mint("confirmation");
}

export type WriteAnswer = Allowed | Refusal;

export function askDoor(request: WriteRequest, opts: { confirmed: boolean }): WriteAnswer {
  if (!opts.confirmed) return { allowed: false, reason: "not-confirmed", preview: request };
  return mint();
}
