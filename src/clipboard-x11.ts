import { readFileSync } from "node:fs";
import { connect, type Socket } from "node:net";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { contentFrom, type LentContent } from "./clipboard-helper.ts";
import { settleWithin } from "./deadline.ts";

// A program of its own that lends the X11 clipboard for one paste. It speaks the X11 protocol itself: xclip and
// wl-copy offer one format at a time, so with them neither HTML with its plain text nor a clipboard that holds
// several formats could be put there.
//
// An X11 clipboard is not stored anywhere. The program that copied answers each reader, for as long as it runs. So
// after the paste this process stays as the owner of what the person had copied, in memory, until they copy again.

const xOpcodes = {
  createWindow: 1,
  changeWindowAttributes: 2,
  internAtom: 16,
  getAtomName: 17,
  changeProperty: 18,
  deleteProperty: 19,
  getProperty: 20,
  setSelectionOwner: 22,
  getSelectionOwner: 23,
  convertSelection: 24,
  sendEvent: 25,
} as const;
const xEvents = { propertyNotify: 28, selectionClear: 29, selectionRequest: 30, selectionNotify: 31 } as const;
const propertyChangeMask = 0x400000;
const eventMaskAttribute = 0x800;
const inputOnlyWindow = 2;
const propertyIsNew = 0;
const propertyIsDeleted = 1;
const anyPropertyType = 0;
const noWindow = 0;
const noProperty = 0;

const answerLimitMs = 5_000;
const largestClipboardBytes = 100 * 1024 * 1024;
// What fits one request on every server; more goes over in pieces, by the protocol's INCR rules.
const pieceBytes = 200 * 1024;

// Password managers put this on a copy, with the value `secret`.
const secretMark = "x-kde-passwordManagerHint";

// Targets that ask about the owner instead of naming a format of the copy.
const questionTargets = new Set([
  "TARGETS",
  "MULTIPLE",
  "TIMESTAMP",
  "SAVE_TARGETS",
  "DELETE",
  "INSERT_PROPERTY",
  "INSERT_SELECTION",
  "CLIENT_WINDOW",
  "HOST_NAME",
  "USER",
  "CLASS",
  "NAME",
  "PROCESS",
  "TASK",
  "OWNER_OS",
  "LENGTH",
]);
// These hand over the number of a picture inside the owner, which means nothing once the owner has gone.
const borrowedTargets = new Set(["PIXMAP", "BITMAP", "DRAWABLE", "COLORMAP"]);

interface HeldFormat {
  target: number;
  type: number;
  unitBits: number;
  bytes: Buffer;
}

interface PropertyValue {
  type: number;
  unitBits: number;
  bytes: Buffer;
}

class XConnection {
  readonly #socket: Socket;
  #received = Buffer.alloc(0);
  #hasSetUp = false;
  #sequence = 0;
  #replies = new Map<number, { resolve: (reply: Buffer) => void; reject: (err: Error) => void }>();
  #eventListeners = new Set<(event: Buffer) => void>();
  #setUp: { resolve: () => void; reject: (err: Error) => void } | undefined;
  #atoms = new Map<string, number>();
  #atomNames = new Map<number, string>();
  window = 0;
  #root = 0;

