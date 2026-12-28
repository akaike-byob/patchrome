# patchrome

[![npm](https://img.shields.io/npm/v/patchrome)](https://www.npmjs.com/package/patchrome)
[![CI](https://github.com/kujjwal02/patchrome/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/kujjwal02/patchrome/actions/workflows/ci.yml)
[![license](https://img.shields.io/npm/l/patchrome)](LICENSE)

One stealth Chrome, shared by all your coding agents. Each agent session gets its own tabs.

patchrome is a command-line browser for Claude Code, Codex, pi and humans in a terminal. A small
daemon keeps one headed Google Chrome running through [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright-nodejs),
the undetected fork of Playwright. Every `patchrome` call is a short-lived client, so five agents
can browse at once in the same logged-in profile without touching each other's tabs.

```bash
patchrome open https://news.ycombinator.com
patchrome snapshot            # accessibility tree with @refs, written to a file
patchrome click @f1e42
patchrome text
```

- **One browser, many sessions.** Chrome's profile lock allows one automation client per profile.
  patchrome puts a daemon in front of it, and every session owns only the tabs it opened.
- **Stealth by default.** Real Google Chrome, headed, with Patchright's patches: no `Runtime.enable`,
  no `navigator.webdriver`, no open debugging port.
- **Small context.** A CLI plus a 6 KB `SKILL.md`, loaded only in sessions that browse, with details
  in reference files the agent reads when a task needs them. Snapshots go to files, and stdout carries
  the path.
- **Scriptable.** Explore a site with an agent, then `session history` exports what worked as a sh
  script with refs rewritten as role and name locators. `patchrome run` runs a TypeScript file with a typed
  `browser` and no install, and `patchrome pipe` takes JSON requests from any language.
- **Stays out of your way.** Tabs open in the background, and agents work in them while you use your desktop.
  On macOS, Chrome comes forward when it starts and when a page opens a tab or window or asks for focus.
  patchrome gives the front back to the app you were in within a fraction of a second. Chrome stays in front only
  for `login`, `handoff`, `challenge --handoff` and `adopt`, or when you switch to it yourself.
  Linux and Windows leave window activation to the desktop.

> [!NOTE]
> Early software. The core loop, network capture, scraping, the debug profile and scripting work
> (milestones M1 to M5 below). macOS, desktop Linux, Windows and WSL are supported.

## Why

Browser tools for agents usually get one of two things right:

- **The session model.** [agent-browser](https://github.com/vercel-labs/agent-browser) has tabs per
  session and a `tab_gone` error, but it drives stock Chrome over plain CDP. Bot walls notice that.
- **Stealth.** Patchright, CloakBrowser and Camoufox pass the detectors. But they are libraries: each
  script launches its own browser and locks its own profile.

With several agents in parallel, you end up logging in once per agent or taking turns. patchrome
takes agent-browser's session model and runs it on Patchright.

| | patchrome | agent-browser | playwright-cli | chrome-devtools-mcp | Patchright |
|---|---|---|---|---|---|
| Many agents in one browser, tabs owned per session | yes, always on | yes, with `--pin-tab` | separate browsers per session | shared, pass `pageId` | no, a library |
| Stealth against bot detection | Patchright on real Chrome | stock CDP | stock Playwright | stock CDP | yes |
| Snapshot with refs | yes | yes | yes | yes, uids | no |
| Network log, HAR, request mocking | yes, per session | yes | yes | log only | via API |
| Console, perf traces | debug profile only | yes | yes | yes, the best | console disabled |
| Interface | CLI + skill | CLI + skill | CLI + skill | MCP, CLI | Node/Python API |

patchrome is built for real sites: logged-in apps, scraping, pages behind Cloudflare or DataDome,
and several agents at once. For your own localhost app, a debug profile adds console capture, page
errors, traces and raw CDP, and it lets chrome-devtools-mcp attach for Lighthouse and performance work.

## Requirements

- macOS, desktop Linux, Windows 11, or WSL 2 on Windows 11.
- On WSL patchrome drives the Windows Chrome, not a Chrome inside WSL, through a daemon that runs on
  Windows. That needs Node.js 24.2 or newer on Windows too, and Windows programs on the WSL `PATH`
  (the WSL default). `PATCHROME_DAEMON_HOST=wsl` keeps the daemon inside WSL instead; that mode needs
  mirrored networking (`networkingMode=mirrored` in `.wslconfig`) and refuses NAT mode with
  `setup_required`.
- Node.js 24.2 or newer. A checkout runs the TypeScript sources through Node's type stripping. Node
  refuses to strip types under `node_modules`, so the package ships JavaScript compiled into `dist/`.
- Google Chrome installed in the usual place: on Windows, for WSL
- On Linux, a desktop session for the headed Chrome. A shell opened over SSH or from a tty has no
  `DISPLAY`: patchrome uses the machine's only X or Wayland display when there is one, and otherwise
  fails with `no_display` listing the displays it found, so you can run `DISPLAY=:20 patchrome session`

## Install

Nothing to install for agents: the skill runs every command as `npx -y patchrome@latest`, so each call
uses the newest release. Add the skill, as in [Give it to your agents](#give-it-to-your-agents), and you
are done. By hand:

```bash
npx -y patchrome@latest session   # starts the daemon and Chrome, prints your session name
npm i patchrome                   # in a Node project, for `import { connect } from "patchrome"`
```

`npx` checks the registry on each call, which cost 0.4 s per command on an M-series Mac. A global
`npm i -g patchrome` skips that, but you then update it yourself. The examples below write `patchrome`
for either.

Every install of the same version shares one daemon per profile, so `npx`, a global CLI and a project's
library can browse at once. A newer release replaces an older daemon: the first command from it stops
the old daemon, waits for its Chrome to close, and starts its own. Other sessions lose any command in
flight, and their tabs reopen on their next command. An older CLI gets `daemon_outdated` from a newer
daemon and never replaces it.

From a checkout:

```bash
cd patchrome
npm install
npm link                 # runs the TypeScript sources; edits take effect on the next daemon start
npm run build            # dist/, which `import "patchrome"` and the packed tarball use
```

A checkout's CLI runs `src/` and its library runs `dist/`, so they report different builds and cannot
share a daemon: stop one's daemon before using the other. A checkout CLI replaces a daemon started from
older sources of the same checkout, but never a released one, and a release never replaces a checkout's
daemon.

### Give it to your agents

The skill installs with the [`skills`](https://github.com/vercel-labs/skills) CLI, which supports
Claude Code, Codex, Cursor, Gemini CLI, OpenCode and dozens more:

```bash
npx skills@latest add kujjwal02/patchrome            # this project's agents
npx skills@latest add kujjwal02/patchrome -g         # every project, for your user
npx skills@latest add kujjwal02/patchrome -g -a claude-code -a codex
```

[`skills/patchrome/SKILL.md`](skills/patchrome/SKILL.md), 6 KB, teaches the snapshot, ref, act, wait
loop, locators, the error codes, and the rules: never touch another session's tabs, read big snapshots
from their files, and hand CAPTCHAs to a person. A table in it sends the agent to one file in
[`references/`](skills/patchrome/references) per kind of task: the full command list, scraping,
scripting, logins, iframes and CAPTCHAs, and debugging a local app. Those files cost nothing until
read. A unit test keeps SKILL.md under 6 KB, every reference linked from it and none linking onward. Its `allowed-tools` grants
`Bash(npx -y patchrome@latest:*)`, so agents that honour it run browser commands without a permission
prompt.

## How it works

```
claude session  --+
codex session   --+-- patchrome CLI -- unix socket -- daemon -- Patchright -- Chrome
you, a terminal --+   (one per command)   (JSON lines)   (one per profile)     (headed)
```

- **Daemon.** The first command starts the daemon. `mkdir` is atomic, so three agents starting at once
  still get one daemon. It exits after 30 minutes without requests, or when you close Chrome.
- **Socket.** A unix socket with mode `0600` under `~/.cache/patchrome/<profile>/`. No TCP port is
  opened: page scripts can probe localhost ports, and a debugging port would give them control of
  every logged-in account.
- **Sessions.** A session is a name, resolved in order: `--session`, `$PATCHROME_SESSION`,
  `$CLAUDE_CODE_SESSION_ID`, the terminal's tty, then the first non-shell parent process. Claude Code
  sessions need no setup.
- **Tab ownership.** Commands from one session run in order. Different sessions run in parallel.
  Popups join the session whose click opened them, and the session's next reply names them. If your current tab closes, the next command fails
  with `tab_gone` instead of acting on someone else's tab.
- **Shared profile.** Cookies and logins are shared: log in once, and every agent is logged in. A
  session started with `open --isolated` gets its own in-memory cookie jar instead, gone when the
  session closes or the daemon restarts.
- **Idle tabs.** A session with no command for 15 minutes is parked: the daemon closes its tabs and
  keeps their ids and URLs. The session's next command reopens them and prints a `note:` line. Set
  `PATCHROME_SESSION_IDLE_MS` to change the wait. A session started with `open --isolated` is never
  parked, since its logins live in memory. `open` prints a reminder once a session holds 6 tabs.
- **Tab groups.** Each session's tabs sit in one Chrome tab group. Chrome saves every group and keeps
  it in the bookmarks bar after its tabs close, so a tab leaves its group before it closes, and the
  daemon deletes Chrome's saved groups at each start.
- **Leftover Chrome.** A daemon that starts while a Chrome still holds the profile ends that Chrome
  first. Its own daemon is gone or is still closing it.
- **Restarts.** Chrome closes with the daemon. The daemon saves each session's tabs to
  `sessions.json`, and after a restart it reopens a session's tabs, same ids and URLs, on that
  session's next command. Form input, scroll position and snapshot refs do not survive. Session
  folders untouched for 7 days are deleted when the daemon starts.
- **Stuck commands.** A command still running 25 s past its `--timeout-ms` fails with `timeout`, and
  its session's next command runs. The daemon asks Chrome for its version every 30 s. After 3 checks
  in a row go unanswered, the daemon restarts. When a command gets no answer at all, the CLI sends
  the daemon a status request. If that also goes unanswered for 5 s, the CLI kills the daemon and its
  Chrome. The next command starts a new daemon. A CLI in WSL leaves a stuck daemon on Windows alone;
  a CLI on Windows ends it. With the daemon inside WSL, the Windows Chrome may outlive that kill.
- **Tab groups.** Each session's tabs sit in a Chrome tab group titled with the session name, so you
  can see which agent owns which tabs. `session label "checkout flow"` makes the title
  `agent-1: checkout flow`. The colour comes from the name. The daemon loads a small bundled extension
  over its launch pipe (`--enable-unsafe-extension-debugging`, no port) to do this; it injects nothing
  into pages and shows in `chrome://extensions`. Isolated sessions stay ungrouped, because Chrome keeps
  their browser context out of reach of extensions.
- **Windows.** The daemon listens on a named pipe, `\\.\pipe\patchrome-<hash>-daemon`, where the hash
  is of the profile folder. Windows lets other accounts read a pipe but not write to it, so only its
  owner can send a command.
- **WSL.** The daemon and Chrome both run on Windows, so agents in WSL and on Windows share one
  daemon, one Chrome and its logins. The CLI in WSL stays a Linux program. WSL interop passes only
  stdin, stdout and stderr to a Windows program, so the CLI starts `node.exe` with a short relay that
  joins the two to the daemon's pipe. No port opens. To start the daemon, the CLI runs the Windows
  patchrome of its own release through `npx`; `PATCHROME_WINDOWS_CLI` names a checkout's
  `bin\patchrome.js` instead. `PATCHROME_POINTER`, `PATCHROME_IDLE_MS` and `PATCHROME_SESSION_IDLE_MS`
  set in WSL go along to a daemon that the CLI starts. The daemon's files stay on the Windows disk, under
  `%USERPROFILE%\.cache\patchrome`, and the CLI reads them through `/mnt/c`. File arguments go to the
  daemon as Windows paths, and the paths it answers with come back as WSL paths. The files and working
  folder of an `upload` go as real paths, since Windows may not follow a symlink made in WSL.
- **WSL with the daemon inside WSL.** `PATCHROME_DAEMON_HOST=wsl` or a `PATCHROME_HOME` selects this.
  The daemon runs in WSL and Chrome runs on Windows, with logins of its own. Playwright talks to
  Chrome over two pipes on fds 3 and 4, which WSL interop does not pass. So Playwright launches a relay,
  which runs Windows PowerShell with fd 3 as stdin and fd 4 as stdout; PowerShell starts `chrome.exe` on anonymous pipes
  (`--remote-debugging-io-pipes`) and copies bytes both ways. No port opens. The relay rewrites the two
  requests that name files, the download folder and the files `upload` sets, from Linux
  paths to Windows ones. Each profile's Chrome
  files live on the Windows disk under `%LOCALAPPDATA%\patchrome\wsl\<profile>-<hash>`, next to a
  Linux profile folder that holds the socket and sessions.

## Tabs on other machines

The patchrome button opens tabs of patchrome on another machine, such as a server, in the Chrome you are in. It is in
patchrome's own Chrome, and in your everyday Chrome once the [personal profile](#personal-profile)'s extension is
installed there. Pin it from Chrome's puzzle-piece menu, then under **Other machines** add a machine by its ssh name,
such as `hub` or `me@host`. Click the machine to list its open tabs, then a tab to view it and work in it: mouse,
scrolling, keys, copy and paste of text, dropdowns, page dialogs, the address bar, and **Done** on an agent's `handoff`.
Tabs that wait for you come first. Both buttons show the same machines.

- Nothing connects until you add or click a machine. The ssh connection closes with the last tab of that machine
  here, at the latest a minute later.
- Both machines need this version of patchrome or a newer one, and `ssh NAME` must work without a password question.
  No port opens: everything goes through that ssh connection.
- You and the agent share the tab, so what you do shows up in the agent's next snapshot. Closing the tab here leaves the
  tab there open.
- While you view a tab, its page takes the size of your viewer. The agent gets the old size back when you close it. A bar
  under the toolbar moves while the page loads.
- A tab has one viewer at a time. The newest takes over, and **Reconnect** in the older one takes the tab back.
- A moving page arrives as video and a page at rest as one sharp picture. Tabs of a
  [personal profile](#personal-profile) arrive as pictures only, at a lower rate.
- When a site there asks for a passkey, the viewer asks you first. **Use passkey** opens a small window of that site in the
  Chrome you are in, whose own prompt then finds the passkeys you have here. The passkey itself stays on this computer. A
  password works meanwhile. When a passkey prompt was open before you came, press **Reload**. Passkeys need both machines on
  this version, a site on https, and there a session that is neither `--isolated` nor in a
  [personal profile](#personal-profile).
- File uploads, sound, Chrome's own permission prompts and the right-click menu do not come across.

## Commands

Global flags come before the command: `--json`, `--timeout-ms <n>` (default 30000),
`--session <name>`, `--profile <name>` (default `stealth`).

| Command | Does |
|---|---|
| `open [url] [--wait load\|domcontentloaded\|networkidle] [--isolated]` | new background tab, becomes your current tab; `--isolated` on a session's first tab gives it its own cookies |
| `goto <url> [--wait ...]` | navigate the current tab |
| `reload [--wait ...]` | reload the current tab |
| `tabs [--all]` | your tabs; `--all` lists every session's, read-only |
| `switch <tab>`, `close [tab]` | among your own tabs |
| `tabs --open`, `tabs --shared`, `adopt <chrome-tab-id>`, `release [tab]` | [personal profile](#personal-profile): list your own Chrome's tabs, take one into the session, hand it back |
| `snapshot [--inline\|--out <file>]` | accessibility tree of the whole page with `@refs`, iframes included, to a file |
| `snapshot --viewport`, `snapshot --ref <ref>`, `snapshot --selector <css>` | only what the viewport shows, or one element and what is in it; any locator works |
| `click <ref>\|<element>`, `fill <ref>\|<element> <text>`, `press <key>` | act on the page; `<element>` is a locator, see [Scripting](#scripting) |
| `click --selector <css> [--frame <iframe-css>]` | act on elements a snapshot cannot show: CSS pierces closed shadow roots |
| `click --at <x>,<y>` | trusted click at viewport pixels, reaching any iframe under the point |
| `click ... [--double] [--button right\|middle] [--hold shift,primary]` | double click, context menu, or a click with keys held |
| `hover <ref>\|<element>\|--at <x>,<y>` | move the tab's own pointer there: it moves like a hand and never takes your cursor |
| `drag <ref>\|<element>\|--at <x>,<y> --to <x>,<y>\|<ref>` | press, travel, release, for canvas apps; `--button` and `--hold` as on `click` |
| `scroll up\|down\|left\|right [<px>] [--ref <ref>\|<element>\|--at <x>,<y>] [--hold <keys>]` | wheel under the pointer, 400 px unless given |
| `--note <text>` on `click`, `hover`, `drag` and `scroll` | a label beside the pointer that tells you what the agent is about to do |
| `select <ref>\|<element> <option>...` | pick options of a `<select>` by label or value; an unknown option fails at once and lists the valid ones |
| `upload <ref>\|<element> <file>...` | set files on a file input, or click any other element and answer the file chooser it opens; a file outside the working folder [waits for you](#approving-uploads) |
| `download <ref>\|<element> [--out <file>]` | click, wait for the download to finish and save it, to the session folder unless `--out` names a file; raise `--timeout-ms` for a big one |
| `type <text>` | trusted keystrokes with human gaps into the focused element |
| `paste <text>`, `paste --html <file>\|- [<text>]` | paste into what has the focus: a table fills cells in Sheets, bold stays bold; your clipboard [comes back](#pasting) |
| `dialog accept [<text>]`, `dialog dismiss` | answer the alert, confirm or prompt a command reported; `<text>` fills a prompt |
| `challenge [--handoff]` | detect Turnstile, reCAPTCHA, hCaptcha, MTCaptcha, DataDome or Cloudflare's full-page check; `--handoff` raises the tab for you to solve it |
| `handoff <reason>` | raise the tab and ask you, in a small window, to do one step in it |
| `text [<element>] [--inline\|--out <file>]` | visible text; over 2 KB goes to a file |
| `text [--pages 3\|3-4\|1,5-6]` | in a tab that shows a PDF: the text of its pages |
| `screenshot [--full] [<element>] [--out <file>\|<file>]` | PNG to a file |
| `eval <js> [--main-world] [--inline\|--out <file>]` | run JS, print JSON |
| `eval --file <script.js>`, `eval -` | run a script from a file or stdin |
| `extract <schema> [<element>] [--inline\|--out <file>]` | CSS selectors to JSON rows; schema is a file or inline JSON |
| `wait <element> \| --url <glob> \| --title <text> [--gone]` | block until the page shows the condition, or stops showing it with `--gone` |
| `wait --load load\|domcontentloaded\|networkidle` | block until the current tab reaches a load state |
| `wait <ms>` | a fixed pause |
| `watch [--events navigation,load,response,console,error] [--url <glob>] [--count <n>]` | stream your tabs' events, one line each; `console` and `error` need a debug profile |
| `network list [--url <glob>] [--type xhr,fetch] [--status 4xx]` | your session's requests, last 1000 |
| `network get <id>\|--url <glob> [--body]` | headers, timing, and the response body; `--url` takes the newest match |
| `network har start\|stop [--out <file>]` | HAR of your session's requests, with text bodies |
| `route block <glob>`, `route mock <glob> <file>`, `route list\|clear` | abort or fake requests on your tabs |
| `login <url> [--until <url-glob>]` | a visible tab for you to sign in; waits up to 10 minutes |
| `cookies [--domain <domain>]` | cookies in the profile, or in an isolated session's own jar |
| `state save <file>`, `state load <file>` | cookies and localStorage, in Playwright's storageState format |
| `state import <site> [--from <chrome-profile>]` | one site's login from your everyday Chrome: cookies, localStorage, IndexedDB |
| `state export <site> <file>` | one site's login from this profile to a file, to load on another machine |
| `proxy add <name> <http(s)://host:port> [--username <user> --password-stdin\|--password-env <VAR>]` | add or replace an HTTPS or HTTP proxy for the profile |
| `proxy rule add <host\|*.domain\|*> <proxy\|direct\|block>`, `proxy rule remove\|list` | route hosts through a proxy, straight to the site, or nowhere; see [Proxies](#proxies) |
| `proxy test <url>`, `proxy list`, `proxy remove <name>`, `proxy clear` | check a route and its exit IP; list, remove or clear proxies |
| `console [--level <level>] [--follow]` | debug profile: your tabs' console messages; `--follow` streams them |
| `errors` | debug profile: uncaught page errors with stacks |
| `trace start\|stop` | debug profile: Playwright trace zip, one session at a time |
| `cdp <Domain.method> [params-json]` | debug profile: raw CDP on your current tab |
| `cdp help [Domain\|Domain.method]` | debug profile: CDP reference read from the running Chrome's `/json/protocol` |
| `devtools-url` | debug profile: the `127.0.0.1` endpoint for chrome-devtools-mcp |
| `profile create <name> --mode stealth\|debug\|personal` | fix a profile's mode before first use |
| `extension install`, `extension update`, `extension status` | set up, update and check the extension a [personal profile](#personal-profile) needs |
| `config set default-profile <name>`, `config unset default-profile` | the profile a command uses without `--profile` |
| `profile list` | every profile and its mode |
| `help [command]`, `<command> --help`, `version` | usage for all commands or one; the release in use |
| `audit [--count <n>]` | recent login copies into and out of profiles and uploads from outside the working folder, with who approved them, and proxy changes |
| `session`, `session close` | your session, its label, tab group and tabs; close them all |
| `session label <text>` | say what the session is doing; shown in its Chrome tab group title |
| `session history [--format sh\|jsonl] [--out <file>]` | the session's working commands as a replayable script; `session history clear` empties it |
| `run <file.ts\|file.js>`, `run -` | run a script with `browser` connected, from a file or stdin; its arguments follow `--` |
| `pipe [--bail]` | JSON requests on stdin, one JSON response per line on stdout |
| `sessions [pattern]` | every session in the daemon, with tab counts and labels |
| `session close <session\|pattern>` | close other sessions by name or glob; a plain name never matches as a glob |
| `daemon status\|stop\|logs` | |
| `completions zsh` | zsh completion for commands, session names and tab ids |

### Output

Plain text by default, a few lines an agent can read cheaply. Pass `--json` for one object:

```json
{"ok":true,"data":{"path":"/Users/you/.cache/patchrome/stealth/sessions/readme-example/snapshot-t3-1.yml","url":"https://en.wikipedia.org/wiki/Web_browser","title":"Web browser - Wikipedia","refCount":993}}
```

When a page opened a tab since your session's last reply, the CLI names it on stderr, so a redirected stdout
holds the answer alone. `--json` adds an `opened` array of `{id, url}` instead. Your current tab stays the same:

```
clicked link "Invoice"
url: https://shop.example/orders
title: Orders
opened: t4 https://shop.example/invoice/17
hint: patchrome switch t4
```

A tab that opens after the reply appears in the next one. An error, `watch` and `console --follow` do not
list tabs; the next reply that succeeds does.

Snapshots of real pages are large. Measured during the M1 run on 13 September 2026: 18 to 278 KB
for Wikipedia articles, and 49 KB for a Hacker News thread. That is why they go to disk, and why the
agent greps them for what it needs.

A part of the page is cheaper. Measured on two generated pages in a 1050x861 viewport:

| Page | Whole | `--viewport` | One element |
|---|---|---|---|
| shop list, 5,011 elements | 259 KB | 2 KB | 0.2 KB, one product |
| mail app, 3,513 elements | 162 KB | 12 KB | 106 KB, its list of 900 messages |

The bytes shrink, the time does not: each form takes a snapshot of the whole page too, so that refs keep working. A ref
from any form works in every command until the page navigates. `--viewport` ends with a line such as
`# viewport: 700 px above, 1564 px below`. In every form, `[more below]` on a line, or above, left or right, marks a
container that scrolls and hides content there.

### Errors

Exit code 0 on success, 1 on a command error, 2 on bad usage. `--json` errors carry a `code` from a
closed set:

| Code | Meaning | Recovery |
|---|---|---|
| `tab_gone` | your current tab closed, or you have none | `patchrome open <url>` |
| `ref_stale` | the page navigated since your last snapshot | `patchrome snapshot` |
| `dialog_open` | an alert, confirm or prompt is open and the page is paused | `patchrome dialog accept` or `patchrome dialog dismiss` |
| `timeout` | the element or page did not arrive in time; a blocked click names the element that covers the target | snapshot, or raise `--timeout-ms` |
| `navigation_failed` | DNS, TLS or connection failure, or a download that broke off | check the URL |
| `daemon_unreachable` | the daemon is down, did not start, or stopped answering and was killed | `patchrome daemon logs`, then run the command again |
| `daemon_outdated` | the daemon was started by a newer or unrelated patchrome build | `npx -y patchrome@latest`, or `patchrome daemon stop` when no agent is browsing |
| `bad_args` | wrong usage, or a JS error in `eval` | read the message |
| `unsupported_in_stealth` | the command needs a debug profile | rerun with `--profile debug` |
| `unsupported_in_personal` | the command would read or change your own Chrome's logins or network settings, or the extension cannot do it | rerun with `--profile stealth` |
| `copy_denied` | the person did not approve a login copy | approve the prompt, or run the command yourself |
| `upload_denied` | the person did not approve an upload from outside the working folder, or a file changed after it was checked | approve the prompt, or upload the file yourself |
| `adopt_denied` | the person denied `adopt`, or the site is on the blocked list | ask the person, or have them click Share this tab |
| `handoff_pending` | the person has your tab, or answered and nobody has read it yet | run the same `handoff` again |
| `handoff_declined` | the person clicked Can't do this or closed the window | tell the person what the page needs |
| `no_display` | Linux, and the shell has no X or Wayland display | `DISPLAY=:20 patchrome session`, with a display from the hint |
| `setup_required` | this machine needs a change before patchrome can run Chrome, such as WSL in NAT networking mode | follow the hint |
| `proxy_auth_failed` | a proxy refused its stored password, or asked for one and none is stored | fix the password with `proxy add` |
| `proxy_unreachable` | a proxy is down, has an invalid certificate, or refused the site | `patchrome proxy test <url>` |

A stale ref fails at once. Plain Playwright would wait out the full timeout on it.

### Downloads

`download` saves under the name the site suggests, cut down to a plain file name. A name already taken in the
session folder gets `-2`, `-3` and so on, while `--out` replaces the file it names. The timeout covers the whole
command: a download still running when it ends is cancelled. When the click starts no download, the command
fails with `timeout`, and the hint names the new tab if the click opened one.

### PDFs

In a tab that shows a PDF, `text` prints the file's text, all of it or the pages in `--pages`:

```bash
patchrome open https://example.com/report.pdf
patchrome text --pages 3-4
# pdf: 12 pages, printed 3-4
# --- page 3 ---
# ...
```

patchrome reads the bytes that Chrome's viewer already loaded. When Chrome no longer holds them, it has Chrome load the
file again for the tab, with the tab's cookies, proxy and isolated session. A PDF can have up to 50 MB. A separate
process parses it with [unpdf](https://github.com/unjs/unpdf), which runs no script from the file, and it ends when
the command's timeout does. Text comes in the order the file draws it: most two-column files read column by column,
and one drawn row by row reads across. A page without text, such as a scan, gets a `note:`; read it with `screenshot`.
A file locked with a password, a damaged file and a page past the last are `bad_args`.

### The pointer

`click --at`, `hover`, `drag` and `scroll` move a pointer that belongs to the tab. It is sent through the
DevTools protocol, so your own cursor stays where it is and the tab can sit in the background. The pointer
travels a curved path at a hand's pace: most commands take 0.5 to 2 s and a drag up to 3 s. In a stealth or
personal profile a ref or locator `click` travels to the element the same way before it presses.

`scroll` turns the wheel as the system's own mouse does. A Mac sends a glide of small steps for the exact
distance, at about 0.7 s per 1000 px. Windows and Linux send notches of 100 px, so a distance rounds to the
nearest notch and `scroll down 40` turns 100 px. The reply states the distance turned.

A plain `screenshot` is one image pixel per CSS pixel, so a point read off it is the `--at` point. A
`--full` or element screenshot is not: its origin is not the viewport's.

You see the pointer as a small glowing dart, with a ring on a click, two on a double click, a diamond on a
right click, a trail on a drag and a chevron on a scroll. `screenshot` leaves it out. Set
`PATCHROME_POINTER` where the daemon starts to change how it is drawn; a running daemon keeps the look it
started with until `patchrome daemon stop`:

| Value | Draws |
|---|---|
| `rich` (default) | the dart and its flourishes, through a style sheet Chrome's inspector injects on the root's `::before` and `::after`. The page gets no element, no listed style sheet, no image request, no animation event and no layout shift. A page that reads the computed style of its root's `::before` or `::after` can see it |
| `plain` | a flat dart in Chrome's inspector overlay, outside the page altogether |
| `hidden` | nothing |

`click`, `hover`, `drag` and `scroll` take `--note "open refund form"`: a label of at most 60 characters beside the
pointer. It shows while the action runs, fades about a second later, and adds no wait. `screenshot`, `snapshot` and
`text` leave it out, and a navigation removes it. While it shows, it takes the place of the rings and the trail.
Only the `rich` look draws it: Chrome's inspector overlay, which `plain` uses, has no text for a label.
In the `rich` look, a page that inspects its root's styles could read the note.

On a page that styles its root's `::before` or `::after` itself, or transforms its root, `rich` draws the
`plain` dart for that page and no note, so the page keeps its own look. Use `plain` on a site that fingerprints hard.

`--hold primary` holds Command on a Mac and Control on Windows and Linux, so one script selects several
things on each.

### Handing a step to you

Some steps are yours: a 2FA code, a consent screen, a payment check. The agent runs `handoff` with the reason:

```bash
patchrome handoff "Type the 2FA code from your phone"
# handoff: done after 48 s
# url: https://bank.example/accounts
# title: Accounts
```

The tab comes forward, and a small Chrome window shows the site, the reason, the session's name and two buttons:
Done, and Can't do this. It opens beside the tab's window when the screen has room, and its Show tab button brings
the tab back to the front. On Windows and WSL it opens above your other windows and leaves the keyboard where you
type; the tab's window can stay behind them until you click Show tab. Nothing is added to the page. Closing the window counts as Can't do this, which the agent
gets as `handoff_declined`. If the tab closes, the window closes too and the agent gets `tab_gone`.

- The command waits 10 minutes, or `--timeout-ms`. The window outlives it: when the agent's shell ends or the time
  passes, the next `handoff` of the session joins the same window, or returns at once with the answer you gave.
  An answer is handed out once.
- Until the agent has read the answer, its commands that touch a tab fail with `handoff_pending`. Other sessions
  carry on.
- While you act, the session's network log, HAR recording and `watch` keep nothing: a request can carry the code.
  In a debug profile, the console and a running trace still record.
- A waiting session is not parked after 15 idle minutes, and the daemon does not exit for idleness. A daemon
  restart ends the wait; the next `handoff` opens a new window.
- The bundled extension opens the window. In a personal profile the patchrome extension does; one from before
  0.5.0 gives `setup_required`, and `patchrome extension update` fixes it.

### Waiting for a page

A bot wall's interstitial can clear by itself within seconds, so one early read reports a block that
is not there. `wait` returns as soon as the condition holds. Selector, text and URL waits use Patchright's own
waits, which query from an isolated world; a title wait polls `document.title` from outside the page:

```bash
patchrome open https://www.reddit.com/r/programming/
patchrome wait --title "Prove your humanity" --gone --timeout-ms 20000
patchrome snapshot
```

`watch` streams events instead, for an agent that runs it in the background and reads the output:

```bash
patchrome watch --events response --url '*/api/*' --count 1   # returns after the first API response
```

### Scripting

Once an agent has worked out a flow, the same commands run unattended from sh, Python, Go, Node or
anything else that starts a process. [`examples/`](examples) scrapes Hacker News in each.

**Locators.** Refs die when the page changes. Every command that takes an element also takes a
locator, which finds the element again on the next run:

```bash
patchrome click --role button --name "Sign in" --exact   # role and name, as on the snapshot line
patchrome fill --label Email ada@example.com             # form label
patchrome wait --text "Order placed"                     # visible text, case-insensitive
patchrome text --selector "#total" --inline              # CSS
```

A locator takes its first match. `--nth <n>` picks another, and `--frame <iframe-css>` looks inside an
iframe.

**One output shape.** Without flags, `text`, `eval`, `extract`, `cookies`, `network list` and
`network get --body` print a value up to 2 KB and a file path past that. A script passes `--inline` to
always get the value, or `--out <file>` to always get the file. With `--json`, values keep their JSON
type: `eval` answers `{"ok":true,"data":{"value":{"n":2}}}`, and `extract` answers `rows` as an array.
`network get --url '*/api/items*'` takes the newest matching request, so scripts need no request ids.

**Recording.** The daemon keeps each session's successful commands. Snapshots, tabs and session
commands are left out. When a command used a ref, the daemon looks up the ref's line in the snapshot
it came from and records the role and name instead:

```bash
patchrome session history clear
patchrome open https://shop.example/login
patchrome snapshot                         # - textbox "Email" [ref=e5], - button "Sign in" [ref=e9]
patchrome fill @e5 ada@example.com
patchrome click @e9
patchrome session history
```

```sh
#!/bin/sh
# patchrome session tty-s003: 3 steps, 2026-09-13T14:50:02.114Z to 2026-09-13T14:50:09.870Z
# Lines starting with `# check:` need a look before this runs unattended.
set -eu
# The latest release replaces an older daemon; set PATCHROME_CLI=patchrome to run an installed CLI instead.
patchrome() { command ${PATCHROME_CLI:-npx -y patchrome@latest} "$@"; }
export PATCHROME_SESSION="${PATCHROME_SESSION:-replay-$$}"

patchrome open https://shop.example/login
patchrome fill --role textbox --name Email --exact ada@example.com
patchrome click --role button --name 'Sign in' --exact
patchrome session close
```

`# check:` lines flag what a person should read first. When several elements share the role and
name, the step gets `--nth` from its position on the recorded page. A ref inside an iframe needs
`--frame`. Text typed into a password field is not recorded, and the script reads
`$PATCHROME_SECRET` in its place. Tab ids may differ on replay. `--format jsonl` writes the same
steps as `pipe` requests.

**`patchrome pipe`.** Reads one request per line and writes one JSON response per line. A request
is the words after `patchrome`, as a JSON array or as `{"id": ..., "argv": [...]}`. A response is the
`--json` object plus the id, which is the line number when the request gave none:

```bash
printf '%s
' '["open", "https://news.ycombinator.com"]' \
  '{"id": "top", "argv": ["extract", "{\"rows\": \"tr.athing\", \"fields\": {\"title\": \".titleline > a\"}}", "--inline"]}' \
  | patchrome pipe
# {"id":1,"ok":true,"data":{"tab":"t1","url":"https://news.ycombinator.com/","title":"Hacker News"}}
# {"id":"top","ok":true,"data":{"count":30,"rows":[{"title":"..."}]}}
```

Requests for one session run in order, and requests for different sessions (`--session` inside
`argv`) run at once. `watch` and `console --follow` send `{"id", "stream"}` lines before their
response, and they do not hold up the requests behind them. `--bail` stops at the first failure and
runs no later lines. The exit code is 0 when every request succeeded, 1 otherwise. Kept open as a
coprocess, one pipe answers a program's commands with no process start per step. 50 `eval`s through
one pipe took 0.23 s in total on an M-series Mac, against 0.06 s per CLI call from an installed package,
0.10 s from a checkout and 0.4 s through `npx -y patchrome@latest`.

**`patchrome run`.** Runs a TypeScript or JavaScript file with `browser` connected to your session. The project
needs no install, and top-level `await` works:

```ts
// prices.ts: patchrome run prices.ts -- laptops
const [category] = process.argv.slice(2);
await browser.open(`https://shop.example/${category}`);
await browser.click({ role: "button", name: "Show all" });
console.log(await browser.extract({ rows: ".product", fields: { name: "h2", price: ".price" } }));
```

In PowerShell write the `--` in quotes, `patchrome run prices.ts '--' laptops`, since it drops a bare one.
`run -` reads the script from stdin. The working folder is yours. Node strips the types without checking them.
A command that fails and is not caught prints as the CLI prints it, with the same exit code. A script runs as
you, with everything Node can do: read one from somebody else before you run it.

**JavaScript library.** `browser` is what `connect()` returns, and `import { connect } from "patchrome"` works in
such a script too. In your own program, install the package:

```ts
import { CommandError, connect } from "patchrome";

const browser = connect({ session: "prices" });
await browser.open("https://shop.example");
await browser.fill({ label: "Search" }, "laptop");
const { path } = await browser.download({ text: "Price list" });
await browser.run("session", "close");
```

The methods have the CLI's names: `open`, `goto`, `reload`, `snapshot`, `click`, `fill`, `select`, `upload`,
`download`, `hover`, `drag`, `scroll`, `press`, `type`, `paste`, `text`, `eval`, `extract`, `wait`,
`screenshot`, `tabs`, `switch`, `close` and `handoff`. An element is a ref such as `"@f1e42"`, or one of `{ role, name }`, `{ text }`,
`{ label }` and `{ selector }`. A failed command throws a `CommandError` with the `code`.
[scripting.md](skills/patchrome/references/scripting.md) lists what each method returns.

`run(...words)` sends any other command and resolves to what `--json` puts under `data`. `stream` does it for
`watch` and `console --follow`. The methods and `run` share the session's one current tab, its history and its
approvals. An idle connection does not keep the process alive.

**Sessions in scripts.** A script resolves its session the same way the CLI does. Started by Claude
Code, it shares the agent's session and tabs. Two scripts started from the same terminal share the
terminal's session. Set `PATCHROME_SESSION`, or `connect({ session })`, per script run.

### Pasting

`paste` puts a text or the HTML of a file where the focus is, with the page's own paste event:

```bash
patchrome click --at 412,236                # the first cell
patchrome paste --html prices.html          # pasted 9 cells of HTML, clipboard restored
patchrome paste --html - < prices.html      # the same, from stdin
patchrome paste "12.50"                     # plain text
```

With HTML the plain text form goes along, with tabs between cells. A text after the file name replaces it. One
paste takes 5 MB at most.

Chrome pastes from the system clipboard only, so a paste borrows yours for a fraction of a second. A helper process
saves every format of your copy in its own memory, puts the paste there, and puts your copy back. It does so too when
the paste fails, times out, or the tab or the daemon dies. Your copy never goes to a file, a log or the page.

- One paste runs at a time over all your sessions and profiles. The others wait.
- When you copy something during the paste, your new copy stays, and the reply says so. When you copy before the
  page has read the paste, the page gets your new copy, and the command fails with that reason.
- A format that cannot be saved, such as a file that an app only promises, stops the paste before it touches the
  clipboard. The error names the format.
- A password that a password manager copied also stops the paste. The manager clears it only from a clipboard that
  nothing has changed, so a password put back would stay there.
- The page can read what is pasted. A site that you allowed to read the clipboard can read it at any time, with or
  without `paste`.
- On Linux it needs an X display. The helper stays in memory after the paste as the owner of your copy, until you
  copy again: that is how X11 keeps a copy. On a desktop with Wayland only, the command gives `setup_required`.

### Tab completion

```bash
source <(patchrome completions zsh)   # in ~/.zshrc, after compinit
```

Session names and tab ids come from the running daemon. With no daemon running, completion offers
commands only and never starts Chrome.

### Scraping

Most shops and apps render from a JSON API. Reading the response the page already fetched is cheaper
and sturdier than parsing its HTML:

```bash
patchrome open https://shop.example/product/42
patchrome network list --type xhr,fetch
# requests: 2
# n17 t2 200 fetch GET https://shop.example/api/product/42 88ms
# n18 t2 404 fetch GET https://shop.example/api/reviews 31ms
patchrome network get n17 --body
```

For data that only exists in HTML:

```bash
patchrome extract '{"rows": "li.product", "fields": {"name": "h2", "url": {"selector": "a", "attr": "href"}}}'
```

`state load` adds cookies to the shared profile without clearing it. Playwright's
`setStorageState` would clear every cookie first, which would sign every agent out of every site. For
localStorage, a background tab loads the origin from a local route that never contacts the site.

### Reusing a login from your everyday Chrome

```bash
patchrome state import github.com --from "Profile 1"
```

`--from` takes the name in Chrome's profile menu, the folder name (`Default`, `Profile 1`), or the
signed-in email; without it, Chrome's last used profile. A wrong name lists the profiles. The site
covers its subdomains.

The import copies the profile's cookie jar, its localStorage, and the site's IndexedDB into a
temporary folder, opens the copy in a headless Chrome whose network is routed to empty pages, and
reads the site's cookies and storage. The copy is deleted afterwards, and on macOS and Linux your
everyday Chrome can keep running. On WSL the import reads the Windows Chrome, which locks its cookie
database while it runs: quit Chrome first, or the import stops with `bad_args`. Cookies are encrypted with Chrome's OS credential-store key, so the reader Chrome runs
without Playwright's mock credential store. Cookies go in next to the ones already there. localStorage items
are added, and each imported IndexedDB database replaces the one with the same name. A tab still on
the site that keeps that database open blocks the replacement, and the import stops with `bad_args`
naming the tab: close it or move it off the site, then import again.

### Moving a login to another machine

```bash
patchrome state export github.com github-login.json
scp github-login.json build-box:
ssh build-box patchrome state load github-login.json
```

`state export` writes one site's cookies, localStorage and IndexedDB from the profile, or from an isolated
session's own jar, to a file. Moving the file is up to you. It holds live session tokens, so patchrome writes it
with mode 0600; delete it once loaded. The site covers its subdomains. It reads storage from every origin
Chrome keeps on disk for the site, every origin a session in the same cookie jar visited, and every cookie host.

The file is Playwright's storageState with its `indexedDB` field, so `newContext({ storageState })` loads it,
and `state load` takes a file Playwright wrote with `storageState({ indexedDB: true })`. Google logins are
refused: Google binds them to the device. Sites that tie a session to an IP address or a browser fingerprint may
sign the other machine out.

### Approving login copies

`state import`, `state load` and `state export` move whole logins, so they wait for a person. The daemon shows
one prompt at a time and refuses the copy with `copy_denied` when the person cancels or a minute passes.

- **macOS:** Touch ID, or the account password on a Mac without it, through LocalAuthentication.
- **Windows and WSL:** Windows Hello, through `powershell.exe`. Without Hello set up, copies are refused.
- **Linux:** no prompt a script cannot click exists, so copies go through on the audit record and a
  `notify-send` notification alone, logged as `unprompted`. Without `notify-send` (the `libnotify-bin`
  package on Debian and Ubuntu), the notification only reaches the daemon log.
- **Other platforms:** copies are refused.

`state save` does not ask. Every copy, approved or not, is appended to
`~/.cache/patchrome/copy-audit.jsonl`, and `patchrome audit` lists the recent ones. A notification
appears for every copy the person did not answer themselves: saves, timeouts and prompts that could
not be shown. No setting skips the prompt.

These are guard rails for agents that follow the skill, not a security boundary. An agent running as
your user can copy Chrome's cookie files and open them itself, and none of this would see it.

### Approving uploads

`upload` sends a file inside the caller's working folder without a question. Any other file waits for a person,
through the same prompts as a login copy: Touch ID, Windows Hello, or on Linux no prompt, a notification and the
audit log. The prompt names each file, its size and the site that gets it. `upload_denied` means the person
cancelled or a minute passed. The wait does not count against `--timeout-ms`.

- Real paths are compared, so a symlink in the working folder that leads out of it counts as outside.
- With Chrome on Windows a symlink sends the file it leads to, under that file's name.
- A working folder that is your home folder, or above it, counts as no working folder: every file asks. On WSL the
  same holds for your Windows home folder.
- The working folder is the one the CLI, `patchrome pipe` or the Node program runs in.
- Each file is looked up again right before it is sent. One whose real path or size changed since the check is
  refused with `upload_denied`. A rewrite that keeps the size is not noticed.
- Every upload from outside is appended to the same audit log, approved or not. No setting skips the prompt.

This is a guard rail too, not a security boundary: an agent running as your user can copy a file into its working
folder first.

### Limits of login copies

- Google accounts sign in with device-bound sessions, so an imported Google login may be refused.
  Use `login` in patchrome for those.
- Session cookies exist only in Chrome's memory, so they do not come across.
- IndexedDB values that are Blobs, Maps or Sets are not copied; Dates and binary arrays are.
- `PATCHROME_CHROME_USER_DATA_DIR` points at another Chrome, such as Chrome Beta.

### Proxies

A profile can send chosen sites through HTTPS or HTTP proxies, each with its own username and password:

```bash
printf %s "$DE_PROXY_PASS" | patchrome proxy add de https://gw.example.net:8000 --username alice --password-stdin
patchrome proxy rule add '*.example.de' de
patchrome proxy rule add '*' corp
patchrome proxy rule add intranet.corp direct
patchrome proxy test https://shop.example.de/
```

A rule matches a host exactly, its subdomains (`*.example.de`), or every host (`*`). The exact host wins, then
the longest subdomain pattern, then `*`; with no `*` rule, other hosts go direct. The route is `direct`, `block`,
or a proxy name. Rules apply to every session in the profile and take effect on the next request, without
restarting Chrome.

How it works: a bundled extension sets a PAC script through `chrome.proxy` and answers the proxies' password
prompts through `webRequest.onAuthRequired`, so the persistent profile, its logins and its fingerprint stay as
they are. The PAC script is mandatory, so a script that fails stops requests instead of sending them direct. While
rules exist, WebRTC may not use UDP outside the proxy, so a page cannot learn this machine's address over STUN.

- `https://` and `http://` proxies are accepted. To an `https://` proxy, Chrome sends the password and every
  CONNECT host name inside TLS. To an `http://` proxy, both cross the network in clear text, and `proxy add`
  prints a warning. Prefer `https://` when the provider offers it. SOCKS5 is refused: Chrome cannot
  authenticate to a SOCKS5 proxy at all.
- Proxies and rules live in `~/.cache/patchrome/<profile>/proxies.json`. Passwords live in
  `proxy-secrets.json` next to it, mode 0600, and reach Chrome only in memory. `--password-stdin` and
  `--password-env <VAR>` keep them out of `ps` and shell history.
- Every change is appended to the audit log that `patchrome audit` reads. Changes need no approval.
- `proxy test <url>` names the rule and route, checks the proxy's password from Node, and asks an IP echo
  service through the route for the exit address, country and timezone: `https://ipinfo.io/json`, or
  `PATCHROME_IP_ECHO_URL`. It warns when Chrome's timezone differs from the exit address's.
- A rule change that moves a site with cookies to a new route prints a warning, since sites may challenge a
  login that moves to another address.

Limits:

- Isolated sessions cannot follow rules: Chrome keeps extensions out of CDP browser contexts, so their tabs
  would reach sites directly. `open --isolated` fails while rules exist, and a rule cannot be added while an
  isolated session is open.
- A PAC script sees only the host of an https URL, so rules cannot match paths or ports.
- `localhost` and `127.0.0.1` always go direct. Chrome's own background requests, such as updates, are not
  routed.

### Debug profile

A profile's mode is fixed when it is created. `--profile debug` is a debug profile unless you create
it otherwise; every other name defaults to stealth. The two profiles run separate daemons and separate
Chromes side by side.

```bash
patchrome --profile debug open http://localhost:3000
patchrome --profile debug console --level warning
patchrome --profile debug errors
patchrome --profile debug devtools-url
# http://127.0.0.1:62819
npx chrome-devtools-mcp@latest --browserUrl http://127.0.0.1:62819
```

A debug Chrome enables `Runtime` on every tab and listens on a random `127.0.0.1` port. Any site can
detect both, and any local process can take over the browser through the port. Keep it to your own
apps, and keep your logins in the stealth profile. On WSL the port is on the Windows loopback, which
WSL reaches through mirrored networking. A stealth profile refuses debug commands with
`unsupported_in_stealth` and never turns instrumentation on.

`console --follow` streams outside your session's command queue, so the same session can keep
clicking while it runs. A trace records the whole browser context, every session's tabs included, so
only one session traces at a time.

## Stealth

The launch follows Patchright's recommended setup: persistent context, `channel: "chrome"`, headed,
`viewport: null`, and no custom user agent or headers. It also sets `chromiumSandbox: true`, since
Playwright otherwise passes `--no-sandbox`.

Tested 13 September 2026, macOS, Chrome 152, patchright 1.63.0. "Busy" means 3 more tabs were open,
with network listeners reading every response body.

| Detector | Result, quiet and busy | Plain Chrome, same Mac |
|---|---|---|
| [bot.sannysoft.com](https://bot.sannysoft.com) | every row passed | not run |
| [BrowserScan bot detection](https://www.browserscan.net/bot-detection) | Normal on all checks, including WebDriver and CDP | not run |
| [CreepJS](https://abrahamjuliot.github.io/creepjs/) | 0% headless, 0% stealth, 31% like headless | 0%, 0%, 25% |

Two caveats:

- CreepJS rates the automated browser 6 points more "like headless" than plain Chrome on the same
  machine. Its red WebGL, Screen and Audio marks appear in plain Chrome too, with identical hashes.
- Cloudflare Turnstile and DataDome have not been tested against a live challenge yet.

Chrome shows a warning bar for `--disable-blink-features=AutomationControlled`. Page scripts cannot
see it. Removing the flag makes `navigator.webdriver` true, and BrowserScan then reports a robot. So
the flag stays.

`eval` runs in an isolated world by default, where page globals are invisible. `--main-world` sees
them, but runs inside the page's own JavaScript realm.

## Responsible use

patchrome drives your own browser, in your profile, on your machine. Stealth exists so that your
agents can use sites you already use, without tripping bot walls meant for bulk abuse. Do not use it
for unauthorized access, credential stuffing, mass account creation, or scraping against a site's
terms. You are responsible for what your agents do with it.

### Personal profile

A personal profile drives your own Chrome, in your default Chrome profile, with the logins you already have.
Nothing is copied. An extension you install once attaches the tabs, because Chrome ignores debugging flags on
its default profile.

```bash
patchrome extension install      # copies the extension and its bridge to ~/.patchrome, opens chrome://extensions
# there: Developer mode -> Load unpacked -> ~/.patchrome/extension (the path is on the clipboard: Cmd+Shift+G, paste;
# on Windows paste it into the file dialog's Folder box)
patchrome extension status       # connected: Chrome runs extension 0.5.0

patchrome --profile personal open https://github.com/notifications
patchrome --profile personal snapshot
```

`--profile personal` is a personal profile unless you create it otherwise. `open` creates an inactive tab in
your Chrome window, so Chrome stays behind the app you are using. Page commands, network capture, tab groups
and popups work as in a stealth profile.

A session can also work on a tab you opened yourself:

```bash
patchrome --profile personal tabs --open     # Chrome tab id, URL and title of every open web page
patchrome --profile personal adopt 1750282083
patchrome --profile personal text
patchrome --profile personal release         # detaches; the tab stays open
```

`adopt` makes Chrome ask you once per tab, in a small window: Allow, Always allow this site, or Deny. Deny
fails the command with `adopt_denied`. To skip the question for one tab, click the patchrome icon on it and
then Share this tab with agents; `tabs --shared` lists those. A tab you opened is never closed by patchrome: `close`,
`session close`, idle parking and a daemon stop all hand it back, and it is not reopened after a restart.

Limits you set in the extension:

- **Blocked sites**, behind Site rules in the popup. patchrome never attaches a tab on a listed host or its
  subdomains. A tab that navigates to one is let go before the page loads: a patchrome tab closes and the
  command fails with `tab_gone`; a tab of yours is handed back.
- **Always allowed sites**, in the same place: `adopt` skips the question there.
- **Pause**, in the popup. It closes patchrome's tabs, hands yours back and refuses new work with
  `setup_required` until you turn it off.

How it works: the daemon runs a CDP relay on a unix socket. Patchright connects to the relay. The relay
answers browser-level CDP itself and sends tab-level CDP through a native messaging host, the bridge, to the
extension, which calls `chrome.debugger`. No TCP port opens. The extension holds the list of tabs it may
attach, so a faulty command cannot reach another tab.

What differs from a stealth profile:

- Chrome shows "patchrome started debugging this browser" while a session holds a tab. Pages cannot see it.
  Clicking Cancel on it detaches every tab, and the next command on one fails with `tab_gone`.
- Every 30 s the extension ungroups open tab groups it made that hold no patchrome tab any more, such as after
  Cancel or a Chrome restart. The tabs stay open. A group is matched by title and colour. Chrome gives extensions
  no access to a saved group that is closed in the bookmarks bar, so delete such a group by hand.
- The daemon never starts Chrome with flags and never ends it. If Chrome is not running, the first command
  starts it the way a click on its icon does.
- `cookies` lists only the current page's cookies. `login`, `state save|load|export|import`, `open --isolated`
  and proxy changes are refused with `unsupported_in_personal`, because they would read or change your own
  Chrome's logins or network settings. Debug commands are refused as in a stealth profile.
- `download` is refused: the extension cannot tell your Chrome where to save a file. A `click` on the link lets
  Chrome save it to your own Downloads folder.
- `upload` needs Allow access to file URLs, a switch on the patchrome card in `chrome://extensions`.
- Every agent session on this machine that names the profile can open any site you are signed in to, unless
  the site is on the blocked list. `stealth` stays the default for that reason. To change the default:

```bash
patchrome config set default-profile personal    # --profile and $PATCHROME_PROFILE still override it
patchrome config unset default-profile           # back to stealth
```

On Windows the bridge's launcher is a batch file, and `extension install` names it to Chrome with a key under
`HKCU\Software\Google\Chrome\NativeMessagingHosts`, which needs no administrator. The bridge and the relay
listen on named pipes. On WSL the three `extension` commands run on the Windows patchrome, since the extension
lives in the Windows Chrome; with the daemon inside WSL a personal profile is not available.

After a patchrome upgrade, run `patchrome extension update`: it copies the new files
and has the extension reload itself, which closes patchrome's tabs and hands yours back. `extension status`
says when the running version and this patchrome's version differ. The extension and the bridge live in
`~/.patchrome/`, outside the cache folder, so clearing `~/.cache` does not break them.

## Roadmap

- **M1, core loop** (done): daemon, sessions and tab ownership, `open`, `goto`, `snapshot`, `click`,
  `fill`, `press`, `screenshot`, `text`, `eval`, skill.
- **M2, network and scraping** (done): request log, response bodies, session-scoped HAR, `route`
  block/mock, `extract`, `login`, `cookies`, `state save/load`.
- **M3, debug profile** (done): profile modes, `console`, `errors`, `trace`, `cdp`, `devtools-url`,
  and `unsupported_in_stealth` in stealth profiles.
- **M4, hardening** (done): tabs reopen after a daemon restart, `--isolated` sessions with their own
  cookies, session folder pruning, an installable npm package.
- **M5, scripting** (done): locators, `--inline` and `--out`, `network get --url`, `pipe`, session
  history with refs rewritten as locators, the JavaScript library, and examples in sh, Python, Node and Go.
- **WSL** (done): the Windows Chrome through a pipe relay, and `state import` from it.
- **Windows** (done): every profile on named pipes, and one daemon shared with WSL.
- **Proxies** (done): HTTPS and HTTP proxies with passwords, host rules through a bundled extension, `proxy test`.
- **Personal profile** (done): your own Chrome through an extension, `adopt` and `release` for tabs you opened,
  blocked sites and Pause.

## Development

```bash
npm install
npm run format:check    # oxfmt; markdown is left as written
npm run lint            # oxlint, type-aware
npm run typecheck
npm test                  # unit tests plus integration tests against a local fixture server
```

The integration tests start a real headed Chrome. Linux CI runs it under Xvfb. They cover:

- 3 CLI processes starting the daemon at once
- concurrent sessions, popups, `tab_gone` and `ref_stale`
- timeouts, idle exit, and file output
- tabs reopening after `kill -9` of the daemon, isolated cookie jars, and a global install of the
  packed tarball
- Chrome tab groups per session, labels, popups joining their opener's group, and groups after a restart
- locators, output flags, `pipe` with ids and `--bail`, the JavaScript library, and a flow recorded with refs
  replaying from its jsonl and sh exports

`spikes/` holds the throwaway scripts that settled the design: snapshot refs under Patchright, the
stealth baseline, isolated contexts, response bodies at 2,000 requests, and focus theft on macOS.

## License

[MIT](LICENSE)
