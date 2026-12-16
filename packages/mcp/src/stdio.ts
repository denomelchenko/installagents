import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { createHubTools, TOOLS } from "./tools.js";

export interface McpDeps { home: string; projectRoot: string }

/**
 * The declared shape of every tool: which fields a caller must send, and whether the tool writes.
 * A client reads both from `tools/list`, so neither may be implied by a description (finding 11).
 */
const SCHEMAS = {
  hub_search: { query: z.string() },
  hub_inspect: { name: z.string() },
  // `project` must be declared here: this object is the only schema a client reads, and the SDK
  // strips an undeclared key, so a client asking for the project root would silently get home.
  hub_install: { path: z.string(), target: z.string().optional(), project: z.boolean().optional() },
  hub_remove: { name: z.string(), targets: z.array(z.string()).optional() },
  hub_update: { name: z.string() },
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
export function createMcpServer(deps: McpDeps): McpServer {
  const hub = createHubTools(deps);
  const server = new McpServer({ name: "installagents", version: "0.1.0" });
  for (const tool of TOOLS) {
    const inputSchema = z.object(SCHEMAS[tool.name]).strict();
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema,
      annotations: ANNOTATIONS[tool.name],
    }, async (args: Record<string, unknown>) => {
      const result = await hub.call(tool.name, args);
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ ok: result.ok, exit: result.exit, data: result.data, lines: result.lines }, null, 2) }],
        isError: !result.ok,
      };
    });
  }
  return server;
}

export async function runStdio(deps: McpDeps): Promise<void> {
  await createMcpServer(deps).connect(new StdioServerTransport());
}
