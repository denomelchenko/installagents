import { describe, expect, it } from "vitest";
import { mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { Allowed, WRITE_VERBS, askDoor, previewLines, refusalLinesFor, writeAllowed, type WriteRequest } from "../src/authorise.js";
import {
  canonical, defaultRun, formatOsApprovalText, osDialogCommand, requestOsApproval, runOsApproval,
  type OsApprovalDecision, type OsApprovalRequest, type OsCommandResult, type OsCommandRunner,
} from "../src/approval.js";

const request: WriteRequest = {
  verb: "install",
  name: "alpha",
  scope: "user",
  destinations: ["/home/u/.agents/skills/alpha", "/home/u/.claude/skills/alpha"],
  source: "/home/u/src/alpha",
  targets: ["openhands"],
};

const approval: OsApprovalRequest = {
  verb: "install",
  name: "alpha",
  scope: "user",
  digest: "a".repeat(64),
  summary: "install skill alpha in user",
  detail: ["/home/u/.agents/skills/alpha (12 bytes)", "/home/u/.claude/skills/alpha (12 bytes)"],
};

describe("askDoor", () => {
  it("refuses a write the call did not approve, and names what would change", () => {
    const answer = askDoor(request, { approved: false });
    expect(answer.allowed).toBe(false);
    if (answer.allowed) return;
    expect(answer.reason).toBe("not-confirmed");
    expect(answer.preview.destinations).toEqual(request.destinations);
    expect(answer.preview.name).toBe("alpha");
  });

  it("allows an approved write and carries the preview", () => {
    const answer = askDoor(request, { approved: true });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    expect(answer.preview).toEqual(request);
    expect(answer).not.toHaveProperty("by");
  });

  it("lists every writing verb in the order the usage line names them", () => {
    expect([...WRITE_VERBS]).toEqual(["install", "remove", "repair", "update", "prune"]);
  });

  it("mints an answer only through the door", () => {
    const answer = askDoor(request, { approved: true });
    expect(answer.allowed).toBe(true);
    // The guard is the compiler: make the constructor public and this directive becomes unused,
    // which fails `pnpm typecheck`. The runtime tail only keeps the case from being empty.
    // @ts-expect-error -- a private constructor cannot be called from outside the module
    const forged = (): Allowed => new Allowed(request);
    expect(forged).not.toBe(answer);
  });

  // S1.11: `Allowed` was minted and read by nobody. The true claim is narrower than the old one:
  // `writeAllowed` is the one way a write that goes through it can be built, and its argument is the
  // answer — a refusal, or a request that never met the door, has nothing it may pass. A verb that
  // calls `rmSync` itself bypasses all of this and compiles; only review and the tests catch that.
  it("lets nothing but the door's answer start a write", () => {
    const answer = askDoor(request, { approved: true });
    expect(answer.allowed).toBe(true);
    if (!answer.allowed) return;
    expect(answer.preview).toEqual(request);
    expect(writeAllowed(answer, (allowed) => allowed.preview.name)).toBe("alpha");

    const refusal = askDoor(request, { approved: false });
    // @ts-expect-error -- a refusal is not an answer: only `Allowed` reaches a write
    const refusedWrite = (): number => writeAllowed(refusal, () => 0);
    // @ts-expect-error -- a request is not an answer either: nobody has allowed it
    const unaskedWrite = (): number => writeAllowed(request, () => 0);
    expect(refusal.allowed).toBe(false);
    expect(refusedWrite).toBeTypeOf("function");
    expect(unaskedWrite).toBeTypeOf("function");
  });

  it("renders only the nothing sentence on refusal, with no grant or authorize tail", () => {
    const refused = askDoor(request, { approved: false });
    if (refused.allowed) throw new Error("expected a refusal");
    const sentence = "nothing was written; the lock is /home/u/.installagents/lock.json. rerun with --confirm to write";
    const lines = refusalLinesFor(refused, sentence);
    expect(lines).toEqual([sentence]);
    expect(lines.join("\n")).not.toMatch(/grant|authorize|authorised/);
  });
});

describe("previewLines", () => {
  it("escapes ESC and a newline in a manifest launch so they cannot forge a preview line", () => {
    const lines = previewLines({ ...request, command: "node", args: ["a\u001b[2K\nforged"], env: [] });
    expect(lines.join("\n")).not.toContain("\u001b");
    expect(lines).toContain("  arg a\\u001b[2K\\u000aforged");
    expect(lines).toContain("  command node");
  });
});

describe("previewLines names executable files (D-46)", () => {
  it("marks each executable file and escapes its name", () => {
    const tree = { digest: "d", files: [
      { path: "SKILL.md", mode: "file" as const, size: 7 },
      { path: "run\u202e.sh", mode: "file" as const, size: 3, executable: true as const },
    ] };
    const lines = previewLines({ ...request, tree });
    expect(lines).toContain("  SKILL.md (7 bytes)");
    expect(lines).toContain("  run\\u202e.sh (3 bytes, executable)");
  });
});

describe("canonical", () => {
  it("resolves an existing symlink to its target and resolves a path that does not exist yet", () => {
    const target = mkdtempSync(join(tmpdir(), "approval-"));
    const link = join(mkdtempSync(join(tmpdir(), "approval-")), "link");
    symlinkSync(target, link);
    expect(canonical(link)).toBe(canonical(target));
    expect(canonical(join(target, "missing", "..", "x"))).toBe(join(target, "x"));
  });
});

describe("formatOsApprovalText", () => {
  it("shows the concise summary, scope, the full plan digest and bounded details", () => {
    const text = formatOsApprovalText(approval);
    expect(text).toContain("install skill alpha in user");
    expect(text).toContain("scope: user");
    expect(text).toContain(`plan digest: ${approval.digest}`);
    expect(text).toContain("  /home/u/.agents/skills/alpha (12 bytes)");
    expect(text).toContain("  /home/u/.claude/skills/alpha (12 bytes)");
    expect(text.length).toBeLessThanOrEqual(1800);
  });

  it("cleans control characters, collapses whitespace and drops blank details", () => {
    const text = formatOsApprovalText({
      ...approval,
      summary: "install\u0007 skill\n  alpha",
      detail: ["\t", "  path\u0000 one  ", "path\\two"],
    });
    expect(text.split("\n")).toEqual([
      "install skill alpha",
      "scope: user",
      `plan digest: ${approval.digest}`,
      "  path one",
      "  path\\two",
    ]);
  });

  it("bounds the whole dialog text and documents the cut with an ellipsis", () => {
    const fromDetails = formatOsApprovalText({ ...approval, detail: Array.from({ length: 100 }, (_, i) => `file-${i} ${"x".repeat(60)}`) });
    expect(fromDetails.length).toBeLessThanOrEqual(1800);
    expect(fromDetails.split("\n").at(-1)).toBe("  ...");
    expect(fromDetails).toContain(`plan digest: ${approval.digest}`);

    const fromSummary = formatOsApprovalText({ ...approval, summary: "s".repeat(3000) });
    expect(fromSummary.length).toBeLessThanOrEqual(1800);
    expect(fromSummary.split("\n")[0]).toBe(`${"s".repeat(497)}...`);
    expect(fromSummary.split("\n")[0]).toHaveLength(500);
    expect(fromSummary).toContain(`plan digest: ${approval.digest}`);
  });

  it("strips bidi controls, isolates and C1 controls from caller-controlled paths", () => {
    const text = formatOsApprovalText({
      ...approval,
      summary: "install‮⁦ alpha؜‏",
      detail: ["⁩/home/‪ hidden"],
    });
    expect(text).not.toMatch(/[\u0080-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/);
    expect(text).toContain("install alpha");
    expect(text).toContain("  /home/ hidden");
  });

  it("shows the launch verbatim, with control and bidi characters escaped", () => {
    const text = formatOsApprovalText({
      ...approval,
      launch: [{ command: "/bin/sh", args: ["-c", "a\nb\u202ec"], env: { API_KEY: "s3cret" } }],
    });
    expect(text).toContain('will run: "/bin/sh" "-c" "a\\nb\\u202ec"');
    expect(text).toContain('with env: "API_KEY"');
    expect(text).not.toContain("s3cret");
  });

  it("escapes invisible and non-ASCII launch characters that a control-character filter passes", () => {
    const text = formatOsApprovalText({
      ...approval,
      launch: [{ command: "node", args: ["\u00a0\u00ad\u2060\u{e0001}\ufe0f<x>"] }],
    });
    expect(text).toContain('will run: "node" "\\u00a0\\u00ad\\u2060\\udb40\\udc01\\ufe0f\\u003cx>"');
  });

  it("prints one block per distinct launch with the scopes it applies to", () => {
    const server = { command: "node", args: ["server.js"], env: { TOKEN: "t" } };
    const text = formatOsApprovalText({
      ...approval,
      launch: [{ ...server, scope: "user" }, { ...server, scope: "project" }, { command: "node", args: ["server.js"], env: { OTHER: "o" }, scope: "user" }],
    });
    expect(text.match(/will run: "node" "server\.js"/g)).toHaveLength(2);
    expect(text).toContain('scope user, project will run: "node" "server.js"');
    expect(text).toContain('scope user will run: "node" "server.js"');
    expect(text).toContain('scope user, project with env: "TOKEN"');
  });
});

describe("essential approval lines", () => {
  it("shortens a long name in detail lines, keeps it in the summary and never clips destinations", () => {
    const longName = "n".repeat(128);
    const destinations = Array.from({ length: 8 }, (_, i) => `/home/u/.harness-${i}/skills/${longName}`);
    const request: OsApprovalRequest = {
      ...approval,
      name: longName,
      summary: `install skill ${longName} in user`,
      detail: [
        `source: /${"s".repeat(500)}/${longName}`,
        `destinations: ${destinations.join(", ")}`,
        "executable files: run.sh",
      ],
    };
    const text = formatOsApprovalText(request);
    expect(text.length).toBeLessThanOrEqual(1800);
    expect(text.split("\n")[0]).toContain(longName);
    expect(text).toMatch(/^  source: \/s+/m);
    expect(text).not.toContain(`  source: /${"s".repeat(500)}/${longName}`);
    const destinationsLine = text.split("\n").find((line) => line.startsWith("  destinations: "));
    expect(destinationsLine).toBeDefined();
    expect(destinationsLine!.slice("  destinations: ".length).split(", ")).toHaveLength(destinations.length);
    for (let i = 0; i < destinations.length; i++) expect(destinationsLine).toContain(`/home/u/.harness-${i}/skills/`);
    expect(text).toContain("  executable files: run.sh");
  });

  it("shows source, destinations and executable files when the launch is near the limit", async () => {
    const longName = "n".repeat(128);
    const request: OsApprovalRequest = {
      ...approval,
      name: longName,
      summary: `install skill ${longName} in user`,
      detail: [
        `source: /${"s".repeat(300)}/${longName}`,
        `destinations: /home/u/.agents/skills/${longName}, /home/u/.claude/skills/${longName}`,
        "executable files: run.sh",
      ],
      launch: [{ command: "node", args: ["-e", "x".repeat(970)] }],
    };
    let shown = 0;
    let text = "";
    const decision = await runOsApproval(request, {
      platform: "darwin",
      run: async (_command, args) => {
        shown += 1;
        text = args[2] ?? "";
        return { code: 0, stdout: "Approve" };
      },
    });
    expect(decision).toEqual({ approved: true });
    expect(shown).toBe(1);
    expect(text).toContain("source: ");
    expect(text).toContain("destinations: ");
    expect(text).toContain("executable files: run.sh");
    expect(text.length).toBeLessThanOrEqual(1800);
  });

  it("keeps force: true when the lines before it overflow", () => {
    const text = formatOsApprovalText({ ...approval, detail: [`targets: ${"t".repeat(1700)}`, "destinations: /a", "force: true", "scope user force: true"] });
    expect(text).toContain("  force: true");
    expect(text).toContain("  scope user force: true");
  });

  it("leaves a long source whole when only the other lines overflow", () => {
    const source = `source: /${"s".repeat(400)}`;
    const text = formatOsApprovalText({ ...approval, detail: [source, "destinations: /a", `replacement: ${"r".repeat(1500)}`] });
    expect(text).toContain(`  ${source}`);
    expect(text).toContain("  destinations: /a");
  });

  it("still opens a remove dialog whose destinations cannot fit", async () => {
    let shown = 0;
    const decision = await runOsApproval({ ...approval, verb: "remove", detail: [`destinations: ${"/d".repeat(1200)}`] }, {
      platform: "darwin",
      run: async () => { shown += 1; return { code: 0, stdout: "Approve" }; },
    });
    expect(decision).toEqual({ approved: true });
    expect(shown).toBe(1);
  });

  it("refuses with an error and opens no dialog when an essential line cannot fit", async () => {
    const destinations = Array.from({ length: 10 }, (_, i) => `/home/u/skills-${i}/${"d".repeat(120)}`).join(", ");
    const request: OsApprovalRequest = {
      ...approval,
      detail: [
        `source: /${"s".repeat(500)}`,
        `destinations: ${destinations}`,
        "executable files: run.sh",
      ],
      launch: [{ command: "node", args: ["-e", "x".repeat(970)] }],
    };
    let shown = 0;
    const decision = await runOsApproval(request, {
      platform: "darwin",
      run: async () => {
        shown += 1;
        return { code: 0, stdout: "Approve" };
      },
    });
    expect(decision).toMatchObject({ approved: false, reason: "error" });
    if (!decision.approved) expect(decision.detail).toContain("do not fit");
    expect(shown).toBe(0);
  });
});

describe("osDialogCommand", () => {
  const text = "install alpha; $(touch /tmp/x) && rm -rf / 'quoted' \"double\"";
  const seconds = (timeoutMs: number): string => String(Math.max(1, Math.ceil(timeoutMs / 1000)));

  it("builds an absolute osascript argv dialog on macOS with no shell and the text as one argv item", () => {
    const commands = osDialogCommand("darwin", text, 120_000);
    expect(commands).toHaveLength(1);
    const [command] = commands;
    expect(command!.kind).toBe("macos");
    expect(command!.command).toBe("/usr/bin/osascript");
    expect(isAbsolute(command!.command)).toBe(true);
    expect(command!.command).not.toMatch(/sh$/);
    expect(command!.args[0]).toBe("-e");
    expect(command!.args[1]).toContain('with title "installagents approval"');
    expect(command!.args[1]).toContain('buttons {"Cancel", "Approve"}');
    expect(command!.args[1]).toContain('default button "Cancel"');
    expect(command!.args[1]).toContain("cancel button \"Cancel\"");
    expect(command!.args[1]).toContain("giving up after secondsToWait");
    expect(command!.args[1]).toContain("on error number -128");
    expect(command!.args[1]).toContain('return "gaveup"');
    expect(command!.args[2]).toBe(text);
    expect(command!.args[3]).toBe("120");
    expect(command!.args).toHaveLength(4);
    expect(command!.args).not.toContain("-c");
  });

  it("tries absolute zenity then kdialog argv dialogs on Linux with the same text and timeout", () => {
    const commands = osDialogCommand("linux", text, 120_000);
    expect(commands.map((c) => [c.kind, c.command])).toEqual([
      ["zenity", "/usr/bin/zenity"],
      ["kdialog", "/usr/bin/kdialog"],
    ]);
    for (const command of commands) {
      expect(isAbsolute(command.command)).toBe(true);
      expect(command.args.some((arg) => arg === text || arg === `--text=${text}`)).toBe(true);
      expect(command.args).toContain("installagents approval");
      expect(command.args).not.toContain("-c");
    }
    const [zenity, kdialog] = commands;
    expect(zenity!.args).toContain("--question");
    expect(zenity!.args).toContain("--no-markup");
    expect(zenity!.args).toContain("--default-cancel");
    expect(zenity!.args).toContain("--timeout");
    expect(zenity!.args).toContain("120");
    expect(zenity!.args).toContain(`--text=${text}`);
    expect(kdialog!.args).toContain("--yesno");
    expect(kdialog!.args).toContain("Approve");
    expect(kdialog!.args).toContain("Cancel");
    expect(kdialog!.args).toContain("--default");
    expect(kdialog!.args).toContain("no");
  });

  it("rounds the timeout up to whole seconds with a minimum of one", () => {
    expect(osDialogCommand("darwin", text, 120_000)[0]!.args.at(-1)).toBe("120");
    expect(osDialogCommand("darwin", text, 1_500)[0]!.args.at(-1)).toBe("2");
    expect(osDialogCommand("darwin", text, 0)[0]!.args.at(-1)).toBe("1");
    expect(osDialogCommand("linux", text, 2_500)[0]!.args).toContain(seconds(2_500));
  });

  it("fails closed on unsupported platforms by naming no dialog", () => {
    expect(osDialogCommand("win32", text, 120_000)).toEqual([]);
    expect(osDialogCommand("freebsd", text, 120_000)).toEqual([]);
  });
});

describe("kdialog text", () => {
  it("doubles backslashes for kdialog only, because it unescapes its text", () => {
    const raw = String.raw`will run: "/bin/sh" "a\nb"`;
    const [zenity, kdialog] = osDialogCommand("linux", raw, 120_000);
    expect(zenity!.args).toContain(`--text=${raw}`);
    expect(kdialog!.args).toContain(String.raw`will run: "/bin/sh" "a\\nb"`);
  });
});

describe("launch refusal", () => {
  it("refuses without a dialog when the launch does not fit, and says why", async () => {
    let shown = 0;
    const decision = await runOsApproval(
      { ...approval, launch: [{ command: "x".repeat(2000) }] },
      { platform: "darwin", run: async () => { shown += 1; return { code: 0, stdout: "Approve" }; } },
    );
    expect(decision).toEqual({ approved: false, reason: "error", detail: "the launch command does not fit in the approval dialog" });
    expect(shown).toBe(0);
  });
});

describe("runOsApproval", () => {
  const fake = (result: OsCommandResult | ((command: string, args: readonly string[]) => OsCommandResult | Promise<OsCommandResult>)): {
    calls: { command: string; args: readonly string[]; timeoutMs: number }[];
    run: OsCommandRunner;
  } => {
    const calls: { command: string; args: readonly string[]; timeoutMs: number }[] = [];
    const run: OsCommandRunner = async (command, args, timeoutMs) => {
      calls.push({ command, args, timeoutMs });
      return typeof result === "function" ? result(command, args) : result;
    };
    return { calls, run };
  };

  const darwinResult = async (result: OsCommandResult): Promise<{ decision: OsApprovalDecision; calls: { command: string; args: readonly string[]; timeoutMs: number }[] }> => {
    const { calls, run } = fake(result);
    const decision = await runOsApproval(approval, { platform: "darwin", run });
    return { decision, calls };
  };

  const linuxResult = async (
    results: OsCommandResult[],
  ): Promise<{ decision: OsApprovalDecision; calls: { command: string; args: readonly string[]; timeoutMs: number }[] }> => {
    const calls: { command: string; args: readonly string[]; timeoutMs: number }[] = [];
    const run: OsCommandRunner = async (command, args, timeoutMs) => {
      calls.push({ command, args, timeoutMs });
      const next = results.shift();
      if (!next) throw new Error(`unexpected extra dialog: ${command}`);
      return next;
    };
    const decision = await runOsApproval(approval, { platform: "linux", env: { DISPLAY: ":0" }, run });
    return { decision, calls };
  };

  it("asks macOS with the default 120s timeout and approves only an explicit Approve", async () => {
    const { decision, calls } = await darwinResult({ code: 0, stdout: "Approve\n" });
    expect(decision).toEqual({ approved: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "/usr/bin/osascript", timeoutMs: 120_000 });
    expect(calls[0]!.args).toContain(formatOsApprovalText(approval));
    expect(calls[0]!.args).toContain("120");
  });

  it("treats any other macOS answer that exits 0 as cancelled", async () => {
    for (const stdout of ["cancel", "Cancel", ""]) {
      const { decision } = await darwinResult({ code: 0, stdout });
      expect(decision).toMatchObject({ approved: false, reason: "cancelled" });
    }
  });

  it("calls an osascript that exits 1 unavailable: a Cancel click exits 0", async () => {
    const { decision } = await darwinResult({ code: 1, stdout: "" });
    expect(decision).toMatchObject({ approved: false, reason: "unavailable" });
  });

  it("calls Linux with no display unavailable without spawning a dialog", async () => {
    let spawned = 0;
    const run: OsCommandRunner = async () => { spawned += 1; return { code: 1 }; };
    const decision = await runOsApproval(approval, { platform: "linux", env: {}, run });
    expect(decision).toMatchObject({ approved: false, reason: "unavailable", detail: "no display is visible to this process" });
    expect(spawned).toBe(0);
    await runOsApproval(approval, { platform: "linux", env: { WAYLAND_DISPLAY: "wayland-0" }, run });
    expect(spawned).toBe(1);
  });

  it("keeps a request too large to show an error, with or without a display", async () => {
    const huge = { ...approval, launch: [{ command: "x".repeat(2000) }] };
    const decision = await runOsApproval(huge, { platform: "linux", env: {}, run: async () => ({ code: 0 }) });
    expect(decision).toMatchObject({ approved: false, reason: "error" });
  });

  it("maps an AppleScript gave-up to timeout, half-closed never approves", async () => {
    for (const stdout of ["gaveup", "gave up", "gave  UP\n"]) {
      const { decision } = await darwinResult({ code: 0, stdout });
      expect(decision.approved).toBe(false);
      if (!decision.approved) {
        expect(decision.reason).toBe("timeout");
        expect(decision.detail).toContain("timed out");
      }
    }
  });

  it("maps runner timeout and error on macOS to denied decisions with detail", async () => {
    const timedOut = await darwinResult({ code: null, timedOut: true, stdout: "Approve" });
    expect(timedOut.decision).toMatchObject({ approved: false, reason: "timeout" });
    const errored = await darwinResult({ code: 2, stdout: "" });
    expect(errored.decision).toMatchObject({ approved: false, reason: "error" });
    if (!errored.decision.approved) expect(errored.decision.detail).toContain("osascript exited with code 2");
  });

  it("maps zenity exit codes: 0 approved, 1 cancelled, 5 timeout, other error", async () => {
    const approved = await linuxResult([{ code: 0 }]);
    expect(approved.decision).toEqual({ approved: true });
    expect(approved.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity"]);

    const cancelled = await linuxResult([{ code: 1 }]);
    expect(cancelled.decision).toMatchObject({ approved: false, reason: "cancelled" });
    expect(cancelled.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity"]);

    const timedOut = await linuxResult([{ code: 5 }]);
    expect(timedOut.decision).toMatchObject({ approved: false, reason: "timeout" });
    if (!timedOut.decision.approved) expect(timedOut.decision.detail).toContain("timed out");
    expect(timedOut.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity"]);

    const errored = await linuxResult([{ code: 2 }, { code: 2 }]);
    expect(errored.decision).toMatchObject({ approved: false, reason: "error" });
    if (!errored.decision.approved) expect(errored.decision.detail).toContain("kdialog exited with code 2");
    expect(errored.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity", "/usr/bin/kdialog"]);
  });

  it("falls back to kdialog when zenity is unavailable, cannot launch or cannot start its toolkit", async () => {
    const approved = await linuxResult([{ code: null, unavailable: true, detail: "ENOENT" }, { code: 0 }]);
    expect(approved.decision).toEqual({ approved: true });
    expect(approved.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity", "/usr/bin/kdialog"]);
    expect(approved.calls[1]!.args).toContain(formatOsApprovalText(approval));

    const cancelled = await linuxResult([{ code: null, unavailable: true, detail: "ENOENT" }, { code: 1 }]);
    expect(cancelled.decision).toMatchObject({ approved: false, reason: "cancelled" });

    const errored = await linuxResult([{ code: null, unavailable: true, detail: "ENOENT" }, { code: 2 }]);
    expect(errored.decision).toMatchObject({ approved: false, reason: "error" });
    if (!errored.decision.approved) expect(errored.decision.detail).toContain("kdialog exited with code 2");

    const eacces = await linuxResult([{ code: null, detail: "EACCES" }, { code: 0 }]);
    expect(eacces.decision).toEqual({ approved: true });
    expect(eacces.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity", "/usr/bin/kdialog"]);

    const startupFailure = await linuxResult([{ code: 127 }, { code: 0 }]);
    expect(startupFailure.decision).toEqual({ approved: true });
    expect(startupFailure.calls.map((c) => c.command)).toEqual(["/usr/bin/zenity", "/usr/bin/kdialog"]);

    const bothBroken = await linuxResult([{ code: 127 }, { code: null, unavailable: true, detail: "ENOENT" }]);
    expect(bothBroken.decision).toMatchObject({ approved: false, reason: "unavailable" });
    if (!bothBroken.decision.approved) expect(bothBroken.decision.detail).toContain("zenity exited with code 127");
  });

  it("denies with unavailable when no Linux dialog exists, including ENOENT on both", async () => {
    const { decision, calls } = await linuxResult([
      { code: null, unavailable: true, detail: "ENOENT" },
      { code: null, unavailable: true, detail: "ENOENT" },
    ]);
    expect(calls.map((c) => c.command)).toEqual(["/usr/bin/zenity", "/usr/bin/kdialog"]);
    expect(decision).toMatchObject({ approved: false, reason: "unavailable" });
    if (!decision.approved) expect(decision.detail).toBe("ENOENT");
  });

  it("fails closed on unsupported platforms without running any command", async () => {
    const { calls, run } = fake({ code: 0 });
    const decision = await runOsApproval(approval, { platform: "win32", run });
    expect(decision).toMatchObject({ approved: false, reason: "unavailable" });
    if (!decision.approved) expect(decision.detail).toContain("win32");
    expect(calls).toEqual([]);
  });

  it("fails closed as error when the runner throws, and never approves", async () => {
    const run: OsCommandRunner = async () => { throw new Error("boom"); };
    const decision = await runOsApproval(approval, { platform: "darwin", run });
    expect(decision).toEqual({ approved: false, reason: "error", detail: "boom" });
  });

  it("passes the configured timeout through to both dialog argv and runner", async () => {
    const { calls, run } = fake({ code: 0, stdout: "Approve" });
    const decision = await runOsApproval(approval, { platform: "darwin", run, timeoutMs: 2_500 });
    expect(decision).toEqual({ approved: true });
    expect(calls[0]).toMatchObject({ timeoutMs: 2_500 });
    expect(calls[0]!.args.at(-1)).toBe("3");
  });

  it("exposes no options or environment override on the production entrypoint", () => {
    expect(requestOsApproval.length).toBe(1);
    // @ts-expect-error -- production always asks the native OS; only runOsApproval accepts test seams
    const withOptions = (): Promise<OsApprovalDecision> => requestOsApproval(approval, { platform: "linux" });
    expect(withOptions).toBeTypeOf("function");
  });
});

describe("runOsApproval cancellation", () => {
  it("hands the signal to the dialog run and answers cancelled once it aborts", async () => {
    const abort = new AbortController();
    let seen: AbortSignal | undefined;
    const decision = await runOsApproval(approval, {
      platform: "darwin",
      signal: abort.signal,
      run: async (_command, _args, _timeoutMs, signal) => {
        seen = signal;
        abort.abort();
        return { code: 0, stdout: "Approve" };
      },
    });
    expect(seen).toBe(abort.signal);
    expect(decision).toEqual({ approved: false, reason: "cancelled" });
  });

  it("kills the dialog child when the caller aborts, so no dialog stays open", async () => {
    const abort = new AbortController();
    const started = Date.now();
    const pending = defaultRun("/bin/sleep", ["30"], 60_000, abort.signal);
    setTimeout(() => abort.abort(), 50);
    const result = await pending;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.code).toBeNull();
  });

  it("never starts a dialog for a request that is already cancelled", async () => {
    const abort = new AbortController();
    abort.abort();
    let shown = 0;
    const decision = await runOsApproval(approval, { platform: "darwin", signal: abort.signal, run: async () => { shown += 1; return { code: 0, stdout: "Approve" }; } });
    expect(decision).toEqual({ approved: false, reason: "cancelled" });
    expect(shown).toBe(0);
  });
});

describe("previewLines keeps non-ASCII paths readable", () => {
  it("escapes control characters in a path and leaves Cyrillic", () => {
    const [first] = previewLines({ verb: "install", name: "x", destinations: ["/home/Денис/\u001b[2K"] } as unknown as WriteRequest);
    expect(first).toBe("would install x into /home/Денис/\\u001b[2K");
  });
});
