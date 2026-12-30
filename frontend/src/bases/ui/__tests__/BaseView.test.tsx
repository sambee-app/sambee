import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "../../../test/utils/test-utils";
import { SambeeThemeProvider } from "../../../theme";
import type { BaseColumn, BaseDataSource, BaseGroup, BaseRequest, BaseResponse, BaseResult, BaseRow } from "../../protocol";
import type { CellValue } from "../../values";
import { BaseView } from "../BaseView";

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
  viewId: "all",
  ...(rows && { data: { revision: 1, settings: { columns: COLUMNS, rowHeight: "short", total: rows.length }, rows } }),
  order: Uint32Array.from([0, 1, 2]),
  groups: null,
  summaries: {},
  sort: [],
  ...overrides,
});

class TestSource implements BaseDataSource {
  requests: BaseRequest[] = [];
  private listeners = new Set<(response: BaseResponse) => void>();
  restart = vi.fn();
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
}

function open(overrides?: Partial<BaseResult>) {
  const source = new TestSource();
  const onOpenNote = vi.fn();
  const onClose = vi.fn();
  render(
    <SambeeThemeProvider>
      <BaseView filename="Projects.base" source={source} onClose={onClose} onOpenNote={onOpenNote} />
    </SambeeThemeProvider>
  );
  source.send({
    type: "base",
    scope: "Projects",
    views: [
      { id: "all", name: "All" },
      { id: "open", name: "Open" },
    ],
  });
  source.answer(overrides);
  const grid = screen.getByRole(overrides?.groups ? "treegrid" : "grid");
  const current = () => document.getElementById(grid.getAttribute("aria-activedescendant") ?? "");
  const names = () =>
    within(grid)
      .queryAllByRole("rowheader")
      .map((cell) => cell.textContent);
  return { source, onOpenNote, onClose, grid, current, names, user: userEvent.setup() };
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
        <BaseView filename="Projects.base" source={source} onClose={vi.fn()} onOpenNote={vi.fn()} />
      </SambeeThemeProvider>
    );
    const base: BaseResponse = { type: "base", scope: "Projects", views: [{ id: "all", name: "All" }] };
    source.send(base);
    const skipped = source.last("query").requestId;
    source.send(base);
    source.send({ type: "result", requestId: skipped, result: result() });
    expect(screen.queryByRole("grid")).not.toBeInTheDocument();
    expect(source.last("query").revision).toBeNull();
    source.answer();
    expect(screen.getByRole("grid")).toBeInTheDocument();
  });

  it("restarts a source that did not open the base, and offers Retry after an error", async () => {
    const source = new TestSource();
    render(
      <SambeeThemeProvider>
        <BaseView filename="Projects.base" source={source} onClose={vi.fn()} onOpenNote={vi.fn()} />
      </SambeeThemeProvider>
    );
    const user = userEvent.setup();
    const opened = () => source.requests.filter(({ type }) => type === "open").length;
    const before = opened();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(source.restart).toHaveBeenCalledOnce();
    expect(opened()).toBe(before + 1);
    expect(source.requests.some(({ type }) => type === "refresh")).toBe(false);

    source.send({ type: "failed" });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Sambee could not open this base.");
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(source.restart).toHaveBeenCalledTimes(2);
  });

  it("keeps the rows and stops the progress indicator if a refresh fails", async () => {
    const { user, source, names } = open();
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByRole("progressbar")).toBeInTheDocument();
    source.send({ type: "failed" });
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("Sambee could not update this base.");
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
  });

  it("cycles the sort of a header, and Shift adds a second column", async () => {
    const { user, source } = open();
    const header = () => screen.getByRole("columnheader", { name: /Status/ });
    await user.click(header());
    expect(source.last("query")).toMatchObject({ query: { sort: [{ columnId: "note.status", descending: false }] }, revision: 1 });
    source.answer({ sort: [{ columnId: "note.status", descending: false }], order: Uint32Array.from([1, 0, 2]) }, null);
    expect(header()).toHaveAttribute("aria-sort", "ascending");
    fireEvent.click(screen.getByRole("columnheader", { name: /Score/ }), { shiftKey: true });
    expect(source.last("query").query.sort).toEqual([
      { columnId: "note.status", descending: false },
      { columnId: "formula.score", descending: false },
    ]);
    source.answer({ sort: [{ columnId: "note.status", descending: true }] }, null);
    await user.click(header());
    expect(source.last("query").query.sort).toEqual([]);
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

  it("shows new data at once, but waits for Update while the user works in the table", async () => {
    const { user, source, names } = open();
    source.send({ type: "result", requestId: null, result: result({ order: Uint32Array.from([2, 0, 1]) }) });
    expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
    await user.keyboard("{ArrowDown}");
    source.send({ type: "result", requestId: null, result: result() });
    expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
    await user.click(screen.getByRole("button", { name: "Update" }));
    source.answer();
    expect(names()).toEqual(["Alpha", "Beta", "Gamma"]);
    expect(screen.queryByText("New results")).not.toBeInTheDocument();
  });

  it("collapses groups with the keyboard and keeps their summaries in the title", async () => {
    const groups: BaseGroup[] = [
      {
        value: text("Open"),
        count: 2,
        summaries: { "formula.score": { kind: "sum", value: { type: "number", value: 2 } } },
      },
      { value: null, count: 1, summaries: {} },
    ];
    const { user, grid, current, names } = open({ groups, order: Uint32Array.from([0, 2, 1]) });
    expect(current()).toHaveTextContent("Alpha");
    await user.keyboard("{ArrowUp}{ArrowLeft}");
    expect(names()).toEqual(["Open2", "No value1", "Beta"]);
    const title = within(grid).getAllByRole("row", { expanded: false });
    expect(title).toHaveLength(1);
    expect(title[0]).toHaveTextContent("Sum:2");
    await user.keyboard("{ArrowRight}");
    expect(names()).toContain("Gamma");
  });

  describe("cell editing", () => {
    const changed = (source: TestSource, changedRow: BaseRow, orderChanged = false, value = source.last("edit-cell").value) =>
      source.send({
        type: "cell-changed",
        requestId: source.last("edit-cell").requestId,
        value,
        row: changedRow,
        groups: null,
        summaries: {},
        orderChanged,
      });
    const finish = (source: TestSource, type: "cell-saved" | "cell-save-failed", ...requestIds: number[]) =>
      source.send({ type, requestIds: requestIds.length > 0 ? requestIds : [source.last("edit-cell").requestId] });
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
      expect(source.last("edit-cell")).toMatchObject({ rowId: "Alpha.md", value: text("Open") });
      expect(current()).toHaveTextContent("Open");
      changed(source, row("Alpha", "Open"));
      expect(screen.queryByText("New results")).not.toBeInTheDocument();
    });

    it("changes a cell again while its first value is not saved", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}{ArrowRight} ");
      const first = source.last("edit-cell").requestId;
      expect(source.last("edit-cell").value).toEqual({ type: "checkbox", value: true });
      await user.keyboard(" ");
      expect(source.last("edit-cell").value).toEqual({ type: "checkbox", value: false });
      finish(source, "cell-saved", first);
      expect(within(current()!).getByRole("img", { name: "No" })).toBeInTheDocument();
    });

    it("keeps an edit when data from before the edit arrives", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}");
      source.send({ type: "result", requestId: null, result: result() });
      await editStatus(user, "Waiting");
      await user.click(screen.getByRole("button", { name: "Update" }));
      source.answer();
      expect(current()).toHaveTextContent("Waiting");
      finish(source, "cell-saved");
      expect(current()).toHaveTextContent("Waiting");
    });

    it("mentions a save only if it is slow, and never in the cell", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      const content = current()?.innerHTML;
      expect(screen.queryByText("Saving")).not.toBeInTheDocument();
      expect(await screen.findByText("Saving", {}, { timeout: 2_000 })).toBeInTheDocument();
      expect(current()?.innerHTML).toBe(content);
      finish(source, "cell-saved");
      expect(screen.queryByText("Saving")).not.toBeInTheDocument();
      expect(screen.getByText("Saved: Status")).toBeInTheDocument();
      expect(current()?.innerHTML).toBe(content);
    });

    it("marks a value that is not saved, and saves the same value again on request", async () => {
      const { user, source, current } = open();
      await user.keyboard("{ArrowRight}");
      await editStatus(user, "Waiting");
      const failed = source.last("edit-cell").requestId;
      finish(source, "cell-save-failed");
      expect(current()).toHaveTextContent("Waiting");
      expect(current()).toHaveAttribute("aria-invalid", "true");
      expect(screen.getByText("Not saved: Status")).toBeInTheDocument();
      await user.keyboard("{F2}{Enter}");
      expect(source.last("edit-cell")).toMatchObject({ value: text("Waiting") });
      expect(source.last("edit-cell").requestId).not.toBe(failed);
      finish(source, "cell-saved");
      expect(current()).not.toHaveAttribute("aria-invalid");
      expect(screen.queryByText("Not saved: Status")).not.toBeInTheDocument();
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
        return open({
          data: { revision: 1, settings: { columns, rowHeight: "short", total: rows.length }, rows },
          order: Uint32Array.from(rows.keys()),
        });
      };
      const ownerLink = (current: () => HTMLElement | null) => current()?.querySelector(".base-link");

      it("keeps a link if the text or the file is the same at the end", async () => {
        const { user, source } = openLinks(anna);
        await user.keyboard("{ArrowRight}{F2}{End}x{Backspace}{Enter}");
        await user.keyboard("{F2}{Control>}a{/Control}anna berg{Enter}");
        await user.keyboard("{F2}{ArrowDown}{ArrowUp}{Enter}");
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
        expect(names).toEqual(["AnnaPeople", "AnnaArchive/2025", "Note 1", "Note 2"]);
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
        finish(source, "cell-saved");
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
        data: { revision: 1, settings: { columns, rowHeight: "short", total: 1 }, rows },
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
      await user.click(await screen.findByRole("menuitem", { name: "Edit cell" }));
      await waitFor(() => expect(screen.getByRole("combobox", { name: "Edit Status" })).toHaveFocus());
    });
  });
});
