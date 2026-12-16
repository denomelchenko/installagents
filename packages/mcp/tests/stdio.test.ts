import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { canonical } from "../../core/src/grant.js";
import { createMcpServer, runStdio } from "../src/stdio.js";
import { createHubTools } from "../src/tools.js";

// D-33: a wire call has no confirmation of its own, so a write needs a grant a person wrote. These
// cases are about the transport, not the authority, so each grants what it is about to install.
const ALL_TARGETS = ["codex", "claude-code", "cursor", "windsurf", "dsh", "devin", "opencode", "openhands"];
function grantAt(home: string, sources: string[]) {
  const dir = join(home, ".installagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "grant.json"), JSON.stringify({
    version: 1, sources, targets: ALL_TARGETS,
    operations: ["install", "remove", "update"], expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
  }, null, 2));
}

// S1.1: a project grant is the user root's record for one canonical project path, and it names it.
function projectGrantAt(home: string, projectRoot: string, sources: string[]) {
  const dir = join(home, ".installagents", "projects");
  mkdirSync(dir, { recursive: true });
  const key = createHash("sha256").update(canonical(projectRoot)).digest("hex").slice(0, 12);
  writeFileSync(join(dir, `${key}.json`), JSON.stringify({
    version: 1, sources, targets: ALL_TARGETS,
    operations: ["install", "remove", "update"], expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    projectRoot: canonical(projectRoot),
  }, null, 2));
}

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
  it("lists nine tools and installs through a real client connection", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");

    grantAt(home, [skill]);
    const server = createMcpServer({ home, projectRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    expect(listed.tools.map((t) => t.name)).toContain("hub_install");
    expect(listed.tools).toHaveLength(9);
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

  // The schema a client sees is `SCHEMAS` in stdio.ts, and the SDK strips a key it does not
  // declare. So an argument declared anywhere else is unreachable from every real client, and a
  // unit case that calls `hub.call` directly cannot notice, because it never traverses the schema.
  // D-33: the caller is the agent, so a `confirm` it sends cannot be the authority. The schema
  // must not advertise the argument at all, and a call that sends it anyway must not write.
  it("does not advertise a confirm argument on the writing tools", async () => {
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
    for (const name of ["hub_install", "hub_remove", "hub_update"]) {
      const tool = listed.tools.find((t) => t.name === name)!;
      const props = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(props).not.toContain("confirm");
    }

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
    const payload = JSON.parse((install.content as { type: string; text: string }[])[0]!.text) as { ok: boolean };
    expect(payload.ok).toBe(false);
    expect(existsSync(join(home, ".agents", "skills", basename(skill), "SKILL.md"))).toBe(false);
    await client.close();
  });

  it("advertises the project argument and honours it over the wire", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    projectGrantAt(home, projectRoot, [skill]);
    const server = createMcpServer({ home, projectRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const installTool = listed.tools.find((t) => t.name === "hub_install")!;
    expect(Object.keys((installTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})).toContain("project");

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex", project: true } });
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
    grantAt(home, [skill]);
    const hub = createHubTools({ home, projectRoot });
    const failed = await hub.call("hub_install", { path: skill, target: "codex" });
    expect(failed.ok).toBe(false);
    expect(failed.data).toHaveProperty("error");
  });

  // D-124 (F5): hub_list was declared with an empty schema, so the SDK stripped a caller's scope
  // key before the handler saw it and the scope branch in tools.ts was unreachable over the wire.
  it("advertises the hub_list scope and narrows over the wire", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const userSkill = mkdtempSync(join(tmpdir(), "demo-user-"));
    const projectSkill = mkdtempSync(join(tmpdir(), "demo-proj-"));
    writeFileSync(join(userSkill, "SKILL.md"), "# user");
    writeFileSync(join(projectSkill, "SKILL.md"), "# project");
    grantAt(home, [userSkill]);
    projectGrantAt(home, projectRoot, [projectSkill]);
    const server = createMcpServer({ home, projectRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const listTool = listed.tools.find((t) => t.name === "hub_list")!;
    expect(Object.keys((listTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})).toContain("scope");

    expect((await client.callTool({ name: "hub_install", arguments: { path: userSkill, target: "codex" } })).isError).toBeFalsy();
    expect((await client.callTool({ name: "hub_install", arguments: { path: projectSkill, target: "codex", project: true } })).isError).toBeFalsy();

    const userText = ((await client.callTool({ name: "hub_list", arguments: { scope: "user" } })).content as { type: string; text: string }[])[0]!.text;
    const userRows = JSON.parse(userText) as { data: { name: string; scope: string }[] };
    expect(userRows.data.some((r) => r.name === basename(userSkill))).toBe(true);
    expect(userRows.data.some((r) => r.name === basename(projectSkill))).toBe(false);
    const projectText = ((await client.callTool({ name: "hub_list", arguments: { scope: "project" } })).content as { type: string; text: string }[])[0]!.text;
    const projectRows = JSON.parse(projectText) as { data: { name: string; scope: string }[] };
    expect(projectRows.data.some((r) => r.name === basename(projectSkill))).toBe(true);
    expect(projectRows.data.some((r) => r.name === basename(userSkill))).toBe(false);
    await client.close();
  });

  it("rejects undeclared arguments instead of silently stripping them", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const server = createMcpServer({ home, projectRoot });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    for (const [name, args] of [["hub_list", { bogus: true }], ["hub_repair", { name: "x", force: true }]] as const) {
      const result = await client.callTool({ name, arguments: args as Record<string, unknown> });
      expect(result.isError).toBe(true);
      const text = (result.content as { type: string; text: string }[])[0]!.text;
      expect(text).toMatch(/Unrecognized key|unrecognized|bogus|force/i);
    }
    await client.close();
  });
});

// D-202: a bad line used to be dropped in silence, so the client waited for a reply that was never
// coming. These cases drive the real transport over pipes - not a linked in-memory pair, which skips
// the parsing the defect lives in - and read the bytes it writes back.
describe("mcp stdio protocol errors", () => {
  function wire() {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const input = new PassThrough();
    const output = new PassThrough();
    const replies: Record<string, unknown>[] = [];
    let buffered = "";
    output.on("data", (chunk: Buffer) => {
      buffered += chunk.toString("utf8");
      for (let index = buffered.indexOf("\n"); index !== -1; index = buffered.indexOf("\n")) {
        replies.push(JSON.parse(buffered.slice(0, index)) as Record<string, unknown>);
        buffered = buffered.slice(index + 1);
      }
    });
    const transport = new StdioServerTransport(input, output);
    return { input, transport, replies, ready: runStdio({ home, projectRoot }, transport) };
  }

  async function settle(predicate: () => boolean): Promise<void> {
    for (let waited = 0; !predicate(); waited += 5) {
      if (waited > 2000) throw new Error("the server did not answer within 2s");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  it("answers a line that is not JSON with -32700 and keeps serving", async () => {
    const { input, transport, replies, ready } = wire();
    await ready;
    input.write("not json\n");
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} })}\n`);
    await settle(() => replies.length >= 2);
    expect(replies[0]).toEqual({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } });
    // The transport is not closed by the failure: the next request on the same stream is answered.
    expect(replies[1]!["id"]).toBe(1);
    expect(Array.isArray((replies[1]!["result"] as { tools?: unknown[] }).tools)).toBe(true);
    await transport.close();
  });

  it("answers JSON that is not a request with -32600", async () => {
    const { input, transport, replies, ready } = wire();
    await ready;
    // A batch array is the case JSON-RPC names, and this SDK's message type does not accept one.
    input.write(`${JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }])}\n`);
    // The failure path must leave the reader able to take the next line, which is the branch that
    // could plausibly break the loop in the transport.
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
    await settle(() => replies.length >= 2);
    expect(replies[0]).toEqual({ jsonrpc: "2.0", error: { code: -32600, message: "Invalid Request" } });
    expect(replies[1]!["id"]).toBe(2);
    await transport.close();
  });
});
