import { describe, expect, it, vi } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { appendEventLocked, journalFiles } from "../../core/src/journal.js";
import { LockError, withWriterLock } from "../../core/src/lock.js";
import { lockPath } from "../../core/src/state.js";
import { installArtifact, installServer } from "../../core/src/usecases.js";
import { adapters } from "../../adapters/src/registry.js";
import { runCli, EXIT } from "../src/index.js";
import { exportSite, previewExport, serveSite } from "../src/site.js";

// Read-only route tests count the bytes and digests the console touches. Every wrapper passes
// through to the real module; only the counters are ours.
const io = vi.hoisted(() => ({ reads: [] as string[], opens: [] as string[], readSyncs: 0, shaCalls: 0 }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    readFileSync: ((...args: unknown[]) => {
      if (typeof args[0] === "string") io.reads.push(args[0]);
      return (actual.readFileSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readFileSync,
    openSync: ((...args: unknown[]) => {
      if (typeof args[0] === "string") io.opens.push(args[0]);
      return (actual.openSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.openSync,
    readSync: ((...args: unknown[]) => {
      io.readSyncs += 1;
      return (actual.readSync as (...a: unknown[]) => unknown)(...args);
    }) as typeof actual.readSync,
  };
});
vi.mock("node:crypto", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:crypto")>();
  return {
    ...actual,
    createHash: ((...args: Parameters<typeof actual.createHash>) => {
      io.shaCalls += 1;
      return actual.createHash(...args);
    }) as typeof actual.createHash,
  };
});
function resetIo(): void { io.reads.length = 0; io.opens.length = 0; io.readSyncs = 0; io.shaCalls = 0; }
function seenIo() { return { reads: [...io.reads], opens: [...io.opens], readSyncs: io.readSyncs, shaCalls: io.shaCalls }; }

async function seeded() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  const lines: string[] = [];
  const exit = await runCli(["install", skill, "--target", "codex", "--confirm"], { home, projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
  if (exit !== 0) throw new Error("seeded install failed: " + lines.join("\n"));
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()! };
}

/** Preview then confirm with that digest: the only way a write verb publishes. */
async function confirmExport(deps: { home: string; projectRoot: string }, out: string, scope: "user" | "project" | "all" = "all", options: { includeJournal?: boolean } = {}) {
  const preview = await previewExport(deps, out, scope, options);
  const answer = await exportSite(deps, out, scope, { ...options, approved: true, expectedPlanDigest: preview.info.planDigest });
  if (answer.code !== 0) throw new Error(answer.lines.join("\n"));
  return answer;
}

/** Every internal link of a document, resolved the way a browser resolves it: against its address. */
function resolvedLinks(html: string, from: string): { raw: string; resolved: string }[] {
  const refs = [...html.matchAll(/(?:href|src|action)="([^"]*)"/g)].map((m) => m[1] ?? "");
  return refs
    .filter((r) => r && !r.startsWith("#") && !/^[a-z]+:/i.test(r))
    .map((raw) => ({ raw, resolved: new URL(raw, from).pathname }));
}

/** One request with a `Host` of our choosing. `fetch` drops `host` as a forbidden header, so this
 *  is a raw `node:http` request; the port is the one `serveSite` bound. */
function withHost(target: URL, host: string): Promise<{ status: number; body: string; headers: Record<string, string | string[] | undefined> }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: "GET", headers: { host } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

/** What D11 records about one published directory: its inode plus the manifest's two digests. */
function treeInfo(dir: string) {
  const st = lstatSync(dir);
  const raw = readFileSync(join(dir, ".export-manifest.json"));
  const manifest = JSON.parse(raw.toString("utf8")) as { entries: unknown[] };
  return { dev: st.dev, ino: st.ino, manifestDigest: sha256(raw), entriesDigest: sha256(JSON.stringify(manifest.entries)) };
}

function dirIdentity(dir: string) {
  const st = lstatSync(dir);
  return { kind: "dir" as const, dev: st.dev, ino: st.ino, mode: st.mode, birthtimeMs: st.birthtimeMs };
}

function markerDir(home: string): string {
  return join(home, ".installagents", "exports");
}

function markerFiles(home: string): string[] {
  const dir = markerDir(home);
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json") && f !== "registry.json").sort() : [];
}

function writeMarkerFixture(home: string, marker: Record<string, unknown>): void {
  mkdirSync(markerDir(home), { recursive: true });
  writeFileSync(join(markerDir(home), String(marker.txid) + ".json"), JSON.stringify(marker));
}

/** A marker for an export in flight; the stage, backup and parents are prepared by the caller. */
function markerOf(txid: string, outDir: string, phase: string, fields: { oldIdentity?: ReturnType<typeof dirIdentity> | null; stageDir?: string; createdParents?: { path: string; created: boolean }[]; desired?: ReturnType<typeof treeInfo>; stageIdentityOverride?: ReturnType<typeof treeInfo> } = {}) {
  const stage = fields.stageDir ?? join(dirname(outDir), "." + basename(outDir) + ".installagents-stage-" + txid);
  const backup = join(dirname(outDir), "." + basename(outDir) + ".installagents-backup-" + txid);
  const info = fields.stageIdentityOverride ?? (existsSync(stage) ? treeInfo(stage) : fields.desired!);
  const oldIdentity = fields.oldIdentity ?? null;
  const desired = fields.desired ?? info;
  const stageIdentity = { kind: "dir" as const, dev: info.dev, ino: info.ino, manifestDigest: info.manifestDigest, entriesDigest: info.entriesDigest };
  const desiredRegistryEntry = { dev: desired.dev, ino: desired.ino, manifestDigest: desired.manifestDigest, entriesDigest: desired.entriesDigest };
  return { txid, outDir, stage, backup, createdParents: fields.createdParents ?? [], phase, oldIdentity, stageIdentity, desiredRegistryEntry };
}

function registryAt(home: string): Record<string, { dev: number; ino: number; manifestDigest: string; entriesDigest: string }> {
  return JSON.parse(readFileSync(join(markerDir(home), "registry.json"), "utf8")) as Record<string, { dev: number; ino: number; manifestDigest: string; entriesDigest: string }>;
}

function filesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isDirectory()) out.push(...filesUnder(full));
    else if (st.isFile()) out.push(full);
  }
  return out.sort();
}

  // D-36: the default port is fixed, so a second `serve` is the normal case. A bind failure has to
  // reach the caller as a rejection, not as an uncaught exception and a promise that never settles.
  it("rejects rather than hanging when the port is taken", async () => {
    const { home, projectRoot } = await seeded();
    const held = createServer(() => {});
    await new Promise<void>((done) => held.listen(0, "127.0.0.1", () => done()));
    const address = held.address();
    const port = typeof address === "object" && address ? address.port : 0;
    try {
      await expect(serveSite({ home, projectRoot }, port)).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await new Promise<void>((done) => held.close(() => done()));
    }
  }, 30000);

describe("site", () => {
  // A stale or hand-edited URL is not a filter the product can honour: `kind` has three ids and
  // `harness` has seven, so an unknown value filtered everything out and the page then disagreed
  // with its own form — which re-renders with "Any" selected.
  it("ignores a facet value the product does not have", async () => {
    const w = await seeded();
    const { url, close } = await serveSite(w, 0);
    try {
      for (const query of ["kind=bogus", "harness=codexx"]) {
        const body = await (await fetch(new URL(`/catalog.html?${query}`, url))).text();
        expect(body, query).toContain(w.name);
        expect(body, query).not.toMatch(/No artifacts match/);
        expect(body, query).not.toMatch(/This catalog holds no artifacts yet/);
      }
    } finally {
      // `close` returns a promise: not awaiting it leaves the listener closing while the next test
      // starts, which is the shape of a suite-level flake that names no test.
      await close();
    }
  }, 30000);

  it("still filters on a facet value the product has", async () => {
    const w = await seeded();
    const { url, close } = await serveSite(w, 0);
    try {
      const match = await (await fetch(new URL("/catalog.html?kind=skill", url))).text();
      expect(match).toContain(w.name);
      const miss = await (await fetch(new URL("/catalog.html?kind=mcp_server", url))).text();
      expect(miss).not.toContain(w.name);
      expect(miss).toMatch(/No artifacts match/);
    } finally {
      // `close` returns a promise: not awaiting it leaves the listener closing while the next test
      // starts, which is the shape of a suite-level flake that names no test.
      await close();
    }
  }, 30000);

  it("renders the failure document when the state cannot be read", async () => {
    const w = await seeded();
    writeFileSync(join(w.home, ".installagents", "state.json"), "{ not json");
    const { url, close } = await serveSite(w, 0);
    const res = await fetch(new URL("/", url));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("The hub could not read its state");
    await close();
  }, 30000);

  it("names the unreadable metadata record on the served failure page (D-163)", async () => {
    const w = await seeded();
    const meta = join(w.home, ".installagents", "store", "meta");
    chmodSync(meta, 0o000);
    const { url, close } = await serveSite(w, 0);
    try {
      const res = await fetch(new URL("/catalog.html", url));
      expect(res.status).toBe(500);
      const html = await res.text();
      expect(html).toContain("The hub could not read its state");
      expect(html).toContain("cannot read the metadata record at");
      expect(html).toContain("EACCES");
      expect(html).not.toContain("metadata unavailable");
    } finally {
      chmodSync(meta, 0o755);
      await close();
    }
  }, 30000);

  it("exports a static site with llms.txt and per-artifact pages", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const { files } = await confirmExport(deps, out);
    expect(files).toContain("installed.html");
    expect(files).toContain("llms.txt");
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toContain("(skill)");
    expect(readFileSync(join(out, "installed.html"), "utf8")).not.toContain("<script");
    expect(files.some((f) => f.startsWith("a/") && f.endsWith(".json"))).toBe(true);
  }, 30000);

  // The third trust state of DESIGN 9.3, reached through the page: a frontmatter block that does
  // not parse is neither "parsed" nor "absent", and the artifact card says unreadable. Seen red
  // before `readMetadata` existed: the same bytes printed "parsed", with the hardcoded evidence.
  it("marks a malformed SKILL.md unreadable instead of parsed", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "broken-"));
    writeFileSync(join(skill, "SKILL.md"), "---\nname demo\n---\n");
    const name = skill.split("/").filter(Boolean).pop()!;
    const lines: string[] = [];
    await runCli(["install", skill, "--target", "codex", "--confirm"], { home, projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport({ home, projectRoot }, out);
    const html = readFileSync(join(out, "a", `${name}.html`), "utf8");
    expect(html).toContain("unreadable");
    expect(html).toContain("did not parse");
  }, 30000);

  // D11: an existing export belongs to installagents only while its registry entry, manifest and
  // exact tree still verify. A foreign file makes the tree unowned, so export refuses and leaves it.
  it("refuses a foreign output and leaves its bytes unchanged", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const first = await confirmExport(deps, out);
    expect(first.files).toContain(".export-manifest.json");
    writeFileSync(join(out, "keep-me.txt"), "user file\n");
    const before = filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const);
    await expect(previewExport(deps, out)).rejects.toThrow(/move it aside/);
    await expect(exportSite(deps, out, "all", { approved: true, expectedPlanDigest: "0".repeat(64) })).rejects.toThrow(/move it aside/);
    expect(filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const)).toEqual(before);
    expect(readFileSync(join(out, "keep-me.txt"), "utf8")).toBe("user file\n");
    expect(readFileSync(join(out, "installed.html"), "utf8")).toContain("installagents");
  }, 30000);

  it("replaces an intact earlier export, and refuses a hand-edited manifest without touching outside paths", async () => {
    const deps = await seeded();
    const parent = mkdtempSync(join(tmpdir(), "dist-parent-"));
    const out = join(parent, "out");
    await confirmExport(deps, out);
    const stale = join(out, "a", `${deps.name}.html`);
    expect(existsSync(stale)).toBe(true);
    writeFileSync(join(deps.home, ".installagents", "lock.json"), JSON.stringify({ version: 1, entries: [] }));
    await confirmExport(deps, out);
    expect(existsSync(stale)).toBe(false);
    const outside = join(parent, "outside.txt");
    writeFileSync(outside, "keep\n");
    writeFileSync(join(out, ".export-manifest.json"), JSON.stringify({ version: 1, files: ["../outside.txt"] }));
    const manifestBytes = readFileSync(join(out, ".export-manifest.json"));
    await expect(previewExport(deps, out)).rejects.toThrow(/move it aside/);
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
    expect(readFileSync(join(out, ".export-manifest.json"))).toEqual(manifestBytes);
  }, 30000);

  it("exports through the CLI verb", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist2-"));
    const lines: string[] = [];
    const exit = await runCli(["export", "--out", out, "--confirm"], { ...deps, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
    expect(exit).toBe(EXIT.clean);
    expect(lines.join("")).toContain("exported");
  }, 30000);
  it("serves the same pages on loopback", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(url)).text();
    expect(html).toContain("installagents");
    await close();
    expect(EXIT.clean).toBe(0);
  }, 30000);

  // Finding 13: the console is loopback-only and sends its security headers. Seen red before the
  // guard: no header was present, a foreign `Host` was answered 200 with the inventory, and a POST
  // was served. The rebound request is a raw `node:http` one because `fetch` treats `host` as a
  // forbidden header and drops it instead of sending it.
  it("refuses a foreign Host, a write method, and sends the headers", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const ok = await fetch(new URL("/catalog.html", url));
    expect(ok.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(ok.headers.get("x-content-type-options")).toBe("nosniff");
    expect(ok.headers.get("referrer-policy")).toBe("no-referrer");
    expect(ok.headers.get("cache-control")).toBe("no-store");
    const rebound = await withHost(new URL("/catalog.html", url), "evil.example");
    expect(rebound.status).toBe(403);
    expect(rebound.body).not.toContain(deps.name);
    const posted = await fetch(new URL("/catalog.html", url), { method: "POST" });
    expect(posted.status).toBe(405);
    await close();
  }, 30000);

  // D-10, first half, at the level the source owns: `serveSite`'s promise settles when the socket
  // is bound, and the server must keep answering afterwards — until it is closed, when the port
  // refuses. (This test was green before the fix: the defect lived in `bin.ts`, not in the server.
  // The entry decision is locked in cli.test.ts; the built bin is hand-run.)
  it("keeps answering after the promise resolves, and stops when closed", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const first = await fetch(url);
    expect(first.status).toBe(200);
    expect(await first.text()).toContain("installagents");
    const second = await fetch(new URL("/installed.html", url));
    expect(second.status).toBe(200);
    expect(await second.text()).toContain("demo");
    await close();
    await expect(fetch(url)).rejects.toThrow();
  }, 30000);

  // The error surface, DESIGN section 10.3. These routes worked before this test existed — the audit's
  // finding was that nothing exercised them, so most of these are locks rather than reds, and each
  // says which it is. The one real defect among them is locked by the `/a/…` test below.
  it("answers an unknown path with the 404 document", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const res = await fetch(new URL("/no-such-page.html", url));
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("No such page");
    // A lock, not a red: `site.ts` already answered unknown paths this way.
    await close();
  }, 30000);

  // F-1 of the depth review. The 404 is served at `/a/…` as well, where a relative shell resolved one
  // level too high (`/a/catalog.html`). Seen red: with `absoluteLinks` removed from `notFoundPage`,
  // this test fails on the first assertion below, which is the measured defect, not an invented one.
  // The no-entry document the facade once rendered was deleted with it (D-11), and `site.ts` never
  // served it: an unknown artifact name is answered by this 404 document, which is what a reader gets.
  it("serves the 404 under /a/… with links that resolve to the site root", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);

    for (const address of ["/a/unknown-skill.html", "/a/unknown.json", "/a/deep/unknown.html"]) {
      const target = new URL(address, url).href;
      const res = await fetch(target);
      expect(res.status).toBe(404);
      const links = resolvedLinks(await res.text(), target);
      expect(links.length).toBeGreaterThan(0);
      // Nothing points back into /a/: the links are the site's own pages.
      expect(links.every((l) => !l.resolved.startsWith("/a/"))).toBe(true);
      expect(links.find((l) => l.raw.includes("catalog"))?.resolved).toBe("/catalog.html");
      // And the resolved target really is the page it claims to be.
      const followed = await fetch(new URL("/catalog.html", url));
      expect(followed.status).toBe(200);
    }
    await close();
  }, 30000);

  it("answers a state it cannot read with the 500 document, not an empty page", async () => {
    const deps = await seeded();
    // `readLock` parses without a guard, so a damaged lock is a real read failure.
    writeFileSync(join(deps.home, ".installagents", "lock.json"), "{ this is not json");
    const { url, close } = await serveSite(deps, 0);
    const res = await fetch(url);
    expect(res.status).toBe(500);
    const html = await res.text();
    expect(html).toContain("could not read its state");
    // The message is escaped, never a stack trace, and the shell still resolves from any address.
    expect(html).not.toContain("at JSON.parse");
    const deep = new URL("/a/deep/thing.html", url).href;
    const deepRes = await fetch(deep);
    const links = resolvedLinks(await deepRes.text(), deep);
    expect(links.every((l) => !l.resolved.startsWith("/a/"))).toBe(true);
    // A lock for the status; the deep-address assertion is red without `absoluteLinks`.
    await close();
  }, 30000);

  // D-250: the command is taken from the served page and given to the CLI, so it cannot drift from the parser.
  it("prints on the doctor page a next step the CLI accepts and that reports the row (D-250)", async () => {
    const deps = await seeded();
    const file = join(deps.home, ".agents", "skills", deps.name, "SKILL.md");
    writeFileSync(file, "edited");
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(new URL("/doctor.html", url))).text();
    await close();
    const command = /installagents (doctor[^<]*)</.exec(html)?.[1];
    expect(command, "no runnable doctor command on the page").toBeDefined();
    const lines: string[] = [];
    const exit = await runCli(command!.split(" "), { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
    expect(exit, lines.join("\n")).toBe(EXIT.drift);
    expect(lines.join("\n")).toContain(`drift: ${deps.name} @ codex`);
  });

  it("says the project state was skipped on the served doctor page", async () => {
    const deps = await seeded();
    const lines: string[] = [];
    expect(await runCli(["install", deps.skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    const stateFile = join(deps.projectRoot, ".installagents", "state.json");
    const state = JSON.parse(readFileSync(stateFile, "utf8")) as { auth: { mac: string } };
    state.auth.mac = "0".repeat(64);
    writeFileSync(stateFile, JSON.stringify(state, null, 2));
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(new URL("/doctor.html", url))).text();
    await close();
    expect(html).toContain("Project state not checked");
    expect(html).toContain("state.json");
    expect(html).toContain("No row is failing");
    expect(html).toContain("This page lists failing rows only; doctor checks the rest.");
    expect(html).toContain("installagents doctor");
  }, 30000);

  it("says the project state was skipped when state.json is missing under a lock with entries", async () => {
    const deps = await seeded();
    const lines: string[] = [];
    expect(await runCli(["install", deps.skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    unlinkSync(join(deps.projectRoot, ".installagents", "state.json"));
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(new URL("/doctor.html", url))).text();
    await close();
    expect(html).toContain("Project state not checked");
    expect(html).toContain("No row is failing");
    expect(html).toContain("installagents doctor");
  }, 30000);

  it("names an unverified project lock entry on the served doctor page", async () => {
    const deps = await seeded();
    const lines: string[] = [];
    expect(await runCli(["install", deps.skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    const file = join(deps.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: Record<string, unknown>[] };
    lock.entries.push({ name: "mate", kind: "skill", source: "local", ref: "/x", digest: (lock.entries[0] as { digest: string }).digest, licenseSource: "unknown", targets: ["codex"], renderVersion: 1 });
    writeFileSync(file, JSON.stringify(lock) + "\n");
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(new URL("/doctor.html", url))).text();
    await close();
    expect(html).toContain("Not verified");
    expect(html).toContain("mate");
    expect(html).toContain("No row is failing");
    expect(html).toContain("installagents doctor");
  }, 30000);

  it("names a project lock entry whose version differs on the served doctor page", async () => {
    const deps = await seeded();
    const lines: string[] = [];
    expect(await runCli(["install", deps.skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    const file = join(deps.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: Record<string, unknown>[] };
    (lock.entries[0] as { digest: string }).digest = "b".repeat(64);
    writeFileSync(file, JSON.stringify(lock) + "\n");
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(new URL("/doctor.html", url))).text();
    await close();
    expect(html).toContain("names a different version");
    expect(html).toContain("Not verified");
  }, 30000);

  it("says the user state cannot be authenticated on the served doctor page", async () => {
    const deps = await seeded();
    writeFileSync(join(deps.home, ".installagents", "keys", "user.key"), Buffer.alloc(16));
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(new URL("/doctor.html", url))).text();
    await close();
    expect(html).toContain("Not verified");
    expect(html).toContain("the user state");
    expect(html).toContain("No row is failing");
    expect(html).toContain("installagents doctor");
  }, 30000);

  it("skips a linked project state on served pages and names it", async () => {
    const deps = await seeded();
    const plantedDir = mkdtempSync(join(tmpdir(), "planted-"));
    const plantedName = "planted-secret";
    writeFileSync(
      join(plantedDir, "lock.json"),
      JSON.stringify({
        version: 1,
        entries: [
          {
            name: plantedName,
            kind: "skill",
            source: "local",
            ref: "/tmp/planted",
            digest: "b".repeat(64),
            licenseSource: "unknown",
            targets: ["codex"],
            renderVersion: 1,
          },
        ],
      }),
    );
    writeFileSync(
      join(plantedDir, "journal.jsonl"),
      JSON.stringify({
        v: 1,
        at: "2026-12-01T00:00:00Z",
        verb: "install",
        name: plantedName,
        scope: "project",
        by: "cli",
        result: "ok",
        digest: "b".repeat(64),
        targets: ["codex"],
      }) + "\n",
    );
    symlinkSync(plantedDir, join(deps.projectRoot, ".installagents"));
    const { url, close } = await serveSite(deps, 0);
    try {
      for (const path of ["/", "/catalog.html", "/installed.html", "/doctor.html", "/journal.html"]) {
        const html = await (await fetch(new URL(path, url))).text();
        expect(html, path).toContain("Project state skipped");
        expect(html, path).not.toContain(plantedName);
      }
      for (const path of ["/catalog.json", "/llms.txt"]) {
        const body = await (await fetch(new URL(path, url))).text();
        expect(body, path).not.toContain(plantedName);
        expect(body, path).not.toContain("Project state skipped");
      }
    } finally {
      await close();
    }
  }, 30000);

  // D-358: lock entries from a project state that is missing or unsigned are dropped, and the notice says so.
  for (const [label, plant] of [
    ["a missing project state", null],
    ["an unsigned project state", '{"version":1,"records":[]}'],
  ] as const) {
    it(`drops project lock entries under ${label} from the console and the export`, async () => {
      const deps = await seeded();
      const forged = "forged-entry";
      const dir = join(deps.projectRoot, ".installagents");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "lock.json"), JSON.stringify({ version: 1, entries: [{ name: forged, kind: "skill", source: "local", ref: "/tmp/forged", digest: "c".repeat(64), licenseSource: "unknown", targets: ["codex"], renderVersion: 1 }] }));
      if (plant !== null) writeFileSync(join(dir, "state.json"), plant);
      const { url, close } = await serveSite(deps, 0);
      try {
        const catalog = await (await fetch(new URL("/catalog.html", url))).text();
        expect(catalog).toContain("Project state skipped");
        expect(catalog).not.toContain(forged);
        expect((await fetch(new URL(`/a/${forged}.html`, url))).status).toBe(404);
      } finally {
        await close();
      }
      const out = mkdtempSync(join(tmpdir(), "dist-"));
      const preview = await previewExport(deps, out, "all");
      expect(preview.lines.join("\n")).toContain("Project state skipped");
      await confirmExport(deps, out, "all");
      expect(readFileSync(join(out, "catalog.html"), "utf8")).not.toContain(forged);
      expect(existsSync(join(out, "a", `${forged}.html`))).toBe(false);
    }, 30000);
  }

  // D-369: an untrusted project state skips the project journal on the journal page and the card, with the notice.
  it("skips an untrusted project journal on the journal page and an artifact card, without a 500", async () => {
    const deps = await seeded();
    const dir = join(deps.projectRoot, ".installagents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "state.json"), '{"version":1,"records":[]}');
    writeFileSync(join(dir, "journal.jsonl"), JSON.stringify({ v: 1, at: "2026-12-01T00:00:00Z", verb: "install", name: "project-only", scope: "project", by: "cli", result: "ok", targets: ["codex"] }) + "\n");
    const { url, close } = await serveSite(deps, 0);
    try {
      const journal = await fetch(new URL("/journal.html", url));
      expect(journal.status).toBe(200);
      const journalHtml = await journal.text();
      expect(journalHtml).toContain("Project state skipped");
      expect(journalHtml).not.toContain("project-only");
      const card = await fetch(new URL(`/a/${encodeURIComponent(deps.name)}.html`, url));
      expect(card.status).toBe(200);
      expect(await card.text()).toContain("Project state skipped");
    } finally {
      await close();
    }
  }, 30000);

  it("does not show a project lock entry the signed project state has no record for", async () => {
    const deps = await seeded();
    const skill = mkdtempSync(join(tmpdir(), "inproj-"));
    writeFileSync(join(skill, "SKILL.md"), "# in the project");
    const lines: string[] = [];
    expect(await runCli(["install", skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(0);
    const path = join(deps.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(path, "utf8")) as { entries: { name: string; digest: string }[] };
    // What a pull can add: a new name, and the name of an artifact the user installed for themselves.
    lock.entries.push({ ...lock.entries[0]!, name: "pulled-in", digest: "b".repeat(64) }, { ...lock.entries[0]!, name: deps.name, digest: "c".repeat(64) });
    writeFileSync(path, JSON.stringify(lock));
    const { url, close } = await serveSite(deps, 0);
    try {
      const html = await (await fetch(new URL("/catalog.html", url))).text();
      expect(html).toContain("Project lock entries with no record");
      expect(html).not.toContain("pulled-in");
      expect(html).not.toContain("c".repeat(12));
      expect(html).toContain(skill.split("/").pop()!);
      // The user's own entry of the reused name is still listed, with its own digest.
      const own = (JSON.parse(readFileSync(join(deps.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string }[] }).entries.find((e) => e.name === deps.name)!;
      expect(html).toContain(own.digest.slice(0, 12));
      expect(await (await fetch(new URL("/journal.html", url))).text()).toContain(skill.split("/").pop()!);
    } finally {
      await close();
    }
    const out = join(mkdtempSync(join(tmpdir(), "out-")), "site");
    await confirmExport(deps, out, "all");
    const exported = readFileSync(join(out, "catalog.html"), "utf8");
    expect(exported).not.toContain("pulled-in");
    expect(exported).not.toContain("c".repeat(12));
  }, 30000);

  it("keeps a skill whose pulled lock names another version as drift, not a healthy copy", async () => {
    const deps = await seeded();
    const skill = mkdtempSync(join(tmpdir(), "inproj-"));
    writeFileSync(join(skill, "SKILL.md"), "# in the project");
    const lines: string[] = [];
    expect(await runCli(["install", skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(0);
    const path = join(deps.projectRoot, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(path, "utf8")) as { entries: { digest: string }[] };
    lock.entries[0]!.digest = "b".repeat(64);
    writeFileSync(path, JSON.stringify(lock));
    const { url, close } = await serveSite(deps, 0);
    try {
      expect(await (await fetch(new URL("/installed.html", url))).text()).toContain(">drift<");
    } finally {
      await close();
    }
    const out = join(mkdtempSync(join(tmpdir(), "out-")), "site");
    await confirmExport(deps, out, "all");
    expect(readFileSync(join(out, "installed.html"), "utf8")).toContain(">drift<");
  }, 30000);

  it("serves the catalog, the doctor page and an artifact's JSON data", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);

    const catalog = await fetch(new URL("/catalog.html", url));
    expect(catalog.status).toBe(200);
    expect(await catalog.text()).toContain("Catalog");

    const doctor = await fetch(new URL("/doctor.html", url));
    expect(doctor.status).toBe(200);
    expect(await doctor.text()).toContain("Doctor");

    const json = await fetch(new URL(`/a/${deps.name}.json`, url));
    expect(json.status).toBe(200);
    expect(json.headers.get("content-type")).toContain("json");
    const parsed = JSON.parse(await json.text()) as { name: string };
    expect(parsed.name).toBe(deps.name);

    const missingJson = await fetch(new URL("/a/nobody.json", url));
    expect(missingJson.status).toBe(404);
    // Locks, not reds: every one of these routes already answered.
    await close();
  }, 30000);

  it("refuses an export whose lock names a path, and writes nothing outside --out", async () => {
    const deps = await seeded();
    const parent = mkdtempSync(join(tmpdir(), "dist-parent-"));
    const out = join(parent, "out");
    writeFileSync(join(deps.home, ".installagents", "lock.json"), JSON.stringify({
      version: 1,
      entries: [{ name: "../../escaped", kind: "skill", source: "local", ref: "/tmp/x", digest: "c".repeat(64), licenseSource: "unknown", targets: ["codex"], renderVersion: 1 }],
    }));
    const lines: string[] = [];
    const code = await runCli(["export", "--out", out, "--confirm"], { ...deps, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
    expect(code).toBe(EXIT.needsHuman);
    expect(readdirSync(parent).some((f) => f.startsWith("escaped."))).toBe(false);
  }, 30000);

  // Finding 17: the export is not only pages. These files are what a crawler and an agent read
  // instead of scraping the HTML, and the console answers the two that are also routes.
  it("exports a sitemap, a robots file, a 404 and a JSON index", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const { files } = await confirmExport(deps, out);
    expect(files).toEqual(expect.arrayContaining(["sitemap.xml", "robots.txt", "404.html", "catalog.json"]));
    expect(readFileSync(join(out, "robots.txt"), "utf8")).toContain("Sitemap:");
  }, 30000);

  it("lists the exported pages in the sitemap, and the 404 is not one of them", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out);
    const xml = readFileSync(join(out, "sitemap.xml"), "utf8");
    for (const page of ["index.html", "installed.html", "catalog.html"]) expect(xml).toContain(`<loc>./${page}</loc>`);
    expect(xml).toContain(`<loc>./a/${deps.name}.html</loc>`);
    expect(xml).not.toContain("404.html");
  }, 30000);

  it("writes the catalog as the array hub_search returns", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out);
    const parsed = JSON.parse(readFileSync(join(out, "catalog.json"), "utf8")) as Array<Record<string, unknown>>;
    expect(parsed.map((entry) => entry["name"])).toEqual([deps.name]);
    expect(Object.keys(parsed[0] ?? {}).sort()).toEqual(["digest", "installedFor", "kind", "name"]);
  }, 30000);

  it("exports a 404 document whose links are relative, like every exported page", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out);
    const html = readFileSync(join(out, "404.html"), "utf8");
    expect(html).toContain("No such page");
    const links = resolvedLinks(html, "https://host/404.html");
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((link) => !link.raw.startsWith("/"))).toBe(true);
  }, 30000);

  it("serves the 404 document and the catalog index at the addresses the export uses", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out);
    const { url, close } = await serveSite(deps, 0);
    const notFound = await fetch(new URL("/404.html", url));
    expect(notFound.status).toBe(200);
    expect(await notFound.text()).toContain("No such page");
    const index = await fetch(new URL("/catalog.json", url));
    expect(index.status).toBe(200);
    expect(index.headers.get("content-type")).toContain("application/json");
    // One renderer, two deliveries: the console answers the bytes the export wrote.
    expect(await index.text()).toBe(readFileSync(join(out, "catalog.json"), "utf8"));
    await close();
  }, 30000);
  // D10: journal content is opt-in for exports. Opt-in emits canonical validated events, newest
  // first, never a raw copy of state-root bytes.
  it("exports canonical validated journal lines and a page over the same read with --include-journal", async () => {
    const deps = await seeded();
    await appendEventLocked(deps, "user", { verb: "refusal", name: "demo", targets: [], at: "2099-01-01T00:00:00.000Z" });
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const plainOut = mkdtempSync(join(tmpdir(), "dist-"));
    const plain = await confirmExport(deps, plainOut);
    expect(plain.files).not.toContain("journal.jsonl");
    expect(plain.files).not.toContain("journal.html");
    const { files } = await confirmExport(deps, out, "all", { includeJournal: true });
    expect(files).toContain("journal.jsonl");
    expect(files).toContain("journal.html");
    const exported = readFileSync(join(out, "journal.jsonl"), "utf8");
    const exportedLines = exported.trimEnd().split("\n");
    expect(exportedLines).toHaveLength(2);
    expect(JSON.parse(exportedLines[0]!).verb).toBe("refusal");
    expect(JSON.parse(exportedLines[1]!).verb).toBe("install");
    const raw = journalFiles(deps, "user").filter(existsSync).map((f) => readFileSync(f, "utf8")).join("");
    expect(raw).not.toBe(exported);
    const html = readFileSync(join(out, "journal.html"), "utf8");
    const rows = [...(/<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "").matchAll(/<tr>/g)].length;
    expect(rows).toBe(2);
    expect(html).toContain("The last 2 events, since ");
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
    expect(body.indexOf("refusal")).toBeLessThan(body.indexOf("install"));
    const manifest = JSON.parse(readFileSync(join(out, ".export-manifest.json"), "utf8")) as { files: string[] };
    expect(manifest.files).toEqual(expect.arrayContaining(["journal.jsonl", "journal.html"]));
  }, 30000);

  // Both roots hold lines and the export merges them, so append order stops being time order. The
  // page answers "what happened last" over the merged read, and the caption names the event that is
  // actually the oldest — not the first one the loop happened to push.
  it("orders the page by time across both roots, and captions the real oldest event", async () => {
    const deps = await seeded();
    await appendEventLocked(deps, "user", { verb: "install", name: "older", at: "2026-12-01T09:00:00.000Z" });
    await appendEventLocked(deps, "project", { verb: "install", name: "newer", at: "2026-12-03T09:00:00.000Z" });
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out, "all", { includeJournal: true });
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(readFileSync(join(out, "journal.html"), "utf8"))?.[1] ?? "";
    const order = [...body.matchAll(/class="mono value">(newer|older)</g)].map((m) => m[1]);
    expect(order).toEqual(["newer", "older"]);
    expect(readFileSync(join(out, "journal.html"), "utf8")).toContain("since 2026-12-01T09:00:00.000Z.");
  }, 30000);

  // A crash leaves a fragment. The reader drops it; copying the file whole would publish it — and
  // with a second root's lines after it, the damage would sit in the middle of the exported file,
  // which is the one shape its own reader refuses (§4, §5.1).
  it("publishes only whole lines, never the fragment a crash left", async () => {
    const deps = await seeded();
    const root = join(deps.home, ".installagents", "journal.jsonl");
    writeFileSync(root, `${readFileSync(root, "utf8")}{"v":1,"at":"2026-12-1`);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out, "all", { includeJournal: true });
    const exported = readFileSync(join(out, "journal.jsonl"), "utf8");
    expect(exported.endsWith("\n")).toBe(true);
    for (const line of exported.trimEnd().split("\n")) expect(() => JSON.parse(line) as unknown).not.toThrow();
    const rows = [...(/<tbody>([\s\S]*?)<\/tbody>/.exec(readFileSync(join(out, "journal.html"), "utf8"))?.[1] ?? "").matchAll(/<tr>/g)].length;
    expect(rows).toBe(exported.trimEnd().split("\n").length);
  }, 30000);

  // The same directory reached by a link is the same trail: keying the dedupe on the path string
  // would publish every line twice on a hub whose project root is a symlinked home.
  it("exports one trail when the project root is a link to the home", async () => {
    const deps = await seeded();
    const link = join(mkdtempSync(join(tmpdir(), "link-")), "home-link");
    symlinkSync(deps.home, link);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport({ ...deps, projectRoot: link }, out, "all", { includeJournal: true });
    const lines = readFileSync(join(out, "journal.jsonl"), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
  }, 30000);

  // D10: the default export omits the journal, so damage there does not block it. Opt-in export
  // reads under the state lock first and refuses before touching the output directory.
  it("includes the journal only on opt-in and refuses a damaged opt-in journal before writing", async () => {
    const deps = await seeded();
    writeFileSync(join(deps.home, ".installagents", "journal.jsonl"), "{ not json\n{ not json\n");
    const plainOut = mkdtempSync(join(tmpdir(), "dist-"));
    const plain = await confirmExport(deps, plainOut);
    expect(plain.files).not.toContain("journal.jsonl");
    expect(existsSync(join(plainOut, "journal.html"))).toBe(false);
    const parent = mkdtempSync(join(tmpdir(), "dist-parent-"));
    const out = join(parent, "out");
    await expect(confirmExport(deps, out, "all", { includeJournal: true })).rejects.toThrow(/cannot read the journal at/);
    expect(existsSync(out)).toBe(false);
  }, 30000);

  it("serves the journal page, and no raw copy of the file", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    try {
      const page = await fetch(new URL("/journal.html", url));
      expect(page.status).toBe(200);
      const html = await page.text();
      expect(html).toContain("The last 1 event, since ");
      expect(html).toContain("demo");
      // A second door to the same bytes was not asked for (§5.2): the raw file has no route.
      expect((await fetch(new URL("/journal.jsonl", url))).status).toBe(404);
      // The nav names the feed first, after the wordmark, on the page a reader lands on.
      const home = /<nav class="nav" aria-label="Primary">([\s\S]*?)<\/nav>/.exec(await (await fetch(url)).text())?.[1] ?? "";
      expect(home.indexOf(">Journal<")).toBeGreaterThan(home.indexOf(">installagents<"));
      expect(home.indexOf(">Journal<")).toBeLessThan(home.indexOf(">Catalog<"));
    } finally {
      await close();
    }
  }, 30000);

  // §5.2: damage is that route's own failure document, with its own sentence, and every other
  // route keeps rendering: the state was readable all along.
  it("answers a damaged journal with its own 500, and keeps the other routes", async () => {
    const deps = await seeded();
    writeFileSync(join(deps.home, ".installagents", "journal.jsonl"), "{ not json\n{ not json\n");
    const { url, close } = await serveSite(deps, 0);
    try {
      const res = await fetch(new URL("/journal.html", url));
      expect(res.status).toBe(500);
      const html = await res.text();
      expect(html).toContain("the hub could not read its journal");
      expect(html.trimEnd().endsWith("</html>")).toBe(true);
      expect((await fetch(new URL("/catalog.html", url))).status).toBe(200);
    } finally {
      await close();
    }
  }, 30000);

  // D-370: an artifact card over a damaged journal says the history cannot be read, not that none was recorded.
  it("says the artifact history cannot be read when the journal is damaged", async () => {
    const deps = await seeded();
    writeFileSync(join(deps.home, ".installagents", "journal.jsonl"), "{ not json\n{ not json\n");
    const { url, close } = await serveSite(deps, 0);
    try {
      const res = await fetch(new URL(`/a/${encodeURIComponent(deps.name)}.html`, url));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("The journal cannot be read");
      expect(html).not.toContain("Nothing has been recorded for this artifact yet.");
    } finally {
      await close();
    }
  }, 30000);

  // D-355: a project-scope artifact's exported page prints the install command with --project.
  it("prints --project on the exported page of an artifact installed in the project", async () => {
    const deps = await seeded();
    const skill = mkdtempSync(join(tmpdir(), "proj-demo-"));
    writeFileSync(join(skill, "SKILL.md"), "# projdemo");
    const lines: string[] = [];
    const exit = await runCli(["install", skill, "--target", "codex", "--confirm", "--project"], { home: deps.home, projectRoot: deps.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
    expect(exit, lines.join("\n")).toBe(0);
    const name = basename(skill);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out, "all");
    expect(readFileSync(join(out, "a", `${encodeURIComponent(name)}.html`), "utf8")).toContain("--confirm --project");
    expect(readFileSync(join(out, "a", `${encodeURIComponent(deps.name)}.html`), "utf8")).not.toContain("--project");
  }, 30000);

  it("omits artifact history from the default export and shows it served or with --include-journal", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out);
    const plain = readFileSync(join(out, "a", `${encodeURIComponent(deps.name)}.html`), "utf8");
    expect(plain).not.toContain("History");
    expect(plain).not.toContain("Nothing has been recorded for this artifact yet.");
    const journalOut = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, journalOut, "all", { includeJournal: true });
    const exported = readFileSync(join(journalOut, "a", `${encodeURIComponent(deps.name)}.html`), "utf8");
    expect(exported).toContain("History");
    expect(exported).toContain("install");
    expect(exported).toContain("codex");
    expect(exported).not.toContain("Nothing has been recorded for this artifact yet.");
    const { url, close } = await serveSite(deps, 0);
    try {
      const served = await (await fetch(new URL(`/a/${encodeURIComponent(deps.name)}.html`, url))).text();
      expect(served).toContain("History");
      expect(served).toContain("install");
      expect(served).not.toContain("Nothing has been recorded for this artifact yet.");
    } finally {
      await close();
    }
  }, 30000);


  it("previews without creating anything, and exports only with confirmation of the previewed plan", async () => {
    const home = mkdtempSync(join(tmpdir(), "fresh-home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "fresh-proj-"));
    const root = mkdtempSync(join(tmpdir(), "fresh-out-"));
    const out = join(root, "absent-parent", "site");
    const preview = await previewExport({ home, projectRoot }, out);
    expect(preview.info.verb).toBe("export");
    expect(preview.info.scope).toBe("all");
    expect(preview.info.includeJournal).toBe(false);
    expect(preview.info.ownership).toEqual({ kind: "new", text: "no existing output; a new directory will be created" });
    const canonicalOut = join(realpathSync(root), "absent-parent", "site");
    expect(preview.info.outDir).toBe(canonicalOut);
    expect(preview.lines[0]).toBe("plan: export all to " + canonicalOut);
    expect(preview.lines[1]).toBe("  output: no existing output; a new directory will be created");
    expect(preview.lines.at(-1)).toBe("  plan digest " + preview.info.planDigest);
    expect(preview.info.planDigest).toMatch(/^[0-9a-f]{64}$/);
    for (const file of preview.info.files) expect(preview.lines).toContain("  " + file.path + " (" + file.size + " bytes)");
    // D3: a declined preview on a fresh HOME writes nothing at all.
    expect(existsSync(join(home, ".installagents"))).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(preview.lines.join("\n")).not.toContain("/journal.html");

    const unconfirmed = await exportSite({ home, projectRoot }, out, "all", {});
    expect(unconfirmed.code).toBe(EXIT.needsHuman);
    expect(unconfirmed.files).toEqual([]);
    expect(unconfirmed.lines).toEqual(preview.lines);
    expect(unconfirmed.plan).toEqual(preview.info);
    expect(existsSync(join(home, ".installagents"))).toBe(false);
    expect(readdirSync(root)).toEqual([]);

    const missing = await exportSite({ home, projectRoot }, out, "all", { approved: true });
    expect(missing.code).toBe(EXIT.needsHuman);
    expect(missing.lines).toEqual(["approval needs the previewed plan; run export again to preview"]);
    expect(readdirSync(root)).toEqual([]);

    // The plan changes when the machine state changes; the old digest must not publish.
    const w = await seeded();
    const secondOut = join(root, "stale-site");
    const before = await previewExport(w, secondOut);
    await runCli(["install", w.skill, "--target", "codex,claude-code", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: async () => ({ approved: true as const }) });
    const stale = await exportSite(w, secondOut, "all", { approved: true, expectedPlanDigest: before.info.planDigest });
    expect(stale.code).toBe(EXIT.needsHuman);
    expect(stale.lines).toEqual(["the plan changed since it was previewed; rerun the command to preview the current plan"]);
    expect(existsSync(secondOut)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);
    const fresh = await previewExport(w, secondOut);
    expect(fresh.info.planDigest).not.toBe(before.info.planDigest);
    const answer = await exportSite(w, secondOut, "all", { approved: true, expectedPlanDigest: fresh.info.planDigest });
    expect(answer.code).toBe(EXIT.clean);
    expect(answer.files).toEqual([...answer.plan!.destinations].sort());
    expect(answer.files).toContain(".export-manifest.json");
    expect(answer.lines).toEqual(["exported " + answer.files.length + " files to " + fresh.info.outDir]);
  }, 30000);

  it("writes an exact manifest and registry, leaves public modes, and cleans its markers", async () => {
    const w = await seeded();
    const parent = mkdtempSync(join(tmpdir(), "modes-"));
    const out = join(parent, "created", "nested", "site");
    const answer = await confirmExport(w, out);
    expect(answer.files).toEqual([...answer.plan!.destinations].sort());
    const rawManifest = readFileSync(join(out, ".export-manifest.json"));
    const manifest = JSON.parse(rawManifest.toString("utf8")) as { version: number; generator: string; files: string[]; entries: { path: string; size: number; sha256: string }[] };
    expect(Object.keys(manifest).sort()).toEqual(["entries", "files", "generator", "version"]);
    expect(manifest.version).toBe(1);
    expect(manifest.generator).toBe("installagents");
    expect(manifest.files).toEqual([...manifest.files].sort());
    expect(manifest.files).toContain(".export-manifest.json");
    expect(manifest.entries.map((e) => e.path)).toEqual(manifest.files.filter((f) => f !== ".export-manifest.json"));
    for (const entry of manifest.entries) {
      const bytes = readFileSync(join(out, entry.path));
      expect(entry.size).toBe(bytes.length);
      expect(entry.sha256).toBe(sha256(bytes));
    }
    const info = treeInfo(out);
    expect(registryAt(w.home)[realpathSync(out)]).toEqual({ dev: info.dev, ino: info.ino, manifestDigest: info.manifestDigest, entriesDigest: info.entriesDigest });
    expect(info.manifestDigest).toBe(sha256(rawManifest));
    expect(info.entriesDigest).toBe(sha256(JSON.stringify(manifest.entries)));
    expect(lstatSync(parent).mode & 0o777).toBe(0o700);
    const publicDir = 0o777 & ~process.umask();
    const publicFile = 0o666 & ~process.umask();
    for (const dir of [join(parent, "created"), join(parent, "created", "nested"), out, join(out, "a")]) expect(lstatSync(dir).mode & 0o777, dir).toBe(publicDir);
    for (const file of [".export-manifest.json", "catalog.json", "index.html"]) expect(lstatSync(join(out, file)).mode & 0o777, file).toBe(publicFile);
    expect(lstatSync(markerDir(w.home)).mode & 0o777).toBe(0o700);
    expect(lstatSync(join(markerDir(w.home), "registry.json")).mode & 0o077).toBe(0);
    expect(readdirSync(parent)).toEqual(["created"]);
    expect(markerFiles(w.home)).toEqual([]);
    expect(readdirSync(join(parent, "created", "nested")).sort()).toEqual(["site"]);
  }, 30000);

  it("refuses a tampered or unregistered output without replacing it and leaves its bytes unchanged", async () => {
    const w = await seeded();
    const root = mkdtempSync(join(tmpdir(), "tamper-"));
    const sentinel = join(root, "sentinel.txt");
    writeFileSync(sentinel, "untouched");
    const cases: { name: string; tamper: (out: string) => void }[] = [
      { name: "same-size content edit", tamper: (out) => { const file = join(out, "catalog.json"); writeFileSync(file, readFileSync(file, "utf8").replace(w.name, w.name.toUpperCase())); } },
      { name: "changed content size", tamper: (out) => { const file = join(out, "catalog.json"); writeFileSync(file, readFileSync(file, "utf8") + "\n"); } },
      { name: "extra file", tamper: (out) => writeFileSync(join(out, "extra.txt"), "extra") },
      { name: "missing file", tamper: (out) => unlinkSync(join(out, "catalog.json")) },
      { name: "extra empty directory", tamper: (out) => mkdirSync(join(out, "empty")) },
      { name: "symlink swapped for a file", tamper: (out) => { unlinkSync(join(out, "catalog.json")); symlinkSync(sentinel, join(out, "catalog.json")); } },
      { name: "manifest bytes changed", tamper: (out) => { const file = join(out, ".export-manifest.json"); writeFileSync(file, readFileSync(file, "utf8") + " "); } },
      { name: "registry entry removed", tamper: () => renameSync(join(markerDir(w.home), "registry.json"), join(markerDir(w.home), "registry.bak")) },
      { name: "registry entries digest changed", tamper: (out) => { const reg = registryAt(w.home); reg[realpathSync(out)]!.entriesDigest = "0".repeat(64); writeFileSync(join(markerDir(w.home), "registry.json"), JSON.stringify(reg)); } },
      { name: "output directory replaced by a new inode", tamper: (out) => { const old = out + "-old"; renameSync(out, old); cpSync(old, out, { recursive: true }); rmSync(old, { recursive: true, force: true }); } },
    ];
    for (const [index, c] of cases.entries()) {
      const out = join(root, "site-" + index);
      await confirmExport(w, out);
      expect((await previewExport(w, out)).info.ownership.kind, c.name).toBe("owned");
      c.tamper(out);
      const before = filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const);
      await expect(previewExport(w, out), c.name).rejects.toThrow(/move it aside/);
      await expect(exportSite(w, out, "all", { approved: true, expectedPlanDigest: "0".repeat(64) }), c.name).rejects.toThrow(/move it aside/);
      expect(filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const), c.name).toEqual(before);
    }
    expect(readFileSync(sentinel, "utf8")).toBe("untouched");
    expect(markerFiles(w.home)).toEqual([]);
  }, 30000);

  it("refuses a hand-written skills dir, a harness home and a non-empty foreign dir without touching them", async () => {
    const w = await seeded();
    const root = mkdtempSync(join(tmpdir(), "foreign-out-"));
    const handSkills = join(root, "skills");
    mkdirSync(join(handSkills, "my-skill"), { recursive: true });
    writeFileSync(join(handSkills, "my-skill", "SKILL.md"), "# written by hand\n");
    const harnessHome = join(w.home, ".claude");
    mkdirSync(harnessHome, { recursive: true });
    writeFileSync(join(harnessHome, "settings.json"), "{}\n");
    const foreign = join(root, "foreign");
    mkdirSync(foreign);
    writeFileSync(join(foreign, "notes.txt"), "not ours\n");
    for (const out of [handSkills, harnessHome, foreign]) {
      const before = filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const);
      await expect(previewExport(w, out), out).rejects.toThrow(/move it aside/);
      await expect(exportSite(w, out, "all", { approved: true, expectedPlanDigest: "0".repeat(64) }), out).rejects.toThrow(/move it aside/);
      expect(filesUnder(out).map((file) => [file, readFileSync(file, "utf8")] as const), out).toEqual(before);
    }
    expect(markerFiles(w.home)).toEqual([]);
  }, 30000);

  it("retains the backup marker when an unreadable backup subtree cannot be cleaned, and finishes on the next export", async () => {
    const w = await seeded();
    const root = mkdtempSync(join(tmpdir(), "retain-"));
    const out = join(root, "site");
    await confirmExport(w, out);
    chmodSync(join(out, "a"), 0o555);
    let backup = "";
    try {
      await expect(confirmExport(w, out)).rejects.toThrow(/export backup could not be cleaned/);
      const markers = markerFiles(w.home);
      expect(markers).toHaveLength(1);
      const marker = JSON.parse(readFileSync(join(markerDir(w.home), markers[0]!), "utf8")) as { phase: string; backup: string };
      expect(marker.phase).toBe("cleaning");
      backup = marker.backup;
      expect(existsSync(backup)).toBe(true);
      chmodSync(join(backup, "a"), 0o755);
      expect(readdirSync(join(backup, "a")).length).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(join(out, "catalog.json"), "utf8"))).toEqual(expect.arrayContaining([expect.objectContaining({ name: w.name })]));
      const info = treeInfo(out);
      expect(registryAt(w.home)[realpathSync(out)]).toEqual({ dev: info.dev, ino: info.ino, manifestDigest: info.manifestDigest, entriesDigest: info.entriesDigest });
    } finally {
      if (backup && existsSync(join(backup, "a"))) chmodSync(join(backup, "a"), 0o755);
    }
    const trigger = join(root, "trigger");
    await previewExport(w, trigger);
    expect(existsSync(backup)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);
    expect(existsSync(join(out, "catalog.json"))).toBe(true);
    expect(existsSync(trigger)).toBe(false);
  }, 30000);


  it("recovers every crash phase of an export under the writer lock, and keeps conflicting evidence", async () => {
    const w = await seeded();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "recover-")));
    const source = join(root, "source-valid");
    await confirmExport(w, source);
    let serial = 0;
    const nextTx = () => "abcd" + (++serial).toString(16).padStart(20, "0");
    const sibling = (out: string, kind: "stage" | "backup", txid: string) => join(dirname(out), "." + basename(out) + ".installagents-" + kind + "-" + txid);
    const trigger = async (label = String(++serial)) => {
      const target = join(root, "trigger-" + label);
      await previewExport(w, target);
      expect(existsSync(target)).toBe(false);
    };

    // building and prepared with the old output intact: roll the stage back, keep the old tree.
    for (const phase of ["building", "prepared"] as const) {
      const out = join(root, "intact-" + phase);
      await confirmExport(w, out);
      const old = dirIdentity(out);
      const txid = nextTx();
      const stage = sibling(out, "stage", txid);
      cpSync(source, stage, { recursive: true });
      writeMarkerFixture(w.home, markerOf(txid, out, phase, { oldIdentity: old }));
      await trigger();
      expect(markerFiles(w.home), phase).toEqual([]);
      expect(existsSync(stage), phase).toBe(false);
      expect(lstatSync(out).ino, phase).toBe(old.ino);
      expect(existsSync(join(out, "catalog.json")), phase).toBe(true);
    }

    // building with a newly created parent chain: stage goes, then empty created parents deepest first.
    const createdRoot = join(root, "created-chain");
    const parentA = join(createdRoot, "a");
    const parentB = join(parentA, "b");
    mkdirSync(parentB, { recursive: true });
    const outC = join(parentB, "site");
    const txC = nextTx();
    const stageC = sibling(outC, "stage", txC);
    cpSync(source, stageC, { recursive: true });
    writeMarkerFixture(w.home, markerOf(txC, outC, "building", { oldIdentity: null, createdParents: [{ path: parentA, created: true }, { path: parentB, created: true }] }));
    await trigger();
    expect(existsSync(parentB)).toBe(false);
    expect(existsSync(parentA)).toBe(false);
    expect(existsSync(createdRoot)).toBe(true);
    expect(markerFiles(w.home)).toEqual([]);

    // Conservative created:false is never removed by recovery.
    const orphan = join(root, "orphan");
    mkdirSync(orphan);
    writeFileSync(join(orphan, "keep.txt"), "keep");
    const outD = join(root, "never-created", "site");
    const txD = nextTx();
    const infoD = treeInfo(source);
    writeMarkerFixture(w.home, markerOf(txD, outD, "building", { oldIdentity: null, createdParents: [{ path: orphan, created: false }], desired: infoD, stageIdentityOverride: infoD }));
    await trigger();
    expect(readFileSync(join(orphan, "keep.txt"), "utf8")).toBe("keep");
    expect(markerFiles(w.home)).toEqual([]);

    // moving-old with the old tree intact: remove the stage, keep the old output.
    const outE = join(root, "moving-intact");
    await confirmExport(w, outE);
    const oldE = dirIdentity(outE);
    const txE = nextTx();
    const stageE = sibling(outE, "stage", txE);
    cpSync(source, stageE, { recursive: true });
    writeMarkerFixture(w.home, markerOf(txE, outE, "moving-old", { oldIdentity: oldE }));
    await trigger();
    expect(existsSync(stageE)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);
    expect(lstatSync(outE).ino).toBe(oldE.ino);
    expect(existsSync(join(outE, "catalog.json"))).toBe(true);

    // moving-old with the old tree already renamed to backup: restore the same inode.
    const outF = join(root, "moving-backup");
    await confirmExport(w, outF);
    const oldF = dirIdentity(outF);
    const txF = nextTx();
    const backupF = sibling(outF, "backup", txF);
    renameSync(outF, backupF);
    const stageF = sibling(outF, "stage", txF);
    cpSync(source, stageF, { recursive: true });
    writeMarkerFixture(w.home, markerOf(txF, outF, "moving-old", { oldIdentity: oldF, stageDir: stageF }));
    await trigger();
    expect(existsSync(outF)).toBe(true);
    expect(lstatSync(outF).ino).toBe(oldF.ino);
    expect(existsSync(backupF)).toBe(false);
    expect(existsSync(stageF)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);

    // placing-new before the stage moved, with old in backup: restore backup.
    const outG = join(root, "placing-restore");
    await confirmExport(w, outG);
    const oldG = dirIdentity(outG);
    const txG = nextTx();
    const backupG = sibling(outG, "backup", txG);
    renameSync(outG, backupG);
    const stageG = sibling(outG, "stage", txG);
    cpSync(source, stageG, { recursive: true });
    writeMarkerFixture(w.home, markerOf(txG, outG, "placing-new", { oldIdentity: oldG, stageDir: stageG }));
    await trigger();
    expect(lstatSync(outG).ino).toBe(oldG.ino);
    expect(existsSync(backupG)).toBe(false);
    expect(existsSync(stageG)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);

    // placing-new with the old tree still in place: roll back to the old tree.
    const outH = join(root, "placing-old-intact");
    await confirmExport(w, outH);
    const oldH = dirIdentity(outH);
    const txH = nextTx();
    const stageH = sibling(outH, "stage", txH);
    cpSync(source, stageH, { recursive: true });
    writeMarkerFixture(w.home, markerOf(txH, outH, "placing-new", { oldIdentity: oldH, stageDir: stageH }));
    await trigger();
    expect(lstatSync(outH).ino).toBe(oldH.ino);
    expect(existsSync(stageH)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);

    // placing-new on a fresh directory: adopt the verified stage, register it, keep the parent public.
    const parentI = join(root, "adopt-parent");
    mkdirSync(parentI, { mode: 0o700 });
    const outI = join(parentI, "site");
    const txI = nextTx();
    const stageI = sibling(outI, "stage", txI);
    cpSync(source, stageI, { recursive: true });
    const infoI = treeInfo(stageI);
    writeMarkerFixture(w.home, markerOf(txI, outI, "placing-new", { oldIdentity: null, stageDir: stageI, createdParents: [{ path: parentI, created: true }] }));
    await trigger();
    expect(lstatSync(outI).ino).toBe(infoI.ino);
    expect(existsSync(stageI)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);
    expect(registryAt(w.home)[realpathSync(outI)]).toEqual({ dev: infoI.dev, ino: infoI.ino, manifestDigest: infoI.manifestDigest, entriesDigest: infoI.entriesDigest });
    expect(lstatSync(parentI).mode & 0o777).toBe(0o777 & ~process.umask());

    // placing-new after placement, before registry/cleanup: verify out, register it, delete a foreign backup without following links.
    const sentinelDir = join(root, "sentinel-dir");
    mkdirSync(sentinelDir);
    writeFileSync(join(sentinelDir, "secret.txt"), "sentinel");
    const foreignBackup = (dir: string) => {
      mkdirSync(dir);
      writeFileSync(join(dir, "old.txt"), "old");
      symlinkSync(sentinelDir, join(dir, "link-dir"));
      symlinkSync(join(sentinelDir, "secret.txt"), join(dir, "link-file"));
      mkdirSync(join(dir, "nested"));
      writeFileSync(join(dir, "nested", "x.txt"), "x");
      expect(spawnSync("mkfifo", [join(dir, "pipe")]).status).toBe(0);
    };
    const outJ = join(root, "placed-site");
    cpSync(source, outJ, { recursive: true });
    const infoJ = treeInfo(outJ);
    const txJ = nextTx();
    const backupJ = sibling(outJ, "backup", txJ);
    foreignBackup(backupJ);
    const oldJ = dirIdentity(backupJ);
    writeMarkerFixture(w.home, markerOf(txJ, outJ, "placing-new", { oldIdentity: oldJ, stageDir: join(root, "absent-stage-" + txJ), stageIdentityOverride: infoJ, desired: infoJ }));
    expect(registryAt(w.home)[realpathSync(outJ)]).toBeUndefined();
    await trigger();
    expect(registryAt(w.home)[realpathSync(outJ)]).toEqual({ dev: infoJ.dev, ino: infoJ.ino, manifestDigest: infoJ.manifestDigest, entriesDigest: infoJ.entriesDigest });
    expect(existsSync(backupJ)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);
    expect(readFileSync(join(sentinelDir, "secret.txt"), "utf8")).toBe("sentinel");
    expect(existsSync(join(outJ, "catalog.json"))).toBe(true);

    // cleaning: registry is ensured before the backup and marker go.
    const outK = join(root, "cleaning-site");
    cpSync(source, outK, { recursive: true });
    const infoK = treeInfo(outK);
    const txK = nextTx();
    const backupK = sibling(outK, "backup", txK);
    foreignBackup(backupK);
    const oldK = dirIdentity(backupK);
    writeMarkerFixture(w.home, markerOf(txK, outK, "cleaning", { oldIdentity: oldK, stageDir: join(root, "absent-stage-" + txK), stageIdentityOverride: infoK, desired: infoK }));
    expect(registryAt(w.home)[realpathSync(outK)]).toBeUndefined();
    await trigger();
    expect(registryAt(w.home)[realpathSync(outK)]).toEqual({ dev: infoK.dev, ino: infoK.ino, manifestDigest: infoK.manifestDigest, entriesDigest: infoK.entriesDigest });
    expect(existsSync(backupK)).toBe(false);
    expect(markerFiles(w.home)).toEqual([]);
    expect(existsSync(join(outK, "catalog.json"))).toBe(true);
    expect(readFileSync(join(sentinelDir, "secret.txt"), "utf8")).toBe("sentinel");

    // A conflicting output keeps both the marker and the foreign tree, and surfaces as a named refusal.
    const outL = join(root, "conflict-site");
    await confirmExport(w, outL);
    const oldL = dirIdentity(outL);
    rmSync(outL, { recursive: true, force: true });
    mkdirSync(outL);
    writeFileSync(join(outL, "foreign.txt"), "foreign");
    const txL = nextTx();
    // Linux reuses the freed inode at once, so the recorded identity carries the foreign directory's inode.
    const reusedIno = lstatSync(outL).ino;
    writeMarkerFixture(w.home, markerOf(txL, outL, "prepared", { oldIdentity: { ...oldL, ino: reusedIno }, stageDir: join(root, "absent-stage-" + txL), desired: treeInfo(source) }));
    await expect(previewExport(w, join(root, "trigger-conflict"))).rejects.toThrow(/no longer matches the marker|keeping recovery evidence/);
    expect(markerFiles(w.home)).toEqual([txL + ".json"]);
    expect(readFileSync(join(outL, "foreign.txt"), "utf8")).toBe("foreign");
    // Recovery compares the renamed backup, so the birth time must survive a rename.
    const birthProbe = join(root, "birth-probe");
    mkdirSync(birthProbe);
    const birthBefore = lstatSync(birthProbe).birthtimeMs;
    renameSync(birthProbe, birthProbe + "-moved");
    expect(lstatSync(birthProbe + "-moved").birthtimeMs).toBe(birthBefore);
  }, 30000);


  it("refuses hub-private outputs and home or project roots before creating anything", async () => {
    const w = await seeded();
    const stateFile = join(w.home, ".installagents", "state.json");
    const lockFile = join(w.home, ".installagents", "lock.json");
    const stateBefore = readFileSync(stateFile);
    const lockBefore = readFileSync(lockFile);
    const targets = [
      join(w.home, ".installagents"),
      join(w.home, ".installagents", "exports"),
      join(w.home, ".installagents", "exports", "nested", "deep"),
      join(w.home, ".installagents", "keys"),
      join(w.home, ".installagents", "keys", "nested"),
      w.home,
      dirname(w.home),
      join(w.projectRoot, ".installagents"),
      join(w.projectRoot, ".installagents", "store"),
      w.projectRoot,
    ];
    for (const target of targets) {
      await expect(previewExport(w, target), target).rejects.toThrow(/hub-private|home or project root|must be a directory|symbolic link/);
    }
    expect(existsSync(join(w.home, ".installagents", "exports"))).toBe(false);
    expect(readFileSync(stateFile)).toEqual(stateBefore);
    expect(readFileSync(lockFile)).toEqual(lockBefore);
    expect(markerFiles(w.home)).toEqual([]);

    const aliasBase = mkdtempSync(join(tmpdir(), "alias-"));
    symlinkSync(join(w.home, ".installagents"), join(aliasBase, "alias"));
    await expect(previewExport(w, join(aliasBase, "alias", "exports", "site"))).rejects.toThrow(/hub-private/);
    expect(existsSync(join(w.home, ".installagents", "exports"))).toBe(false);

    const linkBase = mkdtempSync(join(tmpdir(), "out-link-"));
    const realDir = join(linkBase, "real");
    mkdirSync(realDir);
    symlinkSync(realDir, join(linkBase, "link"));
    await expect(previewExport(w, join(linkBase, "link"))).rejects.toThrow(/symbolic link|must be a directory/);
    expect(readdirSync(realDir)).toEqual([]);

    const freshHome = mkdtempSync(join(tmpdir(), "fresh-private-home-"));
    const freshProj = mkdtempSync(join(tmpdir(), "fresh-private-proj-"));
    for (const target of [join(freshHome, ".installagents"), freshHome, join(freshProj, ".installagents"), freshProj]) {
      await expect(previewExport({ home: freshHome, projectRoot: freshProj }, target), target).rejects.toThrow(/hub-private|home or project root/);
    }
    expect(readdirSync(freshHome)).toEqual([]);
    expect(readdirSync(freshProj)).toEqual([]);
  }, 30000);

  it("rejects a cross-scope case collision on export before writing anything", async () => {
    const w = await seeded();
    const upperRoot = mkdtempSync(join(tmpdir(), "upper-"));
    const upper = join(upperRoot, w.name.toUpperCase());
    mkdirSync(upper);
    writeFileSync(join(upper, "SKILL.md"), "# upper");
    const lines: string[] = [];
    const exit = await runCli(["install", upper, "--target", "codex", "--project", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) });
    expect(exit, lines.join("\n")).toBe(EXIT.clean);
    const userLock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    const projectLock = JSON.parse(readFileSync(join(w.projectRoot, ".installagents", "lock.json"), "utf8")) as { entries: { name: string }[] };
    expect(userLock.entries.map((e) => e.name)).toContain(w.name);
    expect(projectLock.entries.map((e) => e.name)).toContain(w.name.toUpperCase());
    const root = mkdtempSync(join(tmpdir(), "collision-"));
    const out = join(root, "site");
    await expect(previewExport(w, out, "all")).rejects.toThrow(LockError);
    await expect(exportSite(w, out, "all", { approved: true, expectedPlanDigest: "0".repeat(64) })).rejects.toThrow(/unique ignoring case|collide/);
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(markerFiles(w.home)).toEqual([]);
  }, 30000);

  it("holds the user writer lock across an export and refuses concurrent writers while the plan is still current", async () => {
    const w = await seeded();
    const root = mkdtempSync(join(tmpdir(), "locked-"));
    const out = join(root, "site");
    const preview = await previewExport(w, out);
    await withWriterLock(lockPath(w, "user"), async () => {
      await expect(previewExport(w, out, "all", { waitMs: 40 })).rejects.toThrow(LockError);
      await expect(exportSite(w, out, "all", { approved: true, expectedPlanDigest: preview.info.planDigest, waitMs: 40 })).rejects.toThrow(LockError);
    }, { scope: "user", waitMs: 2000 });
    expect(existsSync(out)).toBe(false);
    expect(readdirSync(root)).toEqual([]);
    expect(markerFiles(w.home)).toEqual([]);
    expect(existsSync(markerDir(w.home))).toBe(false);
  }, 30000);

  it("recovers a committed pending install under the lock before snapshotting an export, and refuses untrusted state", async () => {
    const w = await seeded();
    const lockFile = join(w.home, ".installagents", "lock.json");
    const stateFile = join(w.home, ".installagents", "state.json");
    const v1 = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { digest: string }[] };
    writeFileSync(join(w.skill, "SKILL.md"), "# v2");
    const blocker = lockFile + "." + process.pid + ".tmp";
    mkdirSync(blocker);
    const outLines: string[] = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (l) => outLines.push(l), approveOs: async () => ({ approved: true as const }) })).toBe(EXIT.needsHuman);
    const pendingState = JSON.parse(readFileSync(stateFile, "utf8")) as { records: { target: string; digest: string }[]; pending?: { committedAt?: string; lockAfter: { entries: { digest: string }[] } } };
    expect(pendingState.pending?.committedAt).toBeDefined();
    const newDigest = pendingState.pending!.lockAfter.entries[0]!.digest;
    expect(newDigest).not.toBe(v1.entries[0]!.digest);
    expect(readFileSync(join(pendingState.records[0]!.target, "SKILL.md"), "utf8")).toBe("# v2");
    expect((JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { digest: string }[] }).entries[0]!.digest).toBe(v1.entries[0]!.digest);
    rmSync(blocker, { recursive: true, force: true });
    const root = mkdtempSync(join(tmpdir(), "pending-out-"));
    const out = join(root, "site");
    const preview = await previewExport(w, out, "all", { includeJournal: true });
    const settled = JSON.parse(readFileSync(stateFile, "utf8")) as { pending?: unknown };
    expect(settled.pending).toBeUndefined();
    expect((JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { digest: string }[] }).entries[0]!.digest).toBe(newDigest);
    const answer = await exportSite(w, out, "all", { includeJournal: true, approved: true, expectedPlanDigest: preview.info.planDigest });
    expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    const catalog = JSON.parse(readFileSync(join(out, "catalog.json"), "utf8")) as { name: string; digest: string }[];
    expect(catalog.find((e) => e.name === w.name)?.digest).toBe(newDigest);
    const exportedJournal = readFileSync(join(out, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { name: string; digest?: string; verb: string });
    expect(exportedJournal.some((e) => e.name === w.name && e.digest === newDigest)).toBe(true);

    // Tampering the signed state is a named refusal; no output or registry is created and the file is untouched.
    const tampered = JSON.parse(readFileSync(stateFile, "utf8")) as { records: { digest: string }[] };
    tampered.records[0]!.digest = "0".repeat(64);
    writeFileSync(stateFile, JSON.stringify(tampered));
    const tamperedBytes = readFileSync(stateFile);
    const badOut = join(root, "untrusted-site");
    await expect(previewExport(w, badOut)).rejects.toThrow(/untrusted|pending/i);
    await expect(exportSite(w, badOut, "all", { approved: true, expectedPlanDigest: "0".repeat(64) })).rejects.toThrow(/untrusted|pending/i);
    expect(existsSync(badOut)).toBe(false);
    expect(readFileSync(stateFile)).toEqual(tamperedBytes);
  }, 30000);


  it("ignores an unknown axis filter and sends the full security headers on served pages and 403 refusals", async () => {
    const w = await seeded();
    const { url, close } = await serveSite(w, 0);
    try {
      const normal = await fetch(new URL("/catalog.html?kind=bogus&format=bogus&provenance=bogus&signed=bogus", url));
      expect(normal.status).toBe(200);
      const csp = normal.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      const body = await normal.text();
      expect(body).toContain(w.name);
      expect(body).not.toMatch(/No artifacts match|This catalog holds no artifacts yet/);
      expect(body).not.toMatch(/format: bogus|provenance: bogus|signed: bogus/);
      expect(body).not.toContain("format=bogus");
      const plain = await fetch(new URL("/llms.txt", url));
      expect(plain.status).toBe(200);
      expect(plain.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(plain.headers.get("x-content-type-options")).toBe("nosniff");
      expect(plain.headers.get("referrer-policy")).toBe("no-referrer");
      expect(plain.headers.get("cache-control")).toBe("no-store");

      const refused = await withHost(new URL("/catalog.html", url), "evil.example");
      expect(refused.status).toBe(403);
      expect(String(refused.headers["content-type"])).toMatch(/^text\/plain/);
      expect(refused.body).toBe("this console answers loopback only\n");
      const refusedCsp = String(refused.headers["content-security-policy"]);
      expect(refusedCsp).toContain("default-src 'none'");
      expect(refusedCsp).toContain("frame-ancestors 'none'");
      expect(refused.headers["x-content-type-options"]).toBe("nosniff");
      expect(refused.headers["referrer-policy"]).toBe("no-referrer");
      expect(refused.headers["cache-control"]).toBe("no-store");
    } finally {
      await close();
    }
  }, 30000);

  it("shows the newest 100 journal and History rows with the true total, served and on opt-in export only", async () => {
    const w = await seeded();
    for (let i = 0; i < 104; i++) {
      await appendEventLocked(w, "user", { verb: "install", name: w.name, targets: ["codex"], at: new Date(Date.UTC(2099, 0, 1, 0, 0, i)).toISOString() });
    }
    const bodyRows = (html: string): number[] => (html.match(/<tbody>[\s\S]*?<\/tbody>/g) ?? []).map((t) => (t.match(/<tr[ >]/g) ?? []).length);
    const { url, close } = await serveSite(w, 0);
    try {
      const journal = await (await fetch(new URL("/journal.html", url))).text();
      expect(journal).toContain("Showing the newest 100 of 105 events, since ");
      expect(bodyRows(journal)).toEqual([100]);
      const artifact = await (await fetch(new URL("/a/" + encodeURIComponent(w.name) + ".html", url))).text();
      expect(artifact).toContain("Showing the newest 100 of 105 events.");
      expect(bodyRows(artifact)).toContain(100);
      expect(Math.max(...bodyRows(artifact))).toBe(100);
    } finally {
      await close();
    }
    const root = mkdtempSync(join(tmpdir(), "top100-"));
    const out = join(root, "opt-in");
    await confirmExport(w, out, "all", { includeJournal: true });
    const lines = readFileSync(join(out, "journal.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { at: string; name: string });
    expect(lines).toHaveLength(100);
    const ats = lines.map((e) => Date.parse(e.at));
    expect([...ats].sort((a, b) => b - a)).toEqual(ats);
    expect(ats[0]).toBe(Date.parse(new Date(Date.UTC(2099, 0, 1, 0, 0, 103)).toISOString()));
    expect(lines.every((e) => e.name === w.name)).toBe(true);
    const exportedJournal = readFileSync(join(out, "journal.html"), "utf8");
    expect(exportedJournal).toContain("Showing the newest 100 of 105 events, since ");
    expect(bodyRows(exportedJournal)).toEqual([100]);
    const exportedArtifact = readFileSync(join(out, "a", encodeURIComponent(w.name) + ".html"), "utf8");
    expect(exportedArtifact).toContain("Showing the newest 100 of 105 events.");
    expect(bodyRows(exportedArtifact)).toContain(100);
    expect(Math.max(...bodyRows(exportedArtifact))).toBe(100);

    const plain = join(root, "default");
    await confirmExport(w, plain);
    expect(existsSync(join(plain, "journal.html"))).toBe(false);
    expect(existsSync(join(plain, "journal.jsonl"))).toBe(false);
    const defaultArtifact = readFileSync(join(plain, "a", encodeURIComponent(w.name) + ".html"), "utf8");
    expect(defaultArtifact).not.toContain("Showing the newest");
    expect(defaultArtifact).not.toContain("Nothing has been recorded for this artifact yet.");
    expect(readFileSync(join(plain, "index.html"), "utf8")).not.toContain('href="./journal.html"');
    expect(readFileSync(join(plain, "sitemap.xml"), "utf8")).not.toContain("journal.html");
  }, 30000);

  it("keeps home, project, absolute and credential secrets out of every exported file while relative labels remain", async () => {
    const w = await seeded();
    // A normal project install gives a positive control: relative labels must survive.
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: () => {}, approveOs: async () => ({ approved: true as const }) })).toBe(EXIT.clean);
    const badLines = ["/Users/aliceSecret/private", "/home/secretDir/trailing/", "C:\\Users\\bobSecret\\secret.txt", "\\\\server\\shareSecret\\secret", "/"];
    for (const [i, bad] of badLines.entries()) {
      const dir = mkdtempSync(join(tmpdir(), "malformed-" + i + "-"));
      writeFileSync(join(dir, "SKILL.md"), "---\n" + bad + "\n---\n# malformed metadata\n");
      const outLines: string[] = [];
      const exit = await runCli(["install", dir, "--target", "codex", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (l) => outLines.push(l), approveOs: async () => ({ approved: true as const }) });
      expect(exit, bad + "\n" + outLines.join("\n")).toBe(EXIT.clean);
    }
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; ref: string; license?: string }[] };
    const entry = lock.entries.find((e) => e.name === w.name)!;
    entry.ref = "/Users/aliceSecret/ref-secret";
    entry.license = "C:\\Users\\bobSecret\\license.txt";
    writeFileSync(lockFile, JSON.stringify(lock, null, 2));
    await appendEventLocked(w, "user", { verb: "install", name: w.name, ref: "https://user:pass@example.com/private/path?token=secretValue#frag", targets: ["codex"], at: "2099-02-01T00:00:00.000Z" });

    const root = mkdtempSync(join(tmpdir(), "privacy-"));
    const out = join(root, "site");
    await confirmExport(w, out, "all", { includeJournal: true });
    const files = filesUnder(out);
    expect(files.some((f) => f.endsWith("journal.jsonl"))).toBe(true);
    let all = "";
    for (const file of files) all += readFileSync(file, "utf8") + "\n";
    const forbidden = [w.home, w.projectRoot, w.skill, "aliceSecret", "bobSecret", "shareSecret", "secretDir", "/Users/", "/home/", "C:\\Users", "\\\\server\\", "user:pass", "token=secretValue", "example.com/private", "#frag"];
    for (const secret of forbidden) expect(all.includes(secret), secret + " leaked into the export").toBe(false);
    expect(all).toContain(w.name);
    expect(all).toContain("codex");
    expect(all).toContain("./.agents/skills/" + w.name);
    expect(all).toContain("https://example.com");
    expect(all).toContain("(external path)");
  }, 30000);

  it("relativizes project-root paths in the exported installed matrix, and keeps them served", async () => {
    const deps = await seeded();
    expect(await runCli(["install", deps.skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: () => {}, approveOs: async () => ({ approved: true as const }) })).toBe(EXIT.clean);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport(deps, out);
    const exported = readFileSync(join(out, "installed.html"), "utf8");
    expect(exported).toContain(`./.agents/skills/${deps.name}`);
    expect(exported).not.toContain(deps.projectRoot);
    const { url, close } = await serveSite(deps, 0);
    try {
      const served = await (await fetch(new URL("/installed.html", url))).text();
      expect(served).toContain(join(deps.projectRoot, ".agents", "skills", deps.name));
    } finally {
      await close();
    }
  }, 30000);
});


