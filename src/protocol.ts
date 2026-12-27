import type { ReplayHint } from "./history.ts";

// Wire format between the CLI and the daemon: one JSON object per line over a unix socket.

export const errorCodes = [
  "tab_gone",
  "ref_stale",
  "dialog_open",
  "timeout",
  "navigation_failed",
  "unsupported_in_stealth",
  "unsupported_in_personal",
  "daemon_unreachable",
  "daemon_outdated",
  "bad_args",
  "copy_denied",
  "upload_denied",
  "adopt_denied",
  "handoff_pending",
  "handoff_declined",
  "no_display",
  "setup_required",
  "proxy_auth_failed",
  "proxy_unreachable",
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export const commandNames = [
  "open",
  "tabs",
  "switch",
  "close",
  "adopt",
  "release",
  "goto",
  "reload",
  "snapshot",
  "click",
  "hover",
  "drag",
  "scroll",
  "fill",
  "select",
  "upload",
  "download",
  "press",
  "type",
  "paste",
  "dialog",
  "challenge",
  "handoff",
  "screenshot",
  "text",
  "eval",
  "extract",
  "wait",
  "watch",
  "network-list",
  "network-get",
  "network-har-start",
  "network-har-stop",
  "route-block",
  "route-mock",
  "route-list",
  "route-clear",
  "login",
  "cookies",
  "state-save",
  "state-load",
  "state-import",
  "state-export",
  "console",
  "errors",
  "trace-start",
  "trace-stop",
  "cdp",
  "cdp-help",
  "devtools-url",
  "session",
  "sessions",
  "session-close",
  "session-label",
  "daemon-status",
  "daemon-stop",
  "proxy-add",
  "proxy-remove",
  "proxy-list",
  "proxy-rule-add",
  "proxy-rule-remove",
  "proxy-rule-list",
  "proxy-test",
  "proxy-clear",
] as const;

// A patchrome on another machine sends these through `patchrome __remote`; no CLI verb does.
export const remoteCommandNames = ["remote-tabs", "remote-view", "remote-input"] as const;
export type CommandName = (typeof commandNames | typeof remoteCommandNames)[number];

export function isCommandName(value: string): value is CommandName {
  return [...commandNames, ...remoteCommandNames].some((name) => name === value);
}

export type CommandArgs = Record<string, string | number | boolean | string[] | undefined>;

// Two people's answers in a row fit: the guard shows one prompt at a time, so an upload may wait behind another.
export const uploadApprovalLimitMs = 120_000;

// Time a command may spend waiting for a person on top of --timeout-ms, which is about the page alone.
export function approvalAllowanceMs(command: CommandName): number {
  return command === "upload" ? uploadApprovalLimitMs : 0;
}

export interface DaemonRequest {
  id: number;
  session: string;
  command: CommandName;
  args: CommandArgs;
  timeoutMs: number;
  // The words the caller typed, kept in the session's history. Absent from callers that type no words.
  argv?: string[];
  buildId: string;
}

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  hint?: string;
}

export type DaemonResponse = { id: number; ok: true; data: CommandData } | { id: number; ok: false; error: ErrorBody };

// A streaming command such as `console --follow` sends these before its final response.
export interface DaemonStreamLine {
  id: number;
  stream: { line: string; fields: Record<string, unknown> };
}

// Every command answers with plain lines for humans and agents, plus structured fields for --json.
export interface CommandData {
  lines: string[];
  fields: Record<string, unknown>;
  // News beside the answer. Plain output sends it to stderr, so a redirected stdout holds the answer alone.
  notices?: string[];
  // How the command replays from history; the daemon keeps it and never sends it.
  replay?: ReplayHint;
}

export class CommandError extends Error {
  readonly code: ErrorCode;
  readonly hint: string | undefined;

  constructor(code: ErrorCode, message: string, hint?: string) {
    super(message);
    this.code = code;
    this.hint = hint;
  }

  toBody(): ErrorBody {
    return this.hint === undefined
      ? { code: this.code, message: this.message }
      : { code: this.code, message: this.message, hint: this.hint };
  }
}

export function exitCodeFor(code: ErrorCode): number {
  switch (code) {
    case "bad_args":
      return 2;
    case "tab_gone":
    case "ref_stale":
    case "dialog_open":
    case "timeout":
    case "navigation_failed":
    case "unsupported_in_stealth":
    case "unsupported_in_personal":
    case "daemon_unreachable":
    case "daemon_outdated":
    case "copy_denied":
    case "upload_denied":
    case "adopt_denied":
    case "handoff_pending":
    case "handoff_declined":
    case "no_display":
    case "setup_required":
    case "proxy_auth_failed":
    case "proxy_unreachable":
      return 1;
  }
}
