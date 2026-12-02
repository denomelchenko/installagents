import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "../src/stdio.js";
import { createHubTools } from "../src/tools.js";
import { canonical, issueGrantRecord } from "../../core/src/grant.js";
import { sourceTreeDigest } from "../../core/src/store.js";

// D-33: a wire call has no confirmation of its own, so a write needs a grant a person wrote. These
// cases are about the transport, not the authority, so each grants what it is about to install.
function grantAt(home: string, sources: string[]) {
  const dir = join(home, ".installagents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "grant.json"), JSON.stringify({
    version: 1, sources, targets: ["codex", "claude-code", "cursor", "windsurf", "dsh", "devin", "opencode", "openhands"],
    operations: ["install", "remove", "update"], expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
  }, null, 2));
}

// Phase 0.1 step 2: a project grant over the wire is a record in the user root, bound to the
// project's canonical path and to the source fingerprint, written through the core writer.
function projectGrantAt(home: string, projectRoot: string, sources: string[]) {
  const digests: Record<string, string> = {};
  for (const s of sources) digests[canonical(s)] = sourceTreeDigest(canonical(s));
  issueGrantRecord(join(home, ".installagents", "grants"), {
    version: 1, sources: sources.map(canonical),
    targets: ["codex", "claude-code", "cursor", "windsurf", "dsh", "devin", "opencode", "openhands"],
    operations: ["install", "remove", "update"], expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
    project: canonical(projectRoot), digests,
  });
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
  it("lists eight tools and installs through a real client connection", async () => {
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

  // Phase 0.1 step 2: over the wire the project install answers to the grant record in the
  // user root bound to this project; a grant file in the project itself is still never read.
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
});
