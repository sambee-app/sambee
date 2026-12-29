import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { expect, it, vi } from "vitest";
import { BROWSER_SHORTCUTS, COMMON_SHORTCUTS, VIEWER_SHORTCUTS } from "../../../config/keyboardShortcuts";
import { useKeyboardShortcuts } from "../../../hooks/useKeyboardShortcuts";
import { ViewerCommandPalette } from "../ViewerCommandPalette";

const edit = vi.fn();
const addTag = vi.fn();

function Viewer() {
  const [open, setOpen] = useState(false);
  const shortcuts = [
    { ...VIEWER_SHORTCUTS.COMMAND_PALETTE, handler: () => setOpen(true) },
    { ...COMMON_SHORTCUTS.EDIT, handler: () => edit(document.activeElement?.id) },
    { ...COMMON_SHORTCUTS.SAVE, handler: () => {}, enabled: false },
    { ...COMMON_SHORTCUTS.NEXT_ARROW, handler: () => {} },
    { ...BROWSER_SHORTCUTS.SHOW_HELP, handler: () => {} },
    { ...BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE, handler: () => {} },
  ];
  useKeyboardShortcuts({ shortcuts });
  return (
    <>
      <input id="document" />
      <ViewerCommandPalette
        open={open}
        onClose={() => setOpen(false)}
        shortcuts={shortcuts}
        commands={[{ id: "add-tag", title: "Add tag", keywords: ["yaml"], run: addTag }]}
      />
    </>
  );
}

async function openPalette() {
  const user = userEvent.setup();
  render(<Viewer />);
  act(() => document.getElementById("document")?.focus());
  await user.keyboard("{Control>}p{/Control}");
  return { user, search: await screen.findByRole("combobox", { name: "Search commands" }) };
}

it("lists the actions that work now, without keys that only move", async () => {
  await openPalette();
  expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Add tag", "EditE", "Show keyboard shortcuts?"]);
});

it("finds a command by a keyword and runs it after the focus is back in the document", async () => {
  const { user, search } = await openPalette();
  await user.type(search, "change{Enter}");
  await waitFor(() => expect(edit).toHaveBeenCalledWith("document"));

  await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
  await user.keyboard("{Control>}p{/Control}");
  await user.type(await screen.findByRole("combobox", { name: "Search commands" }), "yaml{Enter}");
  await waitFor(() => expect(addTag).toHaveBeenCalledOnce());
});

it("closes with its own shortcut, so that the browser does not print", async () => {
  const { search } = await openPalette();
  expect(fireEvent.keyDown(search, { key: "p", ctrlKey: true })).toBe(false);
  await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
});
