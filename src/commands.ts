import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Cookie, Dialog, Download, FileChooser, Locator, Page } from "patchright";
import type { FocusGuard } from "./focus.ts";
import { applyViewerInput, describeRemoteTabs, streamTab } from "./tab-stream.ts";
import { inspectChallenges, waitForPersonToSolve } from "./challenges.ts";
import {
  copySiteLoginStorage,
  describeChromeProfile,
  hostBelongsToSite,
  isGoogleHost,
  listChromeProfiles,
  resolveChromeProfile,
  siteFromInput,
  siteStorageOrigins,
} from "./chrome-profiles.ts";
import {
  parseWatchEventKinds,
  urlOfEvent,
  watchEventFields,
  watchEventLine,
  type SessionEvents,
  type WatchEvent,
} from "./events.ts";
import type { CopyGuard } from "./copy-guard.ts";
import { consoleLine, isAtLeast, parseConsoleLevel, type PageDiagnostics } from "./diagnostics.ts";
import type { BrowserEngine } from "./engine.ts";
import { detectHostPlatform } from "./host-platform.ts";
import { longestHandoffReason, type Handoffs, type HandoffOutcome } from "./handoffs.ts";
import { freeFilePath, safeFileName, shownSourceUrl } from "./downloads.ts";
import { extractRowsInPage, parseExtractSchema } from "./extract.ts";
import { isNamePattern, nameGlobMatches, urlGlobMatches } from "./glob.ts";
import { buildHar, type HarBody } from "./har.ts";
import { bodyExtension, isTextual, type NetworkEntry, type NetworkLog } from "./network.ts";
import {
  fromStorageStateIndexedDb,
  readOriginStorageInPage,
  toStorageStateIndexedDb,
  writeOriginStorageInPage,
  type OriginStorage,
  type StorageStateIndexedDb,
} from "./origin-storage.ts";
import { sessionFolderName } from "./paths.ts";
import type { ProfileMode } from "./profile-mode.ts";
import { checkExitAddress, defaultIpEchoUrl, isSameTimeZone, parseIpEchoUrl } from "./proxy-check.ts";
import type { ProxyRouting } from "./proxy-routing.ts";
import {
  builtInRoutes,
  hostPortOf,
  isBuiltInRoute,
  parseProxyName,
  parseProxyServer,
  parseRulePattern,
  proxySummary,
  routeLabel,
  routeOf,
  ruleForHost,
  rulesInMatchOrder,
  schemeOf,
  type ProxyConfig,
  type ProxyRule,
} from "./proxy-rules.ts";
import {
  CommandError,
  uploadApprovalLimitMs,
  type CommandArgs,
  type CommandData,
  type CommandName,
  type DaemonStreamLine,
} from "./protocol.ts";
import { describeEdges, surveySnapshot } from "./partial-snapshot.ts";
import { arrivedPaste, describeClipboard, focusedPlace, pasteInto, readPasteForm } from "./paste.ts";
import { describePages, parsePageRanges, type PageRange } from "./pdf-pages.ts";
import { pdfBytesOf, readPdfText, showsPdf } from "./pdf-tab.ts";
import { parseProtocolSchema, protocolHelp } from "./protocol-help.ts";
import { locatorForRef, requestUrlGlob, type ReplayHint } from "./history.ts";
import { raiseRequestWindow } from "./request-window.ts";
import { parseRef, refsIn } from "./refs.ts";
import type { RouteRule, RouteTable } from "./routes.ts";
import { z } from "zod";
import { parseJsonInput } from "./validate.ts";
import { describeDialog, dialogOpenError, type SavedSession, type SessionRegistry, type Tab } from "./sessions.ts";
import {
  aimPointInBox,
  boxWidthPx,
  clickPoint,
  describePoint,
  dragBetween,
  fadePointerNote,
  gesturesSettled,
  hoverPoint,
  keyName,
  longestScrollPx,
  noteViewport,
  notePointerAt,
  parseDragDestination,
  parseHeldKeys,
  parseMouseButton,
  parsePointerNote,
  parseScrollDirection,
  pointerPosition,
  pressHoldMs,
  shortestDragPx,
  showClick,
  showPointerNote,
  wheelBy,
  type ViewportPoint,
} from "./pointer.ts";
import { showPointer, withPointerOutOfPicture, type PointerLook } from "./pointer-mark.ts";
import { settleWithin } from "./deadline.ts";
import {
  describeTarget,
  elementLocator,
  parseTarget,
  targetFlagNames,
  typeLikeAPerson,
  type Target,
} from "./targets.ts";
import { matchOptions, readSelectInPage } from "./select-options.ts";
import { filesOutside, readUploadFiles, readUploadTargetInPage, requireUnchanged, type UploadFile } from "./uploads.ts";
import { describeWaitCondition, parseWaitCondition, waitForCondition } from "./wait.ts";

// Output past this size goes to a file in the session folder, and stdout carries the path.
const inlineLimitBytes = 2048;

const waitStates = ["load", "domcontentloaded", "networkidle"] as const;
type WaitState = (typeof waitStates)[number];

export interface CommandContext {
  engine: BrowserEngine;
  registry: SessionRegistry;
  network: NetworkLog;
  routes: RouteTable;
  diagnostics: PageDiagnostics;
  events: SessionEvents;
  mode: ProfileMode;
  // Playwright traces a whole browser context, so one session at a time owns the recording.
  trace: { owner: string | undefined };
  consoleCaptureReady: (tab: Tab) => Promise<void>;
  version: string;
  buildId: string;
  sessionsDir: string;
  profile: string;
  startedAtMs: number;
  requestShutdown: () => void;
  // Regroups the session's tabs under its current title; resolves once every queued regroup has run.
  // How the person watching sees a tab's pointer, read from PATCHROME_POINTER when the daemon starts.
  pointerLook: PointerLook;
  log: (line: string) => void;
  regroupTabs: (session: string) => Promise<void>;
  // Sessions saved before a daemon restart that no command has reopened yet.
  savedSessionNames: () => string[];
  forgetSavedSession: (session: string) => void;
  handoffs: Handoffs;
  focusGuard: FocusGuard;
  // Runs work in the call's turn among its session's commands, after the session's saved tabs have reopened. For a
  // command that itself runs outside the queue. reopenedNote says that parked tabs were reloaded for it.
  inSessionQueue: <T>(
    call: Pick<CommandCall, "session" | "command" | "args" | "timeoutMs">,
    work: () => Promise<T>,
  ) => Promise<{ value: T; reopenedNote: string | undefined }>;
  copyGuard: CopyGuard;
  proxy: ProxyRouting;
  // Certificates Node trusts for `proxy test` in place of the system's; set only by tests in the daemon's process.
  trustedCertificates: string[] | undefined;
}

export interface CommandCall {
  session: string;
  command: CommandName;
  args: CommandArgs;
  timeoutMs: number;
  emit: (stream: DaemonStreamLine["stream"]) => void;
  disconnected: AbortSignal;
}

const adoptAnswerMarginMs = 2000;

// Each open tab keeps a renderer process alive. Past this many, `open` reminds the agent to reuse or close tabs.
const crowdedSessionTabCount = 6;

export async function runCommand(ctx: CommandContext, call: CommandCall): Promise<CommandData> {
  if (call.args.note === undefined) return answerCommand(ctx, call);
  // Read before anything moves, so a note that is refused leaves the page alone.
  parsePointerNote(call.args.note);
  const { page } = ctx.registry.currentTab(call.session);
  try {
    return await answerCommand(ctx, call);
  } finally {
    fadePointerNote(page);
  }
}

