#!/usr/bin/env node
// Drives the published CLI and MCP server the way a user and an agent do: read-only checks run
// through the real packed bins over stdio. Write flows import the built modules (the clean
// installed tarball with --clean) in child scripts that inject the approved approveOs seam.
// The real native OS approval dialog is not opened or clicked by this script: that click and the
// OS-level dialog itself stay unverified here. Runs against throwaway HOMEs so it cannot touch
// the real ~/.claude or ~/.agents directories. Exits non-zero if an assertion fails.
//
// `--clean` (or INSTALLAGENTS_E2E_CLEAN=1) installs the packed tarball offline into a temp
// directory and runs both bins and the module seam from there. `INSTALLAGENTS_E2E_PREFIX`
// points at a prefix where npm installed the packed tarball (`npm install --prefix`), and
// runs both bins and the seam from <prefix>/node_modules/installagents instead.
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cleanMode = process.argv.includes("--clean") || process.env.INSTALLAGENTS_E2E_CLEAN === "1";
const work = mkdtempSync(join(tmpdir(), "installagents-e2e-"));
const home = join(work, "home");
const homeCli = join(work, "home-cli");
mkdirSync(home, { recursive: true });
mkdirSync(homeCli, { recursive: true });

const skillDir = join(work, "demo-skill");
mkdirSync(skillDir, { recursive: true });
const sourceFile = join(skillDir, "SKILL.md");
const initialSkill = "---\nname: demo-skill\ndescription: Fixture skill for the end-to-end MCP run.\n---\n\n# demo-skill\n";
writeFileSync(sourceFile, initialSkill);

const cliSkillDir = join(work, "cli-skill");
mkdirSync(cliSkillDir, { recursive: true });
const cliSourceFile = join(cliSkillDir, "SKILL.md");
const cliInitialSkill = "---\nname: cli-skill\ndescription: Fixture skill for the end-to-end CLI run.\n---\n\n# cli-skill\n";
writeFileSync(cliSourceFile, cliInitialSkill);

const problems = [];
const steps = [];
const check = (label, ok, detail = "") => {
  (ok ? steps : problems).push(`${label}${detail ? ` - ${detail}` : ""}`);
};
const firstLine = (error) => String(error?.message ?? error).split("\n")[0];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
/** One digest for a flat tree, matching packages/core/src/store.ts treeDigest. */
const treeDigestOf = (files) => sha256(Buffer.from([...files]
  .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  .map((f) => `${f.path}\u0000${f.mode}\u0000${f.mode === "symlink" ? (f.target ?? "") : sha256(f.content ?? Buffer.alloc(0))}\n`).join("")));
/** Digest of an installed directory in the same flat shape as treeDigestOf. */
const dirTreeDigest = (dir) => {
  if (!existsSync(dir)) return null;
  const files = [];
  const walk = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isSymbolicLink()) files.push({ path: rel, mode: "symlink", target: readlinkSync(full) });
      else if (entry.isFile()) files.push({ path: rel, mode: "file", content: readFileSync(full) });
    }
  };
  walk(dir, "");
  return treeDigestOf(files);
};
const readLockEntries = (homeDir) => {
  const path = join(homeDir, ".installagents", "lock.json");
  if (!existsSync(path)) return [];
  try { return JSON.parse(readFileSync(path, "utf8")).entries ?? []; } catch { return []; }
};
const journalRefusals = (homeDir, name) => {
  const path = join(homeDir, ".installagents", "journal.jsonl");
  if (!existsSync(path)) return 0;
  return readFileSync(path, "utf8").split("\n").filter(Boolean).reduce((count, line) => {
    try { const event = JSON.parse(line); return count + (event.verb === "refusal" && event.name === name ? 1 : 0); } catch { return count; }
  }, 0);
};

