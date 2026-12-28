import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { dirname, extname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromeUserDataDirFrom } from "./chrome-profiles.ts";
import { detectHostPlatform } from "./host-platform.ts";
import { bridgePathsFrom, isSocketListening, remotesPathFrom } from "./paths.ts";

// src/ and dist/ both sit one level below the package root, next to extension/.
const packagedExtensionDir = fileURLToPath(new URL("../extension/personal", import.meta.url));
const packagedBridgeScript = fileURLToPath(new URL("../extension/personal-bridge/bridge.mjs", import.meta.url));
// Pages of the bundled extension that this one shows too.
const sharedPagesDir = fileURLToPath(new URL("../extension/tab-groups", import.meta.url));
const sharedPages = ["remote.js", "remote.css", "viewer.html", "viewer.js"];
// .ts from a checkout, .js from the package. Node runs both.
const codeExtension = extname(import.meta.url);
const remoteHostScripts = ["remote-host", "remote-ssh"].map((name) => `${name}${codeExtension}`);
const bridgeHostName = "dev.patchrome.bridge";
const remoteHostName = "dev.patchrome.remote";
const runProgram = promisify(execFile);

export interface ExtensionInstall {
  extensionDir: string;
  extensionId: string;
  extensionVersion: string;
  hostManifestPath: string;
}

// Chrome reads a user's native messaging hosts from this folder of its user data dir. On Windows it reads the
// registry instead, where a key under the user's own hive names a manifest kept beside the bridge.
function hostManifestPathFrom(env: NodeJS.ProcessEnv, hostName = bridgeHostName): string {
  if (process.platform === "win32") return join(bridgePathsFrom(env).bridgeDir, `${hostName}.json`);
  return join(chromeUserDataDirFrom(env), "NativeMessagingHosts", `${hostName}.json`);
}

const hostRegistryKeyOf = (hostName: string) => `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`;

// HKCU needs no administrator, and the key holds only the manifest's path.
async function registerHostOnWindows(hostName: string, hostManifestPath: string): Promise<void> {
  await runProgram(
    "reg.exe",
    ["add", hostRegistryKeyOf(hostName), "/ve", "/t", "REG_SZ", "/d", hostManifestPath, "/f"],
    { windowsHide: true },
  );
}

async function isHostRegisteredOnWindows(hostManifestPath: string): Promise<boolean> {
  return runProgram("reg.exe", ["query", hostRegistryKeyOf(bridgeHostName), "/ve"], { windowsHide: true }).then(
    ({ stdout }) => stdout.includes(hostManifestPath),
    () => false,
  );
}

// cmd.exe expands %name% inside a batch file, so a percent sign in a path is doubled to stay a percent sign.
function batchWord(text: string): string {
  return `"${text.replaceAll("%", "%%")}"`;
}

function launcherScript(...scriptWords: string[]): string {
  const words = [process.execPath, ...scriptWords];
  if (process.platform === "win32") return `@echo off\r\n${words.map(batchWord).join(" ")}\r\n`;
  return `#!/bin/sh\nexec ${words.map((word) => `"${word}"`).join(" ")}\n`;
}

// Chrome derives an extension's id from its public key: the first 16 bytes of the key's SHA-256, one letter
// a-p per half byte. The manifest pins the key, so the id is the same on every machine.
function extensionIdOf(publicKeyBase64: string): string {
  const digest = createHash("sha256").update(Buffer.from(publicKeyBase64, "base64")).digest().subarray(0, 16);
  return [...digest].map((byte) => String.fromCharCode(97 + (byte >> 4), 97 + (byte & 15))).join("");
}

async function readManifest(extensionDir: string): Promise<{ key: string; version: string }> {
  return JSON.parse(await readFile(join(extensionDir, "manifest.json"), "utf8")) as { key: string; version: string };
}

