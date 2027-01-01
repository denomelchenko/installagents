import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Scope } from "./adapter.js";
import type { McpServer } from "./manifest.js";

/** Resolve a path the way comparisons resolve it: realpath when it exists, resolve otherwise. */
export function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

/** A lock's `ref` as a dialog names it: a relative one, from an older build, would resolve against the wrong directory. */
export const recordedSource = (ref: string): string => (isAbsolute(ref) ? canonical(ref) : ref);

export type ApprovalReason = "cancelled" | "timeout" | "unavailable" | "error";

/** One server launch a dialog names; `scope` labels its block when the caller knows the root. */
export type LaunchEntry = McpServer & { scope?: Scope };

export interface OsApprovalRequest {
  verb: "install" | "remove" | "repair" | "update" | "prune" | "export" | "approvals";
  name: string;
  scope: "user" | "project" | "all";
  digest: string;
  summary: string;
  detail?: readonly string[];
  launch?: readonly LaunchEntry[];
}

export type OsApprovalDecision =
  | { approved: true }
  | { approved: false; reason: ApprovalReason; detail?: string };

/** `signal` aborts when the caller stops waiting; a dialog still open then is closed. */
export type OsApprover = (request: OsApprovalRequest, signal?: AbortSignal) => Promise<OsApprovalDecision>;

export interface OsCommandResult {
  code: number | null;
  stdout?: string;
  timedOut?: boolean;
  unavailable?: boolean;
  detail?: string;
}

export type OsCommandRunner = (command: string, args: readonly string[], timeoutMs: number, signal?: AbortSignal) => Promise<OsCommandResult>;

export interface OsApprovalOptions {
  platform?: NodeJS.Platform;
  run?: OsCommandRunner;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Read only for DISPLAY and WAYLAND_DISPLAY; it can withhold a dialog, never approve. */
  env?: Readonly<Record<string, string | undefined>>;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TEXT = 1800;
export const MAX_LAUNCH = 1000; // summary (500), scope and digest must still fit under MAX_TEXT
const MAX_NAME = 40;
const SOURCE_WIDTHS = [Infinity, 300, 120]; // a source is clipped only when the essential lines do not fit whole
// A per-scope destinations line only repeats the combined one, so it is not essential.
const ESSENTIAL_DETAIL = /^(destinations|executable files|(scope \S+ )?source): |^(scope \S+ )?force: true$/;
const SOURCE_DETAIL = /^(scope \S+ )?source: /;

function cleanLine(value: string): string {
  return value.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, " ").replace(/\s+/g, " ").trim();
}

const quote = (value: string): string =>
  JSON.stringify(value).replace(/[^\x20-\x7e]|</g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);

/** The launch a harness will run, verbatim and escaped. Env values never appear, only their names. */
export function launchLines(launch: readonly LaunchEntry[]): string[] {
  const blocks = new Map<string, { lines: string[]; scopes: Scope[] }>();
  for (const server of launch) {
    const env = Object.keys(server.env ?? {});
    const lines = [
      `will run: ${[server.command, ...(server.args ?? [])].map(quote).join(" ")}`,
      ...(env.length ? [`with env: ${env.map(quote).join(", ")}`] : []),
    ];
    const key = lines.join("\n");
    const block = blocks.get(key) ?? { lines, scopes: [] };
    if (server.scope && !block.scopes.includes(server.scope)) block.scopes.push(server.scope);
    blocks.set(key, block);
  }
  return [...blocks.values()].flatMap(({ lines, scopes }) => {
    const label = scopes.length ? `scope ${scopes.join(", ")} ` : "";
    return lines.map((line) => `${label}${line}`);
  });
}

/** A server as a request names it: env keys only, so no request object carries an env value. */
export function launchEntry(server: McpServer, scope?: Scope): LaunchEntry {
  return { command: server.command, args: server.args, env: Object.fromEntries(Object.keys(server.env ?? {}).map((key) => [key, ""])), scope };
}

