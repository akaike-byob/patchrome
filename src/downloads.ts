import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { historyFileName } from "./history.ts";

// Room for a `-12` and an extension under the 255 bytes most file systems allow for a name.
const longestStemBytes = 180;
const longestExtensionBytes = 20;
const longestShownUrlLength = 300;
const windowsDeviceName = /^(?:con|prn|aux|nul|com\d|lpt\d)$/i;

// A site picks the suggested name, so it is cut down to one plain file name that every system accepts.
export function safeFileName(suggested: string): string {
  const base = suggested.split(/[\\/]/).at(-1) ?? "";
  const plain = base
    // Control and direction characters can fake an extension or add a line to the reply.
    .replace(/\p{C}/gu, "")
    .replace(/[<>:"|?*]/g, "_")
    .replace(/^[.\s]+|[.\s]+$/g, "");
  const { stem, extension } = splitExtension(plain);
  const shortStem = cutToBytes(stem, longestStemBytes) || "download";
  const name = `${shortStem}${cutToBytes(extension, longestExtensionBytes)}`;
  // The session folder keeps the recorded steps under this name, and a site must not write steps to replay.
  const isReserved = windowsDeviceName.test(shortStem) || name.toLowerCase() === historyFileName;
  return isReserved ? `download-${name}` : name;
}

// Never the path of a file that is there already: two reports of the same name are two downloads.
export async function freeFilePath(dir: string, name: string): Promise<string> {
  const taken = new Set((await readdir(dir)).map((entry) => entry.toLowerCase()));
  const { stem, extension } = splitExtension(name);
  let candidate = name;
  for (let copy = 2; taken.has(candidate.toLowerCase()); copy++) candidate = `${stem}-${copy}${extension}`;
  return join(dir, candidate);
}

// A data: URL carries the whole file, which has no place in a reply.
export function shownSourceUrl(url: string): string {
  return url.length <= longestShownUrlLength ? url : `${url.slice(0, longestShownUrlLength)}...`;
}

function splitExtension(name: string): { stem: string; extension: string } {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? { stem: name, extension: "" } : { stem: name.slice(0, dot), extension: name.slice(dot) };
}

function cutToBytes(text: string, limitBytes: number): string {
  let kept = "";
  for (const character of text) {
    if (Buffer.byteLength(kept + character) > limitBytes) break;
    kept += character;
  }
  return kept;
}
