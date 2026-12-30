import { createHash, X509Certificate } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { currentBuildId, isNewerBuild } from "./build-id.ts";
import { CopyGuard, type HostPrompts } from "./copy-guard.ts";
import { pointerLookFrom, pointerLooks } from "./pointer-mark.ts";
import { settleWithin } from "./deadline.ts";
import { RemoteTabs } from "./remote-tabs.ts";
import { chromeUserDataDirFrom } from "./chrome-profiles.ts";
import { detectHostPlatform } from "./host-platform.ts";
import { hostPromptsFor } from "./host-prompts.ts";
import { restoreSession, runCommand, type CommandCall, type CommandContext } from "./commands.ts";
import { chromeHostFor, PatchrightEngine, type BrowserEngine } from "./engine.ts";
import { PersonalChromeEngine } from "./personal-chrome-engine.ts";
import { noteViewerStreams } from "./pdf-tab.ts";
import { chromeLaunchError, listDisplays, resolveDisplay } from "./display.ts";
import { focusGuardFor } from "./focus.ts";
import { PageDiagnostics } from "./diagnostics.ts";
import { SessionEvents } from "./events.ts";
import { Handoffs } from "./handoffs.ts";
import { NetworkLog } from "./network.ts";
import { appendHistoryStep, historyFileName, isReplayable, replayStep } from "./history.ts";
import {
  approvalBundlesDirFrom,
  auditLogPathFrom,
  bridgePathsFrom,
  idleMsFrom,
  sessionIdleMsFrom,
  isTestHeadlessFrom,
  profilePaths,
  removeSocketFile,
  remotesPathFrom,
  restrictSocketFileToOwner,
  sessionFolderName,
} from "./paths.ts";
import { fixProfileMode } from "./profile-mode.ts";
import { ProxyRouting } from "./proxy-routing.ts";
import {
  approvalAllowanceMs,
  CommandError,
  isCommandName,
  type CommandData,
  type DaemonRequest,
  type DaemonResponse,
  type DaemonStreamLine,
} from "./protocol.ts";
import { RouteTable } from "./routes.ts";
import { loadSavedSessions, pruneSessionFolders, saveSessions } from "./session-store.ts";
import { SessionRegistry, type SavedSession, type Tab } from "./sessions.ts";
import { dropSavedTabGroups, endLeftoverChrome } from "./leftover-chrome.ts";
import { tabGroupColorFor, tabGroupTitleFor } from "./tab-groups.ts";
import { parseJsonInput } from "./validate.ts";

// Integration tests run a daemon inside the test process, where code answers the copy prompt. Neither option
// can be set from outside: the `__daemon` entrypoint passes none, so a spawned daemon always asks a person.
// Chrome takes the front before Playwright reports a popup, and on a loaded machine up to a few hundred ms after.
// How long a daemon whose Chrome never started keeps answering, so the command that started it hears why.
const launchFailureGraceMs = 3_000;
// The client gives up 30 s past a command's timeout. Answering 5 s sooner frees the session's queue for its next
// command, and takes no time the client would still have waited.
const commandGraceMs = 25_000;
// Closing a frozen Chrome never finishes. Exiting anyway lets Patchright kill it on the way out.
const engineCloseTimeoutMs = 10_000;

export interface ChromeHealthCheck {
  intervalMs: number;
  answerTimeoutMs: number;
  // Consecutive unanswered checks after which the daemon restarts. Saved sessions come back on their next command.
  missesBeforeRestart: number;
}

const defaultChromeHealthCheck: ChromeHealthCheck = {
  intervalMs: 30_000,
  answerTimeoutMs: 5_000,
  missesBeforeRestart: 3,
};

export interface DaemonOptions {
  prompts?: HostPrompts;
  exitProcess?: (code: number) => void;
  // PEM certificates Chrome and `proxy test` trust, so tests can run HTTPS proxies on self-signed certificates.
  trustedCertificates?: string[];
  // Tests shorten the checks, so a frozen Chrome shows up in seconds.
  chromeHealthCheck?: ChromeHealthCheck;
}

