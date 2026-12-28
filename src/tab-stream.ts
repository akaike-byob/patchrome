import type { CDPSession, Dialog, ElementHandle, Frame, Page, Request } from "patchright";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { settleWithin } from "./deadline.ts";
import type { BrowserEngine } from "./engine.ts";
import type { Handoffs } from "./handoffs.ts";
import { notePointerAt, pointerPosition, type ViewportPoint } from "./pointer.ts";
import { CommandError, type CommandArgs, type CommandData, type DaemonStreamLine } from "./protocol.ts";
import { RemotePasskeys, type PasskeyAnswerer } from "./remote-passkeys.ts";
import { viewerInputSchema, type cursorShapes, type TabUpdate, type ViewerInput } from "./remote-protocol.ts";
import { dialogOpenError, type SessionRegistry, type Tab } from "./sessions.ts";
import { VideoEncoderPage } from "./video-encoder.ts";

// The half of a remote tab that runs beside the real one: it streams what the tab shows as video, and carries out
// what the person watching from another machine does in it.

// Pictures on their way to the viewer. Past this many the newest waits here, so a slow link never builds a queue.
const mostPicturesUnseen = 12;
// Whole pictures are ten times the size of video chunks.
const mostWholePicturesUnseen = 3;
const seenAnswerTimeoutMs = 2_000;
// Encoding more pixels than this on a server's processor drops below 40 pictures a second.
const movingPictureAreaPx = 1_300_000;
const movingPictureQuality = 70;
const stillPictureQuality = 90;
const stillAfterMs = 180;
// Twice the page's own pixels, for a viewer on a high-density screen. The page cannot tell.
const stillScale = 2;
const stillTimeoutMs = 5_000;
// Taking the sharp picture also streams a frame that claims the scaled size, at the latest this long after.
const scaledFrameAfterStillMs = 500;
// A frame counts the scroll bar in the page's size, and Chrome's own measure of the page does not.
const scrollBarPx = 40;
const sizeCheckAfterMs = 300;
const mostSizeChecks = 4;
const moveArrivalMs = 700;
const statePollMs = 250;
const titleAnswerTimeoutMs = 500;
const inputAnswerTimeoutMs = 5_000;
const navigationTimeoutMs = 30_000;
const cursorCheckMs = 100;
// How long a newer viewer waits for the one before it to let go of the tab.
const replacedEndTimeoutMs = 6_000;
// A tab that opens this soon after the person pressed a mouse button is one they opened.
const popupAfterPressMs = 3_000;

interface PageSize {
  widthPx: number;
  heightPx: number;
}

type MouseButton = Extract<ViewerInput, { input: "down" }>["button"];
type CursorShape = (typeof cursorShapes)[number];

interface Viewer {
  tab: Tab;
  publish: (update: TabUpdate) => void;
  cast: TabCast;
  isEnded: boolean;
  // Undefined where Chrome cannot hand over the requests of this tab.
  passkeys: RemotePasskeys | undefined;
  log: (line: string) => void;
  passkeyAnswerer: PasskeyAnswerer;
  // Aborts when a newer viewer opens the same tab.
  replaced: AbortController;
  ended: Promise<void>;
  lastPressAtMs: number;
  cursorCheckedAtMs: number;
  cursorShape: CursorShape;
  failure: string | undefined;
  openDropdown: ElementHandle<Element> | undefined;
  heldKeys: Set<string>;
  heldButtons: Set<MouseButton>;
  // A dialog held back the release of a button or key.
  isReleaseDue: boolean;
  // Input runs in the order it came. Of moves that wait, only the last matters; turns of the wheel that wait add
  // up, or a page slower than the wheel would scroll on after the person stopped.
  inputQueue: Promise<void>;
  waitingMove: Extract<ViewerInput, { input: "move" }> | undefined;
  waitingWheel: Extract<ViewerInput, { input: "wheel" }> | undefined;
}

const viewers = new Map<string, Viewer>();
const passkeysByEngine = new WeakMap<BrowserEngine, RemotePasskeys>();
const dialogIds = new WeakMap<Dialog, number>();
let lastDialogId = 0;

const viewArgsSchema = z.object({ viewId: z.string(), tab: z.string() });
const inputArgsSchema = z.object({ viewId: z.string(), inputJson: z.string() });

export async function describeRemoteTabs(registry: SessionRegistry, handoffs: Handoffs): Promise<CommandData> {
  const tabs = registry.sessionNames().flatMap((session) => registry.openTabsOf(session));
  const described = await Promise.all(
    tabs.map(async (tab) => ({
      session: tab.session,
      tab: tab.id,
      title: await titleOf(tab),
      url: tab.page.url(),
      handoffReason: handoffReasonOf(tab, handoffs),
    })),
  );
  return { lines: described.map(({ session, tab, url }) => `${tab} [${session}] ${url}`), fields: { tabs: described } };
}