function clipName(name: string): string {
  return name.length > MAX_NAME ? `${name.slice(0, 20)}...${name.slice(-17)}` : name;
}

function middleClip(line: string, max: number): string {
  if (line.length <= max) return line;
  const keep = max - 3;
  const head = Math.ceil(keep / 2);
  return `${line.slice(0, head)}...${line.slice(-(keep - head))}`;
}

function cutDialogText(head: readonly string[], detail: readonly string[]): string {
  const lines = [...head];
  for (const line of detail) {
    const next = `  ${line}`;
    if (lines.join("\n").length + next.length + 1 > MAX_TEXT) {
      lines.push("  ...");
      break;
    }
    lines.push(next);
  }
  const combined = lines.join("\n");
  if (combined.length <= MAX_TEXT) return combined;
  return `${combined.slice(0, MAX_TEXT - 4)}\n...`;
}

interface FormattedOsApproval {
  text: string;
  missingEssential: boolean;
}

function formatOsApproval(request: OsApprovalRequest): FormattedOsApproval {
  const summary = cleanLine(request.summary);
  const clippedSummary = summary.length > 500 ? `${summary.slice(0, 497)}...` : summary;
  const head = [
    clippedSummary,
    ...launchLines(request.launch ?? []),
    `scope: ${request.scope}`,
    `plan digest: ${request.digest}`,
  ];
  const detail: string[] = [];
  for (const raw of request.detail ?? []) {
    const line = cleanLine(raw);
    if (line) detail.push(line);
  }
  const essential = detail.map((line) => ESSENTIAL_DETAIL.test(line));
  const full = [...head, ...detail.map((line) => `  ${line}`)].join("\n");
  if (full.length <= MAX_TEXT || !essential.some(Boolean)) {
    return { text: cutDialogText(head, detail), missingEssential: false };
  }
  const cleanedName = cleanLine(request.name);
  const short = request.name.length > MAX_NAME ? clipName(cleanedName || request.name) : null;
  const named = detail.map((line) => {
    let next = line;
    if (short !== null) {
      for (const name of new Set([request.name, cleanedName])) {
        if (name) next = next.split(name).join(short);
      }
    }
    return next;
  });
  const headText = head.join("\n");
  const cost = (line: string): number => 1 + 2 + line.length;
  const budget = MAX_TEXT - (1 + "  ...".length);
  let transformed = named;
  let current = 0;
  for (const width of SOURCE_WIDTHS) {
    transformed = named.map((line) => (SOURCE_DETAIL.test(line) ? middleClip(line, width) : line));
    const all = [headText, ...transformed.map((line) => `  ${line}`)].join("\n");
    if (all.length <= MAX_TEXT) return { text: all, missingEssential: false };
    current = transformed.reduce((total, line, index) => total + (essential[index] ? cost(line) : 0), headText.length);
    if (current <= budget) break;
  }
  if (current > budget) return { text: cutDialogText(head, transformed), missingEssential: true };
  const include = [...essential];
  for (let i = 0; i < transformed.length; i++) {
    if (essential[i]) continue;
    const add = cost(transformed[i]!);
    if (current + add > budget) break;
    include[i] = true;
    current += add;
  }
  const lines = [headText];
  let omitted = false;
  for (let i = 0; i < transformed.length; i++) {
    if (include[i]) lines.push(`  ${transformed[i]}`);
    else omitted = true;
  }
  if (omitted) lines.push("  ...");
  return { text: lines.join("\n"), missingEssential: false };
}

/** Native dialog text: one bounded summary, the launch, the full plan digest, and bounded details. */
export function formatOsApprovalText(request: OsApprovalRequest): string {
  return formatOsApproval(request).text;
}

export type OsDialogKind = "macos" | "zenity" | "kdialog";
export interface OsDialogCommand {
  kind: OsDialogKind;
  command: string;
  args: readonly string[];
}

