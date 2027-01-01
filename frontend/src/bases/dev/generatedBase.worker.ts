import { CellSaves } from "../cellSaves";
import { AUTOMATIC_CHECK } from "../checkPause";
import type { BaseProblem, BaseResponse } from "../protocol";
import { createStatus, GeneratedBase, PREVIEW_BASE, type PreviewRequest, type PreviewResponse, type SaveMode } from "./generatedBase";

/** A save on the demo share takes about 30 ms. */
const SAVE_MS = { normal: 30, slow: 1_500, locked: 300, changed: 300 } as const satisfies Record<SaveMode, number>;
const PROGRESS_STEPS = 20;
const STOPPED: BaseProblem = { kind: "stopped" };

let options = { rows: 0, readingSeconds: 0, locale: "en" };
let base: GeneratedBase | null = null;
let baseText = PREVIEW_BASE;
let saveMode: SaveMode = "normal";
/** Requests run one after another. They only need the memory, so they do not wait for saves. */
let queue = Promise.resolve();

const send = (response: PreviewResponse) => postMessage(response);
const wait = (milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
/** With a slow first reading, the preview also shows the button for slow folders. */
const sendStatus = (read: number, complete: boolean) => {
  const checkPause = options.readingSeconds > 0 ? null : AUTOMATIC_CHECK.MIN_PAUSE_MS;
  send({ type: "status", status: createStatus(options.rows, read, complete, checkPause) });
};

const saves = new CellSaves({
  write: async ({ expected, replace }) => {
    const mode = saveMode;
    await wait(SAVE_MS[mode]);
    if (mode === "locked") return { status: "failed", problem: { kind: "locked" } };
    if (mode === "changed" && !replace) return { status: "failed", problem: { kind: "changed", value: "Changed" } };
    return { status: "saved", replaced: expected, original: null };
  },
  onSaved: ({ requestIds, ...cell }) => {
    base?.saved(cell);
    send({ type: "cell-saved", requestIds });
  },
  onFailed: ({ requestIds, problem }) =>
    send({
      type: "cell-save-failed",
      requestIds,
      problem: problem.kind === "changed" ? { kind: "changed", value: { type: "text", value: String(problem.value) } } : problem,
    }),
});

/** The generated base saves nothing, so the queue gets only the order of the edits. */
function save(response: Extract<BaseResponse, { type: "cell-changed" }> | null | undefined): void {
  if (!response) throw new Error("The edited cell does not exist.");
  send(response);
  const { requestId, rowId, columnId } = response;
  if (requestId !== null) saves.add({ requestId, rowId, columnId, name: columnId, value: null, previous: null, outdated: false });
}

async function handle(request: PreviewRequest): Promise<void> {
  switch (request.type) {
    case "preview-options":
      options = request;
      return;
    case "open":
      if (!base) {
        for (let step = 1; options.readingSeconds > 0 && step <= PROGRESS_STEPS; step += 1) {
          sendStatus(Math.round((options.rows * step) / PROGRESS_STEPS), false);
          await wait((options.readingSeconds * 1_000) / PROGRESS_STEPS);
        }
        base = new GeneratedBase(options.rows, options.locale);
        base.setText(baseText);
      }
      send(base.base);
      sendStatus(options.rows, true);
      return;
    case "show-draft":
      baseText = request.text;
      base?.setText(baseText);
      if (base) send(base.base);
      return;
    case "query":
      if (base) send({ type: "result", requestId: request.requestId, result: base.run(request.query, request.revision) });
      return;
    case "check":
      sendStatus(options.rows, true);
      return;
    case "refresh":
    case "rebuild":
    case "preview-change": {
      const result = base?.changeRows();
      if (!result) throw new Error("There is no open base to refresh.");
      send({ type: "result", requestId: null, result });
      return;
    }
    case "preview-saves":
      saveMode = request.mode;
      return;
    case "preview-files":
      send({ type: "preview-files", searchId: request.searchId, files: base?.suggestFiles(request.text) ?? [] });
      return;
    case "edit-cell":
      save(base?.edit(request.requestId, request, request.value));
      return;
    case "undo-cell":
      save(base?.undo(request.requestId, request.undoOf, request));
      return;
    case "retry-cell":
      saves.retry(request, request);
      return;
    case "discard-cell":
      saves.discard(request);
      save(base?.discard(request));
  }
}

self.onmessage = ({ data }: MessageEvent<PreviewRequest>) => {
  queue = queue
    .then(() => handle(data))
    .catch((error: unknown) => {
      // A rejected queue would ignore all later requests.
      console.error("Preview: request failed", data.type, error);
      send({ type: "failed", requestId: null, problem: STOPPED });
    });
};