export async function streamTab({
  engine,
  registry,
  handoffs,
  session,
  args,
  disconnected,
  emit,
  log,
}: {
  engine: BrowserEngine;
  registry: SessionRegistry;
  handoffs: Handoffs;
  session: string;
  args: CommandArgs;
  disconnected: AbortSignal;
  emit: (stream: DaemonStreamLine["stream"]) => void;
  log: (line: string) => void;
}): Promise<CommandData> {
  const { viewId, tab: tabId } = viewArgsSchema.parse(args);
  const tab = registry.ownedTab(session, tabId);
  const publish = (update: TabUpdate) => {
    if (!disconnected.aborted) emit({ line: "", fields: update });
  };
  // Two viewers would each give the page their size, and the sharp pictures of one would upset the clicks of the
  // other. The older one is often only the rest of a lost connection.
  // Another one may also have waited, so this looks again after each.
  for (;;) {
    const older = [...viewers.entries()].find(([, viewer]) => viewer.tab === tab);
    if (older === undefined) break;
    const [olderId, { replaced: olderReplaced, ended: olderEnded }] = older;
    olderReplaced.abort();
    await settleWithin(olderEnded, replacedEndTimeoutMs, () => new Error("still open")).catch(() => {
      log(`${tab.id} an older viewer did not end in time`);
      viewers.delete(olderId);
    });
  }
  const cast = new TabCast(tab, publish, log);
  const replaced = new AbortController();
  const stopped = AbortSignal.any([disconnected, replaced.signal]);
  const { promise: ended, resolve: noteEnded } = Promise.withResolvers<void>();
  const viewer: Viewer = {
    tab,
    publish,
    cast,
    isEnded: false,
    // Chrome hides an isolated session's tabs from extensions.
    passkeys: registry.browserContextOf(session) !== undefined ? undefined : passkeysOf(engine, log),
    log,
    passkeyAnswerer: {
      page: tab.page,
      lastPressAtMs: 0,
      show: (request) => publish({ kind: "passkey", request }),
    },
    replaced,
    ended,
    lastPressAtMs: 0,
    cursorCheckedAtMs: 0,
    cursorShape: "default",
    failure: undefined,
    openDropdown: undefined,
    heldKeys: new Set(),
    heldButtons: new Set(),
    isReleaseDue: false,
    inputQueue: Promise.resolve(),
    waitingMove: undefined,
    waitingWheel: undefined,
  };
  const tellOfPopup = (popup: Page) => {
    if (Date.now() - viewer.lastPressAtMs > popupAfterPressMs) return;
    // The registry heard of the popup first, because it has listened since the tab opened.
    const opened = registry.openTabsOf(session).find(({ page }) => page === popup);
    if (opened !== undefined) publish({ kind: "opened", tab: opened.id });
  };
  const pendingNavigations = new Set<Request>();
  let isLoading = false;
  const publishLoading = (isLoadingNow: boolean) => {
    if (isLoading === isLoadingNow) return;
    isLoading = isLoadingNow;
    publish({ kind: "loading", isLoading });
  };
  // Told at once, because a quick reload starts and ends between two looks at the page. The next look tells the end.
  const noteNavigation = (request: Request) => {
    if (!isNavigationOf(tab.page, request)) return;
    pendingNavigations.add(request);
    leavingPasskeyRequests = viewer.passkeys?.requestIdsOf(viewer.passkeyAnswerer) ?? [];
    publishLoading(true);
  };
  // Chrome does not say that a request ended with its page. The next page may ask at once, so only the older ones go.
  let leavingPasskeyRequests: number[] = [];
  const dropPasskeyRequests = (frame: Frame) => {
    if (frame !== tab.page.mainFrame()) return;
    for (const requestId of leavingPasskeyRequests)
      viewer.passkeys?.answer(viewer.passkeyAnswerer, requestId, undefined).catch(() => {});
    leavingPasskeyRequests = [];
  };
  const noteAnswered = (request: Request) => void pendingNavigations.delete(request);
  tab.page.on("popup", tellOfPopup);
  tab.page.on("request", noteNavigation);
  tab.page.on("framenavigated", dropPasskeyRequests);
  tab.page.on("requestfinished", noteAnswered);
  tab.page.on("requestfailed", noteAnswered);
  viewers.set(viewId, viewer);
  try {
    await cast.start(engine);
    await hidePasskeyPrompts(cast, log);
    // Not waited for: the picture comes first.
    void isInputBlocked(tab).then((isBlocked) => {
      if (isBlocked) viewer.failure = "Chrome shows a passkey prompt there, which blocks the page. Press Reload.";
    });
    let lastState = "";
    while (!stopped.aborted && !tab.isClosed) {
      const state: TabUpdate = {
        kind: "state",
        title: await titleOf(tab),
        url: tab.page.url(),
        dialog: tab.openDialog && {
          id: idOf(tab.openDialog),
          type: tab.openDialog.type(),
          message: tab.openDialog.message(),
        },
        handoffReason: handoffReasonOf(tab, handoffs),
        failure: viewer.failure,
      };
      if (JSON.stringify(state) !== lastState) {
        lastState = JSON.stringify(state);
        publish(state);
      }
      const isDocumentLoading = await isDocumentLoadingIn(tab);
      if (pendingNavigations.size > 0) publishLoading(true);
      else if (isDocumentLoading !== undefined) publishLoading(isDocumentLoading);
      await sleep(statePollMs, undefined, { signal: stopped }).catch(() => {});
    }
  } finally {
    viewer.isEnded = true;
    tab.page.off("popup", tellOfPopup);
    tab.page.off("request", noteNavigation);
    tab.page.off("framenavigated", dropPasskeyRequests);
    tab.page.off("requestfinished", noteAnswered);
    tab.page.off("requestfailed", noteAnswered);
    await viewer.passkeys?.remove(viewer.passkeyAnswerer).catch(() => {});
    await cast.stop();
    // A key or button held when the viewer vanished would stay down for the agent's next gesture.
    if (!tab.isClosed) await releaseHeld(viewer).catch(() => {});
    // Only now: a newer viewer waits for this, and what the lines above undo must not undo its size.
    viewers.delete(viewId);
    noteEnded();
  }
  if (replaced.signal.aborted) throw new CommandError("tab_gone", "This tab is now open in another viewer.");
  return { lines: ["view ended"], fields: { reason: tab.isClosed ? "tab_closed" : "disconnected" } };
}

