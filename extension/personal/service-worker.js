// Relays CDP between the bridge (a native messaging host) and chrome.debugger. It attaches only tabs patchrome
// opened, their popups, and tabs the person handed over. It holds the access rules, so a faulty command from the
// daemon cannot reach any other tab. It injects nothing into pages.
const bridgeHostName = "dev.patchrome.bridge";
const cdpVersion = "1.3";
const reconnectMs = 1000;
// Long enough for the answer to reach the CLI before the reload closes the bridge.
const reloadDelayMs = 200;
const workerStartedAtMs = Date.now();
const questionWindow = { width: 440, height: 300 };
const alarmPeriodMinutes = 0.5;
const maxRememberedGroups = 500;

let bridge;
let isStandby = false;
let generation = 0;
let cleanup = Promise.resolve();
const pendingAttachments = new Set();
const workerId = crypto.randomUUID();

function releaseDaemon() {
  generation++;
  piecesBySplitId.clear();
  for (const question of openQuestions.values()) question.giveUp();
  const attaching = [...pendingAttachments];
  cleanup = cleanup
    .then(async () => {
      await Promise.allSettled(attaching);
      await letGoOfEveryTab();
    })
    .catch(() => {});
}

let lastBridgeError;
// Tabs patchrome opened, and popups its tabs opened. They close when their session ends.
const agentTabIds = new Set();
// The person's own tabs that a session is driving now. They are detached, never closed.
const adoptedTabIds = new Set();
// Which session drives each adopted tab, for the popup.
const sessionByAdoptedTab = new Map();
const piecesBySplitId = new Map();
// Windows open now that wait for the person's click, by question id.
const openQuestions = new Map();
// One write at a time, so two sessions grouping together both get remembered.
let groupMemoryWrites = Promise.resolve();
let nextQuestionId = 1;

class Refusal extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// --- Settings. Shared tabs live for the browser session; the host lists and Pause live until changed.

async function sharedTabIds() {
  return new Set((await chrome.storage.session.get({ sharedTabIds: [] })).sharedTabIds);
}

async function setShared(tabId, isShared) {
  const shared = await sharedTabIds();
  if (isShared) shared.add(tabId);
  else shared.delete(tabId);
  await chrome.storage.session.set({ sharedTabIds: [...shared] });
  await markTab(tabId);
}

async function settings() {
  return chrome.storage.local.get({ blockedHosts: [], allowedHosts: [], isPaused: false });
}

// A listed host covers its subdomains.
function isListed(hosts, host) {
  return hosts.some((listed) => host === listed || host.endsWith(`.${listed}`));
}

function hostOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? hostname : undefined;
  } catch {
    return undefined;
  }
}

// --- Bridge.

function connectBridge() {
  if (bridge) return;
  bridge = chrome.runtime.connectNative(bridgeHostName);
  bridge.onMessage.addListener(receive);
  bridge.onDisconnect.addListener(() => {
    lastBridgeError = chrome.runtime.lastError?.message;
    bridge = undefined;
    isStandby = false;
    releaseDaemon();
    setTimeout(connectBridge, reconnectMs);
  });
}

function sendToBridge(message) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a runtime Port, which takes no origin
  bridge?.postMessage(message);
}

// The bridge splits a message over Chrome's 1 MB limit into pieces.
function receive(message) {
  if (message.splitId === undefined) return void handle(message);
  const pieces = piecesBySplitId.get(message.splitId) ?? [];
  pieces[message.index] = message.text;
  piecesBySplitId.set(message.splitId, pieces);
  if (message.index !== message.count - 1) return;
  piecesBySplitId.delete(message.splitId);
  void handle(JSON.parse(pieces.join("")));
}

async function handle(message) {
  if (message.kind === "daemonGone") return releaseDaemon();
  if (message.kind === "ownership") {
    isStandby = !message.isOwner;
    return;
  }
  const started = generation;
  if (message.kind !== "hello") await cleanup;
  if (started !== generation) return;
  try {
    const request = valueFor(message, started);
    if (message.kind === "openTab" || message.kind === "adoptTab") {
      pendingAttachments.add(request);
      request.then(
        () => pendingAttachments.delete(request),
        () => pendingAttachments.delete(request),
      );
    }
    const value = await request;
    if (started === generation) sendToBridge({ id: message.id, value });
  } catch (error) {
    if (started === generation)
      sendToBridge({ id: message.id, error: String(error?.message ?? error), code: error?.code });
  }
}

