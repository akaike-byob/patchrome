import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Cookie, type Page } from "patchright";
import { CdpRelay, type PersonTab, type PersonTabScope } from "./cdp-relay.ts";
import { settleWithin } from "./deadline.ts";
import { chromeUserDataDirFrom } from "./chrome-profiles.ts";
import { playwrightCookieOf, type BrowserEngine, type DebuggingEndpoint, type ProxyFailure } from "./engine.ts";
import { bridgeFailure, readExtensionStatus } from "./extension-setup.ts";
import type { HandoffRequest, HandoffWindow } from "./handoffs.ts";
import type { HostPlatform } from "./host-platform.ts";
import type { OriginStorage } from "./origin-storage.ts";
import { isSocketListening } from "./paths.ts";
import { CommandError } from "./protocol.ts";
import type { ProxyRulesForChrome } from "./proxy-rules.ts";
import type { TabGroupColor, TabGroupSummary } from "./tab-groups.ts";

const chromeStartWaitMs = 10_000;
const bridgePollMs = 200;
const adoptedPageWaitMs = 10_000;

// Drives the person's own Chrome through the patchrome extension. It never launches Chrome with flags and never
// ends it: closing the engine closes the tabs patchrome opened and leaves the rest of the browser alone.
export class PersonalChromeEngine implements BrowserEngine {
  #bridgeSocketPath: string;
  #endpointSocketPath: string;
  #hostPlatform: HostPlatform;
  #relay: CdpRelay | undefined;
  #browser: Browser | undefined;
  #context: BrowserContext | undefined;
  #closedListeners: Array<() => void> = [];
  #targetIdByPage = new WeakMap<Page, Promise<string>>();
  #personOwnedPages = new WeakSet<Page>();

  constructor({
    bridgeSocketPath,
    endpointSocketPath,
    hostPlatform,
  }: {
    bridgeSocketPath: string;
    endpointSocketPath: string;
    hostPlatform: HostPlatform;
  }) {
    this.#bridgeSocketPath = bridgeSocketPath;
    this.#endpointSocketPath = endpointSocketPath;
    this.#hostPlatform = hostPlatform;
  }

