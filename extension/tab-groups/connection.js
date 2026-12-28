// How the pages here reach patchrome: through the worker, which the daemon listens to. The daemon opens the viewer
// tabs and speaks to them itself.
globalThis.patchromeAsk = (question) => chrome.runtime.sendMessage({ kind: "remoteList", question });
