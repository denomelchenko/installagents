// Every row cites its primary source and says whether that source declares the layout; see
// design/r-adapters.md for the full matrix.
import { makeDirAdapter } from "./factory.js";
import { claudeCode } from "./claude-code.js";
import { codex } from "./codex.js";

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
