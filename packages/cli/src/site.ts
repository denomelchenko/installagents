import { createServer } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildMatrix } from "../../core/src/matrix.js";
import { readLock, type LockEntry } from "../../core/src/lock.js";
import { artifactPage, installedPage, jsonLd, llmsTxt, overviewPage } from "../../web/src/render.js";
import { adapters } from "../../adapters/src/registry.js";

export interface SiteDeps { home: string; projectRoot: string }

function data(deps: SiteDeps): { rows: ReturnType<typeof buildMatrix>; entries: LockEntry[] } {
  const lock = readLock(join(deps.home, ".installagents", "lock.json"));
  return { rows: buildMatrix(adapters, { home: deps.home, projectRoot: deps.projectRoot, lock }), entries: lock?.entries ?? [] };
}

function trustStub(entry: LockEntry): Record<string, { ok: boolean; evidence: string }> {
  return {
    format: { ok: true, evidence: "manifest parsed; sha256 digest present" },
    provenance: { ok: entry.licenseSource === "declared", evidence: `${entry.source} @ ${entry.ref}; licence ${entry.license ?? "unknown"}` },
    scanned: { ok: false, evidence: "scanning is opt-in" },
    signed: { ok: false, evidence: "source provides no attestation" },
  };
}

export function exportSite(deps: SiteDeps, outDir: string): { files: string[] } {
  const { rows, entries } = data(deps);
  mkdirSync(outDir, { recursive: true });
  const files: Record<string, string> = {
    "index.html": overviewPage(rows),
    "installed.html": installedPage(rows),
    "llms.txt": llmsTxt(entries),
  };
  for (const entry of entries) {
    files[`a/${entry.name}.html`] = artifactPage(entry, trustStub(entry));
    files[`a/${entry.name}.json`] = jsonLd(entry);
  }
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(join(outDir, name.split("/").slice(0, -1).join("/") || "."), { recursive: true });
    writeFileSync(join(outDir, name), body);
  }
  return { files: Object.keys(files) };
}

/** Local console: the same renderer, live data, loopback only, no telemetry. */
export function serveSite(deps: SiteDeps, port = 7317): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const { rows, entries } = data(deps);
    const path = (req.url ?? "/").split("?")[0];
    if (path === "/llms.txt") { res.writeHead(200, { "content-type": "text/plain" }); res.end(llmsTxt(entries)); return; }
    const artifact = path?.startsWith("/a/") ? entries.find((e) => e.name === path.slice(3).replace(/\.html$/, "")) : undefined;
    const body = artifact ? artifactPage(artifact, trustStub(artifact)) : path === "/installed.html" ? installedPage(rows) : overviewPage(rows);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(body);
  });
  return new Promise((resolve) => {
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      const bound = typeof address === "object" && address ? address.port : port;
      resolve({ url: `http://127.0.0.1:${bound}/`, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}
