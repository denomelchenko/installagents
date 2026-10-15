import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/stdio.js";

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

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
    expect(install.isError).toBeFalsy();
    const list = await client.callTool({ name: "hub_list", arguments: {} });
    const payload = JSON.parse((list.content as { type: string; text: string }[])[0]!.text) as { data: { name: string; origin: string }[] };
    expect(payload.data.some((r) => r.origin === "hub")).toBe(true);
    const verify = await client.callTool({ name: "hub_verify", arguments: {} });
    expect(verify.isError).toBeFalsy();
    await client.close();
  });
});
