import { describe, expect, it } from "vitest";
import { createServer, request as httpRequest } from "node:http";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { appendEvent } from "../../core/src/journal.js";
import { runCli, EXIT } from "../src/index.js";
import { exportSite, serveSite } from "../src/site.js";

async function seeded() {
  const home = mkdtempSync(join(tmpdir(), "home-"));
  const projectRoot = mkdtempSync(join(tmpdir(), "proj-"));
  const skill = mkdtempSync(join(tmpdir(), "demo-"));
  writeFileSync(join(skill, "SKILL.md"), "# demo");
  const lines: string[] = [];
  await runCli(["install", skill, "--target", "codex", "--confirm"], { home, projectRoot, out: (l) => lines.push(l) });
  return { home, projectRoot, skill, name: skill.split("/").filter(Boolean).pop()! };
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
function withHost(target: URL, host: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { hostname: target.hostname, port: target.port, path: `${target.pathname}${target.search}`, method: "GET", headers: { host } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk: string) => (body += chunk));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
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
  });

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
  });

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
  });

  it("renders the failure document when the state cannot be read", async () => {
    const w = await seeded();
    writeFileSync(join(w.home, ".installagents", "state.json"), "{ not json");
    const { url, close } = await serveSite(w, 0);
    const res = await fetch(new URL("/", url));
    expect(res.status).toBe(500);
    expect(await res.text()).toContain("The hub could not read its state");
    await close();
  });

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
  });

  it("exports a static site with llms.txt and per-artifact pages", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const { files } = exportSite(deps, out);
    expect(files).toContain("installed.html");
    expect(files).toContain("llms.txt");
    expect(readFileSync(join(out, "llms.txt"), "utf8")).toContain("(skill)");
    expect(readFileSync(join(out, "installed.html"), "utf8")).not.toContain("<script");
    expect(files.some((f) => f.startsWith("a/") && f.endsWith(".json"))).toBe(true);
  });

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
    await runCli(["install", skill, "--target", "codex", "--confirm"], { home, projectRoot, out: (l) => lines.push(l) });
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite({ home, projectRoot }, out);
    const html = readFileSync(join(out, "a", `${name}.html`), "utf8");
    expect(html).toContain("unreadable");
    expect(html).toContain("did not parse");
  });

  // Finding 14: a second export into the same directory removes what the previous manifest named,
  // and nothing else. Seen red before the manifest existed: `first.files` had no manifest entry.
  it("removes only what its own manifest listed", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const first = exportSite(deps, out);
    expect(first.files).toContain(".export-manifest.json");
    writeFileSync(join(out, "keep-me.txt"), "user file\n");
    const second = exportSite(deps, out);
    expect(second.files).not.toContain("a/nobody.html");
    expect(readFileSync(join(out, "keep-me.txt"), "utf8")).toBe("user file\n");
  });

  // The prune is only interesting where it acts: a page the lock no longer names goes, and a path
  // outside the export root that a hand-edited manifest names does not.
  it("prunes a stale page and never leaves the export root", async () => {
    const deps = await seeded();
    const parent = mkdtempSync(join(tmpdir(), "dist-parent-"));
    const out = join(parent, "out");
    exportSite(deps, out);
    const stale = join(out, "a", `${deps.name}.html`);
    expect(existsSync(stale)).toBe(true);

    writeFileSync(join(deps.home, ".installagents", "lock.json"), JSON.stringify({ version: 1, entries: [] }));
    exportSite(deps, out);
    expect(existsSync(stale)).toBe(false);

    const outside = join(parent, "outside.txt");
    writeFileSync(outside, "keep\n");
    writeFileSync(join(out, ".export-manifest.json"), JSON.stringify({ version: 1, files: ["../outside.txt"] }));
    exportSite(deps, out);
    expect(readFileSync(outside, "utf8")).toBe("keep\n");
  });

  it("exports through the CLI verb", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist2-"));
    const lines: string[] = [];
    const exit = await runCli(["export", "--out", out], { ...deps, out: (l) => lines.push(l) });
    expect(exit).toBe(EXIT.clean);
    expect(lines.join("")).toContain("exported");
  });
  it("serves the same pages on loopback", async () => {
    const deps = await seeded();
    const { url, close } = await serveSite(deps, 0);
    const html = await (await fetch(url)).text();
    expect(html).toContain("installagents");
    await close();
    expect(EXIT.clean).toBe(0);
  });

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
  });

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
  });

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
  });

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
  });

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
  });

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
  });

  it("refuses an export whose lock names a path, and writes nothing outside --out", async () => {
    const deps = await seeded();
    const parent = mkdtempSync(join(tmpdir(), "dist-parent-"));
    const out = join(parent, "out");
    writeFileSync(join(deps.home, ".installagents", "lock.json"), JSON.stringify({
      version: 1,
      entries: [{ name: "../../escaped", kind: "skill", source: "local", ref: "/tmp/x", digest: "c".repeat(64), licenseSource: "unknown", targets: ["codex"], renderVersion: 1 }],
    }));
    const lines: string[] = [];
    const code = await runCli(["export", "--out", out], { ...deps, out: (l) => lines.push(l) });
    expect(code).toBe(EXIT.needsHuman);
    expect(readdirSync(parent).some((f) => f.startsWith("escaped."))).toBe(false);
  });

  // Finding 17: the export is not only pages. These files are what a crawler and an agent read
  // instead of scraping the HTML, and the console answers the two that are also routes.
  it("exports a sitemap, a robots file, a 404 and a JSON index", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const { files } = exportSite(deps, out);
    expect(files).toEqual(expect.arrayContaining(["sitemap.xml", "robots.txt", "404.html", "catalog.json"]));
    expect(readFileSync(join(out, "robots.txt"), "utf8")).toContain("Sitemap:");
  });

  it("lists the exported pages in the sitemap, and the 404 is not one of them", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
    const xml = readFileSync(join(out, "sitemap.xml"), "utf8");
    for (const page of ["index.html", "installed.html", "catalog.html"]) expect(xml).toContain(`<loc>./${page}</loc>`);
    expect(xml).toContain(`<loc>./a/${deps.name}.html</loc>`);
    expect(xml).not.toContain("404.html");
  });

  it("writes the catalog as the array hub_search returns", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
    const parsed = JSON.parse(readFileSync(join(out, "catalog.json"), "utf8")) as Array<Record<string, unknown>>;
    expect(parsed.map((entry) => entry["name"])).toEqual([deps.name]);
    expect(Object.keys(parsed[0] ?? {}).sort()).toEqual(["digest", "installedFor", "kind", "name"]);
  });

  it("exports a 404 document whose links are relative, like every exported page", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
    const html = readFileSync(join(out, "404.html"), "utf8");
    expect(html).toContain("No such page");
    const links = resolvedLinks(html, "https://host/404.html");
    expect(links.length).toBeGreaterThan(0);
    expect(links.every((link) => !link.raw.startsWith("/"))).toBe(true);
  });

  it("serves the 404 document and the catalog index at the addresses the export uses", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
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
  });
  // The journal joins the export as the trail's own lines and as a page over the same read: the
  // lines are copied, never re-serialised, so a published line is the state root's byte for byte
  // (contract §5.1, §6.13).
  it("exports the journal as raw lines and as a page over the same read", async () => {
    const deps = await seeded();
    // `seeded` already installed once, so the trail holds that line. The refusal gets an explicit
    // instant: with the real clock the two can land in the same millisecond, and then "newest" has no
    // answer — the assertion below would pass or fail on how fast the machine is.
    appendEvent(deps, "user", { verb: "refusal", name: "demo", targets: [], at: "2099-01-01T00:00:00.000Z" });
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    const { files } = exportSite(deps, out);

    expect(files).toContain("journal.jsonl");
    expect(files).toContain("journal.html");
    // The raw file is the state root's own bytes, oldest first, and nothing else.
    const root = join(deps.home, ".installagents", "journal.jsonl");
    expect(readFileSync(join(out, "journal.jsonl"), "utf8")).toBe(readFileSync(root, "utf8"));
    expect(readFileSync(join(out, "journal.jsonl"), "utf8").trimEnd().split("\n")).toHaveLength(2);

    const html = readFileSync(join(out, "journal.html"), "utf8");
    const rows = [...(/<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "").matchAll(/<tr>/g)].length;
    expect(rows).toBe(2);
    expect(html).toContain("The last 2 events, since ");
    // Newest first: the refusal is the newest line and the first row.
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(html)?.[1] ?? "";
    expect(body.indexOf("refusal")).toBeLessThan(body.indexOf("install"));

    const manifest = JSON.parse(readFileSync(join(out, ".export-manifest.json"), "utf8")) as { files: string[] };
    expect(manifest.files).toEqual(expect.arrayContaining(["journal.jsonl", "journal.html"]));
  });

  // Both roots hold lines and the export merges them, so append order stops being time order. The
  // page answers "what happened last" over the merged read, and the caption names the event that is
  // actually the oldest — not the first one the loop happened to push.
  it("orders the page by time across both roots, and captions the real oldest event", async () => {
    const deps = await seeded();
    appendEvent(deps, "user", { verb: "install", name: "older", at: "2026-12-01T09:00:00.000Z" });
    appendEvent(deps, "project", { verb: "install", name: "newer", at: "2026-12-03T09:00:00.000Z" });
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
    const body = /<tbody>([\s\S]*?)<\/tbody>/.exec(readFileSync(join(out, "journal.html"), "utf8"))?.[1] ?? "";
    const order = [...body.matchAll(/class="mono value">(newer|older)</g)].map((m) => m[1]);
    expect(order).toEqual(["newer", "older"]);
    expect(readFileSync(join(out, "journal.html"), "utf8")).toContain("since 2026-12-01T09:00:00.000Z.");
  });

  // A crash leaves a fragment. The reader drops it; copying the file whole would publish it — and
  // with a second root's lines after it, the damage would sit in the middle of the exported file,
  // which is the one shape its own reader refuses (§4, §5.1).
  it("publishes only whole lines, never the fragment a crash left", async () => {
    const deps = await seeded();
    const root = join(deps.home, ".installagents", "journal.jsonl");
    writeFileSync(root, `${readFileSync(root, "utf8")}{"v":1,"at":"2026-12-1`);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
    const exported = readFileSync(join(out, "journal.jsonl"), "utf8");
    expect(exported.endsWith("\n")).toBe(true);
    for (const line of exported.trimEnd().split("\n")) expect(() => JSON.parse(line) as unknown).not.toThrow();
    const rows = [...(/<tbody>([\s\S]*?)<\/tbody>/.exec(readFileSync(join(out, "journal.html"), "utf8"))?.[1] ?? "").matchAll(/<tr>/g)].length;
    expect(rows).toBe(exported.trimEnd().split("\n").length);
  });

  // The same directory reached by a link is the same trail: keying the dedupe on the path string
  // would publish every line twice on a hub whose project root is a symlinked home.
  it("exports one trail when the project root is a link to the home", async () => {
    const deps = await seeded();
    const link = join(mkdtempSync(join(tmpdir(), "link-")), "home-link");
    symlinkSync(deps.home, link);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite({ ...deps, projectRoot: link }, out);
    const lines = readFileSync(join(out, "journal.jsonl"), "utf8").trimEnd().split("\n");
    expect(lines).toHaveLength(1);
  });

  // §5.1: the pages are built before anything is written, so a damaged journal aborts the export
  // with the sentence the reader gave it and no half-written site behind it.
  it("refuses to export a damaged journal, and writes no file at all", async () => {
    const deps = await seeded();
    writeFileSync(join(deps.home, ".installagents", "journal.jsonl"), "{ not json\n{ not json\n");
    const parent = mkdtempSync(join(tmpdir(), "dist-parent-"));
    const out = join(parent, "out");
    const lines: string[] = [];
    const code = await runCli(["export", "--out", out], { ...deps, out: (l) => lines.push(l) });
    expect(code).toBe(EXIT.needsHuman);
    expect(lines.join("")).toContain("cannot read the journal at");
    expect(existsSync(out)).toBe(false);
  });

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
  });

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
  });

  it("shows recorded journal events on served and exported artifact pages", async () => {
    const deps = await seeded();
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
    const exported = readFileSync(join(out, "a", `${encodeURIComponent(deps.name)}.html`), "utf8");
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
  });

  it("relativizes project-root paths in the exported installed matrix, and keeps them served", async () => {
    const deps = await seeded();
    expect(await runCli(["install", deps.skill, "--target", "codex", "--project", "--confirm"], { home: deps.home, projectRoot: deps.projectRoot, out: () => {} })).toBe(EXIT.clean);
    const out = mkdtempSync(join(tmpdir(), "dist-"));
    exportSite(deps, out);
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
  });
});
