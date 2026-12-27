import { setTimeout as sleep } from "node:timers/promises";
import { createHash } from "node:crypto";
import { isNamedPipe, removeSocketFile, restrictSocketFileToOwner } from "./paths.ts";
import { createServer, type Server } from "node:http";
import { connect, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { settleWithin } from "./deadline.ts";
import type { HandoffAnswer, HandoffRequest } from "./handoffs.ts";
import { CommandError } from "./protocol.ts";
import type { TabGroupColor, TabGroupSummary } from "./tab-groups.ts";

// A personal profile's Chrome is the person's own, running without a debugging pipe. The patchrome extension
// reaches its tabs through chrome.debugger, which only knows tabs. This relay gives Patchright the browser-level
// CDP endpoint it expects: it answers the browser-level methods itself and forwards the rest to the extension.

interface TargetInfo {
  targetId: string;
  type: string;
  title: string;
  url: string;
  attached: boolean;
  [field: string]: unknown;
}

interface CdpRequest {
  id: number;
  method: string;
  params?: Record<string, unknown>;
  sessionId?: string;
}

type ExtensionMessage =
  | { id: number; value?: unknown; error?: string; code?: string; kind?: undefined }
  | { kind: "event"; tabId: number; sessionId?: string; method: string; params: Record<string, unknown> }
  | { kind: "detached"; tabId: number; reason: string }
  | { kind: "tabOpened"; tabId: number; targetInfo: TargetInfo }
  | { kind: "refused"; reason: string };

type ExtensionRequest =
  | { kind: "hello" }
  | { kind: "openTab" }
  | { kind: "closeTab" | "raiseTab"; tabId: number }
  | { kind: "command"; tabId: number; sessionId?: string; method: string; params?: Record<string, unknown> }
  | { kind: "groupTabs"; tabIds: number[]; title: string; color: TabGroupColor }
  | { kind: "describeTabGroups"; tabIds: number[] }
  | { kind: "listTabs"; scope: PersonTabScope }
  | { kind: "adoptTab"; tabId: number; session: string; approvalWaitMs: number }
  | { kind: "releaseTab"; tabId: number }
  | ({ kind: "askForHandoff"; tabId: number } & HandoffRequest)
  | { kind: "letGoOfEveryTab" };

export const personTabScopes = ["open", "shared"] as const;
export type PersonTabScope = (typeof personTabScopes)[number];

// A tab the person opened in their own Chrome.
export interface PersonTab {
  tabId: number;
  title: string;
  url: string;
  isShared: boolean;
  isAdopted: boolean;
}

// The refusals the extension names itself; any other failure is Chrome's and keeps its own text.
const extensionRefusalCodes = ["adopt_denied", "bad_args", "setup_required", "tab_gone"] as const;
type ExtensionRefusalCode = (typeof extensionRefusalCodes)[number];

function isExtensionRefusalCode(code: string | undefined): code is ExtensionRefusalCode {
  return (extensionRefusalCodes as readonly (string | undefined)[]).includes(code);
}

const webSocketAcceptSuffix = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const helloTimeoutMs = 5_000;
// Patchright sees a tab's own session under this prefix; sessions of a tab's iframes and workers keep Chrome's ids.
const tabSessionPrefix = "tab-";
const browserSessionPrefix = "browser-";
const tabAliasPrefix = "alias-";
const browserTargetInfo: TargetInfo = {
  targetId: "patchrome-relay",
  type: "browser",
  title: "",
  url: "",
  attached: true,
};

async function connectToBridge(path: string): Promise<Socket> {
  const pollMs = 200;
  const takeoverMs = 2000;
  for (let waitedMs = 0; waitedMs <= takeoverMs; waitedMs += pollMs) {
    if (waitedMs > 0) await sleep(pollMs);
    const bridge = connect(path);
    const connected = await new Promise<boolean>((done) => {
      bridge.once("connect", () => done(true));
      bridge.once("error", () => done(false));
    });
    if (connected) return bridge;
  }
  throw new CommandError(
    "setup_required",
    `the Chrome bridge stopped accepting connections at ${path}`,
    extensionSetupHint,
  );
}

const extensionSetupHint = "click Reload on the patchrome card in chrome://extensions";

export class CdpRelay {
  #bridge: Socket;
  #endpoint: Server | undefined;
  #endpointSocketPath: string;
  #patchright: Duplex | undefined;
  #nextRequestId = 1;
  #waiting = new Map<number, { done: (value: unknown) => void; fail: (err: Error) => void }>();
  #targetInfoByTab = new Map<number, TargetInfo>();
  #tabByChildSession = new Map<string, number>();
  #tabByAlias = new Map<string, number>();
  #nextSessionNumber = 1;
  #closedListeners: Array<() => void> = [];
  #isClosed = false;
  #userAgent = "";
  #lastRefusal: CommandError | undefined;

  private constructor(bridge: Socket, endpointSocketPath: string) {
    this.#bridge = bridge;
    this.#endpointSocketPath = endpointSocketPath;
  }

  static async start({
    bridgeSocketPath,
    endpointSocketPath,
  }: {
    bridgeSocketPath: string;
    endpointSocketPath: string;
  }): Promise<CdpRelay> {
    // A standby checks the ownership lock once a second.
    const bridge = await connectToBridge(bridgeSocketPath);
    const relay = new CdpRelay(bridge, endpointSocketPath);
    relay.#readBridge();
    try {
      const hello = (await settleWithin(
        relay.#ask({ kind: "hello" }),
        helloTimeoutMs,
        () =>
          new CommandError(
            "setup_required",
            `the patchrome extension did not answer within ${helloTimeoutMs} ms`,
            "reload the patchrome extension in chrome://extensions",
          ),
      )) as { userAgent: string };
      relay.#userAgent = hello.userAgent;
      await relay.#listen();
    } catch (err) {
      relay.close();
      throw err;
    }
    return relay;
  }

  // A unix socket, so no TCP port opens. The path after the colon is what the WebSocket upgrade asks for.
  // A named pipe goes in with no `//`, which would make the URL parser read `\\.` as a host and drop the dot.
  endpointUrl(): string {
    const socket = isNamedPipe(this.#endpointSocketPath) ? this.#endpointSocketPath : `//${this.#endpointSocketPath}`;
    return `ws+unix:${socket}:/devtools/browser/patchrome-relay`;
  }

  // Patchright turns a refused CDP call into its own protocol error, which drops the refusal's code and hint.
  // The caller that just saw a Patchright call fail asks here for the refusal behind it.
  takeRefusal(): CommandError | undefined {
    const refusal = this.#lastRefusal;
    this.#lastRefusal = undefined;
    return refusal;
  }

  async raiseTab(targetId: string): Promise<void> {
    await this.#ask({ kind: "raiseTab", tabId: this.#tabOfTarget(targetId) });
  }

  async groupTabs(targetIds: string[], title: string, color: TabGroupColor): Promise<void> {
    await this.#ask({ kind: "groupTabs", tabIds: targetIds.map((id) => this.#tabOfTarget(id)), title, color });
  }

  async describeTabGroups(targetIds: string[]): Promise<TabGroupSummary[]> {
    const tabIds = targetIds.map((id) => this.#tabOfTarget(id));
    return (await this.#ask({ kind: "describeTabGroups", tabIds })) as TabGroupSummary[];
  }

  // Closes the tabs patchrome opened and hands the person's tabs back.
  async letGoOfEveryTab(): Promise<void> {
    await this.#ask({ kind: "letGoOfEveryTab" });
  }

  async listPersonTabs(scope: PersonTabScope): Promise<PersonTab[]> {
    return (await this.#ask({ kind: "listTabs", scope })) as PersonTab[];
  }

  // Resolves once the person allowed it and Chrome attached the tab, with the target id Patchright will see.
  async adoptTab(tabId: number, session: string, approvalWaitMs: number): Promise<string> {
    const { targetInfo } = (await this.#ask({ kind: "adoptTab", tabId, session, approvalWaitMs })) as {
      targetInfo: TargetInfo;
    };
    this.#announceTab(tabId, targetInfo);
    return targetInfo.targetId;
  }

  // Detaches a tab the person owns and leaves it open.
  async releaseTab(targetId: string): Promise<void> {
    await this.#ask({ kind: "releaseTab", tabId: this.#tabOfTarget(targetId) });
  }

  // Settles when the person answers in the extension's window, which can take hours.
  async askForHandoff(targetId: string, request: HandoffRequest): Promise<HandoffAnswer> {
    try {
      return (await this.#ask({
        kind: "askForHandoff",
        tabId: this.#tabOfTarget(targetId),
        ...request,
      })) as HandoffAnswer;
    } catch (err) {
      // An extension from before this message answers that it does not know the kind.
      if (err instanceof Error && err.message.startsWith("unknown kind"))
        throw new CommandError(
          "setup_required",
          "the patchrome extension in Chrome is too old for a handoff",
          "run `patchrome extension update`",
        );
      throw err;
    }
  }

  async isAnswering(timeoutMs: number): Promise<boolean> {
    try {
      await settleWithin(this.#ask({ kind: "hello" }), timeoutMs, () => new Error(`no answer within ${timeoutMs} ms`));
      return true;
    } catch {
      return false;
    }
  }

  // Fires when Chrome quits, the extension is turned off, or the bridge ends.
  onClosed(listener: () => void): void {
    if (this.#isClosed) listener();
    else this.#closedListeners.push(listener);
  }

  close(): void {
    if (this.#isClosed) return;
    this.#isClosed = true;
    this.#bridge.destroy();
    this.#patchright?.destroy();
    this.#endpoint?.close();
    void removeSocketFile(this.#endpointSocketPath);
    for (const { fail } of this.#waiting.values()) fail(new Error("the patchrome extension disconnected"));
    this.#waiting.clear();
    for (const listener of this.#closedListeners) listener();
  }

  #tabOfTarget(targetId: string): number {
    for (const [tabId, targetInfo] of this.#targetInfoByTab) if (targetInfo.targetId === targetId) return tabId;
    throw new CommandError("tab_gone", `Chrome no longer has a tab for target ${targetId}`);
  }

  #ask(request: ExtensionRequest): Promise<unknown> {
    return new Promise((done, fail) => {
      if (this.#isClosed) return fail(new Error("the patchrome extension disconnected"));
      const id = this.#nextRequestId++;
      this.#waiting.set(id, { done, fail });
      this.#bridge.write(`${JSON.stringify({ id, ...request })}\n`);
    });
  }

  #readBridge(): void {
    let unread = "";
    this.#bridge.setEncoding("utf8");
    this.#bridge.on("data", (chunk: string) => {
      unread += chunk;
      let newlineAt: number;
      while ((newlineAt = unread.indexOf("\n")) !== -1) {
        this.#fromExtension(JSON.parse(unread.slice(0, newlineAt)) as ExtensionMessage);
        unread = unread.slice(newlineAt + 1);
      }
    });
    this.#bridge.on("error", () => {});
    this.#bridge.on("close", () => this.close());
  }

  #fromExtension(message: ExtensionMessage): void {
    if (message.kind === undefined) {
      const request = this.#waiting.get(message.id);
      this.#waiting.delete(message.id);
      if (message.error === undefined) request?.done(message.value);
      else if (isExtensionRefusalCode(message.code)) request?.fail(new CommandError(message.code, message.error));
      else request?.fail(new Error(message.error));
      return;
    }
    switch (message.kind) {
      case "event":
        if (message.method === "Target.attachedToTarget")
          this.#tabByChildSession.set(stringParam(message.params, "sessionId"), message.tabId);
        if (message.method === "Target.detachedFromTarget")
          this.#tabByChildSession.delete(stringParam(message.params, "sessionId"));
        this.#toPatchright({
          method: message.method,
          params: message.params,
          sessionId: message.sessionId ?? `${tabSessionPrefix}${message.tabId}`,
        });
        return;
      case "tabOpened":
        this.#announceTab(message.tabId, message.targetInfo);
        return;
      case "detached": {
        const targetInfo = this.#targetInfoByTab.get(message.tabId);
        if (targetInfo === undefined) return;
        this.#targetInfoByTab.delete(message.tabId);
        for (const sessions of [this.#tabByChildSession, this.#tabByAlias])
          for (const [sessionId, tabId] of sessions) if (tabId === message.tabId) sessions.delete(sessionId);
        this.#toPatchright({
          method: "Target.detachedFromTarget",
          params: { sessionId: `${tabSessionPrefix}${message.tabId}`, targetId: targetInfo.targetId },
        });
        return;
      }
      case "refused":
        for (const { fail } of this.#waiting.values())
          fail(new CommandError("setup_required", message.reason, "stop the other patchrome daemon first"));
        this.#waiting.clear();
        return;
    }
  }

  #announceTab(tabId: number, targetInfo: TargetInfo): void {
    this.#targetInfoByTab.set(tabId, targetInfo);
    this.#toPatchright({
      method: "Target.attachedToTarget",
      params: {
        sessionId: `${tabSessionPrefix}${tabId}`,
        targetInfo: { ...targetInfo, attached: true },
        waitingForDebugger: false,
      },
    });
  }

  async #browserLevel(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "Browser.getVersion": {
        const chromeVersion = /Chrome\/([\d.]+)/.exec(this.#userAgent)?.[1] ?? "0";
        return {
          protocolVersion: "1.3",
          product: `Chrome/${chromeVersion}`,
          revision: "",
          userAgent: this.#userAgent,
          jsVersion: "",
        };
      }
      case "Target.setAutoAttach":
      case "Target.setDiscoverTargets":
      case "Browser.setDownloadBehavior":
        return {};
      case "Target.getTargetInfo": {
        if (params.targetId === undefined) return { targetInfo: browserTargetInfo };
        return { targetInfo: this.#targetInfoByTab.get(this.#tabOfTarget(stringParam(params, "targetId"))) };
      }
      case "Target.createTarget": {
        if (params.browserContextId !== undefined)
          throw new Error("a personal profile has one cookie jar: isolated contexts need Chrome's debugging pipe");
        const { tabId, targetInfo } = (await this.#ask({ kind: "openTab" })) as {
          tabId: number;
          targetInfo: TargetInfo;
        };
        // Patchright looks the page up by targetId as soon as createTarget answers, so the event goes first.
        this.#announceTab(tabId, targetInfo);
        return { targetId: targetInfo.targetId };
      }
      case "Target.closeTarget":
        await this.#ask({ kind: "closeTab", tabId: this.#tabOfTarget(stringParam(params, "targetId")) });
        return { success: true };
      case "Target.attachToBrowserTarget":
        return { sessionId: `${browserSessionPrefix}${this.#nextSessionNumber++}` };
      // chrome.debugger gives one session per tab, so a second session on a tab is a second name for the first.
      // Events go to the first name only.
      case "Target.attachToTarget": {
        const sessionId = `${tabAliasPrefix}${this.#nextSessionNumber++}`;
        this.#tabByAlias.set(sessionId, this.#tabOfTarget(stringParam(params, "targetId")));
        return { sessionId };
      }
      case "Target.detachFromTarget":
        this.#tabByAlias.delete(stringParam(params, "sessionId"));
        return {};
    }
    throw new Error(`the patchrome relay has no answer for browser-level ${method} in a personal profile`);
  }

  async #answerPatchright({ id, method, params = {}, sessionId }: CdpRequest): Promise<void> {
    const session = sessionId === undefined ? {} : { sessionId };
    try {
      this.#toPatchright({ id, result: await this.#resultFor(method, params, sessionId), ...session });
    } catch (err) {
      if (err instanceof CommandError) this.#lastRefusal = err;
      this.#toPatchright({
        id,
        error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
        ...session,
      });
    }
  }

  #resultFor(method: string, params: Record<string, unknown>, sessionId: string | undefined): Promise<unknown> {
    if (sessionId === undefined || sessionId.startsWith(browserSessionPrefix))
      return this.#browserLevel(method, params);
    if (sessionId.startsWith(tabSessionPrefix))
      return this.#ask({ kind: "command", tabId: Number(sessionId.slice(tabSessionPrefix.length)), method, params });
    const aliasedTabId = this.#tabByAlias.get(sessionId);
    if (aliasedTabId !== undefined) return this.#ask({ kind: "command", tabId: aliasedTabId, method, params });
    const tabId = this.#tabByChildSession.get(sessionId);
    if (tabId === undefined) return Promise.reject(new Error(`no tab for session ${sessionId}`));
    return this.#ask({ kind: "command", tabId, sessionId, method, params });
  }

  #toPatchright(message: Record<string, unknown>): void {
    this.#patchright?.write(webSocketFrame(0x1, Buffer.from(JSON.stringify(message))));
  }

  // A WebSocket server for the one client, Patchright, with what CDP needs: text frames, fragments, ping, close.
  async #listen(): Promise<void> {
    await removeSocketFile(this.#endpointSocketPath);
    if (this.#isClosed) throw new Error("the patchrome extension disconnected");
    const endpoint = createServer();
    this.#endpoint = endpoint;
    endpoint.on("upgrade", (request, socket) => {
      if (this.#patchright !== undefined) return void socket.destroy();
      const accept = createHash("sha1")
        .update(`${request.headers["sec-websocket-key"]}${webSocketAcceptSuffix}`)
        .digest("base64");
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      this.#patchright = socket;
      readWebSocket(socket, (text) => void this.#answerPatchright(JSON.parse(text) as CdpRequest));
      socket.on("error", () => {});
      socket.on("close", () => {
        this.#patchright = undefined;
      });
    });
    await new Promise<void>((done, fail) => {
      endpoint.once("error", fail);
      endpoint.listen(this.#endpointSocketPath, done);
    });
    await restrictSocketFileToOwner(this.#endpointSocketPath);
    if (this.#isClosed) {
      endpoint.close();
      throw new Error("the patchrome extension disconnected");
    }
  }
}

function stringParam(params: Record<string, unknown>, name: string): string {
  const value = params[name];
  if (typeof value !== "string") throw new Error(`${name} must be a string`);
  return value;
}

function webSocketFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer;
  if (payload.length < 126) header = Buffer.from([0x80 | opcode, payload.length]);
  else if (payload.length < 65536)
    header = Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255]);
  else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

function readWebSocket(socket: Duplex, onText: (text: string) => void): void {
  let unread = Buffer.alloc(0);
  let fragments: Buffer[] = [];
  socket.on("data", (chunk: Buffer) => {
    unread = Buffer.concat([unread, chunk]);
    for (;;) {
      if (unread.length < 2) return;
      const first = unread[0] ?? 0;
      let length = (unread[1] ?? 0) & 0x7f;
      let offset = 2;
      if (length === 126) {
        if (unread.length < 4) return;
        length = unread.readUInt16BE(2);
        offset = 4;
      } else if (length === 127) {
        if (unread.length < 10) return;
        length = Number(unread.readBigUInt64BE(2));
        offset = 10;
      }
      // A client always masks its frames.
      if (unread.length < offset + 4 + length) return;
      const mask = unread.subarray(offset, offset + 4);
      const payload = Buffer.from(unread.subarray(offset + 4, offset + 4 + length));
      for (let i = 0; i < payload.length; i++) payload[i] = (payload[i] ?? 0) ^ (mask[i & 3] ?? 0);
      unread = unread.subarray(offset + 4 + length);
      const opcode = first & 0x0f;
      if (opcode === 0x8) return void socket.end(webSocketFrame(0x8, Buffer.alloc(0)));
      if (opcode === 0x9) {
        socket.write(webSocketFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) continue;
      fragments.push(payload);
      if ((first & 0x80) === 0) continue;
      const text = Buffer.concat(fragments).toString();
      fragments = [];
      onText(text);
    }
  });
}