export async function applyViewerInput(
  args: CommandArgs,
  handoffs: Handoffs,
  navigate: (tab: Tab, url: string, timeoutMs: number) => Promise<void>,
): Promise<CommandData> {
  const { viewId, inputJson } = inputArgsSchema.parse(args);
  const viewer = viewers.get(viewId);
  if (viewer === undefined || viewer.isEnded) throw new CommandError("tab_gone", `no view ${viewId} is open`);
  const viewerInput = viewerInputSchema.parse(JSON.parse(inputJson));
  const answer = { lines: [], fields: {} };
  switch (viewerInput.input) {
    // These never wait behind a slow page.
    case "seen":
      viewer.cast.noteSeen();
      return answer;
    case "watch":
      await viewer.cast.setWatching(viewerInput.isWatching);
      return answer;
    case "size":
      await viewer.cast.setPageSize({ widthPx: viewerInput.widthPx, heightPx: viewerInput.heightPx });
      return answer;
    case "can-use-passkeys":
      // Otherwise the prompts stay hidden.
      await viewer.passkeys?.add(viewer.passkeyAnswerer).then(
        () => viewer.cast.showPasskeyRequests(),
        (err: unknown) => viewer.log(`${viewer.tab.id} passkeys stay hidden: ${String(err).split("\n")[0]}`),
      );
      return answer;
    case "answer-passkey":
      await viewer.passkeys?.answer(viewer.passkeyAnswerer, viewerInput.requestId, viewerInput.answerJson);
      return answer;
    case "answer-handoff":
      handoffs.answerFor(viewer.tab.session, viewer.tab.id, viewerInput.answer);
      return answer;
    case "answer-dialog": {
      const dialog = viewer.tab.openDialog;
      // The agent answered the dialog that the person saw, and another one opened since.
      if (dialog === undefined || idOf(dialog) !== viewerInput.dialogId) return answer;
      viewer.tab.openDialog = undefined;
      // The agent may have answered first; Chrome then has no dialog left to close.
      await (viewerInput.isAccepted ? dialog.accept(viewerInput.text) : dialog.dismiss()).catch(() => {});
      if (viewer.isReleaseDue) await inTurn(viewer, async () => {});
      return answer;
    }
    case "goto":
      startNavigation(viewer, () => navigate(viewer.tab, urlFromAddress(viewerInput.address), navigationTimeoutMs));
      return answer;
    case "back":
      startNavigation(viewer, () => viewer.tab.page.goBack({ waitUntil: "commit" }));
      return answer;
    case "forward":
      startNavigation(viewer, () => viewer.tab.page.goForward({ waitUntil: "commit" }));
      return answer;
    case "reload":
      startNavigation(viewer, () => viewer.tab.page.reload({ waitUntil: "commit" }));
      return answer;
    case "move": {
      const isMoveWaiting = viewer.waitingMove !== undefined;
      viewer.waitingMove = viewerInput;
      if (isMoveWaiting) return answer;
      await inTurn(viewer, async () => {
        const move = viewer.waitingMove;
        viewer.waitingMove = undefined;
        if (move !== undefined) await sendToPage(viewer, move);
      });
      return answer;
    }
    case "wheel": {
      const waiting = viewer.waitingWheel;
      viewer.waitingWheel = {
        ...viewerInput,
        deltaXPx: viewerInput.deltaXPx + (waiting?.deltaXPx ?? 0),
        deltaYPx: viewerInput.deltaYPx + (waiting?.deltaYPx ?? 0),
      };
      if (waiting !== undefined) return answer;
      await inTurn(viewer, async () => {
        const wheel = viewer.waitingWheel;
        viewer.waitingWheel = undefined;
        if (wheel !== undefined) await sendToPage(viewer, wheel);
      });
      return answer;
    }
    case "down":
    case "up":
    case "key":
    case "text":
    case "copy":
    case "choose":
      await inTurn(viewer, () => sendToPage(viewer, viewerInput));
      return answer;
  }
}

type PageInput = Extract<ViewerInput, { input: "move" | "down" | "up" | "wheel" | "key" | "text" | "copy" | "choose" }>;

function inTurn(viewer: Viewer, work: () => Promise<void>): Promise<void> {
  const done = viewer.inputQueue.then(async () => {
    const { tab } = viewer;
    if (viewer.isEnded || tab.isClosed) return;
    if (tab.openDialog !== undefined) {
      viewer.isReleaseDue = viewer.heldButtons.size + viewer.heldKeys.size > 0;
      throw dialogOpenError(tab, tab.openDialog);
    }
    await settleWithin(
      viewer.isReleaseDue ? releaseHeld(viewer).then(work) : work(),
      inputAnswerTimeoutMs,
      () => new CommandError("timeout", `the page took no input within ${inputAnswerTimeoutMs} ms`),
    );
  });
  viewer.inputQueue = done.catch(() => {});
  return done;
}

// A page can take half a minute to load, and the person may click or leave meanwhile.
function startNavigation(viewer: Viewer, start: () => Promise<unknown>): void {
  viewer.failure = undefined;
  start().catch((err: unknown) => {
    viewer.failure = failureForPerson(err);
  });
}

