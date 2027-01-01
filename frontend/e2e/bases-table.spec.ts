import { expect, type Page, test } from "@playwright/test";

/** The table with generated data. The page exists only in development builds. */
async function openTable(page: Page, rows: number, { slow = false } = {}) {
  // The page needs no account. Without this, the test depends on a running backend.
  await page.route("**/api/**", (route) => route.abort());
  await page.goto(`/dev/bases?rows=${rows}${slow ? "&slow" : ""}`);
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

/** Records the content of the current cell in each frame, until `stopRecording`. */
const startRecording = (page: Page) =>
  page.evaluate(() => {
    const id = document.querySelector("[aria-activedescendant]")?.getAttribute("aria-activedescendant") ?? "";
    const frames = new Set<string>();
    const recorder = { frames, active: true };
    Object.assign(window, { cellRecorder: recorder });
    const record = () => {
      const cell = document.getElementById(id);
      if (cell) {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const { left, right, top, bottom } = range.getBoundingClientRect();
        const opacities = [cell, ...cell.querySelectorAll("*")].map((element) => getComputedStyle(element).opacity);
        frames.add(JSON.stringify({ left, right, top, bottom, opacities, content: cell.innerHTML }));
      }
      if (recorder.active) requestAnimationFrame(record);
    };
    record();
  });
const stopRecording = (page: Page) =>
  page.evaluate(() => {
    const { cellRecorder } = window as unknown as { cellRecorder: { frames: Set<string>; active: boolean } };
    cellRecorder.active = false;
    return [...cellRecorder.frames].map((frame) => JSON.parse(frame) as { left: number; right: number; top: number });
  });

/** One column for each type. `null` changes a checkbox. The other values are saved with Enter. */
const EDITS = [
  { column: "Status", value: "Reviewed" },
  { column: "Due", value: "2031-05-17" },
  { column: "Done", value: null },
  { column: "Tags", value: "new", isList: true },
  { column: "Budget", value: "4321" },
  { column: "Owner", value: "New owner" },
  { column: "Team", value: "New member", isList: true },
  { column: "Next meeting", value: "2031-05-17T09:30" },
];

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
    await expect(page.getByText("New results")).toBeHidden();
  });

  test("does not move or fade the content of a cell while it saves", async ({ page }) => {
    test.setTimeout(90_000);
    await openTable(page, 50);
    await page.getByRole("button", { name: "Active", exact: false }).first().click();
    await page.getByRole("menuitem", { name: "All columns" }).click();
    const grid = page.getByRole("grid");
    await expect(grid).toBeFocused();
    await page.getByRole("button", { name: "Slow saves" }).click();
    await grid.focus();
    for (const { column, value, isList } of EDITS) {
      await test.step(column, async () => {
        const index = await grid.getByRole("columnheader", { name: column, exact: true }).getAttribute("aria-colindex");
        await page.keyboard.press("Home");
        for (let step = 1; step < Number(index); step += 1) await page.keyboard.press("ArrowRight");
        await expect.poll(async () => (await currentCell(page)).column).toBe(index);
        await startRecording(page);
        const [before] = await stopRecording(page);

        if (value === null) {
          await page.keyboard.press("Space");
        } else {
          await page.keyboard.press("F2");
          const input = page.getByLabel(`Edit ${column}`, { exact: true });
          await input.fill(value);
          await input.press("Enter");
          if (isList) await input.press("Enter");
          await expect(input).toBeHidden();
        }
        await startRecording(page);
        await expect(page.getByText("Saving", { exact: true })).toBeVisible();
        await expect(page.getByText("Saving", { exact: true })).toBeHidden();
        const frames = await stopRecording(page);
        expect(frames).toHaveLength(1);
        expect(frames[0]?.top).toBe(before?.top);
        // Numbers align at the end.
        const edge = column === "Budget" ? "right" : "left";
        expect(frames[0]?.[edge]).toBeCloseTo(before?.[edge] ?? 0, 1);
      });
    }
  });

  test("does not delete a date or a number if the user leaves it incomplete", async ({ page }) => {
    const grid = await openTable(page, 50);
    await page.getByRole("button", { name: "Active", exact: false }).first().click();
    await page.getByRole("menuitem", { name: "All columns" }).click();
    for (const { column, keys, message } of [
      { column: "Due", keys: ["Backspace"], message: "Due is not complete." },
      { column: "Budget", keys: ["1", "e"], message: "Budget needs a number." },
    ]) {
      await test.step(column, async () => {
        const table = page.getByRole("grid");
        await expect(table).toBeFocused();
        const index = Number(await table.getByRole("columnheader", { name: column, exact: true }).getAttribute("aria-colindex"));
        await page.keyboard.press("Home");
        for (let step = 1; step < index; step += 1) await page.keyboard.press("ArrowRight");
        await expect.poll(async () => (await currentCell(page)).column).toBe(String(index));
        const before = (await currentCell(page)).text;
        expect(before).not.toBe("");
        await page.keyboard.press("F2");
        for (const key of keys) await page.keyboard.press(key);
        await page.keyboard.press("Enter");
        await expect(page.getByRole("alert")).toContainText(message);
        await expect(page.getByLabel(`Edit ${column}`, { exact: true })).toBeFocused();
        await page.keyboard.press("Escape");
        await expect.poll(async () => (await currentCell(page)).text).toBe(before);
      });
    }
    await expect(grid).toBeHidden();
  });

  test("changes a checkbox again while the first change saves", async ({ page }) => {
    const grid = await openTable(page, 50);
    await page.getByRole("button", { name: "Slow saves" }).click();
    const checkbox = grid.locator(".base-check").first();
    const before = await checkbox.getAttribute("aria-label");
    await checkbox.click();
    await expect(checkbox).not.toHaveAttribute("aria-label", before ?? "");
    await checkbox.click();
    await expect(checkbox).toHaveAttribute("aria-label", before ?? "");
    await expect(page.getByText("Saved: Done")).toBeAttached();
    await expect(checkbox).toHaveAttribute("aria-label", before ?? "");
  });

  test("never cuts or moves the name of a sorted column", async ({ page }) => {
    const grid = await openTable(page, 200);
    // The outer header cells of a wide table are not in the page, so check the visible ones.
    const headers = grid.getByRole("columnheader");
    const cutNames = () =>
      headers.evaluateAll((cells) =>
        cells
          .flatMap((cell) => [...cell.querySelectorAll<HTMLElement>(".base-text")])
          .filter((text) => text.scrollWidth > text.clientWidth)
          .map((text) => text.textContent)
      );
    /** The start of each header and of the name in it. */
    const positions = () =>
      headers.evaluateAll((cells) =>
        cells.map((cell) => {
          const { left } = cell.getBoundingClientRect();
          return { left, name: (cell.querySelector(".base-text")?.getBoundingClientRect().left ?? 0) - left };
        })
      );
    const before = await positions();
    expect(await cutNames()).toEqual([]);
    // Numbers and checkboxes have a different alignment, but their headers do not.
    for (const { name } of before) expect(name).toBeCloseTo(before[0]?.name ?? 0, 1);
    for (let index = 0; index < before.length; index += 1) {
      await headers.nth(index).click();
      await expect(headers.nth(index)).toHaveAttribute("aria-sort", /ascending|descending/);
      expect(await positions()).toEqual(before);
      expect(await cutNames()).toEqual([]);
    }
  });

  test("never cuts the label of a summary, also in a narrow column", async ({ page }) => {
    await openTable(page, 200);
    // Not a locator by role: the column menu stays open after a step, and hides the table from the accessibility tree.
    const labels = (line: string) =>
      page
        .locator(`${line} .base-summary-label`)
        .evaluateAll((elements) =>
          elements.map((element) => ({ text: element.textContent, isCut: element.scrollWidth > element.clientWidth }))
        );
    /** The labels below the table. The titles of the groups must show the same ones. */
    const texts = async () => {
      const [table, groups] = [await labels(".base-summaries"), await labels(".base-group")];
      expect([...table, ...groups].filter(({ isCut }) => isCut)).toEqual([]);
      const shown = table.map(({ text }) => text);
      expect([...new Set(groups.map(({ text }) => text))].sort()).toEqual([...shown].sort());
      return shown;
    };
    expect(await texts()).toEqual(["Earliest", "Checked", "Sum"]);

    await page.getByRole("columnheader", { name: "Done" }).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Make narrower" }).click();
    await expect.poll(texts).toEqual(["Earliest", "Yes", "Sum"]);
  });

  test("has no gaps between the higher titles of groups and the rows, also after a group closes", async ({ page }) => {
    const grid = await openTable(page, 50);
    /** Space between the lines, and the heights of the titles. */
    const layout = () =>
      grid.locator(".base-body").evaluate((body) => {
        const lines = [...body.children]
          // The first title can stay below the header, over the rows.
          .filter((line) => !line.classList.contains("base-group-sticky"))
          .map((line) => ({ isGroup: line.classList.contains("base-group"), box: line.getBoundingClientRect() }))
          .sort((left, right) => left.box.top - right.box.top);
        return {
          gaps: lines.slice(1).filter(({ box }, index) => Math.abs(box.top - (lines[index]?.box.bottom ?? 0)) > 0.5).length,
          titles: [...new Set(lines.filter(({ isGroup }) => isGroup).map(({ box }) => box.height))],
          count: lines.length,
        };
      });
    const open = await layout();
    expect(open).toMatchObject({ gaps: 0 });
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("ArrowLeft");
    await expect.poll(async () => (await layout()).titles).toEqual([44]);
    expect(await layout()).toMatchObject({ gaps: 0 });

    // The current line stays visible with each page.
    for (const key of ["PageDown", "PageDown", "PageUp"]) {
      await page.keyboard.press(key);
      await expect.poll(async () => (await currentCell(page)).visible).toBe(true);
    }
  });

  test("fits the window after the user hides columns", async ({ page }) => {
    await page.setViewportSize({ width: 900, height: 700 });
    const grid = await openTable(page, 200);
    const hiddenWidth = () => grid.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(await hiddenWidth()).toBeGreaterThan(0);
    await page.getByRole("button", { name: "Columns" }).click();
    // After them, the list contains the properties that the view does not show.
    const shown = page.getByRole("menuitemcheckbox", { checked: true });
    const count = await shown.count();
    for (let left = count; left > 3; left -= 1) {
      await shown.nth(3).click();
      await expect(shown).toHaveCount(left - 1);
    }
    await page.keyboard.press("Escape");
    await expect(grid).toHaveAttribute("aria-colcount", "4");
    expect(await hiddenWidth()).toBe(0);

    await page.getByRole("button", { name: "Reset view" }).click();
    await expect(grid).toHaveAttribute("aria-colcount", String(count + 1));
  });

  test("does not move the table on a narrow screen when all buttons above it are visible", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    const grid = await openTable(page, 50, { slow: true });
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    await expect(refresh).toBeEnabled({ timeout: 10_000 });
    const before = await grid.boundingBox();
    await page.getByRole("columnheader", { name: /^Status/ }).click();
    await expect(page.getByRole("button", { name: "Reset view" })).toBeVisible();
    expect(await grid.boundingBox()).toEqual(before);
    await expect(refresh).toBeInViewport({ ratio: 1 });
  });

  test("leaves space for other columns on a narrow screen and shows all properties of a row", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    const grid = await openTable(page, 50);
    const name = await grid.getByRole("columnheader", { name: "Name" }).boundingBox();
    expect(name?.width).toBeLessThanOrEqual(360 * 0.45);
    await page.locator(".base-row:not(.base-group)").first().click();
    await expect(page.getByRole("button", { name: "Open note" })).toBeVisible();

    const done = page.getByRole("button", { name: /^Edit Done:/ });
    // Waits until the sheet has stopped moving.
    await done.click({ trial: true });
    const box = await done.boundingBox();
    const before = await done.textContent();
    await done.click();
    await expect(done).not.toHaveText(before ?? "");
    expect(await done.boundingBox()).toEqual(box);
    await done.click();
    await expect(done).toHaveText(before ?? "");

    await page.keyboard.press("Escape");
    await expect(page.getByRole("button", { name: "Open note" })).toBeHidden();
    await expect(grid).toBeVisible();
  });
});
