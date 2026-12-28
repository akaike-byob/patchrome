// The daemon calls these through its service worker handle. The extension injects nothing into pages.
// chrome.debugger.getTargets only lists targets, it attaches to none, so Chrome shows no debugging bar.

async function tabsOfTargets(targetIds) {
  const tabIdByTarget = new Map((await chrome.debugger.getTargets()).map((target) => [target.id, target.tabId]));
  const tabIds = targetIds.map((targetId) => tabIdByTarget.get(targetId)).filter((tabId) => tabId !== undefined);
  return Promise.all(tabIds.map((tabId) => chrome.tabs.get(tabId)));
}

// A group cannot span windows, and isolated sessions open in their own window, so each window gets a group.
// A tab already in a group keeps that group, so a new tab joins its session's group instead of starting one.
globalThis.patchromeGroupTabs = async ({ targetIds, title, color }) => {
  const tabsByWindow = new Map();
  for (const tab of await tabsOfTargets(targetIds))
    tabsByWindow.set(tab.windowId, [...(tabsByWindow.get(tab.windowId) ?? []), tab]);
  for (const tabs of tabsByWindow.values()) {
    const existingGroupId = tabs.find((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)?.groupId;
    const groupId = await chrome.tabs.group({
      tabIds: tabs.map((tab) => tab.id),
      ...(existingGroupId === undefined ? {} : { groupId: existingGroupId }),
    });
    await chrome.tabGroups.update(groupId, { title, color });
  }
};

globalThis.patchromeDescribeTabGroups = async ({ targetIds }) => {
  const tabCountByGroup = new Map();
  for (const tab of await tabsOfTargets(targetIds)) {
    if (tab.groupId === chrome.tabGroups.TAB_GROUP_ID_NONE) continue;
    tabCountByGroup.set(tab.groupId, (tabCountByGroup.get(tab.groupId) ?? 0) + 1);
  }
  return Promise.all(
    [...tabCountByGroup].map(async ([groupId, tabCount]) => {
      const group = await chrome.tabGroups.get(groupId);
      return { title: group.title ?? "", color: group.color, tabCount };
    }),
  );
};

// Chrome saves every tab group. A group whose tabs close, or that is open when Chrome quits, stays in the
// bookmarks bar as a saved group for good. Only ungrouping deletes it, so tabs leave their group before they close.
globalThis.patchromeUngroupTabs = async ({ targetIds }) => {
  const groupedTabIds = (await tabsOfTargets(targetIds))
    .filter((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)
    .map((tab) => tab.id);
  if (groupedTabIds.length > 0) await chrome.tabs.ungroup(groupedTabIds);
};

globalThis.patchromeUngroupEveryTab = async () => {
  const groupedTabIds = (await chrome.tabs.query({}))
    .filter((tab) => tab.groupId !== chrome.tabGroups.TAB_GROUP_ID_NONE)
    .map((tab) => tab.id);
  if (groupedTabIds.length > 0) await chrome.tabs.ungroup(groupedTabIds);
};

// A request to a person, in a window of its own: the page the person works in gets nothing added to it.
const handoffWindowSize = { width: 420, height: 260 };
const openHandoffs = new Map();

globalThis.patchromeAskForHandoff = async ({ questionId, targetId, session, reason, site }) => {
  const query = new URLSearchParams({ questionId, session, reason, site });
  // Chrome hides an isolated session's tab from extensions. The window then opens without its Show tab button.
  const [tab] = await tabsOfTargets([targetId]).catch(() => []);
  if (tab !== undefined) query.set("tabId", tab.id);
  return new Promise((answer, fail) => {
    const handoff = { windowId: undefined, answer };
    openHandoffs.set(questionId, handoff);
    chrome.windows
      .create({ url: `handoff.html?${query}`, type: "popup", focused: true, ...handoffWindowSize })
      .then((created) => {
        handoff.windowId = created.id;
        // The tab closed while the window was opening.
        if (!openHandoffs.has(questionId)) return closeWindow(created.id);
      })
      .catch((error) => {
        openHandoffs.delete(questionId);
        fail(error);
      });
  });
};

globalThis.patchromeCloseHandoffWindow = async ({ questionId }) => settleHandoff(questionId, "declined");

async function settleHandoff(questionId, answer) {
  const handoff = openHandoffs.get(questionId);
  if (handoff === undefined) return;
  openHandoffs.delete(questionId);
  handoff.answer(answer);
  if (handoff.windowId !== undefined) await closeWindow(handoff.windowId);
}

async function closeWindow(windowId) {
  await chrome.windows.remove(windowId).catch(() => {});
}

chrome.runtime.onMessage.addListener((message) => {
  if (message.kind === "handoffAnswer") void settleHandoff(message.questionId, message.answer);
});

chrome.windows.onRemoved.addListener((windowId) => {
  for (const [questionId, handoff] of openHandoffs)
    if (handoff.windowId === windowId) void settleHandoff(questionId, "declined");
});

// Tab events wake the worker if Chrome ever suspends it.
chrome.tabs.onCreated.addListener(() => {});

// The list behind the button asks the daemon through here: the daemon waits in patchromeNextRemoteListRequest and
// answers with patchromeAnswerRemoteList.
const waitingQuestions = [];
const answersByRequest = new Map();
let giveToDaemon;

globalThis.patchromeNextRemoteListRequest = () =>
  new Promise((resolve) => {
    const waiting = waitingQuestions.shift();
    if (waiting === undefined) giveToDaemon = resolve;
    else resolve(waiting);
  });

globalThis.patchromeAnswerRemoteList = async ({ requestId, answer }) => {
  answersByRequest.get(requestId)?.(answer);
  answersByRequest.delete(requestId);
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.kind !== "remoteList") return false;
  const request = { requestId: crypto.randomUUID(), question: message.question };
  answersByRequest.set(request.requestId, sendResponse);
  if (giveToDaemon === undefined) waitingQuestions.push(request);
  else {
    giveToDaemon(request);
    giveToDaemon = undefined;
  }
  // Keeps sendResponse open for the answer.
  return true;
});