// Goes through Patchright's own mouse and keyboard, so the agent's next gesture starts where the person left off.
async function sendToPage(viewer: Viewer, pageInput: PageInput): Promise<void> {
  const { page } = viewer.tab;
  switch (pageInput.input) {
    case "move": {
      const point = pointOnPage(viewer, pageInput);
      await page.mouse.move(point.x, point.y);
      notePointerAt(page, point);
      showCursorAt(viewer, point);
      return;
    }
    case "down": {
      const point = pointOnPage(viewer, pageInput);
      viewer.lastPressAtMs = Date.now();
      viewer.passkeyAnswerer.lastPressAtMs = Date.now();
      await viewer.openDropdown?.dispose().catch(() => {});
      viewer.openDropdown = undefined;
      if (pageInput.button === "left" && (await offerChoices(viewer, point))) return;
      await page.mouse.move(point.x, point.y);
      notePointerAt(page, point);
      for (const key of pageInput.held) await holdKey(viewer, keyForPlatform(key, pageInput.held));
      viewer.heldButtons.add(pageInput.button);
      await page.mouse.down({ button: pageInput.button, clickCount: pageInput.clickCount });
      return;
    }
    case "up": {
      // The press opened a dropdown's list in the viewer and never reached the page.
      if (!viewer.heldButtons.delete(pageInput.button)) return;
      const point = pointOnPage(viewer, pageInput);
      viewer.lastPressAtMs = Date.now();
      await page.mouse.move(point.x, point.y);
      await page.mouse.up({ button: pageInput.button, clickCount: pageInput.clickCount });
      notePointerAt(page, point);
      if (viewer.heldButtons.size === 0) await releaseHeld(viewer);
      return;
    }
    case "wheel": {
      const point = pointOnPage(viewer, pageInput);
      // Chrome answers each event on its next frame, so a move that goes nowhere would halve the scroll rate.
      if (!isPointerAt(page, point)) await page.mouse.move(point.x, point.y);
      notePointerAt(page, point);
      await page.mouse.wheel(pageInput.deltaXPx, pageInput.deltaYPx);
      return;
    }
    case "key":
      await page.keyboard.press(keyPressFor(pageInput));
      return;
    case "text":
      if (/^.$/su.test(pageInput.text)) await page.keyboard.type(pageInput.text);
      else await page.keyboard.insertText(pageInput.text);
      return;
    case "copy": {
      const text = await selectedTextOf(page);
      if (text === "") return;
      viewer.publish({ kind: "copied", text });
      if (pageInput.isCut) await page.keyboard.press("Delete");
      return;
    }
    case "choose": {
      const dropdown = viewer.openDropdown;
      viewer.openDropdown = undefined;
      await dropdown?.selectOption({ index: pageInput.index });
      await dropdown?.dispose();
      return;
    }
  }
}

async function holdKey(viewer: Viewer, key: string): Promise<void> {
  if (viewer.heldKeys.has(key)) return;
  viewer.heldKeys.add(key);
  await viewer.tab.page.keyboard.down(key);
}

async function releaseHeld(viewer: Viewer): Promise<void> {
  const { mouse, keyboard } = viewer.tab.page;
  for (const button of viewer.heldButtons) await mouse.up({ button });
  viewer.heldButtons.clear();
  for (const key of viewer.heldKeys) await keyboard.up(key);
  viewer.heldKeys.clear();
  viewer.isReleaseDue = false;
}

function idOf(dialog: Dialog): number {
  const known = dialogIds.get(dialog);
  if (known !== undefined) return known;
  dialogIds.set(dialog, ++lastDialogId);
  return lastDialogId;
}

const isMac = process.platform === "darwin";

function keyForPlatform(key: string, held: readonly string[]): string {
  // Command on the viewer's Mac is Control here, unless the person held both.
  if (key === "Meta" && !isMac && !held.includes("Control")) return "Control";
  return key;
}

// A Mac moves by line with Command and by word with Option; elsewhere those are Home, End and Control.
function keyPressFor({ key, held, isFromMac }: Extract<PageInput, { input: "key" }>): string {
  const shift = held.includes("Shift") ? ["Shift"] : [];
  if (isFromMac && !isMac) {
    const lineEnds: Record<string, string> = {
      ArrowLeft: "Home",
      ArrowRight: "End",
      ArrowUp: "Control+Home",
      ArrowDown: "Control+End",
    };
    const lineEnd = lineEnds[key];
    if (held.includes("Meta") && lineEnd !== undefined) return [...shift, lineEnd].join("+");
    if (held.includes("Alt") && ["ArrowLeft", "ArrowRight", "Backspace", "Delete"].includes(key))
      return ["Control", ...shift, key].join("+");
  }
  if (!isFromMac && isMac && held.includes("Control") && !held.includes("Meta"))
    return [...held.map((modifier) => (modifier === "Control" ? "Meta" : modifier)), key].join("+");
  return [...new Set(held.map((modifier) => keyForPlatform(modifier, held))), key].join("+");
}

function pointOnPage(viewer: Viewer, { x, y }: ViewportPoint): ViewportPoint {
  const { widthPx, heightPx } = viewer.cast.pageSize;
  return { x: Math.min(x * widthPx, widthPx - 1), y: Math.min(y * heightPx, heightPx - 1) };
}

