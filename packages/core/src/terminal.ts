import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { launchLines, MAX_LAUNCH, type OsApprovalDecision, type OsApprovalRequest } from "./approval.js";
import { previewSafe } from "./authorise.js";
import { StoreError, writePrivateAtomic } from "./store.js";

export type ApprovalChannel = "dialog" | "terminal";

const settingsFile = (home: string): string => join(home, ".installagents", "settings.json");

/** The user root only: a project can never choose how its own writes are approved. */
export function readApprovalChannel(home: string): { channel: ApprovalChannel; damaged: boolean } {
  const path = settingsFile(home);
  try {
    if (!lstatSync(path).isFile()) return { channel: "dialog", damaged: true };
    const value = (JSON.parse(readFileSync(path, "utf8")) as { approvals?: unknown } | null)?.approvals;
    if (value === "terminal" || value === "dialog") return { channel: value, damaged: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { channel: "dialog", damaged: false };
  }
  return { channel: "dialog", damaged: true };
}

export function writeApprovalChannel(home: string, channel: ApprovalChannel): void {
  const path = settingsFile(home);
  try {
    writePrivateAtomic(path, `${JSON.stringify({ approvals: channel })}\n`);
  } catch (error) {
    // A raw errno would leave the CLI as a stack trace instead of a sentence and exit 5.
    if (error instanceof StoreError) throw error;
    throw new StoreError(`cannot write the setting at ${path}: ${(error as Error).message}`);
  }
}

export interface TtyStreams {
  input: NodeJS.ReadableStream & { isTTY?: boolean };
  output: NodeJS.WritableStream & { isTTY?: boolean };
}

/** Ask in the terminal. Not a boundary: whatever can open a pseudo-terminal can type the answer. */
export function runTtyApproval(request: OsApprovalRequest, { input, output }: TtyStreams, timeoutMs = 120_000): Promise<OsApprovalDecision> {
  if (!input.isTTY || !output.isTTY) {
    return Promise.resolve({ approved: false, reason: "unavailable", detail: "stdin and stdout are not a terminal" });
  }
  const launch = launchLines(request.launch ?? []);
  // A longer command scrolls its start off the screen before the prompt is read.
  if (launch.join("\n").length > MAX_LAUNCH) {
    return Promise.resolve({ approved: false, reason: "error", detail: "the launch command is too long to check before approving" });
  }
  const text = [
    request.summary,
    ...launch,
    `scope: ${request.scope}`,
    `plan digest: ${request.digest}`,
    ...(request.detail ?? []).map((line) => `  ${line}`),
  ].map(previewSafe).join("\n");
  return new Promise((done) => {
    const lines = createInterface({ input, output });
    let settled = false;
    const finish = (decision: OsApprovalDecision): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      lines.close();
      done(decision);
    };
    const cancel = (): void => finish({ approved: false, reason: "cancelled" });
    const timer = setTimeout(() => finish({ approved: false, reason: "timeout", detail: "nobody answered in time" }), timeoutMs);
    // Ctrl-D and a closed input leave question() unanswered, so `close` must settle it.
    lines.on("close", cancel);
    lines.on("SIGINT", cancel);
    lines.question(`${text}\nType approve to continue; anything else cancels: `, (answer) => {
      if (answer.trim() === "approve") finish({ approved: true });
      else cancel();
    });
  });
}
