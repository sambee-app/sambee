import { act, cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "../../../test/utils/test-utils";
import { SambeeThemeProvider } from "../../../theme";
import { testVault } from "../../__tests__/testVault";
import { parseBase } from "../../engine/format/file";
import { type KeptBase, keepBase, releaseBase } from "../../keptBase";
import { NotesBaseSource } from "../../notesBaseSource";
import { BaseView } from "../BaseView";

vi.mock("@tanstack/react-virtual", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-virtual")>()),
  useVirtualizer: (await import("../../../__mocks__/@tanstack/react-virtual")).useVirtualizer,
}));
vi.mock("../../noteIndexClient", async () => ({ noteIndexClient: (await import("../../__tests__/testVault")).testNoteIndex }));

/** Tests the changes of a view with files in memory: each change goes to the table, and only a save goes to the file. */

const PATH = "Projects.base";
const BASE = `# The team uses this base
filters: file.ext == "md"
formulas:
  double: budget * 2
properties:
  note.status:
    displayName: State
summaries:
  twice: values.sum() * 2
views:
  - type: table
    name: All
    order: [file.name, status, budget, due, done]
    sort:
      - property: budget
        direction: ASC
  - type: table
    name: Open
    filters: status == "Open"
    order: [file.name, status]
`;
const NOTES: Readonly<Record<string, string>> = {
  "Alpha.md": "---\nstatus: Open\nbudget: 100\ndue: 2026-12-01\ndone: false\nowner: Anna\n---\n",
  "Beta.md": "---\nstatus: Done\nbudget: 50\ndue: 2026-11-01\ndone: true\nowner: Ben\n---\n",
  "Gamma.md": "---\nstatus: Open\nbudget: 300\ndue: 2026-10-01\ndone: false\n---\n",
};
const LOCATION = { connectionId: "smb-1", path: PATH };

/** Opens the base, or returns to it from a note. */
async function open(props: Partial<ComponentProps<typeof BaseView>> = {}, role: "grid" | "treegrid" = "grid") {
  const { source, view } = keepBase(LOCATION, () => new NotesBaseSource(LOCATION, testVault.registry)) as KeptBase;
  const onClose = vi.fn();
  const onOpenNote = vi.fn();
  const { unmount } = render(
    <SambeeThemeProvider>
      <BaseView title="Projects" source={source} memory={view} onClose={onClose} onOpenNote={onOpenNote} {...props} />
    </SambeeThemeProvider>
  );
  await screen.findByRole(role);
  // Wait for the names of the properties.
  await act(async () => {});
  return { user: userEvent.setup(), source, draft: source.draft, onClose, onOpenNote, unmount };
}

type User = ReturnType<typeof userEvent.setup>;

const grid = () => screen.getByRole("grid");
const header = (name: string) => screen.getByRole("columnheader", { name: new RegExp(`^${name}`) });
const headers = () => screen.getAllByRole("columnheader").map((cell) => cell.querySelector(".base-heading")?.textContent);
const names = () => screen.getAllByRole("rowheader").map((cell) => cell.textContent);
const current = () => document.getElementById(grid().getAttribute("aria-activedescendant") ?? "");
const entries = () => screen.getAllByRole("menuitem").map((entry) => entry.textContent);
const isDisabled = (element: HTMLElement) => element.getAttribute("aria-disabled") === "true";

async function chooseInMenu(user: User, column: string, entry: string | RegExp) {
  fireEvent.contextMenu(header(column));
  await user.click(await screen.findByRole("menuitem", { name: entry }));
}
async function changeViews(user: User, entry: string) {
  await user.click(screen.getByRole("button", { name: /^View:/ }));
  await user.click(await screen.findByRole("menuitem", { name: entry }));
}
async function enterName(user: User, name: string) {
  const field = await screen.findByRole("textbox");
  await waitFor(() => expect(field).toHaveFocus());
  await user.clear(field);
  await user.keyboard(`${name}{Enter}`);
}
async function select(user: User, field: string, option: string) {
  await user.click(screen.getByRole("combobox", { name: field }));
  await user.click(await screen.findByRole("option", { name: option }));
}

