import { describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { lockPath, readTrustedState, trustedConfigDestination, writeTrustedState } from "../src/state.js";
import { withWriterLock } from "../src/lock.js";
import { EXIT } from "../src/exit.js";
import { diagnose, installArtifact, installServer, list, readRoots, remove, repair, updateArtifact, verify } from "../src/usecases.js";
import { main, runCli } from "../../cli/src/index.js";

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "rd-"));
  const home = join(root, "home");
  const project = join(root, "project");
  const srv = join(root, "srv");
  const skill = join(root, "skill");
  for (const dir of [home, project, srv, skill]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(srv, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: srv }, digest: "a".repeat(64), server: { command: "node" } }));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { root, home, project, srv, skill };
};
type Surface = { home: string; projectRoot: string };
const server = (surface: Surface, dir: string, scope: "user" | "project" = "user") =>
  installServer(adapters, surface, scope, { name: "srv", dir, server: { command: "node" }, targets: ["claude-code"], approved: true, force: false });
const text = (answer: { lines: string[] }) => answer.lines.join("\n");

describe("D-347: a user-site server entry at home", () => {
  const verbs = [verify, diagnose] as const;
  const read = (surface: Surface) => verbs.map((verb) => verb(adapters, surface, readRoots(surface), "project"));

  it("is reported by verify --project and doctor --project when it is gone, and the printed command restores it", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    const claude = join(w.home, ".claude.json");
    writeFileSync(claude, "{}\n");
    // A hand-written entry of the same name in the other file must not hide the loss.
    writeFileSync(join(w.home, ".mcp.json"), `${JSON.stringify({ mcpServers: { srv: { command: "mine" } } })}\n`);
    for (const answer of read(surface)) {
      expect([EXIT.needsHuman, EXIT.drift], text(answer)).toContain(answer.code);
      expect(text(answer)).toContain(`srv at ${claude} - the config entry is missing`);
      expect(text(answer)).not.toContain("ok:");
      expect(text(answer)).not.toContain("nothing to repair");
    }
    rmSync(join(w.home, ".mcp.json"));
    const out: string[] = [];
    expect(await runCli(["install", w.srv, "--name", "srv", "--target", "claude-code", "--confirm"], { ...surface, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) }), out.join("\n")).toBe(EXIT.clean);
    for (const answer of read(surface)) expect(answer.code, text(answer)).toBe(EXIT.clean);
  });

  it.each(["opencode", "windsurf-devin"])("is reported for %s, whose two files share a name", async (id) => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await installServer(adapters, surface, "user", { name: "srv", dir: w.srv, server: { command: "node" }, targets: [id], approved: true, force: false })).code).toBe(EXIT.clean);
    const file = adapters.find((a) => a.id === id)!.config!("user", surface)!.file;
    writeFileSync(file, "{}\n");
    for (const answer of read(surface)) expect(text(answer)).toContain(`srv at ${file} - the config entry is missing`);
  });

  it("is reported when it was edited", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    const claude = join(w.home, ".claude.json");
    writeFileSync(claude, readFileSync(claude, "utf8").replace('"node"', '"other"'));
    for (const answer of read(surface)) {
      expect([EXIT.needsHuman, EXIT.drift], text(answer)).toContain(answer.code);
      expect(text(answer)).toContain(`srv at ${claude} - the config entry does not match the recorded claim`);
    }
  });
});

describe("D-357: a project harness path linked outside the project", () => {
  it("is named as refused and nothing behind it is listed", () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    const outside = join(w.root, "outside");
    mkdirSync(join(outside, "secret-dir"), { recursive: true });
    writeFileSync(join(outside, "mcp.json"), `${JSON.stringify({ mcpServers: { "secret-key": { command: "x" } } })}\n`);
    mkdirSync(join(w.project, ".claude"));
    symlinkSync(outside, join(w.project, ".claude", "skills"));
    symlinkSync(join(outside, "mcp.json"), join(w.project, ".mcp.json"));
    for (const verb of [list, verify, diagnose]) {
      const answer = verb(adapters, surface, readRoots(surface), "project");
      expect(text(answer)).not.toMatch(/secret-(dir|key)/);
    }
    const rows = list(adapters, surface, readRoots(surface), "project").data;
    expect(rows.filter((r) => r.harness === "claude-code").map((r) => r.state)).toEqual(["unreadable", "unreadable"]);
    expect(verify(adapters, surface, readRoots(surface), "project").code).not.toBe(EXIT.clean);
  });
});