// Passkey requests of every site, while a person views a tab from another machine. The daemon turns this on and off,
// waits in patchromeNextPasskeyEvent and answers with patchromeAnswerPasskey.
const passkeys = chrome.webAuthenticationProxy;
const waitingPasskeyEvents = [];
let givePasskeyEvent;

function reportPasskeyEvent(event) {
  if (givePasskeyEvent === undefined) return waitingPasskeyEvents.push(event);
  givePasskeyEvent(event);
  givePasskeyEvent = undefined;
}

globalThis.patchromeCatchPasskeys = async ({ isCatching }) => {
  if (isCatching) {
    const problem = await passkeys.attach();
    if (problem) throw new Error(problem);
    return;
  }
  await passkeys.detach();
  // Lets the daemon stop waiting.
  reportPasskeyEvent({ kind: "stopped" });
};

globalThis.patchromeNextPasskeyEvent = () =>
  new Promise((resolve) => {
    const waiting = waitingPasskeyEvents.shift();
    if (waiting === undefined) givePasskeyEvent = resolve;
    else resolve(waiting);
  });

globalThis.patchromeAnswerPasskey = async ({ requestId, isNew, answerJson }) => {
  const answer =
    answerJson === undefined
      ? { requestId, error: { name: "NotAllowedError", message: "The operation either timed out or was not allowed." } }
      : { requestId, responseJson: answerJson };
  await (isNew ? passkeys.completeCreateRequest(answer) : passkeys.completeGetRequest(answer));
};

passkeys.onGetRequest.addListener(({ requestId, requestDetailsJson }) =>
  reportPasskeyEvent({ kind: "asked", requestId, isNew: false, optionsJson: requestDetailsJson }),
);
passkeys.onCreateRequest.addListener(({ requestId, requestDetailsJson }) =>
  reportPasskeyEvent({ kind: "asked", requestId, isNew: true, optionsJson: requestDetailsJson }),
);
passkeys.onRequestCanceled.addListener((requestId) => reportPasskeyEvent({ kind: "canceled", requestId }));
// Sites offer a passkey only where this says yes. The person's machine decides once it is asked.
passkeys.onIsUvpaaRequest.addListener(({ requestId }) => passkeys.completeIsUvpaaRequest({ requestId, isUvpaa: true }));