/** Another program changes the base, and the table looks for changes. */
async function changeBaseOutside(user: User, text: string) {
  testVault.write(PATH, text);
  await user.keyboard("{Control>}r{/Control}");
}
const button = (name: string) => screen.queryByRole("button", { name });
const click = (user: User, name: string) => user.click(screen.getByRole("button", { name }));
const savedBase = () => testVault.text(PATH);
const question = () => screen.findByRole("dialog", { name: "Unsaved changes" });
const answer = async (user: User, dialog: string, name: string) => {
  await user.click(within(await screen.findByRole("dialog", { name: dialog })).getByRole("button", { name }));
  await waitFor(() => expect(screen.queryByRole("dialog", { name: dialog })).not.toBeInTheDocument());
};

const SORTED = BASE.replace("property: budget\n        direction: ASC", "property: status\n        direction: ASC");
const RENAMED = BASE.replace("displayName: State", "displayName: Progress");
const THEIRS = BASE.replace("status, budget, due, done", "status, budget");
/** Both views use the same list, so a change of the first one would also change the second one. */
const SHARED = BASE.replace(
  "order: [file.name, status, budget, due, done]",
  "order: &columns [file.name, status, budget, due, done]"
).replace("order: [file.name, status]\n", "order: *columns\n");

/** A small change. */
const sortByState = (user: User) => user.click(header("State"));
/** A large change. Both views show the new name. */
async function renameState(user: User) {
  await chooseInMenu(user, "State", "Rename column");
  await enterName(user, "Progress");
  await waitFor(() => expect(header("Progress")).toBeInTheDocument());
  await waitFor(() => expect(grid()).toHaveFocus());
}

beforeEach(() => {
  // jsdom has no layout, so it cannot scroll.
  Element.prototype.scrollTo = vi.fn();
  testVault.reset({ [PATH]: BASE, ...NOTES });
});
afterEach(() => {
  cleanup();
  releaseBase();
});

