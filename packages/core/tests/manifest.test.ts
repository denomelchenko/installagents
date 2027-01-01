import { describe, expect, it } from "vitest";
import { loaderEnvRefusal, parseManifest, readArtifact, readMetadata, stable } from "../src/manifest.js";

const base = {
  kind: "skill", name: "demo", source: { kind: "local", ref: "/tmp/demo" },
  digest: "a".repeat(64), targets: ["codex"], provenance: { source: "/tmp/demo" },
};

describe("parseManifest", () => {
  it("rejects a manifest without a name", () => {
    expect(() => parseManifest(JSON.stringify({ kind: "skill" }))).toThrow(/name/);
  });
  it("needs no digest and ignores one that is there (D-43)", () => {
    const { digest: _digest, ...without } = base;
    expect(parseManifest(JSON.stringify(without)).name).toBe("demo");
    for (const digest of [base.digest, "nope", 1]) {
      expect(parseManifest(JSON.stringify({ ...base, digest }))).not.toHaveProperty("digest");
    }
  });
  it("rejects an unsupported plugin kind before any install path records it as a skill", () => {
    expect(() => parseManifest(JSON.stringify({ ...base, kind: "plugin" }))).toThrow(/plugin is not supported/);
  });
  it("parses a valid manifest", () => {
    expect(parseManifest(JSON.stringify(base)).name).toBe("demo");
  });
});

// D-147: readMetadata evidence names manifest.json; parse messages keep the manifest prefix.
  it("names manifest.json in failed metadata evidence (D-147)", () => {
    const tree = [{ path: "manifest.json", mode: "file" as const, content: new TextEncoder().encode("{}") }];
    const meta = readMetadata(tree);
    expect(meta.format).toBe("failed");
    expect(meta.evidence).toContain("manifest.json");
    expect(() => parseManifest(JSON.stringify({ kind: "skill", name: "x", digest: "a".repeat(64), source: { kind: "local", ref: "r" }, server: { command: "node" } }))).toThrow(/^manifest /);
    expect(() => parseManifest(JSON.stringify({ kind: "mcp_server", name: "x", digest: "a".repeat(64), source: { kind: "local", ref: "r" } }))).toThrow(/^manifest /);
  });

// D-150: parsed and absent metadata evidence name manifest.json.
  it("names manifest.json in parsed and absent metadata evidence (D-150)", () => {
    const parsed = readMetadata([{ path: "manifest.json", mode: "file" as const, content: new TextEncoder().encode(JSON.stringify(base)) }]);
    expect(parsed.format).toBe("parsed");
    expect(parsed.evidence).toContain("manifest.json");
    const absent = readMetadata([]);
    expect(absent.format).toBe("absent");
    expect(absent.evidence).toContain("manifest.json");
  });

describe("readMetadata", () => {
  it("reads name and description from a SKILL.md frontmatter block", () => {
    const tree = [{ path: "SKILL.md", mode: "file" as const, content: new TextEncoder().encode("---\nname: demo\ndescription: does a thing\n---\n# demo\n") }];
    const meta = readMetadata(tree);
    expect(meta.format).toBe("parsed");
    expect(meta.description).toBe("does a thing");
  });

  it("marks metadata failed when the frontmatter is malformed", () => {
    const tree = [{ path: "SKILL.md", mode: "file" as const, content: new TextEncoder().encode("---\nname demo private-token-hunter2\n---\n") }];
    const meta = readMetadata(tree);
    expect(meta.format).toBe("failed");
    expect(meta.evidence).toBe("SKILL.md frontmatter did not parse at line 1");
    expect(meta.evidence).not.toContain("private-token-hunter2");
  });

  // A SKILL.md published from Windows, or checked out with `core.autocrlf=true`, ends its lines in
  // CRLF. The frontmatter is the same document; only the line ending differs.
  it("reads a frontmatter block whose lines end in CRLF", () => {
    const body = "---\r\nname: demo\r\ndescription: does a thing\r\n---\r\n# demo\r\n";
    const meta = readMetadata([{ path: "SKILL.md", mode: "file" as const, content: new TextEncoder().encode(body) }]);
    expect(meta.format).toBe("parsed");
    expect(meta.name).toBe("demo");
    expect(meta.description).toBe("does a thing");
  });
});

const serverManifest = {
  kind: "mcp_server", name: "files", source: { kind: "local", ref: "/tmp/files" },
  digest: "a".repeat(64), targets: ["codex"], provenance: { source: "/tmp/files" },
  server: { command: "node", args: ["server.js"], env: { LOG: "debug" } },
};

describe("parseManifest with an MCP server", () => {
  it("reads the standard input launch", () => {
    expect(parseManifest(JSON.stringify(serverManifest)).server).toEqual({ command: "node", args: ["server.js"], env: { LOG: "debug" } });
  });
  it("refuses an mcp_server without a command", () => {
    expect(() => parseManifest(JSON.stringify({ ...serverManifest, server: { args: [] } }))).toThrow(/server\.command/);
  });
  it("refuses an mcp_server without a server block", () => {
    const { server: _drop, ...rest } = serverManifest;
    expect(() => parseManifest(JSON.stringify(rest))).toThrow(/server/);
  });
  it("refuses a server block on a skill", () => {
    expect(() => parseManifest(JSON.stringify({ ...base, server: { command: "node" } }))).toThrow(/mcp_server/);
  });
});

describe("readArtifact", () => {
  const tree = (body: string) => [{ path: "manifest.json", mode: "file" as const, content: new TextEncoder().encode(body) }];
  it("answers skill for an artifact with no manifest", () => {
    expect(readArtifact([{ path: "SKILL.md", mode: "file" as const, content: new TextEncoder().encode("# x") }]).kind).toBe("skill");
  });
  it("answers mcp_server with the server it carries", () => {
    expect(readArtifact(tree(JSON.stringify(serverManifest))).server?.command).toBe("node");
  });
  it("refuses a manifest that says mcp_server and cannot be parsed", () => {
    expect(() => readArtifact(tree('{"kind":"mcp_server","name":"x"}'))).toThrow(/source\.ref/);
  });

  it("drops an undefined property, so the canonical form is the one the config side compares too", () => {
    expect(stable({ a: 1, b: undefined })).toBe(stable({ a: 1 }));
  });
});

describe("loaderEnvRefusal (D-351)", () => {
  const CODE_LOADERS = ["RUBYOPT", "RUBYLIB", "PERL5OPT", "PERL5LIB", "NODE_PATH", "JAVA_TOOL_OPTIONS", "_JAVA_OPTIONS", "JDK_JAVA_OPTIONS", "DOTNET_STARTUP_HOOKS", "PYTHONSTARTUP", "PYTHONHOME", "GCONV_PATH", "ZDOTDIR", "npm_config_node_options", "NPM_CONFIG_NODE_OPTIONS", "npm_config_node-options", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES"];
  it.each(CODE_LOADERS)("refuses %s", (key) => {
    expect(loaderEnvRefusal({ command: "node", env: { [key]: "x" } })).toContain(`"${key}"`);
  });
  it("leaves an ordinary variable alone", () => {
    expect(loaderEnvRefusal({ command: "node", env: { API_KEY: "k", NODE_ENV: "production" } })).toBeNull();
  });
});
