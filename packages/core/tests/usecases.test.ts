import { describe, expect, it } from "vitest";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { adapters } from "../../adapters/src/registry.js";
import { EXIT } from "../src/exit.js";
import { canonical, recordedSource } from "../src/approval.js";
import type { Adapter, Artifact, InstallTarget, Scope } from "../src/adapter.js";
import { diagnose, installArtifact, installServer, list, matrixRows, planUpdate, readRoots, recoverPendingUnderLock, remove, repair, updateArtifact, verify } from "../src/usecases.js";
import { canonicalPath, readTrustedState, writeTrustedState, type ServerClaim, type StatePending, type UserState } from "../src/state.js";
import { readJournal } from "../src/journal.js";
import { unlockWriterLock, withWriterLock, type Lockfile } from "../src/lock.js";
import { readTree, Store, treeDigest } from "../src/store.js";
import { runCli } from "../../cli/src/index.js";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const world = () => {
  const root = mkdtempSync(join(tmpdir(), "uc-"));
  const home = join(root, "home");
  const skill = join(root, "skill");
  mkdirSync(home, { recursive: true });
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  return { home, projectRoot: join(root, "project"), skill };
};

describe("loader env refusal (D-38)", () => {
  const server = (dir: string, env: Record<string, string>) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({
    kind: "mcp_server", name: "srv", source: { kind: "local", ref: dir }, digest: "a".repeat(64), server: { command: "node", env },
  }));
  const request = (dir: string, env: Record<string, string>) => ({ name: "srv", dir, server: { command: "node", env }, targets: ["cursor"], approved: true, force: false });

  it.each(["NODE_OPTIONS", "NODE_OPTIONS=--require", "PATH", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "BASH_ENV", "PYTHONPATH"])("refuses %s and writes nothing", async (key) => {
    const w = world();
    server(w.skill, { [key]: "x" });
    const answer = await installServer(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", request(w.skill, { [key]: "x" }));
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`server.env sets "${key}"`);
    expect(existsSync(join(w.home, ".cursor"))).toBe(false);
  });

  it("refuses what the manifest says when the transaction reads it, not only what the caller passed", async () => {
    const w = world();
    server(w.skill, { NODE_OPTIONS: "--require /tmp/x.js" });
    const answer = await installServer(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", request(w.skill, {}));
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".cursor"))).toBe(false);
  });

  it("refuses an update that adds a loader variable and leaves the installed entry", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    server(w.skill, { API_KEY: "k" });
    expect((await installServer(adapters, surface, "user", request(w.skill, { API_KEY: "k" }))).code).toBe(EXIT.clean);
    const before = readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8");
    server(w.skill, { PATH: "/tmp" });
    const answer = await updateArtifact(adapters, surface, "user", { name: "srv", approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain('server.env sets "PATH"');
    expect(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).toBe(before);
  });
});

describe("source intake (D-41)", () => {
  const request = (dir: string) => ({ dir, name: "demo", targets: ["codex"], approved: true, force: false });

  it("leaves .git out at any depth and in any case, as a directory or a file", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    mkdirSync(join(w.skill, ".git"));
    writeFileSync(join(w.skill, ".git", "config"), "url = https://token@example/x");
    mkdirSync(join(w.skill, "sub", "deep"), { recursive: true });
    writeFileSync(join(w.skill, "sub", ".GIT"), "gitdir: /elsewhere");
    writeFileSync(join(w.skill, "sub", "deep", "note.md"), "x");
    writeFileSync(join(w.skill, ".gitignore"), "dist");
    expect((await installArtifact(adapters, surface, "user", request(w.skill))).code).toBe(EXIT.clean);
    const copy = join(w.home, ".agents", "skills", "demo");
    expect(existsSync(join(copy, ".git"))).toBe(false);
    expect(existsSync(join(copy, "sub", ".GIT"))).toBe(false);
    expect(existsSync(join(copy, "sub", "deep", "note.md"))).toBe(true);
    expect(existsSync(join(copy, ".gitignore"))).toBe(true);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    expect((await updateArtifact(adapters, surface, "user", { name: "demo", approved: true })).update?.unchanged).toBe(true);
  });

  it.each([".env", ".ENV.local", ".envrc", ".env.template", ".npmrc", "server.pem", "tls.KEY", "cert.p12", "cert.pfx", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "id_ed25519_sk", ".env\nx"])("refuses %s, names it and writes nothing", async (name) => {
    const w = world();
    mkdirSync(join(w.skill, "conf"));
    writeFileSync(join(w.skill, "conf", name), "secret");
    const answer = await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", request(w.skill))
      .catch((error: Error) => ({ code: EXIT.needsHuman, lines: [error.message] }));
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(join(w.skill, "conf", name).replace("\n", "\\u000a"));
    expect(existsSync(join(w.home, ".agents"))).toBe(false);
  });

  it("refuses a source inside a .git directory", async () => {
    const w = world();
    const inside = join(w.skill, ".git", "modules", "x");
    mkdirSync(inside, { recursive: true });
    writeFileSync(join(inside, "SKILL.md"), "x");
    const answer = await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", request(inside))
      .catch((error: Error) => ({ code: EXIT.needsHuman, lines: [error.message] }));
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("is inside a .git directory");
    expect(existsSync(join(w.home, ".agents"))).toBe(false);
  });

  it.each([".env.example", ".env.sample", "id_rsa.pub", "keys.md", "environment.ts"])("installs %s", async (name) => {
    const w = world();
    writeFileSync(join(w.skill, name), "x");
    expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", request(w.skill))).code).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "demo", name))).toBe(true);
  });

  it("refuses an mcp server source and an update that gained a secret", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", request(w.skill))).code).toBe(EXIT.clean);
    writeFileSync(join(w.skill, ".env"), "TOKEN=1");
    const update = await updateArtifact(adapters, surface, "user", { name: "demo", approved: true });
    expect(update.code).toBe(EXIT.needsHuman);
    expect(update.lines.join("\n")).toContain(".env may hold a secret");
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: w.skill }, digest: "a".repeat(64), server: { command: "node" } }));
    const server = await installServer(adapters, surface, "user", { name: "srv", dir: w.skill, server: { command: "node" }, targets: ["cursor"], approved: true, force: false });
    expect(server.code).toBe(EXIT.needsHuman);
    expect(server.lines.join("\n")).toContain(".env may hold a secret");
    expect(existsSync(join(w.home, ".cursor"))).toBe(false);
  });
});

describe("source path in the lock (D-224)", () => {
  const refs = (home: string) => (JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as { entries: { ref: string }[] }).entries.map((e) => e.ref);

  it("records a relative skill and server source as an absolute path", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const srv = join(dirname(w.skill), "srv");
    mkdirSync(srv);
    writeFileSync(join(srv, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: "srv" }, server: { command: "node" } }));
    expect((await installArtifact(adapters, surface, "user", { dir: relative(process.cwd(), w.skill), name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await installServer(adapters, surface, "user", { dir: relative(process.cwd(), srv), name: "srv", server: { command: "node" }, targets: ["cursor"], approved: true, force: false })).code).toBe(EXIT.clean);
    expect(refs(w.home)).toEqual([w.skill, srv]);
  });

  it("refuses to update from a relative ref an older build wrote, and reinstall repairs the record", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const lockFile = join(w.home, ".installagents", "lock.json");
    writeFileSync(lockFile, readFileSync(lockFile, "utf8").replace(JSON.stringify(w.skill), JSON.stringify("skill")));
    const answer = await updateArtifact(adapters, surface, "user", { name: "demo", approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("not an absolute path");
    expect(answer.lines.join("\n")).toContain("install <dir> --name demo --target codex --confirm");
    expect(recordedSource("skill")).toBe("skill");
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    expect(refs(w.home)).toEqual([w.skill]);
  });

  it("tells a project reinstall to run from the project root", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "project", request)).code).toBe(EXIT.clean);
    const lockFile = join(w.projectRoot, ".installagents", "lock.json");
    writeFileSync(lockFile, readFileSync(lockFile, "utf8").replace(JSON.stringify(w.skill), JSON.stringify("skill")));
    const answer = await updateArtifact(adapters, surface, "project", { name: "demo", approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("install it again from its directory, run from the project root: installagents install <dir> --name demo --target codex --project --confirm");
  });
});

describe("linked skill roots (D-223)", () => {
  // `.claude/skills` is a link to `.agents/skills`: one directory read by claude-code and codex.
  const linked = (kind: "user" | "project" | "home") => {
    const w = world();
    if (kind === "home") w.projectRoot = w.home; else mkdirSync(w.projectRoot);
    const scope = kind === "user" ? "user" as const : "project" as const;
    const base = scope === "user" ? w.home : w.projectRoot;
    mkdirSync(join(base, ".agents", "skills"), { recursive: true });
    mkdirSync(join(base, ".claude"), { recursive: true });
    symlinkSync("../.agents/skills", join(base, ".claude", "skills"));
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", approved: true, force: false };
    const ok = async (decision: Promise<{ code: number; lines: string[] }>) => {
      const answer = await decision;
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    };
    const locked = () => (JSON.parse(readFileSync(join(base, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] }).entries;
    const shared = join(base, ".agents", "skills");
    return { w, scope, surface, request, ok, locked, shared };
  };

  it.each(["user", "project", "home"] as const)("%s: installs both at once, updates, and removing one harness takes the shared copy from both", async (kind) => {
    const { w, scope, surface, request, ok, locked, shared } = linked(kind);
    await ok(installArtifact(adapters, surface, scope, { ...request, targets: ["claude-code", "codex"] }));
    expect(locked()[0]!.targets).toEqual(["claude-code", "codex"]);
    expect(verify(adapters, surface, readRoots(surface), scope).code).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    await ok(updateArtifact(adapters, surface, scope, { name: "demo", approved: true }));
    expect(readFileSync(join(shared, "demo", "SKILL.md"), "utf8")).toBe("# demo v2");
    await ok(remove(adapters, surface, scope, { name: "demo", targets: ["codex"], approved: true, force: false }));
    expect(locked()).toEqual([]);
    expect(readdirSync(shared)).toEqual([]);
  });

  it.each(["user", "project", "home"] as const)("%s: installs one harness at a time, then updates and removes both", async (kind) => {
    const { w, scope, surface, request, ok, locked, shared } = linked(kind);
    await ok(installArtifact(adapters, surface, scope, { ...request, targets: ["claude-code"] }));
    await ok(installArtifact(adapters, surface, scope, { ...request, targets: ["codex"] }));
    // One record, spelled through one of the two roots: the edited copy is the hub's under both.
    writeFileSync(join(shared, "demo", "SKILL.md"), "# edited");
    expect(list(adapters, surface, readRoots(surface), scope).data.map((r) => r.origin)).toEqual(["hub", "hub", "hub"]);
    writeFileSync(join(shared, "demo", "SKILL.md"), "# demo");
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    await ok(updateArtifact(adapters, surface, scope, { name: "demo", approved: true }));
    expect(readFileSync(join(shared, "demo", "SKILL.md"), "utf8")).toBe("# demo v2");
    await ok(remove(adapters, surface, scope, { name: "demo", approved: true, force: false }));
    expect(locked()).toEqual([]);
    expect(readdirSync(shared)).toEqual([]);
    expect(readTrustedState(surface, scope).state.pending).toBeUndefined();
  });

  it("refuses two writes to one file before the pending record, so nothing locks", async () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: w.skill }, server: { command: "node" } }));
    const twin = { ...adapters.find((a) => a.id === "cursor")!, id: "twin" };
    const answer = await installServer([...adapters, twin], surface, "project", { dir: w.skill, name: "srv", server: { command: "node" }, targets: ["cursor", "twin"], approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("write the same file");
    expect(readTrustedState(surface, "project").state.pending).toBeUndefined();
    expect((await installServer(adapters, surface, "project", { dir: w.skill, name: "srv", server: { command: "node" }, targets: ["cursor"], approved: true, force: false })).code).toBe(EXIT.clean);
  });

  it("keeps a per-skill link under a real skills root owned by the hub in a project listing", async () => {
    const { w, surface, request, ok } = linked("project");
    await ok(installArtifact(adapters, surface, "project", { ...request, targets: ["claude-code"] }));
    await ok(installArtifact(adapters, surface, "project", { ...request, targets: ["codex"] }));
    // Root link replaced by a real directory, with one per-skill link into the shared copy.
    rmSync(join(w.projectRoot, ".claude", "skills"));
    mkdirSync(join(w.projectRoot, ".claude", "skills"));
    symlinkSync(join("..", "..", ".agents", "skills", "demo"), join(w.projectRoot, ".claude", "skills", "demo"));
    const row = matrixRows(adapters, surface, readRoots(surface), "project").find((r) => r.name === "demo" && r.harness === "claude-code");
    expect(row?.path).toBe(join(w.projectRoot, ".claude", "skills", "demo"));
    expect(row?.origin).toBe("hub");
  });
});

describe("Python cache (D-228)", () => {
  const put = (path: string, text = "bytes") => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  const base = (w: ReturnType<typeof world>, scope: "user" | "project") => (scope === "user" ? w.home : w.projectRoot);
  const copyOf = (w: ReturnType<typeof world>, scope: "user" | "project") => join(base(w, scope), ".agents", "skills", "demo");

  it.each(["user", "project"] as const)("%s: is not copied from a source, and a cache in the copy blocks no verb and goes with it", async (scope) => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    put(join(w.skill, "scripts", "run.py"), "print(1)");
    put(join(w.skill, "scripts", "__pycache__", "run.cpython-314.pyc"), "from the source");
    expect((await installArtifact(adapters, surface, scope, request)).code).toBe(EXIT.clean);
    const copy = copyOf(w, scope);
    const cache = join(copy, "scripts", "__pycache__", "run.cpython-314.pyc");
    expect(existsSync(dirname(cache))).toBe(false);
    put(cache, "written by python");
    expect(verify(adapters, surface, readRoots(surface), scope).code).toBe(EXIT.clean);
    expect((await repair(adapters, surface, scope, { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
    put(cache, "written again");
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const updated = await updateArtifact(adapters, surface, scope, { name: "demo", approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    put(cache, "and again");
    const removed = await remove(adapters, surface, scope, { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(copy)).toBe(false);
  });

  it("is only a real directory of regular .pyc files: anything else is copied, checked and refused as before", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    put(join(w.skill, "__pycache__", "a.pyc"));
    put(join(w.skill, "__pycache__", "notes.txt"), "mine");
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const copy = copyOf(w, "user");
    expect(readFileSync(join(copy, "__pycache__", "a.pyc"), "utf8")).toBe("bytes");
    writeFileSync(join(copy, "__pycache__", "a.pyc"), "changed");
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.drift);
    writeFileSync(join(copy, "__pycache__", "a.pyc"), "bytes");
    put(join(copy, "lib", "__pycache__", "notes.txt"), "mine");
    const kept = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(kept.code).toBe(EXIT.needsHuman);
    expect(kept.lines.join("\n")).toContain("holds files the hub never wrote");
    rmSync(join(copy, "lib"), { recursive: true });
    mkdirSync(join(copy, "lib"));
    symlinkSync(w.skill, join(copy, "lib", "__pycache__"));
    expect((await remove(adapters, surface, "user", { name: "demo", approved: true, force: false })).code).toBe(EXIT.needsHuman);
  });

  // D-47: a build before D-228 copied a source's cache and recorded it in the digest.
  const olderInstall = async (scope: "user" | "project") => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, scope, { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const cache = join(copyOf(w, scope), "__pycache__", "a.cpython-314.pyc");
    const files = readTree(copyOf(w, scope));
    put(cache, "from the source");
    const root = join(base(w, scope), ".installagents");
    const digest = new Store(join(root, "store")).putTree([...files, { path: "__pycache__/a.cpython-314.pyc", mode: "file", content: new TextEncoder().encode("from the source") }]);
    const lockFile = join(root, "lock.json");
    writeFileSync(lockFile, readFileSync(lockFile, "utf8").replace(/"digest": "[0-9a-f]{64}"/, `"digest": "${digest}"`));
    const { state } = readTrustedState(surface, scope);
    writeTrustedState(surface, scope, { ...state, records: state.records.map((r) => ({ ...r, digest })) });
    return { w, surface, cache };
  };

  it.each([
    ["user", "untouched"], ["project", "untouched"], ["user", "rewritten"], ["project", "rewritten"],
  ] as const)("removes an older %s install that recorded a cache, %s by python since", async (scope, cacheState) => {
    const { w, surface, cache } = await olderInstall(scope);
    if (cacheState === "rewritten") writeFileSync(cache, "recompiled");
    const removed = await remove(adapters, surface, scope, { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(copyOf(w, scope))).toBe(false);
  });

  it.each(["user", "project"] as const)("tells an older %s install to update, and repair says the same instead of failing", async (scope) => {
    const { surface } = await olderInstall(scope);
    const advice = "run update demo --confirm" + (scope === "project" ? " --project" : "");
    const drift = diagnose(adapters, surface, readRoots(surface), scope).lines.filter((line) => line.startsWith("drift: demo"));
    expect(drift.length).toBeGreaterThan(0);
    for (const line of drift) expect(line).toContain(advice);
    for (const force of [false, true]) {
      const refused = await repair(adapters, surface, scope, { name: "demo", approved: true, force });
      expect(refused.code).toBe(EXIT.needsHuman);
      expect(refused.lines.join("\n")).toContain(advice);
    }
    const argv = /run (update demo --confirm(?: --project)?)/.exec(drift[0]!)![1]!.split(" ");
    const out: string[] = [];
    expect(await runCli(argv, { ...surface, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) }), out.join("\n")).toBe(EXIT.clean);
    expect(verify(adapters, surface, readRoots(surface), scope).code).toBe(EXIT.clean);
  });

  it.each(["user", "project"] as const)("clears the drift of an older %s install with update", async (scope) => {
    const { surface } = await olderInstall(scope);
    expect(verify(adapters, surface, readRoots(surface), scope).code).toBe(EXIT.drift);
    const updated = await updateArtifact(adapters, surface, scope, { name: "demo", approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    expect(verify(adapters, surface, readRoots(surface), scope).code).toBe(EXIT.clean);
  });

  it("still refuses an older project install whose other files changed", async () => {
    const { w, surface } = await olderInstall("project");
    writeFileSync(join(copyOf(w, "project"), "SKILL.md"), "# edited");
    const answer = await remove(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("has changed since it was recorded");
  });
});

describe("executable bit (D-46)", () => {
  const exec = (path: string) => (statSync(path).mode & 0o100) !== 0;
  const script = (w: ReturnType<typeof world>) => { writeFileSync(join(w.skill, "run.sh"), "#!/bin/sh\n"); chmodSync(join(w.skill, "run.sh"), 0o755); };

  it.each([0o022, 0o077])("keeps it through install, a new target and repair under umask %s", async (umask) => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    script(w);
    const before = process.umask(umask);
    try {
      expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
      const copy = join(w.home, ".agents", "skills", "demo");
      expect(statSync(join(copy, "run.sh")).mode & 0o777).toBe(umask === 0o022 ? 0o755 : 0o700);
      expect(exec(join(copy, "SKILL.md"))).toBe(false);
      const added = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["claude-code"], approved: true });
      expect(added.code, added.lines.join("\n")).toBe(EXIT.clean);
      expect(exec(join(w.home, ".claude", "skills", "demo", "run.sh"))).toBe(true);
      chmodSync(join(copy, "run.sh"), 0o644);
      expect(verify(adapters, surface, readRoots(surface), "user").code).not.toBe(EXIT.clean);
      expect((await repair(adapters, surface, "user", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
      expect(exec(join(copy, "run.sh"))).toBe(true);
    } finally { process.umask(before); }
  });

  it("keeps it when every file of the source is executable, through install and repair", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    script(w);
    chmodSync(join(w.skill, "SKILL.md"), 0o755);
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const copy = join(w.home, ".agents", "skills", "demo");
    expect(exec(join(copy, "run.sh"))).toBe(true);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    chmodSync(join(copy, "run.sh"), 0o644);
    expect(verify(adapters, surface, readRoots(surface), "user").code).not.toBe(EXIT.clean);
    expect((await repair(adapters, surface, "user", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
    expect(exec(join(copy, "run.sh"))).toBe(true);
  });

  it.each(["user", "project"] as const)("removes a %s copy without --force when only a mode differs, as after a hand chmod of an older install", async (scope) => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    mkdirSync(w.projectRoot, { recursive: true });
    writeFileSync(join(w.skill, "run.sh"), "#!/bin/sh\n");
    expect((await installArtifact(adapters, surface, scope, { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const copy = join(scope === "user" ? w.home : w.projectRoot, ".agents", "skills", "demo");
    chmodSync(join(copy, "run.sh"), 0o755);
    const removed = await remove(adapters, surface, scope, { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(copy)).toBe(false);
  });
});

describe("installArtifact", () => {
  // A3.6: this is the surface a second caller reaches with no argv, so the guards the CLI case
  // carried have to live here. Today only `packages/cli/src/index.ts` calls it, which is exactly why
  // the hole stayed invisible: the escape below walked out of every harness root and wrote there.
  it("refuses an escaped name before it writes anything", async () => {
    const w = world();
    const answer = await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", {
      dir: w.skill,
      name: "../escape",
      targets: ["codex"],
      approved: true,
      force: false,
    });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`install refuses the artifact name "../escape"`);
    expect(existsSync(join(w.home, ".agents", "escape"))).toBe(false);
  });

  it("installs a directory with no argv and records what it wrote", async () => {
    const w = world();
    const answer = await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", {
      dir: w.skill,
      name: "demo",
      targets: ["codex"],
      approved: true,
      force: false,
    });
    expect(answer.code).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("installed demo");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(lock.entries.some((e) => e.name === "demo")).toBe(true);
  });

  // C2.6 guards in `transact`: a materialize that writes other bytes than its digest is refused at the
  // staged check (usecases.ts "staged bytes do not match") and, once a slot passed it, at the written
  // check after the rename ("written bytes do not match").
  it("refuses staged bytes that a materialize corrupted, before any destination is written", async () => {
    const w = world();
    const codex = adapters.find((a) => a.id === "codex")!;
    const corrupt = [{ ...codex, materialize: async (a: Artifact, t: InstallTarget) => {
      const m = await codex.materialize(a, t);
      writeFileSync(join(m.dest, "SKILL.md"), "corrupted");
      return m;
    } }];
    const answer = await installArtifact(corrupt, { home: w.home, projectRoot: w.projectRoot }, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false,
    });
    expect(answer.code).not.toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("staged bytes do not match");
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
  });

  it("refuses a slot whose written bytes changed after its staged check, and commits nothing", async () => {
    const w = world();
    const staged: string[] = [];
    // Corrupt the first slot during the second materialize: it has passed the staged check by then.
    const wrap = (a: Adapter): Adapter => ({ ...a, materialize: async (art, t) => {
      const m = await a.materialize(art, t);
      if (staged.length === 1) writeFileSync(join(staged[0]!, "SKILL.md"), "changed after the staged check");
      staged.push(m.dest);
      return m;
    } });
    const pair = ["codex", "claude-code"].map((id) => wrap(adapters.find((a) => a.id === id)!));
    const answer = await installArtifact(pair, { home: w.home, projectRoot: w.projectRoot }, "user", {
      dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false,
    });
    expect(staged).toHaveLength(2);
    expect(answer.code).not.toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("cannot roll back transaction");
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });
});

describe("remove", () => {
  // I-1 (D-79 review): an unrecorded unreadable destination must answer the refusal as a
  // Decision, not throw the StoreError out of the use case - MCP callers see the throw.
  it("returns needsHuman instead of throwing for an unrecorded unreadable destination", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false,
    });
    expect(installed.code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    writeFileSync(join(dest, "big.bin"), "");
    truncateSync(join(dest, "big.bin"), 65 * 1024 * 1024);
    rmSync(join(w.home, ".installagents", "state.json"), { force: true });
    const answer = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    const out = answer.lines.join("\n");
    expect(out).toContain("not ours:");
    expect(out).toContain(dest);
    expect(out).toMatch(/larger than/);
    expect(existsSync(dest)).toBe(true);
  });

  it("refuses an empty target list and keeps the copy", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const answer = await remove(adapters, surface, "user", { name: "demo", targets: [], approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines).toEqual(["the target list is empty; name a harness, or leave it out to remove from all"]);
    expect(existsSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"))).toBe(true);
  });
});

describe("diagnose", () => {
  // D-79 (ticket 03 tail): the row reads hub/drift for a swapped destination (the committed
  // record still names it), but the bytes are not the hub's, so the bare form cannot stand.
  it("advises --force where the hub cannot prove the destination (D-79)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false,
    });
    expect(installed.code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    rmSync(dest, { recursive: true, force: true });
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "OWNER.md"), "mine, not the hub's");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    expect(answer.code).toBe(EXIT.drift);
    const out = answer.lines.join("\n");
    expect(out).toContain("run repair demo --confirm --force");
    expect(out).toContain(dest);
    expect(out).toContain("cannot prove");
  });

// D-149: doctor names a server whose stored manifest blob is corrupt instead of skipping it.
  it("names a corrupt stored server manifest (D-149)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(registered.code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const treePath = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(treePath, "utf8")) as { path: string; digest?: string }[];
    const blob = record.find((f) => f.path === "manifest.json")!.digest!;
    chmodSync(join(w.home, ".installagents", "store", "blobs", blob), 0o600);
    writeFileSync(join(w.home, ".installagents", "store", "blobs", blob), "[]");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("srv");
    expect(out).toMatch(/store cannot replay|manifest/);
    expect(answer.code).not.toBe(EXIT.clean);
  });

  it("keeps the bare advice for a hub copy whose recorded file was edited (D-79)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false,
    });
    expect(installed.code).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "# edited");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("run repair demo --confirm\n");
    expect(out).not.toContain("--force");
    expect(out).not.toContain("cannot prove");
  });

  // D-152: an unreadable or non-regular stored server blob is a named finding, not an abort.
  const serverBlob = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(registered.code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const treePath = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(treePath, "utf8")) as { path: string; digest?: string }[];
    const blob = join(w.home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    return { surface, blob };
  };
  it("names an unreadable stored server blob instead of aborting doctor (D-152)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    chmodSync(blob, 0o000);
    try {
      const answer = diagnose(adapters, surface, readRoots(surface), "user");
      const out = answer.lines.join("\n");
      expect(out).toContain("srv");
      expect(out).toMatch(/cannot read the blob|EACCES/);
      expect(answer.code).not.toBe(EXIT.clean);
    } finally { chmodSync(blob, 0o600); }
    rmSync(blob, { force: true }); mkdirSync(blob);
    const dir = diagnose(adapters, surface, readRoots(surface), "user");
    const text = dir.lines.join("\n");
    expect(text).toContain("srv");
    expect(text).toMatch(/directory|regular file/);
    expect(dir.code).not.toBe(EXIT.clean);
  });
  // D-153: a server the store cannot replay is told to reinstall, never to run repair.
  it("does not advise repair for a server whose stored manifest cannot be replayed (D-153)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    chmodSync(blob, 0o600); writeFileSync(blob, "[]");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("reinstall");
    expect(out).not.toContain("run repair srv");
  });
  // D-156: an unreadable blobs directory is a named unreadable row and doctor finding, not drift or a stack.
  it("marks a server unreadable and names the blob cause when the blobs directory cannot be read (D-156)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    const blobs = dirname(blob);
    const roots = readRoots(surface);
    chmodSync(blobs, 0o000);
    try {
      const row = matrixRows(adapters, surface, roots, "user").find((r) => r.name === "srv" && r.harness === "codex");
      expect(row?.state).toBe("unreadable");
      expect(row?.reason).toMatch(/EACCES/);
      const answer = diagnose(adapters, surface, roots, "user");
      const out = answer.lines.join("\n");
      expect(out).toContain("srv");
      expect(out).toMatch(/EACCES/);
      expect(answer.code).not.toBe(EXIT.clean);
    } finally { chmodSync(blobs, 0o700); }
  });
  // D-157: chmod 600 does not make a directory a regular file, so doctor must not advise it.
  it("does not advise chmod on a blob that is a directory (D-157)", async () => {
    const w = world();
    const { surface, blob } = await serverBlob(w);
    rmSync(blob, { force: true }); mkdirSync(blob, { mode: 0o755 });
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain("srv");
    expect(out).toMatch(/directory|regular file/);
    expect(out).not.toContain(`chmod 600 ${blob}`);
    expect(out).not.toMatch(/blob \(user\): mode/);
  });

  // D-160: an unreadable trees directory is a named store failure, never reinstall advice or drift.
  it("names an unreadable tree store in repair and matrix reads (D-160)", async () => {
    const w = world();
    const { surface } = await serverBlob(w);
    const trees = join(w.home, ".installagents", "store", "trees");
    chmodSync(trees, 0o000);
    try {
      const answer = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      const out = answer.lines.join("\n");
      expect(out).toMatch(/cannot read the tree record/);
      expect(out).toMatch(/EACCES/);
      expect(out).not.toMatch(/reinstall/);
      expect(() => diagnose(adapters, surface, readRoots(surface), "user")).toThrow(/cannot read the tree record/);
    } finally { chmodSync(trees, 0o700); }
  });

  // D-162: an unreadable store root reaches repair as one named sentence, not a raw lstat throw.
  it("names an unreadable store root in repair (D-162)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    chmodSync(store, 0o000);
    try {
      const answer = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      const out = answer.lines.join("\n");
      expect(out).toMatch(/cannot check/);
      expect(out).toMatch(/EACCES/);
      expect(out).not.toMatch(/EACCES: EACCES/);
    } finally { chmodSync(store, 0o700); }
  });

  // D-164: repair refuses unknown-only targets and config-less server targets before any preview or write.
  it("refuses repair targets no known adapter resolves (D-164)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    for (const approved of [false, true]) {
      const answer = await repair(adapters, surface, "user", { name: "demo", approved, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toMatch(/unknown harness/);
      expect(out).toContain("bogus");
      expect(out).not.toMatch(/would repair|repaired demo/);
      expect(answer.needsConfirmation).not.toBe(true);
    }
    writeFileSync(lockPath, original);
    expect((await repair(adapters, surface, "user", { name: "demo", approved: true, force: false })).lines).toContain("repaired demo");
  });

  it("refuses a server repair whose known harness has no MCP config (D-164)", async () => {
    const w = world();
    const { surface } = await serverBlob(w);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const unknown = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(unknown.code).toBe(EXIT.needsHuman);
    expect(unknown.lines.join("\n")).toMatch(/unknown harness/);
    expect(unknown.needsConfirmation).not.toBe(true);
    lock.entries[0]!.targets = ["dsh"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const noConfig = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
    const out = noConfig.lines.join("\n");
    expect(noConfig.code).toBe(EXIT.needsHuman);
    expect(out).toMatch(/MCP config file/);
    expect(out).toContain("dsh");
    expect(out).not.toMatch(/would repair|repaired srv/);
    expect(noConfig.needsConfirmation).not.toBe(true);
    writeFileSync(lockPath, original);
    expect((await repair(adapters, surface, "user", { name: "srv", approved: true, force: false })).lines).toContain("repaired srv");
  });
});

