import { describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { AuthKeyUnavailableError, InvalidAuthKeyError, RecordError, SharedRootClaimConflictError, TX_SLOT, UntrustedPendingError, UntrustedProjectStateError, assertAuthKeyAccessible, canonicalPath, commitIntent, ensureAuthKey, forgetTarget, isRegisteredSkillTarget, isTxSlotName, keyIdFor, resolveAuthIdentity, ownership, projectStateLink, readJsonFile, readState, readTrustedState, recordIntent, signState, trustedConfigDestination, trustedDestination, trustedSkillDestination, validateParentDirs, parentDirsToRemove, writeTrustedState, type ServerClaim, type UserState } from "../src/state.js";
import { adapters } from "../../adapters/src/registry.js";
import { assertNoDates, type Lockfile } from "../src/lock.js";
import { EXIT, exitFor, isNamedError } from "../src/exit.js";
import { StoreError } from "../src/store.js";
import { ConfigError } from "../src/config.js";
import { LockError } from "../src/lock.js";
import { ManifestError } from "../src/manifest.js";

const statePath = (): string => join(mkdtempSync(join(tmpdir(), "state-")), "state.json");
const AT = "2026-10-18T09:00:00.000Z";
const TARGET = "/home/u/.agents/skills/demo";
const DIGEST = "a".repeat(64);

describe("user state", () => {
  it("answers foreign while the intent is uncommitted", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    expect(readState(p)?.records).toHaveLength(1);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
  });

  it("answers hub after a commit whose digest matches, and keeps the date", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    expect(commitIntent(p, TARGET, DIGEST, AT)).toBe(true);
    const state = readState(p);
    expect(ownership(state, TARGET)).toBe("hub");
    expect(state?.records[0]?.at).toBe(AT);
    expect(readFileSync(p, "utf8")).toContain(AT);
  });

  it("stays foreign when the committed bytes hash differently", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    expect(commitIntent(p, TARGET, "b".repeat(64), AT)).toBe(false);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
  });

  it("answers the same to a later reader of the same file", async () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    commitIntent(p, TARGET, DIGEST, AT);
    // A fresh module registry is the closest a single process gets to a second invocation; the
    // answer itself comes from the file, not from anything held in memory.
    vi.resetModules();
    const fresh = (await import("../src/state.js")) as typeof import("../src/state.js");
    expect(fresh.ownership(fresh.readState(p), TARGET)).toBe("hub");
    expect(fresh.ownership(fresh.readState(p), "/home/u/.agents/skills/other")).toBe("foreign");
    expect(fresh.readState(join(p, "..", "absent.json"))).toBeNull();
  });

  it("a removed destination stops being ours", () => {
    const p = statePath();
    recordIntent(p, TARGET, DIGEST, AT);
    commitIntent(p, TARGET, DIGEST, AT);
    expect(ownership(readState(p), TARGET)).toBe("hub");
    forgetTarget(p, TARGET);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
  });

  it("answers a truncated file with a sentence, and the absent one with null", () => {
    const p = statePath();
    expect(readState(p)).toBeNull();
    writeFileSync(p, "{ not json");
    expect(() => readState(p)).toThrow(RecordError);
    expect(() => readState(p)).toThrow(/cannot read the record/);
  });

  it("forgetting one target keeps the other record", () => {
    const p = statePath();
    const other = "/home/u/.claude/skills/other";
    recordIntent(p, TARGET, DIGEST, AT);
    commitIntent(p, TARGET, DIGEST, AT);
    recordIntent(p, other, "b".repeat(64), AT);
    commitIntent(p, other, "b".repeat(64), AT);
    forgetTarget(p, TARGET);
    expect(ownership(readState(p), TARGET)).toBe("foreign");
    expect(ownership(readState(p), other)).toBe("hub");
  });

  it("keeps the date out of the lock", () => {
    const lock: Lockfile = {
      version: 1,
      entries: [{ name: "demo", kind: "skill", source: "local", ref: "/tmp/demo", digest: DIGEST, licenseSource: "declared", targets: ["codex"], renderVersion: 1 }],
    };
    expect(() => assertNoDates(lock)).not.toThrow();
    expect(() => assertNoDates({ ...lock, entries: [{ ...lock.entries[0], committedAt: AT } as never] })).toThrow(/date field/);
  });

  it("reports a record it cannot read as that, not as bad JSON", () => {
    const path = join(mkdtempSync(join(tmpdir(), "unreadable-state-")), "state.json");
    writeFileSync(path, "{}");
    chmodSync(path, 0o000);
    expect(() => readState(path)).toThrow(RecordError);
    expect(() => readState(path)).toThrow(/EACCES/);
    chmodSync(path, 0o600);
  });
});

