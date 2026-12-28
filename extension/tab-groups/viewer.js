// Shows one tab of patchrome on another machine and sends back what the person does in it. connection.js, or the
// daemon, calls patchromeStart once and patchromeShow for each piece of news, and hears this page through
// patchromeSend.

const byId = (id) => document.getElementById(id);
const stage = byId("stage");
const canvas = byId("page");
const keys = byId("keys");
const address = byId("address");
const choices = byId("choices");
const context = canvas.getContext("2d");
const isMac = navigator.platform.startsWith("Mac");

const say = (message) => globalThis.patchromeSend(JSON.stringify(message));
const send = (input) => say({ input });

// --- Pictures

// The remote page's size in its own pixels, which the canvas is laid out by whatever detail a picture has.
let pageSize = { width: 1280, height: 800 };
let decoder;
let pictureNumber = 0;
let lastDrawnNumber = 0;
const decodingPictures = [];
// Sharp pictures have twice the page's detail.
const canvasDetail = 2;

function fitPage() {
  const scale = Math.min(stage.clientWidth / pageSize.width, stage.clientHeight / pageSize.height);
  const width = pageSize.width * scale;
  const height = pageSize.height * scale;
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  canvas.style.left = `${(stage.clientWidth - width) / 2}px`;
}

// Past this many pixels a server's processor falls behind, so a larger viewer shows the page enlarged.
const largestPageAreaPx = 2560 * 1600;
const smallestPageSidePx = 200;
const resizeRestMs = 150;
let isConnected = false;
let resizeTimer;

// The remote page takes the size of this tab, so it fills it.
function sendSize() {
  const { clientWidth, clientHeight } = stage;
  // Chrome lays out no page in a window that is minimized.
  if (!isConnected || clientWidth === 0 || clientHeight === 0) return;
  const scale = Math.min(1, Math.sqrt(largestPageAreaPx / (clientWidth * clientHeight)));
  const sidePx = (px) => Math.min(4000, Math.max(smallestPageSidePx, Math.round(px * scale)));
  send({ input: "size", widthPx: sidePx(clientWidth), heightPx: sidePx(clientHeight) });
}

new ResizeObserver(() => {
  fitPage();
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(sendSize, resizeRestMs);
}).observe(stage);

// A sharp picture can finish decoding after the video that follows it, so an older one is never drawn over a newer.
function draw(image, { number, pageWidth, pageHeight }) {
  if (number > lastDrawnNumber) {
    lastDrawnNumber = number;
    notePageSize(pageWidth, pageHeight);
    // One canvas size for video and sharp pictures. Chrome can show a resized canvas at its old scale for a moment.
    const width = pageWidth * canvasDetail;
    const height = pageHeight * canvasDetail;
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    context.drawImage(image, 0, 0, width, height);
    byId("ended").hidden = true;
    canvas.classList.remove("lost");
    canvas.classList.add("drawn");
  }
  image.close();
  send({ input: "seen" });
}

// Chrome has fromBase64 since version 140.
function bytesOf(base64) {
  return Uint8Array.fromBase64?.(base64) ?? Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
}

function startDecoder(codec) {
  if (decoder?.state === "configured") decoder.close();
  decodingPictures.length = 0;
  decoder = new VideoDecoder({
    output: (frame) => draw(frame, decodingPictures.shift()),
    // Coming back to the tab starts the video over from a whole picture.
    error: () => send({ input: "watch", isWatching: true }),
  });
  decoder.configure({ codec, optimizeForLatency: true });
}

// Called with the picture of that size, or the picture before it would be stretched to the new shape.
function notePageSize(width, height) {
  if (pageSize.width === width && pageSize.height === height) return;
  pageSize = { width, height };
  fitPage();
}

function showVideo({ dataBase64, isKey, codec, width, height }) {
  const number = ++pictureNumber;
  if (isKey) startDecoder(codec);
  if (decoder?.state !== "configured") return send({ input: "seen" });
  decodingPictures.push({ number, pageWidth: width, pageHeight: height });
  decoder.decode(
    new EncodedVideoChunk({
      type: isKey ? "key" : "delta",
      timestamp: number * 16_667,
      data: bytesOf(dataBase64),
    }),
  );
}

async function showPicture({ dataBase64, width, height }) {
  const number = ++pictureNumber;
  const picture = await createImageBitmap(new Blob([bytesOf(dataBase64)]));
  draw(picture, { number, pageWidth: width, pageHeight: height });
}

// --- News from the other machine

let isAskingText = false;
let shownDialogId;