async function valueFor(
  {
    kind,
    tabId,
    tabIds,
    sessionId,
    method,
    params,
    title,
    color,
    scope,
    session,
    reason,
    site,
    approvalWaitMs,
    expectedWorkerId,
    reloadId,
  },
  started,
) {
  if (kind === "hello")
    return {
      userAgent: navigator.userAgent,
      extensionVersion: chrome.runtime.getManifest().version,
      // Changes on every reload, which is how `patchrome extension update` sees its reload happen.
      workerStartedAtMs,
      workerId,
      reloadId: (await chrome.storage.local.get("reloadId")).reloadId,
    };
  // `patchrome extension update` copied new files; Chrome reads them when the extension reloads. Tabs are let
  // go first, so none stays attached to an extension that is gone.
  if (kind === "reloadExtension") {
    if (expectedWorkerId !== undefined && expectedWorkerId !== workerId) throw new Error("Chrome worker changed");
    if (reloadId) await chrome.storage.local.set({ reloadId });
    await letGoOfEveryTab().catch(() => {});
    setTimeout(() => chrome.runtime.reload(), reloadDelayMs);
    return {};
  }
  // The hot path: no storage read. Pause detaches every tab, so a paused extension has no attached tab to command.
  if (kind === "command") {
    requireAttached(tabId);
    await requireCookieReadAllowed(method, params);
    if (started !== generation) return;
    return (await chrome.debugger.sendCommand({ tabId, ...(sessionId ? { sessionId } : {}) }, method, params)) ?? {};
  }
  if ((await settings()).isPaused)
    throw new Refusal("setup_required", "patchrome is paused in the extension's popup; turn Pause off there");
  if (started !== generation) return;
  switch (kind) {
    case "openTab": {
      const tab = await chrome.tabs.create({ url: "about:blank", active: false });
      agentTabIds.add(tab.id);
      const targetInfo = await attachDebugger(tab.id);
      return { tabId: tab.id, targetInfo };
    }
    case "listTabs":
      return listTabs(scope);
    case "adoptTab":
      return adoptTab(tabId, session, approvalWaitMs, started);
    // Answers when the person clicks, and refuses with tab_gone when the tab closes or is handed back first.
    case "askForHandoff":
      requireAttached(tabId);
      return askPerson({
        page: "handoff.html",
        details: { reason, session, site, tabId },
        tabId,
        answerWhenClosed: "declined",
      });
    case "releaseTab":
      if (!adoptedTabIds.has(tabId)) throw new Refusal("bad_args", `tab ${tabId} is not one of your own tabs`);
      await letGoOfAdopted(tabId, "released");
      return {};
    case "closeTab":
      if (!agentTabIds.has(tabId)) throw new Refusal("bad_args", `tab ${tabId} was not opened by patchrome`);
      await closeTabs([tabId]);
      return {};
    case "raiseTab": {
      requireAttached(tabId);
      const tab = await chrome.tabs.update(tabId, { active: true });
      await chrome.windows.update(tab.windowId, { focused: true });
      return {};
    }
    case "groupTabs":
      // The person's own tabs stay where the person put them.
      await groupTabs(
        tabIds.filter((id) => agentTabIds.has(id)),
        title,
        color,
      );
      return {};
    case "describeTabGroups":
      return describeTabGroups(tabIds.filter((id) => agentTabIds.has(id)));
    case "letGoOfEveryTab":
      await letGoOfEveryTab();
      return {};
  }
  throw new Error(`unknown kind ${kind}`);
}

// A tab's session can ask Chrome for any site's cookies. Only the cookies of named URLs off the blocked list pass.
async function requireCookieReadAllowed(method, params) {
  if (method === "Network.getAllCookies" || method === "Storage.getCookies")
    throw new Refusal("bad_args", `${method} would read every login in this Chrome`);
  if (method !== "Network.getCookies" || params?.urls === undefined) return;
  const { blockedHosts } = await settings();
  const blocked = params.urls.map(hostOf).find((host) => host !== undefined && isListed(blockedHosts, host));
  if (blocked !== undefined) throw new Refusal("adopt_denied", `${blocked} is on the blocked sites list`);
}