describe("route-scoped console reads (C3)", () => {
  it("answers 404, static text, catalog JSON and the unfiltered catalog without hashing artifact trees", async () => {
    const w = await seeded();
    const { url, close } = await serveSite(w, 0);
    try {
      // First render loads the static stylesheet into the renderer's cache; it is not state.
      await (await fetch(new URL("/404.html", url))).text();
      for (const path of ["/404.html", "/not-a-route", "/a/missing-skill.json", "/a/missing-skill.html"]) {
        resetIo();
        const res = await fetch(new URL(path, url));
        expect(res.status).toBe(path.startsWith("/a/") ? 404 : path === "/404.html" ? 200 : 404);
        await res.text();
        const seen = seenIo();
        expect(seen.shaCalls, path).toBe(0);
        expect(seen.readSyncs, path).toBe(0);
        expect(seen.reads.some((p) => p.includes("/.agents/skills/")), path).toBe(false);
        if (path === "/404.html" || path === "/not-a-route") expect(seen.reads, path).toEqual([]);
        else expect(seen.reads.every((p) => p.endsWith("/.installagents/lock.json")), path).toBe(true);
      }
      for (const path of ["/llms.txt", "/catalog.json", "/catalog.html"]) {
        resetIo();
        const res = await fetch(new URL(path, url));
        expect(res.status).toBe(200);
        const body = await res.text();
        const seen = seenIo();
        expect(body).toContain(w.name);
        expect(seen.shaCalls, path).toBe(0);
        expect(seen.readSyncs, path).toBe(0);
        expect(seen.reads.some((p) => p.includes("/.agents/skills/")), path).toBe(false);
        expect(seen.reads.every((p) => p.endsWith("/.installagents/lock.json") || p.includes("/.installagents/store/meta/")), path).toBe(true);
        expect(new Set(seen.reads).size, path).toBe(seen.reads.length);
        expect(seen.reads.filter((p) => p.includes("/store/meta/")).length, path).toBeLessThanOrEqual(2);
      }
    } finally {
      await close();
    }
  }, 30000);

  it("memoizes metadata per digest and per request, and dedupes physical roots for catalog and journal", async () => {
    const w = await seeded();
    const twin = mkdtempSync(join(tmpdir(), "twin-"));
    writeFileSync(join(twin, "SKILL.md"), "# demo");
    const twinName = basename(twin);
    const lines: string[] = [];
    expect(await runCli(["install", twin, "--target", "codex", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    const lock = JSON.parse(readFileSync(join(w.home, ".installagents", "lock.json"), "utf8")) as { entries: { name: string; digest: string }[] };
    const digest = lock.entries.find((e) => e.name === w.name)!.digest;
    expect(lock.entries.find((e) => e.name === twinName)!.digest).toBe(digest);
    const metaPath = join(w.home, ".installagents", "store", "meta", `${digest}.json`);
    writeFileSync(metaPath, JSON.stringify({ format: "parsed", evidence: "fixture metadata" }));
    const { url, close } = await serveSite(w, 0);
    try {
      resetIo();
      const res = await fetch(new URL("/catalog.html", url));
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain(w.name);
      expect(body).toContain(twinName);
      const seen = seenIo();
      const metaReads = seen.reads.filter((p) => p.includes("/store/meta/"));
      expect(metaReads).toEqual([realpathSync(metaPath)]);
      expect(seen.shaCalls).toBe(0);
      // A second request reads the metadata again: the memo never outlives one page.
      writeFileSync(metaPath, JSON.stringify({ format: "failed", evidence: "changed metadata" }));
      resetIo();
      await (await fetch(new URL("/catalog.html", url))).text();
      expect(seenIo().reads.filter((p) => p.includes("/store/meta/"))).toEqual([realpathSync(metaPath)]);
    } finally {
      await close();
    }

    await appendEventLocked(w, "user", { verb: "install", name: w.name, targets: ["codex"], at: "2099-01-01T00:00:00.000Z" });
    const linkedRoot = mkdtempSync(join(tmpdir(), "alias-"));
    const linked = join(linkedRoot, "project");
    symlinkSync(w.home, linked);
    const journal = journalFiles(w, "user").filter(existsSync);
    expect(journal.length).toBeGreaterThan(0);
    const canonicalJournal = new Set(journal.map((p) => realpathSync(p)));
    const journalOpens = (opens: string[]): number => opens.filter((p) => {
      try { return canonicalJournal.has(realpathSync(p)); } catch { return false; }
    }).length;
    const single = await serveSite(w, 0, "user");
    let singleOpens: number;
    try {
      resetIo();
      const res = await fetch(new URL("/journal.html", single.url));
      expect(res.status).toBe(200);
      await res.text();
      singleOpens = journalOpens(seenIo().opens);
      expect(singleOpens).toBeGreaterThan(0);
    } finally {
      await single.close();
    }
    const aliased = await serveSite({ home: w.home, projectRoot: linked }, 0);
    try {
      resetIo();
      const res = await fetch(new URL("/catalog.html", aliased.url));
      expect(res.status).toBe(200);
      await res.text();
      const seen = seenIo();
      expect(seen.reads.filter((p) => p.endsWith("/.installagents/lock.json"))).toHaveLength(1);
      expect(seen.reads.filter((p) => p.includes("/store/meta/"))).toHaveLength(1);
      expect(seen.shaCalls).toBe(0);

      resetIo();
      const journalRes = await fetch(new URL("/journal.html", aliased.url));
      expect(journalRes.status).toBe(200);
      const page = await journalRes.text();
      expect(page).toContain(w.name);
      expect(journalOpens(seenIo().opens)).toBe(singleOpens);
    } finally {
      await aliased.close();
    }
  }, 30000);

  it("serves the doctor page in user scope when the project lock is unparsable", async () => {
    const w = await seeded();
    const projectState = join(w.projectRoot, ".installagents");
    mkdirSync(projectState, { recursive: true });
    writeFileSync(join(projectState, "lock.json"), "{ not json");
    const { url, close } = await serveSite(w, 0, "user");
    try {
      const res = await fetch(new URL("/doctor.html", url));
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Doctor");
      expect(html).not.toContain("cannot read the lock");
    } finally {
      await close();
    }
  }, 30000);

  it("reads only the requested scope and only the artifact rows for an artifact page", async () => {
    const w = await seeded();
    const lines: string[] = [];
    expect(await runCli(["install", w.skill, "--target", "codex", "--project", "--confirm"], { home: w.home, projectRoot: w.projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    const projectState = join(w.projectRoot, ".installagents");
    const { url, close } = await serveSite(w, 0, "user");
    try {
      for (const path of ["/installed.html", "/catalog.html", "/a/" + encodeURIComponent(w.name) + ".html"]) {
        resetIo();
        const res = await fetch(new URL(path, url));
        expect(res.status, path).toBe(200);
        const body = await res.text();
        expect(body, path).toContain(w.name);
        const seen = seenIo();
        expect([...seen.reads, ...seen.opens].some((p) => p.startsWith(projectState)), path).toBe(false);
      }
    } finally {
      await close();
    }
  }, 30000);
});

describe("Stage4 HIGH review regressions", () => {
  it("never exports a non-path secret from malformed SKILL.md frontmatter", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const skill = mkdtempSync(join(tmpdir(), "broken-"));
    const secret = "notAPathSecretToken9f3a";
    writeFileSync(join(skill, "SKILL.md"), "---\nname demo\nsecret: " + secret + "\n---\n");
    const lines: string[] = [];
    expect(await runCli(["install", skill, "--target", "codex", "--confirm"], { home, projectRoot, out: (l) => lines.push(l), approveOs: async () => ({ approved: true as const }) }), lines.join("\n")).toBe(EXIT.clean);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    await confirmExport({ home, projectRoot }, out);
    let all = "";
    for (const file of filesUnder(out)) all += readFileSync(file, "utf8") + "\n";
    expect(all).toContain("unreadable");
    expect(all).toContain("did not parse at line");
    expect(all).not.toContain(secret);
  }, 30000);

  it("redacts colon- and comma-delimited absolute paths in exported licence, reference and journal fields", async () => {
    const w = await seeded();
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: { name: string; ref: string; license?: string }[] };
    const entry = lock.entries.find((e) => e.name === w.name)!;
    entry.ref = "file:/Users/bob/private/refSecret";
    entry.license = "owner:/Users/bob/private/licSecret, C:\\Users\\bob\\winSecret";
    writeFileSync(lockFile, JSON.stringify(lock, null, 2));
    await appendEventLocked(w, "user", { verb: "install", name: w.name, ref: "x:C:\\Users\\bob\\winSecret", targets: ["codex"], at: "2099-03-01T00:00:00.000Z" });
    const out = mkdtempSync(join(tmpdir(), "delims-"));
    await confirmExport(w, out, "all", { includeJournal: true });
    let all = "";
    for (const file of filesUnder(out)) all += readFileSync(file, "utf8") + "\n";
    for (const secret of ["bob", "refSecret", "licSecret", "winSecret", "/Users/", "C:\\\\Users"]) expect(all.includes(secret), secret + " leaked").toBe(false);
    expect(all).toContain("owner:(external path)");
    expect(all).toContain("file:(external path)");
    expect(all).toContain("(external path)");
    expect(all).toContain(w.name);
  }, 30000);

  it("keeps embedded-space, punctuation and UNC paths out of exported HTML, JSON and llms.txt", async () => {
    const w = await seeded();
    const probes = [
      "//server/share/secret",
      "/home/bob/My Project/secret",
      "/home/bob/a,b/secret",
      "/home/bob/a;b/secret",
      "C:\\Users\\bob\\My Project\\secret",
      "\\\\server\\share\\a,b\\secret",
    ];
    const names = probes.map((_, i) => `probe-${i}-${w.name}`);
    const lockFile = join(w.home, ".installagents", "lock.json");
    const lock = JSON.parse(readFileSync(lockFile, "utf8")) as { entries: Record<string, unknown>[] };
    const base = lock.entries[0]!;
    lock.entries = [
      { ...base, ref: ".agents/skills/relative-demo", license: "MIT" },
      ...probes.map((raw, i) => ({ ...base, name: names[i], ref: `label: ${raw} secretTail${i}`, license: `owner: ${raw} secretTail${i}` })),
    ];
    writeFileSync(lockFile, JSON.stringify(lock, null, 2));
    for (const [i, raw] of probes.entries()) {
      await appendEventLocked(w, "user", { verb: "update", name: names[i]!, ref: `label: ${raw} secretTail${i}`, targets: ["codex"], at: `2099-04-0${i + 1}T00:00:00.000Z` });
    }
    const out = join(mkdtempSync(join(tmpdir(), "embedded-paths-")), "site");
    await confirmExport(w, out, "all", { includeJournal: true });
    const artifactHtmls = names.map((name) => readFileSync(join(out, "a", `${name}.html`), "utf8"));
    const catalog = readFileSync(join(out, "catalog.html"), "utf8");
    const llms = readFileSync(join(out, "llms.txt"), "utf8");
    const journalHtml = readFileSync(join(out, "journal.html"), "utf8");
    const journalLines = readFileSync(join(out, "journal.jsonl"), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line) as { name: string; ref?: string });
    for (const i of probes.keys()) {
      const event = journalLines.find((line) => line.name === names[i]);
      expect(event?.ref, `journal json probe ${i}`).toBe("label: (external path)");
      expect(artifactHtmls[i], `artifact html probe ${i}`).toContain("owner: (external path)");
      for (const [channel, text] of [["artifact html", artifactHtmls[i]!], ["catalog html", catalog], ["llms.txt", llms], ["journal html", journalHtml], ["journal json", JSON.stringify(event)]] as const) {
        expect(text, `${channel} probe ${i}`).not.toContain(`secretTail${i}`);
        for (const tail of ["Project/secret", "share/secret", "a,b/secret", "a;b/secret", "Project\\secret"]) expect(text, `${channel} probe ${i}`).not.toContain(tail);
      }
    }
    expect(llms).toContain(`- [${names[0]}](./a/${names[0]}.html) (skill)`);
    expect(llms).toContain("- [" + w.name + "](./a/" + w.name + ".html) (skill)");
    expect(readFileSync(join(out, "a", `${w.name}.html`), "utf8")).toContain(".agents/skills/relative-demo");
    expect(readFileSync(join(out, "a", `${w.name}.html`), "utf8")).toContain("MIT");
  }, 120000);

  it("recovers after SIGKILL during backup restoration and stage removal, including absent stage", async () => {
    const w = await seeded();
    const root = realpathSync(mkdtempSync(join(tmpdir(), "sigkill-")));
    const source = join(root, "valid-source");
    await confirmExport(w, source);
    const siteUrl = pathToFileURL(join(dirname(new URL(import.meta.url).pathname), "..", "src", "site.ts")).href;
    const script = [
      'import fs from "node:fs";',
      'import { syncBuiltinESMExports, registerHooks } from "node:module";',
      'import { existsSync } from "node:fs";',
      'import { fileURLToPath } from "node:url";',
      'registerHooks({ resolve(spec, ctx, next) { if (spec.endsWith(".js") && (spec.startsWith(".") || (ctx.parentURL && ctx.parentURL.includes("/packages/")))) { const u = new URL(spec, ctx.parentURL); if (!existsSync(fileURLToPath(u))) { const t = new URL(spec.replace(/\\.js$/, ".ts"), ctx.parentURL); if (existsSync(fileURLToPath(t))) return next(t.href, ctx); } } return next(spec, ctx); } });',
      'const mode = process.env.IA_KILL_MODE; const at = process.env.IA_KILL_AT;',
      'if (mode === "rename") { const orig = fs.renameSync; fs.renameSync = function (a, b) { const r = orig.apply(this, arguments); if (String(a) === at) process.kill(process.pid, "SIGKILL"); return r; }; }',
      'if (mode === "rmdir") { const orig = fs.rmdirSync; fs.rmdirSync = function (a, b) { const r = orig.apply(this, arguments); if (String(a) === at) process.kill(process.pid, "SIGKILL"); return r; }; }',
      'syncBuiltinESMExports();',
      'const site = await import(process.env.IA_SITE_URL);',
      'await site.previewExport({ home: process.env.IA_HOME, projectRoot: process.env.IA_PROJECT }, process.env.IA_TRIGGER);',
    ].join("\n");
    for (const mode of ["rename", "rmdir"] as const) {
      const out = join(root, "site-" + mode);
      await confirmExport(w, out);
      const old = dirIdentity(out);
      const txid = "beef" + (mode === "rename" ? "1" : "2").repeat(20);
      const backup = join(dirname(out), "." + basename(out) + ".installagents-backup-" + txid);
      const stage = join(dirname(out), "." + basename(out) + ".installagents-stage-" + txid);
      renameSync(out, backup);
      cpSync(source, stage, { recursive: true });
      writeMarkerFixture(w.home, markerOf(txid, out, "placing-new", { oldIdentity: old, stageDir: stage }));
      const trigger = join(root, "trigger-" + mode);
      const killed = spawnSync(process.execPath, ["--experimental-transform-types", "--input-type=module", "--eval", script], {
        cwd: root,
        env: { ...process.env, IA_KILL_MODE: mode, IA_KILL_AT: mode === "rename" ? backup : stage, IA_SITE_URL: siteUrl, IA_HOME: w.home, IA_PROJECT: w.projectRoot, IA_TRIGGER: trigger },
        encoding: "utf8",
      });
      expect(killed.signal, String(killed.stderr)).toBe("SIGKILL");
      expect(existsSync(trigger)).toBe(false);
      expect(markerFiles(w.home)).toHaveLength(1);
      expect(lstatSync(out).ino).toBe(old.ino);
      expect(existsSync(backup)).toBe(false);
      if (mode === "rename") expect(existsSync(stage)).toBe(true);
      else expect(existsSync(stage)).toBe(false);
      const unlockLines: string[] = [];
      expect(await runCli(["unlock"], { home: w.home, projectRoot: w.projectRoot, out: (l) => unlockLines.push(l) }), unlockLines.join("\n")).toBe(EXIT.clean);
      const next = join(root, "after-" + mode);
      await previewExport(w, next);
      expect(existsSync(next)).toBe(false);
      expect(markerFiles(w.home)).toEqual([]);
      expect(lstatSync(out).ino).toBe(old.ino);
      expect(existsSync(stage)).toBe(false);
      expect(existsSync(backup)).toBe(false);
      const restored = await previewExport(w, out);
      expect(restored.info.ownership.kind).toBe("owned");
      await confirmExport(w, join(root, "fresh-" + mode));
    }
  }, 60000);

  it("authenticates signed project state for served pages and exports, and distrusts unsigned or forged state", async () => {
    const home = mkdtempSync(join(tmpdir(), "home-"));
    const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
    const surface = { home, projectRoot };
    const makeSkill = (name: string) => {
      const dir = mkdtempSync(join(tmpdir(), name + "-"));
      writeFileSync(join(dir, "SKILL.md"), "# " + name);
      return dir;
    };
    for (const name of ["alpha", "beta"]) {
      const answer = await installArtifact(adapters, surface, "project", { dir: makeSkill(name), name, targets: ["codex"], approved: true, force: false });
      expect(answer.code, answer.lines.join("\n")).toBe(EXIT.clean);
    }
    const serverDir = join(home, "srvsrc");
    mkdirSync(serverDir, { recursive: true });
    writeFileSync(join(serverDir, "manifest.json"), JSON.stringify({ kind: "mcp_server", name: "omega", digest: "a".repeat(64), source: { kind: "local", ref: serverDir }, server: { command: "node", args: ["-e", "1"] } }));
    const registered = await installServer(adapters, surface, "project", { name: "omega", dir: serverDir, server: { command: "node", args: ["-e", "1"] }, targets: ["codex"], approved: true });
    expect(registered.code, registered.lines.join("\n")).toBe(EXIT.clean);
    const codex = adapters.find((a) => a.id === "codex")!.config!("project", surface)!;
    rmSync(join(projectRoot, ".agents", "skills", "alpha"), { recursive: true, force: true });
    rmSync(codex.file, { force: true });
    const stateFile = join(projectRoot, ".installagents", "state.json");
    const signed = readFileSync(stateFile, "utf8");

    const outValid = mkdtempSync(join(tmpdir(), "valid-"));
    await confirmExport(surface, outValid);
    const exportedValid = readFileSync(join(outValid, "installed.html"), "utf8");
    expect(exportedValid).toContain(">hub<");
    expect(exportedValid).toContain("alpha");
    expect(exportedValid).toContain("omega");
    expect(exportedValid).toContain("missing");
    const { url, close } = await serveSite(surface, 0);
    try {
      const installed = await (await fetch(new URL("/installed.html", url))).text();
      expect(installed).toContain(">hub<");
      expect(installed).toContain("alpha");
      expect(installed).toContain("omega");
      expect(installed).toContain("missing");
      const artifact = await (await fetch(new URL("/a/alpha.html", url))).text();
      expect(artifact).toContain("Local state");
      expect(artifact).toContain("missing");

      // Remove the signature: raw state still has claims, but no project row may be trusted.
      const raw = JSON.parse(signed) as Record<string, unknown>;
      delete raw.auth;
      writeFileSync(stateFile, JSON.stringify(raw));
      const forgedInstalled = await (await fetch(new URL("/installed.html", url))).text();
      expect(forgedInstalled).toContain("beta");
      expect(forgedInstalled).toContain("foreign (not ours)");
      expect(forgedInstalled).not.toContain("alpha");
      expect(forgedInstalled).not.toContain("omega");
      const forgedArtifact = await (await fetch(new URL("/a/alpha.html", url))).text();
      expect(forgedArtifact).not.toContain("Local state");
      const forgedOut = mkdtempSync(join(tmpdir(), "forged-"));
      await confirmExport(surface, forgedOut);
      const exportedForged = readFileSync(join(forgedOut, "installed.html"), "utf8");
      expect(exportedForged).toContain("beta");
      expect(exportedForged).toContain("foreign (not ours)");
      expect(exportedForged).not.toContain("alpha");
      expect(exportedForged).not.toContain("omega");
      // A wrong MAC is rejected the same way as an absent signature.
      const badMac = JSON.parse(signed) as { auth?: { mac?: string } };
      if (badMac.auth) badMac.auth.mac = "0".repeat((badMac.auth.mac ?? "").length || 64);
      writeFileSync(stateFile, JSON.stringify(badMac));
      const badInstalled = await (await fetch(new URL("/installed.html", url))).text();
      expect(badInstalled).toContain("foreign (not ours)");
      expect(badInstalled).not.toContain("alpha");
      writeFileSync(stateFile, signed);
      const restored = await (await fetch(new URL("/installed.html", url))).text();
      expect(restored).toContain(">hub<");
      expect(restored).toContain("missing");
    } finally {
      writeFileSync(stateFile, signed);
      await close();
    }
  }, 60000);
});
