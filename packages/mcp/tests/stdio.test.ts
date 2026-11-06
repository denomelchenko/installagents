import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/stdio.js";
import { createHubTools } from "../src/tools.js";

/** The list half of a real client connection, which is the only way to read the registered schemas. */
async function listToolsOf(server: ReturnType<typeof createMcpServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  await client.close();
  return { tools };
}

describe("mcp stdio server", () => {
  it("lists eight tools and installs through a real client connection", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");

    const server = createMcpServer({ home, projectRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("hub_install");
    expect(listed.tools).toHaveLength(8);
    expect(listed.tools.every((t) => t.description?.startsWith("Call this"))).toBe(true);

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex", confirm: true } });
    expect(install.isError).toBeFalsy();
    const list = await client.callTool({ name: "hub_list", arguments: {} });
    const payload = JSON.parse((list.content as { type: string; text: string }[])[0]!.text) as { data: { name: string; origin: string }[] };
    expect(payload.data.some((r) => r.origin === "hub")).toBe(true);
    const verify = await client.callTool({ name: "hub_verify", arguments: {} });
    expect(verify.isError).toBeFalsy();
    await client.close();
  });

  // `TOOLS[].input` in tools.ts is read by nothing — the schema a client sees is `SCHEMAS` in
  // stdio.ts, and the SDK strips a key it does not declare. So an argument declared only in
  // `TOOLS[].input` is unreachable from every real client, and a unit case that calls `hub.call`
  // directly cannot notice, because it never traverses the schema.
  it("advertises the project argument and honours it over the wire", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const server = createMcpServer({ home, projectRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const installTool = listed.tools.find((t) => t.name === "hub_install")!;
    expect(Object.keys((installTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})).toContain("project");

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex", confirm: true, project: true } });
    expect(install.isError).toBeFalsy();
    const listedRows = await client.callTool({ name: "hub_list", arguments: {} });
    const payload = JSON.parse((listedRows.content as { type: string; text: string }[])[0]!.text) as { data: { scope: string }[] };
    expect(payload.data.some((r) => r.scope === "project")).toBe(true);
    await client.close();
  });

  // Finding 11: the tools advertised no schema and no hints, so a client could not tell what a call
  // requires or whether it writes. Both are read back over the wire, from the server the client sees.
  it("declares what a tool requires and whether it writes", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const { tools } = await listToolsOf(createMcpServer({ home, projectRoot }));
    const install = tools.find((t) => t.name === "hub_install")!;
    expect(install.inputSchema.required).toEqual(["path"]);
    expect(install.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "hub_list")!.annotations?.readOnlyHint).toBe(true);
  });

  // Finding 11, second half: a filesystem failure reached the client as a protocol error. The tool
  // answers a result with an error in it, and the call still resolves.
  it("answers a blocked destination with a tool error, not a protocol error", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    writeFileSync(join(home, ".agents"), "blocking file\n"); // ENOTDIR under .agents/skills
    const hub = createHubTools({ home, projectRoot });
    const failed = await hub.call("hub_install", { path: skill, target: "codex", confirm: true });
    expect(failed.ok).toBe(false);
    expect(failed.data).toHaveProperty("error");
  });
});
