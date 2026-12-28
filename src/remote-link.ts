import { answerFromRemoteSchema, type RemoteTab, type RequestToRemote, type TabUpdate } from "./remote-protocol.ts";
import { RemoteConnection } from "./remote-ssh.ts";

const listTimeoutMs = 15_000;
// A list alone keeps the connection this long, so picking a tab from it does not connect again.
const unusedCloseMs = 60_000;

export interface ViewListener {
  onUpdate(update: TabUpdate): void;
  onEnded(reason: string): void;
}

// One ssh connection to the patchrome on another machine. It opens when something is asked, and closes by itself
// once no tab of that machine is open here.
export class RemoteLink {
  readonly #machine: string;
  readonly #env: NodeJS.ProcessEnv;
  #connection: RemoteConnection | undefined;
  #isGreeted = false;
  #connecting: Promise<void> | undefined;
  #lists = new Map<number, { resolve: (list: RemoteList) => void; reject: (err: Error) => void }>();
  #views = new Map<string, ViewListener>();
  #nextListId = 1;
  #unusedTimer: NodeJS.Timeout | undefined;

  constructor(machine: string, env: NodeJS.ProcessEnv) {
    this.#machine = machine;
    this.#env = env;
  }

  get isConnected(): boolean {
    return this.#isGreeted;
  }

  async listTabs(): Promise<RemoteList> {
    await this.#connect();
    const id = this.#nextListId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#lists.delete(id);
        reject(new Error(`${this.#machine} did not answer`));
      }, listTimeoutMs);
      this.#lists.set(id, {
        resolve: (list) => {
          clearTimeout(timer);
          resolve(list);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.#say({ kind: "list", id });
      this.#closeOnceUnused();
    });
  }

  async openView(
    viewId: string,
    { profile, session, tab }: Pick<RemoteTab, "profile" | "session" | "tab">,
    listener: ViewListener,
  ): Promise<void> {
    await this.#connect();
    this.#views.set(viewId, listener);
    clearTimeout(this.#unusedTimer);
    this.#say({ kind: "view", viewId, profile, session, tab });
  }

  send(request: Extract<RequestToRemote, { kind: "input" }>): void {
    if (this.#views.has(request.viewId)) this.#say(request);
  }

  closeView(viewId: string): void {
    if (!this.#views.delete(viewId)) return;
    this.#say({ kind: "close", viewId });
    this.#closeOnceUnused();
  }

  close(): void {
    clearTimeout(this.#unusedTimer);
    this.#connection?.close();
  }

  #closeOnceUnused(): void {
    clearTimeout(this.#unusedTimer);
    if (this.#views.size > 0) return;
    this.#unusedTimer = setTimeout(() => this.close(), unusedCloseMs);
    this.#unusedTimer.unref();
  }

  #say(request: RequestToRemote): void {
    this.#connection?.say(request);
  }

  #connect(): Promise<void> {
    this.#connecting ??= new Promise<void>((resolve, reject) => {
      this.#connection = new RemoteConnection(this.#machine, this.#env, {
        onGreeted: () => {
          this.#isGreeted = true;
          resolve();
        },
        onAnswer: (answer) => this.#hear(answer),
        onEnded: (why) => {
          this.#connection = undefined;
          this.#connecting = undefined;
          this.#isGreeted = false;
          reject(new Error(why));
          for (const { reject: fail } of this.#lists.values()) fail(new Error(why));
          this.#lists.clear();
          const views = [...this.#views.values()];
          this.#views.clear();
          for (const view of views) view.onEnded(why);
        },
      });
    });
    return this.#connecting;
  }

  #hear(raw: unknown): void {
    const parsed = answerFromRemoteSchema.safeParse(raw);
    if (!parsed.success) return;
    const answer = parsed.data;
    switch (answer.kind) {
      case "list":
        this.#lists.get(answer.id)?.resolve({ tabs: answer.tabs, notes: answer.notes });
        this.#lists.delete(answer.id);
        return;
      case "update":
        this.#views.get(answer.viewId)?.onUpdate(answer.update);
        return;
      case "ended": {
        const view = this.#views.get(answer.viewId);
        this.#views.delete(answer.viewId);
        view?.onEnded(answer.reason);
        this.#closeOnceUnused();
      }
    }
  }
}

export interface RemoteList {
  tabs: RemoteTab[];
  notes: string[];
}
