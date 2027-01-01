import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "../../../test/utils/test-utils";
import { SambeeThemeProvider } from "../../../theme";
import { BaseSession } from "../../baseSession";
import { type BaseEdit, editBase } from "../../editBase";
import { parseBase } from "../../engine/format/file";
import { EMPTY_NOTE_INDEX } from "../../noteIndexState";
import { NOTHING_SKIPPED } from "../../noteScan";
import { parseNote } from "../../notes/noteParser";
import type { BaseDataSource, BaseRequest, BaseResponse } from "../../protocol";
import { BaseView } from "../BaseView";
import type { BaseEditing } from "../useBaseEditing";

vi.mock("@tanstack/react-virtual", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-virtual")>()),
  useVirtualizer: (await import("../../../__mocks__/@tanstack/react-virtual")).useVirtualizer,
}));

/** Tests the controls of **Edit view** with the real engine: each change goes to the text of the base and back to the table. */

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
const FACTS = { size: 1, created: null, modified: "2026-12-01T10:00:00Z" };

/** Runs the code of the worker in the page. */
class SessionSource implements BaseDataSource {
  private readonly listeners = new Set<(response: BaseResponse) => void>();
  private readonly session = new BaseSession({
    id: 1,
    path: "Projects.base",
    locale: "en-US",
    send: (message) => {
      if (message.type !== "evaluating") for (const listener of this.listeners) listener(message);
    },
  });
  restart = vi.fn();
  suggestFiles = async () => [];
  propertyNames = async () => this.session.propertyNames();
  post = (request: BaseRequest) => {
    if (request.type === "open") this.showNotes();
    else if (request.type === "query") this.session.handle(request);
  };
  subscribe = (listener: (response: BaseResponse) => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };
  constructor(private text: string) {}
  show(text: string) {
    this.text = text;
    this.session.setText(text);
  }
  private showNotes() {
    this.session.setText(this.text);
    this.session.setNotes(
      { ...EMPTY_NOTE_INDEX, phase: "ready" },
      {
        identity: { account: "anna", connectionId: "smb", path: "" },
        files: new Map(Object.keys(NOTES).map((path) => [path, FACTS])),
        records: new Map(Object.entries(NOTES).map(([path, text]) => [path, { path, ...FACTS, note: parseNote(text) }])),
        skipped: NOTHING_SKIPPED,
        updatedAt: 0,
      }
    );
  }
}

function open(overrides: Partial<BaseEditing> = {}, text = BASE) {
  const source = new SessionSource(text);
  const file = { text };
  const onClose = vi.fn();
  const save = vi.fn();
  const leave = vi.fn();
  const start = vi.fn();
  function Harness() {
    const [draft, setDraft] = useState<string | null>(null);
    const show = (next: string) => {
      file.text = next;
      setDraft(next);
      source.show(next);
    };
    const editing: BaseEditing = {
      base: draft === null ? null : parseBase(draft),
      isStarting: false,
      isSaving: false,
      isDirty: draft !== null && draft !== text,
      isReadOnly: false,
      canStart: draft === null,
      canRetry: false,
      canChange: draft !== null,
      start: () => {
        start();
        show(text);
      },
      save,
      leave: () => {
        leave();
        setDraft(null);
        source.show(text);
      },
      change: (edit: BaseEdit) => {
        const next = editBase(file.text, edit);
        if (next === null) return null;
        show(next);
        return parseBase(next);
      },
      propertyNames: source.propertyNames,
      ...overrides,
    };
    return <BaseView title="Projects" source={source} editing={editing} onClose={onClose} onOpenNote={vi.fn()} />;
  }
  render(
    <SambeeThemeProvider>
      <Harness />
    </SambeeThemeProvider>
  );
  return { user: userEvent.setup(), file, onClose, save, leave, start };
}