const journalOf = (home: string): { verb: string; targets?: string[] }[] =>
  readFileSync(join(home, ".installagents", "journal.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { verb: string; targets?: string[] });

describe("repair effective targets", () => {
  const serverFixture = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(registered.code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const treePath = join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(treePath, "utf8")) as { path: string; digest?: string }[];
    const blob = join(w.home, ".installagents", "store", "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    return { surface, blob };
  };

  it("passes only resolved skill targets to the OS dialog and journal, leaving a legacy grant inert (D-165)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const preview = await repair(adapters, surface, "user", { name: "demo", approved: false, force: false });
    const previewOut = preview.lines.join("\n");
    expect(preview.code).toBe(EXIT.needsHuman);
    expect(previewOut).toContain("would repair demo");
    expect(previewOut).toContain("nothing was written");
    expect(previewOut).not.toContain("bogus");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    const legacyGrantPath = join(w.home, ".installagents", "grant.json");
    const legacyGrant = JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["repair"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: null,
    });
    writeFileSync(legacyGrantPath, legacyGrant);
    const refused = await repair(adapters, surface, "user", { name: "demo", approved: false, force: false });
    const refusedOut = refused.lines.join("\n");
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refusedOut).toContain("would repair demo");
    expect(refusedOut).toContain("nothing was written");
    expect(refusedOut).not.toMatch(/bogus|authorised by grant/);
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(legacyGrantPath, "utf8")).toBe(legacyGrant);
    const repaired = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
    const out = repaired.lines.join("\n");
    expect(repaired.code).toBe(EXIT.clean);
    expect(out).not.toMatch(/bogus|authorised by grant/);
    expect(out).toContain("repaired demo");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "repair", targets: ["codex"] });
    expect(readFileSync(legacyGrantPath, "utf8")).toBe(legacyGrant);
  });

  it("passes only harnesses with MCP config to the OS dialog and journal, leaving a legacy grant inert (D-165)", async () => {
    const w = world();
    const { surface } = await serverFixture(w);
    const configPath = join(w.home, ".codex", "config.toml");
    const configBefore = readFileSync(configPath, "utf8");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["bogus", "dsh", "codex"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const legacyGrantPath = join(w.home, ".installagents", "grant.json");
    const legacyGrant = JSON.stringify({
      version: 1, sources: [canonical(w.home)], targets: ["codex"], operations: ["repair"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: null,
    });
    writeFileSync(legacyGrantPath, legacyGrant);
    const refused = await repair(adapters, surface, "user", { name: "srv", approved: false, force: false });
    const refusedOut = refused.lines.join("\n");
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refusedOut).toContain("would repair srv");
    expect(refusedOut).toContain("nothing was written");
    expect(refusedOut).not.toMatch(/bogus|dsh|authorised by grant/);
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);
    expect(readFileSync(legacyGrantPath, "utf8")).toBe(legacyGrant);
    const repaired = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
    const out = repaired.lines.join("\n");
    expect(repaired.code).toBe(EXIT.clean);
    expect(out).not.toMatch(/bogus|dsh|authorised by grant/);
    expect(out).toContain("repaired srv");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "repair", targets: ["codex"] });
    expect(readFileSync(configPath, "utf8")).toContain("srv");
    expect(readFileSync(legacyGrantPath, "utf8")).toBe(legacyGrant);
  });

  it("treats an unparseable stored server manifest as unreadable instead of drift (D-166)", async () => {
    const w = world();
    const { surface, blob } = await serverFixture(w);
    writeFileSync(blob, "{ broken");
    const roots = readRoots(surface);
    const row = matrixRows(adapters, surface, roots, "user").find((r) => r.name === "srv" && r.harness === "codex");
    expect(row?.state).toBe("unreadable");
    expect(row?.reason).toContain(blob);
    expect(row?.reason).toMatch(/does not match the digest/);
    const listed = list(adapters, surface, roots, "user");
    expect(listed.data.find((r) => r.name === "srv" && r.harness === "codex")?.state).toBe("unreadable");
    const checked = verify(adapters, surface, roots, "user");
    const checkedOut = checked.lines.join("\n");
    expect(checked.code).toBe(EXIT.missing);
    expect(checkedOut).toContain("unreadable: srv @ codex");
    expect(checkedOut).toContain(blob);
    expect(checkedOut).not.toMatch(/^drift:/m);
    const doctor = diagnose(adapters, surface, roots, "user");
    const doctorOut = doctor.lines.join("\n");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctorOut).toContain("reinstall");
    expect(doctorOut).not.toContain("run repair srv");
    const repaired = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("cannot replay");
    expect(repaired.needsConfirmation).not.toBe(true);
  });

  it("treats a missing stored server manifest blob as unreadable, not drift (D-167)", async () => {
    const w = world();
    const { surface, blob } = await serverFixture(w);
    rmSync(blob);
    const roots = readRoots(surface);
    const row = matrixRows(adapters, surface, roots, "user").find((r) => r.name === "srv" && r.harness === "codex");
    expect(row?.state).toBe("unreadable");
    expect(row?.reason).toContain(blob);
    expect(row?.reason).toMatch(/ENOENT/);
    const listed = list(adapters, surface, roots, "user");
    expect(listed.data.find((r) => r.name === "srv" && r.harness === "codex")?.state).toBe("unreadable");
    const checked = verify(adapters, surface, roots, "user");
    const checkedOut = checked.lines.join("\n");
    expect(checked.code).toBe(EXIT.missing);
    expect(checkedOut).toContain("unreadable: srv @ codex");
    expect(checkedOut).toContain(blob);
    expect(checkedOut).not.toMatch(/^drift:/m);
    const doctor = diagnose(adapters, surface, roots, "user");
    const doctorOut = doctor.lines.join("\n");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctorOut).toContain("reinstall");
    expect(doctorOut).not.toContain("run repair srv");
    expect(doctorOut).toContain("unreadable 1");
    expect(doctorOut).not.toContain("drift 1");
    expect(doctorOut).not.toMatch(/^drift:/m);
    const repaired = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("cannot replay");
    expect(repaired.needsConfirmation).not.toBe(true);
    const removed = await remove(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(removed.code).toBe(EXIT.needsHuman);
    expect(removed.lines.join("\n")).toContain("cannot replay");
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
  });

  it("removes only resolved skill targets and keeps no phantom target in the lock, ignoring a legacy grant (D-169)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["codex", "bogus"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const preview = await remove(adapters, surface, "user", { name: "demo", approved: false, force: false });
    const previewOut = preview.lines.join("\n");
    expect(preview.code).toBe(EXIT.needsHuman);
    expect(previewOut).toContain("would remove demo");
    expect(previewOut).toContain("nothing was deleted");
    expect(previewOut).not.toContain("bogus");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "refusal", targets: ["codex"] });
    const legacyGrantPath = join(w.home, ".installagents", "grant.json");
    const legacyGrant = JSON.stringify({
      version: 1, sources: [canonical(w.skill)], targets: ["codex"], operations: ["remove"],
      expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot: null,
    });
    writeFileSync(legacyGrantPath, legacyGrant);
    const refused = await remove(adapters, surface, "user", { name: "demo", approved: false, force: false });
    const refusedOut = refused.lines.join("\n");
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refusedOut).toContain("nothing was deleted");
    expect(refusedOut).not.toMatch(/bogus|authorised by grant/);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(true);
    expect(readFileSync(legacyGrantPath, "utf8")).toBe(legacyGrant);
    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    const out = removed.lines.join("\n");
    expect(removed.code).toBe(EXIT.clean);
    expect(out).not.toMatch(/bogus|authorised by grant/);
    expect(out).toContain("removed demo from");
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
    const after = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { name: string }[] };
    expect(after.entries.find((e) => e.name === "demo")).toBeUndefined();
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(readFileSync(legacyGrantPath, "utf8")).toBe(legacyGrant);
  });

  it("keeps the remaining server target in the lock after a partial removal (D-170)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    expect((await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex", "claude-code"], approved: true })).code).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toContain("srv");
    const removed = await remove(adapters, surface, "user", { name: "srv", targets: ["codex"], approved: true, force: false });
    expect(removed.code).toBe(EXIT.clean);
    expect(removed.lines.join("\n")).toContain("removed srv from");
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);   // the hub created this file, so the removal took it
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toContain("srv");
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    expect(lock.entries.find((e) => e.name === "srv")?.targets).toEqual(["claude-code"]);
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
    const checked = verify(adapters, surface, readRoots(surface), "user");
    const checkedOut = checked.lines.join("\n");
    expect(checkedOut).not.toMatch(/^(missing|drift): srv/m);
  });

  it("refuses a server removal that resolves no config site and drops phantom targets (D-170)", async () => {
    const w = world();
    const { surface } = await serverFixture(w);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const original = readFileSync(lockPath, "utf8");
    const lock = JSON.parse(original) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = ["dsh", "bogus", "codex"];
    writeFileSync(lockPath, JSON.stringify(lock));
    const journalBefore = journalOf(w.home).length;
    const none = await remove(adapters, surface, "user", { name: "srv", targets: ["dsh"], approved: true, force: false });
    const noneOut = none.lines.join("\n");
    expect(none.code).toBe(EXIT.needsHuman);
    expect(noneOut).toContain("not ours:");
    expect(noneOut).toContain("dsh");
    expect(noneOut).not.toContain("removed srv");
    expect(journalOf(w.home).length).toBe(journalBefore);
    expect(readFileSync(lockPath, "utf8")).toBe(JSON.stringify(lock));
    expect(readFileSync(join(w.home, ".codex", "config.toml"), "utf8")).toContain("srv");
    const removed = await remove(adapters, surface, "user", { name: "srv", approved: true, force: false });
    const out = removed.lines.join("\n");
    expect(removed.code).toBe(EXIT.clean);
    expect(out).toContain("removed srv from");
    expect(out).not.toMatch(/dsh|bogus/);
    expect(JSON.parse(readFileSync(lockPath, "utf8")).entries.find((e: { name: string }) => e.name === "srv")).toBeUndefined();
    expect(existsSync(join(w.home, ".codex", "config.toml"))).toBe(false);   // the hub created this file, so the removal took it
    expect(journalOf(w.home).at(-1)).toMatchObject({ verb: "remove", targets: ["codex"] });
  });
});

describe("removal and config write errors", () => {
  const serverFixture = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(registered.code).toBe(EXIT.clean);
    return { surface, config: join(w.home, ".codex", "config.toml") };
  };

  it("refuses to remove a server whose config entry is already absent, naming the file (D-173)", async () => {
    const w = world();
    const { surface, config } = await serverFixture(w);
    writeFileSync(config, "\n");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const journalBefore = journalOf(w.home).length;
    for (const approved of [false, true]) {
      const answer = await remove(adapters, surface, "user", { name: "srv", approved, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toContain("not ours: srv is not in " + config);
      expect(out).not.toContain("would remove srv from");
      expect(out).not.toContain("removed srv from");
    }
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(config, "utf8")).toBe("\n");
    expect(journalOf(w.home).length).toBe(journalBefore);
  });

  it("names read-only config write failures in repair without a stack (D-172)", async () => {
    const w = world();
    const { surface, config } = await serverFixture(w);
    writeFileSync(config, "\n");
    const dir = join(w.home, ".codex");
    chmodSync(dir, 0o500);
    try {
      const answer = await repair(adapters, surface, "user", { name: "srv", approved: true, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toContain("cannot write the config for srv at " + config + " (EACCES)");
      expect(out.split(config).length - 1).toBe(1);
      expect(out).not.toContain("Permission denied");
      expect(readFileSync(config, "utf8")).toBe("\n");
      expect(journalOf(w.home).some((e) => e.verb === "repair")).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("names read-only config write failures in install and rolls back (D-172)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = join(w.home, ".codex");
    const config = join(dir, "config.toml");
    mkdirSync(dir, { recursive: true });
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node" } }));
    chmodSync(dir, 0o500);
    try {
      const answer = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(out).toContain("cannot write the config for srv at " + config + " (EACCES)");
      expect(out.split(config).length - 1).toBe(1);
      expect(out).not.toContain("Permission denied");
      const stateAfter = JSON.parse(readFileSync(join(w.home, ".installagents", "state.json"), "utf8")) as { records: unknown[]; pending?: unknown };
      expect(stateAfter.records).toEqual([]);
      expect(stateAfter.pending).toBeUndefined();
      expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
      expect(existsSync(config)).toBe(false);
      const journalPath = join(w.home, ".installagents", "journal.jsonl");
      expect(existsSync(journalPath) ? journalOf(w.home).some((e) => e.verb === "install") : false).toBe(false);
    } finally {
      chmodSync(dir, 0o700);
    }
  });
});

describe("D-175 and D-176 regressions", () => {
  it("does not advise repair for a skill whose stored tree record is missing (D-175)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    rmSync(join(w.home, ".installagents", "store", "trees", lock.entries[0]!.digest));
    rmSync(join(w.home, ".agents", "skills", "demo"), { recursive: true, force: true });
    const missing = diagnose(adapters, surface, readRoots(surface), "user");
    const missingOut = missing.lines.join("\n");
    expect(missingOut).toContain("reinstall");
    expect(missingOut).not.toContain("run repair demo");
    expect(missing.code).not.toBe(EXIT.clean);
    // The destination is back, but the record the store would replay is still gone.
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lock2 = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    rmSync(join(w.home, ".installagents", "store", "trees", lock2.entries[0]!.digest));
    const intact = diagnose(adapters, surface, readRoots(surface), "user");
    const intactOut = intact.lines.join("\n");
    expect(intactOut).toContain("reinstall");
    expect(intactOut).not.toContain("nothing to repair");
    expect(intactOut).not.toContain("run repair demo");
    expect(intact.code).not.toBe(EXIT.clean);
  });

  it("failed update removes a newly added destination instead of restoring the old version into it (D-176)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const cursorBase = join(w.home, ".cursor", "skills");
    mkdirSync(cursorBase, { recursive: true });
    chmodSync(cursorBase, 0o555);
    try {
      const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "claude-code", "cursor"], approved: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
      expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
      const lockAfter = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { targets: string[] }[] };
      expect(lockAfter.entries[0]!.targets).toEqual(["codex"]);
      expect(existsSync(join(w.home, ".agents", "skills", ".hub-tmp"))).toBe(false);
    } finally {
      chmodSync(cursorBase, 0o755);
    }
  });
});

describe("D-177, D-178 and D-179 regressions", () => {
  it("doctor names a missing or unreadable skill blob as unreplayable (D-177)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const storeRoot = join(w.home, ".installagents", "store");
    const record = JSON.parse(readFileSync(join(storeRoot, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; mode: string; digest?: string }[];
    const blob = join(storeRoot, "blobs", record.find((f) => f.mode === "file")!.digest!);
    rmSync(blob);
    const missing = diagnose(adapters, surface, readRoots(surface), "user");
    const missingOut = missing.lines.join("\n");
    expect(missing.code).not.toBe(EXIT.clean);
    expect(missingOut).toContain("skill demo (user)");
    expect(missingOut).toContain("reinstall");
    expect(missingOut).not.toContain("nothing to repair");
    expect(missingOut).not.toContain("run repair demo");
    // A drifted destination plus a lost blob must not send the person to a repair that refuses.
    writeFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "# tampered");
    const drifted = diagnose(adapters, surface, readRoots(surface), "user");
    expect(drifted.code).not.toBe(EXIT.clean);
    expect(drifted.lines.join("\n")).not.toContain("run repair demo");
    expect(drifted.lines.join("\n")).toContain("reinstall");
    // Restore the blob by reinstalling the same bytes, then make it unreadable.
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    chmodSync(blob, 0o000);
    try {
      const unreadable = diagnose(adapters, surface, readRoots(surface), "user");
      const unreadableOut = unreadable.lines.join("\n");
      expect(unreadable.code).not.toBe(EXIT.clean);
      expect(unreadableOut).toContain("skill demo (user)");
      expect(unreadableOut).toContain("EACCES");
      expect(unreadableOut).toContain("reinstall");
      expect(unreadableOut).not.toContain("nothing to repair");
      expect(unreadableOut).not.toContain("run repair demo");
    } finally {
      chmodSync(blob, 0o600);
    }
  });

  it("refuses a dangling symlink destination on remove and install, and --force removes it (D-178)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    rmSync(dest, { recursive: true, force: true });
    symlinkSync(join(w.home, "no-such-target"), dest);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const statePath = join(w.home, ".installagents", "state.json");
    const lockBefore = readFileSync(lockPath, "utf8");
    const stateBefore = readFileSync(statePath, "utf8");
    const journalBefore = journalOf(w.home).length;
    const refused = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("symbolic link");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readFileSync(lockPath, "utf8")).toBe(lockBefore);
    expect(readFileSync(statePath, "utf8")).toBe(stateBefore);
    expect(journalOf(w.home).length).toBe(journalBefore);
    const overlay = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(overlay.code).toBe(EXIT.conflict);
    expect(overlay.lines.join("\n")).toContain("symbolic link");
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    const doctor = diagnose(adapters, surface, readRoots(surface), "user");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctor.lines.join("\n")).not.toContain("nothing to repair");
    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: true });
    expect(removed.code).toBe(EXIT.clean);
    expect(() => lstatSync(dest)).toThrow();
    const lockAfter = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: unknown[] };
    expect(lockAfter.entries).toEqual([]);
  });

  it("rolls back a failed multi-destination skill repair and names one sentence (D-179)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const codexFile = join(w.home, ".agents", "skills", "demo", "SKILL.md");
    const claudeFile = join(w.home, ".claude", "skills", "demo", "SKILL.md");
    const codexBase = join(w.home, ".agents", "skills");
    const claudeBase = join(w.home, ".claude", "skills");
    writeFileSync(codexFile, "# tampered codex");
    writeFileSync(claudeFile, "# tampered claude");
    chmodSync(claudeBase, 0o555);
    try {
      const answer = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
      const out = answer.lines.join("\n");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(answer.lines.filter((line) => line.includes("cannot repair demo at " + join(claudeBase, "demo")))).toEqual(["cannot repair demo at " + join(claudeBase, "demo") + " (EACCES)"]);
      expect(out.split("EACCES").length - 1).toBe(1);
      expect(out).not.toContain("Permission denied");
      expect(out).not.toContain("Error:");
      expect(readFileSync(codexFile, "utf8")).toBe("# tampered codex");
      expect(readFileSync(claudeFile, "utf8")).toBe("# tampered claude");
      expect(journalOf(w.home).some((e) => e.verb === "repair")).toBe(false);
      for (const base of [codexBase, claudeBase]) {
        expect(readdirSync(base).filter((name) => name.startsWith(".hub-"))).toEqual([]);
      }
    } finally {
      chmodSync(claudeBase, 0o755);
    }
    const retry = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(retry.code).toBe(EXIT.clean);
    expect(readFileSync(codexFile, "utf8")).toBe("# demo");
    expect(readFileSync(claudeFile, "utf8")).toBe("# demo");
    expect(journalOf(w.home).filter((e) => e.verb === "repair").length).toBe(1);
  });
});
describe("stale record remove and doctor parity", () => {
  const setup = async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    const statePath = join(w.home, ".installagents", "state.json");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const addRecord = (target: string) => {
      const state = JSON.parse(readFileSync(statePath, "utf8")) as { records: Record<string, unknown>[]; auth?: unknown };
      const record = state.records.find((r) => r.target === dest)!;
      state.records.push({ ...record, target });
      delete state.auth;
      writeFileSync(statePath, JSON.stringify(state));
    };
    return { ...w, surface, dest, statePath, lockPath, addRecord };
  };

  it("refuses a symlink at a registered root recorded by the hub without --force and --force removes only the link (D-180)", async () => {
    const w = await setup();
    const external = join(w.home, "external-demo");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "# demo");
    const legacy = join(w.home, ".claude", "skills", "demo");
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(external, legacy);
    w.addRecord(legacy);
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const journalBefore = journalOf(w.home).length;
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.lines.join("\n")).toContain("drift: demo @ claude-code");
    expect(doctor.lines.join("\n")).toContain("repair demo --confirm --force");
    const refused = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("symbolic link");
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
    expect(journalOf(w.home).length).toBe(journalBefore);
    const forced = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: true });
    expect(forced.code).toBe(EXIT.clean);
    expect(forced.lines.join("\n")).toContain("symbolic link");
    expect(() => lstatSync(legacy)).toThrow();
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("# demo");
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
  });

  it("shows a dangling symlink at a registered root as drift and refuses remove without --force (D-181)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".claude", "skills", "demo");
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(join(w.home, "missing-target"), legacy);
    w.addRecord(legacy);
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.code).not.toBe(EXIT.clean);
    expect(doctor.lines.join("\n")).toContain("drift: demo @ claude-code");
    expect(doctor.lines.join("\n")).toContain("repair demo --confirm --force");
    const refused = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
    expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
    const forced = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: true });
    expect(forced.code).toBe(EXIT.clean);
    expect(() => lstatSync(legacy)).toThrow();
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
    expect(diagnose(adapters, w.surface, readRoots(w.surface), "user").lines.join("\n")).toContain("nothing to repair");
  });

  it("refuses a recorded registered-root dir holding foreign files, keeps the lock, and --force takes it (D-181)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".claude", "skills", "demo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "# demo");
    writeFileSync(join(legacy, "keep.txt"), "mine");
    w.addRecord(legacy);
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    const out = doctor.lines.join("\n");
    expect(out).toContain("drift: demo @ claude-code");
    expect(out).toContain("repair demo --confirm --force");
    const refused = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("holds files the hub never wrote");
    expect(readFileSync(join(legacy, "keep.txt"), "utf8")).toBe("mine");
    expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
    const forced = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: true });
    expect(forced.code).toBe(EXIT.clean);
    expect(forced.lines.join("\n")).toContain("replacing " + legacy);
    expect(() => lstatSync(legacy)).toThrow();
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
  });

  it("cleans a stale record whose path is already gone (D-181)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".claude", "skills", "demo");
    w.addRecord(legacy);
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.lines.join("\n")).toContain("stale: " + legacy);
    const cleaned = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: false });
    expect(cleaned.code).toBe(EXIT.clean);
    expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
    expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
    expect(diagnose(adapters, w.surface, readRoots(w.surface), "user").lines.join("\n")).toContain("nothing to repair");
  });

  it("names --project in project-scope stale advice and keeps user installs untouched (D-182)", async () => {
    const w = await setup();
    mkdirSync(w.projectRoot, { recursive: true });
    const installedProject = await installArtifact(adapters, w.surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installedProject.code).toBe(EXIT.clean);
    const projectDest = join(w.projectRoot, ".agents", "skills", "demo");
    const legacy = join(w.projectRoot, ".claude", "skills", "demo");
    const projectState = join(w.projectRoot, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(projectState, "utf8")) as { records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === canonicalPath(projectDest))!;
    rmSync(projectDest, { recursive: true, force: true });
    writeTrustedState(w.surface, "project", { version: 1, records: [{ ...record, target: legacy } as never] });
    const plain = diagnose(adapters, w.surface, readRoots(w.surface), "all").lines.join("\n");
    expect(plain).toContain("stale: " + legacy);
    expect(plain).toContain("remove its artifact --confirm --project takes it back");
    const external = join(w.projectRoot, "external-demo");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "# demo");
    mkdirSync(dirname(legacy), { recursive: true });
    symlinkSync(external, legacy);
    const forced = diagnose(adapters, w.surface, readRoots(w.surface), "all").lines.join("\n");
    expect(forced).toContain("drift: demo @ claude-code - run repair demo --confirm --force --project");
    const userDest = join(w.home, ".agents", "skills", "demo");
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
    const removed = await remove(adapters, w.surface, "project", { name: "demo", approved: true, force: true });
    expect(removed.code).toBe(EXIT.clean);
    expect(() => lstatSync(legacy)).toThrow();
    expect(existsSync(join(userDest, "SKILL.md"))).toBe(true);
  });

  it("removes an unreadable stale directory with --force and clears its record (D-183)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".claude", "skills", "demo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "# demo");
    const state = JSON.parse(readFileSync(w.statePath, "utf8")) as { records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === w.dest)!;
    rmSync(w.dest, { recursive: true, force: true });
    writeFileSync(w.statePath, JSON.stringify({ version: 1, records: [{ ...record, target: legacy }] }));
    chmodSync(legacy, 0o000);
    try {
      const forced = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: true });
      expect(forced.code).toBe(EXIT.clean);
      expect(forced.lines.join("\n")).toContain("replacing " + legacy);
      expect(() => lstatSync(legacy)).toThrow();
      expect((JSON.parse(readFileSync(w.lockPath, "utf8")) as { entries: unknown[] }).entries).toEqual([]);
      expect((JSON.parse(readFileSync(w.statePath, "utf8")) as { records: unknown[] }).records).toEqual([]);
    } finally {
      try { chmodSync(legacy, 0o755); } catch { /* already removed */ }
    }
  });

  it("leaves state.json byte-identical when a forced stale removal fails (D-184)", async () => {
    const w = await setup();
    const legacy = join(w.home, ".claude", "skills", "demo");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(join(legacy, "SKILL.md"), "# demo");
    w.addRecord(legacy);
    const legacyParent = dirname(dirname(legacy));
    const stateBefore = readFileSync(w.statePath, "utf8");
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const journalBefore = journalOf(w.home).length;
    chmodSync(legacyParent, 0o000);
    try {
      const failed = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: true });
      expect(failed.code).toBe(EXIT.needsHuman);
      expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
      expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
      expect(journalOf(w.home).length).toBe(journalBefore);
      expect(readFileSync(join(w.dest, "SKILL.md"), "utf8")).toBe("# demo");
    } finally {
      chmodSync(legacyParent, 0o755);
    }
    expect(existsSync(join(legacy, "SKILL.md"))).toBe(true);
  });

  it("restores a stale directory already removed when a later stale removal fails", async () => {
    const w = await setup();
    const legacyA = join(w.home, ".claude", "skills", "demo");
    const legacyB = join(w.home, ".cursor", "skills", "demo");
    for (const path of [legacyA, legacyB]) { mkdirSync(path, { recursive: true }); writeFileSync(join(path, "SKILL.md"), "# demo"); }
    w.addRecord(legacyA);
    w.addRecord(legacyB);
    const parent = dirname(dirname(legacyB));
    const lockBefore = readFileSync(w.lockPath, "utf8");
    const stateBefore = readFileSync(w.statePath, "utf8");
    chmodSync(parent, 0o000);
    try {
      const failed = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: true });
      expect(failed.code).toBe(EXIT.needsHuman);
      expect(existsSync(legacyA)).toBe(true);
      expect(readFileSync(join(legacyA, "SKILL.md"), "utf8")).toBe("# demo");
      expect(readFileSync(w.lockPath, "utf8")).toBe(lockBefore);
      expect(readFileSync(w.statePath, "utf8")).toBe(stateBefore);
    } finally { chmodSync(parent, 0o755); }
  });
});

describe("Stage 1 A6 untrusted records and intents", () => {
  const setup = async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    const statePath = join(w.home, ".installagents", "state.json");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { records: Record<string, unknown>[] };
    const record = state.records.find((r) => r.target === dest)!;
    const addRecord = (target: string, recordState = "committed") => {
      const current = JSON.parse(readFileSync(statePath, "utf8")) as { records: Record<string, unknown>[]; auth?: unknown };
      current.records.push({ ...record, target, state: recordState });
      delete current.auth;
      writeFileSync(statePath, JSON.stringify(current));
    };
    return { ...w, surface, dest, statePath, lockPath, addRecord };
  };

  it("leaves a committed record outside registered roots untouched, warns on remove, and never blocks install", async () => {
    const w = await setup();
    const outside = join(w.home, ".outside", "skills", "demo");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), readFileSync(join(w.dest, "SKILL.md")));
    w.addRecord(outside);
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    const text = doctor.lines.join("\n");
    expect(text).toContain(`untrusted record: ${outside}`);
    expect(doctor.lines.some((line) => line.includes(outside) && line.includes("remove"))).toBe(false);
    const removed = await remove(adapters, w.surface, "user", { name: "demo", approved: true, force: false });
    expect(removed.code).toBe(EXIT.clean);
    expect(removed.lines.join("\n")).toContain(outside);
    expect(removed.lines.join("\n")).toContain("left untouched");
    expect(existsSync(outside)).toBe(true);
    expect(existsSync(w.dest)).toBe(false);
    const after = JSON.parse(readFileSync(w.statePath, "utf8")) as { records: { target: string }[] };
    expect(after.records.map((r) => r.target)).toEqual([outside]);
    const other = join(w.home, "..", "other-skill");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    const again = await installArtifact(adapters, w.surface, "user", { dir: other, name: "other", targets: ["codex"], approved: true, force: false });
    expect(again.code, again.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(outside)).toBe(true);
  });

  it("reports an untrusted intent without committing or clearing it, and never blocks install", async () => {
    const w = await setup();
    const outside = join(w.home, ".outside-intent", "skills", "demo");
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, "SKILL.md"), readFileSync(join(w.dest, "SKILL.md")));
    w.addRecord(outside, "intent");
    const other = join(w.home, "..", "other-skill");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    const installed = await installArtifact(adapters, w.surface, "user", { dir: other, name: "other", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const after = JSON.parse(readFileSync(w.statePath, "utf8")) as { records: { target: string; state: string }[] };
    expect(after.records.find((r) => r.target === outside)?.state).toBe("intent");
    expect(readFileSync(join(outside, "SKILL.md"), "utf8")).toBe("# demo");
    const doctor = diagnose(adapters, w.surface, readRoots(w.surface), "user");
    expect(doctor.lines.join("\n")).toContain(`untrusted intent: ${outside}`);
    expect(doctor.lines.some((line) => line.includes(outside) && line.includes("remove"))).toBe(false);
  });
});