function requireAttached(tabId) {
  if (!agentTabIds.has(tabId) && !adoptedTabIds.has(tabId))
    throw new Refusal("tab_gone", `tab ${tabId} is not attached to patchrome`);
}

async function attachDebugger(tabId) {
  await chrome.debugger.attach({ tabId }, cdpVersion);
  void markTab(tabId);
  return (await chrome.debugger.sendCommand({ tabId }, "Target.getTargetInfo")).targetInfo;
}

// --- The person's own tabs.

async function listTabs(scope) {
  const shared = await sharedTabIds();
  const { blockedHosts } = await settings();
  return (await chrome.tabs.query({}))
    .filter((tab) => {
      const host = hostOf(tab.url ?? "");
      if (host === undefined || isListed(blockedHosts, host) || agentTabIds.has(tab.id)) return false;
      return scope === "open" || shared.has(tab.id);
    })
    .map((tab) => ({
      tabId: tab.id,
      title: tab.title ?? "",
      url: tab.url,
      isShared: shared.has(tab.id),
      isAdopted: adoptedTabIds.has(tab.id),
    }));
}

async function adoptTab(tabId, session, approvalWaitMs, started) {
  const tab = await chrome.tabs.get(tabId).catch(() => {
    throw new Refusal("bad_args", `Chrome has no tab ${tabId}`);
  });
  if (agentTabIds.has(tabId)) throw new Refusal("bad_args", `tab ${tabId} is already a patchrome tab`);
  if (adoptedTabIds.has(tabId)) throw new Refusal("bad_args", `tab ${tabId} is already adopted by a session`);
  const host = hostOf(tab.url ?? "");
  if (host === undefined) throw new Refusal("bad_args", `tab ${tabId} shows ${tab.url}, which is not a web page`);
  const { blockedHosts, allowedHosts } = await settings();
  if (isListed(blockedHosts, host))
    throw new Refusal("adopt_denied", `${host} is on the blocked sites list in the patchrome extension's options`);
  if (!(await sharedTabIds()).has(tabId) && !isListed(allowedHosts, host)) {
    if (started !== generation) return;
    const decision = await askPerson({
      page: "approval.html",
      details: { title: tab.title ?? "", host, session },
      tabId,
      answerWhenClosed: "deny",
      waitMs: approvalWaitMs,
    });
    if (decision === "deny") throw new Refusal("adopt_denied", `you denied session ${session} the tab on ${host}`);
    if (decision === "always") await chrome.storage.local.set({ allowedHosts: [...new Set([...allowedHosts, host])] });
  }
  if (started !== generation) return;
  adoptedTabIds.add(tabId);
  sessionByAdoptedTab.set(tabId, session);
  try {
    return { tabId, targetInfo: await attachDebugger(tabId) };
  } catch (error) {
    adoptedTabIds.delete(tabId);
    throw error;
  }
}

// Opens a small window that shows the details and waits for the person's click. Closing it is an answer too, and
// so is the end of the wait when it has one.
function askPerson({ page, details, tabId, answerWhenClosed, waitMs }) {
  const questionId = String(nextQuestionId++);
  return new Promise((answer) => {
    const query = new URLSearchParams({ ...details, questionId });
    let windowId;
    const settle = (given) => {
      if (!openQuestions.delete(questionId)) return;
      clearTimeout(expiry);
      if (windowId !== undefined) chrome.windows.remove(windowId).catch(() => {});
      answer(given);
    };
    const giveUp = () => settle(answerWhenClosed);
    const expiry = waitMs === undefined ? undefined : setTimeout(giveUp, waitMs);
    openQuestions.set(questionId, { settle, giveUp, tabId, windowIdIs: (id) => id === windowId });
    chrome.windows
      .create({ url: `${page}?${query}`, type: "popup", focused: true, ...questionWindow })
      .then((created) => {
        windowId = created.id;
        if (!openQuestions.has(questionId)) chrome.windows.remove(windowId).catch(() => {});
      }, giveUp);
  });
}

chrome.windows.onRemoved.addListener((windowId) => {
  for (const { giveUp, windowIdIs } of openQuestions.values()) if (windowIdIs(windowId)) giveUp();
});

