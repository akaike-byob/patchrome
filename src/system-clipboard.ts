import { spawn, type ChildProcessByStdio } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { moduleExtension } from "./build-id.ts";
import { linesOf, parseHelperLine, type HelperLine, type LentContent } from "./clipboard-helper.ts";
import { macosClipboardScript } from "./clipboard-macos.ts";
import { clipboardPowerShell } from "./clipboard-windows.ts";
import { settleWithin } from "./deadline.ts";
import { clearStaleLock, tryAcquireLock } from "./file-lock.ts";
import { detectHostPlatform, type HostPlatform } from "./host-platform.ts";
import { CommandError } from "./protocol.ts";

// Chrome pastes from the system clipboard only, and that belongs to the person. So a paste borrows it: a helper
// program saves every format of the person's copy in its own memory, puts the paste there, and puts the copy back.
// The copy never reaches this process, a file or a log.

export type ClipboardAfter =
  | { kind: "restored" }
  // The person copied something during the paste, and that stays.
  | { kind: "newer_copy_kept" }
  | { kind: "not_restored"; reason: string };

export interface LentClipboard {
  giveBack(): Promise<ClipboardAfter>;
}

const helperStartLimitMs = 20_000;
const giveBackLimitMs = 10_000;
const lockPollMs = 50;

// All profiles of this user share one clipboard, whatever PATCHROME_HOME each runs in. A Windows daemon and one in
// WSL have different home folders, so the Windows helper takes turns between the two.
function pasteLockDir(): string {
  return join(homedir(), ".cache", "patchrome", "paste.lock");
}

export async function lendClipboard(content: LentContent, waitLimitMs: number): Promise<LentClipboard> {
  const giveUpAtMs = Date.now() + waitLimitMs;
  const release = await acquirePasteLock(waitLimitMs);
  try {
    const turnWaitLimitMs = Math.max(giveUpAtMs - Date.now(), 0);
    const helper = new ClipboardHelper(helperFor(detectHostPlatform(), process.env, turnWaitLimitMs));
    const started = await helper.ask(linesOf(content), helperStartLimitMs + turnWaitLimitMs);
    switch (started.kind) {
      case "lent":
        return {
          giveBack: async () => {
            try {
              return afterPaste(await helper.ask("give back\n", giveBackLimitMs));
            } finally {
              helper.letGo();
              await release();
            }
          },
        };
      case "busy":
        helper.letGo();
        throw clipboardBusy(waitLimitMs);
      case "secret_copy":
        helper.letGo();
        throw new CommandError(
          "bad_args",
          "the clipboard holds a password that a password manager will clear, and a paste would make it stay",
          "nothing was pasted and the clipboard is untouched; paste again once it is cleared, or ask the user to copy some plain text",
        );
      case "unsaved":
        helper.letGo();
        throw new CommandError(
          "bad_args",
          `the clipboard holds a format that cannot be put back after the paste: ${started.format}`,
          "nothing was pasted and the clipboard is untouched; ask the user to copy some plain text, then paste again",
        );
      case "restored":
      case "newer_copy_kept":
      case "failed":
        helper.letGo();
        throw new CommandError(
          "bad_args",
          `the clipboard cannot be used: ${started.kind === "failed" ? started.reason : started.kind}`,
          "nothing was pasted",
        );
    }
  } catch (err) {
    await release();
    throw err;
  }
}

function afterPaste(answer: HelperLine): ClipboardAfter {
  switch (answer.kind) {
    case "restored":
    case "newer_copy_kept":
      return { kind: answer.kind };
    case "failed":
      return { kind: "not_restored", reason: answer.reason };
    case "lent":
    case "busy":
    case "secret_copy":
    case "unsaved":
      return { kind: "not_restored", reason: `the clipboard helper answered ${answer.kind}` };
  }
}

async function acquirePasteLock(waitLimitMs: number): Promise<() => Promise<void>> {
  const lockDir = pasteLockDir();
  await mkdir(join(lockDir, ".."), { recursive: true });
  const giveUpAtMs = Date.now() + waitLimitMs;
  while (!(await tryAcquireLock(lockDir))) {
    if (Date.now() > giveUpAtMs) throw clipboardBusy(waitLimitMs);
    await clearStaleLock(lockDir);
    await sleep(lockPollMs);
  }
  return () => rm(lockDir, { recursive: true, force: true });
}

function clipboardBusy(waitLimitMs: number): CommandError {
  return new CommandError(
    "timeout",
    `another paste kept the clipboard for ${waitLimitMs} ms`,
    "nothing was pasted; run it again",
  );
}

interface HelperProgram {
  file: string;
  args: string[];
}

function helperFor(platform: HostPlatform, env: NodeJS.ProcessEnv, turnWaitLimitMs: number): HelperProgram {
  switch (platform) {
    case "macos":
      return {
        file: "/usr/bin/osascript",
        args: ["-l", "JavaScript", "-e", macosClipboardScript],
      };
    case "windows":
      return {
        file: process.execPath,
        args: [
          fileURLToPath(new URL(`./clipboard-windows-keeper${moduleExtension}`, import.meta.url)),
          String(turnWaitLimitMs),
        ],
      };
    // On WSL Chrome runs on Windows, and so does the clipboard it reads.
    case "wsl":
      return clipboardPowerShell(turnWaitLimitMs);
    case "linux":
      if (env.DISPLAY === undefined || env.DISPLAY === "")
        throw new CommandError(
          "setup_required",
          "paste on Linux works through an X display, and DISPLAY is not set",
          "on a Wayland desktop start the daemon with the DISPLAY of Xwayland; nothing was pasted",
        );
      return {
        file: process.execPath,
        args: [fileURLToPath(new URL(`./clipboard-x11${moduleExtension}`, import.meta.url))],
      };
    case "unsupported":
      throw new CommandError("setup_required", "paste works on macOS, Windows, WSL and Linux with an X display only");
  }
}

class ClipboardHelper {
  readonly #child: ChildProcessByStdio<Writable, Readable, null>;
  readonly #lines: AsyncIterator<string>;
  readonly #startFailure: Promise<HelperLine>;

  constructor({ file, args }: HelperProgram) {
    // Detached, so what ends the daemon does not end the helper before it has given the clipboard back.
    this.#child = spawn(file, args, { stdio: ["pipe", "pipe", "ignore"], detached: true, windowsHide: true });
    this.#startFailure = new Promise((resolve) => {
      this.#child.once("error", (err) => resolve({ kind: "failed", reason: err.message }));
    });
    this.#child.stdin.on("error", () => undefined);
    this.#lines = createInterface({ input: this.#child.stdout })[Symbol.asyncIterator]();
  }

  // Never rejects: a helper that does not answer is one more way to fail.
  async ask(message: string, limitMs: number): Promise<HelperLine> {
    this.#child.stdin.write(message);
    const answer = this.#lines
      .next()
      .then(({ value, done }): HelperLine =>
        done === true ? { kind: "failed", reason: "the clipboard helper ended" } : parseHelperLine(value),
      );
    return settleWithin(
      Promise.race([answer, this.#startFailure]),
      limitMs,
      () => new Error(`the clipboard helper did not answer within ${limitMs} ms`),
    ).catch((err: unknown): HelperLine => ({
      kind: "failed",
      reason: err instanceof Error ? err.message : String(err),
    }));
  }

  // On Linux the helper stays on to serve the clipboard. The daemon neither waits for it nor ends it. A helper that
  // still holds the paste reads the end of its input as the request to give the clipboard back.
  letGo(): void {
    this.#child.stdin.end();
    this.#child.stdout.destroy();
    this.#child.unref();
  }
}