async function edit(overrides?: Partial<BaseEditing>, text?: string) {
  const opened = open(overrides, text);
  await opened.user.keyboard("e");
  // Wait for the names of the properties.
  await act(async () => {});
  return opened;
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
  await user.click(header(column));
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

beforeEach(() => {
  // jsdom has no layout, so it cannot scroll.
  Element.prototype.scrollTo = vi.fn();
});

describe("start and end", () => {
  it("replaces temporary changes with the settings of the base", async () => {
    const { user, file } = open();
    await user.click(header("State"));
    await user.click(screen.getByRole("button", { name: "Columns" }));
    await user.click(await screen.findByRole("menuitemcheckbox", { name: "due" }));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);

    await user.click(screen.getByRole("button", { name: "Edit view" }));
    expect(headers()).toEqual(["Name", "State", "budget", "due", "done"]);
    expect(names()).toEqual(["Beta", "Alpha", "Gamma"]);
    expect(header("budget")).toHaveAttribute("aria-sort", "ascending");
    expect(screen.queryByRole("button", { name: "Reset view" })).not.toBeInTheDocument();
    expect(grid()).toHaveFocus();
    expect(file.text).toBe(BASE);
  });

  it("has the button Save in the place of Edit view, and Escape leaves", async () => {
    const { user, save, leave, onClose } = await edit();
    expect(screen.queryByRole("button", { name: "Edit view" })).not.toBeInTheDocument();
    expect(isDisabled(screen.getByRole("button", { name: "Save" }))).toBe(true);
    await chooseInMenu(user, "due", "Hide column");
    expect(isDisabled(screen.getByRole("button", { name: "Save" }))).toBe(false);
    expect(screen.getByRole("status", { name: "Unsaved changes" })).toBeInTheDocument();
    await user.keyboard("{Control>}s{/Control}");
    expect(save).toHaveBeenCalledOnce();

    await user.keyboard("{Escape}");
    expect(leave).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
    expect(headers()).toEqual(["Name", "State", "budget", "due", "done"]);
    expect(screen.getByRole("button", { name: "Edit view" })).toBeEnabled();
  });

  it("explains why the user cannot change a cell", async () => {
    const { user } = await edit();
    await user.keyboard("{ArrowRight}{F2}");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByText(/^Edit view changes the base and not the notes/)).toBeInTheDocument();
  });

  it("gets a lost lock again with the key that normally looks for new notes", async () => {
    const { user, start } = await edit({ canRetry: true, canChange: false, isReadOnly: true });
    expect(screen.getByText("Read only")).toBeInTheDocument();
    start.mockClear();
    await user.keyboard("{Control>}r{/Control}");
    expect(start).toHaveBeenCalledOnce();
  });

  it("permits no change while a save runs", async () => {
    const { user } = await edit({ canChange: false, isSaving: true });
    await user.click(header("budget"));
    for (const entry of await screen.findAllByRole("menuitem")) expect(isDisabled(entry)).toBe(true);
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Sort" }));
    expect(isDisabled(await screen.findByRole("combobox", { name: "Add property" }))).toBe(true);
  });
});

