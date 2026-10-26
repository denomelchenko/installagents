import { createHash } from "node:crypto";
import type { TreeFile } from "./store.js";

export type Kind = "skill" | "mcp_server" | "plugin";
export type SourceRef = { kind: "local" | "git" | "registry"; ref: string; subpath?: string };
export type Provenance = { source: string; commit?: string; license?: string };

export interface Manifest {
  kind: Kind;
  name: string;
  version?: string;
  source: SourceRef;
  digest: string;
  targets: string[];
  license?: string;
  provenance: Provenance;
  observations?: string[];
}

export class ManifestError extends Error {}

const KINDS: Kind[] = ["skill", "mcp_server", "plugin"];

export function parseManifest(text: string): Manifest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ManifestError("manifest is not valid JSON"); }
  const m = raw as Partial<Manifest>;
  if (!m || typeof m !== "object") throw new ManifestError("manifest must be an object");
  if (typeof m.name !== "string" || m.name.length === 0) throw new ManifestError("manifest requires a name");
  if (typeof m.kind !== "string" || !KINDS.includes(m.kind as Kind)) throw new ManifestError("manifest requires a valid kind");
  if (typeof m.digest !== "string" || !/^[0-9a-f]{64}$/.test(m.digest)) throw new ManifestError("manifest requires a sha256 digest");
  if (!m.source || typeof m.source.ref !== "string") throw new ManifestError("manifest requires a source.ref");
  return {
    kind: m.kind as Kind, name: m.name, version: m.version, source: m.source as SourceRef,
    digest: m.digest, targets: m.targets ?? [], license: m.license,
    provenance: m.provenance ?? { source: m.source.ref }, observations: m.observations,
  };
}

export type MetadataFormat = "parsed" | "absent" | "failed";
export interface Metadata { format: MetadataFormat; name?: string; description?: string; version?: string; license?: string; evidence: string }

/** `manifest.json` first, then a `SKILL.md` frontmatter block with `key: value` lines. No YAML. */
export function readMetadata(files: TreeFile[]): Metadata {
  const manifest = files.find((f) => f.path === "manifest.json" && f.mode === "file");
  if (manifest) {
    try {
      const m = parseManifest(new TextDecoder().decode(manifest.content));
      return { format: "parsed", name: m.name, description: (m as { description?: string }).description, version: m.version, license: m.license, evidence: "manifest parsed; name and sha256 digest present" };
    } catch (error) {
      return { format: "failed", evidence: `manifest did not parse: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const skill = files.find((f) => f.path === "SKILL.md" && f.mode === "file");
  if (!skill) return { format: "absent", evidence: "directory read; no manifest and no SKILL.md" };
  const text = new TextDecoder().decode(skill.content);
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return { format: "absent", evidence: "directory read; no manifest, no SKILL.md frontmatter" };
  const fields: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    if (!line.trim()) continue;
    const pair = /^([A-Za-z][\w-]*):\s*(.+)$/.exec(line);
    if (!pair) return { format: "failed", evidence: `SKILL.md frontmatter did not parse at ${JSON.stringify(line)}` };
    fields[pair[1]!] = pair[2]!.trim();
  }
  return { format: "parsed", name: fields["name"], description: fields["description"], version: fields["version"], license: fields["license"], evidence: "SKILL.md frontmatter parsed; name and description read" };
}

/** One trust axis: the measured data a page or a tool carries, never a badge. */
export type Axis = { ok: boolean; evidence: string; failed?: boolean };
export type Axes = { format: Axis; provenance: Axis; scanned: Axis; signed: Axis };

/**
 * The four axes of one installed entry, built from the record the install stored and the lock
 * entry. The format axis is a claim only when a parse happened: parsed is reached, a reader that
 * refused the block is the third (failed) state, and no manifest or frontmatter is unreached.
 * `where` is the source reference as the caller may print it.
 */
export function axesFor(
  meta: Metadata | null,
  entry: { source: string; license?: string; licenseSource: "declared" | "unknown" },
  where: string,
): Axes {
  return {
    format: meta?.format === "parsed"
      ? { ok: true, evidence: meta.evidence }
      : meta?.format === "failed"
        ? { ok: true, failed: true, evidence: meta.evidence }
        : { ok: false, evidence: meta?.evidence ?? "metadata unavailable" },
    provenance: { ok: entry.licenseSource === "declared", evidence: `${entry.source} @ ${where}; licence ${entry.license ?? "not declared"}` },
    scanned: { ok: false, evidence: "scanning is opt-in" },
    signed: { ok: false, evidence: "source provides no attestation" },
  };
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

export function canonicalIdentity(m: Manifest): string {
  const { observations: _ignored, ...identity } = m;
  return stable(identity);
}

export function manifestRevision(m: Manifest): string {
  return createHash("sha256").update(canonicalIdentity(m)).digest("hex");
}