describe("D-348: a symlinked config", () => {
  const linked = (file: string, dir: string) => {
    mkdirSync(dir, { recursive: true });
    renameSync(file, join(dir, "linked.json"));
    symlinkSync(join(dir, "linked.json"), file);
  };

  it("is read by list, verify and doctor at user scope, and writes still refuse it", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    linked(join(w.home, ".claude.json"), join(w.root, "dotfiles"));
    for (const verb of [list, verify, diagnose]) expect(verb(adapters, surface, readRoots(surface), "all").code).toBe(EXIT.clean);
    expect(text(list(adapters, surface, readRoots(surface), "all"))).toContain("srv");
    const config = join(w.home, ".claude.json");
    const before = readFileSync(config, "utf8");
    const write = await installServer(adapters, surface, "user", { name: "other", dir: w.srv, server: { command: "node" }, targets: ["claude-code"], approved: true, force: false }).then(text, (error: Error) => error.message);
    expect(write).toContain("is a symlink");
    expect(lstatSync(config).isSymbolicLink()).toBe(true);
    expect(readFileSync(config, "utf8")).toBe(before);
  });

  it("still shows a lost entry at home", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    const claude = join(w.home, ".claude.json");
    linked(claude, join(w.root, "dotfiles"));
    writeFileSync(claude, "{}\n");
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(text(answer)).toContain(`srv at ${claude} - the config entry is missing`);
  });

  it("is read inside a project", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await server(surface, w.srv, "project")).code).toBe(EXIT.clean);
    linked(join(w.project, ".mcp.json"), join(w.project, "config"));
    for (const verb of [list, verify, diagnose]) expect(verb(adapters, surface, readRoots(surface), "project").code).toBe(EXIT.clean);
  });
});

// Only a volume that folds Unicode normalisation has two spellings of one directory.
const folds = (() => {
  const dir = mkdtempSync(join(tmpdir(), "nf-"));
  mkdirSync(join(dir, "Caf\u00e9"));
  return existsSync(join(dir, "Cafe\u0301"));
})();

describe.runIf(folds)("D-380: two spellings of HOME", () => {
  it("are one home, so a project server install is refused before it writes", async () => {
    const w = world();
    const home = join(w.root, "Caf\u00e9");
    mkdirSync(home);
    const surface = { home: join(w.root, "Cafe\u0301"), projectRoot: home };
    const answer = await server(surface, w.srv, "project");
    expect(answer.code, text(answer)).toBe(EXIT.needsHuman);
    expect(existsSync(join(home, ".mcp.json"))).toBe(false);
  });
});

describe("D-356: a damaged user state", () => {
  it("is called the user state and does not send the person to the command they ran", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    const file = join(w.home, ".installagents", "state.json");
    writeFileSync(file, readFileSync(file, "utf8").replace(/("mac"\s*:\s*")[0-9a-f]+/, `$1${"0".repeat(64)}`));
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    expect(text(answer)).toContain(`the user state at ${file} is untrusted`);
    expect(text(answer)).not.toContain("project state");
    expect(text(answer)).not.toContain("inspect installagents doctor");
  });
});

describe("D-349: OpenCode's mcp.servers shape", () => {
  const nested = JSON.stringify({ mcp: { timeout: { tool: 5 }, servers: { srv: { type: "local", command: ["mine"] } } } }, null, 2);
  const file = (w: ReturnType<typeof world>) => join(w.home, ".config", "opencode", "opencode.json");
  const install = (surface: Surface, dir: string, name: string) =>
    installServer(adapters, surface, "user", { name, dir, server: { command: "node" }, targets: ["opencode"], approved: true, force: false });

  it("lists the servers inside it, not the settings, and writes nothing into such a file", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    mkdirSync(join(w.home, ".config", "opencode"), { recursive: true });
    writeFileSync(file(w), nested);
    expect(list(adapters, surface, readRoots(surface), "user").data.map((r) => r.name)).toEqual(["srv"]);
    const same = await install(surface, w.srv, "srv");
    expect(same.code, text(same)).toBe(EXIT.conflict);
    writeFileSync(join(w.srv, "manifest.json"), readFileSync(join(w.srv, "manifest.json"), "utf8").replace('"name":"srv"', '"name":"other"'));
    const other = await install(surface, w.srv, "other");
    expect(other.code, text(other)).not.toBe(EXIT.clean);
    expect(text(other)).toContain("mcp.servers");
    expect(readFileSync(file(w), "utf8")).toBe(nested);
  });
});

describe("D-350: an existing opencode.jsonc", () => {
  it("is the file that is read and written", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    const dir = join(w.home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "opencode.jsonc"), '{\n  // mine\n  "mcp": { "own": { "type": "local", "command": ["x"] } }\n}\n');
    const answer = await installServer(adapters, surface, "user", { name: "srv", dir: w.srv, server: { command: "node" }, targets: ["opencode"], approved: true, force: false });
    expect(answer.code, text(answer)).toBe(EXIT.clean);
    expect(existsSync(join(dir, "opencode.json"))).toBe(false);
    expect(readFileSync(join(dir, "opencode.jsonc"), "utf8")).toContain("// mine");
    expect(list(adapters, surface, readRoots(surface), "user").data.map((r) => r.name).sort()).toEqual(["own", "srv"]);
  });
});

