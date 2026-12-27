import { CommandError, type CommandName } from "./protocol.ts";
import type { Tab } from "./sessions.ts";

// A session that waits for a person to do one step in its tab: type a 2FA code, accept a consent screen, check a
// payment. The wait belongs to the session, not to the command that started it, so it outlives a client that ends.

export const handoffAnswers = ["done", "declined"] as const;
export type HandoffAnswer = (typeof handoffAnswers)[number];

// A reason is a line or two for the person, and it travels in the address of the request page.
export const longestHandoffReason = 500;

// The small Chrome window that asks. `answer` settles when the person clicks a button or closes the window.
export interface HandoffWindow {
  answer: Promise<HandoffAnswer>;
  close(): Promise<void>;
}

// What the window shows. `site` is empty for a page without a host, such as about:blank.
export interface HandoffRequest {
  session: string;
  reason: string;
  site: string;
}

export type HandoffOutcome =
  | { kind: "answered"; tabId: string; answer: HandoffAnswer; waitedMs: number }
  | { kind: "tab_closed"; tabId: string }
  | { kind: "failed"; tabId: string; error: unknown }
  | { kind: "expired" }
  | { kind: "caller_gone" };

interface Handoff {
  tabId: string;
  reason: string;
  startedAtMs: number;
  window: HandoffWindow | undefined;
  // Set when the wait ended and no command was there to hear it.
  unreadOutcome: HandoffOutcome | undefined;
  // False until the command that started the wait listens. The window can fail before that.
  isHeard: boolean;
  callers: Set<(outcome: HandoffOutcome) => void>;
}

export class Handoffs {
  #bySession = new Map<string, Handoff>();
  #onSettled: (session: string) => void;
  #log: (line: string) => void;

  constructor({ onSettled, log }: { onSettled: (session: string) => void; log: (line: string) => void }) {
    this.#onSettled = onSettled;
    this.#log = log;
  }

