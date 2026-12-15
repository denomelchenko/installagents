import { describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Allowed, WRITE_VERBS, askDoor, authorizeCommand, writeAllowed, type WriteRequest } from "../src/authorise.js";
import { GrantError, canonical, readGrant, writeGrant, type Grant } from "../src/grant.js";

const request: WriteRequest = {
  verb: "install",
  name: "alpha",
  scope: "user",
  destinations: ["/home/u/.agents/skills/alpha", "/home/u/.claude/skills/alpha"],
  source: "/home/u/src/alpha",
  targets: ["openhands"],
};

const tempDir = (): string => mkdtempSync(join(tmpdir(), "grant-"));
const grantFor = (sources: string[], over: Partial<Grant> = {}): Grant => ({
  version: 1,
  sources,
  targets: ["codex"],
  operations: ["install", "update"],
  expiresAt: null,
  grantedAt: "2026-10-29T00:00:00.000Z",
  projectRoot: null,
  ...over,
});
const write = (source: string, targets: string[] = ["codex"], verb: WriteRequest["verb"] = "install"): WriteRequest => ({
  verb,
  name: "alpha",
  scope: "user",
  destinations: ["/h/.codex/skills/alpha"],
  source,
  targets,
});

// D-148: readGrant dedupes a hand-edited duplicate targets/operations on read.
  it("dedupes hand-edited duplicate grant targets and operations (D-148)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-grant-"));
    const path = join(dir, "grant.json");
    writeFileSync(path, JSON.stringify({ version: 1, sources: [dir], targets: ["codex", "codex"], operations: ["install", "install"], expiresAt: null, grantedAt: "2026-01-01T00:00:00.000Z", projectRoot: null }));
    const grant = readGrant(path);
    expect(grant?.targets).toEqual(["codex"]);
    expect(grant?.operations).toEqual(["install"]);
  });
  // D-154: canonical-equivalent sources dedupe after canonicalising, grant bytes untouched.
  it("dedupes canonical-equivalent grant sources (D-154)", () => {
    const dir = mkdtempSync(join(tmpdir(), "ia-grant-"));
    const path = join(dir, "grant.json");
    writeFileSync(path, JSON.stringify({ version: 1, sources: [dir, dir + "/"], targets: ["codex"], operations: ["install"], expiresAt: null, grantedAt: "2026-01-01T00:00:00.000Z", projectRoot: null }));
    const before = readFileSync(path, "utf8");
    expect(readGrant(path)?.sources).toEqual([canonical(dir)]);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

describe("askDoor", () => {
  it("refuses a write the call did not confirm, and names what would change", () => {
    const answer = askDoor(request, { confirmed: false });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("not-confirmed");
    expect(answer.preview.destinations).toEqual(request.destinations);
    expect(answer.preview.name).toBe("alpha");
  });
  it("allows a confirmed write and says what allowed it", () => {
    const answer = askDoor(request, { confirmed: true });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    expect(answer.by).toBe("confirmation");
  });
  it("lists every writing verb in the order the usage line names them", () => {
    expect([...WRITE_VERBS]).toEqual(["install", "remove", "repair", "update", "prune"]);
  });
  it("mints an answer only through the door", () => {
    const answer = askDoor(request, { confirmed: true });
    expect(answer.allowed).toBe(true);
    // The guard is the compiler: make the constructor public and this directive becomes unused,
    // which fails `pnpm typecheck`. The runtime tail only keeps the case from being empty.
    // @ts-expect-error -- a private constructor cannot be called from outside the module
    const forged = (): Allowed => new Allowed("confirmation", request);
    expect(forged).not.toBe(answer);
  });

  // S1.11: `Allowed` was minted and read by nobody. The true claim is narrower than the old one:
  // `writeAllowed` is the one way a write that goes through it can be built, and its argument is the
  // answer — a refusal, or a request that never met the door, has nothing it may pass. A verb that
  // calls `rmSync` itself bypasses all of this and compiles; only review and the tests catch that.
  it("lets nothing but the door's answer start a write", () => {
    const answer = askDoor(request, { confirmed: true });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    // The answer carries the preview it was asked about, which is what a surface renders (S1.5).
    expect(answer.preview).toEqual(request);
    expect(writeAllowed(answer, (allowed) => allowed.preview.name)).toBe("alpha");

    const refusal = askDoor(request, { confirmed: false, grant: null });
    // @ts-expect-error -- a refusal is not an answer: only `Allowed` reaches a write
    const refusedWrite = (): number => writeAllowed(refusal, () => 0);
    // @ts-expect-error -- a request is not an answer either: nobody has allowed it
    const unaskedWrite = (): number => writeAllowed(request, () => 0);
    expect(refusal.allowed).toBe(false);
    expect(refusedWrite).toBeTypeOf("function");
    expect(unaskedWrite).toBeTypeOf("function");
  });
});

// S1.14: the command is only a fix if `authorize` would run it. It requires an existing *directory*
// as its source, so a path that is a file, or is gone, has no command to print.
describe("authorizeCommand", () => {
  it("mints a command only for a source authorize would accept", () => {
    const dir = tempDir();
    const file = join(dir, "not-a-directory");
    writeFileSync(file, "x");
    expect(authorizeCommand({ ...request, source: dir })).toContain(`--source ${dir} `);
    expect(authorizeCommand({ ...request, source: file })).toBeNull();
    expect(authorizeCommand({ ...request, source: join(dir, "gone") })).toBeNull();
  });

  // A project grant is filed under the directory `authorize` runs in, so a project-scope line that
  // named no project would grant whatever checkout the person happens to be in.
  it("moves a project-scope command to its project, and none at all without one", () => {
    const source = tempDir();
    const project = tempDir();
    const command = authorizeCommand({ ...request, source, scope: "project" }, { projectRoot: project });
    // `shellWord` quotes only what the shell would split, so a plain temp path stays bare.
    expect(command).toBe(`cd ${canonical(project)} && installagents authorize --source ${source} --targets openhands --operations install --scope project`);
    expect(authorizeCommand({ ...request, source, scope: "project" })).toBeNull();
  });
});

describe("askDoor with a grant", () => {
  it("covers an unconfirmed write on all four axes", () => {
    const source = tempDir();
    const answer = askDoor(write(source), { confirmed: false, grant: grantFor([source]) });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    expect(answer.by).toBe("grant");
  });
  it("names the source axis when the source is outside every granted root", () => {
    const source = tempDir();
    const outside = tempDir();
    const answer = askDoor(write(outside), { confirmed: false, grant: grantFor([source]) });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("grant-source");
    expect(answer.detail).toContain(outside);
  });
  it("names the target axis when a harness is not granted", () => {
    const source = tempDir();
    const answer = askDoor(write(source, ["openhands"]), { confirmed: false, grant: grantFor([source]) });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("grant-target");
    expect(answer.detail).toContain("openhands");
  });
  it("names the operation axis when the verb is not granted", () => {
    const source = tempDir();
    const answer = askDoor(write(source, ["codex"], "remove"), { confirmed: false, grant: grantFor([source]) });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("grant-operation");
    expect(answer.detail).toContain("remove");
  });
  it("names the expiry axis, before it judges the bytes", () => {
    const source = tempDir();
    const outside = tempDir();
    const expired = grantFor([source], { expiresAt: "2000-01-01T00:00:00.000Z" });
    const answer = askDoor(write(outside), { confirmed: false, grant: expired });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("grant-expired");
    expect(answer.detail).toContain("2000-01-01");
  });
  it("a confirmation still works with an expired grant, because it is the floor", () => {
    const source = tempDir();
    const expired = grantFor([source], { expiresAt: "2000-01-01T00:00:00.000Z" });
    const answer = askDoor(write(source), { confirmed: true, grant: expired });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    expect(answer.by).toBe("confirmation");
  });
  it("refuses a grant file it cannot read, and a version or verb it does not know", () => {
    const path = join(tempDir(), "grant.json");
    writeFileSync(path, "{");
    expect(() => readGrant(path)).toThrow(GrantError);
    expect(() => readGrant(path)).toThrow(/cannot read the grant/);
    writeFileSync(path, JSON.stringify({ ...grantFor(["/a"]), version: 2 }));
    expect(() => readGrant(path)).toThrow(/cannot read the grant/);
    writeGrant(path, grantFor(["/a"]));
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    writeFileSync(path, JSON.stringify({ ...raw, operations: ["fly"] }));
    expect(() => readGrant(path)).toThrow(/cannot read the grant/);
  });
  // The old `.tmp` assertion is gone: the pre-change code never created a `.tmp` name, so the filter
  // answered `[]` whatever the writer did. `store.test.ts` now carries that property as a case that can
  // fail; what is left here is the one thing this case really checks.
  it("writes the grant whole", () => {
    const dir = tempDir();
    const path = join(dir, "grant.json");
    writeGrant(path, grantFor(["/work/skills"]));
    expect(JSON.parse(readFileSync(path, "utf8")).sources).toEqual(["/work/skills"]);
  });
  it("canonicalises a source, so a symlink cannot smuggle a write out of the granted root", () => {
    const target = tempDir();
    const link = join(tempDir(), "link");
    symlinkSync(target, link);
    expect(canonical(link)).toBe(canonical(target));
    const path = join(tempDir(), "grant.json");
    writeGrant(path, grantFor([link]));
    expect(readGrant(path)?.sources).toEqual([canonical(target)]);
  });

  it("reports a grant it cannot read as that, not as bad JSON", () => {
    const path = join(tempDir(), "grant.json");
    writeGrant(path, grantFor(["/work/skills"]));
    chmodSync(path, 0o000);
    expect(() => readGrant(path)).toThrow(GrantError);
    expect(() => readGrant(path)).toThrow(/EACCES/);
    chmodSync(path, 0o600);
  });

  it("refuses a bare date as an expiry, because Date.parse reads it as 00:00 UTC", () => {
    const file = join(tempDir(), "grant.json");
    writeGrant(file, grantFor(["/home/u/src/alpha"], { expiresAt: "2026-11-01" }));
    expect(() => readGrant(file)).toThrowError(/ISO 8601 instant/);
  });
});

describe("readGrant on an unreadable parent (D-155)", () => {
  it("names EACCES from the parent instead of answering absent", () => {
    const dir = tempDir();
    mkdirSync(join(dir, "sub"), { recursive: true });
    chmodSync(dir, 0o000);
    try {
      expect(() => readGrant(join(dir, "sub", "grant.json"))).toThrow(GrantError);
      expect(() => readGrant(join(dir, "sub", "grant.json"))).toThrow(/EACCES/);
    } finally { chmodSync(dir, 0o700); }
  });
});
