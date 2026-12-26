import { pagesIn, type PageRange } from "./pdf-pages.ts";

// A program of its own: `node pdf-reader.js <page ranges as JSON>` with a PDF on stdin answers one PdfReading as
// JSON on stdout. A PDF comes from anyone, so it is read outside the daemon, which can end this process when the
// file makes it loop or eat memory.

export interface PdfPage {
  page: number;
  text: string;
}

export type PdfReading =
  | { kind: "read"; pageCount: number; pages: PdfPage[] }
  | { kind: "page_out_of_range"; pageCount: number }
  | { kind: "password_needed" }
  | { kind: "damaged"; detail: string };

async function readPdf(bytes: Uint8Array, ranges: PageRange[] | undefined): Promise<PdfReading> {
  const { getDocument } = await import("unpdf/pdfjs");
  try {
    // No file outside this one is opened and no font is loaded. This pdf.js has no code path that evaluates the
    // file's scripts or fonts.
    const pdf = await getDocument({
      data: bytes,
      disableFontFace: true,
      useSystemFonts: false,
      enableXfa: false,
      verbosity: 0,
    }).promise;
    const pageCount = pdf.numPages;
    // Checked on the ranges, so `1-9999999` is refused before it becomes a list.
    if (ranges?.some(({ last }) => last > pageCount)) return { kind: "page_out_of_range", pageCount };
    const pages: PdfPage[] = [];
    for (const page of pagesIn(ranges ?? [{ first: 1, last: pageCount }])) {
      const opened = await pdf.getPage(page);
      const { items } = await opened.getTextContent();
      const text = items.map((run) => ("str" in run ? `${run.str}${run.hasEOL ? "\n" : ""}` : "")).join("");
      pages.push({ page, text: text.trim() });
      opened.cleanup();
    }
    return { kind: "read", pageCount, pages };
  } catch (err) {
    if (err instanceof Error && err.name === "PasswordException") return { kind: "password_needed" };
    return { kind: "damaged", detail: err instanceof Error ? (err.message.split("\n")[0] ?? "") : String(err) };
  }
}

if (import.meta.main) {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const ranges = JSON.parse(process.argv[2] ?? "null") as PageRange[] | null;
  const reading = await readPdf(new Uint8Array(Buffer.concat(chunks)), ranges ?? undefined);
  process.stdout.write(JSON.stringify(reading), () => process.exit(0));
}
