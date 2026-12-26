import type { Page } from "patchright";
import { settleWithin } from "./deadline.ts";
import { CommandError, type CommandArgs } from "./protocol.ts";

// The pointer is Chrome's own synthetic one: every event goes to the tab over the DevTools protocol and the
// operating system cursor never moves. Each tab keeps its pointer where the last gesture left it, so the next
// path starts there, as a hand's does.

export interface ViewportPoint {
  x: number;
  y: number;
}

export interface ViewportSize {
  width: number;
  height: number;
}

export interface ViewportBox extends ViewportPoint {
  width: number;
  height: number;
}

export const mouseButtons = ["left", "right", "middle"] as const;
export type MouseButton = (typeof mouseButtons)[number];

// primary is the key a platform uses for shortcuts and multi-select: Command on a Mac, Control elsewhere. A
// script that holds it runs unchanged on both.
export const heldKeys = ["shift", "control", "alt", "meta", "primary"] as const;
export type HeldKey = (typeof heldKeys)[number];

export const scrollDirections = ["up", "down", "left", "right"] as const;
export type ScrollDirection = (typeof scrollDirections)[number];

export function parseMouseButton(raw: CommandArgs[string]): MouseButton {
  if (raw === undefined) return "left";
  const button = mouseButtons.find((name) => name === raw);
  if (button === undefined)
    throw new CommandError("bad_args", `--button must be one of ${mouseButtons.join(", ")}, got ${String(raw)}`);
  return button;
}

export function parseHeldKeys(raw: CommandArgs[string]): HeldKey[] {
  if (raw === undefined) return [];
  return String(raw)
    .split(/[,+]/)
    .map((word) => {
      const key = heldKeys.find((name) => name === word.trim().toLowerCase());
      if (key === undefined)
        throw new CommandError(
          "bad_args",
          `--hold takes ${heldKeys.join(", ")}, got ${word}`,
          "for example --hold shift or --hold primary,shift",
        );
      return key;
    });
}

export function parseScrollDirection(raw: CommandArgs[string]): ScrollDirection {
  const direction = scrollDirections.find((name) => name === raw);
  if (direction === undefined)
    throw new CommandError("bad_args", `scroll takes ${scrollDirections.join(", ")}, got ${String(raw)}`);
  return direction;
}

export function parseViewportPoint(raw: string, flag: string): ViewportPoint {
  const match = raw.match(/^(\d+(?:\.\d+)?),(\d+(?:\.\d+)?)$/);
  if (!match?.[1] || !match[2])
    throw new CommandError(
      "bad_args",
      `${flag} takes <x>,<y> in viewport pixels, got ${raw}`,
      `for example ${flag} 120,340`,
    );
  return { x: Number(match[1]), y: Number(match[2]) };
}

// Where a drag ends: a point, or the element a ref from the latest snapshot names.
export type DragDestination = ({ kind: "point" } & ViewportPoint) | { kind: "ref"; ref: string };

export function parseDragDestination(raw: string): DragDestination {
  if (/^@?(?:f\d+)?e\d+$/.test(raw)) return { kind: "ref", ref: raw };
  if (/^\d+(?:\.\d+)?,\d+(?:\.\d+)?$/.test(raw)) return { kind: "point", ...parseViewportPoint(raw, "--to") };
  throw new CommandError(
    "bad_args",
    `--to takes <x>,<y> in viewport pixels or a ref, got ${raw}`,
    "for example --to 480,300 or --to @e7",
  );
}

export const longestPointerNote = 60;

// The label beside the pointer that tells the person watching what comes next.
export function parsePointerNote(raw: CommandArgs[string]): string | undefined {
  if (raw === undefined) return undefined;
  const note = String(raw)
    .replace(/\s+/g, " ")
    // Control and direction characters can hide or reorder what the person reads.
    .replace(/\p{C}/gu, "")
    .trim();
  if (note === "")
    throw new CommandError("bad_args", "--note needs a text to show", 'for example --note "open refund form"');
  if (note.length > longestPointerNote)
    throw new CommandError(
      "bad_args",
      `--note has ${note.length} characters, at most ${longestPointerNote} fit`,
      "say in a few words what the action is for",
    );
  return note;
}

