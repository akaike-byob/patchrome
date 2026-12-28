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

function show(state) {
  if (state.error !== undefined) {
    element("share-error").textContent = state.error;
    element("share-error").hidden = false;
    return;
  }
  element("share-error").hidden = true;
  element("link-text").className = state.isConnected && !state.isPaused ? "on" : "";
  element("link-text").textContent = state.isPaused
    ? "Paused. Agents cannot use this Chrome."
    : state.isConnected
      ? "Ready for agents"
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
  element("share").hidden = inUseHere !== undefined || state.sharedTabs.some((tab) => tab.tabId === activeTabId);
  element("this-tab-in-use").hidden = inUseHere === undefined;
  if (inUseHere !== undefined)
    element("this-tab-in-use").textContent = `Session "${inUseHere.session}" can read this tab and act on it now.`;
  const rows = [
    ...state.adoptedTabs.map((tab) =>
      listItem(tab.title, button("Take back", { kind: "takeBackTab", tabId: tab.tabId }), `Used by ${tab.session}`),
    ),
    ...state.sharedTabs.map((tab) =>
      listItem(
        tab.title,
        button("Stop sharing", { kind: "unshareTab", tabId: tab.tabId }),
        "Shared by you, not in use",
      ),
    ),
    ...state.agentTabs.map((tab) => listItem(tab.title, "", "Opened by an agent")),
  ];
  element("tabs").replaceChildren(...rows);
  element("tabs-section").hidden = rows.length === 0;
  element("counts").textContent =
    state.blockedCount + state.allowedCount === 0
      ? "Agents ask before they use your tabs"
      : `${state.blockedCount} blocked and ${state.allowedCount} always allowed`;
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