describe("save and reset", () => {
  it("offers both only while there are unsaved changes", async () => {
    const { user } = await open();
    expect(button("Save view")).not.toBeInTheDocument();
    expect(button("Reset view")).not.toBeInTheDocument();
    await sortByState(user);
    expect(names()).toEqual(["Beta", "Alpha", "Gamma"]);
    const bar = [...document.querySelectorAll("button")].map(({ textContent }) => textContent);
    expect(bar.slice(bar.indexOf("Reset view"))).toEqual(["Reset view", "Save view", "Sort", "Group", "Columns"]);
    expect(savedBase()).toBe(BASE);

    await click(user, "Save view");
    await waitFor(() => expect(button("Save view")).not.toBeInTheDocument());
    expect(button("Reset view")).not.toBeInTheDocument();
    expect(savedBase()).toBe(SORTED);
    expect(testVault.writes).toEqual([PATH]);
    expect(screen.getByText("The base is saved.")).toBeInTheDocument();
    expect(grid()).toHaveFocus();
  });

  it("sorts by a header in both directions, and the third selection ends the sort", async () => {
    const { user } = await open();
    await user.click(header("budget"));
    expect(names()).toEqual(["Gamma", "Alpha", "Beta"]);
    await user.click(header("budget"));
    expect(header("budget")).not.toHaveAttribute("aria-sort", "ascending");
    await user.click(header("budget"));
    // This is the saved sort order again.
    expect(button("Save view")).not.toBeInTheDocument();
    fireEvent.click(header("State"), { shiftKey: true });
    await user.keyboard("{Control>}s{/Control}");
    await waitFor(() =>
      expect(savedBase()).toBe(BASE.replace("direction: ASC\n", "direction: ASC\n      - property: status\n        direction: ASC\n"))
    );
  });

  it("saves with the keyboard, and writes nothing without a change", async () => {
    const { user } = await open();
    await user.keyboard("{Control>}s{/Control}");
    await sortByState(user);
    await user.keyboard("{Control>}s{/Control}");
    await waitFor(() => expect(savedBase()).toBe(SORTED));
    expect(testVault.writes).toEqual([PATH]);
  });

  it("resets small changes immediately", async () => {
    const { user, draft } = await open();
    await sortByState(user);
    await chooseInMenu(user, "due", "Hide column");
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);
    await click(user, "Reset view");
    expect(headers()).toEqual(["Name", "State", "budget", "due", "done"]);
    expect(header("budget")).toHaveAttribute("aria-sort", "ascending");
    expect(button("Reset view")).not.toBeInTheDocument();
    expect(draft.text).toBe(BASE);
    expect(grid()).toHaveFocus();
  });

  it("asks before it resets large changes", async () => {
    const { user } = await open();
    await renameState(user);
    await click(user, "Reset all views");
    expect(await question()).toHaveTextContent("Do you want to save your changes to the base Projects?");
    await answer(user, "Unsaved changes", "Cancel");
    expect(header("Progress")).toBeInTheDocument();

    await click(user, "Reset all views");
    await answer(user, "Unsaved changes", "Discard");
    expect(header("State")).toBeInTheDocument();
    expect(savedBase()).toBe(BASE);

    await renameState(user);
    await click(user, "Reset all views");
    await answer(user, "Unsaved changes", "Save");
    expect(header("Progress")).toBeInTheDocument();
    expect(savedBase()).toBe(RENAMED);
  });

  it("keeps the changes of each view, and says that it saves all of them", async () => {
    const { user, draft } = await open();
    await sortByState(user);
    await changeViews(user, "Open");
    await waitFor(() => expect(names()).toEqual(["Alpha", "Gamma"]));
    expect(button("Save all views")).toBeInTheDocument();
    await chooseInMenu(user, "Name", "Sort descending");
    expect(names()).toEqual(["Gamma", "Alpha"]);
    await user.click(screen.getByRole("button", { name: "View: Open" }));
    const dots = (await screen.findAllByRole("menuitem")).map((entry) => within(entry).queryByRole("img", { name: "Unsaved" }) !== null);
    expect(dots.slice(0, 2)).toEqual([true, true]);
    await user.click(screen.getByRole("menuitem", { name: /^All/ }));
    await waitFor(() => expect(header("State")).toHaveAttribute("aria-sort", "ascending"));

    await click(user, "Reset all views");
    expect(draft.text).toBe(BASE);
    await sortByState(user);
    expect(button("Save view")).toBeInTheDocument();
  });

  it("opens the view at the same position after it resets a new view", async () => {
    const { user } = await open();
    await changeViews(user, "Add view");
    await enterName(user, "New");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: New" })).toBeInTheDocument());
    await waitFor(() => expect(grid()).toHaveFocus());
    await click(user, "Reset view");
    await answer(user, "Unsaved changes", "Discard");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: Open" })).toBeInTheDocument());
    await waitFor(() => expect(names()).toEqual(["Alpha", "Gamma"]));
  });

  it("closes the search with Escape, and then the base", async () => {
    const { user, onClose } = await open();
    await sortByState(user);
    fireEvent.keyDown(document.body, { key: "f", ctrlKey: true });
    await user.type(await screen.findByRole("textbox", { name: "Search in this view" }), "alpha");
    expect(names()).toEqual(["Alpha"]);
    await user.keyboard("{Escape}");
    expect(names()).toHaveLength(3);
    expect(button("Save view")).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
    await user.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("problems with a save", () => {
  it("keeps the changes if the base is open in another place", async () => {
    testVault.locked.add(PATH);
    const { user } = await open();
    await sortByState(user);
    await user.keyboard("{Control>}s{/Control}");
    expect(await screen.findByRole("alert")).toHaveTextContent("It is open for editing in another place.");
    expect(header("State")).toHaveAttribute("aria-sort", "ascending");
    testVault.locked.clear();
    await click(user, "Save view");
    await waitFor(() => expect(savedBase()).toBe(SORTED));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  });

  it("explains a problem in the question, and asks again", async () => {
    testVault.locked.add(PATH);
    const { user } = await open();
    await renameState(user);
    await click(user, "Reset all views");
    const dialog = await question();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("It is open for editing in another place.");
    testVault.locked.clear();
    await answer(user, "Unsaved changes", "Save");
    expect(savedBase()).toBe(RENAMED);
  });

  it.each([
    ["Use saved file", THEIRS, ["Name", "State", "budget"]],
    ["Keep my draft", SORTED, ["Name", "State", "budget", "due", "done"]],
  ])("asks which version to keep if another program changed the base: %s", async (choice, expected, columns) => {
    const { user } = await open();
    await sortByState(user);
    testVault.write(PATH, THEIRS);
    await click(user, "Save view");
    await answer(user, "File changed", choice);
    expect(savedBase()).toBe(THEIRS);
    expect(headers()).toEqual(columns);
    // After the saved file, there is nothing to save.
    await user.keyboard("{Control>}s{/Control}");
    await waitFor(() => expect(button("Save view")).not.toBeInTheDocument());
    expect(savedBase()).toBe(expected);
  });

  it.each([
    ["an unusual layout", SHARED, "select Open as text and change the file by hand."],
    ["another encoding", new Uint8Array([...new TextEncoder().encode(BASE), 0x23, 0xff]), "this base does not use the encoding UTF-8."],
  ])("shows a change that it cannot write because of %s, and says why", async (_name, content, message) => {
    testVault.write(PATH, content);
    const { user, onClose } = await open();
    expect(button("Show details: Changes cannot be saved")).not.toBeInTheDocument();
    await chooseInMenu(user, "due", "Hide column");
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);
    expect(button("Save view")).not.toBeInTheDocument();
    await user.keyboard("{Control>}s{/Control}");
    expect(screen.getByText(new RegExp(message))).toBeInTheDocument();
    await click(user, "Show details: Changes cannot be saved");
    const dialog = await screen.findByRole("dialog", { name: /./ });
    expect(dialog).toHaveTextContent(message);
    await user.click(within(dialog).getByRole("button", { name: "Close" }));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());

    // The user cannot save, so a question would not help.
    await renameState(user);
    await click(user, "Reset all views");
    expect(headers()).toEqual(["Name", "State", "budget", "due", "done"]);
    expect(button("Show details: Changes cannot be saved")).not.toBeInTheDocument();
    expect(testVault.writes).toEqual([]);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("permits all changes without write access, but no save and no change of a cell", async () => {
    const { user, draft } = await open({ readOnly: true });
    await renameState(user);
    expect(button("Save all views")).not.toBeInTheDocument();
    await user.keyboard("{Control>}s{/Control}{ArrowDown}{F2}");
    expect(screen.getByText("You have no permission to change files here.")).toBeInTheDocument();
    expect(draft.mustAsk).toBe(false);
    await click(user, "Reset all views");
    expect(header("State")).toBeInTheDocument();
    expect(testVault.writes).toEqual([]);
  });
});

describe("changes of another program", () => {
  it("appear immediately if the user has no changes", async () => {
    const { user } = await open();
    await changeBaseOutside(user, THEIRS);
    await waitFor(() => expect(headers()).toEqual(["Name", "State", "budget"]));
    expect(button("Reset view")).not.toBeInTheDocument();
  });

  it("wait for the user if there are unsaved changes, and do not open a dialog", async () => {
    const { user } = await open();
    await sortByState(user);
    await changeBaseOutside(user, THEIRS);
    const notice = await screen.findByRole("button", { name: "Show details: New version of this base" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(headers()).toEqual(["Name", "State", "budget", "due", "done"]);
    await user.click(notice);
    expect(await screen.findByRole("dialog")).toHaveTextContent("To remove them and see the new version, select Reset view.");
    await user.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await click(user, "Reset view");
    expect(headers()).toEqual(["Name", "State", "budget"]);
    expect(button("Show details: New version of this base")).not.toBeInTheDocument();
  });
});

describe("together with changes of cells", () => {
  /** Changes the state of the note in the current row, which must be in the column **State**. */
  const editState = (user: User, value: string) => user.keyboard(`{F2}{Control>}a{/Control}${value}{Enter}`);
  const alpha = () => testVault.text("Alpha.md");

  it("saves a cell at once, and the base only on request", async () => {
    const { user } = await open();
    await sortByState(user);
    await user.keyboard("{ArrowDown}{ArrowDown}");
    expect(current()).toHaveTextContent("Open");
    await editState(user, "Closed");
    await waitFor(() => expect(alpha()).toContain("status: Closed"));
    expect(savedBase()).toBe(BASE);
    expect(button("Save view")).toBeInTheDocument();
    await user.keyboard("{Control>}s{/Control}");
    await waitFor(() => expect(savedBase()).toBe(SORTED));
    expect(testVault.writes).toEqual(["Alpha.md", PATH]);
  });

  it("undoes only the cell", async () => {
    const { user } = await open();
    await user.keyboard("{ArrowDown}{ArrowRight}");
    await editState(user, "Closed");
    await waitFor(() => expect(alpha()).toContain("status: Closed"));
    await chooseInMenu(user, "due", "Hide column");
    await user.keyboard("{Control>}z{/Control}");
    await waitFor(() => expect(alpha()).toBe(NOTES["Alpha.md"]));
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);
    await user.keyboard("{Control>}z{/Control}");
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);
    expect(savedBase()).toBe(BASE);
  });

  it("keeps both if neither the cell nor the base can be saved", async () => {
    for (const path of ["Alpha.md", PATH]) testVault.locked.add(path);
    const { user } = await open();
    await user.keyboard("{ArrowDown}{ArrowRight}");
    await editState(user, "Closed");
    expect(await screen.findByText(/^Not saved: State/)).toBeInTheDocument();
    await chooseInMenu(user, "due", "Hide column");
    await click(user, "Save view");
    expect(await screen.findByText(/^The base is not saved/)).toBeInTheDocument();
    expect(screen.getByText("Closed")).toBeInTheDocument();
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);

    testVault.locked.clear();
    await click(user, "Save view");
    await waitFor(() => expect(savedBase()).toBe(BASE.replace("budget, due, done", "budget, done")));
    expect(alpha()).toBe(NOTES["Alpha.md"]);
    await click(user, "Retry");
    await waitFor(() => expect(alpha()).toContain("status: Closed"));
  });

  it("keeps a value that is not saved if the user uses the base of another program", async () => {
    testVault.locked.add("Alpha.md");
    const { user } = await open();
    await user.keyboard("{ArrowDown}{ArrowRight}");
    await editState(user, "Closed");
    await chooseInMenu(user, "due", "Hide column");
    testVault.write(PATH, THEIRS);
    await click(user, "Save view");
    await answer(user, "File changed", "Use saved file");
    expect(headers()).toEqual(["Name", "State", "budget"]);
    expect(screen.getByText("Closed")).toBeInTheDocument();
    testVault.locked.clear();
    await click(user, "Retry");
    await waitFor(() => expect(alpha()).toContain("status: Closed"));
    expect(savedBase()).toBe(THEIRS);
  });

  it("shows the same unsaved base after the user read a note, and can undo the cell", async () => {
    const first = await open();
    await first.user.keyboard("{ArrowDown}{ArrowRight}");
    await editState(first.user, "Closed");
    await waitFor(() => expect(alpha()).toContain("status: Closed"));
    await renameState(first.user);
    await first.user.click(screen.getByText("Gamma"));
    expect(first.onOpenNote).toHaveBeenCalledWith("Gamma.md");
    first.unmount();
    // The user changes the note in the meantime.
    testVault.write("Gamma.md", "---\nstatus: Later\nbudget: 1\n---\n");

    const second = await open();
    expect(second.source).toBe(first.source);
    expect(headers()).toEqual(["Name", "Progress", "budget", "due", "done"]);
    await waitFor(() => expect(names()).toEqual(["Gamma", "Beta", "Alpha"]));
    expect(screen.getByText("Later")).toBeInTheDocument();
    await second.user.keyboard("{Control>}z{/Control}");
    await waitFor(() => expect(alpha()).toBe(NOTES["Alpha.md"]));
    await click(second.user, "Save all views");
    await waitFor(() => expect(savedBase()).toBe(RENAMED));
  });
});

/** The facts about the file, the formula, and the property of the notes that the view does not show. */
const ALL_OTHER_PROPERTIES = [
  "All tags",
  "Created",
  "double",
  "Embedded files",
  "Extension",
  "File",
  "Folder",
  "Links",
  "Modified",
  "Name with extension",
  "Name without extension",
  "owner",
  "Path",
  "Properties",
  "Size",
];

describe("columns", () => {
  it("sorts, hides, and renames a column in its menu", async () => {
    const { user, draft } = await open();
    await chooseInMenu(user, "State", "Sort descending");
    let expected = BASE.replace("property: budget\n        direction: ASC", "property: status\n        direction: DESC");
    expect(draft.text).toBe(expected);
    expect(names()).toEqual(["Alpha", "Gamma", "Beta"]);

    await chooseInMenu(user, "due", "Hide column");
    expected = expected.replace("budget, due, done", "budget, done");
    expect(draft.text).toBe(expected);
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);

    await chooseInMenu(user, "State", "Rename column");
    expect(await screen.findByText(/the column has the name status\.$/)).toBeInTheDocument();
    await enterName(user, "Progress");
    await waitFor(() => expect(headers()).toEqual(["Name", "Progress", "budget", "done"]));
    expect(draft.text).toBe(expected.replace("displayName: State", "displayName: Progress"));
  });

  it("gives a column its original name again", async () => {
    const { user, draft } = await open();
    await chooseInMenu(user, "State", "Rename column");
    await enterName(user, "status");
    await waitFor(() => expect(header("status")).toBeInTheDocument());
    expect(draft.text).not.toContain("displayName");
  });

  it("moves a column step by step, and the current cell stays in the column", async () => {
    const { user, draft } = await open();
    fireEvent.contextMenu(header("State"));
    const entry = (name: string) => screen.findByRole("menuitem", { name });
    expect(isDisabled(await entry("Move left"))).toBe(true);
    await user.click(await entry("Move right"));
    await user.click(await entry("Move right"));
    expect(draft.text).toBe(BASE.replace("status, budget, due, done", "budget, due, status, done"));
    expect(screen.getByText("State: position 4 of 5")).toBeInTheDocument();
    await user.click(await entry("Move right"));
    expect(isDisabled(await entry("Move right"))).toBe(true);
    await user.keyboard("{Escape}");
    expect(current()).toHaveTextContent("State");
    expect(headers()).toEqual(["Name", "budget", "due", "done", "State"]);
  });

  it("does not hide or move the name", async () => {
    await open();
    fireEvent.contextMenu(header("Name"));
    await screen.findByRole("menu");
    expect(entries()).toEqual([
      "Sort ascending",
      "Sort descending",
      "Rename column",
      "Summary: None",
      "Fit to content",
      "Make wider",
      "Make narrower",
    ]);
  });

  it.each([
    ["budget", ["Average", "Median", "Sum", "Lowest", "Highest", "Range", "Standard deviation"]],
    ["due", ["Earliest", "Latest", "Range"]],
    ["done", ["Checked", "Not checked"]],
    ["State", []],
  ])("offers only the summaries that are useful for %s", async (column, own) => {
    const { user } = await open();
    await chooseInMenu(user, column, "Summary: None");
    const choices = await screen.findAllByRole("menuitemradio");
    expect(choices.map(({ textContent }) => textContent)).toEqual(["None", ...own, "Empty", "Not empty", "Different", "twice"]);
    expect(choices[0]).toBeChecked();
  });

  it("adds and removes a summary", async () => {
    const { user, draft } = await open();
    await chooseInMenu(user, "budget", "Summary: None");
    await user.click(await screen.findByRole("menuitemradio", { name: "Sum" }));
    await waitFor(() => expect(screen.getByText("450")).toBeInTheDocument());
    expect(draft.text).toContain("    summaries:\n      budget: Sum\n");
    await chooseInMenu(user, "budget", "Summary: Sum");
    await user.click(await screen.findByRole("menuitemradio", { name: "None" }));
    expect(draft.text).toBe(BASE);
  });

  it("saves a new width of only this column", async () => {
    const { user, draft } = await open();
    await chooseInMenu(user, "budget", "Make wider");
    expect(draft.text.match(/columnSize:\n( +note\.budget: \d+\n)( +)- type/)).not.toBeNull();
  });

  it("shows a new width without a query, and the saved width again after a reset", async () => {
    testVault.write(PATH, BASE.replace("direction: ASC\n", "direction: ASC\n    columnSize:\n      file.name: 200\n"));
    const { user, source } = await open();
    const width = () => Number.parseFloat(header("Name").style.width);
    expect(width()).toBe(200);
    const post = vi.spyOn(source, "post");
    await chooseInMenu(user, "Name", "Make wider");
    // The menu stays open, because the user can choose this entry again.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(width()).toBeGreaterThan(200));
    expect(post).not.toHaveBeenCalled();
    // A change that needs new rows must not fix the unsaved width in the table.
    await chooseInMenu(user, "due", "Hide column");
    await click(user, "Reset view");
    expect(headers()).toEqual(["Name", "State", "budget", "due", "done"]);
    await waitFor(() => expect(width()).toBe(200));
  });

  it("lists the other properties from A to Z after the ones of the view, and keeps the order while the menu is open", async () => {
    const { user, draft } = await open();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    const list = () => screen.getAllByRole("menuitemcheckbox").map(({ textContent }) => textContent);
    await screen.findByRole("menu");
    const before = list();
    expect(before.slice(0, 4)).toEqual(["State", "budget", "due", "done"]);
    expect(before.slice(4)).toEqual(ALL_OTHER_PROPERTIES);
    await user.click(screen.getByRole("menuitemcheckbox", { name: "owner" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: "State" }));
    expect(list()).toEqual(before);
    expect(screen.getByRole("menuitemcheckbox", { name: "owner" })).toBeChecked();
    expect(screen.getByRole("menuitemcheckbox", { name: "State" })).not.toBeChecked();
    expect(draft.text).toBe(BASE.replace("status, budget, due, done", "budget, due, done, owner"));
  });
});

describe("sort and group", () => {
  it("lists the properties in the same order as for the columns", async () => {
    const { user } = await open();
    const list = async (field: string) => {
      await user.click(await screen.findByRole("combobox", { name: field }));
      const options = (await screen.findAllByRole("option")).map(({ textContent }) => textContent);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());
      return options;
    };
    await user.click(screen.getByRole("button", { name: "Sort" }));
    // The sort order already contains the budget.
    expect(await list("Add property")).toEqual(["Name", "State", "due", "done", ...ALL_OTHER_PROPERTIES]);
    await user.keyboard("{Escape}");
    await user.click(await screen.findByRole("button", { name: "Group" }));
    expect(await list("Group by")).toEqual(["No group", "Name", "State", "budget", "due", "done", ...ALL_OTHER_PROPERTIES]);
  });

  it("adds, changes, reorders, and removes the properties of the sort order", async () => {
    const { user, draft } = await open();
    const sorted = (...keys: [string, string][]) =>
      BASE.replace(
        "      - property: budget\n        direction: ASC\n",
        keys.map(([property, direction]) => `      - property: ${property}\n        direction: ${direction}\n`).join("")
      );
    await user.click(screen.getByRole("button", { name: "Sort" }));
    await screen.findByRole("dialog", { name: "Sort" });
    await select(user, "Add property", "State");
    expect(draft.text).toBe(sorted(["budget", "ASC"], ["status", "ASC"]));
    await select(user, "Direction of State", "Descending");
    await user.click(screen.getByRole("button", { name: "Move State up" }));
    expect(draft.text).toBe(sorted(["status", "DESC"], ["budget", "ASC"]));
    expect(screen.getByRole("button", { name: "Move State up" })).toHaveFocus();
    expect(isDisabled(screen.getByRole("button", { name: "Move State up" }))).toBe(true);
    await select(user, "Property 2", "double");
    await user.click(screen.getByRole("button", { name: "Remove State" }));
    expect(draft.text).toBe(sorted(["formula.double", "ASC"]));
    expect(screen.getByRole("combobox", { name: "Add property" })).toHaveFocus();
  });

  it("groups the notes, changes the direction, and removes the group", async () => {
    const { user, draft } = await open();
    await user.click(screen.getByRole("button", { name: "Group" }));
    await screen.findByRole("dialog", { name: "Group" });
    expect(screen.getByRole("combobox", { name: "Group by" })).toHaveTextContent("No group");
    await select(user, "Group by", "State");
    await select(user, "Direction of State", "Descending");
    expect(draft.text).toContain("    groupBy:\n      property: status\n      direction: DESC\n");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("treegrid")).toHaveFocus());
    expect(screen.getAllByRole("row", { expanded: true }).map((row) => row.textContent)).toEqual(["Open2", "Done1"]);

    await user.click(screen.getByRole("button", { name: "Group" }));
    await select(user, "Group by", "No group");
    expect(draft.text).toBe(BASE);
  });
});