// D-32: one list of the refusals the hub names. A seventh class is typed once, and the CLI's `named`
// reads this answer instead of retyping it — the split `A3.3` would otherwise reopen silently.
describe("named refusals", () => {
  it("answers exit 5 for every class the hub names", () => {
    for (const error of [new StoreError("x"), new RecordError("x"), new LockError("x"), new ManifestError("x"), new ConfigError("x")]) {
      expect(exitFor(error)).toBe(EXIT.needsHuman);
      expect(isNamedError(error)).toBe(true);
    }
  });

  it("answers null for a defect, so main rethrows it with its stack", () => {
    expect(exitFor(new Error("boom"))).toBe(null);
    expect(exitFor(new TypeError("boom"))).toBe(null);
    expect(exitFor("not even an error")).toBe(null);
    expect(isNamedError(new Error("boom"))).toBe(false);
  });
});

describe("state reads on an unreadable parent (D-155)", () => {
  it("names EACCES for readJsonFile and readState instead of answering absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "state-parent-"));
    mkdirSync(join(dir, "sub"), { recursive: true });
    chmodSync(dir, 0o000);
    const path = join(dir, "sub", "state.json");
    try {
      expect(() => readJsonFile(path)).toThrow(RecordError);
      expect(() => readJsonFile(path)).toThrow(/EACCES/);
      expect(() => readState(path)).toThrow(RecordError);
      expect(() => readState(path)).toThrow(/EACCES/);
    } finally { chmodSync(dir, 0o700); }
  });
});