export function describePoint(point: ViewportPoint): string {
  return `${Math.round(point.x)},${Math.round(point.y)}`;
}

export interface PointerGesture {
  button: MouseButton;
  heldKeys: HeldKey[];
}

// A hand lands near the middle of a target, rarely on its exact centre and never on its edge.
export function aimPointInBox(box: ViewportBox): ViewportPoint {
  const offset = () => Math.max(-aimReachRatio, Math.min(aimReachRatio, gaussian() * aimSpreadRatio));
  return { x: box.x + box.width * (0.5 + offset()), y: box.y + box.height * (0.5 + offset()) };
}

export function boxWidthPx(box: ViewportBox): number {
  return Math.max(minimumTargetWidthPx, Math.min(box.width, box.height));
}

// How long a hand keeps a button down. Clicks that all last the same time give a script away.
export function pressHoldMs(clickNumber: 1 | 2 = 1): number {
  const medianMs = (clickNumber === 1 ? holdMedianMs : repeatHoldMedianMs) * handTraits.holdFactor;
  return lognormal(medianMs, holdSigma, holdLimitsMs);
}

export function hoverPoint(page: Page, point: ViewportPoint, targetWidthPx = pointTargetWidthPx): Promise<void> {
  return inTurn(page, () => movePointer(page, point, targetWidthPx, 1));
}

export function clickPoint(
  page: Page,
  point: ViewportPoint,
  gesture: PointerGesture & { clickCount: 1 | 2 },
  targetWidthPx = pointTargetWidthPx,
): Promise<void> {
  return inTurn(page, async () => {
    await movePointer(page, point, targetWidthPx, 1);
    await sleep(lognormal(pressDelayMedianMs, pressDelaySigma, pressDelayLimitsMs));
    await whileHolding(page, gesture.heldKeys, async () => {
      const clickNumbers = gesture.clickCount === 1 ? ([1] as const) : ([1, 2] as const);
      for (const clickNumber of clickNumbers) {
        if (clickNumber > 1)
          await sleep(lognormal(doubleClickGapMedianMs, doubleClickGapSigma, doubleClickGapLimitsMs));
        await holdButtonDuring(page, gesture.button, clickNumber, false, () => sleep(pressHoldMs(clickNumber)));
      }
    });
  });
}

export function dragBetween(
  page: Page,
  from: ViewportPoint,
  to: ViewportPoint,
  gesture: PointerGesture,
  fromWidthPx = pointTargetWidthPx,
): Promise<void> {
  return inTurn(page, async () => {
    await movePointer(page, from, fromWidthPx, 1);
    await sleep(lognormal(pressDelayMedianMs, pressDelaySigma, pressDelayLimitsMs));
    await whileHolding(page, gesture.heldKeys, () =>
      holdButtonDuring(page, gesture.button, 1, true, async () => {
        await sleep(lognormal(gripMedianMs, gripSigma, gripLimitsMs));
        try {
          await movePointer(page, to, dropTargetWidthPx, dragPaceRatio);
        } catch (err) {
          // Releasing here would drop the thing on whatever lies under the pointer. Escape calls the drag off.
          await answeredInTime(page.keyboard.press("Escape")).catch(() => undefined);
          const at = positions.get(page);
          if (!(err instanceof CommandError) || at === undefined) throw err;
          throw new CommandError(err.code, `${err.message}; the drag was called off at ${describePoint(at)}`, err.hint);
        }
        await sleep(lognormal(releaseMedianMs, releaseSigma, releaseLimitsMs));
      }),
    );
  });
}

