#!/usr/bin/env node
// Verifies the published artifact, not just the source: bin targets must exist in
// dist with a shebang, the CLI binary must actually run, and the packed tarball
// must ship code without tests. Run after `pnpm build`.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const problems = [];
const passed = [];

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
  problems.push(`npm pack --dry-run --json failed: ${error.message.split("\n")[0]}`);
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

// The packed tarball is installed into a clean directory and asked to export a site: a missing
// runtime asset (tokens.css) only shows up after npm pack, not in the checkout.
const cli = pkg.bin?.["installagents"];
if (packed && cli) {
  const packDir = mkdtempSync(join(tmpdir(), "installagents-pack-"));
  try {
    const tgz = execFileSync("npm", ["pack", "--pack-destination", packDir], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim().split("\n").pop();
    const extract = join(packDir, "extract");
    mkdirSync(extract);
    execFileSync("tar", ["-xzf", join(packDir, tgz), "-C", extract]);
    const pkgDir = join(extract, "package");
    symlinkSync(join(root, "node_modules"), join(pkgDir, "node_modules"), "dir");
    const home = join(packDir, "home");
    mkdirSync(home);
    const out = join(packDir, "out");
    const run = spawnSync(process.execPath, [join(pkgDir, cli), "export", "--out", out], { cwd: pkgDir, encoding: "utf8", env: { ...process.env, HOME: home } });
    if (run.status !== 0) problems.push(`packed tarball export exited ${run.status}: ${(run.stderr || run.stdout).trim().split("\n")[0]}`);
    else if (!existsSync(join(out, "index.html"))) problems.push("packed tarball export wrote no index.html");
    else passed.push("packed tarball exports a static site");
  } catch (error) {
    problems.push(`packed tarball smoke failed: ${error.message.split("\n")[0]}`);
  } finally {
    rmSync(packDir, { recursive: true, force: true });
  }
}

for (const line of passed) console.log(`ok   ${line}`);
for (const line of problems) console.log(`FAIL ${line}`);
if (problems.length) {
  console.log(`\n${problems.length} packaging problem(s). The published artifact would be broken or unusable.`);
  process.exit(1);
}
console.log("\npackaging verified");