async function answerCommand(ctx: CommandContext, call: CommandCall): Promise<CommandData> {
  const { session, args, timeoutMs } = call;
  requireAvailableInMode(ctx, call.command, args);
  switch (call.command) {
    case "open": {
      const browserContextId = await browserContextForOpen(ctx, session, args.isolated === true);
      const page = await ctx.engine.openBackgroundPage(browserContextId);
      const tab = ctx.registry.adoptPage(session, page, true);
      await ctx.consoleCaptureReady(tab);
      const url = optionalString(args, "url");
      if (url !== undefined) {
        try {
          await navigate(tab, url, waitStateArg(args), timeoutMs, ctx.proxy);
        } catch (err) {
          // A failed open leaves no blank tab behind, so retries do not pile up orphans.
          await ctx.engine.closePage(page).catch(() => {});
          throw err;
        }
      }
      const opened = await describeTab(tab, `opened ${tab.id}`);
      const openTabCount = ctx.registry.openTabsOf(session).length;
      if (openTabCount < crowdedSessionTabCount) return opened;
      return {
        ...opened,
        lines: [
          ...opened.lines,
          `note: this session has ${openTabCount} open tabs; reuse one with \`patchrome goto <url>\` or close the finished ones with \`patchrome close <tab>\``,
        ],
      };
    }
    case "tabs": {
      if (args.open === true || args.shared === true) {
        const scope = args.open === true ? "open" : "shared";
        requirePersonalProfile(ctx, `tabs --${scope}`);
        const personTabs = await ctx.engine.listPersonTabs(scope);
        const emptyLine =
          scope === "open"
            ? "no open web page in your Chrome"
            : "no shared tab; click the patchrome icon on a tab, then Share this tab";
        return {
          lines:
            personTabs.length === 0
              ? [emptyLine]
              : personTabs.map(
                  (tab) =>
                    `${tab.tabId}${tab.isShared ? " [shared]" : ""}${tab.isAdopted ? " [adopted]" : ""} ${tab.url} ${tab.title}`,
                ),
          fields: { tabs: personTabs },
        };
      }
      const tabs = args.all === true ? ctx.registry.allTabs() : ctx.registry.tabsOf(session);
      const lines =
        tabs.length === 0
          ? ["no tabs"]
          : tabs.map(
              (tab) =>
                `${tab.isCurrent ? "*" : " "} ${tab.id}${args.all === true ? ` [${tab.session}]` : ""} ${tab.url}`,
            );
      return { lines, fields: { tabs } };
    }
    case "switch": {
      const tab = ctx.registry.switchTo(session, requiredString(args, "tab"));
      return describeTab(tab, `switched to ${tab.id}`);
    }
    case "close": {
      const tabId = optionalString(args, "tab");
      const tab =
        tabId === undefined ? ctx.registry.currentTabEvenWithDialog(session) : ctx.registry.ownedTab(session, tabId);
      await ctx.engine.closePage(tab.page);
      return {
        lines: [tab.isPersonOwned ? `released ${tab.id}; the tab stays open in your Chrome` : `closed ${tab.id}`],
        fields: { tab: tab.id },
      };
    }
    case "adopt": {
      requirePersonalProfile(ctx, "adopt");
      const chromeTabId = Number(requiredString(args, "tab"));
      if (!Number.isInteger(chromeTabId)) {
        throw new CommandError(
          "bad_args",
          `adopt takes a Chrome tab id, got ${requiredString(args, "tab")}`,
          "run `patchrome tabs --open` and use the number at the start of a line",
        );
      }
      // Chrome's question closes itself before this command times out, so no tab is attached after the fact.
      await ctx.focusGuard.letChromeForward();
      const page = await ctx.engine.adoptPersonTab(
        chromeTabId,
        session,
        Math.max(timeoutMs - adoptAnswerMarginMs, 1000),
      );
      const tab = ctx.registry.adoptPage(session, page, true);
      tab.isPersonOwned = true;
      await ctx.consoleCaptureReady(tab);
      return describeTab(tab, `adopted ${tab.id}, your own tab; \`patchrome release\` hands it back`);
    }
    case "release": {
      const tabId = optionalString(args, "tab");
      const tab =
        tabId === undefined ? ctx.registry.currentTabEvenWithDialog(session) : ctx.registry.ownedTab(session, tabId);
      if (!tab.isPersonOwned) {
        throw new CommandError(
          "bad_args",
          `${tab.id} was opened by patchrome, not by you`,
          `run \`patchrome close ${tab.id}\``,
        );
      }
      await ctx.engine.closePage(tab.page);
      return { lines: [`released ${tab.id}; the tab stays open in your Chrome`], fields: { tab: tab.id } };
    }
    case "goto": {
      const tab = ctx.registry.currentTab(session);
      await navigate(tab, requiredString(args, "url"), waitStateArg(args), timeoutMs, ctx.proxy);
      return describeTab(tab, `navigated ${tab.id}`);
    }
    case "reload": {
      const tab = ctx.registry.currentTab(session);
      try {
        await untilDialogOpens(tab, tab.page.reload({ waitUntil: waitStateArg(args), timeout: timeoutMs }));
      } catch (err) {
        throw translateError(err, "navigation_failed");
      }
      return describeTab(tab, `reloaded ${tab.id}`);
    }
    case "snapshot": {
      const tab = ctx.registry.currentTab(session);
      const isViewportOnly = args.viewport === true;
      const isElementGiven = targetFlagNames.some((name) => args[name] !== undefined && args[name] !== false);
      if (isViewportOnly && isElementGiven)
        throw new CommandError("bad_args", "snapshot takes --viewport or one element, not both");
      const taken = isElementGiven
        ? await snapshotElement(tab, parseElementTarget(args, "snapshot"), timeoutMs)
        : await snapshotPage(tab, timeoutMs);
      const { text: snapshot, edges } = await guardTab(tab, () =>
        surveySnapshot(tab.page, taken, { isViewportOnly, timeoutMs }),
      );
      const refCount = refsIn(snapshot).size;
      const title = await tab.page.title();
      const page = { url: tab.page.url(), title, refCount, ...(isViewportOnly ? { viewport: edges } : {}) };
      const pageLines = [
        `url: ${page.url}`,
        `title: ${title}`,
        `refs: ${refCount}`,
        ...(isViewportOnly ? [`viewport: ${describeEdges(edges)}`] : []),
      ];
      if (args.inline === true) return { lines: [...pageLines, snapshot], fields: { ...page, snapshot } };
      const path = await outputPath(ctx, session, args, `snapshot-${tab.id}`, "yml");
      await writeFile(path, snapshot);
      return { lines: [`snapshot: ${path}`, ...pageLines], fields: { path, ...page } };
    }
    case "click": {
      const tab = ctx.registry.currentTab(session);
      const target = parseTarget(args, { allowsPoint: true });
      const button = parseMouseButton(args.button);
      const held = parseHeldKeys(args.hold);
      const clickCount = args.double === true ? 2 : 1;
      await startPointerMark(ctx, tab, args);
      if (target.kind === "point") {
        const aim = await aimAt(tab, target, timeoutMs, { scrollsIntoView: true });
        await actOnTab(tab, () => clickPoint(tab.page, aim.point, { button, heldKeys: held, clickCount }));
      } else {
        await clickElement(ctx, tab, target, { button, heldKeys: held, clickCount }, timeoutMs);
      }
      const how = `${clickCount === 2 ? "double-" : ""}${button === "left" ? "" : `${button}-`}clicked`;
      return { ...(await describeTab(tab, `${how} ${describeTarget(target)}`)), replay: refReplay(tab, target) };
    }
    case "hover": {
      const tab = ctx.registry.currentTab(session);
      const target = parseTarget(args, { allowsPoint: true });
      await startPointerMark(ctx, tab, args);
      const aim = await aimAt(tab, target, timeoutMs, { scrollsIntoView: true });
      await actOnTab(tab, () => hoverPoint(tab.page, aim.point, aim.widthPx));
      return {
        ...(await describeTab(tab, `hovered ${describeTarget(target)} at ${describePoint(aim.point)}`)),
        replay: refReplay(tab, target),
      };
    }
    case "drag": {
      const tab = ctx.registry.currentTab(session);
      const target = parseTarget(args, { allowsPoint: true });
      const button = parseMouseButton(args.button);
      const held = parseHeldKeys(args.hold);
      const destination = parseDragDestination(requiredString(args, "to"));
      await startPointerMark(ctx, tab, args);
      await aimAt(tab, target, timeoutMs, { scrollsIntoView: true });
      const to = (await aimAt(tab, destination, timeoutMs, { scrollsIntoView: true })).point;
      // Bringing the destination into view can scroll the source away, so the source is aimed at again
      // where it lies now, and refused if both ends do not show at once.
      const from = await aimAt(tab, target, timeoutMs, { scrollsIntoView: false });
      if (Math.hypot(to.x - from.point.x, to.y - from.point.y) < shortestDragPx)
        throw new CommandError(
          "bad_args",
          `drag starts and ends at ${describePoint(to)}`,
          "give two different points, or use click",
        );
      await actOnTab(tab, () => dragBetween(tab.page, from.point, to, { button, heldKeys: held }, from.widthPx));
      return {
        ...(await describeTab(tab, `dragged ${describePoint(from.point)} to ${describePoint(to)}`)),
        replay: refReplay(tab, target),
      };
    }
    case "scroll": {
      const tab = ctx.registry.currentTab(session);
      const direction = parseScrollDirection(args.direction);
      const held = parseHeldKeys(args.hold);
      const distancePx = parseScrollDistancePx(args.distancePx);
      const isAimed = targetFlagNames.some((name) => args[name] !== undefined && args[name] !== false);
      const target = isAimed ? parseTarget(args, { allowsPoint: true }) : undefined;
      await startPointerMark(ctx, tab, args);
      // The wheel scrolls whatever lies under the pointer, so a tab that has none yet gets one mid-page.
      const aim =
        target !== undefined
          ? await aimAt(tab, target, timeoutMs, { scrollsIntoView: true })
          : pointerPosition(tab.page) === undefined
            ? { point: centreOf(await viewportSize(tab)), widthPx: undefined }
            : undefined;
      let turnedPx = 0;
      await actOnTab(tab, async () => {
        if (aim !== undefined) await hoverPoint(tab.page, aim.point, aim.widthPx);
        turnedPx = await wheelBy(tab.page, direction, distancePx, held);
      });
      const over = pointerPosition(tab.page);
      return {
        ...(await describeTab(
          tab,
          `scrolled ${direction} ${turnedPx} px${over === undefined ? "" : ` at ${describePoint(over)}`}`,
        )),
        replay: optionalRefReplay(tab, args),
      };
    }
    case "fill": {
      const tab = ctx.registry.currentTab(session);
      const target = parseElementTarget(args, "fill");
      const locator = targetLocator(tab, target);
      await actOnTab(tab, () =>
        locator
          .fill(requiredString(args, "fillText"), { timeout: timeoutMs })
          .catch((err: unknown) => explainActionTimeout(err, locator, target)),
      );
      const fieldType = await untilDialogOpens(
        tab,
        locator
          .evaluate(
            (element) => (element instanceof HTMLInputElement ? element.type : undefined),
            undefined,
            { timeout: timeoutMs },
            true,
          )
          .catch(() => undefined),
      );
      // A field a dialog keeps from being read counts as secret: an unrecorded text is safer than a leaked password.
      const isSecretText = fieldType.isDialogOpen || fieldType.settled === "password";
      return {
        ...(await describeTab(tab, `filled ${describeTarget(target)}`)),
        replay: { ...refReplay(tab, target), isSecretText },
      };
    }
    case "select": {
      const tab = ctx.registry.currentTab(session);
      const target = parseElementTarget(args, "select");
      const wanted = requiredList(args, "options");
      const locator = targetLocator(tab, target);
      const select = await guardTab(tab, () =>
        locator
          .evaluate(readSelectInPage, undefined, { timeout: timeoutMs }, true)
          .catch((err: unknown) => explainActionTimeout(err, locator, target)),
      );
      if (!select.isSelect)
        throw new CommandError(
          "bad_args",
          `${describeTarget(target)} is a <${select.tagName}>, not a <select>`,
          "use `patchrome click` to open it, then `patchrome click` on the option",
        );
      if (!select.isMultiple && wanted.length > 1)
        throw new CommandError(
          "bad_args",
          `${describeTarget(target)} takes one option, got ${wanted.length}`,
          "quote an option that has spaces in it",
        );
      const chosen = matchOptions(select.options, wanted, describeTarget(target));
      await actOnTab(tab, () =>
        locator
          .selectOption(
            chosen.map(({ index, value }) => ({ index, value })),
            { timeout: timeoutMs },
          )
          .catch((err: unknown) => explainActionTimeout(err, locator, target)),
      );
      const described = await describeTab(
        tab,
        `selected ${chosen.map((option) => JSON.stringify(option.label)).join(", ")} in ${describeTarget(target)}`,
      );
      return {
        lines: described.lines,
        fields: { ...described.fields, selected: chosen.map(({ label, value }) => ({ label, value })) },
        replay: refReplay(tab, target),
      };
    }
    case "upload": {
      const tab = ctx.registry.currentTab(session);
      const target = parseElementTarget(args, "upload");
      const files = await readUploadFiles(requiredList(args, "files"));
      const { isFileInput, isMultiple, origin } = await readUploadTarget(tab, target, timeoutMs);
      if (isFileInput && !isMultiple) requireOneFile(files, target);
      const outside = await filesOutside(optionalString(args, "workingDir"), files);
      if (outside.length > 0) await approveUpload(ctx, tab, target, { files: outside, destination: origin }, timeoutMs);
      if (isFileInput) {
        const locator = targetLocator(tab, target);
        await requireUnchanged(files);
        await actOnTab(tab, () =>
          locator.setInputFiles(
            files.map((file) => file.sentPath),
            { timeout: timeoutMs },
          ),
        ).catch((err: unknown) => explainUploadRefusal(ctx, err));
      } else {
        await answerFileChooser(ctx, tab, target, files, timeoutMs).catch((err: unknown) =>
          explainUploadRefusal(ctx, err),
        );
      }
      const [firstLine = "", ...otherLines] = files.map(
        (file) => `uploaded ${file.name} (${file.bytes} bytes) to ${describeTarget(target)}`,
      );
      const described = await describeTab(tab, firstLine);
      return {
        lines: [firstLine, ...otherLines, ...described.lines.slice(1)],
        fields: {
          ...described.fields,
          files: files.map((file) => ({
            path: file.path,
            bytes: file.bytes,
            isOutsideWorkingDir: outside.includes(file),
          })),
        },
        replay: refReplay(tab, target),
      };
    }
    case "download": {
      const deadlineAtMs = Date.now() + timeoutMs;
      const tab = ctx.registry.currentTab(session);
      const target = parseElementTarget(args, "download");
      const download = await clickForDownload(ctx, tab, target, { timeoutMs, deadlineAtMs });
      const path =
        optionalString(args, "out") === undefined
          ? await freeFilePath(await sessionFolder(ctx, session), safeFileName(download.suggestedFilename()))
          : await outputPath(ctx, session, args, "download", "");
      await saveDownload(download, path, { timeoutMs, remainingMs: Math.max(deadlineAtMs - Date.now(), 1) });
      const { size: bytes } = await stat(path);
      const source = shownSourceUrl(download.url());
      return {
        lines: [`saved: ${path}`, `bytes: ${bytes}`, `source: ${source}`],
        fields: { path, bytes, source },
        replay: refReplay(tab, target),
      };
    }
    case "type": {
      const tab = ctx.registry.currentTab(session);
      const text = requiredString(args, "text");
      const isSecretText = await tab.page
        .evaluate(
          () => document.activeElement instanceof HTMLInputElement && document.activeElement.type === "password",
          undefined,
          undefined,
          true,
        )
        .catch(() => false);
      await actOnTab(tab, () => typeLikeAPerson(tab.page, text));
      return { ...(await describeTab(tab, `typed ${text.length} characters`)), replay: { isSecretText } };
    }
    case "paste": {
      const tab = ctx.registry.currentTab(session);
      const form = await guardTab(tab, () => readPasteForm(tab.page, args));
      const place = await guardTab(tab, () => focusedPlace(tab.page, form.text));
      await gesturesSettled(tab.page);
      const { clipboard, dismissedDialogs } = await pasteInto(
        tab,
        form,
        () => ctx.engine.openCdpSession(tab.page),
        timeoutMs,
      );
      const arrived = place.isFrame || tab.openDialog !== undefined ? undefined : await arrivedPaste(tab.page);
      if (arrived === "none")
        throw new CommandError(
          "bad_args",
          `the page let no paste through; ${describeClipboard(clipboard)}`,
          "click the field or cell that takes the content first, or use `patchrome type`",
        );
      if (arrived === "other")
        throw new CommandError(
          "bad_args",
          `something else was copied before the page pasted, and the page got that instead; ${describeClipboard(clipboard)}`,
          "undo it in the page with `patchrome press ControlOrMeta+z`, then paste again",
        );
      const what =
        form.html === undefined
          ? `${form.text.length} characters`
          : `${form.cellCount === undefined ? `${form.byteCount} bytes` : `${form.cellCount} cells`} of HTML`;
      const described = await describeTab(tab, `pasted ${what}, ${describeClipboard(clipboard)}`);
      return {
        lines: [
          ...described.lines,
          ...dismissedDialogs.map((dialog) => `note: the page asked during the paste, and got Cancel: ${dialog}`),
          ...(place.isField ? [] : ["note: no field had the focus, so only a page that listens for a paste took it"]),
        ],
        fields: {
          ...described.fields,
          bytes: form.byteCount,
          ...(form.cellCount === undefined ? {} : { cells: form.cellCount }),
          clipboard: clipboard.kind,
          ...(dismissedDialogs.length === 0 ? {} : { dismissedDialogs }),
        },
        replay: { isSecretText: place.isPassword },
      };
    }
    case "challenge": {
      const tab = ctx.registry.currentTab(session);
      if (args.handoff === true) await ctx.focusGuard.letChromeForward();
      const report = await guardTab(tab, () =>
        args.handoff === true ? waitForPersonToSolve(tab.page, timeoutMs) : inspectChallenges(tab.page),
      );
      const widgetLines = report.widgets.map(
        (widget) =>
          `${widget.vendor} ${widget.box === undefined ? "" : `at ${Math.round(widget.box.x)},${Math.round(widget.box.y)} ${Math.round(widget.box.width)}x${Math.round(widget.box.height)} `}${widget.url}`,
      );
      return {
        lines: [`challenge: ${report.state}`, ...widgetLines],
        fields: { tab: tab.id, state: report.state, widgets: report.widgets },
      };
    }
    case "handoff":
      return handOff(ctx, call);
    case "remote-tabs":
      return describeRemoteTabs(ctx.registry, ctx.handoffs);
    case "remote-view":
      return streamTab({ ...ctx, ...call });
    case "remote-input":
      return applyViewerInput(args, ctx.handoffs, (tab, url, navigationTimeoutMs) =>
        navigate(tab, url, "domcontentloaded", navigationTimeoutMs, ctx.proxy),
      );
    case "press": {
      const tab = ctx.registry.currentTab(session);
      const key = requiredString(args, "key");
      await actOnTab(tab, () => tab.page.keyboard.press(key));
      return describeTab(tab, `pressed ${key}`);
    }
    case "dialog": {
      const tab = ctx.registry.currentTabEvenWithDialog(session);
      const answer = dialogAnswerArg(args);
      const promptText = optionalString(args, "promptText");
      const dialog = tab.openDialog;
      if (dialog === undefined)
        throw new CommandError(
          "bad_args",
          `${tab.id} shows no dialog`,
          "the command that opens a dialog prints a `dialog:` line; answer only then",
        );
      if (promptText !== undefined && (answer === "dismiss" || dialog.type() !== "prompt"))
        throw new CommandError(
          "bad_args",
          `only \`dialog accept\` on a prompt takes text; ${tab.id} shows ${describeDialog(dialog)}`,
        );
      const answered = `${answer === "accept" ? "accepted" : "dismissed"} ${describeDialog(dialog)}`;
      try {
        // The page may open its next dialog as soon as this one closes, so the answer races that too.
        tab.openDialog = undefined;
        await untilDialogOpens(tab, answer === "accept" ? dialog.accept(promptText) : dialog.dismiss());
      } catch {
        // A person watching the browser can answer first; Chrome then has no dialog left to close.
        return describeTab(tab, `${describeDialog(dialog)} was already closed`);
      }
      return describeTab(tab, answered);
    }
    case "screenshot": {
      const tab = ctx.registry.currentTab(session);
      const element = optionalElement(tab, args);
      const image = await guardTab(tab, () =>
        withPointerOutOfPicture(tab.page, () =>
          element === undefined
            ? // One image pixel per CSS pixel, so a position read off the image is the point --at takes.
              tab.page.screenshot({ fullPage: args.full === true, timeout: timeoutMs, scale: "css" })
            : element.screenshot({ timeout: timeoutMs }),
        ),
      );
      const path = await outputPath(ctx, session, args, `screenshot-${tab.id}`, "png");
      await writeFile(path, image);
      return {
        lines: [`screenshot: ${path}`, `url: ${tab.page.url()}`],
        fields: { path, url: tab.page.url() },
        replay: optionalRefReplay(tab, args),
      };
    }
    case "text": {
      const tab = ctx.registry.currentTab(session);
      const ranges = parsePageRanges(args.pages);
      const element = optionalElement(tab, args);
      if (ranges !== undefined && element !== undefined)
        throw new CommandError("bad_args", "text takes --pages or one element, not both");
      if (await guardTab(tab, () => showsPdf(tab.page))) {
        if (element !== undefined)
          throw new CommandError(
            "bad_args",
            `${tab.id} shows a PDF, which has no elements to read`,
            "leave the element out, and pick pages with --pages",
          );
        return pdfText(ctx, call, tab, ranges);
      }
      if (ranges !== undefined)
        throw new CommandError(
          "bad_args",
          `--pages works on a PDF, and ${tab.id} shows a web page`,
          "leave --pages out, or open the PDF in the tab first",
        );
      const locator = element ?? tab.page.locator("body");
      const text = await guardTab(tab, () => locator.innerText({ timeout: timeoutMs }));
      return {
        ...(await deliver(ctx, session, args, {
          field: "text",
          value: text,
          content: text,
          prefix: `text-${tab.id}`,
          extension: "txt",
        })),
        replay: optionalRefReplay(tab, args),
      };
    }
    case "eval": {
      const tab = ctx.registry.currentTab(session);
      const expression = requiredString(args, "js");
      const isMainWorld = args.mainWorld === true;
      // The isolated world hides page globals but leaves no trace in the page's own JS realm.
      const value: unknown = await guardTab(tab, () =>
        tab.page.evaluate(expression, undefined, undefined, !isMainWorld),
      );
      // JSON has no undefined, so an expression without a value comes back as null.
      const json = JSON.stringify(value ?? null, null, 2);
      return deliver(ctx, session, args, {
        field: "value",
        value: value ?? null,
        content: json,
        prefix: `eval-${tab.id}`,
        extension: "json",
      });
    }
    case "extract": {
      const tab = ctx.registry.currentTab(session);
      const schema = parseExtractSchema(await schemaText(requiredString(args, "schema")));
      const root = optionalElement(tab, args) ?? tab.page.locator(":root");
      const rows = await guardTab(tab, () => root.evaluate(extractRowsInPage, schema, undefined, true));
      const written = await deliver(ctx, session, args, {
        field: "rows",
        value: rows,
        content: JSON.stringify(rows, null, 2),
        prefix: `extract-${tab.id}`,
        extension: "json",
      });
      return {
        lines: [`rows: ${rows.length}`, ...written.lines],
        fields: { count: rows.length, ...written.fields },
        replay: optionalRefReplay(tab, args),
      };
    }
    case "wait": {
      const tab = ctx.registry.currentTab(session);
      const condition = parseWaitCondition(args);
      const startedAtMs = Date.now();
      try {
        await guardTab(tab, () => waitForCondition(tab.page, condition, timeoutMs));
      } catch (err) {
        if (!(err instanceof CommandError) || err.code !== "timeout") throw err;
        const title = await tab.page.title().catch(() => "");
        throw new CommandError(
          "timeout",
          `no ${describeWaitCondition(condition)} within ${timeoutMs} ms`,
          `the tab is at ${tab.page.url()}, title "${title}"; raise --timeout-ms or check the page with snapshot`,
        );
      }
      const waitedMs = Date.now() - startedAtMs;
      const described = await describeTab(tab, `${describeWaitCondition(condition)} after ${waitedMs} ms`);
      return { lines: described.lines, fields: { ...described.fields, waitedMs } };
    }
    case "watch": {
      const kinds = new Set(parseWatchEventKinds(optionalString(args, "events"), ctx.mode));
      const urlGlob = optionalString(args, "url");
      const limit = args.count === undefined ? undefined : Number(args.count);
      if (limit !== undefined && (!Number.isInteger(limit) || limit <= 0))
        throw new CommandError("bad_args", `--count must be a positive integer, got ${String(args.count)}`);
      let count = 0;
      let finish: (reason: "count" | "timeout" | "disconnected") => void = () => {};
      const finished = new Promise<"count" | "timeout" | "disconnected">((resolve) => {
        finish = resolve;
      });
      const deliverEvent = (event: WatchEvent) => {
        if (!kinds.has(event.kind) || (limit !== undefined && count >= limit)) return;
        if (urlGlob !== undefined && !urlGlobMatches(urlGlob, urlOfEvent(event) ?? "")) return;
        count++;
        call.emit({ line: watchEventLine(event), fields: watchEventFields(event) });
        if (limit !== undefined && count >= limit) finish("count");
      };
      const unsubscribe = ctx.events.subscribe(session, deliverEvent);
      const stopConsole = kinds.has("console")
        ? ctx.diagnostics.follow(session, (message) =>
            deliverEvent({ kind: "console", tabId: message.tabId, message, atMs: message.atMs }),
          )
        : () => {};
      const timer = setTimeout(() => finish("timeout"), timeoutMs);
      call.disconnected.addEventListener("abort", () => finish("disconnected"), { once: true });
      const reason = await finished;
      clearTimeout(timer);
      unsubscribe();
      stopConsole();
      return {
        lines: [`watched ${count} events, stopped on ${reason}`],
        fields: { count, reason, events: [...kinds] },
      };
    }
    case "network-list": {
      const entries = ctx.network.list(session, {
        urlGlob: optionalString(args, "url"),
        types: optionalString(args, "type"),
        status: optionalString(args, "status"),
      });
      const dropped = ctx.network.droppedCount(session);
      const header = [`requests: ${entries.length}`, ...(dropped > 0 ? [`dropped from buffer: ${dropped}`] : [])];
      const written = await deliver(ctx, session, args, {
        field: "requests",
        value: entries.map(networkSummary),
        content: entries.map(networkLine).join("\n"),
        prefix: "network",
        extension: "txt",
      });
      return {
        lines: entries.length === 0 ? header : [...header, ...written.lines],
        fields: { count: entries.length, dropped, ...written.fields },
      };
    }
    case "network-get": {
      const entry = networkEntryArg(ctx, session, args);
      const replay =
        optionalString(args, "id") === undefined ? undefined : { requestUrlGlob: requestUrlGlob(entry.url) };
      const detail = {
        ...networkSummary(entry),
        requestHeaders: entry.requestHeaders,
        postData: entry.postData,
        statusText: entry.statusText,
        responseHeaders: entry.responseHeaders,
        timing: entry.timing,
        failure: entry.failure,
      };
      const lines = [
        networkLine(entry),
        ...Object.entries(entry.requestHeaders).map(([name, value]) => `> ${name}: ${value}`),
        ...(entry.postData === undefined
          ? []
          : [
              `> body: ${entry.postData.length > 500 ? `${entry.postData.slice(0, 500)}... (${Buffer.byteLength(entry.postData)} bytes, full text in --json)` : entry.postData}`,
            ]),
        ...Object.entries(entry.responseHeaders).map(([name, value]) => `< ${name}: ${value}`),
      ];
      if (args.body !== true) return { lines, fields: detail, replay };
      const body = await ctx.network.body(entry);
      const extension = bodyExtension(entry.responseHeaders);
      if (isTextual(entry.responseHeaders)) {
        const text = body.toString("utf8");
        const written = await deliver(ctx, session, args, {
          field: "body",
          value: text,
          content: text,
          prefix: `body-${entry.id}`,
          extension,
        });
        return { lines: [...lines, ...written.lines], fields: { ...detail, ...written.fields }, replay };
      }
      const path = await outputPath(ctx, session, args, `body-${entry.id}`, extension);
      await writeFile(path, body);
      return {
        lines: [...lines, `body: ${path}`, `bytes: ${body.byteLength}`],
        fields: { ...detail, path, bytes: body.byteLength },
        replay,
      };
    }
    case "network-har-start": {
      ctx.network.startHar(session);
      return { lines: ["recording HAR for this session"], fields: { session } };
    }
    case "network-har-stop": {
      const { entries, droppedCount } = ctx.network.stopHar(session);
      const bodies = new Map<string, HarBody>();
      // Text bodies go into the HAR; binary bodies would bloat it past what an agent can read.
      await Promise.all(
        entries
          .filter((entry) => entry.state === "finished" && isTextual(entry.responseHeaders))
          .map(async (entry) => {
            const body = await ctx.network.body(entry).catch(() => undefined);
            if (body !== undefined) bodies.set(entry.id, { text: body.toString("utf8"), encoding: undefined });
          }),
      );
      const har = buildHar(entries, bodies, ctx.version);
      const path = await outputPath(ctx, session, args, "network", "har");
      await writeFile(path, JSON.stringify(har, null, 2));
      return {
        lines: [
          `har: ${path}`,
          `entries: ${har.log.entries.length}`,
          `bodies: ${bodies.size}`,
          ...(droppedCount > 0 ? [`dropped past 10000: ${droppedCount}`] : []),
        ],
        fields: { path, entries: har.log.entries.length, bodies: bodies.size, dropped: droppedCount },
      };
    }
    case "route-block": {
      const rule = await ctx.routes.block(session, requiredString(args, "glob"));
      return { lines: [`blocking ${rule.glob}`], fields: { rules: ctx.routes.rulesOf(session).map(ruleSummary) } };
    }
    case "route-mock": {
      const rule = await ctx.routes.mock(session, requiredString(args, "glob"), requiredString(args, "file"));
      return { lines: [`mocking ${rule.glob}`], fields: { rules: ctx.routes.rulesOf(session).map(ruleSummary) } };
    }
    case "route-list": {
      const rules = ctx.routes.rulesOf(session).map(ruleSummary);
      return {
        lines:
          rules.length === 0
            ? ["no routes"]
            : rules.map((rule) => `${rule.kind} ${rule.glob}${rule.file === undefined ? "" : ` ${rule.file}`}`),
        fields: { rules },
      };
    }
    case "route-clear": {
      const cleared = await ctx.routes.clear(session);
      return { lines: [`cleared ${cleared} routes`], fields: { cleared } };
    }
    case "login": {
      const url = requiredString(args, "url");
      const until = optionalString(args, "until");
      const browserContextId = ctx.registry.browserContextOf(session);
      await ctx.focusGuard.letChromeForward();
      const page = await ctx.engine.openForegroundPage(browserContextId);
      const tab = ctx.registry.adoptPage(session, page, true);
      await ctx.consoleCaptureReady(tab);
      try {
        await navigate(tab, url, "domcontentloaded", timeoutMs, ctx.proxy);
      } catch (err) {
        await ctx.engine.closePage(page).catch(() => {});
        throw err;
      }
      const closed = new Promise<"closed">((resolve) => page.once("close", () => resolve("closed")));
      const reached =
        until === undefined
          ? new Promise<never>(() => {})
          : page
              .waitForURL((current) => urlGlobMatches(until, current.href), { timeout: 0, waitUntil: "commit" })
              .then(() => "reached" as const);
      let timer: NodeJS.Timeout | undefined;
      const expired = new Promise<"expired">((resolve) => {
        timer = setTimeout(() => resolve("expired"), timeoutMs);
      });
      const outcome = await Promise.race([closed, reached.catch(() => "closed" as const), expired]);
      clearTimeout(timer);
      if (outcome === "expired") {
        throw new CommandError(
          "timeout",
          `login did not finish within ${timeoutMs} ms`,
          until === undefined
            ? "close the tab when signed in, or pass --until <url-glob>"
            : `the tab never reached ${until}`,
        );
      }
      const cookieCount = (await ctx.engine.cookies([url], browserContextId)).length;
      const lines =
        outcome === "reached"
          ? [`signed in, ${tab.id} reached ${page.url()}`, `cookies for ${new URL(url).origin}: ${cookieCount}`]
          : [`login tab closed`, `cookies for ${new URL(url).origin}: ${cookieCount}`];
      return { lines, fields: { tab: tab.id, outcome, url: tab.isClosed ? undefined : page.url(), cookieCount } };
    }
    case "cookies": {
      const domain = optionalString(args, "domain")?.replace(/^\./, "");
      const cookies = (
        await ctx.engine.cookies(cookieUrlsFor(ctx, session), ctx.registry.browserContextOf(session))
      ).filter((cookie) => domain === undefined || cookieMatchesDomain(cookie, domain));
      const lines = cookies.map(
        (cookie) =>
          `${cookie.domain} ${cookie.path} ${cookie.name}${cookie.expires > 0 ? ` expires ${new Date(cookie.expires * 1000).toISOString()}` : " session"}`,
      );
      const written = await deliver(ctx, session, args, {
        field: "cookies",
        value: cookies,
        content: JSON.stringify(cookies, null, 2),
        prefix: "cookies",
        extension: "json",
      });
      // Plain output lists cookies without their values; the values are in --json and the file.
      const { path } = written.fields;
      const shown = typeof path === "string" ? [`json: ${path}`] : lines;
      return { lines: [`cookies: ${cookies.length}`, ...shown], fields: { count: cookies.length, ...written.fields } };
    }
    case "state-save": {
      const file = requiredString(args, "file");
      const origins = ctx.registry.originsOf(session);
      if (origins.length === 0)
        throw new CommandError(
          "bad_args",
          "this session has not loaded any web page yet",
          "open the sites first; state save keeps the origins this session visited",
        );
      const cookies = await ctx.engine.cookies(origins, ctx.registry.browserContextOf(session));
      const storageByOrigin = new Map<string, Array<{ name: string; value: string }>>();
      for (const tab of ctx.registry.openTabsOf(session)) {
        const origin = originOfUrl(tab.page.url());
        if (origin === undefined || storageByOrigin.has(origin)) continue;
        const items = await tab.page
          .evaluate(
            () => Object.entries(localStorage).map(([name, value]) => ({ name, value })),
            undefined,
            undefined,
            true,
          )
          .catch(() => undefined);
        if (items !== undefined) storageByOrigin.set(origin, items);
      }
      const state = {
        cookies,
        origins: [...storageByOrigin].map(([origin, localStorage]) => ({ origin, localStorage })),
      };
      await ctx.copyGuard.recordUnasked({
        kind: "state-save",
        session,
        source: profileCopyTarget(ctx, session),
        target: `file ${file}`,
        site: undefined,
        cookies: cookies.length,
        origins: [...storageByOrigin.keys()],
      });
      await writeFile(file, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
      const missed = origins.filter((origin) => !storageByOrigin.has(origin));
      return {
        lines: [
          `state: ${file}`,
          `cookies: ${cookies.length}`,
          `localStorage origins: ${storageByOrigin.size}`,
          ...(missed.length > 0 ? [`no open tab, localStorage skipped: ${missed.join(" ")}`] : []),
        ],
        fields: { path: file, cookies: cookies.length, origins: [...storageByOrigin.keys()], skippedOrigins: missed },
      };
    }
    case "state-load": {
      const file = requiredString(args, "file");
      const state = parseStorageState(
        await readFile(file, "utf8").catch((err: unknown) => {
          throw new CommandError(
            "bad_args",
            `cannot read state file ${file}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }),
      );
      await ctx.copyGuard.requireApproval({
        kind: "state-load",
        session,
        source: `file ${file}`,
        target: profileCopyTarget(ctx, session),
        site: undefined,
        cookies: state.cookies.length,
        origins: state.origins.map((entry) => entry.origin),
      });
      const browserContextId = ctx.registry.browserContextOf(session);
      await ctx.engine.addCookies(state.cookies, browserContextId);
      for (const origin of state.origins) await writeOriginStorage(ctx, origin, timeoutMs, browserContextId);
      return {
        lines: [
          `loaded ${file}`,
          `cookies: ${state.cookies.length}`,
          `localStorage origins: ${state.origins.length}`,
          ...state.origins
            .filter((origin) => origin.indexedDB.length > 0)
            .map((origin) => `${origin.origin}: IndexedDB ${origin.indexedDB.map((db) => db.name).join(" ")}`),
          browserContextId === undefined
            ? "the profile is shared, so every session now sees this state"
            : "loaded into this isolated session only",
        ],
        fields: { path: file, cookies: state.cookies.length, origins: state.origins.map((entry) => entry.origin) },
      };
    }
    case "state-export": {
      const site = siteFromInput(requiredString(args, "site"));
      if (isGoogleHost(site))
        throw new CommandError(
          "bad_args",
          `patchrome does not export Google logins`,
          "Google binds its sessions to the device; sign in on the other machine with `patchrome login`",
        );
      const file = requiredString(args, "file");
      const browserContextId = ctx.registry.browserContextOf(session);
      const isExported = (host: string) => hostBelongsToSite(host, site) && !isGoogleHost(host);
      const cookies = (await ctx.engine.cookies(undefined, browserContextId)).filter((cookie) =>
        isExported(cookie.domain),
      );
      // Chrome writes storage to disk a few seconds late, and never for an isolated session, so the origins every
      // session in the same cookie jar visited, and the cookie hosts, count too.
      const candidates = new Set(
        ctx.registry
          .sessionNames()
          .filter((name) => ctx.registry.browserContextOf(name) === browserContextId)
          .flatMap((name) => ctx.registry.originsOf(name))
          .filter((origin) => isExported(new URL(origin).hostname)),
      );
      for (const cookie of cookies) candidates.add(`https://${cookie.domain.replace(/^\./, "")}`);
      if (browserContextId === undefined) {
        const workDir = await mkdtemp(join(tmpdir(), "patchrome-storage-origins-"));
        try {
          const onDisk = await siteStorageOrigins(join(ctx.engine.userDataDir(), "Default"), site, workDir);
          for (const origin of onDisk) if (isExported(new URL(origin).hostname)) candidates.add(origin);
        } finally {
          await rm(workDir, { recursive: true, force: true });
        }
      }
      const stored: OriginStorage[] = [];
      for (const origin of [...candidates].toSorted()) {
        const storage = await readOriginStorage(ctx, origin, timeoutMs, browserContextId);
        if (storage.localStorage.length > 0 || storage.indexedDB.length > 0) stored.push(storage);
      }
      const source = profileCopyTarget(ctx, session);
      if (cookies.length === 0 && stored.length === 0)
        throw new CommandError(
          "bad_args",
          `${source} has no cookies or storage for ${site}`,
          "sign in to the site first with `patchrome login`",
        );
      await ctx.copyGuard.requireApproval({
        kind: "state-export",
        session,
        source,
        target: `file ${file}`,
        site,
        cookies: cookies.length,
        origins: stored.map((origin) => origin.origin),
      });
      const state = {
        cookies,
        origins: stored.map((origin) => ({
          origin: origin.origin,
          localStorage: origin.localStorage,
          indexedDB: toStorageStateIndexedDb(origin.indexedDB),
        })),
      };
      // The tokens go into a fresh 0600 file that then replaces the target, so they are never readable through an
      // existing file's wider mode, and a symlink at the target is replaced rather than followed.
      const partial = join(dirname(file), `.${basename(file)}.${process.pid}.partial`);
      try {
        await writeFile(partial, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: "wx" });
        await rename(partial, file);
      } catch (err) {
        await rm(partial, { force: true });
        throw err;
      }
      return {
        lines: [
          `exported ${site} to ${file}`,
          `cookies: ${cookies.length}`,
          ...stored.map(
            (origin) =>
              `${origin.origin}: ${origin.localStorage.length} localStorage items, IndexedDB ${origin.indexedDB.length === 0 ? "none" : origin.indexedDB.map((db) => db.name).join(" ")}`,
          ),
          "the file holds live session tokens; move it yourself and load it with `patchrome state load`",
        ],
        fields: {
          site,
          path: file,
          cookies: cookies.length,
          origins: stored.map((origin) => ({
            origin: origin.origin,
            localStorageItems: origin.localStorage.length,
            indexedDB: origin.indexedDB.map((db) => db.name),
          })),
        },
      };
    }
    case "state-import": {
      const site = siteFromInput(requiredString(args, "site"));
      const userDataDir = await ctx.engine.importChromeUserDataDir(optionalString(args, "chromeUserDataDir"));
      const { profiles, lastUsedFolder } = await listChromeProfiles(userDataDir);
      const chromeProfile = resolveChromeProfile(profiles, optionalString(args, "from"), lastUsedFolder);
      const copyDir = await ctx.engine.makeProfileCopyDir();
      let read: Awaited<ReturnType<BrowserEngine["readProfileCopy"]>>;
      try {
        const origins = await copySiteLoginStorage(userDataDir, chromeProfile.folder, site, copyDir);
        read = await ctx.engine.readProfileCopy(copyDir, origins);
      } finally {
        // The copy holds decryptable cookies for every site in the profile.
        // Windows holds files a just-closed Chrome had open for a moment longer.
        await rm(copyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
      const cookies = read.cookies.filter((cookie) => hostBelongsToSite(cookie.domain, site));
      const stored = read.origins.filter((origin) => origin.localStorage.length > 0 || origin.indexedDB.length > 0);
      const source = describeChromeProfile(chromeProfile);
      if (cookies.length === 0 && stored.length === 0) {
        throw new CommandError(
          "bad_args",
          `Chrome profile ${source} has no cookies or storage for ${site}`,
          "sign in to the site in that Chrome profile first, or pick another with --from",
        );
      }
      await ctx.copyGuard.requireApproval({
        kind: "state-import",
        session,
        source: `Chrome profile ${source}`,
        target: profileCopyTarget(ctx, session),
        site,
        cookies: cookies.length,
        origins: stored.map((origin) => origin.origin),
      });
      const browserContextId = ctx.registry.browserContextOf(session);
      await ctx.engine.addCookies(cookies, browserContextId);
      for (const origin of stored) await writeOriginStorage(ctx, origin, timeoutMs, browserContextId);
      return {
        lines: [
          `imported ${site} from Chrome profile ${source}`,
          `cookies: ${cookies.length}`,
          ...stored.map(
            (origin) =>
              `${origin.origin}: ${origin.localStorage.length} localStorage items, IndexedDB ${origin.indexedDB.length === 0 ? "none" : origin.indexedDB.map((db) => db.name).join(" ")}`,
          ),
          browserContextId === undefined
            ? "the profile is shared, so every session now sees this login"
            : "imported into this isolated session only",
        ],
        fields: {
          site,
          chromeProfile,
          cookies: cookies.length,
          origins: stored.map((origin) => ({
            origin: origin.origin,
            localStorageItems: origin.localStorage.length,
            indexedDB: origin.indexedDB.map((db) => db.name),
          })),
        },
      };
    }
    case "console": {
      requireDebugProfile(ctx, "console");
      const level = parseConsoleLevel(optionalString(args, "level") ?? "debug");
      if (args.follow !== true) {
        const messages = ctx.diagnostics.messages(session, level);
        const written = await deliver(ctx, session, args, {
          field: "messages",
          value: messages,
          content: messages.map(consoleLine).join("\n"),
          prefix: "console",
          extension: "txt",
        });
        return {
          lines: [`messages: ${messages.length}`, ...(messages.length === 0 ? [] : written.lines)],
          fields: { count: messages.length, ...written.fields },
        };
      }
      let count = 0;
      const stopFollowing = ctx.diagnostics.follow(session, (message) => {
        if (!isAtLeast(message.level, level)) return;
        count++;
        call.emit({ line: consoleLine(message), fields: { message } });
      });
      const reason = await new Promise<"timeout" | "disconnected">((resolve) => {
        const timer = setTimeout(() => resolve("timeout"), timeoutMs);
        call.disconnected.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve("disconnected");
          },
          { once: true },
        );
      });
      stopFollowing();
      return { lines: [`followed for ${timeoutMs} ms, ${count} messages`], fields: { count, reason } };
    }
    case "errors": {
      requireDebugProfile(ctx, "errors");
      const errors = ctx.diagnostics.errors(session);
      const text = errors
        .map(
          (error) =>
            `${error.id} ${error.tabId} ${error.message}${error.url === undefined ? "" : ` (${error.url}:${error.line})`}${error.stack === undefined ? "" : `\n${error.stack}`}`,
        )
        .join("\n");
      const written = await deliver(ctx, session, args, {
        field: "errors",
        value: errors,
        content: text,
        prefix: "errors",
        extension: "txt",
      });
      return {
        lines: [`errors: ${errors.length}`, ...(errors.length === 0 ? [] : written.lines)],
        fields: { count: errors.length, ...written.fields },
      };
    }
    case "trace-start": {
      requireDebugProfile(ctx, "trace start");
      if (ctx.trace.owner !== undefined) {
        throw new CommandError(
          "bad_args",
          ctx.trace.owner === session
            ? "this session is already tracing"
            : `session ${ctx.trace.owner} is already tracing this browser`,
          ctx.trace.owner === session
            ? "run `patchrome trace stop`"
            : "a trace covers every tab in the profile, so only one runs at a time",
        );
      }
      await ctx.engine.startTrace();
      ctx.trace.owner = session;
      return { lines: ["tracing, covers every tab in this profile"], fields: { session } };
    }
    case "trace-stop": {
      requireDebugProfile(ctx, "trace stop");
      if (ctx.trace.owner !== session) {
        throw new CommandError(
          "bad_args",
          ctx.trace.owner === undefined ? "no trace is running" : `session ${ctx.trace.owner} owns the running trace`,
          "run `patchrome trace start` first",
        );
      }
      const path = await outputPath(ctx, session, args, "trace", "zip");
      await ctx.engine.stopTrace(path);
      ctx.trace.owner = undefined;
      return { lines: [`trace: ${path}`, "open with `npx playwright show-trace <file>`"], fields: { path } };
    }
    case "cdp": {
      requireDebugProfile(ctx, "cdp");
      const tab = ctx.registry.currentTab(session);
      const method = requiredString(args, "method");
      if (!/^[A-Z][A-Za-z]*\.[a-z][A-Za-z]*$/.test(method))
        throw new CommandError(
          "bad_args",
          `${method} is not a CDP method`,
          "use Domain.method, for example Performance.getMetrics",
        );
      const params = parseCdpParams(optionalString(args, "params"));
      const cdp = await guardTab(tab, () => ctx.engine.openCdpSession(tab.page));
      try {
        const reply = await guardTab(tab, () => cdp.send(method as "Runtime.evaluate", params as never));
        return await deliver(ctx, session, args, {
          field: "result",
          value: reply,
          content: JSON.stringify(reply, null, 2),
          prefix: `cdp-${tab.id}`,
          extension: "json",
        });
      } catch (err) {
        if (err instanceof CommandError && err.code === "bad_args")
          throw new CommandError("bad_args", `${method} failed: ${err.message}`);
        throw err;
      } finally {
        await cdp.detach().catch(() => {});
      }
    }
    case "cdp-help": {
      requireDebugProfile(ctx, "cdp help");
      const endpoint = ctx.engine.debuggingEndpoint();
      if (endpoint === undefined)
        throw new CommandError(
          "bad_args",
          "the debug browser exposed no debugging endpoint",
          "see `patchrome daemon logs`",
        );
      const response = await fetch(`${endpoint.httpUrl}/json/protocol`);
      const schema = parseProtocolSchema(await response.text());
      const topic = optionalString(args, "topic");
      const help = protocolHelp(schema, topic).join("\n");
      return deliver(ctx, session, args, {
        field: "help",
        value: help,
        content: help,
        prefix: "cdp-help",
        extension: "txt",
      });
    }
    case "devtools-url": {
      requireDebugProfile(ctx, "devtools-url");
      const endpoint = ctx.engine.debuggingEndpoint();
      if (endpoint === undefined)
        throw new CommandError(
          "bad_args",
          "the debug browser exposed no debugging endpoint",
          "see `patchrome daemon logs`",
        );
      return {
        lines: [
          endpoint.httpUrl,
          `browser: ${endpoint.browserWsUrl}`,
          `attach: chrome-devtools start --browserUrl ${endpoint.httpUrl}`,
        ],
        fields: { ...endpoint },
      };
    }
    case "session": {
      const tabs = ctx.registry.tabsOf(session);
      const label = ctx.registry.labelOf(session);
      const handoff = ctx.handoffs.describe(session);
      await ctx.regroupTabs(session);
      const openPages = ctx.registry.openTabsOf(session).map((tab) => tab.page);
      const tabGroups =
        openPages.length === 0 || ctx.registry.browserContextOf(session) !== undefined
          ? []
          : await ctx.engine.describeTabGroups(openPages).catch(() => []);
      return {
        lines: [
          `session: ${session}`,
          ...(label === undefined ? [] : [`label: ${label}`]),
          ...(handoff === undefined
            ? []
            : [
                `handoff: ${handoff.tabId} ${handoff.isAnswered ? "answered" : "waits for a person"}: ${handoff.reason}`,
              ]),
          ...tabGroups.map((group) => `tab group: ${group.title} (${group.color}, ${group.tabCount} tabs)`),
          ...tabs.map((tab) => `${tab.isCurrent ? "*" : " "} ${tab.id} ${tab.url}`),
        ],
        fields: { session, label, handoff, tabGroups, tabs },
      };
    }
    case "sessions": {
      const pattern = optionalString(args, "pattern");
      const matches = (name: string) => pattern === undefined || nameGlobMatches(pattern, name);
      const live = ctx.registry
        .sessionNames()
        .filter(matches)
        .map((name) => ({
          session: name,
          label: ctx.registry.labelOf(name),
          tabCount: ctx.registry.openTabsOf(name).length,
          isIsolated: ctx.registry.browserContextOf(name) !== undefined,
          isAwaitingRestore: false,
        }));
      const saved = ctx
        .savedSessionNames()
        .filter(matches)
        .map((name) => ({ session: name, label: undefined, tabCount: 0, isIsolated: false, isAwaitingRestore: true }));
      const all = [...live, ...saved].toSorted((a, b) => a.session.localeCompare(b.session));
      if (pattern !== undefined && all.length === 0)
        throw new CommandError("bad_args", `no session matches ${pattern}`, "run `patchrome sessions` to list them");
      return {
        lines: (all.length === 0
          ? ["no sessions"]
          : all.map(
              (entry) =>
                `${entry.session} ${entry.isAwaitingRestore ? "saved, reopens on its next command" : `${entry.tabCount} tabs${entry.isIsolated ? " isolated" : ""}`}${entry.label === undefined ? "" : ` label: ${entry.label}`}`,
            )
        ).concat(ctx.proxy.hasRules() ? [proxySummary(ctx.proxy.config())] : []),
        fields: { sessions: all, proxy: proxySummary(ctx.proxy.config()) },
      };
    }
    case "session-label": {
      const label = requiredString(args, "label").trim();
      if (label === "") throw new CommandError("bad_args", "session label needs non-blank text");
      ctx.registry.setLabel(session, label);
      await ctx.regroupTabs(session);
      return { lines: [`labelled ${session}: ${label}`], fields: { session, label } };
    }
    case "session-close": {
      const pattern = optionalString(args, "pattern");
      if (pattern === undefined) {
        const closedTabs = await closeSession(ctx, session);
        return { lines: [`closed session ${session}, ${closedTabs} tabs`], fields: { session, closedTabs } };
      }
      const live = ctx.registry.sessionNames().filter((name) => nameGlobMatches(pattern, name));
      const saved = ctx.savedSessionNames().filter((name) => nameGlobMatches(pattern, name));
      if (live.length === 0 && saved.length === 0) {
        const known = [...ctx.registry.sessionNames(), ...ctx.savedSessionNames()];
        throw new CommandError(
          "bad_args",
          `no session ${isNamePattern(pattern) ? "matches" : "named"} ${pattern}`,
          known.length === 0 ? "no sessions are open" : `sessions: ${known.toSorted().join(" ")}`,
        );
      }
      const closed: Array<{ session: string; closedTabs: number }> = [];
      for (const name of live) closed.push({ session: name, closedTabs: await closeSession(ctx, name) });
      for (const name of saved) {
        ctx.forgetSavedSession(name);
        closed.push({ session: name, closedTabs: 0 });
      }
      closed.sort((a, b) => a.session.localeCompare(b.session));
      return {
        lines: closed.map((entry) => `closed session ${entry.session}, ${entry.closedTabs} tabs`),
        fields: { sessions: closed },
      };
    }
    case "daemon-status": {
      const tabCount = ctx.registry.allTabs().length;
      const sessions = ctx.registry.sessionNames();
      return {
        lines: [
          `profile: ${ctx.profile}`,
          `mode: ${ctx.mode}`,
          ...(ctx.engine.debuggingEndpoint() === undefined
            ? []
            : [`devtools: ${ctx.engine.debuggingEndpoint()?.httpUrl}`]),
          `build: ${ctx.buildId}`,
          `pid: ${process.pid}`,
          `uptime: ${Math.round((Date.now() - ctx.startedAtMs) / 1000)} s`,
          `sessions: ${sessions.length}`,
          `tabs: ${tabCount}`,
          proxySummary(ctx.proxy.config()),
        ],
        fields: {
          profile: ctx.profile,
          mode: ctx.mode,
          devtoolsUrl: ctx.engine.debuggingEndpoint()?.httpUrl,
          buildId: ctx.buildId,
          pid: process.pid,
          startedAtMs: ctx.startedAtMs,
          sessions,
          tabCount,
          proxy: proxySummary(ctx.proxy.config()),
        },
      };
    }
    case "daemon-stop": {
      ctx.requestShutdown();
      return { lines: ["daemon stopping"], fields: { pid: process.pid } };
    }
    case "proxy-add": {
      const name = parseProxyName(requiredString(args, "name"));
      const server = parseProxyServer(requiredString(args, "server"));
      const username = optionalString(args, "username");
      const password = optionalString(args, "password");
      if (username !== undefined && password === undefined)
        throw new CommandError(
          "bad_args",
          `proxy ${name} has --username but no password`,
          "pass the password with --password-stdin or --password-env <VAR>",
        );
      if (username === undefined && password !== undefined)
        throw new CommandError("bad_args", `proxy ${name} has a password but no --username`);
      const sharing = ctx.proxy
        .config()
        .proxies.find((proxy) => hostPortOf(proxy.server) === hostPortOf(server) && proxy.name !== name);
      if (sharing !== undefined)
        throw new CommandError(
          "bad_args",
          `proxy ${sharing.name} already uses ${hostPortOf(server)}`,
          `Chrome tells proxies apart only by host and port; replace it with \`patchrome proxy add ${sharing.name} ...\``,
        );
      const isReplacing = ctx.proxy.config().proxies.some((proxy) => proxy.name === name);
      const described = `${isReplacing ? "replace" : "add"} proxy ${name} ${server}${username === undefined ? "" : ` as ${username}`}`;
      await ctx.proxy.change(session, "proxy-add", described, ({ config, passwords }) => {
        const { [name]: _replaced, ...otherPasswords } = passwords;
        return {
          config: {
            ...config,
            proxies: [
              ...config.proxies.filter((proxy) => proxy.name !== name),
              { name, server, ...(username === undefined ? {} : { username }) },
            ].toSorted((a, b) => a.name.localeCompare(b.name)),
          },
          passwords: password === undefined ? otherPasswords : { ...otherPasswords, [name]: password },
        };
      });
      const rules = rulesVia(ctx.proxy.config().rules, name);
      return {
        lines: [
          `${isReplacing ? "replaced" : "added"} proxy ${name} ${server}${username === undefined ? ", no auth" : ` as ${username}, password set`}`,
          rules.length === 0
            ? `no rule uses ${name} yet: \`patchrome proxy rule add <host> ${name}\``
            : `rules via ${name}: ${rules.map((rule) => rule.pattern).join(" ")}`,
          ...(schemeOf(server) === "http"
            ? [
                `warning: ${name} is an http proxy; ${username === undefined ? "every site name it carries crosses" : "its password and every site name it carries cross"} the network unencrypted`,
              ]
            : []),
        ],
        fields: {
          name,
          server,
          username,
          hasPassword: password !== undefined,
          isReplaced: isReplacing,
          rules: rules.map((rule) => rule.pattern),
        },
      };
    }
    case "proxy-remove": {
      const name = requiredString(args, "name");
      requireProxy(ctx, name);
      const rules = rulesVia(ctx.proxy.config().rules, name);
      // Dropping the proxy would send its rules' hosts straight to the sites, from this machine's own IP.
      if (rules.length > 0)
        throw new CommandError(
          "bad_args",
          `proxy ${name} is used by ${rules.length} rule${rules.length === 1 ? "" : "s"}: ${rules.map((rule) => rule.pattern).join(" ")}`,
          `remove those rules first with \`patchrome proxy rule remove <pattern>\``,
        );
      await ctx.proxy.change(session, "proxy-remove", `remove proxy ${name}`, ({ config, passwords }) => {
        const { [name]: _removed, ...otherPasswords } = passwords;
        return {
          config: { ...config, proxies: config.proxies.filter((proxy) => proxy.name !== name) },
          passwords: otherPasswords,
        };
      });
      return { lines: [`removed proxy ${name}`], fields: { name } };
    }
    case "proxy-list": {
      const config = ctx.proxy.config();
      const proxies = config.proxies.map((proxy) => ({
        name: proxy.name,
        server: proxy.server,
        username: proxy.username,
        hasPassword: ctx.proxy.hasPassword(proxy.name),
        rules: rulesVia(config.rules, proxy.name).map((rule) => rule.pattern),
      }));
      return {
        lines:
          proxies.length === 0
            ? ["no proxies"]
            : proxies.map(
                (proxy) =>
                  `${proxy.name}  ${proxy.server}  ${proxy.username === undefined ? "no auth" : `user ${proxy.username}  password set`}  ${proxy.rules.length === 0 ? "no rules" : `rules: ${proxy.rules.join(" ")}`}`,
              ),
        fields: { proxies },
      };
    }
    case "proxy-rule-add": {
      const pattern = parseRulePattern(requiredString(args, "pattern"));
      const via = requiredString(args, "via");
      if (!isBuiltInRoute(via)) requireProxy(ctx, via);
      const existing = ctx.proxy.config().rules.find((rule) => rule.pattern === pattern);
      if (existing !== undefined)
        throw new CommandError(
          "bad_args",
          `rule ${pattern} already routes via ${existing.via}`,
          `\`patchrome proxy rule remove ${pattern}\` first`,
        );
      requireNoIsolatedSessions(ctx);
      const before = ctx.proxy.config();
      await ctx.proxy.change(session, "proxy-rule-add", `add rule ${pattern} via ${via}`, ({ config, passwords }) => ({
        config: { ...config, rules: [...config.rules, { pattern, via }] },
        passwords,
      }));
      const { route } = routeForPattern(ctx, pattern);
      const warning = await cookieWarning(ctx, before);
      return {
        lines: [
          `rule ${pattern} ${routeLabel(route)}`,
          ...(warning === undefined ? [] : [warning.line]),
          proxySummary(ctx.proxy.config()),
        ],
        fields: { pattern, via, cookieDomains: warning?.domains ?? [], proxy: proxySummary(ctx.proxy.config()) },
      };
    }
    case "proxy-rule-remove": {
      const pattern = parseRulePattern(requiredString(args, "pattern"));
      const rules = ctx.proxy.config().rules;
      const existing = rules.find((rule) => rule.pattern === pattern);
      if (existing === undefined)
        throw new CommandError(
          "bad_args",
          `no rule ${pattern}`,
          rules.length === 0
            ? "there are no rules"
            : `rules: ${rulesInMatchOrder(rules)
                .map((rule) => rule.pattern)
                .join(" ")}`,
        );
      const before = ctx.proxy.config();
      await ctx.proxy.change(
        session,
        "proxy-rule-remove",
        `remove rule ${pattern} via ${existing.via}`,
        ({ config, passwords }) => ({
          config: { ...config, rules: config.rules.filter((rule) => rule.pattern !== pattern) },
          passwords,
        }),
      );
      const { route } = routeForPattern(ctx, pattern);
      const warning = await cookieWarning(ctx, before);
      return {
        lines: [
          `removed rule ${pattern}; ${pattern === "*" ? "unmatched hosts" : pattern} now ${routeLabel(route)}`,
          ...(warning === undefined ? [] : [warning.line]),
          proxySummary(ctx.proxy.config()),
        ],
        fields: { pattern, cookieDomains: warning?.domains ?? [], proxy: proxySummary(ctx.proxy.config()) },
      };
    }
    case "proxy-rule-list": {
      const config = ctx.proxy.config();
      const rules = rulesInMatchOrder(config.rules).map((rule) => ({
        pattern: rule.pattern,
        via: rule.via,
        route: routeLabel(routeOf(config, rule)),
      }));
      const hasCatchAll = rules.some((rule) => rule.pattern === "*");
      return {
        lines: [
          ...(rules.length === 0
            ? ["no rules: every host goes direct"]
            : rules.map((rule) => `${rule.pattern}  ${rule.route}`)),
          ...(rules.length > 0 && !hasCatchAll ? ["(unmatched)  direct"] : []),
        ],
        fields: { rules, unmatched: hasCatchAll ? undefined : "direct" },
      };
    }
    case "proxy-test": {
      const url = requiredString(args, "url");
      let host: string;
      try {
        const parsed = new URL(url);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("not http");
        host = parsed.hostname;
      } catch {
        throw new CommandError("bad_args", `proxy test needs an http or https URL, got ${url}`);
      }
      const { rule, route } = ctx.proxy.routeFor(host);
      const matched = `${host}  ${rule === undefined ? "no rule" : `matched ${rule.pattern}`}  ${routeLabel(route)}`;
      if (route.kind === "block") return { lines: [matched], fields: { host, rule: rule?.pattern, route: route.kind } };
      const echoUrl = parseIpEchoUrl(optionalString(args, "ipEchoUrl") ?? defaultIpEchoUrl);
      const exit = await checkExitAddress({
        echoUrl,
        proxy:
          route.kind === "proxy" ? { server: route.proxy, password: ctx.proxy.password(route.proxy.name) } : undefined,
        timeoutMs,
        ...(ctx.trustedCertificates === undefined ? {} : { trustedCertificates: ctx.trustedCertificates }),
      });
      const chromeTimeZone = await ctx.engine.chromeTimeZone();
      const isTimeZoneMismatch = exit.timeZone !== undefined && !isSameTimeZone(exit.timeZone, chromeTimeZone);
      return {
        lines: [
          matched,
          `exit ip ${exit.ip ?? "unknown"}${exit.country === undefined ? "" : `  ${exit.country}`}${exit.timeZone === undefined ? "" : `  ${exit.timeZone}`}  (from ${new URL(echoUrl).host})`,
          ...(isTimeZoneMismatch
            ? [
                `warning: Chrome's timezone is ${chromeTimeZone}, the exit ip is in ${exit.timeZone}; sites that compare them may flag the session`,
              ]
            : []),
        ],
        fields: {
          host,
          rule: rule?.pattern,
          route: route.kind,
          proxy: route.kind === "proxy" ? route.proxy.name : undefined,
          exitIp: exit.ip,
          exitCountry: exit.country,
          exitTimeZone: exit.timeZone,
          chromeTimeZone,
          isTimeZoneMismatch,
          echoUrl,
        },
      };
    }
    case "proxy-clear": {
      const { proxies, rules } = ctx.proxy.config();
      await ctx.proxy.change(
        session,
        "proxy-clear",
        `clear ${proxies.length} proxies and ${rules.length} rules`,
        () => ({
          config: { proxies: [], rules: [] },
          passwords: {},
        }),
      );
      return {
        lines: [
          `cleared ${proxies.length} proxies and ${rules.length} rules; Chrome uses its own proxy settings again`,
        ],
        fields: { clearedProxies: proxies.length, clearedRules: rules.length },
      };
    }
  }
}

// The page-level snapshot descends into iframes, cross-site ones included, and prefixes their refs.
async function snapshotPage(tab: Tab, timeoutMs: number): Promise<string> {
  const snapshot = await guardTab(tab, () => tab.page.ariaSnapshot({ mode: "ai", timeout: timeoutMs }));
  tab.generations.recordSnapshot(snapshot);
  return snapshot;
}

// Playwright answers a ref from the frame's last snapshot alone, so an element snapshot by itself would end every
// ref outside the element. A page snapshot after it keeps those, and an element keeps its ref between the two.
async function snapshotElement(tab: Tab, target: ElementTarget, timeoutMs: number): Promise<string> {
  const locator = targetLocator(tab, target);
  const takeElement = () =>
    guardTab(tab, () =>
      locator
        .ariaSnapshot({ mode: "ai", timeout: timeoutMs })
        .catch((err: unknown) => explainActionTimeout(err, locator, target)),
    );
  const isOutsidePage = target.kind === "ref" && !refsIn(tab.generations.latestSnapshot).has(parseRef(target.ref));
  // A snapshot does not wait for its element by itself, as a click does.
  await guardTab(tab, () =>
    locator
      .waitFor({ state: "attached", timeout: timeoutMs })
      .catch((err: unknown) => explainActionTimeout(err, locator, target)),
  );
  const element = await takeElement();
  if (isOutsidePage) {
    tab.generations.recordSnapshot(tab.generations.latestSnapshot, refsIn(element));
    return element;
  }
  const page = await snapshotPage(tab, timeoutMs);
  const pageRefs = refsIn(page);
  // A closed shadow root is out of the page snapshot's sight, and a locator reaches into it. Taken last, the
  // element's own refs are the ones that work.
  if (target.kind === "ref" || [...refsIn(element)].every((ref) => pageRefs.has(ref))) return element;
  const again = await takeElement();
  tab.generations.recordSnapshot(page, refsIn(again));
  return again;
}

async function pdfText(
  ctx: CommandContext,
  { session, args, timeoutMs }: CommandCall,
  tab: Tab,
  ranges: PageRange[] | undefined,
): Promise<CommandData> {
  const deadlineAtMs = Date.now() + timeoutMs;
  const bytes = await guardTab(tab, () => pdfBytesOf(tab.page, () => ctx.engine.openCdpSession(tab.page), timeoutMs));
  const { pageCount, pages } = await readPdfText(bytes, ranges, Math.max(deadlineAtMs - Date.now(), 1));
  const text = pages.map((read) => `--- page ${read.page} ---\n${read.text}`).join("\n\n");
  const printed = pages.map((read) => read.page);
  const blank = pages.filter((read) => read.text === "").map((read) => read.page);
  const written = await deliver(ctx, session, args, {
    field: "text",
    value: text,
    content: text,
    prefix: `text-${tab.id}`,
    extension: "txt",
  });
  return {
    lines: [
      `pdf: ${pageCount} page${pageCount === 1 ? "" : "s"}, printed ${describePages(printed)}`,
      ...(blank.length === 0
        ? []
        : [
            `note: no text on page ${describePages(blank)}, which may be a scan: scroll to it and read a \`patchrome screenshot\``,
          ]),
      ...written.lines,
    ],
    fields: { ...written.fields, pdf: { pageCount, pages: printed, pagesWithoutText: blank } },
  };
}

function siteOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host : "";
}

// Hands the tab to a person and waits for their answer. The wait holds no place in the session's queue, so
// `session` and `tabs` still answer, and it stays when this call ends or times out: the next one joins it.
async function handOff(ctx: CommandContext, call: CommandCall): Promise<CommandData> {
  const { session, timeoutMs } = call;
  const reason = handoffReason(call.args);
  if (!ctx.handoffs.has(session)) {
    await ctx.inSessionQueue(call, async () => {
      // A second call may have waited in the queue behind the one that opened the window.
      if (ctx.handoffs.has(session)) return;
      const tab = ctx.registry.currentTabEvenWithDialog(session);
      await ctx.focusGuard.letChromeForward();
      await ctx.handoffs.start(tab, reason, () => {
        const window = ctx.engine.askForHandoff(tab.page, { session, reason, site: siteOf(tab.page.url()) });
        void raiseRequestWindow(detectHostPlatform());
        return window;
      });
    });
  }
  const outcome = await ctx.handoffs.outcomeFor(session, { timeoutMs, callerGone: call.disconnected });
  return reportHandoff(ctx, call, outcome);
}

async function reportHandoff(ctx: CommandContext, call: CommandCall, outcome: HandoffOutcome): Promise<CommandData> {
  switch (outcome.kind) {
    case "answered": {
      if (outcome.answer === "declined")
        throw new CommandError(
          "handoff_declined",
          "the person did not do what the handoff asked for: they clicked Can't do this or closed its window",
          "tell the user what the page needs, and do not ask again before they say so",
        );
      const { value, reopenedNote } = await ctx.inSessionQueue(call, async () => {
        const tab = ctx.registry.ownedTab(call.session, outcome.tabId);
        return describeTab(tab, `handoff: done after ${Math.round(outcome.waitedMs / 1000)} s`);
      });
      return {
        lines: reopenedNote === undefined ? value.lines : [reopenedNote, ...value.lines],
        fields: { ...value.fields, waitedMs: outcome.waitedMs },
      };
    }
    case "tab_closed":
      throw closedDuringHandoff(outcome.tabId);
    case "expired":
      throw new CommandError(
        "timeout",
        `the person has not answered within ${call.timeoutMs} ms`,
        "the window stays open: run `patchrome handoff` with the same reason again to keep waiting",
      );
    case "failed": {
      const error = translateError(outcome.error, "bad_args");
      throw error.code === "tab_gone" ? closedDuringHandoff(outcome.tabId) : error;
    }
    case "caller_gone":
      throw new CommandError("timeout", "the caller ended before the person answered");
  }
}

function closedDuringHandoff(tabId: string): CommandError {
  return new CommandError("tab_gone", `${tabId} closed while it waited for the person`, "run `patchrome open <url>`");
}

function handoffReason(args: CommandArgs): string {
  const reason = requiredString(args, "reason").replace(/\s+/g, " ").trim();
  if (reason === "") throw new CommandError("bad_args", "handoff needs a reason the person can act on");
  if (reason.length > longestHandoffReason)
    throw new CommandError(
      "bad_args",
      `the handoff reason has ${reason.length} characters, at most ${longestHandoffReason} fit`,
      "say in a line or two what the person should do in the tab",
    );
  return reason;
}

function rulesVia(rules: ProxyRule[], via: string): ProxyRule[] {
  return rulesInMatchOrder(rules).filter((rule) => rule.via === via);
}

function requireProxy(ctx: CommandContext, name: string): void {
  if (ctx.proxy.config().proxies.some((proxy) => proxy.name === name)) return;
  const names = ctx.proxy.config().proxies.map((proxy) => proxy.name);
  throw new CommandError(
    "bad_args",
    `no proxy named ${name}`,
    `${names.length === 0 ? "no proxies yet" : `proxies: ${names.join(" ")}`}; built-in routes: ${builtInRoutes.join(" ")}; add one with \`patchrome proxy add ${name} https://host:port\``,
  );
}

// What a host matching the pattern, and not a more specific rule, now does.
function routeForPattern(ctx: CommandContext, pattern: string) {
  const sample = pattern === "*" ? "patchrome-unmatched.invalid" : pattern.replace(/^\*\./, "patchrome-sample.");
  return ctx.proxy.routeFor(sample);
}

// Chrome keeps extensions out of isolated contexts, so their tabs would reach sites from this machine's own IP.
function requireNoIsolatedSessions(ctx: CommandContext): void {
  const isolated = ctx.registry.sessionNames().filter((name) => ctx.registry.browserContextOf(name) !== undefined);
  if (isolated.length === 0) return;
  throw new CommandError(
    "bad_args",
    `sessions ${isolated.join(" ")} have isolated tabs, which proxy rules cannot reach`,
    "those sessions must close first; ask the user before closing a session that is not yours",
  );
}

function requireNoProxyRules(ctx: CommandContext, hint: string): void {
  if (!ctx.proxy.hasRules()) return;
  throw new CommandError(
    "bad_args",
    "isolated tabs cannot use this profile's proxy rules: Chrome keeps the proxy extension out of them, so they would reach sites from this machine's own IP",
    hint,
  );
}

// A login moving to a new IP is the change most likely to get an account challenged, so the command says so.
async function cookieWarning(
  ctx: CommandContext,
  before: ProxyConfig,
): Promise<{ line: string; domains: string[] } | undefined> {
  const cookies = await ctx.engine.cookies(undefined).catch(() => []);
  const moved = [...new Set(cookies.map((cookie) => cookie.domain.replace(/^\./, "")))]
    .toSorted()
    .map((domain) => ({
      domain,
      before: routeLabel(routeOf(before, ruleForHost(before.rules, domain))),
      after: routeLabel(ctx.proxy.routeFor(domain).route),
    }))
    .filter((entry) => entry.before !== entry.after);
  if (moved.length === 0) return undefined;
  const shown = moved
    .slice(0, 5)
    .map((entry) => `${entry.domain} ${entry.after}`)
    .join(", ");
  return {
    line: `warning: logged-in sites change route: ${shown}${moved.length > 5 ? `, and ${moved.length - 5} more` : ""}; a site may challenge a login that moves to a new address`,
    domains: moved.map((entry) => entry.domain),
  };
}

// Closes every tab of the session and drops what the daemon kept for it. Returns how many tabs closed.
async function closeSession(ctx: CommandContext, session: string): Promise<number> {
  const tabs = ctx.registry.openTabsOf(session);
  const browserContextId = ctx.registry.browserContextOf(session);
  await Promise.all(tabs.map((tab) => ctx.engine.closePage(tab.page).catch(() => {})));
  if (browserContextId !== undefined) await ctx.engine.disposeIsolatedContext(browserContextId).catch(() => {});
  ctx.registry.forget(session);
  ctx.handoffs.forget(session);
  ctx.network.forget(session);
  ctx.diagnostics.forget(session);
  await ctx.routes.forget(session);
  if (ctx.trace.owner === session) {
    ctx.trace.owner = undefined;
    await ctx.engine
      .stopTrace(join(ctx.sessionsDir, sessionFolderName(session), "abandoned-trace.zip"))
      .catch(() => {});
  }
  return tabs.length;
}

// A session picks shared or isolated with its first tab and keeps it: moving tabs between cookie jars
// would leak one site's login into the other.
async function browserContextForOpen(
  ctx: CommandContext,
  session: string,
  isIsolatedRequest: boolean,
): Promise<string | undefined> {
  const existing = ctx.registry.browserContextOf(session);
  if (!isIsolatedRequest || existing !== undefined) return existing;
  requireNoProxyRules(
    ctx,
    "for a separate cookie jar use a separate profile, `patchrome --profile <name> open <url>`, and ask the user before giving it proxy rules",
  );
  if (ctx.registry.openTabsOf(session).length > 0) {
    throw new CommandError(
      "bad_args",
      `session ${session} already browses the shared profile`,
      "run `patchrome session close`, then `open --isolated`",
    );
  }
  const browserContextId = await ctx.engine.createIsolatedContext();
  ctx.registry.isolate(session, browserContextId);
  return browserContextId;
}

// Chrome closes with the daemon, so a restart reopens each saved tab at its last URL under the same id.
// An isolated session gets a fresh in-memory context: its cookies did not survive. A tab whose page fails
// to load is left out, and a command on it gives tab_gone.
// A restore that fails part way closes what it opened, so the saved session stays whole for the next attempt
// instead of being replaced by its first few tabs.
export async function restoreSession(
  ctx: CommandContext,
  saved: SavedSession,
  timeoutMs: number,
): Promise<{ restored: string[]; dropped: string[] }> {
  try {
    return await reopenSavedTabs(ctx, saved, timeoutMs);
  } catch (err) {
    await closeSession(ctx, saved.name);
    throw err;
  }
}

async function reopenSavedTabs(
  ctx: CommandContext,
  saved: SavedSession,
  timeoutMs: number,
): Promise<{ restored: string[]; dropped: string[] }> {
  const restored: string[] = [];
  const dropped: string[] = [];
  ctx.registry.setLabel(saved.name, saved.label);
  if (saved.isIsolated) {
    requireNoProxyRules(ctx, "run `patchrome session close` to drop the saved isolated session");
    ctx.registry.isolate(saved.name, await ctx.engine.createIsolatedContext());
  }
  const browserContextId = ctx.registry.browserContextOf(saved.name);
  for (const { id, url } of saved.tabs) {
    const page = await ctx.engine.openBackgroundPage(browserContextId);
    const tab = ctx.registry.adoptPage(saved.name, page, false, id);
    await ctx.consoleCaptureReady(tab);
    if (url.startsWith("about:blank")) {
      restored.push(id);
      continue;
    }
    try {
      await navigate(tab, url, "domcontentloaded", timeoutMs);
      restored.push(id);
    } catch {
      await ctx.engine.closePage(page).catch(() => {});
      dropped.push(id);
    }
  }
  if (saved.currentTabId !== undefined && restored.includes(saved.currentTabId))
    ctx.registry.switchTo(saved.name, saved.currentTabId);
  return { restored, dropped };
}

// A personal profile is the person's own Chrome: its cookie jar holds every login they have, and its network
// settings are theirs. Commands that copy logins in or out, or reroute traffic, are refused before they start.
const commandsRefusedInPersonal: ReadonlySet<CommandName> = new Set<CommandName>([
  "login",
  "state-save",
  "state-load",
  "state-export",
  "state-import",
  "proxy-add",
  "proxy-remove",
  "proxy-rule-add",
  "proxy-rule-remove",
  "proxy-test",
]);

function requireAvailableInMode(ctx: CommandContext, command: CommandName, args: CommandArgs): void {
  switch (ctx.mode) {
    case "stealth":
    case "debug":
      return;
    case "personal":
      if (commandsRefusedInPersonal.has(command)) {
        throw new CommandError(
          "unsupported_in_personal",
          `${command.replace("-", " ")} is not available in personal profile ${ctx.profile}: it would read or change your own Chrome's logins or network settings`,
          "run it with --profile stealth",
        );
      }
      if (command === "download") {
        throw new CommandError(
          "unsupported_in_personal",
          `download is not available in personal profile ${ctx.profile}: the extension cannot tell your Chrome where to save a file`,
          "`patchrome click` lets Chrome save it to the user's own Downloads folder, or run download with --profile stealth",
        );
      }
      if (command === "open" && args.isolated === true) {
        throw new CommandError(
          "unsupported_in_personal",
          `open --isolated is not available in personal profile ${ctx.profile}: the extension cannot create a second cookie jar in your Chrome`,
          "run it with --profile stealth",
        );
      }
      return;
  }
}

function requirePersonalProfile(ctx: CommandContext, command: string): void {
  switch (ctx.mode) {
    case "personal":
      return;
    case "stealth":
    case "debug":
      throw new CommandError(
        "bad_args",
        `${command} reaches your own Chrome's tabs; profile ${ctx.profile} is ${ctx.mode}`,
        "run it with --profile personal, after `patchrome extension install`",
      );
  }
}

// A personal profile's jar holds every login the person has, so a session sees only its current page's cookies.
function cookieUrlsFor(ctx: CommandContext, session: string): string[] | undefined {
  switch (ctx.mode) {
    case "stealth":
    case "debug":
      return undefined;
    case "personal":
      return [ctx.registry.currentTab(session).page.url()];
  }
}

function requireDebugProfile(ctx: CommandContext, command: string): void {
  switch (ctx.mode) {
    case "debug":
      return;
    case "personal":
      throw new CommandError(
        "unsupported_in_personal",
        `${command} needs a debug profile; profile ${ctx.profile} is personal`,
        `run it with --profile debug; a personal profile keeps Runtime and Tracing off in your own Chrome`,
      );
    case "stealth":
      throw new CommandError(
        "unsupported_in_stealth",
        `${command} needs a debug profile; profile ${ctx.profile} is stealth`,
        `run it with --profile debug; stealth profiles keep Runtime, Tracing and the debugging port off so sites cannot detect them`,
      );
  }
}

function parseCdpParams(raw: string | undefined): Record<string, unknown> {
  if (raw === undefined) return {};
  return parseJsonInput(
    z.record(z.string(), z.unknown()),
    raw,
    "CDP params",
    `pass an object, for example '{"expression": "1 + 1"}'`,
  );
}

async function schemaText(schemaArg: string): Promise<string> {
  if (schemaArg.trimStart().startsWith("{")) return schemaArg;
  try {
    return await readFile(schemaArg, "utf8");
  } catch (err) {
    throw new CommandError(
      "bad_args",
      `cannot read schema file ${schemaArg}: ${err instanceof Error ? err.message : String(err)}`,
      "pass a JSON file path or inline JSON starting with {",
    );
  }
}

function networkSummary(entry: NetworkEntry) {
  return {
    id: entry.id,
    tab: entry.tabId,
    method: entry.method,
    url: entry.url,
    type: entry.resourceType,
    state: entry.state,
    status: entry.status,
    durationMs: entry.durationMs,
  };
}

function networkLine(entry: NetworkEntry): string {
  const status = entry.state === "failed" ? `failed(${entry.failure})` : String(entry.status ?? "pending");
  const duration = entry.durationMs === undefined ? "" : ` ${entry.durationMs}ms`;
  return `${entry.id} ${entry.tabId} ${status} ${entry.resourceType} ${entry.method} ${entry.url}${duration}`;
}

function ruleSummary(rule: RouteRule) {
  return rule.kind === "mock"
    ? { kind: rule.kind, glob: rule.glob, file: rule.file }
    : { kind: rule.kind, glob: rule.glob, file: undefined };
}

function cookieMatchesDomain(cookie: Cookie, domain: string): boolean {
  const cookieDomain = cookie.domain.replace(/^\./, "");
  return cookieDomain === domain || cookieDomain.endsWith(`.${domain}`);
}

function originOfUrl(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch {
    return undefined;
  }
}

const keyPathSchema = { keyPath: z.string().optional(), keyPathArray: z.array(z.string()).optional() };

const indexedDbSchema: z.ZodType<StorageStateIndexedDb> = z.object({
  name: z.string(),
  version: z.number(),
  stores: z.array(
    z.object({
      name: z.string(),
      autoIncrement: z.boolean(),
      ...keyPathSchema,
      indexes: z.array(z.object({ name: z.string(), ...keyPathSchema, unique: z.boolean(), multiEntry: z.boolean() })),
      records: z.array(
        z.object({
          key: z.unknown().optional(),
          keyEncoded: z.unknown().optional(),
          value: z.unknown().optional(),
          valueEncoded: z.unknown().optional(),
        }),
      ),
    }),
  ),
});

const storageStateSchema = z.object({
  cookies: z.array(z.looseObject({ name: z.string(), value: z.string(), domain: z.string(), path: z.string() })),
  origins: z.array(
    z.object({
      origin: z.string().refine((origin) => originOfUrl(origin) === origin, "must be an http(s) origin"),
      localStorage: z.array(z.object({ name: z.string(), value: z.string() })),
      indexedDB: z.array(indexedDbSchema).optional(),
    }),
  ),
});

interface StorageState {
  cookies: Cookie[];
  origins: OriginStorage[];
}

function profileCopyTarget(ctx: CommandContext, session: string): string {
  return ctx.registry.browserContextOf(session) === undefined
    ? `patchrome profile ${ctx.profile} (shared by every session)`
    : `isolated session ${session} of patchrome profile ${ctx.profile}`;
}

// Accepts the files `state save` and `state export` write, which are also Playwright's storageState format.
export function parseStorageState(raw: string): StorageState {
  const state = parseJsonInput(
    storageStateSchema,
    raw,
    "state file",
    "use a file written by `patchrome state save`, `patchrome state export` or Playwright's storageState()",
  );
  return {
    cookies: state.cookies as unknown as Cookie[],
    origins: state.origins.map(({ origin, localStorage, indexedDB = [] }) => ({
      origin,
      localStorage,
      indexedDB: fromStorageStateIndexedDb(indexedDB),
    })),
  };
}

async function writeOriginStorage(
  ctx: CommandContext,
  storage: OriginStorage,
  timeoutMs: number,
  browserContextId: string | undefined,
): Promise<void> {
  if (storage.localStorage.length === 0 && storage.indexedDB.length === 0) return;
  const blockingDatabase = await onOriginWithoutSite(ctx, storage.origin, timeoutMs, browserContextId, (page) =>
    page.evaluate(
      writeOriginStorageInPage,
      { localStorage: storage.localStorage, indexedDB: storage.indexedDB },
      undefined,
      true,
    ),
  );
  if (blockingDatabase === undefined) return;
  const tabsOnOrigin = ctx.registry
    .allTabs()
    .filter((tab) => ctx.registry.browserContextOf(tab.session) === browserContextId)
    .filter((tab) => originOfUrl(tab.url) === storage.origin)
    .map((tab) => `${tab.id} (session ${tab.session})`);
  throw new CommandError(
    "bad_args",
    `IndexedDB database ${blockingDatabase} of ${storage.origin} is open in another tab, so it cannot be replaced`,
    tabsOnOrigin.length === 0
      ? `close every tab on ${storage.origin}, then retry`
      : `close ${tabsOnOrigin.join(", ")} or move it off ${storage.origin}, then retry`,
  );
}

async function readOriginStorage(
  ctx: CommandContext,
  origin: string,
  timeoutMs: number,
  browserContextId: string | undefined,
): Promise<OriginStorage> {
  const storage = await onOriginWithoutSite(ctx, origin, timeoutMs, browserContextId, (page) =>
    page.evaluate(readOriginStorageInPage, undefined, undefined, true),
  );
  return { origin, ...storage };
}

// Reaches an origin's storage without contacting the site: a background tab loads the origin from a route that
// answers with an empty page, runs, and closes. The tab is never adopted by a session. `run` gets the same
// timeout as the navigation: an evaluate has none of its own, and a stuck one would hold the session queue.
async function onOriginWithoutSite<T>(
  ctx: CommandContext,
  origin: string,
  timeoutMs: number,
  browserContextId: string | undefined,
  run: (page: Page) => Promise<T>,
): Promise<T> {
  const page = await ctx.engine.openBackgroundPage(browserContextId);
  try {
    await page.route("**/*", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><title>patchrome state</title>" }),
    );
    await page.goto(`${origin}/`, { waitUntil: "commit", timeout: timeoutMs });
    let timer: NodeJS.Timeout | undefined;
    const expired = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new CommandError(
              "timeout",
              `reading or writing the storage of ${origin} did not finish within ${timeoutMs} ms`,
              "close the tabs on that origin and retry, or raise --timeout-ms",
            ),
          ),
        timeoutMs,
      );
    });
    try {
      return await Promise.race([run(page), expired]);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    await ctx.engine.closePage(page).catch(() => {});
  }
}