globalThis.patchromeShow = (news) => {
  switch (news.kind) {
    case "machine":
      byId("machine-name").textContent = news.machine;
      byId("ended-reason").textContent = `Connecting to ${news.machine}`;
      return;
    case "video":
      return showVideo(news);
    case "picture":
      return void showPicture(news);
    case "state":
      return showState(news);
    case "passkey":
      return showPasskeyRequest(news.request);
    case "loading":
      return showLoading(news.isLoading);
    case "cursor":
      canvas.style.cursor = news.shape;
      return;
    case "copied":
      return void keepCopied(news.text);
    case "choices":
      return showChoices(news);
    case "ended":
      // A picture that is still decoding must not hide this.
      lastDrawnNumber = ++pictureNumber;
      isConnected = false;
      showLoading(false);
      showPasskeyRequest(undefined);
      byId("ended-reason").textContent = news.reason;
      byId("reconnect").hidden = false;
      byId("ended").classList.remove("connecting");
      byId("ended").hidden = false;
      canvas.classList.add("lost");
  }
};

// Cut text leaves the page only once the clipboard here has it.
let isCutting = false;

async function keepCopied(text) {
  const isCut = isCutting;
  isCutting = false;
  try {
    await navigator.clipboard.writeText(text);
    if (isCut) send({ input: "key", key: "Delete", held: [], isFromMac: isMac });
  } catch {
    byId("failure").textContent = "Copying failed. Click in this tab, then copy again.";
  }
}

function showLoading(isLoading) {
  document.body.classList.toggle("loading", isLoading);
  stage.setAttribute("aria-busy", String(isLoading));
}

function showState({ title, url, dialog, handoffReason, failure }) {
  // The other machine takes input from its first news on.
  if (!isConnected) {
    isConnected = true;
    sendSize();
    send({ input: "can-use-passkeys" });
  }
  if (title !== "" || dialog === undefined) document.title = title || url;
  if (document.activeElement !== address) address.value = url.startsWith("about:blank") ? "" : url;
  byId("failure").textContent = failure ?? "";
  byId("handoff").hidden = handoffReason === undefined;
  byId("handoff-reason").textContent = handoffReason ?? "";
  byId("ask").hidden = dialog === undefined;
  if (dialog === undefined || dialog.id === shownDialogId) return;
  shownDialogId = dialog.id;
  isAskingText = dialog.type === "prompt";
  byId("question").textContent = dialog.message || "The page asks you to confirm.";
  byId("cancel").hidden = dialog.type === "alert";
  byId("answer").hidden = !isAskingText;
  byId("answer").value = "";
  (isAskingText ? byId("answer") : byId("accept")).focus();
}

function showChoices({ choices: options, left, top, width }) {
  const place = canvas.getBoundingClientRect();
  const around = stage.getBoundingClientRect();
  choices.replaceChildren(
    ...options.map(({ label, isDisabled, isChosen }) => {
      const option = new Option(label, "", isChosen, isChosen);
      option.disabled = isDisabled;
      return option;
    }),
  );
  // A size of 1 would make it a closed dropdown again.
  choices.size = Math.max(2, Math.min(options.length, 12));
  choices.style.minWidth = `${width * place.width}px`;
  choices.hidden = false;
  const topPx = place.top - around.top + top * place.height;
  choices.style.left = `${place.left - around.left + left * place.width}px`;
  choices.style.top = `${Math.max(0, Math.min(topPx, around.height - choices.offsetHeight))}px`;
  choices.focus();
}

function choose() {
  if (choices.hidden || choices.selectedIndex < 0) return;
  send({ input: "choose", index: choices.selectedIndex });
  hideChoices();
}

function hideChoices() {
  choices.hidden = true;
  keys.focus({ preventScroll: true });
}

choices.addEventListener("click", choose);
choices.addEventListener("keydown", (event) => {
  if (event.key === "Enter") choose();
  if (event.key === "Escape" || event.key === "Tab") hideChoices();
  event.stopPropagation();
});
choices.addEventListener("blur", () => {
  choices.hidden = true;
});

// --- Mouse

const buttons = ["left", "middle", "right"];
let waitingMove;
let waitingWheel;

function placeOf(event) {
  const { left, top, width, height } = canvas.getBoundingClientRect();
  const share = (value) => Math.min(1, Math.max(0, value));
  return { x: share((event.clientX - left) / width), y: share((event.clientY - top) / height) };
}

