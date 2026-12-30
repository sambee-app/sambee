import { expect, it, type Mock, vi } from "vitest";
import type { ContentEditSession } from "../../../pages/FileBrowser/contentProviders";
import { FileChangedError } from "../../../services/fileRevision";
import { saveUnlessChanged, type VersionedText } from "../saveUnlessChanged";

const missing = () =>
  Object.assign(new Error("missing"), { isAxiosError: true, response: { status: 404, data: { detail: { code: "item_not_found" } } } });

const succeeds = () => vi.fn().mockResolvedValue({ revision: "saved" });

function save({ revision, file, write = succeeds() }: { revision: string | null; file: VersionedText | Error; write?: Mock }) {
  const read = vi.fn(async () => {
    if (file instanceof Error) throw file;
    return file;
  });
  const result = saveUnlessChanged({
    session: { writeText: write } as unknown as ContentEditSession,
    path: "docs/a.md",
    text: "mine",
    known: { text: "old", revision },
    read,
  });
  return { result, write, read };
}

it("does not read the file again if its version is known", async () => {
  const { result, read, write } = save({ revision: "1", file: { text: "theirs", revision: "2" } });
  expect(await result).toEqual({ status: "saved", revision: "saved" });
  expect(read).not.toHaveBeenCalled();
  expect(write).toHaveBeenCalledWith("mine", expect.objectContaining({ expectedRevision: "1" }));
});

it("does not overwrite the text of another program if the version is unknown", async () => {
  const current = { text: "theirs", revision: "2" };
  const { result, write } = save({ revision: null, file: current });
  expect(await result).toEqual({ status: "changed", current });
  expect(write).not.toHaveBeenCalled();
});

it.each([
  ["with the version of the compared text", { text: "old", revision: "2" }, "2"],
  ["if no version is available", { text: "old", revision: null }, null],
  ["if the file was deleted", missing(), null],
])("saves after an unknown version %s", async (_name, file, expectedRevision) => {
  const { result, write } = save({ revision: null, file });
  expect(await result).toEqual({ status: "saved", revision: "saved" });
  expect(write).toHaveBeenCalledWith("mine", expect.objectContaining({ expectedRevision }));
});

it("does not save if the text cannot be compared", async () => {
  const { result, write } = save({ revision: null, file: new Error("offline") });
  await expect(result).rejects.toThrow("offline");
  expect(write).not.toHaveBeenCalled();
});

it("saves again if only the time of the file is different, and stops at a real change", async () => {
  const write = vi.fn().mockRejectedValueOnce(new FileChangedError("2")).mockResolvedValue({ revision: "3" });
  const touched = save({ revision: "1", file: { text: "old", revision: null }, write });
  expect(await touched.result).toEqual({ status: "saved", revision: "3" });
  expect(write).toHaveBeenLastCalledWith("mine", expect.objectContaining({ expectedRevision: "2" }));

  const refused = vi.fn().mockRejectedValue(new FileChangedError("2"));
  const changed = save({ revision: "1", file: { text: "theirs", revision: "2" }, write: refused });
  expect(await changed.result).toMatchObject({ status: "changed" });
  expect(refused).toHaveBeenCalledOnce();
});