  async launch(): Promise<void> {
    await this.#waitForBridge();
    const relay = await CdpRelay.start({
      bridgeSocketPath: this.#bridgeSocketPath,
      endpointSocketPath: this.#endpointSocketPath,
    });
    this.#relay = relay;
    relay.onClosed(() => {
      for (const listener of this.#closedListeners) listener();
    });
    try {
      this.#browser = await chromium.connectOverCDP(relay.endpointUrl());
    } catch (err) {
      relay.close();
      throw err;
    }
    const context = this.#browser.contexts()[0];
    if (context === undefined) throw new Error("the relay exposed no browser context");
    this.#context = context;
  }

  // The bridge exists only while Chrome runs with the extension on. A Chrome that is not running is started
  // the way a click on its icon starts it, with no flags.
  async #waitForBridge(): Promise<void> {
    if (await isSocketListening(this.#bridgeSocketPath)) return;
    this.#startChrome();
    for (let waitedMs = 0; waitedMs < chromeStartWaitMs; waitedMs += bridgePollMs) {
      await sleep(bridgePollMs);
      if (await isSocketListening(this.#bridgeSocketPath)) return;
    }
    const status = await readExtensionStatus();
    if (status.runningVersion !== undefined) return;
    const { message, hint } = bridgeFailure(status);
    throw new CommandError("setup_required", message, hint);
  }

  #startChrome(): void {
    switch (this.#hostPlatform) {
      case "macos":
        // -g keeps Chrome behind the app the person is using.
        spawn("open", ["-g", "-a", "Google Chrome"], { stdio: "ignore", detached: true }).unref();
        return;
      case "linux":
        spawn("google-chrome", [], { stdio: "ignore", detached: true })
          .on("error", () => {})
          .unref();
        return;
      case "windows":
        // `start` finds chrome.exe through the App Paths registry key, as the Run box does.
        spawn("cmd.exe", ["/d", "/c", "start", "", "chrome"], { stdio: "ignore", detached: true, windowsHide: true })
          .on("error", () => {})
          .unref();
        return;
      // A daemon inside WSL cannot reach the pipe of a bridge that the Windows Chrome started.
      case "wsl":
      case "unsupported":
        throw new CommandError(
          "setup_required",
          `a personal profile needs macOS, Linux or Windows; this host is ${this.#hostPlatform}`,
          "use the stealth profile here",
        );
    }
  }

  userDataDir(): string {
    return chromeUserDataDirFrom(process.env);
  }

  async importChromeUserDataDir(): Promise<string> {
    throw unsupported("state import", "the profile already holds your logins");
  }

  async makeProfileCopyDir(): Promise<string> {
    throw unsupported("state import", "the profile already holds your logins");
  }

  async readProfileCopy(): Promise<{ cookies: Cookie[]; origins: OriginStorage[] }> {
    throw unsupported("state import", "the profile already holds your logins");
  }

  // The extension opens every tab inactive, so Chrome stays behind the app the person is using.
  async openBackgroundPage(browserContextId?: string): Promise<Page> {
    if (browserContextId !== undefined) throw unsupportedIsolation();
    const relay = this.#requireRelay();
    relay.takeRefusal();
    try {
      return await this.#requireContext().newPage();
    } catch (err) {
      throw relay.takeRefusal() ?? err;
    }
  }

  async openForegroundPage(browserContextId?: string): Promise<Page> {
    const page = await this.openBackgroundPage(browserContextId);
    await this.#requireRelay().raiseTab(await this.#targetIdOf(page));
    return page;
  }

  async closePage(page: Page): Promise<void> {
    if (!this.#personOwnedPages.has(page)) return page.close();
    const closed = new Promise<void>((done) => page.once("close", () => done()));
    await this.#requireRelay().releaseTab(await this.#targetIdOf(page));
    await closed;
  }

  // The extension closes the window itself when the tab closes or is handed back, which is the only other end.
  askForHandoff(page: Page, request: HandoffRequest): HandoffWindow {
    return {
      answer: this.#targetIdOf(page).then((targetId) => this.#requireRelay().askForHandoff(targetId, request)),
      close: async () => {},
    };
  }

  async listPersonTabs(scope: PersonTabScope): Promise<PersonTab[]> {
    return this.#requireRelay().listPersonTabs(scope);
  }

  // The relay announces the tab to Patchright once the person allowed it; the page that appears with the same
  // target id is that tab.
  async adoptPersonTab(chromeTabId: number, session: string, approvalWaitMs: number): Promise<Page> {
    const context = this.#requireContext();
    const adopting = this.#requireRelay().adoptTab(chromeTabId, session, approvalWaitMs);
    let stopWatching = () => {};
    const appeared = new Promise<Page>((found) => {
      const onPage = (page: Page) =>
        void Promise.all([this.#targetIdOf(page), adopting]).then(
          ([pageTargetId, adoptedTargetId]) => {
            if (pageTargetId === adoptedTargetId) found(page);
          },
          () => {},
        );
      context.on("page", onPage);
      stopWatching = () => context.off("page", onPage);
    });
    try {
      await adopting;
      const page = await settleWithin(
        appeared,
        adoptedPageWaitMs,
        () => new Error(`Chrome attached tab ${chromeTabId} but no page appeared within ${adoptedPageWaitMs} ms`),
      );
      this.#personOwnedPages.add(page);
      return page;
    } finally {
      stopWatching();
    }
  }

  // Only the cookies of the URLs named: the jar as a whole holds every login the person has.
  async cookies(urls: string[] | undefined): Promise<Cookie[]> {
    if (urls === undefined) throw unsupported("listing every cookie", "the jar holds every login you have");
    const page = this.#requireContext().pages()[0];
    if (page === undefined)
      throw new CommandError("tab_gone", "reading cookies needs an open tab", "run `patchrome open <url>` first");
    const cdp = await this.openCdpSession(page);
    try {
      return (await cdp.send("Network.getCookies", { urls })).cookies.map(playwrightCookieOf);
    } finally {
      await cdp.detach().catch(() => {});
    }
  }

  async addCookies(): Promise<void> {
    throw unsupported("writing cookies", "it would change your own Chrome's logins");
  }

  async createIsolatedContext(): Promise<string> {
    throw unsupportedIsolation();
  }

  async disposeIsolatedContext(): Promise<void> {
    throw unsupportedIsolation();
  }

  async groupTabs(pages: Page[], title: string, color: TabGroupColor): Promise<void> {
    const targetIds = await Promise.all(pages.map((page) => this.#targetIdOf(page)));
    await this.#requireRelay().groupTabs(targetIds, title, color);
  }

  async describeTabGroups(pages: Page[]): Promise<TabGroupSummary[]> {
    const targetIds = await Promise.all(pages.map((page) => this.#targetIdOf(page)));
    return this.#requireRelay().describeTabGroups(targetIds);
  }

  async applyProxyRules(rules: ProxyRulesForChrome | undefined): Promise<void> {
    if (rules !== undefined) throw unsupported("proxy rules", "they would reroute your own browsing too");
  }

  async recentProxyFailures(): Promise<ProxyFailure[]> {
    return [];
  }

  // Chrome runs on this machine, as this user, so it has this process's time zone.
  async chromeTimeZone(): Promise<string> {
    return Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  debuggingEndpoint(): DebuggingEndpoint | undefined {
    return undefined;
  }

  async openCdpSession(page: Page): Promise<CDPSession> {
    return this.#requireContext().newCDPSession(page);
  }

  // The person's own Chrome gets no hidden pages and no viewer tabs, so its tabs are sent as whole pictures.
  async openVideoPage(): Promise<undefined> {
    return undefined;
  }

  nextRemoteListRequest(): Promise<never> {
    return new Promise(() => {});
  }

  async answerRemoteList(): Promise<void> {}

  async catchPasskeys(): Promise<void> {
    throw unsupported("passing on passkey requests", "your own Chrome answers them itself");
  }

  nextPasskeyEvent(): Promise<never> {
    return new Promise(() => {});
  }

  async answerPasskey(): Promise<void> {}

  async openViewerPage(): Promise<Page> {
    throw unsupported("a viewer tab", "it opens in patchrome's own Chrome");
  }

  async startTrace(): Promise<void> {
    throw unsupported("tracing", "it needs a debug profile");
  }

  async stopTrace(): Promise<void> {
    throw unsupported("tracing", "it needs a debug profile");
  }

  onClosed(listener: () => void): void {
    this.#closedListeners.push(listener);
  }

  async isAnswering(timeoutMs: number): Promise<boolean> {
    return this.#requireRelay().isAnswering(timeoutMs);
  }

  async close(): Promise<void> {
    const relay = this.#relay;
    if (relay === undefined) return;
    this.#relay = undefined;
    this.#context = undefined;
    await relay.letGoOfEveryTab().catch(() => {});
    await this.#browser?.close().catch(() => {});
    relay.close();
  }

  // The extension names tabs by its own ids; the CDP target id is the id both sides share.
  #targetIdOf(page: Page): Promise<string> {
    let targetId = this.#targetIdByPage.get(page);
    if (targetId === undefined) {
      targetId = this.openCdpSession(page).then(async (cdp) => {
        try {
          return (await cdp.send("Target.getTargetInfo")).targetInfo.targetId;
        } finally {
          await cdp.detach().catch(() => {});
        }
      });
      this.#targetIdByPage.set(page, targetId);
    }
    return targetId;
  }

  #requireContext(): BrowserContext {
    if (!this.#context) throw new Error("engine not launched");
    return this.#context;
  }

  #requireRelay(): CdpRelay {
    if (!this.#relay) throw new Error("engine not launched");
    return this.#relay;
  }
}

function unsupported(feature: string, reason: string): CommandError {
  return new CommandError(
    "unsupported_in_personal",
    `${feature} is not available in a personal profile: ${reason}`,
    "use the stealth profile for this",
  );
}

function unsupportedIsolation(): CommandError {
  return unsupported("an isolated session", "the extension cannot create a second cookie jar in your Chrome");
}
