import { setTimeout as sleep } from "node:timers/promises";
import type { Page } from "patchright";
import { z } from "zod";
import type { BrowserEngine } from "./engine.ts";

// Passkeys for a viewed tab live on the person's own machine. While someone views a tab, Chrome gives the requests of
// all its sites to patchrome's extension instead of a window that nobody sees, and the viewer answers them.

export interface PasskeyRequest {
  requestId: number;
  // The site wants to save a new passkey, not to use one.
  isNew: boolean;
  origin: string;
  optionsJson: string;
}

export interface PasskeyAnswerer {
  page: Page;
  lastPressAtMs: number;
  show: (request: PasskeyRequest | undefined) => void;
}

const retryPauseMs = 500;

// Chrome names the asking site only here, in the form a remote desktop client passes on.
const optionsSchema = z.object({
  extensions: z.object({ remoteDesktopClientOverride: z.object({ origin: z.string() }) }),
});

export class RemotePasskeys {
  readonly #engine: BrowserEngine;
  readonly #log: (line: string) => void;
  #answerers = new Set<PasskeyAnswerer>();
  #pending = new Map<number, { request: PasskeyRequest; answerer: PasskeyAnswerer }>();
  #isListening = false;
  #change: Promise<void> = Promise.resolve();

  constructor(engine: BrowserEngine, log: (line: string) => void) {
    this.#engine = engine;
    this.#log = log;
  }

  // Rejects where Chrome cannot hand over its passkey requests, as in a person's own Chrome.
  add(answerer: PasskeyAnswerer): Promise<void> {
    return this.#inTurn(async () => {
      if (this.#answerers.size === 0) await this.#engine.catchPasskeys(true);
      this.#answerers.add(answerer);
      if (!this.#isListening) void this.#listen();
    });
  }

  remove(answerer: PasskeyAnswerer): Promise<void> {
    return this.#inTurn(async () => {
      if (!this.#answerers.delete(answerer)) return;
      for (const [requestId, pending] of this.#pending)
        if (pending.answerer === answerer) await this.#settle(requestId, undefined);
      if (this.#answerers.size === 0) await this.#engine.catchPasskeys(false);
    });
  }

  // Without an answer the site hears what it hears when a person closes the prompt.
  async answer(answerer: PasskeyAnswerer, requestId: number, answerJson: string | undefined): Promise<void> {
    if (this.#pending.get(requestId)?.answerer === answerer) await this.#settle(requestId, answerJson);
  }

  requestIdsOf(answerer: PasskeyAnswerer): number[] {
    return [...this.#pending].filter(([, pending]) => pending.answerer === answerer).map(([requestId]) => requestId);
  }

  #inTurn(change: () => Promise<void>): Promise<void> {
    const done = this.#change.then(change);
    this.#change = done.catch(() => {});
    return done;
  }

  async #settle(requestId: number, answerJson: string | undefined): Promise<void> {
    const pending = this.#pending.get(requestId);
    if (pending === undefined) return;
    this.#pending.delete(requestId);
    pending.answerer.show(undefined);
    // Chrome saves a new passkey only for the tab in front. Using one works from behind.
    if (pending.request.isNew && answerJson !== undefined) await pending.answerer.page.bringToFront().catch(() => {});
    await this.#engine.answerPasskey({ requestId, isNew: pending.request.isNew, answerJson });
  }

  async #listen(): Promise<void> {
    this.#isListening = true;
    while (this.#answerers.size > 0) {
      try {
        const event = await this.#engine.nextPasskeyEvent();
        if (event.kind === "asked") await this.#offer(event);
        else if (event.kind === "canceled") {
          this.#pending.get(event.requestId)?.answerer.show(undefined);
          this.#pending.delete(event.requestId);
        }
      } catch (err) {
        this.#log(`waiting for passkey requests failed: ${String(err).split("\n")[0]}`);
        await sleep(retryPauseMs);
      }
    }
    this.#isListening = false;
  }

  async #offer({
    requestId,
    isNew,
    optionsJson,
  }: {
    requestId: number;
    isNew: boolean;
    optionsJson: string;
  }): Promise<void> {
    const options = optionsSchema.safeParse(JSON.parse(optionsJson));
    const origin = options.data?.extensions.remoteDesktopClientOverride.origin;
    // Chrome does not say which tab asked. A tab that nobody views gets no for an answer at once.
    const [answerer] = [...this.#answerers]
      .filter(({ page }) => page.frames().some((frame) => originOf(frame.url()) === origin))
      .toSorted((one, other) => other.lastPressAtMs - one.lastPressAtMs);
    if (origin === undefined || answerer === undefined)
      return this.#engine.answerPasskey({ requestId, isNew, answerJson: undefined });
    const request = { requestId, isNew, origin, optionsJson };
    this.#pending.set(requestId, { request, answerer });
    answerer.show(request);
  }
}

function originOf(url: string): string | undefined {
  return URL.canParse(url) ? new URL(url).origin : undefined;
}