// The temp HOME must not hide the corepack cache that holds the pinned pnpm shim.
const toolEnv = { ...process.env, COREPACK_ENABLE_NETWORK: "0", COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), ".cache", "node", "corepack") };
const runtimeEnv = (homeDir, extra = {}) => {
  // The runner's own harness variables would make the bins refuse; a check that wants one passes it in `extra`.
  const dropped = ["NODE_PATH", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_CONFIG_HOME"];
  const env = Object.fromEntries(Object.entries(process.env).filter(([key, value]) => !dropped.includes(key) && value !== undefined));
  return { ...env, HOME: homeDir, ...extra };
};

/** Installs the packed tarball offline with the reviewed lockfile and pinned pnpm; asserts containment. */
function materializeCleanPackage() {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const pin = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager ?? "")?.[1];
  if (!pin) throw new Error("package.json packageManager does not pin an exact pnpm version");
  const version = spawnSync("pnpm", ["--version"], { cwd: root, encoding: "utf8", env: toolEnv });
  if (version.status !== 0 || version.stdout.trim() !== pin) throw new Error(`clean mode requires pnpm ${pin}; got ${version.status === 0 ? version.stdout.trim() : firstLine(version.error ?? version.stderr)}`);
  const storeRun = spawnSync("pnpm", ["store", "path"], { cwd: root, encoding: "utf8", env: toolEnv });
  const store = storeRun.stdout.trim();
  if (storeRun.status !== 0 || !store) throw new Error(`pnpm store path failed: ${firstLine(storeRun.error ?? storeRun.stderr)}`);
  const packDir = join(work, "pack");
  mkdirSync(packDir);
  const tgz = execFileSync("npm", ["pack", "--pack-destination", packDir], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop();
  const extract = join(packDir, "extract");
  mkdirSync(extract);
  execFileSync("tar", ["-xzf", join(packDir, tgz), "-C", extract]);
  const pkgDir = join(extract, "package");
  copyFileSync(join(root, "pnpm-lock.yaml"), join(pkgDir, "pnpm-lock.yaml"));
  const installHome = join(work, "install-home");
  mkdirSync(installHome);
  const install = spawnSync("pnpm", ["install", "--prod", "--frozen-lockfile", "--offline", "--ignore-scripts", "--node-linker=hoisted", "--store-dir", store], { cwd: pkgDir, encoding: "utf8", env: { ...toolEnv, HOME: installHome, CI: "true" } });
  if (install.status !== 0) throw new Error(`offline install failed (${install.status}): ${firstLine(install.stderr || install.stdout || install.error)}`);
  const nodeModules = join(pkgDir, "node_modules");
  if (!existsSync(nodeModules) || lstatSync(nodeModules).isSymbolicLink()) throw new Error("clean install produced no real hoisted node_modules directory");
  const rootReal = realpathSync(root);
  let count = 0;
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const resolved = realpathSync(full);
      count += 1;
      if (resolved === rootReal || resolved.startsWith(rootReal + sep)) throw new Error(`clean package entry ${full.slice(pkgDir.length + 1)} resolves under the checkout: ${resolved}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(pkgDir);
  check("clean tarball installed offline; every resolved entry stays outside the checkout", count > 0, `${count} entries checked`);
  return { cliBin: join(pkgDir, pkg.bin.installagents), mcpBin: join(pkgDir, pkg.bin["installagents-mcp"]), distDir: join(pkgDir, "dist") };
}

/** Uses the package npm installed into a prefix; refuses a missing or checkout-resolved copy. */
function materializePrefixPackage(prefix) {
  const pkgDir = join(prefix, "node_modules", "installagents");
  if (!existsSync(pkgDir)) throw new Error(`INSTALLAGENTS_E2E_PREFIX ${prefix} has no node_modules/installagents; install the packed tarball with npm install --prefix first`);
  const resolved = realpathSync(pkgDir);
  const rootReal = realpathSync(root);
  if (resolved === rootReal || resolved.startsWith(rootReal + sep)) throw new Error(`prefixed package ${resolved} resolves under the checkout`);
  const pkg = JSON.parse(readFileSync(join(resolved, "package.json"), "utf8"));
  const cli = pkg.bin?.installagents;
  const mcp = pkg.bin?.["installagents-mcp"];
  if (!cli || !mcp) throw new Error("prefixed package declares no installagents bins");
  return { cliBin: join(resolved, cli), mcpBin: join(resolved, mcp), distDir: join(resolved, "dist") };
}

// Test harness only: a child imports the built CLI or MCP module and injects a scripted OS
// approver through the approveOs dependency. Production runCli/createHubTools use
// requestOsApproval; no environment variable or wire argument can approve a write.
const SEAM_RUNNER = [
  'import { readFileSync, writeFileSync } from "node:fs";',
  'import { pathToFileURL } from "node:url";',
  'const [mode, modulePath, home, projectRoot, payloadPath, resultPath] = process.argv.slice(2);',
  'const payload = JSON.parse(readFileSync(payloadPath, "utf8"));',
  'const mod = await import(pathToFileURL(modulePath).href);',
  'let decision = "cancelled";',
  'let approvals = [];',
  'const approveOs = async (request) => {',
  '  approvals.push({ verb: request.verb, name: request.name, scope: request.scope, digest: request.digest, summary: request.summary });',
  '  return decision === "approve" ? { approved: true } : { approved: false, reason: decision };',
  '};',
  'const takeApprovals = () => { const seen = approvals; approvals = []; return seen; };',
  'const results = [];',
  'if (mode === "cli") {',
  '  for (const step of payload.steps) {',
  '    decision = step.decision;',
  '    const lines = [];',
  '    const code = await mod.runCli(step.argv, { home, projectRoot, out: (line) => lines.push(line), approveOs });',
  '    results.push({ code, lines, approvals: takeApprovals() });',
  '  }',
  '} else {',
  '  const hub = mod.createHubTools({ home, projectRoot, approveOs });',
  '  for (const item of payload.calls) {',
  '    decision = item.decision;',
  '    const result = await hub.call(item.tool, item.args ?? {});',
  '    results.push({ result, approvals: takeApprovals() });',
  '  }',
  '}',
  'writeFileSync(resultPath, JSON.stringify({ results }));',
].join("\n");
writeFileSync(join(work, "seam-runner.mjs"), SEAM_RUNNER);

let cliBin = join(root, "dist/cli/src/bin.js");
let mcpBin = join(root, "dist/mcp/src/bin.js");
let distDir = join(root, "dist");
let ready = true;
const prefixMode = process.env.INSTALLAGENTS_E2E_PREFIX;
if (prefixMode) {
  try {
    const installed = materializePrefixPackage(prefixMode);
    cliBin = installed.cliBin;
    mcpBin = installed.mcpBin;
    distDir = installed.distDir;
  } catch (error) {
    problems.push(`prefix tarball mode: ${firstLine(error)}`);
    ready = false;
  }
} else if (cleanMode) {
  try {
    const packed = materializeCleanPackage();
    cliBin = packed.cliBin;
    mcpBin = packed.mcpBin;
    distDir = packed.distDir;
  } catch (error) {
    problems.push(`clean tarball mode: ${firstLine(error)}`);
    ready = false;
  }
}

let seamCount = 0;
function runSeam(mode, payload, homeDir) {
  const index = ++seamCount;
  const payloadPath = join(work, `seam-${index}-in.json`);
  const resultPath = join(work, `seam-${index}-out.json`);
  writeFileSync(payloadPath, JSON.stringify(payload));
  const modulePath = join(distDir, mode === "cli" ? "cli/src/index.js" : "mcp/src/tools.js");
  const child = spawnSync(process.execPath, [join(work, "seam-runner.mjs"), mode, modulePath, homeDir, work, payloadPath, resultPath], { cwd: work, env: runtimeEnv(homeDir), encoding: "utf8", timeout: 60000 });
  if (child.status !== 0 || !existsSync(resultPath)) {
    const detail = (child.stderr || child.stdout || child.error?.message || "").trim().split("\n").slice(-3).join(" | ");
    throw new Error(`seam ${mode} (${modulePath}) failed (exit ${child.status}): ${detail}`);
  }
  return JSON.parse(readFileSync(resultPath, "utf8")).results;
}

async function checkReadOnlyBins() {
  const listRun = spawnSync(process.execPath, [cliBin, "list", "--json"], { cwd: work, env: runtimeEnv(home), encoding: "utf8" });
  let listJson = null;
  try { listJson = JSON.parse(listRun.stdout); } catch { listJson = null; }
  check("packed CLI list --json exits 0 and prints only {rows}", listRun.status === 0 && listJson !== null && Object.keys(listJson).join(",") === "rows" && Array.isArray(listJson.rows) && listJson.rows.length === 0, `exit=${listRun.status} keys=${listJson ? Object.keys(listJson).join(",") : "unparsable"}`);

  // D-42: only a real bin reads the process environment. A preview writes nothing and opens no dialog.
  const moved = spawnSync(process.execPath, [cliBin, "install", skillDir, "--target", "claude-code"], { cwd: work, env: runtimeEnv(home, { CLAUDE_CONFIG_DIR: join(work, "elsewhere") }), encoding: "utf8" });
  check("packed CLI refuses a harness whose directory variable points elsewhere", moved.status === 5 && moved.stdout.includes("refused: CLAUDE_CONFIG_DIR is set to "), `exit=${moved.status} ${firstLine(moved.stdout)}`);

  // D-44: the printed unlock command has to run as printed, from another directory, with a space in the path.
  const project = join(work, "my project");
  mkdirSync(join(project, ".installagents"), { recursive: true });
  const writer = join(project, ".installagents", "lock.json.writer");
  writeFileSync(writer, String(spawnSync(process.execPath, ["-e", ""]).pid));
  const doctor = spawnSync(process.execPath, [cliBin, "doctor", "--project"], { cwd: project, env: runtimeEnv(home), encoding: "utf8" });
  const command = /clear it with: (.*)$/m.exec(doctor.stdout)?.[1] ?? "";
  const unlocked = spawnSync("sh", ["-c", command], { cwd: work, env: runtimeEnv(home), encoding: "utf8" });
  check("the printed unlock command clears a dead project writer as printed", command.includes("unlock --project") && unlocked.status === 0 && !existsSync(writer), `exit=${unlocked.status} command=${command}`);

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [mcpBin],
    cwd: work,
    env: runtimeEnv(home),
  });
  const client = new Client({ name: "e2e-agent", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    check("agent lists the hub tools", tools.length === 9, `${tools.length} tools: ${tools.map((t) => t.name).join(", ")}`);

    // The install target is required by the published schema; this checks the schema without
    // calling a write tool over the wire (a real write would request the native OS dialog).
    const installSchema = tools.find((t) => t.name === "hub_install")?.inputSchema ?? {};
    const installRequired = Array.isArray(installSchema.required) ? installSchema.required : [];
    const targetSchema = installSchema.properties?.target ?? {};
    check("hub_install schema requires a string target", installRequired.includes("target") && targetSchema.type === "string", `required=${JSON.stringify(installRequired)}`);

    // The honest observation: a fresh agent cannot discover anything yet, because
    // hub_search reads the install lock rather than a catalog. See design/open-points.md.
    const freshResult = await client.callTool({ name: "hub_search", arguments: { query: "demo" } });
    const freshText = freshResult.content?.[0]?.text ?? "";
    let fresh = {};
    try { fresh = JSON.parse(freshText); } catch { fresh = { parse_failed: freshText.slice(0, 200) }; }
    check("hub_search on a fresh hub returns an empty catalog (known gap, not a pass)", Array.isArray(fresh.data) && fresh.data.length === 0, `data=${JSON.stringify(fresh.data)}`);
  } finally {
    await client.close().catch(() => {});
  }

  // D-101: a process with no HOME must refuse instead of answering every tool from an empty hub.
  const envNoHome = Object.fromEntries(Object.entries(runtimeEnv(home)).filter(([key]) => key !== "HOME"));
  const noHome = spawnSync(process.execPath, [mcpBin], { cwd: work, env: envNoHome, encoding: "utf8" });
  check("the server refuses to start with no HOME", noHome.status === 5, `exit=${noHome.status}`);
  check("...and says why", (noHome.stderr ?? "").includes("HOME is not set"), (noHome.stderr ?? "").trim());
}

function mcpLifecycle() {
  const src = readFileSync(sourceFile);
  const srcDigest = sha256(src);
  const initialTreeDigest = treeDigestOf([{ path: "SKILL.md", mode: "file", content: src }]);
  const targets = [
    ["claude-code", join(home, ".claude/skills/demo-skill")],
    ["codex", join(home, ".agents/skills/demo-skill")],
  ];
  const untouched = () => targets.every(([, dir]) => !existsSync(dir)) && !existsSync(join(home, ".cursor/skills/demo-skill")) && readLockEntries(home).every((e) => e.name !== "demo-skill");

  // Denied approval: the MCP caller gets a preview/plan refusal, the refusal is journaled, and
  // nothing is written to any target or to the lock.
  const [deniedInstall] = runSeam("mcp", {
    calls: [{ tool: "hub_install", args: { path: skillDir, target: "claude-code,codex" }, decision: "cancelled" }],
  }, home);
  check("hub_install without OS approval answers a preview and writes nothing",
    deniedInstall.result.ok === false && deniedInstall.result.data?.needsConfirmation === true && deniedInstall.result.data?.approval === "cancelled" && deniedInstall.approvals.length === 1 && untouched(),
    `exit=${deniedInstall.result.exit} approval=${deniedInstall.result.data?.approval} approvals=${deniedInstall.approvals.length}`);
  check("hub_install denial asks the OS once for the install",
    deniedInstall.approvals.length === 1 && deniedInstall.approvals[0].verb === "install" && /^[0-9a-f]{64}$/.test(deniedInstall.approvals[0].digest ?? ""), JSON.stringify(deniedInstall.approvals));
  // A fresh HOME is never mutated by a read or a refusal: no state root, lock or journal appears.
  const stateRoot = join(home, ".installagents");
  check("hub_install denial on a fresh HOME writes no state root, lock or journal", untouched() && !existsSync(stateRoot), `stateRoot=${existsSync(stateRoot)} refusals=${journalRefusals(home, "demo-skill")}`);

  const [install, inspect, verify] = runSeam("mcp", {
    calls: [
      { tool: "hub_install", args: { path: skillDir, target: "claude-code,codex" }, decision: "approve" },
      { tool: "hub_inspect", args: { name: "demo-skill" }, decision: "cancelled" },
      { tool: "hub_verify", args: {}, decision: "cancelled" },
    ],
  }, home);
  const installApproval = install.approvals[0];
  check("hub_install with OS approval asks once with the plan digest and succeeds",
    install.result.ok === true && install.approvals.length === 1 && installApproval.verb === "install" && installApproval.summary.includes("demo-skill") && /^[0-9a-f]{64}$/.test(installApproval.digest ?? ""),
    `exit=${install.result.exit} approvals=${install.approvals.length} summary=${installApproval?.summary}`);
  for (const [id, dir] of targets) {
    const p = join(dir, "SKILL.md");
    const bytes = existsSync(p) ? readFileSync(p) : null;
    check(`${id} installed bytes match the source byte for byte (sha256 ${srcDigest.slice(0, 12)})`, bytes !== null && bytes.equals(src) && sha256(bytes) === srcDigest);
    check(`${id} installed tree digest matches the source tree digest`, dirTreeDigest(dir) === initialTreeDigest, `dir=${dirTreeDigest(dir)} expected=${initialTreeDigest}`);
  }
  const entry = readLockEntries(home).find((e) => e.name === "demo-skill");
  check("lock entry digest matches the source tree digest and names both targets",
    entry?.digest === initialTreeDigest && ["claude-code", "codex"].every((t) => entry.targets?.includes(t)),
    `digest=${entry?.digest} targets=${JSON.stringify(entry?.targets)}`);
  const inspected = inspect.result;
  const inspectEntry = inspected.data?.entry;
  const axes = Object.keys(inspected.data?.trust ?? {});
  check("hub_inspect reports four independent trust axes", axes.length === 4, axes.join(", "));
  check("hub_inspect lock digest matches the source tree digest", inspectEntry?.digest === initialTreeDigest, `entry=${inspectEntry?.digest} expected=${initialTreeDigest}`);
  check("hub_inspect lock names both installed targets", ["claude-code", "codex"].every((t) => Array.isArray(inspectEntry?.targets) && inspectEntry.targets.includes(t)), `targets=${JSON.stringify(inspectEntry?.targets)}`);
  const rows = Array.isArray(inspected.data?.rows) ? inspected.data.rows : [];
  check("hub_inspect reports both targets as hub-owned copies", ["claude-code", "codex"].every((h) => rows.some((r) => r.harness === h && r.origin === "hub" && r.state === "copy")), rows.map((r) => `${r.harness}:${r.origin}/${r.state}`).join(", "));
  check("hub_verify is clean after install", verify.result.ok === true && verify.result.exit === 0 && inspect.approvals.length === 0 && verify.approvals.length === 0, `exit=${verify.result.exit}`);

  // Update: the source changes, and the requested target list is additive. Asking only for
  // cursor must keep and refresh claude-code and codex, and add cursor. An empty list is refused.
  writeFileSync(sourceFile, `${initialSkill}\nUpdated fixture body for the update flow.\n`);
  const updatedSrc = readFileSync(sourceFile);
  const updatedFileDigest = sha256(updatedSrc);
  const updatedTreeDigest = treeDigestOf([{ path: "SKILL.md", mode: "file", content: updatedSrc }]);
  const [emptyUpdate] = runSeam("mcp", {
    calls: [{ tool: "hub_update", args: { name: "demo-skill", targets: [] }, decision: "cancelled" }],
  }, home);
  check("hub_update rejects an empty target list", emptyUpdate.result.ok !== true && emptyUpdate.approvals.length === 0, `error=${emptyUpdate.result.data?.error ?? emptyUpdate.result.data?.approval}`);
  const [update, inspectUpdated, verifyUpdated] = runSeam("mcp", {
    calls: [
      { tool: "hub_update", args: { name: "demo-skill", targets: ["cursor"] }, decision: "approve" },
      { tool: "hub_inspect", args: { name: "demo-skill" }, decision: "cancelled" },
      { tool: "hub_verify", args: {}, decision: "cancelled" },
    ],
  }, home);
  check("hub_update with targets [cursor] asks once and reports a changed digest",
    update.result.ok === true && update.approvals.length === 1 && update.approvals[0].verb === "update" && update.result.data?.unchanged === false && Array.isArray(update.result.data?.to) && update.result.data.to.includes(updatedTreeDigest) && Array.isArray(update.result.data?.from) && update.result.data.from.every((d, i) => d !== update.result.data.to[i]),
    `exit=${update.result.exit} approvals=${update.approvals.length} from=${JSON.stringify(update.result.data?.from)} to=${JSON.stringify(update.result.data?.to)}`);
  const updatedTargets = [
    ...targets,
    ["cursor", join(home, ".cursor/skills/demo-skill")],
  ];
  for (const [id, dir] of updatedTargets) {
    const p = join(dir, "SKILL.md");
    const bytes = existsSync(p) ? readFileSync(p) : null;
    check(`${id} carries the updated bytes after the additive update (sha256 ${updatedFileDigest.slice(0, 12)})`, bytes !== null && bytes.equals(updatedSrc) && sha256(bytes) === updatedFileDigest);
    check(`${id} tree digest matches the updated source tree digest`, dirTreeDigest(dir) === updatedTreeDigest, `dir=${dirTreeDigest(dir)} expected=${updatedTreeDigest}`);
  }
  const updatedEntry = inspectUpdated.result.data?.entry;
  check("hub_inspect lock digest and targets follow the additive update", updatedEntry?.digest === updatedTreeDigest && ["claude-code", "codex", "cursor"].every((t) => Array.isArray(updatedEntry?.targets) && updatedEntry.targets.includes(t)), `digest=${updatedEntry?.digest} targets=${JSON.stringify(updatedEntry?.targets)}`);
  const rowsUpdated = Array.isArray(inspectUpdated.result.data?.rows) ? inspectUpdated.result.data.rows : [];
  check("hub_inspect reports all three targets as hub-owned copies after update", ["claude-code", "codex", "cursor"].every((h) => rowsUpdated.some((r) => r.harness === h && r.origin === "hub" && r.state === "copy")), rowsUpdated.map((r) => `${r.harness}:${r.origin}/${r.state}`).join(", "));
  check("hub_verify is clean after the additive update", verifyUpdated.result.ok === true && verifyUpdated.result.exit === 0 && update.approvals.length === 1 && inspectUpdated.approvals.length === 0 && verifyUpdated.approvals.length === 0, `exit=${verifyUpdated.result.exit}`);

  // Tamper, then confirm the hub notices.
  const victim = join(home, ".claude/skills/demo-skill/SKILL.md");
  writeFileSync(victim, `${readFileSync(victim, "utf8")}tampered\n`);
  const [drifted] = runSeam("mcp", { calls: [{ tool: "hub_verify", args: {}, decision: "cancelled" }] }, home);
  check("hub_verify reports drift after a byte changes", drifted.result.exit === 3 && drifted.result.ok === false && drifted.approvals.length === 0, `exit=${drifted.result.exit}`);

  const refusalsBeforeRemove = journalRefusals(home, "demo-skill");
  const [deniedRemove] = runSeam("mcp", {
    calls: [{ tool: "hub_remove", args: { name: "demo-skill" }, decision: "cancelled" }],
  }, home);
  check("hub_remove denial returns a preview, journals the refusal and leaves every target in place",
    deniedRemove.result.ok === false && deniedRemove.result.data?.needsConfirmation === true && deniedRemove.result.data?.approval === "cancelled" && deniedRemove.approvals.length === 1 && deniedRemove.approvals[0].verb === "remove" && updatedTargets.every(([, dir]) => existsSync(join(dir, "SKILL.md"))) && journalRefusals(home, "demo-skill") > refusalsBeforeRemove,
    `exit=${deniedRemove.result.exit} approval=${deniedRemove.result.data?.approval} approvals=${deniedRemove.approvals.length}`);

  const [removed] = runSeam("mcp", {
    calls: [{ tool: "hub_remove", args: { name: "demo-skill" }, decision: "approve" }],
  }, home);
  check("hub_remove with OS approval asks once and succeeds", removed.result.ok === true && removed.approvals.length === 1 && removed.approvals[0].verb === "remove" && /^[0-9a-f]{64}$/.test(removed.approvals[0].digest ?? ""), `exit=${removed.result.exit} approvals=${removed.approvals.length}`);
  check("hub_remove deleted the installed bytes from every target", updatedTargets.every(([, dir]) => !existsSync(dir)) && readLockEntries(home).every((e) => e.name !== "demo-skill"));
}

function cliLifecycle() {
  const cliSrc = readFileSync(cliSourceFile);
  const cliSrcDigest = sha256(cliSrc);
  const cliTreeDigest = treeDigestOf([{ path: "SKILL.md", mode: "file", content: cliSrc }]);
  const cliTargets = [
    ["claude-code", join(homeCli, ".claude/skills/cli-skill")],
    ["codex", join(homeCli, ".agents/skills/cli-skill")],
  ];
  const cliUntouched = () => cliTargets.every(([, dir]) => !existsSync(dir)) && readLockEntries(homeCli).every((e) => e.name !== "cli-skill");

  const [denied] = runSeam("cli", {
    steps: [{ argv: ["install", cliSkillDir, "--target", "claude-code,codex", "--confirm"], decision: "cancelled" }],
  }, homeCli);
  check("CLI install denial exits 5 with the cancelled sentence and writes nothing",
    denied.code === 5 && denied.lines.includes("OS approval was cancelled; no new changes were applied") && cliUntouched(),
    `exit=${denied.code} lines=${denied.lines.join(" | ")}`);
  check("CLI install denial asks the OS once for the install", denied.approvals.length === 1 && denied.approvals[0].verb === "install" && /^[0-9a-f]{64}$/.test(denied.approvals[0].digest ?? ""), JSON.stringify(denied.approvals));

  const [installed, verified] = runSeam("cli", {
    steps: [
      { argv: ["install", cliSkillDir, "--target", "claude-code,codex", "--confirm"], decision: "approve" },
      { argv: ["verify"], decision: "cancelled" },
    ],
  }, homeCli);
  const cliApproval = installed.approvals[0];
  check("CLI install approval asks the OS once and prints the plan digest it binds",
    installed.code === 0 && installed.approvals.length === 1 && cliApproval.verb === "install" && cliApproval.summary.includes("cli-skill") && installed.lines.some((line) => line.includes(cliApproval.digest)) && /^[0-9a-f]{64}$/.test(cliApproval.digest ?? ""),
    `exit=${installed.code} approvals=${installed.approvals.length} lines=${installed.lines.slice(-3).join(" | ")}`);
  for (const [id, dir] of cliTargets) {
    const p = join(dir, "SKILL.md");
    const bytes = existsSync(p) ? readFileSync(p) : null;
    check(`CLI ${id} installed bytes match the source byte for byte (sha256 ${cliSrcDigest.slice(0, 12)})`, bytes !== null && bytes.equals(cliSrc) && sha256(bytes) === cliSrcDigest);
    check(`CLI ${id} installed tree digest matches the source tree digest`, dirTreeDigest(dir) === cliTreeDigest, `dir=${dirTreeDigest(dir)} expected=${cliTreeDigest}`);
  }
  const cliEntry = readLockEntries(homeCli).find((e) => e.name === "cli-skill");
  check("CLI lock entry digest matches the source tree digest and names both targets",
    cliEntry?.digest === cliTreeDigest && ["claude-code", "codex"].every((t) => cliEntry.targets?.includes(t)),
    `digest=${cliEntry?.digest} targets=${JSON.stringify(cliEntry?.targets)}`);
  check("CLI verify is clean after install", verified.code === 0 && verified.approvals.length === 0, `exit=${verified.code}`);

  const victimCli = join(cliTargets[0][1], "SKILL.md");
  writeFileSync(victimCli, `${readFileSync(victimCli, "utf8")}tampered\n`);
  const [cliDrift] = runSeam("cli", { steps: [{ argv: ["verify"], decision: "cancelled" }] }, homeCli);
  check("CLI verify reports drift with exit 3 after a byte changes", cliDrift.code === 3 && cliDrift.approvals.length === 0, `exit=${cliDrift.code}`);

  const [deniedRemove] = runSeam("cli", {
    steps: [{ argv: ["remove", "cli-skill", "--confirm"], decision: "cancelled" }],
  }, homeCli);
  check("CLI remove denial exits 5 with the cancelled sentence and keeps both targets",
    deniedRemove.code === 5 && deniedRemove.lines.includes("OS approval was cancelled; no new changes were applied") && cliTargets.every(([, dir]) => existsSync(join(dir, "SKILL.md"))) && deniedRemove.approvals.length === 1 && deniedRemove.approvals[0].verb === "remove",
    `exit=${deniedRemove.code} lines=${deniedRemove.lines.join(" | ")}`);

  const [removed] = runSeam("cli", {
    steps: [{ argv: ["remove", "cli-skill", "--confirm"], decision: "approve" }],
  }, homeCli);
  check("CLI remove approval asks the OS once and prints the plan digest it binds",
    removed.code === 0 && removed.approvals.length === 1 && removed.approvals[0].verb === "remove" && removed.lines.some((line) => line.includes(removed.approvals[0].digest)),
    `exit=${removed.code} approvals=${removed.approvals.length} lines=${removed.lines.slice(-3).join(" | ")}`);
  check("CLI remove succeeds and deletes the installed bytes from every target",
    cliTargets.every(([, dir]) => !existsSync(dir)) && readLockEntries(homeCli).every((e) => e.name !== "cli-skill"));
}

console.log("note: write flows use the injected approveOs test seam; the real native OS approval dialog is not opened or clicked by this script.");
if (ready) {
  try {
    try { await checkReadOnlyBins(); } catch (error) { problems.push(`read-only bins threw: ${firstLine(error)}`); }
    try { mcpLifecycle(); } catch (error) { problems.push(`MCP seam flow threw: ${firstLine(error)}`); }
    try { cliLifecycle(); } catch (error) { problems.push(`CLI seam flow threw: ${firstLine(error)}`); }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
} else {
  rmSync(work, { recursive: true, force: true });
}

for (const line of steps) console.log(`ok   ${line}`);
for (const line of problems) console.log(`FAIL ${line}`);
if (problems.length) {
  console.log(`\n${problems.length} end-to-end problem(s).`);
  process.exit(1);
}
console.log("\nagent path verified through the packed read-only bins and the injected OS approval seam (native dialog click not automated)");