function isPointerAt(page: Page, point: ViewportPoint): boolean {
  const pointer = pointerPosition(page);
  return pointer !== undefined && Math.abs(pointer.x - point.x) <= 1 && Math.abs(pointer.y - point.y) <= 1;
}

// Chrome draws a dropdown's open list in a window of its own, which no picture of the page has. The viewer draws
// it instead. In a frame or a shadow root the press goes to the page, and arrow keys and Enter still pick.
async function offerChoices(viewer: Viewer, point: ViewportPoint): Promise<boolean> {
  const { page } = viewer.tab;
  const handle = await page.evaluateHandle(
    ({ x, y }) => {
      const target = document.elementFromPoint(x, y);
      return target instanceof HTMLSelectElement && !target.multiple && target.size <= 1 && !target.disabled
        ? target
        : null;
    },
    { x: point.x, y: point.y },
  );
  const dropdown = handle.asElement();
  if (dropdown === null) {
    await handle.dispose();
    return false;
  }
  const { choices, box } = await dropdown.evaluate((select) => {
    const { left, bottom, width } = select.getBoundingClientRect();
    return {
      choices: [...select.options].map((option) => ({
        label: option.label,
        isDisabled:
          option.disabled || (option.parentElement instanceof HTMLOptGroupElement && option.parentElement.disabled),
        isChosen: option.selected,
      })),
      box: { left, bottom, width },
    };
  });
  await dropdown.focus();
  const { widthPx, heightPx } = viewer.cast.pageSize;
  viewer.openDropdown = dropdown;
  viewer.publish({
    kind: "choices",
    choices,
    left: box.left / widthPx,
    top: box.bottom / heightPx,
    width: box.width / widthPx,
  });
  return true;
}

function showCursorAt(viewer: Viewer, point: ViewportPoint): void {
  if (Date.now() - viewer.cursorCheckedAtMs < cursorCheckMs) return;
  viewer.cursorCheckedAtMs = Date.now();
  // Not waited for: the picture of the next move matters more than the shape of the cursor.
  settleWithin(
    viewer.tab.page.evaluate(cursorAtPointInPage, { x: point.x, y: point.y }, undefined, true),
    cursorCheckMs * 4,
    () => new Error("no cursor in time"),
  ).then(
    (shape) => {
      if (viewer.cursorShape === shape) return;
      viewer.cursorShape = shape;
      viewer.publish({ kind: "cursor", shape });
    },
    () => {},
  );
}

// Runs inside the page, so it can only use what it is passed.
function cursorAtPointInPage({ x, y }: { x: number; y: number }): "default" | "pointer" | "text" {
  const target = document.elementFromPoint(x, y);
  if (target === null) return "default";
  const { cursor } = getComputedStyle(target);
  if (cursor === "pointer") return "pointer";
  const isTextField = target.matches(
    "textarea, input:not([type]), input[type=text], input[type=search], input[type=email], input[type=password], input[type=url]",
  );
  return cursor === "text" || (cursor === "auto" && isTextField) ? "text" : "default";
}

async function selectedTextOf(page: Page): Promise<string> {
  for (const frame of page.frames()) {
    const text = await settleWithin(
      frame.evaluate(selectedTextInPage, undefined, undefined, true),
      titleAnswerTimeoutMs,
      () => new Error("no selection in time"),
    ).catch(() => "");
    if (text !== "") return text;
  }
  return "";
}

// Runs inside the page. A password stays where it is, as in any browser.
function selectedTextInPage(): string {
  const field = document.activeElement;
  if (field instanceof HTMLTextAreaElement || (field instanceof HTMLInputElement && field.type !== "password")) {
    const { selectionStart, selectionEnd } = field;
    if (selectionStart !== null && selectionEnd !== null && selectionStart !== selectionEnd)
      return field.value.slice(selectionStart, selectionEnd);
  }
  return getSelection()?.toString() ?? "";
}

// Asking a page for its title fails while a dialog or a slow script holds it.
async function titleOf(tab: Tab): Promise<string> {
  if (tab.openDialog !== undefined) return "";
  return settleWithin(
    tab.page.evaluate(() => document.title, undefined, undefined, true),
    titleAnswerTimeoutMs,
    () => new Error("no title in time"),
  ).catch(() => "");
}

function passkeysOf(engine: BrowserEngine, log: (line: string) => void): RemotePasskeys {
  const known = passkeysByEngine.get(engine) ?? new RemotePasskeys(engine, log);
  passkeysByEngine.set(engine, known);
  return known;
}

// Chrome asks for a passkey in a window of its own. No picture shows it, and until someone answers it on that machine
// Chrome drops every click and key. A hidden one leaves the page usable, with a password for example.
async function hidePasskeyPrompts(cast: TabCast, log: (line: string) => void): Promise<void> {
  await cast.hidePasskeyPrompts().catch((err: unknown) => {
    log(`passkey prompts stay on: ${String(err).split("\n")[0]}`);
  });
}

// A prompt that opened before the viewer did still drops all input, without any error.
async function isInputBlocked(tab: Tab): Promise<boolean> {
  const { page } = tab;
  if (tab.openDialog !== undefined) return false;
  try {
    const point = await page.evaluate(expectMoveInPage, undefined, undefined, true);
    if (point === undefined) return false;
    // Two places, because a move to where the pointer already is tells the page nothing.
    await page.mouse.move(point.x, point.y);
    await page.mouse.move(point.x + 1, point.y);
    notePointerAt(page, { x: point.x + 1, y: point.y });
    const deadlineMs = Date.now() + moveArrivalMs;
    while (Date.now() < deadlineMs) {
      if (await page.evaluate(hasMoveArrivedInPage, undefined, undefined, true)) return false;
      await sleep(50);
    }
    return tab.openDialog === undefined;
  } catch {
    // The page went to another address, so it is not blocked.
    return false;
  }
}