  constructor(socket: Socket, onClosed: () => void) {
    this.#socket = socket;
    socket.on("data", (chunk: Buffer) => {
      this.#received = Buffer.concat([this.#received, chunk]);
      this.#readPackets();
    });
    socket.on("error", (err) => this.#setUp?.reject(err));
    socket.on("close", () => {
      this.#setUp?.reject(new Error("the X server closed the connection"));
      for (const waiting of this.#replies.values()) waiting.reject(new Error("the X server closed the connection"));
      onClosed();
    });
  }

  async open(cookie: Buffer | undefined): Promise<void> {
    const authName = Buffer.from(cookie === undefined ? "" : "MIT-MAGIC-COOKIE-1", "latin1");
    const authData = cookie ?? Buffer.alloc(0);
    const hello = Buffer.alloc(12);
    hello.write("l", 0, "latin1");
    hello.writeUInt16LE(11, 2);
    hello.writeUInt16LE(authName.length, 6);
    hello.writeUInt16LE(authData.length, 8);
    const answered = new Promise<void>((resolve, reject) => {
      this.#setUp = { resolve, reject };
    });
    this.#socket.write(Buffer.concat([hello, padded(authName), padded(authData)]));
    await answered;
    // A window nobody sees: it owns the clipboard and receives what other owners hand over.
    this.#request(xOpcodes.createWindow, 0, [
      u32(this.window),
      u32(this.#root),
      u16(0, 0, 1, 1, 0, inputOnlyWindow),
      u32(0, eventMaskAttribute, propertyChangeMask),
    ]);
  }

  onEvent(listener: (event: Buffer) => void): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  // The first event that `pick` turns into something, or an error once the limit has passed.
  async nextEvent<T>(pick: (event: Buffer) => T | undefined, whatFor: string): Promise<T> {
    let stop = () => {};
    const picked = new Promise<T>((resolve) => {
      stop = this.onEvent((event) => {
        const found = pick(event);
        if (found !== undefined) resolve(found);
      });
    });
    try {
      return await settleWithin(picked, answerLimitMs, () => new Error(`no answer for ${whatFor}`));
    } finally {
      stop();
    }
  }

  async atom(name: string): Promise<number> {
    const known = this.#atoms.get(name);
    if (known !== undefined) return known;
    const bytes = Buffer.from(name, "utf8");
    const reply = await this.#ask(xOpcodes.internAtom, 0, [u16(bytes.length, 0), padded(bytes)]);
    const atom = reply.readUInt32LE(8);
    this.#atoms.set(name, atom);
    this.#atomNames.set(atom, name);
    return atom;
  }

  async atomName(atom: number): Promise<string> {
    const known = this.#atomNames.get(atom);
    if (known !== undefined) return known;
    const reply = await this.#ask(xOpcodes.getAtomName, 0, [u32(atom)]);
    const name = reply.toString("utf8", 32, 32 + reply.readUInt16LE(8));
    this.#atomNames.set(atom, name);
    return name;
  }

  async selectionOwner(selection: number): Promise<number> {
    return (await this.#ask(xOpcodes.getSelectionOwner, 0, [u32(selection)])).readUInt32LE(8);
  }

  setSelectionOwner(owner: number, selection: number, time: number): void {
    this.#request(xOpcodes.setSelectionOwner, 0, [u32(owner, selection, time)]);
  }

  convertSelection(selection: number, target: number, property: number, time: number): void {
    this.#request(xOpcodes.convertSelection, 0, [u32(this.window, selection, target, property, time)]);
  }

  changeProperty(window: number, property: number, { type, unitBits, bytes }: PropertyValue): void {
    this.#request(xOpcodes.changeProperty, 0, [
      u32(window, property, type),
      Buffer.from([unitBits, 0, 0, 0]),
      u32(bytes.length / (unitBits / 8)),
      padded(bytes),
    ]);
  }

  deleteProperty(window: number, property: number): void {
    this.#request(xOpcodes.deleteProperty, 0, [u32(window, property)]);
  }

