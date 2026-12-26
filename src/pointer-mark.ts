import { detectHostPlatform } from "./host-platform.ts";
import type { CDPSession, Page } from "patchright";
import { settleWithin } from "./deadline.ts";
import {
  isPointerMarked,
  markPointerWith,
  unmarkPointer,
  unseenPointerMark,
  type HeldPress,
  type PointerMark,
  type ScrollDirection,
  type ViewportPoint,
  type ViewportSize,
} from "./pointer.ts";

// How a person watching the browser sees the tab's pointer.
//
// rich: a raised two-tone dart with a glow, and a different flourish for each gesture: a ring for a click,
// two for a double click, a turning diamond for a right click, a dot for a middle click, a glowing trail
// for a drag with a ring that closes where it drops, and a chevron that slides the way the wheel turns.
// A style sheet that Chrome's inspector injects draws it on the root's ::before and ::after. The sheet is in
// no list the page can read and adds no element. It loads no image, runs no CSS animation or transition and
// moves by transform alone, so the page gets no content-security report, no animation event and no layout
// shift. What is left for a page to find is the computed style of its root's two pseudo-elements.
//
// A note takes the place of the flourishes: it is the text of the root's ::before while it shows.
//
// plain: a flat dart in the inspector overlay, which is outside the page altogether. The overlay draws no text
// of ours beside the pointer, so this look shows no note rather than put one where the page can read it.
export const pointerLooks = ["rich", "plain", "hidden"] as const;
export type PointerLook = (typeof pointerLooks)[number];

// Undefined when the value is not a look, so the caller names the variable in its own error.
export function pointerLookFrom(env: NodeJS.ProcessEnv): PointerLook | undefined {
  const raw = env.PATCHROME_POINTER;
  if (raw === undefined || raw === "") return "rich";
  return pointerLooks.find((name) => name === raw);
}

export interface PointerDisplay {
  look: PointerLook;
  // One line for the daemon log when a tab cannot be drawn on.
  report: (message: string) => void;
}

// Starts drawing the pointer on a tab. A tab that cannot be drawn on still moves its pointer, and the next
// pointer command tries again.
export async function showPointer(
  page: Page,
  display: PointerDisplay,
  openCdp: () => Promise<CDPSession>,
): Promise<void> {
  if (isPointerMarked(page)) return;
  // Marked before the first await, so two commands at once open one session.
  markPointerWith(page, unseenPointerMark);
  try {
    await settleWithin(startMark(page, display.look, openCdp), setupLimitMs, () => new Error("no answer in time"));
  } catch (err) {
    unmarkPointer(page);
    display.report(`pointer not drawn: ${String(err).split("\n")[0]}`);
  }
}

async function startMark(page: Page, look: PointerLook, openCdp: () => Promise<CDPSession>): Promise<void> {
  switch (look) {
    case "hidden":
      return;
    case "plain": {
      const cdp = await openCdp();
      await cdp.send("DOM.enable");
      await cdp.send("Overlay.enable");
      const mark = new PlainMark(cdp);
      shownMarks.set(page, mark);
      markPointerWith(page, mark);
      return;
    }
    case "rich": {
      const cdp = await openCdp();
      const mark = new RichMark(cdp, () => rootIsTakenIn(page));
      shownMarks.set(page, mark);
      markPointerWith(page, mark);
      // A navigation throws the sheet away with the document; the dart is drawn again where it rests.
      page.on("framenavigated", (frame) => {
        if (frame === page.mainFrame()) mark.documentChanged();
      });
      return;
    }
  }
}

// A screenshot is what the agent reads the page from, so the pointer stays out of it.
export async function withPointerOutOfPicture<T>(page: Page, takePicture: () => Promise<T>): Promise<T> {
  const mark = shownMarks.get(page);
  if (mark === undefined) return takePicture();
  await mark.setShown(false);
  try {
    return await takePicture();
  } finally {
    await mark.setShown(true);
  }
}

interface ShownMark extends PointerMark {
  setShown(isShown: boolean): Promise<void>;
}

const shownMarks = new WeakMap<Page, ShownMark>();
const setupLimitMs = 2_000;
const probeLimitMs = 1_500;

