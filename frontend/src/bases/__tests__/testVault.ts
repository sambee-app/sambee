import type { ContentEditStartResult, ContentProvider } from "../../pages/FileBrowser/contentProviders";
import { FileChangedError } from "../../services/fileRevision";
import { createFakeContentProviderRegistry } from "../../test/helpers";
import { BaseSession } from "../baseSession";
import type { NoteRecord } from "../noteCache";
import type { NoteScope } from "../noteIndex";
import type { BaseListener, noteIndexClient } from "../noteIndexClient";
import type { NoteLocation, OpenBase } from "../noteIndexProtocol";
import { EMPTY_NOTE_INDEX, type NoteIndexState } from "../noteIndexState";
import { NOTHING_SKIPPED } from "../noteScan";
import { parseNote } from "../notes/noteParser";

/**
 * A vault in memory, and the background process of the bases in the same thread. All other code of a base is the real one.
 * So a test can change a base and its notes like a user, and then look at the files.
 *
 * Use it with `vi.mock("…/noteIndexClient", async () => ({ noteIndexClient: (await import("…/testVault")).testNoteIndex }))`.
 */

const READY: NoteIndexState = { ...EMPTY_NOTE_INDEX, phase: "ready" };
const encode = (text: string) => new TextEncoder().encode(text);

class TestVault {
  private files = new Map<string, { bytes: Uint8Array<ArrayBuffer>; revision: number }>();
  /** All writes of Sambee, in their order. */
  readonly writes: string[] = [];
  /** Files that are open for editing in another place. */
  readonly locked = new Set<string>();

  /** Starts a new test with these files. */
  reset(files: Readonly<Record<string, string | Uint8Array<ArrayBuffer>>>): void {
    this.files.clear();
    this.writes.length = 0;
    this.locked.clear();
    for (const [path, content] of Object.entries(files)) this.write(path, content);
  }

  /** Another program writes a file. */
  write(path: string, content: string | Uint8Array<ArrayBuffer>): void {
    const bytes = typeof content === "string" ? encode(content) : content;
    this.files.set(path, { bytes, revision: (this.files.get(path)?.revision ?? 0) + 1 });
  }

  text(path: string): string {
    return new TextDecoder().decode(this.find(path).bytes);
  }

  private find(path: string) {
    const file = this.files.get(path);
    if (!file) throw { isAxiosError: true, response: { status: 404, data: { code: "file_not_found" } } };
    return file;
  }

  private async beginEdit(path: string): Promise<ContentEditStartResult> {
    if (this.locked.has(path)) return { kind: "locked" };
    return {
      kind: "acquired",
      session: {
        revision: null,
        heartbeat: async () => {},
        release: async () => {},
        writeText: async (text, options) => {
          if (options?.expectedRevision !== String(this.find(path).revision)) throw new FileChangedError();
          this.writes.push(path);
          this.write(path, text);
          return { revision: String(this.find(path).revision) };
        },
      },
    };
  }

  /** What the background process knows about the files. */
  scope(): NoteScope {
    const files = [...this.files].map(([path, { bytes, revision }]) => {
      const facts = { size: bytes.length, created: null, modified: `2026-12-01T10:00:0${revision}Z` };
      return { path, ...facts };
    });
    const notes = files.filter(({ path }) => path.endsWith(".md"));
    return {
      identity: { account: "anna", connectionId: "smb-1", path: "" },
      files: new Map(files.map(({ path, ...facts }) => [path, facts])),
      records: new Map(notes.map((file): [string, NoteRecord] => [file.path, { ...file, note: parseNote(this.text(file.path)) }])),
      skipped: NOTHING_SKIPPED,
      updatedAt: 0,
    };
  }

  readonly registry = createFakeContentProviderRegistry([
    {
      id: "physical",
      read: async ({ path }, _request, options) => {
        const { bytes, revision } = this.find(path);
        options?.onRevision?.(String(revision));
        return new Blob([bytes]);
      },
      beginEdit: ({ path }) => this.beginEdit(path),
    } as Pick<ContentProvider, "id" | "read" | "beginEdit"> as ContentProvider,
  ]);
}

export const testVault = new TestVault();

type Client = Pick<
  typeof noteIndexClient,
  "addBase" | "openBase" | "postToBase" | "closeBase" | "noteChanged" | "restartIfSilent" | "query"
>;

class TestNoteIndex implements Client {
  private lastId = 0;
  private readonly listeners = new Map<number, BaseListener>();
  private readonly sessions = new Map<number, BaseSession>();

  addBase(listener: BaseListener): number {
    this.lastId += 1;
    this.listeners.set(this.lastId, listener);
    return this.lastId;
  }

  openBase(baseId: number, { path, locale, text, update, unsaved }: OpenBase): void {
    let session = this.sessions.get(baseId);
    if (!session) {
      session = new BaseSession({
        id: baseId,
        path,
        locale,
        send: (message) => {
          if (message.type !== "evaluating") this.listeners.get(baseId)?.onResponse(message);
        },
      });
      session.restoreUnsaved(unsaved);
      this.sessions.set(baseId, session);
    }
    session.setText(text);
    if (update !== "none") this.updateNotes(session);
  }

  postToBase(baseId: number, request: Parameters<Client["postToBase"]>[1]): void {
    this.sessions.get(baseId)?.handle(request);
  }

  closeBase(baseId: number): void {
    this.listeners.delete(baseId);
    this.sessions.delete(baseId);
  }

  noteChanged({ path }: NoteLocation): void {
    for (const session of this.sessions.values()) {
      session.setNotes(READY, testVault.scope());
      session.noteRead(path);
    }
  }

  restartIfSilent(): void {}

  query: Client["query"] = async (type, request) => {
    if (type !== "base-property-names" || !("baseId" in request)) return null;
    return (this.sessions.get(request.baseId)?.propertyNames() ?? null) as never;
  };

  private updateNotes(session: BaseSession): void {
    session.setNotes({ ...READY, phase: "reading" }, testVault.scope());
    session.setNotes(READY, testVault.scope());
  }
}

export const testNoteIndex = new TestNoteIndex();