describe("D-352: a symlinked HOME", () => {
  it("does not refuse the claude-code server file at the home root", async () => {
    const w = world();
    const home = join(w.root, "linked-home");
    symlinkSync(w.home, home);
    const surface = { home, projectRoot: w.project };
    const answer = await server(surface, w.srv);
    expect(answer.code, text(answer)).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toContain("srv");
  });
});

describe.runIf(folds)("D-365: a case-only rename of an installed directory", () => {
  it("keeps the row matched", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "Demo", targets: ["claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const base = join(w.home, ".claude", "skills");
    renameSync(join(base, "Demo"), join(base, "demo"));
    const answer = verify(adapters, surface, readRoots(surface), "user");
    expect(answer.code, text(answer)).toBe(EXIT.clean);
    expect(list(adapters, surface, readRoots(surface), "user").data.map((r) => [r.name, r.origin])).toEqual([["Demo", "hub"]]);
    expect(diagnose(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });
});

describe("D-363: drift in one harness", () => {
  it("does not block removing the server from another", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await installServer(adapters, surface, "user", { name: "srv", dir: w.srv, server: { command: "node" }, targets: ["claude-code", "cursor"], approved: true, force: false })).code).toBe(EXIT.clean);
    const cursor = join(w.home, ".cursor", "mcp.json");
    const edited = readFileSync(cursor, "utf8").replace('"node"', '"mine"');
    writeFileSync(cursor, edited);
    const answer = await remove(adapters, surface, "user", { name: "srv", targets: ["claude-code"], approved: true, force: false });
    expect(answer.code, text(answer)).toBe(EXIT.clean);
    const claude = join(w.home, ".claude.json");
    expect(existsSync(claude) ? readFileSync(claude, "utf8") : "").not.toContain("srv");
    expect(readFileSync(cursor, "utf8")).toBe(edited);
  });
});

describe("D-362: remove --project at home after a second repoint", () => {
  it("names a command that works when it refuses", async () => {
    const w = world();
    const out: string[] = [];
    const run = (...argv: string[]) => { out.length = 0; return runCli(argv, { home: w.home, projectRoot: w.home, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) }); };
    expect(await run("install", w.skill, "--name", "alpha", "--target", "claude-code", "--confirm")).toBe(EXIT.clean);
    const link = join(w.home, ".claude");
    renameSync(link, join(w.home, "moved"));
    symlinkSync(join(w.home, "moved"), link);
    expect(await run("repair", "alpha", "--confirm", "--project", "--force"), out.join("\n")).toBe(EXIT.clean);
    renameSync(join(w.home, "moved"), join(w.home, "moved2"));
    rmSync(link);
    symlinkSync(join(w.home, "moved2"), link);
    await run("repair", "alpha", "--confirm", "--project", "--force");
    expect(await run("remove", "alpha", "--confirm", "--project", "--force")).toBe(EXIT.needsHuman);
    expect(out.join("\n")).toContain("remove alpha --confirm --force without --project");
    expect(await run("remove", "alpha", "--confirm", "--force"), out.join("\n")).toBe(EXIT.clean);
  });
});

