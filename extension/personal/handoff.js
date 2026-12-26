const query = new URLSearchParams(location.search);
// The reason comes from an agent, which may quote a web page: it is shown as text and never read as HTML.
for (const field of ["reason", "session", "site"]) document.getElementById(field).textContent = query.get(field);
for (const button of document.querySelectorAll("button[data-answer]")) {
  button.addEventListener("click", () =>
    chrome.runtime.sendMessage({
      kind: "handoffAnswer",
      questionId: query.get("questionId"),
      answer: button.dataset.answer,
    }),
  );
}

const askedTabId = query.has("tabId") ? Number(query.get("tabId")) : undefined;
if (askedTabId !== undefined) {
  const showTab = document.getElementById("show-tab");
  showTab.hidden = false;
  showTab.addEventListener("click", () => void bringToFront(askedTabId));
}

// As tall as its content, and beside the tab's window when the screen has room: a window on top of the tab goes
// behind it at the first click there.
const gapPx = 12;
const own = await chrome.windows.getCurrent();
const height = document.body.offsetHeight + (window.outerHeight - window.innerHeight);
await chrome.windows.update(own.id, {
  height,
  ...(askedTabId === undefined ? {} : await placeBesideTab(askedTabId)),
});

async function bringToFront(tabId) {
  const { windowId } = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(windowId, { focused: true });
}

async function placeBesideTab(tabId) {
  const { windowId } = await chrome.tabs.get(tabId);
  const beside = await chrome.windows.get(windowId);
  const screenRight = screen.availLeft + screen.availWidth;
  const rightOfTab = beside.left + beside.width + gapPx;
  const leftOfTab = beside.left - own.width - gapPx;
  if (rightOfTab + own.width <= screenRight) return { left: rightOfTab, top: beside.top };
  if (leftOfTab >= screen.availLeft) return { left: leftOfTab, top: beside.top };
  return { left: Math.min(beside.left + beside.width, screenRight) - own.width - gapPx, top: beside.top + gapPx };
}
