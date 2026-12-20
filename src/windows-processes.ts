import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);
const powerShellArgs = ["-NoProfile", "-NonInteractive", "-Command"];
const queryTimeoutMs = 10_000;

// Windows has no ps or pgrep. CIM is the one place that gives another process's command line and parent.
export async function windowsCommandLineOf(pid: number): Promise<string> {
  const { stdout } = await run(
    "powershell.exe",
    [...powerShellArgs, `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
    { timeout: queryTimeoutMs, windowsHide: true },
  );
  return stdout;
}

// The browser process is the one Chrome process with no --type flag. The folder goes in through the environment,
// so a path can never become PowerShell code.
export async function windowsChromePidOn(userDataDir: string): Promise<number | undefined> {
  const script =
    `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -and ` +
    `$_.CommandLine.Contains("--user-data-dir=$env:PATCHROME_USER_DATA_DIR") -and -not $_.CommandLine.Contains('--type=') } | ` +
    `Select-Object -First 1 -ExpandProperty ProcessId`;
  const { stdout } = await run("powershell.exe", [...powerShellArgs, script], {
    timeout: queryTimeoutMs,
    windowsHide: true,
    env: { ...process.env, PATCHROME_USER_DATA_DIR: userDataDir },
  }).catch(() => ({ stdout: "" }));
  const pid = Number(stdout.trim());
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

// Asks the process's windows to close, as a person clicking the close button would. False when it has no window.
export async function askWindowsProcessToQuit(pid: number): Promise<boolean> {
  return run("taskkill", ["/PID", String(pid)], { timeout: queryTimeoutMs, windowsHide: true }).then(
    () => true,
    () => false,
  );
}

// Windows has no process groups to signal. /T ends the process with every descendant, Chrome's helpers included.
export async function endWindowsProcessTree(pid: number): Promise<void> {
  await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeout: queryTimeoutMs, windowsHide: true }).catch(() => {
    // It exited before taskkill reached it.
  });
}

export interface WindowsProcess {
  pid: number;
  parentPid: number;
  // The image name in lower case with no .exe, so it compares with a Unix command name.
  commandName: string;
}

let processTable: Map<number, WindowsProcess> | undefined;

// PowerShell takes most of a second to start, so one call reads every process and a walk up the ancestors
// reuses it.
export function windowsProcess(pid: number): WindowsProcess | undefined {
  processTable ??= readProcessTable();
  return processTable.get(pid);
}

function readProcessTable(): Map<number, WindowsProcess> {
  const table = new Map<number, WindowsProcess>();
  let stdout: string;
  try {
    stdout = execFileSync(
      "powershell.exe",
      [
        ...powerShellArgs,
        `Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }`,
      ],
      { encoding: "utf8", timeout: queryTimeoutMs, windowsHide: true },
    );
  } catch {
    return table;
  }
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^(\d+) (\d+) (.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    table.set(pid, {
      pid,
      parentPid: Number(match[2]),
      commandName: (match[3] ?? "").toLowerCase().replace(/\.exe$/, ""),
    });
  }
  return table;
}