  // Reads the whole property and removes it, which tells an owner that sends pieces to send the next.
  async takeProperty(property: number): Promise<PropertyValue> {
    const reply = await this.#ask(xOpcodes.getProperty, 1, [
      u32(this.window, property, anyPropertyType, 0, 0x1fffffff),
    ]);
    const unitBits = reply.readUInt8(1);
    const byteCount = reply.readUInt32LE(16) * (unitBits / 8);
    return { type: reply.readUInt32LE(8), unitBits, bytes: Buffer.from(reply.subarray(32, 32 + byteCount)) };
  }

  watchProperties(window: number): void {
    this.#request(xOpcodes.changeWindowAttributes, 0, [u32(window, eventMaskAttribute, propertyChangeMask)]);
  }

  sendEvent(window: number, event: Buffer): void {
    this.#request(xOpcodes.sendEvent, 0, [u32(window, 0), event]);
  }

  // The server's clock, which selections are stamped with: an empty change to a property reports it.
  async serverTime(): Promise<number> {
    const clock = await this.atom("PATCHROME_CLOCK");
    const stamped = this.nextEvent(
      (event) => (eventKind(event) === xEvents.propertyNotify && event.readUInt32LE(8) === clock ? event : undefined),
      "the server's clock",
    );
    this.changeProperty(this.window, clock, { type: clock, unitBits: 8, bytes: Buffer.alloc(0) });
    return (await stamped).readUInt32LE(12);
  }

  #request(opcode: number, detail: number, parts: Buffer[]): number {
    const body = Buffer.concat(parts);
    const head = Buffer.alloc(4);
    head.writeUInt8(opcode, 0);
    head.writeUInt8(detail, 1);
    head.writeUInt16LE((body.length + 4) / 4, 2);
    this.#socket.write(Buffer.concat([head, body]));
    this.#sequence = (this.#sequence + 1) & 0xffff;
    return this.#sequence;
  }

  #ask(opcode: number, detail: number, parts: Buffer[]): Promise<Buffer> {
    const sequence = this.#request(opcode, detail, parts);
    return new Promise((resolve, reject) => this.#replies.set(sequence, { resolve, reject }));
  }

  #readPackets(): void {
    for (;;) {
      if (!this.#hasSetUp) {
        if (this.#received.length < 8) return;
        const length = 8 + this.#received.readUInt16LE(6) * 4;
        if (this.#received.length < length) return;
        this.#readSetUp(this.#take(length));
        continue;
      }
      if (this.#received.length < 32) return;
      const kind = this.#received.readUInt8(0);
      const hasMore = kind === 1 || (kind & 0x7f) === 35;
      const length = 32 + (hasMore ? this.#received.readUInt32LE(4) * 4 : 0);
      if (this.#received.length < length) return;
      const packet = this.#take(length);
      if (kind > 1) {
        for (const listener of this.#eventListeners) listener(packet);
        continue;
      }
      const waiting = this.#replies.get(packet.readUInt16LE(2));
      this.#replies.delete(packet.readUInt16LE(2));
      // An error nobody waits for is about a reader's window that closed meanwhile.
      if (kind === 0) waiting?.reject(new Error(`X error ${packet.readUInt8(1)}`));
      else waiting?.resolve(packet);
    }
  }

  #take(length: number): Buffer {
    const taken = Buffer.from(this.#received.subarray(0, length));
    this.#received = this.#received.subarray(length);
    return taken;
  }

  #readSetUp(answer: Buffer): void {
    if (answer.readUInt8(0) !== 1) {
      const reason = answer.toString("latin1", 8, 8 + answer.readUInt8(1)).trim();
      return this.#setUp?.reject(new Error(`the X server refused the connection: ${reason}`));
    }
    const vendorBytes = answer.readUInt16LE(24);
    const formatCount = answer.readUInt8(29);
    this.window = answer.readUInt32LE(12) + 1;
    this.#root = answer.readUInt32LE(40 + Math.ceil(vendorBytes / 4) * 4 + formatCount * 8);
    this.#hasSetUp = true;
    this.#setUp?.resolve();
  }
}

// The clipboard as this process holds it: first what is pasted, then what the person had.
class HeldClipboard {
  readonly #x: XConnection;
  readonly #selection: number;
  readonly #targets: number;
  readonly #atomType: number;
  readonly #incr: number;
  #held: HeldFormat[] = [];
  #ownedSince = 0;
  onLost: () => void = () => {};

  static async on(x: XConnection): Promise<HeldClipboard> {
    return new HeldClipboard(x, {
      selection: await x.atom("CLIPBOARD"),
      targets: await x.atom("TARGETS"),
      atomType: await x.atom("ATOM"),
      incr: await x.atom("INCR"),
    });
  }

  constructor(x: XConnection, atoms: { selection: number; targets: number; atomType: number; incr: number }) {
    this.#x = x;
    this.#selection = atoms.selection;
    this.#targets = atoms.targets;
    this.#atomType = atoms.atomType;
    this.#incr = atoms.incr;
    x.onEvent((event) => {
      const kind = eventKind(event);
      if (kind === xEvents.selectionRequest) void this.#answer(event).catch(() => undefined);
      if (kind === xEvents.selectionClear && event.readUInt32LE(12) === this.#selection) this.onLost();
    });
  }

  owner(): Promise<number> {
    return this.#x.selectionOwner(this.#selection);
  }

  // `since` is from before the last look at the clipboard. The X server then refuses this when the person copied
  // after that look, so their copy is never replaced.
  async hold(formats: HeldFormat[], since: number): Promise<void> {
    this.#ownedSince = since;
    this.#held = formats;
    // Taken again even by the same owner: that tells every program that the clipboard changed.
    this.#x.setSelectionOwner(this.#x.window, this.#selection, this.#ownedSince);
    if ((await this.owner()) !== this.#x.window)
      throw new Error("something was copied at this very moment: run it again");
  }

  async empty(since: number): Promise<void> {
    this.#x.setSelectionOwner(noWindow, this.#selection, since);
    await this.owner();
  }

  // Every format of the present copy. Throws with the format's name when one cannot be kept.
  async readOwner(time: number): Promise<HeldFormat[]> {
    const owner = await this.owner();
    if (owner === noWindow) return [];
    const offered = await this.#read(this.#targets, time);
    if (offered === undefined) throw new UnsavedFormat("its list of formats");
    const saved: HeldFormat[] = [];
    let byteCount = 0;
    for (const target of new Set(atomsIn(offered.bytes))) {
      const name = await this.#x.atomName(target);
      if (questionTargets.has(name)) continue;
      const value = borrowedTargets.has(name)
        ? undefined
        : await this.#read(target, time).catch((err: unknown) => {
            throw new UnsavedFormat(name, err instanceof Error ? err.message : String(err));
          });
      if (value === undefined) throw new UnsavedFormat(name);
      if (name === secretMark && value.bytes.toString("latin1").startsWith("secret")) throw new SecretCopy();
      byteCount += value.bytes.length;
      if (byteCount > largestClipboardBytes)
        throw new UnsavedFormat(name, `the clipboard holds over ${largestClipboardBytes / 1024 / 1024} MB`);
      saved.push({ target, ...value });
    }
    return saved;
  }

  // Undefined when the owner does not hand the format over.
  async #read(target: number, time: number): Promise<PropertyValue | undefined> {
    const property = await this.#x.atom("PATCHROME_READ");
    const handed = this.#x.nextEvent(
      (event) =>
        eventKind(event) === xEvents.selectionNotify && event.readUInt32LE(16) === target ? event : undefined,
      "a format of the clipboard",
    );
    this.#x.convertSelection(this.#selection, target, property, time);
    if ((await handed).readUInt32LE(20) === noProperty) return undefined;
    let isPieceReady = false;
    let pieceArrived = () => {};
    const stop = this.#x.onEvent((event) => {
      if (eventKind(event) !== xEvents.propertyNotify || event.readUInt32LE(4) !== this.#x.window) return;
      if (event.readUInt32LE(8) !== property || event.readUInt8(16) !== propertyIsNew) return;
      isPieceReady = true;
      pieceArrived();
    });
    try {
      const whole = await this.#x.takeProperty(property);
      if (whole.type !== this.#incr) return whole;
      const pieces: PropertyValue[] = [];
      let byteCount = 0;
      for (;;) {
        if (!isPieceReady)
          await settleWithin(
            new Promise<void>((resolve) => {
              pieceArrived = resolve;
            }),
            answerLimitMs,
            () => new Error("its owner stopped half way"),
          );
        isPieceReady = false;
        const piece = await this.#x.takeProperty(property);
        if (piece.bytes.length === 0) break;
        pieces.push(piece);
        byteCount += piece.bytes.length;
        if (byteCount > largestClipboardBytes) throw new Error("it is too large");
      }
      return {
        type: pieces[0]?.type ?? target,
        unitBits: pieces[0]?.unitBits ?? 8,
        bytes: Buffer.concat(pieces.map((piece) => piece.bytes)),
      };
    } finally {
      stop();
    }
  }

  async #answer(request: Buffer): Promise<void> {
    const requestor = request.readUInt32LE(12);
    const selection = request.readUInt32LE(16);
    const target = request.readUInt32LE(20);
    // An old client names no property and means the target's own name.
    const property = request.readUInt32LE(24) || target;
    const timestamp = await this.#x.atom("TIMESTAMP");
    const value = ((): PropertyValue | undefined => {
      if (target === this.#targets)
        return {
          type: this.#atomType,
          unitBits: 32,
          bytes: u32(this.#targets, timestamp, ...this.#held.map((format) => format.target)),
        };
      if (target === timestamp) return { type: integerAtom, unitBits: 32, bytes: u32(this.#ownedSince) };
      return this.#held.find((format) => format.target === target);
    })();
    const notice = Buffer.alloc(32);
    notice.writeUInt8(xEvents.selectionNotify, 0);
    request.copy(notice, 4, 4, 8);
    notice.writeUInt32LE(requestor, 8);
    notice.writeUInt32LE(selection, 12);
    notice.writeUInt32LE(target, 16);
    notice.writeUInt32LE(value === undefined ? noProperty : property, 20);
    if (value === undefined) return this.#x.sendEvent(requestor, notice);
    if (value.bytes.length <= pieceBytes) {
      this.#x.changeProperty(requestor, property, value);
      return this.#x.sendEvent(requestor, notice);
    }
    await this.#sendInPieces(requestor, property, value, notice);
  }

  async #sendInPieces(requestor: number, property: number, value: PropertyValue, notice: Buffer): Promise<void> {
    this.#x.watchProperties(requestor);
    const pieceTaken = () =>
      this.#x.nextEvent(
        (event) =>
          eventKind(event) === xEvents.propertyNotify &&
          event.readUInt32LE(4) === requestor &&
          event.readUInt32LE(8) === property &&
          event.readUInt8(16) === propertyIsDeleted
            ? true
            : undefined,
        "a reader that takes the clipboard in pieces",
      );
    let taken = pieceTaken();
    this.#x.changeProperty(requestor, property, {
      type: this.#incr,
      unitBits: 32,
      bytes: u32(value.bytes.length),
    });
    this.#x.sendEvent(requestor, notice);
    // One empty piece ends it.
    for (let sentBytes = 0; ; sentBytes += pieceBytes) {
      await taken;
      const bytes = value.bytes.subarray(sentBytes, sentBytes + pieceBytes);
      taken = pieceTaken();
      this.#x.changeProperty(requestor, property, { ...value, bytes });
      if (bytes.length === 0) {
        await taken;
        return;
      }
    }
  }
}

