// Spike 11: relays CDP between the bridge (a native messaging host) and chrome.debugger.
const bridgeHostName = "dev.patchrome.bridge";
const cdpVersion = "1.3";
const reconnectMs = 1000;

let bridge;
let lastBridgeError;
// Only tabs the relay opened are ever attached.
const agentTabIds = new Set();

function connectBridge() {
  if (bridge) return;
  bridge = chrome.runtime.connectNative(bridgeHostName);
  bridge.onMessage.addListener(answer);
  bridge.onDisconnect.addListener(() => {
    lastBridgeError = chrome.runtime.lastError?.message;
    bridge = undefined;
    setTimeout(connectBridge, reconnectMs);
  });
}

async function answer({ id, kind, tabId, sessionId, method, params }) {
  try {
    bridge.postMessage({ id, value: await valueFor({ kind, tabId, sessionId, method, params }) });
  } catch (error) {
    bridge?.postMessage({ id, error: String(error?.message ?? error) });
  }
}

async function valueFor({ kind, tabId, sessionId, method, params }) {
  switch (kind) {
    case "hello":
      return { userAgent: navigator.userAgent, extensionVersion: chrome.runtime.getManifest().version };
    case "openTab": {
      const tab = await chrome.tabs.create({ url: "about:blank", active: false });
      agentTabIds.add(tab.id);
      await chrome.debugger.attach({ tabId: tab.id }, cdpVersion);
      const { targetInfo } = await chrome.debugger.sendCommand({ tabId: tab.id }, "Target.getTargetInfo");
      return { tabId: tab.id, targetInfo };
    }
    case "closeTab":
      requireAgentTab(tabId);
      await chrome.tabs.remove(tabId);
      return {};
    case "command":
      requireAgentTab(tabId);
      return (await chrome.debugger.sendCommand({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params)) ?? {};
  }
  throw new Error(`unknown kind ${kind}`);
}

function requireAgentTab(tabId) {
  if (!agentTabIds.has(tabId)) throw new Error(`tab ${tabId} was not opened by patchrome`);
}

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  if (!agentTabIds.has(tabId)) return;
  bridge?.postMessage({ kind: "event", tabId, sessionId, method, params });
});
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  if (!agentTabIds.delete(tabId)) return;
  bridge?.postMessage({ kind: "detached", tabId, reason });
});

globalThis.spikeBridgeState = () => ({ isConnected: bridge !== undefined, lastBridgeError });

connectBridge();