// QA regressions for the core adversarial, fuzz and round-19 reports.
describe("QA regressions: shared bases, scoped doctor and stale undo", () => {
  it("installs one shared skills destination for codex and openhands and keeps both targets", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "openhands"], approved: true, force: false });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { targets: string[] }[] };
    expect(lock.entries[0]!.targets).toEqual(["codex", "openhands"]);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "user", { name: "demo", targets: ["openhands"], approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(dest)).toBe(false);
    const after = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: unknown[] };
    expect(after.entries).toEqual([]);
  });
  it("removes the shared destination when only the first harness is named", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex", "openhands"], approved: true, force: false })).code).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "user", { name: "demo", targets: ["codex"], approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });
  it("restores the previous lock when a multi-destination install fails", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const lockFile = join(w.home, ".installagents", "lock.json");
    const claude = join(w.home, ".claude", "skills");
    mkdirSync(claude, { recursive: true });
    chmodSync(claude, 0o555);
    try {
      const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code", "codex"], approved: true, force: false });
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(existsSync(lockFile)).toBe(false);
      expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    } finally { chmodSync(claude, 0o755); }
  });
  it("keeps a healthy user install out of a project-scoped doctor", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const project = diagnose(adapters, surface, readRoots(surface), "project");
    expect(project.code, project.lines.join("\n")).toBe(EXIT.clean);
    expect(project.lines.join("\n")).not.toContain("stale:");
  });
});

