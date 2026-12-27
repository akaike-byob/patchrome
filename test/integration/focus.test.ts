import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "patchright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isTestHeadlessFrom } from "../../src/paths.ts";
import {
  chromeBrowserPidsFor,
  makeHome,
  makeTestChrome,
  runCli,
  startFixtureServer,
  stopDaemon,
  type FixtureServer,
} from "./helpers.ts";

// Prints the pid and time of each app that takes the front.
const frontWatchScript = `
ObjC.import("AppKit");
function run() {
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const say = (app) => output.writeData($(app.processIdentifier + " " + Date.now() + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  ObjC.registerSubclass({ name: "FrontWatch", methods: { "activated:": { types: ["void", ["id"]],
    implementation: (note) => say(note.userInfo.objectForKey("NSWorkspaceApplicationKey")) } } });
  const workspace = $.NSWorkspace.sharedWorkspace;
  workspace.notificationCenter.addObserverSelectorNameObject($.FrontWatch.alloc.init, "activated:", "NSWorkspaceDidActivateApplicationNotification", $());
  say(workspace.frontmostApplication);
  $.NSRunLoop.currentRunLoop.run;
}`;

const personsApp = "com.apple.TextEdit";
// Long enough for every look the guard takes after it gave the front back.
const settleMs = 1_500;

function frontBundleId(): string | undefined {
  return execFileSync("/bin/zsh", ["-c", "lsappinfo info -only bundleid $(lsappinfo front)"], {
    encoding: "utf8",
  }).match(/="([^"]+)"/)?.[1];
}

async function until(isMet: () => boolean, failure: string): Promise<void> {
  const deadlineMs = Date.now() + 15_000;
  while (!isMet()) {
    if (Date.now() > deadlineMs) throw new Error(failure);
    await sleep(50);
  }
}

async function bringPersonsAppForward(): Promise<void> {
  execFileSync("open", ["-b", personsApp]);
  await until(() => frontBundleId() === personsApp, `${personsApp} did not come forward`);
}

describe.skipIf(process.platform !== "darwin" || isTestHeadlessFrom(process.env))("Chrome stays behind", () => {
  let fixture: FixtureServer;
  let watch: ChildProcess;
  const fronts: Array<{ pid: number; atMs: number }> = [];
  const home = makeHome("focus");

  // How long Chrome held the front each time it took it since sinceMs.
  const chromeFrontMs = (sinceMs: number): number[] => {
    const chromePids = chromeBrowserPidsFor(home);
    return fronts.flatMap(({ pid, atMs }, index) =>
      atMs >= sinceMs && chromePids.includes(pid) ? [(fronts[index + 1]?.atMs ?? Date.now()) - atMs] : [],
    );
  };

  beforeAll(async () => {
    fixture = await startFixtureServer();
    const watcher = spawn("/usr/bin/osascript", ["-l", "JavaScript", "-e", frontWatchScript]);
    watch = watcher;
    createInterface({ input: watcher.stdout }).on("line", (line) => {
      const [pid, atMs] = line.split(" ").map(Number);
      if (pid !== undefined && atMs !== undefined) fronts.push({ pid, atMs });
    });
    await until(() => fronts.length > 0, "the front watch did not start");
    await bringPersonsAppForward();
  });

  afterAll(async () => {
    await stopDaemon(home);
    watch.kill();
    execFileSync("pkill", ["-x", "TextEdit"]);
    await fixture.close();
  });

  const expectChromeBehindAfter = async (label: string, sinceMs: number) => {
    await sleep(settleMs);
    console.error(`${label}: Chrome held the front for [${chromeFrontMs(sinceMs).join(", ")}] ms`);
    expect(frontBundleId()).toBe(personsApp);
    for (const heldMs of chromeFrontMs(sinceMs)) expect(heldMs).toBeLessThan(1_000);
  };

  it("gives the front back when Chrome starts", async () => {
    const startedAtMs = Date.now();
    expect((await runCli(home, "focus", ["open", `${fixture.origin}/popup`])).json).toMatchObject({ ok: true });
    await expectChromeBehindAfter("start", startedAtMs);
  });

  it("gives the front back when a page opens a tab, opens a window or asks for focus", async () => {
    for (const script of [
      "window.open('/form')",
      "window.opened = window.open('/form', '', 'width=400,height=300')",
      "window.opened.focus()",
    ]) {
      const startedAtMs = Date.now();
      const evaluated = await runCli(home, "focus", ["eval", "--inline", `void (${script})`]);
      expect(evaluated.json).toMatchObject({ ok: true });
      await expectChromeBehindAfter(script, startedAtMs);
    }
  });

  it("lets Chrome come forward and stay when a person is needed", async () => {
    await runCli(home, "focus", ["handoff", "Type the code", "--timeout-ms", "3000"]);
    expect(frontBundleId()).toBe("com.google.Chrome");
  });
});

// Stands in for the worker's own top-level names, which a test reaches through evaluate.
declare const agentTabIds: Set<number>;
declare const chrome: {
  tabs: {
    create: (tab: { url: string; active: boolean }) => Promise<{ id: number }>;
    query: (filter: { active: boolean; lastFocusedWindow: boolean }) => Promise<Array<{ url: string }>>;
  };
};

describe.skipIf(process.platform !== "darwin" || isTestHeadlessFrom(process.env))("the person's own Chrome", () => {
  it("shows the tab the person was on after an agent's page opens a tab or a window", async () => {
    const fixture = await startFixtureServer();
    const { userDataDir, launch } = await makeTestChrome("personal-popup");
    const context = await chromium.launchPersistentContext(userDataDir, {
      ...launch,
      headless: false,
      viewport: null,
      chromiumSandbox: true,
      args: ["--enable-unsafe-extension-debugging"],
    });
    try {
      const cdp = await context.browser()?.newBrowserCDPSession();
      const loaded = await cdp?.send("Extensions.loadUnpacked", {
        path: fileURLToPath(new URL("../../extension/personal", import.meta.url)),
      });
      const findWorker = () => context.serviceWorkers().find((worker) => worker.url().includes(loaded?.id ?? "none"));
      await until(() => findWorker() !== undefined, "the extension did not start");
      const worker = findWorker();
      if (worker === undefined) throw new Error("the extension did not start");
      // No native host answers here, and a worker without one closes the agent's tabs.
      await sleep(1_000);
      await worker.evaluate("bridge = { postMessage() {} }");
      const viewedUrl = () =>
        worker.evaluate(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url);

      const personUrl = `${fixture.origin}/form?name=person`;
      const agentUrl = `${fixture.origin}/form?name=agent`;
      const person = context.pages()[0];
      await person?.goto(personUrl);
      await person?.bringToFront();
      await worker.evaluate(async (url) => {
        agentTabIds.add((await chrome.tabs.create({ url, active: false })).id);
      }, agentUrl);
      await until(() => context.pages().some((page) => page.url() === agentUrl), "the agent's tab did not open");
      const agent = context.pages().find((page) => page.url() === agentUrl);

      for (const features of ["", "width=400,height=300"]) {
        const popup = context.waitForEvent("page");
        await agent?.evaluate((wanted) => void window.open("/form?name=popup", "", wanted), features);
        await popup;
        await sleep(settleMs);
        expect(await viewedUrl()).toBe(personUrl);
      }
    } finally {
      await context.close();
      await fixture.close();
    }
  });
});
