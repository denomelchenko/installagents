import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildMatrix } from "../src/matrix.js";
import { readTree, Store, treeDigest } from "../src/store.js";
import { adapters } from "../../adapters/src/registry.js";

const enc = (s: string) => s;
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

function seed(): string {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  mkdirSync(join(home, ".agents", "skills", "foreign"), { recursive: true });
  writeFileSync(join(home, ".agents", "skills", "foreign", "SKILL.md"), enc("# foreign"));
  return home;
}

describe("buildMatrix", () => {
  // D-59: one directory the hub cannot read must not remove the whole view. The row carries the
  // failure — a foreign directory over the ceiling is "unreadable", not a crash for every other row.
  it("carries an unreadable row instead of throwing out of the matrix", () => {
    const home = seed();
    const big = join(home, ".agents", "skills", "big");
    mkdirSync(big, { recursive: true });
    writeFileSync(join(big, "SKILL.md"), "# big");
    writeFileSync(join(big, "blob.bin"), "");
    truncateSync(join(big, "blob.bin"), 65 * 1024 * 1024); // sparse: the ceiling reads statSync only
    const rows = buildMatrix(adapters, { home, locks: { user: null, project: null } });
    const row = rows.find((r) => r.name === "big")!;
    expect(row.state).toBe("unreadable");
    expect(row.origin).toBe("foreign");
    expect(String(row.reason)).toMatch(/larger than/);
    expect(rows.find((r) => r.name === "foreign")!.state).toBe("copy");
  });

  it("marks skills the hub did not install as foreign", () => {
    const rows = buildMatrix(adapters, { home: seed(), locks: { user: null, project: null } });
    const row = rows.find((r) => r.name === "foreign")!;
    expect(row.origin).toBe("foreign");
    expect(row.harness).toBe("codex");
  });
  it("marks a hub entry as copy when the digest matches, drift when it does not", () => {
    const home = seed();
    const dir = join(home, ".agents", "skills", "foreign");
    const digest = treeDigest(readTree(dir));
    const lock = { entries: [{ name: "foreign", digest, targets: ["codex"] }] };
    expect(buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "foreign")!.state).toBe("copy");
    writeFileSync(join(dir, "SKILL.md"), "# changed");
    expect(buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "foreign")!.state).toBe("drift");
  });
  // [fix-wave FIX3] proven is true only when ownership is hub AND digest matches the store
  // record - the same computation diagnose uses; a drifted bytes row is never proven.
  it("marks proven only where the disk digest matches the lock digest", () => {
    const home = seed();
    const dir = join(home, ".agents", "skills", "foreign");
    const digest = treeDigest(readTree(dir));
    const lock = { entries: [{ name: "foreign", digest, targets: ["codex"] }] };
    const row = buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "foreign")!;
    expect(row.proven).toBe(true);
    writeFileSync(join(dir, "SKILL.md"), "# changed");
    const drifted = buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "foreign")!;
    expect(drifted.state).toBe("drift");
    expect(drifted.proven).toBeUndefined();
  });

  it("detects a symlinked target", () => {
    const home = seed();
    mkdirSync(join(home, ".claude", "skills"), { recursive: true });
    symlinkSync(join(home, ".agents", "skills", "foreign"), join(home, ".claude", "skills", "linked"));
    const rows = buildMatrix(adapters, { home, locks: { user: null, project: null } });
    expect(rows.find((r) => r.name === "linked")!.state).toBe("symlink");
  });
  it("reads a symlink at a hub destination as drift, never as ok", () => {
    const home = seed();
    const dir = join(home, ".agents", "skills", "foreign");
    const digest = treeDigest(readTree(dir));
    const lock = { entries: [{ name: "foreign", digest, targets: ["codex"] }] };
    rmSync(dir, { recursive: true, force: true });
    symlinkSync(join(home, ".agents", "skills"), dir);
    expect(buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "foreign")!.state).toBe("drift");
  });
  it("reports a lock entry with no bytes on disk as missing", () => {
    const home = seed();
    const lock = { entries: [{ name: "ghost", digest: "a".repeat(64), targets: ["codex"] }] };
    expect(buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "ghost")!.state).toBe("missing");
  });

  // A base is a shared directory, not a hub-owned one: `~/.agents/skills` holds a sources note beside
  // the skills, and reading that file as a tree crashed every verb that builds the matrix.
  it("ignores a plain file sitting in a store base", () => {
    const home = seed();
    writeFileSync(join(home, ".agents", "skills", "SOURCES-vendored-skills.md"), "# sources");
    const rows = buildMatrix(adapters, { home, locks: { user: null, project: null } });
    expect(rows.find((r) => r.name === "SOURCES-vendored-skills.md")).toBeUndefined();
    expect(rows.find((r) => r.name === "foreign")!.origin).toBe("foreign");
  });

  // P1-T12: the carry is what was unpinned, not the code — a reviewer measured both branches working
  // and then showed that dropping the field from either push site left the whole suite green. Both
  // branches are asserted with the value each harness declares, never with a truthiness check, so a
  // row that lost its conformance fails on the string rather than on `undefined`.
  it("carries the harness's conformance onto a row it finds on disk", () => {
    const home = seed();
    mkdirSync(join(home, ".dsh", "skills", "demo"), { recursive: true });
    writeFileSync(join(home, ".dsh", "skills", "demo", "SKILL.md"), enc("# demo"));
    const rows = buildMatrix(adapters, { home, locks: { user: null, project: null } });
    // `dsh` is the one row that is structurally compatible; `codex` reads `.agents/skills`, which the
    // seed already populated, so both values are asserted off rows that exist for different reasons.
    expect(rows.find((r) => r.name === "demo" && r.harness === "dsh")!.conformance).toBe("structurally-compatible");
    expect(rows.find((r) => r.name === "foreign" && r.harness === "codex")!.conformance).toBe("declared");
  });

  it("carries it onto a row whose bytes are absent", () => {
    const home = seed();
    const lock = {
      entries: [
        { name: "absent-dsh", digest: "a".repeat(64), targets: ["dsh"] },
        { name: "absent-cursor", digest: "b".repeat(64), targets: ["cursor"] },
      ],
    };
    const rows = buildMatrix(adapters, { home, locks: { user: lock, project: null } });
    const dsh = rows.find((r) => r.name === "absent-dsh")!;
    expect(dsh.state).toBe("missing");
    expect(dsh.conformance).toBe("structurally-compatible");
    expect(rows.find((r) => r.name === "absent-cursor")!.conformance).toBe("declared");
  });

  it("labels a foreign same-name directory foreign even when the lock names that name", () => {
    const home = seed();
    const lock = { entries: [{ name: "foreign", digest: "a".repeat(64), targets: ["claude-code"] }] };
    const rows = buildMatrix(adapters, { home, locks: { user: lock, project: null }, states: { user: null, project: null } });
    expect(rows.find((r) => r.name === "foreign" && r.harness === "codex")!.origin).toBe("foreign");
  });
});