class SecretCopy extends Error {}

class UnsavedFormat extends Error {
  constructor(format: string, detail?: string) {
    super(`${format}${detail === undefined ? "" : ` (${detail})`}`);
  }
}

const integerAtom = 19;

function eventKind(event: Buffer): number {
  // The top bit marks an event that another program sent.
  return event.readUInt8(0) & 0x7f;
}

function u32(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 4);
  values.forEach((value, index) => bytes.writeUInt32LE(value >>> 0, index * 4));
  return bytes;
}

function u16(...values: number[]): Buffer {
  const bytes = Buffer.alloc(values.length * 2);
  values.forEach((value, index) => bytes.writeUInt16LE(value, index * 2));
  return bytes;
}

function padded(bytes: Buffer): Buffer {
  return Buffer.concat([bytes, Buffer.alloc((4 - (bytes.length % 4)) % 4)]);
}

function atomsIn(bytes: Buffer): number[] {
  return Array.from({ length: bytes.length / 4 }, (_, index) => bytes.readUInt32LE(index * 4));
}

async function connectToDisplay(display: string, onClosed: () => void): Promise<XConnection> {
  const match = /^(?:unix)?(.*):(\d+)(?:\.\d+)?$/.exec(display);
  if (match === null) throw new Error(`DISPLAY ${display} names no X server`);
  const host = match[1] ?? "";
  const number = match[2] ?? "0";
  const socket = host === "" ? connect(`/tmp/.X11-unix/X${number}`) : connect(6000 + Number(number), host);
  const x = new XConnection(socket, onClosed);
  await settleWithin(
    x.open(cookieFor(host, number)),
    answerLimitMs,
    () => new Error(`the X server on ${display} did not answer`),
  );
  return x;
}

