import { createHash } from "node:crypto";
import { chmod, readdir, rm } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join, resolve as resolvePath, win32 } from "node:path";

import { CommandError } from "./protocol.ts";
import { isDaemonOnWindowsFrom, windowsCacheRootsFrom } from "./wsl-windows-daemon.ts";

const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
// macOS caps a unix socket path at 104 bytes including the terminating NUL.
const maxSocketPathBytes = 103;
const defaultIdleMs = 30 * 60 * 1000;
const defaultSessionIdleMs = 15 * 60 * 1000;

export function isValidName(name: string): boolean {
  return namePattern.test(name);
}

// On WSL with the daemon on Windows, the files are the Windows daemon's own, read through the drive mount.
export function cacheRoot(env: NodeJS.ProcessEnv = process.env): string {
  if (env.PATCHROME_HOME !== undefined) return env.PATCHROME_HOME;
  if (isDaemonOnWindowsFrom(env)) return windowsCacheRootsFrom(env).mountedCacheRoot;
  return join(homedir(), ".cache", "patchrome");
}

// One log for every profile, so a copy from one profile into another shows up in one place.
export function auditLogPathFrom(env: NodeJS.ProcessEnv = process.env): string {
  return join(cacheRoot(env), "copy-audit.jsonl");
}

// The machines a person added to the button in patchrome's Chrome, for every profile.
export function remotesPathFrom(env: NodeJS.ProcessEnv = process.env): string {
  return join(cacheRoot(env), "remotes.json");
}

// macOS names the app asking for Touch ID, so the approval prompt runs from a patchrome.app built here.
export function approvalBundlesDirFrom(env: NodeJS.ProcessEnv = process.env): string {
  return join(cacheRoot(env), "approval-app");
}

// Where `patchrome extension install` puts the files Chrome loads and runs. A cache folder can be wiped, which
// would break the loaded extension, so they live in the home folder. PATCHROME_HOME moves them with everything else.
export function installRoot(env: NodeJS.ProcessEnv = process.env): string {
  return env.PATCHROME_HOME ?? join(homedir(), ".patchrome");
}

// One bridge serves the person's Chrome, whatever patchrome profile drives it. On macOS Chrome starts the bridge
// without the terminal's folder access, so its files live here and not in the package, which may sit in Documents.
export interface BridgePaths {
  bridgeDir: string;
  runtimeDir: string;
  socketPath: string;
  launcherPath: string;
  scriptPath: string;
  logPath: string;
  // The copy of the extension that Chrome loads; it survives a package cache that moves.
  // The host that connects the extension to other machines.
  remoteDir: string;
  remoteLauncherPath: string;
  extensionDir: string;
}

export function bridgePathsFrom(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): BridgePaths {
  const bridgeDir = join(installRoot(env), "bridge");
  // The socket and the log are made while Chrome runs, so they stay with the other runtime files.
  const runtimeDir = resolvePath(cacheRoot(env), "bridge");
  const socketPath = localSocketPathIn(runtimeDir, "bridge", platform);
  if (!isNamedPipe(socketPath) && Buffer.byteLength(socketPath) > maxSocketPathBytes)
    throw new CommandError(
      "bad_args",
      `bridge path ${socketPath} is over ${maxSocketPathBytes} bytes`,
      "use a shorter PATCHROME_HOME",
    );
  return {
    bridgeDir,
    runtimeDir,
    socketPath,
    // Chrome on Windows starts a host through cmd.exe, which runs a batch file and not a shell script.
    launcherPath: join(bridgeDir, platform === "win32" ? "patchrome-bridge.bat" : "patchrome-bridge"),
    scriptPath: join(bridgeDir, "bridge.mjs"),
    logPath: join(runtimeDir, "bridge.log"),
    remoteDir: join(bridgeDir, "remote"),
    remoteLauncherPath: join(bridgeDir, platform === "win32" ? "patchrome-remote.bat" : "patchrome-remote"),
    extensionDir: join(installRoot(env), "extension"),
  };
}

export interface ProfilePaths {
  profileDir: string;
  profileConfigPath: string;
  chromeProfileDir: string;
  socketPath: string;
  // Where a personal profile's relay listens for Patchright.
  relaySocketPath: string;
  lockDir: string;
  // Holds the listening daemon's pid, so a client can end a daemon that stopped answering.
  pidPath: string;
  logPath: string;
  sessionsDir: string;
  savedSessionsPath: string;
  proxyConfigPath: string;
  proxySecretsPath: string;
}

const namedPipePrefix = "\\\\.\\pipe\\";

export function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith(namedPipePrefix);
}