const MACOS_SCRIPT = [
  "on run argv",
  "set promptText to item 1 of argv",
  "set secondsToWait to (item 2 of argv as integer)",
  "try",
  "display dialog promptText with title \"installagents approval\" buttons {\"Cancel\", \"Approve\"} default button \"Cancel\" cancel button \"Cancel\" with icon caution giving up after secondsToWait",
  "if gave up of result then return \"gaveup\"",
  "return button returned of result",
  "on error number -128",
  "return \"cancel\"",
  "end try",
  "end run",
].join("\n");

/** Absolute native binaries only, no shell; every value is one argv item. */
export function osDialogCommand(platform: NodeJS.Platform, text: string, timeoutMs: number): OsDialogCommand[] {
  const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
  if (platform === "darwin") {
    return [{ kind: "macos", command: "/usr/bin/osascript", args: ["-e", MACOS_SCRIPT, text, String(seconds)] }];
  }
  if (platform === "linux") {
    // kdialog unescapes backslash sequences in its text, so a literal `\n` from the launch is doubled.
    return [
      { kind: "zenity", command: "/usr/bin/zenity", args: ["--question", "--no-markup", "--title", "installagents approval", "--default-cancel", "--timeout", String(seconds), `--text=${text}`] },
      { kind: "kdialog", command: "/usr/bin/kdialog", args: ["--title", "installagents approval", "--yesno", text.replace(/\\/g, "\\\\"), "--yes-label", "Approve", "--no-label", "Cancel", "--default", "no"] },
    ];
  }
  return [];
}

export const defaultRun: OsCommandRunner = (command, args, timeoutMs, signal) => new Promise((done) => {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(command, [...args], { stdio: ["ignore", "pipe", "ignore"], shell: false, windowsHide: true });
  } catch (error) {
    done({ code: null, unavailable: (error as NodeJS.ErrnoException).code === "ENOENT", detail: (error as NodeJS.ErrnoException).code ?? (error as Error).message });
    return;
  }
  let settled = false;
  let timedOut = false;
  let stdout = "";
  let caseTimer: ReturnType<typeof setTimeout> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let finalTimer: ReturnType<typeof setTimeout> | undefined;
  // A dialog nobody waits for must not stay open: the caller's abort kills the child.
  const onAbort = (): void => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
  const finish = (result: OsCommandResult): void => {
    if (settled) return;
    settled = true;
    signal?.removeEventListener("abort", onAbort);
    clearTimeout(caseTimer);
    clearTimeout(killTimer);
    clearTimeout(finalTimer);
    done(result);
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    if (stdout.length < 4096) stdout += chunk.toString().slice(0, 4096 - stdout.length);
  });
  child.once("error", (error: NodeJS.ErrnoException) => {
    finish({ code: null, stdout, unavailable: error.code === "ENOENT", detail: error.code ?? error.message });
  });
  child.once("close", (code) => finish({ code, stdout, ...(timedOut ? { timedOut: true } : {}) }));
  signal?.addEventListener("abort", onAbort, { once: true });
  caseTimer = setTimeout(() => {
    timedOut = true;
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    killTimer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finalTimer = setTimeout(() => finish({ code: null, stdout, timedOut: true }), 1000);
    }, 500);
  }, timeoutMs);
});

