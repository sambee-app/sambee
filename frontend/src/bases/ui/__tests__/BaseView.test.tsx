import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ComponentProps, createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "../../../test/utils/test-utils";
import { SambeeThemeProvider } from "../../../theme";
import { BaseDraft } from "../../baseDraft";
import { viewColumnIds } from "../../baseProperties";
import { AUTOMATIC_CHECK } from "../../checkPause";
import { type LinkValue, linkToFile } from "../../links";
import type {
  BaseColumn,
  BaseDataSource,
  BaseGroup,
  BaseProblem,
  BaseRequest,
  BaseResponse,
  BaseResult,
  BaseRow,
  BaseStatus,
  BaseSummaries,
  CellSaveProblem,
} from "../../protocol";
import type { CellValue } from "../../values";
import { BaseView, type BaseViewMemory } from "../BaseView";
import { BASE_TABLE, LOADING_INDICATOR_DELAY_MS } from "../tableConstants";

vi.mock("@tanstack/react-virtual", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-virtual")>()),
  useVirtualizer: (await import("../../../__mocks__/@tanstack/react-virtual")).useVirtualizer,
}));

const COLUMNS: BaseColumn[] = [
  { id: "file.name", label: "Name", type: "link", source: "file" },
  { id: "note.status", label: "Status", type: "text", source: "note" },
  { id: "note.done", label: "Done", type: "checkbox", source: "note" },
  { id: "note.tags", label: "Tags", type: "tags", source: "note" },
  { id: "formula.score", label: "Score", type: "number", source: "formula" },
];
/** The base file with these columns. */
const BASE = `properties:
  status: { displayName: Status }
  done: { displayName: Done }
  tags: { displayName: Tags }
  formula.score: { displayName: Score }
formulas:
  score: "1"
views:
  - type: table
    name: All
    order: [file.name, status, done, tags, formula.score]
  - type: table
    name: Open
    order: [file.name, status, done, tags, formula.score]
`;
const VIEWS = ["All", "Open"].map((name) => ({ id: name, name }));
const text = (value: string): CellValue => ({ type: "text", value });
const row = (name: string, status: string): BaseRow => ({
  id: `${name}.md`,
  cells: [
    { type: "link", text: name, target: `${name}.md` },
    text(status),
    { type: "checkbox", value: false },
    { type: "tags", items: ["web"] },
    { type: "number", value: 1 },
  ],
});
const ROWS = [row("Alpha", "Open"), row("Beta", "Done"), row("Gamma", "Open")];

const result = (overrides: Partial<BaseResult> = {}, rows: readonly BaseRow[] | null = ROWS): BaseResult => ({
  viewId: "All",
  ...(rows && { data: { revision: "1", settings: { columns: COLUMNS, rowHeight: "short", total: rows.length }, rows } }),
  order: Uint32Array.from([0, 1, 2]),
  groups: null,
  summaries: {},
  widths: {},
  ...overrides,
});

class TestSource implements BaseDataSource {
  requests: BaseRequest[] = [];
  /** All files of the folder. */
  files: LinkValue[] = [];
  private listeners = new Set<(response: BaseResponse) => void>();
  restart = vi.fn();
  /** These tests use only the properties of the view, so the names of the others never arrive. */
  propertyNames = () => new Promise<readonly string[]>(() => {});
  constructor(readonly draft = new BaseDraft({ save: vi.fn(), show: vi.fn() })) {
    draft.fileRead({ text: BASE, revision: "1", isUtf8: true }, draft.file);
  }
  suggestFiles = vi.fn((_rowId: string, text: string) =>
    Promise.resolve(this.files.filter((file) => file.text.toLowerCase().includes(text.toLowerCase())))
  );
  post = (request: BaseRequest) => {
    this.requests.push(request);
  };
  subscribe = (listener: (response: BaseResponse) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  send(response: BaseResponse) {
    act(() => {
      for (const listener of this.listeners) listener(response);
    });
  }
  last<Type extends BaseRequest["type"]>(type: Type) {
    const request = this.requests.findLast((candidate) => candidate.type === type);
    if (!request) throw new Error(`Expected a ${type} request`);
    return request as Extract<BaseRequest, { type: Type }>;
  }
  answer(overrides?: Partial<BaseResult>, rows?: readonly BaseRow[] | null) {
    this.send({ type: "result", requestId: this.last("query").requestId, result: result(overrides, rows) });
  }
  /** Answers with the columns that the user chose. */
  answerColumns(overrides?: Partial<BaseResult>) {
    const { viewId } = this.last("query").query;
    const view = this.draft.getState().base?.views?.find(({ name }) => name === viewId);
    const ids = view ? viewColumnIds(view) : [];
    const columns = COLUMNS.filter(({ id }) => ids.includes(id));
    const rows = ROWS.map(({ id, cells }) => ({ id, cells: columns.map((column) => cells[COLUMNS.indexOf(column)] ?? null) }));
    const settings = { columns, rowHeight: "short", total: rows.length } as const;
    this.answer({ viewId, data: { revision: ids.join(), settings, rows }, ...overrides });
  }
}

const status = (overrides: Partial<BaseStatus> = {}): BaseStatus => ({
  update: null,
  problem: null,
  complete: true,
  updatedAt: Date.UTC(2026, 11, 30, 12, 32),
  checkPause: AUTOMATIC_CHECK.MIN_PAUSE_MS,
  notes: { read: 3, total: 3 },
  incompleteNotes: { items: [], count: 0 },
  deniedFolders: { items: [], count: 0 },
  unsafeNames: 0,
  tags: [],
  ...overrides,
});

function open(overrides?: Partial<BaseResult>, props: Partial<ComponentProps<typeof BaseView>> = {}) {
  const source = new TestSource();
  const onOpenNote = vi.fn();
  const onClose = vi.fn();
  const { unmount } = render(
    <SambeeThemeProvider>
      <BaseView title="Projects" source={source} onClose={onClose} onOpenNote={onOpenNote} {...props} />
    </SambeeThemeProvider>
  );
  source.send({ type: "base", scope: "Projects", views: VIEWS });
  source.answer(overrides);
  const grid = screen.getByRole(overrides?.groups ? "treegrid" : "grid");
  const current = () => document.getElementById(grid.getAttribute("aria-activedescendant") ?? "");
  const names = () =>
    within(grid)
      .queryAllByRole("rowheader")
      .map((cell) => cell.textContent);
  return { source, onOpenNote, onClose, grid, current, names, unmount, user: userEvent.setup() };
}

const headers = () => screen.getAllByRole("columnheader").map((header) => header.textContent);
/** The menu stays open for the next column, so this closes it. */
async function hideColumn(user: ReturnType<typeof userEvent.setup>, source: TestSource, name: string) {
  await user.click(screen.getByRole("button", { name: "Columns" }));
  await user.click(await screen.findByRole("menuitemcheckbox", { name }));
  source.answerColumns();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
}

/** Chooses an action in the menu of the toolbar. */
async function chooseAction(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole("button", { name: "More actions" }));
  await user.click(await screen.findByRole("menuitem", { name }));
}

