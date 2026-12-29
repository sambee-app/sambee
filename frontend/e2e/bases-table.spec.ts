import { expect, type Page, test } from "@playwright/test";

/** The table with generated data. The page exists only in development builds. */
async function openTable(page: Page, rows: number) {
  // The page needs no account. Without this, the test depends on a running backend.
  await page.route("**/api/**", (route) => route.abort());
  await page.goto(`/dev/bases?rows=${rows}`);
  const grid = page.getByRole("treegrid");
  await expect(grid).toBeFocused({ timeout: 15_000 });
  return grid;
}

const currentCell = (page: Page) =>
  page.evaluate(() => {
    const id = document.querySelector("[aria-activedescendant]")?.getAttribute("aria-activedescendant");
    const cell = id ? document.getElementById(id) : null;
    const box = cell?.getBoundingClientRect();
    const grid = cell?.closest("[role=treegrid], [role=grid]")?.getBoundingClientRect();
    const top = box ? document.elementFromPoint(box.left + 4, box.top + box.height / 2) : null;
    return {
      text: cell?.textContent ?? null,
      column: cell?.getAttribute("aria-colindex") ?? null,
      // Another element can cover the cell, for example the header or the summaries.
      visible: Boolean(box && grid && cell?.contains(top) && box.left >= grid.left && box.right <= grid.right + 1),
    };
  });

test.describe("Bases table", () => {
  test("keeps the current cell visible with 20,000 rows, with the keyboard only", async ({ page }) => {
    await openTable(page, 20_000);
    expect(await currentCell(page)).toMatchObject({ column: "1", visible: true });
    for (const key of ["Control+End", "End", "PageUp", "Home", "PageDown", "ArrowUp", "ArrowRight", "ArrowRight", "ArrowRight"]) {
      await page.keyboard.press(key);
      await expect.poll(async () => (await currentCell(page)).visible, { message: key }).toBe(true);
    }
    const mounted = await page.locator(".base-row").count();
    expect(mounted).toBeLessThan(100);
  });

  test("edits a status and restores it with the keyboard only", async ({ page }) => {
    await openTable(page, 50);
    await page.keyboard.press("ArrowRight");
    const before = (await currentCell(page)).text;
    await page.keyboard.press("F2");
    await expect(page.getByRole("combobox", { name: "Edit Status" })).toBeFocused();
    await page.keyboard.type("Reviewed");
    await page.keyboard.press("Enter");
    await expect.poll(async () => (await currentCell(page)).text).toBe("Reviewed");
    await expect(page.getByText("New results")).toBeVisible();
    await page.keyboard.press("Control+z");
    await expect.poll(async () => (await currentCell(page)).text).toBe(before);
  });

  test("leaves space for other columns on a narrow screen and shows all properties of a row", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    const grid = await openTable(page, 50);
    const name = await grid.getByRole("columnheader", { name: "Name" }).boundingBox();
    expect(name?.width).toBeLessThanOrEqual(360 * 0.45);
    await page.locator(".base-row:not(.base-group)").first().click();
    await expect(page.getByRole("button", { name: "Open note" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Open note" })).toBeHidden();
    await expect(grid).toBeVisible();
  });
});