// The secret that lets this user's programs reach the X server, from the file every X program reads.
function cookieFor(host: string, displayNumber: string): Buffer | undefined {
  let file: Buffer;
  try {
    file = readFileSync(process.env.XAUTHORITY ?? join(homedir(), ".Xauthority"));
  } catch {
    return undefined;
  }
  const localFamily = 256;
  const anyFamily = 65535;
  const cookies: Array<{ family: number; address: string; data: Buffer }> = [];
  let at = 0;
  const nextField = () => {
    const length = file.readUInt16BE(at);
    at += 2 + length;
    return file.subarray(at - length, at);
  };
  while (at + 2 <= file.length) {
    const family = file.readUInt16BE(at);
    at += 2;
    const address = nextField().toString("latin1");
    const number = nextField().toString("latin1");
    const name = nextField().toString("latin1");
    const data = nextField();
    if (name === "MIT-MAGIC-COOKIE-1" && (number === "" || number === displayNumber))
      cookies.push({ family, address, data });
  }
  const isOwn = ({ family, address }: { family: number; address: string }) =>
    family === anyFamily || (family === localFamily && (host !== "" || address === hostname()));
  return (cookies.find(isOwn) ?? cookies[0])?.data;
}

async function formatsOf(x: XConnection, { html, text }: LentContent): Promise<HeldFormat[]> {
  const utf8 = await x.atom("UTF8_STRING");
  const format = async (name: string, value: string, type?: number): Promise<HeldFormat> => {
    const target = await x.atom(name);
    return { target, type: type ?? target, unitBits: 8, bytes: Buffer.from(value, "utf8") };
  };
  return [
    ...(html === undefined ? [] : [await format("text/html", html)]),
    ...(text === ""
      ? []
      : [
          await format("UTF8_STRING", text),
          await format("text/plain;charset=utf-8", text, utf8),
          await format("text/plain", text),
        ]),
    // Clipboard managers that know this mark keep what carries it out of their history.
    await format(secretMark, "secret"),
  ];
}

