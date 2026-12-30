import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, readConfigEntries, removeConfigEntry, renderConfigRemoval, renderConfigWrite, sameJson, writeConfigEntry } from "../src/config.js";

const site = (format: "json" | "jsonc" | "toml", key = "mcpServers") => {
  const dir = mkdtempSync(join(tmpdir(), "cfg-"));
  const file = join(dir, format === "toml" ? "config.toml" : "mcp.json");
  return { dir, file, value: { file, format, key } as const };
};
const entry = { command: "node", args: ["server.js"] };

describe("json config", () => {
  it("writes a file that did not exist, with no backup", () => {
    const s = site("json");
    writeConfigEntry(s.value, "files", entry, { absent: true });
    expect(readConfigEntries(s.value)).toEqual({ files: entry });
    expect(existsSync(`${s.file}.hub-backup`)).toBe(false);
  });
  // Same reasoning as the lock case: a default write can never produce an execute bit.
  it("keeps the exact mode of an existing config file it rewrites", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({}));
    chmodSync(s.file, 0o700);
    writeConfigEntry(s.value, "files", entry, { absent: true });
    expect(statSync(s.file).mode & 0o777).toBe(0o700);
    const other = { file: join(s.dir, "second.json"), format: "json", key: "mcpServers" } as const;
    writeFileSync(other.file, JSON.stringify({ mcpServers: { keep: { command: "x" } } }));
    chmodSync(other.file, 0o640);
    writeConfigEntry(other, "files", entry, { absent: true });
    expect(statSync(other.file).mode & 0o777).toBe(0o640);
  });
  it("creates a new config 0600 in 0700 parent directories", () => {
    const parent = mkdtempSync(join(tmpdir(), "cfg-parent-"));
    chmodSync(parent, 0o755);
    const file = join(parent, "nested", "deep", "mcp.json");
    writeConfigEntry({ file, format: "json", key: "mcpServers" }, "files", entry, { absent: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(join(parent, "nested")).mode & 0o777).toBe(0o700);
    expect(statSync(join(parent, "nested", "deep")).mode & 0o777).toBe(0o700);
    expect(statSync(parent).mode & 0o777).toBe(0o755);
  });
  it("keeps every other key and comment", () => {
    const s = site("jsonc");
    writeFileSync(s.file, `{\n  // keep me\n  "other": { "command": "x" }\n}\n`);
    writeConfigEntry(s.value, "files", entry, { absent: true });
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("// keep me");
    expect(body).toContain('"other"');
    // The reader answers the entry map under the site key, not the whole document.
    expect(readConfigEntries(s.value)).toEqual({ files: entry });
  });
  it("replaces only its own key and keeps the previous bytes beside the file", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    writeConfigEntry(s.value, "files", entry, { absent: true });
    writeConfigEntry(s.value, "files", { command: "deno" }, { expected: entry });
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" }, files: { command: "deno" } });
    expect(existsSync(`${s.file}.hub-backup`)).toBe(false);
  });
  it("refuses a damaged file and leaves it byte-identical", () => {
    const s = site("json");
    writeFileSync(s.file, "{ not json");
    expect(() => writeConfigEntry(s.value, "files", entry, { absent: true })).toThrow(ConfigError);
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
    expect(removeConfigEntry(s.value, "files", { expected: entry }).removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" } });
  });
  // D-332: a `//` line comment can contain `*/`; the old regex took that for a block comment and
  // joined the entry's line onto the comment, commenting out the brace so the removal was refused.
  it("removes an entry under a line comment that contains */ and keeps the comment", () => {
    const s = site("jsonc");
    writeFileSync(s.file, '{\n  "mcpServers": {\n    // glob **/*.ts\n    "files": { "command": "node", "args": ["server.js"] } }\n}\n');
    expect(removeConfigEntry(s.value, "files", { expected: entry }).removed).toBe(true);
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("// glob **/*.ts");
    expect(body).toBe('{\n  "mcpServers": {\n    // glob **/*.ts\n    }\n}\n');
    expect(readConfigEntries(s.value)).toEqual({});
  });
  it("treats a block comment with // inside it as a block comment when removing", () => {
    const s = site("jsonc");
    writeFileSync(s.file, '{\n  "mcpServers": {\n    /* http://x */\n    "files": { "command": "node", "args": ["server.js"] } }\n}\n');
    expect(removeConfigEntry(s.value, "files", { expected: entry }).removed).toBe(true);
    expect(readFileSync(s.file, "utf8")).toBe('{\n  "mcpServers": {\n    /* http://x */ }\n}\n');
    expect(readConfigEntries(s.value)).toEqual({});
  });
  it("removes an entry under a line comment with a trailing */ in a CRLF file", () => {
    const s = site("jsonc");
    writeFileSync(s.file, '{\r\n  "mcpServers": {\r\n    // keep http://x */\r\n    "files": { "command": "node", "args": ["server.js"] } }\r\n}\r\n');
    expect(removeConfigEntry(s.value, "files", { expected: entry }).removed).toBe(true);
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("// keep http://x */");
    expect(body).not.toMatch(/(?<!\r)\n/);
    expect(body).toBe('{\r\n  "mcpServers": {\r\n    // keep http://x */\r\n    }\r\n}\r\n');
    expect(readConfigEntries(s.value)).toEqual({});
  });
  it("keeps the previous bytes when the write fails", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: {} }));
    const before = readFileSync(s.file, "utf8");
    chmodSync(s.dir, 0o500);
    expect(() => writeConfigEntry(s.value, "files", entry, { absent: true })).toThrow();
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
    writeConfigEntry(s.value, "files", entry, { absent: true });
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("# my settings");
    expect(body).toContain("[other]");
    expect(body).toContain("[mcp_servers.files]");
    expect(readConfigEntries(s.value)).toEqual({ files: entry });
  });
  it("replaces its own table without touching the rest", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\ncommand = "node"\nargs = ["old.js"]\n\n[tail]\nk = 1\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["new.js"] }, { expected: { command: "node", args: ["old.js"] } });
    const body = readFileSync(s.file, "utf8");
    expect(body).toContain("[tail]");
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "node", args: ["new.js"] } });
  });
  // A config written on Windows, or checked out with `core.autocrlf=true`, ends its lines in CRLF.
  // The splice must not turn the file into a mix of both.
  it("keeps a CRLF file's line endings when it replaces its own table", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\r\ncommand = "node"\r\n\r\n[tail]\r\nk = 1\r\n`);
    writeConfigEntry(s.value, "files", { command: "deno" }, { expected: { command: "node" } });
    const body = readFileSync(s.file, "utf8");
    expect(body).not.toMatch(/(?<!\r)\n/);          // no bare LF anywhere
    expect(body).toContain("[tail]");
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "deno" } });   // only the site's table; `tail` is pinned by toContain above
  });
  it("refuses a file that does not parse", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, "[mcp_servers.files\n");
    expect(() => writeConfigEntry(s.value, "files", entry, { absent: true })).toThrow(ConfigError);
  });
  it("removes its own table", () => {
    const s = site("toml", "mcp_servers");
    writeConfigEntry(s.value, "files", entry, { absent: true });
    expect(removeConfigEntry(s.value, "files", { expected: entry }).removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({});
  });
  // D-89: a server that carries `env` is written as `[mcp_servers.files]` plus a nested
  // `[mcp_servers.files.env]` table. The reader took the nested header for the end of the block, so a
  // remove cut the table in half and refused to write, and a second write spliced a duplicate table
  // in — the file then failed to parse. A server without `env` was unaffected, which is why the
  // fixture above never caught it.
  it("removes a table that carries a nested sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeConfigEntry(s.value, "files", { command: "node", env: { API_KEY: "secret" } }, { absent: true });
    expect(removeConfigEntry(s.value, "files", { expected: { command: "node", env: { API_KEY: "secret" } } }).removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({});
  });
  it("replaces a table that carries a nested sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeConfigEntry(s.value, "files", { command: "node", env: { API_KEY: "old" } }, { absent: true });
    writeConfigEntry(s.value, "files", { command: "deno", env: { API_KEY: "new" } }, { expected: { command: "node", env: { API_KEY: "old" } } });
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "deno", env: { API_KEY: "new" } } });
  });
  // The nested table belongs to its entry only while the header names that entry. A sibling that
  // happens to follow must survive, so the block cannot simply run to the end of the file.
  it("keeps the sibling table that follows a nested sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\ncommand = "node"\n\n  [mcp_servers.files.env]\n  K = "v"\n\n[mcp_servers.other]\ncommand = "x"\n`);
    expect(removeConfigEntry(s.value, "files", { expected: { command: "node", env: { K: "v" } } }).removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" } });
  });
  // D-331: a person's full-line comment inside the hub's table is theirs; an update keeps it
  // directly after the table header instead of dropping it with the old lines.
  it("keeps a full-line comment inside its table across an update", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\n# keep this\ncommand = "node"\nargs = ["old.js"]\n\n[tail]\nk = 1\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["new.js"] }, { expected: { command: "node", args: ["old.js"] } });
    expect(readFileSync(s.file, "utf8")).toBe(`[mcp_servers.files]\n# keep this\ncommand = "node"\nargs = [ "new.js" ]\n\n[tail]\nk = 1\n`);
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "node", args: ["new.js"] } });
  });
  it("keeps a comment in place and once across a second update", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\ncommand = "node"\n# mine\nargs = ["one.js"]\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["two.js"] }, { expected: { command: "node", args: ["one.js"] } });
    expect(readFileSync(s.file, "utf8")).toBe(`[mcp_servers.files]\n# mine\ncommand = "node"\nargs = [ "two.js" ]\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["three.js"] }, { expected: { command: "node", args: ["two.js"] } });
    expect(readFileSync(s.file, "utf8")).toBe(`[mcp_servers.files]\n# mine\ncommand = "node"\nargs = [ "three.js" ]\n`);
  });
  it("keeps a comment and the line endings of a CRLF table", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\r\n# keep me\r\ncommand = "node"\r\nargs = ["old.js"]\r\n\r\n[tail]\r\nk = 1\r\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["new.js"] }, { expected: { command: "node", args: ["old.js"] } });
    const body = readFileSync(s.file, "utf8");
    expect(body).toBe(`[mcp_servers.files]\r\n# keep me\r\ncommand = "node"\r\nargs = [ "new.js" ]\r\n\r\n[tail]\r\nk = 1\r\n`);
    expect(body).not.toMatch(/(?<!\r)\n/);
  });
  it("keeps a comment under the env sub-table", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\ncommand = "node"\n\n[mcp_servers.files.env]\n# keep env note\nAPI_KEY = "old"\n`);
    writeConfigEntry(s.value, "files", { command: "deno", env: { API_KEY: "new" } }, { expected: { command: "node", env: { API_KEY: "old" } } });
    expect(readFileSync(s.file, "utf8")).toBe(`[mcp_servers.files]\n# keep env note\ncommand = "deno"\n\n  [mcp_servers.files.env]\n  API_KEY = "new"\n`);
    expect(readConfigEntries(s.value)).toEqual({ files: { command: "deno", env: { API_KEY: "new" } } });
  });
  // The `#` line inside the triple-quoted string is masked out of the shape lines, so only the
  // real comment is carried over; an unfixed tree loses the real comment too.
  it("does not turn a # inside a multiline string into a comment line", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, `[mcp_servers.files]\n# real comment\ncommand = "node"\nargs = ["""\n# not a comment\n"""]\n`);
    writeConfigEntry(s.value, "files", { command: "node", args: ["new.js"] }, { expected: { command: "node", args: ["# not a comment\n"] } });
    const body = readFileSync(s.file, "utf8");
    expect(body).toBe(`[mcp_servers.files]\n# real comment\ncommand = "node"\nargs = [ "new.js" ]\n`);
    expect(body).not.toContain("# not a comment");
  });
});