describe("columns", () => {
  it("sorts, hides, and renames a column in its menu", async () => {
    const { user, file } = await edit();
    await chooseInMenu(user, "State", "Sort descending");
    let expected = BASE.replace("property: budget\n        direction: ASC", "property: status\n        direction: DESC");
    expect(file.text).toBe(expected);
    expect(names()).toEqual(["Alpha", "Gamma", "Beta"]);

    await chooseInMenu(user, "due", "Hide column");
    expected = expected.replace("budget, due, done", "budget, done");
    expect(file.text).toBe(expected);
    expect(headers()).toEqual(["Name", "State", "budget", "done"]);

    await chooseInMenu(user, "State", "Rename column");
    expect(await screen.findByText(/the column has the name status\.$/)).toBeInTheDocument();
    await enterName(user, "Progress");
    await waitFor(() => expect(headers()).toEqual(["Name", "Progress", "budget", "done"]));
    expect(file.text).toBe(expected.replace("displayName: State", "displayName: Progress"));
  });

  it("gives a column its original name again", async () => {
    const { user, file } = await edit();
    await chooseInMenu(user, "State", "Rename column");
    await enterName(user, "status");
    await waitFor(() => expect(header("status")).toBeInTheDocument());
    expect(file.text).not.toContain("displayName");
  });

  it("moves a column step by step, and the current cell stays in the column", async () => {
    const { user, file } = await edit();
    await user.click(header("State"));
    const entry = (name: string) => screen.findByRole("menuitem", { name });
    expect(isDisabled(await entry("Move left"))).toBe(true);
    await user.click(await entry("Move right"));
    await user.click(await entry("Move right"));
    expect(file.text).toBe(BASE.replace("status, budget, due, done", "budget, due, status, done"));
    expect(screen.getByText("State: position 4 of 5")).toBeInTheDocument();
    await user.click(await entry("Move right"));
    expect(isDisabled(await entry("Move right"))).toBe(true);
    await user.keyboard("{Escape}");
    expect(current()).toHaveTextContent("State");
    expect(headers()).toEqual(["Name", "budget", "due", "done", "State"]);
  });

  it("does not hide or move the name", async () => {
    const { user } = await edit();
    await user.click(header("Name"));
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
    const { user } = await edit();
    await chooseInMenu(user, column, "Summary: None");
    const choices = await screen.findAllByRole("menuitemradio");
    expect(choices.map(({ textContent }) => textContent)).toEqual(["None", ...own, "Empty", "Not empty", "Different", "twice"]);
    expect(choices[0]).toBeChecked();
  });

  it("adds and removes a summary", async () => {
    const { user, file } = await edit();
    await chooseInMenu(user, "budget", "Summary: None");
    await user.click(await screen.findByRole("menuitemradio", { name: "Sum" }));
    await waitFor(() => expect(screen.getByText("450")).toBeInTheDocument());
    expect(file.text).toContain("    summaries:\n      budget: Sum\n");
    await chooseInMenu(user, "budget", "Summary: Sum");
    await user.click(await screen.findByRole("menuitemradio", { name: "None" }));
    expect(file.text).toBe(BASE);
  });

  it("saves a new width of only this column", async () => {
    const { user, file } = await edit();
    await chooseInMenu(user, "budget", "Make wider");
    expect(file.text.match(/columnSize:\n( +note\.budget: \d+\n)( +)- type/)).not.toBeNull();
  });

  it("lists the other properties after the ones of the view, and keeps the order while the menu is open", async () => {
    const { user, file } = await edit();
    await user.click(screen.getByRole("button", { name: "Columns" }));
    const list = () => screen.getAllByRole("menuitemcheckbox").map(({ textContent }) => textContent);
    await screen.findByRole("menu");
    expect(list().slice(0, 7)).toEqual(["State", "budget", "due", "done", "owner", "double", "File"]);
    const before = list();
    await user.click(screen.getByRole("menuitemcheckbox", { name: "owner" }));
    await user.click(screen.getByRole("menuitemcheckbox", { name: "State" }));
    expect(list()).toEqual(before);
    expect(screen.getByRole("menuitemcheckbox", { name: "owner" })).toBeChecked();
    expect(screen.getByRole("menuitemcheckbox", { name: "State" })).not.toBeChecked();
    expect(file.text).toBe(BASE.replace("status, budget, due, done", "budget, due, done, owner"));
  });
});

