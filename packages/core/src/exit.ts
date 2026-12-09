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
