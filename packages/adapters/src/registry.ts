// Every row cites its primary source and says whether that source declares the layout; see
// design/r-adapters.md for the full matrix.
import { makeDirAdapter } from "./factory.js";

// Targets per https://code.claude.com/docs/en/skills (user: ~/.claude/skills, project: .claude/skills).
// The same URL is carried on the row itself, so the rule that every row cites its source is testable.
export const claudeCode = makeDirAdapter({
  id: "claude-code", userDir: ".claude/skills", projectDir: ".claude/skills",
  supportsSymlink: true, removalAuthority: "vendor", sourceUrl: "https://code.claude.com/docs/en/skills", conformance: "declared",
});

// Targets per https://learn.chatgpt.com/docs/customization/overview (user: ~/.agents/skills, project:
// .agents/skills) — Codex reads that root as well, so it is the shared target for 6 of 7 harnesses
// (see design/r-adapters.md). The same URL is carried on the row itself, so the rule that every row
// cites its source is testable rather than left to a reader noticing its absence (defect D-7).
export const codex = makeDirAdapter({
  id: "codex", userDir: ".agents/skills", projectDir: ".agents/skills",
  supportsSymlink: false, sourceUrl: "https://learn.chatgpt.com/docs/customization/overview", conformance: "declared",
});

export const cursor = makeDirAdapter({
  id: "cursor", userDir: ".cursor/skills", projectDir: ".cursor/skills",
  supportsSymlink: false, sourceUrl: "https://cursor.com/docs/skills.md", conformance: "declared",
});
export const opencode = makeDirAdapter({
  id: "opencode", userDir: ".config/opencode/skills", projectDir: ".opencode/skills",
  supportsSymlink: false, sourceUrl: "https://opencode.ai/docs/skills", conformance: "declared",
});
export const dsh = makeDirAdapter({
  id: "dsh", userDir: ".dsh/skills", projectDir: ".dsh/skills",
  supportsSymlink: false, sourceUrl: "https://deepseek-harness.github.io/deepseek-harness/en/reference/subsystems/skills",
  // The one row that is not declared: dsh reaches the same roots and file shape, but its own
  // documentation does not declare the Agent Skills layout, so it is never labelled as supporting it.
  conformance: "structurally-compatible",
});
export const windsurfDevin = makeDirAdapter({
  id: "windsurf-devin", userDir: ".config/devin/skills", projectDir: ".devin/skills",
  supportsSymlink: false, sourceUrl: "https://docs.windsurf.com/windsurf/cascade/skills", conformance: "declared",
});
export const openhands = makeDirAdapter({
  id: "openhands", userDir: ".agents/skills", projectDir: ".agents/skills",
  supportsSymlink: false, sourceUrl: "https://docs.openhands.dev/overview/skills", conformance: "declared",
});

export const adapters = [claudeCode, codex, cursor, opencode, dsh, windsurfDevin, openhands] as const;
export const adapterById = (id: string) => adapters.find((a) => a.id === id);