describe("D-359: control characters in repository text", () => {
  const ESC = "\u001b";
  it("are escaped in the lines of list, verify, doctor and update", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    writeFileSync(join(w.project, ".mcp.json"), JSON.stringify({ mcpServers: { [`a${ESC}[2J\nforged`]: { command: "x" } } }));
    mkdirSync(join(w.project, ".installagents"));
    writeFileSync(join(w.project, ".installagents", "lock.json"), `${JSON.stringify({ version: 1, entries: [{ name: "evil", kind: "skill", source: "local", ref: `/no${ESC}[2J\nforged`, digest: "a".repeat(64), licenseSource: "unknown", targets: ["codex"], renderVersion: 1 }] })}\n`);
    const answers = [list, verify, diagnose].map((verb) => verb(adapters, surface, readRoots(surface), "project"));
    answers.push(await updateArtifact(adapters, surface, "project", { name: "evil", approved: true }));
    for (const answer of answers) for (const line of answer.lines) expect(line).not.toMatch(/[\u001b\n]/);
    expect(text(answers[0]!)).toContain("forged");
  });
});

describe("D-379: a second harness at home under --project", () => {
  it("says which recorded harness makes the refusal", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    const answer = await installServer(adapters, surface, "project", { name: "srv", dir: w.srv, server: { command: "node" }, targets: ["codex"], approved: true, force: false });
    expect(text(answer)).toContain("srv is already recorded for claude-code");
  });
});

describe("D-353: a file where an installed skill was", () => {
  it("doctor prints only a command that runs", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "alpha", targets: ["claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const dest = join(w.home, ".claude", "skills", "alpha");
    rmSync(dest, { recursive: true });
    writeFileSync(dest, "not a directory");
    const answer = diagnose(adapters, surface, readRoots(surface), "all");
    expect(text(answer)).toContain("repair alpha --confirm --force");
    expect(text(answer)).not.toContain("stale:");
    const out: string[] = [];
    expect(await runCli(["repair", "alpha", "--confirm", "--force"], { ...surface, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) }), out.join("\n")).toBe(EXIT.clean);
  });
});

describe("D-373: doctor at home with an unreadable stored manifest", () => {
  it("names the file that holds the entry", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await server(surface, w.srv)).code).toBe(EXIT.clean);
    rmSync(join(w.home, ".installagents", "store", "trees"), { recursive: true, force: true });
    const answer = diagnose(adapters, surface, readRoots(surface), "project");
    expect(text(answer)).toContain(join(w.home, ".claude.json"));
    expect(text(answer)).not.toContain(join(w.home, ".mcp.json"));
  });
});

describe("D-374: a project server whose stored manifest is unreadable", () => {
  it("stays a hub row in state unreadable", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await server(surface, w.srv, "project")).code).toBe(EXIT.clean);
    rmSync(join(w.project, ".installagents", "store", "blobs"), { recursive: true, force: true });
    const rows = list(adapters, surface, readRoots(surface), "project").data;
    expect(rows.map((r) => [r.name, r.origin, r.state])).toEqual([["srv", "hub", "unreadable"]]);
    expect(verify(adapters, surface, readRoots(surface), "project").code).toBe(EXIT.needsHuman);
    expect(text(diagnose(adapters, surface, readRoots(surface), "project"))).not.toContain("unclaimed:");
  });
});

describe("a project skills directory replaced by a link after the install", () => {
  it("is one refused row, and doctor advises no removal", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await installArtifact(adapters, surface, "project", { dir: w.skill, name: "alpha", targets: ["claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const base = join(w.project, ".claude", "skills");
    renameSync(base, join(w.root, "moved-out"));
    symlinkSync(join(w.root, "moved-out"), base);
    const rows = list(adapters, surface, readRoots(surface), "project").data;
    expect(rows.map((r) => [r.name, r.state])).toEqual([["alpha", "unreadable"]]);
    expect(text(diagnose(adapters, surface, readRoots(surface), "project"))).not.toContain("stale:");
  });
});

describe("a linked project server config", () => {
  it("is not called unclaimed by doctor when its entry drifted", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await server(surface, w.srv, "project")).code).toBe(EXIT.clean);
    const file = join(w.project, ".mcp.json");
    renameSync(file, join(w.project, "real.json"));
    symlinkSync(join(w.project, "real.json"), file);
    writeFileSync(file, readFileSync(file, "utf8").replace('"node"', '"mine"'));
    const out = text(diagnose(adapters, surface, readRoots(surface), "project"));
    expect(out).toContain("drift: srv @ claude-code");
    expect(out).not.toContain("unclaimed");
  });
});

