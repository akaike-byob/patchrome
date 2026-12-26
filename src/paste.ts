import type { CDPSession, Page } from "patchright";
import type { LentContent } from "./clipboard-helper.ts";
import { settleWithin } from "./deadline.ts";
import { CommandError, type CommandArgs } from "./protocol.ts";
import { describeDialog, type Tab } from "./sessions.ts";
import { lendClipboard, type ClipboardAfter } from "./system-clipboard.ts";

// Pastes into what has the focus, through the clipboard and Chrome's own paste command. No other way gives a page a
// trusted paste event with HTML: a drop, inserted text and execCommand raise other events, and a page can tell a
// synthetic paste event from a real one.

const largestPasteBytes = 5 * 1024 * 1024;

export interface PasteForm extends LentContent {
  // Table cells in the HTML; undefined without a table.
  cellCount: number | undefined;
  byteCount: number;
}

export async function readPasteForm(page: Page, args: CommandArgs): Promise<PasteForm> {
  const html = typeof args.html === "string" ? args.html : undefined;
  const text = typeof args.text === "string" ? args.text : undefined;
  if (html === undefined && (text === undefined || text === ""))
    throw new CommandError("bad_args", "paste needs a text, or --html <file>", 'for example patchrome paste "12.50"');
  if (html?.trim() === "") throw new CommandError("bad_args", "the HTML to paste is empty");
  const byteCount = Buffer.byteLength(html ?? text ?? "");
  if (byteCount > largestPasteBytes)
    throw new CommandError(
      "bad_args",
      `the paste has ${byteCount} bytes, at most ${largestPasteBytes / 1024 / 1024} MB fit`,
      "paste it in parts",
    );
  if (html === undefined) return { html, text: text ?? "", cellCount: undefined, byteCount };
  const read = await page.evaluate(readHtmlInPage, html, undefined, true);
  return { html, text: text ?? read.text, cellCount: read.cellCount === 0 ? undefined : read.cellCount, byteCount };
}

// Runs inside the page, in a world of its own. The document it makes is never shown, loads nothing and runs nothing.
// Document.parseHTML works where the page's policy forbids to parse a plain string.
function readHtmlInPage(html: string): { text: string; cellCount: number } {
  const safeParser = Document as unknown as { parseHTML?: (html: string) => Document };
  const parsed = safeParser.parseHTML?.(html) ?? new DOMParser().parseFromString(html, "text/html");
  const blocks = new Set(
    "address article aside blockquote dd div dl dt fieldset figure footer form h1 h2 h3 h4 h5 h6 header hr li main nav ol p pre section table tr ul".split(
      " ",
    ),
  );
  const unseen = new Set(["script", "style", "template", "title", "noscript"]);
  let text = "";
  const breakLine = () => {
    text = text.replace(/ $/, "");
    if (text !== "" && !text.endsWith("\n")) text += "\n";
  };
  const readNode = (node: Node, isPreformatted: boolean): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      const raw = node.nodeValue ?? "";
      const shown = isPreformatted ? raw : raw.replace(/[ \t\r\n]+/g, " ");
      text += !isPreformatted && /(?:^|[\s])$/.test(text) ? shown.replace(/^ /, "") : shown;
      return;
    }
    if (!(node instanceof Element)) return;
    const name = node.localName;
    if (unseen.has(name)) return;
    if (name === "br") {
      text += "\n";
      return;
    }
    if (name === "tr") {
      breakLine();
      // A cell stays on its line: a tab or a line break inside one would move the cells after it.
      const cells = [...node.children].filter((cell) => cell.localName === "td" || cell.localName === "th");
      text += `${cells.map((cell) => (cell.textContent ?? "").replace(/\s+/g, " ").trim()).join("\t")}\n`;
      return;
    }
    if (blocks.has(name)) breakLine();
    for (const child of node.childNodes) readNode(child, isPreformatted || name === "pre");
    if (blocks.has(name)) breakLine();
  };
  readNode(parsed.body, false);
  return { text: text.replace(/\n$/, ""), cellCount: parsed.querySelectorAll("td, th").length };
}

