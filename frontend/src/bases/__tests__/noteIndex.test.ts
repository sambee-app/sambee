import "fake-indexeddb/auto";
import { IDBFactory } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contract from "../../../../shared/note-scan/contract.json";
import { NoteCache, UNUSED_SCOPE_DAYS } from "../noteCache";
import { LIST_REUSE_MS, NoteIndex, type NoteScope, SUGGESTION_LIST_MAX_AGE_MS } from "../noteIndex";
import type { NoteIndexProblem, NoteIndexState } from "../noteIndexState";

const CONNECTION = "smb-1";
const NOTE = { connectionId: CONNECTION, path: "Vault/A.md" };
const DAY_MS = 86_400_000;
/** After this time, a rebuild has its list and waits for the other request. */
const REBUILD_WAIT_MS = 50;
/** The parser fails for a note with this text. */
const BROKEN_TEXT = "#broken";
/** What a document or a base shows without access. */
const HIDDEN = { problem: "access-lost", tags: 0, notes: null };

vi.mock("../notes/noteParser", async (importOriginal) => {
  const original = await importOriginal<typeof import("../notes/noteParser")>();
  const parseNote = (text: string) => {
    if (text === BROKEN_TEXT) throw new RangeError("Maximum call stack size exceeded");
    return original.parseNote(text);
  };
  return { ...original, parseNote };
});

/** A server with one vault. It answers like the backend and records all requests. */
class FakeServer {
  readonly files = new Map<string, { text: string; modified: string }>();
  readonly requests: { route: string; paths: string[] }[] = [];
  listEnd: string = "complete";
  readEnd: string = "complete";
  readErrors = new Map<string, string>();
  status = 200;
  body: object = {};
  beforeRead: () => Promise<void> | void = () => {};
  vault = "Vault";
  cutRead = false;
  /** The list has to wait for another request. */
  waits = false;
  beforeList: () => void = () => {};
  /** More fields of the last record of a list. */
  end: object = {};

  write(path: string, text: string, modified = `${this.files.size}-${text}`): void {
    this.files.set(path, { text, modified });
  }

  fetch = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.status !== 200) return Response.json(this.body, { status: this.status });
    const request = JSON.parse(String(init?.body)) as { path?: string; paths?: string[]; require_vault?: boolean };
    const route = String(url).includes("note-list") ? "list" : "read";
    this.requests.push({ route, paths: request.paths ?? [] });
    if (route === "read") await this.beforeRead();
    else this.beforeList();
    const records = route === "list" ? this.list(request.path ?? "", request.require_vault ?? true) : this.read(request.paths ?? []);
    return new Response(records.map((record) => `${JSON.stringify(record)}\n`).join(""));
  };

  get readPaths(): string[][] {
    return this.requests.filter(({ route }) => route === "read").map(({ paths }) => paths);
  }

  private facts(path: string) {
    const file = this.files.get(path);
    return { path, size: file?.text.length ?? 0, created_at: null, modified_at: file?.modified ?? null };
  }

  private list(path: string, requireVault: boolean): object[] {
    const vault = path.startsWith(`${this.vault}/`);
    if (!vault && requireVault) return [{ type: "end", reason: "no_vault" }];
    const scope = vault ? this.vault : path.slice(0, path.lastIndexOf("/"));
    const files = [...this.files.keys()].filter((file) => vault || file.startsWith(`${scope}/`));
    return [
      ...(this.waits ? [{ type: "waiting" }] : []),
      { type: "scope", version: contract.version, path: scope, vault },
      { type: "files", files: files.map((file) => this.facts(file)) },
      { type: "end", reason: this.listEnd, ...this.end },
    ];
  }

  private read(paths: string[]): object[] {
    const records = paths.map((path) => {
      const error = this.readErrors.get(path) ?? (this.files.has(path) ? null : "not_found");
      return error ? { type: "note_error", path, error } : { type: "note", text: this.files.get(path)?.text, ...this.facts(path) };
    });
    return this.cutRead ? records.slice(0, 1) : [...records, { type: "end", reason: this.readEnd }];
  }
}

let server: FakeServer;
let now: number;

function createIndex(account = "anna", errors: unknown[] | null = null) {
  const states: NoteIndexState[] = [];
  const scopes: (NoteScope | null)[] = [];
  /** What each watch got last. */
  const shown = new Map<number, { problem: NoteIndexProblem | null; tags: number; notes: number | null }>();
  const index = new NoteIndex({
    account,
    cache: new NoteCache((error) => {
      throw error;
    }),
    createSource: (connectionId) => ({
      local: connectionId.startsWith("local-drive:"),
      prepare: async (route) => ({ url: `https://test/${route}`, headers: {} }),
    }),
    onState: (watchId, state, scope) => {
      states.push(state);
      scopes.push(scope);
      shown.set(watchId, { problem: state.problem, tags: state.tags.length, notes: scope?.records.size ?? null });
    },
    onError: (_message, error) => {
      if (!errors) throw error;
      errors.push(error);
    },
    now: () => now,
  });
  const tags = () => states.at(-1)?.tags.map(({ tag, count }) => `${tag}:${count}`);
  return { index, states, shown, scope: () => scopes.at(-1) ?? null, tags };
}

