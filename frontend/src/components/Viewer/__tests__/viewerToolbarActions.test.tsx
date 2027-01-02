import { describe, expect, it, vi } from "vitest";
import { createEditToolbarAction, createSaveToolbarAction, toolbarActionTooltip } from "../viewerToolbarActions";

describe("viewerToolbarActions", () => {
  it("creates an edit toolbar action with the shared shortcut", () => {
    const onClick = vi.fn();

    const action = createEditToolbarAction({
      onClick,
      isMobile: false,
      disabled: true,
      id: "edit-markdown",
    });

    expect(action).toMatchObject({
      id: "edit-markdown",
      kind: "icon",
      label: "Edit",
      disabled: true,
      shortcut: "E",
      onClick,
    });
  });

  it("creates a save toolbar action with the shared shortcut", () => {
    const onClick = vi.fn();

    const action = createSaveToolbarAction({
      onClick,
      isMobile: true,
    });

    expect(action).toMatchObject({
      id: "save",
      kind: "icon",
      label: "Save",
      shortcut: "Ctrl+S",
      onClick,
    });
  });

  it("adds the shortcut to the tooltip of a button, unless the action has its own explanation", () => {
    expect(toolbarActionTooltip({ label: "Rebuild" })).toBe("Rebuild");
    expect(toolbarActionTooltip({ label: "Edit", shortcut: "E" })).toBe("Edit (E)");
    expect(toolbarActionTooltip({ label: "Edit", shortcut: "E", title: "Another person edits this file" })).toBe(
      "Another person edits this file"
    );
  });
});