// Runs inside the page, out of the site's sight. Moves over a frame go to the frame, so it finds a place without one.
function expectMoveInPage(): { x: number; y: number } | undefined {
  const world = globalThis as { patchromeMoveArrived?: boolean };
  world.patchromeMoveArrived = false;
  addEventListener("mousemove", () => (world.patchromeMoveArrived = true), { capture: true, once: true });
  for (const share of [0.5, 0.25, 0.75, 0.05, 0.95]) {
    const point = { x: Math.floor(innerWidth * share), y: Math.floor(innerHeight * share) };
    const target = document.elementFromPoint(point.x, point.y);
    if (target !== null && !target.matches("iframe, frame, object, embed")) return point;
  }
  return undefined;
}

// Runs inside the page. A new document has not been asked, and so counts as open to input.
function hasMoveArrivedInPage(): boolean {
  return (globalThis as { patchromeMoveArrived?: boolean }).patchromeMoveArrived !== false;
}

// Undefined when the page gives no answer, as while a dialog or a slow script holds it.
async function isDocumentLoadingIn(tab: Tab): Promise<boolean | undefined> {
  if (tab.openDialog !== undefined) return undefined;
  return settleWithin(
    tab.page.evaluate(() => document.readyState !== "complete", undefined, undefined, true),
    titleAnswerTimeoutMs,
    () => new Error("no loading state in time"),
  ).catch(() => undefined);
}

function isNavigationOf(page: Page, request: Request): boolean {
  if (!request.isNavigationRequest()) return false;
  try {
    return request.frame() === page.mainFrame();
  } catch {
    // Patchright does not know the frame of a page that is still opening.
    return false;
  }
}

function handoffReasonOf(tab: Tab, handoffs: Handoffs): string | undefined {
  const handoff = handoffs.describe(tab.session);
  return handoff !== undefined && !handoff.isAnswered && handoff.tabId === tab.id ? handoff.reason : undefined;
}