describe("trustedDestination and parentDirs (A6/D8)", () => {
  const surface = () => {
    const root = mkdtempSync(join(tmpdir(), "trusted-"));
    return { home: join(root, "home"), projectRoot: join(root, "project") };
  };
  const lockWith = (patch: Partial<Lockfile["entries"][number]>): Lockfile => ({
    version: 1,
    entries: [{ name: "srv", kind: "mcp_server", source: "local", ref: "/tmp/srv", digest: DIGEST, licenseSource: "unknown", targets: ["codex"], renderVersion: 1, ...patch }],
  });

  it("accepts exact skill and config destinations for every adapter in both scopes", () => {
    const s = surface();
    const opts = { home: s.home, projectRoot: s.projectRoot };
    for (const adapter of adapters) {
      for (const scope of ["user", "project"] as const) {
        for (const target of adapter.targets(scope, opts)) {
          const skillTarget = join(target.base, "demo");
          expect(trustedDestination({ artifact: { name: "demo", kind: "skill" }, adapterId: adapter.id, target: skillTarget }, { adapters, surface: s, scope })).toBe(true);
        }
        const site = adapter.config?.(scope, opts);
        if (site) {
          expect(trustedDestination({ artifact: { name: "srv", kind: "mcp_server" }, adapterId: adapter.id, target: site.file }, { adapters, surface: s, scope, lockAfter: lockWith({ targets: [adapter.id] }) })).toBe(true);
        }
      }
    }
  });

  it("rejects outside, non-normalized, invalid and basename-only destinations", () => {
    const s = surface();
    const opts = { home: s.home, projectRoot: s.projectRoot };
    const skillBase = adapters.find((a) => a.id === "codex")!.targets("user", opts)[0]!.base;
    const skill = { artifact: { name: "demo", kind: "skill" as const }, adapterId: "codex" };
    const ctx = { adapters, surface: s, scope: "user" as const };
    expect(trustedDestination({ ...skill, target: join(skillBase, "demo") }, ctx)).toBe(true);
    expect(trustedDestination({ ...skill, target: join(s.home, ".outside", "skills", "demo") }, ctx)).toBe(false);
    expect(trustedDestination({ ...skill, target: `${skillBase}/../demo` }, ctx)).toBe(false);
    expect(trustedDestination({ ...skill, target: `${skillBase}/demo/` }, ctx)).toBe(false);
    expect(trustedDestination({ ...skill, target: `${skillBase}/demo\0x` }, ctx)).toBe(false);
    expect(trustedDestination({ ...skill, target: "relative/demo" }, ctx)).toBe(false);
    expect(trustedDestination({ ...skill, target: join(skillBase, "demo") }, { ...ctx, scope: "project" })).toBe(false);
    expect(trustedDestination({ ...skill, artifact: { name: "../demo", kind: "skill" }, target: join(skillBase, "../demo") }, ctx)).toBe(false);
    expect(trustedDestination({ ...skill, artifact: { name: "demo", kind: "plugin" as never }, target: join(skillBase, "demo") }, ctx)).toBe(false);
    const site = adapters.find((a) => a.id === "codex")!.config!("user", opts)!;
    const config = { artifact: { name: "srv", kind: "mcp_server" as const }, adapterId: "codex" };
    expect(trustedDestination({ ...config, target: "config.toml" }, { ...ctx, lockBefore: lockWith({}) })).toBe(false);
    expect(trustedDestination({ ...config, target: site.file }, { ...ctx, lockBefore: lockWith({ targets: ["claude-code"] }) })).toBe(false);
    expect(trustedDestination({ ...config, target: site.file }, { ...ctx, lockBefore: lockWith({ kind: "skill" }) })).toBe(false);
    expect(trustedDestination({ ...config, target: site.file }, { ...ctx, lockBefore: lockWith({ name: "other" }) })).toBe(false);
    expect(trustedDestination({ ...config, target: site.file }, { ...ctx, lockBefore: lockWith({}), lockAfter: lockWith({}) })).toBe(true);
  });

  it("trusts skill destinations at a symlinked root and leaf symlink without following the leaf", () => {
    const root = mkdtempSync(join(tmpdir(), "trusted-leaf-"));
    const home = join(root, "home");
    const realClaude = join(root, "dotfiles", "claude");
    mkdirSync(home, { recursive: true });
    mkdirSync(join(realClaude, "skills"), { recursive: true });
    symlinkSync(realClaude, join(home, ".claude"), "dir");
    const external = join(root, "external-demo");
    mkdirSync(external, { recursive: true });
    const dest = join(home, ".claude", "skills", "demo");
    symlinkSync(external, dest, "dir");
    const s = { home, projectRoot: join(root, "project") };
    const ctx = { adapters, surface: s, scope: "user" as const };
    const entry = { artifact: { name: "demo", kind: "skill" as const }, adapterId: "claude-code", target: dest };
    const canonicalPendingTarget = join(canonicalPath(dirname(dest)), "demo");
    expect(canonicalPendingTarget).toBe(join(canonicalPath(realClaude), "skills", "demo"));
    expect(trustedSkillDestination(adapters, s, "user", "demo", "claude-code", dest)).toBe(true);
    expect(trustedDestination(entry, ctx)).toBe(true);
    expect(trustedDestination({ ...entry, target: canonicalPendingTarget }, ctx)).toBe(true);
    expect(isRegisteredSkillTarget(adapters, s, "user", dest)).toBe(true);
    expect(isRegisteredSkillTarget(adapters, s, "user", canonicalPendingTarget)).toBe(true);
    // A real external directory is not a registered child, and a different leaf name cannot alias into one.
    expect(trustedDestination({ ...entry, target: external }, ctx)).toBe(false);
    expect(isRegisteredSkillTarget(adapters, s, "user", external)).toBe(false);
    const alias = join(home, ".claude", "skills", "alias");
    symlinkSync(external, alias, "dir");
    expect(trustedDestination({ ...entry, target: alias }, ctx)).toBe(false);
    // Missing suffix below a symlinked adapter root canonicalizes the existing parent and keeps the leaf.
    const realCursor = join(root, "dotfiles", "cursor");
    mkdirSync(realCursor, { recursive: true });
    symlinkSync(realCursor, join(home, ".cursor"), "dir");
    const future = join(home, ".cursor", "skills", "future");
    expect(trustedSkillDestination(adapters, s, "user", "future", "cursor", future)).toBe(true);
    expect(trustedSkillDestination(adapters, s, "user", "future", "cursor", join(canonicalPath(dirname(future)), "future"))).toBe(true);
  });

  it("trusts config destinations at their canonical parent plus exact leaf without following the leaf", () => {
    const root = mkdtempSync(join(tmpdir(), "trusted-config-leaf-"));
    const home = join(root, "home");
    const realCodex = join(root, "dotfiles", "codex");
    mkdirSync(home, { recursive: true });
    mkdirSync(realCodex, { recursive: true });
    symlinkSync(realCodex, join(home, ".codex"), "dir");
    const s = { home, projectRoot: join(root, "project") };
    const opts = { home, projectRoot: s.projectRoot };
    const site = adapters.find((a) => a.id === "codex")!.config!("user", opts)!;
    const external = join(root, "config-target.toml");
    writeFileSync(external, "");
    symlinkSync(external, site.file, "file");
    const otherLeaf = join(realCodex, "other.toml");
    symlinkSync(external, otherLeaf, "file");
    const ctx = { adapters, surface: s, scope: "user" as const, lockAfter: lockWith({ targets: ["codex"] }) };
    const entry = { artifact: { name: "srv", kind: "mcp_server" as const }, adapterId: "codex", target: site.file };
    const canonicalPendingTarget = join(canonicalPath(dirname(site.file)), "config.toml");
    expect(canonicalPendingTarget).toBe(join(canonicalPath(realCodex), "config.toml"));
    expect(trustedConfigDestination(adapters, s, "user", "srv", "codex", site.file, null, ctx.lockAfter)).toBe(true);
    expect(trustedDestination(entry, ctx)).toBe(true);
    expect(trustedDestination({ ...entry, target: canonicalPendingTarget }, ctx)).toBe(true);
    // Following the leaf symlink would accept its referent or an alias with another leaf name; neither is the site.
    expect(trustedDestination({ ...entry, target: external }, ctx)).toBe(false);
    expect(trustedDestination({ ...entry, target: otherLeaf }, ctx)).toBe(false);
    expect(trustedConfigDestination(adapters, s, "user", "srv", "codex", external, null, ctx.lockAfter)).toBe(false);
  });

  it("validates pending parentDirs shape, order, root containment and target ancestry", () => {
    const s = surface();
    const target = join(s.home, ".agents", "skills", "demo");
    const parents = [{ path: join(s.home, ".agents"), created: true }, { path: join(s.home, ".agents", "skills"), created: false }];
    expect(validateParentDirs(parents, { surface: s, scope: "user", targets: [target] })).toEqual(parents);
    expect(parentDirsToRemove(parents)).toEqual([join(s.home, ".agents")]);
    const bad = (value: unknown, ctx = { surface: s, scope: "user" as const, targets: [target] }) => expect(() => validateParentDirs(value, ctx)).toThrow(RecordError);
    bad({});
    bad([{ path: join(s.home, ".agents"), created: "yes" }]);
    bad([{ path: join(s.home, ".agents"), created: true, extra: 1 }]);
    bad([{ path: join(s.home, ".agents", "skills"), created: true }, { path: join(s.home, ".agents"), created: true }]);
    bad([parents[0], parents[0]]);
    bad([{ path: join(s.home, ".outside"), created: true }]);
    bad([{ path: s.home, created: true }]);
    bad([{ path: `${s.home}/.agents/../outside`, created: true }]);
    bad([{ path: `${join(s.home, ".agents")}/`, created: true }]);
    bad([{ path: join(s.home, ".agents", "other"), created: true }]);
    bad([{ path: `${join(s.home, ".agents")}\0`, created: true }]);
  });

  it("refuses project parentDirs outside the project root", () => {
    const s = surface();
    const target = join(s.projectRoot, ".agents", "skills", "demo");
    expect(validateParentDirs([{ path: join(s.projectRoot, ".agents"), created: true }, { path: join(s.projectRoot, ".agents", "skills"), created: true }], { surface: s, scope: "project", targets: [target] })).toHaveLength(2);
    expect(() => validateParentDirs([{ path: join(s.home, ".agents"), created: true }], { surface: s, scope: "project", targets: [target] })).toThrow(RecordError);
    expect(() => validateParentDirs([{ path: join(s.projectRoot, ".claude"), created: true }], { surface: s, scope: "project", targets: [target] })).toThrow(RecordError);
  });
});


