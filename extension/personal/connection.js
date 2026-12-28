// How the pages here reach patchrome on other machines: through a program of their own, which Chrome ends when the
// page closes. The bundled extension has a connection.js of its own; `patchrome extension install` adds the pages
// that both extensions share.
const remoteHostName = "dev.patchrome.remote";

function openHost(hear, ended) {
  const port = chrome.runtime.connectNative(remoteHostName);
  const piecesBySplitId = new Map();
  port.onMessage.addListener((message) => {
    if (message.splitId === undefined) return hear(message);
    // The host splits a message over Chrome's 1 MB limit into pieces.
    const pieces = piecesBySplitId.get(message.splitId) ?? [];
    pieces[message.index] = message.text;
    piecesBySplitId.set(message.splitId, pieces);
    if (message.index !== message.count - 1) return;
    piecesBySplitId.delete(message.splitId);
    hear(JSON.parse(pieces.join("")));
  });
  port.onDisconnect.addListener(() => {
    const reason = chrome.runtime.lastError?.message ?? "";
    ended(
      reason.includes("not found")
        ? 'Run "patchrome extension update" in a terminal, then try again.'
        : `patchrome stopped. ${reason}`,
    );
  });
  return port;
}

function tellHost(port, message) {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a runtime Port, which takes no origin
  port.postMessage(message);
}

// --- The list in the popup

let listHost;
let lastQuestionId = 0;
const waitingQuestions = new Map();

function viewerUrl(remote) {
  return `${chrome.runtime.getURL("viewer.html")}?${new URLSearchParams(remote)}`;
}

globalThis.patchromeAsk = async (question) => {
  if (question.ask === "open-tab") {
    const { machine, profile, session, tab } = question;
    await chrome.tabs.create({ url: viewerUrl({ machine, profile, session, tab }) });
    return {};
  }
  listHost ??= openHost(
    ({ id, answer }) => {
      waitingQuestions.get(id)?.(answer);
      waitingQuestions.delete(id);
    },
    (error) => {
      listHost = undefined;
      for (const answer of waitingQuestions.values()) answer({ error });
      waitingQuestions.clear();
    },
  );
  const id = ++lastQuestionId;
  return new Promise((resolve) => {
    waitingQuestions.set(id, resolve);
    tellHost(listHost, { ...question, id });
  });
};

// --- A viewer tab, whose address names the remote tab, so it also comes back after a restart of Chrome

const { machine, isPopup, ...remote } = Object.fromEntries(new URLSearchParams(location.search));
let viewerHost;
// Each connection gets its own, so the end of an earlier one never touches this one.
let viewId;

async function hearRemote({ connected, disconnected, answer }) {
  const show = globalThis.patchromeShow;
  if (connected) return tellHost(viewerHost, { ask: "say", request: { kind: "view", viewId, ...remote } });
  if (disconnected !== undefined) return show({ kind: "ended", reason: disconnected });
  if (answer.kind === "update") {
    if (answer.update.kind !== "opened") return show(answer.update);
    const { id, index } = await chrome.tabs.getCurrent();
    const url = viewerUrl({ ...remote, machine, tab: answer.update.tab, isPopup: "yes" });
    await chrome.tabs.create({ url, openerTabId: id, index: index + 1 });
  }
  // A window that a click opened, such as a login, closes here when it closes there.
  if (answer.kind === "ended") {
    if (isPopup === undefined) show({ kind: "ended", reason: answer.reason });
    else await chrome.tabs.remove((await chrome.tabs.getCurrent()).id);
  }
}

if (machine !== undefined)
  globalThis.patchromeSend = (json) => {
    const { viewer, input } = JSON.parse(json);
    if (viewer === undefined) {
      if (viewerHost !== undefined) tellHost(viewerHost, { ask: "say", request: { kind: "input", viewId, input } });
      return;
    }
    globalThis.patchromeShow({ kind: "machine", machine });
    viewerHost?.disconnect();
    viewId = crypto.randomUUID();
    viewerHost = openHost(
      (message) => void hearRemote(message),
      (reason) => {
        viewerHost = undefined;
        globalThis.patchromeShow({ kind: "ended", reason });
      },
    );
    tellHost(viewerHost, { ask: "connect", machine });
  };
