import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { CDPSession, Page } from "patchright";
import { z } from "zod";
import type { BrowserEngine } from "./engine.ts";
import { RemoteLink } from "./remote-link.ts";
import { viewerInputSchema, type RemoteTab, type TabUpdate } from "./remote-protocol.ts";
import { tabGroupColorFor } from "./tab-groups.ts";

// This machine's half of remote tabs: the list behind patchrome's button in Chrome, and one viewer tab for each
// remote tab a person opened from it. Nothing connects before the person picks a machine.

// ssh would read a name that starts with a dash as an option.
const machineName = z
  .string()
  .regex(/^[A-Za-z0-9_][A-Za-z0-9_.@-]{0,99}$/, "a machine is a name from your ssh config, or user@host");
const remotesSchema = z.object({ machines: z.array(machineName) });

const listQuestionSchema = z.discriminatedUnion("ask", [
  z.object({ ask: z.literal("machines") }),
  z.object({ ask: z.literal("add-machine"), machine: z.string() }),
  z.object({ ask: z.literal("remove-machine"), machine: z.string() }),
  z.object({ ask: z.literal("tabs"), machine: z.string() }),
  z.object({
    ask: z.literal("open-tab"),
    machine: z.string(),
    profile: z.string(),
    session: z.string(),
    tab: z.string(),
  }),
]);
type ListQuestion = z.infer<typeof listQuestionSchema>;

const viewerMessageSchema = z.union([
  z.object({ viewer: z.enum(["ready", "reconnect"]) }),
  z.object({ input: viewerInputSchema }),
]);

type ViewerNews = TabUpdate | { kind: "machine"; machine: string } | { kind: "ended"; reason: string };

interface OpenViewer {
  viewId: string;
  machine: string;
  remote: Pick<RemoteTab, "profile" | "session" | "tab">;
  page: Page;
  cdp: CDPSession;
  // Opened by a click in another remote tab, such as a login window, so it closes with its remote tab.
  isPopup: boolean;
  isConnected: boolean;
  // Each connection attempt gets its own number, so news of an earlier one is dropped.
  attempt: number;
  // The script context of viewer.html. A site that a person opens over it gets another one, so it neither hears
  // the remote tab nor is heard.
  contextId: number | undefined;
}

const retryPauseMs = 500;

export class RemoteTabs {
  readonly #engine: BrowserEngine;
  readonly #remotesPath: string;
  readonly #env: NodeJS.ProcessEnv;
  readonly #log: (line: string) => void;
  readonly #onUsed: () => void;
  #links = new Map<string, RemoteLink>();
  #viewers = new Map<string, OpenViewer>();
  #isStopped = false;

  constructor({
    engine,
    remotesPath,
    env,
    log,
    onUsed,
  }: {
    engine: BrowserEngine;
    remotesPath: string;
    env: NodeJS.ProcessEnv;
    log: (line: string) => void;
    onUsed: () => void;
  }) {
    this.#engine = engine;
    this.#remotesPath = remotesPath;
    this.#env = env;
    this.#log = log;
    this.#onUsed = onUsed;
  }