describe("Stage 2 state HMAC authentication and private keys (D7)", () => {
  const surfaces = () => {
    const root = mkdtempSync(join(tmpdir(), "auth-"));
    return { root, home: join(root, "home"), projectRoot: join(root, "project"), surface: { home: join(root, "home"), projectRoot: join(root, "project") } };
  };
  const claim = (siteFile: string, patch: Partial<ServerClaim> = {}): ServerClaim => ({ kind: "mcp_server", name: "srv", artifactDigest: DIGEST, adapterId: "codex", siteFile, expectedFragmentDigest: "c".repeat(64), state: "committed", at: AT, ...patch });
  const pendingState = (): UserState => {
    const lock: Lockfile = { version: 1, entries: [] };
    return {
      version: 1, records: [], serverClaims: [],
      pending: {
        version: 1, id: "123e4567-e89b-42d3-a456-426614174000", verb: "install", at: AT,
        artifact: { name: "demo", kind: "skill" }, lockBefore: lock, lockAfter: lock,
        recordsAfter: [{ target: TARGET, digest: DIGEST, state: "committed", at: AT }], claimsAfter: [], parentDirs: [], entries: [],
      },
    };
  };

  it("signs the whole user state, re-signs legacy unsigned user state on write, and refuses any tampered field", async () => {
    const s = surfaces();
    mkdirSync(join(s.home, ".installagents"), { recursive: true });
    writeFileSync(join(s.home, ".installagents", "state.json"), JSON.stringify({ version: 1, records: [{ target: TARGET, digest: DIGEST, state: "committed", at: AT }], legacyIntents: [{ target: "/old" }] }));
    const legacy = readTrustedState(s.surface, "user");
    expect(legacy.legacy).toBe(true);
    expect((legacy.state as UserState & { legacyIntents?: unknown[] }).legacyIntents).toEqual([{ target: "/old" }]);
    const signed = writeTrustedState(s.surface, "user", legacy.state);
    expect(signed.auth?.scope).toBe("user");
    expect(signed.auth?.projectRoot).toBeUndefined();
    expect(readTrustedState(s.surface, "user").legacy).toBe(false);
    const identity = resolveAuthIdentity(s.surface, "user");
    expect(signed.auth?.keyId).toBe(keyIdFor(readFileSync(identity.keyPath)));
    const base: UserState = { ...pendingState(), records: [{ target: TARGET, digest: DIGEST, state: "committed", at: AT }], serverClaims: [claim("/home/u/.codex/config.toml")], legacyIntents: [1] } as UserState;
    writeTrustedState(s.surface, "user", base);
    expect(readTrustedState(s.surface, "user").state.pending?.claimsAfter).toEqual([]);
    const path = join(s.home, ".installagents", "state.json");
    const mutate = (fn: (doc: Record<string, any>) => void) => {
      writeTrustedState(s.surface, "user", base);
      const doc = JSON.parse(readFileSync(path, "utf8")); fn(doc);
      writeFileSync(path, JSON.stringify(doc));
      expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedPendingError);
    };
    mutate((d) => { d.records[0].digest = "b".repeat(64); });
    mutate((d) => { d.serverClaims[0].expectedFragmentDigest = "d".repeat(64); });
    mutate((d) => { d.legacyIntents.push(2); });
    mutate((d) => { d.pending.recordsAfter[0].digest = "e".repeat(64); });
    mutate((d) => { d.pending.claimsAfter.push(claim("/home/u/.claude.json")); });
    mutate((d) => { d.pending.lockAfter = { version: 1, entries: [{ name: "x", kind: "skill", source: "local", ref: "/tmp/x", digest: DIGEST, licenseSource: "declared", targets: ["codex"], renderVersion: 1 }] }; });
    mutate((d) => { d.auth.mac = "0".repeat(64); });
    writeTrustedState(s.surface, "user", base);
    const doc = JSON.parse(readFileSync(path, "utf8")); doc.auth.projectRoot = "/elsewhere"; writeFileSync(path, JSON.stringify(doc));
    expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedPendingError);
    delete doc.pending; writeFileSync(path, JSON.stringify(doc));
    expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedProjectStateError);
  });

  it("refuses unsigned pending and malformed pending before trusting anything", () => {
    const s = surfaces();
    mkdirSync(join(s.home, ".installagents"), { recursive: true });
    const path = join(s.home, ".installagents", "state.json");
    writeFileSync(path, JSON.stringify(pendingState()));
    expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedPendingError);
    writeFileSync(path, JSON.stringify({ ...pendingState(), pending: { id: "broken" } }));
    expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedPendingError);
    writeFileSync(path, JSON.stringify({ ...pendingState(), auth: { version: 2 } }));
    expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedPendingError);
  });

  it("stores project state under the canonical project root signed with a separate project key outside the project", () => {
    const s = surfaces();
    mkdirSync(s.projectRoot, { recursive: true });
    const link = join(s.root, "project-link");
    symlinkSync(s.projectRoot, link);
    const surface = { home: s.home, projectRoot: link };
    const identity = resolveAuthIdentity(surface, "project");
    const canonicalRoot = realpathSync(s.projectRoot);
    expect(identity.authScope).toBe("project");
    expect(identity.shared).toBe(false);
    expect(identity.projectRoot).toBe(canonicalRoot);
    expect(identity.stateRoot).toBe(join(canonicalRoot, ".installagents"));
    const signed = writeTrustedState(surface, "project", { version: 1, records: [], serverClaims: [claim(join(canonicalRoot, ".codex", "config.toml"))] });
    expect(identity.keyPath).toBe(join(realpathSync(s.home), ".installagents", "keys", `project-${createHash("sha256").update(canonicalRoot).digest("hex")}.key`));
    expect(signed.auth).toMatchObject({ version: 1, alg: "hmac-sha256", scope: "project", projectRoot: canonicalRoot });
    expect(signed.auth?.keyId).toBe(keyIdFor(readFileSync(identity.keyPath)));
    const keyInfo = lstatSync(identity.keyPath);
    expect(keyInfo.isFile()).toBe(true);
    expect(keyInfo.size).toBe(32);
    expect(keyInfo.mode & 0o777).toBe(0o600);
    expect(lstatSync(join(realpathSync(s.home), ".installagents", "keys")).mode & 0o777).toBe(0o700);
    expect(readdirSync(join(realpathSync(s.home), ".installagents", "keys"))).toEqual([`project-${createHash("sha256").update(canonicalRoot).digest("hex")}.key`]);
    expect(signed).not.toHaveProperty("pending");
    expect(readTrustedState(surface, "project").state.serverClaims).toEqual(signed.serverClaims);
    const raw = join(canonicalRoot, ".installagents", "state.json");
    const doc = JSON.parse(readFileSync(raw, "utf8"));
    doc.records.push({ target: TARGET, digest: DIGEST, state: "committed", at: AT });
    writeFileSync(raw, JSON.stringify(doc));
    expect(() => readTrustedState(surface, "project")).toThrow(UntrustedProjectStateError);
    writeFileSync(raw, JSON.stringify({ version: 1, records: [{ target: TARGET, digest: DIGEST, state: "committed", at: AT }] }));
    expect(() => readTrustedState(surface, "project")).toThrow(UntrustedProjectStateError);
    expect(JSON.parse(readFileSync(raw, "utf8")).records).toHaveLength(1);
  });

  it("never regenerates a missing, wrong-size, or symlinked key and reports invalid keys sharply", () => {
    const s = surfaces();
    const identity = resolveAuthIdentity(s.surface, "project");
    const key = ensureAuthKey(identity);
    expect(key).toHaveLength(32);
    writeTrustedState(s.surface, "project", { version: 1, records: [] });
    writeFileSync(identity.keyPath, Buffer.alloc(31));
    const before = readFileSync(identity.keyPath);
    expect(() => readTrustedState(s.surface, "project")).toThrow(InvalidAuthKeyError);
    expect(() => ensureAuthKey(identity)).toThrow(InvalidAuthKeyError);
    expect(readFileSync(identity.keyPath).equals(before)).toBe(true);
    chmodSync(identity.keyPath, 0o600);
    writeFileSync(identity.keyPath, Buffer.alloc(32, 7));
    const wrong = readFileSync(identity.keyPath);
    expect(() => readTrustedState(s.surface, "project")).toThrow(UntrustedProjectStateError);
    expect(ensureAuthKey(identity).equals(wrong)).toBe(true);
    expect(readFileSync(identity.keyPath).equals(wrong)).toBe(true);
    const other = join(s.root, "other.key");
    writeFileSync(other, Buffer.alloc(32, 9), { mode: 0o600 });
    const linkDir = surfaces();
    const linked = resolveAuthIdentity(linkDir.surface, "project");
    mkdirSync(join(linkDir.home, ".installagents", "keys"), { recursive: true, mode: 0o700 });
    symlinkSync(other, linked.keyPath);
    expect(() => ensureAuthKey(linked)).toThrow(InvalidAuthKeyError);
    expect(lstatSync(linked.keyPath).isSymbolicLink()).toBe(true);
    expect(readFileSync(other)).toEqual(Buffer.alloc(32, 9));
  });

  it("never creates a new key from a missing key when the signed state already exists", () => {
    const s = surfaces();
    writeTrustedState(s.surface, "project", { version: 1, records: [] });
    const identity = resolveAuthIdentity(s.surface, "project");
    rmSync(identity.keyPath);
    const signedPath = join(identity.stateRoot, "state.json");
    const signedBefore = readFileSync(signedPath);
    expect(() => readTrustedState(s.surface, "project")).toThrow(InvalidAuthKeyError);
    expect(() => ensureAuthKey(identity)).toThrow(InvalidAuthKeyError);
    expect(() => assertAuthKeyAccessible(identity)).toThrow(InvalidAuthKeyError);
    expect(() => writeTrustedState(s.surface, "project", { version: 1, records: [] })).toThrow(InvalidAuthKeyError);
    expect(existsSync(identity.keyPath)).toBe(false);
    expect(readFileSync(signedPath).equals(signedBefore)).toBe(true);
  });

  it("refuses signed pending journal events outside the journal contract before recovery", () => {
    const s = surfaces();
    const base = pendingState();
    const id = base.pending!.id;
    const committed: UserState = {
      ...base,
      pending: {
        ...base.pending!, committedAt: AT,
        journalEvent: {
          tx: id,
          event: { v: 1, at: AT, verb: "install", name: "demo", scope: "user", by: "cli", result: "ok", targets: ["codex"], tx: id },
        },
      },
    };
    for (const mutate of [
      (event: Record<string, unknown>) => { event.targets = ["../escape"]; },
      (event: Record<string, unknown>) => { event.source = "not a source"; },
      (event: Record<string, unknown>) => { event.digest = "XYZ"; },
    ]) {
      const doc = JSON.parse(JSON.stringify(committed)) as UserState;
      mutate(doc.pending!.journalEvent!.event as unknown as Record<string, unknown>);
      writeTrustedState(s.surface, "user", doc);
      const path = join(s.home, ".installagents", "state.json");
      const before = readFileSync(path, "utf8");
      expect(() => readTrustedState(s.surface, "user")).toThrow(UntrustedPendingError);
      expect(readFileSync(path, "utf8")).toBe(before);
    }
  });

  it("refuses a missing key or readonly HOME before any project mutation when HOME is not writable", () => {
    const s = surfaces();
    mkdirSync(s.home, { recursive: true });
    chmodSync(s.home, 0o500);
    try {
      const identity = resolveAuthIdentity(s.surface, "project");
      expect(() => assertAuthKeyAccessible(identity)).toThrow(AuthKeyUnavailableError);
      expect(() => ensureAuthKey(identity)).toThrow(AuthKeyUnavailableError);
      expect(existsSync(s.projectRoot)).toBe(false);
      expect(() => writeTrustedState(s.surface, "project", { version: 1, records: [] })).toThrow(AuthKeyUnavailableError);
      expect(existsSync(s.projectRoot)).toBe(false);
    } finally { chmodSync(s.home, 0o700); }
  });

  it("canonicalizes home===projectRoot and a project .installagents symlink to one user-private identity and state", () => {
    const same = surfaces();
    const shared = { home: same.root, projectRoot: same.root };
    for (const scope of ["user", "project"] as const) {
      const identity = resolveAuthIdentity(shared, scope);
      expect(identity).toMatchObject({ authScope: "user", shared: true, stateRoot: join(realpathSync(same.root), ".installagents"), keyPath: join(realpathSync(same.root), ".installagents", "keys", "user.key") });
    }
    const signed = writeTrustedState(shared, "project", { version: 1, records: [], serverClaims: [claim(join(realpathSync(same.root), ".codex", "config.toml"))] });
    expect(signed.auth?.scope).toBe("user");
    expect(signed.auth?.projectRoot).toBeUndefined();
    expect(existsSync(join(realpathSync(same.root), ".installagents", "state.json"))).toBe(true);
    expect(readdirSync(join(realpathSync(same.root), ".installagents", "keys"))).toEqual(["user.key"]);
    expect(readTrustedState(shared, "user").state.serverClaims).toHaveLength(1);
    expect(readTrustedState(shared, "project").state.auth?.scope).toBe("user");
    const alias = surfaces();
    mkdirSync(alias.home, { recursive: true }); mkdirSync(alias.projectRoot, { recursive: true });
    const userDir = join(alias.home, ".installagents");
    mkdirSync(userDir, { recursive: true });
    symlinkSync(userDir, join(alias.projectRoot, ".installagents"));
    for (const scope of ["user", "project"] as const) {
      const identity = resolveAuthIdentity(alias.surface, scope);
      expect(identity.shared).toBe(true);
      expect(identity.authScope).toBe("user");
      expect(identity.stateRoot).toBe(realpathSync(userDir));
    }
    writeTrustedState(alias.surface, "project", { version: 1, records: [], serverClaims: [claim(join(realpathSync(alias.projectRoot), ".codex", "config.toml"))] });
    expect(readTrustedState(alias.surface, "user").state.serverClaims).toHaveLength(1);
    expect(readTrustedState(alias.surface, "project").identity.shared).toBe(true);
    rmSync(userDir, { recursive: true, force: true });
    mkdirSync(userDir);
    writeFileSync(join(userDir, "state.json"), JSON.stringify({ version: 1, records: [{ target: TARGET, digest: DIGEST, state: "committed", at: AT }] }));
    expect(readTrustedState(alias.surface, "project").legacy).toBe(true);
    writeTrustedState(alias.surface, "project", readTrustedState(alias.surface, "project").state);
    expect(JSON.parse(readFileSync(join(userDir, "state.json"), "utf8")).auth.scope).toBe("user");
  });

  it("recognizes only reserved transaction slot names and surfaces new named refusals at exit 5", () => {
    expect(TX_SLOT.test(".installagents-tx-123e4567-e89b-42d3-a456-426614174000-s0")).toBe(true);
    for (const good of [".installagents-tx-123e4567-e89b-42d3-a456-426614174000-b12", ".installagents-tx-123e4567-e89b-42d3-a456-426614174000-r1", ".installagents-tx-123e4567-e89b-42d3-a456-426614174000-t003"]) expect(isTxSlotName(good)).toBe(true);
    for (const bad of [".installagents-tx-123e4567-e89b-42d3-a456-426614174000-x0", ".installagents-tx-notauuid-s0", ".installagents-tx-123e4567-e89b-42d3-a456-426614174000-s", ".installagents-tx-123e4567-e89b-42d3-a456-426614174000-s1234", "x.installagents-tx-123e4567-e89b-42d3-a456-426614174000-s0", ".installagents-tx-123e4567-e89b-42d3-a456-426614174000-s0/../x"]) expect(isTxSlotName(bad)).toBe(false);
    for (const error of [new AuthKeyUnavailableError("x"), new InvalidAuthKeyError("x"), new UntrustedProjectStateError("x"), new UntrustedPendingError("x"), new SharedRootClaimConflictError("x")]) {
      expect(exitFor(error)).toBe(EXIT.needsHuman);
      expect(isNamedError(error)).toBe(true);
    }
  });
});