// A question about a tab that is gone, or no longer patchrome's, has nothing left to ask.
function dropQuestionsAbout(tabId) {
  for (const question of openQuestions.values())
    if (question.tabId === tabId)
      question.settle(Promise.reject(new Refusal("tab_gone", "the tab closed while it waited for the person")));
}

async function letGoOfAdopted(tabId, reason) {
  if (!adoptedTabIds.delete(tabId)) return;
  dropQuestionsAbout(tabId);
  await chrome.debugger.detach({ tabId }).catch(() => {});
  // Chrome reports no detach event for a detach the extension asked for.
  sendToBridge({ kind: "detached", tabId, reason });
  void markTab(tabId);
}

// Chrome saves every tab group and keeps it after its tabs close, so a tab leaves its group before it closes.
// Each tab goes in its own call: Chrome refuses a whole list when one tab in it is already gone.
async function closeTabs(tabIds) {
  await Promise.allSettled(tabIds.map((tabId) => chrome.tabs.ungroup(tabId)));
  const removals = await Promise.allSettled(tabIds.map((tabId) => chrome.tabs.remove(tabId)));
  const refused = removals.find(({ status }) => status === "rejected");
  if (refused !== undefined) throw refused.reason;
}

// The daemon stopped, or the person paused: patchrome's tabs close and the person's tabs are handed back.
async function letGoOfEveryTab() {
  for (const tabId of adoptedTabIds) await letGoOfAdopted(tabId, "released");
  const tabIds = [...agentTabIds];
  if (tabIds.length > 0) await closeTabs(tabIds);
}

// A group cannot span windows, so each window gets one. A tab already in a group keeps that group.
async function groupTabs(tabIds, title, color) {
  await rememberGroup(title, color);
  const tabsByWindow = new Map();
  for (const tab of await Promise.all(tabIds.map((tabId) => chrome.tabs.get(tabId))))
    tabsByWindow.set(tab.windowId, [...(tabsByWindow.get(tab.windowId) ?? []), tab]);
  for (const tabs of tabsByWindow.values()) {
    const existingGroupId = tabs.find((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)?.groupId;
    const groupId = await chrome.tabs.group({
      tabIds: tabs.map((tab) => tab.id),
      ...(existingGroupId === undefined ? {} : { groupId: existingGroupId }),
    });
    await chrome.tabGroups.update(groupId, { title, color });
  }
}

// Group ids change when Chrome restarts, so a group patchrome made is known by its title and colour.
function rememberGroup(title, color) {
  const remembered = groupMemoryWrites.then(async () => {
    const { rememberedGroups } = await chrome.storage.local.get({ rememberedGroups: [] });
    const last = rememberedGroups.at(-1);
    if (last?.title === title && last.color === color) return;
    const others = rememberedGroups.filter((group) => group.title !== title || group.color !== color);
    await chrome.storage.local.set({
      rememberedGroups: [...others, { title, color }].slice(-maxRememberedGroups),
    });
  });
  groupMemoryWrites = remembered.catch(() => {});
  return remembered;
}

// A patchrome group goes stale when the debugger lets go of its tabs, the worker restarts, or Chrome restores it
// after a quit. Ungrouping deletes Chrome's saved copy too. The tabs stay open, since the person may be using them.
async function dropStaleGroups() {
  const { rememberedGroups } = await chrome.storage.local.get({ rememberedGroups: [] });
  for (const group of await chrome.tabGroups.query({})) {
    if (!rememberedGroups.some(({ title, color }) => title === group.title && color === group.color)) continue;
    const tabIds = (await chrome.tabs.query({ groupId: group.id })).map((tab) => tab.id);
    if (tabIds.length === 0 || tabIds.some((tabId) => agentTabIds.has(tabId))) continue;
    // Chrome refuses while the person drags a tab; the next sweep tries again.
    await chrome.tabs.ungroup(tabIds).catch(() => {});
  }
}

async function describeTabGroups(tabIds) {
  const tabCountByGroup = new Map();
  for (const tab of await Promise.all(tabIds.map((tabId) => chrome.tabs.get(tabId)))) {
    if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) continue;
    tabCountByGroup.set(tab.groupId, (tabCountByGroup.get(tab.groupId) ?? 0) + 1);
  }
  return Promise.all(
    [...tabCountByGroup].map(async ([groupId, tabCount]) => {
      const group = await chrome.tabGroups.get(groupId);
      return { title: group.title ?? "", color: group.color, tabCount };
    }),
  );
}

