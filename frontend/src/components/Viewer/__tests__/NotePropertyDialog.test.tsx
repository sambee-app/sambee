import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EMPTY_NOTE_INDEX } from "../../../bases/noteIndexState";
import type { NoteCommandId } from "../../../config/viewerCommands";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { NotePropertyDialog } from "../NotePropertyDialog";

const SOURCE = "---\ntitle: A\ntags:\n  - design\n---\nText #inline\n";
const INDEX = {
  ...EMPTY_NOTE_INDEX,
  phase: "ready" as const,
  tags: [
    { tag: "web", count: 9 },
    { tag: "design", count: 8 },
    { tag: "inline", count: 7 },
    { tag: "inbox", count: 3 },
    { tag: "inbox/to-read", count: 3 },
  ],
};

function renderDialog(command: NoteCommandId, source = SOURCE) {
  const onApply = vi.fn();
  const onClose = vi.fn();
  renderWithStyles(
    <NotePropertyDialog command={command} source={source} getSource={() => source} index={INDEX} onApply={onApply} onClose={onClose} />
  );
  return { onApply, onClose, user: userEvent.setup() };
}

const options = () => screen.getAllByRole("option").map((option) => option.textContent);

describe("NotePropertyDialog", () => {
  it("suggests tags immediately, without the tags of the note", async () => {
    renderDialog("add-tag");
    await waitFor(() => expect(options()).toEqual(["web9 notes", "inbox3 notes", "inbox/to-read3 notes"]));
  });

  it("adds a suggested tag with Enter", async () => {
    const { user, onApply, onClose } = renderDialog("add-tag");
    await screen.findAllByRole("option");
    await user.type(screen.getByRole("combobox", { name: "Tag" }), "READ{Enter}");
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ insert: "\n  - inbox/to-read" }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("creates a new tag from the last entry and uses the known spelling of the tag above it", async () => {
    const { user, onApply } = renderDialog("add-tag");
    await screen.findAllByRole("option");
    await user.type(screen.getByRole("combobox", { name: "Tag" }), "#Inbox/new");
    expect(options()).toEqual(['Create "inbox/new"']);
    await user.keyboard("{Enter}");
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ insert: "\n  - inbox/new" }));
  });

  it("takes a suggestion with Tab, so that the user can continue to type", async () => {
    const { user, onApply } = renderDialog("add-tag");
    await screen.findAllByRole("option");
    const field = screen.getByRole("combobox", { name: "Tag" });
    await user.type(field, "we{Tab}");
    expect(field).toHaveValue("web");
    expect(field).toHaveFocus();
    expect(onApply).not.toHaveBeenCalled();
  });

  it.each([
    ["two words", "A tag cannot contain spaces. Use - or _ between words."],
    ["2027", "A tag cannot contain only numbers. Add a letter."],
    ["design", "This file already has this tag."],
  ])("explains why it does not add %j", async (tag, message) => {
    const { user, onApply } = renderDialog("add-tag");
    await user.type(await screen.findByRole("combobox", { name: "Tag" }), `${tag}{Enter}`);
    expect(await screen.findByText(message)).toBeVisible();
    expect(onApply).not.toHaveBeenCalled();
  });

  it("shows the line of invalid YAML and offers no change", async () => {
    renderDialog("add-alias", "---\na: 1\na: 2\n---\n");
    expect(await screen.findByRole("alert")).toHaveTextContent("line 3");
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Add" })).toBeDisabled();
  });

  it("adds a typed property and rejects a wrong number", async () => {
    const { user, onApply } = renderDialog("add-property");
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "rating");
    await user.click(screen.getByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "Number" }));
    const value = screen.getByRole("textbox", { name: "Value" });
    await user.type(value, "four");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(await screen.findByText("Enter a number.")).toBeVisible();
    await user.clear(value);
    await user.type(value, "4.5");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ insert: "rating: 4.5\n" }));
  });

  it("always uses a list for aliases", async () => {
    const { user, onApply } = renderDialog("add-property");
    await user.type(await screen.findByRole("textbox", { name: "Name" }), "aliases");
    await user.type(screen.getByRole("combobox", { name: "Value" }), "One{Enter}Two");
    await user.click(screen.getByRole("button", { name: "Add" }));
    expect(onApply).toHaveBeenCalledWith(expect.objectContaining({ insert: "aliases:\n  - One\n  - Two\n" }));
  });
});