// Turns the wheel under the pointer and answers with the distance it turned. A Mac sends a glide of small
// steps, as its trackpad and mouse do; other systems send whole notches, as a wheel does.
export function wheelBy(page: Page, direction: ScrollDirection, distancePx: number, keys: HeldKey[]): Promise<number> {
  const sign = direction === "up" || direction === "left" ? -1 : 1;
  const isHorizontal = direction === "left" || direction === "right";
  const turnWheel = (stepPx: number) =>
    answeredInTime(page.mouse.wheel(isHorizontal ? sign * stepPx : 0, isHorizontal ? 0 : sign * stepPx));
  return inTurn(page, async () => {
    let turnedPx = 0;
    await whileHolding(page, keys, async () => {
      const showBurst = () => {
        const point = positions.get(page);
        if (point !== undefined) marks.get(page)?.wheeled(point, direction);
      };
      turnedPx =
        process.platform === "darwin"
          ? await glide(distancePx, turnWheel, showBurst)
          : await notches(distancePx, turnWheel, showBurst);
    });
    // The page scrolls a frame or two after the last event; a screenshot taken sooner shows it mid-way.
    await pause(scrollSettleMs);
    return turnedPx;
  });
}

export function pointerPosition(page: Page): ViewportPoint | undefined {
  return positions.get(page);
}

// A click Patchright made itself leaves the pointer where it pressed; the next path starts from there.
export function notePointerAt(page: Page, point: ViewportPoint): void {
  recordPosition(page, inViewport(page, { x: Math.round(point.x), y: Math.round(point.y) }));
}

// The viewport's size, read by the command that aims the pointer. No point of a path may fall outside it:
// a real pointer with no button down never reports a position beyond the page.
export function noteViewport(page: Page, size: ViewportSize): void {
  viewports.set(page, size);
}

// Shows the flourish of a click that Patchright pressed, at the place the pointer rests.
export function showClick(page: Page, button: MouseButton, clickCount: 1 | 2): void {
  const point = positions.get(page);
  if (point === undefined) return;
  const press: HeldPress = { button, clickNumber: clickCount, isDrag: false, from: point };
  marks.get(page)?.pressed(point, press);
  marks.get(page)?.released(point, press);
}

// Resolves once no gesture is running on the tab, or after a short wait. Patchright's own clicks and keys
// start after it, so a gesture a command left behind cannot release a key in the middle of them.
export async function gesturesSettled(page: Page): Promise<void> {
  const tail = gestureTails.get(page);
  if (tail === undefined) return;
  await Promise.race([tail, sleep(leftoverGestureWaitMs)]);
}

// Undefined takes away a note that an earlier command left fading.
export function showPointerNote(page: Page, note: string | undefined): void {
  marks.get(page)?.noted(note, viewports.get(page));
}

export function fadePointerNote(page: Page): void {
  marks.get(page)?.noteDone();
}

export function unmarkPointer(page: Page): void {
  marks.delete(page);
}

export const longestScrollPx = 10_000;
export const shortestDragPx = 3;

// What the pointer is doing with a button: a press that stays put, or one that carries something along.
export interface HeldPress {
  button: MouseButton;
  // 1 for a click, 2 for the second press of a double click.
  clickNumber: 1 | 2;
  isDrag: boolean;
  from: ViewportPoint;
}

// Draws the pointer where a person watching the browser can see it. The page itself must not be able to.
export interface PointerMark {
  moved(point: ViewportPoint, held: HeldPress | undefined): void;
  pressed(point: ViewportPoint, press: HeldPress): void;
  released(point: ViewportPoint, press: HeldPress): void;
  wheeled(point: ViewportPoint, direction: ScrollDirection): void;
  noted(note: string | undefined, viewport: ViewportSize | undefined): void;
  noteDone(): void;
}

export const unseenPointerMark: PointerMark = {
  moved: () => undefined,
  pressed: () => undefined,
  released: () => undefined,
  wheeled: () => undefined,
  noted: () => undefined,
  noteDone: () => undefined,
};

export function markPointerWith(page: Page, mark: PointerMark): void {
  marks.set(page, mark);
}

export function isPointerMarked(page: Page): boolean {
  return marks.has(page);
}

