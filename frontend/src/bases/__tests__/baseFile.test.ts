import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import apiService, { ExpiredEditLockError } from "../../services/api";
import { getBaseUrl, getBrowseSegment } from "../../services/backendRouter";
import { companionSession } from "../../services/companionSession";
import { FILE_REVISION_HEADER, FileChangedError } from "../../services/fileRevision";
import { createStorageBackedTestContentProviderRegistry } from "../../test/helpers";
import { server } from "../../test/mocks/server";
import { type BaseFileText, createBaseWriter, readBaseFile } from "../baseFile";

const PATH = "Vault/Projects.base";
const SAVED = "views:\n  - type: table\n    name: All\n";
const MINE = `${SAVED}    order: [file.name]\n`;
const THEIRS = SAVED.replace("All", "Everything");
const encode = (text: string) => new TextEncoder().encode(text);
/** A text with a byte that is not valid in UTF-8. */
const NOT_UTF8 = new Uint8Array([...encode(SAVED), 0xff]);

const registry = createStorageBackedTestContentProviderRegistry();

/** The file on the server. Each write makes a new version. */
let file: { content: string | Uint8Array<ArrayBuffer>; revision: number };
const changeFile = (content: string | Uint8Array<ArrayBuffer>) => {
  file = { content, revision: file.revision + 1 };
};
const serverError = (status: number) => Object.assign(new Error(`Status ${status}`), { isAxiosError: true, response: { status } });

