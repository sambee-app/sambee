import { beforeEach, describe, expect, it } from "vitest";
import { BaseSession, type BaseSessionResponse } from "../baseSession";
import type { NoteRecord } from "../noteCache";
import type { NoteScope } from "../noteIndex";
import { EMPTY_NOTE_INDEX, type NoteIndexState } from "../noteIndexState";
import { type FileFacts, NOTHING_SKIPPED } from "../noteScan";
import { parseNote } from "../notes/noteParser";
import type { BaseQuery, BaseResult } from "../protocol";
import type { CellValue } from "../values";

const NOW = new Date(2026, 11, 30, 12).getTime();
const READY: NoteIndexState = { ...EMPTY_NOTE_INDEX, phase: "ready" };
const READING: NoteIndexState = { ...EMPTY_NOTE_INDEX, phase: "reading", read: 1, total: 4 };

const BASE = `
filters: file.inFolder("Projects")
formulas:
  left: budget - spent
  ownerCity: owner.asFile().properties.city
  broken: budget.nope()
  slow: relative(1)
properties:
  note.budget:
    displayName: Budget (EUR)
summaries:
  double: values.sum() * 2
views:
  - type: table
    name: Active
    filters: status != "Done"
    order: [status, budget, formula.left, owner, tags, file.size]
    sort:
      - property: budget
        direction: DESC
    groupBy:
      property: status
      direction: ASC
    summaries:
      budget: Sum
      note.status: Filled
      formula.left: double
      tags: Unknown
    columnSize:
      note.status: 150
    rowHeight: extraTall
  - type: cards
    name: Active
    order: [due, tags, people, map, note.text, formula.broken, formula.ownerCity]
  - type: table
    name: Limited
    order: [budget]
    sort:
      - property: budget
        direction: ASC
    limit: 2
  - type: table
    name: Backlinks
    order: [file.backlinks]
  - type: table
    name: Wrong
    filters: status ==
`;

const SORTED_BY_NAME = BASE.replace("property: budget\n        direction: DESC", "property: file.name\n        direction: DESC");

function createScope(notes: Record<string, string>, options: Partial<NoteScope> = {}): NoteScope {
  const files = new Map<string, FileFacts>();
  const records = new Map<string, NoteRecord>();
  for (const [path, text] of Object.entries(notes)) {
    const facts: FileFacts = { size: text.length, created: null, modified: "2026-12-01T10:00:00Z" };
    files.set(path, facts);
    if (path.endsWith(".md")) records.set(path, { path, ...facts, note: parseNote(text) });
  }
  return {
    identity: { account: "anna", connectionId: "smb", path: "Vault" },
    files,
    records,
    skipped: NOTHING_SKIPPED,
    updatedAt: NOW,
    ...options,
  };
}

const text = (value: string): CellValue => ({ type: "text", value });
const number = (value: number): CellValue => ({ type: "number", value });

let source: { notes: Record<string, string> };
let sent: BaseSessionResponse[];
let session: BaseSession;
let requestId: number;

const messages = <Type extends BaseSessionResponse["type"]>(type: Type) =>
  sent.filter((message): message is Extract<BaseSessionResponse, { type: Type }> => message.type === type);
const last = <Type extends BaseSessionResponse["type"]>(type: Type) => messages(type).at(-1);

function open(base = BASE, options?: Partial<NoteScope>, id = 1): void {
  session = new BaseSession({ id, path: "Vault/Projects.base", locale: "en-US", send: (message) => sent.push(message), now: () => NOW });
  session.setText(base);
  session.setNotes(READY, createScope(source.notes, options));
}

function query(viewId: string, change: Partial<BaseQuery> = {}, revision: string | null = null): BaseResult {
  requestId += 1;
  session.handle({ type: "query", requestId, query: { viewId, search: "", ...change }, revision });
  const result = last("result");
  if (result?.requestId !== requestId) throw new Error(`No result: ${JSON.stringify(sent.at(-2))}`);
  return result.result;
}

/** The user changed the base, but did not save it. */
const show = (base: string) => session.handle({ type: "show-draft", text: base });

const names = ({ data, order }: BaseResult) => Array.from(order, (index) => data?.rows[index]?.id.replace("Vault/Projects/", ""));
const row = (result: BaseResult, name: string) => result.data?.rows.find(({ id }) => id === `Vault/Projects/${name}.md`);

