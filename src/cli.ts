import {
  bridgeFailure,
  installExtension,
  openChromeExtensionsPage,
  readExtensionStatus,
  updateExtension,
} from "./extension-setup.ts";
import { defaultProfileFrom, saveDefaultProfile, userConfigPathFrom } from "./user-config.ts";
import { isDaemonOnWindowsFrom, runWindowsCli } from "./wsl-windows-daemon.ts";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cliOptions } from "./cli-options.ts";
import { pointerLookFrom, pointerLooks } from "./pointer-mark.ts";
import { currentBuildId } from "./build-id.ts";
import { DaemonConnection, noDaemonRunningPrefix } from "./client.ts";
import { zshCompletionScript } from "./completions.ts";
import { auditLine, readAuditLog } from "./copy-guard.ts";
import { auditLogPathFrom, cacheRoot, isValidName, profilePaths, sessionFolderName } from "./paths.ts";
import { fixProfileMode, isProfileMode, profileModes, readProfileMode } from "./profile-mode.ts";
import {
  CommandError,
  exitCodeFor,
  type CommandArgs,
  type CommandData,
  type CommandName,
  type DaemonResponse,
} from "./protocol.ts";
import { lookupProcess, resolveSessionName } from "./session-name.ts";
import {
  clearHistory,
  formatHistory,
  historyFileName,
  historyFormats,
  isHistoryFormat,
  readHistory,
  type HistoryFormat,
} from "./history.ts";
import { withPasteHtml } from "./paste-source.ts";
import { runPipe } from "./pipe.ts";
import { CommandRunner, toCommandError } from "./runner.ts";

const usage = `usage: patchrome [--profile <name>] [--session <name>] [--json] [--timeout-ms <n>] <command>

an element is a ref from the latest snapshot (@e12), or a locator that works on every run:
  --role <role> [--name <name>] [--exact] | --text <text> [--exact] | --label <text> [--exact] | --selector <css>
  with [--nth <n>] to pick a match other than the first, and [--frame <iframe-css>]
values print inline up to 2 KB and go to a file past that; --inline or --out <file> fixes the shape

tabs and navigation
  open [url] [--wait load|domcontentloaded|networkidle] [--isolated]
  tabs [--all]
  tabs --open | --shared                         personal profile: your own Chrome's tabs, by Chrome tab id
  adopt <chrome-tab-id>                           personal profile: take one of your own tabs into this session
  release [tab]                                   hand an adopted tab back; it stays open
  switch <tab>
  close [tab]
  goto <url> [--wait ...]
  reload [--wait ...]

reading
  snapshot [--viewport | --ref <ref> | <element>] [--inline | --out <file>]
        the whole page, what the viewport shows, or one element and what is in it
  screenshot [--full] [<element>] [--out <file> | <file>]
  text [<element>] [--inline | --out <file>]
  text [--pages 3 | 3-4 | 1,5-6] [--inline | --out <file>]                         a tab that shows a PDF
  eval <js> | --file <script.js> | - [--main-world] [--inline | --out <file>]      - reads the script from stdin
  extract <schema.json|inline-json> [<element>] [--inline | --out <file>]

waiting and watching
  wait <element> | --url <glob> | --title <text> [--gone]
  wait --load load|domcontentloaded|networkidle
  wait <ms>
  watch [--events navigation,load,response,console,error] [--url <glob>] [--count <n>]

acting
  click <ref> | <element> | --at <x>,<y>          gives up after 10 s unless --timeout-ms says otherwise
        [--button left|right|middle] [--double] [--hold shift,control,alt,meta,primary]
  hover <ref> | <element> | --at <x>,<y>          moves the tab's own pointer there; your cursor stays put
  drag <ref> | <element> | --at <x>,<y>  --to <x>,<y>|<ref>  [--button ...] [--hold ...]
  scroll up|down|left|right [<px>] [--ref <ref> | <element> | --at <x>,<y>] [--hold ...]
        wheel under the pointer, 400 px unless given; $PATCHROME_POINTER=rich|plain|hidden draws the pointer
        click, hover, drag and scroll take --note <text>: a label beside the pointer for the person watching
  fill <ref> <text> | fill <element> <text>
  select <ref> <option>... | select <element> <option>...
        an option is its label or its value; several go to a multiple select
  upload <ref> <file>... | upload <element> <file>...
        a file outside the working folder waits for the person to approve it
  download <ref> | <element> [--out <file>]       clicks it and saves the file; raise --timeout-ms for a big one
  type <text>
  paste <text> | paste --html <file> | -          into what has the focus: a table fills cells, bold stays bold
        [<text>] beside --html is its plain text form; the clipboard goes back to what it held
  press <key>
  dialog accept [<prompt-text>] | dialog dismiss  answers the alert, confirm or prompt a command reported
  challenge [--handoff]
  handoff <reason>                                a window asks the person to act in the tab; waits up to 10 min

network
  network list [--url <glob>] [--type xhr,fetch] [--status 4xx] [--inline | --out <file>]
  network get <id> | --url <glob> [--body] [--inline | --out <file>]
  network har start|stop [--out <file>]
  route block <glob>
  route mock <glob> <file>
  route list|clear

state
  login <url> [--until <url-glob>]
  cookies [--domain <domain>] [--inline | --out <file>]
  state save <file>
  state load <file>
  state import <site> [--from <chrome-profile>]
  state export <site> <file>

proxies (every session in the profile shares them)
  proxy add <name> <http(s)://host:port> [--username <user> --password-stdin | --password-env <VAR>]
  proxy remove <name>
  proxy list
  proxy rule add <host|*.domain|*> <proxy|direct|block>
  proxy rule remove <pattern>
  proxy rule list
  proxy test <url>
  proxy clear

scripting
  run <file.ts|file.js> | - [-- <argument>...]     a script with \`browser\` connected; - reads it from stdin
  pipe [--bail]                          JSON requests on stdin, one JSON response per line on stdout
  session history [--format sh|jsonl] [--out <file>]
  session history clear

debug profile only
  console [--level debug|info|warning|error] [--follow]
  errors
  trace start|stop [--out <file>]
  cdp <Domain.method> [params-json]
  cdp help [Domain|Domain.method]
  devtools-url

lifecycle
  profile create <name> --mode stealth|debug|personal
  profile list
  extension install        set up the extension that lets --profile personal drive your own Chrome
  extension update         copy this patchrome's extension and reload it in Chrome
  extension status
  config set default-profile <name> | config unset default-profile
  session
  session label <text>
  session close [session|pattern]
  sessions [pattern]
  daemon status|stop|logs
  audit [--count <n>]                             recent login copies, uploads from outside, proxy changes
  completions zsh
  help [command]
  version`;

