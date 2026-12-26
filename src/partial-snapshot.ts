import type { ElementHandle, Frame, Page } from "patchright";
import { settleWithin } from "./deadline.ts";

// Cuts a snapshot down to what the viewport shows, and marks the scroll containers that hide content. Playwright's
// snapshot says neither. Each frame is surveyed in the isolated world the snapshot ran in, where every element still
// carries the ref it got, so a line and its element are matched by ref and not by guessing from their boxes.

interface Region {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

// Where an element lies against the part of its frame that shows.
type Placement = "visible" | "above" | "below" | "beside";

interface FrameSurvey {
  placementByRef: Record<string, Placement>;
  // The part of each iframe that shows, in that iframe's own coordinates.
  shownPartByIframeRef: Record<string, Region>;
  // Containers that scroll and hide something. markableRefs names the lines that can carry the note, best first.
  scrollers: Array<{ markableRefs: string[]; hiddenSides: string[] }>;
  abovePx: number;
  belowPx: number;
}

export interface ViewportEdges {
  abovePx: number;
  belowPx: number;
}

const iframeSurveyLimitMs = 2_000;

export interface SurveyedSnapshot {
  text: string;
  edges: ViewportEdges;
}

export async function surveySnapshot(
  page: Page,
  snapshot: string,
  { isViewportOnly, timeoutMs }: { isViewportOnly: boolean; timeoutMs: number },
): Promise<SurveyedSnapshot> {
  const main = await settleWithin(
    page.mainFrame().evaluate(surveyFrameInPage, { shownPart: undefined, isPlacing: isViewportOnly }, undefined, true),
    timeoutMs,
    () => new Error(`the page did not answer within ${timeoutMs} ms`),
  );
  const surveys = [main, ...(await surveyIframes(page.mainFrame(), main, isViewportOnly))];
  const placements = new Map(surveys.flatMap((survey) => Object.entries(survey.placementByRef)));
  const edges = { abovePx: main.abovePx, belowPx: main.belowPx };
  const kept = isViewportOnly ? linesInViewport(parseLines(snapshot), placements) : snapshot.split("\n");
  const marked = markScrollers(
    kept,
    surveys.flatMap((survey) => survey.scrollers),
  );
  if (!isViewportOnly) return { text: marked.join("\n"), edges };
  return { text: [...marked, `# viewport: ${describeEdges(edges)}`].join("\n"), edges };
}

export function describeEdges({ abovePx, belowPx }: ViewportEdges): string {
  return `${abovePx} px above, ${belowPx} px below`;
}

// An iframe that does not answer keeps its lines, unmarked: showing too much beats hiding what is there.
async function surveyIframes(parent: Frame, parentSurvey: FrameSurvey, isPlacing: boolean): Promise<FrameSurvey[]> {
  const surveys = await Promise.all(
    parent.childFrames().map(async (frame) => {
      try {
        const surveyed = await settleWithin(
          (async () => {
            const owner = (await frame.frameElement()) as ElementHandle<Element>;
            const ref = await owner.evaluate(readRefInPage, undefined, undefined, true);
            const shownPart = ref === undefined ? undefined : parentSurvey.shownPartByIframeRef[ref];
            if (ref === undefined || (isPlacing && shownPart === undefined)) return undefined;
            return { ref, survey: await frame.evaluate(surveyFrameInPage, { shownPart, isPlacing }, undefined, true) };
          })(),
          iframeSurveyLimitMs,
          () => new Error("the iframe did not answer"),
        );
        if (surveyed === undefined) return [];
        const { ref, survey } = surveyed;
        const hiddenSides = [...(survey.abovePx > 0 ? ["above"] : []), ...(survey.belowPx > 0 ? ["below"] : [])];
        // The iframe's document scrolls inside it, so the iframe's line carries the note.
        if (hiddenSides.length > 0) survey.scrollers.push({ markableRefs: [ref], hiddenSides });
        return [survey, ...(await surveyIframes(frame, survey, isPlacing))];
      } catch {
        return [];
      }
    }),
  );
  return surveys.flat();
}

// Playwright keeps an element's ref on the element, in the isolated world only.
type ElementWithRef = Element & { _ariaRef?: { ref: string } };

function readRefInPage(element: Element): string | undefined {
  const { _ariaRef: assigned } = element as ElementWithRef;
  return assigned?.ref;
}

// Runs inside the page, so it can only use what it is passed. shownPart is the part of this frame its parent
// shows; the main frame shows its whole viewport and passes none. Placing every element reads every style, which
// takes several times as long as finding the scroll containers alone, so only a viewport snapshot asks for it.
function surveyFrameInPage({
  shownPart,
  isPlacing,
}: {
  shownPart: Region | undefined;
  isPlacing: boolean;
}): FrameSurvey {
  const slackPx = 1;
  const refOf = (element: Element) => {
    const { _ariaRef: assigned } = element as ElementWithRef;
    return assigned?.ref;
  };
  const overlap = (a: Region, b: Region): Region => ({
    left: Math.max(a.left, b.left),
    top: Math.max(a.top, b.top),
    right: Math.min(a.right, b.right),
    bottom: Math.min(a.bottom, b.bottom),
  });
  const isEmpty = (region: Region) => region.right <= region.left || region.bottom <= region.top;
  const window: Region = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  const viewport = shownPart === undefined ? window : overlap(window, shownPart);
  const placementOf = (box: Region, clip: Region): Placement => {
    if (!isEmpty(clip) && !isEmpty(overlap(box, clip))) return "visible";
    const edge = isEmpty(clip) ? viewport : clip;
    if (box.bottom <= edge.top) return "above";
    if (box.top >= edge.bottom) return "below";
    return "beside";
  };
  // The overflow of the root, or of a body under a root without one, scrolls the viewport and clips nothing itself.
  const root = document.documentElement;
  const isRootPlain = getComputedStyle(root).overflowY === "visible";
  const scrollsViewport = (element: Element) => element === root || (element === document.body && isRootPlain);
  const hiddenSidesOf = (element: Element): string[] => {
    const hiddenDownPx = element.scrollHeight - element.clientHeight;
    const hiddenAsidePx = element.scrollWidth - element.clientWidth;
    // The style is read last, because it is the slow part and almost no element gets this far.
    if ((hiddenDownPx <= slackPx && hiddenAsidePx <= slackPx) || scrollsViewport(element)) return [];
    const style = getComputedStyle(element);
    const canScroll = (overflow: string) => overflow === "auto" || overflow === "scroll";
    const fromStartPx = Math.abs(element.scrollLeft);
    const [startSide, endSide] = style.direction === "rtl" ? ["right", "left"] : ["left", "right"];
    return [
      ...(canScroll(style.overflowY) && element.scrollTop > slackPx ? ["above"] : []),
      ...(canScroll(style.overflowY) && hiddenDownPx - element.scrollTop > slackPx ? ["below"] : []),
      ...(canScroll(style.overflowX) && fromStartPx > slackPx ? [startSide] : []),
      ...(canScroll(style.overflowX) && hiddenAsidePx - fromStartPx > slackPx ? [endSide] : []),
    ];
  };

  const scrolled = document.scrollingElement ?? root;
  const survey: FrameSurvey = {
    placementByRef: {},
    shownPartByIframeRef: {},
    scrollers: [],
    abovePx: Math.max(0, Math.round(scrollY)),
    belowPx: Math.max(0, Math.round(scrolled.scrollHeight - innerHeight - scrollY)),
  };
  const scrollers: Array<{ element: Element; hiddenSides: string[] }> = [];
  const noteScroller = (element: Element) => {
    const hiddenSides = hiddenSidesOf(element);
    if (hiddenSides.length > 0) scrollers.push({ element, hiddenSides });
  };
  const findScrollers = (within: Document | ShadowRoot) => {
    for (const element of within.querySelectorAll("*")) {
      noteScroller(element);
      if (element.shadowRoot !== null) findScrollers(element.shadowRoot);
    }
  };
  // Each element carries two clips: one for its own flow, one for absolutely positioned descendants, which only a
  // positioned ancestor clips.
  const placeElements = () => {
    const pending: Array<{ element: Element; clip: Region; positionedClip: Region }> = [
      { element: root, clip: viewport, positionedClip: viewport },
    ];
    for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
      const { element } = next;
      const style = getComputedStyle(element);
      if (style.display === "none") continue;
      const rect = element.getBoundingClientRect();
      const clip =
        style.position === "fixed" ? viewport : style.position === "absolute" ? next.positionedClip : next.clip;
      const ref = refOf(element);
      const placement = placementOf(rect, clip);
      // An element with display: contents has no box, so its place shows in its parent and its children.
      if (ref !== undefined && style.display !== "contents") survey.placementByRef[ref] = placement;
      const inner = {
        left: rect.left + element.clientLeft,
        top: rect.top + element.clientTop,
        right: rect.left + element.clientLeft + element.clientWidth,
        bottom: rect.top + element.clientTop + element.clientHeight,
      };
      if (ref !== undefined && (element.localName === "iframe" || element.localName === "frame")) {
        const shown = overlap(inner, clip);
        survey.shownPartByIframeRef[ref] = {
          left: shown.left - inner.left,
          top: shown.top - inner.top,
          right: shown.right - inner.left,
          bottom: shown.bottom - inner.top,
        };
      }
      const clipsX = style.overflowX !== "visible";
      const clipsY = style.overflowY !== "visible";
      const innerClip =
        scrollsViewport(element) || !(clipsX || clipsY)
          ? clip
          : overlap(clip, {
              left: clipsX ? inner.left : -Infinity,
              right: clipsX ? inner.right : Infinity,
              top: clipsY ? inner.top : -Infinity,
              bottom: clipsY ? inner.bottom : Infinity,
            });
      if (placement === "visible") noteScroller(element);
      const positionedClip = style.position === "static" ? next.positionedClip : innerClip;
      for (const child of [...element.children, ...(element.shadowRoot?.children ?? [])])
        pending.push({ element: child, clip: innerClip, positionedClip });
    }
  };
  if (isPlacing) placeElements();
  else findScrollers(document);

