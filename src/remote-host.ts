import { RemoteConnection, RemoteMachines } from "./remote-ssh.ts";

// The native messaging host for remote tabs in the person's own Chrome. The extension's popup and each of its viewer
// tabs start one of their own, and Chrome ends it with them. `patchrome extension install` copies this file and
// remote-ssh.ts out of the package, so neither imports anything outside Node.
// Usage (by Chrome, through the launcher script): node remote-host.js <remotesPath>

type FromPage =
  | { id: number; ask: "machines" }
  | { id: number; ask: "add-machine" | "remove-machine" | "tabs"; machine: string }
  | { ask: "connect"; machine: string }
  | { ask: "say"; request: object };

const listTimeoutMs = 15_000;
// Chrome closes the port on a host message over 1 MB, so larger ones go in pieces under that size. A char is at
// most 3 bytes in UTF-8.
const pieceChars = 256 * 1024;

const machines = new RemoteMachines(process.argv[2] ?? "");
const listConnections = new Map<string, ListConnection>();
let viewed: RemoteConnection | undefined;
let nextSplitId = 1;

interface ListConnection {
  connection: RemoteConnection;
  greeted: Promise<void>;
  waiting: Map<number, { resolve: (answer: unknown) => void; reject: (err: Error) => void }>;
}

function writeToChrome(json: string): void {
  const body = Buffer.from(json);
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}

function tellPage(message: object): void {
  const json = JSON.stringify(message);
  if (json.length <= pieceChars) return writeToChrome(json);
  const splitId = nextSplitId++;
  const count = Math.ceil(json.length / pieceChars);
  for (let index = 0; index < count; index++)
    writeToChrome(
      JSON.stringify({ splitId, index, count, text: json.slice(index * pieceChars, (index + 1) * pieceChars) }),
    );
}

async function answerFor(question: Extract<FromPage, { id: number }>): Promise<object> {
  switch (question.ask) {
    case "machines":
      return { machines: (await machines.list()).map((name) => ({ name, isConnected: listConnections.has(name) })) };
    case "add-machine":
      return { machine: await machines.add(question.machine) };
    case "remove-machine":
      await machines.remove(question.machine);
      listConnections.get(question.machine)?.connection.close();
      return {};
    case "tabs":
      await machines.requireListed(question.machine);
      return listTabs(question.machine, question.id);
  }
}

async function listTabs(machine: string, id: number): Promise<object> {
  const link = listConnections.get(machine) ?? connectForLists(machine);
  await link.greeted;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      link.waiting.delete(id);
      reject(new Error(`${machine} did not answer`));
    }, listTimeoutMs);
    link.waiting.set(id, {
      resolve: (answer) => {
        clearTimeout(timer);
        resolve(answer as object);
      },
      reject: (err) => {
        clearTimeout(timer);
        reject(err);
      },
    });
    link.connection.say({ kind: "list", id });
  });
}

function connectForLists(machine: string): ListConnection {
  const waiting: ListConnection["waiting"] = new Map();
  const { promise: greeted, resolve, reject } = Promise.withResolvers<void>();
  const connection = new RemoteConnection(machine, process.env, {
    onGreeted: resolve,
    onAnswer: (answer) => {
      const { id } = answer as { id: number };
      waiting.get(id)?.resolve(answer);
      waiting.delete(id);
    },
    onEnded: (why) => {
      listConnections.delete(machine);
      reject(new Error(why));
      for (const { reject: fail } of waiting.values()) fail(new Error(why));
    },
  });
  const link = { connection, greeted, waiting };
  listConnections.set(machine, link);
  return link;
}

async function connectViewer(machine: string): Promise<void> {
  await machines.requireListed(machine);
  viewed?.close();
  const connection = new RemoteConnection(machine, process.env, {
    onGreeted: () => tellPage({ connected: true }),
    onAnswer: (answer) => tellPage({ answer }),
    onEnded: (why) => {
      if (viewed === connection) tellPage({ disconnected: why });
    },
  });
  viewed = connection;
}

function hear(message: FromPage): void {
  switch (message.ask) {
    case "connect":
      connectViewer(message.machine).catch((err: unknown) => tellPage({ disconnected: messageOf(err) }));
      return;
    case "say":
      viewed?.say(message.request);
      return;
    case "machines":
    case "add-machine":
    case "remove-machine":
    case "tabs":
      void answerFor(message)
        .catch((err: unknown) => ({ error: messageOf(err) }))
        .then((answer) => tellPage({ id: message.id, answer }));
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

let fromChrome = Buffer.alloc(0);
process.stdin.on("data", (chunk: Buffer) => {
  fromChrome = Buffer.concat([fromChrome, chunk]);
  while (fromChrome.length >= 4) {
    const length = fromChrome.readUInt32LE(0);
    if (fromChrome.length < 4 + length) return;
    const text = fromChrome.subarray(4, 4 + length).toString();
    fromChrome = fromChrome.subarray(4 + length);
    hear(JSON.parse(text) as FromPage);
  }
});
// Chrome closes stdin when the page closes. ssh ends with this process's pipes, and is told as well.
process.stdin.on("end", () => {
  viewed?.close();
  for (const { connection } of listConnections.values()) connection.close();
  process.exit(0);
});
