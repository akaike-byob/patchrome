import { execFile, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Duplex } from "node:stream";
import { promisify } from "node:util";
import { z } from "zod";
import { currentBuildId } from "./build-id.ts";
import { detectHostPlatform } from "./host-platform.ts";
import { CommandError } from "./protocol.ts";
import { isSameOrInside } from "./uploads.ts";

const run = promisify(execFile);
// A first run downloads the Windows package through npx before it can answer.
const windowsCliTimeoutMs = 120_000;

// On WSL the person's Chrome is the Windows one. A daemon on Windows drives it directly, and agents in WSL and
// on Windows then share that one daemon, its Chrome and its logins. The CLI in WSL stays a Linux program: it
// reaches the daemon's named pipe through a small node.exe relay, since WSL interop carries a Windows
// program's stdin and stdout and nothing else.
export const daemonHosts = ["windows", "wsl"] as const;
export type DaemonHost = (typeof daemonHosts)[number];

// PATCHROME_HOME names a folder inside WSL, which a daemon on Windows cannot own, so it keeps the daemon in WSL.
export function isDaemonOnWindowsFrom(env: NodeJS.ProcessEnv): boolean {
  if (env.PATCHROME_HOME !== undefined) return false;
  const raw = env.PATCHROME_DAEMON_HOST;
  if (raw !== undefined && raw !== "" && !daemonHosts.some((host) => host === raw)) {
    throw new CommandError("bad_args", `PATCHROME_DAEMON_HOST must be ${daemonHosts.join(" or ")}, got ${raw}`);
  }
  if (raw === "wsl") return false;
  return detectHostPlatform(process.platform, env) === "wsl";
}

// The same folder under its two names: as Windows spells it, and where WSL mounts it.
export interface WindowsCacheRoots {
  windowsCacheRoot: string;
  mountedCacheRoot: string;
}

const endpointSchema = z.object({ cacheRoot: z.string() });
const cacheRootsSchema = z.object({ windowsCacheRoot: z.string(), mountedCacheRoot: z.string() });

let knownCacheRoots: WindowsCacheRoots | undefined;