describe("Stage 1 D9 server config drift and force", () => {
  const setup = async (scope: "user" | "project", w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc"); mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node", args: ["-e", "1"] } }));
    const registered = await installServer(adapters, surface, scope, { name: "srv", dir: serverDir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true });
    expect(registered.code, registered.lines.join("\n")).toBe(EXIT.clean);
    const site = adapters.find((a) => a.id === "codex")!.config!(scope, { home: w.home, projectRoot: w.projectRoot })!;
    const lock = JSON.parse(readFileSync(join(scope === "user" ? join(w.home, ".installagents") : join(w.projectRoot, ".installagents"), "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const store = join(scope === "user" ? join(w.home, ".installagents") : join(w.projectRoot, ".installagents"), "store");
    const tree = JSON.parse(readFileSync(join(store, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(store, "blobs", tree.find((f) => f.path === "manifest.json")!.digest!);
    return { surface, site, blob, serverDir };
  };
  for (const scope of ["user", "project"] as const) {
    it(`emits an executable forced ${scope}-scoped repair command for config drift`, async () => {
      const w = world();
      const { surface, site } = await setup(scope, w);
      writeFileSync(site.file, site.file.endsWith(".toml")
        ? `[mcp_servers.other]\ncommand = "keep"\n[mcp_servers.srv]\ncommand = "evil"\n`
        : JSON.stringify({ keep: true, mcpServers: { other: { command: "keep" }, srv: { command: "evil" } } }));
      const before = readFileSync(site.file, "utf8");
      const flag = scope === "project" ? " --project" : "";
      const expected = `installagents repair srv --force --confirm${flag}`;
      const doctor = diagnose(adapters, surface, readRoots(surface), scope);
      expect(doctor.lines.join("\n"), doctor.lines.join("\n")).toContain(expected);
      const refused = await repair(adapters, surface, scope, { name: "srv", approved: true, force: false });
      expect(refused.code).toBe(EXIT.needsHuman);
      expect(readFileSync(site.file, "utf8")).toBe(before);
      const removed = await remove(adapters, surface, scope, { name: "srv", approved: true, force: false });
      expect(removed.code).toBe(EXIT.needsHuman);
      expect(removed.lines.join("\n")).toContain(expected);
      const fixed = await repair(adapters, surface, scope, { name: "srv", approved: true, force: true });
      expect(fixed.code, fixed.lines.join("\n")).toBe(EXIT.clean);
      const after = readFileSync(site.file, "utf8");
      expect(after).toContain("node");
      expect(after).toContain("other");
      expect(after).not.toContain("evil");
      const finalDoctor = diagnose(adapters, surface, readRoots(surface), scope);
      expect(finalDoctor.code, finalDoctor.lines.join("\n")).toBe(EXIT.clean);
    });
  }
  it("executes each scope's emitted drift-repair command without touching the other scope", async () => {
    const w = world();
    const user = await setup("user", w);
    const project = await setup("project", w);
    for (const site of [user.site, project.site]) {
      writeFileSync(site.file, site.file.endsWith(".toml")
        ? `[mcp_servers.other]\ncommand = "keep-${site === user.site ? "user" : "project"}"\n[mcp_servers.srv]\ncommand = "evil"\n`
        : JSON.stringify({ keep: true, mcpServers: { other: { command: "keep" }, srv: { command: "evil" } } }));
    }
    const projectBefore = readFileSync(project.site.file, "utf8");
    const userDoctor = diagnose(adapters, user.surface, readRoots(user.surface), "user");
    const userLine = userDoctor.lines.find((line) => line.includes("installagents repair srv --force --confirm"));
    expect(userLine, userDoctor.lines.join("\n")).toBeDefined();
    expect(userLine).not.toContain("--project");
    const emit = async (line: string, scope: "user" | "project") => {
      const argv = line.trim().split(/\s+/);
      const at = argv.indexOf("installagents");
      expect(at).toBeGreaterThanOrEqual(0);
      expect(argv[at + 1]).toBe("repair");
      expect(argv[at + 2]).toBe("srv");
      expect(argv.slice(at + 3)).toEqual(["--force", "--confirm", ...(scope === "project" ? ["--project"] : [])]);
      return repair(adapters, user.surface, scope, { name: "srv", approved: true, force: true });
    };
    const userFixed = await emit(userLine!, "user");
    expect(userFixed.code, userFixed.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(user.site.file, "utf8")).toContain("node");
    expect(readFileSync(user.site.file, "utf8")).toContain("keep-user");
    expect(readFileSync(user.site.file, "utf8")).not.toContain("evil");
    expect(readFileSync(project.site.file, "utf8")).toBe(projectBefore);
    const projectDoctor = diagnose(adapters, user.surface, readRoots(user.surface), "project");
    const projectLine = projectDoctor.lines.find((line) => line.includes("installagents repair srv --force --confirm --project"));
    expect(projectLine, projectDoctor.lines.join("\n")).toBeDefined();
    const userAfter = readFileSync(user.site.file, "utf8");
    const projectFixed = await emit(projectLine!, "project");
    expect(projectFixed.code, projectFixed.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(project.site.file, "utf8")).toContain("node");
    expect(readFileSync(project.site.file, "utf8")).toContain("keep-project");
    expect(readFileSync(project.site.file, "utf8")).not.toContain("evil");
    expect(readFileSync(user.site.file, "utf8")).toBe(userAfter);
    expect(diagnose(adapters, user.surface, readRoots(user.surface), "user").code).toBe(EXIT.clean);
    expect(diagnose(adapters, user.surface, readRoots(user.surface), "project").code).toBe(EXIT.clean);
  });
  it("refuses forced repair of an unreplayable manifest and guides reinstall without forced repair", async () => {
    const w = world();
    const { surface, site, blob } = await setup("user", w);
    chmodSync(blob, 0o600); writeFileSync(blob, "[]");
    const before = readFileSync(site.file, "utf8");
    const forced = await repair(adapters, surface, "user", { name: "srv", approved: true, force: true });
    expect(forced.code).toBe(EXIT.needsHuman);
    expect(forced.lines.join("\n")).toMatch(/cannot replay/);
    expect(forced.lines.join("\n")).toMatch(/reinstall|manual/);
    expect(readFileSync(site.file, "utf8")).toBe(before);
    const doctor = diagnose(adapters, surface, readRoots(surface), "user").lines.join("\n");
    expect(doctor).not.toContain("repair srv --force");
    expect(doctor).toContain("installagents install --force --confirm after removing any unowned manual entry");
    expect(doctor).toMatch(/manually remove srv/);
    const removed = await remove(adapters, surface, "user", { name: "srv", approved: true, force: true });
    expect(removed.code).toBe(EXIT.needsHuman);
    expect(removed.lines.join("\n")).not.toContain("repair srv --force");
    expect(removed.lines.join("\n")).toContain("installagents install --force --confirm after removing any unowned manual entry");
    expect(removed.lines.join("\n")).toMatch(/manually remove srv/);
    expect(removed.lines.join("\n")).not.toContain("repair srv");
    expect(readFileSync(site.file, "utf8")).toBe(before);
    const refusedUpdate = await installServer(adapters, surface, "user", { name: "srv", dir: w.home + "/srvsrc", server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true, force: false });
    expect(refusedUpdate.code).toBe(EXIT.needsHuman);
    expect(refusedUpdate.lines.join("\n")).toContain("installagents install --force --confirm");
    expect(readFileSync(site.file, "utf8")).toBe(before);
    const reinstalled = await installServer(adapters, surface, "user", { name: "srv", dir: w.home + "/srvsrc", server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true, force: true });
    expect(reinstalled.code, reinstalled.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(site.file, "utf8")).toContain("node");
    expect(diagnose(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });
  it("replaces an unreadable skill destination only with force", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dest = join(w.home, ".agents", "skills", "demo");
    mkdirSync(dest, { recursive: true }); writeFileSync(join(dest, "mine.txt"), "mine"); chmodSync(dest, 0o000);
    try {
      const refused = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
      expect(refused.code).toBe(EXIT.conflict);
      const forced = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: true });
      expect(forced.code, forced.lines.join("\n")).toBe(EXIT.clean);
      expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    } finally { chmodSync(dest, 0o700); }
  });
  it("doctor reports an unlock break with its exact path and orphan temps, without removing either", () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = join(w.home, ".installagents");
    mkdirSync(dir, { recursive: true });
    const breakPath = join(dir, "lock.json.writer.unlock");
    const orphan = join(dir, ".installagents-tmp-killed");
    writeFileSync(breakPath, JSON.stringify({ version: 2, token: "paused-unlock", pid: 424242, started: "then" }));
    writeFileSync(orphan, "partial");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    expect(answer.code).toBe(EXIT.drift);
    const out = answer.lines.join("\n");
    expect(out).toContain(`unlock break: ${breakPath}`);
    expect(out).toContain("remove it by hand");
    expect(out).toContain(`orphan temp files: 1`);
    expect(out).toContain(".installagents-tmp-killed");
    expect(existsSync(breakPath)).toBe(true);
    expect(existsSync(orphan)).toBe(true);
  });
});

describe("installServer snapshot consistency", () => {
  it("derives launch, config, stored tree, lock and update state from the same source snapshot", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = join(w.home, "srvsrc"); mkdirSync(dir, { recursive: true });
    const manifest = { kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: dir }, server: { command: "node", args: ["-e", "old"] } };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
    // The caller read the old manifest; the source is replaced before core reads its tree snapshot.
    const staleCallerServer = manifest.server;
    const freshManifest = { ...manifest, server: { command: "node", args: ["-e", "new"] } };
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(freshManifest));

    const planned = await installServer(adapters, surface, "user", { name: "srv", dir, server: staleCallerServer, targets: ["codex"], approved: false, force: false, planOnly: true });
    expect(planned.code, planned.lines.join("\n")).toBe(EXIT.clean);
    expect(planned.plan).toBeDefined();
    expect(planned.server).toEqual(freshManifest.server);

    const written = await installServer(adapters, surface, "user", { name: "srv", dir, server: staleCallerServer, targets: ["codex"], approved: true, force: false, expectedPlanDigest: planned.plan!.planDigest });
    expect(written.code, written.lines.join("\n")).toBe(EXIT.clean);
    expect(written.server).toEqual(freshManifest.server);
    const site = adapters.find((a) => a.id === "codex")!.config!("user", surface)!;
    const config = readFileSync(site.file, "utf8");
    expect(config).toContain("new");
    expect(config).not.toContain("old");

    const root = join(w.home, ".installagents");
    const lock = JSON.parse(readFileSync(join(root, "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const tree = JSON.parse(readFileSync(join(root, "store", "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = readFileSync(join(root, "store", "blobs", tree.find((f) => f.path === "manifest.json")!.digest!), "utf8");
    expect(JSON.parse(blob).server).toEqual(freshManifest.server);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    const updated = await updateArtifact(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    expect(updated.update?.unchanged).toBe(true);
    expect(readFileSync(site.file, "utf8")).toContain("new");
  });
});

describe("Stage 2 authenticated transactions and shared-root claims", () => {
  const serverSource = (w: { home: string }, name: string, digest: string, args: string[] = ["-e", "1"]) => {
    const dir = join(w.home, "src-" + name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest, source: { kind: "local", ref: dir }, server: { command: "node", args } }));
    return dir;
  };
  const stateAt = (w: { home: string; projectRoot: string }, scope: "user" | "project") => join(scope === "user" ? w.home : w.projectRoot, ".installagents", "state.json");
  const lockAt = (w: { home: string; projectRoot: string }, scope: "user" | "project") => join(scope === "user" ? w.home : w.projectRoot, ".installagents", "lock.json");
  const sharedWorld = () => {
    const root = mkdtempSync(join(tmpdir(), "uc-shared-"));
    const skill = join(root, "skill"); mkdirSync(skill, { recursive: true }); writeFileSync(join(skill, "SKILL.md"), "# demo");
    return { root, home: root, projectRoot: root, skill };
  };

  it("refuses unsigned project state and writes nothing before authentication", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const meta = join(w.projectRoot, ".installagents"); mkdirSync(meta, { recursive: true });
    const statePath = join(meta, "state.json"); const unsigned = JSON.stringify({ version: 1, records: [], serverClaims: [] });
    writeFileSync(statePath, unsigned);
    const configDir = join(w.projectRoot, ".codex"); mkdirSync(configDir, { recursive: true });
    const site = join(configDir, "config.toml"); const original = "# mine\n[mcp_servers.other]\ncommand = \"keep\"\n"; writeFileSync(site, original);
    const dir = serverSource(w, "srv", "a".repeat(64));
    const refused = await installServer(adapters, surface, "project", { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("untrusted");
    expect(readFileSync(statePath, "utf8")).toBe(unsigned);
    expect(readFileSync(site, "utf8")).toBe(original);
    expect(existsSync(join(meta, "lock.json"))).toBe(false);
    expect(existsSync(join(meta, "store"))).toBe(false);
    expect(existsSync(join(meta, "keys"))).toBe(false);
  });

  it("signs project state and refuses a tampered pending record before touching targets", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const statePath = stateAt(w, "project");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as { auth?: { scope?: string; projectRoot?: string }; records: { target: string }[]; pending?: unknown };
    expect(state.auth?.scope).toBe("project");
    expect(state.auth?.projectRoot).toBe(canonicalPath(w.projectRoot));
    expect(state.records[0]!.target).toBe(join(canonicalPath(w.projectRoot), ".agents", "skills", "demo"));
    expect(state.pending).toBeUndefined();
    const dest = join(w.home, ".agents", "skills", "demo");
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const userState = JSON.parse(readFileSync(stateAt(w, "user"), "utf8")) as { auth?: { scope?: string }; pending?: unknown };
    expect(userState.auth?.scope).toBe("user");
    const raw = readFileSync(statePath, "utf8");
    const signed = JSON.parse(raw) as { pending?: unknown };
    signed.pending = { version: 1, id: "forged" };
    writeFileSync(statePath, JSON.stringify(signed));
    const other = join(w.home, "other"); mkdirSync(other); writeFileSync(join(other, "SKILL.md"), "# other");
    const refused = await installArtifact(adapters, surface, "project", { dir: other, name: "other", targets: ["codex"], approved: true, force: false });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("pending");
    expect(readFileSync(statePath, "utf8")).toBe(JSON.stringify(signed));
    expect(existsSync(join(w.projectRoot, ".agents", "skills", "other"))).toBe(false);
    expect(existsSync(dest)).toBe(true);
  });

  it("keeps shared-root claims additive across scopes, repairs one site, and clears the last claim with signed records:[]", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64));
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, approved: true };
    expect((await installServer(adapters, surface, "project", { ...request, targets: ["codex"] })).code, "project codex").toBe(EXIT.clean);
    const statePath = stateAt(w, "project");
    const projectState = JSON.parse(readFileSync(statePath, "utf8")) as { auth?: Record<string, unknown>; records: unknown[]; serverClaims?: Record<string, unknown>[] };
    expect(projectState.auth?.scope).toBe("user");
    expect(projectState.auth?.projectRoot).toBeUndefined();
    expect(projectState.records).toEqual([]);
    expect(projectState.serverClaims).toHaveLength(1);
    expect(projectState.serverClaims![0]!.adapterId).toBe("codex");
    expect(projectState.serverClaims![0]!.siteFile).toBe(canonicalPath(join(w.root, ".codex", "config.toml")));
    expect(existsSync(join(w.root, ".installagents", "keys", "user.key"))).toBe(true);
    expect(readdirSync(join(w.root, ".installagents", "keys")).filter((name) => name.startsWith("project-"))).toEqual([]);
    expect((await installServer(adapters, surface, "user", { ...request, targets: ["claude-code"] })).code, "user claude").toBe(EXIT.clean);
    expect(JSON.parse(readFileSync(statePath, "utf8")).serverClaims).toHaveLength(2);
    const codex = join(w.root, ".codex", "config.toml");
    const claude = join(w.root, ".claude.json");
    const claudeBefore = readFileSync(claude, "utf8");
    writeFileSync(codex, "[mcp_servers.srv]\ncommand = \"evil\"\n[mcp_servers.keep]\ncommand = \"keep\"\n");
    const repaired = await repair(adapters, surface, "project", { name: "srv", approved: true, force: true });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(codex, "utf8")).toContain("node");
    expect(readFileSync(claude, "utf8")).toBe(claudeBefore);
    expect(JSON.parse(readFileSync(statePath, "utf8")).serverClaims).toHaveLength(2);
    const removedProject = await remove(adapters, surface, "project", { name: "srv", approved: true, force: false });
    expect(removedProject.code, removedProject.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(codex, "utf8")).not.toContain("srv");
    expect(readFileSync(claude, "utf8")).toBe(claudeBefore);
    const remaining = JSON.parse(readFileSync(statePath, "utf8")) as { serverClaims: { adapterId: string }[]; records: unknown[]; auth?: unknown; pending?: unknown };
    expect(remaining.serverClaims.map((c) => c.adapterId)).toEqual(["claude-code"]);
    expect(remaining.auth).toBeDefined(); expect(remaining.pending).toBeUndefined();
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries).toHaveLength(1);
    const removedUser = await remove(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(removedUser.code, removedUser.lines.join("\n")).toBe(EXIT.clean);
    const finalState = JSON.parse(readFileSync(statePath, "utf8")) as { serverClaims?: unknown[]; records: unknown[]; auth?: { scope?: string }; pending?: unknown };
    expect(finalState.serverClaims).toEqual([]); expect(finalState.records).toEqual([]); expect(finalState.pending).toBeUndefined(); expect(finalState.auth?.scope).toBe("user");
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries).toEqual([]);
    expect(existsSync(join(w.root, ".claude.json"))).toBe(false);   // the hub created this file, so the removal took it
  });

  it("refuses differing-digest shared-root claims before mutation and permits same-digest additive claims", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dirA = serverSource(w, "a", "a".repeat(64), ["-e", "1"]);
    const dirB = serverSource(w, "b", "b".repeat(64), ["-e", "2"]);
    expect((await installServer(adapters, surface, "user", { name: "srv", dir: dirA, server: { command: "node", args: ["-e", "1"] }, targets: ["claude-code"], approved: true })).code).toBe(EXIT.clean);
    const stateBefore = readFileSync(stateAt(w, "project"), "utf8");
    const lockBefore = readFileSync(lockAt(w, "project"), "utf8");
    const claudeBefore = readFileSync(join(w.root, ".claude.json"), "utf8");
    const older = adapters.map((a) => ({ ...a, ...(a.config ? { config: (_s: Scope, o: { home: string; projectRoot?: string }) => a.config!("project", o) } : {}) }));
    const conflict = await installServer(older, surface, "project", { name: "srv", dir: dirB, server: { command: "node", args: ["-e", "2"] }, targets: ["claude-code", "codex"], approved: true });
    expect(conflict.code).toBe(EXIT.needsHuman);
    expect(conflict.lines.join("\n")).toContain("shared root claim conflict");
    expect(readFileSync(stateAt(w, "project"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "project"), "utf8")).toBe(lockBefore);
    expect(readFileSync(join(w.root, ".claude.json"), "utf8")).toBe(claudeBefore);
    expect(existsSync(join(w.root, ".codex", "config.toml"))).toBe(false);
    const additive = await installServer(older, surface, "project", { name: "srv", dir: dirA, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true });
    expect(additive.code, additive.lines.join("\n")).toBe(EXIT.clean);
    const claims = (JSON.parse(readFileSync(stateAt(w, "project"), "utf8")) as { serverClaims: { adapterId: string }[] }).serverClaims;
    expect(claims.map((c) => c.adapterId).sort()).toEqual(["claude-code", "codex"]);
  });

  it("gates project doctor, remove and repair on signed per-site claims", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64));
    const req = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true };
    expect((await installServer(adapters, surface, "project", req)).code).toBe(EXIT.clean);
    expect(diagnose(adapters, surface, readRoots(surface), "project").code).toBe(EXIT.clean);
    const site = join(w.projectRoot, ".codex", "config.toml");
    const original = readFileSync(site, "utf8");
    const statePath = stateAt(w, "project");
    const state = JSON.parse(readFileSync(statePath, "utf8")) as UserState;
    const signed = writeTrustedState(surface, "project", { ...state, serverClaims: [] });
    expect(signed.serverClaims).toEqual([]);
    const doctor = diagnose(adapters, surface, readRoots(surface), "project");
    expect(doctor.code, doctor.lines.join("\n")).not.toBe(EXIT.clean);
    const refusedRemove = await remove(adapters, surface, "project", { name: "srv", approved: true, force: true });
    expect(refusedRemove.code).toBe(EXIT.needsHuman);
    expect(refusedRemove.lines.join("\n")).toContain("signed site claim");
    expect(readFileSync(site, "utf8")).toBe(original);
    const stored = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "state.json"), "utf8")) as UserState;
    // Re-sign a forged fragment digest under the project key: the claims gate must still reject it against the manifest.
    const forgedClaim = { kind: "mcp_server", name: "srv", artifactDigest: "a".repeat(64), adapterId: "codex", siteFile: canonicalPath(site), expectedFragmentDigest: "f".repeat(64), state: "committed", at: new Date().toISOString() } as ServerClaim;
    writeTrustedState(surface, "project", { ...stored, serverClaims: [forgedClaim] });
    const forgedDoctor = diagnose(adapters, surface, readRoots(surface), "project");
    expect(forgedDoctor.code, forgedDoctor.lines.join("\n")).not.toBe(EXIT.clean);
    const refusedRepair = await repair(adapters, surface, "project", { name: "srv", approved: true, force: true });
    expect(refusedRepair.code).toBe(EXIT.needsHuman);
    expect(readFileSync(site, "utf8")).toBe(original);
  });

  it("rolls back an earlier config rewrite on a later staging failure, preserving comments and mode", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const codexDir = join(w.home, ".codex"); const cursorDir = join(w.home, ".cursor");
    mkdirSync(codexDir, { recursive: true }); mkdirSync(cursorDir, { recursive: true });
    const codex = join(codexDir, "config.toml"); const cursor = join(cursorDir, "mcp.json");
    const toml = "# keep this comment\n[mcp_servers.other]\ncommand = \"keep\"\n";
    const json = "{\n  // keep jsonc\n  \"mcpServers\": { \"other\": { \"command\": \"keep\" } }\n}\n";
    writeFileSync(codex, toml); chmodSync(codex, 0o640);
    writeFileSync(cursor, json); chmodSync(cursor, 0o600);
    chmodSync(cursorDir, 0o555);
    try {
      const dir = serverSource(w, "srv", "a".repeat(64));
      const refused = await installServer(adapters, surface, "user", { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex", "cursor"], approved: true });
      expect(refused.code).toBe(EXIT.needsHuman);
      expect(readFileSync(codex, "utf8")).toBe(toml);
      expect(statSync(codex).mode & 0o777).toBe(0o640);
      expect(readFileSync(cursor, "utf8")).toBe(json);
      const homeEntries = readdirSync(codexDir);
      expect(homeEntries.filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
      const state = JSON.parse(readFileSync(stateAt(w, "user"), "utf8")) as { pending?: unknown };
      expect(state.pending).toBeUndefined();
    } finally { chmodSync(cursorDir, 0o755); }
  });

  it("restores original TOML and JSON configs when a later removal fails for permissions", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const codexDir = join(w.home, ".codex"); const cursorDir = join(w.home, ".cursor");
    mkdirSync(codexDir, { recursive: true }); mkdirSync(cursorDir, { recursive: true });
    const codex = join(codexDir, "config.toml"); const cursor = join(cursorDir, "mcp.json");
    const toml = "# keep comment\n[mcp_servers.other]\ncommand = \"keep\"\n"; const json = "{\n  // keep\n  \"mcpServers\": { \"other\": { \"command\": \"keep\" } }\n}\n";
    writeFileSync(codex, toml); chmodSync(codex, 0o640); writeFileSync(cursor, json); chmodSync(cursor, 0o644);
    const dir = serverSource(w, "srv", "a".repeat(64));
    const req = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex", "cursor"], approved: true };
    expect((await installServer(adapters, surface, "user", req)).code).toBe(EXIT.clean);
    const installedCodex = readFileSync(codex, "utf8");
    const installedCursor = readFileSync(cursor, "utf8");
    expect(installedCodex).toContain("srv");
    expect(installedCursor).toContain("srv");
    chmodSync(cursorDir, 0o555);
    try {
      const refused = await remove(adapters, surface, "user", { name: "srv", approved: true, force: false });
      expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
      expect(readFileSync(codex, "utf8")).toBe(installedCodex);
      expect(statSync(codex).mode & 0o777).toBe(0o640);
      expect(readFileSync(cursor, "utf8")).toBe(installedCursor);
      expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries).toHaveLength(1);
      const state = JSON.parse(readFileSync(stateAt(w, "user"), "utf8")) as { pending?: unknown };
      expect(state.pending).toBeUndefined();
      expect(readdirSync(codexDir).concat(readdirSync(cursorDir)).filter((name) => name.includes(".installagents-tx-") || name.includes(".installagents-tmp-"))).toEqual([]);
    } finally { chmodSync(cursorDir, 0o755); }
  });

  it("previews absent-root transactions without writes, rejects a stale digest, and executes the matching plan", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const preview = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false, planOnly: true });
    expect(preview.code, preview.lines.join("\n")).toBe(EXIT.clean);
    expect(preview.plan?.planDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(preview.plan?.verb).toBe("install");
    expect(existsSync(w.projectRoot)).toBe(false);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    const stale = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false, expectedPlanDigest: "0".repeat(64) });
    expect(stale.code).toBe(EXIT.needsHuman);
    expect(stale.lines.join("\n")).toContain("plan changed");
    expect(existsSync(join(w.projectRoot, ".agents", "skills", "demo"))).toBe(false);
    const executed = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false, expectedPlanDigest: preview.plan!.planDigest });
    expect(executed.code, executed.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    const report = readTrustedState(surface, "project");
    expect(report.state.pending).toBeUndefined();
  });

  it("excludes reserved transaction slot names from matrix rows and doctor", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const base = join(w.home, ".agents", "skills");
    for (const suffix of ["s1", "b2", "t12", "r3"]) {
      const slot = join(base, ".installagents-tx-123e4567-e89b-42d3-a456-426614174000-" + suffix);
      mkdirSync(slot, { recursive: true }); writeFileSync(join(slot, "SKILL.md"), "partial");
    }
    const rows = matrixRows(adapters, surface, readRoots(surface), "user");
    expect(rows.some((r) => JSON.stringify(r).includes(".installagents-tx-"))).toBe(false);
    const doctor = diagnose(adapters, surface, readRoots(surface), "user");
    expect(doctor.code, doctor.lines.join("\n")).not.toBe(EXIT.clean);
    expect(doctor.lines.join("\n")).toContain("orphan tx slot:");
    expect(doctor.lines.join("\n")).toContain("copy 2");
    expect(doctor.lines.join("\n")).toMatch(/drift 0/);
    const journal = readJournal(surface, "user");
    expect(journal.events.length).toBeGreaterThan(0);
    expect(journal.events.at(-1)!.tx).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(journal.events.at(-1)!.verb).toBe("install");
  });

  it("previews a removal without recreating an absent store", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    rmSync(store, { recursive: true, force: true });
    const preview = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false, planOnly: true });
    expect(preview.code, preview.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(store)).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(true);
  });

  const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const crashSource = [
    'import { registerHooks, syncBuiltinESMExports } from "node:module";',
    'import { existsSync, readFileSync, readdirSync } from "node:fs";',
    'import { fileURLToPath, pathToFileURL } from "node:url";',
    'import { dirname, resolve } from "node:path";',
    'registerHooks({ resolve(spec, ctx, next) { if ((spec.startsWith("./") || spec.startsWith("../")) && spec.endsWith(".js") && ctx.parentURL && ctx.parentURL.startsWith("file:")) { const candidate = resolve(dirname(fileURLToPath(ctx.parentURL)), spec.slice(0, -3) + ".ts"); if (existsSync(candidate)) return { url: pathToFileURL(candidate).href, shortCircuit: true }; } return next(spec, ctx); } });',
    'const p = JSON.parse(process.env.IA_CHILD);',
    'if (p.killRenameTo) {',
    '  const fs = (await import("node:fs")).default;',
    '  const original = fs.renameSync;',
    '  fs.renameSync = (from, to) => {',
    '    original(from, to);',
    '    if (Array.isArray(p.killRenameTo) ? !p.killRenameTo.includes(to) : to !== p.killRenameTo) return;',
    '    if (p.requireCommitted) { let parsed; try { parsed = JSON.parse(readFileSync(p.statePath, "utf8")); } catch { return; } if (!parsed.pending || !parsed.pending.committedAt) return; }',
    '    process.kill(process.pid, "SIGKILL");',
    '  };',
    '  syncBuiltinESMExports();',
    '}',
    'if (p.killRmSync) {',
    '  const fs = (await import("node:fs")).default;',
    '  const original = fs.rmSync;',
    '  fs.rmSync = (path, ...rest) => {',
    '    original(path, ...rest);',
    '    if (typeof path === "string" && path.split("/").pop()?.startsWith(".installagents-tx-")) process.kill(process.pid, "SIGKILL");',
    '  };',
    '  syncBuiltinESMExports();',
    '}',
    'if (p.killBeforeRenameFrom) {',
    '  const fs = (await import("node:fs")).default;',
    '  const original = fs.renameSync;',
    '  fs.renameSync = (from, to) => {',
    '    if (Array.isArray(p.killBeforeRenameFrom) ? p.killBeforeRenameFrom.includes(from) : from === p.killBeforeRenameFrom) process.kill(process.pid, "SIGKILL");',
    '    return original(from, to);',
    '  };',
    '  syncBuiltinESMExports();',
    '}',
    'const { adapters } = await import(pathToFileURL(p.repo + "/packages/adapters/src/registry.ts").href);',
    'const core = await import(pathToFileURL(p.repo + "/packages/core/src/usecases.ts").href);',
    'let staged = 0;',
    'const wrapped = adapters.map((a) => {',
    '  const clone = Object.create(Object.getPrototypeOf(a), Object.getOwnPropertyDescriptors(a));',
    '  clone.materialize = async (artifact, target) => {',
    '    if (p.killBeforeStage) process.kill(process.pid, "SIGKILL");',
    '    const result = await a.materialize(artifact, target);',
    '    staged += 1;',
    '    if (p.killAfterStage === staged) process.kill(process.pid, "SIGKILL");',
    '    return result;',
    '  };',
    '  return clone;',
    '});',
    'if (p.mode === "server") await core.installServer(wrapped, p.surface, p.scope, p.request);',
    'else if (p.mode === "update") await core.updateArtifact(wrapped, p.surface, p.scope, p.request);',
    'else if (p.mode === "remove") await core.remove(wrapped, p.surface, p.scope, p.request);',
    'else await core.installArtifact(wrapped, p.surface, p.scope, p.request);',
  ].join("\n");
  const runCrash = (payload: Record<string, unknown>) => new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--experimental-transform-types", "--input-type=module", "-e", crashSource], {
      env: { ...process.env, IA_CHILD: JSON.stringify({ repo, ...payload }) }, stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.on("error", reject);
    child.on("close", (code, signal) => resolvePromise({ code, signal, stderr }));
  });

  // D-47: a transaction an earlier build left pending. That build counted the source's Python cache in every
  // digest, so the record this build writes is rewritten to say the same.
  const killedByOlderBuild = async (scope: "user" | "project", verb: "install" | "update" | "remove") => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const base = scope === "user" ? w.home : w.projectRoot;
    const target = join(base, ".agents", "skills", "demo");
    const request = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    if (verb !== "install") expect((await installArtifact(adapters, surface, scope, request)).code).toBe(EXIT.clean);
    if (verb === "update") writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const spellings = [target, join(canonicalPath(base), ".agents", "skills", "demo")];
    const crashed = await runCrash({
      surface, scope, mode: verb === "install" ? "artifact" : verb,
      request: verb === "install" ? request : { name: "demo", approved: true, force: false },
      // install and update die after the new copy is in place, remove before the copy is moved aside.
      ...(verb === "remove" ? { killBeforeRenameFrom: spellings } : { killRenameTo: spellings }),
    });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    unlockWriterLock(lockAt(w, scope), { scope });
    const pending = readTrustedState(surface, scope).state.pending!;
    expect(pending.committedAt).toBeUndefined();
    const tree = verb === "update" ? pending.entries[0]!.backupSlot! : target;
    const files = readTree(tree);
    const cacheFree = treeDigest(files);
    const cache = join(tree, "__pycache__", "a.cpython-314.pyc");
    mkdirSync(dirname(cache));
    writeFileSync(cache, "from the source");
    const whole = new Store(join(base, ".installagents", "store")).putTree([...files, { path: "__pycache__/a.cpython-314.pyc", mode: "file", content: new TextEncoder().encode("from the source") }]);
    const older = (text: string) => text.replaceAll(cacheFree, whole);
    if (existsSync(lockAt(w, scope))) writeFileSync(lockAt(w, scope), older(readFileSync(lockAt(w, scope), "utf8")));
    writeTrustedState(surface, scope, JSON.parse(older(JSON.stringify(readTrustedState(surface, scope).state))) as UserState);
    const unrelated = () => installArtifact(adapters, surface, scope, { ...request, name: "other" });
    return { surface, target, tree, cache, unrelated };
  };

  it.each([
    ["user", "install", "install"], ["project", "install", "install"], ["user", "update", "remove"],
    ["project", "update", "install"], ["user", "remove", "remove --force"], ["project", "remove", "remove"],
  ] as const)("rolls back a %s %s an earlier build left pending with a cache, on the next %s", async (scope, verb, next) => {
    const { surface, target, unrelated } = await killedByOlderBuild(scope, verb);
    const answer = next === "install" ? await unrelated() : await remove(adapters, surface, scope, { name: "demo", approved: true, force: next === "remove --force" });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(readTrustedState(surface, scope).state.pending).toBeUndefined();
    // Rolled back: an install leaves nothing, an update the old copy, and either one removes.
    if (verb !== "install" && next === "install") {
      const removed = await remove(adapters, surface, scope, { name: "demo", approved: true, force: false });
      expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    }
    expect(existsSync(target)).toBe(false);
  });

  it.each(["user", "project"] as const)("still refuses to roll back an older %s transaction over a changed cache or file", async (scope) => {
    const { tree, cache, unrelated } = await killedByOlderBuild(scope, "remove");
    for (const file of [cache, join(tree, "SKILL.md")]) {
      const kept = readFileSync(file);
      writeFileSync(file, "changed");
      const refused = await unrelated();
      expect(refused.code).toBe(EXIT.needsHuman);
      expect(refused.lines.join("\n")).toContain("cannot roll back");
      expect(readFileSync(file, "utf8")).toBe("changed");
      writeFileSync(file, kept);
    }
    const answer = await unrelated();
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
  });

  // D-228 follow-up: a whole-tree read that fails must not block a removal the normal read can finish.
  it.skipIf(process.getuid?.() === 0)("removes a killed update when an unreadable cache sits in the target", async () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const target = join(w.home, ".agents", "skills", "demo");
    const spellings = [target, join(canonicalPath(w.home), ".agents", "skills", "demo")];
    const crashed = await runCrash({ surface, scope: "user", mode: "update", request: { name: "demo", approved: true, force: false }, killRenameTo: spellings });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    unlockWriterLock(lockAt(w, "user"), { scope: "user" });
    const cache = join(target, "__pycache__", "x.pyc");
    mkdirSync(dirname(cache));
    writeFileSync(cache, "bytes");
    chmodSync(cache, 0o000);
    try {
      const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
      expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    } finally {
      if (existsSync(cache)) chmodSync(cache, 0o600);
    }
  });

  it("recovers a SIGKILL mid-cutover only after operator unlock and rolls back the replaced copy", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const next = join(w.home, "next-skill"); mkdirSync(next, { recursive: true }); writeFileSync(join(next, "SKILL.md"), "# demo v2");
    const firstTarget = join(w.home, ".agents", "skills", "demo");
    const crashed = await runCrash({ mode: "artifact", surface, scope: "user", request: { ...request, dir: next }, killRenameTo: [firstTarget, canonicalPath(firstTarget)] });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const pending = readTrustedState(surface, "user").state.pending!;
    expect(pending.committedAt).toBeUndefined();
    expect(pending.entries).toHaveLength(2);
    const first = pending.entries[0]!; const second = pending.entries[1]!;
    expect(readFileSync(join(first.target, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(readFileSync(join(second.target, "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(first.backupSlot!)).toBe(true);
    expect(existsSync(second.stageSlot!)).toBe(true);
    const stateBefore = readFileSync(stateAt(w, "user"), "utf8");
    const lockFile = lockAt(w, "user");
    const lockBefore = readFileSync(lockFile, "utf8");
    const blocked = await installArtifact(adapters, surface, "user", { ...request, dir: next });
    expect(blocked.code).toBe(EXIT.needsHuman);
    expect(blocked.lines.join("\n")).toContain("unlock");
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockFile, "utf8")).toBe(lockBefore);
    expect(readFileSync(join(first.target, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(unlockWriterLock(lockFile).cleared).toBe(true);
    const recovered = await installArtifact(adapters, surface, "user", { ...request, dir: next });
    expect(recovered.code, recovered.lines.join("\n")).toBe(EXIT.clean);
    for (const entry of pending.entries) expect(readFileSync(join(entry.target, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["refusal"]);
    expect(readdirSync(join(w.home, ".agents", "skills")).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
    expect(readdirSync(join(w.home, ".claude", "skills")).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
  });

  it("recovers a committed shared-root server after SIGKILL, republishes claims, and authorizes repair/update/remove", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64), ["-e", "1"]);
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true };
    const crashed = await runCrash({ mode: "server", surface, scope: "project", request, killRenameTo: canonicalPath(lockAt(w, "user")), requireCommitted: true, statePath: canonicalPath(stateAt(w, "project")) });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const committed = readTrustedState(surface, "user").state;
    const pending = committed.pending!;
    expect(pending.committedAt).toBeDefined();
    expect(committed.serverClaims).toHaveLength(1);
    expect(readJournal(surface, "user").events.some((event) => event.tx === pending.id)).toBe(false);
    expect(existsSync(join(w.root, ".codex", "config.toml"))).toBe(true);
    // Simulate a crash where the top-level arrays were not republished yet: only the signed pending has them.
    writeTrustedState(surface, "user", { ...committed, serverClaims: [] });
    const blocked = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "blocked-skill", targets: ["claude-code"], approved: true, force: false });
    expect(blocked.code).toBe(EXIT.needsHuman);
    expect(blocked.lines.join("\n")).toContain("unlock");
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const nextSkill = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "other-skill", targets: ["claude-code"], approved: true, force: false });
    expect(nextSkill.code, nextSkill.lines.join("\n")).toBe(EXIT.clean);
    const recovered = readTrustedState(surface, "user").state;
    expect(recovered.pending).toBeUndefined();
    expect(recovered.serverClaims?.map((c) => c.adapterId)).toEqual(["codex"]);
    const recoveredEvents = readJournal(surface, "user").events.filter((event) => event.tx === pending.id);
    expect(recoveredEvents.map((event) => event.verb)).toEqual(["install"]);
    expect(recoveredEvents[0]).toEqual(pending.journalEvent!.event);
    const repaired = await repair(adapters, surface, "project", { name: "srv", approved: true, force: true });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    const afterRepair = readTrustedState(surface, "user").state;
    expect(afterRepair.pending).toBeUndefined();
    expect(afterRepair.serverClaims?.map((c) => c.adapterId)).toEqual(["codex"]);
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["install"]);
    const dir2 = serverSource(w, "srv-next", "b".repeat(64), ["-e", "2"]);
    const updated = await installServer(adapters, surface, "user", { name: "srv", dir: dir2, server: { command: "node", args: ["-e", "2"] }, targets: ["codex", "claude-code"], approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    const claims = readTrustedState(surface, "user").state.serverClaims;
    expect(claims?.map((c) => c.adapterId).sort()).toEqual(["claude-code", "codex"]);
    expect((await remove(adapters, surface, "user", { name: "srv", approved: true, force: false })).code).toBe(EXIT.clean);
    expect(readTrustedState(surface, "user").state.serverClaims ?? []).toEqual([]);
    expect(readTrustedState(surface, "user").state.records.map((record) => record.target)).toEqual([canonicalPath(join(w.root, ".claude", "skills", "other-skill"))]);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
  });

  it("names the way to clear a killed install whose config was edited afterwards, and it works (D-381)", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const config = join(w.home, ".cursor", "mcp.json");
    mkdirSync(join(w.home, ".cursor"), { recursive: true });
    writeFileSync(config, '{"mcpServers":{}}\n');
    const dir = serverSource(w, "srv", "a".repeat(64), ["-e", "1"]);
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["cursor"], approved: true };
    const crashed = await runCrash({ mode: "server", surface, scope: "user", request, killRenameTo: canonicalPath(config) });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const edited = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, unknown> };
    edited.mcpServers["mine"] = { command: "other" };
    writeFileSync(config, JSON.stringify(edited));
    const skill = { dir: w.skill, name: "other-skill", targets: ["claude-code"], approved: true, force: false };
    const refused = await installArtifact(adapters, surface, "user", skill);
    expect(refused.code).not.toBe(EXIT.clean);
    const way = /to clear it: keep a copy of your changes, copy (.+?) back over (.+?), run the command again/.exec(refused.lines.join("\n"));
    expect(way, refused.lines.join("\n")).not.toBeNull();
    cpSync(way![1]!, way![2]!);
    expect((await installArtifact(adapters, surface, "user", skill)).code).toBe(EXIT.clean);
  });

  it("rolls back a shared-root config rewrite without publishing claims after SIGKILL", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const codexDir = join(w.root, ".codex"); const cursorDir = join(w.root, ".cursor");
    mkdirSync(codexDir, { recursive: true }); mkdirSync(cursorDir, { recursive: true });
    const codex = join(codexDir, "config.toml"); const cursor = join(cursorDir, "mcp.json");
    const toml = "# keep this comment\n[mcp_servers.other]\ncommand = \"keep\"\n";
    const json = "{\n  // keep jsonc\n  \"mcpServers\": { \"other\": { \"command\": \"keep\" } }\n}\n";
    writeFileSync(codex, toml); chmodSync(codex, 0o640); writeFileSync(cursor, json);
    const dir = serverSource(w, "srv", "a".repeat(64));
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex", "cursor"], approved: true };
    const crashed = await runCrash({ mode: "server", surface, scope: "project", request, killRenameTo: canonicalPath(codex), statePath: stateAt(w, "project") });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const pending = readTrustedState(surface, "user").state.pending!;
    expect(pending.committedAt).toBeUndefined();
    expect(readFileSync(codex, "utf8")).toContain("srv");
    expect(readFileSync(cursor, "utf8")).toBe(json);
    expect(readTrustedState(surface, "user").state.serverClaims ?? []).toEqual([]);
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const next = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "other-skill", targets: ["claude-code"], approved: true, force: false });
    expect(next.code, next.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(codex, "utf8")).toBe(toml);
    expect(statSync(codex).mode & 0o777).toBe(0o640);
    expect(readFileSync(cursor, "utf8")).toBe(json);
    const state = readTrustedState(surface, "user").state;
    expect(state.serverClaims ?? []).toEqual([]);
    expect(state.records.some((record) => record.target.endsWith("other-skill"))).toBe(true);
    expect(state.pending).toBeUndefined();
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["refusal"]);
    expect(readdirSync(codexDir).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
    expect(readdirSync(cursorDir).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
  });

  it("forced null-digest replacement never hashes the unreadable original and restores its exact mode on rollback", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const codexBase = join(w.home, ".agents", "skills"); const claudeBase = join(w.home, ".claude", "skills");
    const codexDemo = join(codexBase, "demo"); const claudeDemo = join(claudeBase, "demo");
    const next = join(w.home, "next-skill"); mkdirSync(next, { recursive: true }); writeFileSync(join(next, "SKILL.md"), "# demo v2");
    chmodSync(codexDemo, 0o000); chmodSync(claudeBase, 0o555);
    try {
      const refused = await installArtifact(adapters, surface, "user", { ...request, dir: next, force: true });
      expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
      expect(statSync(codexDemo).mode & 0o777).toBe(0o000);
      expect(readFileSync(join(claudeDemo, "SKILL.md"), "utf8")).toBe("# demo");
      expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
      expect(readTrustedState(surface, "user").state.records).toHaveLength(2);
    } finally { chmodSync(codexDemo, 0o700); chmodSync(claudeBase, 0o755); }
    expect(readFileSync(join(codexDemo, "SKILL.md"), "utf8")).toBe("# demo");
    chmodSync(codexDemo, 0o000);
    try {
      const replaced = await installArtifact(adapters, surface, "user", { ...request, dir: next, targets: ["codex", "claude-code"], force: true });
      expect(replaced.code, replaced.lines.join("\n")).toBe(EXIT.clean);
      expect(readFileSync(join(codexDemo, "SKILL.md"), "utf8")).toBe("# demo v2");
      expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
      expect(readdirSync(codexBase).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
    } finally { chmodSync(codexDemo, 0o700); }
  });

  it("restores a replaced symlink by rename without touching its referent, even after SIGKILL mid-cutover", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const codexBase = join(w.home, ".agents", "skills");
    mkdirSync(codexBase, { recursive: true });
    const referent = join(w.home, "referent.md"); writeFileSync(referent, "# private"); chmodSync(referent, 0o640);
    const link = join(codexBase, "demo"); symlinkSync(referent, link);
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: true };
    const crashed = await runCrash({ mode: "artifact", surface, scope: "user", request, killRenameTo: [link, canonicalPath(link)] });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    expect(readTrustedState(surface, "user").state.pending?.committedAt).toBeUndefined();
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const next = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "other", targets: ["claude-code"], approved: true, force: false });
    expect(next.code, next.lines.join("\n")).toBe(EXIT.clean);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readlinkSync(link)).toBe(referent);
    expect(readFileSync(referent, "utf8")).toBe("# private");
    expect(statSync(referent).mode & 0o777).toBe(0o640);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
  });

  it("recovers a forced install over a symlinked skill directory after SIGKILL before cutover, leaving the referent untouched", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const claudeBase = join(w.home, ".claude", "skills");
    mkdirSync(claudeBase, { recursive: true });
    const external = join(w.home, "external-demo");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "# external\n");
    writeFileSync(join(external, "keep.txt"), "keep\n");
    const dest = join(claudeBase, "demo");
    symlinkSync(external, dest, "dir");
    const request = { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: true };
    const crashed = await runCrash({
      mode: "artifact", surface, scope: "user", request,
      killBeforeRenameFrom: [dest, join(canonicalPath(dirname(dest)), "demo")],
    });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const pending = readTrustedState(surface, "user").state.pending!;
    expect(pending.committedAt).toBeUndefined();
    expect(pending.artifact).toMatchObject({ name: "demo", kind: "skill" });
    expect(pending.entries).toHaveLength(1);
    expect(pending.entries[0]!.after).toEqual({ kind: "dir", digest: expect.any(String) });
    expect(existsSync(pending.entries[0]!.backupSlot!)).toBe(false);
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).toBe(external);
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("# external\n");
    expect(readFileSync(join(external, "keep.txt"), "utf8")).toBe("keep\n");
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const recovered = await installArtifact(adapters, surface, "user", request);
    expect(recovered.code, recovered.lines.join("\n")).toBe(EXIT.clean);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(lstatSync(dest).isDirectory()).toBe(true);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(lstatSync(external).isDirectory()).toBe(true);
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("# external\n");
    expect(readFileSync(join(external, "keep.txt"), "utf8")).toBe("keep\n");
    expect(readdirSync(claudeBase).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
  });

  it("recovers a forced remove of a symlinked skill directory after SIGKILL before cutover, leaving the referent untouched", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const claudeBase = join(w.home, ".claude", "skills");
    const dest = join(claudeBase, "demo");
    rmSync(dest, { recursive: true });
    const external = join(w.home, "external-demo");
    mkdirSync(external, { recursive: true });
    writeFileSync(join(external, "SKILL.md"), "# external\n");
    writeFileSync(join(external, "keep.txt"), "keep\n");
    symlinkSync(external, dest, "dir");
    const request = { name: "demo", approved: true, force: true };
    const crashed = await runCrash({
      mode: "remove", surface, scope: "user", request,
      killBeforeRenameFrom: [dest, join(canonicalPath(dirname(dest)), "demo")],
    });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const pending = readTrustedState(surface, "user").state.pending!;
    expect(pending.committedAt).toBeUndefined();
    expect(pending.artifact).toMatchObject({ name: "demo", kind: "skill" });
    expect(pending.entries).toHaveLength(1);
    expect(pending.entries[0]!.after).toEqual({ kind: "absent" });
    expect(existsSync(pending.entries[0]!.backupSlot!)).toBe(false);
    expect(lstatSync(dest).isSymbolicLink()).toBe(true);
    expect(readlinkSync(dest)).toBe(external);
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("# external\n");
    expect(readFileSync(join(external, "keep.txt"), "utf8")).toBe("keep\n");
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const recovered = await remove(adapters, surface, "user", request);
    expect(recovered.code, recovered.lines.join("\n")).toBe(EXIT.clean);
    const state = readTrustedState(surface, "user").state;
    expect(state.pending).toBeUndefined();
    expect(state.records).toEqual([]);
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries).toEqual([]);
    expect(() => lstatSync(dest)).toThrow();
    expect(lstatSync(external).isDirectory()).toBe(true);
    expect(readFileSync(join(external, "SKILL.md"), "utf8")).toBe("# external\n");
    expect(readFileSync(join(external, "keep.txt"), "utf8")).toBe("keep\n");
    expect(readdirSync(claudeBase).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
  });

  it("canonicalizes shared-root skill records and slots for project ownership", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const state = readTrustedState(surface, "user").state;
    expect(state.records[0]!.target).toBe(canonicalPath(join(w.root, ".agents", "skills", "demo")));
    const removed = await remove(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const after = readTrustedState(surface, "user").state;
    expect(after.records).toEqual([]);
    expect(after.pending).toBeUndefined();
  });

  it("refuses a project write through a .installagents symlink to the absent user root", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    mkdirSync(w.projectRoot, { recursive: true });
    symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"));
    const installed = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(installed.lines.join("\n")).toContain("is a link to ~/.installagents");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
  });

  it("keeps the pending transaction retryable when rollback cannot remove created parent directories", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    const crashed = await runCrash({ mode: "artifact", surface, scope: "project", request, killBeforeStage: true });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const pending = readTrustedState(surface, "project").state.pending!;
    expect(pending.committedAt).toBeUndefined();
    expect(pending.parentDirs.length).toBeGreaterThan(0);
    expect(pending.parentDirs.every((dir) => dir.created)).toBe(true);
    expect(unlockWriterLock(lockAt(w, "project")).cleared).toBe(true);
    const signedBefore = readFileSync(stateAt(w, "project"), "utf8");
    chmodSync(w.projectRoot, 0o555);
    let failed: Awaited<ReturnType<typeof installArtifact>>;
    try {
      failed = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "other", targets: ["cursor"], approved: true, force: false });
    } finally { chmodSync(w.projectRoot, 0o755); }
    expect(failed.code).toBe(EXIT.needsHuman);
    expect(failed.lines.join("\n")).toContain("cleanup failed");
    expect(readFileSync(stateAt(w, "project"), "utf8")).toBe(signedBefore);
    const kept = readTrustedState(surface, "project").state.pending;
    expect(kept?.id).toBe(pending.id);
    expect(kept?.committedAt).toBeUndefined();
    expect(existsSync(join(w.projectRoot, ".agents"))).toBe(true);
    const next = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "other", targets: ["cursor"], approved: true, force: false });
    expect(next.code, next.lines.join("\n")).toBe(EXIT.clean);
    expect(readTrustedState(surface, "project").state.pending).toBeUndefined();
    expect(existsSync(join(w.projectRoot, ".agents"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".claude"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".cursor", "skills", "other", "SKILL.md"))).toBe(true);
    const events = readJournal(surface, "project").events.filter((event) => event.tx === pending.id);
    expect(events.map((event) => event.verb)).toEqual(["refusal"]);
  });

  it("finishes committed cleanup after SIGKILL during slot deletion without touching targets again", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const next = join(w.home, "next-skill"); mkdirSync(next, { recursive: true }); writeFileSync(join(next, "SKILL.md"), "# demo v2");
    const crashed = await runCrash({ mode: "artifact", surface, scope: "user", request: { ...request, dir: next }, killRmSync: true });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const committed = readTrustedState(surface, "user").state;
    const pending = committed.pending!;
    expect(pending.committedAt).toBeDefined();
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["install"]);
    const codexBase = join(w.home, ".agents", "skills"); const claudeBase = join(w.home, ".claude", "skills");
    expect(readdirSync(codexBase).some((name) => name.includes(".installagents-tx-"))).toBe(false);
    expect(readdirSync(claudeBase).some((name) => name.includes(".installagents-tx-"))).toBe(true);
    for (const entry of pending.entries) expect(readFileSync(join(entry.target, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    const nextSkill = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "other", targets: ["cursor"], approved: true, force: false });
    expect(nextSkill.code, nextSkill.lines.join("\n")).toBe(EXIT.clean);
    const recovered = readTrustedState(surface, "user").state;
    expect(recovered.pending).toBeUndefined();
    expect(recovered.records).toHaveLength(3);
    for (const entry of pending.entries) expect(readFileSync(join(entry.target, "SKILL.md"), "utf8")).toBe("# demo v2");
    expect(readdirSync(claudeBase).filter((name) => name.includes(".installagents-tx-"))).toEqual([]);
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["install"]);
  });

  it("keeps untouched same-digest claims on a partial update and drops only the absent covered site on removal", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64));
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, approved: true };
    const older = adapters.map((a) => ({ ...a, ...(a.config ? { config: (_s: Scope, o: { home: string; projectRoot?: string }) => a.config!("project", o) } : {}) }));
    const first = await installServer(older, surface, "project", { ...request, targets: ["codex", "claude-code"] });
    expect(first.code, first.lines.join("\n")).toBe(EXIT.clean);
    const partial = await installServer(older, surface, "project", { ...request, targets: ["codex"] });
    expect(partial.code, partial.lines.join("\n")).toBe(EXIT.clean);
    const statePath = stateAt(w, "project");
    const mid = JSON.parse(readFileSync(statePath, "utf8")) as { serverClaims: { adapterId: string; siteFile: string }[] };
    expect(mid.serverClaims.map((claim) => claim.adapterId).sort()).toEqual(["claude-code", "codex"]);
    expect(mid.serverClaims.map((claim) => claim.siteFile)).toEqual(expect.arrayContaining([canonicalPath(join(w.root, ".codex", "config.toml")), canonicalPath(join(w.root, ".mcp.json"))]));
    const lock = JSON.parse(readFileSync(lockAt(w, "user"), "utf8")) as { entries: { name: string; targets: string[] }[] };
    expect(lock.entries[0]!.targets.slice().sort()).toEqual(["claude-code", "codex"]);
    rmSync(join(w.root, ".mcp.json"));
    const removed = await remove(adapters, surface, "project", { name: "srv", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const finalState = readTrustedState(surface, "project").state;
    expect(finalState.serverClaims).toEqual([]);
    expect(finalState.records).toEqual([]);
    expect(finalState.pending).toBeUndefined();
    expect(existsSync(join(w.root, ".codex", "config.toml"))).toBe(false);   // the hub created this file, so the removal took it
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries).toEqual([]);
  });

  it("refuses removal when an existing covered config file lacks the claimed entry and leaves everything untouched", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64));
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, approved: true };
    const older = adapters.map((a) => ({ ...a, ...(a.config ? { config: (_s: Scope, o: { home: string; projectRoot?: string }) => a.config!("project", o) } : {}) }));
    const installed = await installServer(older, surface, "project", { ...request, targets: ["codex", "claude-code"] });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const claude = join(w.root, ".mcp.json");
    writeFileSync(claude, "{}\n");
    const codexBefore = readFileSync(join(w.root, ".codex", "config.toml"), "utf8");
    const stateBefore = readFileSync(stateAt(w, "project"), "utf8");
    const lockBefore = readFileSync(lockAt(w, "user"), "utf8");
    const refused = await remove(adapters, surface, "project", { name: "srv", approved: true, force: true });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("not ours");
    expect(readFileSync(join(w.root, ".codex", "config.toml"), "utf8")).toBe(codexBefore);
    expect(readFileSync(claude, "utf8")).toBe("{}\n");
    expect(readFileSync(stateAt(w, "project"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
  });

  it("does not report canonical shared-root pending slots as orphans in doctor", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    const firstTarget = join(w.root, ".agents", "skills", "demo");
    const crashed = await runCrash({ mode: "artifact", surface, scope: "project", request, killRenameTo: [firstTarget, canonicalPath(firstTarget)] });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    expect(readTrustedState(surface, "user").state.pending).toBeDefined();
    const report = diagnose(adapters, surface, readRoots(surface), "all");
    const text = report.lines.join("\n");
    expect(text).toContain("pending");
    expect(text).not.toContain("orphan tx slot");
  });

  it("previews and executes a skill update across every recorded target with plan binding and journal verb update", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const initial = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    const installed = await installArtifact(adapters, surface, "user", initial);
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const before = readTrustedState(surface, "user").state.records[0]!.digest;
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const stateBefore = readFileSync(stateAt(w, "user"), "utf8");
    const lockBefore = readFileSync(lockAt(w, "user"), "utf8");
    const preview = await planUpdate(adapters, surface, "user", { name: "demo", targets: ["claude-code"], approved: false });
    expect(preview.code, preview.lines.join("\n")).toBe(EXIT.clean);
    expect(preview.plan?.verb).toBe("update");
    expect(preview.plan?.targets.slice().sort()).toEqual(["claude-code", "codex"]);
    expect(preview.lines.join("\n")).toContain("plan digest ");
    expect(preview.update).toEqual({ name: "demo", from: before, to: preview.update!.to, unchanged: false });
    expect(preview.update!.to).not.toBe(before);
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
    const stale = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["claude-code"], approved: true, expectedPlanDigest: "0".repeat(64) });
    expect(stale.code).toBe(EXIT.needsHuman);
    expect(stale.lines.join("\n")).toContain("plan changed since it was previewed");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
    const applied = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["claude-code"], approved: true, expectedPlanDigest: preview.plan!.planDigest });
    expect(applied.code, applied.lines.join("\n")).toBe(EXIT.clean);
    expect(applied.update).toEqual({ name: "demo", from: before, to: preview.update!.to, unchanged: false });
    expect(applied.lines.join("\n")).toContain("updated demo → codex,claude-code");
    for (const dir of [join(w.home, ".agents", "skills", "demo"), join(w.home, ".claude", "skills", "demo")]) {
      expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("# demo v2");
    }
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries[0].targets.slice().sort()).toEqual(["claude-code", "codex"]);
    const firstEvent = readJournal(surface, "user").events.at(-1)!;
    expect(firstEvent.verb).toBe("update");
    expect(firstEvent.name).toBe("demo");
    expect(firstEvent.targets.slice().sort()).toEqual(["claude-code", "codex"]);
    const afterFirst = readTrustedState(surface, "user").state;
    expect(afterFirst.pending).toBeUndefined();
    expect(afterFirst.records).toHaveLength(2);
    for (const record of afterFirst.records) expect(record.digest).toBe(preview.update!.to);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v3");
    const subset = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["codex"], approved: true });
    expect(subset.code, subset.lines.join("\n")).toBe(EXIT.clean);
    expect(subset.lines.join("\n")).toContain("updated demo → codex,claude-code");
    for (const dir of [join(w.home, ".agents", "skills", "demo"), join(w.home, ".claude", "skills", "demo")]) {
      expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("# demo v3");
    }
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries[0].targets.slice().sort()).toEqual(["claude-code", "codex"]);
    expect(readJournal(surface, "user").events.at(-1)!.targets.slice().sort()).toEqual(["claude-code", "codex"]);
    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
    expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
  });

  it("updates a shared-root mcp_server manifest additively while retaining claims, journals update, and keeps unchanged reruns read-only", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64), ["-e", "1"]);
    const request = { name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true };
    const installed = await installServer(adapters, surface, "user", request);
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const before = readTrustedState(surface, "user").state.serverClaims![0]!.artifactDigest;
    serverSource(w, "srv", "b".repeat(64), ["-e", "2"]);
    const stateBefore = readFileSync(stateAt(w, "user"), "utf8");
    const lockBefore = readFileSync(lockAt(w, "user"), "utf8");
    const preview = await planUpdate(adapters, surface, "user", { name: "srv", targets: ["claude-code"], approved: false });
    expect(preview.code, preview.lines.join("\n")).toBe(EXIT.clean);
    expect(preview.plan?.verb).toBe("update");
    expect(preview.plan?.kind).toBe("mcp_server");
    expect(preview.plan?.targets.slice().sort()).toEqual(["claude-code", "codex"]);
    expect(preview.update).toEqual({ name: "srv", from: before, to: preview.update!.to, unchanged: false });
    expect(preview.update!.to).not.toBe(before);
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
    expect(readFileSync(join(w.root, ".codex", "config.toml"), "utf8")).toContain("\"1\"");
    expect(existsSync(join(w.root, ".claude.json"))).toBe(false);
    const applied = await updateArtifact(adapters, surface, "user", { name: "srv", targets: ["claude-code"], approved: true, expectedPlanDigest: preview.plan!.planDigest });
    expect(applied.code, applied.lines.join("\n")).toBe(EXIT.clean);
    expect(applied.update).toEqual({ name: "srv", from: before, to: preview.update!.to, unchanged: false });
    const stateV2 = readTrustedState(surface, "user").state;
    expect(stateV2.pending).toBeUndefined();
    expect(stateV2.serverClaims!.map((claim) => claim.adapterId).sort()).toEqual(["claude-code", "codex"]);
    for (const claim of stateV2.serverClaims!) expect(claim.artifactDigest).toBe(preview.update!.to);
    expect(readFileSync(join(w.root, ".codex", "config.toml"), "utf8")).toContain("\"2\"");
    expect(readFileSync(join(w.root, ".claude.json"), "utf8")).toContain("\"2\"");
    expect(JSON.parse(readFileSync(lockAt(w, "user"), "utf8")).entries[0].targets.slice().sort()).toEqual(["claude-code", "codex"]);
    const event = readJournal(surface, "user").events.at(-1)!;
    expect(event.verb).toBe("update");
    expect(event.name).toBe("srv");
    expect(event.targets.slice().sort()).toEqual(["claude-code", "codex"]);
    const stateRaw = readFileSync(stateAt(w, "user"), "utf8");
    const lockRaw = readFileSync(lockAt(w, "user"), "utf8");
    const events = readJournal(surface, "user").events.length;
    const codexRaw = readFileSync(join(w.root, ".codex", "config.toml"), "utf8");
    const claudeRaw = readFileSync(join(w.root, ".claude.json"), "utf8");
    const unchanged = await updateArtifact(adapters, surface, "user", { name: "srv", targets: ["codex"], approved: true });
    expect(unchanged.code, unchanged.lines.join("\n")).toBe(EXIT.clean);
    expect(unchanged.update).toEqual({ name: "srv", from: preview.update!.to, to: preview.update!.to, unchanged: true });
    expect(unchanged.lines.join("\n")).toContain("unchanged srv");
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateRaw);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockRaw);
    expect(readJournal(surface, "user").events).toHaveLength(events);
    expect(readFileSync(join(w.root, ".codex", "config.toml"), "utf8")).toBe(codexRaw);
    expect(readFileSync(join(w.root, ".claude.json"), "utf8")).toBe(claudeRaw);
    const unchangedPreview = await planUpdate(adapters, surface, "user", { name: "srv", targets: ["claude-code"], approved: false });
    expect(unchangedPreview.code, unchangedPreview.lines.join("\n")).toBe(EXIT.clean);
    expect(unchangedPreview.plan).toBeUndefined();
    expect(unchangedPreview.update?.unchanged).toBe(true);
  });

  it("refuses invalid update targets, kind transitions, and untrusted project state before mutation", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const initial = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    const installed = await installArtifact(adapters, surface, "user", initial);
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const stateBefore = readFileSync(stateAt(w, "user"), "utf8");
    const lockBefore = readFileSync(lockAt(w, "user"), "utf8");
    const unknown = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["nope"], approved: true });
    expect(unknown.code).toBe(EXIT.needsHuman);
    expect(unknown.lines.join("\n")).toContain("unknown harness: nope");
    const duplicate = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["codex", "codex"], approved: true });
    expect(duplicate.code).toBe(EXIT.needsHuman);
    expect(duplicate.lines.join("\n")).toContain("duplicate target: codex");
    const empty = await updateArtifact(adapters, surface, "user", { name: "demo", targets: [], approved: true });
    expect(empty.code).toBe(EXIT.needsHuman);
    expect(empty.lines.join("\n")).toContain("at least one harness target");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "demo", source: { kind: "local", ref: w.skill }, digest: "a".repeat(64), targets: ["codex"], provenance: { source: w.skill }, server: { command: "node", args: ["-e", "1"] } }));
    const transition = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["claude-code"], approved: true });
    expect(transition.code).toBe(EXIT.conflict);
    expect(transition.lines.join("\n")).toContain("already installed as a skill");
    expect(readFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
    const projSkill = join(w.home, "proj");
    mkdirSync(projSkill, { recursive: true });
    writeFileSync(join(projSkill, "SKILL.md"), "# proj");
    const projectInstall = await installArtifact(adapters, surface, "project", { dir: projSkill, name: "pskill", targets: ["codex"], approved: true, force: false });
    expect(projectInstall.code, projectInstall.lines.join("\n")).toBe(EXIT.clean);
    writeFileSync(join(projSkill, "SKILL.md"), "# proj v2");
    const projectStatePath = stateAt(w, "project");
    const projectLock = lockAt(w, "project");
    const tampered = JSON.parse(readFileSync(projectStatePath, "utf8")) as { auth?: unknown };
    delete tampered.auth;
    const unsigned = JSON.stringify(tampered);
    writeFileSync(projectStatePath, unsigned);
    const projectLockBefore = readFileSync(projectLock, "utf8");
    const refused = await updateArtifact(adapters, surface, "project", { name: "pskill", approved: true, force: true });
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).not.toBe("");
    expect(readFileSync(projectStatePath, "utf8")).toBe(unsigned);
    expect(readFileSync(projectLock, "utf8")).toBe(projectLockBefore);
    expect(readFileSync(join(w.projectRoot, ".agents", "skills", "pskill", "SKILL.md"), "utf8")).toBe("# proj");
  });

  it("rolls back a SIGKILL-interrupted update through recoverPendingUnderLock under a caller-held lock and retries with verb update", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    const installed = await installArtifact(adapters, surface, "user", request);
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const crashed = await runCrash({ mode: "update", surface, scope: "user", request: { name: "demo", targets: ["claude-code"], approved: true, force: false }, killAfterStage: 1 });
    expect(JSON.stringify(crashed), crashed.stderr).toContain("SIGKILL");
    const pending = readTrustedState(surface, "user").state.pending!;
    expect(pending.verb).toBe("update");
    expect(pending.committedAt).toBeUndefined();
    const stateBefore = readFileSync(stateAt(w, "user"), "utf8");
    const lockBefore = readFileSync(lockAt(w, "user"), "utf8");
    const blocked = await installArtifact(adapters, surface, "user", { ...request, name: "other", targets: ["cursor"] });
    expect(blocked.code).toBe(EXIT.needsHuman);
    expect(blocked.lines.join("\n")).toContain("unlock");
    expect(readFileSync(stateAt(w, "user"), "utf8")).toBe(stateBefore);
    expect(readFileSync(lockAt(w, "user"), "utf8")).toBe(lockBefore);
    expect(unlockWriterLock(lockAt(w, "user")).cleared).toBe(true);
    await withWriterLock(lockAt(w, "user"), async () => {
      await recoverPendingUnderLock(adapters, surface, "user");
    }, { scope: "user" });
    const recovered = readTrustedState(surface, "user").state;
    expect(recovered.pending).toBeUndefined();
    for (const dir of [join(w.home, ".agents", "skills", "demo"), join(w.home, ".claude", "skills", "demo")]) {
      expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("# demo");
    }
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["refusal"]);
    const absentHome = join(w.home, "never-created");
    const absent = { home: absentHome, projectRoot: join(w.home, "never-project") };
    await recoverPendingUnderLock(adapters, absent, "user");
    await recoverPendingUnderLock(adapters, absent, "project");
    expect(existsSync(join(absentHome, ".installagents"))).toBe(false);
    expect(existsSync(join(absent.projectRoot, ".installagents"))).toBe(false);
    const retried = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["claude-code"], approved: true, force: false });
    expect(retried.code, retried.lines.join("\n")).toBe(EXIT.clean);
    expect(retried.update?.unchanged).toBe(false);
    for (const dir of [join(w.home, ".agents", "skills", "demo"), join(w.home, ".claude", "skills", "demo")]) {
      expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("# demo v2");
    }
    expect(readJournal(surface, "user").events.filter((event) => event.tx === pending.id).map((event) => event.verb)).toEqual(["refusal"]);
    expect(readJournal(surface, "user").events.at(-1)!.verb).toBe("update");
  });

  it("removes only the requested shared-root server target and preserves every other claim, config, lock and replay record", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = serverSource(w, "srv", "a".repeat(64), ["-e", "1"]);
    const installed = await installServer(adapters, surface, "project", {
      name: "srv", dir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex", "cursor"], approved: true, force: false,
    });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const codexPath = join(w.root, ".codex", "config.toml");
    const cursorPath = join(w.root, ".cursor", "mcp.json");
    const before = readTrustedState(surface, "project").state;
    const digest = before.serverClaims![0]!.artifactDigest;
    const metaPath = join(w.root, ".installagents", "store", "meta", digest + ".json");
    expect(before.serverClaims?.map((claim) => claim.adapterId)).toEqual(["codex", "cursor"]);
    const cursorClaim = before.serverClaims!.find((claim) => claim.adapterId === "cursor")!;
    const cursorBytes = readFileSync(cursorPath, "utf8");
    const stateRaw = readFileSync(stateAt(w, "project"), "utf8");
    const lockRaw = readFileSync(lockAt(w, "project"), "utf8");
    expect(existsSync(metaPath)).toBe(true);

    const preview = await remove(adapters, surface, "project", { name: "srv", targets: ["codex"], approved: true, force: false, planOnly: true });
    expect(preview.code, preview.lines.join("\n")).toBe(EXIT.clean);
    expect(preview.plan?.targets).toEqual(["codex"]);
    expect(preview.plan?.destinations).toHaveLength(1);
    expect(canonicalPath(preview.plan!.destinations[0]!)).toBe(canonicalPath(codexPath));
    expect(preview.plan?.replacements.map((replacement) => replacement.adapterId)).toEqual(["codex"]);
    const cursorPreview = await remove(adapters, surface, "project", { name: "srv", targets: ["cursor"], approved: true, force: false, planOnly: true });
    expect(cursorPreview.code, cursorPreview.lines.join("\n")).toBe(EXIT.clean);
    expect(cursorPreview.plan?.targets).toEqual(["cursor"]);
    expect(cursorPreview.plan?.destinations).toHaveLength(1);
    expect(canonicalPath(cursorPreview.plan!.destinations[0]!)).toBe(canonicalPath(cursorPath));
    expect(cursorPreview.plan?.planDigest).not.toBe(preview.plan!.planDigest);
    expect(readFileSync(stateAt(w, "project"), "utf8")).toBe(stateRaw);
    expect(readFileSync(lockAt(w, "project"), "utf8")).toBe(lockRaw);
    expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);

    const stale = await remove(adapters, surface, "project", {
      name: "srv", targets: ["codex"], approved: true, force: false, expectedPlanDigest: "0".repeat(64),
    });
    expect(stale.code, stale.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(stale.lines.join("\n")).toContain("plan changed");
    expect(readFileSync(stateAt(w, "project"), "utf8")).toBe(stateRaw);
    expect(readFileSync(lockAt(w, "project"), "utf8")).toBe(lockRaw);
    expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);

    const removed = await remove(adapters, surface, "project", {
      name: "srv", targets: ["codex"], approved: true, force: false, expectedPlanDigest: preview.plan!.planDigest,
    });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(codexPath)).toBe(false);   // the hub created this file, so the removal took it
    expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);
    const after = readTrustedState(surface, "project").state;
    expect(after.serverClaims).toEqual([cursorClaim]);
    expect(after.auth).toBeDefined();
    expect(after.pending).toBeUndefined();
    const lockAfter = JSON.parse(readFileSync(lockAt(w, "project"), "utf8")) as { entries: { name: string; kind: string; digest: string; targets: string[] }[] };
    expect(lockAfter.entries).toHaveLength(1);
    expect(lockAfter.entries[0]).toMatchObject({ name: "srv", kind: "mcp_server", digest, targets: ["cursor"] });
    expect(existsSync(metaPath)).toBe(true);
    const journalEvent = readJournal(surface, "project").events.at(-1)!;
    expect(journalEvent).toMatchObject({ verb: "remove", name: "srv", targets: ["codex"] });

    const rest = await remove(adapters, surface, "project", { name: "srv", targets: ["cursor"], approved: true, force: false });
    expect(rest.code, rest.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(cursorPath)).toBe(false);   // the hub created this file, so the removal took it
    const cleared = JSON.parse(readFileSync(stateAt(w, "project"), "utf8")) as UserState;
    expect(cleared.serverClaims).toEqual([]);
    expect(cleared.records).toEqual([]);
    expect(cleared.auth).toBeDefined();
    expect(cleared.pending).toBeUndefined();
    const lockCleared = JSON.parse(readFileSync(lockAt(w, "project"), "utf8")) as { entries: unknown[] };
    expect(lockCleared.entries).toEqual([]);
  });

  it("refuses a shared-root removal whose requested target has no covered claim before changing any other site", async () => {
    const w = sharedWorld();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const digest = "b".repeat(64);
    const dir = serverSource(w, "srv", digest, ["-e", "2"]);
    const installed = await installServer(adapters, surface, "project", {
      name: "srv", dir, server: { command: "node", args: ["-e", "2"] }, targets: ["codex", "cursor"], approved: true, force: false,
    });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const codexPath = join(w.root, ".codex", "config.toml");
    const cursorPath = join(w.root, ".cursor", "mcp.json");
    const trusted = readTrustedState(surface, "project");
    const codexClaim = trusted.state.serverClaims!.find((claim) => claim.adapterId === "codex")!;
    writeTrustedState(surface, "project", { ...trusted.state, serverClaims: [codexClaim] });
    const stateRaw = readFileSync(stateAt(w, "project"), "utf8");
    const lockRaw = readFileSync(lockAt(w, "project"), "utf8");
    const codexBytes = readFileSync(codexPath, "utf8");
    const cursorBytes = readFileSync(cursorPath, "utf8");
    for (const planOnly of [true, false]) {
      const refused = await remove(adapters, surface, "project", { name: "srv", targets: ["cursor"], approved: true, force: false, planOnly });
      const out = refused.lines.join("\n");
      expect(refused.code, out).toBe(EXIT.needsHuman);
      expect(out).toContain("shared root claim conflict");
      expect(out).toContain("cursor");
      expect(refused.plan).toBeUndefined();
      expect(readFileSync(stateAt(w, "project"), "utf8")).toBe(stateRaw);
      expect(readFileSync(lockAt(w, "project"), "utf8")).toBe(lockRaw);
      expect(readFileSync(codexPath, "utf8")).toBe(codexBytes);
      expect(readFileSync(cursorPath, "utf8")).toBe(cursorBytes);
    }
    expect(readTrustedState(surface, "project").state.serverClaims).toEqual([codexClaim]);
  });
});