// The rich look borrows the root's ::before and ::after and places them against the viewport. A page that
// styles those itself, or whose root has a property that re-anchors fixed boxes, gets the overlay dart.
async function rootIsTakenIn(page: Page): Promise<boolean> {
  return settleWithin(
    page.evaluate(
      () => {
        const root = document.documentElement;
        const own = getComputedStyle(root);
        const isStyled = (pseudo: string) => getComputedStyle(root, pseudo).content !== "none";
        return (
          isStyled("::before") ||
          isStyled("::after") ||
          own.transform !== "none" ||
          own.filter !== "none" ||
          own.perspective !== "none" ||
          own.contain.includes("paint") ||
          !["1", "normal"].includes(own.zoom)
        );
      },
      undefined,
      undefined,
      true,
    ),
    probeLimitMs,
    () => new Error("no answer in time"),
  );
}

const orange = "255,138,31";
const violet = "143,92,255";
const pressedScale = 0.86;

const plainDartPx = [0, 0, 6.5, 23, 10.5, 10.5, 23, 6.5] as const;
const plainFill = { resting: { r: 124, g: 92, b: 255, a: 1 }, pressed: { r: 84, g: 56, b: 214, a: 1 } };
const plainOutline = { r: 255, g: 255, b: 255, a: 1 };

async function drawPlainDart(cdp: CDPSession, point: ViewportPoint, isPressed: boolean): Promise<void> {
  const scale = isPressed ? pressedScale : 1;
  const enlargement = await overlayEnlargement(cdp);
  const quad = plainDartPx.map(
    (offsetPx, index) => (offsetPx * scale + (index % 2 === 0 ? point.x : point.y)) / enlargement,
  );
  return cdp
    .send("Overlay.highlightQuad", {
      quad,
      color: isPressed ? plainFill.pressed : plainFill.resting,
      outlineColor: plainOutline,
    })
    .then(
      () => undefined,
      () => undefined,
    );
}

// On Windows the overlay multiplies a quad by the display scale twice, so at 150% the dart would sit half as far
// again from the corner as the pointer. Measured with Chrome 159 at 100%, 125% and 150%.
function overlayEnlargement(cdp: CDPSession): Promise<number> {
  switch (detectHostPlatform()) {
    case "macos":
    case "linux":
    case "unsupported":
      return Promise.resolve(1);
    case "windows":
    case "wsl":
      return displayScaleOf(cdp);
  }
}

// A window can move to a display with another scale, and asking before every step of a path would slow it down.
const displayScaleAgeLimitMs = 1_000;
const displayScales = new WeakMap<CDPSession, { readAtMs: number; scale: Promise<number> }>();

function displayScaleOf(cdp: CDPSession): Promise<number> {
  const known = displayScales.get(cdp);
  if (known !== undefined && performance.now() - known.readAtMs < displayScaleAgeLimitMs) return known.scale;
  const scale = cdp.send("Page.getLayoutMetrics").then(
    // devicePixelRatio would not do: it also counts the browser's zoom, which the overlay leaves alone.
    ({ visualViewport, cssVisualViewport }) =>
      visualViewport.clientWidth / cssVisualViewport.clientWidth / (cssVisualViewport.zoom ?? 1) || 1,
    () => 1,
  );
  displayScales.set(cdp, { readAtMs: performance.now(), scale });
  return scale;
}

class PlainMark implements ShownMark {
  readonly #cdp: CDPSession;
  #point: ViewportPoint | undefined;
  #isPressed = false;
  #isShown = true;

  constructor(cdp: CDPSession) {
    this.#cdp = cdp;
  }

  moved(point: ViewportPoint, held: HeldPress | undefined): void {
    void this.#draw(point, held !== undefined);
  }

  pressed(point: ViewportPoint): void {
    void this.#draw(point, true);
  }

  released(point: ViewportPoint): void {
    void this.#draw(point, false);
  }

  wheeled(): void {}

  noted(): void {}

  noteDone(): void {}

  async setShown(isShown: boolean): Promise<void> {
    this.#isShown = isShown;
    if (this.#point === undefined) return;
    if (isShown) return this.#draw(this.#point, this.#isPressed);
    await this.#cdp.send("Overlay.hideHighlight").catch(() => undefined);
  }

  #draw(point: ViewportPoint, isPressed: boolean): Promise<void> {
    this.#point = point;
    this.#isPressed = isPressed;
    return this.#isShown ? drawPlainDart(this.#cdp, point, isPressed) : Promise.resolve();
  }
}

