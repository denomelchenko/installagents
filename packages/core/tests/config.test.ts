import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, readConfigEntries, removeConfigEntry, sameJson, writeConfigEntry } from "../src/config.js";

const site = (format: "json" | "jsonc" | "toml", key = "mcpServers") => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const file = join(dir, format === "toml" ? "config.toml" : "mcp.json");
  return { dir, file, value: { file, format, key } as const };
};
const entry = { command: "node", args: ["server.js"] };

describe("json config", () => {
  it("writes a file that did not exist, with no backup", () => {
    const s = site("json");
    writeConfigEntry(s.value, "files", entry);
    expect(readConfigEntries(s.value)).toEqual({ files: entry });
    expect(existsSync(`${s.file}.hub-backup`)).toBe(false);
  });
  // Same reasoning as the lock case: a default write can never produce an execute bit.
  it("keeps the mode of the config file it rewrites", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({}));
    chmodSync(s.file, 0o700);
    writeConfigEntry(s.value, "files", entry);
    expect(statSync(s.file).mode & 0o777).toBe(0o700);
  });
  it("keeps every other key and comment", () => {
    const s = site("jsonc");
    writeFileSync(s.file, `{\n  // keep me\n  "other": { "command": "x" }\n}\n`);
    writeConfigEntry(s.value, "files", entry);
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("// keep me");
    expect(body).toContain('"other"');
    // The reader answers the entry map under the site key, not the whole document.
    expect(readConfigEntries(s.value)).toEqual({ files: entry });
  });
  it("replaces only its own key and keeps the previous bytes beside the file", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    writeConfigEntry(s.value, "files", entry);
    writeConfigEntry(s.value, "files", { command: "deno" });
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" }, files: { command: "deno" } });
    expect(existsSync(`${s.file}.hub-backup`)).toBe(true);
  });
  it("refuses a damaged file and leaves it byte-identical", () => {
    const s = site("json");
    writeFileSync(s.file, "{ not json");
    expect(() => writeConfigEntry(s.value, "files", entry)).toThrow(ConfigError);
    expect(readFileSync(s.file, "utf8")).toBe("{ not json");
  });
  it("refuses a root that is not an object", () => {
    const s = site("json");
    writeFileSync(s.file, "[1,2,3]");
    expect(() => readConfigEntries(s.value)).toThrow(/not an object/);
  });
  it("removes its own entry and leaves the others", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: { other: { command: "x" }, files: entry } }));
    expect(removeConfigEntry(s.value, "files").removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" } });
  });
  it("keeps the previous bytes when the write fails", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: {} }));
    const before = readFileSync(s.file, "utf8");
    chmodSync(s.dir, 0o500);
    expect(() => writeConfigEntry(s.value, "files", entry)).toThrow();
    chmodSync(s.dir, 0o700);
    expect(readFileSync(s.file, "utf8")).toBe(before);
  });
  it("compares semantic values", () => {
    expect(sameJson({ a: 1, b: [2] }, { b: [2], a: 1 })).toBe(true);
    expect(sameJson({ a: 1 }, { a: 2 })).toBe(false);
  });

  it("answers equal for two values that differ only by an undefined property", () => {
    expect(sameJson({ a: 1, b: undefined }, { a: 1 })).toBe(true);
  });
});

