#!/usr/bin/env node
// Verifies the published artifact, not just the source: bin targets must exist in
// dist with a shebang, the CLI binary must actually run, and the packed tarball
// must ship code without tests. Run after `pnpm build`.
//
// The packed tarball is installed offline into a temporary directory with the
// reviewed lockfile and the pnpm store, using a hoisted copy of the production
// dependencies. No path may resolve under this checkout. The exact pnpm pinned in
// package.json is required: pnpm 11 warns that it ignores pnpm.overrides and no
// longer installs this lockfile offline, so the script refuses any other version
// rather than regenerating the dependency graph unpinned.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const rootReal = realpathSync(root);
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const problems = [];
const passed = [];
const firstLine = (error) => String(error?.message ?? error).split("\n")[0];
const pinnedPnpm = /^pnpm@(\d+\.\d+\.\d+)$/.exec(pkg.packageManager ?? "")?.[1];
// The temp HOME must not hide the corepack cache that holds the pinned pnpm shim.
const pnpmEnv = { ...process.env, COREPACK_ENABLE_NETWORK: "0", COREPACK_HOME: process.env.COREPACK_HOME ?? join(homedir(), ".cache", "node", "corepack") };

for (const field of ["name", "version", "description", "license"]) {
  if (!pkg[field]) problems.push(`package.json is missing "${field}" - npm refuses or publishes an unusable page`);
}
if (pkg.repository) passed.push('"repository" is set (npm provenance can attribute the source)');
else if (pkg.private === true) passed.push('no "repository" yet, tolerated while "private": true - it becomes required the moment the package is published');
else problems.push('package.json has no "repository" - npm provenance cannot attribute the source to a public commit');

const bins = Object.entries(pkg.bin ?? {});
if (bins.length === 0) problems.push("package.json declares no bin entries");

const tempHome = mkdtempSync(join(tmpdir(), "installagents-verify-"));
try {
  for (const [name, rel] of bins) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      problems.push(`bin "${name}" -> ${rel} does not exist after build (tsconfig.build.json rootDir/outDir drift)`);
      continue;
    }
    const head = readFileSync(abs, "utf8").slice(0, 2);
    if (head !== "#!") {
      problems.push(`bin "${name}" -> ${rel} has no shebang - node will refuse to execute it`);
      continue;
    }
    passed.push(`bin "${name}" -> ${rel} exists and is a shebang script`);
  }

  const cli = pkg.bin?.["installagents"];
  if (cli && existsSync(join(root, cli))) {
    const run = spawnSync(process.execPath, [join(root, cli)], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, HOME: tempHome },
    });
    if (run.status !== 5) problems.push(`"${cli}" with no arguments exited ${run.status}, expected 5 (needsHuman)`);
    else if (!run.stdout.includes("usage:")) problems.push(`"${cli}" with no arguments printed no usage line`);
    else passed.push(`"${cli}" runs and prints usage (exit 5)`);
  }
} finally {
  rmSync(tempHome, { recursive: true, force: true });
}

