import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { installServer, remove, repair, updateArtifact, type Decision } from "../src/usecases.js";
import { readTrustedState } from "../src/state.js";
import { Store } from "../src/store.js";
import { renderConfigRemoval, renderConfigWrite } from "../src/config.js";

// One destination whose next rename fails, so a rollback can be driven after an earlier cutover.
const failing = vi.hoisted(() => ({ target: "" }));
// Runs once, just after the next backup slot is closed: after the config was read, before it is deleted.
const afterBackup = vi.hoisted(() => ({ run: null as (() => void) | null, fd: -1 }));
// Runs once, just before the injected rename failure.
const beforeFailure = vi.hoisted(() => ({ run: null as (() => void) | null }));
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return {
    ...fs,
    openSync: (...args: Parameters<typeof fs.openSync>) => {
      const fd = fs.openSync(...args);
      if (afterBackup.run && /\.installagents-tx-.*-b\d+$/.test(String(args[0]))) afterBackup.fd = fd;
      return fd;
    },
    closeSync: (fd: number) => {
      fs.closeSync(fd);
      if (fd !== afterBackup.fd) return;
      const run = afterBackup.run!;
      afterBackup.run = null;
      afterBackup.fd = -1;
      run();
    },
    renameSync: (from: string, to: string) => {
      if (to === failing.target) { failing.target = ""; beforeFailure.run?.(); beforeFailure.run = null; throw Object.assign(new Error("injected"), { code: "EIO" }); }
      return fs.renameSync(from, to);
    },
  };
});

const FILES: Record<string, string> = { "claude-code": ".claude.json", cursor: ".cursor/mcp.json", opencode: ".config/opencode/opencode.json", codex: ".codex/config.toml" };

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "cfg-bytes-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  const surface = { home, projectRoot: join(root, "project") };
  const file = (id: string) => join(home, FILES[id]!);
  const put = (id: string, body: string | null) => {
    if (body === null) return;
    mkdirSync(dirname(file(id)), { recursive: true });
    writeFileSync(file(id), body);
  };
  const get = (id: string) => (existsSync(file(id)) ? readFileSync(file(id), "utf8") : null);
  const source = (name: string, args = ["s.js"]) => {
    const dir = join(root, `src-${name}`);
    const server = { command: "node", args, env: { K: "v" } };
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name, digest: "a".repeat(64), source: { kind: "local", ref: dir }, server }));
    return { dir, server };
  };
  const install = async (name: string, targets: string[]) => {
    const { dir, server } = source(name);
    const answer = await installServer(adapters, surface, "user", { name, dir, server, targets, approved: true, force: false });
    expect(answer.lines.join("\n")).toContain("installed");
  };
  const uninstall = (name: string) => remove(adapters, surface, "user", { name, approved: true, force: false });
  return { surface, file, put, get, source, install, uninstall };
};

const JSON_FIXTURES: Record<string, string | null> = {
  "no file": null,
  "empty file": "",
  "blank file": "\n",
  "empty root": "{}\n",
  "empty root, no newline": "{}",
  "tabs": '{\n\t"theme": "dark",\n\t"mcpServers": {\n\t\t"other": { "command": "x" }\n\t}\n}\n',
  "4 spaces": '{\n    "mcpServers": {\n        "other": {\n            "command": "x"\n        }\n    },\n    "n": 1\n}\n',
  "CRLF": '{\r\n  "mcpServers": {\r\n    "other": { "command": "x" }\r\n  }\r\n}\r\n',
  "no final newline": '{\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}',
  "inline": '{"mcpServers":{"other":{"command":"x"}},"list":[1,2]}',
  "inline, spaced": '{ "mcpServers": { "other": { "command": "x" } } }\n',
  "trailing comment": '{\n  "mcpServers": {\n    "other": { "command": "x" } // mine\n  }\n}\n',
  "trailing comma and comment": '{\n  "mcpServers": {\n    "other": { "command": "x" }, /* mine */\n  },\n}\n',
  "inline, trailing comma": '{"mcpServers":{"other":{"command":"x"},}}',
  "closing brace on the entry line": '{\n  "mcpServers": {\n    "other": { "command": "x" }}}\n',
  "container absent": '{\n  "numStartups": 4\n}\n',
  "container absent, inline": '{"numStartups":4}',
  "two properties on the last line": '{\n  "a": 1, "b": 2\n}\n',
  "container empty": '{\n  "mcpServers": {},\n  "n": 1\n}\n',
  "container empty, two lines": '{\n  "mcpServers": {\n  }\n}\n',
  "container empty, spaced": '{ "mcpServers": { } }',
  "container holds a comment": '{\n  "mcpServers": {\n    // none yet\n  }\n}\n',
  "container holds a block comment": '{\n  "mcpServers": { /* none */ }\n}\n',
};

