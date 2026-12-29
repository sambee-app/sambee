import type { BaseResponse } from "../protocol";
import { GeneratedBase, type PreviewRequest } from "./generatedBase";

const SAVE_DELAY_MS = 500;
const PROGRESS_STEPS = 20;

let options = { rows: 0, readingSeconds: 0 };
let base: GeneratedBase | null = null;
/** Runs one request after another, as the real worker does for cell edits. */
let queue = Promise.resolve();

const send = (response: BaseResponse) => postMessage(response);
const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

async function handle(request: PreviewRequest): Promise<void> {
  switch (request.type) {
    case "preview-options":
      options = request;
      return;
    case "open":
      for (let step = 1; options.readingSeconds > 0 && step <= PROGRESS_STEPS; step += 1) {
        send({ type: "progress", read: Math.round((options.rows * step) / PROGRESS_STEPS), total: options.rows });
        await wait((options.readingSeconds * 1_000) / PROGRESS_STEPS);
      }
      base = new GeneratedBase(options.rows, request.locale);
      send(base.base);
      return;
    case "query":
      if (base) send({ type: "result", requestId: request.requestId, result: base.run(request.query, request.revision) });
      return;
    case "refresh":
    case "preview-change": {
      const result = base?.changeRows();
      if (!result) throw new Error("There is no open base to refresh.");
      send({ type: "result", requestId: null, result });
      return;
    }
    case "edit-cell": {
      await wait(SAVE_DELAY_MS);
      const saved = base?.edit(request.rowId, request.columnId, request.value);
      if (saved) send({ type: "cell-saved", requestId: request.requestId, ...saved });
    }
  }
}

self.onmessage = ({ data }: MessageEvent<PreviewRequest>) => {
  queue = queue
    .then(() => handle(data))
    .catch((error: unknown) => {
      // A rejected queue would ignore all later requests.
      console.error("Preview: request failed", data.type, error);
      send({ type: "failed" });
    });
};