function heldIn(event) {
  return [
    ...(event.shiftKey ? ["Shift"] : []),
    ...(event.ctrlKey ? ["Control"] : []),
    ...(event.altKey ? ["Alt"] : []),
    ...(event.metaKey ? ["Meta"] : []),
  ];
}

// A mouse reports far more often than a screen draws, so each drawn frame sends one move and one turn of the wheel.
function sendWaiting() {
  if (waitingMove !== undefined) send({ input: "move", ...waitingMove });
  if (waitingWheel !== undefined) send({ input: "wheel", ...waitingWheel });
  waitingMove = undefined;
  waitingWheel = undefined;
}

function sendOnNextFrame() {
  if (waitingMove === undefined && waitingWheel === undefined) requestAnimationFrame(sendWaiting);
}

canvas.addEventListener("pointermove", (event) => {
  sendOnNextFrame();
  waitingMove = placeOf(event);
});

let heldButton;

function sendPress(input, event) {
  // A cancelled press names no button.
  const button = buttons[event.button] ?? heldButton;
  heldButton = input === "down" ? button : undefined;
  if (button === undefined) return;
  sendWaiting();
  send({ input, ...placeOf(event), button, clickCount: Math.min(3, Math.max(1, clickCount)), held: heldIn(event) });
}

// Pointer events carry no click count, so presses close together in time and place are counted here.
let clickCount = 1;
let lastPress = { atMs: 0, x: 0, y: 0 };
canvas.addEventListener("pointerdown", (event) => {
  event.preventDefault();
  keys.focus({ preventScroll: true });
  const isRepeat =
    event.timeStamp - lastPress.atMs < 500 && Math.hypot(event.clientX - lastPress.x, event.clientY - lastPress.y) < 5;
  clickCount = isRepeat ? (clickCount % 3) + 1 : 1;
  lastPress = { atMs: event.timeStamp, x: event.clientX, y: event.clientY };
  canvas.setPointerCapture(event.pointerId);
  sendPress("down", event);
});
canvas.addEventListener("pointerup", (event) => sendPress("up", event));
canvas.addEventListener("pointercancel", (event) => sendPress("up", event));
canvas.addEventListener("contextmenu", (event) => event.preventDefault());

const pxPerLine = 40;
canvas.addEventListener(
  "wheel",
  (event) => {
    // Pinching to zoom arrives as a wheel with Control held, and zooms this tab.
    if (event.ctrlKey) return;
    event.preventDefault();
    sendOnNextFrame();
    const unitPx = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? pxPerLine : 1;
    waitingWheel = {
      ...placeOf(event),
      deltaXPx: (waitingWheel?.deltaXPx ?? 0) + event.deltaX * unitPx,
      deltaYPx: (waitingWheel?.deltaYPx ?? 0) + event.deltaY * unitPx,
    };
  },
  { passive: false },
);

// --- Keys

const longestPaste = 1_000_000;
const modifierKeys = new Set(["Shift", "Control", "Alt", "Meta", "CapsLock", "Fn", "AltGraph", "NumLock"]);
// Zoom, printing, switching tabs and the like stay with this Chrome, and paste arrives as an event of its own.
const ownShortcuts = new Set("vwtnqfp+-=0123456789");

function runShortcut(key) {
  switch (key) {
    case "c":
      isCutting = false;
      send({ input: "copy", isCut: false });
      return true;
    case "x":
      isCutting = true;
      send({ input: "copy", isCut: false });
      return true;
    case "l":
      address.focus();
      address.select();
      return true;
    case "r":
      send({ input: "reload" });
      return true;
    case "[":
      send({ input: "back" });
      return true;
    case "]":
      send({ input: "forward" });
      return true;
    default:
      return false;
  }
}

keys.addEventListener("keydown", (event) => {
  // An input method is still building the character; compositionend brings it.
  if (event.isComposing || ["Dead", "Process", "Unidentified"].includes(event.key) || modifierKeys.has(event.key))
    return;
  const isShortcut = (isMac ? event.metaKey : event.ctrlKey) && !event.altKey;
  const key = event.key.toLowerCase();
  if (isShortcut && ownShortcuts.has(key)) return;
  event.preventDefault();
  if (isShortcut && !event.shiftKey && runShortcut(key)) return;
  const isCharacter = /^.$/su.test(event.key);
  const isTyped = !event.ctrlKey && !event.metaKey && (!event.altKey || isMac);
  if (isCharacter && (isTyped || event.getModifierState("AltGraph"))) send({ input: "text", text: event.key });
  else send({ input: "key", key: event.key, held: heldIn(event), isFromMac: isMac });
});

