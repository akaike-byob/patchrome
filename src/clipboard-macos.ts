// Lends the Mac's clipboard for one paste, run by the system's osascript. The lines it reads and writes are in
// clipboard-helper.ts. JXA reaches NSPasteboard through the ObjC bridge, which hands numbers over as strings at
// times, hence Number(). changeCount grows with every copy that any program makes.
export const macosClipboardScript = `
ObjC.import("AppKit");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput;
  const output = $.NSFileHandle.fileHandleWithStandardOutput;
  const board = $.NSPasteboard.generalPasteboard;
  let unread = "";
  const readLine = () => {
    for (;;) {
      const end = unread.indexOf("\\n");
      if (end >= 0) {
        const line = unread.slice(0, end);
        unread = unread.slice(end + 1);
        return line;
      }
      const chunk = input.availableData;
      if (Number(chunk.length) === 0) return "";
      unread += $.NSString.alloc.initWithDataEncoding(chunk, $.NSASCIIStringEncoding).js;
    }
  };
  const say = (line) => output.writeData($(line + "\\n").dataUsingEncoding($.NSUTF8StringEncoding));
  const fromBase64 = (line) => $.NSData.alloc.initWithBase64EncodedStringOptions($(line), 0);
  try {
    const html = readLine();
    const text = readLine();
    const readAt = Number(board.changeCount);
    const saved = [];
    let byteCount = 0;
    const items = board.pasteboardItems;
    const itemCount = items.isNil() ? 0 : Number(items.count);
    for (let index = 0; index < itemCount; index += 1) {
      const item = items.objectAtIndex(index);
      const formats = [];
      for (let at = 0; at < Number(item.types.count); at += 1) {
        const type = item.types.objectAtIndex(at);
        if (type.js === "org.nspasteboard.ConcealedType") return say("secret_copy");
        // A promised file is made by the app that copied it, at the time of the paste, so there is nothing to keep.
        const bytes = /promise/i.test(type.js) ? undefined : item.dataForType(type);
        const isEmpty = bytes === undefined || bytes.isNil();
        // macOS lists this one itself beside rich text, and cannot make it once the app that copied has quit. It
        // lists it again when the rich text goes back.
        if (isEmpty && type.js === "public.utf16-external-plain-text" && item.types.containsObject("public.utf8-plain-text")) continue;
        if (isEmpty) return say("unsaved " + type.js);
        byteCount += Number(bytes.length);
        if (byteCount > 100 * 1024 * 1024) return say("unsaved " + type.js + " (the clipboard holds over 100 MB)");
        formats.push({ type, bytes });
      }
      saved.push(formats);
    }
    const write = (listed) => {
      board.clearContents;
      if (listed.length === 0) return Number(board.changeCount);
      const made = listed.map((formats) => {
        const item = $.NSPasteboardItem.alloc.init;
        for (const { type, bytes } of formats) item.setDataForType(bytes, type);
        return item;
      });
      if (!board.writeObjects($(made))) throw new Error("macOS refused to write the clipboard");
      return Number(board.changeCount);
    };
    if (Number(board.changeCount) !== readAt) return say("failed something was copied at this very moment: run it again");
    // Clipboard managers keep what carries these two marks out of their history.
    const marks = ["org.nspasteboard.TransientType", "org.nspasteboard.ConcealedType"].map((name) => ({ type: $(name), bytes: $.NSData.data }));
    const lent = [
      ...(html === "" ? [] : [{ type: $("public.html"), bytes: fromBase64(html) }]),
      ...(text === "" ? [] : [{ type: $("public.utf8-plain-text"), bytes: fromBase64(text) }]),
      ...marks,
    ];
    let ownCount;
    try {
      ownCount = write([lent]);
    } catch (err) {
      write(saved);
      throw err;
    }
    say("lent");
    readLine();
    if (Number(board.changeCount) !== ownCount) return say("newer_copy_kept");
    write(saved);
    say("restored");
  } catch (err) {
    say("failed " + String(err.message || err).split("\\n")[0]);
  }
}`;