describe("sort and group", () => {
  it("adds, changes, reorders, and removes the properties of the sort order", async () => {
    const { user, file } = await edit();
    const sorted = (...keys: [string, string][]) =>
      BASE.replace(
        "      - property: budget\n        direction: ASC\n",
        keys.map(([property, direction]) => `      - property: ${property}\n        direction: ${direction}\n`).join("")
      );
    await user.click(screen.getByRole("button", { name: "Sort" }));
    await screen.findByRole("dialog", { name: "Sort" });
    await select(user, "Add property", "State");
    expect(file.text).toBe(sorted(["budget", "ASC"], ["status", "ASC"]));
    await select(user, "Direction of State", "Descending");
    await user.click(screen.getByRole("button", { name: "Move State up" }));
    expect(file.text).toBe(sorted(["status", "DESC"], ["budget", "ASC"]));
    expect(screen.getByRole("button", { name: "Move State up" })).toHaveFocus();
    expect(isDisabled(screen.getByRole("button", { name: "Move State up" }))).toBe(true);
    await select(user, "Property 2", "double");
    await user.click(screen.getByRole("button", { name: "Remove State" }));
    expect(file.text).toBe(sorted(["formula.double", "ASC"]));
    expect(screen.getByRole("combobox", { name: "Add property" })).toHaveFocus();
  });

  it("groups the notes, changes the direction, and removes the group", async () => {
    const { user, file } = await edit();
    await user.click(screen.getByRole("button", { name: "Group" }));
    await screen.findByRole("dialog", { name: "Group" });
    expect(screen.getByRole("combobox", { name: "Group by" })).toHaveTextContent("No group");
    await select(user, "Group by", "State");
    await select(user, "Direction of State", "Descending");
    expect(file.text).toContain("    groupBy:\n      property: status\n      direction: DESC\n");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.getByRole("treegrid")).toHaveFocus());
    expect(screen.getAllByRole("row", { expanded: true }).map((row) => row.textContent)).toEqual(["Open2", "Done1"]);

    await user.click(screen.getByRole("button", { name: "Group" }));
    await select(user, "Group by", "No group");
    expect(file.text).toBe(BASE);
  });
});

describe("views", () => {
  it("adds, renames, and duplicates a view, and shows it", async () => {
    const { user, file } = await edit();
    await changeViews(user, "Add view");
    const field = await screen.findByRole("textbox", { name: "Name of the view" });
    expect(field).toHaveValue("View");
    await enterName(user, "All");
    expect(screen.getByText("Another view has the name All. Enter a different name.")).toBeInTheDocument();
    await enterName(user, "New");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: New" })).toBeInTheDocument());
    await waitFor(() => expect(headers()).toEqual(["Name"]));
    expect(file.text).toBe(`${BASE}  - type: table\n    name: New\n`);

    await waitFor(() => expect(grid()).toHaveFocus());
    await changeViews(user, "Rename view");
    await enterName(user, "Last");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: Last" })).toBeInTheDocument());

    await changeViews(user, "Duplicate view");
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Name of the view" })).toHaveValue("Last 2"));
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("button", { name: "View: Last 2" })).toBeInTheDocument());
    expect(file.text).toBe(`${BASE}  - type: table\n    name: Last\n  - type: table\n    name: Last 2\n`);
  });

  it("moves and deletes a view, but never the last one", async () => {
    const { user, file } = await edit();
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
    expect(parseBase(file.text).views?.map(({ name }) => name)).toEqual(["Open"]);
    await user.click(screen.getByRole("button", { name: "View: Open" }));
    expect(isDisabled(await entry("Delete view"))).toBe(true);
  });
});

it("offers the changes as commands", async () => {
  const { user } = await edit();
  await user.keyboard("{Control>}p{/Control}");
  const search = await screen.findByRole("combobox", { name: "Search commands" });
  for (const name of ["Add view", "Delete view", "Group", "Leave Edit view"]) {
    expect(screen.getByRole("option", { name: new RegExp(`^${name}`) })).toBeInTheDocument();
  }
  await user.type(search, "sort{Enter}");
  expect(await screen.findByRole("dialog", { name: "Sort" })).toBeInTheDocument();
});

it("has no Edit view if the user cannot change the base", async () => {
  const source = new SessionSource(BASE);
  render(
    <SambeeThemeProvider>
      <BaseView title="Projects" source={source} readOnly onClose={vi.fn()} onOpenNote={vi.fn()} />
    </SambeeThemeProvider>
  );
  expect(screen.queryByRole("button", { name: "Edit view" })).not.toBeInTheDocument();
  fireEvent.keyDown(grid(), { key: "e" });
  expect(screen.getByText("Read only")).toBeInTheDocument();
});