function sendTyped() {
  if (keys.value !== "") send({ input: "text", text: keys.value });
  keys.value = "";
}
keys.addEventListener("compositionend", () => setTimeout(sendTyped));
// Dictation and the emoji picker put text in without a key.
keys.addEventListener("input", (event) => {
  if (!event.isComposing) sendTyped();
});
keys.addEventListener("paste", (event) => {
  event.preventDefault();
  const text = event.clipboardData.getData("text/plain");
  if (text.length > longestPaste) byId("failure").textContent = "This text is too long to paste here.";
  else if (text !== "") send({ input: "text", text });
});

// --- The bars

byId("toolbar").addEventListener("submit", (event) => {
  event.preventDefault();
  if (address.value.trim() === "") return;
  send({ input: "goto", address: address.value.trim() });
  keys.focus({ preventScroll: true });
});
for (const input of ["back", "forward", "reload"]) byId(input).addEventListener("click", () => send({ input }));
byId("ask").addEventListener("submit", (event) => {
  event.preventDefault();
  answerDialog(true);
});
byId("cancel").addEventListener("click", () => answerDialog(false));

function answerDialog(isAccepted) {
  send({
    input: "answer-dialog",
    dialogId: shownDialogId,
    isAccepted,
    ...(isAccepted && isAskingText ? { text: byId("answer").value } : {}),
  });
  byId("ask").hidden = true;
  keys.focus({ preventScroll: true });
}

byId("handoff-done").addEventListener("click", () => send({ input: "answer-handoff", answer: "done" }));
byId("handoff-declined").addEventListener("click", () => send({ input: "answer-handoff", answer: "declined" }));
byId("reconnect").addEventListener("click", () => {
  byId("ended").classList.add("connecting");
  byId("reconnect").hidden = true;
  say({ viewer: "reconnect" });
});

// --- Passkeys
//
// A passkey answers only to its own site, so this Chrome opens a small page of that site and asks there. The person
// says yes here first: the other machine could otherwise open Chrome's prompt for any site at any time.

let passkeyRequest;
let passkeyWindowId;

function showPasskeyRequest(request) {
  passkeyRequest = request;
  byId("passkey").hidden = request === undefined;
  if (passkeyWindowId !== undefined) void chrome.windows.remove(passkeyWindowId).catch(() => {});
  if (request === undefined) return;
  byId("passkey-site").textContent = new URL(request.origin).host;
  byId("passkey-wish").textContent = request.isNew
    ? "wants to save a new passkey on this computer."
    : "asks for your passkey, which is on this computer.";
  byId("passkey-used").textContent = request.isNew ? "Save passkey" : "Use passkey";
}

function answerPasskey(requestId, answerJson) {
  // The site gave up, or asked again.
  if (passkeyRequest?.requestId !== requestId) return;
  send({ input: "answer-passkey", requestId, ...(answerJson === undefined ? {} : { answerJson }) });
  showPasskeyRequest(undefined);
}

byId("passkey-declined").addEventListener("click", () => answerPasskey(passkeyRequest.requestId));
byId("passkey-used").addEventListener("click", () => void usePasskey());

async function usePasskey() {
  const request = passkeyRequest;
  byId("passkey").hidden = true;
  try {
    answerPasskey(request.requestId, await askSiteForPasskey(request));
  } catch (error) {
    if (passkeyRequest?.requestId !== request.requestId) return;
    // The person closed the prompt or its window.
    if (error.name !== "NotAllowedError") byId("failure").textContent = `The passkey did not work: ${error.message}`;
    answerPasskey(request.requestId);
  }
}

const passkeyWindowSize = { width: 480, height: 600 };
const sitePageWaitMs = 15_000;
const focusWaitMs = 5_000;