beforeEach(() => {
  globalThis.indexedDB = new IDBFactory();
  server = new FakeServer();
  now = 0;
  server.write("Vault/A.md", "#web #design");
  server.write("Vault/B.md", "---\ntags: [Design]\n---\n");
  server.write("Vault/picture.png", "");
  vi.stubGlobal("fetch", vi.fn(server.fetch));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("NoteIndex", () => {
  it("reads all notes one time, and then only new and changed notes, also in a later session", async () => {
    const first = createIndex();
    await first.index.watch(1, NOTE);
    expect(first.tags()).toEqual(["Design:2", "web:1"]);
    expect(first.states.at(-1)).toMatchObject({ phase: "ready", problem: null });
    expect(server.readPaths).toEqual([["Vault/A.md", "Vault/B.md"]]);

    server.write("Vault/B.md", "#new", "changed");
    server.write("Vault/C.md", "#web");
    const second = createIndex();
    await second.index.watch(1, NOTE);
    // The stored tags are there as soon as the server confirms the access.
    expect(second.states[1]).toMatchObject({ phase: "listing", tags: [{ tag: "Design", count: 2 }, { tag: "web" }] });
    expect(server.readPaths[1]).toEqual(["Vault/B.md", "Vault/C.md"]);
    expect(second.tags()).toEqual(["web:2", "design:1", "new:1"]);
  });

  it("does not start a second update in one session", async () => {
    const { index } = createIndex();
    await Promise.all([index.watch(1, NOTE), index.watch(2, { ...NOTE, path: "Vault/deep/X.md" })]);
    await index.watch(3, NOTE);
    expect(server.requests.map(({ route }) => route)).toEqual(["list", "read"]);
  });

  it("removes deleted notes only after a complete listing", async () => {
    await createIndex().index.watch(1, NOTE);
    server.files.delete("Vault/B.md");
    server.listEnd = "partial";
    const incomplete = createIndex();
    await incomplete.index.watch(1, NOTE);
    expect(incomplete.tags()).toEqual(["Design:2", "web:1"]);
    expect(incomplete.states.at(-1)?.problem).toBe("connection");

    server.listEnd = "complete";
    const complete = createIndex();
    await complete.index.watch(1, NOTE);
    expect(complete.tags()).toEqual(["design:1", "web:1"]);
  });

  it("continues after a stopped update and repeats only failed reads", async () => {
    server.write("Vault/large.md", "#large");
    server.write("Vault/closed.md", "#closed");
    server.readErrors.set("Vault/large.md", "too_large").set("Vault/closed.md", "access_denied");
    server.cutRead = true;
    const stopped = createIndex();
    await stopped.index.watch(1, NOTE);
    expect(stopped.states.at(-1)).toMatchObject({ problem: "connection", tags: [{ tag: "design" }, { tag: "web" }] });

    server.cutRead = false;
    await createIndex().index.watch(1, NOTE);
    await createIndex().index.watch(1, NOTE);
    expect(server.readPaths.slice(1)).toEqual([["Vault/B.md", "Vault/large.md", "Vault/closed.md"], ["Vault/closed.md"]]);
  });

  it("reads a saved note before the next notes of a running update", async () => {
    for (let number = 0; number <= contract.limits.read_notes; number += 1) server.write(`Vault/${number}.md`, "");
    const { index, tags } = createIndex();
    let saved: Promise<boolean> | undefined;
    server.beforeRead = () => {
      if (saved) return;
      server.write("Vault/A.md", "#saved", "later");
      saved = index.noteChanged(NOTE);
    };
    await index.watch(1, NOTE);
    await saved;
    expect(server.readPaths[1]).toEqual(["Vault/A.md"]);
    expect(server.readPaths).toHaveLength(3);
    expect(tags()).toEqual(["Design:1", "saved:1"]);

    // The new facts are stored too, so the next session does not read the note again.
    await createIndex().index.watch(1, NOTE);
    expect(server.readPaths).toHaveLength(3);
  });

  it("stops an update that takes too long and says so", async () => {
    server.beforeRead = () => {
      now += contract.limits.update_seconds * 1_000;
    };
    for (let number = 0; number < contract.limits.read_notes; number += 1) server.write(`Vault/${number}.md`, "");
    const { index, states } = createIndex();
    await index.watch(1, NOTE);
    expect(states.at(-1)?.problem).toBe("time-limit");
    expect(server.readPaths).toHaveLength(1);
  });

  it("never shows the data of another account", async () => {
    await createIndex("anna").index.watch(1, NOTE);
    server.status = 503;
    const other = createIndex("ben");
    await other.index.watch(1, NOTE);
    expect(other.states.at(-1)).toMatchObject({ problem: "connection", tags: [] });
    const same = createIndex("anna");
    await same.index.watch(1, NOTE);
    expect(same.tags()).toEqual(["Design:2", "web:1"]);
  });

  it("deletes the data if the connection is gone", async () => {
    await createIndex().index.watch(1, NOTE);
    server.status = 404;
    const { index, states } = createIndex();
    await index.watch(1, NOTE);
    expect(states.at(-1)).toMatchObject({ problem: "access-lost", tags: [] });
    server.status = 503;
    const later = createIndex();
    await later.index.watch(1, NOTE);
    expect(later.states.at(-1)?.tags).toEqual([]);
  });

  it("hides the data, but does not delete it, if the session ended", async () => {
    await createIndex().index.watch(1, NOTE);
    server.status = 401;
    const { index, states } = createIndex();
    await index.watch(1, NOTE);
    expect(states.at(-1)).toMatchObject({ problem: "access-lost", tags: [] });
    server.status = 503;
    const later = createIndex();
    await later.index.watch(1, NOTE);
    expect(later.tags()).toEqual(["Design:2", "web:1"]);
  });

  describe.each([401, 403, 404])("after the server answered %i", (status) => {
    const known = (index: NoteIndex) => index.findKnown({ ...NOTE, target: "B", candidates: [] });
    const suggest = (index: NoteIndex) => index.suggestFiles({ ...NOTE, text: "B" });
    const findAgain = (index: NoteIndex) => index.findLinked({ ...NOTE, target: "B", missing: "Vault/B.md" });

    it("gives no stored file names until the server permits the access again", async () => {
      await createIndex().index.watch(1, NOTE);
      const { index, shown } = createIndex();
      server.status = status;
      await index.watch(1, NOTE);
      expect(await known(index)).toBeNull();
      expect(await suggest(index)).toBeNull();
      expect(await index.findLinked({ ...NOTE, target: "B" })).toEqual({ status: "failed", problem: "access-lost" });
      // Another problem does not show that the user has access.
      server.status = 503;
      await index.watch(1, NOTE);
      expect(shown.get(1)).toEqual({ problem: "connection", tags: 0, notes: null });
      expect(await known(index)).toBeNull();

      server.status = 200;
      expect(await index.findLinked({ ...NOTE, target: "B" })).toEqual({ status: "found", paths: ["Vault/B.md"] });
      expect(await known(index)).toEqual(["Vault/B.md"]);
      expect(await suggest(index)).toHaveLength(1);
    });

    it("gives no file names that the browser loads at the same time", async () => {
      await createIndex().index.watch(1, NOTE);
      const { index } = createIndex();
      server.status = status;
      const { load } = NoteCache.prototype;
      let refused: Promise<void> | undefined;
      const slowLoad = vi.spyOn(NoteCache.prototype, "load").mockImplementation(async function (this: NoteCache, identity) {
        const stored = await load.call(this, identity);
        refused ??= index.watch(1, NOTE);
        await refused;
        return stored;
      });
      expect(await known(index)).toBeNull();
      expect(slowLoad).toHaveBeenCalledOnce();
      expect(await known(index)).toBeNull();
    });

    it.each([
      ["a question about a link", findAgain],
      ["a saved note", (index: NoteIndex) => index.noteChanged(NOTE)],
      ["an update", (index: NoteIndex) => index.updateForBase(5, { ...NOTE, path: "Vault/List.base" }, { rebuild: false })],
    ])("to %s, hides the notes of all documents and bases", async (_name, ask) => {
      const { index, shown } = createIndex("anna", []);
      await index.watch(1, NOTE);
      await index.watch(2, { ...NOTE, path: "Vault/B.md" });
      await index.updateForBase(5, { ...NOTE, path: "Vault/List.base" }, { rebuild: false });
      expect(shown.get(2)).toEqual({ problem: null, tags: 2, notes: 2 });
      server.status = status;
      await ask(index);
      expect(Object.fromEntries(shown)).toEqual({ 1: HIDDEN, 2: HIDDEN, 5: HIDDEN });
      expect(await known(index)).toBeNull();

      server.status = 200;
      await index.watch(1, NOTE);
      expect(shown.get(1)).toEqual({ problem: null, tags: 2, notes: 2 });
    });
  });

  it("shows the new tags of a saved note after the access came back", async () => {
    const { index, tags } = createIndex();
    await index.watch(1, NOTE);
    server.status = 401;
    await index.findLinked({ ...NOTE, target: "missing", missing: "Vault/A.md" });
    server.status = 200;
    server.write("Vault/A.md", "#saved", "later");
    expect(await index.noteChanged(NOTE)).toBe(true);
    await index.watch(1, NOTE);
    expect(tags()).toEqual(["Design:1", "saved:1"]);
    expect(server.readPaths).toHaveLength(2);
  });

  it.each([
    [404, { detail: "Not Found" }, "companion-update"],
    [404, { code: "drive_unavailable" }, "connection"],
    [403, {}, "access-lost"],
  ])("explains the answer %j %j of Companion", async (status, body, problem) => {
    Object.assign(server, { status, body });
    const { index, states } = createIndex();
    await index.watch(1, { connectionId: "local-drive:c", path: "Vault/A.md" });
    expect(states.at(-1)?.problem).toBe(problem);
  });

  it("reports a file without a vault and reads nothing", async () => {
    const { index, states } = createIndex();
    await index.watch(1, { ...NOTE, path: "Other/A.md" });
    expect(states.at(-1)?.problem).toBe("no-vault");
    expect(server.readPaths).toEqual([]);
  });

  it("finds linked files without reading notes, and lists again only if it finds none", async () => {
    const { index } = createIndex();
    server.write("Vault/deep/B.md", "");
    const find = (target: string) => index.findLinked({ ...NOTE, target });
    expect(await find("picture.png")).toEqual({ status: "found", paths: ["Vault/picture.png"] });
    expect(await find("b")).toEqual({ status: "found", paths: ["Vault/B.md"] });
    expect(await find("missing")).toEqual({ status: "none", vault: true });
    expect(await index.findLinked({ ...NOTE, path: "Other/A.md", target: "B" })).toEqual({ status: "none", vault: false });
    expect(server.requests.map(({ route }) => route)).toEqual(["list", "list"]);
  });

  it("finds known files without a request, and lists again if a known file is missing", async () => {
    const { index } = createIndex();
    server.write("Vault/deep/B.md", "");
    const known = (target: string | null, ...candidates: string[]) => index.findKnown({ ...NOTE, target, candidates });
    expect(await known("B")).toBeNull();
    await index.findLinked({ ...NOTE, target: "B" });
    expect(await known("deep/B")).toEqual(["Vault/deep/B.md"]);
    // A path from the root of the vault goes before the folder of the document, as in Obsidian.
    expect(await known("B", "Vault/deep/B.md")).toEqual(["Vault/B.md"]);
    server.write("Vault/other/C.md", "");
    server.write("Vault/deep/C.md", "");
    now += LIST_REUSE_MS + 1;
    await index.findLinked({ ...NOTE, target: "C" });
    expect(await known("C", "Vault/deep/C.md")).toEqual(["Vault/deep/C.md"]);
    expect(await known("C")).toHaveLength(2);
    expect(await known(null, "Vault/deep/B.md")).toEqual(["Vault/deep/B.md"]);
    expect(await known("missing")).toBeNull();
    expect(server.requests).toHaveLength(2);

    server.files.delete("Vault/deep/B.md");
    server.write("Vault/moved/deep/B.md", "");
    const moved = { ...NOTE, target: "deep/B", missing: "Vault/deep/B.md" };
    expect(await index.findLinked(moved)).toEqual({ status: "found", paths: ["Vault/moved/deep/B.md"] });
    expect(await index.findLinked(moved)).toEqual({ status: "found", paths: ["Vault/moved/deep/B.md"] });
    expect(server.requests).toHaveLength(3);
  });

  it("finds a file that another program created after the last listing", async () => {
    const { index } = createIndex();
    await index.watch(1, NOTE);
    server.requests.length = 0;
    const find = () => index.findLinked({ ...NOTE, target: "Later" });
    const suggest = () => index.suggestFiles({ ...NOTE, text: "Later" });
    expect(await find()).toEqual({ status: "none", vault: true });
    expect(server.requests).toHaveLength(0);

    server.write("Vault/Later.md", "");
    now += LIST_REUSE_MS + 1;
    expect(await suggest()).toEqual([]);
    expect(server.requests).toHaveLength(0);
    expect(await find()).toEqual({ status: "found", paths: ["Vault/Later.md"] });

    server.write("Vault/Later 2.md", "");
    now += SUGGESTION_LIST_MAX_AGE_MS + 1;
    // The answer does not wait for the new list.
    expect(await suggest()).toHaveLength(1);
    await vi.waitFor(async () => expect(await suggest()).toHaveLength(2));
    expect(server.requests.map(({ route }) => route)).toEqual(["list", "list"]);
  });

  it.each([
    ["complete", "missing", { status: "none", vault: true }],
    ["partial", "missing", { status: "failed", problem: "connection" }],
  ])("shares one %s listing between parallel questions", async (end, target, answer) => {
    server.listEnd = end;
    const { index } = createIndex();
    const find = () => index.findLinked({ ...NOTE, target });
    expect(await Promise.all([find(), find(), find(), find()])).toEqual(Array(4).fill(answer));
    expect(await find()).toEqual(answer);
    expect(server.requests).toHaveLength(1);
  });

  it("loads the stored data of a vault one time for parallel questions", async () => {
    await createIndex().index.watch(1, NOTE);
    const load = vi.spyOn(NoteCache.prototype, "load");
    const { index } = createIndex();
    const known = () => index.findKnown({ ...NOTE, target: "B", candidates: [] });
    expect(await Promise.all([known(), known(), known()])).toEqual(Array(3).fill(["Vault/B.md"]));
    expect(load).toHaveBeenCalledOnce();
    load.mockRestore();
  });

  it("ignores saved notes in hidden folders of the vault, but not in a vault in a hidden folder", async () => {
    server.vault = ".notes/Vault";
    server.files.clear();
    server.write(".notes/Vault/A.md", "#web");
    const { index, tags } = createIndex();
    const location = { ...NOTE, path: ".notes/Vault/A.md" };
    await index.watch(1, location);
    server.write(".notes/Vault/.trash/B.md", "#old");
    await index.noteChanged({ ...NOTE, path: ".notes/Vault/.trash/B.md" });
    server.write(".notes/Vault/A.md", "#new", "later");
    await index.noteChanged(location);
    expect(server.readPaths).toEqual([[".notes/Vault/A.md"], [".notes/Vault/A.md"]]);
    expect(tags()).toEqual(["new:1"]);
  });
});

describe("NoteCache", () => {
  const createCache = () => new NoteCache(() => {});
  const identity = { account: "anna", connectionId: CONNECTION, path: "Vault" };

  it("deletes old data and removed connections, but keeps drives that are only missing", async () => {
    const cache = createCache();
    const drive = { ...identity, connectionId: "local-drive:x" };
    const used = { ...identity, connectionId: "smb-2" };
    await cache.touch(identity, true, 0);
    await cache.touch(drive, true, UNUSED_SCOPE_DAYS * DAY_MS);
    await cache.touch(used, true, UNUSED_SCOPE_DAYS * DAY_MS);
    await cache.touch({ ...used, account: "ben" }, true, UNUSED_SCOPE_DAYS * DAY_MS);
    await cache.deleteObsolete("anna", { isRemoved: (id) => id === "smb-2", now: UNUSED_SCOPE_DAYS * DAY_MS + 1 });
    expect(await cache.load(identity)).toBeNull();
    expect(await cache.load(used)).toBeNull();
    expect(await cache.load(drive)).not.toBeNull();
    expect(await cache.load({ ...used, account: "ben" })).not.toBeNull();
  });

  it("deletes the notes and files of one account only", async () => {
    const cache = createCache();
    for (const account of ["anna", "ben"]) {
      const id = await cache.touch({ ...identity, account }, true, 0);
      await cache.saveNotes(id ?? 0, [{ path: "Vault/A.md", size: 1, created: null, modified: null, error: "unreadable" }]);
    }
    expect(await cache.deleteAccount("anna")).toBe(true);
    expect(await cache.load(identity)).toBeNull();
    expect((await cache.load({ ...identity, account: "ben" }))?.notes).toHaveLength(1);
  });

  it("reports a blocked storage one time and works without it", async () => {
    vi.stubGlobal("indexedDB", {
      open: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });
    const onFailure = vi.fn();
    const cache = new NoteCache(onFailure);
    expect(await cache.touch(identity, true, 0)).toBeNull();
    expect(await cache.load(identity)).toBeNull();
    expect(onFailure).toHaveBeenCalledOnce();
  });
});

describe("NoteIndex for bases", () => {
  const BASE = { connectionId: CONNECTION, path: "Projects/List.base" };
  const open = (index: NoteIndex, watchId = 5) => index.updateForBase(watchId, BASE, { rebuild: false });

  beforeEach(() => {
    server.write("Projects/One.md", "#alpha");
    server.write("Projects/Sub/Two.md", "#beta");
    server.write("Projects/List.base", "");
  });

  it("uses the folder of the base if there is no vault, and always starts an update", async () => {
    const { index, states, scope } = createIndex();
    now = 50;
    await open(index);
    expect(scope()).toMatchObject({ identity: { path: "Projects" }, updatedAt: 50 });
    expect([...(scope()?.records.keys() ?? [])]).toEqual(["Projects/One.md", "Projects/Sub/Two.md"]);
    expect(states.at(-1)).toMatchObject({ phase: "ready", problem: null });
    server.write("Projects/One.md", "#gamma", "changed");
    await open(index);
    expect(server.readPaths).toEqual([["Projects/One.md", "Projects/Sub/Two.md"], ["Projects/One.md"]]);
  });

  it("stores the list of files only if it changed, or if the stored data is gone", async () => {
    const save = vi.spyOn(NoteCache.prototype, "saveFiles");
    /** The numbers of files that the next update stores. */
    const update = async (index: NoteIndex) => {
      save.mockClear();
      await open(index);
      return save.mock.calls.flatMap(([, files]) => (files ? [files.size] : []));
    };
    const { index, scope } = createIndex();
    await update(index);
    now = 70;
    expect(await update(index)).toEqual([]);
    expect(scope()?.updatedAt).toBe(70);

    server.write("Projects/Three.md", "#new");
    expect(await update(index)).toEqual([4]);
    server.files.delete("Projects/Three.md");
    expect(await update(index)).toEqual([3]);
    await new NoteCache(() => {}).deleteAccount("anna");
    expect(await update(index)).toEqual([3]);
    save.mockRestore();

    const later = createIndex();
    await open(later.index);
    expect([...(later.scope()?.files.keys() ?? [])]).toEqual(["Projects/One.md", "Projects/Sub/Two.md", "Projects/List.base"]);
  });

  it("measures how long the list needs, but not the wait and the notes", async () => {
    server.beforeList = () => {
      now += 400;
    };
    server.beforeRead = () => {
      now += 9_000;
    };
    const { index, states } = createIndex();
    await open(index);
    expect(states.at(-1)).toMatchObject({ phase: "ready", listingMs: 400 });
    server.waits = true;
    await open(index);
    expect(states.at(-1)).toMatchObject({ phase: "ready", listingMs: 0 });
    server.status = 503;
    await open(index);
    expect(states.at(-1)).toMatchObject({ phase: "ready", problem: "connection", listingMs: null });
  });

  it("uses the vault around the base, together with its tags", async () => {
    const { index, scope } = createIndex();
    await index.watch(1, NOTE);
    await index.updateForBase(5, { ...NOTE, path: "Vault/Sub/List.base" }, { rebuild: false });
    expect(scope()?.identity.path).toBe("Vault");
    expect(server.readPaths).toHaveLength(1);
  });

  it("reads all notes again with a rebuild", async () => {
    const { index, scope } = createIndex();
    await open(index);
    await index.updateForBase(5, BASE, { rebuild: true });
    expect(server.readPaths).toHaveLength(2);
    expect(server.readPaths[1]).toEqual(server.readPaths[0]);
    expect(scope()?.records.size).toBe(2);
  });

  describe("with an update that waits for another one", () => {
    /** The first update needs two read requests, and the second one starts during the first request. */
    async function updateDuringUpdate(beforeTurn: (index: NoteIndex) => void, { rebuild }: { rebuild: boolean }) {
      const { index, shown } = createIndex();
      await open(index);
      for (let number = 0; number <= contract.limits.read_notes; number += 1) server.write(`Projects/${number}.md`, "");
      let second: Promise<void> | undefined;
      server.beforeRead = async () => {
        if (!second) {
          second = index.updateForBase(6, BASE, { rebuild });
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, REBUILD_WAIT_MS));
        beforeTurn(index);
      };
      await open(index);
      await second;
      expect(server.requests.map(({ route }) => route)).toEqual(["list", "read", "list", "read", "list", "read"]);
      server.status = 503;
      const later = createIndex();
      await open(later.index);
      const stored = { updatedAt: later.scope()?.updatedAt, notes: later.scope()?.records.size };
      return { stored, shown: [shown.get(5), shown.get(6)] };
    }

    it("does not mark the stored notes as complete if the rebuild fails", async () => {
      const beforeTurn = () => {
        server.status = 503;
      };
      const { stored } = await updateDuringUpdate(beforeTurn, { rebuild: true });
      expect(stored).toEqual({ updatedAt: null, notes: 0 });
    });

    describe.each([
      ["keeps the stored notes", 401, { updatedAt: 0, notes: contract.limits.read_notes + 3 }],
      ["stores nothing again", 404, { updatedAt: undefined, notes: undefined }],
    ])("hides the notes of both bases and %s after the answer %i", (_name, status, expected) => {
      it.each([{ rebuild: true }, { rebuild: false }])("with %j", async (options) => {
        const beforeTurn = () => {
          server.readEnd = "access_lost";
          vi.mocked(fetch).mockImplementationOnce(async () => Response.json({}, { status }));
          // The answer to the second update must not hide what it did before its request.
          server.status = 503;
        };
        expect(await updateDuringUpdate(beforeTurn, options)).toEqual({ stored: expected, shown: [HIDDEN, HIDDEN] });
      });
    });

    it("keeps the notes if the base closes before the rebuild has its turn", async () => {
      const beforeTurn = (index: NoteIndex) => {
        index.unwatch(5);
        index.unwatch(6);
      };
      const { stored } = await updateDuringUpdate(beforeTurn, { rebuild: true });
      expect(stored).toEqual({ updatedAt: 0, notes: contract.limits.read_notes + 3 });
    });
  });

  it.each([
    ["the base closes", (index: NoteIndex) => index.unwatch(5)],
    [
      "the time ends",
      () => {
        now += contract.limits.update_seconds * 1_000;
      },
    ],
  ])("keeps the notes if %s while a rebuild waits for another request", async (_name, stop) => {
    const { index } = createIndex();
    await open(index);
    let saved: Promise<boolean> | undefined;
    server.beforeList = () => {
      saved = index.noteChanged({ ...BASE, path: "Projects/One.md" });
    };
    server.beforeRead = async () => {
      await new Promise((resolve) => setTimeout(resolve, REBUILD_WAIT_MS));
      stop(index);
    };
    await index.updateForBase(5, BASE, { rebuild: true });
    expect(await saved).toBe(true);
    expect(server.readPaths.slice(1)).toEqual([["Projects/One.md"]]);
    server.status = 503;
    const later = createIndex();
    await open(later.index);
    expect(later.scope()).toMatchObject({ updatedAt: 0 });
    expect(later.scope()?.records.size).toBe(2);
  });

  it("reads all other notes if the parser fails for one note", async () => {
    server.write("Projects/Broken.md", BROKEN_TEXT);
    const errors: unknown[] = [];
    const { index, scope, states } = createIndex("anna", errors);
    await open(index);
    expect(states.at(-1)).toMatchObject({ phase: "ready", problem: null });
    expect(scope()?.records.get("Projects/Broken.md")).toMatchObject({ error: "unreadable" });
    expect(scope()?.records.size).toBe(3);
    expect(errors).toHaveLength(1);
  });

  it("does not delete the notes with a rebuild if the listing is not complete", async () => {
    const { index, scope, states } = createIndex();
    await open(index);
    server.listEnd = "time_limit";
    await index.updateForBase(5, BASE, { rebuild: true });
    expect(scope()?.records.size).toBe(2);
    expect(states.at(-1)?.problem).toBe("time-limit");
  });

  it("suggests the tags of a folder where the user opened a base", async () => {
    await open(createIndex().index);
    const { index, tags, states } = createIndex();
    await index.watch(1, { ...BASE, path: "Projects/One.md" });
    expect(tags()).toEqual(["alpha:1", "beta:1"]);
    expect(states.at(-1)?.problem).toBeNull();
    const other = createIndex();
    await other.index.watch(1, { ...BASE, path: "Other/One.md" });
    expect(other.states.at(-1)?.problem).toBe("no-vault");
  });

  it("shows the stored notes if the connection is lost", async () => {
    now = 70;
    await open(createIndex().index);
    server.status = 503;
    const { index, scope, states } = createIndex();
    now = 90;
    await open(index);
    expect(states.at(-1)).toMatchObject({ phase: "ready", problem: "connection" });
    expect(scope()).toMatchObject({ updatedAt: 70 });
    expect(scope()?.records.size).toBe(2);
  });

  it("removes the notes if the user lost the access", async () => {
    const { index, scope, states } = createIndex();
    await open(index);
    server.status = 404;
    await open(index);
    expect(scope()).toBeNull();
    expect(states.at(-1)?.problem).toBe("access-lost");
  });

  describe.each(["list", "read"])("if the access ends during a %s", (route) => {
    /** The server answers the next request with this status. */
    async function loseAccess(connectionId: string, status: number) {
      const base = { ...BASE, connectionId };
      const update = (index: NoteIndex) => index.updateForBase(5, base, { rebuild: false });
      const { index, scope, states } = createIndex();
      await update(index);
      server.write("Projects/One.md", "#new", "changed");
      if (route === "list") server.listEnd = "access_lost";
      else server.readEnd = "access_lost";
      const stop = () => {
        server.status = status;
      };
      if (route === "list") server.beforeList = stop;
      else server.beforeRead = stop;
      await update(index);
      const result = { problem: states.at(-1)?.problem, records: scope()?.records.size };
      server.status = 503;
      const later = createIndex();
      await update(later.index);
      return { ...result, stored: later.scope()?.records.size };
    }

    it("deletes the notes if the connection is gone", async () => {
      expect(await loseAccess(CONNECTION, 404)).toEqual({ problem: "access-lost", records: undefined, stored: undefined });
    });

    it.each([
      ["session", CONNECTION, 401],
      ["pairing", "local-drive:c", 403],
    ])("hides the notes, but keeps them on the disk, if the %s ended", async (_name, connectionId, status) => {
      expect(await loseAccess(connectionId, status)).toEqual({ problem: "access-lost", records: undefined, stored: 2 });
    });

    it("keeps the notes if the user still has access", async () => {
      expect(await loseAccess(CONNECTION, 200)).toEqual({ problem: "connection", records: 2, stored: 2 });
    });
  });

  it("reports skipped folders and the folder that stopped the listing", async () => {
    server.end = { denied_folders: ["Projects/HR"], denied_folder_count: 4, unsafe_name_count: 2 };
    const { index, scope, states } = createIndex();
    await open(index);
    expect(scope()?.skipped).toEqual({ deniedFolders: ["Projects/HR"], deniedFolderCount: 4, unsafeNameCount: 2 });
    server.listEnd = "access_denied";
    server.end = { path: "Projects" };
    await open(index);
    expect(states.at(-1)).toMatchObject({ problem: "access-denied", problemPath: "Projects" });
  });

  it("stops the update if the user closes the base", async () => {
    const { index } = createIndex();
    server.beforeRead = () => index.unwatch(5);
    await open(index);
    server.beforeRead = () => {};
    const again = createIndex();
    await again.index.updateForBase(6, BASE, { rebuild: false });
    expect(again.scope()?.records.size).toBe(2);
  });

  it("removes a note that was deleted in Sambee, also from the disk", async () => {
    const { index, scope } = createIndex();
    await open(index);
    server.files.delete("Projects/One.md");
    await index.noteChanged({ connectionId: CONNECTION, path: "Projects/One.md" });
    expect(scope()?.records.has("Projects/One.md")).toBe(false);
    expect(scope()?.files.has("Projects/One.md")).toBe(false);
    server.status = 503;
    const { index: next, scope: nextScope } = createIndex();
    await open(next);
    expect([...(nextScope()?.records.keys() ?? [])]).not.toContain("Projects/One.md");
  });

  it("tells if it could read a changed note", async () => {
    const errors: unknown[] = [];
    const { index, scope } = createIndex("anna", errors);
    const location = { connectionId: CONNECTION, path: "Projects/One.md" };
    expect(await index.noteChanged(location)).toBe(false);
    await open(index);
    server.write("Projects/One.md", "#saved", "later");
    server.status = 503;
    expect(await index.noteChanged(location)).toBe(false);
    expect(errors).toHaveLength(1);
    expect(scope()?.records.get("Projects/One.md")?.note?.tags).toEqual(["alpha"]);
    server.status = 200;
    expect(await index.noteChanged(location)).toBe(true);
    expect(scope()?.records.get("Projects/One.md")?.note?.tags).toEqual(["saved"]);
  });

  it("sends a base only the notes of its new vault after another program created one around it", async () => {
    server.write("Projects/Sub/List.base", "");
    const { index, scope, states } = createIndex();
    const base = { ...BASE, path: "Projects/Sub/List.base" };
    await index.updateForBase(5, base, { rebuild: false });
    expect(scope()?.identity.path).toBe("Projects/Sub");
    server.vault = "Projects";
    await index.updateForBase(5, base, { rebuild: false });
    expect(scope()?.identity.path).toBe("Projects");
    const count = states.length;
    await index.noteChanged({ connectionId: CONNECTION, path: "Projects/Sub/Two.md" });
    expect(states).toHaveLength(count + 1);
    expect(scope()?.identity.path).toBe("Projects");
  });

  it("reads a saved note again for the vault and for a folder that is not in memory", async () => {
    await createIndex().index.watch(1, NOTE);
    await open(createIndex().index);
    const { index } = createIndex();
    server.write("Projects/One.md", "#saved", "later");
    await index.noteChanged({ connectionId: CONNECTION, path: "Projects/One.md" });
    const { index: next, scope } = createIndex();
    server.requests.length = 0;
    await open(next);
    expect(server.readPaths).toEqual([]);
    expect(scope()?.records.get("Projects/One.md")?.note?.tags).toEqual(["saved"]);
  });
});
