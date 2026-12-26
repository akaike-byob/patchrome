# Command reference

## Contents
- Global flags and output
- Elements: refs and locators
- Tabs and navigation
- Reading the page
- Acting
- Waiting and watching
- Network
- Logins and state
- Proxies
- Scripting
- Debug profile
- Personal profile
- Sessions, profiles and the daemon

## Global flags and output

Global flags go before the command: `--json` (one object, `{ok, data}` or `{ok: false, error}`),
`--timeout-ms <n>` (default 30000; `login`, `watch`, `handoff`, `challenge --handoff` and `console --follow`
default to 10 min), `--session <name>`, `--profile <name>` (default `stealth`).

Plain output is a few lines. A value over 2 KB goes to a file in the session folder and stdout carries
the path. `--inline` always prints the value; `--out <file>` always writes that file.

When a page opened a tab since your last reply, stderr carries `opened: t4 <url>` and the hint
`patchrome switch t4`, so stdout holds the value alone; `--json` adds `opened: [{id, url}]` instead. Your current tab stays the same. A tab that opens
late appears in the next reply. Errors do not list tabs; the next reply that succeeds does.

A `timeout` that says a command `did not finish` means the call hung: do not repeat it unchanged. The first call on
a new release replaces the older daemon, and every session's tabs reopen on its next command.

## Elements: refs and locators

`<element>` is one of:

- `@e12` or `@f1e12`, a ref from the latest snapshot (`--ref <ref>` on commands that read one)
- `--role <role> [--name <name>]`, the role and accessible name on a snapshot line
- `--text <text>`, visible text, case-insensitive substring
- `--label <text>`, a form field's label
- `--selector <css>`, which also pierces closed shadow roots

Modifiers: `--exact` matches the whole name or text, `--nth <n>` picks match n from 0 instead of the
first, `--frame <iframe-css>` looks inside that iframe.

## Tabs and navigation

| Command | Does |
|---|---|
| `open [url] [--wait load\|domcontentloaded\|networkidle] [--isolated]` | new background tab, becomes current; `--isolated` on your first tab gives your session its own cookies |
| `goto <url> [--wait ...]` | navigate the current tab |
| `reload [--wait ...]` | reload the current tab |
| `tabs [--all]` | your tabs, `*` marks current; `--all` lists every session's, read-only |
| `switch <tab>`, `close [tab]` | tab ids look like `t3`; only your own tabs |

## Reading the page

| Command | Does |
|---|---|
| `snapshot [--inline \| --out <file>]` | accessibility tree of the whole page with refs, iframes included; `--inline` only for small pages |
| `snapshot --viewport` | only what the viewport shows now; the last line says how much of the page lies above and below |
| `snapshot --ref <ref> \| <element>` | one element and everything in it |
| `text [<element>] [--inline \| --out <file>]` | visible text of the page or one element |
| `text [--pages 3 \| 3-4 \| 1,5-6]` | in a tab that shows a PDF: the text of its pages, all of them without `--pages` |
| `screenshot [--full] [<element>] [--out <file> \| <file>]` | PNG to a file; without `--full` or an element, one image pixel is one `--at` pixel |
| `eval <js> [--main-world] [--inline \| --out <file>]` | JS expression, prints JSON; `--json` puts it under `value` |
| `eval --file <script.js>`, `eval -` | the script from a file or stdin, so shell quoting cannot break it |
| `extract <schema> [<element>] [--inline \| --out <file>]` | CSS selectors to JSON rows: `{"rows": "li.item", "fields": {"name": "h2", "url": {"selector": "a", "attr": "href"}}}` |

On a big page, `--viewport` or one element costs a fraction of the whole tree: 2 KB instead of 259 KB on a list of
1,000 products. Refs from any form work in every command, and refs of an earlier snapshot keep working while the page
has not navigated. `[more below]`, `[more above]`, `[more left]` and `[more right]` on a line mark a container that
scrolls and hides content there: `scroll down --ref <its ref>`, then snapshot again. A long list may load the hidden
part only then.

A PDF's text starts with `pdf: 12 pages, printed 3-4`, and `--- page 3 ---` comes before each page. A `note:` names
pages without text, which are usually scans: scroll to one and read a `screenshot`. Two columns that the file draws
row by row read across. A PDF over 50 MB or locked with a password is `bad_args`.

`eval` runs in an isolated world: the DOM works, page globals (`window.myApp`) read as undefined.
`--main-world` sees them but runs inside the page's own realm, which a protected site can notice.

## Acting