function interpret(command: OsDialogCommand, result: OsCommandResult): OsApprovalDecision | null {
  if (result.unavailable) return null;
  const stdout = (result.stdout ?? "").trim();
  if (result.timedOut) return { approved: false, reason: "timeout", detail: "the dialog timed out" };
  if (command.kind === "macos") {
    if (/gave\s*up/i.test(stdout)) return { approved: false, reason: "timeout", detail: "the dialog timed out" };
    if (result.code === 0 && stdout === "Approve") return { approved: true };
    if (result.code === 0) return { approved: false, reason: "cancelled" };
    // The script answers a Cancel click with exit 0, so exit 1 is a dialog that never opened.
    if (result.code === 1) return { approved: false, reason: "unavailable", detail: "osascript could not show the dialog" };
    return { approved: false, reason: "error", detail: `osascript exited with code ${String(result.code)}` };
  }
  if (command.kind === "zenity") {
    if (result.code === 0) return { approved: true };
    if (result.code === 1) return { approved: false, reason: "cancelled" };
    if (result.code === 5) return { approved: false, reason: "timeout", detail: "the dialog timed out" };
    return { approved: false, reason: "error", detail: result.code === null && result.detail ? `zenity failed: ${result.detail}` : `zenity exited with code ${String(result.code)}` };
  }
  if (result.code === 0) return { approved: true };
  if (result.code === 1) return { approved: false, reason: "cancelled" };
  return { approved: false, reason: "error", detail: `kdialog exited with code ${String(result.code)}` };
}

/** Ask the native OS dialog. Cancelled, timed out, unavailable and failed all deny. */
export async function runOsApproval(request: OsApprovalRequest, options: OsApprovalOptions = {}): Promise<OsApprovalDecision> {
  const platform = options.platform ?? process.platform;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const run = options.run ?? defaultRun;
  const formatted = formatOsApproval(request);
  const text = formatted.text;
  const commands = osDialogCommand(platform, text, timeoutMs);
  if (commands.length === 0) {
    return { approved: false, reason: "unavailable", detail: `no native approval dialog is available on ${platform}` };
  }
  if (launchLines(request.launch ?? []).join("\n").length > MAX_LAUNCH) {
    return { approved: false, reason: "error", detail: "the launch command does not fit in the approval dialog" };
  }
  // A remove runs no new code, and refusing it would leave something the hub cannot take back.
  if (formatted.missingEssential && request.verb !== "remove") {
    return { approved: false, reason: "error", detail: "the source, destinations and executable files do not fit in the approval dialog; run it from the CLI for one scope, or remove some harnesses first" };
  }
  const env = options.env ?? process.env;
  // zenity and kdialog exit 1 with no display, which would read as a person's Cancel.
  // shortcut: a stale DISPLAY still reads as Cancel; tell it apart by stderr if people hit it.
  if (platform === "linux" && !env["DISPLAY"] && !env["WAYLAND_DISPLAY"]) {
    return { approved: false, reason: "unavailable", detail: "no display is visible to this process" };
  }
  let unavailableDetail: string | undefined;
  let failedDetail: string | undefined;
  const cancelled: OsApprovalDecision = { approved: false, reason: "cancelled" };
  for (const command of commands) {
    if (options.signal?.aborted) return cancelled;
    let result: OsCommandResult;
    try {
      result = await run(command.command, command.args, timeoutMs, options.signal);
    } catch (error) {
      return { approved: false, reason: "error", detail: (error as Error).message };
    }
    if (options.signal?.aborted) return cancelled;
    if (result.unavailable) {
      unavailableDetail ??= result.detail;
      continue;
    }
    const verdict = interpret(command, result);
    if (verdict) {
      // A zenity launch or toolkit failure is a broken provider, not a decision: try kdialog.
      if (!verdict.approved && command.kind === "zenity" && verdict.reason === "error") {
        failedDetail = verdict.detail;
        continue;
      }
      return verdict;
    }
  }
  if (failedDetail && unavailableDetail) {
    return { approved: false, reason: "unavailable", detail: `${failedDetail}; ${unavailableDetail}` };
  }
  if (failedDetail) return { approved: false, reason: "error", detail: failedDetail };
  return { approved: false, reason: "unavailable", detail: unavailableDetail ?? "no graphical approval dialog is available" };
}

/** Production entrypoint: no environment override and no caller-supplied policy. */
export function requestOsApproval(request: OsApprovalRequest): Promise<OsApprovalDecision> {
  return runOsApproval(request);
}
