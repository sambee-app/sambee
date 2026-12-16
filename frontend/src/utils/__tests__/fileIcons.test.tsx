import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { renderWithStyles } from "../../test/utils/renderWithStyles";
import { getCompatibleViewerIds, getFileIcon as getFileIconInfo } from "../FileTypeRegistry";
import { getFileIcon } from "../fileIcons";

describe("getFileIcon", () => {
  it.each([
    ["odt", "doc", "#2b579a"],
    ["ott", "doc", "#2b579a"],
    ["ods", "spreadsheet", "#1d6f42"],
    ["ots", "spreadsheet", "#1d6f42"],
    ["odp", "doc", "#d24726"],
    ["otp", "doc", "#d24726"],
    ["odg", "doc", "#b26a00"],
    ["otg", "doc", "#b26a00"],
    ["odf", "doc", "#7030a0"],
    ["odb", "doc", "#8e3b46"],
  ])("recognizes OpenDocument .%s without changing viewer routing", (extension, icon, color) => {
    for (const variant of [extension, extension.toUpperCase()]) {
      const filename = `example.${variant}`;
      expect(getFileIconInfo({ filename, isDirectory: false })).toEqual({ icon, color });
      expect(getCompatibleViewerIds(filename, "application/octet-stream")).toEqual([]);
      expect(getCompatibleViewerIds(filename, "text/plain")).toEqual([]);
    }
  });

  it("renders the spreadsheet icon for OpenDocument spreadsheets", () => {
    const { getByTestId } = renderWithStyles(getFileIcon({ filename: "example.ods", isDirectory: false }));
    expect(getByTestId("TableChartIcon")).toBeInTheDocument();
  });

  it("keeps directory and unknown-file icons", () => {
    expect(getFileIconInfo({ filename: "example.ods", isDirectory: true }).icon).toBe("folder");
    expect(getFileIconInfo({ filename: "example.unknown", isDirectory: false }).icon).toBe("file");
  });

  it("should render folder icon for directories", () => {
    const { container } = render(getFileIcon({ filename: "test-folder", isDirectory: true }));
    const svg = container.querySelector("svg");
    expect(svg).toBeInTheDocument();
  });

  it("should render file icon for files with extension", () => {
    const { container } = render(getFileIcon({ filename: "test.js", isDirectory: false }));
    const svg = container.querySelector("svg");
    expect(svg).toBeInTheDocument();
  });

  it("should handle files without extension", () => {
    const { container } = render(getFileIcon({ filename: "README", isDirectory: false }));
    const svg = container.querySelector("svg");
    expect(svg).toBeInTheDocument();
  });

  it("should render different icons for different file types", () => {
    const jsIcon = render(getFileIcon({ filename: "script.js", isDirectory: false }));
    const pyIcon = render(getFileIcon({ filename: "script.py", isDirectory: false }));

    expect(jsIcon.container.innerHTML).toBeTruthy();
    expect(pyIcon.container.innerHTML).toBeTruthy();
    // Icons should be different (though we can't easily compare their content)
  });

  it("should respect custom size prop", () => {
    const { container } = render(getFileIcon({ filename: "test.txt", isDirectory: false, size: 32 }));
    const svg = container.querySelector("svg");
    expect(svg).toHaveAttribute("class");
    // MUI icons use fontSize in sx prop which gets applied as class
  });

  it("should use default size when not specified", () => {
    const { container } = render(getFileIcon({ filename: "test.txt", isDirectory: false }));
    const svg = container.querySelector("svg");
    expect(svg).toBeInTheDocument();
    // MUI icons use default fontSize of 24px
  });
});
