/**
 * The result every use case returns (1.2): the exit code the process or the tool answers with,
 * the lines it produced in order, and structured data for callers that render their own answer
 * — the MCP server above all, whose refusals carry the preview the use case computed.
 */
export const EXIT = { clean: 0, missing: 1, conflict: 2, drift: 3, needsHuman: 5 } as const;

export interface UseCaseResult<Data = unknown> {
  exit: number;
  lines: string[];
  data: Data;
}

/**
 * What a door refusal hands back in `data`: the reason the door named, its detail when the
 * grant gave one, and the preview destinations the refusal is about. A caller that renders
 * its own refusal (the MCP server) reads these; the CLI renders the lines instead.
 */
export interface DoorRefusal {
  reason: string;
  detail?: string;
  destinations: readonly string[];
}
