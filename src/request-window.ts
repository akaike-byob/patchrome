import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { HostPlatform } from "./host-platform.ts";
import { encodedPowerShell } from "./host-prompts-wsl.ts";

const run = promisify(execFile);
const windowWaitMs = 10_000;
const raiseLimitMs = windowWaitMs + 20_000;

// Windows lets no program in the background take the front, so Chrome opens a request window behind the one the
// person works in. Its place in the pile may change all the same. The keyboard stays where the person types.
// The title is that of handoff.html, and the class that of every Chrome window.
const raiseScript = `
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class RequestWindow {
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string kind, string title);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr window, IntPtr place, int x, int y, int w, int h, uint flags);

  public static bool Raise() {
    const uint KeepSizePlaceAndFocus = 0x13;
    List<IntPtr> windows = new List<IntPtr>();
    IntPtr window = IntPtr.Zero;
    while ((window = FindWindowEx(IntPtr.Zero, window, "Chrome_WidgetWin_1", "patchrome needs you")) != IntPtr.Zero) windows.Add(window);
    foreach (IntPtr found in windows) {
      // Above all windows, then out of the group that stays there.
      SetWindowPos(found, new IntPtr(-1), 0, 0, 0, 0, KeepSizePlaceAndFocus);
      SetWindowPos(found, new IntPtr(-2), 0, 0, 0, 0, KeepSizePlaceAndFocus);
    }
    return windows.Count > 0;
  }
}
'@
$giveUpAt = [DateTime]::UtcNow.AddMilliseconds(${windowWaitMs})
while (-not [RequestWindow]::Raise() -and [DateTime]::UtcNow -lt $giveUpAt) { Start-Sleep -Milliseconds 100 }
`;

// Never fails: a window that stays behind still shows in the taskbar.
export async function raiseRequestWindow(platform: HostPlatform): Promise<void> {
  switch (platform) {
    case "macos":
    case "linux":
    case "unsupported":
      return;
    case "windows":
    case "wsl":
      await run(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-EncodedCommand",
          encodedPowerShell(raiseScript),
        ],
        { timeout: raiseLimitMs, windowsHide: true },
      ).catch(() => undefined);
  }
}