const TOML_FIXTURES: Record<string, string | null> = {
  "no file": null,
  "empty file": "",
  "blank file": "\n",
  "settings": '# mine\nmodel = "o3"\n\n[other]\nk = 1 # t\n',
  "no final newline": 'model = "o3"',
  "CRLF": 'model = "o3"\r\n\r\n[other]\r\nk = 1\r\n',
  "CRLF, no final newline": '[other]\r\nk = 1',
  "mixed endings": 'a = 1\r\nb = 2\n',
  "ends in a blank line": '[other]\nk = 1\n\n',
  "container present and empty": '[mcp_servers]\n',
  "another server": '[mcp_servers.other]\ncommand = "x"\n\n# about tail\n[tail]\nk = 1\n',
};

describe("install then remove returns the config byte for byte", () => {
  for (const id of ["claude-code", "opencode"]) {
    for (const [label, body] of Object.entries(JSON_FIXTURES)) {
      it(`${id}: ${label}`, async () => {
        const w = world();
        w.put(id, body);
        await w.install("files", [id]);
        expect(w.get(id)).not.toBe(body);
        expect((await w.uninstall("files")).code).toBe(EXIT.clean);
        expect(w.get(id)).toBe(body);
      });
    }
  }
  for (const [label, body] of Object.entries(TOML_FIXTURES)) {
    it(`codex: ${label}`, async () => {
      const w = world();
      w.put("codex", body);
      await w.install("files", ["codex"]);
      expect(w.get("codex")).not.toBe(body);
      expect((await w.uninstall("files")).code).toBe(EXIT.clean);
      expect(w.get("codex")).toBe(body);
    });
  }
  for (const id of ["claude-code", "codex"]) {
    for (const order of [["a", "b"], ["b", "a"]]) {
      it(`${id}: two servers removed ${order.join(" then ")}`, async () => {
        const w = world();
        await w.install("a", [id]);
        await w.install("b", [id]);
        for (const name of order) expect((await w.uninstall(name)).code).toBe(EXIT.clean);
        expect(w.get(id)).toBeNull();
      });
    }
  }
});

describe("install changes only its own entry", () => {
  it("adds one property with the file's indent, past the trailing comment", async () => {
    const w = world();
    w.put("opencode", '{\n\t"mcp": {\n\t\t"other": { "type": "local" } // mine\n\t}\n}\n');
    await w.install("files", ["opencode"]);
    expect(w.get("opencode")).toBe('{\n\t"mcp": {\n\t\t"other": { "type": "local" }, // mine\n\t\t"files": {\n\t\t\t"type": "local",\n\t\t\t"command": [\n\t\t\t\t"node",\n\t\t\t\t"s.js"\n\t\t\t],\n\t\t\t"environment": {\n\t\t\t\t"K": "v"\n\t\t\t}\n\t\t}\n\t}\n}\n');
  });
});

