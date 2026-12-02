import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDirAdapter } from "../src/factory.js";

// 0.2: a tree record is data, and data does not get to name a path outside the destination.
// The store validates record paths where they are read; the adapter holds the same line where
// bytes are written, so a caller that bypasses the store still cannot escape.
const adapter = makeDirAdapter({
  id: "codex", userDir: ".agents/skills", projectDir: ".agents/skills",
  sourceUrl: "https://example.invalid", conformance: "declared",
});
const target = (base: string) => ({ harness: "codex", scope: "user" as const, base, kind: "dir" as const });
const digest = "a".repeat(64);

describe("materialize containment (0.2)", () => {
  it("writes a nested tree inside the destination", async () => {
    const base = mkdtempSync(join(tmpdir(), "dest-"));
    const done = await adapter.materialize({
      name: "demo", digest,
      files: [
        { path: "SKILL.md", mode: "file", content: new TextEncoder().encode("# demo") },
        { path: "scripts/run.sh", mode: "file", content: new TextEncoder().encode("echo hi") },
      ],
    }, target(base));
    expect(done.dest).toBe(join(base, "demo"));
    expect(readFileSync(join(base, "demo", "scripts", "run.sh"), "utf8")).toBe("echo hi");
  });

  it("refuses a file path that leaves the destination", async () => {
    const base = mkdtempSync(join(tmpdir(), "dest-"));
    await expect(adapter.materialize({
      name: "demo", digest,
      files: [{ path: "../evil.txt", mode: "file", content: new TextEncoder().encode("pwned") }],
    }, target(base))).rejects.toThrow(/escapes the destination/);
    expect(existsSync(join(base, "evil.txt"))).toBe(false);
  });

  it("refuses a link chain whose last link leaves the destination", async () => {
    const base = mkdtempSync(join(tmpdir(), "dest-"));
    await expect(adapter.materialize({
      name: "demo", digest,
      files: [
        { path: "a", mode: "symlink", target: "b" },
        { path: "b", mode: "symlink", target: "../evil" },
      ],
    }, target(base))).rejects.toThrow(/escapes the destination/);
    expect(existsSync(join(base, "evil"))).toBe(false);
  });
});
