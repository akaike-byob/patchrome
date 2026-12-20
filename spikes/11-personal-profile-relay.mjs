// Spike 11: Patchright drives a tab through an extension. Chain: Patchright -> CDP relay (WebSocket, here)
// -> bridge (native messaging host) -> extension -> chrome.debugger -> tab.
// The Chrome under test is a throwaway one that this script launches, so no real profile is touched.
// Chrome on macOS starts a native host as its own responsible process, without the terminal's folder access, so
// workDir must sit outside Documents, Desktop and Downloads. The bridge script is copied there for the same reason.
// Usage: node spikes/11-personal-profile-relay.mjs <workDir> [--headed]
import { chromium } from "patchright";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { connect } from "node:net";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const workDir = resolve(process.argv[2]);
const isHeaded = process.argv.includes("--headed");
const extensionDir = fileURLToPath(new URL("./personal-extension", import.meta.url));
const bridgeScriptSource = fileURLToPath(new URL("./personal-bridge.mjs", import.meta.url));
const extensionId = "dcfhgjngondadgghmdnfhdebjgelgpec";
const bridgeHostName = "dev.patchrome.bridge";
const report = (step, data) => console.log(JSON.stringify({ step, ...data }));

// --- The Chrome under test, with the extension and the bridge's host manifest in its own data folder.
mkdirSync(workDir, { recursive: true });
const userDataDir = mkdtempSync(join(workDir, "profile-"));
const socketPath = join(workDir, "bridge.sock");
const launcherPath = join(workDir, "patchrome-bridge");
const bridgeScript = join(workDir, "personal-bridge.mjs");
copyFileSync(bridgeScriptSource, bridgeScript);
writeFileSync(
  launcherPath,
  `#!/bin/sh\nexec "${process.execPath}" "${bridgeScript}" "${socketPath}" 2>>"${socketPath}.stderr"\n`,
);
chmodSync(launcherPath, 0o755);
mkdirSync(join(userDataDir, "NativeMessagingHosts"), { recursive: true });
writeFileSync(
  join(userDataDir, "NativeMessagingHosts", `${bridgeHostName}.json`),
  JSON.stringify({
    name: bridgeHostName,
    description: "Connects the patchrome extension to the patchrome daemon.",
    path: launcherPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${extensionId}/`],
  }),
);

const control = await chromium.launchPersistentContext(userDataDir, {
  channel: "chrome",
  headless: !isHeaded,
  viewport: null,
  chromiumSandbox: true,
  args: ["--enable-unsafe-extension-debugging"],
});
const controlCdp = await control.browser().newBrowserCDPSession();
const { id: loadedId } = await controlCdp.send("Extensions.loadUnpacked", { path: extensionDir });
const worker =
  control.serviceWorkers().find((w) => w.url().includes(loadedId)) ??
  (await control.waitForEvent("serviceworker", { predicate: (w) => w.url().includes(loadedId), timeout: 10_000 }));
const bridgeState = () => worker.evaluate.call(worker, () => spikeBridgeState(), undefined, false);
report("extension", { loadedId, hasExpectedId: loadedId === extensionId });

let failure;
try {
  for (let waitedMs = 0; !existsSync(socketPath); waitedMs += 200) {
    if (waitedMs > 10_000) throw new Error(`bridge socket never appeared: ${JSON.stringify(await bridgeState())}`);
    await sleep(200);
  }
  report("bridge", await bridgeState());

  // --- Relay: the extension side.
  const bridge = connect(socketPath);
  await new Promise((done, fail) => bridge.once("connect", done).once("error", fail));
  const waiting = new Map();
  let nextRequestId = 1;
  const askExtension = (message) =>
    new Promise((done, fail) => {
      const id = nextRequestId++;
      waiting.set(id, { done, fail });
      bridge.write(`${JSON.stringify({ id, ...message })}\n`);
    });
  let pendingLines = "";
  bridge.on("data", (chunk) => {
    pendingLines += chunk;
    let newlineAt;
    while ((newlineAt = pendingLines.indexOf("\n")) !== -1) {
      fromExtension(JSON.parse(pendingLines.slice(0, newlineAt)));
      pendingLines = pendingLines.slice(newlineAt + 1);
    }
  });

  // --- Relay: the Patchright side. Session ids Patchright sees: "tab-<tabId>" for a tab, Chrome's own for children.
  const tabs = new Map(); // tabId -> targetInfo
  const tabIdByChildSession = new Map();
  const methodCounts = { answeredByRelay: {}, unanswered: {}, forwarded: {}, failedInChrome: {} };
  const count = (bucket, method) => (methodCounts[bucket][method] = (methodCounts[bucket][method] ?? 0) + 1);
  let toPatchright = () => {};
  const tabSessionId = (tabId) => `tab-${tabId}`;
  const browserTargetInfo = { targetId: "patchrome-relay", type: "browser", title: "", url: "", attached: true };
  const { userAgent } = await askExtension({ kind: "hello" });
  const chromeVersion = /Chrome\/([\d.]+)/.exec(userAgent)?.[1] ?? "0";

  function fromExtension(message) {
    if (message.id !== undefined) {
      const request = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error === undefined) request.done(message.value);
      else request.fail(new Error(message.error));
      return;
    }
    switch (message.kind) {
      case "event": {
        if (message.method === "Target.attachedToTarget")
          tabIdByChildSession.set(message.params.sessionId, message.tabId);
        if (message.method === "Target.detachedFromTarget") tabIdByChildSession.delete(message.params.sessionId);
        toPatchright({
          method: message.method,
          params: message.params,
          sessionId: message.sessionId ?? tabSessionId(message.tabId),
        });
        return;
      }
      case "detached": {
        const targetInfo = tabs.get(message.tabId);
        if (!tabs.delete(message.tabId)) return;
        toPatchright({
          method: "Target.detachedFromTarget",
          params: { sessionId: tabSessionId(message.tabId), targetId: targetInfo.targetId },
        });
        return;
      }
    }
  }

  async function browserLevel(method, params) {
    switch (method) {
      case "Browser.getVersion":
        return { protocolVersion: "1.3", product: `Chrome/${chromeVersion}`, revision: "", userAgent, jsVersion: "" };
      case "Target.setAutoAttach":
      case "Target.setDiscoverTargets":
      case "Browser.setDownloadBehavior":
        return {};
      case "Target.getTargetInfo":
        return { targetInfo: browserTargetInfo };
      case "Target.createTarget": {
        const { tabId, targetInfo } = await askExtension({ kind: "openTab" });
        tabs.set(tabId, targetInfo);
        // Patchright looks the page up by targetId as soon as createTarget answers, so the event goes first.
        toPatchright({
          method: "Target.attachedToTarget",
          params: {
            sessionId: tabSessionId(tabId),
            targetInfo: { ...targetInfo, attached: true },
            waitingForDebugger: false,
          },
        });
        return { targetId: targetInfo.targetId };
      }
      case "Target.closeTarget": {
        const tabId = [...tabs].find(([, targetInfo]) => targetInfo.targetId === params.targetId)?.[0];
        if (tabId === undefined) throw new Error(`no tab for target ${params.targetId}`);
        await askExtension({ kind: "closeTab", tabId });
        return { success: true };
      }
    }
    count("unanswered", method);
    throw new Error(`the relay has no answer for browser-level ${method}`);
  }

  async function fromPatchright({ id, method, params, sessionId }) {
    try {
      let value;
      if (sessionId === undefined) {
        value = await browserLevel(method, params);
        count("answeredByRelay", method);
      } else {
        const rootTabId = sessionId.startsWith("tab-") ? Number(sessionId.slice(4)) : undefined;
        const tabId = rootTabId ?? tabIdByChildSession.get(sessionId);
        if (tabId === undefined) throw new Error(`no tab for session ${sessionId}`);
        count("forwarded", method);
        value = await askExtension({
          kind: "command",
          tabId,
          ...(rootTabId === undefined ? { sessionId } : {}),
          method,
          params,
        }).catch((err) => {
          count("failedInChrome", `${method}: ${err.message.slice(0, 120)}`);
          throw err;
        });
      }
      toPatchright({ id, result: value, ...(sessionId === undefined ? {} : { sessionId }) });
    } catch (err) {
      toPatchright({
        id,
        error: { code: -32000, message: err.message },
        ...(sessionId === undefined ? {} : { sessionId }),
      });
    }
  }

  const endpoint = await startWebSocketEndpoint((text) => void fromPatchright(JSON.parse(text)));
  toPatchright = (message) => endpoint.send(JSON.stringify(message));

  // --- A page to drive: a button, a fetch, and an iframe on another origin (another process).
  const site = createServer((req, res) => {
    if (req.url === "/api") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ answer: 42 }));
    }
    if (req.url === "/frame") {
      res.writeHead(200, { "content-type": "text/html" });
      return res.end(
        `<title>frame</title><button id="inner" onclick="this.textContent='inner clicked'">Inner</button>`,
      );
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<title>spike page</title>
      <h1>Personal profile spike</h1>
      <button id="go" onclick="fetch('/api').then(r => r.json()).then(j => document.querySelector('#out').textContent = 'answer ' + j.answer)">Load answer</button>
      <p id="out">nothing yet</p>
      <iframe src="http://localhost:${site.address().port}/frame" title="other origin"></iframe>`);
  });
  await new Promise((done) => site.listen(0, "127.0.0.1", done));
  const pageUrl = `http://127.0.0.1:${site.address().port}/`;

  // --- Patchright through the relay.
  const browser = await chromium.connectOverCDP(`ws://127.0.0.1:${endpoint.port}/devtools/browser/relay`);
  const context = browser.contexts()[0];
  report("connected", { contexts: browser.contexts().length, version: browser.version() });

  const page = await context.newPage();
  await page.goto(pageUrl);
  report("goto", { title: await page.title(), url: page.url() });
  report("snapshot", { aria: await page.locator("body").ariaSnapshot() });

  const responsePromise = page.waitForResponse((response) => response.url().endsWith("/api"));
  await page.getByRole("button", { name: "Load answer" }).click();
  const response = await responsePromise;
  report("response", { status: response.status(), body: await response.text() });
  await page.locator("#out").filter({ hasText: "answer 42" }).waitFor({ timeout: 5000 });
  report("click", { out: await page.locator("#out").textContent() });

  const inner = page.frameLocator("iframe").locator("#inner");
  await inner.click();
  report("iframe", { text: await inner.textContent(), childSessions: tabIdByChildSession.size });

  report("fingerprint", {
    webdriver: await page.evaluate(() => navigator.webdriver),
    visibility: await page.evaluate(() => document.visibilityState),
    hasFocus: await page.evaluate(() => document.hasFocus()),
  });
  report("screenshot", { bytes: (await page.screenshot()).length });

  const second = await context.newPage();
  await second.goto(`${pageUrl}api`);
  report("second-tab", { pages: context.pages().length, text: await second.locator("body").textContent() });
  await second.close();
  await page.close();
  report("closed", { pages: context.pages().length, tabsLeft: tabs.size });

  report("methods", {
    answeredByRelay: methodCounts.answeredByRelay,
    unanswered: methodCounts.unanswered,
    failedInChrome: methodCounts.failedInChrome,
    forwardedDistinct: Object.keys(methodCounts.forwarded).length,
    forwardedBrowserOrTarget: Object.fromEntries(
      Object.entries(methodCounts.forwarded).filter(([method]) => /^(Browser|Target)\./.test(method)),
    ),
  });
  await browser.close().catch(() => {});
  site.close();
} catch (err) {
  failure = err;
  report("failed", { message: String(err?.stack ?? err).slice(0, 1500) });
} finally {
  await control.close().catch(() => {});
}
process.exit(failure ? 1 : 0);