describe("a config the hub did not create (D-91)", () => {
  it("refuses to write through a link, and leaves the file it points at alone", () => {
    const s = site("json");
    const target = join(s.dir, "elsewhere.json");
    writeFileSync(target, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    symlinkSync(target, s.file);
    expect(() => writeConfigEntry(s.value, "files", entry, { absent: true })).toThrow(/symlink/);
    expect(readConfigEntries({ ...s.value, file: target })).toEqual({ other: { command: "x" } });
  });

  it("refuses to remove through a link, and leaves the file it points at alone", () => {
    const s = site("toml", "mcp_servers");
    const target = join(s.dir, "elsewhere.toml");
    const text = '[mcp_servers.files]\ncommand = "node"\n';
    writeFileSync(target, text);
    symlinkSync(target, s.file);
    expect(() => removeConfigEntry(s.value, "files", { expected: { command: "node" } })).toThrow(/symlink/);
    expect(readFileSync(target, "utf8")).toBe(text);
  });

  it("refuses a config whose directory is a link", () => {
    const outer = mkdtempSync(join(tmpdir(), "cfg-"));
    mkdirSync(join(outer, "real"));
    symlinkSync(join(outer, "real"), join(outer, "link"));
    const value = { file: join(outer, "link", "mcp.json"), format: "json", key: "mcpServers" } as const;
    expect(() => writeConfigEntry(value, "files", entry, { absent: true })).toThrow(/symlink/);
    expect(existsSync(join(outer, "real", "mcp.json"))).toBe(false);
  });
});

describe("unreadable config (D-168)", () => {
  it("names an unreadable config file instead of returning empty", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, '[mcp_servers.files]\ncommand = "node"\n');
    chmodSync(s.file, 0o000);
    try {
      for (const read of [() => readConfigEntries(s.value), () => writeConfigEntry(s.value, "new", entry, { absent: true })]) {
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

describe("Stage 1 config ownership and permissions (D5/D9)", () => {
  it("requires a runtime expectation of exactly one kind for writes and removals", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: {} }));
    const before = readFileSync(s.file, "utf8");
    for (const bad of [undefined, null, {}, { expected: entry, absent: true }, { absent: false }, { absent: "yes" }, { expected: entry, other: 1 }]) {
      expect(() => (writeConfigEntry as (...args: unknown[]) => unknown)(s.value, "files", entry, bad), JSON.stringify(bad)).toThrow(ConfigError);
      expect(() => (removeConfigEntry as (...args: unknown[]) => unknown)(s.value, "files", bad), JSON.stringify(bad)).toThrow(ConfigError);
    }
    expect(readFileSync(s.file, "utf8")).toBe(before);
  });
  it("refuses a drifted write or removal before touching the file, and allows the matching expectation", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: { files: entry, other: { command: "x" } } }));
    const before = readFileSync(s.file, "utf8");
    for (const expected of [{ command: "foreign" }, { command: "node", args: ["server.js"], extra: true }]) {
      expect(() => writeConfigEntry(s.value, "files", { command: "next" }, { expected })).toThrow(ConfigError);
      expect(() => removeConfigEntry(s.value, "files", { expected })).toThrow(ConfigError);
    }
    expect(() => writeConfigEntry(s.value, "files", { command: "next" }, { absent: true })).toThrow(ConfigError);
    expect(() => removeConfigEntry(s.value, "files", { absent: true })).toThrow(ConfigError);
    expect(readFileSync(s.file, "utf8")).toBe(before);
    expect(existsSync(`${s.file}.hub-backup`)).toBe(false);
    expect(removeConfigEntry(s.value, "files", { expected: entry }).removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" } });
  });
  it("writes a missing entry only under absent, and reports absence as not removed", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ mcpServers: { other: { command: "x" } } }));
    const before = readFileSync(s.file, "utf8");
    expect(() => removeConfigEntry(s.value, "files", { expected: entry })).toThrow(ConfigError);
    expect(readFileSync(s.file, "utf8")).toBe(before);
    expect(removeConfigEntry(s.value, "files", { absent: true })).toEqual({ removed: false, undo: expect.any(Function) });
    expect(() => writeConfigEntry(s.value, "files", { command: "next" }, { expected: entry })).toThrow(ConfigError);
    expect(writeConfigEntry(s.value, "files", { command: "next" }, { absent: true })).toBeTypeOf("function");
    expect(readConfigEntries(s.value).files).toEqual({ command: "next" });
  });
  it("treats Object.prototype names as ordinary own entries, never inherited entries", () => {
    for (const format of ["json", "jsonc"] as const) {
      const s = site(format);
      writeFileSync(s.file, format === "jsonc" ? `{ // comment\n  "other": { "key": 1 },\n}\n` : JSON.stringify({ other: { key: 1 } }));
      for (const [i, name] of ["constructor", "toString", "__proto__", "hasOwnProperty"].entries()) {
        const value = { command: "node", args: [String(i)] };
        writeConfigEntry(s.value, name, value, { absent: true });
        expect(Object.hasOwn(readConfigEntries(s.value), name)).toBe(true);
        expect(Object.getOwnPropertyDescriptor(readConfigEntries(s.value), name)?.value).toEqual(value);
      }
      expect(readConfigEntries(s.value).constructor).not.toBe(Object);
      expect(removeConfigEntry(s.value, "constructor", { expected: { command: "node", args: ["0"] } }).removed).toBe(true);
      expect(Object.hasOwn(readConfigEntries(s.value), "constructor")).toBe(false);
    }
    const polluted = ({} as Record<string, unknown>).command;
    expect(polluted).toBeUndefined();
  });
  it("keeps a TOML __proto__ table an own entry without touching prototypes", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, "[other]\nkey = 1\n");
    const value = { command: "node", args: ["0"] };
    writeConfigEntry(s.value, "__proto__", value, { absent: true });
    const entries = readConfigEntries(s.value);
    expect(Object.hasOwn(entries, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(entries, "__proto__")?.value).toEqual(value);
    expect(Object.getPrototypeOf(entries)).toBeNull();
    expect(({} as Record<string, unknown>).command).toBeUndefined();
    expect(Object.keys(entries)).toContain("__proto__");
    expect(removeConfigEntry(s.value, "__proto__", { expected: value }).removed).toBe(true);
    expect(Object.hasOwn(readConfigEntries(s.value), "__proto__")).toBe(false);
    expect(readConfigEntries(s.value)).toEqual({});
    expect(readFileSync(s.file, "utf8")).toContain("[other]\nkey = 1");
  });
  it("writes, reads and removes TOML tables named after Object.prototype members without collision or pollution", () => {
    const s = site("toml", "mcp_servers");
    writeFileSync(s.file, "[other]\nkey = 1\n");
    const names = ["constructor", "toString", "valueOf", "hasOwnProperty", "prototype", "__defineGetter__"];
    for (const [i, name] of names.entries()) {
      const value = { command: "node", args: [String(i)] };
      writeConfigEntry(s.value, name, value, { absent: true });
      const entries = readConfigEntries(s.value);
      expect(Object.hasOwn(entries, name), name).toBe(true);
      expect(Object.getOwnPropertyDescriptor(entries, name)?.value, name).toEqual(value);
      expect(readFileSync(s.file, "utf8"), name).toContain("[other]\nkey = 1");
    }
    expect(({} as Record<string, unknown>).args).toBeUndefined();
    expect(Object.getPrototypeOf(readConfigEntries(s.value))).toBeNull();
    for (const [i, name] of names.entries()) {
      expect(removeConfigEntry(s.value, name, { expected: { command: "node", args: [String(i)] } }).removed, name).toBe(true);
    }
    expect(readConfigEntries(s.value)).toEqual({});
    expect(readFileSync(s.file, "utf8")).toContain("[other]\nkey = 1");
  });
  it("quotes prototype-named values and nested keys so an existing TOML table survives a round trip", () => {
    const s = site("toml", "mcp_servers");
    const original = "[mcp_servers.constructor]\ncommand=\"keep\"\n[other.constructor]\nkey = 1\n";
    writeFileSync(s.file, original);
    const value = {
      command: "node",
      args: ["constructor", "toString"],
      env: Object.fromEntries([["constructor", "c"], ["prototype", "p"], ["toString", "t"]]),
    };
    const written = renderConfigWrite(s.value, "srv", value, { absent: true });
    writeFileSync(s.file, written.next);
    expect(readConfigEntries(s.value)).toEqual({ constructor: { command: "keep" }, srv: value });
    const entries = readConfigEntries(s.value);
    expect(Object.getPrototypeOf(entries)).toBeNull();
    expect(Object.getPrototypeOf((entries.srv as { env: Record<string, unknown> }).env)).toBeNull();
    expect(renderConfigRemoval(s.value, "srv", { expected: value }).next).toBe(original);
  });
  it("ignores inherited site keys and refuses to write through inherited or foreign prototype names", () => {
    const s = site("json");
    writeFileSync(s.file, JSON.stringify({ other: { key: 1 } }));
    const inherited = { file: join(s.dir, "proto.json"), format: "json", key: "__proto__" } as const;
    writeFileSync(inherited.file, JSON.stringify({ other: { key: 1 } }));
    expect(readConfigEntries(inherited)).toEqual({});
    expect(() => writeConfigEntry(inherited, "files", entry, { expected: entry })).toThrow(ConfigError);
    expect(writeConfigEntry(inherited, "files", entry, { absent: true })).toBeTypeOf("function");
    expect(Object.hasOwn(readConfigEntries(inherited), "files")).toBe(true);
  });
  it("keeps two servers in one config independent and preserves comments and unrelated keys", () => {
    const s = site("jsonc");
    writeFileSync(s.file, `{\n  // keep\n  "theme": "dark",\n  "mcpServers": { "alpha": { "command": "a" } }\n}\n`);
    const alpha = { command: "a" }, beta = { command: "b" };
    writeConfigEntry(s.value, "beta", beta, { absent: true });
    const moved = { command: "a2" };
    writeConfigEntry(s.value, "alpha", moved, { expected: alpha });
    expect(readConfigEntries(s.value)).toEqual({ alpha: moved, beta });
    expect(() => removeConfigEntry(s.value, "beta", { expected: alpha })).toThrow(ConfigError);
    expect(removeConfigEntry(s.value, "beta", { expected: beta }).removed).toBe(true);
    expect(readConfigEntries(s.value)).toEqual({ alpha: moved });
    expect(readFileSync(s.file, "utf8")).toContain("// keep");
    expect(readFileSync(s.file, "utf8")).toContain('"theme": "dark"');
  });
  it("undo restores the previous bytes and exact permission bits", () => {
    const s = site("json");
    const original = JSON.stringify({ mcpServers: { other: { command: "x" } } }, null, 2) + "\n";
    writeFileSync(s.file, original);
    chmodSync(s.file, 0o660);
    const undoWrite = writeConfigEntry(s.value, "files", entry, { absent: true });
    undoWrite();
    expect(readFileSync(s.file, "utf8")).toBe(original);
    expect(statSync(s.file).mode & 0o777).toBe(0o660);
    writeConfigEntry(s.value, "files", entry, { absent: true });
    const remove = removeConfigEntry(s.value, "files", { expected: entry });
    expect(remove.removed).toBe(true);
    remove.undo();
    expect(readConfigEntries(s.value)).toEqual({ other: { command: "x" }, files: entry });
    expect(statSync(s.file).mode & 0o777).toBe(0o660);
  });
});

