import { createTheme, ThemeProvider } from "@mui/material";
import { cleanup, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { renderWithStyles } from "../../../test/utils/renderWithStyles";
import { resolveInvertedBadgeColors } from "../../ToolbarStatusBadge";
import { FILE_SELECTION_CUTOUT_MASK_VAR, FILE_SELECTION_ICON_BASE_CLASS, FileSelectionIcon } from "../FileSelectionIcon";

describe("FileSelectionIcon", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps the regular file and shortcut icons visible without a cutout mask when idle", () => {
    const { container, rerender } = renderWithStyles(
      <FileSelectionIcon filename="report.pdf" isDirectory={false} iconSize={24} isSelected={false} selectionMode={false} />
    );

    expect(screen.getByTestId("PictureAsPdfIcon")).toBeInTheDocument();
    expect(container.querySelector('[data-file-selection-state="idle"]')).toBeInTheDocument();
    expect(container.querySelector("[data-selection-badge]")).not.toBeInTheDocument();
    const baseIcon = container.querySelector(`.${FILE_SELECTION_ICON_BASE_CLASS}`);
    expect(baseIcon).not.toBeNull();
    expect(baseIcon).not.toHaveAttribute("data-cutout-active");

    rerender(
      <FileSelectionIcon filename="Project.lnk" isDirectory={false} isShortcut iconSize={24} isSelected={false} selectionMode={false} />
    );

    expect(screen.getByTestId("ShortcutIcon")).toBeInTheDocument();
    expect(container.querySelector("[data-selection-badge]")).not.toBeInTheDocument();
  });

  it("applies a transparent radial cutout and corner badge in unselected and selected states", () => {
    const { container, rerender } = renderWithStyles(
      <FileSelectionIcon filename="report.pdf" isDirectory={false} iconSize={24} isSelected={false} selectionMode />
    );

    expect(screen.getByTestId("PictureAsPdfIcon")).toBeInTheDocument();
    const root = container.querySelector('[data-file-selection-state="unselected"]');
    expect(root).not.toBeNull();
    const unselectedBadge = container.querySelector('[data-selection-badge="unselected"]');
    expect(unselectedBadge).toHaveStyle({ width: "13px", height: "13px" });
    const baseIcon = container.querySelector(`.${FILE_SELECTION_ICON_BASE_CLASS}`);
    expect(baseIcon).toHaveAttribute("data-cutout-active", "true");
    expect(getComputedStyle(root!).getPropertyValue(FILE_SELECTION_CUTOUT_MASK_VAR)).toBe(
      "radial-gradient(circle at 19.5px 19.5px, transparent 8px, black 8.5px)"
    );

    rerender(<FileSelectionIcon filename="report.pdf" isDirectory={false} iconSize={28} isSelected selectionMode />);

    expect(screen.getByTestId("PictureAsPdfIcon")).toBeInTheDocument();
    const selectedRoot = container.querySelector('[data-file-selection-state="selected"]');
    expect(selectedRoot).not.toBeNull();
    const selectedBadge = container.querySelector('[data-selection-badge="selected"]');
    expect(selectedBadge).toHaveStyle({ width: "14px", height: "14px" });
    expect(container.querySelector(`.${FILE_SELECTION_ICON_BASE_CLASS}`)).toHaveAttribute("data-cutout-active", "true");
    expect(getComputedStyle(selectedRoot!).getPropertyValue(FILE_SELECTION_CUTOUT_MASK_VAR)).toBe(
      "radial-gradient(circle at 23px 23px, transparent 8.75px, black 9.25px)"
    );
  });

  it("renders a hidden hover ring only when idle and hover affordance is enabled", () => {
    const { container, rerender } = renderWithStyles(
      <FileSelectionIcon
        filename="notes.txt"
        isDirectory={false}
        iconSize={24}
        isSelected={false}
        selectionMode={false}
        showHoverAffordance
      />
    );

    const hoverBadge = container.querySelector('[data-selection-badge="hover"]');
    expect(hoverBadge).toBeInTheDocument();
    expect(hoverBadge).toHaveStyle({ display: "none" });

    rerender(
      <FileSelectionIcon filename="notes.txt" isDirectory={false} iconSize={24} isSelected={false} selectionMode showHoverAffordance />
    );
    expect(container.querySelector('[data-selection-badge="hover"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-selection-badge="unselected"]')).toBeInTheDocument();
  });

  it("mirrors the cutout center horizontally in RTL direction", () => {
    const rtlTheme = createTheme({ direction: "rtl" });
    const { container } = renderWithStyles(
      <ThemeProvider theme={rtlTheme}>
        <FileSelectionIcon filename="report.pdf" isDirectory={false} iconSize={24} isSelected selectionMode />
      </ThemeProvider>
    );

    const root = container.querySelector('[data-file-selection-state="selected"]');
    expect(root).not.toBeNull();
    expect(container.querySelector(`.${FILE_SELECTION_ICON_BASE_CLASS}`)).toHaveAttribute("data-cutout-active", "true");
    expect(getComputedStyle(root!).getPropertyValue(FILE_SELECTION_CUTOUT_MASK_VAR)).toBe(
      "radial-gradient(circle at 4.5px 19.5px, transparent 8px, black 8.5px)"
    );
  });

  it("uses content text.primary contrast instead of appBar.text for custom light themes with dark toolbars", () => {
    const customLightTheme = createTheme({
      palette: {
        mode: "light",
        background: { default: "#FBF9F4", paper: "#FFFFFF" },
        text: { primary: "#1F262B", secondary: "#1F262BB3" },
        appBar: { background: "#0D47A1", text: "#FFFFFF", focus: "#FFFFFF" },
      },
    });

    const resolved = resolveInvertedBadgeColors(customLightTheme, customLightTheme.palette.text.primary);
    expect(resolved).toEqual({ fill: "#1F262B", foreground: "#fff" });

    const { container } = renderWithStyles(
      <ThemeProvider theme={customLightTheme}>
        <FileSelectionIcon filename="Documents" isDirectory iconSize={24} isSelected selectionMode />
      </ThemeProvider>
    );

    const badgeCircle = container.querySelector('[data-selection-badge="selected"] circle');
    const badgeCheck = container.querySelector('[data-selection-badge="selected"] path');
    expect(badgeCircle).toHaveAttribute("fill", "#1F262B");
    expect(badgeCheck).toHaveAttribute("stroke", "#fff");
  });

  it("uses high-contrast dark foreground inside light badge fill in dark mode", () => {
    const darkTheme = createTheme({
      palette: {
        mode: "dark",
        background: { default: "#1F262B", paper: "#1F262B" },
        text: { primary: "#F6F1E8", secondary: "#F6F1E8B3" },
      },
    });

    const { container } = renderWithStyles(
      <ThemeProvider theme={darkTheme}>
        <FileSelectionIcon filename="Documents" isDirectory iconSize={24} isSelected selectionMode />
      </ThemeProvider>
    );

    const badgeCircle = container.querySelector('[data-selection-badge="selected"] circle');
    const badgeCheck = container.querySelector('[data-selection-badge="selected"] path');
    expect(badgeCircle).toHaveAttribute("fill", "#F6F1E8");
    expect(badgeCheck).toHaveAttribute("stroke", "#1F262B");
  });
});
