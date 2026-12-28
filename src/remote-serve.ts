import { readdir } from "node:fs/promises";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { currentBuildId } from "./build-id.ts";
import { DaemonConnection, type CommandRequest } from "./client.ts";
import { settleWithin } from "./deadline.ts";
import { cacheRoot, isSocketListening, isValidName, profilePaths } from "./paths.ts";
import type { CommandArgs, CommandName, DaemonResponse } from "./protocol.ts";
import {
  requestToRemoteSchema,
  tabUpdateSchema,
  type AnswerFromRemote,
  type RemoteTab,
  type RequestToRemote,
} from "./remote-protocol.ts";
import { remoteProtocolVersion } from "./remote-ssh.ts";

// `patchrome __remote`: a patchrome on another machine starts this over ssh and talks to it on stdin and stdout. It
// reaches the daemons that already run here, and never starts one: looking must not open a Chrome.

const viewTimeoutMs = 7 * 24 * 60 * 60 * 1000;
const inputTimeoutMs = 10_000;
// Shorter than the asking side waits, so one stuck profile does not hide the tabs of the others.
const listTimeoutMs = 5_000;

interface View {
  connection: DaemonConnection;
  session: string;
}

export async function serveRemote(input: Readable, output: Writable, env: NodeJS.ProcessEnv): Promise<void> {
  const views = new Map<string, View>();
  const say = (answer: AnswerFromRemote) => output.write(`${JSON.stringify(answer)}\n`);
  output.on("error", () => {});
  say({
    kind: "patchrome-remote",
    protocolVersion: remoteProtocolVersion,
    version: currentBuildId(env).split("+")[0] ?? "",
  });
  for await (const line of createInterface({ input })) {
    const request = requestToRemoteSchema.safeParse(parsedLine(line));
    // A newer patchrome may ask for something this one does not know.
    if (!request.success) continue;
    answerRequest(request.data, views, say, env);
  }
  for (const { connection } of views.values()) connection.close();
}

function parsedLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    return undefined;
  }
}

function answerRequest(
  request: RequestToRemote,
  views: Map<string, View>,
  say: (answer: AnswerFromRemote) => void,
  env: NodeJS.ProcessEnv,
): void {
  switch (request.kind) {
    case "list":
      void listTabs(env).then(({ tabs, notes }) => say({ kind: "list", id: request.id, tabs, notes }));
      return;
    case "view": {
      const { viewId, profile, session, tab } = request;
      if (!isValidName(profile)) return say({ kind: "ended", viewId, reason: "no such profile" });
      // One connection for each view: closing it is how the daemon learns that nobody watches.
      const connection = new DaemonConnection(profile, env);
      views.set(viewId, { connection, session });
      void connection
        .request({
          ...daemonRequest(session, "remote-view", { viewId, tab }, viewTimeoutMs),
          onStream: ({ fields }) => {
            const update = tabUpdateSchema.safeParse(fields);
            if (update.success) say({ kind: "update", viewId, update: update.data });
          },
        })
        .then(
          (response) => (response.ok ? "The tab was closed there." : response.error.message),
          (err: unknown) => (err instanceof Error ? err.message : String(err)),
        )
        .then((reason) => {
          connection.close();
          if (views.delete(viewId)) say({ kind: "ended", viewId, reason });
        });
      return;
    }
    case "input": {
      const view = views.get(request.viewId);
      const args = { viewId: request.viewId, inputJson: JSON.stringify(request.input) };
      // A click on a page that just closed is no news: the view says so itself.
      view?.connection.request(daemonRequest(view.session, "remote-input", args, inputTimeoutMs)).catch(() => {});
      return;
    }
    case "close": {
      const view = views.get(request.viewId);
      views.delete(request.viewId);
      view?.connection.close();
      return;
    }
  }
}

async function listTabs(env: NodeJS.ProcessEnv): Promise<{ tabs: RemoteTab[]; notes: string[] }> {
  const folders = await readdir(cacheRoot(env), { withFileTypes: true }).catch(() => []);
  const profiles = folders.filter((entry) => entry.isDirectory() && isValidName(entry.name)).map(({ name }) => name);
  const tabs: RemoteTab[] = [];
  const notes: string[] = [];
  await Promise.all(
    profiles.map(async (profile) => {
      if (!(await isSocketListening(profilePaths(profile, env).socketPath))) return;
      const connection = new DaemonConnection(profile, env);
      try {
        const response = await settleWithin(
          connection.request(daemonRequest("remote-list", "remote-tabs", {}, listTimeoutMs)),
          listTimeoutMs,
          () => new Error("its patchrome did not answer"),
        );
        if (response.ok) tabs.push(...tabsIn(response, profile));
        else if (response.error.code === "daemon_outdated")
          notes.push(`Profile ${profile} still runs an older patchrome. It updates when an agent uses it next.`);
        else notes.push(`Profile ${profile}: ${response.error.message}`);
      } catch (err) {
        notes.push(`Profile ${profile}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        connection.close();
      }
    }),
  );
  return { tabs, notes };
}

function tabsIn(response: Extract<DaemonResponse, { ok: true }>, profile: string): RemoteTab[] {
  return (response.data.fields.tabs as Array<Omit<RemoteTab, "profile">>).map((tab) => ({ ...tab, profile }));
}

function daemonRequest(session: string, command: CommandName, args: CommandArgs, timeoutMs: number): CommandRequest {
  return { session, command, args, timeoutMs, argv: [], shouldStartDaemon: false, shouldKeepDaemon: true };
}