const mcpSeed = (): string => seed();

describe("buildMatrix over config targets", () => {
  it("reads a foreign config entry as a foreign row with the file as its path", () => {
    const home = mcpSeed();
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { mine: { command: "node" } } }));
    const row = buildMatrix(adapters, { home, locks: { user: null, project: null } }).find((r) => r.name === "mine" && r.harness === "cursor")!;
    expect(row.origin).toBe("foreign");
    expect(row.path).toBe(join(home, ".cursor", "mcp.json"));
    expect(row.state).toBe("copy");
  });
  it("reports a hub entry as copy, drift and missing from the store", () => {
    const home = mcpSeed();
    const files = [{ path: "manifest.json", mode: "file" as const, content: new TextEncoder().encode(JSON.stringify({
      kind: "mcp_server", name: "files", source: { kind: "local", ref: "/tmp/x" }, digest: "a".repeat(64),
      targets: ["cursor"], provenance: { source: "/tmp/x" }, server: { command: "node", args: ["server.js"] },
    })) }];
    const digest = treeDigest(files);
    const store = new Store(join(home, ".installagents", "store"));
    store.putTree(files);
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { files: { type: "stdio", command: "node", args: ["server.js"] } } }));
    const lock = { entries: [{ name: "files", kind: "mcp_server" as const, digest, targets: ["cursor"] }] };
    const at = () => buildMatrix(adapters, { home, locks: { user: lock, project: null } }).find((r) => r.name === "files" && r.harness === "cursor")!;
    expect(at().origin).toBe("hub");
    expect(at().state).toBe("copy");
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { files: { type: "stdio", command: "node", args: ["other.js"] } } }));
    expect(at().state).toBe("drift");
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: {} }));
    expect(at().state).toBe("missing");
  });
});

// Audit finding 20. This is a lock, not a behavioural red: it pins the wording the definition
// carries, so the marker's meaning cannot drift away from the type again. It fails before that
// wording lands, and that failure proves the phrase was absent, nothing about behaviour.
describe("the conformance definition", () => {
  it("counts the DSH row as declared once the definition names the standard", () => {
    const source = readFileSync(join(root, "packages/core/src/adapter.ts"), "utf8");
    expect(source).toMatch(/declared .*names the Agent Skills standard/);
  });
});