// The dart points up in its own box and is turned to lean like a cursor. Its tip is the top middle of the box.
const dartSizePx = { width: 18, height: 22 };
const dartNotchRisePx = 6;
const dartLeanDeg = -38;
const topLayer = 2147483647;

// Each half of the dart is the slice of a cone that starts at a wing tip and is cut off by the box's middle
// line: one side lit violet, the other orange, which is what makes it look folded.
const dartHalves = (() => {
  const halfWidthPx = dartSizePx.width / 2;
  const toTipDeg = (Math.atan2(halfWidthPx, dartSizePx.height) * 180) / Math.PI;
  const toNotchDeg = (Math.atan2(halfWidthPx, dartNotchRisePx) * 180) / Math.PI;
  const spanDeg = toNotchDeg - toTipDeg;
  // The halves overlap by a hair, or the join shows as a line.
  const tile = `${halfWidthPx + 0.3}px ${dartSizePx.height}px no-repeat`;
  return [
    `conic-gradient(from ${toTipDeg}deg at 0 100%,#A98BFF,#7C5CFF ${spanDeg}deg,transparent ${spanDeg}deg) 0 0/${tile}`,
    `conic-gradient(from ${360 - toNotchDeg}deg at 100% 100%,#FF7A1F,#FFB347 ${spanDeg}deg,transparent ${spanDeg}deg) 100% 0/${tile}`,
  ].join(",");
})();

// Every declaration is !important: the page's own rules must not bend the pointer.
function important(declarations: Record<string, string | number>): string {
  return Object.entries(declarations)
    .map(([property, value]) => `${property}:${value}!important`)
    .join(";");
}

// Placed by transform from the viewport's corner. A change of transform costs the page no layout and counts
// as no layout shift; a change of left and top does both.
const fixedOnTop = {
  content: '""',
  position: "fixed",
  left: 0,
  top: 0,
  right: "auto",
  bottom: "auto",
  display: "block",
  margin: 0,
  padding: 0,
  "pointer-events": "none",
  "box-sizing": "border-box",
  "max-width": "none",
  "max-height": "none",
  float: "none",
  clip: "auto",
  "clip-path": "none",
  mask: "none",
  visibility: "visible",
  animation: "none",
  transition: "none",
};

