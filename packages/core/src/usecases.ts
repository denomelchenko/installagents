import type { Adapter, Scope } from "./adapter.js";
import { EXIT } from "./exit.js";
import { readLock, type Lockfile } from "./lock.js";
import { buildMatrix, type MatrixRow } from "./matrix.js";
import { lockPath, readState, statePath, type Surface, type UserState } from "./state.js";

/**
 * The verbs as use cases, so the CLI and the MCP tools answer from one implementation instead of the
 * MCP server assembling argv for the CLI (`D-9`, 2026-12-09: a core API at this file, no new tree).
 *
 * A use case returns what it decided — a code and the lines a person reads — and prints nothing. The
 * caller owns the terminal: `runCli` writes each line to `deps.out`, an MCP tool returns them.
 *
 * One verb so far, `verify`; the rest move the same way, and `packages/mcp/src/tools.ts` stops
 * building argv when the last one does.
 */
export type Roots = {
  locks: { user: Lockfile | null; project: Lockfile | null };
  states: { user: UserState | null; project: UserState | null };
};

/** Both roots, read and not yet refused: a caller that has its own refusal keeps it. */
export function readRoots(surface: Surface): Roots {
  return {
    locks: { user: readLock(lockPath(surface, "user")), project: readLock(lockPath(surface, "project")) },
    states: { user: readState(statePath(surface, "user")), project: readState(statePath(surface, "project")) },
  };
}

export function matrixRows(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): MatrixRow[] {
  const rows = buildMatrix(adapterList, {
    home: surface.home,
    projectRoot: surface.projectRoot,
    locks: roots.locks,
    states: roots.states,
  });
  return scope === "all" ? rows : rows.filter((r) => r.scope === scope);
}

/**
 * C2.4: one line per failing row, and the worst code wins. The old shape returned at the first
 * drifted row, so every missing and unreadable line behind it was never printed — a person fixed
 * what they were shown, ran again, and only then learned the rest.
 */
export function verify(
  adapterList: readonly Adapter[],
  surface: Surface,
  roots: Roots,
  scope: Scope | "all",
): { code: number; lines: string[] } {
  const rows = matrixRows(adapterList, surface, roots, scope);
  const drift = rows.filter((r) => r.state === "drift");
  const missing = rows.filter((r) => r.state === "missing");
  const unreadable = rows.filter((r) => r.state === "unreadable");
  const lines = [
    ...drift.map((r) => `drift: ${r.name} @ ${r.harness} → ${r.path}`),
    ...missing.map((r) => `missing: ${r.name} @ ${r.harness}`),
    ...unreadable.map((r) => `unreadable: ${r.name} @ ${r.harness}${r.reason ? ` — ${r.reason}` : ""}`),
  ];
  if (drift.length) return { code: EXIT.drift, lines };
  if (missing.length || unreadable.length) return { code: EXIT.missing, lines };
  lines.push(`ok: ${rows.filter((r) => r.origin === "hub").length} hub entries verified`);
  return { code: EXIT.clean, lines };
}
