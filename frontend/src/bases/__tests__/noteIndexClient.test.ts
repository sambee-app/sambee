import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { noteIndexClient } from "../noteIndexClient";
import type { NoteIndexRequest } from "../noteIndexProtocol";

class FakeWorker {
  static readonly started: FakeWorker[] = [];
  readonly requests: NoteIndexRequest[] = [];
  onerror: ((event: Partial<ErrorEvent>) => void) | null = null;
  terminate = vi.fn();

  constructor() {
    FakeWorker.started.push(this);
  }

  postMessage(request: NoteIndexRequest): void {
    this.requests.push(request);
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
