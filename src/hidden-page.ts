import type { CDPSession } from "patchright";

type EventParams = Record<string, unknown>;

// A page of patchrome's own, with no tab and no window, which lives as long as the CDP session that made it.
// Patchright does not list such pages, so this speaks CDP to it through the browser's own session.
export class HiddenPage {
  readonly #browserCdp: CDPSession;
  readonly #targetId: string;
  readonly #sessionId: string;
  #nextId = 1;
  #pending = new Map<number, { resolve: (answer: unknown) => void; reject: (err: Error) => void }>();
  #listeners = new Map<string, (params: EventParams) => void>();
  #isClosed = false;

  static async open(browserCdp: CDPSession, url: string): Promise<HiddenPage> {
    const { targetId } = await browserCdp.send("Target.createTarget", { url, hidden: true });
    try {
      const { sessionId } = await browserCdp.send("Target.attachToTarget", { targetId, flatten: false });
      return new HiddenPage(browserCdp, targetId, sessionId);
    } catch (err) {
      await browserCdp.send("Target.closeTarget", { targetId }).catch(() => {});
      throw err;
    }
  }

  private constructor(browserCdp: CDPSession, targetId: string, sessionId: string) {
    this.#browserCdp = browserCdp;
    this.#targetId = targetId;
    this.#sessionId = sessionId;
    browserCdp.on("Target.receivedMessageFromTarget", this.#receive);
    browserCdp.on("Target.detachedFromTarget", this.#noteDetached);
  }

  // One listener per event.
  on(event: string, listener: (params: EventParams) => void): void {
    this.#listeners.set(event, listener);
  }

  send(method: string, params: EventParams = {}): Promise<unknown> {
    if (this.#isClosed) return Promise.reject(new Error(`${method}: the hidden page is closed`));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#browserCdp
        .send("Target.sendMessageToTarget", {
          sessionId: this.#sessionId,
          message: JSON.stringify({ id, method, params }),
        })
        .catch((err: unknown) => {
          this.#pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        });
    });
  }

  async evaluate(expression: string): Promise<unknown> {
    const answer = (await this.send("Runtime.evaluate", { expression, returnByValue: true })) as {
      result: { value?: unknown };
      exceptionDetails?: { text: string; exception?: { description?: string } };
    };
    if (answer.exceptionDetails !== undefined)
      throw new Error(answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text);
    return answer.result.value;
  }

  async close(): Promise<void> {
    if (this.#isClosed) return;
    this.#end();
    await this.#browserCdp.send("Target.closeTarget", { targetId: this.#targetId }).catch(() => {});
  }

  #end(): void {
    this.#isClosed = true;
    this.#browserCdp.off("Target.receivedMessageFromTarget", this.#receive);
    this.#browserCdp.off("Target.detachedFromTarget", this.#noteDetached);
    for (const { reject } of this.#pending.values()) reject(new Error("the hidden page is closed"));
    this.#pending.clear();
  }

  #noteDetached = ({ sessionId }: { sessionId: string }): void => {
    if (sessionId === this.#sessionId) this.#end();
  };

  #receive = ({ sessionId, message }: { sessionId: string; message: string }): void => {
    if (sessionId !== this.#sessionId) return;
    const parsed = JSON.parse(message) as {
      id?: number;
      result?: unknown;
      error?: { message: string };
      method?: string;
      params?: EventParams;
    };
    if (parsed.method === "Inspector.targetCrashed") return void this.close();
    if (parsed.id === undefined) {
      this.#listeners.get(parsed.method ?? "")?.(parsed.params ?? {});
      return;
    }
    const pending = this.#pending.get(parsed.id);
    this.#pending.delete(parsed.id);
    if (parsed.error === undefined) pending?.resolve(parsed.result);
    else pending?.reject(new Error(parsed.error.message));
  };
}
