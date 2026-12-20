import { execFile } from "node:child_process";
import { readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { askWindowsProcessToQuit, endWindowsProcessTree, windowsChromePidOn } from "./windows-processes.ts";

const run = promisify(execFile);
const quitWaitMs = 5_000;
const pollMs = 100;

// One daemon owns a profile, so a Chrome already on the profile when a daemon starts has no owner: its daemon
// died, or is still closing it. Chrome would hand the new launch to that process and exit, which fails the launch.
// Returns the pid ended, or undefined when no Chrome held the profile.
export async function endLeftoverChrome(userDataDir: string): Promise<number | undefined> {
  if (process.platform === "win32") return endLeftoverWindowsChrome(userDataDir);
  const pid = await chromePidHolding(userDataDir);
  if (pid === undefined) return undefined;
  if (!signal(pid, "SIGTERM")) return undefined;
  const deadlineMs = Date.now() + quitWaitMs;
  while (Date.now() < deadlineMs) {
    await sleep(pollMs);
    if (!isRunning(pid)) return pid;
  }
  signal(pid, "SIGKILL");
  await sleep(pollMs);
  return pid;
}

// Chrome on Windows keeps no SingletonLock link, and a signal there ends a process with no chance to save.
// Closing its windows lets it quit as it does for a person; a Chrome with no window is ended with its helpers.
async function endLeftoverWindowsChrome(userDataDir: string): Promise<number | undefined> {
  const pid = await windowsChromePidOn(userDataDir);
  if (pid === undefined) return undefined;
  if (await askWindowsProcessToQuit(pid)) {
    const deadlineMs = Date.now() + quitWaitMs;
    while (Date.now() < deadlineMs) {
      await sleep(pollMs);
      if (!isRunning(pid)) return pid;
    }
  }
  await endWindowsProcessTree(pid);
  await sleep(pollMs);
  return pid;
}

// Chrome keeps a SingletonLock symlink in the user data dir that points at `<hostname>-<pid>`. A crashed Chrome
// leaves the link behind and the pid may now belong to another program, so the command line must name the dir.
async function chromePidHolding(userDataDir: string): Promise<number | undefined> {
  const target = await readlink(join(userDataDir, "SingletonLock")).catch(() => undefined);
  const pid = Number(target?.slice(target.lastIndexOf("-") + 1));
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  const commandLine = await run("ps", ["-o", "command=", "-p", String(pid)]).then(
    ({ stdout }) => stdout,
    () => "",
  );
  return commandLine.includes(`--user-data-dir=${userDataDir}`) ? pid : undefined;
}

function isRunning(pid: number): boolean {
  return signal(pid, 0);
}

function signal(pid: number, name: NodeJS.Signals | 0): boolean {
  try {
    process.kill(pid, name);
    return true;
  } catch {
    return false;
  }
}

// A Chrome that was killed leaves its open tab groups behind as saved groups, and a restart then shows each
// session's group twice. Chrome has no flag and no extension API to drop a saved group. The store below holds
// them next to other sync records; a patchrome profile runs with sync off, so only the saved groups are lost.
// Chrome must not be running.
export async function dropSavedTabGroups(userDataDir: string): Promise<void> {
  await rm(join(userDataDir, "Default", "Sync Data", "LevelDB"), { recursive: true, force: true });
}
