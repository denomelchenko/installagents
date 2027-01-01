import { describe, expect, it } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { OsApprovalDecision, OsApprovalRequest, OsApprover } from "../../core/src/approval.js";
import { createMcpServer, runStdio } from "../src/stdio.js";
import { createHubTools } from "../src/tools.js";

// Writes are authorised only by the native OS dialog asked at call time. Tests inject that seam,
// record every request, and never touch a real dialog.
function approvals(decision: OsApprovalDecision = { approved: true }) {
  const requests: OsApprovalRequest[] = [];
  const approveOs: OsApprover = async (request) => {
    requests.push(request);
    return decision;
  };
  return { approveOs, requests };
}
const allowAll: OsApprover = async () => ({ approved: true });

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

    const { approveOs, requests } = approvals();
    const server = createMcpServer({ home, projectRoot, approveOs });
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
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ verb: "install", name: basename(skill), scope: "user" });
    expect(requests[0]!.digest).toMatch(/^[a-f0-9]{64}$/);
    expect(requests[0]!.summary).toContain(basename(skill));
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
  // The caller is the agent, so `confirm`, `force` or any wire flag cannot be the authority. The
  // schemas must not advertise such an argument, an undeclared one is rejected, and a normal call
  // refused by the native OS dialog on a fresh home writes nothing and creates no state root.
  it("never accepts approval or force as wire arguments and leaves no state on a fresh-home OS refusal", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const { approveOs, requests } = approvals({ approved: false, reason: "cancelled" });
    process.env.INSTALLAGENTS_APPROVED = "1";
    process.env.INSTALLAGENTS_APPROVAL = "yes";
    const server = createMcpServer({ home, projectRoot, approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    for (const name of ["hub_install", "hub_remove", "hub_update", "hub_repair"]) {
      const tool = listed.tools.find((t) => t.name === name)!;
      const props = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {});
      expect(props).not.toContain("confirm");
      expect(props).not.toContain("approved");
      expect(props).not.toContain("force");
      expect(tool.description).toMatch(/native OS approval/i);
      expect(tool.description).toMatch(/no (persistent )?grants/i);
    }

    for (const args of [{ path: skill, target: "codex", confirm: true }, { path: skill, target: "codex", force: true }, { path: skill, target: "codex", approved: true }]) {
      const rejected = await client.callTool({ name: "hub_install", arguments: args as Record<string, unknown> });
      expect(rejected.isError).toBe(true);
    }
    expect(requests).toHaveLength(0);

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
    const payload = JSON.parse((install.content as { type: string; text: string }[])[0]!.text) as { ok: boolean; data: { needsConfirmation?: boolean; reason?: string; approval?: string } };
    expect(payload.ok).toBe(false);
    expect(payload.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled" });
    expect(requests).toHaveLength(1);
    expect(existsSync(join(home, ".agents", "skills", basename(skill), "SKILL.md"))).toBe(false);
    expect(existsSync(join(home, ".installagents"))).toBe(false);
    delete process.env.INSTALLAGENTS_APPROVED;
    delete process.env.INSTALLAGENTS_APPROVAL;
    await client.close();
  });

+  it("journals an OS refusal when the state root already exists and writes nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const allowed = approvals();
    const server = createMcpServer({ home, projectRoot, approveOs: allowed.approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    const installed = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
    expect(installed.isError).toBeFalsy();
    expect(existsSync(join(home, ".installagents", "journal.jsonl"))).toBe(true);
    await client.close();

    const denied = approvals({ approved: false, reason: "cancelled" });
    const deniedServer = createMcpServer({ home, projectRoot, approveOs: denied.approveOs });
    const [deniedClientTransport, deniedServerTransport] = InMemoryTransport.createLinkedPair();
    await deniedServer.connect(deniedServerTransport);
    const deniedClient = new Client({ name: "test-client", version: "0.0.0" });
    await deniedClient.connect(deniedClientTransport);
    const removed = await deniedClient.callTool({ name: "hub_remove", arguments: { name: basename(skill) } });
    const payload = JSON.parse((removed.content as { type: string; text: string }[])[0]!.text) as { ok: boolean; data: { needsConfirmation?: boolean; reason?: string; approval?: string } };
    expect(payload.ok).toBe(false);
    expect(payload.data).toMatchObject({ needsConfirmation: true, reason: "not-confirmed", approval: "cancelled" });
    expect(denied.requests).toHaveLength(1);
    expect(existsSync(join(home, ".agents", "skills", basename(skill), "SKILL.md"))).toBe(true);
    const journal = readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string; name: string; targets: string[] });
    expect(journal.at(-1)).toMatchObject({ verb: "refusal", name: basename(skill), targets: ["codex"] });
    await deniedClient.close();
  });

  it("refuses hub_remove with an empty target list over the wire before any dialog", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const { approveOs, requests } = approvals();
    const server = createMcpServer({ home, projectRoot, approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    const installed = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
    expect(installed.isError).toBeFalsy();
    expect(requests).toHaveLength(1);
    const removed = await client.callTool({ name: "hub_remove", arguments: { name: basename(skill), targets: [] } });
    expect(removed.isError).toBe(true);
    const payload = JSON.parse((removed.content as { type: string; text: string }[])[0]!.text) as { ok: boolean; exit: number; lines: string[] };
    expect(payload.ok).toBe(false);
    expect(payload.exit).toBe(5);
    expect(payload.lines.join("\n")).toContain("the target list is empty; name a harness, or leave it out to remove from all");
    expect(requests).toHaveLength(1);
    expect(existsSync(join(home, ".agents", "skills", basename(skill), "SKILL.md"))).toBe(true);
    await client.close();
  });

  it("advertises the project argument and honours it over the wire", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const { approveOs, requests } = approvals();
    const server = createMcpServer({ home, projectRoot, approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    const listed = await client.listTools();
    const installTool = listed.tools.find((t) => t.name === "hub_install")!;
    expect(Object.keys((installTool.inputSchema as { properties?: Record<string, unknown> }).properties ?? {})).toContain("project");

    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex", project: true } });
    expect(install.isError).toBeFalsy();
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ verb: "install", name: basename(skill), scope: "project" });
    expect(requests[0]!.summary).toMatch(/in project$/);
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
    const { tools } = await listToolsOf(createMcpServer({ home, projectRoot, approveOs: allowAll }));
    const install = tools.find((t) => t.name === "hub_install")!;
    expect(install.inputSchema.required).toEqual(["path", "target"]);
    expect(install.annotations?.destructiveHint).toBe(true);
    expect(tools.find((t) => t.name === "hub_list")!.annotations?.readOnlyHint).toBe(true);
    expect(install.description).toMatch(/native OS approval at call time/i);
    expect(install.description).toMatch(/no persistent grants/i);
    for (const name of ["hub_install", "hub_remove", "hub_update", "hub_repair"]) {
      expect(tools.find((t) => t.name === name)!.description).toMatch(/`force` is not accepted/i);
    }
  });

  it("rejects a missing, blank or oversized target over the wire", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const server = createMcpServer({ home, projectRoot, approveOs: allowAll });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    for (const args of [{ path: skill }, { path: skill, target: "  " }, { path: skill, target: "  , , " }]) {
      const result = await client.callTool({ name: "hub_install", arguments: args as Record<string, unknown> });
      expect(result.isError).toBe(true);
    }
    const unknown = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex, not-a-harness" } });
    expect(unknown.isError).toBe(true);
    const payload = JSON.parse((unknown.content as { type: string; text: string }[])[0]!.text) as { ok: boolean; lines: string[] };
    expect(payload.ok).toBe(false);
    expect(payload.lines.join("\n")).toMatch(/unknown harness: not-a-harness/);
    expect(existsSync(join(home, ".agents", "skills", basename(skill), "SKILL.md"))).toBe(false);
    await client.close();
  });

  // Finding 11, second half: a filesystem failure reached the client as a protocol error. The tool
  // answers a result with an error in it, and the call still resolves.
  it("answers a blocked destination with a tool error, not a protocol error", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    writeFileSync(join(home, ".agents"), "blocking file\n"); // ENOTDIR under .agents/skills
    const hub = createHubTools({ home, projectRoot, approveOs: allowAll });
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
    const server = createMcpServer({ home, projectRoot, approveOs: allowAll });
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
    const server = createMcpServer({ home, projectRoot, approveOs: allowAll });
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

describe("Stage 4 MCP update schema", () => {
  it("declares required name and optional non-empty targets, and rejects malformed update arguments", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const server = createMcpServer({ home, projectRoot, approveOs: allowAll });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    const listed = await client.listTools();
    const update = listed.tools.find((t) => t.name === "hub_update")!;
    const schema = update.inputSchema as { required?: string[]; properties?: Record<string, unknown>; additionalProperties?: boolean };
    expect(schema.required).toEqual(["name"]);
    expect(schema.properties?.targets).toBeDefined();
    expect(schema.additionalProperties).toBe(false);
    const install = listed.tools.find((t) => t.name === "hub_install")!;
    expect((install.inputSchema as { required?: string[] }).required).toEqual(["path", "target"]);
    for (const args of [
      { name: "x", targets: [] },
      { name: "x", targets: [""] },
      { name: "x", targets: ["   "] },
      { name: "x", targets: "codex" },
      { name: "x", targets: [1] },
      { name: "x", force: true },
      { targets: ["codex"] },
      {},
    ]) {
      const result = await client.callTool({ name: "hub_update", arguments: args as Record<string, unknown> });
      expect(result.isError, JSON.stringify(args)).toBe(true);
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
    return { input, transport, replies, ready: runStdio({ home, projectRoot, approveOs: allowAll }, transport) };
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

describe("mcp stdio cancellation", () => {
  const skillDir = (): { home: string; projectRoot: string; skill: string; installed: string } => {
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const home = mkdtempSync(join(tmpdir(), "home-"));
    return { home, projectRoot: mkdtempSync(join(tmpdir(), "proj-")), skill, installed: join(home, ".claude/skills", basename(skill)) };
  };

  it("applies nothing when the client cancels while the dialog is open", async () => {
    const { home, projectRoot, skill, installed } = skillDir();
    const caller = new AbortController();
    let shown = false;
    // The approval arrives after the client cancelled: the request signal must already be aborted.
    const approveOs: OsApprover = () => new Promise((resolve) => {
      shown = true;
      caller.abort();
      setTimeout(() => resolve({ approved: true }), 50);
    });
    const server = createMcpServer({ home, projectRoot, approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);

    await expect(client.callTool({ name: "hub_install", arguments: { path: skill, target: "claude-code" } }, undefined, { signal: caller.signal })).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(shown).toBe(true);
    expect(existsSync(installed)).toBe(false);
    await client.close();
  });

  it("cancels the request when the client closes its input", async () => {
    const { home, projectRoot, skill, installed } = skillDir();
    const input = new PassThrough();
    const output = new PassThrough();
    output.resume();
    let shown = false;
    const approveOs: OsApprover = async () => {
      shown = true;
      input.end();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { approved: true };
    };
    const transport = new StdioServerTransport(input, output);
    await runStdio({ home, projectRoot, approveOs }, transport, input);
    input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hub_install", arguments: { path: skill, target: "claude-code" } } })}\n`);
    for (let waited = 0; !shown; waited += 5) {
      if (waited > 2000) throw new Error("the approval was not asked within 2s");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(existsSync(installed)).toBe(false);
    await transport.close();
  });
});

describe("mcp entry resolves a relative HOME (D-364)", () => {
  it("installs into a relative HOME after approval", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const { approveOs } = approvals();
    const server = createMcpServer({ home: relative(process.cwd(), home), projectRoot, approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
    await client.close();
    expect(install.isError).toBeFalsy();
    expect(existsSync(join(home, ".agents", "skills", basename(skill), "SKILL.md"))).toBe(true);
  });
});

// D-377: a blank token inside target is refused like an unknown harness, as the README states.
describe("mcp hub_install refuses a blank token in target (D-377)", () => {
  it("refuses codex,,cursor and installs nothing", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const { approveOs, requests } = approvals();
    const server = createMcpServer({ home, projectRoot, approveOs });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    await client.connect(clientTransport);
    const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex,,cursor" } });
    await client.close();
    expect(install.isError).toBe(true);
    expect(JSON.stringify(install)).toContain("unknown harness: ");
    expect(requests).toHaveLength(0);
    expect(existsSync(join(home, ".agents", "skills", basename(skill)))).toBe(false);
  });
});

// D-367: a read-only state directory answers one sentence through the tool, with no raw EACCES prefix.
describe("mcp hub_install with a read-only state directory (D-367)", () => {
  it("answers one sentence and names no EACCES", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# demo");
    const state = join(home, ".installagents");
    mkdirSync(state, { recursive: true });
    chmodSync(state, 0o500);
    try {
      const { approveOs } = approvals();
      const server = createMcpServer({ home, projectRoot, approveOs });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      const client = new Client({ name: "test-client", version: "0.0.0" });
      await client.connect(clientTransport);
      const install = await client.callTool({ name: "hub_install", arguments: { path: skill, target: "codex" } });
      await client.close();
      expect(JSON.stringify(install)).toContain(`cannot write the state directory ${state}: permission denied`);
      expect(JSON.stringify(install)).not.toContain("EACCES");
    } finally {
      chmodSync(state, 0o700);
    }
  });
});