/** The columns, the sort order, and the group write the same property in different ways. */
const MIXED_CASE = BASE.replace("status, budget, due, done", "Status, budget, due, done").replace(
  "    sort:\n      - property: budget\n",
  "    groupBy:\n      property: note.DUE\n      direction: ASC\n    sort:\n      - property: status\n"
);

it("finds a property also if the base writes it in upper and lower case", async () => {
  testVault.write(PATH, MIXED_CASE);
  const { user, draft } = await open({}, "treegrid");
  expect(header("Status")).toHaveAttribute("aria-sort", "ascending");
  await user.click(screen.getByRole("button", { name: "Sort" }));
  await screen.findByRole("dialog", { name: "Sort" });
  expect(screen.getByRole("combobox", { name: "Property 1" })).toHaveTextContent("Status");
  expect(screen.getByRole("button", { name: "Remove Status" })).toBeInTheDocument();
  await user.click(screen.getByRole("combobox", { name: "Add property" }));
  const free = (await screen.findAllByRole("option")).map(({ textContent }) => textContent?.toLowerCase());
  expect(free).toContain("budget");
  expect(free).not.toContain("status");
  await user.keyboard("{Escape}");
  await select(user, "Direction of Status", "Descending");
  // The file keeps its own text.
  expect(draft.text).toBe(MIXED_CASE.replace("property: status\n        direction: ASC", "property: status\n        direction: DESC"));

  await user.keyboard("{Escape}");
  await user.click(await screen.findByRole("button", { name: "Group" }));
  await screen.findByRole("dialog", { name: "Group" });
  expect(screen.getByRole("combobox", { name: "Group by" })).toHaveTextContent("due");
  expect(screen.getByRole("combobox", { name: "Direction of due" })).toBeInTheDocument();
});

