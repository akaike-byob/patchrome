const ask = (message) => chrome.runtime.sendMessage(message);
const element = (id) => document.getElementById(id);

let activeTabId;

function listItem(title, trailing, detail) {
  const item = document.createElement("li");
  item.className = "row";
  const label = document.createElement("div");
  label.className = "label";
  const name = document.createElement("span");
  name.textContent = title;
  name.title = title;
  label.append(name);
  if (detail !== undefined) {
    const line = document.createElement("span");
    line.className = "detail";
    line.textContent = detail;
    label.append(line);
  }
  item.append(label, trailing);
  return item;
}

function emptyItem(text) {
  const item = document.createElement("li");
  item.className = "muted";
  item.textContent = text;
  return item;
}

function show(state) {
  if (state.error !== undefined) {
    element("share-error").textContent = state.error;
    element("share-error").hidden = false;
    return;
  }
  element("share-error").hidden = true;
  element("link-dot").className = state.isConnected ? "dot on" : "dot";
  element("link-text").textContent = state.isConnected
    ? "Linked to patchrome"
    : state.isStandby
      ? "Another Chrome profile is linked"
      : "Not linked";
  element("link-help").hidden = state.isConnected || state.isStandby;
  element("link-help").textContent =
    `Run "patchrome extension install" in a terminal, then reload this extension. ${state.lastBridgeError ?? ""}`;
  element("pause").checked = state.isPaused;
  element("share").disabled = state.isPaused;

  const button = (text, message) => {
    const control = document.createElement("button");
    control.className = "small";
    control.textContent = text;
    control.addEventListener("click", () => void ask(message).then(show));
    return control;
  };
  const inUseHere = state.adoptedTabs.find((tab) => tab.tabId === activeTabId);
  element("this-tab-in-use").hidden = inUseHere === undefined;
  if (inUseHere !== undefined)
    element("this-tab-in-use").textContent = `Session ${inUseHere.session} can read and act on this tab now.`;
  element("adopted-tabs").replaceChildren(
    ...(state.adoptedTabs.length === 0
      ? [emptyItem("No session is using a tab of yours.")]
      : state.adoptedTabs.map((tab) =>
          listItem(tab.title, button("Take back", { kind: "takeBackTab", tabId: tab.tabId }), `session ${tab.session}`),
        )),
  );
  element("shared-tabs").replaceChildren(
    ...(state.sharedTabs.length === 0
      ? [emptyItem("No tab waiting.")]
      : state.sharedTabs.map((tab) => listItem(tab.title, button("Stop", { kind: "unshareTab", tabId: tab.tabId })))),
  );
  element("agent-tabs").replaceChildren(
    ...(state.agentTabs.length === 0
      ? [emptyItem("No tab open.")]
      : state.agentTabs.map((tab) => {
          const tag = document.createElement("span");
          tag.className = "tag";
          tag.textContent = "agent";
          return listItem(tab.title, tag);
        })),
  );
  element("counts").textContent = `Blocked sites: ${state.blockedCount}, always allowed: ${state.allowedCount}`;
}

async function shareActiveTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  show(await ask({ kind: "shareTab", tabId: tab.id }));
}

element("share").addEventListener("click", () => void shareActiveTab());
element("pause").addEventListener(
  "change",
  (event) => void ask({ kind: "setPaused", isPaused: event.target.checked }).then(show),
);
element("options").addEventListener("click", () => void chrome.runtime.openOptionsPage());

activeTabId = (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
show(await ask({ kind: "popupState" }));