| Command | Does |
|---|---|
| `click <ref> \| <element>` | click; gives up after 10 s and says if the target is missing, hidden, disabled or covered, and names what covers it |
| `click --at <x>,<y>` | trusted click at viewport pixels read off a screenshot |
| `click ... [--double] [--button right\|middle] [--hold shift,primary]` | double click, context menu, or a click with keys held: `--hold shift` extends a selection, `--hold primary` adds to it (Command on a Mac, Control on Windows and Linux) |
| `hover <ref> \| <element> \| --at <x>,<y>` | move the tab's pointer there and leave it: opens hover menus and tooltips |
| `drag <ref> \| <element> \| --at <x>,<y> --to <x>,<y> \| <ref>` | press, travel, release; both ends must show at once; `--hold` and `--button` as on click |
| `scroll up\|down\|left\|right [<px>] [--ref <ref> \| <element> \| --at <x>,<y>] [--hold <keys>]` | wheel over the target, or where the pointer rests; 400 px unless given; off a Mac it rounds to 100 px notches, and the reply states the distance turned; `--hold control` zooms a canvas |
| `--note <text>` on `click`, `hover`, `drag`, `scroll` | a label beside the pointer, 60 characters at most, that tells the user what you are about to do: `click @e6 --note "open refund form"` |
| `fill <ref> \| <element> <text>` | replace a field's value |
| `select <ref> \| <element> <option>...` | pick options of a `<select>` by label or value, several for a multiple one; an unknown option fails at once and lists up to 20 valid ones. Any other kind of dropdown takes `click` |
| `upload <ref> \| <element> <file>...` | set files on a file input, or click any other element and answer the file chooser it opens. A file outside your working folder waits up to a minute for the user to approve it, so tell them first; `upload_denied` means they refused, or the file changed after the check |
| `download <ref> \| <element> [--out <file>]` | click, wait for the file and save it; prints `saved: <path>`, its size and source URL. Without `--out` it goes to the session folder. Raise `--timeout-ms` for a big file. `timeout` with a new tab in the hint means the click opened a page instead |
| `type <text>` | trusted keystrokes into whatever has focus; click the field first |
| `paste <text>`, `paste --html <file> \| - [<text>]` | paste into whatever has focus; click the field or first cell first. A table fills cells, bold stays bold. `-` reads the HTML from stdin; a text beside `--html` is its plain form, made from the HTML unless given. Prints `pasted 9 cells of HTML, clipboard restored`. When the reply says the clipboard could not be restored, tell the user |
| `press <key>` | Playwright key names: `Enter`, `Tab`, `Control+a` |
| `dialog accept [<text>]`, `dialog dismiss` | answer an alert, confirm or prompt; `<text>` fills a prompt |
| `challenge [--handoff]` | CAPTCHA state (`none`, `pending`, `solved`); `--handoff` raises the tab for the user |
| `handoff <reason>` | raise the tab and ask the user, in a small window apart from the page, to do one step in it: `handoff "Type the 2FA code from your phone"`. Prints `handoff: done after 48 s` |

`handoff` waits up to 10 minutes. Its window stays open when the command times out or your shell ends it: run it
again with the same reason to keep waiting, or to read an answer the user gave meanwhile. Until the answer is
read, every command that touches a tab of your session fails with `handoff_pending`; `session`, `sessions`,
`tabs`, `network list`, `daemon status` and `session close` work, and so do other sessions. `handoff_declined`
means the user clicked Can't do this or closed the window: tell them what the page needs. From the start of the wait
to the user's answer, your network log, a running HAR and `watch` hold no request and no navigation of your
tabs, because one can carry the code. In a debug profile the console, `errors` and a running trace still record.

The pointer belongs to the tab: it never moves the user's cursor and works in a background tab. The user
sees it as a small glowing dart with a ring on each press; `screenshot` leaves it out. It travels
a curved path at a hand's pace, so a pointer command takes 0.5 to 2 s and a drag up to 3 s. In a stealth
or personal profile a ref or locator `click` moves the pointer onto the element the same way first. A
`press` takes 0.1 s, so use a ref, a locator or a key where one does the job.

A note adds no wait, fades after the action, and stays out of `screenshot`, `snapshot` and `text`. A page that
inspects its root's styles could read it, so put nothing secret in it. With `PATCHROME_POINTER=plain` or `hidden`,
and on a page that styles its root's `::before` or `::after`, no note shows.

## Waiting and watching

| Command | Does |
|---|---|
| `wait <element> \| --url <glob> \| --title <text> [--gone]` | block until the page shows it, or with `--gone` stops showing it; a condition already true returns at once |
| `wait --load load\|domcontentloaded\|networkidle` | block until the tab reaches a load state |
| `wait <ms>` | a fixed pause, for an animation no condition describes |
| `watch [--events navigation,load,response,console,error] [--url <glob>] [--count <n>]` | stream your tabs' events, one line each; `console` and `error` need a debug profile |

## Network

| Command | Does |
|---|---|
| `network list [--url <glob>] [--type xhr,fetch] [--status 4xx] [--inline \| --out <file>]` | your requests, newest last, ids like `n17`; last 1000 kept |
| `network get <id> \| --url <glob> [--body] [--inline \| --out <file>]` | headers, post data, and with `--body` the response body; `--url` takes the newest match |
| `network har start\|stop [--out <file>]` | record your requests; `stop` writes a HAR with text bodies |
| `route block <glob>`, `route mock <glob> <file>` | abort, or answer from a file, matching requests on your tabs |
| `route list\|clear` | your rules; the newest matching rule wins |

