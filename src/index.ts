import type { z } from "zod";
import {
  parseReply,
  parseRows,
  replySchemas,
  type AnyRowSchema,
  type DownloadedFile,
  type ExtractedValue,
  type PageSnapshot,
  type PastedContent,
  type RowSchema,
  type SavedScreenshot,
  type SelectedOptions,
  type SessionTab,
  type TabState,
  type UploadedFiles,
  type WaitedTabState,
} from "./library-replies.ts";
import { conditionFlags, elementFlags, type PageElement, type WaitCondition } from "./page-element.ts";
import type { HeldKey, MouseButton, ScrollDirection } from "./pointer.ts";
import { CommandError, errorCodes, type ErrorCode } from "./protocol.ts";
import { CommandRunner } from "./runner.ts";
import { lookupProcess, resolveSessionName } from "./session-name.ts";
import type { LoadState } from "./wait.ts";

export { CommandError, errorCodes, type ErrorCode };
export type { AriaRole } from "./targets.ts";
export type {
  ElementByLocator,
  LabelElement,
  PageElement,
  RoleElement,
  SelectorElement,
  TextElement,
  WaitCondition,
} from "./page-element.ts";
export type {
  DownloadedFile,
  ExtractedValue,
  OpenedTab,
  PageSnapshot,
  PastedContent,
  RowSchema,
  SavedScreenshot,
  SelectedOptions,
  SessionTab,
  TabState,
  UploadedFiles,
  WaitedTabState,
} from "./library-replies.ts";
export type { HeldKey, LoadState, MouseButton, ScrollDirection };

export interface ConnectOptions {
  // Defaults as on the command line: $PATCHROME_SESSION, the agent's session, the terminal, the parent process.
  session?: string;
  // Defaults to $PATCHROME_PROFILE, then stealth.
  profile?: string;
  // Applies to every command that does not pass --timeout-ms itself.
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type CommandFields = Record<string, unknown>;

export interface CommandOptions {
  timeoutMs?: number;
}

export interface NavigationOptions extends CommandOptions {
  wait?: LoadState;
}

// A label beside the pointer that tells the person watching what the action is for, 60 characters at most.
export interface NoteOptions {
  note?: string;
}

export interface GestureOptions extends CommandOptions, NoteOptions {
  button?: MouseButton;
  hold?: HeldKey[];
}

// The whole page, what the viewport shows, or one element and what is in it.
export type SnapshotOptions = CommandOptions &
  ({ viewport?: false; element?: PageElement } | { viewport: true; element?: never });

export type ScreenshotOptions = CommandOptions & { out?: string } & (
    | { full?: false; element?: PageElement }
    | { full: true; element?: never }
  );

// The patchrome CLI as a Node library. The methods carry the CLI's command names, send the same words and share the
// session's one current tab. A failed command throws a CommandError with its code.
//
//   const browser = connect({ session: "prices" });
//   await browser.open("https://shop.example");
//   const rows = await browser.extract<{ name: string | null }>({ rows: "li", fields: { name: "h2" } });
//
// `run` takes the words you would type after `patchrome`, for every command and flag without a method.
export class Patchrome {
  readonly #runner: CommandRunner;
  readonly #timeoutMs: number | undefined;

