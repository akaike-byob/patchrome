import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import {
  answerFromRemoteSchema,
  remoteProtocolVersion,
  type RemoteTab,
  type RequestToRemote,
  type TabUpdate,
} from "./remote-protocol.ts";

const connectTimeoutMs = 20_000;
const listTimeoutMs = 15_000;
// A list alone keeps the connection this long, so picking a tab from it does not connect again.
const unusedCloseMs = 60_000;

// A login shell, because ssh runs a command with a short PATH that often lacks patchrome and node.
const remoteCommand = `exec "\${SHELL:-/bin/sh}" -lc 'PATH="$PATH:$HOME/.local/bin:$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin"; exec patchrome __remote'`;

export interface ViewListener {
  onUpdate(update: TabUpdate): void;
  onEnded(reason: string): void;
}

// One ssh connection to the patchrome on another machine. It opens when something is asked, and closes by itself
// once no tab of that machine is open here.
export class RemoteLink {
  readonly #machine: string;
  readonly #env: NodeJS.ProcessEnv;
  #ssh: ChildProcessWithoutNullStreams | undefined;
  #connecting: Promise<void> | undefined;
  #lists = new Map<number, { resolve: (list: RemoteList) => void; reject: (err: Error) => void }>();
  #views = new Map<string, ViewListener>();
  #nextListId = 1;
  #unusedTimer: NodeJS.Timeout | undefined;

  constructor(machine: string, env: NodeJS.ProcessEnv) {
    this.#machine = machine;
    this.#env = env;
  }

  get isConnected(): boolean {
    return this.#ssh !== undefined;
  }

  async listTabs(): Promise<RemoteList> {
    await this.#connect();
    const id = this.#nextListId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#lists.delete(id);
        reject(new Error(`${this.#machine} did not answer`));
      }, listTimeoutMs);
      this.#lists.set(id, {
        resolve: (list) => {
          clearTimeout(timer);
          resolve(list);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#say({ kind: "list", id });
      this.#closeOnceUnused();
    });
  }

  async openView(
    viewId: string,
    { profile, session, tab }: Pick<RemoteTab, "profile" | "session" | "tab">,
    listener: ViewListener,
  ): Promise<void> {
    await this.#connect();
    this.#views.set(viewId, listener);
    clearTimeout(this.#unusedTimer);
    this.#say({ kind: "view", viewId, profile, session, tab });
  }

  send(request: Extract<RequestToRemote, { kind: "input" }>): void {
    if (this.#views.has(request.viewId)) this.#say(request);
  }

  closeView(viewId: string): void {
    if (!this.#views.delete(viewId)) return;
    this.#say({ kind: "close", viewId });
    this.#closeOnceUnused();
  }

  close(): void {
    clearTimeout(this.#unusedTimer);
    this.#ssh?.kill();
  }

  #closeOnceUnused(): void {
    clearTimeout(this.#unusedTimer);
    if (this.#views.size > 0) return;
    this.#unusedTimer = setTimeout(() => this.close(), unusedCloseMs);
    this.#unusedTimer.unref();
  }

  #say(request: RequestToRemote): void {
    this.#ssh?.stdin.write(`${JSON.stringify(request)}\n`);
  }

  #connect(): Promise<void> {
    this.#connecting ??= new Promise<void>((resolve, reject) => {
      const ssh = spawn(
        "ssh",
        [
          "-T",
          // No window could show a password or host key question.
          "-o",
          "BatchMode=yes",
          // A shared connection outlives this one and may have died with a network change.
          "-o",
          "ControlPath=none",
          "-o",
          "ConnectTimeout=10",
          "-o",
          "ServerAliveInterval=10",
          "-o",
          "ServerAliveCountMax=3",
          "--",
          this.#machine,
          remoteCommand,
        ],
        { env: this.#env, windowsHide: true },
      );
      this.#ssh = ssh;
      let complaint = "";
      let hasAnswered = false;
      const timer = setTimeout(() => ssh.kill(), connectTimeoutMs);
      ssh.stderr.on("data", (chunk: Buffer) => {
        complaint = `${complaint}${chunk.toString()}`.slice(-2_000);
      });
      ssh.stdin.on("error", () => {});
      createInterface({ input: ssh.stdout }).on("line", (line) => {
        const isGreeting = this.#hear(line, (problem) => {
          clearTimeout(timer);
          hasAnswered = true;
          if (problem === undefined) return resolve();
          reject(new Error(problem));
          ssh.kill();
        });
        if (isGreeting) complaint = "";
      });
      const end = (why: string) => {
        if (this.#ssh !== ssh) return;
        clearTimeout(timer);
        this.#ssh = undefined;
        this.#connecting = undefined;
        reject(new Error(why));
        for (const { reject: fail } of this.#lists.values()) fail(new Error(why));
        this.#lists.clear();
        const views = [...this.#views.values()];
        this.#views.clear();
        for (const view of views) view.onEnded(why);
      };
      ssh.on("error", (err) => end(`ssh did not start: ${err.message}`));
      ssh.on("close", () =>
        end(hasAnswered ? `The connection to ${this.#machine} ended.` : whyNoAnswer(this.#machine, complaint)),
      );
    });
    return this.#connecting;
  }

  // Returns whether the line was the greeting. A login shell may print lines of its own before it.
  #hear(line: string, greeted: (problem: string | undefined) => void): boolean {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return false;
    }
    const parsed = answerFromRemoteSchema.safeParse(raw);
    if (!parsed.success) return false;
    const answer = parsed.data;
    switch (answer.kind) {
      case "patchrome-remote":
        greeted(
          answer.protocolVersion === remoteProtocolVersion
            ? undefined
            : `${this.#machine} has patchrome ${answer.version}, which speaks another version. Update patchrome on both machines.`,
        );
        return true;
      case "list":
        this.#lists.get(answer.id)?.resolve({ tabs: answer.tabs, notes: answer.notes });
        this.#lists.delete(answer.id);
        return false;
      case "update":
        this.#views.get(answer.viewId)?.onUpdate(answer.update);
        return false;
      case "ended": {
        const view = this.#views.get(answer.viewId);
        this.#views.delete(answer.viewId);
        view?.onEnded(answer.reason);
        this.#closeOnceUnused();
        return false;
      }
    }
  }
}

export interface RemoteList {
  tabs: RemoteTab[];
  notes: string[];
}

function whyNoAnswer(machine: string, complaint: string): string {
  if (/patchrome: (?:command )?not found|exec: patchrome/.test(complaint))
    return `${machine} has no patchrome. Install it there with: npm install -g patchrome`;
  if (/unknown command|usage: patchrome/.test(complaint))
    return `${machine} has an older patchrome. Update it there with: npm install -g patchrome@latest`;
  const lastLine = complaint
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .at(-1);
  return `Cannot reach ${machine}${lastLine === undefined ? "." : `: ${lastLine}`}`;
}
