import { isLocalDrive } from "../services/localDriveIds";
import { BaseSession } from "./baseSession";
import { NoteCache } from "./noteCache";
import { NoteIndex } from "./noteIndex";
import type { NoteIndexQuery, NoteIndexRequest, NoteIndexResponse } from "./noteIndexProtocol";
import { NoteScanError, type NoteSource } from "./noteScan";

const send = (response: NoteIndexResponse) => postMessage(response);
const logError = (message: string, error: unknown) =>
  send({ type: "log", message, detail: error instanceof Error ? error.message : String(error) });

type OpenBaseRequest = Extract<NoteIndexRequest, { type: "open-base" }>;
type Prepared = Extract<NoteIndexRequest, { type: "prepared" }>["request"];
const preparing = new Map<number, (request: Prepared) => void>();
let lastPrepareId = 0;
let index: NoteIndex | null = null;
/** Open bases. They use the same numbers as the watches of the index. */
const bases = new Map<number, { connectionId: string; session: BaseSession }>();

function createSource(connectionId: string): NoteSource {
  return {
    local: isLocalDrive(connectionId),
    prepare: async (route) => {
      lastPrepareId += 1;
      const prepareId = lastPrepareId;
      const request = await new Promise<Prepared>((resolve) => {
        preparing.set(prepareId, resolve);
        send({ type: "prepare", prepareId, connectionId, route });
      });
      if (!request) throw new NoteScanError(isLocalDrive(connectionId) ? "companion-unavailable" : "connection");
      return request;
    },
  };
}

function answer(target: NoteIndex, query: NoteIndexQuery): Promise<unknown> {
  switch (query.type) {
    case "find-known":
      return target.findKnown(query);
    case "find-linked":
      return target.findLinked(query);
    case "suggest-files":
      return target.suggestFiles(query);
    case "suggest-base-files":
      return Promise.resolve(bases.get(query.baseId)?.session.suggestFiles(query.rowId, query.text) ?? null);
    case "base-property-names":
      return Promise.resolve(bases.get(query.baseId)?.session.propertyNames() ?? null);
  }
}

/** An error in one base must not stop the update of the notes. The page must not wait for an answer after an error. */
function runForBase(baseId: number, action: () => void): void {
  try {
    action();
  } catch (error) {
    logError("A base could not be shown.", error);
    send({ type: "base", baseId, response: { type: "evaluating", expression: null } });
    send({ type: "base", baseId, response: { type: "failed", requestId: null, problem: { kind: "stopped" } } });
  }
}

function openBase(target: NoteIndex, { baseId, connectionId, path, text, locale, update, unsaved }: OpenBaseRequest): Promise<void> {
  let base = bases.get(baseId);
  if (!base) {
    base = {
      connectionId,
      session: new BaseSession({ id: baseId, path, locale, send: (response) => send({ type: "base", baseId, response }) }),
    };
    bases.set(baseId, base);
    base.session.restoreUnsaved(unsaved);
  }
  const { session } = base;
  runForBase(baseId, () => session.setText(text));
  if (update === "none") return Promise.resolve();
  return target.updateForBase(baseId, { connectionId, path }, { rebuild: update === "all" });
}

async function handle(request: NoteIndexRequest): Promise<void> {
  if (request.type === "start") {
    index = new NoteIndex({
      account: request.account,
      cache: new NoteCache((error) => logError("The browser cannot store note data. Notes are read again after each start.", error)),
      createSource,
      onState: (watchId, state, scope) => {
        const base = bases.get(watchId);
        if (base) runForBase(watchId, () => base.session.setNotes(state, scope));
        else send({ type: "state", watchId, state });
      },
      onError: logError,
    });
    send({ type: "ready" });
    return;
  }
  if (!index) throw new Error("The note index has not started.");
  switch (request.type) {
    case "watch":
      return index.watch(request.watchId, request);
    case "unwatch":
      return index.unwatch(request.watchId);
    case "note-changed":
      // Without the note, a base keeps the value that it saved. The next update corrects it.
      if (!(await index.noteChanged(request))) return;
      for (const [baseId, { connectionId, session }] of bases) {
        if (connectionId === request.connectionId) runForBase(baseId, () => session.noteRead(request.path));
      }
      return;
    case "open-base":
      return openBase(index, request);
    case "base":
      runForBase(request.baseId, () => bases.get(request.baseId)?.session.handle(request.request));
      return;
    case "close-base":
      bases.delete(request.baseId);
      index.unwatch(request.baseId);
      return;
    case "prepared":
      preparing.get(request.prepareId)?.(request.request);
      preparing.delete(request.prepareId);
      return;
    default: {
      let result: unknown = null;
      try {
        result = await answer(index, request);
      } finally {
        // The page waits for an answer to each question, also after an error.
        send({ type: "answer", requestId: request.requestId, answer: result });
      }
    }
  }
}

self.onmessage = ({ data }: MessageEvent<NoteIndexRequest>) => {
  handle(data).catch((error: unknown) => logError(`The note index could not process "${data.type}".`, error));
};