// The lines of the usage text that describe one command, with the element legend when they mention one.
export function usageFor(verb: string | undefined): string {
  if (verb === undefined) return usage;
  const lines = usage.split("\n").filter((line) => line.startsWith(`  ${verb} `) || line === `  ${verb}`);
  if (lines.length === 0) return usage;
  const legend = lines.some((line) => line.includes("<element>") || line.includes("<ref>"))
    ? usage.split("\n").slice(2, 5)
    : [];
  return [
    `usage: patchrome [--profile <name>] [--session <name>] [--json] [--timeout-ms <n>]`,
    ...lines,
    ...legend,
  ].join("\n");
}

interface ParsedCli {
  profile: string;
  session: string;
  isJson: boolean;
  timeoutMs: number;
  command: CommandName;
  args: CommandArgs;
  shouldStartDaemon: boolean;
}

export type LocalAction =
  | { kind: "logs"; profile: string; isJson: boolean }
  | { kind: "audit"; count: number; isJson: boolean }
  | { kind: "create-profile"; profile: string; mode: string; isJson: boolean }
  | { kind: "list-profiles"; isJson: boolean }
  | { kind: "install-extension"; isJson: boolean }
  // Undefined puts the default back to stealth.
  | { kind: "save-default-profile"; profile: string | undefined; isJson: boolean }
  | { kind: "extension-status"; isJson: boolean }
  | { kind: "update-extension"; isJson: boolean }
  | { kind: "pause"; pauseMs: number; isJson: boolean }
  | { kind: "completions"; shell: "zsh" }
  | {
      kind: "history";
      profile: string;
      session: string;
      format: HistoryFormat;
      out: string | undefined;
      isClear: boolean;
      isJson: boolean;
    }
  | {
      kind: "run-script";
      profile: string;
      session: string;
      // Undefined reads the script from stdin.
      file: string | undefined;
      scriptArgs: string[];
      timeoutMs: number | undefined;
      isJson: boolean;
    }
  | { kind: "pipe"; profile: string; session: string; isBail: boolean };

