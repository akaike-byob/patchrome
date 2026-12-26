import { spawn } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { CDPSession, Page, Response } from "patchright";
import { z } from "zod";
import { moduleExtension } from "./build-id.ts";
import { settleWithin } from "./deadline.ts";
import type { PageRange } from "./pdf-pages.ts";
import type { PdfReading } from "./pdf-reader.ts";
import { CommandError } from "./protocol.ts";

// Reads the PDF that a tab shows. Chrome hands the file to its own viewer, an extension page inside the tab, and
// the page's response holds the viewer's HTML instead of the file.

const viewerStreamPattern = /^chrome-extension:\/\/mhjfbmdgcfjbbpaeojofohoefgiehjai\/[0-9a-f-]{36}$/;
const largestPdfBytes = 50 * 1024 * 1024;
const readChunkBytes = 1024 * 1024;
const readerHeapMb = 1024;
const largestReadingBytes = 100 * 1024 * 1024;
// The viewer asks for the file a moment after the page has loaded.
const viewerStreamWaitMs = 1_500;
const streamPollMs = 50;

const viewerStreams = new WeakMap<Page, Response>();

// Remembers the file the viewer loaded, so that text reads the very bytes the person sees, and a link that works
// once is not asked for twice.
export function noteViewerStreams(page: Page): void {
  page.on("request", (request) => {
    if (request.isNavigationRequest() && /^(?:https?|file|blob|data):/.test(request.url()) && isOfPage(page, request))
      viewerStreams.delete(page);
  });
  page.on("response", (response) => {
    if (viewerStreamPattern.test(response.url())) viewerStreams.set(page, response);
  });
}

function isOfPage(page: Page, request: ReturnType<Response["request"]>): boolean {
  try {
    return request.frame() === page.mainFrame();
  } catch {
    // Chrome has not made the frame of a navigation yet, which only happens to a page's own.
    return true;
  }
}

export async function showsPdf(page: Page): Promise<boolean> {
  return page.evaluate(() => document.contentType === "application/pdf", undefined, undefined, true);
}

export async function pdfBytesOf(
  page: Page,
  openCdp: () => Promise<CDPSession>,
  timeoutMs: number,
): Promise<Uint8Array> {
  const deadlineAtMs = Date.now() + timeoutMs;
  const tooSlow = () =>
    new CommandError("timeout", `the PDF did not arrive within ${timeoutMs} ms`, "raise --timeout-ms for a big file");
  const shown = await viewerStreamOf(page);
  if (shown !== undefined) {
    const bytes = await settleWithin(shown.body(), timeoutMs, tooSlow).catch((err: unknown) => {
      if (err instanceof CommandError) throw err;
      // Chrome keeps a body of limited size only.
      return undefined;
    });
    if (bytes !== undefined && isPdf(bytes)) {
      if (bytes.byteLength > largestPdfBytes) throw tooLarge(bytes.byteLength);
      return bytes;
    }
  }
  // Chrome loads no local file again on request. The tab shows this one, so reading it here opens nothing new.
  if (page.url().startsWith("file:")) return readLocalFile(page.url());
  const cdp = await openCdp();
  return settleWithin(fetchInTab(page, cdp), Math.max(deadlineAtMs - Date.now(), 1), tooSlow);
}

async function readLocalFile(url: string): Promise<Uint8Array> {
  try {
    const path = fileURLToPath(url);
    const { size } = await stat(path);
    if (size > largestPdfBytes) throw tooLarge(size);
    return await readFile(path);
  } catch (err) {
    if (err instanceof CommandError) throw err;
    throw noLongerThere((err as NodeJS.ErrnoException).code ?? String(err));
  }
}

async function viewerStreamOf(page: Page): Promise<Response | undefined> {
  const giveUpAtMs = Date.now() + viewerStreamWaitMs;
  while (viewerStreams.get(page) === undefined && Date.now() < giveUpAtMs)
    await new Promise((resolve) => setTimeout(resolve, streamPollMs));
  return viewerStreams.get(page);
}

