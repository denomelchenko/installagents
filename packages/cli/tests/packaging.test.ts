import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  bin?: Record<string, string>;
  packageManager?: string;
};
const build = JSON.parse(readFileSync(join(root, "tsconfig.build.json"), "utf8")) as {
  compilerOptions: { rootDir: string; outDir: string };
  exclude?: string[];
};
const verifyScript = readFileSync(join(root, "scripts/verify-package.mjs"), "utf8");
const e2eScript = readFileSync(join(root, "scripts/e2e-mcp.mjs"), "utf8");
const workflow = readFileSync(join(root, ".github/workflows/ci.yml"), "utf8");
// Comments explain rejected options (for example --no-frozen-lockfile); only active YAML counts.
const workflowActive = workflow.split("\n").filter((line) => !line.trim().startsWith("#")).join("\n");

/** dist/cli/src/bin.js -> packages/cli/src/bin.ts, using the declared build layout. */
function sourceOf(binPath: string): string {
  const { rootDir, outDir } = build.compilerOptions;
  expect(binPath.startsWith(`${outDir}/`)).toBe(true);
  const rest = binPath.slice(outDir.length + 1).replace(/\.js$/, ".ts");
  return join(root, rootDir, rest);
}

describe("published package", () => {
  it("declares at least one bin entry", () => {
    expect(Object.keys(pkg.bin ?? {}).length).toBeGreaterThan(0);
  });

  it("points every bin entry at a file the build actually emits", () => {
    for (const [name, binPath] of Object.entries(pkg.bin ?? {})) {
      const source = sourceOf(binPath);
      expect(existsSync(source), `bin "${name}" -> ${binPath} has no source at ${source}`).toBe(true);
    }
  });

  it("gives every bin source a shebang, without which node refuses to run it", () => {
    for (const binPath of Object.values(pkg.bin ?? {})) {
      const firstLine = readFileSync(sourceOf(binPath), "utf8").split("\n")[0] ?? "";
      expect(firstLine, `${binPath} does not start with #!`).toMatch(/^#!/);
    }
  });

  it("keeps test files out of the build output", () => {
    expect(build.exclude ?? []).toContain("packages/**/tests/**");
  });
});

describe("clean package verification", () => {
  it("installs only production dependencies offline from the frozen reviewed lockfile as a hoisted copy", () => {
    for (const flag of ["--prod", "--frozen-lockfile", "--offline", "--ignore-scripts", "--node-linker=hoisted", "--store-dir"]) {
      expect(verifyScript, `missing pnpm flag ${flag}`).toContain(`"${flag}"`);
    }
    expect(verifyScript).toContain("pnpm-lock.yaml");
    expect(verifyScript).toContain("copyFileSync");
  });

  it("never symlinks the checkout node_modules and scans every resolved entry against the checkout", () => {
    expect(verifyScript).not.toMatch(/symlinkSync|symlink\(/);
    expect(verifyScript).toContain("assertContained(pkgDir)");
    expect(verifyScript).toContain("realpathSync(full)");
    expect(verifyScript).toContain("rootReal + sep");
    expect(verifyScript).toContain('lstatSync(join(pkgDir, "node_modules")).isSymbolicLink()');
    expect(verifyScript).toContain("if (entry.isDirectory()) walk(full);");
  });

  it("refuses any pnpm other than the packageManager pin instead of regenerating the graph", () => {
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    expect(verifyScript).toContain("pkg.packageManager");
    expect(verifyScript).toContain("version.stdout.trim() !== pinnedPnpm");
    expect(verifyScript).not.toMatch(/--no-frozen-lockfile/);
  });

  it("mutation-tests a dropped runtime dependency against the same frozen offline install", () => {
    expect(verifyScript).toContain('const dropped = "@modelcontextprotocol/sdk"');
    expect(verifyScript).toContain("delete mutationPkg.dependencies?.[dropped]");
    expect(verifyScript).toContain("ERR_PNPM_OUTDATED_LOCKFILE");
    expect(verifyScript).toContain("mutation.status === 0");
  });

  it("runs both packed bins from the clean temp install", () => {
    expect(verifyScript).toContain("join(pkgDir, cli), \"list\", \"--json\"");
    expect(verifyScript).toContain("join(pkgDir, mcp)");
    expect(verifyScript).toContain("serverInfo?.name !== \"installagents\"");
    expect(verifyScript).not.toContain('join(root, cli), "export"');
  });
});

describe("agent-path end-to-end script", () => {
  it("drives write flows through the injected OS approval seam without authorize, PTY or skip fallback", () => {
    expect(e2eScript).not.toMatch(/INSTALLAGENTS_E2E_SKIP_PTY|python3|runInPty|openpty|PTY_HELPER|\bauthorize\b|SKIPPED \(unverified\)/);
    expect(e2eScript).not.toMatch(/\bgrant/i);
    expect(e2eScript).toContain("approveOs");
    expect(e2eScript).toContain("runCli");
    expect(e2eScript).toContain("createHubTools");
    expect(e2eScript).toContain("pathToFileURL(modulePath)");
    expect(e2eScript).toContain("real native OS approval dialog is not opened or clicked");
  });

  it("covers approved writes and OS denial with no writes for both CLI and MCP", () => {
    expect(e2eScript).toContain('decision: "cancelled"');
    expect(e2eScript).toContain("OS approval was cancelled; no new changes were applied");
    expect(e2eScript).toContain("needsConfirmation === true");
    expect(e2eScript).toContain("CLI install denial exits 5 with the cancelled sentence and writes nothing");
    expect(e2eScript).toContain("hub_install without OS approval answers a preview and writes nothing");
    expect(e2eScript).toContain("hub_remove denial returns a preview, journals the refusal and leaves every target in place");
    expect(e2eScript).toContain("hub_install denial on a fresh HOME writes no state root, lock or journal");
  });

  it("checks required install target, both-target bytes and tree digests, drift exit 3, and the additive update flow", () => {
    expect(e2eScript).toContain("hub_install schema requires a string target");
    expect(e2eScript).toContain("packed CLI list --json exits 0 and prints only {rows}");
    expect(e2eScript).toContain("bytes.equals(src) && sha256(bytes) === srcDigest");
    expect(e2eScript).toContain("treeDigestOf");
    expect(e2eScript).toContain("dirTreeDigest");
    expect(e2eScript).toContain("tree digest matches the source tree digest");
    expect(e2eScript).toContain("hub_inspect lock digest matches the source tree digest");
    expect(e2eScript).toContain("hub_update rejects an empty target list");
    expect(e2eScript).toContain('targets: ["cursor"]');
    expect(e2eScript).toContain("bytes.equals(updatedSrc) && sha256(bytes) === updatedFileDigest");
    expect(e2eScript).toContain("hub_verify reports drift after a byte changes");
    expect(e2eScript).toContain("hub_remove deleted the installed bytes from every target");
  });

  it("supports clean tarball mode with offline hoisted install, checkout containment, and packaged module imports", () => {
    expect(e2eScript).toContain("function materializeCleanPackage()");
    expect(e2eScript).toContain('process.argv.includes("--clean")');
    expect(e2eScript).toContain('process.env.INSTALLAGENTS_E2E_CLEAN === "1"');
    for (const flag of ["--prod", "--frozen-lockfile", "--offline", "--ignore-scripts", "--node-linker=hoisted", "--store-dir"]) {
      expect(e2eScript, `clean mode missing pnpm flag ${flag}`).toContain(`"${flag}"`);
    }
    expect(e2eScript).toContain("resolves under the checkout");
    expect(e2eScript).not.toMatch(/symlinkSync/);
    expect(e2eScript).toContain('join(distDir, mode === "cli" ? "cli/src/index.js" : "mcp/src/tools.js")');
    expect(e2eScript).toContain('distDir: join(pkgDir, "dist")');
  });
});

describe("CI workflow", () => {
  const auditIndex = workflow.indexOf("\n  audit:\n");
  const gatePart = auditIndex >= 0 ? workflow.slice(0, auditIndex) : workflow;
  const auditPart = auditIndex >= 0 ? workflow.slice(auditIndex) : "";

  it("runs the gate on Ubuntu and macOS across Node 22 and 24", () => {
    expect(gatePart).toMatch(/^\s+os: \[ubuntu-latest, macos-latest\]$/m);
    expect(gatePart).toMatch(/^\s+node: \[22, 24\]$/m);
    expect(gatePart).toContain("runs-on: ${{ matrix.os }}");
    expect(gatePart).toContain("fail-fast: false");
  });

  it("cancels superseded runs and never persists checkout credentials", () => {
    expect(workflow).toMatch(/^concurrency:\n  group: .+\n  cancel-in-progress: true$/m);
    const checkouts = workflow.match(/actions\/checkout@/g) ?? [];
    const noPersist = workflow.match(/persist-credentials: false/g) ?? [];
    expect(checkouts.length).toBeGreaterThan(0);
    expect(noPersist.length).toBe(checkouts.length);
  });

  it("keeps the pnpm pin from packageManager and frozen installs in every job", () => {
    expect(pkg.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+$/);
    expect(workflowActive).not.toMatch(/--no-frozen-lockfile/);
    expect(workflow).not.toMatch(/pnpm\/action-setup@[0-9a-f]{40}[^\n]*\n\s+with:\s*\n\s+version:/);
    expect(gatePart).toContain("- run: pnpm install --frozen-lockfile --ignore-scripts");
    expect(auditPart).toContain("- run: pnpm install --frozen-lockfile --ignore-scripts");
  });

  it("runs the gate checks in build order, including clean package and both e2e modes without an unverified skip", () => {
    const commands = ["pnpm install --frozen-lockfile --ignore-scripts", "pnpm typecheck", "pnpm test", "pnpm build", "pnpm check:tokens", "pnpm check:package", "pnpm test:e2e"];
    let cursor = -1;
    for (const command of commands) {
      const next = gatePart.indexOf(`- run: ${command}`, cursor + 1);
      expect(next, `${command} missing or out of order`).toBeGreaterThan(cursor);
      cursor = next;
    }
    expect(gatePart.split("- run: pnpm test:e2e").length - 1).toBe(2);
    expect(gatePart).toContain('INSTALLAGENTS_E2E_CLEAN: "1"');
    expect(workflowActive).not.toContain("INSTALLAGENTS_E2E_SKIP_PTY");
  });

  it("keeps pnpm audit in a separate advisory job that cannot fail the gate", () => {
    expect(auditIndex).toBeGreaterThan(0);
    expect(gatePart).not.toContain("pnpm audit");
    expect(auditPart).toContain("continue-on-error: true");
    expect(auditPart).toContain("- run: pnpm audit --prod");
    expect(auditPart).toContain("runs-on: ubuntu-latest");
  });

  it("is structurally sane YAML with every action pinned to a full commit SHA", () => {
    expect(workflow.endsWith("\n")).toBe(true);
    expect(workflow).not.toContain("\r");
    expect(workflow).not.toContain("\t");
    const topLevel = [...workflow.matchAll(/^([A-Za-z_][\w-]*):/gm)].map((m) => m[1]);
    expect(new Set(topLevel).size).toBe(topLevel.length);
    expect(topLevel).toEqual(expect.arrayContaining(["name", "on", "permissions", "concurrency", "jobs"]));
    const uses = workflow.split("\n").filter((line) => /^\s+- uses: /.test(line));
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/@[0-9a-f]{40}(?: # v\d+)?$/);
    for (const line of workflow.split("\n")) {
      if (!line.trim() || line.trim().startsWith("#")) continue;
      expect(line, `unindented content outside a top-level key: ${line}`).toMatch(/^(?:[A-Za-z_][\w-]*:|\s+)/);
    }
  });
});