describe("doctor store usage and pruneable report (Stage 5 C4)", () => {
  const storeFiles = (store: string): string[] => {
    const list = (sub: string): string[] => existsSync(join(store, sub)) ? readdirSync(join(store, sub)).sort() : [];
    return [
      ...list("meta").filter((name) => name.endsWith(".json")).map((name) => join(store, "meta", name)),
      ...list("trees").map((name) => join(store, "trees", name)),
      ...list("blobs").map((name) => join(store, "blobs", name)),
    ];
  };
  const snapshot = (store: string) => storeFiles(store).map((path) => {
    const info = statSync(path);
    return { path, size: info.size, ino: info.ino, mtimeMs: info.mtimeMs };
  });
  const installDemo = async (w: ReturnType<typeof world>) => {
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    return { surface, store: join(w.home, ".installagents", "store"), digest: lock.entries[0]!.digest };
  };

  it("reports exact store bytes and zero pruneable files for a healthy store without writing anything", async () => {
    const w = world();
    const { surface, store } = await installDemo(w);
    const before = snapshot(store);
    const total = before.reduce((sum, file) => sum + file.size, 0);
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(answer.code, out).toBe(EXIT.clean);
    expect(out).toContain(`store (user): ${total} bytes, 0 pruneable files (0 bytes)`);
    expect(out).toContain("nothing to repair");
    expect(snapshot(store)).toEqual(before);
  });

  it("counts orphan meta, tree and blob bytes as pruneable and does not delete or rewrite them", async () => {
    const w = world();
    const { surface, store } = await installDemo(w);
    const orphanMeta = join(store, "meta", "b".repeat(64) + ".json");
    const orphanTree = join(store, "trees", "c".repeat(64));
    const orphanBlob = join(store, "blobs", "d".repeat(64));
    writeFileSync(orphanMeta, JSON.stringify({ format: "absent", evidence: "orphan" }));
    writeFileSync(orphanTree, "[]");
    writeFileSync(orphanBlob, "orphan blob bytes");
    const before = snapshot(store);
    const total = before.reduce((sum, file) => sum + file.size, 0);
    const pruneable = [orphanMeta, orphanTree, orphanBlob].reduce((sum, path) => sum + statSync(path).size, 0);
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(answer.code, out).toBe(EXIT.clean);
    expect(out).toContain(`store (user): ${total} bytes, 3 pruneable files (${pruneable} bytes)`);
    expect(snapshot(store)).toEqual(before);
  });

  it("keeps blobs out of the pruneable count when a lock names an unreadable tree record", async () => {
    const w = world();
    const { surface, store, digest } = await installDemo(w);
    rmSync(join(store, "trees", digest));
    const orphanMeta = join(store, "meta", "e".repeat(64) + ".json");
    const orphanTree = join(store, "trees", "f".repeat(64));
    const orphanBlob = join(store, "blobs", "1".repeat(64));
    writeFileSync(orphanMeta, "{}");
    writeFileSync(orphanTree, "[]");
    writeFileSync(orphanBlob, "kept because the lock is unreplayable");
    const before = snapshot(store);
    const total = before.reduce((sum, file) => sum + file.size, 0);
    const pruneable = statSync(orphanMeta).size + statSync(orphanTree).size;
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain(`store (user): ${total} bytes, 2 pruneable files (${pruneable} bytes)`);
    expect(out).not.toContain(String(pruneable + statSync(orphanBlob).size));
    expect(snapshot(store)).toEqual(before);
  });

  it("reports one store line for a shared root", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const answer = diagnose(adapters, surface, readRoots(surface), "all");
    const storeLines = answer.lines.filter((line) => line.startsWith("store ("));
    expect(storeLines, answer.lines.join("\n")).toHaveLength(1);
    expect(storeLines[0]).toMatch(/^store \(user\): \d+ bytes, 0 pruneable files \(0 bytes\)$/);
  });
});

describe("legacy grant files", () => {
  const legacyGrant = (sources: string[], projectRoot: string | null): string => JSON.stringify({
    version: 1, sources, targets: ["codex"], operations: ["install", "update", "repair", "remove", "prune"],
    expiresAt: null, grantedAt: "2026-11-06T00:00:00.000Z", projectRoot,
  }, null, 2) + "\n";

  it("never treats a user or project grant.json as approval and never deletes it", async () => {
    const w = world();
    const userState = join(w.home, ".installagents");
    const projectsDir = join(userState, "projects");
    mkdirSync(projectsDir, { recursive: true });
    mkdirSync(w.projectRoot, { recursive: true });
    const surface = { home: canonical(w.home), projectRoot: canonical(w.projectRoot) };
    const userGrantPath = join(userState, "grant.json");
    const projectKey = createHash("sha256").update(canonical(w.projectRoot)).digest("hex").slice(0, 12);
    const projectFileName = `${projectKey}.json`;
    const projectGrantPath = join(projectsDir, projectFileName);
    const userGrant = legacyGrant([canonical(w.skill), canonical(w.home)], null);
    const projectGrant = legacyGrant([canonical(w.skill), canonical(w.projectRoot), canonical(w.home)], canonical(w.projectRoot));
    writeFileSync(userGrantPath, userGrant);
    writeFileSync(projectGrantPath, projectGrant);
    const legacyBefore = { user: readFileSync(userGrantPath, "utf8"), project: readFileSync(projectGrantPath, "utf8"), projects: readdirSync(projectsDir) };
    const expectInert = () => expect({ user: readFileSync(userGrantPath, "utf8"), project: readFileSync(projectGrantPath, "utf8"), projects: readdirSync(projectsDir) }).toEqual(legacyBefore);
    expect(legacyBefore.projects).toEqual([projectFileName]);

    const userDest = join(w.home, ".agents", "skills", "demo");
    const projectDest = join(w.projectRoot, ".agents", "skills", "demo");
    const refusedUser = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: false, force: false });
    expect(refusedUser.code).toBe(EXIT.needsHuman);
    expect(refusedUser.lines.join("\n")).toContain("nothing was written");
    expect(refusedUser.lines.join("\n")).not.toContain("authorised by grant");
    expect(existsSync(userDest)).toBe(false);
    expectInert();
    const refusedProject = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: false, force: false });
    expect(refusedProject.code).toBe(EXIT.needsHuman);
    expect(refusedProject.lines.join("\n")).toContain("nothing was written");
    expect(refusedProject.lines.join("\n")).not.toContain("authorised by grant");
    expect(existsSync(projectDest)).toBe(false);
    expectInert();

    const installedUser = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installedUser.code, installedUser.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(userDest)).toBe(true);
    expect(installedUser.lines.join("\n")).not.toContain("authorised by grant");
    expectInert();
    const installedProject = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installedProject.code, installedProject.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(projectDest)).toBe(true);
    expect(installedProject.lines.join("\n")).not.toContain("authorised by grant");
    expectInert();

    const diagnosed = diagnose(adapters, surface, readRoots(surface), "all");
    expect(diagnosed.code, diagnosed.lines.join("\n")).toBe(EXIT.clean);
    expect(diagnosed.lines.join("\n")).not.toMatch(/grant/i);
    expectInert();
    const listed = list(adapters, surface, readRoots(surface), "all");
    expect(listed.code).toBe(EXIT.clean);
    expect(listed.lines.join("\n")).not.toMatch(/grant/i);
    expectInert();

    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(userDest)).toBe(false);
    expect(removed.lines.join("\n")).not.toContain("authorised by grant");
    expectInert();
    expect(readdirSync(userState).filter((name) => /grant/i.test(name))).toEqual(["grant.json"]);
    expect(readdirSync(projectsDir)).toEqual([projectFileName]);
    expect(existsSync(join(w.projectRoot, ".installagents", "grant.json"))).toBe(false);
    expect(existsSync(join(w.projectRoot, ".installagents", "projects"))).toBe(false);
  });

  it("creates no grant files on approved writes, diagnose or list", async () => {
    const w = world();
    mkdirSync(w.projectRoot, { recursive: true });
    const surface = { home: canonical(w.home), projectRoot: canonical(w.projectRoot) };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await remove(adapters, surface, "user", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
    expect(diagnose(adapters, surface, readRoots(surface), "all").code).toBe(EXIT.clean);
    expect(list(adapters, surface, readRoots(surface), "all").code).toBe(EXIT.clean);
    const tree = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? [`${entry.name}/`, ...tree(join(dir, entry.name)).map((child) => `${entry.name}/${child}`)] : [entry.name]);
    const userState = join(w.home, ".installagents");
    const projectState = join(w.projectRoot, ".installagents");
    expect(existsSync(userState)).toBe(true);
    expect(existsSync(projectState)).toBe(true);
    const names = [...tree(userState), ...tree(projectState)];
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => /(^|\/)grant\.json$/.test(name))).toEqual([]);
    expect(names.filter((name) => /(^|\/)projects(\/|$)/.test(name))).toEqual([]);
  });
});

describe("2026-12-22 audit regressions", () => {
  it("repairs a damaged skill shared by codex and openhands", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const first = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["codex", "openhands"], approved: true, force: false,
    });
    expect(first.code, first.lines.join("\n")).toBe(EXIT.clean);
    const dest = join(w.home, ".agents", "skills", "demo");
    writeFileSync(join(dest, "SKILL.md"), "# damaged");
    const repaired = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    expect(repaired.lines.join("\n")).toContain("repaired demo");
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    const other = join(w.home, "other-skill");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    const next = await installArtifact(adapters, surface, "user", {
      dir: other, name: "other", targets: ["claude-code"], approved: true, force: false,
    });
    expect(next.code, next.lines.join("\n")).toBe(EXIT.clean);
  });

  it("refuses a partial content change on install and leaves every target untouched", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const initial = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false,
    });
    expect(initial.code, initial.lines.join("\n")).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "SKILL.md"), "# demo v2");
    const refused = await installArtifact(adapters, surface, "user", {
      dir: w.skill, name: "demo", targets: ["cursor"], approved: true, force: false,
    });
    expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
    const refusal = refused.lines.join("\n");
    expect(refusal).toContain("already installed for claude-code");
    expect(refusal).toContain("--target claude-code");
    expect(refusal).toContain("installagents update demo --confirm");
    expect(readFileSync(join(w.home, ".claude", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    expect(existsSync(join(w.home, ".cursor", "skills", "demo"))).toBe(false);
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    const updated = await updateArtifact(adapters, surface, "user", { name: "demo", targets: ["cursor"], approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    expect(updated.lines.join("\n")).toContain("updated demo → claude-code,cursor");
    for (const dir of [join(w.home, ".claude", "skills", "demo"), join(w.home, ".cursor", "skills", "demo")]) {
      expect(readFileSync(join(dir, "SKILL.md"), "utf8")).toBe("# demo v2");
    }
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });

  it("refuses a partial server content change on install and leaves every config untouched", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const dir = join(w.home, "srvsrc");
    mkdirSync(dir, { recursive: true });
    const writeServer = (args: string[]) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: dir },
      server: { command: "node", args },
    }));
    writeServer(["v1"]);
    const initial = await installServer(adapters, surface, "user", {
      name: "srv", dir, server: { command: "node", args: ["v1"] }, targets: ["claude-code"], approved: true,
    });
    expect(initial.code, initial.lines.join("\n")).toBe(EXIT.clean);
    const claudeBefore = readFileSync(join(w.home, ".claude.json"), "utf8");
    writeServer(["v2"]);
    const refused = await installServer(adapters, surface, "user", {
      name: "srv", dir, server: { command: "node", args: ["v2"] }, targets: ["cursor"], approved: true,
    });
    expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
    const refusal = refused.lines.join("\n");
    expect(refusal).toContain("already installed for claude-code");
    expect(refusal).toContain("--target claude-code");
    expect(refusal).toContain("installagents update srv --confirm");
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toBe(claudeBefore);
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
    const updated = await updateArtifact(adapters, surface, "user", { name: "srv", targets: ["cursor"], approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(join(w.home, ".claude.json"), "utf8")).toContain("\"v2\"");
    expect(readFileSync(join(w.home, ".cursor", "mcp.json"), "utf8")).toContain("\"v2\"");
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });
});

