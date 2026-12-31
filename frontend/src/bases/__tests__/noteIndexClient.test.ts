import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EXPRESSION_LIMIT_MS, LATE_MESSAGE_MS, noteIndexClient, START_LIMIT_MS } from "../noteIndexClient";
import type { NoteIndexRequest, NoteIndexResponse } from "../noteIndexProtocol";

class FakeWorker {
  static readonly started: FakeWorker[] = [];
  readonly requests: NoteIndexRequest[] = [];
  onerror: ((event: Partial<ErrorEvent>) => void) | null = null;
  onmessage: ((event: { data: NoteIndexResponse }) => void) | null = null;
  terminate = vi.fn();

  constructor() {
    FakeWorker.started.push(this);
  }

  postMessage(request: NoteIndexRequest): void {
    this.requests.push(request);
  }

  send(data: NoteIndexResponse): void {
    this.onmessage?.({ data });
  }

  get watched(): string[] {
    return this.requests.flatMap((request) => (request.type === "watch" ? [request.path] : []));
  }
}

beforeEach(() => {
  FakeWorker.started.length = 0;
  // The address of the worker script is relative to the page.
  vi.spyOn(window.location, "toString").mockReturnValue("http://localhost:3000/");
  vi.stubGlobal("Worker", FakeWorker);
});

afterEach(() => {
  noteIndexClient.stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("continues for all open documents after the worker stopped", () => {
  const watch = (path: string) => noteIndexClient.watch({ connectionId: "smb-1", path }, vi.fn());
  const stopWatching = [watch("Vault/A.md"), watch("Vault/B.md")];
  stopWatching.push(watch("Vault/Closed.md"));
  stopWatching.pop()?.();
  expect(FakeWorker.started).toHaveLength(1);
  expect(FakeWorker.started[0]?.watched).toEqual(["Vault/A.md", "Vault/B.md", "Vault/Closed.md"]);

  FakeWorker.started[0]?.onerror?.({ preventDefault: vi.fn(), message: "out of memory" });
  expect(noteIndexClient.getState({ connectionId: "smb-1", path: "Vault/A.md" }).problem).toBe("connection");
  expect(FakeWorker.started).toHaveLength(1);

  stopWatching.push(watch("Vault/C.md"));
  expect(FakeWorker.started).toHaveLength(2);
  expect(FakeWorker.started[1]?.requests[0]?.type).toBe("start");
  expect(FakeWorker.started[1]?.watched).toEqual(["Vault/A.md", "Vault/B.md", "Vault/C.md"]);
  for (const stop of stopWatching) stop();
});

const BASE = { connectionId: "smb-1", path: "Vault/Projects.base", text: "", locale: "en", update: "changed" as const, unsaved: [] };

function openBase() {
  const listener = { onResponse: vi.fn(), onStopped: vi.fn() };
  const baseId = noteIndexClient.addBase(listener);
  noteIndexClient.openBase(baseId, BASE);
  return { ...listener, baseId };
}

it("sends the answers of the worker only to the open base", () => {
  const first = openBase();
  const second = openBase();
  const [worker] = FakeWorker.started;
  expect(worker?.requests.map(({ type }) => type)).toEqual(["start", "open-base", "open-base"]);
  const response = { type: "base", scope: "Vault", views: [] } as const;
  worker?.send({ type: "base", baseId: second.baseId, response });
  expect(second.onResponse).toHaveBeenCalledExactlyOnceWith(response);
  expect(first.onResponse).not.toHaveBeenCalled();

  noteIndexClient.closeBase(second.baseId);
  noteIndexClient.postToBase(second.baseId, { type: "discard-cell", rowId: "A.md", columnId: "note.a" });
  worker?.send({ type: "base", baseId: second.baseId, response });
  expect(worker?.requests.at(-1)?.type).toBe("close-base");
  expect(second.onResponse).toHaveBeenCalledTimes(1);
});

it("stops the worker if an expression does not end, and continues for open documents", () => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const stopWatching = noteIndexClient.watch({ connectionId: "smb-1", path: "Vault/A.md" }, vi.fn());
    const base = openBase();
    const [worker] = FakeWorker.started;
    const evaluate = (expression: string | null) =>
      worker?.send({ type: "base", baseId: base.baseId, response: { type: "evaluating", expression } });
    evaluate("quick");
    vi.advanceTimersByTime(EXPRESSION_LIMIT_MS - 1);
    evaluate(null);
    vi.advanceTimersByTime(EXPRESSION_LIMIT_MS);
    expect(base.onStopped).not.toHaveBeenCalled();

    evaluate("endless");
    vi.advanceTimersByTime(EXPRESSION_LIMIT_MS * 2);
    expect(base.onStopped).toHaveBeenCalledExactlyOnceWith({ kind: "slow", expression: "endless" });
    expect(worker?.terminate).toHaveBeenCalled();
    expect(FakeWorker.started[1]?.watched).toEqual(["Vault/A.md"]);
    stopWatching();
  } finally {
    vi.useRealTimers();
  }
});