async function askSiteForPasskey({ origin, isNew, optionsJson }) {
  // The other machine names the site, and only a plain https address may open here.
  if (new URL(origin).origin !== origin || !origin.startsWith("https://"))
    throw new Error("the site has no secure address.");
  const options = JSON.parse(optionsJson);
  delete options.extensions?.remoteDesktopClientOverride;
  const { id, tabs } = await chrome.windows.create({
    url: "about:blank",
    type: "popup",
    focused: true,
    ...passkeyWindowSize,
  });
  passkeyWindowId = id;
  const target = { tabId: tabs[0].id };
  const run = async (expression, more) => {
    const { result, exceptionDetails } = await chrome.debugger.sendCommand(target, "Runtime.evaluate", {
      expression,
      returnByValue: true,
      ...more,
    });
    if (exceptionDetails !== undefined)
      throw new Error(exceptionDetails.exception?.description ?? "the site's page failed.");
    return result.value;
  };
  try {
    await chrome.debugger.attach(target, "1.3");
    // Chrome gives passkeys only to a page that really came from the site. This one is small and runs no script.
    await chrome.debugger.sendCommand(target, "Page.navigate", { url: `${origin}/robots.txt` });
    const deadlineMs = Date.now() + sitePageWaitMs;
    while (!(await run(`location.origin === ${JSON.stringify(origin)} && document.readyState === "complete"`))) {
      if (Date.now() > deadlineMs) throw new Error(`${origin} did not open here.`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    // Chrome turns down a page without the focus, which a new window gets a moment later.
    const focusDeadlineMs = Date.now() + focusWaitMs;
    while (!(await run("document.hasFocus()")) && Date.now() < focusDeadlineMs) {
      await chrome.windows.update(id, { focused: true });
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const { answerJson, error } = await run(
      `(${requestPasskeyInPage.toString()})(${JSON.stringify(options)}, ${isNew})`,
      {
        awaitPromise: true,
        userGesture: true,
      },
    );
    if (error !== undefined) throw Object.assign(new Error(error.message), { name: error.name });
    return answerJson;
  } finally {
    if (passkeyWindowId === id) passkeyWindowId = undefined;
    await chrome.windows.remove(id).catch(() => {});
  }
}

// Runs inside the site's page.
async function requestPasskeyInPage(options, isNew) {
  try {
    document.title = `Passkey for ${location.host}`;
    document.body.replaceChildren();
  } catch {
    // Only looks.
  }
  const text = (buffer) =>
    buffer == null
      ? undefined
      : btoa(Array.from(new Uint8Array(buffer), (byte) => String.fromCharCode(byte)).join(""))
          .replaceAll("+", "-")
          .replaceAll("/", "_")
          .replaceAll("=", "");
  try {
    const credential = isNew
      ? await navigator.credentials.create({ publicKey: PublicKeyCredential.parseCreationOptionsFromJSON(options) })
      : await navigator.credentials.get({ publicKey: PublicKeyCredential.parseRequestOptionsFromJSON(options) });
    try {
      return { answerJson: JSON.stringify(credential.toJSON()) };
    } catch {
      // A password manager answers with an object of its own, which Chrome's toJSON refuses.
    }
    const { response } = credential;
    const answer = {
      id: credential.id,
      rawId: text(credential.rawId),
      type: "public-key",
      authenticatorAttachment: credential.authenticatorAttachment ?? "platform",
      clientExtensionResults: credential.getClientExtensionResults?.() ?? {},
      response: isNew
        ? {
            clientDataJSON: text(response.clientDataJSON),
            attestationObject: text(response.attestationObject),
            authenticatorData: text(response.getAuthenticatorData()),
            publicKey: text(response.getPublicKey()),
            publicKeyAlgorithm: response.getPublicKeyAlgorithm(),
            transports: response.getTransports(),
          }
        : {
            clientDataJSON: text(response.clientDataJSON),
            authenticatorData: text(response.authenticatorData),
            signature: text(response.signature),
            userHandle: text(response.userHandle),
          },
    };
    return { answerJson: JSON.stringify(answer) };
  } catch (error) {
    return { error: { name: error.name, message: error.message } };
  }
}

// --- Start

globalThis.patchromeStart = () => {
  keys.focus({ preventScroll: true });
  say({ viewer: "ready" });
};
// Where the daemon opened the page, it starts it the first time. After a reload the page starts itself.
if (globalThis.patchromeSend !== undefined) globalThis.patchromeStart();

// Patchright makes every page believe it is visible, so the tab strip says whether anyone looks at this one.
void chrome.tabs.getCurrent().then((viewerTab) => {
  const { id } = viewerTab;
  let { windowId } = viewerTab;
  let isWatching = true;
  // Dragged into another window, the tab is the one in front there.
  chrome.tabs.onAttached.addListener((tabId, { newWindowId }) => {
    if (tabId !== id) return;
    windowId = newWindowId;
    isWatching = true;
    send({ input: "watch", isWatching });
  });
  chrome.tabs.onActivated.addListener((activated) => {
    if (activated.windowId !== windowId || (activated.tabId === id) === isWatching) return;
    isWatching = activated.tabId === id;
    send({ input: "watch", isWatching });
  });
});