  // The wait starts before the window opens, so nothing the person does is ever recorded.
  async start(tab: Tab, reason: string, openWindow: () => HandoffWindow): Promise<void> {
    const handoff: Handoff = {
      tabId: tab.id,
      reason,
      startedAtMs: Date.now(),
      window: undefined,
      unreadOutcome: undefined,
      isHeard: false,
      callers: new Set(),
    };
    this.#bySession.set(tab.session, handoff);
    const settle = (outcome: HandoffOutcome) => this.#settle(tab.session, handoff, outcome);
    tab.page.once("close", () => settle({ kind: "tab_closed", tabId: tab.id }));
    try {
      await tab.page.bringToFront();
    } catch (err) {
      this.#bySession.delete(tab.session);
      throw err;
    }
    if (!this.#isOpen(tab.session, handoff)) return;
    handoff.window = openWindow();
    handoff.window.answer.then(
      (answer) => settle({ kind: "answered", tabId: tab.id, answer, waitedMs: Date.now() - handoff.startedAtMs }),
      (err: unknown) => settle({ kind: "failed", tabId: tab.id, error: err }),
    );
  }

  has(session: string): boolean {
    return this.#bySession.has(session);
  }

  // True from the start of the wait until the person answers, also while no command waits for the answer.
  isWaiting(session: string): boolean {
    const handoff = this.#bySession.get(session);
    return handoff !== undefined && handoff.unreadOutcome === undefined;
  }

  isAnyWaiting(): boolean {
    return [...this.#bySession.keys()].some((session) => this.isWaiting(session));
  }

  describe(session: string): { tabId: string; reason: string; isAnswered: boolean } | undefined {
    const handoff = this.#bySession.get(session);
    return handoff && { tabId: handoff.tabId, reason: handoff.reason, isAnswered: handoff.unreadOutcome !== undefined };
  }

  // Every caller waiting when the answer comes gets it. With none waiting, the next caller takes it.
  async outcomeFor(
    session: string,
    { timeoutMs, callerGone }: { timeoutMs: number; callerGone: AbortSignal },
  ): Promise<HandoffOutcome> {
    const handoff = this.#bySession.get(session);
    // The session closed, or its tab did, between the caller's look and this one.
    if (handoff === undefined) return { kind: "tab_closed", tabId: "the tab" };
    handoff.isHeard = true;
    if (callerGone.aborted) return { kind: "caller_gone" };
    if (handoff.unreadOutcome !== undefined) {
      this.#bySession.delete(session);
      return handoff.unreadOutcome;
    }
    return new Promise((resolve) => {
      const finish = (outcome: HandoffOutcome) => {
        clearTimeout(expiry);
        callerGone.removeEventListener("abort", leave);
        handoff.callers.delete(finish);
        resolve(outcome);
      };
      const leave = () => finish({ kind: "caller_gone" });
      const expiry = setTimeout(() => finish({ kind: "expired" }), timeoutMs);
      callerGone.addEventListener("abort", leave, { once: true });
      handoff.callers.add(finish);
    });
  }

  // Refuses a command that would see or touch the tab while the person works in it. An answer nobody has read
  // refuses too: an agent that lost its `handoff` command must not carry on past a "Can't do this".
  requireFree(session: string, command: CommandName): void {
    const handoff = this.describe(session);
    if (handoff === undefined || !isHeldBack(command)) return;
    throw new CommandError(
      "handoff_pending",
      handoff.isAnswered
        ? `the person answered the handoff on ${handoff.tabId}, and no command has read the answer yet`
        : `${handoff.tabId} waits for a person: ${handoff.reason}`,
      "run `patchrome handoff` with the same reason again; it joins the open window and prints the answer",
    );
  }

  // The person answered from another machine, so the window that asks here has nothing left to ask.
  answerFor(session: string, tabId: string, answer: HandoffAnswer): void {
    const handoff = this.#bySession.get(session);
    if (handoff?.tabId !== tabId) return;
    const { startedAtMs, window } = handoff;
    this.#settle(session, handoff, { kind: "answered", tabId, answer, waitedMs: Date.now() - startedAtMs });
    void window?.close().catch(() => {});
  }

  // For a session that closes. Its tabs closed before, which settled a running wait.
  forget(session: string): void {
    this.#bySession.delete(session);
  }

  #isOpen(session: string, handoff: Handoff): boolean {
    return this.#bySession.get(session) === handoff && handoff.unreadOutcome === undefined;
  }

  #settle(session: string, handoff: Handoff, outcome: HandoffOutcome): void {
    if (!this.#isOpen(session, handoff)) return;
    this.#log(`${session} handoff on ${handoff.tabId} ended: ${describeOutcome(outcome)}`);
    // An answer waits for its reader, and any end waits for the command that started the handoff. After that, a
    // closed tab or a failed window shows in the next command by itself.
    const isKept = handoff.callers.size === 0 && (outcome.kind === "answered" || !handoff.isHeard);
    if (isKept) handoff.unreadOutcome = outcome;
    else this.#bySession.delete(session);
    for (const tell of handoff.callers) tell(outcome);
    if (outcome.kind !== "answered")
      void handoff.window
        ?.close()
        .catch((err: unknown) => this.#log(`${session} handoff window did not close: ${String(err).split("\n")[0]}`));
    this.#onSettled(session);
  }
}

function describeOutcome(outcome: HandoffOutcome): string {
  switch (outcome.kind) {
    case "answered":
      return `${outcome.answer} after ${outcome.waitedMs} ms`;
    case "failed":
      return `failed, ${String(outcome.error).split("\n")[0]}`;
    case "tab_closed":
    case "expired":
    case "caller_gone":
      return outcome.kind.replace("_", " ");
  }
}

// What still works while a person has the tab: `handoff` itself, and commands that read or change only what the
// daemon keeps.
function isHeldBack(command: CommandName): boolean {
  switch (command) {
    case "handoff":
    case "tabs":
    case "session":
    case "sessions":
    case "session-close":
    case "session-label":
    case "daemon-status":
    case "daemon-stop":
    case "network-list":
    case "route-list":
    case "proxy-add":
    case "proxy-remove":
    case "proxy-list":
    case "proxy-rule-add":
    case "proxy-rule-remove":
    case "proxy-rule-list":
    case "proxy-test":
    case "proxy-clear":
    // The person may do the step from another machine.
    case "remote-tabs":
    case "remote-view":
    case "remote-input":
      return false;
    case "open":
    case "switch":
    case "close":
    case "adopt":
    case "release":
    case "goto":
    case "reload":
    case "snapshot":
    case "click":
    case "hover":
    case "drag":
    case "scroll":
    case "fill":
    case "select":
    case "upload":
    case "download":
    case "press":
    case "type":
    case "paste":
    case "dialog":
    case "challenge":
    case "screenshot":
    case "text":
    case "eval":
    case "extract":
    case "wait":
    case "watch":
    case "network-get":
    case "network-har-start":
    case "network-har-stop":
    case "route-block":
    case "route-mock":
    case "route-clear":
    case "login":
    case "cookies":
    case "state-save":
    case "state-load":
    case "state-import":
    case "state-export":
    case "console":
    case "errors":
    case "trace-start":
    case "trace-stop":
    case "cdp":
    case "cdp-help":
    case "devtools-url":
      return true;
  }
}
