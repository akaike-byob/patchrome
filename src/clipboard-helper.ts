// What system-clipboard.ts and the program that holds the host's clipboard say to each other, one line each:
//
//   to the helper     the HTML in base64, an empty line without any
//                     the plain text in base64
//   from the helper   lent | busy | secret_copy | unsaved <format> | failed <reason>
//   to the helper     give back        (or the end of its input, when the daemon died)
//   from the helper   restored | newer_copy_kept | failed <reason>
//
// The person's own copy never crosses this pipe: the helper keeps it in memory.
//
// busy: another daemon's paste kept the clipboard for as long as this one could wait. Only the Windows helper says it.
//
// secret_copy: a password manager marked the copy. It clears the password after some seconds, but only from a
// clipboard that nobody changed since, so a password put back after a paste would stay there for good.

export interface LentContent {
  html: string | undefined;
  text: string;
}

export function linesOf({ html, text }: LentContent): string {
  return `${toBase64(html ?? "")}\n${toBase64(text)}\n`;
}

export function contentFrom(htmlLine: string, textLine: string): LentContent {
  const html = Buffer.from(htmlLine, "base64").toString("utf8");
  return { html: html === "" ? undefined : html, text: Buffer.from(textLine, "base64").toString("utf8") };
}

function toBase64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

export type HelperLine =
  | { kind: "lent" }
  | { kind: "busy" }
  | { kind: "secret_copy" }
  | { kind: "unsaved"; format: string }
  | { kind: "restored" }
  | { kind: "newer_copy_kept" }
  | { kind: "failed"; reason: string };

export function parseHelperLine(line: string): HelperLine {
  const [word = "", ...rest] = line.trim().split(" ");
  const detail = rest.join(" ");
  switch (word) {
    case "lent":
    case "busy":
    case "secret_copy":
    case "restored":
    case "newer_copy_kept":
      return { kind: word };
    case "unsaved":
      return { kind: "unsaved", format: detail };
    case "failed":
      return { kind: "failed", reason: detail };
    default:
      return { kind: "failed", reason: `the clipboard helper said ${JSON.stringify(line.slice(0, 200))}` };
  }
}
