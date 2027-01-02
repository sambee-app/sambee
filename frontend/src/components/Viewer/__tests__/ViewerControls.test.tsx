import { Edit, Save } from "@mui/icons-material";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FOCUS_COLOR_CSS_VARIABLE } from "../../../theme/palette";
import { ViewerControls } from "../ViewerControls";

function mockMobileMode(isMobile: boolean) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: isMobile,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

describe("ViewerControls", () => {
  beforeEach(() => {
    mockMobileMode(false);
  });

  it("renders filename", () => {
    const mockClose = vi.fn();
    render(<ViewerControls filename="test.pdf" config={{}} onClose={mockClose} />);
    expect(screen.getByText("test.pdf")).toBeInTheDocument();
  });

  it("gives its text color to the focus ring of its controls, because the color for the page can be invisible on a toolbar", () => {
    render(<ViewerControls filename="notes.md" config={{}} onClose={vi.fn()} toolbarText="rgb(1, 2, 3)" />);
    const button = screen.getByRole("button", { name: "Close" });
    expect(getComputedStyle(button).getPropertyValue(FOCUS_COLOR_CSS_VARIABLE)).toBe("rgb(1, 2, 3)");
  });

  it("renders a filename adornment next to the filename", () => {
    const mockClose = vi.fn();

    render(<ViewerControls filename="test.pdf" filenameAdornment={<span>Unsaved</span>} config={{}} onClose={mockClose} />);

    expect(screen.getByText("test.pdf")).toBeInTheDocument();
    expect(screen.getByText("Unsaved")).toBeInTheDocument();
  });

  it("renders navigation buttons when configured", () => {
    const mockClose = vi.fn();
    const mockNext = vi.fn();
    const mockPrevious = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ navigation: true }}
        onClose={mockClose}
        navigation={{
          currentIndex: 0,
          totalItems: 3,
          onNext: mockNext,
          onPrevious: mockPrevious,
        }}
      />
    );

    expect(screen.getByText("1 / 3")).toBeInTheDocument();
    expect(screen.getByLabelText("Next")).toBeInTheDocument();
    expect(screen.getByLabelText("Previous")).toBeInTheDocument();
  });

  it("hides gallery arrows on mobile", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockNext = vi.fn();
    const mockPrevious = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ navigation: true }}
        onClose={mockClose}
        navigation={{
          currentIndex: 0,
          totalItems: 3,
          onNext: mockNext,
          onPrevious: mockPrevious,
        }}
      />
    );

    expect(screen.getByText("1/3")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "1/3" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Next")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Previous")).not.toBeInTheDocument();
  });

  it("hides zoom controls on mobile", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockZoomIn = vi.fn();
    const mockZoomOut = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ zoom: true }}
        onClose={mockClose}
        zoom={{
          onZoomIn: mockZoomIn,
          onZoomOut: mockZoomOut,
        }}
      />
    );

    expect(screen.queryByLabelText("Zoom in")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Zoom out")).not.toBeInTheDocument();
  });

  it("puts both rotation commands in More actions on mobile", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockRotateLeft = vi.fn();
    const mockRotateRight = vi.fn();

    render(
      <ViewerControls
        filename="test.jpg"
        config={{ rotation: true }}
        onClose={mockClose}
        rotation={{
          onRotateLeft: mockRotateLeft,
          onRotateRight: mockRotateRight,
        }}
      />
    );

    expect(screen.queryByRole("button", { name: /Rotate/ })).not.toBeInTheDocument();
    const more = screen.getByRole("button", { name: "More actions" });
    fireEvent.click(more);
    const [left, right] = screen.getAllByRole("menuitem");
    expect(left).toHaveAccessibleName("Rotate left");
    expect(right).toHaveAccessibleName("Rotate right");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rotate left" }));
    expect(mockRotateLeft).toHaveBeenCalledOnce();
    expect(mockRotateRight).not.toHaveBeenCalled();
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: "Rotate right" }));
    expect(mockRotateRight).toHaveBeenCalledOnce();
    expect(mockRotateLeft).toHaveBeenCalledOnce();
  });

  it("renders page navigation for PDFs when configured", () => {
    const mockClose = vi.fn();
    const mockPageChange = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ pageNavigation: true }}
        onClose={mockClose}
        pageNavigation={{
          currentPage: 1,
          totalPages: 10,
          onPageChange: mockPageChange,
        }}
      />
    );

    expect(screen.getByText("/ 10")).toBeInTheDocument();
    expect(screen.getByLabelText("Previous page")).toBeInTheDocument();
    expect(screen.getByLabelText("Next page")).toBeInTheDocument();
  });

  it("keeps the PDF page controls mounted and inactive before the count is known", () => {
    const onPageChange = vi.fn();
    const controls = (totalPages: number) => (
      <ViewerControls
        filename="test.pdf"
        config={{ pageNavigation: true }}
        onClose={vi.fn()}
        pageNavigation={{ currentPage: 1, totalPages, onPageChange }}
      />
    );

    const { rerender } = render(controls(0));
    const input = screen.getByRole("textbox", { name: "Page number" });
    const next = screen.getByRole("button", { name: "Next page" });
    expect(input).toBeDisabled();
    expect(input).toHaveValue("1");
    expect(next).toBeDisabled();
    fireEvent.click(next);
    expect(onPageChange).not.toHaveBeenCalled();

    rerender(controls(150));
    expect(screen.getByRole("textbox", { name: "Page number" })).toBe(input);
    expect(input).toHaveValue("1");
    expect(screen.getByRole("button", { name: "Next page" })).toBe(next);
    fireEvent.click(next);
    expect(onPageChange).toHaveBeenCalledWith(2);
  });

  it("commits the page input when the form is submitted", async () => {
    const mockClose = vi.fn();
    const mockPageChange = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ pageNavigation: true }}
        onClose={mockClose}
        pageNavigation={{
          currentPage: 1,
          totalPages: 10,
          onPageChange: mockPageChange,
        }}
      />
    );

    const pageInput = screen.getByRole("textbox");
    fireEvent.change(pageInput, { target: { value: "4" } });
    fireEvent.submit(pageInput.closest("form") as HTMLFormElement);

    await waitFor(() => {
      expect(mockPageChange).toHaveBeenCalledWith(4);
    });
  });

  it("renders search controls when configured", () => {
    const mockClose = vi.fn();
    const mockSearchChange = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ search: true }}
        onClose={mockClose}
        search={{
          searchText: "",
          onSearchChange: mockSearchChange,
        }}
      />
    );

    expect(screen.getByLabelText("Search")).toBeInTheDocument();
  });

  it("puts download in More actions on mobile", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockDownload = vi.fn();

    render(<ViewerControls filename="test.pdf" config={{ download: true }} onClose={mockClose} onDownload={mockDownload} />);

    expect(screen.queryByLabelText("Download")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Download" }));
    expect(mockDownload).toHaveBeenCalledOnce();
  });

  it("calls onClose when close button clicked", () => {
    const mockClose = vi.fn();

    render(<ViewerControls filename="test.pdf" config={{}} onClose={mockClose} />);

    fireEvent.click(screen.getByLabelText("Close"));
    expect(mockClose).toHaveBeenCalledOnce();
  });

  it("omits the default close button when showCloseButton is false", () => {
    const mockClose = vi.fn();

    render(<ViewerControls filename="test.pdf" config={{}} onClose={mockClose} showCloseButton={false} />);

    expect(screen.queryByLabelText("Close")).not.toBeInTheDocument();
  });

  it("does not render zoom buttons on mobile", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockZoomIn = vi.fn();
    const mockZoomOut = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ zoom: true }}
        onClose={mockClose}
        zoom={{
          onZoomIn: mockZoomIn,
          onZoomOut: mockZoomOut,
        }}
      />
    );

    expect(screen.queryByLabelText("Zoom in")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Zoom out")).not.toBeInTheDocument();
    expect(mockZoomIn).not.toHaveBeenCalled();
    expect(mockZoomOut).not.toHaveBeenCalled();
  });

  it("opens page entry from the phone counter and submits only a valid whole page number", async () => {
    mockMobileMode(true);
    const changePage = vi.fn();
    render(
      <ViewerControls
        filename="test.pdf"
        config={{ pageNavigation: true }}
        onClose={vi.fn()}
        pageNavigation={{ currentPage: 1, totalPages: 12345, onPageChange: changePage }}
      />
    );
    const user = userEvent.setup();
    const counter = screen.getByRole("button", { name: "Page 1 of 12345. Go to page." });
    expect(counter).toHaveTextContent("1/12345");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /previous page|next page|more actions/i })).not.toBeInTheDocument();
    await user.click(counter);
    const page = screen.getByRole("textbox", { name: "Page number" });
    expect(page).toHaveFocus();
    expect(page).toHaveAttribute("inputmode", "numeric");
    expect(page).toHaveProperty("selectionEnd", 1);
    fireEvent.change(page, { target: { value: "12.5" } });
    await user.click(screen.getByRole("button", { name: "Go" }));
    expect(page).toHaveAccessibleDescription("Enter a whole page number from 1 to 12345.");
    expect(changePage).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(counter).toHaveFocus());
    expect(changePage).not.toHaveBeenCalled();
    await user.click(counter);
    const reopenedPage = screen.getByRole("textbox", { name: "Page number" });
    expect(reopenedPage).toHaveValue("1");
    fireEvent.change(reopenedPage, { target: { value: "12346" } });
    await user.keyboard("{Enter}");
    expect(changePage).not.toHaveBeenCalled();
    fireEvent.change(reopenedPage, { target: { value: "12345" } });
    await user.click(screen.getByRole("button", { name: "Go" }));
    expect(changePage).toHaveBeenCalledWith(12345);
    await waitFor(() => expect(counter).toHaveFocus());
  });

  it("focuses Find directly and restores More when Find is the only command", async () => {
    mockMobileMode(true);
    const close = vi.fn();
    render(
      <ViewerControls filename="file.pdf" config={{ search: true }} onClose={close} search={{ searchText: "", onSearchChange: vi.fn() }} />
    );
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Find" }));
    const find = screen.getByPlaceholderText("Search");
    expect(find).toHaveFocus();
    expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
    fireEvent.keyDown(find, { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: "More actions" })).toHaveFocus());
    expect(close).not.toHaveBeenCalled();
  });

  it("shows a selectable full name without requiring More and falls back when the title no longer truncates", async () => {
    mockMobileMode(true);
    const measure = vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.textContent?.startsWith("long") ? 400 : 0;
    });
    try {
      const { rerender } = render(<ViewerControls filename="long-unbroken-filename.pdf" config={{}} onClose={vi.fn()} />);
      expect(screen.queryByRole("button", { name: "More actions" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Show full filename" }));
      const panel = await screen.findByRole("dialog", { name: /filename/i });
      expect(panel).toHaveTextContent("long-unbroken-filename.pdf");
      rerender(<ViewerControls filename="short.pdf" config={{}} onClose={vi.fn()} />);
      fireEvent.keyDown(panel, { key: "Escape" });
      await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toHaveFocus());
    } finally {
      measure.mockRestore();
    }
  });

  it("toggles search panel when search button clicked", () => {
    const mockClose = vi.fn();
    const mockSearchChange = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ search: true }}
        onClose={mockClose}
        search={{
          searchText: "",
          onSearchChange: mockSearchChange,
        }}
      />
    );

    // Search panel should not be visible initially
    expect(screen.queryByPlaceholderText("Search")).not.toBeInTheDocument();

    // Click search button to show inline search UI in its place
    fireEvent.click(screen.getByLabelText("Search"));
    expect(screen.getByPlaceholderText("Search")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Search" })).not.toBeInTheDocument();
    expect(screen.getByText("0 / 0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous match" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next match" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Close search" }));
    expect(screen.queryByPlaceholderText("Search")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Search" })).toBeInTheDocument();
  });

  it("focuses the search input when the search panel opens", async () => {
    const mockClose = vi.fn();
    const mockSearchChange = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ search: true }}
        onClose={mockClose}
        search={{
          searchText: "",
          onSearchChange: mockSearchChange,
        }}
      />
    );

    fireEvent.click(screen.getByLabelText("Search"));

    await waitFor(() => {
      expect(screen.getByPlaceholderText("Search")).toHaveFocus();
    });
  });

  it("allows typing multiple characters into the search input", async () => {
    const mockClose = vi.fn();

    const ControlledViewerControls = () => {
      const [searchText, setSearchText] = useState("");

      return (
        <ViewerControls
          filename="test.pdf"
          config={{ search: true }}
          onClose={mockClose}
          search={{
            searchText,
            onSearchChange: setSearchText,
          }}
        />
      );
    };

    render(<ControlledViewerControls />);

    fireEvent.click(screen.getByLabelText("Search"));

    const searchInput = await screen.findByPlaceholderText("Search");
    fireEvent.change(searchInput, { target: { value: "pdf" } });

    await waitFor(() => {
      expect(searchInput).toHaveValue("pdf");
      expect(searchInput).toHaveFocus();
    });
  });

  it("keeps search navigation visible and enables it only when matches are available", async () => {
    const mockClose = vi.fn();
    const mockPrevious = vi.fn();
    const mockNext = vi.fn();

    const ControlledViewerControls = () => {
      const [searchText, setSearchText] = useState("");
      const hasMatches = searchText.trim().length > 0;

      return (
        <ViewerControls
          filename="test.pdf"
          config={{ search: true }}
          onClose={mockClose}
          search={{
            searchText,
            onSearchChange: setSearchText,
            searchMatches: hasMatches ? 3 : 0,
            currentMatch: hasMatches ? 1 : 0,
            onSearchPrevious: mockPrevious,
            onSearchNext: mockNext,
          }}
        />
      );
    };

    render(<ControlledViewerControls />);

    fireEvent.click(screen.getByLabelText("Search"));

    const searchInput = await screen.findByPlaceholderText("Search");
    expect(screen.getByText("0 / 0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous match" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Next match" })).toBeDisabled();

    fireEvent.change(searchInput, { target: { value: "pdf" } });

    await waitFor(() => {
      expect(screen.getByText("1 / 3")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Previous match" })).toBeEnabled();
      expect(screen.getByRole("button", { name: "Next match" })).toBeEnabled();
    });
  });

  it("puts Share in More actions on mobile", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockShare = vi.fn();

    render(<ViewerControls filename="test.pdf" config={{ share: true }} onClose={mockClose} onShare={mockShare} />);

    expect(screen.queryByRole("button", { name: "Share" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Share" }));
    expect(mockShare).toHaveBeenCalledOnce();
  });

  it("disables share button when shareDisabled is true", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockShare = vi.fn();

    render(<ViewerControls filename="test.pdf" config={{ share: true }} onClose={mockClose} onShare={mockShare} shareDisabled />);

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    expect(screen.getByRole("menuitem", { name: "Share" })).toHaveAttribute("aria-disabled", "true");
  });

  it("warms share payload on pointer intent before click", () => {
    mockMobileMode(true);
    const mockClose = vi.fn();
    const mockShare = vi.fn();
    const mockShareIntent = vi.fn();

    render(
      <ViewerControls
        filename="test.pdf"
        config={{ share: true }}
        onClose={mockClose}
        onShare={mockShare}
        onShareIntent={mockShareIntent}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "More actions" }));
    fireEvent.pointerDown(screen.getByRole("menuitem", { name: "Share" }));

    expect(mockShareIntent).toHaveBeenCalledOnce();
    expect(mockShare).not.toHaveBeenCalled();
  });

  it("renders and invokes generic toolbar actions", () => {
    const mockClose = vi.fn();
    const mockEdit = vi.fn();
    const mockSave = vi.fn();

    render(
      <ViewerControls
        filename="notes.md"
        config={{}}
        onClose={mockClose}
        actions={[
          { id: "edit", label: "Edit", icon: <Edit />, onClick: mockEdit },
          { id: "save", label: "Save", icon: <Save />, onClick: mockSave, disabled: true },
        ]}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    expect(mockEdit).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("renders icon toolbar actions when requested", () => {
    const mockClose = vi.fn();
    const mockEdit = vi.fn();

    render(
      <ViewerControls
        filename="notes.md"
        config={{}}
        onClose={mockClose}
        actions={[
          {
            id: "edit",
            kind: "icon",
            label: "Edit",
            ariaLabel: "Edit markdown",
            icon: <Edit />,
            onClick: mockEdit,
          },
        ]}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit markdown" }));

    expect(mockEdit).toHaveBeenCalledOnce();
    expect(screen.queryByText("Edit")).not.toBeInTheDocument();
  });

  it("supports mixed text and icon toolbar actions", () => {
    const mockClose = vi.fn();
    const mockEdit = vi.fn();
    const mockSave = vi.fn();

    render(
      <ViewerControls
        filename="notes.md"
        config={{}}
        onClose={mockClose}
        actions={[
          {
            id: "edit",
            kind: "icon",
            label: "Edit",
            ariaLabel: "Edit markdown",
            icon: <Edit />,
            onClick: mockEdit,
          },
          {
            id: "save",
            label: "Save",
            icon: <Save />,
            onClick: mockSave,
            variant: "outlined",
          },
        ]}
      />
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit markdown" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(mockEdit).toHaveBeenCalledOnce();
    expect(mockSave).toHaveBeenCalledOnce();
  });
});
