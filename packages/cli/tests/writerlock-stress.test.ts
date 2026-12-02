import { beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The writer lock under real contention (1.1). These cases spawn the built CLI as separate
 * processes, because the property they measure — twenty writers on one scope leaving one
 * consistent lock — only exists between processes, never inside one test's event loop. The
 * second case is the commit-edge recheck: a grant revoked while a long install is still
 * writing stops it before the lock is written, which needs the revocation to happen in a
 * different process than the install for the same reason.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const bin = join(repoRoot, "dist", "cli", "src", "bin.js");

beforeAll(() => {
  execFileSync(process.execPath, [join(repoRoot, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.build.json"], { cwd: repoRoot, stdio: "pipe" });
}, 180_000);

interface Run { code: number | null; out: string }

const runBin = (args: string[], home: string, cwd: string): Promise<Run> =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bin, ...args], { cwd, env: { ...process.env, HOME: home } });
    let out = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { out += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out }));
  });

const runBinSync = (args: string[], home: string, cwd: string): Run => {
  try {
    const out = execFileSync(process.execPath, [bin, ...args], { cwd, env: { ...process.env, HOME: home }, encoding: "utf8" });
    return { code: 0, out };
  } catch (error) {
    const failed = error as { status: number | null; stdout?: string; stderr?: string };
    return { code: failed.status, out: `${failed.stdout ?? ""}${failed.stderr ?? ""}` };
  }
};

const skillDir = (parent: string, name: string, marker: string): string => {
  const dir = join(parent, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SKILL.md"), `# ${name}\n${marker}`);
  return dir;
};

describe("writer lock across processes (1.1)", () => {
  it("twenty parallel installs and removes leave one consistent lock, every round", async () => {
    for (let round = 0; round < 3; round++) {
      const home = mkdtempSync(join(tmpdir(), "stress-home-"));
      const project = mkdtempSync(join(tmpdir(), "stress-proj-"));
      const sources = mkdtempSync(join(tmpdir(), "stress-src-"));
      const olds = Array.from({ length: 10 }, (_, i) => `old-${round}-${i}`);
      const news = Array.from({ length: 10 }, (_, i) => `new-${round}-${i}`);
      for (const name of olds) {
        const installed = runBinSync(["install", skillDir(sources, name, "old"), "--target", "codex", "--confirm"], home, project);
        expect(installed.code, installed.out).toBe(0);
      }
      const jobs: Promise<Run>[] = [];
      for (const name of olds) jobs.push(runBin(["remove", name, "--confirm"], home, project));
      for (const name of news) jobs.push(runBin(["install", skillDir(sources, name, "new"), "--target", "codex", "--confirm"], home, project));
      const results = await Promise.all(jobs);
      for (const result of results) expect(result.code, result.out).toBe(0);
      const lockFile = join(home, ".installagents", "lock.json");
      const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; digest: string }[] };
      expect(lock.entries.map((e) => e.name).sort()).toEqual([...news].sort());
      // The dated state agrees with the lock: every record it holds is committed, names a
      // destination that exists, and carries the digest the lock carries for that artifact.
      const state = JSON.parse(readFileSync(join(home, ".installagents", "state.json"), "utf8")) as {
        records: { target: string; state: string; digest: string }[];
      };
      const byName = new Map(lock.entries.map((e) => [e.name, e.digest]));
      for (const record of state.records) {
        expect(record.state).toBe("committed");
        expect(existsSync(record.target)).toBe(true);
        const name = record.target.split("/").filter(Boolean).pop()!;
        expect(byName.get(name)).toBe(record.digest);
      }
      expect(existsSync(`${lockFile}.writer`)).toBe(false);
    }
  }, 180_000);

  it("a grant revoked while a long install runs stops it before the commit", async () => {
    const home = mkdtempSync(join(tmpdir(), "revoke-home-"));
    const project = mkdtempSync(join(tmpdir(), "revoke-proj-"));
    const big = mkdtempSync(join(tmpdir(), "big-"));
    writeFileSync(join(big, "SKILL.md"), "# big");
    for (let i = 0; i < 3000; i++) writeFileSync(join(big, `file-${i}.txt`), `content ${i}`);
    const grant = join(home, ".installagents", "grant.json");
    mkdirSync(dirname(grant), { recursive: true });
    writeFileSync(grant, `${JSON.stringify({
      version: 1, sources: [big], targets: ["codex"], operations: ["install"], expiresAt: null, grantedAt: "2026-10-29T00:00:00.000Z",
    }, null, 2)}\n`);
    const name = big.split("/").filter(Boolean).pop()!;
    const child = runBin(["install", big, "--target", "codex"], home, project);
    // The store filling with blobs is the write under way; the grant goes away mid-write.
    const blobs = join(home, ".installagents", "store", "blobs");
    const deadline = Date.now() + 60_000;
    for (;;) {
      if (existsSync(blobs) && readdirSync(blobs).length > 40) break;
      if (Date.now() > deadline) throw new Error("the install never reached its store write");
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    rmSync(grant, { force: true });
    const result = await child;
    expect(result.code, result.out).toBe(5);
    expect(result.out).toContain("nothing was committed");
    expect(existsSync(join(home, ".agents", "skills", name))).toBe(false);
    expect(existsSync(join(home, ".installagents", "lock.json"))).toBe(false);
  }, 180_000);
});
