// The native messaging host for the patchrome extension. Chrome starts it when the extension connects; it passes
// JSON between Chrome's stdio and a unix socket the daemon connects to. It has no imports outside Node, so
// `patchrome extension install` can copy this one file out of the package.
// Usage (by Chrome, through the launcher script): node bridge.mjs <socketPath> <logPath>
import { appendFileSync, chmodSync, lstatSync, mkdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { connect, createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const [socketPath, logPath] = process.argv.slice(2);
// On Windows the socket is a named pipe: it goes with its listener, has no file to remove and no mode to set.
const isNamedPipe = socketPath.startsWith("\\\\.\\pipe\\");
// Node unlinks its bind path on close. Only bind a private path, even for the first host.
const listenerPath = isNamedPipe ? socketPath : resolve(dirname(socketPath), `h${process.pid}`);
const checkIntervalMs = 1000;
// A transaction holds an OS lock across sleep and releases it even on SIGKILL.
// Keep it outside the cache so clearing the cache cannot elect a second host.
const election = new DatabaseSync(join(import.meta.dirname, "owner.sqlite"));
let isOwner = false;
let missedReplies = 0;
const healthId = "cli-health";
const heartbeatMs = 5000;
const sqliteBusy = 5;

let isProbing = false;

function advertise() {
  if (isNamedPipe) return;
  if (!lstatSync(listenerPath, { throwIfNoEntry: false })) {
    log("private socket disappeared, reconnecting");
    process.exit(1);
  }
  const entry = lstatSync(socketPath, { throwIfNoEntry: false });
  if (entry?.isSymbolicLink()) {
    const target = readlinkSync(socketPath);
    if (target === listenerPath) return;
    // A crashed owner cannot unlink its private socket.
    if (
      dirname(target) === dirname(listenerPath) &&
      /\/h[0-9]+$/.test(target) &&
      lstatSync(target, { throwIfNoEntry: false })?.isSocket()
    )
      rmSync(target, { force: true });
  }
  if (entry) rmSync(socketPath);
  symlinkSync(listenerPath, socketPath);
  log(`published ${socketPath}`);
}

// Chrome closes the port on a host message over 1 MB, so larger ones go in pieces under that size.
const pieceChars = 256 * 1024;
const log = (line) => {
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${new Date().toISOString()} pid=${process.pid} ${line}\n`);
};

let daemon;
let nextSplitId = 1;

function writeToChrome(json) {
  const body = Buffer.from(json);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

function sendToChrome(json) {
  // A char is at most 3 bytes in UTF-8, so a piece stays under 1 MB.
  if (json.length <= pieceChars) return writeToChrome(json);
  const splitId = nextSplitId++;
  const count = Math.ceil(json.length / pieceChars);
  for (let index = 0; index < count; index++) {
    writeToChrome(
      JSON.stringify({ splitId, index, count, text: json.slice(index * pieceChars, (index + 1) * pieceChars) }),
    );
  }
}

// A CLI command sends one request with an id under this prefix and gets the one answer back, while the daemon
// keeps its own connection. The extension answers with the id first, so the prefix shows without parsing.
const cliAnswerPrefix = '{"id":"cli-';
const cliConnectionById = new Map();

let fromChrome = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  fromChrome = Buffer.concat([fromChrome, chunk]);
  while (fromChrome.length >= 4) {
    const length = fromChrome.readUInt32LE(0);
    if (fromChrome.length < 4 + length) return;
    const text = fromChrome.subarray(4, 4 + length).toString();
    fromChrome = fromChrome.subarray(4 + length);
    if (text.startsWith(cliAnswerPrefix)) {
      const { id } = JSON.parse(text);
      if (id === healthId) missedReplies = 0;
      cliConnectionById.get(id)?.end(`${text}\n`);
      cliConnectionById.delete(id);
    } else daemon?.write(`${text}\n`);
  }
});
// Chrome closes stdin when the extension's port closes or Chrome quits.
process.stdin.on("end", () => {
  log("Chrome closed the port");
  if (isOwner && !isNamedPipe) rmSync(listenerPath, { force: true });
  process.exit(0);
});

mkdirSync(dirname(logPath), { recursive: true });
const server = createServer((connection) => {
  let unread = "";
  let isDaemon = false;
  connection.setEncoding("utf8");
  connection.on("data", (chunk) => {
    unread += chunk;
    let newlineAt;
    while ((newlineAt = unread.indexOf("\n")) !== -1) {
      const line = unread.slice(0, newlineAt);
      unread = unread.slice(newlineAt + 1);
      if (!isDaemon && line.startsWith(cliAnswerPrefix)) {
        cliConnectionById.set(JSON.parse(line).id, connection);
        sendToChrome(line);
        continue;
      }
      if (!isDaemon) {
        if (daemon !== undefined) {
          connection.end(
            `${JSON.stringify({ kind: "refused", reason: "another patchrome daemon already drives this Chrome" })}\n`,
          );
          return;
        }
        isDaemon = true;
        daemon = connection;
        log("daemon connected");
      }
      sendToChrome(line);
    }
  });
  connection.on("close", () => {
    for (const [id, waiting] of cliConnectionById) if (waiting === connection) cliConnectionById.delete(id);
    if (!isDaemon) return;
    log("daemon disconnected");
    daemon = undefined;
    // The extension closes the tabs patchrome opened, so none stays attached with nobody driving it.
    writeToChrome(JSON.stringify({ kind: "daemonGone" }));
  });
  connection.on("error", (err) => log(`socket error: ${err.message}`));
});

function listen() {
  isOwner = true;
  writeToChrome(JSON.stringify({ kind: "ownership", id: "cli-ownership", isOwner }));
  if (!isNamedPipe) rmSync(listenerPath, { force: true });
  server.listen(listenerPath, () => {
    log(`listening on ${listenerPath}`);
    if (!isNamedPipe) chmodSync(listenerPath, 0o600);
    advertise();
  });
}

function elect() {
  if (isOwner) {
    if (server.listening) advertise();
    return;
  }
  if (isProbing) return;
  try {
    election.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    if (error.errcode === sqliteBusy) return;
    throw error;
  }
  // A host from an older installation does not hold the lock.
  if (isNamedPipe || !lstatSync(socketPath, { throwIfNoEntry: false })) return listen();
  isProbing = true;
  const probe = connect(socketPath);
  probe.once("connect", () => {
    probe.destroy();
    election.exec("ROLLBACK");
    isProbing = false;
  });
  probe.once("error", (error) => {
    if (error.code !== "ECONNREFUSED" && error.code !== "ENOENT") throw error;
    listen();
  });
}

writeToChrome(JSON.stringify({ kind: "ownership", id: "cli-ownership", isOwner }));
elect();
setInterval(elect, checkIntervalMs);
// Count unanswered probes instead of elapsed time so sleep never counts as missed replies.
setInterval(() => {
  if (missedReplies >= 3) {
    log("extension stopped answering, reconnecting");
    process.exit(1);
  }
  missedReplies++;
  writeToChrome(JSON.stringify({ kind: "hello", id: healthId }));
}, heartbeatMs);