## Logins and state

| Command | Does |
|---|---|
| `login <url> [--until <url-glob>]` | a visible tab for a person to sign in |
| `cookies [--domain <domain>] [--inline \| --out <file>]` | cookies with values |
| `state save <file>`, `state load <file>` | cookies and localStorage, Playwright storageState format |
| `state import <site> [--from <chrome-profile>]` | one site's login from the user's everyday Chrome |
| `state export <site> <file>` | one site's login to a file the user carries to another machine |
| `audit [--count <n>]` | recent login copies and uploads from outside the working folder, with who approved them, and proxy changes |

## Proxies

Rules apply to every session in the profile; change them only when the user asks.

| Command | Does |
|---|---|
| `proxy add <name> <http(s)://host:port> [--username <user> --password-stdin \| --password-env <VAR>]` | add or replace an HTTPS or HTTP proxy; the password never goes in the words |
| `proxy remove <name>`, `proxy list` | a proxy no rule uses; every proxy with its rules |
| `proxy rule add <host\|*.domain\|*> <proxy\|direct\|block>` | route matching hosts; exact host, then longest `*.domain`, then `*` |
| `proxy rule remove <pattern>`, `proxy rule list` | rules in the order they are checked |
| `proxy test <url>` | the rule and route for a URL, and the exit IP from an echo service |
| `proxy clear` | every proxy and rule |

## Scripting

| Command | Does |
|---|---|
| `session history [--format sh\|jsonl] [--out <file>]` | your session's working commands, refs rewritten as locators |
| `session history clear` | empty the recording |
| `run <file.ts\|file.js>`, `run -` | run a script, or one from stdin, with `browser` connected; its arguments follow `--` |
| `pipe [--bail]` | JSON requests on stdin, one JSON response per line |

## Debug profile

| Command | Does |
|---|---|
| `console [--level debug\|info\|warning\|error] [--follow]` | your tabs' console, that level and above |
| `errors` | uncaught page errors with stacks |
| `trace start\|stop [--out <file>]` | Playwright trace zip of every tab in the profile; one session at a time |
| `cdp <Domain.method> [params-json]` | raw CDP on your current tab |
| `cdp help [Domain\|Domain.method]` | the CDP domains, commands and params this Chrome implements |
| `devtools-url` | debugging URL for chrome-devtools, Lighthouse or heap snapshots |

## Personal profile

The user's own Chrome, with the logins it already has. Add `--profile personal` to every call. Use it only when
the user asks for their own browser or accounts. It needs the extension: `setup_required` means the user must
run `patchrome extension install`.

| Command | Does |
|---|---|
| `open`, page, network and wait commands | as in a stealth profile, in an inactive tab of the user's Chrome |
| `tabs --open` | Chrome tab id, URL and title of every web page the user has open; attaches nothing |
| `tabs --shared` | the tabs the user shared from the extension's popup |
| `adopt <chrome-tab-id>` | take one of the user's tabs into your session; Chrome asks the user unless the tab is shared or its site is always allowed |
| `release [tab]` | hand an adopted tab back; it stays open. `close` and `session close` do the same for an adopted tab |
| `cookies` | the current page's cookies only |
| `extension install`, `extension status` | set up and check the extension; the user loads `~/.patchrome/extension` in `chrome://extensions` |
| `extension update` | after a patchrome upgrade: copies the new extension and reloads it, which ends every session's tabs in the profile; run it only when the user asks |

Refused with `unsupported_in_personal`: `download`, `login`, `state save|load|export|import`, `open --isolated`, proxy
changes. Debug commands are refused too. A site on the user's blocked list fails `adopt` with `adopt_denied`,
and a tab that navigates to one is gone on the next command. `upload` needs Allow access to file URLs, which the
user turns on for the patchrome extension in `chrome://extensions`.

An adopted tab may hold unsaved work: do not reload it, navigate it or close its dialogs unless the user asked.

## Sessions, profiles and the daemon

| Command | Does |
|---|---|
| `session`, `session close` | your session name, label and tabs; close all your tabs |
| `session label <text>` | what you are doing, shown on your Chrome tab group |
| `sessions [pattern]`, `session close <session\|pattern>` | list sessions; close others by name or glob (`'work-*'`), only when the user asks |
| `profile create <name> --mode stealth\|debug\|personal` | a profile's mode is fixed once made |
| `config set default-profile <name>`, `config unset default-profile` | the profile a call uses without `--profile`; change it only when the user asks |
| `profile list` | every profile and its mode |
| `help [command]`, `<command> --help`, `version` | usage for all commands or one; the release in use |
| `daemon status\|stop\|logs` | `stop` closes Chrome for every session; `status` shows the proxy rule count |
| `completions zsh` | zsh completion script, for people |

If the daemon restarts, your tabs come back on your next command under the same ids, reloaded at
their last URL. Typed input and refs are gone: take a fresh snapshot.