// Chrome itself asks for the file on behalf of the tab: with its cookies, proxy and isolated session, from its
// cache where that still has it, and out of sight of the page.
async function fetchInTab(page: Page, cdp: CDPSession): Promise<Uint8Array> {
  const url = page.url().replace(/#.*$/s, "");
  const { frameTree } = await cdp.send("Page.getFrameTree");
  const { resource } = await cdp
    .send("Network.loadNetworkResource", {
      frameId: frameTree.frame.id,
      url,
      options: { disableCache: false, includeCredentials: true },
    })
    .catch((): { resource: { success: boolean; stream?: string; httpStatusCode?: number; netErrorName?: string } } => ({
      resource: { success: false },
    }));
  const { stream } = resource;
  if (!resource.success || stream === undefined)
    throw noLongerThere(
      resource.httpStatusCode === undefined
        ? (resource.netErrorName ?? "Chrome does not load this kind of address again")
        : `the site answered ${resource.httpStatusCode}`,
    );
  try {
    const chunks: Buffer[] = [];
    let byteCount = 0;
    for (;;) {
      const chunk = await cdp.send("IO.read", { handle: stream, size: readChunkBytes });
      const bytes = Buffer.from(chunk.data, chunk.base64Encoded === true ? "base64" : "utf8");
      chunks.push(bytes);
      byteCount += bytes.byteLength;
      if (byteCount > largestPdfBytes) throw tooLarge(undefined);
      if (chunk.eof) break;
    }
    const bytes = Buffer.concat(chunks);
    if (!isPdf(bytes)) throw noLongerThere("the site now answers with something that is no PDF");
    return bytes;
  } finally {
    await cdp.send("IO.close", { handle: stream }).catch(() => undefined);
  }
}

// Readers accept some bytes ahead of the header, so Chrome shows such a file too.
function isPdf(bytes: Buffer): boolean {
  return bytes.subarray(0, 1024).includes("%PDF-");
}

function tooLarge(byteCount: number | undefined): CommandError {
  const limitMb = largestPdfBytes / 1024 / 1024;
  return new CommandError(
    "bad_args",
    `the PDF ${byteCount === undefined ? "is over" : `has ${Math.ceil(byteCount / 1024 / 1024)} MB, over`} the ${limitMb} MB that text reads`,
    "use `patchrome screenshot` on the page you need, or download the file and read it with a tool of its own",
  );
}

function noLongerThere(reason: string): CommandError {
  return new CommandError(
    "bad_args",
    `Chrome no longer holds the file of this PDF, and loading it again failed: ${reason}`,
    "open the PDF again, then run text right away",
  );
}

const readingSchema: z.ZodType<PdfReading> = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("read"),
    pageCount: z.number(),
    pages: z.array(z.object({ page: z.number(), text: z.string() })),
  }),
  z.object({ kind: z.literal("page_out_of_range"), pageCount: z.number() }),
  z.object({ kind: z.literal("password_needed") }),
  z.object({ kind: z.literal("damaged"), detail: z.string() }),
]);

export async function readPdfText(
  bytes: Uint8Array,
  ranges: PageRange[] | undefined,
  timeoutMs: number,
): Promise<Extract<PdfReading, { kind: "read" }>> {
  const reading = await runReader(bytes, ranges, timeoutMs);
  switch (reading.kind) {
    case "read":
      return reading;
    case "page_out_of_range":
      throw new CommandError(
        "bad_args",
        `the PDF has ${reading.pageCount} page${reading.pageCount === 1 ? "" : "s"}, and --pages asks for one past the last`,
        `give pages from 1 to ${reading.pageCount}`,
      );
    case "password_needed":
      throw new CommandError(
        "bad_args",
        "the PDF is locked with a password, so its text cannot be read",
        "ask the user for an unlocked copy, or have them type the password in the tab and use `patchrome screenshot`",
      );
    case "damaged":
      throw new CommandError(
        "bad_args",
        `the PDF is damaged: ${reading.detail}`,
        "`patchrome screenshot` shows what Chrome can still draw of it",
      );
  }
}

function runReader(bytes: Uint8Array, ranges: PageRange[] | undefined, timeoutMs: number): Promise<PdfReading> {
  const readerPath = fileURLToPath(new URL(`./pdf-reader${moduleExtension}`, import.meta.url));
  return new Promise((resolve, reject) => {
    const reader = spawn(
      process.execPath,
      [`--max-old-space-size=${readerHeapMb}`, readerPath, JSON.stringify(ranges ?? null)],
      { stdio: ["pipe", "pipe", "ignore"], windowsHide: true },
    );
    const answer: Buffer[] = [];
    let answerBytes = 0;
    let hasExpired = false;
    const timer = setTimeout(() => {
      hasExpired = true;
      reader.kill("SIGKILL");
    }, timeoutMs);
    // A reader that ends early closes its stdin; its exit says why.
    reader.stdin.on("error", () => undefined);
    reader.stdout.on("data", (chunk: Buffer) => {
      answerBytes += chunk.byteLength;
      if (answerBytes > largestReadingBytes) reader.kill("SIGKILL");
      else answer.push(chunk);
    });
    reader.once("error", (err) => {
      clearTimeout(timer);
      reject(new CommandError("bad_args", `the PDF reader did not start: ${err.message}`));
    });
    reader.once("close", (exitCode) => {
      clearTimeout(timer);
      if (hasExpired)
        return reject(
          new CommandError(
            "timeout",
            "reading the PDF did not finish in time",
            "ask for fewer pages with --pages, or raise --timeout-ms",
          ),
        );
      if (exitCode !== 0)
        return reject(
          new CommandError(
            "bad_args",
            "the PDF needs more memory than its reader may use, or the reader failed on it",
            "ask for fewer pages with --pages, or use `patchrome screenshot`",
          ),
        );
      resolve(readingSchema.parse(JSON.parse(Buffer.concat(answer).toString("utf8"))));
    });
    reader.stdin.end(bytes);
  });
}