function dartCss(point: ViewportPoint, isPressed: boolean): string {
  const glow = isPressed ? `0 0 6px rgba(${orange},.95)` : `0 0 3.5px rgba(${orange},.8)`;
  return `html::after{${important({
    ...fixedOnTop,
    width: `${dartSizePx.width}px`,
    height: `${dartSizePx.height}px`,
    background: dartHalves,
    border: 0,
    opacity: 1,
    // A white rim, the glow, and a shadow that lifts the dart off the page.
    filter: `drop-shadow(0 0 .7px #fff) drop-shadow(0 0 .7px #fff) drop-shadow(${glow}) drop-shadow(1px 2px 2px rgba(42,16,101,.45))`,
    "z-index": topLayer,
    "transform-origin": `${dartSizePx.width / 2}px 0`,
    transform: `translate(${point.x - dartSizePx.width / 2}px,${point.y}px) rotate(${dartLeanDeg}deg) scale(${isPressed ? pressedScale : 1})`,
  })}}`;
}

// How a flourish looks at one moment of its life.
interface FlourishFrame {
  scale: number;
  opacity: number;
  turnDeg: number;
  shift: ViewportPoint;
}

// One flourish plays at a time, drawn by the root's ::before. The daemon steps it frame by frame: a CSS
// animation would fire animation events on the page's own root, with a name the page could read.
interface Flourish {
  centre: ViewportPoint;
  sizePx: number;
  durationMs: number;
  look: Record<string, string | number>;
  frameAt: (progress: number) => FlourishFrame;
}

function flourishCss(flourish: Flourish, progress: number): string {
  const frame = flourish.frameAt(progress);
  const corner = {
    x: flourish.centre.x - flourish.sizePx / 2 + frame.shift.x,
    y: flourish.centre.y - flourish.sizePx / 2 + frame.shift.y,
  };
  return `html::before{${important({
    ...fixedOnTop,
    width: `${flourish.sizePx}px`,
    height: `${flourish.sizePx}px`,
    filter: "none",
    "z-index": topLayer - 1,
    "transform-origin": "50% 50%",
    ...flourish.look,
    opacity: frame.opacity.toFixed(3),
    transform: `translate(${corner.x.toFixed(1)}px,${corner.y.toFixed(1)}px) rotate(${frame.turnDeg.toFixed(1)}deg) scale(${frame.scale.toFixed(3)})`,
  })}}`;
}

// Quick at first, then settling: how a ripple spreads.
function easedOut(progress: number): number {
  return 1 - (1 - progress) ** 3;
}

// The value at `progress` on a line drawn through the given [progress, value] stops.
function through(stops: readonly (readonly [number, number])[], progress: number): number {
  const next = stops.findIndex(([at]) => at >= progress);
  const [toAt, toValue] = stops[next] ?? stops.at(-1) ?? [1, 0];
  const [fromAt, fromValue] = stops[next - 1] ?? [toAt, toValue];
  return toAt === fromAt ? toValue : fromValue + ((toValue - fromValue) * (progress - fromAt)) / (toAt - fromAt);
}

const still = { x: 0, y: 0 };

function leftClickFlourish(point: ViewportPoint, clickNumber: 1 | 2): Flourish {
  switch (clickNumber) {
    case 1:
      return {
        centre: point,
        sizePx: 34,
        durationMs: 520,
        look: {
          "border-radius": "50%",
          border: `2px solid rgb(${orange})`,
          background: `radial-gradient(circle,rgba(${orange},.32),rgba(${violet},.16) 60%,rgba(${violet},0))`,
          "box-shadow": `0 0 12px rgba(${orange},.5)`,
        },
        frameAt: (progress) => ({
          scale: 0.25 + 0.75 * easedOut(progress),
          opacity: through(
            [
              [0, 0.95],
              [0.7, 0.35],
              [1, 0],
            ],
            progress,
          ),
          turnDeg: 0,
          shift: still,
        }),
      };
    // The second press of a double click throws two rings, one inside the other.
    case 2:
      return {
        centre: point,
        sizePx: 30,
        durationMs: 620,
        look: {
          "border-radius": "50%",
          border: `2px solid rgb(${orange})`,
          background: "transparent",
          "box-shadow": `0 0 0 7px rgba(${violet},0),0 0 0 9px rgba(${violet},.85),0 0 16px 9px rgba(${orange},.4)`,
        },
        frameAt: (progress) => ({
          scale: 0.2 + 0.95 * easedOut(progress),
          opacity: through(
            [
              [0, 1],
              [0.6, 0.5],
              [1, 0],
            ],
            progress,
          ),
          turnDeg: 0,
          shift: still,
        }),
      };
  }
}

function pressFlourish(point: ViewportPoint, press: HeldPress): Flourish {
  switch (press.button) {
    case "left":
      return leftClickFlourish(point, press.clickNumber);
    case "right":
      return {
        centre: point,
        sizePx: 30,
        durationMs: 600,
        look: {
          "border-radius": "22%",
          border: `2px solid rgb(${violet})`,
          background: `linear-gradient(135deg,rgba(${violet},.30),rgba(${orange},.14))`,
          "box-shadow": `0 0 12px rgba(${violet},.55)`,
        },
        frameAt: (progress) => ({
          scale: 0.25 + 0.75 * easedOut(progress),
          opacity: through(
            [
              [0, 0.95],
              [0.7, 0.4],
              [1, 0],
            ],
            progress,
          ),
          turnDeg: 135 * easedOut(progress),
          shift: still,
        }),
      };
    case "middle":
      return {
        centre: point,
        sizePx: 22,
        durationMs: 480,
        look: {
          "border-radius": "50%",
          border: 0,
          background: `radial-gradient(circle,rgb(${orange}) 0,rgba(${orange},.55) 45%,rgba(${violet},0) 72%)`,
          "box-shadow": `0 0 10px rgba(${orange},.5)`,
        },
        frameAt: (progress) => ({
          scale: through(
            [
              [0, 0.3],
              [0.4, 1],
              [1, 0.7],
            ],
            progress,
          ),
          opacity: through(
            [
              [0, 1],
              [0.4, 0.8],
              [1, 0],
            ],
            progress,
          ),
          turnDeg: 0,
          shift: still,
        }),
      };
  }
}

// A drop closes a ring inward onto the spot, the reverse of a click's ring.
function dropFlourish(point: ViewportPoint): Flourish {
  return {
    centre: point,
    sizePx: 40,
    durationMs: 460,
    look: {
      "border-radius": "50%",
      border: `2px solid rgb(${orange})`,
      background: `radial-gradient(circle,rgba(${violet},0) 40%,rgba(${orange},.22))`,
      "box-shadow": `0 0 12px rgba(${orange},.5)`,
    },
    frameAt: (progress) => ({
      scale: 1.2 - easedOut(progress),
      opacity: through(
        [
          [0, 0],
          [0.25, 0.95],
          [1, 0],
        ],
        progress,
      ),
      turnDeg: 0,
      shift: still,
    }),
  };
}

const chevronSizePx = 12;
const chevronSidePx = 20;
const chevronSlidePx = 26;

// A chevron beside the pointer slides the way the wheel turns.
function wheelFlourish(point: ViewportPoint, direction: ScrollDirection): Flourish {
  const [turnDeg, slide] = (() => {
    switch (direction) {
      case "down":
        return [45, { x: 0, y: chevronSlidePx }] as const;
      case "up":
        return [225, { x: 0, y: -chevronSlidePx }] as const;
      case "right":
        return [-45, { x: chevronSlidePx, y: 0 }] as const;
      case "left":
        return [135, { x: -chevronSlidePx, y: 0 }] as const;
    }
  })();
  return {
    // Beside the pointer for an up or down turn and above it for a sideways one, clear of the dart.
    centre: slide.x === 0 ? { x: point.x - chevronSidePx, y: point.y } : { x: point.x, y: point.y - chevronSidePx },
    sizePx: chevronSizePx,
    durationMs: 420,
    look: {
      "border-radius": "2px",
      border: 0,
      "border-right": `3px solid rgb(${orange})`,
      "border-bottom": `3px solid rgb(${orange})`,
      background: "transparent",
      filter: `drop-shadow(0 0 4px rgba(${orange},.8))`,
    },
    frameAt: (progress) => ({
      scale: 1,
      opacity: through(
        [
          [0, 0],
          [0.25, 1],
          [1, 0],
        ],
        progress,
      ),
      turnDeg,
      shift: { x: slide.x * (easedOut(progress) - 0.5), y: slide.y * (easedOut(progress) - 0.5) },
    }),
  };
}

const trailLengthPx = 100;
const trailThicknessPx = 3;

// A drag pulls a glowing line from where it took hold to where the pointer is now. The line keeps one size
// and is stretched by transform, so it too costs the page no layout.
function trailCss(from: ViewportPoint, to: ViewportPoint): string {
  const lengthPx = Math.hypot(to.x - from.x, to.y - from.y);
  const turnRad = Math.atan2(to.y - from.y, to.x - from.x);
  return `html::before{${important({
    ...fixedOnTop,
    width: `${trailLengthPx}px`,
    height: `${trailThicknessPx}px`,
    border: 0,
    "border-radius": `${trailThicknessPx}px`,
    background: `linear-gradient(90deg,rgba(${violet},.8),rgb(${orange}))`,
    "box-shadow": `0 0 6px rgba(${orange},.7)`,
    filter: "none",
    opacity: 0.95,
    "z-index": topLayer - 1,
    "transform-origin": "0 50%",
    transform: `translate(${from.x}px,${from.y - trailThicknessPx / 2}px) rotate(${turnRad.toFixed(4)}rad) scaleX(${(lengthPx / trailLengthPx).toFixed(4)})`,
  })}}`;
}

const flourishFrameMs = 16;

const noteHeightPx = 22;
const noteRightOfTipPx = 16;
const noteBelowTipPx = 26;
const noteAboveTipPx = 8;
const noteEdgeGapPx = 4;
// 100vw counts a classic scrollbar, which would cover the end of a note.
const noteRightEdgeGapPx = 20;
const noteReadMs = 900;
const noteFadeMs = 300;

// Every character that is not a plain letter or digit goes in as an escape, so no text can end the string.
function cssString(text: string): string {
  return `"${text.replace(/[^A-Za-z0-9]/gu, (character) => `\\${character.codePointAt(0)?.toString(16)} `)}"`;
}

// The browser alone knows how wide the text is, so the transform itself keeps the note inside the viewport.
function noteCss(note: string, point: ViewportPoint, viewport: ViewportSize | undefined, opacity: number): string {
  const isRoomBelow =
    viewport === undefined || point.y + noteBelowTipPx + noteHeightPx + noteEdgeGapPx <= viewport.height;
  const topPx = isRoomBelow ? point.y + noteBelowTipPx : point.y - noteAboveTipPx - noteHeightPx;
  const left = `max(${noteEdgeGapPx}px,min(${point.x + noteRightOfTipPx}px,calc(100vw - 100% - ${noteRightEdgeGapPx}px)))`;
  const top = `max(${noteEdgeGapPx}px,min(${topPx}px,calc(100vh - 100% - ${noteEdgeGapPx}px)))`;
  return `html::before{${important({
    ...fixedOnTop,
    // The empty alternative keeps the note out of the accessibility tree, which snapshots are read from.
    content: `${cssString(note)} / ""`,
    width: "max-content",
    height: `${noteHeightPx}px`,
    "max-width": `calc(100vw - ${noteEdgeGapPx + noteRightEdgeGapPx}px)`,
    padding: "0 8px",
    border: 0,
    "border-radius": "6px",
    overflow: "hidden",
    "text-overflow": "ellipsis",
    "white-space": "nowrap",
    font: `500 12px/${noteHeightPx}px system-ui,sans-serif`,
    "letter-spacing": "normal",
    "word-spacing": "normal",
    "text-align": "left",
    "text-indent": 0,
    "text-transform": "none",
    "text-decoration": "none",
    "text-shadow": "none",
    "writing-mode": "horizontal-tb",
    color: "#fff",
    background: "#2A1065",
    "box-shadow": `0 0 0 1px rgba(255,255,255,.75),0 2px 8px rgba(42,16,101,.45)`,
    filter: "none",
    opacity: opacity.toFixed(3),
    "z-index": topLayer - 1,
    transform: `translate(${left},${top})`,
  })}}`;
}

// Where the rich mark draws in the document now on show: the injected sheet, or the overlay when the page
// has its own use for the root's pseudo-elements.
type Surface = { kind: "sheet"; styleSheetId: string } | { kind: "overlay" };

// Writes the pointer's rules into the injected sheet on every move and every frame of a flourish. Only the
// newest state is ever written, so a slow tab drops frames instead of falling behind.
class RichMark implements ShownMark {
  readonly #cdp: CDPSession;
  readonly #rootIsTaken: () => Promise<boolean>;
  #surface: Surface | undefined;
  #point: ViewportPoint | undefined;
  #held: HeldPress | undefined;
  #flourish: { flourish: Flourish; startedAtMs: number } | undefined;
  #frames: NodeJS.Timeout | undefined;
  #note: { text: string; viewport: ViewportSize | undefined; fadesAtMs: number | undefined } | undefined;
  #noteFrames: NodeJS.Timeout | undefined;
  #isShown = true;
  #isDirty = false;
  #writing: Promise<void> | undefined;

  constructor(cdp: CDPSession, rootIsTaken: () => Promise<boolean>) {
    this.#cdp = cdp;
    this.#rootIsTaken = rootIsTaken;
  }

  moved(point: ViewportPoint, held: HeldPress | undefined): void {
    this.#point = point;
    this.#held = held;
    void this.#write();
  }

  pressed(point: ViewportPoint, press: HeldPress): void {
    this.#point = point;
    this.#held = press;
    // A drag shows its trail once it moves; a press that stays put shows its own flourish.
    if (press.isDrag) this.#stopFlourish();
    else this.#play(pressFlourish(point, press));
  }

  released(point: ViewportPoint, press: HeldPress): void {
    this.#point = point;
    this.#held = undefined;
    if (press.isDrag) this.#play(dropFlourish(point));
    else void this.#write();
  }

  wheeled(point: ViewportPoint, direction: ScrollDirection): void {
    this.#point = point;
    this.#play(wheelFlourish(point, direction));
  }

  noted(note: string | undefined, viewport: ViewportSize | undefined): void {
    if (note === undefined && this.#note === undefined) return;
    this.#stopFlourish();
    this.#dropNote();
    if (note !== undefined) this.#note = { text: note, viewport, fadesAtMs: undefined };
    void this.#write();
  }

  // The action is over. The note stays long enough to be read and then fades, with no command waiting for it.
  noteDone(): void {
    const note = this.#note;
    if (note === undefined || note.fadesAtMs !== undefined) return;
    const fadesAtMs = performance.now() + noteReadMs;
    note.fadesAtMs = fadesAtMs;
    this.#noteFrames = setInterval(() => {
      const nowMs = performance.now();
      if (nowMs < fadesAtMs) return;
      if (nowMs >= fadesAtMs + noteFadeMs) this.#dropNote();
      void this.#write();
    }, flourishFrameMs);
    this.#noteFrames.unref();
  }

  documentChanged(): void {
    this.#surface = undefined;
    this.#stopFlourish();
    // The note was about the page before, and the new one may belong to another site.
    this.#dropNote();
    void this.#write();
  }

  async setShown(isShown: boolean): Promise<void> {
    this.#isShown = isShown;
    await this.#write();
  }

  #dropNote(): void {
    clearInterval(this.#noteFrames);
    this.#noteFrames = undefined;
    this.#note = undefined;
  }

  #play(flourish: Flourish): void {
    this.#stopFlourish();
    if (this.#note !== undefined) return void this.#write();
    this.#flourish = { flourish, startedAtMs: performance.now() };
    this.#frames = setInterval(() => {
      const playing = this.#flourish;
      // Once it has run its time the rule goes too, and the page has its ::before back.
      if (playing === undefined || performance.now() - playing.startedAtMs >= playing.flourish.durationMs)
        this.#stopFlourish();
      void this.#write();
    }, flourishFrameMs);
    this.#frames.unref();
    void this.#write();
  }

  #stopFlourish(): void {
    clearInterval(this.#frames);
    this.#frames = undefined;
    this.#flourish = undefined;
  }

  #write(): Promise<void> {
    this.#isDirty = true;
    this.#writing ??= (async () => {
      try {
        while (this.#isDirty) {
          this.#isDirty = false;
          // The sheet of a document that has gone answers with an error; the second try makes a new one.
          if (!(await this.#writeOnce())) await this.#writeOnce();
        }
      } finally {
        this.#writing = undefined;
      }
    })();
    return this.#writing;
  }

  async #writeOnce(): Promise<boolean> {
    const point = this.#point;
    if (point === undefined) return true;
    const held = this.#held;
    try {
      this.#surface ??= await this.#surfaceForDocument();
      const surface = this.#surface;
      switch (surface.kind) {
        case "overlay":
          if (this.#isShown) await drawPlainDart(this.#cdp, point, held !== undefined);
          else await this.#cdp.send("Overlay.hideHighlight");
          return true;
        case "sheet":
          await this.#cdp.send("CSS.setStyleSheetText", {
            styleSheetId: surface.styleSheetId,
            text: this.#isShown ? `${dartCss(point, held !== undefined)}\n${this.#besideDartCss(point, held)}` : "",
          });
          return true;
      }
    } catch {
      this.#surface = undefined;
      return false;
    }
  }

  // The root has two pseudo-elements and the dart holds one, so a note, a trail and a flourish share the other.
  #besideDartCss(point: ViewportPoint, held: HeldPress | undefined): string {
    const note = this.#note;
    if (note !== undefined) {
      const fadedForMs = note.fadesAtMs === undefined ? 0 : performance.now() - note.fadesAtMs;
      const opacity = Math.min(1, Math.max(0, 1 - fadedForMs / noteFadeMs));
      return noteCss(note.text, point, note.viewport, opacity);
    }
    if (held?.isDrag === true) return trailCss(held.from, point);
    const playing = this.#flourish;
    if (playing === undefined) return "";
    const progress = (performance.now() - playing.startedAtMs) / playing.flourish.durationMs;
    return progress >= 1 ? "" : flourishCss(playing.flourish, Math.max(0, progress));
  }

  // The domains are enabled here and not once at the start: in a personal profile this session is another
  // name for Patchright's own, so anything that turns a domain off there would stop the pointer for good.
  // Chrome keeps one inspector sheet per document, which the dart and the flourish share.
  async #surfaceForDocument(): Promise<Surface> {
    await this.#cdp.send("DOM.enable");
    if (await this.#rootIsTaken().catch(() => false)) {
      await this.#cdp.send("Overlay.enable");
      return { kind: "overlay" };
    }
    await this.#cdp.send("CSS.enable");
    const { frameTree } = await this.#cdp.send("Page.getFrameTree");
    const { styleSheetId } = await this.#cdp.send("CSS.createStyleSheet", { frameId: frameTree.frame.id });
    return { kind: "sheet", styleSheetId };
  }
}
