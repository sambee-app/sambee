import { CellSaveQueue } from "../cellSaveQueue";
import type { BaseResponse } from "../protocol";
import { GeneratedBase, type PreviewRequest, type SaveMode } from "./generatedBase";

/** A save on the demo share takes about 30 ms. */
const SAVE_MS = { normal: 30, slow: 2_000, failing: 300 } as const satisfies Record<SaveMode, number>;
const PROGRESS_STEPS = 20;

let options = { rows: 0, readingSeconds: 0 };
let base: GeneratedBase | null = null;
let saveMode: SaveMode = "normal";
/** Requests run one after another. They only need the memory, so they do not wait for saves. */
let queue = Promise.resolve();

const send = (response: BaseResponse) => postMessage(response);
const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

const saves = new CellSaveQueue(
  async () => {
    const mode = saveMode;
    await wait(SAVE_MS[mode]);
    if (mode === "failing") throw new Error("Preview: simulated failure");
  },
  (requestIds, saved) => send({ type: saved ? "cell-saved" : "cell-save-failed", requestIds })
);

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
    case "preview-saves":
      saveMode = request.mode;
      return;
    case "edit-cell": {
      const changed = base?.edit(request.rowId, request.columnId, request.value);
      if (!changed) throw new Error("The edited cell does not exist.");
      send({ type: "cell-changed", requestId: request.requestId, ...changed });
      saves.add(request);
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
