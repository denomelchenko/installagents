import { describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalPath, readState } from "../../core/src/state.js";
import { createHubTools } from "../../mcp/src/tools.js";
import { EXIT, runCli } from "../src/index.js";
import { serveSite } from "../src/site.js";

/** D-281: `<project>/.installagents` linked to the user's store, so one lock serves both. */
const KINDS = ["skill", "server"] as const;
type Kind = (typeof KINDS)[number];

function world(kind: Kind, { dangling = false } = {}) {
  const base = canonicalPath(mkdtempSync(join(tmpdir(), "shared-")));
  const at = (...parts: string[]) => join(base, ...parts);
  for (const dir of ["home", "proj", "other"]) mkdirSync(at(dir));
  const home = at("home"), proj = at("proj"), other = at("other");
  const name = kind === "skill" ? "demo" : "srv";
  const source = at(name);
  mkdirSync(source);
  const change = (version: string) => kind === "skill"
    ? writeFileSync(join(source, "SKILL.md"), `# ${version}`)
    : writeFileSync(join(source, "manifest.json"), JSON.stringify({ kind: "mcp_server", name, source: { kind: "local", ref: source }, digest: "a".repeat(64), targets: ["claude-code", "cursor"], provenance: { source }, server: { command: "node", args: [`${version}.js`] } }));
  change("v1");
  const link = (project: string) => symlinkSync(join(home, ".installagents"), join(project, ".installagents"));
  if (!dangling) mkdirSync(join(home, ".installagents"));
  link(proj);
  const lines: string[] = [];
  const deps = (cwd: string) => ({ home, projectRoot: cwd, out: (line: string) => lines.push(line), approveOs: async () => ({ approved: true as const }) });
  const run = async (cwd: string, ...argv: string[]) => {
    lines.length = 0;
    const code = await runCli(argv, deps(cwd));
    return { code, text: lines.join("\n") };
  };
  const install = async (cwd: string, scope: "user" | "project", target = "claude-code") => {
    const answer = await run(cwd, "install", source, "--name", name, "--target", target, ...(scope === "project" ? ["--project"] : []), "--confirm");
    expect(answer.code, answer.text).toBe(EXIT.clean);
  };
  const userHolds = () => kind === "skill"
    ? existsSync(join(home, ".claude", "skills", name))
    : existsSync(join(home, ".claude.json")) && readFileSync(join(home, ".claude.json"), "utf8").includes(name);
  const projectHolds = (root = proj) => kind === "skill"
    ? existsSync(join(root, ".claude", "skills", name))
    : existsSync(join(root, ".mcp.json")) && readFileSync(join(root, ".mcp.json"), "utf8").includes(name);
  const locked = () => (JSON.parse(readFileSync(join(home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; targets: string[] }[] }).entries.map((e) => `${e.name}:${e.targets.join(",")}`);
  const verify = async (cwd: string, ok: number = EXIT.clean) => {
    const answer = await run(cwd, "verify");
    expect(answer.code, answer.text).toBe(ok);
    return answer;
  };
  const remove = async (cwd: string, scope: "user" | "project") => {
    const answer = await run(cwd, "remove", name, ...(scope === "project" ? ["--project"] : []), "--confirm");
    expect(answer.code, answer.text).toBe(EXIT.clean);
  };
  return { base, home, proj, other, name, source, change, link, run, install, remove, verify, userHolds, projectHolds, locked, deps };
}

describe.each(KINDS)("a %s installed --project on a linked shared root (D-281)", (kind) => {
  it("reports no user copy and writes none, from the project, home and an unrelated directory", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    w.change("v2");
    for (const cwd of [w.proj, w.home, w.other]) {
      for (const verb of ["verify", "doctor"]) {
        const answer = await w.run(cwd, verb);
        expect(answer.code, answer.text).toBe(EXIT.clean);
        expect(answer.text).not.toMatch(/missing: |run repair|untrusted record/);
      }
      for (const verb of ["repair", "update", "remove"]) {
        const answer = await w.run(cwd, verb, w.name, "--confirm");
        expect(answer.code, answer.text).toBe(EXIT.needsHuman);
        expect(answer.text).toContain(`${w.name} is installed in the project at ${w.proj}`);
      }
    }
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, true]);
    expect(w.locked()).toEqual([`${w.name}:claude-code`]);
    for (const verb of ["repair", "update"]) expect((await w.run(w.proj, verb, w.name, "--project", "--confirm")).code).toBe(EXIT.clean);
    await w.remove(w.proj, "project");
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, false]);
    expect(w.locked()).toEqual([]);
  });

  it.each([["user", "project"], ["project", "user"]] as const)("removes the %s copy first and keeps the %s one", async (first, second) => {
    const w = world(kind);
    await w.install(w.proj, "project");
    await w.install(w.other, "user");
    await w.remove(first === "user" ? w.other : w.proj, first);
    expect([w.userHolds(), w.projectHolds()]).toEqual(first === "user" ? [false, true] : [true, false]);
    await w.verify(w.proj);
    await w.remove(second === "user" ? w.other : w.proj, second);
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, false]);
    expect(w.locked()).toEqual([]);
  });

  it.each([["user", "project"], ["project", "user"]] as const)("refuses a %s update that would strand the %s copy, and the printed route works", async (writer, holder) => {
    const w = world(kind);
    await w.install(w.proj, "project");
    await w.install(w.other, "user");
    w.change("v2");
    const cwd = writer === "user" ? w.other : w.proj;
    const update = () => w.run(cwd, "update", w.name, ...(writer === "project" ? ["--project"] : []), "--confirm");
    const refused = await update();
    expect(refused.code, refused.text).toBe(EXIT.needsHuman);
    expect(refused.text).toContain(`run installagents remove ${w.name}${holder === "project" ? " --project" : ""} --confirm`);
    const holderCwd = holder === "user" ? w.other : w.proj;
    await w.remove(holderCwd, holder);
    expect((await update()).code).toBe(EXIT.clean);
    await w.install(holderCwd, holder);
    await w.verify(w.proj);
    await w.verify(w.other);
  });

  it("leaves a harness only the user holds alone under --project", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    await w.install(w.other, "user", "cursor");
    for (const verb of ["repair", "update"]) {
      const answer = await w.run(w.proj, verb, w.name, "--project", "--confirm");
      expect(answer.code, answer.text).toBe(EXIT.clean);
    }
    await w.remove(w.proj, "project");
    expect(w.locked()).toEqual([`${w.name}:cursor`]);
    expect(existsSync(join(w.proj, ".cursor", kind === "skill" ? "skills" : "mcp.json", ...(kind === "skill" ? [w.name] : [])))).toBe(false);
    await w.verify(w.other);
  });

  it("keeps the entry while a second linked project holds it", async () => {
    const w = world(kind);
    const second = join(w.base, "second");
    mkdirSync(second);
    w.link(second);
    await w.install(w.proj, "project");
    await w.install(second, "project");
    await w.remove(w.proj, "project");
    expect(w.projectHolds(second)).toBe(true);
    await w.verify(second);
    await w.remove(second, "project");
    expect(w.locked()).toEqual([]);
  });

  it("can be removed after the project directory is deleted", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    rmSync(w.proj, { recursive: true });
    await w.verify(w.home);
    await w.remove(w.home, "user");
    expect(w.locked()).toEqual([]);
  });

  it("leaves no lock entry after one user remove when the project is deleted", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    await w.install(w.other, "user");
    rmSync(w.proj, { recursive: true });
    await w.remove(w.home, "user");
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, false]);
    expect(w.locked()).toEqual([]);
  });

  it("updates from home after the project is deleted and the source changes", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    await w.install(w.proj, "user");
    rmSync(w.proj, { recursive: true });
    w.change("v2");
    const answer = await w.run(w.home, "update", w.name, "--confirm");
    expect(answer.code, answer.text).toBe(EXIT.clean);
    expect(w.userHolds()).toBe(true);
  });

  it("lets the MCP tools forget a project that was deleted", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    rmSync(w.proj, { recursive: true });
    const fromHome = createHubTools({ home: w.home, projectRoot: w.home, approveOs: async () => ({ approved: true as const }) });
    const answer = await fromHome.call("hub_remove", { name: w.name });
    expect(answer.ok, answer.lines.join("\n")).toBe(true);
    expect(w.locked()).toEqual([]);
  });

  it("asks for the link back when the project lost it before a user remove", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    rmSync(join(w.proj, ".installagents"));
    const refused = await w.run(w.home, "remove", w.name, "--confirm");
    expect(refused.code, refused.text).toBe(EXIT.needsHuman);
    expect(refused.text).toContain(`${w.name} is installed in the project at ${w.proj}`);
    expect(refused.text).toContain(`; restore the link ${w.proj}/.installagents -> ${join(w.home, ".installagents")} first`);
    expect(w.locked()).toEqual([`${w.name}:claude-code`]);
  });

  it("asks for the link back when a user update would strand the project copy", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    await w.install(w.other, "user");
    rmSync(join(w.proj, ".installagents"));
    w.change("v2");
    const refused = await w.run(w.home, "update", w.name, "--confirm");
    expect(refused.code, refused.text).toBe(EXIT.needsHuman);
    expect(refused.text).toContain(`; restore the link ${w.proj}/.installagents -> ${join(w.home, ".installagents")} first`);
  });

  it("still works when the link dangles at install time", async () => {
    const w = world(kind, { dangling: true });
    await w.install(w.proj, "project");
    await w.verify(w.proj);
    await w.verify(w.home);
    await w.remove(w.proj, "project");
    expect(w.locked()).toEqual([]);
  });

  it("still reports a deleted user copy, with a record or without one", async () => {
    const w = world(kind);
    await w.install(w.other, "user");
    rmSync(join(w.home, kind === "skill" ? ".claude/skills/demo" : ".claude.json"), { recursive: true });
    expect((await w.verify(w.other, 1)).text).toContain(`missing: ${w.name}`);
    expect((await w.run(w.other, "repair", w.name, "--confirm")).code).toBe(EXIT.clean);
    rmSync(join(w.home, kind === "skill" ? ".claude/skills/demo" : ".claude.json"), { recursive: true });
    rmSync(join(w.home, ".installagents", "state.json"));
    expect((await w.verify(w.other, 1)).text).toContain(`missing: ${w.name}`);
  });

  it("shows no missing user copy on the served installed page", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    for (const cwd of [w.proj, w.other]) {
      const { url, close } = await serveSite(w.deps(cwd), 0);
      try {
        const page = await (await fetch(new URL("/installed.html", url))).text();
        const text = page.replace(/<style[\s\S]*?<\/style>/g, "").replace(/<[^>]+>/g, " ");
        expect(text).toContain("Installed");
        expect(text).not.toMatch(/missing/i);
      } finally {
        await close();
      }
    }
  });

  it("is updated, repaired and removed in the project by the MCP tools, and is not the user's elsewhere", async () => {
    const w = world(kind);
    await w.install(w.proj, "project");
    const approveOs = async () => ({ approved: true as const });
    const elsewhere = createHubTools({ home: w.home, projectRoot: w.other, approveOs });
    for (const tool of ["hub_repair", "hub_update", "hub_remove"] as const) expect((await elsewhere.call(tool, { name: w.name })).ok, tool).toBe(false);
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, true]);
    const here = createHubTools({ home: w.home, projectRoot: w.proj, approveOs });
    for (const tool of ["hub_repair", "hub_update", "hub_remove"] as const) {
      const answer = await here.call(tool, { name: w.name });
      expect(answer.ok, `${tool}: ${answer.lines.join("\n")}`).toBe(true);
    }
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, false]);
  });

  it("refuses a --project install that would strand the user's copy at another version", async () => {
    const w = world(kind);
    await w.install(w.other, "user");
    w.change("v2");
    const refused = await w.run(w.proj, "install", w.source, "--name", w.name, "--target", "claude-code", "--project", "--confirm");
    expect(refused.code, refused.text).toBe(EXIT.needsHuman);
    expect(refused.text).toContain(`refused: ${w.name} is also installed at`);
    expect(refused.text).toContain(`run installagents remove ${w.name} --confirm`);
    expect([w.userHolds(), w.projectHolds()]).toEqual([true, false]);
    expect(w.locked()).toEqual([`${w.name}:claude-code`]);
  });

  it("refuses a --project install with no record of where the user copy is until repair", async () => {
    const w = world(kind);
    await w.install(w.other, "user");
    rmSync(join(w.home, ".installagents", "state.json"));
    const refused = await w.run(w.proj, "install", w.source, "--name", w.name, "--target", "claude-code", "--project", "--confirm");
    expect(refused.code, refused.text).toBe(EXIT.needsHuman);
    expect(refused.text).toContain(`refused: ${w.name} is installed for claude-code with no record of where; run installagents repair ${w.name} --confirm, then retry`);
    const repaired = await w.run(w.other, "repair", w.name, "--confirm");
    expect(repaired.code, repaired.text).toBe(EXIT.clean);
    const retried = await w.run(w.proj, "install", w.source, "--name", w.name, "--target", "claude-code", "--project", "--confirm");
    expect(retried.code, retried.text).toBe(EXIT.clean);
    await w.remove(w.proj, "project");
    await w.remove(w.other, "user");
    expect([w.userHolds(), w.projectHolds()]).toEqual([false, false]);
    expect(w.locked()).toEqual([]);
  });

  it("refuses project verbs in a linked project that did not install it", async () => {
    const w = world(kind);
    const second = join(w.base, "second");
    mkdirSync(second);
    w.link(second);
    await w.install(w.proj, "project");
    const before = w.locked();
    for (const verb of ["repair", "update", "remove"]) {
      const answer = await w.run(second, verb, w.name, "--project", "--confirm");
      expect(answer.code, answer.text).toBe(EXIT.needsHuman);
      expect(answer.text).toContain(`${w.name} is not installed in this project; it is installed in the project at ${w.proj}`);
    }
    expect(w.projectHolds(second)).toBe(false);
    expect(w.locked()).toEqual(before);
  });

  it("writes the cursor project copy on hub_update when the shared lock holds cursor elsewhere", async () => {
    const w = world(kind);
    const second = join(w.base, "second");
    mkdirSync(second);
    w.link(second);
    await w.install(w.proj, "project");
    await w.install(second, "project", "cursor");
    const here = createHubTools({ home: w.home, projectRoot: w.proj, approveOs: async () => ({ approved: true as const }) });
    const answer = await here.call("hub_update", { name: w.name, targets: ["cursor"] });
    expect(answer.ok, answer.lines.join("\n")).toBe(true);
    const cursorCopy = kind === "skill"
      ? existsSync(join(w.proj, ".cursor", "skills", w.name))
      : existsSync(join(w.proj, ".cursor", "mcp.json")) && readFileSync(join(w.proj, ".cursor", "mcp.json"), "utf8").includes(w.name);
    expect(cursorCopy).toBe(true);
  });
});

describe("the project mark in signed state (D-281)", () => {
  it("refuses a record or claim whose projectRoot is not a normalized absolute path", () => {
    const at = new Date().toISOString();
    const record = { target: "/t/demo", digest: "a".repeat(64), state: "committed", at, projectRoot: "relative" };
    const claim = { kind: "mcp_server", name: "srv", artifactDigest: "a".repeat(64), adapterId: "cursor", siteFile: "/t/mcp.json", expectedFragmentDigest: "a".repeat(64), state: "committed", at, projectRoot: "/t/../x" };
    const file = join(mkdtempSync(join(tmpdir(), "state-")), "state.json");
    for (const document of [{ version: 1, records: [record] }, { version: 1, records: [], serverClaims: [claim] }]) {
      writeFileSync(file, JSON.stringify(document));
      expect(() => readState(file)).toThrow(/projectRoot/);
    }
  });
});
