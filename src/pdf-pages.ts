import { CommandError, type CommandArgs } from "./protocol.ts";

// Which pages of a PDF to print, as the person writes them: `3`, `3-4`, `1,5-6`.

export interface PageRange {
  first: number;
  last: number;
}

export function parsePageRanges(raw: CommandArgs[string]): PageRange[] | undefined {
  if (raw === undefined) return undefined;
  return String(raw)
    .split(",")
    .map((part) => {
      const match = /^\s*(\d{1,7})(?:-(\d{1,7}))?\s*$/.exec(part);
      const first = Number(match?.[1] ?? 0);
      const last = Number(match?.[2] ?? first);
      if (first < 1 || last < first)
        throw new CommandError(
          "bad_args",
          `--pages takes page numbers from 1, got ${JSON.stringify(String(raw))}`,
          "for example --pages 3, --pages 3-4 or --pages 1,5-6",
        );
      return { first, last };
    });
}

// The numbers in page order, each once.
export function pagesIn(ranges: PageRange[]): number[] {
  const numbers = new Set<number>();
  for (const { first, last } of ranges) for (let page = first; page <= last; page += 1) numbers.add(page);
  return [...numbers].toSorted((a, b) => a - b);
}

export function describePages(pages: number[]): string {
  const ranges: PageRange[] = [];
  for (const page of pages) {
    const open = ranges.at(-1);
    if (open !== undefined && page === open.last + 1) open.last = page;
    else ranges.push({ first: page, last: page });
  }
  return ranges.map(({ first, last }) => (first === last ? String(first) : `${first}-${last}`)).join(",");
}