export interface FocusedPlace {
  // False on a page where no field, editor or frame has the focus. A page may still listen for a paste.
  isField: boolean;
  isFrame: boolean;
  isPassword: boolean;
}

interface PasteWatch {
  arrivedPaste?: ArrivedPaste;
}

// `other` is a copy that the person made after the clipboard was lent and before Chrome read it.
export type ArrivedPaste = "none" | "own" | "other";

// Also watches for the paste that comes next, from a world of its own that the page cannot look into.
export async function focusedPlace(page: Page, expectedText: string): Promise<FocusedPlace> {
  return page.evaluate(
    (expected) => {
      const watch = globalThis as PasteWatch;
      watch.arrivedPaste = "none";
      const withoutReturns = (text: string) => text.replace(/\r\n?/g, "\n");
      addEventListener(
        "paste",
        (event) => {
          const arrived = event.clipboardData?.getData("text/plain") ?? "";
          watch.arrivedPaste = withoutReturns(arrived) === withoutReturns(expected) ? "own" : "other";
        },
        { capture: true, once: true },
      );
      let focused = document.activeElement;
      while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
      return {
        isField:
          document.designMode === "on" ||
          (focused instanceof HTMLElement && focused.isContentEditable) ||
          ["input", "textarea", "iframe", "frame"].includes(focused?.localName ?? ""),
        isFrame: ["iframe", "frame"].includes(focused?.localName ?? ""),
        isPassword: focused instanceof HTMLInputElement && focused.type === "password",
      };
    },
    expectedText,
    undefined,
    true,
  );
}

// `none` when the page cancelled the key, which stops the paste before it starts. Undefined when the page has left
// meanwhile.
export async function arrivedPaste(page: Page): Promise<ArrivedPaste | undefined> {
  return page
    .evaluate(() => (globalThis as PasteWatch).arrivedPaste, undefined, undefined, true)
    .catch(() => undefined);
}

export interface PasteOutcome {
  clipboard: ClipboardAfter;
  // Dialogs the page opened while it took the paste, each answered with Cancel.
  dismissedDialogs: string[];
}

const stuckScriptLimitMs = 3_000;
const stopScriptEveryMs = 200;
const keyLimitMs = 3_000;
const closeLimitMs = 2_000;

// Chrome reads the clipboard only when the page has let go of the key, which can be long after the key was sent: a
// script or a dialog of the page can sit in between. Were the person's copy back by then, the page would get it. So
// the clipboard goes back once the page has taken the key, or once it no longer can.
export async function pasteInto(
  tab: Tab,
  content: LentContent,
  openCdp: () => Promise<CDPSession>,
  timeoutMs: number,
): Promise<PasteOutcome> {
  const cdp = await openCdp();
  const deadlineAtMs = Date.now() + timeoutMs;
  const lent = await lendClipboard(content, timeoutMs);
  const dismissedDialogs: string[] = [];
  let failure: unknown;
  try {
    await pressPaste(tab, cdp, Math.max(deadlineAtMs - Date.now(), keyLimitMs), dismissedDialogs);
  } catch (err) {
    failure = err;
  }
  const clipboard = await lent.giveBack();
  if (failure === undefined) return { clipboard, dismissedDialogs };
  const error =
    failure instanceof CommandError
      ? failure
      : tab.isClosed
        ? new CommandError("tab_gone", `${tab.id} closed during the paste`, "run `patchrome open <url>`")
        : new CommandError("bad_args", failure instanceof Error ? failure.message : "the paste failed");
  throw new CommandError(error.code, `${error.message}; ${describeClipboard(clipboard)}`, error.hint);
}

export function describeClipboard(clipboard: ClipboardAfter): string {
  switch (clipboard.kind) {
    case "restored":
      return "clipboard restored";
    case "newer_copy_kept":
      return "something else was copied meanwhile, and that copy stays on the clipboard";
    case "not_restored":
      return `the clipboard could not be restored, tell the user: ${clipboard.reason}`;
  }
}