const defaultScrollPx = 400;

interface PointerAim {
  point: ViewportPoint;
  // A small target takes a slower approach. Undefined for a bare point, whose size nobody knows.
  widthPx: number | undefined;
  // The aim point counted from inside the element's border, which is where Patchright counts a click's
  // position from. It stays right if the page shifts before the press.
  offsetInPaddingBox?: ViewportPoint;
}

function parseScrollDistancePx(raw: CommandArgs[string]): number {
  if (raw === undefined) return defaultScrollPx;
  const distancePx = /^\d+$/.test(String(raw)) ? Number(raw) : 0;
  if (distancePx < 1)
    throw new CommandError(
      "bad_args",
      `scroll takes a distance in whole pixels from 1, got ${String(raw)}`,
      /^@?(?:f\d+)?e\d+$/.test(String(raw)) ? `a ref goes in --ref: scroll down --ref ${String(raw)}` : undefined,
    );
  if (distancePx > longestScrollPx)
    throw new CommandError(
      "bad_args",
      `scroll turns at most ${longestScrollPx} px in one command, got ${distancePx}`,
      "press End, Home or PageDown for a long way, or scroll in steps",
    );
  return distancePx;
}

// Draws the pointer for the person watching. It must never hold a command up, so it gets a short time and a
// tab it cannot draw on is left for the next command to try.
async function startPointerMark(ctx: CommandContext, tab: Tab, args: CommandArgs = {}): Promise<void> {
  await showPointer(
    tab.page,
    { look: ctx.pointerLook, report: (message) => ctx.log(`${tab.session} ${tab.id} ${message}`) },
    () => ctx.engine.openCdpSession(tab.page),
  );
  showPointerNote(tab.page, parsePointerNote(args.note));
}

