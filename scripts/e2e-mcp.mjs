#!/usr/bin/env node
// Drives the MCP server the way an agent does: connect over stdio, list tools,
// search for a capability, install into the harness's own directories, read the
// trust axes, verify. Runs against a throwaway HOME so it cannot touch the real
// ~/.claude or ~/.agents directories. Exits non-zero if an assertion fails.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const work = mkdtempSync(join(tmpdir(), "installagents-e2e-"));
const home = join(work, "home");
const skillDir = join(work, "demo-skill");
mkdirSync(skillDir, { recursive: true });
writeFileSync(
  join(skillDir, "SKILL.md"),
  "---\nname: demo-skill\ndescription: Fixture skill for the end-to-end MCP run.\n---\n\n# demo-skill\n",
);

const problems = [];
const steps = [];
const check = (label, ok, detail = "") => {
  (ok ? steps : problems).push(`${label}${detail ? ` - ${detail}` : ""}`);
};

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(root, "dist/mcp/src/bin.js")],
  env: { ...process.env, HOME: home },
});
const client = new Client({ name: "e2e-agent", version: "1.0.0" }, { capabilities: {} });

try {
  await client.connect(transport);

  const { tools } = await client.listTools();
  check("agent lists the hub tools", tools.length === 8, `${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);

  const asJson = (result) => {
    const text = result.content?.[0]?.text ?? "";
    try {
      return JSON.parse(text);
    } catch {
      return { parse_failed: text.slice(0, 200) };
    }
  };

  // The honest observation: a fresh agent cannot discover anything yet, because
  // hub_search reads the install lock rather than a catalog. See design/open-points.md.
  const fresh = asJson(await client.callTool({ name: "hub_search", arguments: { query: "demo" } }));
  check("hub_search on a fresh hub returns an empty catalog (known gap, not a pass)", Array.isArray(fresh.data) && fresh.data.length === 0, `data=${JSON.stringify(fresh.data)}`);

  // D-33: the agent has no confirmation of its own, so the run proves the grant is what authorises a
  // write: a call with no grant answers a preview, and the same call writes once a person granted it.
  const bare = asJson(await client.callTool({ name: "hub_install", arguments: { path: skillDir, target: "claude-code,codex" } }));
  check("hub_install without a grant answers a preview", bare.ok === false && bare.data?.needsConfirmation === true, `exit=${bare.exit} reason=${bare.data?.reason}`);

  mkdirSync(join(home, ".installagents"), { recursive: true });
  writeFileSync(join(home, ".installagents", "grant.json"), JSON.stringify({
    version: 1, sources: [skillDir], targets: ["claude-code", "codex"],
    operations: ["install", "remove", "update"], expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z",
  }, null, 2));

  const install = await client.callTool({ name: "hub_install", arguments: { path: skillDir, target: "claude-code,codex" } });
  check("hub_install succeeds", install.isError !== true, `exit=${asJson(install).exit}`);

  const landed = [
    join(home, ".claude/skills/demo-skill/SKILL.md"),
    join(home, ".agents/skills/demo-skill/SKILL.md"),
  ];
  for (const p of landed) check(`bytes landed at ${p.replace(home, "$HOME")}`, existsSync(p));

  const inspect = asJson(await client.callTool({ name: "hub_inspect", arguments: { name: "demo-skill" } }));
  const axes = Object.keys(inspect.data?.trust ?? {});
  check("hub_inspect reports four independent trust axes", axes.length === 4, axes.join(", "));

  const verify = await client.callTool({ name: "hub_verify", arguments: {} });
  check("hub_verify is clean after install", verify.isError !== true);

  // Tamper, then confirm the hub notices.
  const victim = join(home, ".claude/skills/demo-skill/SKILL.md");
  writeFileSync(victim, `${readFileSync(victim, "utf8")}tampered\n`);
  const drifted = asJson(await client.callTool({ name: "hub_verify", arguments: {} }));
  check("hub_verify reports drift after a byte changes", drifted.exit === 3, `exit=${drifted.exit}`);

  const remove = await client.callTool({ name: "hub_remove", arguments: { name: "demo-skill" } });
  check("hub_remove succeeds", remove.isError !== true);
  check("hub_remove deleted the installed bytes", !existsSync(join(home, ".claude/skills/demo-skill")));

  // D-101: a process with no HOME must refuse instead of answering every tool from an empty hub.
  const noHome = spawnSync(process.execPath, [join(root, "dist/mcp/src/bin.js")], {
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "HOME")),
    encoding: "utf8",
  });
  check("the server refuses to start with no HOME", noHome.status === 5, `exit=${noHome.status}`);
  check("...and says why", (noHome.stderr ?? "").includes("HOME is not set"), (noHome.stderr ?? "").trim());
} catch (error) {
  problems.push(`threw: ${error.message}`);
} finally {
  await client.close().catch(() => {});
  rmSync(work, { recursive: true, force: true });
}

for (const line of steps) console.log(`ok   ${line}`);
for (const line of problems) console.log(`FAIL ${line}`);
if (problems.length) {
  console.log(`\n${problems.length} end-to-end problem(s).`);
  process.exit(1);
}
console.log("\nagent-driven install path verified over MCP stdio");