describe("reading a config destination (D6/D9)", () => {
  it("refuses a symlink before reading and leaves its target alone", () => {
    const s = site("json");
    const target = join(s.dir, "target.json");
    const text = JSON.stringify({ mcpServers: { other: { command: "x" } } });
    writeFileSync(target, text);
    symlinkSync(target, s.file);
    let caught: unknown;
    try { readConfigEntries(s.value); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(ConfigError);
    expect((caught as Error).message).toMatch(/symlink/);
    expect(() => writeConfigEntry(s.value, "files", entry, { absent: true })).toThrow(/symlink/);
    expect(() => removeConfigEntry(s.value, "other", { expected: { command: "x" } })).toThrow(/symlink/);
    expect(readFileSync(target, "utf8")).toBe(text);
  });

  it("refuses a FIFO at the config path without opening it", async () => {
    const { execFileSync } = await import("node:child_process");
    const s = site("json");
    execFileSync("mkfifo", [s.file]);
    for (const read of [() => readConfigEntries(s.value), () => writeConfigEntry(s.value, "files", entry, { absent: true }), () => removeConfigEntry(s.value, "files", { expected: entry })]) {
      let caught: unknown;
      try { read(); } catch (error) { caught = error; }
      expect(caught).toBeInstanceOf(ConfigError);
      expect((caught as Error).message).toMatch(/not a regular file/);
    }
  });
});