// The toolbar icon shows, per tab, whether patchrome can reach it.
async function markTab(tabId) {
  const text =
    agentTabIds.has(tabId) || adoptedTabIds.has(tabId) ? "on" : (await sharedTabIds()).has(tabId) ? "sh" : "";
  await chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (text !== "")
    await chrome.action
      .setBadgeBackgroundColor({ tabId, color: text === "on" ? "#2f6fed" : "#8a8f98" })
      .catch(() => {});
}

// --- Chrome events.

chrome.debugger.onEvent.addListener(({ tabId, sessionId }, method, params) => {
  if (!agentTabIds.has(tabId) && !adoptedTabIds.has(tabId)) return;
  sendToBridge({ kind: "event", tabId, sessionId, method, params });
});
// Fires when the tab closes, and when the person clicks Cancel on Chrome's debugging bar.
chrome.debugger.onDetach.addListener(({ tabId }, reason) => {
  const wasAttached = agentTabIds.delete(tabId);
  if (!adoptedTabIds.delete(tabId) && !wasAttached) return;
  dropQuestionsAbout(tabId);
  sendToBridge({ kind: "detached", tabId, reason });
  void markTab(tabId);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void setShared(tabId, false).catch(() => {});
});
// A popup belongs to the session whose tab opened it, so it is attached as soon as Chrome reports it. A tab's
// --- Popups of an agent's tab open in front of what the person is looking at, so the person's place comes back.

const viewedTabsByWindow = new Map();
let focusedWindows = [];

chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  viewedTabsByWindow.set(windowId, [...(viewedTabsByWindow.get(windowId) ?? []), tabId].slice(-3));
});
chrome.windows.onFocusChanged.addListener((windowId) => {
  focusedWindows = [...focusedWindows, windowId].slice(-3);
});
chrome.windows.onRemoved.addListener((windowId) => viewedTabsByWindow.delete(windowId));
void chrome.tabs.query({ active: true }).then((tabs) => {
  for (const { id, windowId } of tabs) if (!viewedTabsByWindow.has(windowId)) viewedTabsByWindow.set(windowId, [id]);
});
void chrome.windows.getLastFocused().then(
  ({ id, focused }) => {
    if (focusedWindows.length === 0) focusedWindows = [focused ? id : chrome.windows.WINDOW_ID_NONE];
  },
  () => {},
);

async function returnToViewedTab(popupTabId, sourceTabId) {
  const popup = await chrome.tabs.get(popupTabId);
  if (!popup.active) return;
  const viewed = viewedTabsByWindow.get(popup.windowId)?.findLast((tabId) => tabId !== popupTabId);
  if (viewed !== undefined) {
    // The person was watching the agent's tab, so they follow it to the popup.
    if (viewed !== sourceTabId) await chrome.tabs.update(viewed, { active: true });
    return;
  }
  // The popup has a window of its own, which takes the focus a moment after it is reported.
  for (let waitedMs = 0; focusedWindows.at(-1) !== popup.windowId && waitedMs < 1_000; waitedMs += 20)
    await new Promise((done) => setTimeout(done, 20));
  if (focusedWindows.at(-1) !== popup.windowId) return;
  // With no Chrome window in focus before it, the person was in another app.
  const viewedWindowId = focusedWindows.findLast((windowId) => windowId !== popup.windowId);
  if (viewedWindowId === undefined || viewedWindowId === chrome.windows.WINDOW_ID_NONE) return;
  const [viewedTab] = await chrome.tabs.query({ active: true, windowId: viewedWindowId });
  if (viewedTab?.id !== sourceTabId) await chrome.windows.update(viewedWindowId, { focused: true });
}

