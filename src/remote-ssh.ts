import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { createInterface } from "node:readline";

// The part of remote tabs that Chrome also runs outside this package, see remote-host.ts. So it imports only Node.

// What two patchromes on two machines say to each other over ssh, one JSON object per line. The machines update on
// their own days, so this has a version apart from the package's: raise it when an older side would misread a message.
export const remoteProtocolVersion = 1;

const connectTimeoutMs = 20_000;

// A login shell, because ssh runs a command with a short PATH that often lacks patchrome and node. The outer sh is
// for an account whose own shell, such as fish, does not read this syntax.
const startPatchrome = String.raw`exec env PATH=\"\$PATH:\$HOME/.local/bin:\$HOME/.volta/bin:/opt/homebrew/bin:/usr/local/bin\" patchrome __remote`;
const remoteCommand = `exec sh -c 'exec "\${SHELL:-/bin/sh}" -lc "${startPatchrome}"'`;

// One ssh connection to the patchrome on another machine. onEnded comes once, also when it never connected.
export class RemoteConnection {
  readonly #machine: string;
  readonly #ssh: ChildProcessWithoutNullStreams;
  readonly #onEnded: (why: string) => void;
  readonly #greetingTimer: NodeJS.Timeout;
  #isEnded = false;

  constructor(
    machine: string,
    env: NodeJS.ProcessEnv,
    {
      onGreeted,
      onAnswer,
      onEnded,
    }: { onGreeted: () => void; onAnswer: (answer: unknown) => void; onEnded: (why: string) => void },
  ) {
    this.#machine = machine;
    this.#onEnded = onEnded;
    this.#ssh = spawn(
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
        machine,
        remoteCommand,
      ],
      { env, windowsHide: true },
    );
    this.#greetingTimer = setTimeout(() => this.close(`${machine} did not answer`), connectTimeoutMs);
    let complaint = "";
    let isGreeted = false;
    this.#ssh.stderr.on("data", (chunk: Buffer) => {
      // An older patchrome prints its whole usage after the line that says what is wrong.
      complaint = `${complaint}${chunk.toString()}`.slice(0, 10_000);
    });
    this.#ssh.stdin.on("error", () => {});
    createInterface({ input: this.#ssh.stdout }).on("line", (line) => {
      if (this.#isEnded) return;
      const answer = answerIn(line);
      // A login shell may print lines of its own before the greeting.
      if (answer === undefined) return;
      if (isGreeted) return onAnswer(answer);
      if (answer.kind !== "patchrome-remote") return;
      if (answer.protocolVersion !== remoteProtocolVersion)
        return this.close(
          `${machine} has patchrome ${String(answer.version)}, which speaks another version. Update patchrome on both machines.`,
        );
      isGreeted = true;
      clearTimeout(this.#greetingTimer);
      onGreeted();
    });
    this.#ssh.on("error", (err) => this.close(`ssh did not start: ${err.message}`));
    this.#ssh.on("close", () =>
      this.close(isGreeted ? `The connection to ${machine} ended.` : whyNoAnswer(machine, complaint)),
    );
  }

  say(request: object): void {
    this.#ssh.stdin.write(`${JSON.stringify(request)}\n`);
  }

  close(why = `The connection to ${this.#machine} was closed.`): void {
    if (this.#isEnded) return;
    this.#isEnded = true;
    clearTimeout(this.#greetingTimer);
    this.#ssh.kill();
    this.#onEnded(why);
  }
}

function answerIn(line: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function whyNoAnswer(machine: string, complaint: string): string {
  if (/patchrome.?: (?:command )?(?:not found|No such file)/.test(complaint))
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

// ssh would read a name that starts with a dash as an option.
const machineNamePattern = /^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,99}$/;

// The machines a person added, in one file for every profile and both extensions.
export class RemoteMachines {
  readonly #remotesPath: string;

  constructor(remotesPath: string) {
    this.#remotesPath = remotesPath;
  }

  async list(): Promise<string[]> {
    const raw = await readFile(this.#remotesPath, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    if (raw === undefined) return [];
    const { machines } = JSON.parse(raw) as { machines?: unknown };
    if (
      !Array.isArray(machines) ||
      !machines.every((name) => typeof name === "string" && machineNamePattern.test(name))
    )
      throw new Error(`${this.#remotesPath} is not a list of machine names`);
    return machines as string[];
  }

  async add(typedName: string): Promise<string> {
    const machine = typedName.trim();
    if (!machineNamePattern.test(machine)) throw new Error("a machine is a name from your ssh config, or user@host");
    const machines = await this.list();
    if (!machines.includes(machine)) await this.#save([...machines, machine]);
    return machine;
  }

  async remove(machine: string): Promise<void> {
    await this.#save((await this.list()).filter((name) => name !== machine));
  }

  // Only a machine the person added is ever reached.
  async requireListed(machine: string): Promise<void> {
    if (!(await this.list()).includes(machine)) throw new Error(`${machine} is not in the list`);
  }

  async #save(machines: string[]): Promise<void> {
    await mkdir(dirname(this.#remotesPath), { recursive: true });
    // Chrome may end this process with the popup, which must not leave half a file.
    const draftPath = `${this.#remotesPath}.${process.pid}`;
    await writeFile(draftPath, `${JSON.stringify({ machines }, null, 2)}\n`);
    await rename(draftPath, this.#remotesPath);
  }
}
