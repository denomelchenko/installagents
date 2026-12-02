import { describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askDoor } from "../src/authorise.js";
import {
  GrantError, canonical, grantRecordId, issueGrantRecord, resolveGrantRecord, revokeGrantRecords, type Grant,
} from "../src/grant.js";
import { StoreError, readTree, sourceFiles, sourceTreeDigest, treeDigest } from "../src/store.js";

function sourceTree(): string {
  const dir = mkdtempSync(join(tmpdir(), "source-"));
  writeFileSync(join(dir, "SKILL.md"), "# demo");
  mkdirSync(join(dir, ".git", "objects"), { recursive: true });
  writeFileSync(join(dir, ".git", "objects", "aa"), "object bytes");
  mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
  writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 1");
  writeFileSync(join(dir, "package-lock.json"), "{ \"lockfileVersion\": 3 }");
  return dir;
}

describe("the source fingerprint (0.1)", () => {
  it("does not move when generated content changes, and moves when content does", () => {
    const dir = sourceTree();
    const before = sourceTreeDigest(dir);
    writeFileSync(join(dir, ".git", "objects", "bb"), "a commit the owner made");
    writeFileSync(join(dir, "node_modules", "dep", "index.js"), "module.exports = 2");
    writeFileSync(join(dir, "package-lock.json"), "{ \"lockfileVersion\": 3, \"changed\": true }");
    expect(sourceTreeDigest(dir)).toBe(before);
    writeFileSync(join(dir, "SKILL.md"), "# changed");
    expect(sourceTreeDigest(dir)).not.toBe(before);
  });

  it("agrees with the fingerprint view of a plain read of the same tree", () => {
    const dir = sourceTree();
    expect(treeDigest(sourceFiles(readTree(dir)))).toBe(sourceTreeDigest(dir));
  });

  it("refuses a special file with one sentence instead of hanging on it", () => {
    const dir = sourceTree();
    execFileSync("mkfifo", [join(dir, "pipe")]);
    expect(() => sourceTreeDigest(dir)).toThrow(StoreError);
    expect(() => sourceTreeDigest(dir)).toThrow(/not a file, a directory or a link/);
  });

  it("refuses a source over the ceiling at issuance, not per use", () => {
    const dir = sourceTree();
    expect(() => sourceTreeDigest(dir, 4)).toThrow(StoreError);
    expect(() => sourceTreeDigest(dir, 4)).toThrow(/larger than/);
  });
});

const projectGrant = (project: string, over: Partial<Grant> = {}): Grant => ({
  version: 1,
  sources: ["/sources/demo"],
  targets: ["codex"],
  operations: ["install", "update"],
  expiresAt: null,
  grantedAt: "2026-12-01T00:00:00.000Z",
  project,
  digests: { "/sources/demo": "a".repeat(64) },
  ...over,
});