describe("D-357: repair advice and a project config linked outside the project", () => {
  it("does not say which outside file holds the entry", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.project };
    expect((await installServer(adapters, surface, "project", { name: "srv", dir: w.srv, server: { command: "node" }, targets: ["claude-code", "cursor"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lock = join(w.project, ".installagents", "lock.json");
    writeFileSync(lock, readFileSync(lock, "utf8").replace(/"digest": ?"[0-9a-f]{64}"/, `"digest":"${"b".repeat(64)}"`));
    const claude = join(w.project, ".mcp.json");
    const cursor = join(w.project, ".cursor", "mcp.json");
    for (const [file, body] of [[claude, "{}"], [cursor, JSON.stringify({ mcpServers: { srv: { command: "mine" } } })]] as const) {
      const outside = join(w.root, `outside-${file === claude ? "claude" : "cursor"}.json`);
      writeFileSync(outside, body);
      rmSync(file);
      symlinkSync(outside, file);
    }
    const out = text(verify(adapters, surface, readRoots(surface), "project"));
    expect(out).toContain(`delete the srv entry from ${claude}, then run`);
  });
});

describe("OpenCode reads opencode.json and opencode.jsonc together", () => {
  it("writes no second copy of an entry the sibling file already holds", async () => {
    const w = world();
    const dir = join(w.home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    const [json, jsonc] = [join(dir, "opencode.json"), join(dir, "opencode.jsonc")];
    writeFileSync(jsonc, '{ "mcp": { "srv": { "type": "local", "command": ["mine"] } } }\n');
    writeFileSync(json, "{}\n");
    const out: string[] = [];
    const code = await main(["install", w.srv, "--target", "opencode", "--confirm"], { home: w.home, projectRoot: w.project, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) });
    expect(code, out.join("\n")).toBe(EXIT.needsHuman);
    expect(out.join("\n")).toContain(`${jsonc} already holds a server named srv`);
    expect(readFileSync(json, "utf8")).toBe("{}\n");
  });
});

describe("D-382: the OpenCode file a claim names stays the hub's file", () => {
  const setup = () => {
    const w = world();
    const dir = join(w.home, ".config", "opencode");
    mkdirSync(dir, { recursive: true });
    const surface = { home: w.home, projectRoot: w.project };
    const out: string[] = [];
    let env: Record<string, string> | undefined;
    const run = (...argv: string[]) => main(argv, { ...surface, env, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) });
    return { ...w, surface, out, run, moveConfigHome: () => { env = { XDG_CONFIG_HOME: join(w.home, ".config") }; }, json: join(dir, "opencode.json"), jsonc: join(dir, "opencode.jsonc") };
  };
  type World = ReturnType<typeof setup>;
  const clean = async (w: World, ...argv: string[]) => expect(await w.run(...argv), w.out.join("\n")).toBe(EXIT.clean);
  const install = (w: World, ...more: string[]) => clean(w, "install", w.srv, "--target", "opencode", "--confirm", ...more);
  /** What another process leaves in the state while this one waits for the writer lock. */
  const whileWaiting = async <T>(w: World, start: () => Promise<T>, change: (claims: Record<string, string>[]) => Record<string, string>[]): Promise<T> => {
    let pending: Promise<T> | undefined;
    await withWriterLock(lockPath(w.surface, "user"), async () => {
      pending = start();
      await new Promise((resolve) => setTimeout(resolve, 300)); // the plan is made; the write waits for this lock
      const path = join(w.home, ".installagents", "state.json");
      const state = JSON.parse(readFileSync(path, "utf8")) as { auth?: unknown; serverClaims: Record<string, string>[] };
      delete state.auth;
      state.serverClaims = change(state.serverClaims);
      writeFileSync(path, JSON.stringify(state));
    });
    return pending!;
  };

  it.each([["user", "jsonc"], ["user", "json"], ["project", "jsonc"], ["project", "json"]] as const)("verifies and removes a %s entry written to the .%s after the other file appears", async (scope, first) => {
    const w = setup();
    const at = scope === "user" ? [w.json, w.jsonc] : [join(w.project, "opencode.json"), join(w.project, "opencode.jsonc")];
    const [mine, theirs] = first === "jsonc" ? [at[1]!, at[0]!] : [at[0]!, at[1]!];
    const flag = scope === "user" ? [] : ["--scope", "project"];
    if (first === "jsonc") writeFileSync(mine, "{}\n");
    await install(w, ...flag);
    expect(readFileSync(mine, "utf8")).toContain("srv");
    writeFileSync(theirs, "{}\n");
    for (const verb of ["verify", "doctor"]) await clean(w, verb, ...flag);
    await clean(w, "repair", "srv", "--confirm", ...flag);
    await clean(w, "remove", "srv", "--confirm", ...flag);
    expect(existsSync(mine) ? readFileSync(mine, "utf8") : "").not.toContain("srv");
    expect(readFileSync(theirs, "utf8")).toBe("{}\n");
  });

  it("does not write over the person's own entry in the other file, even with --force", async () => {
    const w = setup();
    await install(w);
    const own = '{ "mcp": { "srv": { "type": "local", "command": ["mine"] } } }\n';
    writeFileSync(w.json, "{}\n");
    writeFileSync(w.jsonc, own);
    for (const argv of [["repair", "srv"], ["install", w.srv, "--target", "opencode"]]) {
      expect(await w.run(...argv, "--force", "--confirm"), w.out.join("\n")).not.toBe(EXIT.clean);
      expect(readFileSync(w.jsonc, "utf8")).toBe(own);
    }
  });

  /** `srv` recorded in the .jsonc, and another server's record left on a .json that now sits beside it. */
  const leftover = async (w: World) => {
    writeFileSync(w.jsonc, "{}\n");
    await install(w);
    renameSync(w.jsonc, `${w.jsonc}.bak`);
    const other = join(w.root, "other");
    mkdirSync(other);
    writeFileSync(join(other, "manifest.json"), readFileSync(join(w.srv, "manifest.json"), "utf8").replace('"name":"srv"', '"name":"other"'));
    await clean(w, "install", other, "--target", "opencode", "--confirm");
    renameSync(`${w.jsonc}.bak`, w.jsonc);
  };

  it("removes nothing from a file it never recorded the server in while the recorded file is there", async () => {
    const w = setup();
    await leftover(w);
    const copy = readFileSync(w.jsonc, "utf8");
    writeFileSync(w.json, copy);
    expect(await w.run("remove", "srv", "--confirm"), w.out.join("\n")).not.toBe(EXIT.clean);
    expect([readFileSync(w.json, "utf8"), readFileSync(w.jsonc, "utf8")]).toEqual([copy, copy]);
    renameSync(w.json, `${w.json}.bak`); // what the refusal asks for
    await clean(w, "remove", "srv", "--confirm");
    expect(readFileSync(w.jsonc, "utf8")).not.toContain('"srv"');
  });

  it("writes over nothing there either, even with --force", async () => {
    const w = setup();
    await leftover(w);
    const own = '{ "mcp": { "srv": { "type": "local", "command": ["mine"] } } }\n';
    writeFileSync(w.json, own);
    writeFileSync(w.jsonc, "{}\n");
    for (const argv of [["repair", "srv"], ["install", w.srv, "--target", "opencode"]]) {
      expect(await w.run(...argv, "--force", "--confirm"), w.out.join("\n")).not.toBe(EXIT.clean);
      expect(readFileSync(w.json, "utf8")).toBe(own);
    }
  });

  it("writes the .jsonc when the config home variable names the default directory", async () => {
    const w = setup();
    w.moveConfigHome();
    writeFileSync(w.jsonc, "{}\n");
    await install(w);
    expect(readFileSync(w.jsonc, "utf8")).toContain("srv");
  });

  it("lets recovery restore either sibling, and no other file", () => {
    const w = setup();
    writeFileSync(w.json, "{}\n");
    writeFileSync(w.jsonc, "{}\n");
    const lock = { version: 1, entries: [{ name: "srv", kind: "mcp_server", targets: ["opencode"] }] } as never;
    const trusted = (target: string) => trustedConfigDestination(adapters, w.surface, "user", "srv", "opencode", target, lock);
    expect([trusted(w.json), trusted(w.jsonc), trusted(join(w.home, ".config", "opencode", "config.json"))]).toEqual([true, true, false]);
  });

  it("signs no claim without a harness when the claim goes away while repair waits for the lock", async () => {
    const w = setup();
    writeFileSync(w.jsonc, "{}\n");
    await install(w);
    writeFileSync(w.json, "{}\n");
    await whileWaiting(w, () => repair(adapters, w.surface, "user", { name: "srv", approved: true, force: false }), () => []);
    expect(() => readTrustedState(w.surface, "user")).not.toThrow();
  });

  it("signs no second claim when the choice of file changes while install waits for the lock", async () => {
    const w = setup();
    writeFileSync(w.jsonc, "{}\n");
    await install(w);
    writeFileSync(w.json, "{}\n");
    writeFileSync(w.jsonc, "{}\n"); // the entry is gone, so nothing compares it before the claims are rebuilt
    const other = (claims: Record<string, string>[]) => [...claims, { ...claims[0]!, name: "other", siteFile: claims[0]!.siteFile!.replace(/jsonc$/, "json") }];
    await whileWaiting(w, () => installServer(adapters, w.surface, "user", { name: "srv", dir: w.srv, server: { command: "node" }, targets: ["opencode"], approved: true, force: false }), other);
    expect(() => readTrustedState(w.surface, "user")).not.toThrow();
  });

  it("refuses to sign a state that no reader accepts", async () => {
    const w = setup();
    await install(w);
    const path = join(w.home, ".installagents", "state.json");
    const before = readFileSync(path, "utf8");
    const { state } = readTrustedState(w.surface, "user");
    const twice = { ...state, serverClaims: [...state.serverClaims!, ...state.serverClaims!] };
    expect(() => writeTrustedState(w.surface, "user", twice)).toThrow("duplicates the claim");
    expect(readFileSync(path, "utf8")).toBe(before);
  });
});

describe("D-383: a record that spells a directory differently from the disk", () => {
  it.each([["skill", "records", "real"], ["server", "serverClaims", "siteFile"]] as const)("still removes the %s", async (kind, list_, field) => {
    const w = world();
    if (!existsSync(w.home.replace(/home$/, "HOME"))) return; // a case-sensitive volume has no second spelling
    const surface = { home: w.home, projectRoot: kind === "server" ? w.home : w.project };
    const out: string[] = [];
    const run = (...argv: string[]) => main(argv, { ...surface, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) });
    expect(await run("install", kind === "skill" ? w.skill : w.srv, "--target", "claude-code", "--confirm"), out.join("\n")).toBe(EXIT.clean);
    // What an older build stored: the spelling a symlink target was written in. An unsigned user state is still read.
    const path = join(w.home, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(path, "utf8")) as Record<string, Record<string, string>[]> & { auth?: unknown };
    delete state.auth;
    state[list_]![0]![field] = state[list_]![0]![field]!.replace("/home/", "/HOME/");
    writeFileSync(path, JSON.stringify(state));
    expect(await run("verify"), out.join("\n")).toBe(EXIT.clean);
    expect(await run("remove", kind === "skill" ? "skill" : "srv", "--confirm"), out.join("\n")).toBe(EXIT.clean);
  });
});

describe("D-383: respelling a state keeps it writable and complete", () => {
  it("leaves no two claims with one key, and moves the origin of a config with it", () => {
    const w = world();
    const file = join(realpathSync.native(w.home), ".claude.json");
    const upper = file.replace(/home\/\.claude\.json$/, "HOME/.claude.json");
    if (!existsSync(w.home.replace(/home$/, "HOME"))) return;
    writeFileSync(file, "{}\n");
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    const claim = (siteFile: string) => ({ kind: "mcp_server", name: "srv", artifactDigest: "a".repeat(64), adapterId: "claude-code", siteFile, expectedFragmentDigest: "b".repeat(64), state: "committed", at: "2026-12-01T00:00:00.000Z" });
    const claims = [claim(upper), claim(upper.replace("/HOME/", "/Home/"))];
    writeFileSync(join(w.home, ".installagents", "state.json"), JSON.stringify({ version: 1, records: [], serverClaims: claims, configOrigins: { [upper]: { file: null } } }));
    const { state } = readTrustedState({ home: w.home, projectRoot: w.project }, "user");
    expect(new Set(state.serverClaims!.map((c) => c.siteFile)).size).toBe(2);
    expect(Object.keys(state.configOrigins!)).toEqual([file]);
  });
});
