// Every row cites its primary source and says whether that source declares the layout; see
// design/r-adapters.md for the full matrix.
import type { McpServer } from "../../core/src/manifest.js";
import { makeDirAdapter } from "./factory.js";

// The launch every config entry carries, unchanged. The rows whose vendor documents a different
// shape (Cursor's type, OpenCode's local form) build their own below.
const plain = (s: McpServer) => ({ command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}) });

// Targets per https://code.claude.com/docs/en/skills (user: ~/.claude/skills, project: .claude/skills).
// The same URL is carried on the row itself, so the rule that every row cites its source is testable.
export const claudeCode = makeDirAdapter({
  id: "claude-code", userDir: ".claude/skills", projectDir: ".claude/skills",
  sourceUrl: "https://code.claude.com/docs/en/skills", conformance: "declared",
  // https://code.claude.com/docs/en/claude-directory; `.claude.json` moves even for the value ~/.claude.
  moved: { env: "CLAUDE_CONFIG_DIR", skills: "skills", config: ".claude.json" },
  // claude-code, https://code.claude.com/docs/en/mcp
  config: {
    user: ".claude.json", project: ".mcp.json", format: "json", key: "mcpServers",
    entry: plain, sourceUrl: "https://code.claude.com/docs/en/mcp",
  },
});

// Targets per https://learn.chatgpt.com/docs/customization/overview (user: ~/.agents/skills, project:
// .agents/skills) — Codex and OpenHands share that root (2 of 7 harnesses; see design/r-adapters.md).
// The same URL is carried on the row itself, so the rule that every row
// cites its source is testable rather than left to a reader noticing its absence (defect D-7).
export const codex = makeDirAdapter({
  id: "codex", userDir: ".agents/skills", projectDir: ".agents/skills",
  sourceUrl: "https://learn.chatgpt.com/docs/customization/overview", conformance: "declared",
  // https://github.com/openai/codex/blob/main/codex-rs/utils/home-dir/src/lib.rs. Skills stay in
  // ~/.agents/skills: https://github.com/openai/codex/blob/main/codex-rs/ext/skills/src/host_roots.rs
  moved: { env: "CODEX_HOME", config: "config.toml" },
  // codex, https://learn.chatgpt.com/docs/extend/mcp
  config: {
    user: ".codex/config.toml", project: ".codex/config.toml", format: "toml", key: "mcp_servers",
    entry: plain, sourceUrl: "https://learn.chatgpt.com/docs/extend/mcp",
  },
});

export const cursor = makeDirAdapter({
  id: "cursor", userDir: ".cursor/skills", projectDir: ".cursor/skills",
  sourceUrl: "https://cursor.com/docs/skills.md", conformance: "declared",
  // cursor, https://cursor.com/docs/mcp
  config: {
    user: ".cursor/mcp.json", project: ".cursor/mcp.json", format: "json", key: "mcpServers",
    entry: (s) => ({ type: "stdio", command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}) }),
    sourceUrl: "https://cursor.com/docs/mcp",
  },
});
export const opencode = makeDirAdapter({
  id: "opencode", userDir: ".config/opencode/skills", projectDir: ".opencode/skills",
  sourceUrl: "https://opencode.ai/docs/skills", conformance: "declared",
  // https://github.com/anomalyco/opencode/blob/dev/packages/util/src/global-roots.ts
  moved: { env: "XDG_CONFIG_HOME", skills: "opencode/skills", config: "opencode/opencode.json" },
  // opencode, https://opencode.ai/docs/mcp-servers/
  config: {
    user: ".config/opencode/opencode.json", project: "opencode.json", format: "jsonc", key: "mcp",
    entry: (s) => ({ type: "local", command: [s.command, ...(s.args ?? [])], ...(s.env ? { environment: s.env } : {}) }),
    sourceUrl: "https://opencode.ai/docs/mcp-servers/",
  },
});
export const dsh = makeDirAdapter({
  id: "dsh", userDir: ".dsh/skills", projectDir: ".dsh/skills",
  sourceUrl: "https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/skills",
  // The one row that is not declared: dsh reaches the same roots and file shape, but its own
  // documentation does not declare the Agent Skills layout, so it is never labelled as supporting it.
  conformance: "structurally-compatible",
});
export const windsurfDevin = makeDirAdapter({
  id: "windsurf-devin", userDir: ".config/devin/skills", projectDir: ".devin/skills",
  sourceUrl: "https://docs.windsurf.com/windsurf/cascade/skills", conformance: "declared",
  // https://docs.devin.ai/windsurf/plugins/cascade/mcp names $XDG_CONFIG_HOME/devin/mcp_config.json.
  moved: { env: "XDG_CONFIG_HOME", skills: "devin/skills", config: "devin/mcp_config.json" },
  // windsurf-devin, https://docs.devin.ai/desktop/cascade/mcp
  config: {
    user: ".config/devin/mcp_config.json", project: ".devin/mcp_config.json", format: "json", key: "mcpServers",
    entry: plain, sourceUrl: "https://docs.devin.ai/desktop/cascade/mcp",
  },
});
export const openhands = makeDirAdapter({
  id: "openhands", userDir: ".agents/skills", projectDir: ".agents/skills",
  sourceUrl: "https://docs.openhands.dev/overview/skills", conformance: "declared",
});

export const adapters = [claudeCode, codex, cursor, opencode, dsh, windsurfDevin, openhands] as const;
export const adapterById = (id: string) => adapters.find((a) => a.id === id);