function edit(name: string, columnId: string, value: CellValue, previous: CellValue) {
  requestId += 1;
  session.handle({ type: "edit-cell", requestId, rowId: `Vault/Projects/${name}.md`, columnId, value, previous });
  const answer = last("cell-changed");
  if (answer?.requestId !== requestId) throw new Error("The edit has no answer.");
  return answer;
}

/** `value` and `previous` are what the table showed before and after the undone edit. */
function undo(name: string, columnId: string, undoOf: number, value: CellValue, previous: CellValue) {
  requestId += 1;
  session.handle({ type: "undo-cell", requestId, undoOf, rowId: `Vault/Projects/${name}.md`, columnId, value, previous });
  const answer = last("cell-changed");
  if (answer?.requestId !== requestId) throw new Error("The undo has no answer.");
  return answer;
}

/** The page wrote the last edit into the note. The index did not read the note again yet. */
function written(name: string, columnId: string, value: unknown, replaced: unknown): void {
  session.handle({ type: "cell-written", requestIds: [requestId], rowId: `Vault/Projects/${name}.md`, columnId, value, replaced });
}

beforeEach(() => {
  sent = [];
  requestId = 0;
  source = {
    notes: {
      "Vault/Projects/Alpha.md": "---\nstatus: Open\nbudget: 100\nspent: 30\nowner: '[[Anna Berg|Anna]]'\ntags: [web]\n---\n#design",
      "Vault/Projects/Beta.md": "---\nstatus: Done\nbudget: 50\nspent: 10\n---\n",
      "Vault/Projects/Gamma.md": "---\nstatus: Open\nbudget: 300\nspent: 0\nowner: '[[Nobody]]'\n---\n",
      "Vault/Projects/Delta.md":
        "---\ndue: 2026-12-31\ntags: [web, a/b]\npeople: ['[[Anna Berg]]', Ben]\nmap: { a: 1 }\ntext: |\n  one\n  two\n---\n",
      "Vault/People/Anna Berg.md": "---\ncity: Kiel\n---\n",
      "Vault/Projects/plan.pdf": "PDF",
      "Vault/Projects/.hidden.md": "",
      "Vault/Projects.base": BASE,
    },
  };
});