// Only the Windows patchrome knows where its files are, and asking it costs a Windows process, so the answer is
// kept in WSL. Every start of the daemon refreshes it.
export function windowsCacheRootsFrom(env: NodeJS.ProcessEnv): WindowsCacheRoots {
  if (knownCacheRoots !== undefined) return knownCacheRoots;
  try {
    knownCacheRoots = cacheRootsSchema.parse(JSON.parse(readFileSync(cacheRootsRecordPath(), "utf8")));
    return knownCacheRoots;
  } catch {
    // No record yet, or one a person edited: ask again.
  }
  let stdout: string;
  try {
    const { file, args } = windowsCliCommand(env);
    stdout = execFileSync(file, [...args, "__daemon-endpoint"], {
      cwd: windowsDriveDir(),
      encoding: "utf8",
      timeout: windowsCliTimeoutMs,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    throw windowsCliFailure(err);
  }
  return rememberCacheRoots(stdout, env);
}

// Starts the daemon on Windows unless one runs, and replaces one older than the Windows patchrome. The Windows
// CLI does both under its own start lock, which a pid from WSL could not hold.
export async function startWindowsDaemon(profile: string, env: NodeJS.ProcessEnv): Promise<void> {
  const { file, args } = windowsCliCommand(env);
  const { stdout } = await run(file, [...args, "__daemon-endpoint", "--profile", profile, "--start"], {
    cwd: windowsDriveDir(),
    env: withDaemonSettings(env),
    timeout: windowsCliTimeoutMs,
  }).catch((err: unknown) => {
    throw windowsCliFailure(err);
  });
  rememberCacheRoots(stdout, env);
}

// What a daemon reads from its environment when it starts.
const daemonSettings = ["PATCHROME_POINTER", "PATCHROME_IDLE_MS", "PATCHROME_SESSION_IDLE_MS"];

// WSL hands a Windows program only the variables that WSLENV names.
function withDaemonSettings(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const passedOn = [env.WSLENV, ...daemonSettings.filter((name) => env[name] !== undefined)];
  return { ...env, WSLENV: passedOn.filter((entry) => entry !== undefined && entry !== "").join(":") };
}

// Runs the words on the Windows patchrome with this terminal, and gives back its exit code.
export function runWindowsCli(argv: string[], env: NodeJS.ProcessEnv): Promise<number> {
  const { file, args } = windowsCliCommand(env);
  return new Promise((done, fail) => {
    const cli = spawn(file, [...args, ...argv], { cwd: windowsDriveDir(), stdio: "inherit" });
    cli.once("error", (err) => fail(windowsCliFailure(err)));
    cli.once("exit", (code) => done(code ?? 1));
  });
}

function rememberCacheRoots(stdout: string, env: NodeJS.ProcessEnv): WindowsCacheRoots {
  const answer = stdout.trim().split(/\r?\n/).at(-1) ?? "";
  let windowsCacheRoot: string;
  try {
    windowsCacheRoot = endpointSchema.parse(JSON.parse(answer)).cacheRoot;
  } catch {
    throw windowsCliFailure(new Error(`it answered ${JSON.stringify(answer)}`));
  }
  const roots = { windowsCacheRoot, mountedCacheRoot: toWslPath(windowsCacheRoot, env) };
  if (knownCacheRoots?.windowsCacheRoot !== windowsCacheRoot) {
    const recordPath = cacheRootsRecordPath();
    mkdirSync(dirname(recordPath), { recursive: true });
    writeFileSync(recordPath, `${JSON.stringify(roots, null, 2)}\n`);
  }
  knownCacheRoots = roots;
  return roots;
}

function cacheRootsRecordPath(): string {
  return join(homedir(), ".cache", "patchrome", "windows-daemon.json");
}

// The Windows patchrome of this same release, so the CLI in WSL and the daemon it starts are one build. A
// checkout has no release to fetch, so PATCHROME_WINDOWS_CLI names its bin/patchrome.js as a Windows path.
function windowsCliCommand(env: NodeJS.ProcessEnv): { file: string; args: string[] } {
  const checkoutCli = env.PATCHROME_WINDOWS_CLI;
  if (checkoutCli !== undefined && checkoutCli !== "") return { file: "node.exe", args: [checkoutCli] };
  const [version] = currentBuildId(env).split("+");
  return { file: "cmd.exe", args: ["/d", "/c", "npx", "-y", `patchrome@${version}`] };
}

// cmd.exe refuses a folder inside WSL as its working folder and prints a warning into its output.
function windowsDriveDir(): string | undefined {
  return existsSync("/mnt/c") ? "/mnt/c" : undefined;
}

function windowsCliFailure(err: unknown): CommandError {
  const stderr = (err as { stderr?: string | Buffer }).stderr?.toString().trim();
  return new CommandError(
    "setup_required",
    `patchrome on WSL uses the daemon on Windows, and the Windows patchrome failed: ${stderr || String(err)}`,
    "install Node.js 24.2 or newer on Windows and keep Windows programs on the WSL PATH, or set PATCHROME_DAEMON_HOST=wsl to run the daemon inside WSL",
  );
}

function distroFrom(env: NodeJS.ProcessEnv): string {
  const distro = env.WSL_DISTRO_NAME;
  if (distro === undefined || distro === "")
    throw new CommandError("setup_required", "WSL_DISTRO_NAME is unset, so Windows cannot be told where a WSL file is");
  return distro;
}

// A file in WSL as the daemon on Windows opens it: a drive path for the Windows disks, the WSL share otherwise.
export function toWindowsPath(wslPath: string, env: NodeJS.ProcessEnv): string {
  const onDrive = /^\/mnt\/([a-z])(?:\/(.*))?$/.exec(wslPath);
  if (onDrive !== null) return `${onDrive[1]?.toUpperCase()}:\\${(onDrive[2] ?? "").replaceAll("/", "\\")}`;
  return `\\\\wsl.localhost\\${distroFrom(env)}${wslPath.replaceAll("/", "\\")}`;
}

export function toWslPath(windowsPath: string, env: NodeJS.ProcessEnv): string {
  const onDrive = /^([A-Za-z]):[\\/](.*)$/.exec(windowsPath);
  if (onDrive !== null) return `/mnt/${onDrive[1]?.toLowerCase()}/${(onDrive[2] ?? "").replaceAll("\\", "/")}`;
  const shareRoot = `\\\\wsl.localhost\\${distroFrom(env)}\\`;
  if (windowsPath.toLowerCase().startsWith(shareRoot.toLowerCase()))
    return `/${windowsPath.slice(shareRoot.length).replaceAll("\\", "/")}`;
  return windowsPath;
}

// The request arguments that name a file. The CLI makes them absolute; the daemon on Windows opens them.
const filePathArgs = ["out", "file", "schema", "from", "chromeUserDataDir"] as const;
// The arguments whose real place decides whether a person is asked. Windows may not follow a symlink made in WSL,
// and does not know the home folder there, so both questions are settled on this side.
const uploadPathArgs = ["files", "workingDir"] as const;

// The daemon echoes the paths it was given and names the files it wrote under its cache folder. Only those
// two kinds are rewritten, so a Windows path in a page's own text reaches the caller as the page wrote it.
export interface WslPathRewrite {
  args: Record<string, unknown>;
  toWslPaths: (text: string) => string;
}

export function rewritePathsForWindows(args: Record<string, unknown>, env: NodeJS.ProcessEnv): WslPathRewrite {
  const { windowsCacheRoot } = windowsCacheRootsFrom(env);
  const sentPaths: Array<{ windowsPath: string; wslPath: string }> = [];
  const windowsArgs = { ...args };
  for (const name of filePathArgs) {
    const wslPath = args[name];
    if (typeof wslPath !== "string" || !wslPath.startsWith("/")) continue;
    const windowsPath = toWindowsPath(wslPath, env);
    windowsArgs[name] = windowsPath;
    sentPaths.push({ windowsPath, wslPath });
  }
  const sendRealPath = (wslPath: string) => {
    const windowsPath = toWindowsPath(realPathOf(wslPath), env);
    sentPaths.push({ windowsPath, wslPath });
    return windowsPath;
  };
  for (const name of uploadPathArgs) {
    const given = args[name];
    if (Array.isArray(given)) windowsArgs[name] = given.map((path) => sendRealPath(String(path)));
    else if (typeof given === "string")
      windowsArgs[name] = isSameOrInside(realPathOf(given), realPathOf(homedir())) ? undefined : sendRealPath(given);
  }
  const underCacheRoot = new RegExp(`${windowsCacheRoot.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\\\[^\\s"']*`, "gi");
  return {
    args: windowsArgs,
    toWslPaths: (text) =>
      sentPaths
        .reduce((rewritten, { windowsPath, wslPath }) => rewritten.replaceAll(windowsPath, wslPath), text)
        .replace(underCacheRoot, (windowsPath) => toWslPath(windowsPath, env)),
  };
}

// A path that does not resolve goes on as it is, and the daemon reports it.
function realPathOf(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// What a request needs from a connection to the daemon, whether a socket or the relay below carries it.
export type DaemonSocket = Duplex & { ref(): unknown; unref(): unknown };

// Runs in the Windows Node. It says `ready` once the pipe is open, so the caller can tell a daemon that is
// not running from one that has not answered yet. Single quotes only: the script crosses a Windows command line.
const relayScript = [
  "const socket = require('node:net').connect(process.argv[1]);",
  "socket.once('error', () => process.exit(1));",
  "socket.once('connect', () => {",
  "  process.stdout.write('ready\\n');",
  "  process.stdin.pipe(socket);",
  "  socket.pipe(process.stdout);",
  "});",
  // Destroying stdin lets Node exit once stdout has drained; process.exit could cut the last answer short.
  "socket.once('close', () => process.stdin.destroy());",
].join("\n");
const relayReadyLine = "ready\n";

// Undefined when no daemon listens on the pipe, as a refused socket connection would be.
export function connectThroughWindowsRelay(pipePath: string): Promise<DaemonSocket | undefined> {
  return new Promise((resolve) => {
    const relay = spawn("node.exe", ["-e", relayScript, pipePath], {
      cwd: windowsDriveDir(),
      stdio: ["pipe", "pipe", "ignore"],
    });
    // Stdio pipes are sockets underneath, which is what lets an idle connection stop holding the process open.
    const toDaemon = relay.stdin as Socket;
    const fromDaemon = relay.stdout as Socket;
    relay.once("error", () => resolve(undefined));
    relay.once("exit", () => resolve(undefined));
    toDaemon.on("error", () => {
      // The relay is gone; its exit closes the connection below.
    });
    fromDaemon.once("data", (chunk: Buffer) => {
      fromDaemon.pause();
      if (!chunk.toString("utf8").startsWith(relayReadyLine)) {
        relay.kill();
        resolve(undefined);
        return;
      }
      const duplex = new Duplex({
        read: () => fromDaemon.resume(),
        write: (data: Buffer, _encoding, done) => toDaemon.write(data, done),
        final: (done) => toDaemon.end(done),
        destroy: (err, done) => {
          relay.kill();
          done(err);
        },
      });
      const answered = chunk.subarray(relayReadyLine.length);
      if (answered.length > 0) duplex.push(answered);
      fromDaemon.on("data", (data: Buffer) => {
        if (!duplex.push(data)) fromDaemon.pause();
      });
      fromDaemon.once("end", () => duplex.push(null));
      const connection = Object.assign(duplex, {
        ref: () => {
          relay.ref();
          toDaemon.ref();
          fromDaemon.ref();
        },
        unref: () => {
          relay.unref();
          toDaemon.unref();
          fromDaemon.unref();
        },
      });
      relay.once("exit", () => connection.destroy());
      resolve(connection);
    });
  });
}
