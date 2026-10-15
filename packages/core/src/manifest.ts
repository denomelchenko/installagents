import { createHash } from "node:crypto";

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