export function parseCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  sessionFallback: () => string,
): ParsedCli | LocalAction {
  const { values, positionals, tokens } = parseArgs({
    args: argv,
    tokens: true,
    allowPositionals: true,
    strict: true,
    options: cliOptions,
  });

  const profile = values.profile ?? env.PATCHROME_PROFILE ?? defaultProfileFrom(env) ?? "stealth";
  // The daemon takes this from the environment of the command that starts it, so a bad value is refused here.
  if (pointerLookFrom(env) === undefined)
    throw new CommandError(
      "bad_args",
      `PATCHROME_POINTER must be one of ${pointerLooks.join(", ")}, got ${env.PATCHROME_POINTER}`,
      "it takes effect when the daemon starts: set it, then run `patchrome daemon stop`",
    );
  if (!isValidName(profile))
    throw new CommandError("bad_args", `invalid profile name ${profile}`, "use letters, digits, dot, dash, underscore");
  const [verb, ...rest] = positionals;
  // A person signs in by hand, which takes minutes, not the 30 s an agent command gets.
  // An import starts a second Chrome and copies every IndexedDB record of the site. Imports, loads and exports
  // also wait up to a minute for the person to approve the copy.
  const defaultTimeoutMs =
    verb === "login" ||
    verb === "handoff" ||
    verb === "watch" ||
    (verb === "challenge" && values.handoff) ||
    (verb === "console" && values.follow)
      ? 600_000
      : verb === "state" && (positionals[1] === "import" || positionals[1] === "load" || positionals[1] === "export")
        ? 120_000
        : // An element that is not there after 10 s does not turn up at 30 s; the agent learns of a wrong
          // target three times sooner.
          verb === "click" ||
            verb === "fill" ||
            verb === "select" ||
            verb === "upload" ||
            verb === "hover" ||
            verb === "drag" ||
            verb === "scroll"
          ? 10_000
          : 30_000;
  const timeoutMs = values["timeout-ms"] === undefined ? defaultTimeoutMs : Number(values["timeout-ms"]);
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0)
    throw new CommandError("bad_args", `--timeout-ms must be a positive integer, got ${values["timeout-ms"]}`);

  const need = (index: number, name: string): string => {
    const value = rest[index];
    if (value === undefined)
      throw new CommandError(
        "bad_args",
        `${verb} needs <${name}>`,
        usage.split("\n").find((line) => line.trim().startsWith(`${verb} `)),
      );
    return value;
  };
  const out = values.out === undefined ? undefined : resolve(values.out);
  if (out !== undefined && values.inline)
    throw new CommandError("bad_args", "--out and --inline pick opposite outputs; give one");
  // One element on the page, for commands that act on or read one.
  const element = {
    ref: values.ref,
    selector: values.selector,
    role: values.role,
    name: values.name,
    exact: values.exact,
    nth: values.nth,
    label: values.label,
    text: values.text,
    frame: values.frame,
  };
  const hasLocator = [values.selector, values.role, values.label, values.text].some((value) => value !== undefined);
  // The pointer flags mean something on some verbs only; elsewhere one would be dropped without a word.
  const pointerFlags = {
    button: values.button,
    hold: values.hold,
    to: values.to,
    double: values.double || undefined,
    note: values.note,
  };
  const refuseUnusedPointerFlags = (...used: (keyof typeof pointerFlags)[]) => {
    const stray = (Object.keys(pointerFlags) as (keyof typeof pointerFlags)[]).find(
      (name) => pointerFlags[name] !== undefined && !used.includes(name),
    );
    if (stray !== undefined) throw new CommandError("bad_args", `${verb} takes no --${stray}`);
  };
  // `select` and `upload` take an element and then a list. With the element in a flag, every positional is in the list.
  const elementThenList = (wordName: string) => {
    const isElementInFlag = hasLocator || values.ref !== undefined || values.at !== undefined;
    const ref = isElementInFlag ? values.ref : need(0, "ref");
    const listed = isElementInFlag ? rest : rest.slice(1);
    if (listed.length === 0) need(rest.length, wordName);
    return { target: { ...element, ref, at: values.at }, listed };
  };
  const refuseExtra = (allowed: number) => {
    if (rest.length > allowed)
      throw new CommandError("bad_args", `${verb} takes at most ${allowed} arguments, got ${rest.length}`);
  };

  let command: CommandName;
  let args: CommandArgs = {};
  let shouldStartDaemon = true;
  switch (verb) {
    case "open":
      refuseExtra(1);
      command = "open";
      args = { url: rest[0], wait: values.wait, isolated: values.isolated };
      break;
    case "tabs":
      refuseExtra(0);
      command = "tabs";
      if (values.open && values.shared) throw new CommandError("bad_args", "tabs takes --open or --shared, not both");
      args = { all: values.all, open: values.open, shared: values.shared };
      break;
    case "adopt":
      refuseExtra(1);
      command = "adopt";
      args = { tab: need(0, "chrome-tab-id") };
      break;
    case "release":
      refuseExtra(1);
      command = "release";
      args = { tab: rest[0] };
      break;
    case "switch":
      refuseExtra(1);
      command = "switch";
      args = { tab: need(0, "tab") };
      break;
    case "close":
      refuseExtra(1);
      command = "close";
      args = { tab: rest[0] };
      break;
    case "goto":
      refuseExtra(1);
      command = "goto";
      args = { url: need(0, "url"), wait: values.wait };
      break;
    case "reload":
      refuseExtra(0);
      command = "reload";
      args = { wait: values.wait };
      break;
    case "snapshot":
      refuseExtra(0);
      command = "snapshot";
      args = { ...element, at: values.at, viewport: values.viewport, inline: values.inline, out };
      break;
    case "screenshot": {
      refuseExtra(1);
      // Agents write `screenshot shot.png` as often as `screenshot --out shot.png`.
      const [positional] = rest;
      const isRef = positional?.startsWith("@") === true;
      if (positional !== undefined && !isRef && out !== undefined)
        throw new CommandError("bad_args", `screenshot got two files, ${positional} and --out ${values.out}`);
      command = "screenshot";
      args = {
        full: values.full,
        ...element,
        ref: isRef ? positional : element.ref,
        out: positional === undefined || isRef ? out : resolve(positional),
      };
      break;
    }
    case "text":
      refuseExtra(0);
      command = "text";
      args = { ...element, pages: values.pages, inline: values.inline, out };
      break;
    case "eval": {
      refuseExtra(1);
      command = "eval";
      // A script in a file or on stdin skips shell quoting, which breaks on quotes inside the JavaScript.
      if (values.file !== undefined && rest[0] !== undefined)
        throw new CommandError("bad_args", "eval takes <js> or --file, not both");
      const js = values.file === undefined && rest[0] !== "-" ? need(0, "js") : undefined;
      args = {
        js,
        jsFile: values.file === undefined ? undefined : resolve(values.file),
        jsFromStdin: rest[0] === "-",
        mainWorld: values["main-world"],
        inline: values.inline,
        out,
      };
      break;
    }
    case "click":
      refuseExtra(1);
      refuseUnusedPointerFlags("button", "hold", "double", "note");
      command = "click";
      if (rest[0] === undefined && values.ref === undefined && !hasLocator && values.at === undefined) need(0, "ref");
      args = {
        ...element,
        ref: rest[0] ?? values.ref,
        at: values.at,
        button: values.button,
        double: values.double,
        hold: values.hold,
        note: values.note,
      };
      break;
    case "hover":
      refuseExtra(1);
      refuseUnusedPointerFlags("note");
      command = "hover";
      if (rest[0] === undefined && values.ref === undefined && !hasLocator && values.at === undefined) need(0, "ref");
      args = { ...element, ref: rest[0] ?? values.ref, at: values.at, note: values.note };
      break;
    case "drag":
      refuseExtra(1);
      refuseUnusedPointerFlags("button", "hold", "to", "note");
      command = "drag";
      if (rest[0] === undefined && values.ref === undefined && !hasLocator && values.at === undefined) need(0, "ref");
      if (values.to === undefined)
        throw new CommandError("bad_args", "drag needs --to <x>,<y> or --to <ref>", "for example --to 480,300");
      args = {
        ...element,
        ref: rest[0] ?? values.ref,
        at: values.at,
        to: values.to,
        button: values.button,
        hold: values.hold,
        note: values.note,
      };
      break;
    case "scroll":
      // The ref goes in --ref: the positionals are the direction and the distance.
      refuseExtra(2);
      refuseUnusedPointerFlags("hold", "note");
      command = "scroll";
      args = {
        ...element,
        at: values.at,
        direction: need(0, "up|down|left|right"),
        distancePx: rest[1],
        hold: values.hold,
        note: values.note,
      };
      break;
    case "fill":
      // With the element in a flag the only positional is the text.
      refuseUnusedPointerFlags();
      command = "fill";
      if (hasLocator || values.ref !== undefined) {
        refuseExtra(1);
        args = { ...element, fillText: need(0, "text") };
      } else {
        refuseExtra(2);
        args = { ...element, ref: need(0, "ref"), fillText: need(1, "text") };
      }
      break;
    case "select": {
      refuseUnusedPointerFlags();
      const { target, listed } = elementThenList("option");
      command = "select";
      args = { ...target, options: listed };
      break;
    }
    case "upload": {
      refuseUnusedPointerFlags();
      const { target, listed } = elementThenList("file");
      command = "upload";
      args = { ...target, files: listed.map((file) => resolve(file)), workingDir: process.cwd() };
      break;
    }
    case "download":
      refuseExtra(1);
      refuseUnusedPointerFlags();
      command = "download";
      if (rest[0] === undefined && values.ref === undefined && !hasLocator && values.at === undefined) need(0, "ref");
      args = { ...element, ref: rest[0] ?? values.ref, at: values.at, out };
      break;
    case "type":
      refuseExtra(1);
      command = "type";
      args = { text: need(0, "text") };
      break;
    case "paste": {
      refuseExtra(1);
      command = "paste";
      if (values.html === undefined) need(0, "text");
      const isInline = values.html?.trimStart().startsWith("<") === true;
      args = {
        text: rest[0],
        html: isInline ? values.html : undefined,
        htmlFile: values.html === undefined || values.html === "-" || isInline ? undefined : resolve(values.html),
        htmlFromStdin: values.html === "-",
      };
      break;
    }
    case "dialog":
      refuseExtra(2);
      command = "dialog";
      args = { answer: need(0, "accept|dismiss"), promptText: rest[1] };
      break;
    case "challenge":
      refuseExtra(0);
      command = "challenge";
      args = { handoff: values.handoff };
      break;
    case "handoff":
      refuseExtra(1);
      command = "handoff";
      args = { reason: need(0, "reason") };
      break;
    case "press":
      refuseExtra(1);
      command = "press";
      args = { key: need(0, "key") };
      break;
    case "extract":
      refuseExtra(1);
      command = "extract";
      args = { schema: schemaArg(need(0, "schema")), ...element, inline: values.inline, out };
      break;
    case "wait":
      if (rest[0] !== undefined && /^\d+$/.test(rest[0])) {
        refuseExtra(1);
        const pauseMs = Number(rest[0]);
        if (pauseMs > timeoutMs)
          throw new CommandError("bad_args", `wait ${pauseMs} is longer than the ${timeoutMs} ms timeout`);
        return { kind: "pause", pauseMs, isJson: values.json };
      }
      refuseExtra(0);
      command = "wait";
      if (values.ref !== undefined)
        throw new CommandError(
          "bad_args",
          "wait does not take a ref",
          "wait for a locator, a URL or a title; refs go stale when the page changes",
        );
      args = { ...element, url: values.url, title: values.title, load: values.load, gone: values.gone };
      break;
    case "watch":
      refuseExtra(0);
      command = "watch";
      args = {
        events: values.events,
        url: values.url,
        count: values.count === undefined ? undefined : Number(values.count),
      };
      if (args.count !== undefined && (!Number.isInteger(args.count) || Number(args.count) <= 0))
        throw new CommandError("bad_args", `--count must be a positive integer, got ${values.count}`);
      break;
    case "completions": {
      refuseExtra(1);
      const shell = need(0, "shell");
      if (shell !== "zsh")
        throw new CommandError("bad_args", `completions for ${shell} are not available`, "completions zsh");
      return { kind: "completions", shell };
    }
    case "network": {
      const action = need(0, "list|get|har");
      if (action === "list") {
        refuseExtra(1);
        command = "network-list";
        args = { url: values.url, type: values.type, status: values.status, inline: values.inline, out };
      } else if (action === "get") {
        refuseExtra(2);
        command = "network-get";
        if (rest[1] === undefined && values.url === undefined) need(1, "id");
        args = { id: rest[1], url: values.url, body: values.body, inline: values.inline, out };
      } else if (action === "har") {
        refuseExtra(2);
        const harAction = need(1, "start|stop");
        if (harAction !== "start" && harAction !== "stop")
          throw new CommandError("bad_args", `network har ${harAction} is not a command`, "network har start|stop");
        command = harAction === "start" ? "network-har-start" : "network-har-stop";
        args = { out };
      } else {
        throw new CommandError("bad_args", `network ${action} is not a command`, "network list|get|har");
      }
      break;
    }
    case "route": {
      const action = need(0, "block|mock|list|clear");
      if (action === "block") {
        refuseExtra(2);
        command = "route-block";
        args = { glob: need(1, "glob") };
      } else if (action === "mock") {
        refuseExtra(3);
        command = "route-mock";
        args = { glob: need(1, "glob"), file: resolve(need(2, "file")) };
      } else if (action === "list" || action === "clear") {
        refuseExtra(1);
        command = action === "list" ? "route-list" : "route-clear";
      } else {
        throw new CommandError("bad_args", `route ${action} is not a command`, "route block|mock|list|clear");
      }
      break;
    }
    case "proxy": {
      const action = need(0, "add|remove|list|rule|test|clear");
      switch (action) {
        case "add": {
          refuseExtra(3);
          if (values["password-stdin"] && values["password-env"] !== undefined)
            throw new CommandError("bad_args", "--password-stdin and --password-env are two sources; give one");
          let password: string | undefined;
          if (values["password-env"] !== undefined) {
            password = env[values["password-env"]];
            if (password === undefined || password === "")
              throw new CommandError(
                "bad_args",
                `--password-env names ${values["password-env"]}, which is unset or empty`,
              );
          }
          command = "proxy-add";
          args = {
            name: need(1, "name"),
            server: need(2, "https://host:port or http://host:port"),
            username: values.username,
            password,
            passwordFromStdin: values["password-stdin"],
          };
          break;
        }
        case "remove":
          refuseExtra(2);
          command = "proxy-remove";
          args = { name: need(1, "name") };
          break;
        case "list":
          refuseExtra(1);
          command = "proxy-list";
          break;
        case "rule": {
          const ruleAction = need(1, "add|remove|list");
          if (ruleAction === "add") {
            refuseExtra(4);
            command = "proxy-rule-add";
            args = { pattern: need(2, "pattern"), via: need(3, "proxy|direct|block") };
          } else if (ruleAction === "remove") {
            refuseExtra(3);
            command = "proxy-rule-remove";
            args = { pattern: need(2, "pattern") };
          } else if (ruleAction === "list") {
            refuseExtra(2);
            command = "proxy-rule-list";
          } else {
            throw new CommandError(
              "bad_args",
              `proxy rule ${ruleAction} is not a command`,
              "proxy rule add|remove|list",
            );
          }
          break;
        }
        case "test":
          refuseExtra(2);
          command = "proxy-test";
          // The CLI's environment picks the echo service, not the long-running daemon's.
          args = { url: need(1, "url"), ipEchoUrl: env.PATCHROME_IP_ECHO_URL };
          break;
        case "clear":
          refuseExtra(1);
          command = "proxy-clear";
          break;
        default:
          throw new CommandError(
            "bad_args",
            `proxy ${action} is not a command`,
            "proxy add|remove|list|rule|test|clear",
          );
      }
      break;
    }
    case "login":
      refuseExtra(1);
      command = "login";
      args = { url: need(0, "url"), until: values.until };
      break;
    case "cookies":
      refuseExtra(0);
      command = "cookies";
      args = { domain: values.domain, inline: values.inline, out };
      break;
    case "state": {
      const action = need(0, "save|load|import|export");
      refuseExtra(action === "export" ? 3 : 2);
      if (action === "export") {
        command = "state-export";
        args = { site: need(1, "site"), file: resolve(need(2, "file")) };
        break;
      }
      if (action === "import") {
        command = "state-import";
        // The CLI's environment names the Chrome to read, not the long-running daemon's. Without one, the
        // daemon reads the everyday Chrome of the platform its Chrome runs on.
        args = { site: need(1, "site"), from: values.from, chromeUserDataDir: env.PATCHROME_CHROME_USER_DATA_DIR };
        break;
      }
      if (action !== "save" && action !== "load")
        throw new CommandError(
          "bad_args",
          `state ${action} is not a command`,
          "state save|load <file>, state import <site> [--from <chrome-profile>], state export <site> <file>",
        );
      command = action === "save" ? "state-save" : "state-load";
      args = { file: resolve(need(1, "file")) };
      break;
    }
    case "console":
      refuseExtra(0);
      command = "console";
      args = { level: values.level, follow: values.follow, inline: values.inline, out };
      break;
    case "errors":
      refuseExtra(0);
      command = "errors";
      args = { inline: values.inline, out };
      break;
    case "trace": {
      refuseExtra(1);
      const action = need(0, "start|stop");
      if (action !== "start" && action !== "stop")
        throw new CommandError("bad_args", `trace ${action} is not a command`, "trace start|stop");
      command = action === "start" ? "trace-start" : "trace-stop";
      args = { out };
      break;
    }
    case "cdp":
      refuseExtra(2);
      if (rest[0] === "help") {
        command = "cdp-help";
        args = { topic: rest[1], inline: values.inline, out };
        break;
      }
      command = "cdp";
      args = { method: need(0, "Domain.method"), params: rest[1], inline: values.inline, out };
      break;
    case "devtools-url":
      refuseExtra(0);
      command = "devtools-url";
      break;
    case "config": {
      refuseExtra(3);
      const action = need(0, "set|unset");
      const configUsage = "config set default-profile <name>, config unset default-profile";
      if ((action !== "set" && action !== "unset") || need(1, "default-profile") !== "default-profile")
        throw new CommandError("bad_args", `config ${rest.join(" ")} is not a command`, configUsage);
      if (action === "unset") {
        refuseExtra(2);
        return { kind: "save-default-profile", profile: undefined, isJson: values.json };
      }
      const name = need(2, "name");
      if (!isValidName(name))
        throw new CommandError(
          "bad_args",
          `invalid profile name ${name}`,
          "use letters, digits, dot, dash, underscore",
        );
      return { kind: "save-default-profile", profile: name, isJson: values.json };
    }
    case "extension": {
      refuseExtra(1);
      const action = need(0, "install|update|status");
      if (action === "install") return { kind: "install-extension", isJson: values.json };
      if (action === "update") return { kind: "update-extension", isJson: values.json };
      if (action === "status") return { kind: "extension-status", isJson: values.json };
      throw new CommandError(
        "bad_args",
        `extension ${action} is not a command`,
        "extension install, extension update, extension status",
      );
    }
    case "profile": {
      refuseExtra(2);
      const action = need(0, "create|list");
      if (action === "list") {
        refuseExtra(1);
        return { kind: "list-profiles", isJson: values.json };
      }
      if (action !== "create")
        throw new CommandError(
          "bad_args",
          `profile ${action} is not a command`,
          `profile create <name> --mode ${profileModes.join("|")}, profile list`,
        );
      const name = need(1, "name");
      if (!isValidName(name))
        throw new CommandError(
          "bad_args",
          `invalid profile name ${name}`,
          "use letters, digits, dot, dash, underscore",
        );
      if (values.mode === undefined || !isProfileMode(values.mode))
        throw new CommandError("bad_args", `profile create needs --mode ${profileModes.join("|")}`);
      return { kind: "create-profile", profile: name, mode: values.mode, isJson: values.json };
    }
    case "session":
      if (rest[0] === "history") {
        refuseExtra(2);
        if (rest[1] !== undefined && rest[1] !== "clear")
          throw new CommandError(
            "bad_args",
            `session history ${rest[1]} is not a command`,
            "session history [--format sh|jsonl] [--out <file>], session history clear",
          );
        const format = values.format ?? "sh";
        if (!isHistoryFormat(format))
          throw new CommandError("bad_args", `--format must be one of ${historyFormats.join(", ")}, got ${format}`);
        return {
          kind: "history",
          profile,
          session: values.session ?? sessionFallback(),
          format,
          out,
          isClear: rest[1] === "clear",
          isJson: values.json,
        };
      }
      if (rest[0] === "close") {
        refuseExtra(2);
        command = "session-close";
        args = { pattern: rest[1] };
        shouldStartDaemon = false;
      } else if (rest[0] === "label") {
        refuseExtra(2);
        command = "session-label";
        args = { label: need(1, "text") };
      } else {
        refuseExtra(0);
        command = "session";
      }
      break;
    case "sessions":
      refuseExtra(1);
      command = "sessions";
      args = { pattern: rest[0] };
      shouldStartDaemon = false;
      break;
    case "daemon": {
      refuseExtra(1);
      const action = need(0, "status|stop|logs");
      if (action === "logs") return { kind: "logs", profile, isJson: values.json };
      if (action !== "status" && action !== "stop")
        throw new CommandError("bad_args", `daemon ${action} is not a command`, "daemon status|stop|logs");
      command = action === "status" ? "daemon-status" : "daemon-stop";
      shouldStartDaemon = false;
      break;
    }
    case "run": {
      const terminatorIndex = tokens.find((token) => token.kind === "option-terminator")?.index ?? argv.length;
      const wordCount = tokens.filter((token) => token.kind === "positional" && token.index < terminatorIndex).length;
      if (wordCount > 2)
        throw new CommandError(
          "bad_args",
          `run takes one script, got ${wordCount - 1} words`,
          process.platform === "win32"
            ? "script arguments follow --, which PowerShell passes on only in quotes: patchrome run script.ts '--' first second"
            : "script arguments follow --: patchrome run script.ts -- first second",
        );
      const file = need(0, "file.ts|file.js|-");
      return {
        kind: "run-script",
        profile,
        session: values.session ?? sessionFallback(),
        file: file === "-" ? undefined : resolve(file),
        scriptArgs: rest.slice(1),
        timeoutMs: values["timeout-ms"] === undefined ? undefined : timeoutMs,
        isJson: values.json,
      };
    }
    case "pipe":
      refuseExtra(0);
      return { kind: "pipe", profile, session: values.session ?? sessionFallback(), isBail: values.bail };
    case "audit": {
      refuseExtra(0);
      const count = values.count === undefined ? 20 : Number(values.count);
      if (!Number.isInteger(count) || count <= 0)
        throw new CommandError("bad_args", `--count must be a positive integer, got ${values.count}`);
      return { kind: "audit", count, isJson: values.json };
    }
    case undefined:
      throw new CommandError("bad_args", "no command given", usage);
    default:
      throw new CommandError("bad_args", `unknown command ${verb}`, usage);
  }

  return {
    profile,
    session: values.session ?? sessionFallback(),
    isJson: values.json,
    timeoutMs,
    command,
    args,
    shouldStartDaemon,
  };
}