// Copies the extension and the bridge out of the package and tells Chrome where the bridge is. Chrome loads the
// copy, so a package cache that moves or a newer package never changes what Chrome runs until the next install.
export async function installExtension(env: NodeJS.ProcessEnv = process.env): Promise<ExtensionInstall> {
  const paths = bridgePathsFrom(env);
  const hostManifestPath = hostManifestPathFrom(env);
  await mkdir(paths.bridgeDir, { recursive: true });
  await mkdir(paths.runtimeDir, { recursive: true });
  await cp(packagedExtensionDir, paths.extensionDir, { recursive: true, force: true });
  await cp(packagedBridgeScript, paths.scriptPath, { force: true });
  for (const page of sharedPages) await cp(join(sharedPagesDir, page), join(paths.extensionDir, page), { force: true });
  await mkdir(paths.remoteDir, { recursive: true });
  // Node reads a .js file outside a package as CommonJS unless a package.json beside it says otherwise.
  await writeFile(join(paths.remoteDir, "package.json"), `${JSON.stringify({ type: "module" })}\n`);
  for (const script of remoteHostScripts)
    await cp(fileURLToPath(new URL(script, import.meta.url)), join(paths.remoteDir, script), { force: true });
  const { key, version } = await readManifest(paths.extensionDir);
  const extensionId = extensionIdOf(key);
  await registerHost(env, {
    hostName: bridgeHostName,
    description: "Connects the patchrome extension to the patchrome daemon.",
    launcherPath: paths.launcherPath,
    launcher: launcherScript(paths.scriptPath, paths.socketPath, paths.logPath),
    extensionId,
  });
  await registerHost(env, {
    hostName: remoteHostName,
    description: "Connects the patchrome extension to patchrome on other machines.",
    launcherPath: paths.remoteLauncherPath,
    launcher: launcherScript(join(paths.remoteDir, `remote-host${codeExtension}`), remotesPathFrom(env)),
    extensionId,
  });
  return { extensionDir: paths.extensionDir, extensionId, extensionVersion: version, hostManifestPath };
}

