import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ContentEditStartResult, ContentProviderRegistry } from "../../pages/FileBrowser/contentProviders";
import { FileChangedError } from "../../services/fileRevision";
import { createPropertyWriter, type PropertyWrite } from "../writeNoteProperty";

const NOTE = "\uFEFF---\r\ntitle: 'A'\r\nstatus: Open # why\r\n---\r\nText\r\n";

let file: { bytes: Uint8Array<ArrayBuffer>; revision: string } | null;
let start: ContentEditStartResult["kind"];
let events: string[];
/** Another program can change the file before a write. */
let beforeWrite: (() => void) | null;

const encode = (text: string) => new TextEncoder().encode(text);
const content = () => new TextDecoder("utf-8", { ignoreBOM: true }).decode(file?.bytes);

const registry = {
  get: () => ({
    read: async (_item: unknown, _request: unknown, options: { onRevision: (revision: string) => void }) => {
      events.push("read");
      if (!file) throw { isAxiosError: true, response: { status: 404, data: { code: "file_not_found" } } };
      options.onRevision(file.revision);
      return new Blob([file.bytes]);
    },
    beginEdit: async () => {
      events.push("lock");
      if (start !== "acquired") return { kind: start };
      return {
        kind: start,
        session: {
          revision: null,
          heartbeat: vi.fn(),
          writeText: async (text: string, { expectedRevision }: { expectedRevision: string }) => {
            beforeWrite?.();
            beforeWrite = null;
            if (file?.revision !== expectedRevision) throw new FileChangedError();
            events.push("write");
            file = { bytes: encode(text), revision: `${file.revision}+` };
            return { revision: file.revision };
          },
          release: async () => {
            events.push("release");
          },
        },
      };
    },
  }),
} as unknown as ContentProviderRegistry;

const write = (change: Partial<PropertyWrite> = {}) =>
  createPropertyWriter(
    "smb-1",
    registry
  )({ path: "A.md", name: "status", value: "Done", expected: "Open", replace: false, restore: null, ...change });

beforeEach(() => {
  file = { bytes: encode(NOTE), revision: "1" };
  start = "acquired";
  events = [];
  beforeWrite = null;
});

it("changes only the value, with the lock, and keeps the byte order mark and the line breaks", async () => {
  expect(await write()).toEqual({
    status: "saved",
    replaced: "Open",
    original: { places: [{ lines: "status: Open # why", value: "Open" }], block: true },
  });
  expect(content()).toBe(NOTE.replace("Open", "Done"));
  expect(events).toEqual(["lock", "read", "write", "release"]);
});

it("restores the original text", async () => {
  const result = await write({ value: null });
  if (result.status !== "saved") throw new Error("Not saved");
  expect(content()).toContain("status: # why");
  await write({ value: "Open", expected: null, restore: result.original });
  expect(content()).toBe(NOTE);
});

it("changes all places with the property, and restores them", async () => {
  const note = "---\nStatus: 'first' # 1\nx: 1\nstatus: second\n---\n";
  file = { bytes: encode(note), revision: "1" };
  const result = await write({ expected: "first" });
  if (result.status !== "saved") throw new Error("Not saved");
  expect(content()).toBe("---\nStatus: Done # 1\nx: 1\nstatus: Done\n---\n");
  await write({ value: result.replaced, expected: "Done", restore: result.original });
  expect(content()).toBe(note);
});

it("does not replace a value that another program changed", async () => {
  expect(await write({ expected: "Planned" })).toEqual({ status: "failed", problem: { kind: "changed", value: "Open" } });
  expect(events).toEqual(["lock", "read", "release"]);
  expect(await write({ expected: "Planned", replace: true })).toMatchObject({ status: "saved", replaced: "Open" });
});

it("does not write if the note already has the value", async () => {
  expect(await write({ value: "Open", expected: "Planned" })).toMatchObject({ status: "saved" });
  expect(events).not.toContain("write");
});

it("reads the note again if another program changed something else", async () => {
  beforeWrite = () => {
    file = { bytes: encode(NOTE.replace("Text", "New text")), revision: "2" };
  };
  expect(await write()).toMatchObject({ status: "saved" });
  expect(content()).toBe(NOTE.replace("Text", "New text").replace("Open", "Done"));
});

it("finds a change of the same property between reading and writing", async () => {
  beforeWrite = () => {
    file = { bytes: encode(NOTE.replace("Open", "Later")), revision: "2" };
  };
  expect(await write()).toEqual({ status: "failed", problem: { kind: "changed", value: "Later" } });
});

describe("if another program changes the note before each attempt", () => {
  /** Changes the note again and again. `last` describes the change before the third attempt. */
  function changeAgainAndAgain(last: (text: string) => string) {
    let number = 0;
    const change = () => {
      number += 1;
      const text = NOTE.replace("Text", `Text ${number}`);
      file = { bytes: encode(number < 3 ? text : last(text)), revision: `other ${number}` };
      queueMicrotask(() => {
        beforeWrite = change;
      });
    };
    beforeWrite = change;
  }

  it("asks the user to try again later", async () => {
    changeAgainAndAgain((text) => text);
    expect(await write()).toEqual({ status: "failed", problem: { kind: "conflict" } });
    expect(content()).toBe(NOTE.replace("Text", "Text 3"));
    expect(events).toEqual(["lock", "read", "read", "read", "read", "release"]);
  });

  it("reports the last change if it concerns the same property", async () => {
    changeAgainAndAgain((text) => text.replace("Open", "Later"));
    expect(await write()).toEqual({ status: "failed", problem: { kind: "changed", value: "Later" } });
  });
});

it.each([
  ["locked", "locked"],
  ["permission-denied", "access-denied"],
  ["read-only", "access-denied"],
  ["unavailable", "connection"],
] as const)("reports why the lock is not available: %s", async (kind, problem) => {
  start = kind;
  expect(await write()).toEqual({ status: "failed", problem: { kind: problem } });
  expect(content()).toBe(NOTE);
});

it("does not create a deleted note again", async () => {
  file = null;
  expect(await write()).toEqual({ status: "failed", problem: { kind: "missing" } });
});

it.each([
  ["invalid YAML", encode("---\nstatus: [\n---\n")],
  ["a note in another encoding", new Uint8Array([0xff, 0xfe, 0x41])],
])("does not change %s", async (_name, bytes) => {
  file = { bytes, revision: "1" };
  expect(await write()).toEqual({ status: "failed", problem: { kind: "layout" } });
  expect(events).toEqual(["lock", "read", "release"]);
});