describe("BaseSession", () => {
  it("sends the views as soon as the vault is known, with different IDs for equal names", () => {
    open();
    expect(last("base")).toMatchObject({ scope: "Vault", views: [{ name: "Active" }, { name: "Active" }, { name: "Limited" }, {}, {}] });
    expect(new Set(last("base")?.views.map(({ id }) => id)).size).toBe(5);
  });

  it("filters, sorts, groups, and summarizes the notes", () => {
    open();
    const result = query("Active");
    expect(names(result)).toEqual(["Gamma.md", "Alpha.md", "Delta.md", "plan.pdf"]);
    expect(result.groups?.map(({ value, count }) => [value, count])).toEqual([
      [text("Open"), 2],
      [null, 2],
    ]);
    expect(result.groups?.[0]?.summaries["note.budget"]).toEqual({ kind: "sum", value: number(400) });
    expect(result.summaries).toEqual({
      "note.budget": { kind: "sum", value: number(400) },
      "note.status": { kind: "filled", value: number(2) },
      "formula.left": { kind: "custom", name: "double", value: number(740) },
    });
    expect(result.data?.settings).toMatchObject({ rowHeight: "extra-tall", total: 4 });
    expect(result.data?.settings.columns.map(({ id, label, type }) => [id, label, type])).toEqual([
      ["file.name", "", "link"],
      ["note.status", "status", "text"],
      ["note.budget", "Budget (EUR)", "number"],
      ["formula.left", "left", "number"],
      ["note.owner", "owner", "link"],
      ["note.tags", "tags", "tags"],
      ["file.size", "", "number"],
    ]);
    expect(result.widths).toEqual({ "note.status": 150 });
    expect(row(result, "Alpha")?.cells).toEqual([
      { type: "link", text: "Alpha", target: "Vault/Projects/Alpha.md" },
      text("Open"),
      number(100),
      number(70),
      { type: "link", text: "Anna", target: "Vault/People/Anna Berg.md" },
      { type: "tags", items: ["web"] },
      number(source.notes["Vault/Projects/Alpha.md"]?.length ?? 0),
    ]);
    expect(row(result, "Gamma")?.cells[4]).toEqual({ type: "link", text: "Nobody", target: null });
  });

  it("converts the values of all types, and shows formula errors in the cell", () => {
    open();
    const result = query(last("base")?.views[1]?.id ?? "");
    expect(result.data?.settings.otherLayout).toBe("cards");
    expect(row(result, "Delta")?.cells.slice(1, 6)).toEqual([
      { type: "date", value: "2026-12-31" },
      { type: "tags", items: ["web", "a/b"] },
      { type: "list", items: ["[[Anna Berg]]", "Ben"] },
      { type: "text", value: '{"a":1}', fixed: "nested" },
      { type: "text", value: "one\ntwo\n", fixed: "lines" },
    ]);
    expect(row(result, "Alpha")?.cells[6]).toMatchObject({ type: "error", formula: "broken", code: "unknown-method" });
    expect(row(result, "Alpha")?.cells[7]).toEqual(text("Kiel"));
  });

  it("applies the limit before the search, and searches the visible text", () => {
    open();
    expect(names(query("Limited"))).toEqual(["Beta.md", "Alpha.md"]);
    expect(names(query("Limited", { search: "300" }))).toEqual([]);
    show(BASE.replace("direction: ASC\n    limit", "direction: DESC\n    limit"));
    expect(names(query("Limited", { search: "300" }))).toEqual(["Gamma.md"]);
  });

  it("does not search in columns that the user hid", () => {
    open();
    expect(names(query("Limited", { search: "100" }))).toEqual(["Alpha.md"]);
    show(BASE.replace("order: [budget]", "order: []"));
    expect(names(query("Limited", { search: "100" }))).toEqual([]);
  });

  it("sends only the order for an unsaved sort order, because the table has the rows", () => {
    open();
    const { data } = query("Active");
    show(SORTED_BY_NAME);
    const sorted = query("Active", {}, data?.revision);
    expect(sorted.data).toBeUndefined();
    expect(Array.from(sorted.order, (index) => data?.rows[index]?.cells[0])).toMatchObject([
      { text: "Gamma" },
      { text: "Alpha" },
      { text: "plan.pdf" },
      { text: "Delta" },
    ]);
  });

  it("sends only the order and the widths for an unsaved width, and calculates no row again", () => {
    open();
    const { data } = query("Active");
    sent = [];
    show(BASE.replace("note.status: 150", "note.status: 90\n      budget: 200\n      tags: wide"));
    const resized = query("Active", {}, data?.revision);
    expect(resized.data).toBeUndefined();
    expect(resized.widths).toEqual({ "note.status": 90, "note.budget": 200 });
    // The filter and the formula column would run before new rows.
    const expressions = messages("evaluating").map(({ expression }) => expression);
    expect(expressions).not.toContain('status != "Done"');
    show(BASE);
    expect(query("Active", {}, data?.revision)).toMatchObject({ widths: { "note.status": 150 } });
  });

  it("does not send results for an unsaved base by itself, because the table asks for them", () => {
    open();
    query("Active");
    show(SORTED_BY_NAME);
    expect(messages("result")).toHaveLength(1);
    expect(messages("base")).toHaveLength(1);
    show(BASE.replace("name: Limited", "name: Cheap"));
    expect(messages("result")).toHaveLength(1);
    expect(last("base")?.views[2]).toEqual({ id: "Cheap", name: "Cheap" });
  });

  it("uses an unsaved base for the notes that it reads later", () => {
    open();
    query("Active");
    show(SORTED_BY_NAME);
    query("Active");
    source.notes["Vault/Projects/Zeta.md"] = "---\nstatus: Open\nbudget: 1\n---\n";
    session.setNotes(READING, createScope(source.notes));
    session.setNotes(READY, createScope(source.notes));
    expect(names(last("result")?.result as BaseResult)[0]).toBe("Zeta.md");
  });

  it("sends all rows if the table still has the rows of an earlier session", () => {
    open();
    const { data } = query("Active");
    open(BASE, undefined, 2);
    expect(query("Active", {}, data?.revision).data?.rows).toHaveLength(4);
  });

  it("gives groups with the same visible value different IDs", () => {
    const files = new Map(createScope(source.notes).files);
    for (const [name, second] of [
      ["Alpha", "01"],
      ["Gamma", "02"],
    ]) {
      files.set(`Vault/Projects/${name}.md`, { size: 1, created: null, modified: `2026-12-01T10:00:${second}Z` });
    }
    open(BASE.replace("property: status", "property: file.mtime"), { files });
    const groups = query("Active").groups ?? [];
    expect(new Set(groups.map(({ value }) => JSON.stringify(value))).size).toBe(1);
    expect(new Set(groups.map(({ id }) => id)).size).toBe(3);
  });

  /** These notes and views gave the expected results in Obsidian 1.15.1. */
  describe("gives the same results as Obsidian", () => {
    const CHECK = `
filters: file.inFolder("CaseTest") && file.ext == "md"
formulas:
  bare: status
  has: file.hasProperty("status")
  tagA: file.hasTag("a")
views:
  - type: table
    name: Read
    filters: '!file.name.startsWith("Tags")'
    order: [status, Status, formula.bare, formula.has]
  - type: table
    name: Filter
    filters: status == "open"
    order: [status]
  - type: table
    name: Group
    filters: '!file.name.startsWith("Tags")'
    groupBy:
      property: status
      direction: ASC
    order: [status]
  - type: table
    name: Tags
    filters: file.name.startsWith("Tags")
    order: [tags, file.tags, formula.tagA]
`;
    const NAME = /^Vault\/CaseTest\/(.*)\.md$/;
    const cellsOf = (viewId: string) =>
      Object.fromEntries((query(viewId).data?.rows ?? []).map(({ id, cells }) => [NAME.exec(id)?.[1], cells.slice(1)]));
    const checkbox = (value: boolean): CellValue => ({ type: "checkbox", value });
    const tags = (...items: string[]): CellValue => ({ type: "tags", items });

    beforeEach(() => {
      source.notes = {
        "Vault/CaseTest/Both.md": "---\nStatus: first\nstatus: second\n---\n",
        "Vault/CaseTest/Capital.md": "---\nStatus: open\n---\n",
        "Vault/CaseTest/Small.md": "---\nstatus: open\n---\n",
        "Vault/CaseTest/Tags list.md": "---\ntags: [a, b]\n---\n",
        "Vault/CaseTest/Tags text.md": "---\ntags: a, b\n---\n#a",
      };
      open(CHECK);
    });

    it("for upper and lower case in the names of properties", () => {
      expect(cellsOf("Read")).toEqual({
        // A cell shows the first property, but a formula prefers the exact name.
        Both: [text("first"), text("first"), text("second"), checkbox(true)],
        Capital: [text("open"), text("open"), text("open"), checkbox(false)],
        Small: [text("open"), text("open"), text("open"), checkbox(true)],
      });
      expect(Object.keys(cellsOf("Filter"))).toEqual(["Capital", "Small"]);
      expect(query("Group").groups?.map(({ value, count }) => [value, count])).toEqual([
        [text("open"), 2],
        [text("second"), 1],
      ]);
    });

    it("for a text in the tags property", () => {
      expect(cellsOf("Tags")).toEqual({
        "Tags list": [tags("a", "b"), tags("a", "b"), checkbox(true)],
        "Tags text": [text("a, b"), tags("a"), checkbox(true)],
      });
    });

    it.each([
      ["Capital", "open"],
      ["Both", "first"],
    ])("for an edit of a property in other upper or lower case: %s", (name, previous) => {
      query("Read");
      requestId += 1;
      const rowId = `Vault/CaseTest/${name}.md`;
      session.handle({ type: "edit-cell", requestId, rowId, columnId: "note.status", value: text("done"), previous: text(previous) });
      const change = last("cell-changed");
      expect(change?.save).toEqual({ value: "done", previous, outdated: false });
      expect(change?.rows.map(({ cells }) => cells.slice(1, 4))).toEqual([[text("done"), text("done"), text("done")]]);
    });
  });

  it.each([
    ["Backlinks", { kind: "not-supported", name: "file.backlinks" }],
    ["Wrong", { kind: "syntax", expression: "status ==" }],
  ])("reports a view that it cannot show: %s", (viewId, problem) => {
    open();
    session.handle({ type: "query", requestId: 9, query: { viewId, search: "" }, revision: null });
    expect(last("failed")).toEqual({ type: "failed", requestId: 9, problem });
  });

  it("reports an invalid base with its line, and recovers", () => {
    open("views:\n  - type: table\n    name: [\n");
    expect(last("failed")).toMatchObject({ requestId: null, problem: { kind: "invalid", problem: "syntax" } });
    expect(messages("base")).toEqual([]);
    session.setText(BASE);
    expect(messages("base")).toHaveLength(1);
  });

  it("reports why there are no notes", () => {
    session = new BaseSession({ id: 1, path: "X/a.base", locale: "en-US", send: (message) => sent.push(message) });
    session.setText(BASE);
    session.setNotes({ ...EMPTY_NOTE_INDEX, phase: "waiting" }, null);
    expect(last("status")?.status).toMatchObject({ update: { phase: "waiting" }, complete: false });
    session.setNotes({ ...READY, problem: "access-denied", problemPath: "X" }, null);
    expect(last("failed")).toEqual({
      type: "failed",
      requestId: null,
      problem: { kind: "notes", problem: "access-denied", path: "X" },
    });
  });

  it("tells an open table that the update ended if its notes are gone", () => {
    open();
    session.setNotes({ ...READY, phase: "reading" }, createScope(source.notes));
    expect(last("status")?.status.update).toMatchObject({ phase: "reading" });
    session.setNotes({ ...READY, problem: "access-lost" }, null);
    expect(last("status")?.status.update).toBeNull();
    expect(last("failed")?.problem).toMatchObject({ kind: "notes", problem: "access-lost" });
  });

  it("names the current expression before it runs", () => {
    open();
    query("Active");
    const expressions = messages("evaluating").map(({ expression }) => expression);
    expect(expressions).toContain('status != "Done"');
    expect(expressions).toContain("budget - spent");
    expect(expressions.at(-1)).toBeNull();
  });

  it("reports incomplete notes and folders without access", () => {
    source.notes["Vault/Projects/Bad.md"] = "---\na: [\n---\n";
    const scope = createScope(source.notes, { skipped: { deniedFolders: ["Vault/HR"], deniedFolderCount: 3, unsafeNameCount: 1 } });
    const records = new Map(scope.records);
    records.set("Vault/Projects/Beta.md", { path: "Vault/Projects/Beta.md", size: 1, created: null, modified: null, error: "too_large" });
    open(BASE, { ...scope, records });
    expect(last("status")?.status).toMatchObject({
      complete: true,
      updatedAt: NOW,
      incompleteNotes: {
        items: [
          { path: "Vault/Projects/Beta.md", reason: "too_large" },
          { path: "Vault/Projects/Bad.md", reason: "invalid-properties" },
        ],
        count: 2,
      },
      deniedFolders: { items: ["Vault/HR"], count: 3 },
      unsafeNames: 1,
    });
    const result = query("Limited");
    expect(row(result, "Beta")?.readOnly).toBe("too_large");
    expect(row(result, "Bad")?.readOnly).toBe("invalid-properties");
    expect(result.data?.rows.find(({ id }) => id.endsWith("plan.pdf"))?.readOnly).toBe("not-a-note");
  });
});

