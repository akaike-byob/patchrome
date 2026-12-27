import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { macosFocusScript } from "./focus-macos.ts";

// A page can open a window seconds after the click that caused it. Past this, Chrome coming forward is the person's doing.
const guardAfterRequestMs = 30_000;
const allowMs = 3_000;
const answerWaitMs = 2_000;
const startsLimit = 3;

export interface FocusGuard {
  // Resolves once the guard watches, or without it when it cannot start: a browser that flashes beats none.
  start(): Promise<void>;
  // Any request can make patchrome's own Chrome come forward, so each one keeps the guard up a while longer.
  noteRequest(): void;
  // A page opened a tab or window. In the person's own Chrome only this sends it back.
  notePopup(): void;
  // Called right before a tab or window that a person has to see comes forward.
  letChromeForward(): Promise<void>;
  stop(): void;
}

const noGuard: FocusGuard = {
  start: async () => {},
  noteRequest: () => {},
  notePopup: () => {},
  letChromeForward: async () => {},
  stop: () => {},
};

// Chrome has no flag to start or open a window behind other apps, and macOS lets no process change another's
// activation policy. So a helper gives the front back within milliseconds of Chrome taking it. Windows keeps
// background programs from the front by itself, and Linux leaves it to the window manager.
export function focusGuardFor({
  platform,
  isHeadless,
  userDataDir,
  isPersonsChrome,
  log,
}: {
  platform: NodeJS.Platform;
  isHeadless: boolean;
  userDataDir: string;
  // The person switches to their own Chrome all day, so requests alone never send it back.
  isPersonsChrome: boolean;
  log: (line: string) => void;
}): FocusGuard {
  if (platform !== "darwin" || isHeadless) return noGuard;
  return new MacFocusGuard(userDataDir, isPersonsChrome, log);
}

class MacFocusGuard implements FocusGuard {
  #userDataDir: string;
  #isPersonsChrome: boolean;
  #log: (line: string) => void;
  #helper: ChildProcessWithoutNullStreams | undefined;
  #startCount = 0;
  #isStopped = false;
  #waiting: Array<{ answer: string; heard: () => void }> = [];

  constructor(userDataDir: string, isPersonsChrome: boolean, log: (line: string) => void) {
    this.#userDataDir = userDataDir;
    this.#isPersonsChrome = isPersonsChrome;
    this.#log = log;
  }

  async start(): Promise<void> {
    if (this.#isStopped || this.#helper !== undefined || this.#startCount >= startsLimit) return;
    this.#startCount += 1;
    const ready = this.#answered("ready");
    const helper = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", macosFocusScript, this.#userDataDir]);
    this.#helper = helper;
    let complaint = "";
    helper.stderr.on("data", (chunk: Buffer) => {
      complaint = `${complaint}${chunk.toString()}`.slice(-300);
    });
    const ended = (why: string) => {
      if (this.#helper !== helper) return;
      this.#helper = undefined;
      if (!this.#isStopped) this.#log(`focus guard ended: ${why} ${complaint.trim()}`);
    };
    helper.on("error", (err) => ended(err.message));
    helper.on("exit", (code) => ended(`exit ${code}`));
    helper.stdin.on("error", () => {});
    createInterface({ input: helper.stdout }).on("line", (line) => {
      const index = this.#waiting.findIndex(({ answer }) => answer === line);
      if (index >= 0) this.#waiting.splice(index, 1)[0]?.heard();
    });
    this.#keepGuarding();
    await ready;
  }

  noteRequest(): void {
    if (this.#helper === undefined) void this.start();
    else this.#keepGuarding();
  }

  notePopup(): void {
    this.#say("popup");
  }

  async letChromeForward(): Promise<void> {
    if (this.#helper === undefined) return;
    const allowed = this.#answered("allowed");
    this.#say(`allow ${allowMs}`);
    await allowed;
  }

  stop(): void {
    this.#isStopped = true;
    this.#helper?.stdin.end();
  }

  #keepGuarding(): void {
    if (!this.#isPersonsChrome) this.#say(`guard ${guardAfterRequestMs}`);
  }

  #say(line: string): void {
    this.#helper?.stdin.write(`${line}\n`);
  }

  #answered(answer: string): Promise<void> {
    return new Promise((done) => {
      const waiter = { answer, heard: () => settle() };
      const timer = setTimeout(() => {
        this.#log(`focus guard gave no "${answer}" within ${answerWaitMs} ms`);
        settle();
      }, answerWaitMs);
      const settle = () => {
        clearTimeout(timer);
        this.#waiting = this.#waiting.filter((other) => other !== waiter);
        done();
      };
      this.#waiting.push(waiter);
    });
  }
}
