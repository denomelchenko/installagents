import { ConfigError } from "./config.js";
import { JournalError } from "./journal.js";
import { LockError } from "./lock.js";
import { ManifestError } from "./manifest.js";
import { AuthKeyUnavailableError, InvalidAuthKeyError, RecordError, SharedRootClaimConflictError, UntrustedPendingError, UntrustedProjectStateError } from "./state.js";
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
 * D-101: the hub keeps every path under HOME, so a process without one reads an empty hub and
 * answers clean. The sentence is a promise to a person, so it is written once and both entrypoints
 * print it — `main` for the CLI, `runStdio`'s bin for the MCP server.
 */
export const NO_HOME = "refused: HOME is not set, and the hub keeps its state under it; set HOME and run again";

/**
 * The refusals the hub names. Anything else is a defect, and it belongs to `main`, which rethrows it
 * so the process still exits 1 with its stack instead of dressing a bug as a refusal (S1.9, S1.14).
 *
 * One list, read by `exitFor` and by the CLI's `named` — a seventh refusal is typed here once
 * (`D-32`, 2026-12-10; `A3.3` adds the journal's write error, which is exactly this list).
 */
const NAMED_ERRORS = [StoreError, RecordError, LockError, ManifestError, ConfigError, JournalError, AuthKeyUnavailableError, InvalidAuthKeyError, UntrustedProjectStateError, UntrustedPendingError, SharedRootClaimConflictError] as const;

/** Whether the hub named this error, so a verb may phrase it and a person can act on the sentence. */
export function isNamedError(error: unknown): error is Error & { message: string } {
  return NAMED_ERRORS.some((kind) => error instanceof kind);
}

/** What a named refusal exits with, or `null` when the error is not ours and must keep climbing. */
export function exitFor(error: unknown): number | null {
  return isNamedError(error) ? EXIT.needsHuman : null;
}