  // A box without a line of its own, as a plain box around a single child or one with role=presentation is, gets the
  // note on the first line inside it: the wheel turned over that line scrolls the box.
  const markableLimit = 20;
  survey.scrollers = scrollers.map(({ element, hiddenSides }) => {
    const markableRefs: string[] = [];
    for (const candidate of [element, ...element.querySelectorAll("*")]) {
      const ref = refOf(candidate);
      if (ref === undefined || (isPlacing && survey.placementByRef[ref] !== "visible")) continue;
      markableRefs.push(ref);
      if (markableRefs.length === markableLimit) break;
    }
    return { markableRefs, hiddenSides };
  });
  return survey;
}

interface SnapshotLine {
  text: string;
  ref: string | undefined;
  // `/url` and `/placeholder` describe the line above them and stay with it.
  isProperty: boolean;
  role: string | undefined;
  children: SnapshotLine[];
}

// A node's line: role, quoted name, then bracketed tags. A key that needs it is wrapped in single quotes. The name
// comes from the page and may itself contain brackets, so tags are read only after it.
const nodeLinePattern = /^( *- '?([a-z]+)(?: "(?:[^"\\]|\\.)*")?((?: \[[^\]]*\])*))/;

function parseLines(snapshot: string): SnapshotLine[] {
  const roots: SnapshotLine[] = [];
  const open: SnapshotLine[] = [];
  for (const text of snapshot.split("\n")) {
    if (text === "") continue;
    const depth = (text.length - text.trimStart().length) / 2;
    const [, , role, tags] = text.match(nodeLinePattern) ?? [];
    const line: SnapshotLine = {
      text,
      ref: tags?.match(/\[ref=([^\]]+)\]/)?.[1],
      isProperty: text.trimStart().startsWith("- /"),
      role,
      children: [],
    };
    open.length = depth;
    (open[depth - 1]?.children ?? roots).push(line);
    open[depth] = line;
  }
  return roots;
}

