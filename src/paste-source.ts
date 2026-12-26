import { readFile } from "node:fs/promises";
import { CommandError, type CommandArgs } from "./protocol.ts";

// The daemon takes the HTML itself; where the caller read it from stays on the caller's side.
export async function withPasteHtml(args: CommandArgs): Promise<CommandArgs> {
  const { htmlFile, htmlFromStdin: _htmlFromStdin, ...pasteArgs } = args;
  if (typeof htmlFile !== "string") return pasteArgs;
  try {
    return { ...pasteArgs, html: await readFile(htmlFile, "utf8") };
  } catch {
    throw new CommandError("bad_args", `cannot read the HTML file ${htmlFile}`);
  }
}