describe("views", () => {
  it("adds, renames, and duplicates a view, and shows it", async () => {
    const { user, draft } = await open();
    await changeViews(user, "Add view");
    const field = await screen.findByRole("textbox", { name: "Name of the view" });
    expect(field).toHaveValue("View");
    await enterName(user, "All");
    expect(screen.getByText("Another view has the name All. Enter a different name.")).toBeInTheDocument();
    await enterName(user, "New");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: New" })).toBeInTheDocument());
    await waitFor(() => expect(headers()).toEqual(["Name"]));
    expect(draft.text).toBe(`${BASE}  - type: table\n    name: New\n`);

    await waitFor(() => expect(grid()).toHaveFocus());
    await changeViews(user, "Rename view");
    await enterName(user, "Last");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: Last" })).toBeInTheDocument());

    await changeViews(user, "Duplicate view");
    const copy = await screen.findByRole("textbox", { name: "Name of the view" });
    await waitFor(() => expect(copy).toHaveFocus());
    expect(copy).toHaveValue("Last 2");
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: Last 2" })).toBeInTheDocument());
    expect(draft.text).toBe(`${BASE}  - type: table\n    name: Last\n  - type: table\n    name: Last 2\n`);
  });

  it("moves and deletes a view, but never the last one", async () => {
    const { user, draft } = await open();
    await user.click(screen.getByRole("button", { name: "View: All" }));
    const entry = (name: string) => screen.findByRole("menuitem", { name });
    expect(isDisabled(await entry("Move view up"))).toBe(true);
    await user.click(await entry("Move view down"));
    expect(screen.getByText("All: position 2 of 2")).toBeInTheDocument();
    expect(entries().slice(0, 2)).toEqual(["Open", "All"]);
    expect(isDisabled(await entry("Move view down"))).toBe(true);
    await user.click(await entry("Delete view"));
    const dialog = await screen.findByRole("dialog", { name: "Delete the view All?" });
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "View: Open" })).toBeInTheDocument());
    await waitFor(() => expect(names()).toEqual(["Alpha", "Gamma"]));
    expect(parseBase(draft.text).views?.map(({ name }) => name)).toEqual(["Open"]);
    await user.click(screen.getByRole("button", { name: "View: Open" }));
    expect(isDisabled(await entry("Delete view"))).toBe(true);
  });
});