function linesInViewport(lines: SnapshotLine[], placements: Map<string, Placement>): string[] {
  const placementOf = (line: SnapshotLine) => (line.ref === undefined ? undefined : placements.get(line.ref));
  const keep = (siblings: SnapshotLine[], isParentShown: boolean): string[] =>
    siblings.flatMap((line, index) => {
      if (line.isProperty) return [line.text];
      const isPlaced = placementOf(line) !== undefined;
      const isShown = isPlaced
        ? placementOf(line) === "visible"
        : isParentShown && !isPastTheEdge(siblings.map(placementOf), index);
      const children = keep(line.children, isShown);
      const hasContent = line.children.some((child) => !child.isProperty);
      const hasKeptContent = children.some((text) => !text.trimStart().startsWith("- /"));
      if (!hasKeptContent && (!isShown || (hasContent && line.role === "generic"))) return [];
      return [children.length === 0 ? line.text.replace(/:$/, "") : line.text, ...children];
    });
  return keep(lines, true);
}

// Text has no element of its own in the snapshot, so its place shows only in the lines around it: after something
// below the viewport, or before something above it, it does not show either.
function isPastTheEdge(siblings: Array<Placement | undefined>, index: number): boolean {
  const before = siblings.slice(0, index).findLast((placement) => placement !== undefined);
  const after = siblings.slice(index + 1).find((placement) => placement !== undefined);
  return before === "below" || after === "above";
}

function markScrollers(lines: string[], scrollers: FrameSurvey["scrollers"]): string[] {
  if (scrollers.length === 0) return lines;
  const lineByRef = new Map<string, number>();
  lines.forEach((text, index) => {
    const ref = text.match(nodeLinePattern)?.[3]?.match(/\[ref=([^\]]+)\]/)?.[1];
    if (ref !== undefined) lineByRef.set(ref, index);
  });
  const marked = [...lines];
  const markedLines = new Set<number>();
  for (const { markableRefs, hiddenSides } of scrollers) {
    const index = markableRefs.map((ref) => lineByRef.get(ref)).find((found) => found !== undefined);
    if (index === undefined || markedLines.has(index)) continue;
    markedLines.add(index);
    marked[index] = (lines[index] ?? "").replace(nodeLinePattern, `$1 [more ${hiddenSides.join(", ")}]`);
  }
  return marked;
}