// The daemon runs in another directory, so file paths leave the CLI absolute. Inline JSON passes through.
function schemaArg(raw: string): string {
  return raw.trimStart().startsWith("{") ? raw : resolve(raw);
}

// These never touch the daemon: logs, audit and history read files, and a profile must exist before its
// daemon starts.
export async function localActionData(
  action: Exclude<LocalAction, { kind: "completions" | "pipe" | "run-script" }>,
): Promise<CommandData> {
  switch (action.kind) {
    case "logs": {
      const { logPath } = profilePaths(action.profile);
      const lines = (await readFile(logPath, "utf8").catch(() => ""))
        .split("\n")
        .filter((line) => line !== "")
        .slice(-50);
      return { lines, fields: { path: logPath, lines } };
    }
    case "audit": {
      const { entries, unreadableLines } = await readAuditLog(auditLogPathFrom());
      const shown = entries.slice(-action.count);
      const lines = [
        ...(entries.length === 0 ? ["no copies, uploads or proxy changes recorded"] : shown.map(auditLine)),
        ...(unreadableLines.length > 0
          ? [`unreadable lines in ${auditLogPathFrom()}: ${unreadableLines.join(" ")}`]
          : []),
      ];
      return { lines, fields: { path: auditLogPathFrom(), entries: shown, unreadableLines } };
    }
    case "list-profiles": {
      const names = (await readdir(cacheRoot(), { withFileTypes: true }).catch(() => []))
        .filter((entry) => entry.isDirectory() && isValidName(entry.name))
        .map((entry) => entry.name)
        .toSorted();
      const profiles: Array<{ profile: string; mode: string }> = [];
      for (const profile of names) {
        const mode = await readProfileMode(profilePaths(profile));
        if (mode !== undefined) profiles.push({ profile, mode });
      }
      return {
        lines: profiles.length === 0 ? ["no profiles yet"] : profiles.map(({ profile, mode }) => `${profile} ${mode}`),
        fields: { profiles },
      };
    }
    case "save-default-profile": {
      await saveDefaultProfile(action.profile);
      const line =
        action.profile === undefined
          ? "default profile is stealth again"
          : `default profile is ${action.profile}; --profile and $PATCHROME_PROFILE still override it`;
      return { lines: [line], fields: { defaultProfile: action.profile ?? "stealth", path: userConfigPathFrom() } };
    }
    case "install-extension": {
      const install = await installExtension();
      // A person at a terminal gets the page opened for them; a script or an agent only gets the steps.
      const { isPathCopied } = process.stdout.isTTY
        ? await openChromeExtensionsPage(install.extensionDir)
        : { isPathCopied: false };
      return {
        lines: [
          `extension ${install.extensionVersion} is in ${install.extensionDir}`,
          `bridge registered with Chrome in ${install.hostManifestPath}`,
          "in chrome://extensions: turn on Developer mode, click Load unpacked, pick that folder",
          ...(isPathCopied
            ? [
                process.platform === "win32"
                  ? "the folder path is on the clipboard: paste it into the file dialog's Folder box, Enter"
                  : "the folder path is on the clipboard: in the file dialog press Cmd+Shift+G, paste, Enter",
              ]
            : []),
          "then run `patchrome extension status`; after a patchrome upgrade run `patchrome extension update`",
        ],
        fields: { ...install, isPathCopied },
      };
    }
    case "update-extension": {
      const update = await updateExtension();
      const lines = update.isReloaded
        ? [
            `extension ${update.extensionVersion} is running`,
            "the reload closed patchrome's tabs and handed yours back; the next command starts the daemon again",
          ]
        : update.runningVersion === undefined
          ? [
              `extension ${update.extensionVersion} is in ${update.extensionDir}`,
              "Chrome did not acknowledge the reload. Check the patchrome card in chrome://extensions.",
              "never loaded it? run `patchrome extension install`",
            ]
          : [
              `extension ${update.extensionVersion} is in ${update.extensionDir}, but Chrome still runs ${update.runningVersion}`,
              `click Reload on the patchrome card in chrome://extensions; if the card points at another folder, remove it and load ${update.extensionDir}`,
            ];
      return { lines, fields: { ...update } };
    }
    case "extension-status": {
      const status = await readExtensionStatus();
      const failure = bridgeFailure(status);
      const lines = !status.isInstalled
        ? ["not installed: run `patchrome extension install`"]
        : [
            status.runningVersion === undefined
              ? `not connected: ${failure.message}. ${failure.hint}`
              : `connected: Chrome runs extension ${status.runningVersion}`,
            `installed: extension ${status.installedVersion ?? "unknown"} in ${status.extensionDir}`,
            ...(status.isBridgeCurrent &&
            status.installedVersion === status.packagedVersion &&
            (status.runningVersion === undefined || status.runningVersion === status.installedVersion)
              ? []
              : [
                  `this patchrome ships extension ${status.packagedVersion}${status.isBridgeCurrent ? "" : " with a different bridge"}: run \`patchrome extension update\``,
                ]),
          ];
      return { lines, fields: { ...status } };
    }
    case "pause":
      await sleep(action.pauseMs);
      return { lines: [`waited ${action.pauseMs} ms`], fields: { waitedMs: action.pauseMs } };
    case "create-profile": {
      if (!isProfileMode(action.mode))
        throw new CommandError("bad_args", `mode must be one of ${profileModes.join(", ")}`);
      const { mode, isNew } = await fixProfileMode(profilePaths(action.profile), action.profile, action.mode);
      const line = `${isNew ? "created" : "exists"} ${mode} profile ${action.profile}`;
      return { lines: [line], fields: { profile: action.profile, mode, isNew } };
    }
    case "history": {
      const path = join(profilePaths(action.profile).sessionsDir, sessionFolderName(action.session), historyFileName);
      const steps = await readHistory(path);
      if (action.isClear) {
        await clearHistory(path);
        return {
          lines: [`cleared ${steps.length} steps from session ${action.session}`],
          fields: { session: action.session, clearedSteps: steps.length },
        };
      }
      const script = formatHistory(steps, action.format, { session: action.session, profile: action.profile });
      if (action.out === undefined)
        return { lines: [script], fields: { session: action.session, format: action.format, steps, script } };
      await writeFile(action.out, `${script}\n`, { mode: action.format === "sh" ? 0o755 : 0o644 });
      return {
        lines: [`history: ${action.out}`, `steps: ${steps.length}`],
        fields: { session: action.session, format: action.format, steps, path: action.out },
      };
    }
  }
}

