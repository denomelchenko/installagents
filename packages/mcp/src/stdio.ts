import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { resolve } from "node:path";
import { z } from "zod";
import { createHubTools, TOOLS } from "./tools.js";
import type { OsApprover } from "../../core/src/approval.js";

export interface McpDeps { home: string; projectRoot: string; env?: Readonly<Record<string, string | undefined>>; approveOs?: OsApprover }

/**
 * The declared shape of every tool: which fields a caller must send, and whether the tool writes.
 * A client reads both from `tools/list`, so neither may be implied by a description (finding 11).
 * No schema accepts an approval, confirm or force flag: a write is authorised outside the protocol,
 * by the native OS dialog or by the person running the command the refusal names.
 */
const SCHEMAS = {
  hub_search: { query: z.string() },
  hub_inspect: { name: z.string() },
  // `project` must be declared here: this object is the only schema a client reads, and the SDK
  // strips an undeclared key, so a client asking for the project root would silently get home.
  hub_install: { path: z.string(), target: z.string().trim().min(1), project: z.boolean().optional() },
  hub_remove: { name: z.string(), targets: z.array(z.string()).optional() },
  hub_update: { name: z.string(), targets: z.array(z.string().trim().min(1)).min(1).optional() },
  hub_repair: { name: z.string(), project: z.boolean().optional() },
  // D-124 (F5): scope must be declared here or the SDK strips it before the handler
  // sees it; the enum is the CLI accepted set for a read verb.
  hub_verify: {}, hub_list: { scope: z.enum(["user", "project", "all"]).optional() }, hub_doctor: {},
} as const;
const ANNOTATIONS = {
  hub_search: { readOnlyHint: true }, hub_inspect: { readOnlyHint: true }, hub_list: { readOnlyHint: true },
  hub_verify: { readOnlyHint: true }, hub_doctor: { readOnlyHint: true },
  hub_install: { destructiveHint: true }, hub_remove: { destructiveHint: true }, hub_update: { destructiveHint: true },
  hub_repair: { destructiveHint: true },
} as const;

/** One server, nine tools, stdio transport. Logic lives in tools.ts (tested). */
export function createMcpServer(deps: McpDeps, clientGone: AbortSignal = new AbortController().signal): McpServer {
  // D-364: a relative HOME joins relative targets that the user root check cannot match, so it is resolved here, once.
  // An unset HOME stays empty: resolve("") would name the current directory.
  const hub = createHubTools({ ...deps, home: deps.home && resolve(deps.home) });
  const server = new McpServer({ name: "installagents", version: "0.1.0" });
  for (const tool of TOOLS) {
    const inputSchema = z.object(SCHEMAS[tool.name]).strict();
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema,
      annotations: ANNOTATIONS[tool.name],
    }, async (args: Record<string, unknown>, extra) => {
      // The request stops when the client cancels it or its input closes (the SDK does not do the second).
      const result = await hub.call(tool.name, args, AbortSignal.any([extra.signal, clientGone]));
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: result.ok, exit: result.exit, data: result.data, lines: result.lines }, null, 2) }],
        isError: !result.ok,
      };
    });
  }
  return server;
}

// The transport is a parameter so a test can drive the real one over pipes, which is the only place
// the defect below can be seen: a linked in-memory pair never parses a line.
export async function runStdio(deps: McpDeps, transport: StdioServerTransport = new StdioServerTransport(), input: NodeJS.ReadableStream = process.stdin): Promise<void> {
  handleProtocolErrors(transport);
  const gone = new AbortController();
  const leave = (): void => gone.abort();
  input.once("end", leave);
  input.once("close", leave);
  await createMcpServer(deps, gone.signal).connect(transport);
}

/**
 * D-202: the SDK's stdio transport answers a line it cannot use with silence - it reports the error
 * to `onerror` and keeps reading - so a client that sent one bad message waited for a reply that was
 * never coming. JSON-RPC 2.0 §5 fixes that reply: -32700 for a line that is not JSON, -32600 for JSON
 * that is not a request or notification. The id may be exactly what failed to parse, so the reply
 * carries none: JSON-RPC 2.0 asks for null there, and the SDK's own `RequestIdSchema` admits only a
 * string or an integer, so a null id is a frame this ecosystem's clients reject on arrival.
 */
function handleProtocolErrors(transport: StdioServerTransport): void {
  transport.onerror = (error) => {
    const failure = protocolError(error);
    // Any other error is the transport's own: a message past the buffer limit is answered with a
    // close, not with a protocol reply about a line that may have been truncated.
    if (failure === undefined) return;
    transport.send({ jsonrpc: "2.0", error: failure }).catch(() => undefined);
  };
}

function protocolError(error: unknown): { code: number; message: string } | undefined {
  if (!(error instanceof Error)) return undefined;
  // JSON.parse in the transport's ReadBuffer.
  if (error instanceof SyntaxError) return { code: -32700, message: "Parse error" };
  // The line is validated against `JSONRPCMessageSchema` before this handler sees the error. Matching
  // the name rather than `instanceof` keeps that case working if the SDK ever ships its own copy of
  // zod instead of resolving the hoisted one this package imports.
  if (error.name === "ZodError") return { code: -32600, message: "Invalid Request" };
  return undefined;
}
