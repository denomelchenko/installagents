import { describe, expect, it } from "vitest";
import { manifestRevision, parseManifest } from "../src/manifest.js";

const base = {
  kind: "skill", name: "demo", source: { kind: "local", ref: "/tmp/demo" },
  digest: "a".repeat(64), targets: ["codex"], provenance: { source: "/tmp/demo" },
};

describe("parseManifest", () => {
  it("rejects a manifest without a name", () => {
    expect(() => parseManifest(JSON.stringify({ kind: "skill" }))).toThrow(/name/);
  });
  it("rejects a non-sha256 digest", () => {
    expect(() => parseManifest(JSON.stringify({ ...base, digest: "nope" }))).toThrow(/sha256/);
  });
  it("parses a valid manifest", () => {
    expect(parseManifest(JSON.stringify(base)).name).toBe("demo");
  });
});

describe("revision", () => {
  it("ignores observations", () => {
    const a = parseManifest(JSON.stringify(base));
    const b = parseManifest(JSON.stringify({ ...base, observations: ["seen at 10:00"] }));
    expect(manifestRevision(a)).toBe(manifestRevision(b));
  });
  it("changes when the digest changes", () => {
    const a = parseManifest(JSON.stringify(base));
    const b = parseManifest(JSON.stringify({ ...base, digest: "b".repeat(64) }));
    expect(manifestRevision(a)).not.toBe(manifestRevision(b));
  });
});