// Where the pointer goes for a target. Pointer events reach only what the viewport shows, so a point or an
// element outside it is refused here instead of sending a gesture that lands on nothing.
async function aimAt(
  tab: Tab,
  target: Target,
  timeoutMs: number,
  { scrollsIntoView }: { scrollsIntoView: boolean },
): Promise<PointerAim> {
  const viewport = await viewportSize(tab);
  noteViewport(tab.page, viewport);
  if (target.kind === "point") {
    if (target.x >= viewport.width || target.y >= viewport.height)
      throw new CommandError(
        "bad_args",
        `${describePoint(target)} is outside the ${viewport.width}x${viewport.height} viewport`,
        "scroll the spot into view, take a new screenshot and read the point off it",
      );
    return { point: target, widthPx: undefined };
  }
  const locator = targetLocator(tab, target);
  const { box, borderPx } = await guardTab(tab, async () => {
    if (scrollsIntoView)
      await locator
        .scrollIntoViewIfNeeded({ timeout: timeoutMs })
        .catch((err: unknown) => explainActionTimeout(err, locator, target));
    return {
      box: await locator.boundingBox({ timeout: timeoutMs }),
      borderPx: await locator.evaluate(
        (element) => ({ x: element.clientLeft, y: element.clientTop }),
        undefined,
        { timeout: timeoutMs },
        true,
      ),
    };
  });
  const shown =
    box === null
      ? undefined
      : {
          x: Math.max(0, box.x),
          y: Math.max(0, box.y),
          right: Math.min(viewport.width, box.x + box.width),
          bottom: Math.min(viewport.height, box.y + box.height),
        };
  if (box === null || shown === undefined || shown.right - shown.x < 1 || shown.bottom - shown.y < 1)
    throw new CommandError(
      "bad_args",
      `${describeTarget(target)} has no part inside the viewport`,
      scrollsIntoView
        ? "run `patchrome snapshot` to see what the page shows now, then act on a ref from it"
        : "both ends of a drag must show at once: scroll so they do, or drag in two steps",
    );
  // An element taller or wider than the viewport is aimed at through the part that shows.
  const shownBox = { x: shown.x, y: shown.y, width: shown.right - shown.x, height: shown.bottom - shown.y };
  const point = aimPointInBox(shownBox);
  return {
    point,
    widthPx: boxWidthPx(shownBox),
    offsetInPaddingBox: { x: point.x - box.x - borderPx.x, y: point.y - box.y - borderPx.y },
  };
}