  constructor(options: ConnectOptions = {}) {
    const env = {
      ...(options.env ?? process.env),
      ...(options.profile === undefined ? {} : { PATCHROME_PROFILE: options.profile }),
    };
    let session = options.session;
    this.#runner = new CommandRunner(env, () => {
      session ??= resolveSessionName(env, process.ppid, lookupProcess);
      return session;
    });
    this.#timeoutMs = options.timeoutMs;
  }

  async run(...words: string[]): Promise<CommandFields> {
    return this.stream(words, () => {});
  }

  // For `watch` and `console --follow`: onEvent gets each event's fields, and the promise resolves when the
  // stream stops.
  async stream(words: string[], onEvent: (fields: CommandFields) => void): Promise<CommandFields> {
    const argv =
      this.#timeoutMs === undefined || words.includes("--timeout-ms")
        ? words
        : ["--timeout-ms", String(this.#timeoutMs), ...words];
    const result = await this.#runner.run(argv, { onStream: (stream) => onEvent(stream.fields) });
    if (!result.ok) throw new CommandError(result.error.code, result.error.message, result.error.hint);
    return result.data;
  }

  // Opens a background tab and makes it the current one.
  async open(url?: string, options: NavigationOptions & { isolated?: boolean } = {}): Promise<TabState> {
    return this.#ask(
      replySchemas.tabState,
      "open",
      [...flag("wait", options.wait), ...(options.isolated === true ? ["--isolated"] : [])],
      url === undefined ? [] : [url],
      options,
    );
  }

  async goto(url: string, options: NavigationOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "goto", flag("wait", options.wait), [url], options);
  }

  async reload(options: NavigationOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "reload", flag("wait", options.wait), [], options);
  }

  async snapshot(options: SnapshotOptions = {}): Promise<PageSnapshot> {
    const part = options.viewport === true ? ["--viewport"] : [];
    return this.#ask(
      replySchemas.snapshot,
      "snapshot",
      [...part, ...optionalElement(options.element), "--inline"],
      [],
      options,
    );
  }

  async click(element: PageElement, options: GestureOptions & { double?: boolean } = {}): Promise<TabState> {
    const double = options.double === true ? ["--double"] : [];
    return this.#ask(
      replySchemas.tabState,
      "click",
      [...elementFlags(element), ...gestureFlags(options), ...double],
      [],
      options,
    );
  }

  async hover(element: PageElement, options: CommandOptions & NoteOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "hover", [...elementFlags(element), ...gestureFlags(options)], [], options);
  }

  // Ends at another ref, or at a point in viewport CSS pixels.
  async drag(
    element: PageElement,
    to: string | { x: number; y: number },
    options: GestureOptions = {},
  ): Promise<TabState> {
    const destination = typeof to === "string" ? to : `${to.x},${to.y}`;
    return this.#ask(
      replySchemas.tabState,
      "drag",
      [...elementFlags(element), ...flag("to", destination), ...gestureFlags(options)],
      [],
      options,
    );
  }

  // Turns the wheel over the element, or where the pointer is.
  async scroll(
    direction: ScrollDirection,
    options: CommandOptions & NoteOptions & { distancePx?: number; element?: PageElement; hold?: HeldKey[] } = {},
  ): Promise<TabState> {
    return this.#ask(
      replySchemas.tabState,
      "scroll",
      [...optionalElement(options.element), ...gestureFlags(options)],
      [direction, ...(options.distancePx === undefined ? [] : [String(options.distancePx)])],
      options,
    );
  }

  async fill(element: PageElement, text: string, options: CommandOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "fill", elementFlags(element), [text], options);
  }

  // An option is its label or its value.
  async select(
    element: PageElement,
    option: string | string[],
    options: CommandOptions = {},
  ): Promise<SelectedOptions> {
    return this.#ask(replySchemas.selected, "select", elementFlags(element), [option].flat(), options);
  }

  // Waits for a person to approve files outside the working folder.
  async upload(element: PageElement, file: string | string[], options: CommandOptions = {}): Promise<UploadedFiles> {
    return this.#ask(replySchemas.uploaded, "upload", elementFlags(element), [file].flat(), options);
  }

  // Clicks the element and saves the file: to `out`, or to the session's folder under the name the site gives it.
  async download(element: PageElement, options: CommandOptions & { out?: string } = {}): Promise<DownloadedFile> {
    return this.#ask(
      replySchemas.downloaded,
      "download",
      [...elementFlags(element), ...flag("out", options.out)],
      [],
      options,
    );
  }

  async press(key: string, options: CommandOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "press", [], [key], options);
  }

  // Types into whatever has the focus.
  async type(text: string, options: CommandOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "type", [], [text], options);
  }

  // Pastes into whatever has the focus and puts the clipboard back. HTML fills cells and keeps its formatting; `text`
  // beside it is the plain form, made from the HTML unless given.
  async paste(content: string | { html: string; text?: string }, options: CommandOptions = {}): Promise<PastedContent> {
    if (typeof content === "string") return this.#ask(replySchemas.pasted, "paste", [], [content], options);
    // The command line tells HTML from a file name by its first character. Chrome puts this tag before its own copies.
    const html = content.html.trimStart().startsWith("<") ? content.html : `<meta charset="utf-8">${content.html}`;
    const values = content.text === undefined ? [] : [content.text];
    return this.#ask(replySchemas.pasted, "paste", flag("html", html), values, options);
  }

  // The visible text of the element, or of the page. In a tab that shows a PDF, the text of its pages, each after a
  // line such as `--- page 3 ---`; `pages` picks some of them, as in "1,5-6".
  async text(element?: PageElement, options: CommandOptions & { pages?: string } = {}): Promise<string> {
    const flags = [...optionalElement(element), ...flag("pages", options.pages), "--inline"];
    return (await this.#ask(replySchemas.text, "text", flags, [], options)).text;
  }

  // The expression's value as JSON carries it. Runs apart from the page's own scripts unless mainWorld is set.
  async eval(js: string, options: CommandOptions & { mainWorld?: boolean } = {}): Promise<unknown> {
    const flags = [...(options.mainWorld === true ? ["--main-world"] : []), "--inline"];
    return (await this.#ask(replySchemas.evaluated, "eval", flags, [js], options)).value;
  }

  // Name the row type when a field is a list: extract<{ title: string | null; tags: string[] }>(...).
  extract<Name extends string>(
    schema: RowSchema<Record<Name, string | null>>,
    options?: CommandOptions & { element?: PageElement },
  ): Promise<Array<Record<Name, string | null>>>;
  extract<Row extends { [Name in keyof Row]: ExtractedValue }>(
    schema: RowSchema<Row>,
    options?: CommandOptions & { element?: PageElement },
  ): Promise<Row[]>;
  async extract(
    schema: AnyRowSchema,
    options: CommandOptions & { element?: PageElement } = {},
  ): Promise<Array<Record<string, ExtractedValue>>> {
    const flags = [...optionalElement(options.element), "--inline"];
    return parseRows(schema, await this.#words("extract", flags, [JSON.stringify(schema)], options));
  }

  // Until the element shows, the URL glob or the title matches, or the page has loaded; `gone` waits for the
  // opposite. A number pauses that many milliseconds.
  wait(pauseMs: number, options?: CommandOptions): Promise<{ waitedMs: number }>;
  wait(condition: WaitCondition, options?: CommandOptions & { gone?: boolean }): Promise<WaitedTabState>;
  async wait(
    condition: WaitCondition | number,
    options: CommandOptions & { gone?: boolean } = {},
  ): Promise<WaitedTabState | { waitedMs: number }> {
    if (typeof condition === "number") return this.#ask(replySchemas.paused, "wait", [], [String(condition)], options);
    const gone = options.gone === true ? ["--gone"] : [];
    return this.#ask(replySchemas.waited, "wait", [...conditionFlags(condition), ...gone], [], options);
  }

  async screenshot(options: ScreenshotOptions = {}): Promise<SavedScreenshot> {
    const full = options.full === true ? ["--full"] : [];
    return this.#ask(
      replySchemas.screenshot,
      "screenshot",
      [...full, ...optionalElement(options.element), ...flag("out", options.out)],
      [],
      options,
    );
  }

  // This session's tabs, or with `all` every session's.
  async tabs(options: CommandOptions & { all?: boolean } = {}): Promise<SessionTab[]> {
    return (await this.#ask(replySchemas.tabs, "tabs", options.all === true ? ["--all"] : [], [], options)).tabs;
  }

  // Makes a tab of this session the current one.
  async switch(tab: string, options: CommandOptions = {}): Promise<TabState> {
    return this.#ask(replySchemas.tabState, "switch", [], [tab], options);
  }

  // Asks a person to do one step in the current tab and waits, 10 minutes unless a timeout is set. Declined or
  // closed: the error code is handoff_declined.
  async handoff(reason: string, options: CommandOptions = {}): Promise<WaitedTabState> {
    return this.#ask(replySchemas.waited, "handoff", [], [reason], options);
  }

  // With a tab id, closes that tab. Without one, drops the connection to the daemon and leaves the tabs open; idle
  // connections never keep the process alive, so that is only needed to drop them early.
  close(): void;
  close(tab: string, options?: CommandOptions): Promise<{ tab: string }>;
  close(tab?: string, options: CommandOptions = {}): void | Promise<{ tab: string }> {
    if (tab !== undefined) return this.#ask(replySchemas.closedTab, "close", [], [tab], options);
    this.#runner.close();
  }

  async #ask<T extends z.ZodType>(
    schema: T,
    command: string,
    flags: string[],
    values: string[],
    options: CommandOptions,
  ): Promise<z.infer<T>> {
    return parseReply(schema, await this.#words(command, flags, values, options), command);
  }

  // A value that starts with a dash goes after `--`, or it would be read as a flag.
  #words(command: string, flags: string[], values: string[], options: CommandOptions): Promise<CommandFields> {
    const timeout = options.timeoutMs === undefined ? [] : ["--timeout-ms", String(options.timeoutMs)];
    return this.run(
      command,
      ...timeout,
      ...flags,
      ...(values.some((value) => value.startsWith("-")) ? ["--"] : []),
      ...values,
    );
  }
}

function flag(name: string, value: string | undefined): string[] {
  return value === undefined ? [] : [`--${name}=${value}`];
}

function gestureFlags({ button, hold, note }: Pick<GestureOptions, "button" | "hold" | "note">): string[] {
  return [...flag("button", button), ...flag("hold", hold?.join(",")), ...flag("note", note)];
}

function optionalElement(element: PageElement | undefined): string[] {
  return element === undefined ? [] : elementFlags(element);
}

export function connect(options: ConnectOptions = {}): Patchrome {
  return new Patchrome(options);
}