// openerTabId names the active tab, not the tab whose page opened it, so the source comes from webNavigation.
chrome.webNavigation.onCreatedNavigationTarget.addListener(({ sourceTabId, tabId }) => {
  if (!agentTabIds.has(sourceTabId) && !adoptedTabIds.has(sourceTabId)) return;
  // A popup of the person's own tab may come from the person's own click.
  if (agentTabIds.has(sourceTabId)) void returnToViewedTab(tabId, sourceTabId).catch(() => {});
  agentTabIds.add(tabId);
  const started = generation;
  const attach = attachDebugger(tabId).then(
    (targetInfo) => {
      if (started === generation && agentTabIds.has(tabId)) sendToBridge({ kind: "tabOpened", tabId, targetInfo });
    },
    () => agentTabIds.delete(tabId),
  );
  pendingAttachments.add(attach);
  void attach.finally(() => pendingAttachments.delete(attach));
});
// An attached tab that heads for a blocked site is let go before the page loads.
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url }) => {
  if (frameId !== 0 || (!agentTabIds.has(tabId) && !adoptedTabIds.has(tabId))) return;
  const host = hostOf(url);
  if (host === undefined) return;
  void settings().then(async ({ blockedHosts }) => {
    if (!isListed(blockedHosts, host)) return;
    if (adoptedTabIds.has(tabId)) await letGoOfAdopted(tabId, "blocked_site");
    else await closeTabs([tabId]);
  });
});

// --- The popup, the options page and the approval window.

async function popupState() {
  const shared = await sharedTabIds();
  const { blockedHosts, allowedHosts, isPaused } = await settings();
  const describe = async (tabId) => {
    const tab = await chrome.tabs.get(tabId).catch(() => undefined);
    return tab === undefined ? undefined : { tabId, title: tab.title || tab.url || "tab" };
  };
  const present = (tabs) => tabs.filter((tab) => tab !== undefined);
  return {
    isConnected: bridge !== undefined && !isStandby,
    isStandby,
    lastBridgeError,
    isPaused,
    agentTabs: present(await Promise.all([...agentTabIds].map(describe))),
    // The person's own tabs a session is driving now, shared first or allowed in the approval window.
    adoptedTabs: present(await Promise.all([...adoptedTabIds].map(describe))).map((tab) => ({
      ...tab,
      session: sessionByAdoptedTab.get(tab.tabId) ?? "",
    })),
    sharedTabs: present(await Promise.all([...shared].filter((tabId) => !adoptedTabIds.has(tabId)).map(describe))),
    blockedCount: blockedHosts.length,
    allowedCount: allowedHosts.length,
  };
}

chrome.runtime.onMessage.addListener((message, _sender, respond) => {
  (async () => {
    switch (message.kind) {
      case "popupState":
        return popupState();
      case "shareTab": {
        const tab = await chrome.tabs.get(message.tabId);
        const host = hostOf(tab.url ?? "");
        if (host === undefined) return { error: "Only web pages can be shared." };
        if (isListed((await settings()).blockedHosts, host)) return { error: `${host} is on your blocked sites list.` };
        await setShared(message.tabId, true);
        return popupState();
      }
      case "unshareTab":
        await setShared(message.tabId, false);
        await letGoOfAdopted(message.tabId, "released");
        return popupState();
      case "takeBackTab":
        await letGoOfAdopted(message.tabId, "released");
        return popupState();
      case "setPaused":
        await chrome.storage.local.set({ isPaused: message.isPaused });
        if (message.isPaused) await letGoOfEveryTab();
        return popupState();
      case "adoptDecision":
        openQuestions.get(message.questionId)?.settle(message.decision);
        return {};
      case "handoffAnswer":
        openQuestions.get(message.questionId)?.settle(message.answer);
        return {};
    }
    return {};
  })().then(respond, (error) => respond({ error: String(error?.message ?? error) }));
  // Keeps the channel open for the async answer.
  return true;
});

// Chrome starts the worker with the browser. The open native port keeps it alive; the alarm brings the bridge
// back if Chrome stopped the worker anyway, and sweeps stale tab groups.
chrome.runtime.onStartup.addListener(connectBridge);
chrome.runtime.onInstalled.addListener(connectBridge);
chrome.alarms.create("reconnect-bridge", { periodInMinutes: alarmPeriodMinutes });
chrome.alarms.onAlarm.addListener(() => {
  connectBridge();
  void dropStaleGroups().catch(() => {});
});

connectBridge();
