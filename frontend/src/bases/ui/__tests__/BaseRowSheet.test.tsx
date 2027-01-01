import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { render } from "../../../test/utils/test-utils";
import { SambeeThemeProvider } from "../../../theme";
import type { BaseColumn, BaseRow } from "../../protocol";
import type { CellFormatter } from "../../values";
import { BaseRowSheet } from "../BaseRowSheet";

const COLUMNS: BaseColumn[] = [
  { id: "file.name", label: "Name", type: "link", source: "file" },
  { id: "note.status", label: "Status", type: "text", source: "note" },
  { id: "note.owner", label: "Owner", type: null, source: "note" },
];
const row = (name: string): BaseRow => ({
  id: `${name}.md`,
  cells: [{ type: "link", text: name, target: `${name}.md` }, { type: "text", value: `Status of ${name}` }, null],
});
const ROWS = [row("Alpha"), row("Beta")];
const format: CellFormatter = (value) => (value?.type === "link" ? value.text : value?.type === "text" ? value.value : "");

function sheet(shown: BaseRow | null) {
  return (
    <SambeeThemeProvider>
      <BaseRowSheet
        row={shown}
        rows={ROWS}
        columns={COLUMNS}
        failedCells={new Map()}
        readOnly={false}
        tags={[]}
        findFiles={async () => []}
        format={format}
        onClose={vi.fn()}
        onOpenFile={vi.fn()}
        onEdit={vi.fn()}
      />
    </SambeeThemeProvider>
  );
}

describe("BaseRowSheet", () => {
  it.each([
    ["editor", "Edit Status: Status of Alpha", () => screen.queryByRole("combobox")],
    ["menu with types", "Edit Owner: Empty", () => screen.queryByRole("menu")],
  ])("does not show the %s of the last row after the page closed the sheet", async (_name, button, find) => {
    const user = userEvent.setup();
    const { rerender } = render(sheet(ROWS[0]!));
    await user.click(screen.getByRole("button", { name: button }));
    expect(find()).toBeInTheDocument();
    // For example, the row is not in the results anymore.
    rerender(sheet(null));
    rerender(sheet(ROWS[1]!));
    expect(screen.getByRole("heading", { name: "Beta" })).toBeInTheDocument();
    await waitFor(() => expect(find()).not.toBeInTheDocument());
  });
});
