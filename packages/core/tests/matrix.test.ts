import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildMatrix, dirDigest } from "../src/matrix.js";
import { adapters } from "../../adapters/src/registry.js";

const enc = (s: string) => s;

function seed(): string {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".agents", "skills", "foreign"), { recursive: true });
  writeFileSync(join(home, ".agents", "skills", "foreign", "SKILL.md"), enc("# foreign"));
  return home;
}

describe("buildMatrix", () => {
  it("marks skills the hub did not install as foreign", () => {
    const rows = buildMatrix(adapters, { home: seed(), lock: null });
    const row = rows.find((r) => r.name === "foreign")!;
    expect(row.origin).toBe("foreign");
    expect(row.harness).toBe("codex");
  });
  it("marks a hub entry as copy when the digest matches, drift when it does not", () => {
    const home = seed();
    const dir = join(home, ".agents", "skills", "foreign");
    const digest = dirDigest(dir);
    const lock = { entries: [{ name: "foreign", digest, targets: ["codex"] }] };
    expect(buildMatrix(adapters, { home, lock }).find((r) => r.name === "foreign")!.state).toBe("copy");
    writeFileSync(join(dir, "SKILL.md"), "# changed");
    expect(buildMatrix(adapters, { home, lock }).find((r) => r.name === "foreign")!.state).toBe("drift");
  });
  it("detects a symlinked target", () => {
    const home = seed();
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(join(home, ".agents", "skills", "foreign"), join(home, ".claude", "skills", "linked"));
    const rows = buildMatrix(adapters, { home, lock: null });
    expect(rows.find((r) => r.name === "linked")!.state).toBe("symlink");
  });
  it("reports a lock entry with no bytes on disk as missing", () => {
    const home = seed();
    const lock = { entries: [{ name: "ghost", digest: "a".repeat(64), targets: ["codex"] }] };
    expect(buildMatrix(adapters, { home, lock }).find((r) => r.name === "ghost")!.state).toBe("missing");
  });
});
