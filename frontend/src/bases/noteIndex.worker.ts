import { isLocalDrive } from "../services/localDriveIds";
import { NoteCache } from "./noteCache";
import { NoteIndex } from "./noteIndex";
import type { NoteIndexQuery, NoteIndexRequest, NoteIndexResponse } from "./noteIndexProtocol";
import { NoteScanError, type NoteSource } from "./noteScan";

const send = (response: NoteIndexResponse) => postMessage(response);
const logError = (message: string, error: unknown) =>
  send({ type: "log", message, detail: error instanceof Error ? error.message : String(error) });

type Prepared = Extract<NoteIndexRequest, { type: "prepared" }>["request"];
const preparing = new Map<number, (request: Prepared) => void>();
let lastPrepareId = 0;
let index: NoteIndex | null = null;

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
  }
}

async function handle(request: NoteIndexRequest): Promise<void> {
  if (request.type === "start") {
    index = new NoteIndex({
      account: request.account,
      cache: new NoteCache((error) => logError("The browser cannot store note data. Notes are read again after each start.", error)),
      createSource,
      onState: (watchId, state) => send({ type: "state", watchId, state }),
      onError: logError,
    });
    return;
  }
  if (!index) throw new Error("The note index has not started.");
  switch (request.type) {
    case "watch":
      return index.watch(request.watchId, request);
    case "unwatch":
      return index.unwatch(request.watchId);
    case "saved":
      return index.noteSaved(request);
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