async function clickElement(
  ctx: CommandContext,
  tab: Tab,
  target: ElementTarget,
  { button, heldKeys, clickCount }: Parameters<typeof clickPoint>[2],
  timeoutMs: number,
): Promise<void> {
  const locator = targetLocator(tab, target);
  // A pointer that jumps onto an element and presses at once is what a script does. The pointer
  // travels there first; Patchright then checks the element takes the click and presses where it stopped.
  const approach = travelsBeforeClick(ctx.mode)
    ? await aimAt(tab, target, timeoutMs, { scrollsIntoView: true })
    : undefined;
  await actOnTab(tab, async () => {
    if (approach !== undefined) await hoverPoint(tab.page, approach.point, approach.widthPx);
    await locator
      .click({
        timeout: timeoutMs,
        button,
        clickCount,
        modifiers: heldKeys.map(keyName),
        delay: pressHoldMs(),
        ...(approach?.offsetInPaddingBox === undefined ? {} : { position: approach.offsetInPaddingBox }),
      })
      .catch((err: unknown) => explainActionTimeout(err, locator, target));
    await notePointerAfterClick(tab, locator, approach);
    showClick(tab.page, button, clickCount);
  });
}

const plainClick: Parameters<typeof clickPoint>[2] = { button: "left", heldKeys: [], clickCount: 1 };