describe("BaseSession updates", () => {
  const change = (path: string, note: string) => {
    source.notes[path] = note;
  };
  const update = (options?: Partial<NoteScope>) => {
    session.setNotes(READING, createScope(source.notes, options));
    session.setNotes(READY, createScope(source.notes, options));
  };

  it("sends no result if nothing changed", () => {
    open();
    const { data } = query("Active");
    update();
    expect(messages("result")).toHaveLength(1);
    expect(query("Active", {}, data?.revision).data).toBeUndefined();
  });

  it("tells the table how long to wait before the next check, and to stop if the list is slow", () => {
    open();
    const pauses = [100, 500, 2_000, 2_000, 10].map((listingMs) => {
      const scope = createScope(source.notes);
      session.setNotes(READING, scope);
      session.setNotes({ ...READY, listingMs }, scope);
      return last("status")?.status.checkPause;
    });
    expect(pauses).toEqual([3_000, 10_000, 3_000, null, null]);
  });

  it("sends the new results only at the end of an update", () => {
    open();
    query("Active");
    change("Vault/Projects/Beta.md", "---\nstatus: Open\nbudget: 900\n---\n");
    session.setNotes(READING, createScope(source.notes));
    expect(messages("result")).toHaveLength(1);
    session.setNotes(READY, createScope(source.notes));
    const result = last("result");
    expect(result?.requestId).toBeNull();
    expect(names(result?.result as BaseResult)[0]).toBe("Beta.md");
  });

  it("sends early results during the first reading, but not for each group of notes", () => {
    let time = NOW;
    session = new BaseSession({
      id: 1,
      path: "Vault/Projects.base",
      locale: "en-US",
      send: (message) => sent.push(message),
      now: () => time,
    });
    session.setText(BASE);
    const incomplete = { updatedAt: null, records: new Map() };
    session.setNotes(READING, createScope(source.notes, incomplete));
    expect(query("Limited").order).toHaveLength(2);
    session.setNotes(READING, createScope(source.notes, { updatedAt: null }));
    expect(messages("result")).toHaveLength(2);
    session.setNotes(READING, createScope({ ...source.notes, "Vault/Projects/New.md": "" }, { updatedAt: null }));
    expect(messages("result")).toHaveLength(2);
    time += 1_500;
    session.setNotes(READING, createScope({ ...source.notes, "Vault/Projects/New.md": "" }, { updatedAt: null }));
    expect(messages("result")).toHaveLength(3);
    expect(last("result")?.result).toMatchObject({ data: { settings: { early: true } } });
    session.setNotes(READY, createScope(source.notes));
    expect(last("result")?.result).not.toHaveProperty("data.settings.early");
  });

  it("sends the views again only if they changed", () => {
    open();
    query("Active");
    session.setText(BASE.replace("name: Limited", "name: Cheap"));
    expect(messages("base")).toHaveLength(2);
    session.setText(BASE.replace("name: Limited", "name: Cheap").replace("limit: 2", "limit: 1"));
    expect(messages("base")).toHaveLength(2);
  });

  it("names the properties of all notes, and starts with the ones that most notes of the view have", () => {
    source.notes["Vault/People/Ben.md"] = "---\nCITY: Bonn\nstatus: Away\n---\n";
    open();
    query("Active");
    const properties = session.propertyNames();
    expect(properties.slice(0, 4)).toEqual(["status", "budget", "spent", "owner"]);
    // No note of the view has a city. A different spelling is the same property.
    expect(properties.at(-1)).toBe("city");
    expect(properties).toHaveLength(10);
  });
});