describe("remove after the person edited the file", () => {
  it("keeps their new key, their new sibling and its comment", async () => {
    const w = world();
    w.put("claude-code", '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": { "command": "x" }\n  }\n}\n');
    await w.install("files", ["claude-code"]);
    const edited = w.get("claude-code")!
      .replace('"dark"', '"light"')
      .replace(/\n {2}\}\n\}\n$/, ',\n    // added later\n    "later": { "command": "y" }\n  }\n}\n');
    w.put("claude-code", edited);
    expect((await w.uninstall("files")).code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toBe('{\n  "theme": "light",\n  "mcpServers": {\n    "other": { "command": "x" },\n    // added later\n    "later": { "command": "y" }\n  }\n}\n');
  });
  it("keeps a file the hub created once the person adds a key to it", async () => {
    const w = world();
    await w.install("files", ["claude-code"]);
    w.put("claude-code", w.get("claude-code")!.replace('{\n  "mcpServers"', '{\n  "theme": "dark",\n  "mcpServers"'));
    expect((await w.uninstall("files")).code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toBe('{\n  "theme": "dark"\n}\n');
  });
  it("keeps comments written around the hub's entry and does not comment out a brace", async () => {
    const w = world();
    await w.install("files", ["claude-code"]);
    const entry = JSON.stringify(JSON.parse(w.get("claude-code")!).mcpServers.files);
    w.put("claude-code", `{\n  "mcpServers": { // a\n    "files": ${entry} /* b */, }\n}\n`);
    expect((await w.uninstall("files")).code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toBe('{\n  "mcpServers": { // a\n     /* b */}\n}\n');
  });
  it("keeps a comment above the table that follows the hub's TOML table", async () => {
    const w = world();
    w.put("codex", "model = 1\n");
    await w.install("files", ["codex"]);
    w.put("codex", `${w.get("codex")!}\n# mine\n[other]\nk = 1\n`);
    expect((await w.uninstall("files")).code).toBe(EXIT.clean);
    expect(w.get("codex")).toBe("model = 1\n\n# mine\n[other]\nk = 1\n");
  });
});

describe("a config that cannot be edited", () => {
  for (const [label, body] of Object.entries({ "byte order mark": "\uFEFF{}\n", "only a byte order mark": "\uFEFF", "not an object": "[]\n", "container is not an object": '{ "mcpServers": [] }\n' })) {
    it(`is refused and left alone: ${label}`, async () => {
      const w = world();
      w.put("claude-code", body);
      const { dir, server } = w.source("files");
      const answer = await installServer(adapters, w.surface, "user", { name: "files", dir, server, targets: ["claude-code"], approved: true, force: false });
      expect(answer.lines.join("\n")).toContain("cannot read the config at");
      expect(w.get("claude-code")).toBe(body);
    });
  }
});

describe("update rewrites only the entry that changed", () => {
  it("replaces one of two entries and leaves a hand-formatted neighbour alone", async () => {
    const w = world();
    w.put("claude-code", '{\n\t"mcpServers": {\n\t\t"other": {"command":"x"}\n\t}\n}\n');
    await w.install("files", ["claude-code"]);
    const before = w.get("claude-code")!;
    w.source("files", ["new.js"]);
    const answer = await updateArtifact(adapters, w.surface, "user", { name: "files", approved: true });
    expect(answer.code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toBe(before.replace('"s.js"', '"new.js"'));
  });
  it("leaves an unchanged entry's bytes alone when a harness is added", async () => {
    const w = world();
    await w.install("files", ["claude-code"]);
    const compact = `${JSON.stringify(JSON.parse(w.get("claude-code")!))}\n`;
    w.put("claude-code", compact);
    const answer = await updateArtifact(adapters, w.surface, "user", { name: "files", targets: ["cursor"], approved: true });
    expect(answer.code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toBe(compact);
  });
});

describe("a failed remove", () => {
  it("puts back a config file it had already deleted", async () => {
    const w = world();
    w.put("cursor", '{ "mcpServers": {} }\n');
    await w.install("files", ["claude-code", "cursor"]);
    const created = w.get("claude-code")!;
    failing.target = w.file("cursor");
    await expect(w.uninstall("files")).rejects.toThrow("injected");
    expect(w.get("claude-code")).toBe(created);
    expect((await w.uninstall("files")).code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toBeNull();
    expect(w.get("cursor")).toBe('{ "mcpServers": {} }\n');
  });
});

describe("config origins in state.json", () => {
  it("refuses anything but whitespace, since the text is written into a harness config", () => {
    const w = world();
    mkdirSync(join(w.surface.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.surface.home, ".installagents", "state.json"), JSON.stringify({ version: 1, records: [], configOrigins: { [w.file("cursor")]: { inner: '"x":1' } } }));
    expect(() => readTrustedState(w.surface, "user")).toThrow(/configOrigins/);
  });
});

describe("an approval binds this entry, not the whole file (D-39)", () => {
  const BASE = '{\n  "numStartups": 1,\n  "mcpServers": {}\n}\n';
  const bump = (body: string) => body.replace('"numStartups": 1', '"numStartups": 2');
  const STALE = "the plan changed since it was previewed";
  type Run = (w: ReturnType<typeof world>, extra: { planOnly?: boolean; expectedPlanDigest?: string }) => Promise<Decision>;
  /** Preview, let someone else edit the file while the dialog is open, then run the approved plan. */
  const approveAfter = async (w: ReturnType<typeof world>, run: Run, edit: (body: string) => string) => {
    const preview = await run(w, { planOnly: true });
    expect(preview.code, preview.lines.join("\n")).toBe(EXIT.clean);
    w.put("claude-code", edit(w.get("claude-code")!));
    const edited = w.get("claude-code")!;
    const answer = await run(w, { expectedPlanDigest: preview.plan!.planDigest });
    return { answer, edited };
  };
  const verbs: Record<string, { setup: (w: ReturnType<typeof world>) => Promise<void>; run: Run; own: (body: string) => string }> = {
    install: {
      setup: async (w) => { w.put("claude-code", BASE); },
      run: (w, extra) => { const { dir, server } = w.source("files"); return installServer(adapters, w.surface, "user", { name: "files", dir, server, targets: ["claude-code"], approved: true, force: false, ...extra }); },
      own: (body) => body.replace('"mcpServers": {}', '"mcpServers": { "files": { "command": "theirs" } }'),
    },
    remove: {
      setup: async (w) => { w.put("claude-code", BASE); await w.install("files", ["claude-code"]); },
      run: (w, extra) => remove(adapters, w.surface, "user", { name: "files", approved: true, force: false, ...extra }),
      own: (body) => body.replace('"s.js"', '"theirs.js"'),
    },
    update: {
      setup: async (w) => { w.put("claude-code", BASE); await w.install("files", ["claude-code"]); w.source("files", ["new.js"]); },
      run: (w, extra) => updateArtifact(adapters, w.surface, "user", { name: "files", approved: true, force: true, ...extra }),
      own: (body) => body.replace('"s.js"', '"theirs.js"'),
    },
    repair: {
      setup: async (w) => { w.put("claude-code", BASE); await w.install("files", ["claude-code"]); w.put("claude-code", w.get("claude-code")!.replace('"s.js"', '"drifted.js"')); },
      run: (w, extra) => repair(adapters, w.surface, "user", { name: "files", approved: true, force: true, ...extra }),
      own: (body) => body.replace('"drifted.js"', '"theirs.js"'),
    },
  };

  for (const [verb, { setup, run, own }] of Object.entries(verbs)) {
    it(`${verb}: an unrelated key that changed is kept and the write goes ahead`, async () => {
      const w = world();
      await setup(w);
      const { answer } = await approveAfter(w, run, bump);
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
      expect(w.get("claude-code")).toContain('"numStartups": 2');
    });
    it(`${verb}: this entry that changed is refused and nothing is written`, async () => {
      const w = world();
      await setup(w);
      const { answer, edited } = await approveAfter(w, run, own);
      expect(answer.code).not.toBe(EXIT.clean);
      if (verb !== "install") expect(answer.lines.join("\n")).toContain(verb === "remove" ? "differs from the recorded entry" : STALE);
      expect(w.get("claude-code")).toBe(edited);
    });
  }

  it("install: a config another program created while the dialog was open is merged into", async () => {
    const w = world();
    const { run } = verbs.install!;
    const preview = await run(w, { planOnly: true });
    w.put("claude-code", BASE);
    const answer = await run(w, { expectedPlanDigest: preview.plan!.planDigest });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(w.get("claude-code")).toContain('"numStartups": 1');
  });

  it("a rollback restores the fresh read, so the edit made during approval survives", async () => {
    const w = world();
    w.put("claude-code", BASE);
    w.put("cursor", BASE);
    const { dir, server } = w.source("files");
    const request = { name: "files", dir, server, targets: ["claude-code", "cursor"], approved: true, force: false };
    const preview = await installServer(adapters, w.surface, "user", { ...request, planOnly: true });
    w.put("claude-code", bump(BASE));
    failing.target = w.file("cursor");
    await expect(installServer(adapters, w.surface, "user", { ...request, expectedPlanDigest: preview.plan!.planDigest })).rejects.toThrow("injected");
    expect(w.get("claude-code")).toBe(bump(BASE));
    expect(w.get("cursor")).toBe(BASE);
    expect(readTrustedState(w.surface, "user").state.pending).toBeUndefined();
  });

  it("an edit between the fresh read and the write refuses, keeps the edit and leaves nothing pending", async () => {
    const w = world();
    w.put("claude-code", BASE);
    const put = Store.prototype.putTree;
    const spy = vi.spyOn(Store.prototype, "putTree").mockImplementation(function (this: Store, files) {
      w.put("claude-code", bump(BASE));
      return put.call(this, files);
    });
    const { dir, server } = w.source("files");
    const answer = await installServer(adapters, w.surface, "user", { name: "files", dir, server, targets: ["claude-code"], approved: true, force: false });
    spy.mockRestore();
    expect(answer.lines.join("\n")).toContain("destination changed during transaction");
    expect(w.get("claude-code")).toBe(bump(BASE));
    expect(readTrustedState(w.surface, "user").state.pending).toBeUndefined();
    await w.install("files", ["claude-code"]);
  });

  it("a config that appears during install is kept and nothing stays pending (D-238)", async () => {
    const w = world();
    const put = Store.prototype.putTree;
    const spy = vi.spyOn(Store.prototype, "putTree").mockImplementation(function (this: Store, files) {
      w.put("claude-code", '{"mine":true,"profiles":[]}\n');
      return put.call(this, files);
    });
    const { dir, server } = w.source("files");
    const answer = await installServer(adapters, w.surface, "user", { name: "files", dir, server, targets: ["claude-code"], approved: true, force: false });
    spy.mockRestore();
    expect(answer.code).not.toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("cannot roll back");
    expect(w.get("claude-code")).toBe('{"mine":true,"profiles":[]}\n');
    expect(readTrustedState(w.surface, "user").state.pending).toBeUndefined();
    await w.install("files", ["claude-code"]);
  });

  it("a config the transaction wrote, edited before a later failure, stays a conflict (D-238)", async () => {
    const w = world();
    const { dir, server } = w.source("files");
    let mine = "";
    beforeFailure.run = () => { mine = w.get("claude-code")!.replace("{", '{\n  "mine": true,'); w.put("claude-code", mine); };
    failing.target = w.file("cursor");
    const said = await installServer(adapters, w.surface, "user", { name: "files", dir, server, targets: ["claude-code", "cursor"], approved: true, force: false })
      .then((answer) => answer.lines.join("\n"), (error: Error) => error.message);
    expect(mine).toContain('"files"');
    expect(said).toContain("cannot roll back");
    expect(w.get("claude-code")).toBe(mine);
    expect(readTrustedState(w.surface, "user").state.pending).toBeDefined();
  });

  it("a config edited while remove is deleting it is kept and nothing stays pending (D-238)", async () => {
    const w = world();
    await w.install("files", ["claude-code"]);
    const mine = w.get("claude-code")!.replace("{", '{\n  "mine": true,');
    afterBackup.run = () => w.put("claude-code", mine);
    const answer = await w.uninstall("files");
    expect(afterBackup.run).toBeNull();
    expect(answer.code).not.toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("cannot roll back");
    expect(w.get("claude-code")).toBe(mine);
    expect(readTrustedState(w.surface, "user").state.pending).toBeUndefined();
    expect((await w.uninstall("files")).code).toBe(EXIT.clean);
    expect(w.get("claude-code")).toContain('"mine": true');
  });
});
it.each(["a\n#tok", "a\n[x]", "a\n[x]\n#b", "a\n\n# c"])("removes a TOML entry whose value spans lines: %j", (value) => {
  const file = join(mkdtempSync(join(tmpdir(), "ml-")), "config.toml");
  const before = 'model = "x"\n';
  writeFileSync(file, before);
  const site = { file, format: "toml" as const, key: "mcp_servers" };
  const entry = { command: "node", env: { K: value } };
  const written = renderConfigWrite(site, "srv", entry, { absent: true });
  writeFileSync(file, written.next);
  expect(renderConfigRemoval(site, "srv", { expected: entry }, written.origin).next).toBe(before);
});
