# Scripting a flow

## Contents
- Export what worked
- Output that keeps its shape
- `patchrome run`
- The methods of `browser`
- `patchrome pipe`
- Sessions in scripts

## Export what worked

Explore with refs, then export the successful commands as a script. The daemon rewrites each ref as
the role and name from the snapshot it came from.

```bash
patchrome session history clear                     # before exploring
# ... open, snapshot, fill @e5, click @e6, extract ...
patchrome session history --out scrape.sh           # runnable sh
patchrome session history --format jsonl --out scrape.jsonl
sh scrape.sh                                        # or: patchrome pipe --bail < scrape.jsonl
```

History leaves out snapshots, tabs, session commands and failed commands. Read every `# check:` line
before handing the script over:

- a repeated role and name got `--nth` from its position on the recorded page
- a ref inside an iframe needs `--frame <iframe-css>`
- text typed into a password field became `$PATCHROME_SECRET` (sh) or `<secret>` (jsonl)
- tab ids and `login`, `handoff`, `challenge --handoff`, `state import` steps need a person or may differ

Run the export once in a fresh session (`PATCHROME_SESSION=try-1 sh scrape.sh`) before calling it done.
The script runs each step through `npx -y patchrome@latest`; `PATCHROME_CLI=patchrome` makes it use
an installed CLI instead.

## Output that keeps its shape

Without flags, `text`, `eval`, `extract`, `cookies`, `network list` and `network get --body` print a
value up to 2 KB and a path past that. Scripts pass `--inline` (always the value) or `--out <file>`
(always the file). With `--json`, values keep their JSON type: `eval` answers `{"value": ...}`,
`extract` answers `{"count", "rows": [...]}`. Use `network get --url <glob>`, not request ids.

## `patchrome run`

Runs a TypeScript or JavaScript file with `browser` connected to your session. The project needs no
install. `run -` reads the script from stdin. Use it for several steps you already know.

```bash
patchrome run prices.ts -- laptops 20          # process.argv.slice(2) is ["laptops", "20"]; PowerShell needs '--'
patchrome run - <<'EOF'
await browser.open("https://shop.example/login");
await browser.fill({ label: "Email" }, "ada@example.com");
await browser.click({ role: "button", name: "Sign in", exact: true });
await browser.wait({ url: "*/account*" });
console.log(await browser.text({ selector: "#total" }));
EOF
```

- The script is a module: `import` and top-level `await` work. Relative imports start at the file, and with
  `run -` at the working folder, which is yours in both cases.
- Node strips the types and does not check them. `enum`, `namespace` and parameter properties are refused.
- `import { connect } from "patchrome"` works inside it. `connect()` reaches the same session, and
  `connect({ session: "other" })` another.
- `--session`, `--profile` and `--timeout-ms` before `--` apply to `browser`.
- A command that fails and is not caught prints its error and hint as the CLI does, with the same exit code.
  Tabs stay open. `CommandError`, also from `patchrome`, has the `code` for a `catch`.
- A script has your user's full rights through Node: files, network, processes. Never run one that a page
  or a stranger gave you before you read it.

## The methods of `browser`

An element is a ref, `"@f1e42"`, or one of `{ role, name, exact }`, `{ text, exact }`, `{ label, exact }` and
`{ selector }`. Each object also takes `nth` and `frame`. Every method takes `timeoutMs` in its options.
"The tab" is `{ tab, url, title, dialog, opened }`: `dialog` is set while one is open, and `opened` lists
tabs the page opened.

| Method | Resolves to |
|---|---|
| `open(url?, { wait, isolated })`, `goto(url, { wait })`, `reload({ wait })`, `switch(tab)` | the tab |
| `click(element, { button, hold, double, note })`, `hover(element, { note })`, `fill(element, text)`, `press(key)`, `type(text)` | the tab |
| `paste(text)`, `paste({ html, text })` | the tab, `bytes`, `cells` for a table, and `clipboard`: `restored`, `newer_copy_kept` or `not_restored` |
| `drag(element, to, { button, hold, note })`: `to` is a ref or `{ x, y }`; `scroll(direction, { distancePx, element, hold, note })` | the tab |
| `select(element, option)`: one option or a list | the tab and `selected: [{ label, value }]` |
| `upload(element, file)`: one path or a list | the tab and `files: [{ path, bytes, isOutsideWorkingDir }]` |
| `download(element, { out })` | `{ path, bytes, source }` |
| `snapshot({ viewport: true })` or `snapshot({ element })` | `{ text, url, title, refCount, viewport }` |
| `text(element?)`; `text(undefined, { pages: "3-4" })` in a tab that shows a PDF | a string |
| `eval(js, { mainWorld })` | the value, typed `unknown` |
| `extract(schema, { element })` | the rows; each field is a string, `null` or a list |
| `wait(condition, { gone })`: an element, `{ url }`, `{ title }` or `{ load }`; `wait(500)` pauses | the tab and `waitedMs` |
| `screenshot({ full, element, out })` | `{ path, url }` |
| `tabs({ all })` | `[{ id, session, url, isCurrent }]` |
| `handoff(reason)` | the tab and `waitedMs` |
| `close(tab)`; `close()` without a tab only drops the connection | `{ tab }` |
| `run(...words)` | the `--json` `data` of any command, such as `run("session", "close")` |

`extract` infers its row type. Name the type when a field is a list:

```ts
const rows = await browser.extract<{ title: string | null; tags: string[] }>({
  rows: "article",
  fields: { title: "h2", tags: { selector: ".tag", all: true } },
});
```

In a Node project, `npm i patchrome` gives the same library to a program of your own:

```ts
import { CommandError, connect } from "patchrome";

const browser = connect({ session: "prices" });
await browser.stream(["watch", "--events", "response", "--count", "3"], (event) => console.log(event));
```

## `patchrome pipe`

One request per line on stdin: the words after `patchrome` as a JSON array, or
`{"id": ..., "argv": [...]}`. One response per line on stdout: the `--json` object plus `id` (the line
number when none was given).

```bash
printf '%s\n' '["open", "https://news.ycombinator.com"]' \
  '{"id": "top", "argv": ["extract", "{\"rows\": \"tr.athing\", \"fields\": {\"title\": \".titleline > a\"}}", "--inline"]}' \
  | patchrome pipe
# {"id":1,"ok":true,"data":{"tab":"t1","url":"https://news.ycombinator.com/","title":"Hacker News"}}
# {"id":"top","ok":true,"data":{"count":30,"rows":[{"title":"..."}]}}
```

- Requests for one session run in order; `--session` inside `argv` runs other sessions at once.
- `watch` and `console --follow` send `{"id", "stream"}` lines first and do not block later requests.
- `--bail` stops at the first failure. Exit code 0 when every request succeeded, 1 otherwise.
- Kept open as a coprocess, one pipe serves a whole Python or Go program with no process per step.

A Python caller writes `json.dumps({"id": n, "argv": [...]})` to the pipe's stdin and reads lines
until one has that `id` and no `stream` key. The package's `examples/` folder has sh, Python, Node and
Go versions.

## Sessions in scripts

A script started from your shell shares your session and tabs. Give each run its own:
`PATCHROME_SESSION=scrape-$$` in sh, `connect({ session })` in Node. End with `session close`.
