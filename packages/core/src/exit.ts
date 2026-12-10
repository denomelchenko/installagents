import { ConfigError } from "./config.js";
import { GrantError } from "./grant.js";
import { LockError } from "./lock.js";
import { ManifestError } from "./manifest.js";
import { RecordError } from "./state.js";
import { StoreError } from "./store.js";

/**
 * The exit codes every verb answers with, and the only part of the CLI that a caller outside it
 * needs. They lived in `packages/cli/src/index.ts`, so `packages/mcp` — whose tools answer with the
 * same numbers — imported the whole CLI for one frozen object.
 *
 * A code is a promise to a script: `missing` (1) is a gap a person can repair, `conflict` (2) a
 * destination the hub will not touch without `--force`, `drift` (3) bytes that changed since they
 * were written, `needsHuman` (5) a line a person has to read. Splitting one of them means changing
 * what a caller sees, not refactoring.
 */
export const EXIT = { clean: 0, missing: 1, conflict: 2, drift: 3, needsHuman: 5 } as const;

/**
 * What a named refusal exits with, or `null` when the error is not ours and must keep climbing to
 * `main`, which rethrows it so the process exits 1 with its stack instead of dressing a defect as a
 * refusal (S1.9, S1.14; `D-32`, 2026-12-10).
 *
 * Six classes are ours. A use case answers with a code, so it needs one answer to "what does this
 * refusal exit with" rather than the eleven inline translations the CLI carries today.
 */
export function exitFor(error: unknown): number | null {
  return error instanceof StoreError || error instanceof RecordError || error instanceof LockError
    || error instanceof GrantError || error instanceof ManifestError || error instanceof ConfigError
    ? EXIT.needsHuman
    : null;
}