const positions = new WeakMap<Page, ViewportPoint>();
const marks = new WeakMap<Page, PointerMark>();
const heldPresses = new WeakMap<Page, HeldPress>();
const gestureTails = new WeakMap<Page, Promise<unknown>>();
const viewports = new WeakMap<Page, ViewportSize>();
const leftoverGestureWaitMs = 1_000;

function inViewport(page: Page, point: ViewportPoint): ViewportPoint {
  const viewport = viewports.get(page);
  return {
    x: Math.max(0, viewport === undefined ? point.x : Math.min(viewport.width - 1, point.x)),
    y: Math.max(0, viewport === undefined ? point.y : Math.min(viewport.height - 1, point.y)),
  };
}

function recordPosition(page: Page, point: ViewportPoint): void {
  positions.set(page, point);
  marks.get(page)?.moved(point, heldPresses.get(page));
}

// One person drives this Chrome, so their pace and their press are drawn once and vary a little per act.
const handTraits = { paceFactor: between(0.85, 1.15), holdFactor: between(0.85, 1.15) };

// Fitts's law: time grows with the log of distance over target width.
const fittsInterceptMs = 150;
const fittsSlopeMs = 150;
const moveDurationLimitsMs = { min: 120, max: 1400 };
const durationSigma = 0.15;
const pointTargetWidthPx = 20;
const dropTargetWidthPx = 14;
const minimumTargetWidthPx = 6;
const aimSpreadRatio = 1 / 6;
const aimReachRatio = 0.4;
// Chrome hands a page one mousemove per frame, so a denser stream gains nothing.
const moveIntervalMs = { min: 8, max: 12 };
// A hand speeds up faster than it slows down: this puts the top speed near 0.42 of the way through.
const speedSkew = 0.8;
const bendRatio = { min: 0.05, max: 0.15 };
const shortMovePx = 100;
const shortBendRatio = { min: 0.02, max: 0.06 };
const tremorPx = { min: 0.3, max: 0.8 };
const tremorHz = { min: 6, max: 11 };
// The first stroke of a long reach lands a little off, and a short second stroke corrects it.
const missFromPx = 120;
const missAlongRatio = 0.025;
const missAcrossRatio = 0.012;
const overshootFromPx = 500;
const overshootChance = 0.2;
const overshootPx = { min: 5, max: 40 };
const correctionPauseMs = { min: 20, max: 60 };
const correctionLimitsMs = { min: 60, max: 240 };
const firstEntryDistancePx = { min: 180, max: 420 };
const pressDelayMedianMs = 45;
const pressDelaySigma = 0.9;
const pressDelayLimitsMs = { min: 12, max: 320 };
const holdMedianMs = 93;
const repeatHoldMedianMs = 83;
const holdSigma = 0.21;
const holdLimitsMs = { min: 35, max: 400 };
const doubleClickGapMedianMs = 80;
const doubleClickGapSigma = 0.25;
const doubleClickGapLimitsMs = { min: 60, max: 150 };
const gripMedianMs = 36;
const gripSigma = 0.5;
const gripLimitsMs = { min: 15, max: 160 };
const releaseMedianMs = 60;
const releaseSigma = 0.6;
const releaseLimitsMs = { min: 25, max: 250 };
// A drag is slower than a plain reach over the same distance.
const dragPaceRatio = 0.75;
const keyLeadMs = { min: 30, max: 90 };
const wheelNotchPx = 100;
const notchesPerStroke = { min: 5, max: 12 };
const strokeMs = { min: 100, max: 150 };
const regripMs = { min: 110, max: 170 };
const flickPx = { min: 500, max: 900 };
const flickMs = { min: 260, max: 420 };
const flickIntervalMs = { min: 10, max: 16 };
// A flick is fastest early and trails off: this puts its top speed near 0.28 of the way through.
const flickSkew = 0.55;
const flickGapMs = { min: 110, max: 220 };
const scrollSettleMs = { min: 120, max: 200 };
// A tab that draws no frames answers a move after about 5 s and a wheel turn never.
const eventAnswerLimitMs = 3_000;

