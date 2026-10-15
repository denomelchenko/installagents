import type { MatrixRow } from "../../core/src/matrix.js";
import type { LockEntry } from "../../core/src/lock.js";

const esc = (s: string): string => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

export function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>:root{color-scheme:dark}body{background:#0f172a;color:#f8fafc;font:16px/1.5 system-ui,sans-serif;margin:0;padding:2rem}
a{color:#22c55e}code,.mono{font-family:ui-monospace,monospace}table{border-collapse:collapse;width:100%}
th,td{border-bottom:1px solid #475569;padding:.4rem .6rem;text-align:left}
.drift{color:#ef4444}.foreign{color:#94a3b8}</style></head>
<body><h1>${esc(title)}</h1>${body}</body></html>`;
}

export function overviewPage(rows: MatrixRow[]): string {
  const hubs = rows.filter((r) => r.origin === "hub").length;
  const drift = rows.filter((r) => r.state === "drift").length;
  const harnesses = new Set(rows.map((r) => r.harness)).size;
  return layout("installagents", `<p><strong>${hubs}</strong> hub artifacts · <strong>${harnesses}</strong> harnesses · <strong class="${drift ? "drift" : ""}">${drift}</strong> drifted</p>
<ul><li><a href="/installed.html">installed</a></li><li><a href="/llms.txt">llms.txt</a></li></ul>`);
}

export function installedPage(rows: MatrixRow[]): string {
  const body = rows.map((r) => `<tr><td class="mono">${esc(r.name)}</td><td>${esc(r.harness)}</td><td class="${r.state === "drift" ? "drift" : ""} ${r.origin === "foreign" ? "foreign" : ""}">${r.state}${r.origin === "foreign" ? " (not ours)" : ""}</td><td class="mono">${esc(r.path)}</td></tr>`).join("");
  return layout("Installed", `<table><thead><tr><th>artifact</th><th>harness</th><th>state</th><th>path</th></tr></thead><tbody>${body}</tbody></table>`);
}

export function artifactPage(entry: LockEntry, trust: Record<string, { ok: boolean; evidence: string }>): string {
  const axes = Object.entries(trust).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${v.ok ? "yes" : "no"}</td><td>${esc(v.evidence)}</td></tr>`).join("");
  return layout(entry.name, `<p class="mono">${esc(entry.digest)}</p>
<p>Install into your agent:</p><pre class="mono">npx installagents add ${esc(entry.name)}</pre>
<table><thead><tr><th>axis</th><th>reached</th><th>evidence</th></tr></thead><tbody>${axes}</tbody></table>`);
}

export function llmsTxt(entries: LockEntry[]): string {
  return ["# installagents", "", "Artifacts known to this hub:", ...entries.map((e) => `- ${e.name} (${e.kind}) — ${e.digest.slice(0, 12)}`), ""].join("\n");
}

export function jsonLd(entry: LockEntry): string {
  return JSON.stringify({ "@context": "https://schema.org", "@type": "SoftwareApplication", name: entry.name, applicationCategory: "DeveloperApplication", identifier: entry.digest });
}