describe("project grant records (0.1)", () => {
  it("issues into the user root's grants directory, private from birth", () => {
    const dir = mkdtempSync(join(tmpdir(), "grants-"));
    const grants = join(dir, "grants");
    const project = canonical(mkdtempSync(join(tmpdir(), "proj-")));
    const id = issueGrantRecord(grants, projectGrant(project));
    expect(id).toBe(grantRecordId(project, "2026-12-01T00:00:00.000Z"));
    const file = join(grants, `${id}.json`);
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(grants).mode & 0o777).toBe(0o700);
    const resolved = resolveGrantRecord(grants, project);
    expect(resolved?.active.id).toBe(id);
    expect(resolved?.ignored).toEqual([]);
  });

  it("reissue replaces the record for the same project", () => {
    const grants = mkdtempSync(join(tmpdir(), "grants-"));
    const project = canonical(mkdtempSync(join(tmpdir(), "proj-")));
    issueGrantRecord(grants, projectGrant(project));
    const second = issueGrantRecord(grants, projectGrant(project, { grantedAt: "2026-12-02T00:00:00.000Z" }));
    expect(readdirSync(grants).filter((n) => n.endsWith(".json"))).toEqual([`${second}.json`]);
    expect(resolveGrantRecord(grants, project)?.active.id).toBe(second);
  });

  it("the newest of two records for one path is in force, the other is named ignored", () => {
    const grants = mkdtempSync(join(tmpdir(), "grants-"));
    const project = canonical(mkdtempSync(join(tmpdir(), "proj-")));
    const active = issueGrantRecord(grants, projectGrant(project, { grantedAt: "2026-12-02T00:00:00.000Z" }));
    const older = grantRecordId(project, "2026-11-01T00:00:00.000Z");
    writeFileSync(join(grants, `${older}.json`), `${JSON.stringify(projectGrant(project, { grantedAt: "2026-11-01T00:00:00.000Z", operations: ["install"] }), null, 2)}\n`);
    const resolved = resolveGrantRecord(grants, project);
    expect(resolved?.active.id).toBe(active);
    expect(resolved?.ignored).toEqual([older]);
  });

  it("a damaged record closes its own project's scope and no other", () => {
    const grants = mkdtempSync(join(tmpdir(), "grants-"));
    const a = canonical(mkdtempSync(join(tmpdir(), "proj-a-")));
    const b = canonical(mkdtempSync(join(tmpdir(), "proj-b-")));
    issueGrantRecord(grants, projectGrant(b));
    const broken = grantRecordId(a, "2026-12-01T00:00:00.000Z");
    writeFileSync(join(grants, `${broken}.json`), "{ not json");
    expect(() => resolveGrantRecord(grants, a)).toThrow(GrantError);
    expect(resolveGrantRecord(grants, b)?.active.grant.project).toBe(b);
  });

  it("revokes by record id and by project path", () => {
    const grants = mkdtempSync(join(tmpdir(), "grants-"));
    const project = canonical(mkdtempSync(join(tmpdir(), "proj-")));
    const id = issueGrantRecord(grants, projectGrant(project));
    expect(revokeGrantRecords(grants, id)).toBe(1);
    expect(resolveGrantRecord(grants, project)).toBeNull();
    issueGrantRecord(grants, projectGrant(project));
    expect(revokeGrantRecords(grants, project)).toBe(1);
    expect(readdirSync(grants).filter((n) => n.endsWith(".json"))).toEqual([]);
    expect(revokeGrantRecords(grants, project)).toBe(0);
  });

  it("reads back what was issued, fingerprints included", () => {
    const grants = mkdtempSync(join(tmpdir(), "grants-"));
    const project = canonical(mkdtempSync(join(tmpdir(), "proj-")));
    issueGrantRecord(grants, projectGrant(project));
    const raw = JSON.parse(readFileSync(join(grants, `${grantRecordId(project, "2026-12-01T00:00:00.000Z")}.json`), "utf8")) as Grant;
    expect(raw.project).toBe(project);
    expect(raw.digests).toEqual({ "/sources/demo": "a".repeat(64) });
  });
});

describe("the door's fingerprint axis (0.1)", () => {
  const grant: Grant = {
    version: 1, sources: ["/sources"], targets: ["codex"], operations: ["install"],
    expiresAt: null, grantedAt: "2026-12-01T00:00:00.000Z",
    project: "/proj", digests: { "/sources": "a".repeat(64) },
  };
  const request = { verb: "install" as const, name: "demo", scope: "project" as const, destinations: ["/proj/.agents/skills/demo"], source: "/sources/demo", targets: ["codex"] };

  it("allows when the source still hashes to the issued fingerprint", () => {
    const answer = askDoor(request, { confirmed: false, grant, fingerprints: { "/sources": "a".repeat(64) } });
    expect(answer.allowed).toBe(true);
  });

  it("refuses on the source axis when the tree changed after issuance", () => {
    const answer = askDoor(request, { confirmed: false, grant, fingerprints: { "/sources": "b".repeat(64) } });
    expect(answer.allowed).toBe(false);
    if (!answer.allowed) {
      expect(answer.reason).toBe("grant-source");
      expect(answer.detail).toContain("changed since the grant was issued");
    }
  });

  it("refuses when no fingerprint was supplied for a bound source", () => {
    const answer = askDoor(request, { confirmed: false, grant });
    expect(answer.allowed).toBe(false);
  });
});
