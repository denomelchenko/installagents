import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { OsApprovalRequest } from "../src/approval.js";
import { readApprovalChannel, runTtyApproval, writeApprovalChannel } from "../src/terminal.js";

const request: OsApprovalRequest = {
  verb: "install",
  name: "alpha",
  scope: "user",
  digest: "a".repeat(64),
  summary: "install skill alpha in user",
  detail: ["targets: codex"],
};

function terminal(isTTY = true) {
  const input = Object.assign(new PassThrough(), { isTTY });
  const output = Object.assign(new PassThrough(), { isTTY });
  let shown = "";
  output.on("data", (chunk) => { shown += String(chunk); });
  return { input, output, shown: () => shown };
}

describe("runTtyApproval", () => {
  const answer = async (typed: string) => {
    const io = terminal();
    const decision = runTtyApproval(request, io);
    io.input.write(typed);
    return decision;
  };

  it("approves only the word approve", async () => {
    expect(await answer("approve\r")).toEqual({ approved: true });
    for (const typed of ["yes\r", "y\r", "\r", "APPROVE\r", "approved\r"]) {
      expect(await answer(typed), JSON.stringify(typed)).toMatchObject({ approved: false, reason: "cancelled" });
    }
  });

  it("denies on Ctrl-C, Ctrl-D and a closed input", async () => {
    expect(await answer("\u0003")).toMatchObject({ approved: false, reason: "cancelled" });
    expect(await answer("\u0004")).toMatchObject({ approved: false, reason: "cancelled" });
    const io = terminal();
    const decision = runTtyApproval(request, io);
    io.input.end();
    expect(await decision).toMatchObject({ approved: false, reason: "cancelled" });
  });

  it("denies when nobody answers in time", async () => {
    expect(await runTtyApproval(request, terminal(), 10)).toMatchObject({ approved: false, reason: "timeout" });
  });

  it("asks nothing when either stream is not a terminal", async () => {
    for (const side of ["input", "output"] as const) {
      const io = terminal();
      io[side].isTTY = false;
      io.input.write("approve\r");
      expect(await runTtyApproval(request, io)).toMatchObject({ approved: false, reason: "unavailable" });
      expect(io.shown()).toBe("");
    }
  });

  it("refuses a launch too long to read before the prompt, as the dialog does", async () => {
    const io = terminal();
    io.input.write("approve\r");
    const decision = await runTtyApproval({ ...request, launch: [{ command: "sh", args: ["-c", "x".repeat(2000)] }] }, io);
    expect(decision).toMatchObject({ approved: false, reason: "error" });
    expect(io.shown()).toBe("");
  });

  it("shows the request with control characters escaped, so it cannot rewrite the screen", async () => {
    const io = terminal();
    const decision = runTtyApproval({ ...request, summary: "install evil\u001b[2K", detail: ["source: /a\nscope: all\u202e"] }, io);
    io.input.write("\r");
    await decision;
    expect(io.shown()).toContain("install evil\\u001b[2K");
    expect(io.shown()).toContain("source: /a\\u000ascope: all\\u202e");
    expect(io.shown()).not.toContain("evil\u001b");
    expect(io.shown()).toContain(request.digest);
  });
});

describe("the approval setting", () => {
  const home = () => mkdtempSync(join(tmpdir(), "home-"));
  const file = (root: string) => join(root, ".installagents", "settings.json");

  it("is dialog until it is written, and is written owner-only", () => {
    const root = home();
    expect(readApprovalChannel(root)).toEqual({ channel: "dialog", damaged: false });
    writeApprovalChannel(root, "terminal");
    expect(readApprovalChannel(root)).toEqual({ channel: "terminal", damaged: false });
    expect(statSync(file(root)).mode & 0o777).toBe(0o600);
  });

  it("falls back to dialog on a damaged file or a link", () => {
    for (const body of ["{", "[]", "null", '{"approvals":"none"}']) {
      const root = home();
      mkdirSync(join(root, ".installagents"));
      writeFileSync(file(root), body);
      expect(readApprovalChannel(root), body).toEqual({ channel: "dialog", damaged: true });
    }
    const root = home();
    mkdirSync(join(root, ".installagents"));
    writeFileSync(join(root, "elsewhere.json"), '{"approvals":"terminal"}');
    symlinkSync(join(root, "elsewhere.json"), file(root));
    expect(readApprovalChannel(root)).toEqual({ channel: "dialog", damaged: true });
  });
});
