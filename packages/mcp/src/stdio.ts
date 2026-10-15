import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createHubTools, TOOLS, type ToolName } from "./tools.js";

export interface McpDeps { home: string; projectRoot: string }

/** One server, eight router-style tools, stdio transport. Logic lives in tools.ts (tested). */
export function createMcpServer(deps: McpDeps): Server {
  const hub = createHubTools(deps);
  const server = new Server({ name: "installagents", version: "0.1.0" }, { capabilities: { tools: {} } });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: {
        type: "object" as const,
        properties: Object.fromEntries(Object.entries(t.input).map(([k, v]) => [k, { type: v }])),
        additionalProperties: false,
      },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const name = request.params.name as ToolName;
    const result = await hub.call(name, (request.params.arguments ?? {}) as Record<string, unknown>);
    return {
      content: [{ type: "text" as const, text: JSON.stringify({ ok: result.ok, exit: result.exit, data: result.data, lines: result.lines }, null, 2) }],
      isError: !result.ok,
    };
  });

  return server;
}

export async function runStdio(deps: McpDeps): Promise<void> {
  await createMcpServer(deps).connect(new StdioServerTransport());
}

const invokedDirectly = process.argv[1]?.endsWith("stdio.js") ?? false;
if (invokedDirectly) {
  await runStdio({ home: process.env["HOME"] ?? "", projectRoot: process.cwd() });
}
