// Spike 11: the native messaging host. Chrome starts it; it passes JSON between Chrome's stdio and a unix socket.
// Usage (by Chrome, through a launcher script): node spikes/personal-bridge.mjs <socketPath>
import { createServer } from "node:net";
import { appendFileSync, rmSync } from "node:fs";

const socketPath = process.argv[2];
const logPath = `${socketPath}.log`;
// Chrome refuses a host message over 1 MB and closes the port.
const maxMessageToChromeBytes = 1024 * 1024;
const log = (line) => appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`);

let relay;
let largestToChromeBytes = 0;

function sendToChrome(json) {
  const body = Buffer.from(json);
  if (body.length > largestToChromeBytes) {
    largestToChromeBytes = body.length;
    log(`largest message to Chrome so far: ${body.length} bytes`);
  }
  if (body.length > maxMessageToChromeBytes) {
    log(`dropped a ${body.length} byte message: over Chrome's 1 MB limit`);
    return;
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

let fromChrome = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
  fromChrome = Buffer.concat([fromChrome, chunk]);
  while (fromChrome.length >= 4) {
    const length = fromChrome.readUInt32LE(0);
    if (fromChrome.length < 4 + length) return;
    relay?.write(`${fromChrome.subarray(4, 4 + length).toString()}\n`);
    fromChrome = fromChrome.subarray(4 + length);
  }
});
// Chrome closes stdin when the extension port closes or Chrome quits.
process.stdin.on("end", () => {
  log("Chrome closed the port");
  rmSync(socketPath, { force: true });
  process.exit(0);
});

rmSync(socketPath, { force: true });
createServer((connection) => {
  relay = connection;
  log("relay connected");
  let pending = "";
  connection.on("data", (chunk) => {
    pending += chunk;
    let newlineAt;
    while ((newlineAt = pending.indexOf("\n")) !== -1) {
      sendToChrome(pending.slice(0, newlineAt));
      pending = pending.slice(newlineAt + 1);
    }
  });
  connection.on("close", () => {
    log("relay disconnected");
    if (relay === connection) relay = undefined;
  });
  connection.on("error", (err) => log(`relay socket error: ${err.message}`));
}).listen(socketPath, () => log(`listening on ${socketPath}`));