describe("BaseSession edits", () => {
  it("answers an edit with all values that depend on it, but keeps the rows at their positions", () => {
    open();
    query("Active");
    const answer = edit("Alpha", "note.budget", number(1_000), number(100));
    expect(answer).toMatchObject({ value: number(1_000), orderChanged: true, save: { value: 1_000, previous: 100, outdated: false } });
    expect(answer.rows).toHaveLength(1);
    expect(answer.rows[0]?.cells[3]).toEqual(number(970));
    expect(answer.summaries["note.budget"]).toEqual({ kind: "sum", value: number(1_300) });
    expect(answer.groups?.[0]?.summaries["note.budget"]).toEqual({ kind: "sum", value: number(1_300) });
  });

  it("changes formulas of other notes that use the edited note", () => {
    source.notes["Vault/Projects/Anna.md"] = "---\ncity: Kiel\n---\n";
    source.notes["Vault/Projects/Alpha.md"] = "---\nowner: '[[Anna]]'\n---\n";
    open(BASE.replace("status, budget", "city, formula.ownerCity"));
    query("Active");
    const { rows } = edit("Anna", "note.city", text("Bonn"), text("Kiel"));
    expect(rows.map(({ id }) => id)).toEqual(["Vault/Projects/Alpha.md", "Vault/Projects/Anna.md"]);
  });

  it("keeps a row that does not match the filter anymore, until the next query", () => {
    open();
    const { data } = query("Active");
    const answer = edit("Alpha", "note.status", text("Done"), text("Open"));
    expect(answer.orderChanged).toBe(true);
    expect(answer.rows[0]?.cells[1]).toEqual(text("Done"));
    const next = query("Active", {}, data?.revision);
    expect(names(next)).toEqual(["Gamma.md", "Delta.md", "plan.pdf"]);
  });

  it("sends only the order after an edit that keeps the rows", () => {
    open();
    const { data } = query("Active");
    edit("Alpha", "note.budget", number(1_000), number(100));
    expect(query("Active", {}, data?.revision).data).toBeUndefined();
  });

  it("restores the previous value with undo, also the text of a link that the table does not show", () => {
    open();
    query("Active");
    const anna = { type: "link", text: "Anna", target: "Vault/People/Anna Berg.md" } as const;
    const changed = edit("Alpha", "note.owner", { type: "link", text: "Gamma", target: "Vault/Projects/Gamma.md" }, anna);
    expect(changed.save?.value).toBe("[[Gamma]]");
    expect(undo("Alpha", "note.owner", requestId, anna, changed.value)).toMatchObject({
      value: anna,
      orderChanged: false,
      save: { value: "[[Anna Berg|Anna]]", previous: "[[Gamma]]" },
    });
  });

  it("removes a property that the edit added", () => {
    open();
    query("Active");
    expect(edit("Delta", "note.status", text("Open"), null).save).toEqual({ value: "Open", previous: undefined, outdated: false });
    const undoOf = requestId;
    expect(undo("Delta", "note.status", undoOf, null, text("Open")).save).toEqual({
      value: undefined,
      previous: "Open",
      outdated: false,
      undoOf,
    });
  });

  it("uses the values from the table if a restart lost the original value", () => {
    open();
    query("Active");
    const save = { value: "Planned", previous: "Open", undoOf: 7 };
    expect(undo("Alpha", "note.status", 7, text("Planned"), text("Open")).save).toEqual({ ...save, outdated: false });
    expect(undo("Gamma", "note.status", 7, text("Planned"), text("Closed")).save).toEqual({ ...save, outdated: true });
  });

  it.each([
    ["the edited value", "Closed", false],
    ["the value of another program", "Waiting", true],
    ["the original value again", "Open", false],
  ])("asks before undo only if the user must decide: the note contains %s", (_name, stored, outdated) => {
    open();
    query("Active");
    edit("Alpha", "note.status", text("Closed"), text("Open"));
    written("Alpha", "note.status", "Closed", "Open");
    session.setNotes(READY, createScope({ ...source.notes, "Vault/Projects/Alpha.md": `---\nstatus: ${stored}\n---\n` }));
    session.noteRead("Vault/Projects/Alpha.md");
    const answer = undo("Alpha", "note.status", requestId, text("Open"), text("Closed"));
    expect(answer.save).toMatchObject({ value: "Open", previous: stored, outdated });
  });

  it("undoes several edits of a cell one after another", () => {
    open();
    query("Active");
    const first = requestId + 1;
    edit("Alpha", "note.status", text("Closed"), text("Open"));
    edit("Alpha", "note.status", text("Later"), text("Closed"));
    const second = undo("Alpha", "note.status", first + 1, text("Closed"), text("Later"));
    expect(second.save).toMatchObject({ value: "Closed", previous: "Later", outdated: false });
    expect(undo("Alpha", "note.status", first, text("Open"), text("Closed")).save).toMatchObject({ value: "Open", outdated: false });
  });

  it("finds the file for a typed link, and keeps a link to a missing note", () => {
    open();
    query("Active");
    const missing = { type: "link", text: "Nobody", target: null } as const;
    expect(edit("Gamma", "note.owner", { type: "link", text: "anna berg", target: null }, missing)).toMatchObject({
      value: { type: "link", text: "anna berg", target: "Vault/People/Anna Berg.md" },
      save: { value: "[[anna berg]]" },
    });
  });

  it("keeps the type of unchanged list items", () => {
    source.notes["Vault/Projects/Delta.md"] = "---\npeople: [1, true, x]\n---\n";
    open();
    query(last("base")?.views[1]?.id ?? "");
    const answer = edit("Delta", "note.people", { type: "list", items: ["1", "x", "2"] }, { type: "list", items: ["1", "true", "x"] });
    expect(answer.save?.value).toEqual([1, "x", "2"]);
  });

  it.each([
    ["[2024, web, 'R&D']", ["web", "new"], [2024, "web", "R&D", "new"]],
    ["[2024, web, 'R&D']", null, [2024, "R&D"]],
    ["web, R&D", null, null],
    ["2024", ["new"], [2024, "new"]],
    ["[web, null]", ["web", "new"], ["web", "new"]],
    ["[web]", null, null],
  ])("keeps only the parts of tags: %s that the cell does not show", (tags, items, expected) => {
    source.notes["Vault/Projects/Alpha.md"] = `---\ntags: ${tags}\n---\n`;
    open();
    const shown = row(query("Active"), "Alpha")?.cells[5] ?? null;
    const { save } = edit("Alpha", "note.tags", items && { type: "tags", items }, shown);
    expect(save).toMatchObject({ value: expected, outdated: false });
  });

  it("does not ask if another program already wrote the value of the edit", () => {
    open();
    query("Active");
    expect(edit("Alpha", "note.status", text("Open"), text("Planned")).save).toMatchObject({ value: "Open", outdated: false });
  });

  it("marks an edit of a value that another program changed, but not a second edit of the same user", () => {
    open();
    query("Active");
    session.setNotes(READY, createScope({ ...source.notes, "Vault/Projects/Alpha.md": "---\nstatus: Waiting\n---\n" }));
    session.setNotes(READING, createScope({ ...source.notes, "Vault/Projects/Alpha.md": "---\nstatus: Waiting\n---\n" }));
    session.setNotes(READY, createScope({ ...source.notes, "Vault/Projects/Alpha.md": "---\nstatus: Waiting\n---\n" }));
    expect(edit("Alpha", "note.status", text("Closed"), text("Open")).save).toMatchObject({ previous: "Waiting", outdated: true });
    expect(edit("Alpha", "note.status", text("Later"), text("Something")).save).toMatchObject({ previous: "Closed", outdated: false });
  });

  it("keeps unsaved values during an update, and takes the record after the save", () => {
    open();
    query("Active");
    edit("Alpha", "note.budget", number(1_000), number(100));
    session.setNotes(READING, createScope(source.notes));
    session.setNotes(READY, createScope(source.notes));
    expect(row(query("Active"), "Alpha")?.cells[2]).toEqual(number(1_000));

    written("Alpha", "note.budget", 1_000, 100);
    const notes = { ...source.notes, "Vault/Projects/Alpha.md": "---\nstatus: Open\nbudget: 1000\nspent: 5\n---\n" };
    session.setNotes(READY, createScope(notes));
    session.noteRead("Vault/Projects/Alpha.md");
    expect(last("rows-changed")).toMatchObject({ orderChanged: false });
    expect(last("rows-changed")?.rows[0]?.cells[3]).toEqual(number(995));
  });

  it("keeps a saved value until the index has a new version of the note, also if it could not read the note after the save", () => {
    open();
    query("Active");
    edit("Alpha", "note.budget", number(1_000), number(100));
    written("Alpha", "note.budget", 1_000, 100);
    const update = () => {
      session.setNotes(READING, createScope(source.notes));
      session.setNotes(READY, createScope(source.notes));
      return row(query("Active"), "Alpha")?.cells[2];
    };
    expect(update()).toEqual(number(1_000));
    source.notes["Vault/Projects/Alpha.md"] = "---\nstatus: Open\nbudget: 7\n---\n";
    expect(update()).toEqual(number(7));
  });

  it("keeps the other notes if the user saves a cell while Sambee reads all notes again", () => {
    open();
    query("Active");
    edit("Alpha", "note.budget", number(1_000), number(100));
    written("Alpha", "note.budget", 1_000, 100);
    const alpha = "Vault/Projects/Alpha.md";
    const saved = createScope({ ...source.notes, [alpha]: "---\nstatus: Open\nbudget: 1000\nspent: 5\n---\n" });
    const record = saved.records.get(alpha) as NoteRecord;
    session.setNotes(READING, { ...saved, records: new Map([[alpha, record]]) });
    session.noteRead(alpha);
    expect(last("rows-changed")?.rows.map(({ id }) => id)).toEqual([alpha]);
    const result = query("Active");
    expect(row(result, "Alpha")?.cells[3]).toEqual(number(995));
    expect(row(result, "Gamma")).toMatchObject({ cells: expect.arrayContaining([number(300)]) });
    expect(row(result, "Gamma")?.readOnly).toBeUndefined();
  });

  it("sends new results if another part of Sambee saved a note", () => {
    open();
    query("Active");
    const notes = { ...source.notes, "Vault/Projects/Alpha.md": "---\nstatus: Done\n---\n" };
    session.setNotes(READY, createScope(notes));
    session.noteRead("Vault/Projects/Alpha.md");
    expect(last("result")?.requestId).toBeNull();
    expect(messages("rows-changed")).toEqual([]);
  });

  it("sends new results if another part of Sambee deleted a note", () => {
    open();
    const before = query("Active").order.length;
    const { "Vault/Projects/Alpha.md": _deleted, ...notes } = source.notes;
    session.setNotes(READY, createScope(notes));
    session.noteRead("Vault/Projects/Alpha.md");
    expect(last("result")?.result.order.length).toBe(before - 1);
  });

  it("shows the value of the note again after a discarded edit", () => {
    open();
    query("Active");
    edit("Alpha", "note.status", text("Closed"), text("Open"));
    session.handle({ type: "discard-cell", rowId: "Vault/Projects/Alpha.md", columnId: "note.status" });
    expect(last("cell-changed")).toMatchObject({ requestId: null, value: text("Open"), orderChanged: false });
    expect(last("cell-changed")?.save).toBeUndefined();
  });

  it("does not save a note that does not exist anymore", () => {
    open();
    query("Active");
    session.handle({ type: "edit-cell", requestId: 8, rowId: "Vault/No.md", columnId: "note.a", value: null, previous: null });
    expect(last("cell-save-failed")).toEqual({ type: "cell-save-failed", requestIds: [8], problem: { kind: "missing" } });
  });
});