it("says that it saves all views if the user deleted one and added another one", async () => {
  const { user } = await open();
  await changeViews(user, "Delete view");
  await answer(user, "Delete the view All?", "Delete");
  await waitFor(() => expect(grid()).toHaveFocus());
  await changeViews(user, "Add view");
  await enterName(user, "New");
  await waitFor(() => expect(screen.getByRole("button", { name: "View: New" })).toBeInTheDocument());
  expect(button("Save all views")).toBeInTheDocument();
  expect(button("Reset all views")).toBeInTheDocument();
});

it("gives each command its own ID, also if a view has the name of a command", async () => {
  testVault.write(PATH, BASE.replace("name: Open", "name: add"));
  const { user } = await open();
  await user.keyboard("{Control>}p{/Control}");
  await screen.findByRole("combobox", { name: "Search commands" });
  const ids = screen.getAllByRole("option").map(({ id }) => id);
  expect(screen.getByRole("option", { name: "View: add" })).toBeInTheDocument();
  expect(new Set(ids).size).toBe(ids.length);
});

it("offers the changes as commands", async () => {
  const { user } = await open();
  await user.keyboard("{Control>}p{/Control}");
  const search = await screen.findByRole("combobox", { name: "Search commands" });
  for (const name of ["Add view", "Delete view", "Group", "Columns"]) {
    expect(screen.getByRole("option", { name: new RegExp(`^${name}`) })).toBeInTheDocument();
  }
  await user.type(search, "sort{Enter}");
  expect(await screen.findByRole("dialog", { name: "Sort" })).toBeInTheDocument();
});
