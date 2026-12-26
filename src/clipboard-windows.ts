// Lends the Windows clipboard for one paste, run by the system's Windows PowerShell, which WSL starts too. The
// lines it reads and writes are in clipboard-helper.ts. .NET's own clipboard class drops formats it does not know,
// so this goes to the Windows functions and copies the bytes of each format.
//
// A mark of its own among the lent formats tells whether the person copied something meanwhile: their copy
// replaces every format, the mark with them.
//
// A daemon on Windows and one in WSL share the clipboard but no lock file, and neither can check the other's pid.
// Both start this program, so the turn is a mutex that Windows itself keeps, and frees when its holder ends.
//
// The script goes in the command line as it is, so a virus scanner and a person can read what runs.
export function clipboardPowerShell(turnWaitLimitMs: number): { file: string; args: string[] } {
  return {
    file: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Sta", "-Command", windowsClipboardScript(turnWaitLimitMs)],
  };
}

function windowsClipboardScript(turnWaitLimitMs: number): string {
  return `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
function Say($line) { [Console]::Out.WriteLine($line); [Console]::Out.Flush() }
try {
$html = [Console]::In.ReadLine()
$text = [Console]::In.ReadLine()
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
public static class LentClipboard {
  [DllImport("user32.dll")] static extern bool OpenClipboard(IntPtr window);
  [DllImport("user32.dll")] static extern bool CloseClipboard();
  [DllImport("user32.dll")] static extern bool EmptyClipboard();
  [DllImport("user32.dll")] static extern uint EnumClipboardFormats(uint after);
  [DllImport("user32.dll")] static extern bool IsClipboardFormatAvailable(uint format);
  [DllImport("user32.dll")] static extern IntPtr GetClipboardData(uint format);
  [DllImport("user32.dll")] static extern IntPtr SetClipboardData(uint format, IntPtr data);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClipboardFormatName(uint format, StringBuilder name, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern uint RegisterClipboardFormat(string name);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr CreateWindowEx(uint ex, string kind, string title, uint style, int x, int y, int w, int h, IntPtr parent, IntPtr menu, IntPtr module, IntPtr extra);
  [DllImport("user32.dll")] static extern bool DestroyWindow(IntPtr window);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalAlloc(uint flags, UIntPtr size);
  [DllImport("kernel32.dll")] static extern IntPtr GlobalLock(IntPtr data);
  [DllImport("kernel32.dll")] static extern bool GlobalUnlock(IntPtr data);
  [DllImport("kernel32.dll")] static extern UIntPtr GlobalSize(IntPtr data);
  [DllImport("gdi32.dll")] static extern uint GetEnhMetaFileBits(IntPtr picture, uint size, byte[] bits);
  [DllImport("gdi32.dll")] static extern IntPtr SetEnhMetaFileBits(uint size, byte[] bits);

  const uint Bitmap = 2, MetafilePicture = 3, Dib = 8, Palette = 9, UnicodeText = 13, EnhancedMetafile = 14, DibV5 = 17;
  static readonly uint Mark = RegisterClipboardFormat("patchrome lent clipboard");
  static readonly string[] SecretMarks = { "ExcludeClipboardContentFromMonitorProcessing", "Clipboard Viewer Ignore" };
  // Editors add these to a copy of a whole line or a column. The name says it all, and there are no bytes behind it.
  static readonly string[] EmptyMarks = { "MSDEVLineSelect", "MSDEVColumnSelect", "VisualStudioEditorOperationsLineCutCopyClipboardTag" };
  static List<KeyValuePair<uint, byte[]>> saved = new List<KeyValuePair<uint, byte[]>>();
  static readonly Mutex Turn = new Mutex(false, "Local\\\\patchrome paste");

  public static bool TakeTurn(int waitLimitMs) {
    // The one before died with its turn, which is free now.
    try { return Turn.WaitOne(waitLimitMs); } catch (AbandonedMutexException) { return true; }
  }

  public static void EndTurn() { Turn.ReleaseMutex(); }

  // The clipboard needs a window as its owner to be written. It goes right after: an owner that does not answer
  // its messages would hold up the next program that copies.
  static T WithClipboard<T>(Func<T> work) {
    IntPtr window = CreateWindowEx(0, "STATIC", null, 0, 0, 0, 0, 0, new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    try {
      for (int attempt = 0; !OpenClipboard(window); attempt++) {
        if (attempt == 40) throw new Exception("another program keeps the clipboard open");
        Thread.Sleep(50);
      }
      try { return work(); } finally { CloseClipboard(); }
    } finally { DestroyWindow(window); }
  }

  static string NameOf(uint format) {
    StringBuilder name = new StringBuilder(256);
    return GetClipboardFormatName(format, name, 256) > 0 ? name.ToString() : "standard format " + format;
  }

  // Null when the bytes cannot be had.
  static byte[] Read(uint format) {
    IntPtr data = GetClipboardData(format);
    if (data == IntPtr.Zero) return null;
    if (format == EnhancedMetafile) {
      byte[] bits = new byte[GetEnhMetaFileBits(data, 0, null)];
      return bits.Length > 0 && GetEnhMetaFileBits(data, (uint)bits.Length, bits) > 0 ? bits : null;
    }
    int size = checked((int)GlobalSize(data).ToUInt64());
    IntPtr at = size == 0 ? IntPtr.Zero : GlobalLock(data);
    if (at == IntPtr.Zero) return null;
    try { byte[] bytes = new byte[size]; Marshal.Copy(at, bytes, 0, size); return bytes; } finally { GlobalUnlock(data); }
  }

  static void Write(uint format, byte[] bytes) {
    IntPtr data;
    if (format == EnhancedMetafile) data = SetEnhMetaFileBits((uint)bytes.Length, bytes);
    else {
      data = GlobalAlloc(2, new UIntPtr((uint)bytes.Length));
      IntPtr at = GlobalLock(data);
      Marshal.Copy(bytes, 0, at, bytes.Length);
      GlobalUnlock(data);
    }
    if (SetClipboardData(format, data) == IntPtr.Zero) throw new Exception("Windows refused " + NameOf(format));
  }

  // The clipboard history and the cloud clipboard skip what carries these.
  static void KeepOutOfHistory() {
    Write(RegisterClipboardFormat("CanIncludeInClipboardHistory"), new byte[4]);
    Write(RegisterClipboardFormat("CanUploadToCloudClipboard"), new byte[4]);
  }

  // Windows makes this form of a picture itself when the program that copied gave another one, and then writes the
  // three colour masks a second time, after the header. Put back as a copy of its own, programs would read them as
  // pixels and show the picture 3 pixels to the right. Windows makes it again from the form beside it.
  static bool RepeatsItsMasks(byte[] picture) {
    const int HeaderSize = 124, MasksAt = 40, MasksSize = 12;
    if (picture.Length < HeaderSize + MasksSize || BitConverter.ToInt32(picture, 0) != HeaderSize) return false;
    for (int at = 0; at < MasksSize; at++) if (picture[MasksAt + at] != picture[HeaderSize + at]) return false;
    return BitConverter.ToInt32(picture, MasksAt) != 0;
  }

  // Null when everything is saved, else the line that says why not.
  static string Save() {
    foreach (string mark in SecretMarks) if (IsClipboardFormatAvailable(RegisterClipboardFormat(mark))) return "secret_copy";
    long total = 0;
    for (uint format = EnumClipboardFormats(0); format != 0; format = EnumClipboardFormats(format)) {
      // Windows makes these from the device independent form beside them, whenever a program asks.
      if ((format == Bitmap || format == Palette) && (IsClipboardFormatAvailable(Dib) || IsClipboardFormatAvailable(DibV5))) continue;
      if (format == MetafilePicture && IsClipboardFormatAvailable(EnhancedMetafile)) continue;
      string name = NameOf(format);
      // OLE's own notes about the window that copied, not a format of the copy.
      if (name == "DataObject" || name == "Ole Private Data") continue;
      bool isOwnersAlone = format == Bitmap || format == Palette || format == MetafilePicture || (format >= 0x80 && format <= 0x8E) || (format >= 0x200 && format <= 0x3FF);
      byte[] bytes = isOwnersAlone ? null : Read(format);
      // Windows drops a format without bytes once the window that wrote it is gone, so it comes back with one byte.
      if (bytes == null && Array.IndexOf(EmptyMarks, name) >= 0) bytes = new byte[1];
      if (bytes == null) return "unsaved " + name;
      if (format == DibV5 && IsClipboardFormatAvailable(Dib) && RepeatsItsMasks(bytes)) continue;
      total += bytes.Length;
      if (total > 100L * 1024 * 1024) return "unsaved " + name + " (the clipboard holds over 100 MB)";
      saved.Add(new KeyValuePair<uint, byte[]>(format, bytes));
    }
    return null;
  }

  static void PutBack() {
    EmptyClipboard();
    if (saved.Count == 0) return;
    foreach (KeyValuePair<uint, byte[]> kept in saved) Write(kept.Key, kept.Value);
    KeepOutOfHistory();
  }

  static byte[] HtmlFormat(byte[] html) {
    string head = "Version:0.9\\r\\nStartHTML:{0:D10}\\r\\nEndHTML:{1:D10}\\r\\nStartFragment:{2:D10}\\r\\nEndFragment:{3:D10}\\r\\n";
    string before = "<html><body><!--StartFragment-->", after = "<!--EndFragment--></body></html>";
    int start = String.Format(head, 0, 0, 0, 0).Length, from = start + before.Length, to = from + html.Length;
    List<byte> bytes = new List<byte>(Encoding.ASCII.GetBytes(String.Format(head, start, to + after.Length, from, to) + before));
    bytes.AddRange(html);
    bytes.AddRange(Encoding.ASCII.GetBytes(after + "\\0"));
    return bytes.ToArray();
  }

  public static string Lend(string html, string text) {
    return WithClipboard(delegate {
      string unsaved = Save();
      if (unsaved != null) return unsaved;
      try {
        EmptyClipboard();
        if (html != "") Write(RegisterClipboardFormat("HTML Format"), HtmlFormat(Convert.FromBase64String(html)));
        if (text != "") Write(UnicodeText, Encoding.Unicode.GetBytes(Encoding.UTF8.GetString(Convert.FromBase64String(text)) + "\\0"));
        Write(Mark, new byte[1]);
        Write(RegisterClipboardFormat("ExcludeClipboardContentFromMonitorProcessing"), new byte[1]);
        KeepOutOfHistory();
      } catch { PutBack(); throw; }
      return "lent";
    });
  }

  public static string GiveBack() {
    return WithClipboard(delegate {
      if (!IsClipboardFormatAvailable(Mark)) return "newer_copy_kept";
      PutBack();
      return "restored";
    });
  }
}
'@
if (-not [LentClipboard]::TakeTurn(${turnWaitLimitMs})) { Say 'busy'; return }
try {
  $lent = [LentClipboard]::Lend($html, $text)
  Say $lent
  if ($lent -eq 'lent') {
    $null = [Console]::In.ReadLine()
    Say ([LentClipboard]::GiveBack())
  }
} finally { [LentClipboard]::EndTurn() }
} catch {
  $cause = $_.Exception
  while ($cause.InnerException) { $cause = $cause.InnerException }
  Say ('failed ' + ($cause.Message -split '[\\r\\n]')[0])
}
`;
}