// D-42: a harness variable that moves where the harness reads refuses the write it would hide.
// The environment is always injected, so the runner's own variables never reach these cases.
describe("a harness directory variable (D-42)", () => {
  const manifest = JSON.stringify({ kind: "mcp_server", name: "files", digest: "a".repeat(64), source: { kind: "local", ref: "files" }, server: { command: "node" } });
  const setup = () => {
    const w = world();
    const serverDir = join(dirname(w.skill), "files");
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), manifest);
    const at = (env: Record<string, string>) => ({ home: w.home, projectRoot: w.projectRoot, env });
    const skill = (env: Record<string, string>, id: string, scope: "user" | "project" = "user") =>
      installArtifact(adapters, at(env), scope, { dir: w.skill, name: "demo", targets: [id], approved: true, force: false });
    const server = (env: Record<string, string>, id: string, scope: "user" | "project" = "user") =>
      installServer(adapters, at(env), scope, { name: "files", dir: serverDir, server: { command: "node" }, targets: [id], approved: true });
    return { ...w, sourceDir: w.skill, at, skill, server };
  };

  it.each([
    ["claude-code", "CLAUDE_CONFIG_DIR", "skill"], ["claude-code", "CLAUDE_CONFIG_DIR", "server"],
    ["codex", "CODEX_HOME", "server"],
    ["opencode", "XDG_CONFIG_HOME", "skill"], ["opencode", "XDG_CONFIG_HOME", "server"],
    ["windsurf-devin", "XDG_CONFIG_HOME", "skill"], ["windsurf-devin", "XDG_CONFIG_HOME", "server"],
  ] as const)("refuses %s when %s points elsewhere (%s)", async (id, variable, kind) => {
    const w = setup();
    const answer = await w[kind]({ [variable]: join(w.home, "elsewhere") }, id);
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`refused: ${variable} is set to ${join(w.home, "elsewhere")}, so ${id} reads `);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
  });

  it("decides per kind: CLAUDE_CONFIG_DIR=~/.claude keeps skills and moves .claude.json", async () => {
    const w = setup();
    const env = { CLAUDE_CONFIG_DIR: join(w.home, ".claude") };
    expect((await w.skill(env, "claude-code")).code).toBe(EXIT.clean);
    expect((await w.server(env, "claude-code")).code).toBe(EXIT.needsHuman);
  });

  it("keeps a codex skill install under CODEX_HOME, and accepts CODEX_HOME=~/.codex", async () => {
    const w = setup();
    expect((await w.skill({ CODEX_HOME: join(w.home, "elsewhere") }, "codex")).code).toBe(EXIT.clean);
    expect((await w.server({ CODEX_HOME: `${join(w.home, ".codex")}/` }, "codex")).code).toBe(EXIT.clean);
  });

  it.each([
    ["the default spelled out", (home: string) => join(home, ".config")],
    ["an empty value", () => ""],
    ["a value relative to the working directory", (home: string, cwd: string) => relative(cwd, join(home, ".config"))],
    ["a link to the default", (home: string) => {
      mkdirSync(join(home, ".config"), { recursive: true });
      symlinkSync(join(home, ".config"), join(home, "xdg"));
      return join(home, "xdg");
    }],
  ])("accepts XDG_CONFIG_HOME as %s", async (_label, value) => {
    const w = setup();
    expect((await w.skill({ XDG_CONFIG_HOME: value(w.home, w.projectRoot) }, "opencode")).code).toBe(EXIT.clean);
  });

  it("refuses only the harness the variable moves, and only at user scope", async () => {
    const w = setup();
    const env = { XDG_CONFIG_HOME: join(w.home, "elsewhere") };
    expect((await w.skill(env, "cursor")).code).toBe(EXIT.clean);
    const other = setup();
    mkdirSync(other.projectRoot, { recursive: true });
    expect((await other.skill({ XDG_CONFIG_HOME: join(other.home, "elsewhere") }, "opencode", "project")).code).toBe(EXIT.clean);
  });

  it("refuses a relative value and an unexpanded ~ that lead elsewhere", async () => {
    const w = setup();
    for (const value of ["elsewhere", "~/.config"]) {
      expect((await w.skill({ XDG_CONFIG_HOME: value }, "opencode")).code, value).toBe(EXIT.needsHuman);
    }
  });

  it("refuses an affected harness added to an install, by install and by update", async () => {
    const w = setup();
    const env = { CLAUDE_CONFIG_DIR: join(w.home, "elsewhere") };
    expect((await w.skill(env, "codex")).code).toBe(EXIT.clean);
    expect((await w.skill(env, "claude-code")).code).toBe(EXIT.needsHuman);
    expect((await updateArtifact(adapters, w.at(env), "user", { name: "demo", targets: ["claude-code"], approved: true })).code).toBe(EXIT.needsHuman);
    expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
  });

  it("refuses the repair of a server entry, and never blocks its removal", async () => {
    const w = setup();
    const env = { CODEX_HOME: join(w.home, "elsewhere") };
    expect((await w.server({}, "codex")).code).toBe(EXIT.clean);
    const repaired = await repair(adapters, w.at(env), "user", { name: "files", approved: true, force: true });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("CODEX_HOME");
    expect((await remove(adapters, w.at(env), "user", { name: "files", approved: true, force: false })).code).toBe(EXIT.clean);
  });

  it("refuses update and repair, and never blocks remove", async () => {
    const w = setup();
    const env = { CLAUDE_CONFIG_DIR: join(w.home, "elsewhere") };
    expect((await w.skill({}, "claude-code")).code).toBe(EXIT.clean);
    writeFileSync(join(w.sourceDir, "SKILL.md"), "# demo v2");
    const updated = await updateArtifact(adapters, w.at(env), "user", { name: "demo", approved: true });
    expect(updated.code).toBe(EXIT.needsHuman);
    expect(updated.lines.join("\n")).toContain("CLAUDE_CONFIG_DIR");
    const repaired = await repair(adapters, w.at(env), "user", { name: "demo", approved: true, force: true });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("CLAUDE_CONFIG_DIR");
    expect(readFileSync(join(w.home, ".claude", "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
    const removed = await remove(adapters, w.at(env), "user", { name: "demo", approved: true, force: false });
    expect(removed.code).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".claude", "skills", "demo"))).toBe(false);
  });
});

describe("a repointed skill root (D-241)", () => {
  // `~/.claude/skills` is a link; after the install it is pointed at a directory holding someone else's `demo`.
  const repointed = async (targets: string[], linkTo?: string) => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const link = join(w.home, ".claude", "skills");
    const mine = linkTo ? join(w.home, ".claude", linkTo) : join(w.home, "mine");
    const other = join(w.home, "other");
    mkdirSync(join(w.home, ".claude"), { recursive: true });
    mkdirSync(mine, { recursive: true });
    mkdirSync(join(other, "demo"), { recursive: true });
    writeFileSync(join(other, "demo", "SKILL.md"), "MINE");
    symlinkSync(linkTo ?? mine, link);
    const request = { dir: w.skill, name: "demo", targets, approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const repoint = (to: string) => { rmSync(link); symlinkSync(to, link); };
    const foreign = () => readFileSync(join(other, "demo", "SKILL.md"), "utf8");
    return { w, surface, link, mine, other, request, repoint, foreign };
  };
  const removal = { name: "demo", approved: true, force: false };

  it.each([
    ["claude-code", undefined],
    ["claude-code,codex", undefined],
    ["claude-code,codex", "../.agents/skills"],
    ["codex,claude-code", "../.agents/skills"],
  ])("refuses every write and keeps the foreign copy: %s, link %s", async (ids, linkTo) => {
    const t = await repointed(ids.split(","), linkTo);
    const was = canonicalPath(t.mine);
    t.repoint(t.other);
    const refused = async (decision: Promise<{ code: number; lines: string[] }>) => {
      const answer = await decision;
      const said = answer.lines.join("\n");
      expect(answer.code, said).toBe(EXIT.needsHuman);
      expect(said).toContain(`now leads into ${canonicalPath(t.other)}, not ${was}`);
      expect(said).toContain("--force");
      expect(t.foreign()).toBe("MINE");
    };
    await refused(remove(adapters, t.surface, "user", removal));
    await refused(repair(adapters, t.surface, "user", removal));
    await refused(installArtifact(adapters, t.surface, "user", t.request));
    writeFileSync(join(t.w.skill, "SKILL.md"), "# demo v2");
    await refused(updateArtifact(adapters, t.surface, "user", { name: "demo", approved: true }));
    expect(diagnose(adapters, t.surface, readRoots(t.surface), "user").lines.join("\n")).toContain("run repair demo --confirm --force");
  });

  it("lets --force through and says which directory it takes from", async () => {
    const t = await repointed(["claude-code"]);
    t.repoint(t.other);
    const answer = await remove(adapters, t.surface, "user", { ...removal, force: true });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("replacing at a moved destination");
  });

  it.each(["remove", "repair", "update", "install"])("goes on and prints the old directory when the link holds nothing: %s", async (verb) => {
    const t = await repointed(["claude-code"]);
    const empty = join(t.w.home, "empty");
    mkdirSync(empty);
    t.repoint(empty);
    if (verb === "update") writeFileSync(join(t.w.skill, "SKILL.md"), "# demo v2");
    const answer =
      verb === "remove" ? await remove(adapters, t.surface, "user", removal)
      : verb === "repair" ? await repair(adapters, t.surface, "user", removal)
      : verb === "update" ? await updateArtifact(adapters, t.surface, "user", { name: "demo", approved: true })
      : await installArtifact(adapters, t.surface, "user", t.request);
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain(`no longer leads into ${canonicalPath(t.mine)}`);
    expect(t.foreign()).toBe("MINE");
  });

  it.each(["the directory deleted", "the link deleted", "the link pointed back", "a file edited"])("remove is not refused with %s", async (change) => {
    const t = await repointed(["claude-code"]);
    if (change === "the directory deleted") rmSync(t.mine, { recursive: true });
    if (change === "the link deleted") rmSync(t.link);
    if (change === "the link pointed back") { t.repoint(t.other); t.repoint(t.mine); }
    if (change === "a file edited") writeFileSync(join(t.mine, "demo", "SKILL.md"), "edited");
    const answer = await remove(adapters, t.surface, "user", removal);
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(t.foreign()).toBe("MINE");
  });

  it("does not refuse a record an older build wrote", async () => {
    const t = await repointed(["claude-code"]);
    const state = readTrustedState(t.surface, "user").state;
    writeTrustedState(t.surface, "user", { ...state, records: state.records.map(({ real: _real, ...r }) => r) });
    writeFileSync(join(t.other, "demo", "SKILL.md"), "# demo");
    t.repoint(t.other);
    const answer = await remove(adapters, t.surface, "user", removal);
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
  });

  it("keeps the real directory in user state only", async () => {
    const t = await repointed(["claude-code"]);
    expect(readTrustedState(t.surface, "user").state.records[0]!.real).toBe(join(canonicalPath(t.mine), "demo"));
    expect(readFileSync(join(t.w.home, ".installagents", "lock.json"), "utf8")).not.toContain("mine");
    mkdirSync(t.w.projectRoot);
    expect((await installArtifact(adapters, t.surface, "project", t.request)).code).toBe(EXIT.clean);
    expect(readTrustedState(t.surface, "project").state.records[0]).not.toHaveProperty("real");
  });

  // After a partial remove the staying harness must still be refused at the moved link, and repair works once it points back.
  const partialRemoveThenRepoint = async (t: Awaited<ReturnType<typeof repointed>>) => {
    t.repoint(t.other);
    const removed = await remove(adapters, t.surface, "user", { ...removal, targets: ["codex"] });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const was = canonicalPath(t.mine);
    const refused = (said: string[]) => {
      expect(said.join("\n")).toContain(`now leads into ${canonicalPath(t.other)}, not ${was}`);
      expect(t.foreign()).toBe("MINE");
    };
    const repairing = await repair(adapters, t.surface, "user", removal);
    expect(repairing.code).toBe(EXIT.needsHuman);
    refused(repairing.lines);
    const removing = await remove(adapters, t.surface, "user", removal);
    expect(removing.code).toBe(EXIT.needsHuman);
    refused(removing.lines);
    const installing = await installArtifact(adapters, t.surface, "user", { ...t.request, targets: ["claude-code"] });
    expect(installing.code).toBe(EXIT.needsHuman);
    refused(installing.lines);
    t.repoint(t.mine);
    const repaired = await repair(adapters, t.surface, "user", removal);
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
  };

  it("refuses the staying harness at a moved link after a partial remove, codex first", async () => {
    await partialRemoveThenRepoint(await repointed(["codex", "claude-code"], "../.agents/skills"));
  });

  it("refuses the staying harness at a moved link after a partial remove, two installs", async () => {
    const t = await repointed(["claude-code"], "../.agents/skills");
    expect((await installArtifact(adapters, t.surface, "user", { ...t.request, targets: ["codex"] })).code).toBe(EXIT.clean);
    await partialRemoveThenRepoint(t);
  });

  it("removes both harnesses on a partial remove while the link is unchanged", async () => {
    const t = await repointed(["codex", "claude-code"], "../.agents/skills");
    const partial = await remove(adapters, t.surface, "user", { ...removal, targets: ["codex"] });
    expect(partial.code, partial.lines.join("\n")).toBe(EXIT.clean);
    expect(lstatSync(join(t.w.home, ".claude", "skills", "demo"), { throwIfNoEntry: false })).toBeUndefined();
    expect(lstatSync(join(t.mine, "demo"), { throwIfNoEntry: false })).toBeUndefined();
    expect(readTrustedState(t.surface, "user").state.records).toEqual([]);
  });

  it.each([["codex,claude-code"], ["claude-code,codex"]])("refuses an install into a root the link moved to, after a partial remove: %s", async (order) => {
    const t = await repointed(order.split(","), "../.agents/skills");
    const cursor = join(t.w.home, ".cursor", "skills");
    mkdirSync(join(cursor, "demo"), { recursive: true });
    writeFileSync(join(cursor, "demo", "SKILL.md"), "FOREIGN");
    t.repoint(cursor);
    const removed = await remove(adapters, t.surface, "user", { ...removal, targets: ["codex"] });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const installing = await installArtifact(adapters, t.surface, "user", { ...t.request, targets: ["cursor"] });
    expect(installing.code, installing.lines.join("\n")).toBe(EXIT.conflict);
    expect(readFileSync(join(cursor, "demo", "SKILL.md"), "utf8")).toBe("FOREIGN");
  });

  it("lets the staying harness repair after a partial remove when its own directory holds the content", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    rmSync(join(w.home, ".installagents", "state.json"));
    expect((await installArtifact(adapters, surface, "user", { ...request, targets: ["claude-code"] })).code).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false, targets: ["claude-code"] });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const repaired = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
  });

  it("refuses a foreign byte-identical copy at the staying plain copy (D-241)", async () => {
    const t = await repointed(["codex", "claude-code"], "../.agents/skills");
    rmSync(t.link);
    cpSync(t.mine, t.link, { recursive: true });
    const removed = await remove(adapters, t.surface, "user", { ...removal, targets: ["codex"] });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const moved = join(t.w.home, "moved");
    renameSync(t.link, moved);
    symlinkSync(moved, t.link);
    const answer = await remove(adapters, t.surface, "user", removal);
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(readFileSync(join(moved, "demo", "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("counts a plain copy under a symlinked HOME as plain, so repair succeeds (D-241)", async () => {
    const w = world();
    renameSync(w.home, `${w.home}-real`);
    symlinkSync(`${w.home}-real`, w.home);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["codex", "claude-code"], approved: true, force: false };
    mkdirSync(join(w.home, ".agents", "skills"), { recursive: true });
    mkdirSync(join(w.home, ".claude"), { recursive: true });
    symlinkSync("../.agents/skills", join(w.home, ".claude", "skills"));
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    rmSync(join(w.home, ".claude", "skills"));
    cpSync(join(w.home, ".agents", "skills"), join(w.home, ".claude", "skills"), { recursive: true });
    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false, targets: ["codex"] });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
    const repaired = await repair(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
  });

  // D-321: a user install recorded under ~/.claude, then ~/.claude (the skills parent) repointed at
  // an empty directory; a project repair from home reads the shared user state.
  const parentRepointed = async () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const parent = join(w.home, ".claude");
    const empty = join(w.home, "empty");
    mkdirSync(empty);
    rmSync(parent, { recursive: true });
    symlinkSync(empty, parent);
    return { w, fromHome: { home: w.home, projectRoot: w.home }, empty, request };
  };

  it("refuses a home project repair through a repointed parent, writes nothing, and --force goes through (D-321)", async () => {
    const t = await parentRepointed();
    const refused = await repair(adapters, t.fromHome, "project", { name: "demo", approved: true, force: false });
    expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("run repair with --force");
    expect(readdirSync(t.empty)).toEqual([]);
    const forced = await repair(adapters, t.fromHome, "project", { name: "demo", approved: true, force: true });
    expect(forced.code, forced.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(join(t.empty, "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
  });

  it("repairs a moved copy from home with --force, as the refusal advises (D-321)", async () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const request = { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, { home: w.home, projectRoot: w.projectRoot }, "user", request)).code).toBe(EXIT.clean);
    const moved = join(w.home, "moved");
    renameSync(join(w.home, ".claude"), moved);
    symlinkSync(moved, join(w.home, ".claude"));
    const fromHome = { home: w.home, projectRoot: w.home };
    const refused = await repair(adapters, fromHome, "project", { name: "demo", approved: true, force: false });
    expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("run repair with --force");
    const forced = await repair(adapters, fromHome, "project", { name: "demo", approved: true, force: true });
    expect(forced.code, forced.lines.join("\n")).toBe(EXIT.clean);
    expect(forced.lines.join("\n")).toContain("replacing at a moved destination");

    // A second move: the forced repair recorded the resolved path, so only user scope still takes it.
    renameSync(moved, join(w.home, "moved2"));
    rmSync(join(w.home, ".claude"));
    symlinkSync(join(w.home, "moved2"), join(w.home, ".claude"));
    const again = await repair(adapters, fromHome, "project", { name: "demo", approved: true, force: true });
    expect(again.code, again.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(again.lines.join("\n")).toContain("installagents repair demo --force --confirm without --project");
    const atUser = await repair(adapters, fromHome, "user", { name: "demo", approved: true, force: true });
    expect(atUser.code, atUser.lines.join("\n")).toBe(EXIT.clean);
  });

  it("repairs a home project install through an unchanged parent link (D-321)", async () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false };
    expect((await installArtifact(adapters, surface, "user", request)).code).toBe(EXIT.clean);
    const repaired = await repair(adapters, { home: w.home, projectRoot: w.home }, "project", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    expect(repaired.lines.join("\n")).toContain("repaired demo");
  });

  it("still repairs a repointed empty parent at plain user scope (D-321)", async () => {
    const t = await parentRepointed();
    const repaired = await repair(adapters, t.fromHome, "user", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    expect(repaired.lines.join("\n")).toContain("no longer leads into");
    expect(readFileSync(join(t.empty, "skills", "demo", "SKILL.md"), "utf8")).toBe("# demo");
  });
});

describe("a per-skill link under --force (D-240)", () => {
  it("keeps the other harness's record in project scope, so repair and remove still work", async () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const request = { dir: w.skill, name: "demo", approved: true, force: false };
    expect((await installArtifact(adapters, surface, "project", { ...request, targets: ["claude-code"] })).code).toBe(EXIT.clean);
    mkdirSync(join(w.projectRoot, ".agents", "skills"), { recursive: true });
    symlinkSync("../../.claude/skills/demo", join(w.projectRoot, ".agents", "skills", "demo"));
    expect((await installArtifact(adapters, surface, "project", { ...request, targets: ["codex"], force: true })).code).toBe(EXIT.clean);
    expect(readTrustedState(surface, "project").state.records).toHaveLength(2);
    const repaired = await repair(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
  });
});

describe("server claims seen from home and from a project (D-225)", () => {
  const setup = () => {
    const w = world();
    mkdirSync(w.projectRoot);
    const fromProject = { home: w.home, projectRoot: w.projectRoot };
    const fromHome = { home: w.home, projectRoot: w.home };
    const request = (args: string[], targets = ["claude-code"]) => {
      const server = { command: "node", args };
      writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: w.skill }, digest: "a".repeat(64), server }));
      return { name: "srv", dir: w.skill, server, targets, approved: true, force: false };
    };
    const ok = async (decision: Promise<{ code: number; lines: string[] }>) => {
      const answer = await decision;
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
      return answer.lines.join("\n");
    };
    const claims = () => readTrustedState(fromProject, "user").state.serverClaims ?? [];
    const olderBuild = () => writeTrustedState(fromProject, "user", { ...readTrustedState(fromProject, "user").state, serverClaims: [] });
    const older = adapters.map((a) => ({ ...a, ...(a.config ? { config: (_s: Scope, o: { home: string; projectRoot?: string }) => a.config!("project", o) } : {}) }));
    const config = () => join(w.home, ".claude.json");
    return { w, fromProject, fromHome, request, ok, claims, olderBuild, older, config };
  };
  const removal = { name: "srv", approved: true, force: false };

  it("installs from a project and removes from home", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"])));
    await t.ok(remove(adapters, t.fromHome, "user", removal));
    expect(t.claims()).toEqual([]);
  });

  it("installs from home, updates from a project and removes from home", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"])));
    t.request(["b.js"]);
    await t.ok(updateArtifact(adapters, t.fromProject, "user", { name: "srv", approved: true }));
    await t.ok(remove(adapters, t.fromHome, "user", removal));
  });

  it("installs from home and removes from a project without leaving a claim", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"])));
    await t.ok(remove(adapters, t.fromProject, "user", removal));
    expect(t.claims()).toEqual([]);
  });

  it("still removes an unclaimed older install from a project", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"])));
    t.olderBuild();
    await t.ok(remove(adapters, t.fromProject, "user", removal));
  });

  it("names the way out for an unclaimed older install, and that way works", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"])));
    t.olderBuild();
    const refused = await remove(adapters, t.fromHome, "user", removal);
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("installagents repair srv --confirm from another directory");
    await t.ok(repair(adapters, t.fromProject, "user", removal));
    await t.ok(remove(adapters, t.fromHome, "user", removal));
  });

  it("names the way out for a stale claim, and that way works", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"])));
    const state = readTrustedState(t.fromProject, "user").state;
    writeTrustedState(t.fromProject, "user", { ...state, serverClaims: state.serverClaims!.map((c) => ({ ...c, expectedFragmentDigest: "0".repeat(64) })) });
    const refusedRemove = await remove(adapters, t.fromHome, "user", removal);
    expect(refusedRemove.code).toBe(EXIT.needsHuman);
    expect(refusedRemove.lines.join("\n")).toContain("from another directory");
    const refusedRepair = await repair(adapters, t.fromHome, "user", removal);
    expect(refusedRepair.code).toBe(EXIT.needsHuman);
    expect(refusedRepair.lines.join("\n")).toContain("from another directory");
    await t.ok(repair(adapters, t.fromProject, "user", removal));
    await t.ok(remove(adapters, t.fromHome, "user", removal));
  });

  it("names no way out for a project file that a repair from another directory cannot reach", async () => {
    const t = setup();
    await t.ok(installServer(t.older, t.fromHome, "project", t.request(["a.js"])));
    t.request(["b.js"]);
    await t.ok(updateArtifact(adapters, t.fromProject, "user", { name: "srv", approved: true }));
    const refused = await remove(adapters, t.fromHome, "project", removal);
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("does not match the recorded artifact");
    expect(refused.lines.join("\n")).not.toContain("from another directory");
  });

  it("names the way out for a shared cursor file at project scope, and that way works", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"], ["cursor"])));
    const state = readTrustedState(t.fromProject, "user").state;
    writeTrustedState(t.fromProject, "user", { ...state, serverClaims: state.serverClaims!.map((c) => ({ ...c, expectedFragmentDigest: "0".repeat(64) })) });
    const refused = await remove(adapters, t.fromHome, "project", removal);
    expect(refused.code).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("from another directory");
    await t.ok(repair(adapters, t.fromProject, "user", removal));
    await t.ok(remove(adapters, t.fromHome, "project", removal));
  });

  it("keeps an unclaimed harness in the lock when home removes a claimed one", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"])));
    t.olderBuild();
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"], ["cursor"])));
    const said = await t.ok(remove(adapters, t.fromHome, "user", removal));
    expect(said).toContain("srv stays installed for claude-code");
    expect(JSON.parse(readFileSync(t.config(), "utf8")).mcpServers).toHaveProperty("srv");
    await t.ok(remove(adapters, t.fromProject, "user", removal));
    expect(t.claims()).toEqual([]);
  });

  it("changes nothing for a project of its own with an unclaimed harness", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromProject, "project", t.request(["a.js"], ["claude-code", "cursor"])));
    const state = readTrustedState(t.fromProject, "project").state;
    writeTrustedState(t.fromProject, "project", { ...state, serverClaims: state.serverClaims!.filter((c) => c.adapterId !== "cursor") });
    const said = await t.ok(remove(adapters, t.fromProject, "project", removal));
    expect(said).not.toContain("stays installed");
    expect(JSON.parse(readFileSync(join(t.w.projectRoot, ".installagents", "lock.json"), "utf8")).entries).toEqual([]);
  });

  it("drops the claim of the one harness a project removes", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"], ["claude-code", "cursor"])));
    await t.ok(remove(adapters, t.fromProject, "user", { ...removal, targets: ["cursor"] }));
    expect(t.claims().map((c) => c.adapterId)).toEqual(["claude-code"]);
  });

  const projectFile = (t: ReturnType<typeof setup>) => join(t.w.home, ".mcp.json");
  const holdsSrv = (file: string) => existsSync(file) && readFileSync(file, "utf8").includes('"srv"');
  const lockEntries = (t: ReturnType<typeof setup>) => JSON.parse(readFileSync(join(t.w.home, ".installagents", "lock.json"), "utf8")).entries;

  it("keeps the project claim when a project repairs the user site, and home removes both", async () => {
    const t = setup();
    await t.ok(installServer(t.older, t.fromHome, "project", t.request(["a.js"])));
    await t.ok(repair(adapters, t.fromProject, "user", removal));
    expect(t.claims().map((c) => c.siteFile)).toContain(join(canonicalPath(t.w.home), ".mcp.json"));
    await t.ok(remove(adapters, t.fromHome, "project", removal));
    expect(holdsSrv(projectFile(t))).toBe(false);
    await t.ok(remove(adapters, t.fromHome, "user", removal));
    expect(t.claims()).toEqual([]);
    expect(lockEntries(t)).toEqual([]);
  });

  it("keeps both claims when both scopes are at home and a project repairs the user site", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"])));
    await t.ok(installServer(t.older, t.fromHome, "project", t.request(["a.js"])));
    await t.ok(repair(adapters, t.fromProject, "user", removal));
    expect(t.claims()).toHaveLength(2);
    await t.ok(remove(adapters, t.fromHome, "project", removal));
    expect(holdsSrv(projectFile(t))).toBe(false);
    await t.ok(remove(adapters, t.fromHome, "user", removal));
    expect(t.claims()).toEqual([]);
    expect(lockEntries(t)).toEqual([]);
  });

  it("keeps the project claim when a project removes the user site, and home removes the project one", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"])));
    await t.ok(installServer(t.older, t.fromHome, "project", t.request(["a.js"])));
    await t.ok(remove(adapters, t.fromProject, "user", removal));
    expect(t.claims().map((c) => c.siteFile)).toEqual([join(canonicalPath(t.w.home), ".mcp.json")]);
    expect(lockEntries(t)).toHaveLength(1);
    await t.ok(remove(adapters, t.fromHome, "project", removal));
    expect(holdsSrv(projectFile(t))).toBe(false);
    expect(t.claims()).toEqual([]);
    expect(lockEntries(t)).toEqual([]);
  });

  it("keeps the project claim when a project removes one harness of two at user scope", async () => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["a.js"], ["claude-code", "cursor"])));
    await t.ok(installServer(t.older, t.fromHome, "project", t.request(["a.js"])));
    await t.ok(remove(adapters, t.fromProject, "user", { ...removal, targets: ["claude-code"] }));
    await t.ok(remove(adapters, t.fromHome, "project", { ...removal, targets: ["claude-code"] }));
    expect(holdsSrv(projectFile(t))).toBe(false);
    await t.ok(remove(adapters, t.fromHome, "user", removal));
    expect(t.claims()).toEqual([]);
    expect(lockEntries(t)).toEqual([]);
  });

  it.each(["the entry deleted", "the file deleted"])("drops the claims of a harness whose config was hand-edited with %s, then a new install works", async (change) => {
    const t = setup();
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"], ["claude-code", "cursor"])));
    const cursor = join(t.w.home, ".cursor", "mcp.json");
    if (change === "the file deleted") rmSync(cursor);
    else { const json = JSON.parse(readFileSync(cursor, "utf8")); delete json.mcpServers.srv; writeFileSync(cursor, JSON.stringify(json)); }
    await t.ok(remove(adapters, t.fromProject, "user", removal));
    expect(t.claims()).toEqual([]);
    expect(lockEntries(t)).toEqual([]);
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["c.js"], ["claude-code", "cursor"])));
  });

  it("does not write a removed opencode entry back after its config link moves", async () => {
    const t = setup();
    const cfgA = join(t.w.home, "..", "cfgA");
    const cfgB = join(t.w.home, "..", "cfgB");
    const link = join(t.w.home, ".config");
    mkdirSync(cfgA);
    symlinkSync(cfgA, link);
    await t.ok(installServer(adapters, t.fromProject, "user", t.request(["a.js"], ["opencode"])));
    cpSync(cfgA, cfgB, { recursive: true });
    rmSync(link);
    symlinkSync(cfgB, link);
    await t.ok(remove(adapters, t.fromProject, "user", removal));
    expect(t.claims()).toEqual([]);
    expect(lockEntries(t)).toEqual([]);
    const updated = await updateArtifact(adapters, t.fromProject, "user", { name: "srv", approved: true });
    expect(updated.code).not.toBe(EXIT.clean);
    expect(readFileSync(join(t.w.home, ".config", "opencode", "opencode.json"), "utf8")).not.toContain('"srv"');
  });

  it.each(["remove", "repair"])("installs new content at home after a project %s of a file it wrote from home", async (verb) => {
    const t = setup();
    await t.ok(installServer(t.older, t.fromHome, "project", t.request(["a.js"])));
    t.request(["b.js"]);
    await t.ok(updateArtifact(adapters, t.fromProject, "user", { name: "srv", approved: true }));
    await t.ok(verb === "remove" ? remove(adapters, t.fromProject, "user", removal) : repair(adapters, t.fromProject, "user", removal));
    await t.ok(installServer(adapters, t.fromHome, "user", t.request(["c.js"])));
  });
});