async function registerHost(
  env: NodeJS.ProcessEnv,
  host: { hostName: string; description: string; launcherPath: string; launcher: string; extensionId: string },
): Promise<void> {
  const { hostName, description, launcherPath, launcher, extensionId } = host;
  await writeFile(launcherPath, launcher);
  await chmod(launcherPath, 0o755);
  const manifestPath = hostManifestPathFrom(env, hostName);
  await mkdir(dirname(manifestPath), { recursive: true });
  const manifest = {
    name: hostName,
    description,
    path: launcherPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  if (process.platform === "win32") await registerHostOnWindows(hostName, manifestPath);
}

const extensionAnswerMs = 3_000;
const reloadWaitMs = 10_000;
const reloadPollMs = 250;

// One request to the running extension through the bridge, next to whatever daemon is connected. Undefined when
// Chrome is not running with the extension on, or the extension does not answer in time.
async function askRunningExtension(
  kind: "hello" | "reloadExtension",
  env: NodeJS.ProcessEnv,
  reload?: { expectedWorkerId?: string; reloadId: string },
  timeoutMs = extensionAnswerMs,
): Promise<unknown> {
  const id = `cli-${randomUUID()}`;
  return new Promise((done) => {
    const socket = connect(bridgePathsFrom(env).socketPath);
    let answer = "";
    const finish = (value: unknown) => {
      clearTimeout(expiry);
      socket.destroy();
      done(value);
    };
    const expiry = setTimeout(() => finish(undefined), timeoutMs);
    socket.setEncoding("utf8");
    socket.on("connect", () => socket.write(`${JSON.stringify({ id, kind, ...reload })}\n`));
    socket.on("data", (chunk: string) => {
      answer += chunk;
      if (!answer.includes("\n")) return;
      const parsed = JSON.parse(answer) as { id?: string; value?: unknown };
      // A bridge from before one-shot requests treats this connection as a daemon and answers something else.
      finish(parsed.id === id ? parsed.value : undefined);
    });
    socket.on("error", () => finish(undefined));
    socket.on("close", () => finish(undefined));
  });
}

interface RunningExtension {
  extensionVersion: string;
  workerStartedAtMs: number;
  workerId?: string;
  reloadId?: string;
}

async function runningExtension(
  env: NodeJS.ProcessEnv,
  timeoutMs = extensionAnswerMs,
): Promise<RunningExtension | undefined> {
  return (await askRunningExtension("hello", env, undefined, timeoutMs)) as RunningExtension | undefined;
}

export interface ExtensionUpdate extends ExtensionInstall {
  // Undefined when Chrome was not running with the extension on; it loads the new files at its next start.
  runningVersion: string | undefined;
  isReloaded: boolean;
}

// Copies the new files, then has the running extension reload itself, which closes patchrome's tabs, hands the
// person's tabs back and ends the daemon. Chrome reads an unpacked extension from its folder on every reload.
export async function updateExtension(env: NodeJS.ProcessEnv = process.env): Promise<ExtensionUpdate> {
  const install = await installExtension(env);
  const before = await runningExtension(env);
  const reloadId = randomUUID();
  if (
    before === undefined ||
    (await askRunningExtension("reloadExtension", env, { expectedWorkerId: before.workerId, reloadId })) === undefined
  )
    return { ...install, runningVersion: before?.extensionVersion, isReloaded: false };
  const deadlineMs = Date.now() + reloadWaitMs;
  while (Date.now() < deadlineMs) {
    await sleep(reloadPollMs);
    const after = await runningExtension(env, Math.min(extensionAnswerMs, Math.max(1, deadlineMs - Date.now())));
    if (
      after !== undefined &&
      (before.workerId === undefined
        ? after.workerStartedAtMs !== before.workerStartedAtMs
        : after.workerId !== before.workerId && after.reloadId === reloadId)
    )
      return {
        ...install,
        runningVersion: after.extensionVersion,
        isReloaded: after.extensionVersion === install.extensionVersion,
      };
  }
  return { ...install, runningVersion: before.extensionVersion, isReloaded: false };
}

// Chrome has no way to load an unpacked extension into the person's own profile from outside, so the person
// does that one step. This opens the page for it and puts the folder on the clipboard, since a file dialog
// hides a dot folder. Undefined on a host with no clipboard command.
export async function openChromeExtensionsPage(extensionDir: string): Promise<{ isPathCopied: boolean }> {
  const run = (command: string, args: string[], input?: string) =>
    new Promise<boolean>((done) => {
      const child = spawn(command, args, { stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore"] });
      child.on("error", () => done(false));
      child.on("close", (code) => done(code === 0));
      child.stdin?.end(input);
    });
  switch (detectHostPlatform()) {
    case "macos":
      await run("open", ["-a", "Google Chrome", "chrome://extensions"]);
      return { isPathCopied: await run("pbcopy", [], extensionDir) };
    case "linux":
      spawn("google-chrome", ["chrome://extensions"], { stdio: "ignore", detached: true })
        .on("error", () => {})
        .unref();
      return { isPathCopied: false };
    case "windows":
      // `start` finds chrome.exe through the App Paths registry key, as the Run box does.
      await run("cmd.exe", ["/d", "/c", "start", "", "chrome", "chrome://extensions"]);
      return { isPathCopied: await run("clip.exe", [], extensionDir) };
    case "wsl":
    case "unsupported":
      return { isPathCopied: false };
  }
}

export interface ExtensionStatus {
  isInstalled: boolean;
  isBridgeCurrent: boolean;
  isListening: boolean;
  isConnected: boolean;
  installedVersion: string | undefined;
  // The version Chrome is running now, which lags the installed one until the extension reloads.
  runningVersion: string | undefined;
  packagedVersion: string;
  extensionDir: string;
  hostManifestPath: string;
}

export async function readExtensionStatus(env: NodeJS.ProcessEnv = process.env): Promise<ExtensionStatus> {
  const paths = bridgePathsFrom(env);
  const hostManifestPath = hostManifestPathFrom(env);
  const exists = (path: string) =>
    access(path).then(
      () => true,
      () => false,
    );
  const installedVersion = await readManifest(paths.extensionDir).then(
    (manifest) => manifest.version,
    () => undefined,
  );
  const running = await runningExtension(env);
  const installedBridge = await readFile(paths.scriptPath).catch(() => undefined);
  return {
    isBridgeCurrent: installedBridge?.equals(await readFile(packagedBridgeScript)) ?? false,
    isInstalled:
      installedBridge !== undefined &&
      installedVersion !== undefined &&
      (await exists(hostManifestPath)) &&
      (await exists(paths.launcherPath)) &&
      (process.platform !== "win32" || (await isHostRegisteredOnWindows(hostManifestPath))),
    isListening: running !== undefined || (await isSocketListening(paths.socketPath)),
    isConnected: running !== undefined,
    installedVersion,
    runningVersion: running?.extensionVersion,
    packagedVersion: (await readManifest(packagedExtensionDir)).version,
    extensionDir: paths.extensionDir,
    hostManifestPath,
  };
}

export function bridgeFailure(status: ExtensionStatus): { message: string; hint: string } {
  if (!status.isInstalled) return { message: "patchrome is not installed", hint: "run `patchrome extension install`" };
  if (!status.isBridgeCurrent)
    return {
      message: "the installed Chrome bridge differs from this package",
      hint: "run `patchrome extension update`",
    };
  return {
    message: status.isListening
      ? "the Chrome bridge answered but the extension did not"
      : "no Chrome bridge is listening",
    hint: status.isListening
      ? "click Reload on the patchrome card in chrome://extensions"
      : "open chrome://extensions and check that patchrome is enabled",
  };
}