// Gestures on one tab run one after another. A command that ran out of time leaves its gesture running, and
// two streams of moves at once would zigzag the pointer between them.
function inTurn<T>(page: Page, gesture: () => Promise<T>): Promise<T> {
  const turn = (gestureTails.get(page) ?? Promise.resolve()).then(gesture);
  gestureTails.set(
    page,
    turn.catch(() => undefined),
  );
  return turn;
}

function answeredInTime(event: Promise<void>): Promise<void> {
  return settleWithin(
    event,
    eventAnswerLimitMs,
    () =>
      new CommandError(
        "timeout",
        `the tab did not take a pointer event within ${eventAnswerLimitMs} ms`,
        "the tab draws no frames: restore its window if it is minimised, or run `patchrome reload`",
      ),
  );
}

async function movePointer(page: Page, to: ViewportPoint, targetWidthPx: number, paceRatio: number): Promise<void> {
  const from = positions.get(page) ?? entryPointNear(to);
  const distancePx = Math.hypot(to.x - from.x, to.y - from.y);
  const durationMs = reachDurationMs(distancePx, targetWidthPx) / paceRatio;
  const landing = firstStrokeLanding(from, to, distancePx, targetWidthPx);
  if (landing === undefined) return travel(page, from, to, durationMs);
  await travel(page, from, landing, durationMs);
  await pause(correctionPauseMs);
  const correctionPx = Math.hypot(to.x - landing.x, to.y - landing.y);
  const correctionMs = reachDurationMs(correctionPx, targetWidthPx) * 0.6;
  await travel(page, landing, to, Math.min(correctionLimitsMs.max, Math.max(correctionLimitsMs.min, correctionMs)));
}

function reachDurationMs(distancePx: number, targetWidthPx: number): number {
  const idealMs = fittsInterceptMs + fittsSlopeMs * Math.log2(distancePx / targetWidthPx + 1);
  return lognormal(idealMs / handTraits.paceFactor, durationSigma, moveDurationLimitsMs);
}

// Where the first stroke ends when it misses: past the target on some long reaches, else a little short,
// long or to the side. Undefined when the stroke lands inside the target.
function firstStrokeLanding(
  from: ViewportPoint,
  to: ViewportPoint,
  distancePx: number,
  targetWidthPx: number,
): ViewportPoint | undefined {
  if (distancePx < missFromPx) return undefined;
  const along = { x: (to.x - from.x) / distancePx, y: (to.y - from.y) / distancePx };
  const across = { x: -along.y, y: along.x };
  const isOvershoot = distancePx > overshootFromPx && Math.random() < overshootChance;
  const alongPx = isOvershoot ? between(overshootPx.min, overshootPx.max) : gaussian() * missAlongRatio * distancePx;
  const acrossPx = gaussian() * missAcrossRatio * distancePx;
  if (Math.hypot(alongPx, acrossPx) < Math.max(2, targetWidthPx / 4)) return undefined;
  return {
    x: Math.max(0, to.x + along.x * alongPx + across.x * acrossPx),
    y: Math.max(0, to.y + along.y * alongPx + across.y * acrossPx),
  };
}