describe("BaseView", () => {
  beforeEach(() => {
    // jsdom has no layout, so it cannot scroll.
    Element.prototype.scrollTo = vi.fn();
  });

  it("starts at the first name and opens notes with the keyboard", async () => {
    const { user, grid, current, onOpenNote } = open();
    expect(grid).toHaveFocus();
    expect(current()).toHaveTextContent("Alpha");
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onOpenNote).toHaveBeenCalledExactlyOnceWith("Beta.md");
    await user.keyboard("{End}");
    expect(current()).toHaveAttribute("aria-colindex", String(COLUMNS.length));
    await user.keyboard("{Control>}{Home}{/Control}{ArrowUp}");
    expect(current()).toHaveAttribute("role", "columnheader");
  });

  it("asks for the row data again if it skipped the result that contained it", () => {
    const source = new TestSource();
    render(
      <SambeeThemeProvider>
        <BaseView title="Projects" source={source} onClose={vi.fn()} onOpenNote={vi.fn()} />
      </SambeeThemeProvider>
    );
    const base: BaseResponse = { type: "base", scope: "Projects", views: VIEWS };
    source.send(base);
    const skipped = source.last("query").requestId;
    source.send(base);
    source.send({ type: "result", requestId: skipped, result: result() });
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
    expect(source.last("query").revision).toBeNull();
    source.answer();
    expect(screen.getByRole("grid")).toBeInTheDocument();
  });

  it("makes a column wider only while the results are early", () => {
    const resultWith = (name: string, isEarly: boolean): Partial<BaseResult> => {
      const settings = { columns: COLUMNS, rowHeight: "short" as const, total: 1, ...(isEarly && { early: true }) };
      return { data: { revision: "1", settings, rows: [row(name, "Open")] }, order: Uint32Array.from([0]) };
    };
    const { source, grid } = open(resultWith("Alpha", true));
    const width = () => Number.parseFloat(within(grid).getByRole("columnheader", { name: "Name" }).style.width);
    const show = (name: string, isEarly: boolean) => {
      source.send({ type: "result", requestId: null, result: result(resultWith(name, isEarly), null) });
      return width();
    };
    const short = width();
    const long = show("Meeting with the new customer", true);
    expect(long).toBeGreaterThan(short);
    expect(show("Alpha", true)).toBe(long);
    const last = show("Meeting with the new customer and a supplier", false);
    expect(last).toBeGreaterThan(long);
    expect(show("Meeting with the new customer, a supplier, and the bank", false)).toBe(last);
  });

  it("restarts a source that did not open the base, and offers Retry after an error", async () => {
    const source = new TestSource();
    render(
      <SambeeThemeProvider>
        <BaseView title="Projects" source={source} onClose={vi.fn()} onOpenNote={vi.fn()} />
      </SambeeThemeProvider>
    );
    const user = userEvent.setup();
    const opened = () => source.requests.filter(({ type }) => type === "open").length;
    const before = opened();
    await user.keyboard("{Control>}r{/Control}");
    expect(source.restart).toHaveBeenCalledOnce();
    expect(opened()).toBe(before + 1);
    expect(source.requests.some(({ type }) => type === "refresh")).toBe(false);

    source.send({ type: "failed", requestId: null, problem: { kind: "not-started" } });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The browser did not start the background process for bases.");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(source.restart).toHaveBeenCalledTimes(2);
  });

  it("keeps the rows and stops the progress indicator if a refresh fails", async () => {
    const { user, source, names } = open();
    await chooseAction(user, "Refresh all notes");
    expect(await screen.findByRole("progressbar")).toBeInTheDocument();
    source.send({ type: "failed", requestId: null, problem: { kind: "file", reason: "connection" } });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Sambee could not read this base.");
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("cycles the sort of a header, and Shift adds a second column", async () => {
    const { user, source } = open();
    const header = (name: string) => screen.getByRole("columnheader", { name: new RegExp(name) });
    const sort = () => source.draft.getState().base?.views?.[0]?.sort;
    await user.click(header("Status"));
    expect(sort()).toEqual([{ property: "status", direction: "ASC" }]);
    // The arrow does not wait for the results.
    expect(header("Status")).toHaveAttribute("aria-sort", "ascending");
    expect(source.last("query")).toMatchObject({ query: { viewId: "All", search: "" }, revision: "1" });
    source.answer({ order: Uint32Array.from([1, 0, 2]) }, null);
    fireEvent.click(header("Score"), { shiftKey: true });
    expect(sort()).toEqual([
      { property: "status", direction: "ASC" },
      { property: "formula.score", direction: "ASC" },
    ]);
    await user.click(header("Status"));
    expect(sort()).toEqual([{ property: "status", direction: "DESC" }]);
    await user.click(header("Status"));
    expect(sort()).toBeUndefined();
    expect(source.draft.getState().changes).toBeNull();
  });

  it("keeps the same note as the current row in a new order", async () => {
    const { user, source, current } = open();
    await user.keyboard("{ArrowDown}");
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
    await user.type(await screen.findByRole("textbox", { name: "Search in this view" }), "a");
    source.answer({ order: Uint32Array.from([2, 1]) }, null);
    expect(current()).toHaveTextContent("Beta");
    source.answer({ order: Uint32Array.from([2]) }, null);
    expect(current()).toHaveTextContent("Gamma");
  });

  it("clears the search with Escape before it closes the base", async () => {
    const { user, source, grid, onClose } = open();
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
    await user.type(await screen.findByRole("textbox", { name: "Search in this view" }), "xyz");
    source.answer({ order: new Uint32Array() }, null);
    expect(screen.getByText("No results for xyz.")).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(source.last("query").query.search).toBe("");
    expect(onClose).not.toHaveBeenCalled();
    expect(grid).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });

  describe("Escape", () => {
    it("returns from each control above the table to the table, and only then closes the base", async () => {
      const { user, grid, onClose } = open();
      const controls = screen.getAllByRole("button");
      expect(controls.length).toBeGreaterThan(4);
      for (const control of controls) {
        act(() => control.focus());
        await user.keyboard("{Escape}");
        expect(grid).toHaveFocus();
      }
      expect(onClose).not.toHaveBeenCalled();
      await user.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("returns to the table after a click on a free area of the bar", async () => {
      const { user, grid, onClose } = open();
      await user.click(screen.getByText("3 results", { selector: "p:not([role])" }));
      expect(grid).not.toHaveFocus();
      await user.keyboard("{Escape}");
      expect(grid).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("stays in the field if the key only cancels the text of an input method", async () => {
      const { user, onClose } = open();
      await user.keyboard("{Control>}f{/Control}");
      const field = await screen.findByRole("textbox", { name: "Search in this view" });
      fireEvent.keyDown(field, { key: "Escape", isComposing: true });
      expect(field).toHaveFocus();
      expect(onClose).not.toHaveBeenCalled();
    });

    it("returns to the table before it clears the search", async () => {
      const { user, source, grid, onClose } = open();
      await user.keyboard("{Control>}f{/Control}");
      const field = await screen.findByRole("textbox", { name: "Search in this view" });
      await user.type(field, "a");
      act(() => screen.getByRole("button", { name: "Clear search" }).focus());
      await user.keyboard("{Escape}");
      expect(grid).toHaveFocus();
      expect(field).toHaveValue("a");
      await user.keyboard("{Escape}");
      expect(field).not.toBeInTheDocument();
      expect(source.last("query").query.search).toBe("");
      expect(onClose).not.toHaveBeenCalled();
    });

    it.each([/^View:/, "Sort", "Group", "Columns"])("closes the popup of the button %s, and returns to the table", async (name) => {
      const { user, grid, onClose } = open();
      await user.click(screen.getByRole("button", { name }));
      const popup = await screen.findByRole(typeof name === "string" && name !== "Columns" ? "dialog" : "menu");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(popup).not.toBeInTheDocument());
      await waitFor(() => expect(grid).toHaveFocus());
      expect(onClose).not.toHaveBeenCalled();
    });

    it("closes the base from a button if there is no table", async () => {
      const source = new TestSource();
      const onClose = vi.fn();
      render(
        <SambeeThemeProvider>
          <BaseView title="Projects" source={source} onClose={onClose} onOpenNote={vi.fn()} />
        </SambeeThemeProvider>
      );
      source.send({ type: "failed", requestId: null, problem: { kind: "file", reason: "connection" } });
      act(() => screen.getByRole("button", { name: "Retry" }).focus());
      await userEvent.keyboard("{Escape}");
      expect(onClose).toHaveBeenCalledOnce();
    });
  });

  it("shows the shortcuts in its menus, but Enter only where it opens the note", async () => {
    const { user } = open();
    const items = () =>
      screen.getAllByRole("menuitem").map((item) => within(item).queryByText(/./, { selector: "kbd" })?.textContent ?? null);
    const closeMenu = async () => {
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    };
    fireEvent.contextMenu(screen.getByText("Beta"));
    expect(items()).toEqual(["Enter", "Ctrl+C"]);
    await closeMenu();
    fireEvent.contextMenu(screen.getByText("Done", { selector: ".base-text:not(.base-header *)" }));
    expect(items()).toEqual([null, "Ctrl+C", "F2"]);
    await closeMenu();
    await user.click(screen.getByRole("button", { name: "More actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Keyboard shortcuts ?" }));
    const help = await screen.findByRole("dialog");
    expect(within(help).getByText("Copy cell")).toBeInTheDocument();
  });

  const sendNewResults = (source: TestSource, order: number[]) =>
    source.send({ type: "result", requestId: null, result: result({ order: Uint32Array.from(order) }) });

  it("shows new data at once, also while the user works in the table, and keeps the current note", async () => {
    const { user, source, names, current } = open();
    await user.keyboard("{ArrowDown}");
    expect(current()).toHaveTextContent("Beta");
    sendNewResults(source, [1, 2, 0]);
    expect(names()).toEqual(["Beta", "Gamma", "Alpha"]);
    expect(current()).toHaveTextContent("Beta");
    expect(screen.queryByText("New results")).not.toBeInTheDocument();
  });

  it.each([
    ["an editor", "{ArrowRight}{F2}", "combobox"],
    ["a menu", "{Shift>}{F10}{/Shift}", "menu"],
  ])("shows new results only after the user closes %s", async (_case, keys, role) => {
    const { user, source, grid, names } = open();
    await user.keyboard(keys);
    expect(await screen.findByRole(role)).toBeInTheDocument();
    const queries = () => source.requests.filter(({ type }) => type === "query").length;
    const before = queries();
    sendNewResults(source, [2, 0, 1]);
    // A menu hides the table from screen readers.
    const shown = within(grid).getAllByRole("rowheader", { hidden: true });
    expect(shown.map((cell) => cell.textContent)).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(screen.queryByText("New results")).not.toBeInTheDocument();
    expect(queries()).toBe(before);

    await user.keyboard("{Escape}");
    await waitFor(() => expect(queries()).toBe(before + 1));
    source.answer({ order: Uint32Array.from([2, 0, 1]) });
    expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
  });

  it("does not change the views while the user edits a cell", async () => {
    const { user, source, names } = open();
    await user.keyboard("{ArrowRight}{F2}");
    const before = source.last("query").requestId;
    source.send({ type: "base", scope: "Projects", views: [{ id: "New", name: "New" }] });
    expect(source.last("query").requestId).toBe(before);
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    await user.keyboard("{Escape}");
    expect(source.last("query").query.viewId).toBe("New");
  });

  describe("automatic checks", () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    const wait = (milliseconds: number) => act(() => vi.advanceTimersByTime(milliseconds));
    const checks = (source: TestSource) => source.requests.filter(({ type }) => type === "check").length;
    const LONG_MS = 60_000;
    const listing: BaseStatus["update"] = { phase: "listing", read: 0, total: 0 };

    it("looks for changes again and again, and shows nothing if nothing changed", () => {
      const { source } = open();
      source.send({ type: "status", status: status() });
      const before = document.body.innerHTML;
      for (const count of [1, 2, 3]) {
        wait(LONG_MS);
        expect(checks(source)).toBe(count);
        source.send({ type: "status", status: status({ update: listing }) });
        wait(LOADING_INDICATOR_DELAY_MS * 2);
        expect(document.body.innerHTML).toBe(before);
        source.send({ type: "status", status: status() });
        expect(document.body.innerHTML).toBe(before);
      }
    });

    it("shows that it reads changed notes", () => {
      const { source } = open();
      source.send({ type: "status", status: status() });
      wait(AUTOMATIC_CHECK.MIN_PAUSE_MS);
      source.send({ type: "status", status: status({ update: { phase: "reading", read: 0, total: 200 } }) });
      wait(LOADING_INDICATOR_DELAY_MS);
      expect(screen.getByRole("progressbar", { name: "Updating" })).toBeInTheDocument();
      source.send({ type: "status", status: status() });
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    });

    it("says that it cannot read the base, and removes the message after the next successful check", () => {
      const { source, names } = open();
      source.send({ type: "status", status: status() });
      wait(AUTOMATIC_CHECK.MIN_PAUSE_MS);
      source.send({ type: "failed", requestId: null, problem: { kind: "file", reason: "connection" } });
      expect(screen.getByRole("alert")).toHaveTextContent("Sambee could not read this base.");
      wait(AUTOMATIC_CHECK.PAUSE_AFTER_FAILURE_MS - 1);
      expect(checks(source)).toBe(1);
      wait(1);
      expect(checks(source)).toBe(2);
      source.send({ type: "status", status: status({ update: listing }) });
      expect(screen.getByRole("alert")).toBeInTheDocument();
      source.send({ type: "status", status: status() });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    });

    it("waits while the user edits a cell, and does not start a stopped worker again", () => {
      const { source, grid } = open();
      source.send({ type: "status", status: status() });
      fireEvent.keyDown(grid, { key: "ArrowRight" });
      fireEvent.keyDown(grid, { key: "F2" });
      wait(LONG_MS);
      expect(checks(source)).toBe(0);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape" });
      wait(0);
      expect(checks(source)).toBe(1);
      source.send({ type: "failed", requestId: null, problem: { kind: "slow", expression: "a" } });
      wait(LONG_MS);
      expect(checks(source)).toBe(1);
    });
  });

  it("has a button to look for changes if this is slow, and then never does it by itself", async () => {
    const { user, source, grid } = open();
    const button = () => screen.queryByRole("button", { name: "Refresh" });
    source.send({ type: "status", status: status() });
    expect(button()).not.toBeInTheDocument();
    source.send({ type: "status", status: status({ checkPause: null }) });
    window.dispatchEvent(new Event("focus"));
    expect(source.requests.some(({ type }) => type === "check")).toBe(false);

    await user.click(button() as HTMLElement);
    expect(source.requests.filter(({ type }) => type === "refresh")).toHaveLength(1);
    expect(grid).toHaveFocus();
    expect(button()).toBeDisabled();
    source.send({ type: "status", status: status({ checkPause: null, update: { phase: "listing", read: 0, total: 0 } }) });
    expect(button()).toBeDisabled();
    source.send({ type: "status", status: status({ checkPause: null }) });
    expect(button()).toBeEnabled();
  });

  it("fills empty cells during the first reading, but does not move the rows while the user works in the table", async () => {
    const send = (rows: BaseRow[], order: number[], isEarly: boolean) => {
      const settings = { columns: COLUMNS, rowHeight: "short" as const, total: rows.length, early: isEarly };
      const data = { revision: "1", settings, rows };
      source.send({ type: "result", requestId: null, result: result({ data, order: Uint32Array.from(order) }, null) });
    };
    const { user, source, grid, names } = open();
    send([row("Alpha", ""), row("Beta", ""), row("Gamma", "")], [0, 1, 2], true);
    await user.keyboard("{ArrowDown}");
    send([row("Alpha", "Open"), row("Beta", ""), row("Gamma", "")], [0, 1, 2], true);
    expect(within(grid).getByText("Open")).toBeInTheDocument();
    expect(screen.queryByText("New results")).not.toBeInTheDocument();

    send([row("Alpha", "Open"), row("Beta", "Paid"), row("Gamma", "")], [1, 0, 2], true);
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(within(grid).getByText("Paid")).toBeInTheDocument();
    expect(screen.getByText("New results")).toBeInTheDocument();

    // The first reading is complete, so the rows move only one time.
    send([row("Alpha", "Open"), row("Beta", "Paid"), row("Gamma", "Open")], [1, 0, 2], false);
    expect(names()).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(screen.queryByText("New results")).not.toBeInTheDocument();
  });

  it("shows the number of results only above the table, and a summary in each column that has one", () => {
    const { source, grid } = open({
      summaries: {
        "file.name": { kind: "empty", value: { type: "number", value: 2 } },
        "formula.score": { kind: "sum", value: { type: "number", value: 6 } },
      },
    });
    source.send({ type: "status", status: status() });
    expect(screen.getByTitle("3 results")).toHaveTextContent(/^3 results$/);
    expect(grid).not.toHaveTextContent("3 results");
    const summaries = within(within(grid).getAllByRole("row").at(-1) as HTMLElement).getAllByRole("gridcell");
    const visibleTexts = (cell: HTMLElement | undefined) =>
      [...(cell?.querySelectorAll(".base-text") ?? [])].map((text) => text.textContent);
    expect(visibleTexts(summaries[0])).toEqual(["Empty", "2"]);
    expect(summaries[1]).toBeEmptyDOMElement();
    expect(visibleTexts(summaries.at(-1))).toEqual(["Sum", "6"]);
  });

  it.each([
    ["the full name of a summary if it fits", "stddev", 300, "Standard deviation"],
    ["an abbreviation in a narrow column", "stddev", 80, "Std dev"],
    ["the word for a value in a narrow column with checkboxes", "unchecked", 80, "No"],
  ] as const)("shows %s", (_case, kind, width, label) => {
    const { grid } = open({
      widths: Object.fromEntries(COLUMNS.map(({ id }) => [id, width])),
      summaries: { "formula.score": { kind, value: { type: "number", value: 6 } } },
    });
    const full = { stddev: "Standard deviation", unchecked: "Not checked" }[kind];
    expect(grid.querySelector(".base-summary-label")).toHaveTextContent(label);
    // The tooltip and screen readers always get the full name.
    expect(screen.getByRole("gridcell", { name: `${full} 6` })).toBeInTheDocument();
    expect(within(grid).getByText("6")).toHaveAttribute("title", `${full}\n6`);
  });

  describe("hidden columns", () => {
    it("shows and hides columns, and keeps the current column", async () => {
      const { user, source, current } = open();
      await user.keyboard("{End}");
      await user.click(screen.getByRole("button", { name: "Columns" }));
      const menu = await screen.findByRole("menu", { name: "Columns" });
      expect(within(menu).queryByRole("menuitemcheckbox", { name: "Name" })).not.toBeInTheDocument();
      const status = within(menu).getByRole("menuitemcheckbox", { name: "Status" });
      await user.click(status);
      source.answerColumns();
      await user.click(within(menu).getByRole("menuitemcheckbox", { name: "Tags" }));
      source.answerColumns();
      expect(status).toHaveAttribute("aria-checked", "false");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(menu).not.toBeInTheDocument());
      expect(headers()).toEqual(["Name", "Done", "Score"]);
      expect(current()).toHaveAttribute("aria-colindex", "3");
      expect(current()).toHaveTextContent("1");

      await user.click(screen.getByRole("button", { name: "Reset view" }));
      source.answerColumns();
      expect(headers()).toEqual(["Name", "Status", "Done", "Tags", "Score"]);
      expect(current()).toHaveAttribute("aria-colindex", "5");
      expect(screen.queryByRole("button", { name: "Reset view" })).not.toBeInTheDocument();
    });

    it("hides a column from the menu of its header, but never the name", async () => {
      const { user, source, grid, current } = open();
      fireEvent.contextMenu(screen.getByRole("columnheader", { name: "Name" }));
      expect(await screen.findByRole("menuitem", { name: "Sort ascending" })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: "Hide column" })).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
      fireEvent.contextMenu(screen.getByRole("columnheader", { name: "Score" }));
      await user.click(await screen.findByRole("menuitem", { name: "Hide column" }));
      source.answerColumns();
      await waitFor(() => expect(headers()).toEqual(["Name", "Status", "Done", "Tags"]));
      expect(current()).toHaveTextContent("Tags");
      expect(grid).toHaveAttribute("aria-colcount", "4");
    });

    it("edits the correct property", async () => {
      const { user, source, current } = open();
      await hideColumn(user, source, "Status");
      screen.getByRole("grid").focus();
      await user.keyboard("{ArrowRight} ");
      expect(source.last("edit-cell")).toMatchObject({
        rowId: "Alpha.md",
        columnId: "note.done",
        value: { type: "checkbox", value: true },
      });
      expect(within(current()!).getByRole("img", { name: "Yes" })).toBeInTheDocument();
    });
  });

  it("offers the other views as commands", async () => {
    const { user, source } = open();
    fireEvent.keyDown(document.body, { key: "p", ctrlKey: true });
    const search = await screen.findByRole("combobox", { name: "Search commands" });
    expect(screen.queryByRole("option", { name: /View: All/ })).not.toBeInTheDocument();
    await user.type(search, "view: open{Enter}");
    await waitFor(() => expect(source.last("query").query.viewId).toBe("Open"));
  });

  it("collapses groups with the keyboard, and shows their summaries with a label in the title", async () => {
    const groups: BaseGroup[] = [
      {
        id: "open",
        value: text("Open"),
        count: 2,
        summaries: { "formula.score": { kind: "average", value: { type: "number", value: 2 } } },
      },
      { id: "empty", value: null, count: 1, summaries: { "formula.score": { kind: "average", value: null } } },
    ];
    const summaries: BaseSummaries = { "formula.score": { kind: "average", value: { type: "number", value: 2 } } };
    const { user, grid, current, names } = open({ groups, summaries, order: Uint32Array.from([0, 2, 1]) });
    const [withValue, withoutValue] = ["Open", "No value"].map(
      (name) => within(grid).getByRole("rowheader", { name: new RegExp(name) }).parentElement
    );
    expect(withValue?.querySelector(".base-summary-label")).toHaveTextContent("Average");
    // A label without a value would not help the user.
    expect(withoutValue?.querySelector(".base-summary-label")).not.toBeInTheDocument();
    expect(current()).toHaveTextContent("Alpha");
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    expect(names()).toEqual(["Open2", "No value1", "Beta"]);
    const title = within(grid).getAllByRole("row", { expanded: false });
    expect(title).toHaveLength(1);
    expect(title[0]).toHaveTextContent("Average2");
    await user.keyboard("{ArrowRight}");
    expect(names()).toContain("Gamma");
  });

  it("collapses only one of two groups that show the same value", async () => {
    const minute: CellValue = { type: "datetime", value: "2026-12-30T12:32" };
    const groups: BaseGroup[] = ["1", "2"].map((id) => ({ id, value: minute, count: id === "1" ? 2 : 1, summaries: {} }));
    const { user, grid, names } = open({ groups, order: Uint32Array.from([0, 2, 1]) });
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    expect(within(grid).getAllByRole("row", { expanded: false })).toHaveLength(1);
    expect(names()).toContain("Beta");
    expect(names()).not.toContain("Alpha");
  });

  describe("states", () => {
    /** Opens a base that has no results. */
    function openWithProblem(problem: BaseProblem, props: Partial<ComponentProps<typeof BaseView>> = {}) {
      const source = new TestSource();
      render(
        <SambeeThemeProvider>
          <BaseView title="Projects" source={source} onClose={vi.fn()} onOpenNote={vi.fn()} {...props} />
        </SambeeThemeProvider>
      );
      source.send({ type: "failed", requestId: null, problem });
      return { source, user: userEvent.setup() };
    }

    it.each<[BaseProblem, string, string]>([
      [
        { kind: "invalid", problem: "syntax", line: 12, setting: null },
        "This base has an error in line 12. The text is not valid YAML.",
        "Open as text",
      ],
      [
        { kind: "invalid", problem: "setting", line: 3, setting: "filters" },
        "This base has an error in line 3. The value of filters is not valid.",
        "Open as text",
      ],
      [{ kind: "not-supported", name: "file.backlinks" }, "This view uses file.backlinks. Sambee does not support it yet.", "Open as text"],
      [
        { kind: "notes", problem: "companion-update", path: null },
        "Update Sambee Companion to open bases on local drives.",
        "Show download",
      ],
      [{ kind: "notes", problem: "access-denied", path: "Clients" }, "Sambee has no access to the folder Clients.", "Open as text"],
      [{ kind: "notes", problem: "too-many-notes", path: null }, "Sambee can read 20,000 notes", "Open as text"],
      [{ kind: "slow", expression: "score" }, "This expression takes too long: score", "Retry"],
    ])("explains %j and offers an action", async (problem, message, action) => {
      const onOpenAsText = vi.fn();
      const onUpdateCompanion = vi.fn();
      const { source, user } = openWithProblem(problem, { onOpenAsText, onUpdateCompanion });
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      await user.click(screen.getByRole("button", { name: action }));
      const refreshed = source.restart.mock.calls.length;
      expect([onOpenAsText.mock.calls.length, onUpdateCompanion.mock.calls.length, refreshed]).toEqual(
        { "Open as text": [1, 0, 0], "Show download": [0, 1, 0], Retry: [0, 0, 1] }[action]
      );
    });

    it("keeps the view menu if only one view has a problem", async () => {
      const { user, source, grid } = open();
      await user.click(screen.getByRole("button", { name: "View: All" }));
      await user.click(screen.getByRole("menuitem", { name: "Open" }));
      const { requestId, query } = source.last("query");
      expect(query.viewId).toBe("Open");
      await waitFor(() => expect(grid).toHaveFocus());
      source.send({ type: "failed", requestId, problem: { kind: "not-supported", name: "file.backlinks" } });
      expect(screen.queryByRole("grid")).not.toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent("file.backlinks");
      await user.click(screen.getByRole("button", { name: "View: Open" }));
      await user.click(screen.getByRole("menuitem", { name: "All" }));
      source.answer();
      await waitFor(() => expect(screen.getByRole("grid")).toHaveFocus());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("offers Cancel while the server works for another base", async () => {
      const source = new TestSource();
      const onClose = vi.fn();
      render(
        <SambeeThemeProvider>
          <BaseView title="Projects" source={source} onClose={onClose} onOpenNote={vi.fn()} />
        </SambeeThemeProvider>
      );
      source.send({ type: "status", status: status({ complete: false, update: { phase: "waiting", read: 0, total: 0 } }) });
      await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      expect(onClose).toHaveBeenCalledOnce();
    });

    it("shows the progress of the first reading, but only a small indicator for later updates", async () => {
      const { source } = open();
      source.send({
        type: "status",
        status: status({ complete: false, updatedAt: null, update: { phase: "reading", read: 420, total: 1000 } }),
      });
      expect(await screen.findByText("Reading notes: 420 of 1,000")).toBeInTheDocument();
      source.send({ type: "status", status: status({ update: { phase: "reading", read: 1, total: 2 } }) });
      expect(screen.queryByText(/Reading notes/)).not.toBeInTheDocument();
      expect(screen.getByRole("progressbar", { name: "Updating" })).toBeInTheDocument();
      source.send({ type: "status", status: status() });
      expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    });

    it("says how old the results are after a lost connection, and continues an incomplete update", async () => {
      const { user, source } = open();
      source.send({ type: "status", status: status({ problem: "connection", updatedAt: Date.now() }) });
      expect(screen.getByRole("alert")).toHaveTextContent(/^The connection was lost\. These results are from \d+:\d\d/);
      // A time without a date would be wrong for old results.
      source.send({ type: "status", status: status({ problem: "connection", updatedAt: new Date(2025, 5, 4, 14, 32).getTime() }) });
      expect(screen.getByRole("alert")).toHaveTextContent(/These results are from Jun 4, 2025, 2:32\sPM\./);
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect(source.last("refresh")).toBeDefined();
      source.send({
        type: "status",
        status: status({ problem: "time-limit", complete: false, updatedAt: null, notes: { read: 8200, total: 15000 } }),
      });
      expect(screen.getByRole("alert")).toHaveTextContent("Results are incomplete. Sambee read 8,200 of 15,000 notes.");
      expect(screen.getByRole("button", { name: "Continue" })).toBeInTheDocument();
    });

    it("lists what is missing in the results", async () => {
      const { user, source } = open();
      source.send({
        type: "status",
        status: status({
          incompleteNotes: { items: [{ path: "Projects/Big.md", reason: "too_large" }], count: 3 },
          deniedFolders: { items: ["Projects/Private"], count: 1 },
        }),
      });
      await user.click(
        screen.getByRole("button", {
          name: "Show details: Sambee has no access to 1 folder. Its notes are not in the results.",
        })
      );
      const dialog = await screen.findByRole("dialog");
      expect(dialog).toHaveTextContent("Projects/Private");
      expect(dialog).toHaveTextContent("3 notes are missing or incomplete.");
      expect(dialog).toHaveTextContent("Projects/Big.mdThe note is larger than 1 MiB.");
      expect(dialog).toHaveTextContent("And 2 more");
    });

    it.each([
      [{ notes: { read: 0, total: 0 } }, "There are no notes in Projects."],
      [{}, "No notes match the filters of this view."],
    ])("explains an empty table: %j", (overrides, message) => {
      const { source } = open({ order: new Uint32Array() }, {});
      source.send({ type: "status", status: status({ ...overrides, complete: false, update: { phase: "listing", read: 0, total: 0 } }) });
      expect(screen.queryByText(message)).not.toBeInTheDocument();
      source.send({ type: "status", status: status(overrides) });
      expect(screen.getByText(message)).toBeInTheDocument();
    });
  });

  it("opens the commands with the keyboard", async () => {
    const onOpenAsText = vi.fn();
    const { user, source } = open({}, { onOpenAsText });
    fireEvent.keyDown(document.body, { key: "p", ctrlKey: true });
    await user.type(await screen.findByRole("combobox", { name: "Search commands" }), "refresh");
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual([
      expect.stringMatching(/^Refresh.*R$/),
      "Refresh all notes",
    ]);
    await user.keyboard("{ArrowDown}{Enter}");
    await waitFor(() => expect(source.last("rebuild")).toBeDefined());
    await waitFor(() => expect(screen.queryByRole("combobox")).not.toBeInTheDocument());
    fireEvent.keyDown(document.body, { key: "p", ctrlKey: true });
    await user.type(await screen.findByRole("combobox", { name: "Search commands" }), "as text{Enter}");
    await waitFor(() => expect(onOpenAsText).toHaveBeenCalledOnce());
  });

  it("moves the current cell to the last column if the base has fewer columns after a refresh", () => {
    const { source, current } = open();
    fireEvent.click(screen.getByRole("columnheader", { name: /Score/ }));
    expect(current()).toHaveTextContent("Score");
    const rows = ROWS.map(({ id, cells }) => ({ id, cells: cells.slice(0, 2) }));
    const settings = { columns: COLUMNS.slice(0, 2), rowHeight: "short", total: rows.length } as const;
    source.answer({ data: { revision: "2", settings, rows } });
    expect(headers()).toEqual(["Name", "Status"]);
    expect(current()).toHaveTextContent("Status");
  });

  it("looks the same when the user returns from a note", async () => {
    const memory = createRef<BaseViewMemory>() as { current: BaseViewMemory | null };
    const first = open({ order: Uint32Array.from([2, 1, 0]) }, { memory });
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
    await first.user.type(await screen.findByRole("textbox", { name: "Search in this view" }), "a");
    await first.user.click(screen.getByRole("columnheader", { name: /Status/ }));
    first.source.answer({ order: Uint32Array.from([2, 1, 0]) }, null);
    await hideColumn(first.user, first.source, "Done");
    first.grid.focus();
    await first.user.keyboard("{ArrowDown}{ArrowDown}");
    expect(first.current()).toHaveTextContent("Done");
    first.unmount();

    // The source and its unsaved changes stay in memory.
    const source = new TestSource(first.source.draft);
    render(
      <SambeeThemeProvider>
        <BaseView title="Projects" source={source} onClose={vi.fn()} onOpenNote={vi.fn()} memory={memory} />
      </SambeeThemeProvider>
    );
    const grid = screen.getByRole("grid");
    const current = () => document.getElementById(grid.getAttribute("aria-activedescendant") ?? "");
    expect(grid).toHaveFocus();
    expect(current()).toHaveTextContent("Done");
    expect(screen.getByRole("textbox", { name: "Search in this view" })).toHaveValue("a");
    source.send({ type: "base", scope: "Projects", views: VIEWS });
    expect(source.last("query").query).toEqual({ viewId: "All", search: "a" });
    expect(headers()).toEqual(["Name", "Status", "Tags", "Score"]);
    expect(screen.getByRole("columnheader", { name: "Status" })).toHaveAttribute("aria-sort", "ascending");
    expect(screen.getByRole("button", { name: "Save view" })).toBeInTheDocument();
    // The user saved the note, and now it is at another position.
    source.answer({ order: Uint32Array.from([1, 2, 0]) }, [row("Alpha", "Open"), row("Beta", "Finished"), row("Gamma", "Open")]);
    expect(current()).toHaveTextContent("Finished");
  });

  it("moves the highlight to a selected note only if this note does not open", async () => {
    const memory = createRef<BaseViewMemory>() as { current: BaseViewMemory | null };
    const props = { title: "Projects", source: new TestSource(), onClose: vi.fn(), onOpenNote: vi.fn(), memory };
    const view = (changes: Partial<ComponentProps<typeof BaseView>> = {}) => (
      <SambeeThemeProvider>
        <BaseView {...props} {...changes} />
      </SambeeThemeProvider>
    );
    const { rerender, unmount } = render(view());
    props.source.send({ type: "base", scope: "Projects", views: VIEWS });
    props.source.answer();
    const current = () => document.getElementById(screen.getByRole("grid").getAttribute("aria-activedescendant") ?? "");

    fireEvent.click(screen.getByText("Gamma"));
    expect(props.onOpenNote).toHaveBeenLastCalledWith("Gamma.md");
    expect(current()).toHaveTextContent("Alpha");
    rerender(view({ busy: true }));
    expect(current()).toHaveTextContent("Alpha");
    rerender(view({ busy: false }));
    expect(current()).toHaveTextContent("Gamma");

    fireEvent.click(screen.getByText("Beta"));
    rerender(view({ openProblem: { message: "There is no viewer." } }));
    expect(current()).toHaveTextContent("Beta");
    expect(screen.getByText("There is no viewer.")).toBeInTheDocument();

    // After a return from the note, its row is the current one.
    fireEvent.click(screen.getByText("Alpha"));
    expect(current()).toHaveTextContent("Beta");
    unmount();
    expect(memory.current).toMatchObject({ active: { item: 0, column: 0 }, activeIdentity: "row:Alpha.md" });
  });

  describe("cell editing", () => {
    const changed = (source: TestSource, changedRow: BaseRow, orderChanged = false, value = source.last("edit-cell").value) =>
      source.send({
        type: "cell-changed",
        requestId: source.last("edit-cell").requestId,
        value,
        rowId: source.last("edit-cell").rowId,
        columnId: source.last("edit-cell").columnId,
        rows: [changedRow],
        groups: null,
        summaries: {},
        orderChanged,
      });
    const saved = (source: TestSource, requestId = source.last("edit-cell").requestId) =>
      source.send({ type: "cell-saved", requestIds: [requestId] });
    const notSaved = (source: TestSource, problem: CellSaveProblem, requestId = source.last("edit-cell").requestId) =>
      source.send({ type: "cell-save-failed", requestIds: [requestId], problem });
    const editStatus = (user: ReturnType<typeof userEvent.setup>, value: string) =>
      user.keyboard(`{F2}{Control>}a{/Control}${value}{Enter}`);

    it("shows the value at once, keeps the row in place, and restores value and order with undo", async () => {
      const { user, source, grid, current, names } = open();
      await user.keyboard("{ArrowRight}{F2}");
      const input = await screen.findByRole("combobox", { name: "Edit Status" });
      expect(input).toHaveFocus();
      await user.clear(input);
      await user.keyboard("Waiting{Enter}");
      expect(source.last("edit-cell")).toMatchObject({ rowId: "Alpha.md", columnId: "note.status", value: text("Waiting") });
      expect(current()).toHaveTextContent("Waiting");
      expect(grid).toHaveFocus();
      changed(source, row("Alpha", "Waiting"), true);
      expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
      expect(screen.getByText("New results")).toBeInTheDocument();
      await user.keyboard("{Control>}z{/Control}");
      const { requestId: undoOf } = source.last("edit-cell");
      const undo = source.last("undo-cell");
      expect(undo).toMatchObject({ rowId: "Alpha.md", columnId: "note.status", undoOf, value: text("Open"), previous: text("Waiting") });
      expect(current()).toHaveTextContent("Open");
      const answer = { rows: [row("Alpha", "Open")], groups: null, summaries: {}, orderChanged: false };
      source.send({ ...undo, type: "cell-changed", value: text("Open"), ...answer });
      expect(screen.queryByText("New results")).not.toBeInTheDocument();
    });

    it("shows the values of formulas also while new results wait, but not after a change of the columns", async () => {
      const { source, grid } = open();
      const withScore = (value: number): BaseRow => {
        const { id, cells } = row("Alpha", "Open");
        return { id, cells: cells.with(4, { type: "number", value }) };
      };
      source.send({ type: "rows-changed", rows: [withScore(41)], groups: null, summaries: {}, orderChanged: true });
      expect(screen.getByText("New results")).toBeInTheDocument();
      sendNewResults(source, [2, 0, 1]);
      source.send({ type: "rows-changed", rows: [withScore(42)], groups: null, summaries: {}, orderChanged: false });
      expect(within(grid).getByText("42")).toBeInTheDocument();
      // The table still shows the old order.
      expect(screen.getByText("New results")).toBeInTheDocument();

      const settings = { columns: COLUMNS.slice(1), rowHeight: "short" as const, total: 3 };
      source.send({ type: "result", requestId: null, result: result({ data: { revision: "2", settings, rows: ROWS } }, null) });
      source.send({ type: "rows-changed", rows: [withScore(43)], groups: null, summaries: {}, orderChanged: false });
      expect(within(grid).getByText("42")).toBeInTheDocument();
    });

    it("changes a cell again while its first value is not saved", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}{ArrowRight} ");
      const first = source.last("edit-cell").requestId;
      expect(source.last("edit-cell").value).toEqual({ type: "checkbox", value: true });
      await user.keyboard(" ");
      expect(source.last("edit-cell").value).toEqual({ type: "checkbox", value: false });
      saved(source, first);
      expect(within(current()!).getByRole("img", { name: "No" })).toBeInTheDocument();
    });

    it("keeps an edit when data from before the edit arrives", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      source.send({ type: "result", requestId: null, result: result() });
      expect(current()).toHaveTextContent("Waiting");
      saved(source);
      expect(current()).toHaveTextContent("Waiting");
    });

    it("moves the row of an edit only with Update, also if another program changed something", async () => {
      const { user, source, names } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      // The source has not answered the edit, so the table does not know if the row must move.
      sendNewResults(source, [2, 0, 1]);
      expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
      changed(source, row("Alpha", "Waiting"), true);
      saved(source);
      sendNewResults(source, [2, 1]);
      expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
      await user.click(screen.getByRole("button", { name: "Show" }));
      source.answer({ order: Uint32Array.from([2, 1]) });
      expect(names()).toEqual(["Gamma", "Beta"]);
      expect(screen.queryByText("New results")).not.toBeInTheDocument();
    });

    it("shows new results after the save if the edit does not move the row", async () => {
      const { user, source, names } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      sendNewResults(source, [2, 0, 1]);
      changed(source, row("Alpha", "Waiting"));
      const before = source.last("query").requestId;
      saved(source);
      expect(source.last("query").requestId).toBeGreaterThan(before);
      source.answer({ order: Uint32Array.from([2, 0, 1]) });
      expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
    });

    it("mentions a save only if it is slow, and never in the cell", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      const content = current()?.innerHTML;
      expect(screen.queryByText("Saving")).not.toBeInTheDocument();
      expect(await screen.findByText("Saving", {}, { timeout: 2_000 })).toBeInTheDocument();
      expect(current()?.innerHTML).toBe(content);
      saved(source);
      expect(screen.queryByText("Saving")).not.toBeInTheDocument();
      expect(screen.getByText("Saved: Status")).toBeInTheDocument();
      expect(current()?.innerHTML).toBe(content);
    });

    it("offers another attempt if other changes of the note prevented the save", async () => {
      const { user, source } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      notSaved(source, { kind: "conflict" });
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Not saved: Status. Another program changes Alpha again and again. Wait a moment, then try again."
      );
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect(source.last("retry-cell")).toMatchObject({ rowId: "Alpha.md", columnId: "note.status", replace: false });
    });

    it("marks a value that is not saved, says why, and saves it again on request", async () => {
      const { user, source, current, grid } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      notSaved(source, { kind: "locked" });
      expect(current()).toHaveTextContent("Waiting");
      expect(current()).toHaveAttribute("aria-invalid", "true");
      const alert = "Not saved: Status. Alpha is open for editing in another place.";
      expect(screen.getByRole("alert")).toHaveTextContent(alert);
      await user.click(screen.getByRole("button", { name: "Retry" }));
      expect(source.last("retry-cell")).toMatchObject({ rowId: "Alpha.md", columnId: "note.status", replace: false });
      expect(grid).toHaveFocus();
      expect(current()).not.toHaveAttribute("aria-invalid");
      notSaved(source, { kind: "locked" });
      expect(screen.getByRole("alert")).toHaveTextContent(alert);
      // The same value again is also a new attempt.
      await user.keyboard("{F2}{Enter}");
      expect(source.requests.filter(({ type }) => type === "retry-cell")).toHaveLength(2);
      saved(source);
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("gives up a value that is not saved", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      notSaved(source, { kind: "missing" });
      expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
      await user.click(screen.getByRole("button", { name: "Discard" }));
      expect(source.last("discard-cell")).toMatchObject({ rowId: "Alpha.md", columnId: "note.status" });
      expect(current()).toHaveTextContent("Open");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("lets the user choose if another program changed the value", async () => {
      const { user, source } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      notSaved(source, { kind: "changed", value: text("Done") });
      expect(screen.getByRole("alert")).toHaveTextContent("In Alpha, Status is now Done.");
      await user.click(screen.getByRole("button", { name: "Keep mine" }));
      expect(source.last("retry-cell").replace).toBe(true);
      notSaved(source, { kind: "changed", value: null });
      expect(screen.getByRole("alert")).toHaveTextContent("In Alpha, Status has no value now.");
      await user.click(screen.getByRole("button", { name: "Use saved value" }));
      expect(source.last("discard-cell").rowId).toBe("Alpha.md");
    });

    it("sends the value from the start of the edit if the row changes while the editor is open", async () => {
      const { user, source } = open();
      await user.keyboard("{ArrowRight}{F2}{Control>}a{/Control}Wait");
      source.send({ type: "rows-changed", rows: [row("Alpha", "Done")], groups: null, summaries: {}, orderChanged: false });
      await user.keyboard("ing{Enter}");
      expect(source.last("edit-cell")).toMatchObject({ value: text("Waiting"), previous: text("Open") });
    });

    it("does not write the old value if the user did not change the text while the row got a new value", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}{F2}");
      source.send({ type: "rows-changed", rows: [row("Alpha", "Done")], groups: null, summaries: {}, orderChanged: false });
      await user.keyboard("{Enter}");
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
      expect(current()).toHaveTextContent("Done");
    });

    it("skips an edit that the user gave up when it undoes the edits before it", async () => {
      const { user, source } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      const { requestId: first } = source.last("edit-cell");
      saved(source);
      for (const value of ["Paused", "Later"]) await editStatus(user, value);
      source.send({
        type: "cell-save-failed",
        requestIds: [first + 1, first + 2],
        problem: { kind: "changed", value: text("Done") },
      });
      await user.click(screen.getByRole("button", { name: "Use saved value" }));
      await user.keyboard("{Control>}z{/Control}");
      expect(source.last("undo-cell")).toMatchObject({ undoOf: first, value: text("Open"), previous: text("Waiting") });
      expect(source.requests.filter(({ type }) => type === "undo-cell")).toHaveLength(1);
      await user.keyboard("{Control>}z{/Control}");
      expect(source.requests.filter(({ type }) => type === "undo-cell")).toHaveLength(1);
    });

    it("cannot undo an edit that the user gave up to open a note", async () => {
      const memory = createRef<BaseViewMemory | null>();
      const first = open({}, { memory });
      await first.user.keyboard("{ArrowRight}");
      await editStatus(first.user, "Waiting");
      saved(first.source);
      await editStatus(first.user, "Paused");
      notSaved(first.source, { kind: "locked" });
      first.unmount();
      expect(memory.current?.data.undoStack).toMatchObject([{ value: text("Waiting") }]);
    });

    it("saves all cells again that failed for the same reason", async () => {
      const { user, source } = open();
      await user.keyboard("{ArrowRight}");
      for (const value of ["Waiting", "Paused"]) {
        await editStatus(user, value);
        notSaved(source, { kind: "connection" });
        await user.keyboard("{ArrowDown}");
      }
      expect(screen.getByRole("alert")).toHaveTextContent("1 more cell is not saved.");
      await user.click(screen.getByRole("button", { name: "Retry" }));
      const retried = source.requests.flatMap((request) => (request.type === "retry-cell" ? request.rowId : []));
      expect(retried).toEqual(["Alpha.md", "Beta.md"]);
    });

    it("saves nothing after Escape or without a change", async () => {
      const { user, source, grid } = open();
      await user.keyboard("{ArrowRight}{F2}Other{Escape}");
      expect(grid).toHaveFocus();
      await user.keyboard("{F2}{Enter}");
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
      expect(grid).toHaveFocus();
    });

    it("marks the current value, starts the arrow keys there, and saves typed text instead of a suggestion", async () => {
      const { user, source } = open();
      const active = () => document.getElementById(screen.getByRole("combobox").getAttribute("aria-activedescendant") ?? "");
      await user.keyboard("{ArrowRight}{F2}");
      expect(screen.getByRole("option", { selected: true })).toHaveTextContent("Open");
      expect(active()).toHaveTextContent("Open");
      await user.keyboard("{ArrowDown}");
      expect(active()).toHaveTextContent("Done");
      await user.keyboard("{Enter}");
      expect(source.last("edit-cell").value).toEqual(text("Done"));
      await user.keyboard("{F2}{Control>}a{/Control}Ope");
      expect(active()).toBeNull();
      await user.keyboard("{Enter}");
      expect(source.last("edit-cell").value).toEqual(text("Ope"));
    });

    /** Opens a base with one property. The editor of the first row is open. */
    const openValues = async (values: readonly CellValue[], type: "text" | "list") => {
      const rows = values.map((value, index): BaseRow => ({ id: `${index}.md`, cells: [text(`Note ${index}`), value] }));
      const columns: BaseColumn[] = [COLUMNS[0] as BaseColumn, { id: "note.origin", label: "Origin", type, source: "note" }];
      const { user } = open({
        data: { revision: "1", settings: { columns, rowHeight: "short", total: rows.length }, rows },
        order: Uint32Array.from(rows.keys()),
      });
      await user.keyboard("{ArrowRight}{F2}");
      return { user, options: () => screen.getAllByRole("option").map((option) => option.textContent) };
    };

    it.each(["text", "list"] as const)(
      "suggests the values of a %s column from A to Z, and first the ones that start with the text",
      async (type) => {
        const values = ["Mexican", "Italian", "British", "Italian", "japanese"];
        const { user, options } = await openValues(
          [null, ...values.map((value) => (type === "text" ? text(value) : { type, items: [value] }))],
          type
        );
        expect(options()).toEqual(["British", "Italian", "japanese", "Mexican"]);
        await user.keyboard("it");
        expect(options()).toEqual(["Italian", "British"]);
      }
    );

    it("limits the number of suggestions, but always shows the current value at its position", async () => {
      const values = Array.from({ length: BASE_TABLE.MAX_SUGGESTIONS + 20 }, (_, index) => text(`Value ${index}`));
      const { user, options } = await openValues(values.toReversed(), "text");
      expect(options()).toHaveLength(BASE_TABLE.MAX_SUGGESTIONS + 1);
      expect(options().slice(0, 2)).toEqual(["Value 0", "Value 1"]);
      expect(screen.getAllByRole("option").at(-1)).toHaveAttribute("aria-selected", "true");
      await user.keyboard("Value 11");
      expect(options()).toEqual(["Value 11", ...Array.from({ length: 10 }, (_, index) => `Value 11${index}`)]);
    });

    it("closes the editor without a save if the user selects the current value", async () => {
      const { user, source, grid } = open();
      await user.keyboard("{ArrowRight}{F2}");
      await user.click(screen.getByRole("option", { name: "Open" }));
      expect(grid).toHaveFocus();
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
    });

    describe("links", () => {
      const link = (name: string, target: string | null): CellValue => ({ type: "link", text: name, target });
      const linkRow = (name: string, owner: CellValue): BaseRow => ({ id: `${name}.md`, cells: [link(name, `${name}.md`), owner] });
      const anna = link("Anna", "People/Anna Berg.md");
      const openLinks = (...owners: CellValue[]) => {
        const rows = owners.map((owner, index) => linkRow(`Note ${index + 1}`, owner));
        const columns: BaseColumn[] = [COLUMNS[0] as BaseColumn, { id: "note.owner", label: "Owner", type: "link", source: "note" }];
        const opened = open({
          data: { revision: "1", settings: { columns, rowHeight: "short", total: rows.length }, rows },
          order: Uint32Array.from(rows.keys()),
        });
        opened.source.files = rows.map(({ id }) => linkToFile(id));
        return opened;
      };
      const ownerLink = (current: () => HTMLElement | null) => current()?.querySelector(".base-link");

      it("keeps a link if the text or the file is the same at the end", async () => {
        const { user, source } = openLinks(anna);
        await user.keyboard("{ArrowRight}{F2}{End}x{Backspace}{Enter}");
        await user.keyboard("{F2}{Control>}a{/Control}anna berg{Enter}");
        expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
        await user.keyboard("{F2}");
        await screen.findByRole("option", { name: "Note 1" });
        await user.keyboard("{ArrowDown}{ArrowUp}{Enter}");
        expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
      });

      it("links to the file of a suggestion or of a typed name", async () => {
        const { user, source } = openLinks(anna, link("Björn Dahl", "People/Björn Dahl.md"), null);
        await user.keyboard("{ArrowRight}{F2}{Control>}a{/Control}dahl{ArrowDown}{Enter}");
        expect(source.last("edit-cell").value).toEqual(link("Björn Dahl", "People/Björn Dahl.md"));
        await user.keyboard("{F2}{Control>}a{/Control}note 2{Enter}");
        expect(source.last("edit-cell").value).toEqual(link("Note 2", "Note 2.md"));
      });

      it("shows the folders of files with the same name", async () => {
        const { user } = openLinks(link("Anna", "People/Anna.md"), link("Anna", "Archive/2025/Anna.md"));
        await user.keyboard("{ArrowRight}{F2}");
        const names = screen.getAllByRole("option").map((option) => option.textContent);
        expect(names).toEqual(["AnnaArchive/2025", "AnnaPeople", "Note 1", "Note 2"]);
      });

      it("shows the files of the column before all other files", async () => {
        const { user } = openLinks(link("Zoe", "People/Zoe.md"), link("Ben", "People/Ben.md"));
        await user.keyboard("{ArrowRight}{F2}");
        await screen.findByRole("option", { name: "Note 1" });
        const names = () => screen.getAllByRole("option").map((option) => option.textContent);
        expect(names()).toEqual(["Ben", "Zoe", "Note 1", "Note 2"]);
      });

      it("says that there is no note, and shows the file that the source finds, also after the save", async () => {
        const { user, source, current } = openLinks(anna);
        await user.keyboard("{ArrowRight}{F2}{Control>}a{/Control}Chiara");
        expect(screen.getByRole("option")).toHaveTextContent("No note with this name");
        await user.keyboard("{Enter}");
        const typed = source.last("edit-cell").value;
        expect(typed).toEqual(link("Chiara", null));
        expect(ownerLink(current)).toHaveClass("base-link-missing");
        const found = link("Chiara", "People/Chiara.md");
        changed(source, linkRow("Note 1", found), false, found);
        expect(ownerLink(current)).not.toHaveClass("base-link-missing");
        saved(source);
        expect(ownerLink(current)).not.toHaveClass("base-link-missing");
      });
    });

    it("adds tags with Enter, saves with an empty Enter, and Tab goes to the next cell", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{F2}design{Enter}");
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
      await user.keyboard("{Enter}");
      expect(source.last("edit-cell").value).toEqual({ type: "tags", items: ["web", "design"] });
      await user.keyboard("{ArrowDown}{F2}{Backspace}{Tab}");
      expect(source.last("edit-cell")).toMatchObject({ rowId: "Beta.md", value: null });
      expect(current()).toHaveAttribute("aria-colindex", "5");
    });

    it("stays in the same note if new results move the rows", async () => {
      const { user, source, current, names } = open();
      await user.click(screen.getByRole("columnheader", { name: "Name" }));
      await user.keyboard("{ArrowDown}{ArrowRight}{F2}{Control>}a{/Control}Wait");
      const input = screen.getByRole("combobox", { name: "Edit Status" });
      source.answer({ order: Uint32Array.from([2, 1, 0]) }, null);
      expect(names()).toEqual(["Gamma", "Beta", "Alpha"]);
      expect(screen.getByRole("combobox", { name: "Edit Status" })).toBe(input);
      expect(within(screen.getAllByRole("row").at(-1)!).getByRole("combobox")).toBe(input);
      expect(input).toHaveFocus();
      await user.keyboard("ing{Tab}");
      expect(source.last("edit-cell")).toMatchObject({ rowId: "Alpha.md", value: text("Waiting") });
      expect(current()).toHaveAttribute("aria-colindex", "3");
      expect(current()?.closest("[role=row]")).toHaveTextContent("Alpha");
    });

    it("closes the editor if new results do not contain the note", async () => {
      const { user, source, grid, current } = open();
      await user.click(screen.getByRole("columnheader", { name: "Name" }));
      await user.keyboard("{ArrowDown}{ArrowRight}{F2}Wait");
      source.answer({ order: Uint32Array.from([2, 1]) }, null);
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
      expect(grid).toHaveFocus();
      await user.keyboard("{ArrowDown}");
      expect(current()?.closest("[role=row]")).toHaveTextContent("Beta");
    });

    it.each([
      ["date", { type: "date", value: "2026-08-09" }, "Due is not complete. Enter all parts of the date, or clear the field."],
      ["number", { type: "number", value: 12 }, "Due needs a number. Enter a number, or clear the field."],
    ] satisfies [string, CellValue, string][])("keeps the stored value if a %s is not complete", async (type, value, message) => {
      const columns = [COLUMNS[0], { id: "note.due", label: "Due", type, source: "note" }] as BaseColumn[];
      const rows: BaseRow[] = [{ id: "Alpha.md", cells: [ROWS[0]!.cells[0]!, value] }];
      const { user, source, grid } = open({
        data: { revision: "1", settings: { columns, rowHeight: "short", total: 1 }, rows },
        order: Uint32Array.from([0]),
      });
      const edit = async () => {
        await user.keyboard("{F2}");
        const input = screen.getByLabelText<HTMLInputElement>("Edit Due");
        // The browser does this for an incomplete text. The test environment does not.
        fireEvent.change(input, { target: { value: "" } });
        Object.defineProperty(input, "validity", { configurable: true, value: { badInput: true } });
        return input;
      };
      await user.keyboard("{ArrowRight}");
      const input = await edit();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("alert")).toHaveTextContent(message);
      expect(input).toHaveAccessibleDescription(message);
      expect(input).toBeInvalid();
      await user.keyboard("{Escape}");
      expect(grid).toHaveFocus();
      fireEvent.blur(await edit());
      expect(screen.queryByLabelText("Edit Due")).not.toBeInTheDocument();
      expect(source.requests.some((request) => request.type === "edit-cell")).toBe(false);
    });

    it("restores a value that the current view does not show only after the user opens a view with it", async () => {
      const { user, source } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      const answer = (columns: BaseColumn[], cells: number[]) =>
        source.answer({
          data: {
            revision: "2",
            settings: { columns, rowHeight: "short", total: 3 },
            rows: ROWS.map(({ id, cells: all }) => ({ id, cells: cells.map((index) => all[index] ?? null) })),
          },
        });
      await user.click(screen.getByRole("columnheader", { name: "Name" }));
      answer([COLUMNS[0]!, COLUMNS[4]!], [0, 4]);
      await user.keyboard("{Control>}z{/Control}");
      expect(source.requests.some(({ type }) => type === "undo-cell")).toBe(false);
      expect(screen.getByText("The last change is in the column Status. Open a view with this column to undo it.")).toBeInTheDocument();
      await user.click(screen.getByRole("columnheader", { name: "Name" }));
      source.answer({ order: Uint32Array.from([1, 2]) });
      await user.keyboard("{Control>}z{/Control}");
      expect(source.last("undo-cell").rowId).toBe("Alpha.md");
      expect(screen.getByText("Status of Alpha has its previous value again.")).toBeInTheDocument();
    });

    it("asks for the type of the first value in a column", async () => {
      const columns: BaseColumn[] = [COLUMNS[0]!, { id: "note.rating", label: "Rating", type: null, source: "note" }];
      const rows: BaseRow[] = ROWS.map(({ id, cells }) => ({ id, cells: [cells[0]!, null] }));
      const { user, source } = open({ data: { revision: "1", settings: { columns, rowHeight: "short", total: 3 }, rows } });
      await user.keyboard("{ArrowRight}{F2}");
      await user.click(await screen.findByRole("menuitem", { name: "Number" }));
      const input = await screen.findByLabelText("Edit Rating");
      expect(input).toHaveAttribute("type", "number");
      await user.type(input, "4{Enter}");
      expect(source.last("edit-cell")).toMatchObject({ value: { type: "number", value: 4 } });
      // Now the column has a type.
      await user.keyboard("{ArrowDown}{F2}");
      expect(await screen.findByLabelText("Edit Rating")).toHaveAttribute("type", "number");
    });

    it.each<[string, Partial<BaseRow>, CellValue, string]>([
      ["note with an error", { readOnly: "invalid-properties" }, null, "The properties of Alpha contain an error."],
      ["file without properties", { readOnly: "not-a-note" }, null, "Alpha is not a note"],
      ["text with several lines", {}, { type: "text", value: "a\nb", fixed: "lines" }, "Status contains several lines."],
      ["list in a list", {}, { type: "list", items: ["[1]"], fixed: "nested" }, "Status contains nested values"],
    ])("does not change a %s", async (_name, properties, value, message) => {
      const columns = COLUMNS.slice(0, 2);
      const rows: BaseRow[] = [{ id: "Alpha.md", cells: [ROWS[0]!.cells[0]!, value], ...properties }];
      const { user, source, current } = open({
        data: { revision: "1", settings: { columns, rowHeight: "short", total: 1 }, rows },
        order: Uint32Array.from([0]),
      });
      await user.keyboard("{ArrowRight}{F2}");
      expect(current()).toHaveAttribute("aria-readonly", "true");
      expect(document.body).toHaveTextContent(message);
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
    });

    it("changes nothing if the user cannot write to the connection", async () => {
      const { user, current, source } = open({}, { readOnly: true });
      await user.keyboard("{ArrowRight}{ArrowRight} ");
      expect(current()).toHaveAttribute("aria-readonly", "true");
      expect(screen.getByText("You have no permission to change files here.")).toBeInTheDocument();
      fireEvent.contextMenu(current()!);
      expect(await screen.findByRole("menuitem", { name: /^Open note/ })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: /^Edit cell/ })).not.toBeInTheDocument();
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
    });

    it("suggests the tags of all notes, uses their spelling, and refuses an invalid tag", async () => {
      const { user, source } = open();
      source.send({
        type: "status",
        status: status({
          tags: [
            { tag: "Design", count: 5 },
            { tag: "web", count: 1 },
          ],
        }),
      });
      await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{F2}");
      const options = () => screen.queryAllByRole("option").map((option) => option.textContent);
      expect(options()).toEqual(["Design5 notes"]);
      await user.keyboard("des");
      expect(options()).toEqual(["Design5 notes", 'Create "des"']);
      expect(screen.getByText("Des")).toHaveStyle({ fontWeight: 700 });
      await user.keyboard("{Control>}a{/Control}two words");
      expect(options()).toEqual([]);
      await user.keyboard("{Enter}");
      expect(screen.getByRole("alert")).toHaveTextContent("A tag cannot contain spaces.");
      expect(screen.getByRole("combobox")).toBeInvalid();
      await user.keyboard("{Control>}a{/Control}#design{Enter}{Enter}");
      expect(source.last("edit-cell").value).toEqual({ type: "tags", items: ["web", "Design"] });
    });

    it("adds a new tag from the list", async () => {
      const { user, source } = open();
      source.send({ type: "status", status: status({ tags: [{ tag: "design", count: 5 }] }) });
      await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}{F2}");
      await user.keyboard("Design/new");
      await user.click(screen.getByRole("option", { name: 'Create "design/new"' }));
      await user.keyboard("{Enter}");
      expect(source.last("edit-cell").value).toEqual({ type: "tags", items: ["web", "design/new"] });
    });

    it("explains why a formula is read-only", async () => {
      const { user, source, current } = open();
      await user.keyboard("{End}{F2}");
      expect(current()).toHaveAttribute("aria-readonly", "true");
      expect(screen.getByText("Score is a formula. Change the properties that it uses.")).toBeInTheDocument();
      expect(source.requests.some(({ type }) => type === "edit-cell")).toBe(false);
    });

    it("starts editing from the menu after the menu has closed", async () => {
      const { user } = open();
      fireEvent.contextMenu(screen.getByText("Done", { selector: ".base-text:not(.base-header *)" }));
      await user.click(await screen.findByRole("menuitem", { name: /^Edit cell/ }));
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Edit Status" })).toHaveFocus());
    });
  });
});