  isAnyConnected(): boolean {
    return [...this.#viewers.values()].some(({ isConnected }) => isConnected);
  }

  listen(): void {
    void this.#answerQuestions();
  }

  stop(): void {
    this.#isStopped = true;
    for (const link of this.#links.values()) link.close();
  }

  async #answerQuestions(): Promise<void> {
    while (!this.#isStopped) {
      try {
        const { requestId, question } = await this.#engine.nextRemoteListRequest();
        this.#onUsed();
        void this.#answer(question)
          .catch((err: unknown) => ({ error: messageOf(err) }))
          .then((answer) => this.#engine.answerRemoteList(requestId, answer))
          // The person closed the list before the answer came.
          .catch(() => {});
      } catch {
        await sleep(retryPauseMs);
      }
    }
  }

  async #answer(raw: unknown): Promise<unknown> {
    const question: ListQuestion = listQuestionSchema.parse(raw);
    switch (question.ask) {
      case "machines": {
        const machines = await this.#machines();
        return {
          machines: machines.map((name) => ({ name, isConnected: this.#links.get(name)?.isConnected === true })),
        };
      }
      case "add-machine": {
        const added = machineName.safeParse(question.machine.trim());
        if (!added.success) throw new Error(added.error.issues[0]?.message);
        const machines = await this.#machines();
        if (!machines.includes(added.data)) await this.#saveMachines([...machines, added.data]);
        return { machine: added.data };
      }
      case "remove-machine": {
        await this.#saveMachines((await this.#machines()).filter((name) => name !== question.machine));
        this.#links.get(question.machine)?.close();
        this.#links.delete(question.machine);
        return {};
      }
      case "tabs": {
        const { tabs, notes } = await (await this.#linkTo(question.machine)).listTabs();
        return { tabs, notes };
      }
      case "open-tab": {
        const { machine, profile, session, tab } = question;
        await this.#openViewer(machine, { profile, session, tab }, false);
        return {};
      }
    }
  }

  async #machines(): Promise<string[]> {
    const raw = await readFile(this.#remotesPath, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return undefined;
      throw err;
    });
    return raw === undefined ? [] : remotesSchema.parse(JSON.parse(raw)).machines;
  }

  async #saveMachines(machines: string[]): Promise<void> {
    await mkdir(dirname(this.#remotesPath), { recursive: true });
    await writeFile(this.#remotesPath, `${JSON.stringify({ machines }, null, 2)}\n`);
  }

  // Only a machine the person added is ever reached.
  async #linkTo(machine: string): Promise<RemoteLink> {
    if (!(await this.#machines()).includes(machine)) throw new Error(`${machine} is not in the list`);
    let link = this.#links.get(machine);
    if (link === undefined) {
      link = new RemoteLink(machine, this.#env);
      this.#links.set(machine, link);
    }
    return link;
  }

  async #openViewer(machine: string, remote: OpenViewer["remote"], isPopup: boolean): Promise<void> {
    const alreadyOpen = [...this.#viewers.values()].find(
      (viewer) =>
        viewer.machine === machine && viewer.remote.profile === remote.profile && viewer.remote.tab === remote.tab,
    );
    if (alreadyOpen !== undefined) return alreadyOpen.page.bringToFront();
    const page = await this.#engine.openViewerPage();
    const cdp = await this.#engine.openCdpSession(page);
    const viewer: OpenViewer = {
      viewId: randomUUID(),
      machine,
      remote,
      page,
      cdp,
      isPopup,
      isConnected: false,
      attempt: 0,
      contextId: undefined,
    };
    this.#viewers.set(viewer.viewId, viewer);
    const viewerUrl = page.url();
    page.once("close", () => this.#forget(viewer));
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame() || frame.url() === viewerUrl) return;
      this.#forget(viewer);
      void cdp.detach().catch(() => {});
    });
    cdp.on("Runtime.executionContextCreated", ({ context }) => {
      const isMainWorld = (context.auxData as { isDefault?: boolean } | undefined)?.isDefault === true;
      if (isMainWorld && viewerUrl.startsWith(`${context.origin}/`)) viewer.contextId = context.id;
    });
    cdp.on("Runtime.bindingCalled", ({ name, payload, executionContextId }) => {
      if (name === "patchromeSend" && executionContextId === viewer.contextId) this.#hearViewer(viewer, payload);
    });
    await cdp.send("Runtime.enable");
    await cdp.send("Runtime.addBinding", { name: "patchromeSend" });
    // The page loaded before it could be heard, so it says ready once it is asked.
    await this.#runInViewer(viewer, "patchromeStart()");
    const pages = [...this.#viewers.values()].filter((open) => open.machine === machine).map((open) => open.page);
    await this.#engine
      .groupTabs(pages, machine, tabGroupColorFor(machine))
      .catch((err: unknown) => this.#log(`grouping the tabs of ${machine} failed: ${messageOf(err)}`));
  }

  #forget(viewer: OpenViewer): void {
    if (!this.#viewers.delete(viewer.viewId)) return;
    this.#links.get(viewer.machine)?.closeView(connectionIdOf(viewer));
    viewer.isConnected = false;
    this.#onUsed();
  }

  async #runInViewer({ cdp, contextId }: OpenViewer, expression: string): Promise<void> {
    if (contextId === undefined) throw new Error("the viewer page is not ready");
    await cdp.send("Runtime.evaluate", { expression, contextId });
  }

  #hearViewer(viewer: OpenViewer, payload: string): void {
    const message = viewerMessageSchema.safeParse(JSON.parse(payload));
    if (!message.success) return this.#log(`a viewer sent something unknown: ${z.prettifyError(message.error)}`);
    if ("viewer" in message.data) void this.#connectViewer(viewer);
    else
      this.#links
        .get(viewer.machine)
        ?.send({ kind: "input", viewId: connectionIdOf(viewer), input: message.data.input });
  }

  async #connectViewer(viewer: OpenViewer): Promise<void> {
    this.#links.get(viewer.machine)?.closeView(connectionIdOf(viewer));
    viewer.attempt += 1;
    viewer.isConnected = false;
    const { attempt } = viewer;
    const connectionId = connectionIdOf(viewer);
    const isCurrent = () => viewer.attempt === attempt && this.#viewers.has(viewer.viewId);
    const tell = (news: ViewerNews) => {
      if (isCurrent()) void this.#runInViewer(viewer, `patchromeShow(${JSON.stringify(news)})`).catch(() => {});
    };
    tell({ kind: "machine", machine: viewer.machine });
    try {
      const link = await this.#linkTo(viewer.machine);
      await link.openView(connectionId, viewer.remote, {
        onUpdate: (update) => {
          if (update.kind === "opened")
            void this.#openViewer(viewer.machine, { ...viewer.remote, tab: update.tab }, true).catch((err: unknown) =>
              this.#log(`opening a tab of ${viewer.machine} failed: ${messageOf(err)}`),
            );
          else tell(update);
        },
        onEnded: (reason) => {
          if (!isCurrent()) return;
          viewer.isConnected = false;
          this.#onUsed();
          if (viewer.isPopup && link.isConnected) void this.#engine.closePage(viewer.page).catch(() => {});
          else tell({ kind: "ended", reason });
        },
      });
      // The person closed or reloaded the tab while ssh connected.
      if (!isCurrent()) return link.closeView(connectionId);
      viewer.isConnected = true;
      this.#onUsed();
    } catch (err) {
      tell({ kind: "ended", reason: messageOf(err) });
    }
  }
}

function connectionIdOf({ viewId, attempt }: OpenViewer): string {
  return `${viewId}.${attempt}`;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