describe("Stage 2 canonical shared-root destinations and private key preflight", () => {
  it("accepts canonical shared-root parentDirs under a symlinked home spelling for user recovery", () => {
    const root = mkdtempSync(join(tmpdir(), "auth-shared-alias-"));
    const realHome = join(root, "real"); mkdirSync(realHome, { recursive: true });
    const alias = join(root, "alias"); symlinkSync(realHome, alias);
    const canonicalHome = realpathSync(realHome);
    const target = join(canonicalHome, ".agents", "skills", "demo");
    const parents = [{ path: join(canonicalHome, ".agents"), created: true }, { path: join(canonicalHome, ".agents", "skills"), created: true }];
    expect(validateParentDirs(parents, { surface: { home: alias, projectRoot: alias }, scope: "user", targets: [target] })).toEqual(parents);
    const adaptersRoot = canonicalPath(adapters.find((a) => a.id === "codex")!.targets("user", { home: realHome, projectRoot: realHome })[0]!.base);
    expect(isRegisteredSkillTarget(adapters, { home: realHome, projectRoot: realHome }, "user", join(adaptersRoot, "demo"))).toBe(true);
    expect(isRegisteredSkillTarget(adapters, { home: alias, projectRoot: alias }, "user", join(canonicalHome, ".agents", "skills", "demo"))).toBe(true);
    expect(canonicalPath(alias)).toBe(canonicalHome);
  });

  it("maps an inaccessible keys ancestor to a named auth refusal before lock creation", () => {
    const root = mkdtempSync(join(tmpdir(), "auth-denied-"));
    const home = join(root, "home"); const projectRoot = join(root, "project");
    mkdirSync(home, { recursive: true }); mkdirSync(projectRoot, { recursive: true });
    const identity = resolveAuthIdentity({ home, projectRoot }, "project");
    mkdirSync(join(home, ".installagents"), { recursive: true });
    chmodSync(join(home, ".installagents"), 0o000);
    try {
      expect(() => assertAuthKeyAccessible(identity)).toThrow(InvalidAuthKeyError);
      expect(() => ensureAuthKey(identity)).toThrow(InvalidAuthKeyError);
      expect(existsSync(join(projectRoot, ".installagents"))).toBe(false);
    } finally { chmodSync(join(home, ".installagents"), 0o700); }
  });
});