describe("toml config", () => {
  it("appends a server table and keeps an existing table and its comment", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `# my settings\n[other]\nkey = "value"\n`);
    writeConfigEntry(s.value, "files", entry);
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("# my settings");
    expect(body).toContain("[other]");
    expect(body).toContain("[mcp_servers.files]");
    expect(readConfigEntries(s.value)).toEqual({ files: entry });
  });
  it("replaces its own table without touching the rest", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\ncommand = "node"\nargs = ["old.js"]\n\n[tail]\nk = 1\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["new.js"] });
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("[tail]");
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "node", args: ["new.js"] } });
  });
  // A config written on Windows, or checked out with `core.autocrlf=true`, ends its lines in CRLF.
  // The splice must not turn the file into a mix of both.
  it("keeps a CRLF file's line endings when it replaces its own table", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\r\ncommand = "node"\r\n\r\n[tail]\r\nk = 1\r\n`);
    writeConfigEntry(s.value, "files", { command: "deno" });
    const body = readFileSync(s.file, "utf8");
    expect(body).not.toMatch(/(?<!\r)\n/);          // no bare LF anywhere
    expect(body).toContain("[tail]");
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "deno" } });   // only the site's table; `tail` is pinned by toContain above
  });
  it("refuses a file that does not parse", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, "[mcp_servers.files\n");
    expect(() => writeConfigEntry(s.value, "files", entry)).toThrow(ConfigError);
  });
  it("removes its own table", () => {
    const s = site("toml", "mcp_servers");
    writeConfigEntry(s.value, "files", entry);
    expect(removeConfigEntry(s.value, "files").removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({});
  });
  // D-89: a server that carries `env` is written as `[mcp_servers.files]` plus a nested
  // `[mcp_servers.files.env]` table. The reader took the nested header for the end of the block, so a
  // remove cut the table in half and refused to write, and a second write spliced a duplicate table
  // in — the file then failed to parse. A server without `env` was unaffected, which is why the
  // fixture above never caught it.
  it("removes a table that carries a nested sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeConfigEntry(s.value, "files", { command: "node", env: { API_KEY: "secret" } });
    expect(removeConfigEntry(s.value, "files").removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({});
  });
  it("replaces a table that carries a nested sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeConfigEntry(s.value, "files", { command: "node", env: { API_KEY: "old" } });
    writeConfigEntry(s.value, "files", { command: "deno", env: { API_KEY: "new" } });
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "deno", env: { API_KEY: "new" } } });
  });
  // The nested table belongs to its entry only while the header names that entry. A sibling that
  // happens to follow must survive, so the block cannot simply run to the end of the file.
  it("keeps the sibling table that follows a nested sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\ncommand = "node"\n\n  [mcp_servers.files.env]\n  K = "v"\n\n[mcp_servers.other]\ncommand = "x"\n`);
    expect(removeConfigEntry(s.value, "files").removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" } });
  });
});

describe("a config the hub did not create (D-91)", () => {
  it("refuses to write through a link, and leaves the file it points at alone", () => {
    const s = site("json");
    const target = join(s.dir, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    symlinkSync(target, s.file);
    expect(() => writeConfigEntry(s.value, "files", entry)).toThrow(/symlink/);
    expect(readConfigEntries({ ...s.value, file: target })).toEqual({ other: { command: "x" } });
  });

  it("refuses to remove through a link, and leaves the file it points at alone", () => {
    const s = site("toml", "mcp_servers");
    const target = join(s.dir, "elsewhere.toml");
    const text = '[mcp_servers.files]\ncommand = "node"\n';
    writeFileSync(target, text);
    symlinkSync(target, s.file);
    expect(() => removeConfigEntry(s.value, "files")).toThrow(/symlink/);
    expect(readFileSync(target, "utf8")).toBe(text);
  });

  it("refuses a config whose directory is a link", () => {
    const outer = mkdtempSync(join(tmpdir(), "cfg-"));
    mkdirSync(join(outer, "real"));
    symlinkSync(join(outer, "real"), join(outer, "link"));
    const value = { file: join(outer, "link", "mcp.json"), format: "json", key: "mcpServers" } as const;
    expect(() => writeConfigEntry(value, "files", entry)).toThrow(/symlink/);
    expect(existsSync(join(outer, "real", "mcp.json"))).toBe(false);
  });
});

describe("unreadable config (D-168)", () => {
  it("names an unreadable config file instead of returning empty", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, '[mcp_servers.files]\ncommand = "node"\n');
    chmodSync(s.file, 0o000);
    try {
      for (const read of [() => readConfigEntries(s.value), () => writeConfigEntry(s.value, "new", entry)]) {
        let caught: unknown;
        try { read(); } catch (error) { caught = error; }
        expect(caught).toBeInstanceOf(ConfigError);
        expect((caught as Error).message).toBe(`cannot read the config at ${s.file}: EACCES`);
        expect((caught as { code?: string }).code).toBeUndefined();
      }
    } finally {
      chmodSync(s.file, 0o600);
    }
  });

  it("names a config path that is a directory as EISDIR", () => {
    const s = site("toml", "mcp_servers");
    mkdirSync(s.file);
    expect(() => readConfigEntries(s.value)).toThrow(`cannot read the config at ${s.file}: EISDIR`);
  });

  it("reports an unreadable parent directory instead of treating the config as absent", () => {
    const s = site("toml", "mcp_servers");
    const parent = s.dir;
    const file = join(parent, "sub", "config.toml");
    mkdirSync(join(parent, "sub"));
    const value = { file, format: "toml", key: "mcp_servers" } as const;
    chmodSync(join(parent, "sub"), 0o000);
    try {
      expect(() => readConfigEntries(value)).toThrow(ConfigError);
      expect(() => readConfigEntries(value)).toThrow(`cannot read the config at ${file}: EACCES`);
    } finally {
      chmodSync(join(parent, "sub"), 0o700);
    }
  });
});