it("tells the base if the browser cannot start the worker", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.stubGlobal("Worker", function BrokenWorker() {
    throw new Error("not available");
  });
  expect(openBase().onStopped).toHaveBeenCalledExactlyOnceWith({ kind: "not-started" });
});

it("tells the base if the script of the worker cannot load", () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const base = openBase();
  FakeWorker.started[0]?.onerror?.({ preventDefault: vi.fn(), message: "" });
  expect(base.onStopped).toHaveBeenCalledExactlyOnceWith({ kind: "not-started" });
});

describe("a worker that never answers", () => {
  const NOTE = { connectionId: "smb-1", path: "Vault/A.md" };
  const findNote = () => noteIndexClient.query("find-known", { ...NOTE, target: "B", candidates: ["Vault/B.md"] });
  const reachLimit = () => vi.advanceTimersByTime(START_LIMIT_MS + LATE_MESSAGE_MS);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    // The next test must not start with a failure.
    FakeWorker.started.at(-1)?.send({ type: "ready" });
    vi.useRealTimers();
  });

  it("ends the wait of bases, questions, and tag suggestions", async () => {
    const stopWatching = noteIndexClient.watch(NOTE, vi.fn());
    const base = openBase();
    const question = findNote();
    vi.advanceTimersByTime(START_LIMIT_MS);
    expect(base.onStopped).not.toHaveBeenCalled();

    vi.advanceTimersByTime(LATE_MESSAGE_MS);
    expect(base.onStopped).toHaveBeenCalledExactlyOnceWith({ kind: "not-started" });
    await expect(question).resolves.toBeNull();
    expect(noteIndexClient.getState(NOTE)).toMatchObject({ phase: "ready", problem: "connection" });
    expect(FakeWorker.started[0]?.terminate).toHaveBeenCalled();
    // A worker that does not run must not start again without a request of the user.
    expect(FakeWorker.started).toHaveLength(1);

    const other = { ...NOTE, path: "Vault/Other.md" };
    const stopOther = noteIndexClient.watch(other, vi.fn());
    expect(noteIndexClient.getState(other).problem).toBe("connection");
    stopOther();
    stopWatching();
  });

  it("answers the next questions immediately, and uses the index again as soon as a worker runs", async () => {
    openBase();
    reachLimit();
    await expect(findNote()).resolves.toBeNull();
    await expect(findNote()).resolves.toBeNull();
    expect(FakeWorker.started).toHaveLength(2);

    const worker = FakeWorker.started[1];
    worker?.send({ type: "ready" });
    const question = findNote();
    const request = worker?.requests.at(-1);
    if (request?.type !== "find-known") throw new Error("The question did not arrive.");
    worker?.send({ type: "answer", requestId: request.requestId, answer: ["Vault/B.md"] });
    await expect(question).resolves.toEqual(["Vault/B.md"]);
  });

  it("gives a base that opens again the complete time", () => {
    openBase();
    reachLimit();
    const base = openBase();
    vi.advanceTimersByTime(START_LIMIT_MS);
    FakeWorker.started[1]?.send({ type: "ready" });
    reachLimit();
    expect(base.onStopped).not.toHaveBeenCalled();
  });
});
