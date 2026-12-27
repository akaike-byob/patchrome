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
  const ownChromePid = () => {
    const holder = $.NSFileManager.defaultManager.destinationOfSymbolicLinkAtPathError(lockPath, $());
    return holder.isNil() ? undefined : holder.js.split("-").pop();
  };
  const isOwnChrome = (app) => ownChromePid() === String(app.processIdentifier);
  // A click in the Dock or on a window, or letting go of Command after Command-Tab, comes before the switch. macOS
  // counts the time since an input in steps of half a second, and reports a switch up to 1.4 s after its input.
  const deliberateWithinS = 1.5;
  const [mouseDown, mouseUp, keyDown, modifierChanged, scroll, gesture] = [1, 2, 10, 12, 22, 29];
  const cameJustNow = (kind) => Number($.CGEventSourceSecondsSinceLastEventType(0, kind)) < deliberateWithinS;
  // A swipe to another desktop is a gesture alone. Scrolling in the person's own app counts as a gesture too.
  const isSwipe = () => cameJustNow(gesture) && !cameJustNow(scroll);
  const isDeliberate = () => [mouseDown, mouseUp, modifierChanged].some(cameJustNow) || isSwipe();

  let guardUntilMs = 0;
  let allowUntilMs = 0;
  // When Chrome last came forward without a command that allowed it. 0 once the person is back in their app.
  let cameForwardAtMs = 0;
  // Return in Spotlight or a launcher looks like typing in the person's app, and a swipe right after scrolling looks like
  // more scrolling, so for those only a second try this soon counts.
  const insistAfterMs = 700;
  const insistWithinMs = 6000;
  let gaveBackAtMs = 0;
  // A Chrome that just started takes the front by itself, whatever the person clicked in their own app.
  const startingMs = 2000;
  let startedPid = ownChromePid();
  let startedAtMs = 0;
  const isStarting = () => Date.now() - startedAtMs < startingMs;
  let personApp;
  const front = workspace.frontmostApplication;
  if (!front.isNil() && !isOwnChrome(front)) personApp = front;

  const ignoringOtherApps = 2;
  const giveBack = () => {
    if (personApp === undefined || personApp.terminated || personApp.hidden) return;
    gaveBackAtMs = Date.now();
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
        if (startedPid !== String(app.processIdentifier)) {
          startedPid = String(app.processIdentifier);
          startedAtMs = nowMs;
        }
        const sinceGivenBackMs = nowMs - gaveBackAtMs;
        const isInsisting = sinceGivenBackMs > insistAfterMs && sinceGivenBackMs < insistWithinMs && [keyDown, gesture].some(cameJustNow);
        if (nowMs < allowUntilMs) return;
        // A click in the person's own app can precede a popup, so the popup order still sends Chrome back.
        cameForwardAtMs = nowMs;
        if (!isStarting() && (isDeliberate() || isInsisting)) {
          looksLeft = 0;
          return;
        }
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
        if (Date.now() < allowUntilMs || (!isStarting() && isDeliberate())) looksLeft = 0;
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