describe("a project state link is reported, never followed", () => {
  const world = () => {
    const root = mkdtempSync(join(tmpdir(), "state-link-"));
    const home = join(root, "home");
    const projectRoot = join(root, "project");
    const victim = join(root, "victim");
    mkdirSync(home, { recursive: true });
    mkdirSync(projectRoot, { recursive: true });
    mkdirSync(victim, { recursive: true });
    return { root, home, projectRoot, victim, surface: { home, projectRoot } };
  };

  it("keeps the last component unresolved and names a linked .installagents", () => {
    const w = world();
    symlinkSync(w.victim, join(w.projectRoot, ".installagents"));
    const identity = resolveAuthIdentity(w.surface, "project");
    const root = join(canonicalPath(w.projectRoot), ".installagents");
    expect(identity.stateRoot).toBe(root);
    expect(projectStateLink(w.surface)).toBe(root);
    expect(() => readTrustedState(w.surface, "project")).toThrow(UntrustedProjectStateError);
    expect(() => readTrustedState(w.surface, "project")).toThrow(`refused: ${root} is a link and the hub does not follow a project's state link; remove it, or link .installagents to ~/.installagents`);
  });

  it("names an individually linked lock, state, journal or store", () => {
    const w = world();
    const root = join(canonicalPath(w.projectRoot), ".installagents");
    mkdirSync(root, { recursive: true });
    for (const name of ["lock.json", "state.json", "journal.jsonl", "store"]) {
      rmSync(join(root, name), { recursive: true, force: true });
      symlinkSync(join(w.victim, name), join(root, name));
      expect(projectStateLink(w.surface)).toBe(join(root, name));
      expect(() => readTrustedState(w.surface, "project")).toThrow(UntrustedProjectStateError);
      rmSync(join(root, name));
    }
    expect(projectStateLink(w.surface)).toBeNull();
  });

  it("names individually linked store paths and rotated journal generations", () => {
    const w = world();
    const root = join(canonicalPath(w.projectRoot), ".installagents");
    mkdirSync(join(root, "store"), { recursive: true });
    const names = ["store/blobs", "store/trees", "store/meta"];
    for (let generation = 1; generation <= 7; generation++) names.push(`journal.${generation}.jsonl`);
    for (const name of names) {
      const path = join(root, name);
      symlinkSync(join(w.victim, name.replaceAll("/", "-")), path);
      expect(projectStateLink(w.surface), name).toBe(path);
      expect(() => readTrustedState(w.surface, "project"), name).toThrow(UntrustedProjectStateError);
      rmSync(path);
    }
    expect(projectStateLink(w.surface)).toBeNull();
  });

  it("treats a link to ~/.installagents as the shared root, not a project link", () => {
    const w = world();
    mkdirSync(join(w.home, ".installagents"), { recursive: true });
    symlinkSync(join(w.home, ".installagents"), join(w.projectRoot, ".installagents"));
    const identity = resolveAuthIdentity(w.surface, "project");
    expect(identity.shared).toBe(true);
    expect(identity.authScope).toBe("user");
    expect(projectStateLink(w.surface)).toBeNull();
    expect(readTrustedState(w.surface, "project").identity.shared).toBe(true);
  });
});