// Sends the pointer along a bent path, quick to start and slow to settle. The clock decides how far along
// the path each event lands, so a slow protocol round trip thins the events instead of stretching the move.
async function travel(page: Page, from: ViewportPoint, to: ViewportPoint, durationMs: number): Promise<void> {
  const distancePx = Math.hypot(to.x - from.x, to.y - from.y);
  const end = inViewport(page, { x: Math.round(to.x), y: Math.round(to.y) });
  if (distancePx >= 1) {
    const pointAt = bentPath(from, to, distancePx);
    const shakeAt = tremor();
    const startedAtMs = performance.now();
    let last = { x: Math.round(from.x), y: Math.round(from.y) };
    for (;;) {
      await pause(moveIntervalMs);
      const elapsedMs = performance.now() - startedAtMs;
      const progress = elapsedMs / durationMs;
      if (progress >= 1) break;
      const onPath = pointAt(minimumJerk(progress ** speedSkew));
      const shake = shakeAt(elapsedMs / 1000, 1 - progress);
      const next = inViewport(page, { x: Math.round(onPath.x + shake.x), y: Math.round(onPath.y + shake.y) });
      if (next.x === last.x && next.y === last.y) continue;
      await answeredInTime(page.mouse.move(next.x, next.y));
      recordPosition(page, next);
      last = next;
    }
  }
  await answeredInTime(page.mouse.move(end.x, end.y));
  recordPosition(page, end);
}

// Both control points sit on one side of the straight line, so the path bows once and never snakes.
function bentPath(from: ViewportPoint, to: ViewportPoint, distancePx: number): (progress: number) => ViewportPoint {
  const side = Math.random() < 0.5 ? -1 : 1;
  const ratio = distancePx < shortMovePx ? shortBendRatio : bendRatio;
  const bendPx = distancePx * between(ratio.min, ratio.max) * side;
  const normal = { x: -(to.y - from.y) / distancePx, y: (to.x - from.x) / distancePx };
  const control = (along: number, bendShare: number): ViewportPoint => ({
    x: from.x + (to.x - from.x) * along + normal.x * bendPx * bendShare,
    y: from.y + (to.y - from.y) * along + normal.y * bendPx * bendShare,
  });
  const first = control(between(0.2, 0.4), between(0.7, 1.3));
  const second = control(between(0.6, 0.8), between(0.4, 1));
  return (progress) => {
    const rest = 1 - progress;
    const weights = [rest ** 3, 3 * rest ** 2 * progress, 3 * rest * progress ** 2, progress ** 3] as const;
    return {
      x: weights[0] * from.x + weights[1] * first.x + weights[2] * second.x + weights[3] * to.x,
      y: weights[0] * from.y + weights[1] * first.y + weights[2] * second.y + weights[3] * to.y,
    };
  };
}

// A hand's tremor is a slow wobble, not a new random offset on every event. It dies out as the hand settles.
function tremor(): (seconds: number, strength: number) => ViewportPoint {
  const wave = () => {
    const sizePx = between(tremorPx.min, tremorPx.max);
    const hz = between(tremorHz.min, tremorHz.max);
    const phase = Math.random() * 2 * Math.PI;
    return (seconds: number) => sizePx * Math.sin(2 * Math.PI * hz * seconds + phase);
  };
  const [sideways, upDown] = [wave(), wave()];
  return (seconds, strength) => ({ x: sideways(seconds) * strength, y: upDown(seconds) * strength });
}

// The distance curve of a reaching hand: its speed is bell shaped and zero at both ends.
function minimumJerk(progress: number): number {
  return 10 * progress ** 3 - 15 * progress ** 4 + 6 * progress ** 5;
}

// A tab's first move has no earlier position, so the pointer comes in from a short way off.
function entryPointNear(to: ViewportPoint): ViewportPoint {
  const angle = Math.random() * 2 * Math.PI;
  const distancePx = between(firstEntryDistancePx.min, firstEntryDistancePx.max);
  return {
    x: Math.max(0, to.x + Math.cos(angle) * distancePx),
    y: Math.max(0, to.y + Math.sin(angle) * distancePx),
  };
}