async function readUploadTarget(tab: Tab, target: ElementTarget, timeoutMs: number) {
  const locator = targetLocator(tab, target);
  return guardTab(tab, () =>
    locator
      .evaluate(readUploadTargetInPage, undefined, { timeout: timeoutMs }, true)
      .catch((err: unknown) => explainActionTimeout(err, locator, target)),
  );
}

// Asks for every file from outside the working folder in one prompt. The page can move on while the person
// thinks, and an answer about one site must not send the file to another, so the element is read again after it.
async function approveUpload(
  ctx: CommandContext,
  tab: Tab,
  target: ElementTarget,
  { files, destination }: { files: UploadFile[]; destination: string },
  timeoutMs: number,
): Promise<void> {
  const askedAtMs = Date.now();
  await ctx.copyGuard.requireApproval({
    kind: "upload",
    session: tab.session,
    files: files.map(({ realPath, bytes }) => ({ path: realPath, bytes })),
    destination,
  });
  if (Date.now() - askedAtMs > uploadApprovalLimitMs)
    throw new CommandError("timeout", "the approval came too late, nothing was uploaded", "run the upload again");
  const { origin } = await readUploadTarget(tab, target, timeoutMs);
  if (origin !== destination)
    throw new CommandError(
      "bad_args",
      `the page moved from ${destination} to ${origin} during the approval, nothing was uploaded`,
      "run `patchrome snapshot`, then upload again",
    );
}