export async function runDaemon(
  profile: string,
  env: NodeJS.ProcessEnv = process.env,
  options: DaemonOptions = {},
): Promise<void> {
  const paths = profilePaths(profile, env);
  const idleMs = idleMsFrom(env);
  const sessionIdleMs = sessionIdleMsFrom(env);
  const log = (message: string) => process.stdout.write(`${new Date().toISOString()} ${message}\n`);

  await mkdir(paths.chromeProfileDir, { recursive: true });
  await removeSocketFile(paths.socketPath);
  const { mode } = await fixProfileMode(paths, profile, undefined);
  const pruned = await pruneSessionFolders(paths.sessionsDir, Date.now());
  if (pruned.length > 0) log(`pruned ${pruned.length} session folders older than 7 days`);
  // Sessions wait here until their first command, so a restart does not reload every site at once.
  const awaitingRestore = new Map<string, SavedSession>(
    (await loadSavedSessions(paths.savedSessionsPath, Date.now())).map((saved) => [saved.name, saved]),
  );
  let isSavingSessions = true;
  let saveTimer: NodeJS.Timeout | undefined;
  const saveSessionsNow = async () => {
    clearTimeout(saveTimer);
    saveTimer = undefined;
    // A session mid-restore stays saved as it was, so a crash during the restore cannot save its first few tabs over it.
    const live = registry.savedSessions().filter((saved) => !awaitingRestore.has(saved.name));
    await saveSessions(paths.savedSessionsPath, [...live, ...awaitingRestore.values()], Date.now()).catch(
      (err: unknown) => log(`saving sessions.json failed: ${String(err)}`),
    );
  };
  const scheduleSessionsSave = () => {
    if (!isSavingSessions || saveTimer !== undefined) return;
    saveTimer = setTimeout(() => void saveSessionsNow(), 100);
  };

  const isHeadless = isTestHeadlessFrom(env);
  const hostPlatform = detectHostPlatform();
  const chromeHost = chromeHostFor(hostPlatform);
  const engine = ((): BrowserEngine => {
    switch (mode) {
      case "stealth":
      case "debug":
        return new PatchrightEngine({
          chromeHost,
          isHeadless,
          // macOS Chrome keeps running with no window open; Windows and Linux Chrome quit with their last one.
          chromeQuitsWithLastWindow: !isHeadless && hostPlatform !== "macos",
          trustedSpkiHashes: (options.trustedCertificates ?? []).map(spkiHashOf),
        });
      case "personal":
        return new PersonalChromeEngine({
          bridgeSocketPath: bridgePathsFrom(env).socketPath,
          endpointSocketPath: paths.relaySocketPath,
          hostPlatform,
        });
    }
  })();
  const focusGuard = focusGuardFor({
    platform: process.platform,
    isHeadless,
    userDataDir: mode === "personal" ? chromeUserDataDirFrom(env) : paths.chromeProfileDir,
    isPersonsChrome: mode === "personal",
    log,
  });
  const proxy = new ProxyRouting({
    paths: { configPath: paths.proxyConfigPath, secretsPath: paths.proxySecretsPath },
    engine,
    auditLogPath: auditLogPathFrom(env),
    profile,
    log,
  });
  const events = new SessionEvents();
  const handoffs = new Handoffs({
    log,
    onSettled: (session) => {
      // The idle clocks start over once the person is done, as they do after a command.
      lastCommandAtMs.set(session, Date.now());
      resetIdleTimer();
    },
  });
  const network = new NetworkLog(
    (entry) => events.publish(entry.session, { kind: "response", tabId: entry.tabId, entry, atMs: Date.now() }),
    (session) => handoffs.isWaiting(session),
  );
  const routes = new RouteTable();
  const diagnostics = new PageDiagnostics((tab, pageError) =>
    events.publish(tab.session, { kind: "error", tabId: tab.id, pageError, atMs: Date.now() }),
  );
  const consoleCaptureByTab = new WeakMap<object, Promise<void>>();
  // One regroup at a time per session, so two tabs opened together join one group instead of starting two.
  // A tab group is a label for people watching the browser, so a failure is logged and never fails a command.
  // Isolated sessions stay ungrouped: Chrome keeps each CDP browser context out of reach of extensions, and
  // chrome.tabs.get answers "No tab with id" for their tabs.
  const regroupQueues = new Map<string, Promise<void>>();
  const regroupTabs = (session: string): Promise<void> => {
    const regrouped = (regroupQueues.get(session) ?? Promise.resolve())
      .then(async () => {
        await launched;
        const pages = registry.openTabsOf(session).map((tab) => tab.page);
        if (pages.length === 0 || registry.browserContextOf(session) !== undefined) return;
        await engine.groupTabs(pages, tabGroupTitleFor(session, registry.labelOf(session)), tabGroupColorFor(session));
      })
      .catch((err: unknown) => {
        log(`${session} tab grouping failed: ${String(err).split("\n")[0]}`);
      });
    regroupQueues.set(session, regrouped);
    void regrouped.then(() => {
      if (regroupQueues.get(session) === regrouped) regroupQueues.delete(session);
    });
    return regrouped;
  };
  const registry = new SessionRegistry(
    (tab) => {
      network.record(tab);
      noteViewerStreams(tab.page);
      routes.track(tab);
      tab.page.on("framenavigated", (frame) => {
        // An address the person lands on can carry a code too.
        if (frame === tab.page.mainFrame() && !handoffs.isWaiting(tab.session))
          events.publish(tab.session, { kind: "navigation", tabId: tab.id, url: frame.url(), atMs: Date.now() });
      });
      tab.page.on("load", () => {
        if (handoffs.isWaiting(tab.session)) return;
        events.publish(tab.session, { kind: "load", tabId: tab.id, url: tab.page.url(), atMs: Date.now() });
      });
      void regroupTabs(tab.session);
      switch (mode) {
        case "stealth":
        case "personal":
          break;
        case "debug":
          consoleCaptureByTab.set(
            tab,
            engine
              .openCdpSession(tab.page)
              .then((cdp) => diagnostics.record(tab, cdp))
              .catch((err: unknown) => {
                log(`console capture failed for ${tab.id}: ${String(err)}`);
              }),
          );
          break;
      }
    },
    scheduleSessionsSave,
    () => focusGuard.notePopup(),
  );
  registry.reserveTabIds([...awaitingRestore.values()].flatMap((saved) => saved.tabs.map((tab) => tab.id)));
  const buildId = currentBuildId();
  const version = buildId.split("+")[0] ?? buildId;
  const sessionQueues = new Map<string, Promise<unknown>>();
  // Agents often finish without closing their tabs, and every open tab costs memory and CPU. A session with
  // no command for sessionIdleMs is parked: its tabs close and their URLs wait in awaitingRestore.
  const lastCommandAtMs = new Map<string, number>();
  const parkedSessions = new Set<string>();
  // Sessions with a `watch` or `console --follow` open, which run outside the session queue.
  const streamingSessions = new Map<string, number>();
  let parkTimer: NodeJS.Timeout | undefined;
  let idleTimer: NodeJS.Timeout | undefined;
  // The idle clock runs only while no request is in flight, so a slow Chrome launch or a long wait is never cut off.
  let inFlightRequests = 0;
  let isShuttingDown = false;
  let isListening = true;
  let hasLaunchFailed = false;
  const healthCheck = options.chromeHealthCheck ?? defaultChromeHealthCheck;
  let healthTimer: NodeJS.Timeout | undefined;
  let missedHealthChecks = 0;

  const server = createServer((socket) => handleConnection(socket));

  const shutdown = async (reason: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    log(`shutting down: ${reason}`);
    clearTimeout(idleTimer);
    clearTimeout(healthTimer);
    clearInterval(parkTimer);
    focusGuard.stop();
    remoteTabs.stop();
    await stopListening();
    // Closing Chrome closes every page, which would save empty sessions over the ones to restore.
    await saveSessionsNow();
    isSavingSessions = false;
    await settleWithin(
      engine.close(),
      engineCloseTimeoutMs,
      () => new Error(`Chrome did not close within ${engineCloseTimeoutMs} ms`),
    ).catch((err: unknown) => log(`engine close failed: ${String(err)}`));
    if (options.exitProcess) options.exitProcess(0);
    else process.exit(0);
  };

  // Open connections still get answers. The socket file goes only while this daemon owns it: once the listener
  // is closed, a newer daemon may already be bound to the same path.
  const stopListening = async () => {
    if (!isListening) return;
    isListening = false;
    server.close();
    await removeSocketFile(paths.socketPath);
    await rm(paths.pidPath, { force: true });
  };

  // A frozen Chrome leaves every command hanging. Restarting brings back a working one; clients reconnect.
  const checkChromeHealth = async () => {
    const isAnswering = await engine.isAnswering(healthCheck.answerTimeoutMs);
    if (isShuttingDown) return;
    if (isAnswering) {
      missedHealthChecks = 0;
      return;
    }
    missedHealthChecks += 1;
    log(`Chrome missed health check ${missedHealthChecks} of ${healthCheck.missesBeforeRestart}`);
    if (missedHealthChecks >= healthCheck.missesBeforeRestart)
      void shutdown(`Chrome did not answer ${missedHealthChecks} health checks in a row`);
  };
  // Each check waits for the one before, so a slow answer never stacks a second check on top.
  const scheduleHealthCheck = () => {
    healthTimer = setTimeout(() => {
      void checkChromeHealth().then(() => {
        if (!isShuttingDown) scheduleHealthCheck();
      });
    }, healthCheck.intervalMs);
  };

  const shutdownOnceIdle = async (reason: string) => {
    if (inFlightRequests > 0) {
      setTimeout(() => void shutdownOnceIdle(reason), launchFailureGraceMs);
      return;
    }
    await shutdown(reason);
  };

  // Runs in the session's queue, so a command that arrives meanwhile waits and then reopens the tabs.
  const parkIfIdle = (session: string): Promise<void> => {
    const parked = (sessionQueues.get(session) ?? Promise.resolve())
      .then(async () => {
        const idleForMs = Date.now() - (lastCommandAtMs.get(session) ?? ctx.startedAtMs);
        const tabs = registry.openTabsOf(session);
        // An isolated session keeps its logins in memory only, so closing its tabs would sign it out.
        const isParkable =
          idleForMs >= sessionIdleMs &&
          tabs.length > 0 &&
          registry.browserContextOf(session) === undefined &&
          ctx.trace.owner !== session &&
          !handoffs.isWaiting(session) &&
          !awaitingRestore.has(session);
        if (!isParkable) return;
        const saved = registry.savedSessions().find((candidate) => candidate.name === session);
        if (saved === undefined) return;
        awaitingRestore.set(session, saved);
        parkedSessions.add(session);
        await Promise.all(tabs.map((tab) => engine.closePage(tab.page).catch(() => {})));
        await saveSessionsNow();
        log(`${session} parked after ${idleForMs} ms idle: closed ${saved.tabs.map((tab) => tab.id).join(" ")}`);
      })
      .catch((err: unknown) => {
        log(`${session} parking failed: ${String(err)}`);
      });
    sessionQueues.set(session, parked);
    void parked.then(() => {
      if (sessionQueues.get(session) === parked) sessionQueues.delete(session);
    });
    return parked;
  };
  const parkIdleSessions = () => {
    if (isShuttingDown) return;
    for (const session of registry.sessionNames()) {
      // A queued command means the session is in use right now.
      const isIdle = Date.now() - (lastCommandAtMs.get(session) ?? ctx.startedAtMs) >= sessionIdleMs;
      const isInUse = sessionQueues.has(session) || streamingSessions.has(session) || handoffs.isWaiting(session);
      if (isIdle && !isInUse) void parkIfIdle(session);
    }
  };

  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    // A request can arrive while startup is still awaiting after listen, before startup arms the timer.
    if (inFlightRequests > 0 || handoffs.isAnyWaiting() || remoteTabs.isAnyConnected()) return;
    idleTimer = setTimeout(() => void shutdown(`idle for ${idleMs} ms`), idleMs);
  };

  // Tabs of other machines, which a person opens from the button in this Chrome.
  const remoteTabs = new RemoteTabs({
    engine,
    remotesPath: remotesPathFrom(env),
    env,
    log,
    onUsed: resetIdleTimer,
  });

  const pointerLook = pointerLookFrom(process.env);
  if (pointerLook === undefined)
    throw new Error(
      `PATCHROME_POINTER must be one of ${pointerLooks.join(", ")}, got ${process.env.PATCHROME_POINTER}`,
    );
  const ctx: CommandContext = {
    pointerLook,
    log,
    engine,
    registry,
    network,
    routes,
    diagnostics,
    events,
    mode,
    trace: { owner: undefined },
    consoleCaptureReady: (tab) => consoleCaptureByTab.get(tab) ?? Promise.resolve(),
    version,
    buildId,
    sessionsDir: paths.sessionsDir,
    profile,
    startedAtMs: Date.now(),
    requestShutdown: () => setImmediate(() => void shutdown("daemon stop")),
    regroupTabs,
    savedSessionNames: () => [...awaitingRestore.keys()].filter((name) => !registry.hasSession(name)),
    forgetSavedSession: (name) => {
      awaitingRestore.delete(name);
      scheduleSessionsSave();
    },
    handoffs,
    focusGuard,
    inSessionQueue,
    copyGuard: new CopyGuard({
      prompts: options.prompts ?? hostPromptsFor(detectHostPlatform(), log, approvalBundlesDirFrom(env)),
      auditLogPath: auditLogPathFrom(env),
      profile,
      log,
    }),
    proxy,
    trustedCertificates: options.trustedCertificates,
  };

  // Listening before Chrome is up lets concurrent starters connect at once; requests wait on launch.
  const launched = launchBrowser();
  // After a failed launch the daemon closes Chrome itself, and stays up for the grace period to say why.
  engine.onClosed(() => {
    if (!hasLaunchFailed) void shutdown("browser closed");
  });
  launched.then(scheduleHealthCheck, () => {});
  launched.then(
    () => {
      parkTimer = setInterval(parkIdleSessions, Math.min(sessionIdleMs, 60_000));
    },
    () => {},
  );
  launched.catch((err: unknown) => {
    const error = toCommandError(err);
    log(`browser launch failed: ${error.code} ${error.message}${error.hint === undefined ? "" : ` (${error.hint})`}`);
    hasLaunchFailed = true;
    // Chrome may be up even though a later launch step failed. It closes now, so the daemon a retry starts
    // finds the profile free.
    void settleWithin(
      engine.close(),
      engineCloseTimeoutMs,
      () => new Error(`Chrome did not close within ${engineCloseTimeoutMs} ms`),
    ).catch((closeErr: unknown) => log(`engine close failed: ${String(closeErr)}`));
    // A failure the daemon sees before Chrome even starts beats the starter to the socket, and closing
    // now would answer it with a broken pipe instead of the reason.
    // A retry with a fixed environment must reach a new daemon, so the listener closes once the grace ends,
    // or sooner, once a request has carried the reason out.
    setTimeout(() => {
      void stopListening();
      void shutdownOnceIdle("launch failure");
    }, launchFailureGraceMs);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(paths.socketPath, () => resolve());
  });
  await restrictSocketFileToOwner(paths.socketPath);
  await writeFile(paths.pidPath, String(process.pid));
  // The starter's lock is released once the socket answers, so later starters connect instead of spawning.
  await rm(paths.lockDir, { recursive: true, force: true });
  log(`listening on ${paths.socketPath}, pid ${process.pid}, ${mode} profile`);
  resetIdleTimer();

  for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => void shutdown(signal));

  // Chrome inherits this process's environment, so a display picked here is the one it opens on.
  async function launchBrowser(): Promise<void> {
    // Watching before Chrome starts, since its first window takes the front.
    await focusGuard.start();
    switch (mode) {
      case "stealth":
      case "debug":
        break;
      // The person's Chrome already has a display and its own network settings, and it is never ended from here.
      case "personal":
        await engine.launch(paths.chromeProfileDir, mode);
        return;
    }
    const displays = listDisplays(env);
    const choice = resolveDisplay(detectHostPlatform(), env, displays, isHeadless);
    switch (choice.kind) {
      case "inherit":
        break;
      case "use":
        for (const { variable, value } of choice.assignments) {
          process.env[variable] = value;
          env[variable] = value;
        }
        log(
          `using ${choice.assignments.map(({ variable, value }) => `${variable}=${value}`).join(" ")}, the only display on this machine`,
        );
        break;
      case "missing":
        throw choice.error;
    }
    // A broken proxy file stops the launch before Chrome opens, so no page ever loads without its rules.
    await proxy.load();
    switch (chromeHost) {
      case "local": {
        const endedPid = await endLeftoverChrome(paths.chromeProfileDir);
        if (endedPid !== undefined) log(`ended leftover Chrome ${endedPid} that still held the profile`);
        await dropSavedTabGroups(paths.chromeProfileDir);
        break;
      }
      // The Windows Chrome runs outside this kernel, where a Linux signal cannot reach it.
      case "windows":
        break;
    }
    try {
      await engine.launch(paths.chromeProfileDir, mode);
    } catch (err) {
      // The raw text carries Chrome's own output, which the client never sees.
      log(`chrome launch output: ${String(err)}`);
      throw chromeLaunchError(err, displays);
    }
    await proxy.applyToChrome();
    remoteTabs.listen();
  }

  // A connection carries one request from the CLI, or many from `pipe` and the library.
  function handleConnection(socket: Socket) {
    const disconnected = new AbortController();
    socket.once("close", () => disconnected.abort());
    const lines = createInterface({ input: socket });
    lines.on("line", (line) => {
      inFlightRequests += 1;
      clearTimeout(idleTimer);
      void respond(socket, line, disconnected.signal).finally(() => {
        inFlightRequests -= 1;
        if (hasLaunchFailed) void stopListening();
        resetIdleTimer();
      });
    });
    socket.on("error", () => {});
    // readline passes its input's errors on. Without a listener here, a client that vanishes while the daemon
    // writes to it ends the daemon, and every session with it.
    lines.on("error", () => {});
  }

  async function recordHistory(request: DaemonRequest, data: CommandData) {
    if (request.argv === undefined || !isReplayable(request.command, request.args)) return;
    const path = join(paths.sessionsDir, sessionFolderName(request.session), historyFileName);
    await appendHistoryStep(path, replayStep(request.command, request.argv, data.replay, Date.now())).catch(
      (err: unknown) => log(`${request.session} history write failed: ${String(err)}`),
    );
  }

  // A follow runs until its timeout or until the client disconnects, and outside the session queue, so
  // the same session can keep browsing while it streams.
  function isStreaming(request: DaemonRequest): boolean {
    return (
      (request.command === "console" && request.args.follow === true) ||
      request.command === "watch" ||
      request.command === "remote-view"
    );
  }

  // Returns a note for the agent when the tabs come back from parking, since each page has reloaded.
  async function restoreIfSaved(
    request: Pick<DaemonRequest, "session" | "command" | "args" | "timeoutMs">,
  ): Promise<string | undefined> {
    const saved = awaitingRestore.get(request.session);
    if (saved === undefined) return undefined;
    if (request.command === "daemon-status" || request.command === "daemon-stop") return undefined;
    const wasParked = parkedSessions.delete(request.session);
    if (request.command === "session-close" && request.args.pattern === undefined) {
      awaitingRestore.delete(request.session);
      scheduleSessionsSave();
      return undefined;
    }
    const { restored, dropped } = await restoreSession(ctx, saved, request.timeoutMs);
    awaitingRestore.delete(request.session);
    const reopenedNote = wasParked
      ? `note: this session had no command for ${Math.round(sessionIdleMs / 60_000)} min, so its tabs were closed; reloaded ${restored.join(" ") || "none"}`
      : undefined;
    log(
      `${request.session} restored tabs ${restored.join(" ") || "none"}${dropped.length > 0 ? `, dropped ${dropped.join(" ")}` : ""}`,
    );
    return reopenedNote;
  }

  async function respond(socket: Socket, line: string, disconnected: AbortSignal) {
    let request: DaemonRequest;
    try {
      request = parseRequest(line);
    } catch (err) {
      return send(socket, { id: -1, ok: false, error: toCommandError(err).toBody() });
    }

    focusGuard.noteRequest();

    // status and stop still work, so an outdated daemon can be inspected and replaced.
    if (request.buildId !== buildId && request.command !== "daemon-status" && request.command !== "daemon-stop") {
      return send(socket, {
        id: request.id,
        ok: false,
        error: new CommandError(
          "daemon_outdated",
          `the running daemon is patchrome build ${buildId}, this CLI is ${request.buildId}`,
          // A newer CLI replaces this daemon itself, so the hint only reaches an older or unordered one.
          isNewerBuild(buildId, request.buildId)
            ? "this CLI is older than the daemon: run `npx -y patchrome@latest`"
            : "run `patchrome daemon stop` once no other session is browsing; the next command starts a current daemon",
        ).toBody(),
      });
    }

    const call = {
      ...request,
      emit: (stream: DaemonStreamLine["stream"]) => send(socket, { id: request.id, stream }),
      disconnected,
    };

    // status and stop skip the queue too, so a command stuck in a session can still be inspected and ended.
    const isDaemonCommand = request.command === "daemon-status" || request.command === "daemon-stop";
    if (!isDaemonCommand && request.command !== "remote-tabs") lastCommandAtMs.set(request.session, Date.now());
    // A person on another machine must be able to click while an agent's command waits on the page.
    const isFromAnotherMachine = request.command === "remote-tabs" || request.command === "remote-input";
    if (isStreaming(request) || isDaemonCommand || isFromAnotherMachine) {
      if (isStreaming(request))
        streamingSessions.set(request.session, (streamingSessions.get(request.session) ?? 0) + 1);
      try {
        // Status answers during a slow launch too, so a client never takes a starting daemon for a stuck one.
        if (request.command !== "daemon-status") await launched;
        handoffs.requireFree(request.session, request.command);
        const { lines, fields } = await runCommand(ctx, call);
        return send(socket, { id: request.id, ok: true, data: { lines, fields } });
      } catch (err) {
        return send(socket, { id: request.id, ok: false, error: toCommandError(err).toBody() });
      } finally {
        if (isStreaming(request)) {
          const stillStreaming = (streamingSessions.get(request.session) ?? 1) - 1;
          if (stillStreaming > 0) streamingSessions.set(request.session, stillStreaming);
          else streamingSessions.delete(request.session);
          lastCommandAtMs.set(request.session, Date.now());
        }
      }
    }

    try {
      handoffs.requireFree(request.session, request.command);
      const ran = await runInTurn(request, call);
      const { lines, fields, notices } = withOpenedTabs(ran, registry.takeUnreportedTabs(request.session));
      send(socket, { id: request.id, ok: true, data: { lines, fields, notices } });
    } catch (err) {
      const error = toCommandError(err);
      log(`${request.session} ${request.command} failed: ${error.code} ${error.message}`);
      send(socket, { id: request.id, ok: false, error: error.toBody() });
    }
  }

  async function runInTurn(request: DaemonRequest, call: CommandCall): Promise<CommandData> {
    // A handoff waits for a person, so it takes a turn in the queue only for its own steps on the tab.
    if (request.command === "handoff") {
      const answer = await runCommand(ctx, call);
      await recordHistory(request, answer);
      return answer;
    }
    const { value, reopenedNote } = await inSessionQueue(request, async () => {
      const answer = await runCommand(ctx, call);
      await recordHistory(request, answer);
      return answer;
    });
    return reopenedNote === undefined ? value : { ...value, lines: [reopenedNote, ...value.lines] };
  }

  // Commands from one session run in order; different sessions run concurrently.
  function inSessionQueue<T>(
    request: Pick<DaemonRequest, "session" | "command" | "args" | "timeoutMs">,
    work: () => Promise<T>,
  ): Promise<{ value: T; reopenedNote: string | undefined }> {
    const previous = sessionQueues.get(request.session) ?? Promise.resolve();
    const current = previous.then(async () => {
      await launched;
      // A command queued behind the start of a handoff arrives here after the person got the tab.
      handoffs.requireFree(request.session, request.command);
      const deadlineMs = request.timeoutMs + approvalAllowanceMs(request.command) + commandGraceMs;
      return settleWithin(
        (async () => {
          const reopenedNote = await restoreIfSaved(request);
          const value = await work();
          lastCommandAtMs.set(request.session, Date.now());
          return { value, reopenedNote };
        })(),
        deadlineMs,
        () => {
          log(
            `${request.session} ${request.command} still running after ${deadlineMs} ms; the session's next command runs`,
          );
          return new CommandError(
            "timeout",
            `${request.command} did not finish within ${deadlineMs} ms`,
            "Chrome may still finish it; run `patchrome snapshot` to see the tab",
          );
        },
      );
    });
    const settled = current.catch(() => {});
    sessionQueues.set(request.session, settled);
    void settled.then(() => {
      if (sessionQueues.get(request.session) === settled) sessionQueues.delete(request.session);
    });
    return current;
  }
}