// The password never appears in argv, where `ps` and shell history would keep it. One trailing newline, as
// `echo` and a here-string add, is not part of it.
async function passwordFromStdin(): Promise<string> {
  if (process.stdin.isTTY)
    throw new CommandError(
      "bad_args",
      "--password-stdin reads a pipe",
      'printf %s "$PASSWORD" | patchrome proxy add ...',
    );
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  const password = Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
  if (password === "") throw new CommandError("bad_args", "--password-stdin read an empty password");
  return password;
}

function print(response: DaemonResponse, isJson: boolean): number {
  if (response.ok) {
    process.stdout.write(
      isJson ? `${JSON.stringify({ ok: true, data: response.data.fields })}\n` : `${response.data.lines.join("\n")}\n`,
    );
    const { notices = [] } = response.data;
    if (!isJson && notices.length > 0) process.stderr.write(`${notices.join("\n")}\n`);
    return 0;
  }
  const { error } = response;
  if (isJson) {
    process.stdout.write(`${JSON.stringify({ ok: false, error })}\n`);
  } else {
    process.stderr.write(`error ${error.code}: ${error.message}\n${error.hint ? `hint: ${error.hint}\n` : ""}`);
  }
  return exitCodeFor(error.code);
}

// The daemon takes the script text; where the CLI read it from stays on this side.
export async function withEvalScript(args: CommandArgs): Promise<CommandArgs> {
  const { jsFile, jsFromStdin: _jsFromStdin, ...evalArgs } = args;
  if (typeof jsFile !== "string") return evalArgs;
  try {
    return { ...evalArgs, js: await readFile(jsFile, "utf8") };
  } catch {
    throw new CommandError("bad_args", `cannot read the script ${jsFile}`);
  }
}