// Chrome opens no window for a chooser while something listens for it. The listener goes with the command, so a
// person who clicks the same button later gets the window.
async function answerFileChooser(
  ctx: CommandContext,
  tab: Tab,
  target: ElementTarget,
  files: UploadFile[],
  timeoutMs: number,
): Promise<void> {
  let noteChooser: (chooser: FileChooser) => void = () => {};
  const opened = new Promise<FileChooser>((resolve) => {
    noteChooser = resolve;
  });
  tab.page.on("filechooser", noteChooser);
  try {
    await clickElement(ctx, tab, target, plainClick, timeoutMs);
    const chooser = await guardTab(tab, () =>
      settleWithin(
        opened,
        timeoutMs,
        () =>
          new CommandError(
            "timeout",
            `clicked ${describeTarget(target)}, but it opened no file chooser within ${timeoutMs} ms`,
            "upload to the page's file input instead, also when it is hidden: `patchrome upload --selector 'input[type=file]' <file>`",
          ),
      ),
    );
    if (!chooser.isMultiple()) requireOneFile(files, target);
    await requireUnchanged(files);
    await actOnTab(tab, () => chooser.setFiles(files.map((file) => file.sentPath)));
  } finally {
    tab.page.off("filechooser", noteChooser);
  }
}

// Chrome reports a download on the tab that asked for it, or on the new tab a link opened to fetch it.
async function clickForDownload(
  ctx: CommandContext,
  tab: Tab,
  target: ElementTarget,
  { timeoutMs, deadlineAtMs }: { timeoutMs: number; deadlineAtMs: number },
): Promise<Download> {
  const tabIdsBefore = new Set(ctx.registry.openTabsOf(tab.session).map(({ id }) => id));
  let noteDownload: (download: Download) => void = () => {};
  const started = new Promise<Download>((resolve) => {
    noteDownload = resolve;
  });
  const followPopup = (popup: Page) => popup.on("download", noteDownload);
  tab.page.on("download", noteDownload);
  tab.page.on("popup", followPopup);
  try {
    await clickElement(ctx, tab, target, plainClick, timeoutMs);
    return await guardTab(tab, () =>
      settleWithin(started, Math.max(deadlineAtMs - Date.now(), 1), () => {
        const opened = ctx.registry.openTabsOf(tab.session).find(({ id }) => !tabIdsBefore.has(id));
        return new CommandError(
          "timeout",
          `clicked ${describeTarget(target)}, but no download started within ${timeoutMs} ms`,
          opened === undefined
            ? "run `patchrome snapshot` to see what the click did"
            : `the click opened a new tab: ${opened.id} ${opened.page.url()}; run \`patchrome switch ${opened.id}\` to see it`,
        );
      }),
    );
  } finally {
    tab.page.off("download", noteDownload);
    tab.page.off("popup", followPopup);
  }
}