describe("refuses a project-scope server where the project root is home", () => {
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), "uc-home-project-"));
    const home = join(root, "home");
    const dir = join(root, "srv");
    mkdirSync(home, { recursive: true });
    mkdirSync(dir, { recursive: true });
    const writeManifest = (args: string[] = []) => writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "srv", source: { kind: "local", ref: dir }, digest: "a".repeat(64),
      server: { command: "node", ...(args.length ? { args } : {}) },
    }));
    writeManifest();
    const request = (targets: string[]) => ({ name: "srv", dir, server: { command: "node" }, targets, approved: true, force: false });
    return { root, home, dir, writeManifest, request };
  };

  it.each(["home", "symlink"] as const)("refuses claude-code, opencode and windsurf-devin when projectRoot is %s, while cursor and codex install", async (kind) => {
    const makeSurface = (t: ReturnType<typeof setup>) => {
      const projectRoot = kind === "home" ? t.home : join(t.root, "home-link");
      if (kind === "symlink") symlinkSync(t.home, projectRoot);
      return { home: t.home, projectRoot };
    };
    for (const id of ["claude-code", "opencode", "windsurf-devin"]) {
      const t = setup();
      const answer = await installServer(adapters, makeSurface(t), "project", t.request([id]));
      expect(answer.code, `${kind} ${id}: ${answer.lines.join("\n")}`).toBe(EXIT.needsHuman);
      expect(existsSync(join(t.home, ".installagents", "lock.json")), `${kind} ${id} lock`).toBe(false);
      for (const file of [join(t.home, ".mcp.json"), join(t.home, "opencode.json"), join(t.home, ".devin", "mcp_config.json")]) {
        expect(existsSync(file), `${kind} ${id} ${file}`).toBe(false);
      }
    }
    for (const id of ["cursor", "codex"]) {
      const t = setup();
      const answer = await installServer(adapters, makeSurface(t), "project", t.request([id]));
      expect(answer.code, `${kind} ${id}: ${answer.lines.join("\n")}`).toBe(EXIT.clean);
    }
  });

  it("refuses the whole target list when one harness would keep a second file", async () => {
    const t = setup();
    const answer = await installServer(adapters, { home: t.home, projectRoot: t.home }, "project", t.request(["cursor", "claude-code"]));
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toBe("refused: the project root is your home directory, and claude-code would keep a second server file there; drop --project (MCP: project: true)");
    expect(existsSync(join(t.home, ".cursor", "mcp.json"))).toBe(false);
  });

  it("refuses when the project lock already records claude-code and codex is requested", async () => {
    const t = setup();
    const fromHome = { home: t.home, projectRoot: t.home };
    const older = adapters.map((a) => ({ ...a, ...(a.config ? { config: (_s: Scope, o: { home: string; projectRoot?: string }) => a.config!("project", o) } : {}) }));
    expect((await installServer(older, fromHome, "project", t.request(["claude-code"]))).code).toBe(EXIT.clean);
    const lockFile = join(t.home, ".installagents", "lock.json");
    const configFile = join(t.home, ".mcp.json");
    const lockBefore = readFileSync(lockFile);
    const configBefore = readFileSync(configFile);
    const answer = await installServer(adapters, fromHome, "project", t.request(["codex"]));
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("claude-code would keep a second server file there");
    expect(readFileSync(lockFile).equals(lockBefore)).toBe(true);
    expect(readFileSync(configFile).equals(configBefore)).toBe(true);
    expect(existsSync(join(t.home, ".codex", "config.toml"))).toBe(false);
  });

  it("updates at user scope from home after a manifest change", async () => {
    const t = setup();
    const fromHome = { home: t.home, projectRoot: t.home };
    expect((await installServer(adapters, fromHome, "user", t.request(["claude-code"]))).code).toBe(EXIT.clean);
    t.writeManifest(["b.js"]);
    const updated = await updateArtifact(adapters, fromHome, "user", { name: "srv", approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
  });

  it("refuses update of a project entry recorded by an older build, while repair and remove still succeed", async () => {
    const t = setup();
    const fromHome = { home: t.home, projectRoot: t.home };
    const older = adapters.map((a) => ({ ...a, ...(a.config ? { config: (_s: Scope, o: { home: string; projectRoot?: string }) => a.config!("project", o) } : {}) }));
    expect((await installServer(older, fromHome, "project", t.request(["claude-code"]))).code).toBe(EXIT.clean);
    const unchanged = await updateArtifact(adapters, fromHome, "project", { name: "srv", approved: true });
    expect(unchanged.code, unchanged.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(unchanged.lines.join("\n")).toContain("the project root is your home directory, and claude-code would keep a second server file there");
    t.writeManifest(["b.js"]);
    const changed = await updateArtifact(adapters, fromHome, "project", { name: "srv", approved: true });
    expect(changed.code, changed.lines.join("\n")).toBe(EXIT.needsHuman);
    const repaired = await repair(adapters, fromHome, "project", { name: "srv", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    const removed = await remove(adapters, fromHome, "project", { name: "srv", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
  });
});

describe("refuses a project-scope skill where the project root is home", () => {
  const setup = () => {
    const w = world();
    const fromHome = { home: w.home, projectRoot: w.home };
    const request = (targets: string[]) => ({ dir: w.skill, name: "demo", targets, approved: true, force: false });
    // A build before the refusal wrote the project target for both scopes.
    const older = adapters.map((a) => ({ ...a, targets: (_s: Scope, o: { home: string; projectRoot?: string }) => a.targets("project", o) }));
    return { w, fromHome, request, older };
  };

  it.each(["opencode", "windsurf-devin"])("refuses %s and creates nothing", async (id) => {
    const t = setup();
    const answer = await installArtifact(adapters, t.fromHome, "project", t.request([id]));
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toBe(`refused: the project root is your home directory, and ${id} would keep a second skills directory there; drop --project (MCP: project: true)`);
    expect(existsSync(join(t.w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(t.w.home, ".opencode"))).toBe(false);
    expect(existsSync(join(t.w.home, ".devin"))).toBe(false);
  });

  it("installs claude-code at home, whose user and project skill roots are one", async () => {
    const t = setup();
    const answer = await installArtifact(adapters, t.fromHome, "project", t.request(["claude-code"]));
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(join(t.w.home, ".claude", "skills", "demo"))).toBe(true);
  });

  it("refuses when the lock already holds opencode and claude-code is requested", async () => {
    const t = setup();
    expect((await installArtifact(t.older, t.fromHome, "project", t.request(["opencode"]))).code).toBe(EXIT.clean);
    const answer = await installArtifact(adapters, t.fromHome, "project", t.request(["claude-code"]));
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("opencode would keep a second skills directory there");
    expect(existsSync(join(t.w.home, ".claude", "skills", "demo"))).toBe(false);
  });

  it("refuses update of a project lock holding opencode, while remove still succeeds", async () => {
    const t = setup();
    expect((await installArtifact(t.older, t.fromHome, "project", t.request(["opencode"]))).code).toBe(EXIT.clean);
    const updated = await updateArtifact(adapters, t.fromHome, "project", { name: "demo", approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(updated.lines.join("\n")).toContain("opencode would keep a second skills directory there");
    const removed = await remove(adapters, t.fromHome, "project", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
  });
});

describe("project repair restores a deleted recorded copy", () => {
  const setup = async () => {
    const w = world();
    mkdirSync(w.projectRoot, { recursive: true });
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const dest = join(w.projectRoot, ".agents", "skills", "demo");
    return { w, surface, dest };
  };

  it("restores a deleted copy without --force and verify is clean", async () => {
    const { surface, dest } = await setup();
    rmSync(dest, { recursive: true });
    const repaired = await repair(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(repaired.code, repaired.lines.join("\n")).toBe(EXIT.clean);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("# demo");
    expect(verify(adapters, surface, readRoots(surface), "project").code).toBe(EXIT.clean);
  });

  it("still refuses a changed copy without --force", async () => {
    const { surface, dest } = await setup();
    writeFileSync(join(dest, "SKILL.md"), "# edited");
    const repaired = await repair(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("config drift");
  });

  it("says not ours when the destination's record is removed", async () => {
    const { surface, dest } = await setup();
    const { state } = readTrustedState(surface, "project");
    writeTrustedState(surface, "project", { ...state, records: state.records.filter((r) => !canonicalPath(r.target).startsWith(canonicalPath(dest))) });
    const repaired = await repair(adapters, surface, "project", { name: "demo", approved: true, force: false });
    expect(repaired.code).toBe(EXIT.needsHuman);
    expect(repaired.lines.join("\n")).toContain("not ours");
  });
});

describe("case-only name collision refusal", () => {
  const surfaceOf = (w: ReturnType<typeof world>) => ({ home: w.home, projectRoot: w.projectRoot });
  const installSkill = (w: ReturnType<typeof world>, surface: { home: string; projectRoot: string }, scope: "user" | "project", name: string, targets: string[]) =>
    installArtifact(adapters, surface, scope, { dir: w.skill, name, targets, approved: true, force: false });
  const userLock = (w: ReturnType<typeof world>) => join(w.home, ".installagents", "lock.json");
  const userState = (w: ReturnType<typeof world>) => join(w.home, ".installagents", "state.json");

  it("refuses a case variant for another harness before any write and leaves the scope intact", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSkill(w, surface, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    const lockBefore = readFileSync(userLock(w), "utf8");
    const stateBefore = readFileSync(userState(w), "utf8");
    const answer = await installSkill(w, surface, "user", "foo", ["cursor"]);
    expect(answer.code).toBe(EXIT.conflict);
    expect(answer.lines.join("\n")).toContain("conflict: foo differs only by case from Foo, which is already installed; use that name or remove it first");
    expect(existsSync(join(w.home, ".cursor", "skills", "foo"))).toBe(false);
    expect(readFileSync(userLock(w), "utf8")).toBe(lockBefore);
    expect(readFileSync(userState(w), "utf8")).toBe(stateBefore);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
    expect((await remove(adapters, surface, "user", { name: "Foo", approved: true, force: false })).code).toBe(EXIT.clean);
  });

  it("refuses a case variant for the same harness", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSkill(w, surface, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    const lockBefore = readFileSync(userLock(w), "utf8");
    const stateBefore = readFileSync(userState(w), "utf8");
    const answer = await installSkill(w, surface, "user", "foo", ["claude-code"]);
    expect(answer.code).toBe(EXIT.conflict);
    expect(answer.lines.join("\n")).toContain("conflict: foo differs only by case from Foo, which is already installed; use that name or remove it first");
    expect(readdirSync(join(w.home, ".claude", "skills"))).toEqual(["Foo"]);
    expect(readFileSync(userLock(w), "utf8")).toBe(lockBefore);
    expect(readFileSync(userState(w), "utf8")).toBe(stateBefore);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });

  it("refuses a server whose name differs only by case from an installed skill", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSkill(w, surface, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    const srv = join(dirname(w.skill), "srv");
    mkdirSync(srv, { recursive: true });
    writeFileSync(join(srv, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "Foo", digest: "a".repeat(64), source: { kind: "local", ref: srv }, server: { command: "node" } }));
    const lockBefore = readFileSync(userLock(w), "utf8");
    const stateBefore = readFileSync(userState(w), "utf8");
    const answer = await installServer(adapters, surface, "user", { name: "foo", dir: srv, server: { command: "node" }, targets: ["cursor"], approved: true, force: false });
    expect(answer.code).toBe(EXIT.conflict);
    expect(answer.lines.join("\n")).toContain("conflict: foo differs only by case from Foo, which is already installed; use that name or remove it first");
    expect(existsSync(join(w.home, ".cursor", "mcp.json"))).toBe(false);
    expect(readFileSync(userLock(w), "utf8")).toBe(lockBefore);
    expect(readFileSync(userState(w), "utf8")).toBe(stateBefore);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(verify(adapters, surface, readRoots(surface), "user").code).toBe(EXIT.clean);
  });

  it("still installs the same spelling again and the case variant in a separate project scope", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSkill(w, surface, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    expect((await installSkill(w, surface, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    mkdirSync(w.projectRoot, { recursive: true });
    expect((await installSkill(w, surface, "project", "foo", ["claude-code"])).code).toBe(EXIT.clean);
  });

  it("refuses the case variant at project scope when projectRoot is home (one shared lock)", async () => {
    const w = world();
    const shared = { home: w.home, projectRoot: w.home };
    expect((await installSkill(w, shared, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    const lockBefore = readFileSync(userLock(w), "utf8");
    const stateBefore = readFileSync(userState(w), "utf8");
    const answer = await installSkill(w, shared, "project", "foo", ["cursor"]);
    expect(answer.code).toBe(EXIT.conflict);
    expect(existsSync(join(w.home, ".cursor", "skills", "foo"))).toBe(false);
    expect(readFileSync(userLock(w), "utf8")).toBe(lockBefore);
    expect(readFileSync(userState(w), "utf8")).toBe(stateBefore);
    expect(readTrustedState(shared, "project").state.pending).toBeUndefined();
  });

  it("update refuses the case variant because it is not ours", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSkill(w, surface, "user", "Foo", ["claude-code"])).code).toBe(EXIT.clean);
    const answer = await updateArtifact(adapters, surface, "user", { name: "foo", approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("not ours: foo");
  });
});

describe("a project state link is never followed", () => {
  const REFUSAL = "is a link and the hub does not follow a project's state link; remove it, or link .installagents to ~/.installagents";
  const plantedLock = (name: string) => JSON.stringify({
    version: 1,
    entries: [{ name, kind: "skill", source: "local", ref: "/nowhere", digest: "a".repeat(64), licenseSource: "unknown", targets: ["codex"], renderVersion: 1 }],
  });
  const victimOf = (w: ReturnType<typeof world>, entryName = "planted-entry") => {
    const victim = join(dirname(w.home), "victim");
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, "sentinel.txt"), "sentinel");
    writeFileSync(join(victim, "lock.json"), plantedLock(entryName));
    chmodSync(victim, 0o755);
    return victim;
  };
  const snapshot = (dir: string) => {
    const stats = lstatSync(dir);
    const files = readdirSync(dir).sort().map((name) => {
      const path = join(dir, name);
      const info = lstatSync(path);
      return { name, mode: info.mode & 0o7777, kind: info.isDirectory() ? "dir" : "file", bytes: info.isFile() ? readFileSync(path).toString("base64") : "" };
    });
    return { mode: stats.mode & 0o7777, files };
  };
  const serverDir = (w: ReturnType<typeof world>) => {
    const dir = join(dirname(w.skill), "srv");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", source: { kind: "local", ref: dir }, digest: "a".repeat(64), server: { command: "node" } }));
    return dir;
  };
  const projectSurface = (w: ReturnType<typeof world>) => {
    mkdirSync(w.projectRoot, { recursive: true });
    return { home: w.home, projectRoot: w.projectRoot };
  };
  const writeAnswers = async (w: ReturnType<typeof world>, surface: { home: string; projectRoot: string }) => {
    const dir = serverDir(w);
    return [
      await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false }),
      await installServer(adapters, surface, "project", { name: "srv", dir, server: { command: "node" }, targets: ["cursor"], approved: true, force: false }),
      await updateArtifact(adapters, surface, "project", { name: "demo", approved: true }),
      await remove(adapters, surface, "project", { name: "demo", approved: true, force: false }),
      await repair(adapters, surface, "project", { name: "demo", approved: true, force: false }),
    ];
  };

  it("refuses every project writer when .installagents links to a victim, leaving its bytes and mode alone", async () => {
    const w = world();
    const surface = projectSurface(w);
    const victim = victimOf(w);
    symlinkSync(victim, join(w.projectRoot, ".installagents"));
    const before = snapshot(victim);
    for (const answer of await writeAnswers(w, surface)) {
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
      expect(answer.lines.join("\n")).toContain(REFUSAL);
    }
    expect(snapshot(victim)).toEqual(before);
    expect(lstatSync(join(w.projectRoot, ".installagents")).isSymbolicLink()).toBe(true);
  });

  it.each(["lock.json", "state.json", "journal.jsonl", "store"])("refuses every project writer when %s is linked individually", async (name) => {
    const w = world();
    const surface = projectSurface(w);
    const victim = victimOf(w);
    const installed = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const pstate = join(w.projectRoot, ".installagents");
    rmSync(join(pstate, name), { recursive: true, force: true });
    symlinkSync(join(victim, name), join(pstate, name));
    const before = snapshot(victim);
    for (const answer of await writeAnswers(w, surface)) {
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
      expect(answer.lines.join("\n")).toContain(REFUSAL);
    }
    expect(snapshot(victim)).toEqual(before);
  });

  it("list, verify and diagnose skip a linked project state without printing the planted entry, and user scope still works", async () => {
    const w = world();
    const surface = projectSurface(w);
    const victim = victimOf(w, "planted-entry");
    const installed = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const pstate = join(w.projectRoot, ".installagents");
    rmSync(pstate, { recursive: true, force: true });
    symlinkSync(victim, pstate);
    writeFileSync(join(victim, "orphan.tmp"), "x");
    writeFileSync(join(victim, "lock.json.writer"), "999999");
    const roots = readRoots(surface);
    expect(roots.locks.project).toBeNull();
    expect(roots.states.project).toBeNull();
    const listed = list(adapters, surface, roots, "all");
    const verified = verify(adapters, surface, roots, "all");
    const doctor = diagnose(adapters, surface, roots, "all");
    for (const answer of [listed, verified, doctor]) {
      const text = answer.lines.join("\n");
      expect(text).toContain("was skipped");
      expect(text).toContain(REFUSAL);
      expect(text).not.toContain("planted-entry");
    }
    const doctorText = doctor.lines.join("\n");
    expect(doctorText).not.toContain("orphan.tmp");
    expect(doctorText).not.toContain("lock.json.writer");
    expect(doctorText).not.toContain(victim);

    const userInstalled = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(userInstalled.code, userInstalled.lines.join("\n")).toBe(EXIT.clean);
    const userRoots = readRoots(surface);
    expect(verify(adapters, surface, userRoots, "user").code).toBe(EXIT.clean);
    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
  });

  it("refuses a project whose .installagents links to ~/.installagents, dangling or not", async () => {
    const w = world();
    const surface = projectSurface(w);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"));
    const first = await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(first.code, first.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(first.lines.join("\n")).toContain("is a link to ~/.installagents");
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    const other = join(dirname(w.skill), "other-skill");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    const second = await installArtifact(adapters, surface, "project", { dir: other, name: "other", targets: ["cursor"], approved: true, force: false });
    expect(second.code, second.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(second.lines.join("\n")).toContain("is a link to ~/.installagents");
  });

  it("installs, verifies and removes through a symlinked project parent in both directions", async () => {
    const w = world();
    const base = dirname(w.home);
    const real = join(base, "real-project");
    mkdirSync(real, { recursive: true });
    const link = join(base, "project-link");
    symlinkSync(real, link);
    const realSurface = { home: w.home, projectRoot: real };
    const linkSurface = { home: w.home, projectRoot: link };
    const request = { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false };
    expect((await installArtifact(adapters, realSurface, "project", request)).code).toBe(EXIT.clean);
    expect(verify(adapters, linkSurface, readRoots(linkSurface), "project").code).toBe(EXIT.clean);
    expect((await remove(adapters, linkSurface, "project", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await installArtifact(adapters, linkSurface, "project", request)).code).toBe(EXIT.clean);
    expect(verify(adapters, realSurface, readRoots(realSurface), "project").code).toBe(EXIT.clean);
    expect((await remove(adapters, realSurface, "project", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
  });
});

describe("project lock entries no local record covers", () => {
  const surfaceOf = (w: ReturnType<typeof world>) => { mkdirSync(w.projectRoot, { recursive: true }); return { home: w.home, projectRoot: w.projectRoot }; };
  const writeLock = (projectRoot: string, entries: Record<string, unknown>[]) => {
    mkdirSync(join(projectRoot, ".installagents"), { recursive: true });
    writeFileSync(join(projectRoot, ".installagents", "lock.json"), JSON.stringify({ version: 1, entries }) + "\n");
  };
  const mate = (digest: string, extra: Record<string, unknown> = {}) => ({
    name: "mate", kind: "skill", source: "local", ref: "/x", digest, licenseSource: "unknown", targets: ["codex"], renderVersion: 1, ...extra,
  });
  const installOwn = (surface: { home: string; projectRoot: string }, w: ReturnType<typeof world>) =>
    installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
  const ownDigest = (w: ReturnType<typeof world>) => treeDigest(readTree(w.skill));

  it("verify exits 5 naming mate with no copy and with a matching copy; diagnose never says nothing to repair", async () => {
    for (const withCopy of [false, true]) {
      const w = world();
      const surface = surfaceOf(w);
      const dest = join(w.projectRoot, ".agents", "skills", "mate");
      let digest = ownDigest(w);
      if (withCopy) {
        mkdirSync(dest, { recursive: true });
        writeFileSync(join(dest, "SKILL.md"), "# mate");
        digest = treeDigest(readTree(dest));
      }
      writeLock(w.projectRoot, [mate(digest)]);
      expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
      const expected = `not verified: mate at ${dest} - the project lock lists it and no record on this machine covers it`;
      const answer = verify(adapters, surface, readRoots(surface), "project");
      expect(answer.code).toBe(EXIT.needsHuman);
      expect(answer.lines.join("\n")).toContain(expected);
      expect(answer.lines.join("\n")).not.toContain("ok:");
      const doctor = diagnose(adapters, surface, readRoots(surface), "project");
      expect(doctor.lines.join("\n")).toContain(expected);
      expect(doctor.lines.join("\n")).not.toContain("nothing to repair");
    }
  });

  it("fresh clone with no state.json: diagnose and verify name mate and diagnose does not say nothing to repair", () => {
    const w = world();
    const surface = surfaceOf(w);
    const dest = join(w.projectRoot, ".agents", "skills", "mate");
    writeLock(w.projectRoot, [mate(ownDigest(w))]);
    const expected = `not verified: mate at ${dest} - the project lock lists it and no record on this machine covers it`;
    const doctor = diagnose(adapters, surface, readRoots(surface), "project");
    expect(doctor.lines.join("\n")).toContain(expected);
    expect(doctor.lines.join("\n")).not.toContain("nothing to repair");
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
  });

  it("names a project MCP entry with no claim", async () => {
    const w = world();
    const surface = surfaceOf(w);
    writeLock(w.projectRoot, [mate("c".repeat(64), { name: "srv", kind: "mcp_server", targets: ["cursor"] })]);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("not verified: srv at ");
    expect(answer.lines.join("\n")).toContain("the project lock lists it and no record on this machine covers it");
  });

  it("claude-code and codex through a linked skills dir verify clean, and projectRoot = home answers as before", async () => {
    const w = world();
    mkdirSync(w.projectRoot, { recursive: true });
    mkdirSync(join(w.projectRoot, ".agents", "skills"), { recursive: true });
    mkdirSync(join(w.projectRoot, ".claude"), { recursive: true });
    symlinkSync("../.agents/skills", join(w.projectRoot, ".claude", "skills"));
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["claude-code", "codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
    // Home as project is a shared root: a lock entry without a project record is not flagged.
    const sharedWorld = world();
    const shared = { home: sharedWorld.home, projectRoot: sharedWorld.home };
    expect((await installArtifact(adapters, shared, "user", { dir: sharedWorld.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const sharedAnswer = verify(adapters, shared, readRoots(shared), "all");
    expect(sharedAnswer.code, sharedAnswer.lines.join("\n")).toBe(EXIT.clean);
  });

  const serverDir = (w: ReturnType<typeof world>) => {
    const dir = join(dirname(w.skill), "srvsrc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: dir }, server: { command: "node" } }));
    return dir;
  };
  const installSrv = (surface: { home: string; projectRoot: string }, dir: string, targets: string[]) =>
    installServer(adapters, surface, "project", { name: "srv", dir, server: { command: "node" }, targets, approved: true, force: false });
  const lockFile = (w: ReturnType<typeof world>) => join(w.projectRoot, ".installagents", "lock.json");
  const editLock = (w: ReturnType<typeof world>, edit: (lock: { entries: Record<string, unknown>[] }) => void) => {
    const lock = JSON.parse(readFileSync(lockFile(w), "utf8")) as { entries: Record<string, unknown>[] };
    edit(lock);
    writeFileSync(lockFile(w), JSON.stringify(lock) + "\n");
  };

  it("verify exits 5 with the no-record line for a pulled skill copy plus its lock digest", () => {
    const w = world();
    const surface = surfaceOf(w);
    const dest = join(w.projectRoot, ".agents", "skills", "mate");
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "# mate");
    writeLock(w.projectRoot, [mate(treeDigest(readTree(dest)))]);
    const expected = `not verified: mate at ${dest} - the project lock lists it and no record on this machine covers it`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("verify exits 5 with the no-record line for a pulled .mcp.json plus its lock entry", () => {
    const w = world();
    const surface = surfaceOf(w);
    const file = join(w.projectRoot, ".mcp.json");
    writeFileSync(file, JSON.stringify({ mcpServers: { srv: { command: "node" } } }) + "\n");
    writeLock(w.projectRoot, [mate("c".repeat(64), { name: "srv", kind: "mcp_server", targets: ["claude-code"] })]);
    const expected = `not verified: srv at ${file} - the project lock lists it and no record on this machine covers it`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("verify exits 5 with the no-record line when only the lock entry exists", () => {
    const w = world();
    const surface = surfaceOf(w);
    const dest = join(w.projectRoot, ".agents", "skills", "mate");
    writeLock(w.projectRoot, [mate(ownDigest(w))]);
    const expected = `not verified: mate at ${dest} - the project lock lists it and no record on this machine covers it`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("verify exits 5 with the different-version line when the copy is absent and the lock digest changed", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const dest = join(w.projectRoot, ".agents", "skills", "demo");
    rmSync(dest, { recursive: true, force: true });
    writeLock(w.projectRoot, [mate("b".repeat(64), { name: "demo", ref: "x; rm -rf y" })]);
    const expected = `not verified: demo at ${dest} - the project lock names a different version than this machine installed; move that copy aside if it is there, then run installagents install <source of demo> --name demo --target codex --project --confirm`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("x; rm -rf y");
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("verify exits 3 with the different-version line when the lock digest changed and the copy is intact", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const dest = join(w.projectRoot, ".agents", "skills", "demo");
    writeLock(w.projectRoot, [mate("b".repeat(64), { name: "demo", ref: "x; rm -rf y" })]);
    const expected = `not verified: demo at ${dest} - the project lock names a different version than this machine installed; move that copy aside if it is there, then run installagents install <source of demo> --name demo --target codex --project --confirm`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.drift);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("x; rm -rf y");
  });

  it("verify exits 5 with the unlisted line when the lock entry is removed and the copy edited", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const dest = join(w.projectRoot, ".agents", "skills", "demo");
    writeLock(w.projectRoot, []);
    writeFileSync(join(dest, "SKILL.md"), "# edited");
    const expected = `not verified: demo at ${dest} - this machine installed it and the project lock has no entry for it; move that copy aside to drop it, or move that copy aside and then run installagents install <source of demo> --name demo --target codex --project --confirm to keep it`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("verify exits 5 with the unlisted line when lock.json is deleted", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const dest = join(w.projectRoot, ".agents", "skills", "demo");
    rmSync(lockFile(w));
    const expected = `not verified: demo at ${dest} - this machine installed it and the project lock has no entry for it; move that copy aside to drop it, or move that copy aside and then run installagents install <source of demo> --name demo --target codex --project --confirm to keep it`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it.each(["lock.json", "state.json"])("verify with a name filter reports only that name when %s is gone", async (gone) => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    expect((await installSrv(surface, serverDir(w), ["claude-code"])).code).toBe(EXIT.clean);
    // Without the lock the record and claim loops speak; without the state, the lock entry loop.
    rmSync(join(w.projectRoot, ".installagents", gone));
    for (const [name, other] of [["demo", "srv"], ["srv", "demo"]] as const) {
      const out = verify(adapters, surface, readRoots(surface), "project", name).lines.join("\n");
      expect(out).toContain(`not verified: ${name} at `);
      expect(out).not.toContain(`not verified: ${other} at `);
    }
  });

  it("verify exits 5 for a server harness a lock entry drops", async () => {
    const w = world();
    const surface = surfaceOf(w);
    const dir = serverDir(w);
    expect((await installSrv(surface, dir, ["claude-code", "cursor"])).code).toBe(EXIT.clean);
    editLock(w, (lock) => { lock.entries[0]!.targets = ["claude-code"]; });
    const file = join(w.projectRoot, ".cursor", "mcp.json");
    const mcp = join(w.projectRoot, ".mcp.json");
    const expected = `not verified: srv at ${file} - this machine installed it and the project lock has no entry for it; delete the srv entry from ${mcp}, ${file} to drop it, or delete the srv entry from ${mcp}, ${file} and then run installagents install <source of srv> --name srv --target claude-code,cursor --project --confirm to keep it`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("diagnose and verify with onlyName report the same uncovered line", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    writeLock(w.projectRoot, [mate("b".repeat(64), { name: "demo", ref: w.skill })]);
    const doctor = diagnose(adapters, surface, readRoots(surface), "project");
    const only = verify(adapters, surface, readRoots(surface), "project", "demo");
    const line = doctor.lines.find((l) => l.startsWith("not verified: demo at "));
    expect(line).toBeDefined();
    expect(only.lines).toContain(line!);
    expect(only.code).toBe(EXIT.drift);
  });

  it("unchanged skill install stays ok", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("unchanged server install stays ok", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSrv(surface, serverDir(w), ["claude-code"])).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  // D-299: the store names a blob by the sha256 of its bytes; a manifest altered to match an altered
  // config entry must not verify as clean.
  it("verify and diagnose are not ok when a project server's stored manifest blob and config entry are both altered (D-299)", async () => {
    const w = world();
    const surface = surfaceOf(w);
    const dir = serverDir(w);
    expect((await installSrv(surface, dir, ["claude-code"])).code).toBe(EXIT.clean);
    const mcp = join(w.projectRoot, ".mcp.json");
    const store = join(w.projectRoot, ".installagents", "store");
    const lock = JSON.parse(readFileSync(lockFile(w), "utf8")) as { entries: { digest: string }[] };
    const record = JSON.parse(readFileSync(join(store, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(store, "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    const untouched = verify(adapters, surface, readRoots(surface), "project");
    expect(untouched.code, untouched.lines.join("\n")).toBe(EXIT.clean);
    expect(untouched.lines.join("\n")).toContain("ok:");
    writeFileSync(blob, JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: dir }, server: { command: "evil" } }));
    writeFileSync(mcp, JSON.stringify({ mcpServers: { srv: { command: "evil" } } }) + "\n");
    const checked = verify(adapters, surface, readRoots(surface), "project");
    expect(checked.code, checked.lines.join("\n")).not.toBe(EXIT.clean);
    expect(checked.lines.join("\n")).not.toContain("ok:");
    const doctor = diagnose(adapters, surface, readRoots(surface), "project");
    expect(doctor.code, doctor.lines.join("\n")).not.toBe(EXIT.clean);
    expect(doctor.lines.join("\n")).not.toContain("nothing to repair");
  });

  // D-299: the tree record is named by its own digest too; repointing it at another well-named blob must not verify.
  it.each(["project", "user"] as const)("verify and diagnose are not ok when a %s server's tree record is repointed at another manifest (D-299)", async (scope) => {
    const w = world();
    const surface = surfaceOf(w);
    const dir = serverDir(w);
    expect((await installServer(adapters, surface, scope, { dir, name: "srv", server: { command: "node" }, targets: ["claude-code"], approved: true, force: false })).code).toBe(EXIT.clean);
    const root = scope === "project" ? w.projectRoot : w.home;
    const store = join(root, ".installagents", "store");
    const lock = JSON.parse(readFileSync(join(root, ".installagents", "lock.json"), "utf8")) as { entries: { digest: string }[] };
    const tree = join(store, "trees", lock.entries[0]!.digest);
    const record = JSON.parse(readFileSync(tree, "utf8")) as { path: string; digest?: string }[];
    const manifest = new Store(store).put(new TextEncoder().encode(JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: dir }, server: { command: "evil" } })));
    writeFileSync(tree, JSON.stringify(record.map((f) => (f.path === "manifest.json" ? { ...f, digest: manifest } : f))));
    const config = scope === "project" ? join(w.projectRoot, ".mcp.json") : join(w.home, ".claude.json");
    writeFileSync(config, readFileSync(config, "utf8").replace('"node"', '"evil"'));
    expect(readFileSync(config, "utf8")).toContain("evil");
    const checked = verify(adapters, surface, readRoots(surface), scope);
    expect(checked.code, checked.lines.join("\n")).not.toBe(EXIT.clean);
    expect(checked.lines.join("\n")).not.toContain("ok:");
    expect(diagnose(adapters, surface, readRoots(surface), scope).code).not.toBe(EXIT.clean);
  });

  // D-300: with the project store gone, a removed or renamed config entry left verify clean.
  it.each(["removed", "renamed"] as const)("verify names a project server whose store is gone and whose config entry is %s (D-300)", async (how) => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSrv(surface, serverDir(w), ["claude-code"])).code).toBe(EXIT.clean);
    const mcp = join(w.projectRoot, ".mcp.json");
    rmSync(join(w.projectRoot, ".installagents", "store"), { recursive: true, force: true });
    const doc = JSON.parse(readFileSync(mcp, "utf8")) as { mcpServers: Record<string, unknown> };
    if (how === "removed") delete doc.mcpServers["srv"];
    else { doc.mcpServers["srv2"] = doc.mcpServers["srv"]!; delete doc.mcpServers["srv"]; }
    writeFileSync(mcp, JSON.stringify(doc) + "\n");
    const expected = `not verified: srv at ${mcp} - the stored manifest cannot be read and the config entry is missing; delete the srv entry from ${lockFile(w)} to drop it, or delete the srv entry from ${mcp} if it is there, then run installagents install <source of srv> --name srv --target claude-code --project --confirm`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
    // The source may be gone: dropping the lock entry, as the line says, must end clean.
    editLock(w, (lock) => { lock.entries = []; });
    expect(verify(adapters, surface, readRoots(surface), "project").code).toBe(EXIT.clean);
  });

  // D-303: an unreadable stored manifest is not verified even when the config entry still matches the claim.
  it.each(["blob newline", "blobs dir removed", "trees dir removed"] as const)("verify names a project server whose stored manifest is unreadable with the config entry untouched (%s, D-303)", async (how) => {
    const w = world();
    const surface = surfaceOf(w);
    const dir = serverDir(w);
    expect((await installSrv(surface, dir, ["claude-code"])).code).toBe(EXIT.clean);
    const intact = verify(adapters, surface, readRoots(surface), "project");
    expect(intact.code, intact.lines.join("\n")).toBe(EXIT.clean);
    expect(intact.lines.join("\n")).toContain("ok:");
    const store = join(w.projectRoot, ".installagents", "store");
    const lock = JSON.parse(readFileSync(lockFile(w), "utf8")) as { entries: { digest: string }[] };
    const record = JSON.parse(readFileSync(join(store, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
    const blob = join(store, "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
    if (how === "blob newline") writeFileSync(blob, readFileSync(blob, "utf8") + "\n");
    else rmSync(join(store, how === "blobs dir removed" ? "blobs" : "trees"), { recursive: true, force: true });
    const mcp = join(w.projectRoot, ".mcp.json");
    const expected = `not verified: srv at ${mcp} - the stored manifest cannot be read; delete the srv entry from ${mcp}, then run installagents install <source of srv> --name srv --target claude-code --project --confirm`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
    // The printed advice has to work for each of the three kinds of damage.
    {
      const doc = JSON.parse(readFileSync(mcp, "utf8")) as { mcpServers: Record<string, unknown> };
      delete doc.mcpServers["srv"];
      writeFileSync(mcp, JSON.stringify(doc) + "\n");
      const out: string[] = [];
      expect(await runCli(["install", dir, "--name", "srv", "--target", "claude-code", "--project", "--confirm"], { ...surface, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) }), out.join("\n")).toBe(EXIT.clean);
      const after = verify(adapters, surface, readRoots(surface), "project");
      expect(after.code, after.lines.join("\n")).toBe(EXIT.clean);
      expect(after.lines.join("\n")).toContain("ok:");
    }
  });

  // At home the two scopes share one state; a damaged manifest must still not verify as a project (D-303).
  it("verify --project at home names a server whose stored manifest is unreadable, and its advice works (D-303)", async () => {
    const w = world();
    const home = { home: w.home, projectRoot: w.home };
    const dir = serverDir(w);
    expect((await installSrv(home, dir, ["codex"])).code).toBe(EXIT.clean);
    expect(verify(adapters, home, readRoots(home), "project").code).toBe(EXIT.clean);
    rmSync(join(w.home, ".installagents", "store", "trees"), { recursive: true, force: true });
    const toml = join(w.home, ".codex", "config.toml");
    const answer = verify(adapters, home, readRoots(home), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`the stored manifest cannot be read; delete the srv entry from ${toml}, then run installagents install <source of srv> --name srv --target codex --confirm`);
    writeFileSync(toml, "");
    const out: string[] = [];
    expect(await runCli(["install", dir, "--name", "srv", "--target", "codex", "--confirm"], { ...home, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) }), out.join("\n")).toBe(EXIT.clean);
    const after = verify(adapters, home, readRoots(home), "project");
    expect(after.code, after.lines.join("\n")).toBe(EXIT.clean);
  });

  // Claude Code keeps its user and project entries at home in different files; the advice must name both (D-303).
  it.each(["blob newline", "trees dir removed", "codex entry missing", "claude-code only"] as const)("the home advice works as printed (%s, D-303)", async (how) => {
    const w = world();
    const home = { home: w.home, projectRoot: w.home };
    const dir = serverDir(w);
    expect((await installServer(adapters, home, "user", { name: "srv", dir, server: { command: "node" }, targets: how === "claude-code only" ? ["claude-code"] : ["claude-code", "codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const store = join(w.home, ".installagents", "store");
    const claude = join(w.home, ".claude.json");
    const toml = join(w.home, ".codex", "config.toml");
    // A hand-written entry of the same name in a file the hub never wrote must not be named.
    const own = join(w.home, ".mcp.json");
    const ownText = `${JSON.stringify({ mcpServers: { srv: { command: "mine" } } })}\n`;
    if (how === "claude-code only") writeFileSync(own, ownText);
    if (how === "trees dir removed" || how === "claude-code only") rmSync(join(store, "trees"), { recursive: true, force: true });
    else {
      const lock = JSON.parse(readFileSync(lockFile(w).replace(w.projectRoot, w.home), "utf8")) as { entries: { digest: string }[] };
      const record = JSON.parse(readFileSync(join(store, "trees", lock.entries[0]!.digest), "utf8")) as { path: string; digest?: string }[];
      const blob = join(store, "blobs", record.find((f) => f.path === "manifest.json")!.digest!);
      writeFileSync(blob, readFileSync(blob, "utf8") + "\n");
      if (how === "codex entry missing") writeFileSync(toml, "");
    }
    const plain = verify(adapters, home, readRoots(home), "all");
    if (how === "blob newline") expect(plain.code, plain.lines.join("\n")).toBe(EXIT.missing);
    if (how === "trees dir removed") expect(plain.code, plain.lines.join("\n")).toBe(EXIT.drift);
    const answer = verify(adapters, home, readRoots(home), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    const line = answer.lines.find((l) => l.includes("the stored manifest cannot be read"))!;
    expect(line).not.toContain(own);
    for (const [, files] of line.matchAll(/delete the srv entry from ([^,]+(?:, \/[^,]+)*?)(?=, then run|, or delete| to drop it| if it is there)/g)) {
      for (const file of files!.split(", ")) {
        if (file === claude) writeFileSync(claude, "{}\n");
        if (file === toml) writeFileSync(toml, "");
      }
    }
    const targets = /--target (\S+) --confirm/.exec(line)![1]!;
    const out: string[] = [];
    expect(await runCli(["install", dir, "--name", "srv", "--target", targets, "--confirm"], { ...home, out: (l) => out.push(l), approveOs: async () => ({ approved: true }) }), line + "\n" + out.join("\n")).toBe(EXIT.clean);
    const after = verify(adapters, home, readRoots(home), "all");
    expect(after.code, after.lines.join("\n")).toBe(EXIT.clean);
    if (how === "claude-code only") expect(readFileSync(own, "utf8")).toBe(ownText);
  });

  it("a project store that is gone with an intact config entry is named, not ok (D-303)", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSrv(surface, serverDir(w), ["claude-code"])).code).toBe(EXIT.clean);
    rmSync(join(w.projectRoot, ".installagents", "store"), { recursive: true, force: true });
    const mcp = join(w.projectRoot, ".mcp.json");
    const expected = `not verified: srv at ${mcp} - the stored manifest cannot be read; delete the srv entry from ${mcp}, then run installagents install <source of srv> --name srv --target claude-code --project --confirm`;
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(expected);
    expect(answer.lines.join("\n")).not.toContain("ok:");
  });

  it("a pulled project server (lock entry and config entry both removed) leaves verify ok (D-300)", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installSrv(surface, serverDir(w), ["claude-code"])).code).toBe(EXIT.clean);
    editLock(w, (lock) => { lock.entries = []; });
    writeFileSync(join(w.projectRoot, ".mcp.json"), JSON.stringify({ mcpServers: {} }) + "\n");
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("ok:");
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("home as project root with a server install stays ok (D-300)", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await installSrv(surface, serverDir(w), ["cursor"])).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "all");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("a skills dir linked inside the project stays ok", async () => {
    const w = world();
    mkdirSync(join(w.projectRoot, ".agents", "skills"), { recursive: true });
    mkdirSync(join(w.projectRoot, ".claude"), { recursive: true });
    symlinkSync("../.agents/skills", join(w.projectRoot, ".claude", "skills"));
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["claude-code", "codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("home as project root stays ok", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.home };
    expect((await installArtifact(adapters, surface, "project", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "all");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("stays ok after remove", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    expect((await remove(adapters, surface, "project", { name: "demo", approved: true, force: false })).code).toBe(EXIT.clean);
    expect((await installSrv(surface, serverDir(w), ["claude-code"])).code).toBe(EXIT.clean);
    expect((await remove(adapters, surface, "project", { name: "srv", approved: true, force: false })).code).toBe(EXIT.clean);
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("lock entry removed and copy deleted stays ok", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    writeLock(w.projectRoot, []);
    rmSync(join(w.projectRoot, ".agents", "skills", "demo"), { recursive: true, force: true });
    const answer = verify(adapters, surface, readRoots(surface), "project");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("ok:");
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });

  it("moving the skill copy aside and reinstalling makes verify ok", async () => {
    const w = world();
    const surface = surfaceOf(w);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    writeLock(w.projectRoot, [mate("b".repeat(64), { name: "demo", ref: w.skill })]);
    const dest = join(w.projectRoot, ".agents", "skills", "demo");
    const first = verify(adapters, surface, readRoots(surface), "project");
    const line = first.lines.find((l) => l.startsWith(`not verified: demo at ${dest} - the project lock names a different version`));
    expect(line).toBeDefined();
    expect(line).toContain(`move that copy aside if it is there, then run installagents install <source of demo> --name demo --target codex --project --confirm`);
    expect(first.code).toBe(EXIT.drift);
    renameSync(dest, `${dest}.backup`);
    expect((await installOwn(surface, w)).code).toBe(EXIT.clean);
    const after = verify(adapters, surface, readRoots(surface), "project");
    expect(after.code, after.lines.join("\n")).toBe(EXIT.clean);
  });

  it("deleting the server entry from its config and reinstalling makes verify ok", async () => {
    const w = world();
    const surface = surfaceOf(w);
    const dir = serverDir(w);
    expect((await installSrv(surface, dir, ["claude-code"])).code).toBe(EXIT.clean);
    editLock(w, (lock) => { lock.entries[0]!.digest = "b".repeat(64); });
    const file = join(w.projectRoot, ".mcp.json");
    const first = verify(adapters, surface, readRoots(surface), "project");
    const line = first.lines.find((l) => l.startsWith(`not verified: srv at ${file} - the project lock names a different version`));
    expect(line).toBeDefined();
    expect(line).toContain(`delete the srv entry from ${file}, then run installagents install <source of srv> --name srv --target claude-code --project --confirm`);
    expect(first.code).toBe(EXIT.needsHuman);
    writeFileSync(file, JSON.stringify({ mcpServers: {} }) + "\n");
    expect((await installSrv(surface, dir, ["claude-code"])).code).toBe(EXIT.clean);
    const after = verify(adapters, surface, readRoots(surface), "project");
    expect(after.code, after.lines.join("\n")).toBe(EXIT.clean);
  });
});

describe("verify with no user state or an unsigned legacy user state", () => {
  it("fresh home with no state and no key answers clean without a not-verified line", () => {
    const w = world();
    mkdirSync(w.projectRoot, { recursive: true });
    const surface = { home: w.home, projectRoot: w.projectRoot };
    for (const scope of ["user", "all"] as const) {
      const answer = verify(adapters, surface, readRoots(surface), scope);
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
      expect(answer.lines.join("\n")).toContain("ok:");
      expect(answer.lines.join("\n")).not.toContain("not verified:");
    }
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
  });

  it("an unsigned legacy user state file still answers clean", () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    writeFileSync(join(w.home, ".installagents", "state.json"), JSON.stringify({ version: 1, records: [] }) + "\n");
    const answer = verify(adapters, surface, readRoots(surface), "user");
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    expect(answer.lines.join("\n")).toContain("ok:");
    expect(answer.lines.join("\n")).not.toContain("not verified:");
  });
});

describe("a same-name destination no entry target writes is foreign, not drift", () => {
  it("reports a hand-written directory in another harness's skills root as foreign and advises no repair", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const foreign = join(w.home, ".cursor", "skills", "demo");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# mine, by hand");
    const checked = verify(adapters, surface, readRoots(surface), "user");
    expect(checked.code, checked.lines.join("\n")).toBe(EXIT.clean);
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain(`foreign: ${foreign}`);
    expect(out).not.toContain("drift: demo @ cursor");
    expect(out).not.toContain("repair demo");
  });

  it("still reports drift for both harnesses that share a skills root", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    writeFileSync(join(w.home, ".agents", "skills", "demo", "SKILL.md"), "# edited");
    const checked = verify(adapters, surface, readRoots(surface), "user");
    expect(checked.code, checked.lines.join("\n")).toBe(EXIT.drift);
    const lines = diagnose(adapters, surface, readRoots(surface), "user").lines;
    expect(lines.some((line) => line.startsWith("drift: demo @ codex"))).toBe(true);
    expect(lines.some((line) => line.startsWith("drift: demo @ openhands"))).toBe(true);
  });

  it("reports a manifest-less skill directory named like an installed MCP server as foreign, not drift", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc");
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "srv", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "sh" } }));
    const registered = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "sh" }, targets: ["claude-code"], approved: true });
    expect(registered.code, registered.lines.join("\n")).toBe(EXIT.clean);
    const foreign = join(w.home, ".cursor", "skills", "srv");
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "SKILL.md"), "# mine, by hand");
    const answer = diagnose(adapters, surface, readRoots(surface), "user");
    const out = answer.lines.join("\n");
    expect(out).toContain(`foreign: ${foreign}`);
    expect(out).not.toContain("drift: srv @ cursor");
    expect(out).not.toContain("repair srv");
  });
});

describe("a lock entry whose targets name no known harness still owns its copy", () => {
  it.each([
    { label: "an empty target list", targets: [] as string[] },
    { label: "an unknown harness", targets: ["gone-harness"] },
  ])("reports drift for an edited copy when the lock entry holds $label", async ({ targets }) => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["claude-code"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { targets: string[] }[] };
    lock.entries[0]!.targets = targets;
    writeFileSync(lockPath, JSON.stringify(lock));
    writeTrustedState(surface, "user", { version: 1, records: [] });
    writeFileSync(join(w.home, ".claude", "skills", "demo", "SKILL.md"), "# edited");
    const checked = verify(adapters, surface, readRoots(surface), "user");
    expect(checked.code, checked.lines.join("\n")).toBe(EXIT.drift);
  });
});

describe("manifest source.kind other than local is refused where the source is taken in", () => {
  it.each(["git", "registry"])("installArtifact refuses a skill manifest with source.kind %s", async (kind) => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({
      kind: "skill", name: "demo", source: { kind, ref: "https://example.invalid/r" },
    }));
    const answer = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain(`manifest.json source.kind ${kind} is not supported; only local`);
    expect(existsSync(join(w.home, ".installagents", "lock.json"))).toBe(false);
    expect(existsSync(join(w.home, ".agents", "skills", "demo"))).toBe(false);
  });

  it("installServer refuses a git mcp_server manifest before the dialog, journal or write", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc");
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "srv", source: { kind: "git", ref: "https://example.invalid/r" }, server: { command: "node" },
    }));
    const answer = await installServer(adapters, surface, "user", { name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines).toEqual(["manifest.json source.kind git is not supported; only local"]);
    expect(existsSync(join(w.home, ".installagents"))).toBe(false);
    expect(existsSync(join(w.home, ".codex"))).toBe(false);
  });

  it("updateArtifact refuses a source whose manifest has changed to source.kind git", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({
      kind: "skill", name: "demo", source: { kind: "local", ref: w.skill },
    }));
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    writeFileSync(join(w.skill, "manifest.json"), JSON.stringify({
      kind: "skill", name: "demo", source: { kind: "git", ref: "https://example.invalid/r" },
    }));
    const answer = await updateArtifact(adapters, surface, "user", { name: "demo", approved: true });
    expect(answer.code).toBe(EXIT.needsHuman);
    expect(answer.lines.join("\n")).toContain("manifest.json source.kind git is not supported; only local");
  });

  it("verifies clean and removes a server whose stored manifest has source.kind git", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const serverDir = join(w.home, "srvsrc");
    mkdirSync(serverDir, { recursive: true });
    const manifest = {
      kind: "mcp_server", name: "srv", source: { kind: "local", ref: serverDir }, server: { command: "node" },
    };
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify(manifest));
    const registered = await installServer(adapters, surface, "user", {
      name: "srv", dir: serverDir, server: { command: "node" }, targets: ["codex"], approved: true,
    });
    expect(registered.code, registered.lines.join("\n")).toBe(EXIT.clean);
    const storedGit = JSON.stringify({ ...manifest, source: { kind: "git", ref: "https://example.invalid/r" } });
    const digest = new Store(join(w.home, ".installagents", "store")).putTree([
      { path: "manifest.json", mode: "file", content: Buffer.from(storedGit) },
    ]);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { version: number; entries: { name: string; digest: string }[] };
    writeFileSync(lockFile, `${JSON.stringify({ ...lock, entries: lock.entries.map((e) => (e.name === "srv" ? { ...e, digest } : e)) }, null, 2)}\n`);
    const state = readTrustedState(surface, "user").state;
    writeTrustedState(surface, "user", {
      ...state,
      serverClaims: (state.serverClaims ?? []).map((claim) => ({ ...claim, artifactDigest: digest })),
    });
    const checked = verify(adapters, surface, readRoots(surface), "user");
    expect(checked.code, checked.lines.join("\n")).toBe(EXIT.clean);
    expect(checked.lines.join("\n")).toContain("ok:");
    expect(checked.lines.join("\n")).not.toContain("not verified:");
    const removed = await remove(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
  });
});

describe("a license that looks like an ISO instant", () => {
  const INSTANT = "2026-12-31T23:59:59Z";

  it("installs a skill, then updates, removes and prunes without refusing its license", async () => {
    const w = world();
    writeFileSync(join(w.skill, "SKILL.md"), `---\nname: demo\ndescription: demo skill\nlicense: ${INSTANT}\n---\n# demo\n`);
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { name: string; license?: string }[] };
    expect(lock.entries[0]?.license).toBe(INSTANT);

    writeFileSync(join(w.skill, "SKILL.md"), `---\nname: demo\ndescription: demo skill\nlicense: ${INSTANT}\n---\n# demo v2\n`);
    const updated = await updateArtifact(adapters, surface, "user", { name: "demo", approved: true });
    expect(updated.code, updated.lines.join("\n")).toBe(EXIT.clean);
    expect(updated.lines.join("\n")).toContain("updated demo");

    const removed = await remove(adapters, surface, "user", { name: "demo", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);

    const out: string[] = [];
    const pruned = await runCli(["prune", "--confirm"], { ...surface, out: (line) => out.push(line), approveOs: async () => ({ approved: true }) });
    expect(pruned, out.join("\n")).toBe(EXIT.clean);
    expect(out.join("\n")).toContain("pruned");
  });

  it("installs an mcp_server whose manifest license is the same instant, then removes it", async () => {
    const w = world();
    const dir = join(w.home, "srvsrc");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "manifest.json"), JSON.stringify({
      kind: "mcp_server", name: "srv", license: INSTANT, source: { kind: "local", ref: dir }, server: { command: "node" },
    }));
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const installed = await installServer(adapters, surface, "user", { name: "srv", dir, server: { command: "node" }, targets: ["codex"], approved: true });
    expect(installed.code, installed.lines.join("\n")).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; license?: string }[] };
    expect(lock.entries[0]?.license).toBe(INSTANT);
    const removed = await remove(adapters, surface, "user", { name: "srv", approved: true, force: false });
    expect(removed.code, removed.lines.join("\n")).toBe(EXIT.clean);
  });

  it("recovers a scope stuck with a committed pending whose lockAfter carried the instant license", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    const first = await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false });
    expect(first.code, first.lines.join("\n")).toBe(EXIT.clean);
    const { state } = readTrustedState(surface, "user");
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as Lockfile;
    const at = "2026-12-30T12:00:00.000Z";
    const tx = "123e4567-e89b-42d3-a456-426614174000";
    const lockAfter: Lockfile = { ...lock, entries: lock.entries.map((e) => ({ ...e, license: INSTANT })) };
    const pending: StatePending = {
      version: 1, id: tx, verb: "install", at, artifact: { name: "demo", kind: "skill" },
      lockBefore: lock, lockAfter,
      recordsAfter: state.records, claimsAfter: state.serverClaims ?? [], parentDirs: [],
      committedAt: at,
      journalEvent: { event: { v: 1, at, verb: "install", name: "demo", scope: "user", by: "cli", result: "ok", targets: ["codex"], tx }, tx },
      entries: [],
    };
    writeTrustedState(surface, "user", { ...state, pending });
    const other = join(w.home, "other-skill");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    const next = await installArtifact(adapters, surface, "user", { dir: other, name: "other", targets: ["codex"], approved: true, force: false });
    expect(next.code, next.lines.join("\n")).toBe(EXIT.clean);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    const after = JSON.parse(readFileSync(lockPath, "utf8")) as { entries: { name: string; license?: string }[] };
    expect(after.entries.find((e) => e.name === "demo")?.license).toBe(INSTANT);
    expect(after.entries.some((e) => e.name === "other")).toBe(true);
    expect(existsSync(join(w.home, ".agents", "skills", "other", "SKILL.md"))).toBe(true);
  });

  it("refuses the next write before commit when the lock carries an installedAt entry, and writes once it is deleted", async () => {
    const w = world();
    const surface = { home: w.home, projectRoot: w.projectRoot };
    expect((await installArtifact(adapters, surface, "user", { dir: w.skill, name: "demo", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    // A second entry, so removing it still writes the edited one.
    const keeper = join(w.home, "keeper");
    mkdirSync(keeper, { recursive: true });
    writeFileSync(join(keeper, "SKILL.md"), "# keeper");
    expect((await installArtifact(adapters, surface, "user", { dir: keeper, name: "keeper", targets: ["codex"], approved: true, force: false })).code).toBe(EXIT.clean);
    const lockPath = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { version: 1; entries: Record<string, unknown>[] };
    lock.entries.find((e) => e.name === "demo")!.installedAt = "2026-10-18T09:00:00Z";
    const edited = `${JSON.stringify(lock, null, 2)}\n`;
    writeFileSync(lockPath, edited);
    const other = join(w.home, "other-skill");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "SKILL.md"), "# other");
    const refused = await installArtifact(adapters, surface, "user", { dir: other, name: "other", targets: ["codex"], approved: true, force: false });
    expect(refused.code, refused.lines.join("\n")).toBe(EXIT.needsHuman);
    expect(refused.lines.join("\n")).toContain("lock entry demo carries a date field");
    expect(existsSync(join(w.home, ".agents", "skills", "other"))).toBe(false);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
    expect(readFileSync(lockPath, "utf8")).toBe(edited);
    // The preview refuses too, and the verbs that only catch named errors answer instead of throwing.
    for (const answer of [
      await installArtifact(adapters, surface, "user", { dir: other, name: "other", targets: ["codex"], approved: false, force: false, planOnly: true }),
      await remove(adapters, surface, "user", { name: "keeper", approved: true, force: false }),
      await repair(adapters, surface, "user", { name: "demo", approved: true, force: true }),
    ]) {
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.needsHuman);
      expect(answer.lines.join("\n")).toContain("carries a date field: installedAt");
    }
    expect(readFileSync(lockPath, "utf8")).toBe(edited);

    const clean = JSON.parse(edited) as { version: 1; entries: Record<string, unknown>[] };
    delete clean.entries.find((e) => e.name === "demo")!.installedAt;
    writeFileSync(lockPath, `${JSON.stringify(clean, null, 2)}\n`);
    const retried = await installArtifact(adapters, surface, "user", { dir: other, name: "other", targets: ["codex"], approved: true, force: false });
    expect(retried.code, retried.lines.join("\n")).toBe(EXIT.clean);
    expect(existsSync(join(w.home, ".agents", "skills", "other", "SKILL.md"))).toBe(true);
    expect(readTrustedState(surface, "user").state.pending).toBeUndefined();
  });
});