async function glide(
  distancePx: number,
  turn: (stepPx: number) => Promise<void>,
  burstStarted: () => void,
): Promise<number> {
  let leftPx = Math.round(distancePx);
  while (leftPx > 0) {
    const reachPx = Math.round(between(flickPx.min, flickPx.max));
    // A last flick too short to be one joins the flick before it.
    const thisFlickPx = leftPx - reachPx < flickPx.min / 3 ? leftPx : reachPx;
    const durationMs = between(flickMs.min, flickMs.max) * Math.sqrt(thisFlickPx / flickPx.max);
    const startedAtMs = performance.now();
    let turnedPx = 0;
    burstStarted();
    while (turnedPx < thisFlickPx) {
      await pause(flickIntervalMs);
      const progress = Math.min(1, (performance.now() - startedAtMs) / durationMs);
      const duePx = Math.round(thisFlickPx * minimumJerk(progress ** flickSkew));
      if (duePx === turnedPx) continue;
      await turn(duePx - turnedPx);
      turnedPx = duePx;
    }
    leftPx -= thisFlickPx;
    if (leftPx > 0) await pause(flickGapMs);
  }
  return Math.round(distancePx);
}

async function notches(
  distancePx: number,
  turn: (stepPx: number) => Promise<void>,
  burstStarted: () => void,
): Promise<number> {
  const notchCount = Math.max(1, Math.round(distancePx / wheelNotchPx));
  let turned = 0;
  while (turned < notchCount) {
    const strokeCount = Math.min(notchCount - turned, Math.round(between(notchesPerStroke.min, notchesPerStroke.max)));
    const gapMs = between(strokeMs.min, strokeMs.max) / strokeCount;
    burstStarted();
    for (let notch = 0; notch < strokeCount; notch += 1) {
      await turn(wheelNotchPx);
      await sleep(gapMs * between(0.7, 1.3));
    }
    turned += strokeCount;
    if (turned < notchCount) await pause(regripMs);
  }
  return notchCount * wheelNotchPx;
}

async function holdButtonDuring(
  page: Page,
  button: MouseButton,
  clickNumber: 1 | 2,
  isDrag: boolean,
  whileDown: () => Promise<void>,
): Promise<void> {
  const from = positions.get(page) ?? { x: 0, y: 0 };
  const press: HeldPress = { button, clickNumber, isDrag, from };
  try {
    // Inside the try: a press that answers late still went down, and only the release below lifts it.
    await answeredInTime(page.mouse.down({ button, clickCount: clickNumber }));
    heldPresses.set(page, press);
    marks.get(page)?.pressed(from, press);
    await whileDown();
  } finally {
    heldPresses.delete(page);
    marks.get(page)?.released(positions.get(page) ?? from, press);
    // A button left down would turn every later move on this tab into a drag.
    await answeredInTime(page.mouse.up({ button, clickCount: clickNumber })).catch(() => undefined);
  }
}

async function whileHolding(page: Page, keys: HeldKey[], gesture: () => Promise<void>): Promise<void> {
  const down: string[] = [];
  try {
    for (const key of keys) {
      // Listed before it answers: a key that answers late still went down.
      down.push(keyName(key));
      await answeredInTime(page.keyboard.down(keyName(key)));
      await pause(keyLeadMs);
    }
    await gesture();
    if (down.length > 0) await pause(keyLeadMs);
  } finally {
    // A modifier left down would change every later key and click on this tab.
    for (const name of down.toReversed()) await answeredInTime(page.keyboard.up(name)).catch(() => undefined);
  }
}

export function keyName(key: HeldKey): "Shift" | "Control" | "Alt" | "Meta" | "ControlOrMeta" {
  switch (key) {
    case "shift":
      return "Shift";
    case "control":
      return "Control";
    case "alt":
      return "Alt";
    case "meta":
      return "Meta";
    case "primary":
      return "ControlOrMeta";
  }
}

function gaussian(): number {
  return Math.sqrt(-2 * Math.log(1 - Math.random())) * Math.cos(2 * Math.PI * Math.random());
}

// Human timings bunch near a typical value with a long tail of slow ones.
function lognormal(median: number, sigma: number, limits: { min: number; max: number }): number {
  return Math.min(limits.max, Math.max(limits.min, median * Math.exp(sigma * gaussian())));
}

function between(min: number, max: number): number {
  return min + Math.random() * (max - min);
}

function pause(rangeMs: { min: number; max: number }): Promise<void> {
  return sleep(between(rangeMs.min, rangeMs.max));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