async function lend(): Promise<void> {
  const say = (line: string) => new Promise<void>((resolve) => process.stdout.write(`${line}\n`, () => resolve()));
  // The daemon stops listening once the clipboard is back; this process may stay on as its owner.
  process.stdout.on("error", () => undefined);
  const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
  const nextLine = async () => {
    const { value, done } = await lines.next();
    return done === true ? "" : value;
  };
  const content = contentFrom(await nextLine(), await nextLine());
  let isLent = false;
  // With the X server gone there is no clipboard left to hold.
  const x = await connectToDisplay(process.env.DISPLAY ?? "", () => isLent && process.exit(0));
  const clipboard = await HeldClipboard.on(x);
  let saved: HeldFormat[];
  const readAt = await x.serverTime();
  try {
    saved = await clipboard.readOwner(readAt);
  } catch (err) {
    if (!(err instanceof UnsavedFormat || err instanceof SecretCopy)) throw err;
    await say(err instanceof SecretCopy ? "secret_copy" : `unsaved ${err.message}`);
    process.exit(0);
  }
  await clipboard.hold(await formatsOf(x, content), readAt);
  isLent = true;
  await say("lent");
  // A line asks for the clipboard back. So does the end of input, when the daemon died.
  await nextLine();
  const askedBackAt = await x.serverTime();
  if ((await clipboard.owner()) !== x.window) {
    await say("newer_copy_kept");
    process.exit(0);
  }
  if (saved.length === 0) {
    await clipboard.empty(askedBackAt);
    await say("restored");
    process.exit(0);
  }
  clipboard.onLost = () => process.exit(0);
  try {
    await clipboard.hold(saved, askedBackAt);
  } catch {
    // Copied between those two steps.
    await say("newer_copy_kept");
    process.exit(0);
  }
  await say("restored");
}

if (import.meta.main)
  await lend().catch((err: unknown) => {
    process.stdout.write(`failed ${err instanceof Error ? err.message : String(err)}\n`, () => process.exit(1));
  });