async function saveDownload(
  download: Download,
  path: string,
  { timeoutMs, remainingMs }: { timeoutMs: number; remainingMs: number },
): Promise<void> {
  const name = safeFileName(download.suggestedFilename());
  try {
    await settleWithin(
      download.saveAs(path),
      remainingMs,
      () =>
        new CommandError(
          "timeout",
          `the download of ${name} started but did not finish within ${timeoutMs} ms, so it was cancelled`,
          "raise --timeout-ms for a big file",
        ),
    );
  } catch (err) {
    if (err instanceof CommandError) {
      await download.cancel().catch(() => {});
      throw err;
    }
    const failure = await download.failure().catch(() => null);
    if (failure !== null)
      throw new CommandError(
        "navigation_failed",
        `the download of ${name} stopped before it finished: ${failure}`,
        "the connection broke or Chrome cancelled it; run the command once more",
      );
    throw new CommandError("bad_args", `cannot save to ${path}: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    // The saved copy is the one to keep. A long-lived daemon would otherwise hold every download twice.
    await download.delete().catch(() => {});
  }
}

function requireOneFile(files: UploadFile[], target: ElementTarget): void {
  if (files.length === 1) return;
  throw new CommandError("bad_args", `${describeTarget(target)} takes one file, got ${files.length}`);
}

// Chrome lets an extension name files on disk only once the person allows it file access.
function explainUploadRefusal(ctx: CommandContext, err: unknown): never {
  if (ctx.mode === "personal" && err instanceof Error && err.message.includes("Not allowed"))
    throw new CommandError(
      "unsupported_in_personal",
      "Chrome did not let the patchrome extension read files on this machine",
      "the user can turn on Allow access to file URLs on the patchrome card in chrome://extensions, or run it with --profile stealth",
    );
  throw err;
}

// Patchright scrolls and measures for itself before it presses, so its press can land a little off the
// approach point. The pointer's next path starts from where the press really was.
async function notePointerAfterClick(tab: Tab, locator: Locator, approach: PointerAim | undefined): Promise<void> {
  if (tab.openDialog !== undefined || tab.isClosed) return;
  const box = await settleWithin(
    locator.boundingBox({ timeout: afterClickReadMs }),
    afterClickReadMs,
    () => new Error("no answer in time"),
  ).catch(() => null);
  // The click often removes the element or leaves the page; the approach point stands then.
  if (box === null) return;
  const offset = approach?.offsetInPaddingBox;
  notePointerAt(
    tab.page,
    offset === undefined
      ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
      : { x: box.x + offset.x, y: box.y + offset.y },
  );
}

const afterClickReadMs = 500;

async function viewportSize(tab: Tab): Promise<{ width: number; height: number }> {
  return guardTab(tab, () =>
    tab.page.evaluate(() => ({ width: innerWidth, height: innerHeight }), undefined, undefined, true),
  );
}

function centreOf(viewport: { width: number; height: number }): ViewportPoint {
  return { x: viewport.width / 2, y: viewport.height / 2 };
}

// On the person's own app in a debug profile nobody scores the pointer, and a test run wants the speed.
function travelsBeforeClick(mode: ProfileMode): boolean {
  switch (mode) {
    case "stealth":
    case "personal":
      return true;
    case "debug":
      return false;
  }
}

// For commands that act on an element and have no use for a bare point.
type ElementTarget = Exclude<Target, { kind: "point" }>;

function parseElementTarget(args: CommandArgs, command: string): ElementTarget {
  const target = parseTarget(args, { allowsPoint: false });
  if (target.kind === "point") throw new CommandError("bad_args", `${command} needs a ref or a locator`);
  return target;
}

// A ref, or a locator from --role, --text, --label or --selector, for commands that act on one element.
function targetLocator(tab: Tab, target: ElementTarget): Locator {
  return target.kind === "ref" ? refLocator(tab, target.ref) : elementLocator(tab.page, target);
}

// A ref names an element on one page only; history replays it as the locator its snapshot line gives.
function refReplay(tab: Tab, target: Target): ReplayHint | undefined {
  if (target.kind !== "ref") return undefined;
  const ref = parseRef(target.ref);
  return {
    refLocator: locatorForRef(tab.generations.latestSnapshot, ref) ?? {
      flags: ["--ref", ref],
      notes: [`@${ref} was not found in the snapshot; replace it with a locator`],
    },
  };
}

function optionalRefReplay(tab: Tab, args: CommandArgs): ReplayHint | undefined {
  const ref = optionalString(args, "ref");
  return ref === undefined ? undefined : refReplay(tab, { kind: "ref", ref });
}

// text, screenshot and extract read the whole page unless given an element.
function optionalElement(tab: Tab, args: CommandArgs): Locator | undefined {
  const isGiven = ["ref", "selector", "role", "text", "label"].some((name) => typeof args[name] === "string");
  if (!isGiven) return undefined;
  const target = parseTarget(args, { allowsPoint: false });
  return target.kind === "point" ? undefined : targetLocator(tab, target);
}

// `network get --url <glob>` takes the newest matching request that finished, so a script need not know ids.
function networkEntryArg(ctx: CommandContext, session: string, args: CommandArgs): NetworkEntry {
  const id = optionalString(args, "id");
  const urlGlob = optionalString(args, "url");
  if ((id === undefined) === (urlGlob === undefined))
    throw new CommandError(
      "bad_args",
      "network get takes a request id or --url <glob>",
      "network get n17, or network get --url '*/api/items*'",
    );
  if (id !== undefined) return ctx.network.entry(session, id);
  const matches = ctx.network.list(session, { urlGlob, types: undefined, status: undefined });
  const newest = matches.findLast((entry) => entry.state === "finished") ?? matches.at(-1);
  if (newest === undefined)
    throw new CommandError(
      "bad_args",
      `no request in this session matches ${urlGlob}`,
      "globs match the whole URL; run `patchrome network list` to see what loaded",
    );
  return newest;
}

function refLocator(tab: Tab, refInput: string): Locator {
  const ref = parseRef(refInput);
  tab.generations.assertRefCurrent(ref);
  return tab.page.locator(`aria-ref=${ref}`);
}

async function navigate(
  tab: Tab,
  url: string,
  waitUntil: WaitState,
  timeoutMs: number,
  proxy?: ProxyRouting,
): Promise<void> {
  const startedAtMs = Date.now();
  try {
    // A page that opens a dialog while it loads never reaches its load event; the caller reports the dialog.
    await untilDialogOpens(tab, tab.page.goto(url, { waitUntil, timeout: timeoutMs }));
  } catch (err) {
    const translated = translateError(err, "navigation_failed");
    throw (await proxy?.explainNavigationFailure(url, translated.message, startedAtMs)) ?? translated;
  }
}

// "Timeout 10000ms exceeded" does not say whether the target is missing, hidden or covered, and each calls for
// a different next step.
async function explainActionTimeout(err: unknown, locator: Locator, target: Target): Promise<never> {
  if (!(err instanceof Error) || err.name !== "TimeoutError") throw err;
  const state = await (async () => {
    if ((await locator.count()) === 0) return "matches no element on the page";
    if (!(await locator.isVisible())) return "matches an element that is not visible";
    if (!(await locator.isEnabled())) return "matches a disabled element";
    const cover = await locator
      .evaluate(describeCoverInPage, undefined, { timeout: 2_000 }, true)
      .catch(() => undefined);
    return cover === undefined
      ? "matches a visible element, but another element covers it or it keeps moving"
      : `is covered by ${cover}`;
  })().catch(() => undefined);
  if (state === undefined) throw err;
  throw new CommandError(
    "timeout",
    `${describeTarget(target)} ${state}`,
    state.startsWith("is covered by")
      ? "close what covers it first, such as a cookie banner or a modal: run `patchrome snapshot` and click its button"
      : "run `patchrome snapshot` to see what the page shows now, then act on a ref from it",
  );
}

// Runs inside the page, so it can only use what it is passed. Names the element that takes a click aimed at
// the target's centre, or nothing when the target itself would take it.
function describeCoverInPage(target: Element): string | undefined {
  const hostOf = (node: Node) => (node instanceof ShadowRoot ? node.host : null);
  const box = target.getBoundingClientRect();
  const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  if (top === null || target.contains(top)) return undefined;
  // elementFromPoint stops at a shadow host, and a click on the target's own container still reaches it.
  for (let above: Node | null = target; above !== null; above = above.parentNode ?? hostOf(above))
    if (above === top) return undefined;
  // The element under the point is often a bare wrapper; its nearest labelled or identified ancestor says more.
  const isTelling = (element: Element) =>
    element.id !== "" ||
    element.hasAttribute("role") ||
    element.hasAttribute("aria-label") ||
    element.localName === "dialog";
  let cover = top;
  for (let outer: Element | null = top; outer !== null && outer !== document.body; outer = outer.parentElement)
    if (isTelling(outer)) {
      cover = outer;
      break;
    }
  const attributes = [
    cover.id === "" ? "" : ` id="${cover.id}"`,
    ...["role", "aria-label"].map((name) => {
      const value = cover.getAttribute(name);
      return value === null ? "" : ` ${name}="${value}"`;
    }),
  ].join("");
  // innerText keeps the gaps between a banner's sentence and its buttons; textContent runs them together.
  const text = (cover instanceof HTMLElement ? cover.innerText : (cover.textContent ?? "")).replace(/\s+/g, " ").trim();
  const shownText = text === "" ? "" : ` "${text.length > 60 ? `${text.slice(0, 60)}...` : text}"`;
  return `<${cover.localName}${attributes}>${shownText}`;
}

// Settles with the promise, or as soon as a dialog shows on the tab: a page with a dialog open answers
// nothing, so the promise would otherwise hang until its timeout.
async function untilDialogOpens<T>(
  tab: Tab,
  pending: Promise<T>,
): Promise<{ isDialogOpen: false; settled: T } | { isDialogOpen: true; dialog: Dialog }> {
  // The pending call settles after the dialog is answered, with nobody left to hear a rejection.
  pending.catch(() => {});
  if (tab.openDialog !== undefined) return { isDialogOpen: true, dialog: tab.openDialog };
  let stopListening = () => {};
  const opened = new Promise<{ isDialogOpen: true; dialog: Dialog }>((resolve) => {
    stopListening = tab.onDialogOpened((dialog) => resolve({ isDialogOpen: true, dialog }));
  });
  try {
    return await Promise.race([pending.then((settled) => ({ isDialogOpen: false as const, settled })), opened]);
  } finally {
    stopListening();
  }
}

// An action that opens a dialog has done its work, so it succeeds and describeTab reports the dialog. The
// exit code stays 0, which keeps the step in the session history and a replayed script running.
async function actOnTab(tab: Tab, action: () => Promise<unknown>): Promise<void> {
  try {
    await gesturesSettled(tab.page);
    await untilDialogOpens(tab, action());
  } catch (err) {
    throw tabError(tab, err);
  }
}

// A read has no value to give once a dialog pauses the page, so it fails with dialog_open.
async function guardTab<T>(tab: Tab, action: () => Promise<T>): Promise<T> {
  const outcome = await untilDialogOpens(tab, action()).catch((err: unknown) => {
    throw tabError(tab, err);
  });
  if (outcome.isDialogOpen) throw dialogOpenError(tab, outcome.dialog);
  return outcome.settled;
}

// Playwright errors become the closed error set; anything unrecognised surfaces as the fallback code.
function tabError(tab: Tab, err: unknown): CommandError {
  if (tab.isClosed)
    return new CommandError("tab_gone", `tab ${tab.id} closed during the command`, "run `patchrome open <url>`");
  return translateError(err, "bad_args");
}

function translateError(err: unknown, fallback: "navigation_failed" | "bad_args"): CommandError {
  if (err instanceof CommandError) return err;
  const message = err instanceof Error ? (err.message.split("\n")[0] ?? err.message) : String(err);
  if (err instanceof Error && err.name === "TimeoutError")
    return new CommandError("timeout", message, "raise --timeout-ms or wait for a condition first");
  if (/Target page, context or browser has been closed|Target closed/.test(message))
    return new CommandError("tab_gone", message, "run `patchrome open <url>`");
  return new CommandError(fallback, message);
}

async function describeTab(tab: Tab, action: string): Promise<CommandData> {
  const url = tab.page.url();
  const titleRead = await untilDialogOpens(
    tab,
    tab.page.title().catch(() => ""),
  );
  const dialog = tab.openDialog;
  if (!titleRead.isDialogOpen || dialog === undefined) {
    const title = titleRead.isDialogOpen ? "" : titleRead.settled;
    return { lines: [action, `url: ${url}`, `title: ${title}`], fields: { tab: tab.id, url, title } };
  }
  return {
    lines: [
      action,
      `url: ${url}`,
      `dialog: ${describeDialog(dialog)}`,
      "note: the page is paused until you answer: `patchrome dialog accept` or `patchrome dialog dismiss`",
    ],
    fields: {
      tab: tab.id,
      url,
      dialog: { type: dialog.type(), message: dialog.message(), defaultValue: dialog.defaultValue() },
    },
  };
}

interface Payload {
  // Name of the --json field that carries the value when it is inline.
  field: string;
  value: unknown;
  // What plain output prints and what the file holds.
  content: string;
  prefix: string;
  extension: string;
}

// Where a value goes: `--out <file>` always writes that file, `--inline` always prints it, and without either
// a value over 2 KB goes to a session file. A script passes one of the two, so the output shape never
// depends on the page.
async function deliver(
  ctx: CommandContext,
  session: string,
  args: CommandArgs,
  payload: Payload,
): Promise<CommandData> {
  const bytes = Buffer.byteLength(payload.content);
  if (optionalString(args, "out") === undefined && (args.inline === true || bytes <= inlineLimitBytes)) {
    return { lines: [payload.content], fields: { [payload.field]: payload.value } };
  }
  const path = await outputPath(ctx, session, args, payload.prefix, payload.extension);
  await writeFile(path, payload.content);
  return { lines: [`${payload.field}: ${path}`, `bytes: ${bytes}`], fields: { path, bytes } };
}

async function outputPath(
  ctx: CommandContext,
  session: string,
  args: CommandArgs,
  prefix: string,
  extension: string,
): Promise<string> {
  const out = optionalString(args, "out");
  if (out === undefined) return sessionFilePath(ctx, session, prefix, extension);
  await mkdir(dirname(out), { recursive: true });
  return out;
}

async function sessionFolder(ctx: CommandContext, session: string): Promise<string> {
  const dir = join(ctx.sessionsDir, sessionFolderName(session));
  await mkdir(dir, { recursive: true });
  return dir;
}

async function sessionFilePath(
  ctx: CommandContext,
  session: string,
  prefix: string,
  extension: string,
): Promise<string> {
  const dir = await sessionFolder(ctx, session);
  const highest = Math.max(
    0,
    ...(await readdir(dir)).map((name) => Number(name.match(new RegExp(`^${prefix}-(\\d+)\\.`))?.[1] ?? 0)),
  );
  return join(dir, `${prefix}-${highest + 1}.${extension}`);
}

function requiredString(args: CommandArgs, name: string): string {
  const value = args[name];
  if (typeof value !== "string" || value === "") throw new CommandError("bad_args", `missing ${name}`);
  return value;
}

function requiredList(args: CommandArgs, name: string): string[] {
  const listed = args[name];
  if (!Array.isArray(listed) || listed.length === 0) throw new CommandError("bad_args", `missing ${name}`);
  return listed;
}

function optionalString(args: CommandArgs, name: string): string | undefined {
  const value = args[name];
  return typeof value === "string" ? value : undefined;
}

const dialogAnswers = ["accept", "dismiss"] as const;
type DialogAnswer = (typeof dialogAnswers)[number];

function dialogAnswerArg(args: CommandArgs): DialogAnswer {
  const answer = dialogAnswers.find((known) => known === args.answer);
  if (answer === undefined)
    throw new CommandError("bad_args", `answer must be one of ${dialogAnswers.join(", ")}, got ${String(args.answer)}`);
  return answer;
}

function waitStateArg(args: CommandArgs): WaitState {
  const value = args.wait ?? "load";
  if (!(waitStates as readonly unknown[]).includes(value)) {
    throw new CommandError("bad_args", `--wait must be one of ${waitStates.join(", ")}, got ${String(value)}`);
  }
  return value as WaitState;
}