export async function textFromStdin(flag: string, example: string): Promise<string> {
  if (process.stdin.isTTY) throw new CommandError("bad_args", `${flag} reads a pipe`, example);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function nothingRunningAnswer(parsed: ParsedCli, err: unknown): CommandData | undefined {
  const error = toCommandError(err);
  if (error.code !== "daemon_unreachable" || !error.message.startsWith(noDaemonRunningPrefix)) return undefined;
  const fields = { isRunning: false, profile: parsed.profile };
  switch (parsed.command) {
    case "daemon-status":
    case "daemon-stop":
      return { lines: [`no daemon is running for profile ${parsed.profile}; the next command starts one`], fields };
    case "sessions":
    case "session-close":
      return { lines: [`no sessions: no daemon is running for profile ${parsed.profile}`], fields };
    default:
      return undefined;
  }
}

function wordsBeforeTerminator(argv: string[]): string[] {
  const terminatorIndex = argv.indexOf("--");
  return terminatorIndex === -1 ? argv : argv.slice(0, terminatorIndex);
}

// `--help` and `--version` are answered before parsing, which would refuse them as unknown flags.
function helpOrVersion(argv: string[]): string | undefined {
  const words = wordsBeforeTerminator(argv);
  const [verb] = words.filter((word) => !word.startsWith("-"));
  if (verb === "version" || words.includes("--version") || words.includes("-V")) return currentBuildId();
  if (words.includes("--help") || words.includes("-h")) return usageFor(verb === "help" ? undefined : verb);
  if (verb === "help") return usageFor(words.filter((word) => !word.startsWith("-"))[1]);
  return undefined;
}

// The patchrome in WSL runs this on Windows to learn where the Windows daemon keeps its files, and with --start
// to have a daemon running there. A status request starts one and replaces one older than this build.
async function answerDaemonEndpoint(argv: string[]): Promise<number> {
  const profileFlagIndex = argv.indexOf("--profile");
  const profile = profileFlagIndex === -1 ? "stealth" : argv[profileFlagIndex + 1];
  try {
    if (profile === undefined || !isValidName(profile))
      throw new CommandError("bad_args", `__daemon-endpoint needs a valid --profile, got ${String(profile)}`);
    if (argv.includes("--start")) {
      const connection = new DaemonConnection(profile);
      try {
        const status = await connection.request({
          session: "daemon-endpoint",
          command: "daemon-status",
          args: {},
          timeoutMs: 10_000,
          argv: [],
          shouldStartDaemon: true,
        });
        if (!status.ok) throw new CommandError(status.error.code, status.error.message, status.error.hint);
      } finally {
        connection.close();
      }
    }
    process.stdout.write(`${JSON.stringify({ cacheRoot: cacheRoot() })}\n`);
    return 0;
  } catch (err) {
    const error = toCommandError(err);
    process.stderr.write(`${error.code}: ${error.message}${error.hint ? ` (${error.hint})` : ""}\n`);
    return 1;
  }
}

async function main(argv: string[]): Promise<number> {
  if (argv[0] === "__daemon") {
    const profileFlagIndex = argv.indexOf("--profile");
    const profile = profileFlagIndex === -1 ? "stealth" : argv[profileFlagIndex + 1];
    if (profile === undefined || !isValidName(profile))
      throw new Error(`__daemon needs a valid --profile, got ${String(profile)}`);
    // Loaded here only: Patchright takes most of a CLI call's startup time, and clients never need it.
    const { isClosedTargetRejection, runDaemon } = await import("./daemon.ts");
    process.on("unhandledRejection", (reason) => {
      if (!isClosedTargetRejection(reason)) throw reason;
      process.stdout.write(
        `${new Date().toISOString()} ignored a rejection from a closed target: ${String(reason).split("\n")[0]}\n`,
      );
    });
    await runDaemon(profile);
    return new Promise(() => {});
  }
  if (argv[0] === "__daemon-endpoint") return answerDaemonEndpoint(argv);
  if (argv[0] === "__remote") {
    const { serveRemote } = await import("./remote-serve.ts");
    await serveRemote(process.stdin, process.stdout, process.env);
    return 0;
  }

  const answer = helpOrVersion(argv);
  if (answer !== undefined) {
    process.stdout.write(`${answer}\n`);
    return 0;
  }
  const isJson = wordsBeforeTerminator(argv).includes("--json");
  const sessionFallback = () => resolveSessionName(process.env, process.ppid, lookupProcess);
  try {
    const parsed = parseCli(argv, process.env, sessionFallback);
    if ("kind" in parsed) {
      switch (parsed.kind) {
        case "completions":
          process.stdout.write(zshCompletionScript);
          return 0;
        case "run-script": {
          const { runScript } = await import("./script.ts");
          return await runScript(parsed, (error) => print({ id: 0, ok: false, error: error.toBody() }, parsed.isJson));
        }
        case "pipe":
          return await runPipe({
            input: process.stdin,
            output: process.stdout,
            runner: new CommandRunner(process.env, () => parsed.session),
            isBail: parsed.isBail,
          });
        // The extension lives in the Windows Chrome, so on WSL with the daemon on Windows these three belong
        // to the Windows patchrome: its files, its registry key and its bridge pipe.
        case "install-extension":
        case "update-extension":
        case "extension-status":
          if (isDaemonOnWindowsFrom(process.env)) return await runWindowsCli(argv, process.env);
          return print({ id: 0, ok: true, data: await localActionData(parsed) }, parsed.isJson);
        case "logs":
        case "audit":
        case "create-profile":
        case "list-profiles":
        case "save-default-profile":
        case "pause":
        case "history":
          return print({ id: 0, ok: true, data: await localActionData(parsed) }, parsed.isJson);
      }
    }
    if (parsed.args.passwordFromStdin === true)
      parsed.args = { ...parsed.args, passwordFromStdin: undefined, password: await passwordFromStdin() };
    if (parsed.command === "eval") {
      const js =
        parsed.args.jsFromStdin === true
          ? await textFromStdin("eval -", "patchrome eval - < script.js")
          : parsed.args.js;
      parsed.args = await withEvalScript({ ...parsed.args, js });
    }
    if (parsed.command === "paste") {
      const html =
        parsed.args.htmlFromStdin === true
          ? await textFromStdin("paste --html -", "patchrome paste --html - < table.html")
          : parsed.args.html;
      parsed.args = await withPasteHtml({ ...parsed.args, html });
    }
    const connection = new DaemonConnection(parsed.profile);
    try {
      const response = await connection.request({
        ...parsed,
        argv,
        onStream: (stream) => process.stdout.write(`${parsed.isJson ? JSON.stringify(stream.fields) : stream.line}\n`),
      });
      return print(response, parsed.isJson);
    } catch (err) {
      // Asking about a daemon that is not running is a question with an answer, not a failure.
      const nothingRunning = parsed.shouldStartDaemon ? undefined : nothingRunningAnswer(parsed, err);
      if (nothingRunning === undefined) throw err;
      return print({ id: 0, ok: true, data: nothingRunning }, parsed.isJson);
    } finally {
      connection.close();
    }
  } catch (err) {
    return print({ id: 0, ok: false, error: toCommandError(err).toBody() }, isJson);
  }
}

// bin/patchrome.js calls runCli; the daemon is spawned with this file as the entry script.
export const runCli = main;

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