// A WebSocket server for one client, enough for CDP: text frames, fragments, ping, close.
function startWebSocketEndpoint(onText) {
  let client;
  const frame = (opcode, payload) => {
    const header =
      payload.length < 126
        ? Buffer.from([0x80 | opcode, payload.length])
        : payload.length < 65536
          ? Buffer.from([0x80 | opcode, 126, payload.length >> 8, payload.length & 255])
          : (() => {
              const wide = Buffer.alloc(10);
              wide[0] = 0x80 | opcode;
              wide[1] = 127;
              wide.writeBigUInt64BE(BigInt(payload.length), 2);
              return wide;
            })();
    return Buffer.concat([header, payload]);
  };
  const server = createServer();
  server.on("upgrade", (request, socket) => {
    const accept = createHash("sha1")
      .update(`${request.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    client = socket;
    let unread = Buffer.alloc(0);
    let fragments = [];
    socket.on("data", (chunk) => {
      unread = Buffer.concat([unread, chunk]);
      for (;;) {
        if (unread.length < 2) return;
        const opcode = unread[0] & 0x0f;
        const isFinal = (unread[0] & 0x80) !== 0;
        let length = unread[1] & 0x7f;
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
        // A client always masks.
        if (unread.length < offset + 4 + length) return;
        const mask = unread.subarray(offset, offset + 4);
        const payload = Buffer.from(unread.subarray(offset + 4, offset + 4 + length));
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        unread = unread.subarray(offset + 4 + length);
        if (opcode === 0x8) return socket.end(frame(0x8, Buffer.alloc(0)));
        if (opcode === 0x9) {
          socket.write(frame(0xa, payload));
          continue;
        }
        if (opcode === 0xa) continue;
        fragments.push(payload);
        if (!isFinal) continue;
        const text = Buffer.concat(fragments).toString();
        fragments = [];
        onText(text);
      }
    });
    socket.on("error", () => {});
  });
  return new Promise((done) =>
    server.listen(0, "127.0.0.1", () =>
      done({ port: server.address().port, send: (text) => client?.write(frame(0x1, Buffer.from(text))) }),
    ),
  );
}