// Windows has no socket files: Node listens on a named pipe there, and every pipe on the machine shares one
// namespace. The folder's hash keeps two cache roots, and two people on one machine, on different pipes.
// Windows lets other accounts read a pipe but not write to it, so only its owner can send a command.
function localSocketPathIn(dir: string, name: string, platform: NodeJS.Platform): string {
  if (platform !== "win32") return join(dir, `${name}.sock`);
  const folderHash = createHash("sha256").update(dir.toLowerCase()).digest("hex").slice(0, 16);
  return `${namedPipePrefix}patchrome-${folderHash}-${name}`;
}

// Whether a listener holds the socket. Opening a pipe to look would count as a connection to its listener, so
// a pipe is found in the list Windows keeps of them.
export async function isSocketListening(socketPath: string): Promise<boolean> {
  if (!isNamedPipe(socketPath))
    return new Promise<boolean>((resolve) => {
      const socket = connect(socketPath);
      socket.once("connect", () => {
        socket.destroy();
        resolve(true);
      });
      socket.once("error", () => resolve(false));
    });
  const pipeNames = await readdir(namedPipePrefix).catch((): string[] => []);
  return pipeNames.includes(socketPath.slice(namedPipePrefix.length));
}

// A socket file outlives its listener, so the next daemon removes it before listening. A named pipe goes with
// its listener, and Windows refuses to delete one by path.
export async function removeSocketFile(socketPath: string): Promise<void> {
  if (isNamedPipe(socketPath)) return;
  await rm(socketPath, { force: true });
}

export async function restrictSocketFileToOwner(socketPath: string): Promise<void> {
  if (isNamedPipe(socketPath)) return;
  await chmod(socketPath, 0o600);
}

export function profilePaths(
  profile: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): ProfilePaths {
  const profileDir = join(cacheRoot(env), profile);
  // The pipes are named after the folder as the daemon on Windows spells it, not after its mount in WSL.
  const isOnWindows = isDaemonOnWindowsFrom(env);
  const socketDir = isOnWindows ? win32.join(windowsCacheRootsFrom(env).windowsCacheRoot, profile) : profileDir;
  const socketPlatform = isOnWindows ? "win32" : platform;
  const socketPath = localSocketPathIn(socketDir, "daemon", socketPlatform);
  if (!isNamedPipe(socketPath) && Buffer.byteLength(socketPath) > maxSocketPathBytes) {
    throw new CommandError(
      "bad_args",
      `socket path ${socketPath} is over ${maxSocketPathBytes} bytes`,
      "use a shorter --profile name or PATCHROME_HOME",
    );
  }
  return {
    profileDir,
    profileConfigPath: join(profileDir, "profile.json"),
    chromeProfileDir: join(profileDir, "chrome-profile"),
    socketPath,
    relaySocketPath: localSocketPathIn(socketDir, "relay", socketPlatform),
    lockDir: join(profileDir, "daemon.lock"),
    pidPath: join(profileDir, "daemon.pid"),
    logPath: join(profileDir, "daemon.log"),
    sessionsDir: join(profileDir, "sessions"),
    savedSessionsPath: join(profileDir, "sessions.json"),
    proxyConfigPath: join(profileDir, "proxies.json"),
    proxySecretsPath: join(profileDir, "proxy-secrets.json"),
  };
}

// Session names come from agent ids and ttys. Escaping is reversible, so `a/b` and `a_b` get different folders.
export function sessionFolderName(session: string): string {
  return session.replace(/[^A-Za-z0-9.-]/g, (char) => `_${char.codePointAt(0)?.toString(16)}_`);
}

// Local test runs set this so Chrome opens no window and never takes focus from the developer's apps.
// Only "1" turns it on; the product and CI run headed.
export function isTestHeadlessFrom(env: NodeJS.ProcessEnv): boolean {
  const raw = env.PATCHROME_TEST_HEADLESS;
  if (raw === undefined || raw === "") return false;
  if (raw !== "1") throw new CommandError("bad_args", `PATCHROME_TEST_HEADLESS must be 1 or unset, got ${raw}`);
  return true;
}

export function idleMsFrom(env: NodeJS.ProcessEnv): number {
  return positiveMsFrom(env, "PATCHROME_IDLE_MS", defaultIdleMs);
}

// How long a session may go without a command before the daemon closes its tabs. Its next command reopens them.
export function sessionIdleMsFrom(env: NodeJS.ProcessEnv): number {
  return positiveMsFrom(env, "PATCHROME_SESSION_IDLE_MS", defaultSessionIdleMs);
}

function positiveMsFrom(env: NodeJS.ProcessEnv, variable: string, fallbackMs: number): number {
  const raw = env[variable];
  if (raw === undefined) return fallbackMs;
  const ms = Number(raw);
  if (!Number.isInteger(ms) || ms <= 0) {
    throw new CommandError("bad_args", `${variable} must be a positive integer, got ${raw}`);
  }
  return ms;
}