let packed;
try {
  const raw = execFileSync("npm", ["pack", "--dry-run", "--json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  packed = JSON.parse(raw.slice(raw.indexOf("[")));
} catch (error) {
  problems.push(`npm pack --dry-run --json failed: ${firstLine(error)}`);
}

if (packed) {
  const files = packed[0].files.map((f) => f.path);
  const shippedTests = files.filter((p) => p.includes("/tests/") || p.endsWith(".test.js"));
  if (shippedTests.length) problems.push(`tarball ships ${shippedTests.length} test file(s), e.g. ${shippedTests[0]}`);
  else passed.push("tarball ships no test files");
  const missing = bins.map(([, rel]) => rel).filter((rel) => !files.includes(rel));
  if (missing.length) problems.push(`tarball is missing declared bin target(s): ${missing.join(", ")}`);
  else passed.push("tarball contains every declared bin target");
  const shippedTs = files.filter((p) => p.endsWith(".ts"));
  if (shippedTs.length) problems.push(`tarball ships TypeScript source (${shippedTs[0]})`);
  else passed.push(`tarball contains ${files.length} files, built output plus the design tokens stylesheet`);
  if (!files.includes("packages/web/src/tokens.css")) problems.push("tarball is missing packages/web/src/tokens.css - export and serve cannot render the design system");
  else passed.push("tarball ships the design tokens stylesheet");
}

/** Every symlink and file under dir must resolve inside dir; returns how many entries were checked. */
function assertContained(dir) {
  let count = 0;
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      let resolved;
      try {
        resolved = realpathSync(full);
      } catch (error) {
        problems.push(`clean package entry ${full} does not resolve: ${firstLine(error)}`);
        continue;
      }
      count += 1;
      if (resolved === rootReal || resolved.startsWith(rootReal + sep)) {
        problems.push(`clean package entry ${full.slice(dir.length + 1)} resolves under the checkout: ${resolved}`);
        continue;
      }
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return count;
}

// The packed tarball is installed into a clean temp directory with the reviewed lockfile and
// the pnpm store: a missing runtime asset or dependency only shows up after npm pack.
const cli = pkg.bin?.["installagents"];
const mcp = pkg.bin?.["installagents-mcp"];
if (packed && cli && mcp) {
  const packDir = mkdtempSync(join(tmpdir(), "installagents-pack-"));
  try {
    const tgz = execFileSync("npm", ["pack", "--pack-destination", packDir], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop();
    const extract = join(packDir, "extract");
    mkdirSync(extract);
    execFileSync("tar", ["-xzf", join(packDir, tgz), "-C", extract]);
    const pkgDir = join(extract, "package");
    copyFileSync(join(root, "pnpm-lock.yaml"), join(pkgDir, "pnpm-lock.yaml"));
    const mutationDir = join(packDir, "mutation");
    cpSync(pkgDir, mutationDir, { recursive: true });
    const mutationPkgPath = join(mutationDir, "package.json");
    const mutationPkg = JSON.parse(readFileSync(mutationPkgPath, "utf8"));
    const dropped = "@modelcontextprotocol/sdk";
    if (!mutationPkg.dependencies?.[dropped]) problems.push(`mutation fixture: ${dropped} is not a runtime dependency`);
    delete mutationPkg.dependencies?.[dropped];
    writeJson(mutationPkgPath, mutationPkg);

    const home = join(packDir, "home");
    mkdirSync(home);
    const childEnv = { ...pnpmEnv, HOME: home, CI: "true" };

    if (!pinnedPnpm) {
      problems.push("package.json packageManager does not pin an exact pnpm version");
    } else {
      const version = spawnSync("pnpm", ["--version"], { cwd: root, encoding: "utf8", env: pnpmEnv });
      if (version.status !== 0 || version.stdout.trim() !== pinnedPnpm) {
        problems.push(`clean install requires pnpm ${pinnedPnpm} (packageManager pin); got ${version.status === 0 ? version.stdout.trim() : `exit ${version.status}: ${firstLine(version.error ?? version.stderr)}`} - other versions warn about ignored pnpm.overrides or change the lockfile graph`);
      } else {
        passed.push(`pnpm ${pinnedPnpm} matches the packageManager pin`);
        const storeRun = spawnSync("pnpm", ["store", "path"], { cwd: root, encoding: "utf8", env: pnpmEnv });
        const store = storeRun.stdout.trim();
        if (storeRun.status !== 0 || !store) problems.push(`pnpm store path failed: ${firstLine(storeRun.error ?? storeRun.stderr)}`);
        else {
          const installArgs = ["install", "--prod", "--frozen-lockfile", "--offline", "--ignore-scripts", "--node-linker=hoisted", "--store-dir", store];
          const install = spawnSync("pnpm", installArgs, { cwd: pkgDir, encoding: "utf8", env: childEnv });
          if (install.status !== 0) {
            problems.push(`offline clean install failed (${install.status}): ${firstLine(install.stderr || install.stdout || install.error)}`);
          } else if (!existsSync(join(pkgDir, "node_modules")) || lstatSync(join(pkgDir, "node_modules")).isSymbolicLink()) {
            problems.push("clean install produced no real hoisted node_modules directory");
          } else {
            const checked = assertContained(pkgDir);
            if (!problems.some((p) => p.startsWith("clean package entry"))) {
              passed.push(`clean install resolved ${checked} entries, none under the checkout; node_modules is a real directory`);
            }

            // Mutation: dropping a runtime dependency must make the same frozen install fail.
            const mutation = spawnSync("pnpm", installArgs, { cwd: mutationDir, encoding: "utf8", env: childEnv });
            const mutationOut = `${mutation.stdout}\n${mutation.stderr}`;
            if (mutation.status === 0) problems.push(`mutation test failed: install succeeded after dropping ${dropped} from package.json`);
            else if (!mutationOut.includes("ERR_PNPM_OUTDATED_LOCKFILE")) problems.push(`mutation test failed for a different reason (${mutation.status}): ${mutationOut.trim().split("\n")[0]}`);
            else passed.push(`dropping ${dropped} from package.json fails the frozen offline install (ERR_PNPM_OUTDATED_LOCKFILE)`);

            // Both bins are executed from the extracted tarball, from a temp cwd and HOME.
            const cliRun = spawnSync(process.execPath, [join(pkgDir, cli), "list", "--json"], { cwd: home, encoding: "utf8", env: childEnv });
            let list;
            try {
              list = JSON.parse(cliRun.stdout);
            } catch {
              list = null;
            }
            if (cliRun.status !== 0 || !Array.isArray(list?.rows)) problems.push(`packed CLI list --json failed (exit ${cliRun.status}): ${firstLine(cliRun.stderr || cliRun.stdout || cliRun.error)}`);
            else passed.push("packed CLI runs from the clean temp install (list --json exits 0)");

            const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "pack-check", version: "0" } } }) + "\n";
            const mcpRun = spawnSync(process.execPath, [join(pkgDir, mcp)], { cwd: home, input: init, encoding: "utf8", env: childEnv });
            let hello;
            try {
              hello = JSON.parse(mcpRun.stdout.split("\n").find((line) => line.trim()) ?? "");
            } catch {
              hello = null;
            }
            if (mcpRun.status !== 0 || hello?.result?.serverInfo?.name !== "installagents") problems.push(`packed MCP server initialize failed (exit ${mcpRun.status}): ${firstLine(mcpRun.stderr || mcpRun.stdout || mcpRun.error)}`);
            else passed.push("packed MCP server runs from the clean temp install (initialize answers installagents)");
          }
        }
      }
    }
  } catch (error) {
    problems.push(`packed tarball clean-install smoke failed: ${firstLine(error)}`);
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

function writeJson(path, value) {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

for (const line of passed) console.log(`ok   ${line}`);
for (const line of problems) console.log(`FAIL ${line}`);
if (problems.length) {
  console.log(`\n${problems.length} packaging problem(s). The published artifact would be broken or unusable.`);
  process.exit(1);
}
console.log("\npackaging verified");