async function pressPaste(tab: Tab, cdp: CDPSession, limitMs: number, dismissedDialogs: string[]): Promise<void> {
  const { page } = tab;
  const tooSlow = () => new CommandError("timeout", "the page did not take a key in time; nothing was pasted");
  try {
    await settleWithin(page.keyboard.down("ControlOrMeta"), keyLimitMs, tooSlow);
    const key = {
      key: "v",
      code: "KeyV",
      windowsVirtualKeyCode: 86,
      modifiers: process.platform === "darwin" ? metaModifier : controlModifier,
    };
    const taken = cdp.send("Input.dispatchKeyEvent", { ...key, type: "rawKeyDown", commands: ["paste"] });
    await untilTaken(tab, cdp, taken, limitMs, dismissedDialogs);
    await settleWithin(cdp.send("Input.dispatchKeyEvent", { ...key, type: "keyUp" }), keyLimitMs, tooSlow);
  } finally {
    // A modifier left down would change every later key on this tab.
    if (!tab.isClosed)
      await settleWithin(page.keyboard.up("ControlOrMeta"), keyLimitMs, tooSlow).catch(() => undefined);
  }
}

const controlModifier = 2;
const metaModifier = 4;

async function untilTaken(
  tab: Tab,
  cdp: CDPSession,
  taken: Promise<unknown>,
  limitMs: number,
  dismissedDialogs: string[],
): Promise<void> {
  const key = { isTaken: false };
  const settled = taken.then(
    () => {
      key.isTaken = true;
    },
    (err: unknown) => {
      key.isTaken = true;
      throw err;
    },
  );
  settled.catch(() => undefined);
  const closed = new Promise<never>((_, reject) => {
    tab.page.once("close", () =>
      reject(new CommandError("tab_gone", `${tab.id} closed during the paste`, "run `patchrome open <url>`")),
    );
  });
  closed.catch(() => undefined);
  // The page waits inside its dialog with the paste still ahead of it.
  const answerDialog = () => {
    const dialog = tab.openDialog;
    if (dialog === undefined) return;
    dismissedDialogs.push(describeDialog(dialog));
    tab.openDialog = undefined;
    dialog.dismiss().catch(() => undefined);
  };
  const stopListening = tab.onDialogOpened(() => setImmediate(answerDialog));
  try {
    const inTime = await settleWithin(Promise.race([settled, closed]), limitMs, () => new Expired()).then(
      () => true,
      (err: unknown) => {
        if (err instanceof Expired) return false;
        throw err;
      },
    );
    if (inTime) return;
    const targets = [cdp, ...(await frameSessions(tab.page))];
    const giveUpAtMs = Date.now() + stuckScriptLimitMs;
    while (!key.isTaken && !tab.isClosed && Date.now() < giveUpAtMs) {
      for (const target of targets) target.send("Runtime.terminateExecution").catch(() => undefined);
      await Promise.race([settled, closed, pause(stopScriptEveryMs)]);
    }
    if (key.isTaken)
      throw new CommandError(
        "timeout",
        `the page was busy for ${limitMs} ms while it took the paste, so its script was stopped`,
        "check with `patchrome snapshot` or `screenshot` what arrived, and reload the page if it misbehaves",
      );
    // Nothing else keeps a page that does not answer from pasting later, with the person's copy on the clipboard.
    for (const target of targets) target.send("Page.crash").catch(() => undefined);
    await settleWithin(tab.page.close(), closeLimitMs, () => new Expired()).catch(() => undefined);
    throw new CommandError(
      "tab_gone",
      `${tab.id} stopped answering while it took the paste, so it was closed`,
      "run `patchrome open <url>`",
    );
  } finally {
    stopListening();
  }
}

class Expired extends Error {}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// A frame from another site runs in a process of its own, and the focus may be in there. One that shares the page's
// process has no session of its own.
async function frameSessions(page: Page): Promise<CDPSession[]> {
  const opened = await Promise.all(
    page
      .frames()
      .slice(1)
      .map((frame) =>
        settleWithin(page.context().newCDPSession(frame), closeLimitMs, () => new Expired()).catch(() => undefined),
      ),
  );
  return opened.filter((session) => session !== undefined);
}