// The current tab stays as it was, so the reply is where an agent learns that a page opened another one.
function withOpenedTabs(reply: CommandData, tabs: Tab[]): CommandData {
  if (tabs.length === 0) return reply;
  const opened = tabs.map((tab) => ({ id: tab.id, url: tab.page.url() }));
  return {
    ...reply,
    notices: [
      ...opened.map(({ id, url }) => `opened: ${id} ${url}`),
      `hint: ${opened.map(({ id }) => `patchrome switch ${id}`).join(" or ")}`,
    ],
    fields: { ...reply.fields, opened },
  };
}

// Patchright 1.63 starts request interception from the CRPage constructor without awaiting or catching it.
// A page that closes before that CDP call answers rejects with a closed-session ProtocolError nobody holds,
// which would otherwise crash the daemon and every session in it.
export function isClosedTargetRejection(reason: unknown): boolean {
  // The class leaves `name` as "Error"; only its constructor carries the ProtocolError name.
  return (
    reason instanceof Error &&
    reason.constructor.name === "ProtocolError" &&
    (reason as Error & { type?: unknown }).type === "closed"
  );
}

// The value Chrome's --ignore-certificate-errors-spki-list takes: base64 SHA-256 of the DER public key.
function spkiHashOf(pem: string): string {
  const publicKey = new X509Certificate(pem).publicKey.export({ type: "spki", format: "der" });
  return createHash("sha256").update(publicKey).digest("base64");
}

function send(socket: Socket, response: DaemonResponse | DaemonStreamLine) {
  if (!socket.destroyed) socket.write(`${JSON.stringify(response)}\n`);
}

const requestSchema = z.object({
  id: z.number(),
  session: z.string().min(1),
  command: z.string().refine(isCommandName, { error: (issue) => `unknown command ${String(issue.input)}` }),
  args: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string()), z.undefined()])),
  timeoutMs: z.number().positive(),
  argv: z.array(z.string()).optional(),
  buildId: z.string(),
});

function parseRequest(line: string): DaemonRequest {
  return parseJsonInput(requestSchema, line, "request");
}

function toCommandError(err: unknown): CommandError {
  if (err instanceof CommandError) return err;
  if (err instanceof SyntaxError) return new CommandError("bad_args", `malformed request: ${err.message}`);
  const message = err instanceof Error ? (err.message.split("\n")[0] ?? err.message) : String(err);
  if (err instanceof Error && err.name === "TimeoutError") return new CommandError("timeout", message);
  return new CommandError("bad_args", message);
}
