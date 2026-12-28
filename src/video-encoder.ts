import { setTimeout as sleep } from "node:timers/promises";
import type { HiddenPage } from "./hidden-page.ts";

export interface VideoChunk {
  dataBase64: string;
  // A viewer can start only from a key chunk; every other one builds on the chunk before it.
  isKey: boolean;
  codec: string;
  // The size of the page in the picture, which may have changed since.
  width: number;
  height: number;
}

const pageReadyWaitMs = 3_000;

// Pictures in, H.264 chunks out, one for each picture and in order. extension/tab-groups/encoder.js does the work.
export class VideoEncoderPage {
  readonly #page: HiddenPage;
  #isKeyWanted = true;

  static async open(
    page: HiddenPage,
    onChunk: (chunk: VideoChunk) => void,
    onFailed: (reason: string) => void,
  ): Promise<VideoEncoderPage> {
    page.on("Runtime.bindingCalled", ({ payload }) => {
      const message = JSON.parse(String(payload)) as VideoChunk | { error: string };
      if ("error" in message) onFailed(message.error);
      else onChunk(message);
    });
    await page.send("Runtime.enable");
    await page.send("Runtime.addBinding", { name: "patchromeChunk" });
    const deadlineMs = Date.now() + pageReadyWaitMs;
    while ((await page.evaluate("typeof patchromeEncode")) !== "function") {
      if (Date.now() > deadlineMs) throw new Error("the video page did not load");
      await sleep(30);
    }
    return new VideoEncoderPage(page);
  }

  private constructor(page: HiddenPage) {
    this.#page = page;
  }

  startOver(): void {
    this.#isKeyWanted = true;
  }

  async encode(jpegBase64: string, pageSize: { width: number; height: number }): Promise<void> {
    const isKeyWanted = this.#isKeyWanted;
    this.#isKeyWanted = false;
    await this.#page.evaluate(`patchromeEncode("${jpegBase64}", ${isKeyWanted}, ${JSON.stringify(pageSize)})`);
  }

  close(): Promise<void> {
    return this.#page.close();
  }
}