beforeEach(() => {
  file = { content: SAVED, revision: 1 };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(apiService, "supportsEditLocks").mockReturnValue(true);
  vi.spyOn(apiService, "acquireEditLock").mockImplementation(async () => ({
    lock_id: "lock",
    lock_capability: "capability",
    operation_id: "operation",
    file_path: PATH,
    locked_by: "anna",
    locked_at: "2026-12-01T12:00:00Z",
    revision: String(file.revision),
  }));
  vi.spyOn(apiService, "releaseEditLock").mockResolvedValue();
  vi.spyOn(companionSession, "getSigningHeaders").mockResolvedValue({});
  vi.spyOn(apiService, "writeTextWithEditLock").mockImplementation(async (_connection, _path, text, _lock, options) => {
    if (options?.expectedRevision !== String(file.revision)) throw new FileChangedError(String(file.revision));
    changeFile(text);
    return { revision: String(file.revision) };
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

/** SMB connections and local drives use different requests. */
describe.each(["smb-1", "local-drive:c"])("a base on %s", (connectionId) => {
  const location = { connectionId, path: PATH };

  // The read uses a real request, because the decoding of the response decides if Sambee sees the bytes of the file.
  beforeEach(() => {
    server.use(
      http.get(`${getBaseUrl(connectionId)}/viewer/${getBrowseSegment(connectionId)}/file`, ({ request }) => {
        expect(new URL(request.url).searchParams.get("path")).toBe(PATH);
        const { content, revision } = file;
        return new HttpResponse(typeof content === "string" ? encode(content) : content, {
          headers: {
            "Content-Type": "application/octet-stream",
            [FILE_REVISION_HEADER]: String(revision),
            // Companion has another origin.
            "Access-Control-Allow-Origin": "*",
            "Access-Control-Expose-Headers": FILE_REVISION_HEADER,
          },
        });
      })
    );
  });

  const save = createBaseWriter(location, registry);
  const read = () => readBaseFile(location, registry);

  it("has a lock only while Sambee writes it", async () => {
    const known = await read();
    expect(known).toEqual({ text: SAVED, revision: "1", isUtf8: true });
    expect(apiService.acquireEditLock).not.toHaveBeenCalled();
    expect(await save(MINE, known)).toEqual({ status: "saved", revision: "2" });
    expect(file.content).toBe(MINE);
    const calls = [apiService.acquireEditLock, apiService.writeTextWithEditLock, apiService.releaseEditLock].map(
      (request) => vi.mocked(request).mock
    );
    expect(calls.map(({ calls: [first] }) => first?.slice(0, 2))).toEqual(calls.map(() => [connectionId, PATH]));
    const order = calls.map(({ invocationCallOrder }) => invocationCallOrder);
    expect(order.every((numbers) => numbers.length === 1)).toBe(true);
    expect(order.flat()).toEqual(order.flat().toSorted((a, b) => a - b));
  });

  it("keeps the changes of another program", async () => {
    const known = await read();
    changeFile(THEIRS);
    const result = await save(MINE, known);
    expect(result).toEqual({ status: "changed", current: { text: THEIRS, revision: "2", isUtf8: true } });
    expect(file.content).toBe(THEIRS);
    // The user decides to keep their version.
    expect(await save(MINE, (result as { current: BaseFileText }).current)).toEqual({ status: "saved", revision: "3" });
    expect(file.content).toBe(MINE);
    expect(apiService.releaseEditLock).toHaveBeenCalledTimes(2);
  });

  it("does not ask if another program touched only the time of the file", async () => {
    const known = await read();
    changeFile(SAVED);
    expect(await save(MINE, known)).toEqual({ status: "saved", revision: "3" });
  });

  it("keeps its byte order mark", async () => {
    changeFile(`\uFEFF${SAVED}`);
    const known = await read();
    expect(known).toEqual({ text: `\uFEFF${SAVED}`, revision: "2", isUtf8: true });
    expect(await save(`\uFEFF${MINE}`, known)).toEqual({ status: "saved", revision: "3" });
    expect(file.content).toBe(`\uFEFF${MINE}`);
  });

  it("can have another encoding, and then Sambee only shows it", async () => {
    const known = await read();
    changeFile(NOT_UTF8);
    expect(await read()).toEqual({ text: `${SAVED}\uFFFD`, revision: "2", isUtf8: false });
    expect(await save(MINE, known)).toEqual({ status: "failed", problem: { kind: "not-utf8" } });
    expect(file.content).toBe(NOT_UTF8);
    expect(apiService.releaseEditLock).toHaveBeenCalledOnce();
  });

  it("says why it cannot be read, although the error arrives in the format of the file", async () => {
    server.use(
      http.get(`${getBaseUrl(connectionId)}/viewer/${getBrowseSegment(connectionId)}/file`, () =>
        HttpResponse.json(
          { detail: { code: "file_not_found" } },
          { status: 404, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Expose-Headers": "Content-Type" } }
        )
      )
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(read()).rejects.toMatchObject({ failure: { kind: "missing" } });
  });

  it.each([
    [409, { kind: "locked" }],
    [403, { kind: "access-denied" }],
    [503, { kind: "connection" }],
  ])("is not written without a lock (%s)", async (status, problem) => {
    vi.mocked(apiService.acquireEditLock).mockRejectedValue(serverError(status));
    expect(await save(MINE, await read())).toEqual({ status: "failed", problem });
    expect(apiService.writeTextWithEditLock).not.toHaveBeenCalled();
    expect(apiService.releaseEditLock).not.toHaveBeenCalled();
  });

  it.each([
    ["the server refuses it", serverError(403), { kind: "access-denied" }],
    ["the connection ends", serverError(503), { kind: "connection" }],
    ["the server does not answer", serverError(504), { kind: "failed", message: expect.stringMatching(/timed out/) }],
    ["the lock expired", new ExpiredEditLockError(), { kind: "connection" }],
  ])("has its old content and no lock after %s", async (_name, error, problem) => {
    vi.mocked(apiService.writeTextWithEditLock).mockRejectedValueOnce(error);
    expect(await save(MINE, await read())).toEqual({ status: "failed", problem });
    expect(file.content).toBe(SAVED);
    expect(apiService.releaseEditLock).toHaveBeenCalledOnce();
  });

  it("is saved also if the lock cannot be released", async () => {
    vi.mocked(apiService.releaseEditLock).mockRejectedValue(serverError(503));
    expect(await save(MINE, await read())).toMatchObject({ status: "saved" });
  });
});
