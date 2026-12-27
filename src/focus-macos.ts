// Keeps patchrome's Chrome behind the app the person works in, run by the system's osascript. macOS tells it the
// moment an app takes the front. Two Chromes share one bundle id, so it knows its own by the process that holds the
// profile: Chrome writes that pid into the SingletonLock link before its first window opens.
// Lines it reads: "guard MS" sends Chrome back for that long, "allow MS" lets Chrome come forward for that long.
// "popup" says that a page just opened a tab or window, and sends Chrome back if that brought it forward.
// It answers "ready" once and "allowed" to each allow. It ends with the daemon, when its input closes.
export const macosFocusScript = `
ObjC.import("AppKit");
ObjC.import("CoreGraphics");
ObjC.import("stdlib");
function run(argv) {
  const lockPath = argv[0] + "/SingletonLock";
  const workspace = $.NSWorkspace.sharedWorkspace;
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const say = (line) => output.writeData($(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  const isOwnChrome = (app) => {
    const holder = $.NSFileManager.defaultManager.destinationOfSymbolicLinkAtPathError(lockPath, $());
    return !holder.isNil() && holder.js.split("-").pop() === String(app.processIdentifier);
  };
  // A click in the Dock or on a window, or letting go of Command after Command-Tab, comes just before the switch.
  const deliberateWithinS = 0.2;
  const [mouseDown, mouseUp, modifierChanged] = [1, 2, 12];
  const isDeliberate = () =>
    [mouseDown, mouseUp, modifierChanged].some((kind) => Number($.CGEventSourceSecondsSinceLastEventType(0, kind)) < deliberateWithinS);

  let guardUntilMs = 0;
  let allowUntilMs = 0;
  // When Chrome last came forward without a sign that the person asked for it.
  let cameForwardAtMs = 0;
  let personApp;
  const front = workspace.frontmostApplication;
  if (!front.isNil() && !isOwnChrome(front)) personApp = front;

  const ignoringOtherApps = 2;
  const giveBack = () => {
    if (personApp === undefined || personApp.terminated || personApp.hidden) return;
    personApp.activateWithOptions(ignoringOtherApps);
  };
  // A starting Chrome can miss or undo the first switch, so a few looks follow it.
  let looksLeft = 0;
  const watcher = {
    "activated:": {
      types: ["void", ["id"]],
      implementation: (note) => {
        const app = note.userInfo.objectForKey("NSWorkspaceApplicationKey");
        if (!isOwnChrome(app)) {
          personApp = app;
          cameForwardAtMs = 0;
          looksLeft = 0;
          return;
        }
        const nowMs = Date.now();
        if (nowMs < allowUntilMs || isDeliberate()) return;
        cameForwardAtMs = nowMs;
        if (nowMs > guardUntilMs) return;
        giveBack();
        looksLeft = 5;
      },
    },
    "look:": {
      types: ["void", ["id"]],
      implementation: () => {
        if (looksLeft === 0) return;
        looksLeft -= 1;
        if (Date.now() < allowUntilMs || isDeliberate()) looksLeft = 0;
        else if (isOwnChrome(workspace.frontmostApplication)) giveBack();
      },
    },
    "heard:": {
      types: ["void", ["id"]],
      implementation: () => {
        const chunk = input.availableData;
        if (Number(chunk.length) === 0) return $.exit(0);
        for (const line of $.NSString.alloc.initWithDataEncoding(chunk, $.NSUTF8StringEncoding).js.split("\\n")) {
          const [order, ms] = line.split(" ");
          if (order === "guard") guardUntilMs = Math.max(guardUntilMs, Date.now() + Number(ms));
          // Chrome comes forward 4 to 330 ms before the daemon hears of the popup, and now and then after.
          if (order === "popup") {
            if (Date.now() - cameForwardAtMs < 1000) {
              giveBack();
              looksLeft = 5;
            } else if (!isOwnChrome(workspace.frontmostApplication)) guardUntilMs = Math.max(guardUntilMs, Date.now() + 1000);
          }
          if (order === "allow") {
            allowUntilMs = Date.now() + Number(ms);
            looksLeft = 0;
            say("allowed");
          }
        }
        input.waitForDataInBackgroundAndNotify;
      },
    },
  };
  ObjC.registerSubclass({ name: "PatchromeFocusWatcher", methods: watcher });
  const target = $.PatchromeFocusWatcher.alloc.init;
  workspace.notificationCenter.addObserverSelectorNameObject(target, "activated:", "NSWorkspaceDidActivateApplicationNotification", $());
  $.NSNotificationCenter.defaultCenter.addObserverSelectorNameObject(target, "heard:", "NSFileHandleDataAvailableNotification", input);
  $.NSTimer.scheduledTimerWithTimeIntervalTargetSelectorUserInfoRepeats(0.1, target, "look:", $(), true);
  input.waitForDataInBackgroundAndNotify;
  say("ready");
  $.NSRunLoop.currentRunLoop.run;
}
`;