// What a browser does with typed text: an address opens, anything else is searched for.
function urlFromAddress(address: string): string {
  if (/^(?:[a-z][a-z0-9+.-]*:\/\/|about:|data:|view-source:)/i.test(address)) return address;
  const host = address.match(/^([^\s/?#:]+)(?::\d+)?(?:[/?#]\S*)?$/)?.[1];
  // Servers on this machine or a bare IP rarely have a certificate.
  if (host === "localhost" || (host !== undefined && /^\d+(?:\.\d+){3}$/.test(host))) return `http://${address}`;
  if (host !== undefined && /\.[a-z][a-z0-9-]+$/i.test(host)) return `https://${address}`;
  return `https://www.google.com/search?q=${encodeURIComponent(address)}`;
}

const failureByNetError: Record<string, string> = {
  ERR_NAME_NOT_RESOLVED: "Site not found",
  ERR_INTERNET_DISCONNECTED: "No internet connection",
  ERR_CONNECTION_REFUSED: "The site refused the connection",
  ERR_CONNECTION_TIMED_OUT: "The site took too long to answer",
  ERR_ABORTED: "Loading stopped",
};

// "page.goto: net::ERR_NAME_NOT_RESOLVED at https://..." names a Playwright call the person never made.
function failureForPerson(err: unknown): string {
  const message = (err instanceof Error ? err.message : String(err)).split("\n")[0] ?? "";
  const netError = message.match(/ERR_[A-Z_]+/)?.[0];
  if (netError !== undefined) return failureByNetError[netError] ?? netError;
  return message.replace(/^page\.\w+: /, "");
}

function isWithin(size: PageSize, other: PageSize, tolerancePx: number): boolean {
  return (
    Math.abs(size.widthPx - other.widthPx) <= tolerancePx && Math.abs(size.heightPx - other.heightPx) <= tolerancePx
  );
}

function sizeOf({
  clientWidth,
  clientHeight,
  zoom = 1,
}: {
  clientWidth: number;
  clientHeight: number;
  zoom?: number;
}): PageSize {
  return { widthPx: clientWidth * zoom, heightPx: clientHeight * zoom };
}

// Pictures of one tab, as fast as the viewer takes them while the page moves, and one sharp one once it rests.
class TabCast {
  readonly #tab: Tab;
  readonly #publish: (update: TabUpdate) => void;
  readonly #log: (line: string) => void;
  #cdp: CDPSession | undefined;
  #encoder: VideoEncoderPage | undefined;
  #size: PageSize = { widthPx: 1280, heightPx: 800 };
  // What the viewer has room for.
  #wantedSize: PageSize | undefined;
  #sizeCheckTimer: NodeJS.Timeout | undefined;
  #isWatching = true;
  #isStopped = false;
  #lastPicture: string | undefined;
  #heldPicture: string | undefined;
  #unseenCount = 0;
  #lastSeenAtMs = 0;
  #stillTimer: NodeJS.Timeout | undefined;
  #scaledFramesUntilMs = 0;
  #lastStill: string | undefined;
  #strayFramesDue = 0;
  #isStillWaiting = false;
  #castChange: Promise<void> = Promise.resolve();

  constructor(tab: Tab, publish: (update: TabUpdate) => void, log: (line: string) => void) {
    this.#tab = tab;
    this.#publish = publish;
    this.#log = log;
  }

  get pageSize(): PageSize {
    return this.#size;
  }

  async start(engine: BrowserEngine): Promise<void> {
    const cdp = await engine.openCdpSession(this.#tab.page);
    this.#cdp = cdp;
    this.#encoder = await this.#openEncoder(engine).catch((err: unknown) => {
      this.#log(`${this.#tab.id} streams without video: ${String(err).split("\n")[0]}`);
      return undefined;
    });
    cdp.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
      void cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
      const frameSize = { widthPx: metadata.deviceWidth, heightPx: metadata.deviceHeight };
      // The sharp picture, and an agent's screenshot of a whole page, stream a frame with a size the page never had.
      // With that size every click would land in the wrong place, so Chrome is asked first.
      if (!isWithin(frameSize, this.#size, scrollBarPx)) {
        const isScaledFrame = isWithin(
          frameSize,
          { widthPx: this.#size.widthPx * stillScale, heightPx: this.#size.heightPx * stillScale },
          stillScale,
        );
        if (!isScaledFrame || Date.now() >= this.#scaledFramesUntilMs)
          this.#checkSizeSoon(frameSize, isScaledFrame, mostSizeChecks);
        return;
      }
      this.#size = frameSize;
      // Taking the sharp picture makes Chrome send the last moving one again.
      if (data === this.#lastPicture) return;
      this.#lastPicture = data;
      // The sharp picture also makes Chrome stream the page up to twice more, slightly different and less sharp. The next
      // sharp picture shows the same or, if the page did change, the change.
      if (this.#strayFramesDue > 0 && Date.now() < this.#scaledFramesUntilMs) this.#strayFramesDue -= 1;
      else {
        this.#lastStill = undefined;
        this.#offer(data);
      }
      clearTimeout(this.#stillTimer);
      this.#stillTimer = setTimeout(() => this.#publishStillInTurn(), stillAfterMs);
    });
    await this.#startScreencast();
  }

  async stop(): Promise<void> {
    this.#isStopped = true;
    clearTimeout(this.#stillTimer);
    clearTimeout(this.#sizeCheckTimer);
    // Cut short, a sharp picture could leave the page at twice its size.
    await this.#castChange;
    // The agent gets the page back in the size it had.
    if (this.#wantedSize !== undefined) await this.#cdp?.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await Promise.all([this.#cdp?.detach().catch(() => {}), this.#encoder?.close().catch(() => {})]);
  }

  // A passkey request then waits without a window, until this view ends.
  async hidePasskeyPrompts(): Promise<void> {
    await this.#cdp?.send("WebAuthn.enable", { enableUI: false });
  }

  // Once patchrome's extension takes the requests, no window opens for them.
  async showPasskeyRequests(): Promise<void> {
    await this.#cdp?.send("WebAuthn.disable");
  }

  noteSeen(): void {
    this.#unseenCount = Math.max(0, this.#unseenCount - 1);
    this.#lastSeenAtMs = Date.now();
    const held = this.#heldPicture;
    if (held === undefined) return;
    this.#heldPicture = undefined;
    this.#offer(held);
  }

  // One change at a time: two that overlap could leave the pictures on for a viewer nobody looks at.
  setWatching(isWatching: boolean): Promise<void> {
    return this.#changeCast(() => this.#changeWatching(isWatching));
  }

  // Only this tab changes: its window, and so the agent's other tabs, keep their size.
  setPageSize(wanted: PageSize): Promise<void> {
    return this.#changeCast(async () => {
      if (this.#cdp === undefined) return;
      this.#wantedSize = wanted;
      await this.#layOutIn(wanted);
    });
  }

  async #layOutIn(size: PageSize): Promise<void> {
    await this.#cdp?.send("Emulation.setDeviceMetricsOverride", {
      width: size.widthPx,
      height: size.heightPx,
      // The screen's own.
      deviceScaleFactor: 0,
      mobile: false,
    });
    this.#size = size;
    await this.#changeWatching(this.#isWatching);
  }

  #changeCast(change: () => Promise<void>): Promise<void> {
    this.#castChange = this.#castChange
      .then(() => (this.#isStopped ? undefined : change()))
      .catch((err: unknown) => this.#log(`${this.#tab.id} view did not change: ${String(err).split("\n")[0]}`));
    return this.#castChange;
  }

  #checkSizeSoon(frameSize: PageSize, isScaledFrame: boolean, checksLeft: number): void {
    clearTimeout(this.#sizeCheckTimer);
    this.#sizeCheckTimer = setTimeout(() => {
      void this.#changeCast(() => this.#checkSize(frameSize, isScaledFrame, checksLeft));
    }, sizeCheckAfterMs);
  }

  async #checkSize(frameSize: PageSize, isScaledFrame: boolean, checksLeft: number): Promise<void> {
    if (this.#cdp === undefined) return;
    const { cssVisualViewport } = await this.#cdp.send("Page.getLayoutMetrics");
    const measured = sizeOf(cssVisualViewport);
    if (this.#wantedSize !== undefined && !isWithin(measured, this.#wantedSize, scrollBarPx)) {
      // An agent's screenshot may still hold the page at another size, and needs it until it is taken.
      if (checksLeft > 1) return this.#checkSizeSoon(frameSize, isScaledFrame, checksLeft - 1);
      return this.#layOutIn(this.#wantedSize);
    }
    if (isWithin(measured, frameSize, scrollBarPx)) this.#size = frameSize;
    // The sharp picture that came with a scaled frame already shows the page as it is.
    else if (isScaledFrame) return;
    await this.#changeWatching(this.#isWatching);
  }

  async #changeWatching(isWatching: boolean): Promise<void> {
    this.#isWatching = isWatching;
    this.#unseenCount = 0;
    this.#heldPicture = undefined;
    this.#lastPicture = undefined;
    this.#lastStill = undefined;
    clearTimeout(this.#stillTimer);
    this.#encoder?.startOver();
    await this.#cdp?.send("Page.stopScreencast").catch(() => {});
    if (this.#isWatching) await this.#startScreencast();
  }

  async #openEncoder(engine: BrowserEngine): Promise<VideoEncoderPage | undefined> {
    const page = await engine.openVideoPage();
    if (page === undefined) return undefined;
    try {
      return await VideoEncoderPage.open(
        page,
        (chunk) => this.#publish({ kind: "video", ...chunk }),
        (reason) => this.#goOnWithoutVideo(reason),
      );
    } catch (err) {
      await page.close();
      throw err;
    }
  }

  #goOnWithoutVideo(reason: string): void {
    if (this.#encoder === undefined || this.#isStopped) return;
    this.#log(`${this.#tab.id} video stopped, whole pictures from here: ${reason}`);
    void this.#encoder.close();
    this.#encoder = undefined;
    this.#unseenCount = 0;
  }

  async #startScreencast(): Promise<void> {
    if (this.#isStopped || this.#cdp === undefined) return;
    const { cssVisualViewport, visualViewport } = await this.#cdp.send("Page.getLayoutMetrics");
    const measured = { widthPx: cssVisualViewport.clientWidth, heightPx: cssVisualViewport.clientHeight };
    if (!isWithin(measured, this.#size, scrollBarPx)) this.#size = measured;
    const { clientWidth, clientHeight } = visualViewport;
    const scale = Math.min(1, Math.sqrt(movingPictureAreaPx / (clientWidth * clientHeight)));
    await this.#cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: movingPictureQuality,
      everyNthFrame: 1,
      maxWidth: Math.round(clientWidth * scale),
      maxHeight: Math.round(clientHeight * scale),
    });
  }

  #offer(picture: string): void {
    this.#heldPicture = undefined;
    if (this.#isStopped || !this.#isWatching) return;
    // An encoder may skip a picture, whose answer then never comes.
    if (this.#unseenCount > 0 && Date.now() - this.#lastSeenAtMs > seenAnswerTimeoutMs) this.#unseenCount = 0;
    const encoder = this.#encoder;
    if (this.#unseenCount >= (encoder === undefined ? mostWholePicturesUnseen : mostPicturesUnseen)) {
      this.#heldPicture = picture;
      return;
    }
    if (this.#unseenCount === 0) this.#lastSeenAtMs = Date.now();
    this.#unseenCount += 1;
    const pageSize = { width: this.#size.widthPx, height: this.#size.heightPx };
    if (encoder === undefined) this.#publish({ kind: "picture", dataBase64: picture, ...pageSize });
    else void encoder.encode(picture, pageSize).catch((err: unknown) => this.#goOnWithoutVideo(String(err)));
  }

  // Chrome holds the page at twice its size for a sharp picture. A second one, or a change of size, that starts
  // meanwhile takes that for the page's own size and leaves the page zoomed in. So each waits for the one before.
  #publishStillInTurn(): void {
    if (this.#isStillWaiting) return;
    this.#isStillWaiting = true;
    void this.#changeCast(() => {
      this.#isStillWaiting = false;
      return this.#publishStill();
    });
  }

  // A page at rest is where a person reads, so it comes once with twice the detail.
  async #publishStill(): Promise<void> {
    if (this.#isStopped || !this.#isWatching || this.#cdp === undefined || this.#tab.openDialog !== undefined) return;
    const moving = this.#lastPicture;
    const { widthPx, heightPx } = this.#size;
    this.#scaledFramesUntilMs = Number.POSITIVE_INFINITY;
    this.#strayFramesDue = 2;
    try {
      const { cssVisualViewport } = await this.#cdp.send("Page.getLayoutMetrics");
      // An agent's screenshot holds the page at another size, or left it there.
      if (!isWithin(sizeOf(cssVisualViewport), this.#size, scrollBarPx))
        return this.#checkSizeSoon(this.#size, false, mostSizeChecks);
      const { data } = await settleWithin(
        this.#cdp.send("Page.captureScreenshot", {
          format: "jpeg",
          quality: stillPictureQuality,
          clip: {
            x: cssVisualViewport.pageX,
            y: cssVisualViewport.pageY,
            width: widthPx,
            height: heightPx,
            scale: stillScale,
          },
        }),
        stillTimeoutMs,
        () => new Error("no sharp picture in time"),
      );
      // The page moved on while Chrome drew this one.
      if (this.#isStopped || !this.#isWatching || this.#lastPicture !== moving) return;
      if (data === this.#lastStill) return;
      this.#lastStill = data;
      this.#heldPicture = undefined;
      this.#unseenCount += 1;
      this.#publish({ kind: "picture", dataBase64: data, width: widthPx, height: heightPx });
    } catch {
      // The page closed or moved to another site; its next picture starts this again.
    } finally {
      this.#scaledFramesUntilMs = Date.now() + scaledFrameAfterStillMs;
    }
  }
}
