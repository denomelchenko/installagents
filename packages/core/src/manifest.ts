import { join } from "node:path";
import { StoreError, assertDigest, readBlobAt, readTreeRecordAt, type TreeFile } from "./store.js";

export type Kind = "skill" | "mcp_server";
export type SourceRef = { kind: "local" | "git" | "registry"; ref: string; subpath?: string };
export type Provenance = { source: string; commit?: string; license?: string };

export interface McpServer {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface Manifest {
  kind: Kind;
  name: string;
  version?: string;
  source: SourceRef;
  targets: string[];
  license?: string;
  provenance: Provenance;
  observations?: string[];
  server?: McpServer;
}

export class ManifestError extends Error {}
/** A stored manifest exists as a locked artifact but cannot be replayed into a config (D9). */
export class UnreplayableManifestError extends ManifestError {}

const KINDS: Kind[] = ["skill", "mcp_server"];

/** Env names that load code into the launched process, which a dialog showing names only cannot reveal (D-38). */
const LOADER_ENV = /^(NODE_OPTIONS|NODE_PATH|PATH|BASH_ENV|ZDOTDIR|PYTHONPATH|PYTHONSTARTUP|PYTHONHOME|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|DOTNET_STARTUP_HOOKS|GCONV_PATH|LD_.*|DYLD_.*)$/;

// npm lowercases its environment config and reads "_" as "-", so both spellings are the one option.
const NPM_LOADER_ENV = /^npm_config_node[-_]options$/i;

export function loaderEnvRefusal(server: McpServer): string | null {
  // A key holding "=" reaches the child as that name, so only the part before it counts.
  const key = Object.keys(server.env ?? {}).find((k) => [LOADER_ENV, NPM_LOADER_ENV].some((re) => re.test(k.split("=")[0]!)));
  return key === undefined ? null : `refused: manifest.json server.env sets ${JSON.stringify(key)}, which loads code the approval dialog cannot show; remove it from the manifest`;
}

export function parseManifest(text: string): Manifest {
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { throw new ManifestError("manifest is not valid JSON"); }
  const m = raw as Partial<Manifest>;
  if (!m || typeof m !== "object") throw new ManifestError("manifest must be an object");
  if (typeof m.name !== "string" || m.name.length === 0) throw new ManifestError("manifest requires a name");
  if ((m as { kind?: unknown }).kind === "plugin") throw new ManifestError("manifest kind plugin is not supported");
  if (typeof m.kind !== "string" || !KINDS.includes(m.kind as Kind)) throw new ManifestError("manifest requires a valid kind");
  const source = m.source as Partial<SourceRef> | undefined;
  if (!source || typeof source !== "object" || Array.isArray(source) || typeof source.ref !== "string" || source.ref.length === 0) throw new ManifestError("manifest requires a source.ref");
  if (source.kind !== "local" && source.kind !== "git" && source.kind !== "registry") throw new ManifestError("manifest source.kind must be local, git or registry");
  if (source.subpath !== undefined && typeof source.subpath !== "string") throw new ManifestError("manifest source.subpath must be a string");
  if (m.version !== undefined && typeof m.version !== "string") throw new ManifestError("manifest version must be a string");
  if (m.license !== undefined && typeof m.license !== "string") throw new ManifestError("manifest license must be a string");
  if (m.targets !== undefined && (!Array.isArray(m.targets) || !m.targets.every((t) => typeof t === "string" && t.length > 0))) throw new ManifestError("manifest targets must be an array of strings");
  if (m.observations !== undefined && (!Array.isArray(m.observations) || !m.observations.every((o) => typeof o === "string"))) throw new ManifestError("manifest observations must be an array of strings");
  if (m.provenance !== undefined) {
    const p = m.provenance as Partial<Provenance>;
    if (!p || typeof p !== "object" || Array.isArray(p) || typeof p.source !== "string" || p.source.length === 0) throw new ManifestError("manifest provenance must be an object with a source");
    if (p.commit !== undefined && typeof p.commit !== "string") throw new ManifestError("manifest provenance.commit must be a string");
    if (p.license !== undefined && typeof p.license !== "string") throw new ManifestError("manifest provenance.license must be a string");
  }
  if ((m as { description?: unknown }).description !== undefined && typeof (m as { description?: unknown }).description !== "string") throw new ManifestError("manifest description must be a string");
  if (m.kind === "mcp_server") {
    const s = m.server as Partial<McpServer> | undefined;
    if (!s || typeof s.command !== "string" || s.command.length === 0) {
      throw new ManifestError("manifest requires server.command on an mcp_server");
    }
    if (s.args !== undefined && (!Array.isArray(s.args) || !s.args.every((a) => typeof a === "string"))) {
      throw new ManifestError("manifest server.args must be an array of strings");
    }
    if (s.env !== undefined && (!s.env || typeof s.env !== "object" || Array.isArray(s.env) || !Object.values(s.env).every((v) => typeof v === "string"))) {
      throw new ManifestError("manifest server.env must be an object of strings");
    }
    return {
      kind: m.kind as Kind, name: m.name, version: m.version, source: source as SourceRef,
      targets: m.targets ?? [], license: m.license,
      provenance: m.provenance ?? { source: source.ref }, observations: m.observations,
      server: { command: s.command, ...(s.args ? { args: s.args } : {}), ...(s.env ? { env: s.env } : {}) },
    };
  }
  if (m.server !== undefined) throw new ManifestError("manifest may carry a server block only on an mcp_server");
  return {
    kind: m.kind as Kind, name: m.name, version: m.version, source: source as SourceRef,
    targets: m.targets ?? [], license: m.license,
    provenance: m.provenance ?? { source: source.ref }, observations: m.observations,
  };
}

/**
 * What the artifact declares: its kind, and the launch when it declares one. A manifest that exists
 * and does not parse keeps today's meaning (`skill`); a manifest that says `mcp_server` and does not
 * parse throws, because installing it as a skill would be the wrong artifact with the right exit code.
 */
export function readArtifact(files: TreeFile[]): { kind: Kind; server: McpServer | null } {
  const manifest = files.find((f) => f.path === "manifest.json" && f.mode === "file");
  if (!manifest) return { kind: "skill", server: null };
  const body = new TextDecoder().decode(manifest.content);
  let parsed: Manifest;
  // D-144/D-145: a manifest that exists and fails to parse is a refusal naming manifest.json
  // with the parse reason, never a silent skill install of the wrong artifact kind.
  try { parsed = parseManifest(body); } catch (e) {
    const reason = e instanceof ManifestError ? e.message.replace(/^manifest /, "") : "is not valid JSON";
    throw new ManifestError(e instanceof ManifestError && e.message === "manifest is not valid JSON" ? "manifest.json is not valid JSON" : `manifest.json ${reason}`);
  }
  if (parsed.source.kind !== "local") throw new ManifestError(`manifest.json source.kind ${parsed.source.kind} is not supported; only local`);
  if (parsed.kind !== "mcp_server") return { kind: parsed.kind, server: null };
  if (!parsed.server) throw new ManifestError("manifest.json requires server.command");
  return { kind: "mcp_server", server: parsed.server };
}

/** The launch the store's copy declares, or null when the record is absent or damaged; an unreadable record throws `StoreError`. */
export class UnreadableBlobError extends StoreError {}   // D-152: the record is readable, its manifest blob is not

export function readStoredServer(storeRoot: string, digest: string): McpServer | null {
  // A bad requested digest is the caller's invalid input, not a damaged manifest blob: keep StoreError.
  assertDigest(digest, "requested digest");
  const record = readTreeRecordAt(storeRoot, digest);
  const manifest = record?.find((f) => f.path === "manifest.json" && f.mode === "file");
  let bytes: Uint8Array | null = null;
  let blobPath = "";
  if (manifest?.digest) {
    blobPath = join(storeRoot, "blobs", manifest.digest);
    try { bytes = readBlobAt(storeRoot, manifest.digest); } catch (error) {
      if (error instanceof StoreError) throw new UnreadableBlobError(error.message);
      throw error;
    }
  }
  if (!bytes && manifest?.digest) throw new UnreadableBlobError(`cannot read the stored manifest at ${blobPath}: ENOENT`);
  if (!bytes) return null;
  try {
    const parsed = parseManifest(new TextDecoder().decode(bytes));
    if (!parsed.server) throw new ManifestError("manifest requires server.command");
    return parsed.server;
  } catch (error) {
    if (!(error instanceof ManifestError)) throw error;
    throw new UnreadableBlobError(`cannot read the stored manifest at ${blobPath}: ${error.message}`);
  }
}

export type MetadataFormat = "parsed" | "absent" | "failed";
export interface Metadata { format: MetadataFormat; name?: string; description?: string; version?: string; license?: string; evidence: string }

/** `manifest.json` first, then a `SKILL.md` frontmatter block with `key: value` lines. No YAML. */
export function readMetadata(files: TreeFile[]): Metadata {
  const manifest = files.find((f) => f.path === "manifest.json" && f.mode === "file");
  if (manifest) {
    try {
      const m = parseManifest(new TextDecoder().decode(manifest.content));
      return { format: "parsed", name: m.name, description: (m as { description?: string }).description, version: m.version, license: m.license, evidence: "manifest.json parsed" };
    } catch (error) {
      return { format: "failed", evidence: `manifest.json did not parse: ${error instanceof Error ? error.message : String(error)}` };
    }
  }
  const skill = files.find((f) => f.path === "SKILL.md" && f.mode === "file");
  if (!skill) return { format: "absent", evidence: "directory read; no manifest.json and no SKILL.md" };
  const text = new TextDecoder().decode(skill.content).replace(/\r\n/g, "\n");   // CRLF frontmatter is the same document
  const match = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (!match) return { format: "absent", evidence: "directory read; no manifest.json, no SKILL.md frontmatter" };
  const fields: Record<string, string> = {};
  for (const [index, line] of (match[1] ?? "").split("\n").entries()) {
    if (!line.trim()) continue;
    const pair = /^([A-Za-z][\w-]*):\s*(.+)$/.exec(line);
    if (!pair) return { format: "failed", evidence: `SKILL.md frontmatter did not parse at line ${index + 1}` };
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
    scanned: { ok: false, evidence: "The hub runs no scanner" },
    signed: { ok: false, evidence: "The hub reads no attestation yet" },
  };
}

/** Canonical JSON for comparison: keys sorted, `undefined` properties dropped, so two objects that
 * differ only by a property set to `undefined` compare equal. `sameJson` answers through this one
 * function (D-46). */
export function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
