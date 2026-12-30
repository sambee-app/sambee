import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { EMPTY_NOTE_INDEX } from "../../../bases/noteIndexState";
import type { NoteCommandId } from "../../../config/viewerCommands";
import type { MarkdownRichEditorHandle } from "../MarkdownRichEditor";
import { useNoteCommands } from "../useNoteCommands";

const applyTextChange = vi.fn();
const getSource = vi.fn();
const enterEdit = vi.fn();
const onStart = vi.fn();

function Viewer({ available = true, initialCommand }: { available?: boolean; initialCommand?: NoteCommandId }) {
  const [isEditing, setIsEditing] = useState(false);
  const editorRef = useRef({ getSource, applyTextChange } as unknown as MarkdownRichEditorHandle);
  const { commands, dialog } = useNoteCommands({
    editorRef,
    available,
    isEditing,
    editorReady: isEditing,
    enterEdit: async () => {
      const entered = await enterEdit();
      setIsEditing(entered);
      return entered;
    },
    index: EMPTY_NOTE_INDEX,
    onStart,
    initialCommand,
  });
  return (
    <>
      {commands.map((command) => (
        <button key={command.id} type="button" onClick={command.run}>
          {command.title}
        </button>
      ))}
      {dialog}
    </>
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  enterEdit.mockResolvedValue(true);
  getSource.mockReturnValue("# Note\n");
});

it("opens the editor before it changes a note from the preview", async () => {
  const user = userEvent.setup();
  render(<Viewer />);
  await user.click(screen.getByRole("button", { name: "Add alias" }));
  await user.type(await screen.findByRole("textbox", { name: "Alias" }), "Sugo");
  await user.click(screen.getByRole("button", { name: "Add" }));
  expect(enterEdit).toHaveBeenCalledOnce();
  expect(onStart).toHaveBeenCalledWith("add-alias");
  await waitFor(() => expect(applyTextChange).toHaveBeenCalledOnce());
  expect(applyTextChange.mock.calls[0]?.[0].insert).toBe("---\naliases:\n  - Sugo\n---\n");
});

it.each([
  ["Add alias", "Alias", "aliases:\n  - Sugo\n"],
  ["Add tag", "Tag", "tags:\n  - Sugo\n"],
  ["Add property", "Name", "Sugo:\n"],
])("%s uses the current text if another program changed the file while the dialog was open", async (command, field, insert) => {
  const user = userEvent.setup();
  render(<Viewer />);
  await user.click(screen.getByRole("button", { name: command }));
  await user.type(await screen.findByLabelText(field), "Sugo");
  const changed = "---\nauthor: Someone Else\n---\n# Note\n";
  getSource.mockReturnValue(changed);
  await user.click(screen.getByRole("button", { name: "Add" }));
  const end = changed.indexOf("---\n# Note");
  await waitFor(() => expect(applyTextChange).toHaveBeenCalledWith({ from: end, to: end, insert }));
});

it("opens no dialog if another session locks the file", async () => {
  enterEdit.mockResolvedValue(false);
  const user = userEvent.setup();
  render(<Viewer />);
  await user.click(screen.getByRole("button", { name: "Add alias" }));
  await waitFor(() => expect(enterEdit).toHaveBeenCalledOnce());
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("runs a command from the file list one time, when the document is ready", async () => {
  const view = render(<Viewer available={false} initialCommand="add-alias" />);
  expect(enterEdit).not.toHaveBeenCalled();
  view.rerender(<Viewer initialCommand="add-alias" />);
  await screen.findByRole("textbox", { name: "Alias" });
  view.rerender(<Viewer available={false} initialCommand="add-alias" />);
  view.rerender(<Viewer initialCommand="add-alias" />);
  expect(enterEdit).toHaveBeenCalledOnce();
});
