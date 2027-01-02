import { setTimeout } from "node:timers/promises";
import { expect, type Locator, type Page, type Route, test } from "@playwright/test";
import noteScanContract from "../../shared/note-scan/contract.json" with { type: "json" };
import { AUTOMATIC_CHECK } from "../src/bases/checkPause";
import { FILE_CHANGED_CODE, FILE_REVISION_HEADER } from "../src/services/fileRevision";
import { TOUCH_TARGET_MIN_SIZE_PX } from "../src/theme/constants";

/** Tests the complete path from the file list to a saved cell, with a server that keeps its files in memory. */

const CONNECTION_ID = "00000000-0000-4000-8000-000000000001";
const FILE_LIST = "/browse/smb/demo";
const BASE = "Projects.base";
const TOKEN_LIFETIME_MS = 60 * 60_000;
const DESKTOP = { width: 1280, height: 720 };
const PHONE = { width: 390, height: 780 };

const BASE_TEXT = `filters: file.ext == "md"
views:
  - type: table
    name: All
    order: [file.name, status, budget, formula.double]
    sort: [{ property: file.name, direction: ASC }]
  - type: table
    name: Open
    filters: status == "Open"
    order: [file.name, status]
formulas:
  double: budget * 2
`;
/** Sambee must keep the comments, the nested group, and the settings that it does not know. */
const TEAM_TEXT = `# The team uses this base
filters:
  and:
    - file.ext == "md"
    - or: # One of these
        - budget > 10
        - not: [status == "Closed"]
formulas:
  double:   budget*2 # in euros
views:
  - type: table
    name: All # for everybody
    order:
      - file.name
      - status
      - budget
      - formula.double
    sort:
      - property: file.name
        direction: ASC
    rowColor: { by: status }
  - type: cards
    name: Board
    cardSize: 200
pluginData:
    state: "{}"
`;
const USER_SETTINGS = {
  appearance: { theme_id: "sambee-light", custom_themes: [] },
  localization: { language: "en", regional_locale: "en-US" },
  browser: {
    quick_nav_include_dot_directories: false,
    quick_bar_shortcut_hint_visibility: "auto",
    file_browser_view_mode: "list",
    pane_mode: "single",
    selected_connection_id: null,
    viewer_associations: {},
  },
  text_editor: { max_file_size_bytes: 52_428_800, word_wrap_enabled: null },
};
const ALPHA = "---\n# Changed by the team\nstatus: Open\nbudget: 100\n---\n# Alpha\n";
const BETA = "---\nstatus: Done\nbudget: 250\n---\n# Beta\n";

/** Answers the requests of the app. `files` contains the text of each file. */
class FakeServer {
  readonly files = new Map([
    [BASE, BASE_TEXT],
    ["Alpha.md", ALPHA],
    ["Beta.md", BETA],
  ]);
  /** The file itself, if another program wrote it in another encoding. The note index still has the text in `files`. */
  readonly bytes = new Map<string, Buffer>();
  readonly revisions = new Map<string, number>();
  readonly noteReads: string[] = [];
  readonly uploads: string[] = [];
  /** Number of requests for the list of all files. */
  lists = 0;
  /** How long the server needs for a list. */
  listMs = 0;
  /** The server sends the text of notes only after this. */
  readonly canRead = Promise.withResolvers<void>();
  /** Another person edits these notes. */
  readonly locked = new Set<string>();

  constructor(private readonly connectionId = CONNECTION_ID) {}

  async start(page: Page): Promise<void> {
    await page.routeWebSocket(/\/api\/ws/, () => {});
    await page.route("**/api/**", (route) => this.answer(route));
  }

  private facts(path: string) {
    const changed = new Date(Date.UTC(2026, 0, 1) + this.revision(path) * 1_000).toISOString();
    return { path, size: this.files.get(path)?.length ?? 0, created_at: "2026-01-01T00:00:00Z", modified_at: changed };
  }

  private revision(path: string): number {
    return this.revisions.get(path) ?? 1;
  }

  private entry(path: string) {
    return { ...this.facts(path), name: path, type: "file", is_readable: true, revision: String(this.revision(path)) };
  }

  private records(route: Route, records: object[]): Promise<void> {
    return route.fulfill({ contentType: "application/x-ndjson", body: records.map((record) => `${JSON.stringify(record)}\n`).join("") });
  }

  /** Another program can call this, too. */
  changeFile(path: string, text: string): void {
    this.files.set(path, text);
    this.revisions.set(path, this.revision(path) + 1);
  }

  private save(route: Route, path: string, expectedRevision: string | null): Promise<void> {
    if (expectedRevision !== null && expectedRevision !== String(this.revision(path))) {
      return route.fulfill({ status: 409, json: { detail: { code: FILE_CHANGED_CODE } } });
    }
    const body = route.request().postDataBuffer()?.toString("utf8") ?? "";
    // The form has one field. An empty line is between its headers and the text.
    const text = body.slice(body.indexOf("\r\n\r\n") + 4, body.lastIndexOf("\r\n--"));
    this.changeFile(path, text);
    this.uploads.push(path);
    return route.fulfill({ json: { path, revision: String(this.revision(path)) } });
  }

  private answer(route: Route): Promise<void> {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.searchParams.get("path") ?? "";
    const user = { id: "user-1", user_id: "user-1", username: "demo-admin", role: "admin", is_active: true };
    const browse = `/api/browse/${this.connectionId}`;
    switch (`${request.method()} ${url.pathname}`) {
      case "GET /api/auth/config":
        return route.fulfill({ json: { sign_in_mode: "none", oidc: null } });
      case "POST /api/auth/oidc/refresh": {
        const expires = new Date(Date.now() + TOKEN_LIFETIME_MS).toISOString();
        return route.fulfill({ json: { ...user, access_token: "browser-test", token_type: "bearer", access_token_expires_at: expires } });
      }
      case "GET /api/auth/me":
      case "GET /api/auth/account":
        return route.fulfill({ json: user });
      case "GET /api/auth/me/settings":
        return route.fulfill({ json: USER_SETTINGS });
      case "GET /api/themes":
        return route.fulfill({ json: { themes: [], site_default_id: "sambee-light" } });
      case "GET /api/connections": {
        const connection = { id: this.connectionId, name: "Demo", slug: "demo", type: "smb", host: "demo.invalid", share_name: "demo" };
        return route.fulfill({ json: [{ ...connection, scope: "private", access_mode: "read_write" }] });
      }
      case `GET ${browse}/list`:
        return route.fulfill({ json: { path: "", items: [...this.files.keys()].map((name) => this.entry(name)) } });
      case `GET ${browse}/info`:
        return route.fulfill({ json: this.entry(path) });
      case `POST ${browse}/note-list/v1`:
        this.lists += 1;
        return setTimeout(this.listMs).then(() =>
          this.records(route, [
            { type: "scope", version: noteScanContract.version, path: "", vault: true },
            { type: "files", files: [...this.files.keys()].map((name) => this.facts(name)) },
            { type: "end", reason: "complete" },
          ])
        );
      case `POST ${browse}/note-read/v1`: {
        const { paths } = request.postDataJSON() as { paths: string[] };
        this.noteReads.push(...paths);
        return this.canRead.promise.then(() => {
          const notes = paths.map((name) => ({ type: "note", text: this.files.get(name) ?? "", ...this.facts(name) }));
          return this.records(route, [...notes, { type: "end", reason: "complete" }]);
        });
      }
      case `GET /api/viewer/${this.connectionId}/file`:
        return route.fulfill({
          contentType: "text/plain; charset=utf-8",
          headers: { [FILE_REVISION_HEADER]: String(this.revision(path)) },
          body: this.bytes.get(path) ?? this.files.get(path) ?? "",
        });
      case `POST ${browse}/lock`:
        if (this.locked.has(path)) return route.fulfill({ status: 409, json: { detail: "Another person edits this file." } });
        return route.fulfill({
          json: {
            lock_id: "lock-1",
            operation_id: "operation-1",
            lock_capability: "test-capability",
            file_path: path,
            locked_by: user.username,
            locked_at: "2026-01-01T00:00:00Z",
            revision: String(this.revision(path)),
          },
        });
      case `POST ${browse}/lock/heartbeat`:
      case `DELETE ${browse}/lock`:
        return route.fulfill({ status: 204, body: "" });
      case `POST ${browse}/upload`:
        return this.save(route, path, url.searchParams.get("expected_revision"));
      default:
        return route.fulfill({ status: 404, json: { detail: "Not available in this test." } });
    }
  }
}

async function startBase(page: Page, text = BASE_TEXT, server = new FakeServer()): Promise<FakeServer> {
  server.files.set(BASE, text);
  await server.start(page);
  await page.goto(FILE_LIST);
  await page.getByRole("button", { name: `File: ${BASE}`, exact: true }).click();
  await expect(page.getByRole("grid")).toBeFocused();
  await expect(names(page)).toHaveText(["Alpha", "Beta"]);
  return server;
}

/** Opens the base and waits until Sambee read all notes. */
async function openBase(page: Page, text?: string, files?: FakeServer): Promise<FakeServer> {
  const server = await startBase(page, text, files);
  server.canRead.resolve();
  await expect(cell(page, "Beta", STATUS)).toHaveText("Done");
  return server;
}

const names = (page: Page) => page.getByRole("rowheader");
const row = (page: Page, name: string) => page.getByRole("row").filter({ has: page.getByRole("rowheader", { name }) });
const cell = (page: Page, name: string, column: number) =>
  row(page, name)
    .getByRole("gridcell")
    .nth(column - 2);
const STATUS = 2;
const DOUBLE = 4;
/** The longest pause between two automatic checks for changes. */
const CHECK_PAUSE_MS = AUTOMATIC_CHECK.SLOW_LISTING_MS * AUTOMATIC_CHECK.PAUSE_FACTOR;
/** A request that the table must not send would arrive in this time. */
const NO_REQUEST_MS = 500;

test.describe("Base viewer", () => {
  test.use({ viewport: DESKTOP });

  test("opens a note and returns to the same view, row, and data", async ({ page }) => {
    const server = await openBase(page);
    await page.getByRole("button", { name: "View: All" }).click();
    await page.getByRole("menuitem", { name: "Open" }).click();
    await expect(names(page)).toHaveText(["Alpha"]);
    await expect(page.getByRole("grid")).toBeFocused();
    expect(server.noteReads.sort()).toEqual(["Alpha.md", "Beta.md"]);

    for (const leaveNote of [() => page.keyboard.press("Escape"), () => page.goBack()]) {
      await page.keyboard.press("Enter");
      await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
      await expect(page.getByRole("grid")).toBeHidden();
      await leaveNote();
      await expect(page.getByRole("grid")).toBeFocused();
      await expect(page.getByRole("button", { name: "View: Open" })).toBeVisible();
      await expect(names(page)).toHaveText(["Alpha"]);
    }

    await page.keyboard.press("Escape");
    await expect(page.getByRole("grid")).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`${FILE_LIST}$`));
    await expect(page.getByRole("button", { name: `File: ${BASE}`, exact: true })).toBeVisible();
  });

  test("has the buttons at the same height as the file browser, and keeps the table in place", async ({ page }) => {
    /** The vertical place of a button, and of the text in it. */
    const placeOf = (button: Locator, text: string) =>
      button.evaluate((element, text) => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        while (walker.nextNode() && !walker.currentNode.textContent?.includes(text));
        const range = document.createRange();
        range.selectNodeContents(walker.currentNode);
        const [box, line] = [element.getBoundingClientRect(), range.getBoundingClientRect()];
        return { top: box.top, height: box.height, textMiddle: Math.round(line.top + line.height / 2) };
      }, text);
    const button = (name: string) => page.getByRole("button", { name, exact: true });
    await openBase(page);
    const places = [await placeOf(button("View: All"), "All"), await placeOf(button("Columns"), "Columns")];

    const table = await page.getByRole("grid").boundingBox();
    await header(page, "status").click();
    await expect(button("Reset view")).toBeVisible();
    await page.keyboard.press("Control+f");
    const search = page.getByRole("textbox", { name: "Search in this view" });
    await expect(search).toBeVisible();
    expect(await page.getByRole("grid").boundingBox()).toEqual(table);

    await search.press("Escape");
    await button("Close").click();
    const panes = await placeOf(button("Toggle dual-pane view"), "Panes");
    expect(places).toEqual([panes, panes]);
  });

  test("shows the keyboard focus on the toolbar, and returns to the table with Escape", async ({ page }) => {
    await openBase(page);
    const grid = page.getByRole("grid");
    await expect(grid).toBeFocused();
    for (const name of ["Search", "More actions", "Close"]) {
      await page.keyboard.press("Tab");
      const button = page.getByRole("button", { name, exact: true });
      await expect(button).toBeFocused();
      // The theme for the page has dark rings, and this toolbar is dark.
      const color = await button.evaluate((element) => getComputedStyle(element).color);
      await expect(button).toHaveCSS("outline-color", color);
      await expect(button).toHaveCSS("outline-style", "solid");
    }
    await page.keyboard.press("Escape");
    await expect(grid).toBeFocused();
    await page.getByRole("button", { name: "View: All" }).focus();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Open" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(grid).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(grid).toBeHidden();
  });

  test("returns from the text of the base to the same view, and shows the changes of the user", async ({ page }) => {
    const server = await openBase(page);
    await page.getByRole("button", { name: "View: All" }).click();
    await page.getByRole("menuitem", { name: "Open" }).click();
    await expect(names(page)).toHaveText(["Alpha"]);
    const editor = page.getByRole("textbox", { name: "Text editor", exact: true });
    const openAsText = async () => {
      await page.getByRole("button", { name: "More actions" }).click();
      await page.getByRole("menuitem", { name: "Open as text" }).click();
      await expect(editor).toContainText("views:");
    };
    /** Replaces the complete text in the editor, and returns to the table. */
    const save = async (text: string) => {
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await editor.fill(text);
      await page.keyboard.press("Control+s");
      await expect.poll(() => server.files.get(BASE)).toBe(text);
      await expect(page.getByLabel("Unsaved changes")).toBeHidden();
      await page.keyboard.press("Escape");
      await expect(editor).toBeHidden();
    };

    await openAsText();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("grid")).toBeFocused();
    await expect(page.getByRole("button", { name: "View: Open" })).toBeVisible();
    await expect(names(page)).toHaveText(["Alpha"]);
    await expect(page.getByRole("columnheader")).toHaveCount(2);

    await openAsText();
    const changed = BASE_TEXT.replace("order: [file.name, status]\n", "order: [file.name, status, budget]\n");
    await save(changed);
    await expect(page.getByRole("columnheader")).toHaveCount(3);
    await expect(page.getByRole("button", { name: "View: Open" })).toBeVisible();

    await openAsText();
    await save(`${changed}views:\n`);
    const problem = page.getByRole("alert");
    await expect(problem).toBeVisible();
    // Without a change, the return explains the error again.
    await openAsText();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(problem).toBeVisible();

    await openAsText();
    await save(BASE_TEXT);
    await expect(page.getByRole("columnheader")).toHaveCount(2);
    await expect(problem).toBeHidden();
    await page.getByRole("grid").press("Escape");
    await expect(page.getByRole("grid")).toBeHidden();
    await expect(page).toHaveURL(new RegExp(`${FILE_LIST}$`));
  });

  test("shows the values of the notes as soon as Sambee read them, also if the user already works in the table", async ({ page }) => {
    const server = await startBase(page);
    await page.keyboard.press("ArrowDown");
    await expect(cell(page, "Beta", STATUS)).toBeEmpty();
    server.canRead.resolve();
    await expect(cell(page, "Beta", STATUS)).toHaveText("Done");
    await expect(page.getByText("New results")).toBeHidden();
  });

  test("shows the changes of other programs without an action of the user", async ({ page }) => {
    await page.clock.install();
    const server = await openBase(page);
    const show = page.getByRole("button", { name: "Show" });
    await page.keyboard.press("ArrowDown");
    server.changeFile("Beta.md", BETA.replace("status: Done", "status: Closed"));
    server.changeFile("Aardvark.md", "---\nstatus: New\n---\n");
    await page.clock.fastForward(CHECK_PAUSE_MS);
    await expect(cell(page, "Beta", STATUS)).toHaveText("Closed");
    await expect(names(page)).toHaveText(["Aardvark", "Alpha", "Beta"]);
    await expect(row(page, "Beta")).toHaveClass(/base-row-active/);
    await expect(show).toBeHidden();

    // While the user edits a cell, the rows do not move. The changes appear as soon as the editor closes.
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F2");
    const editor = page.getByLabel("Edit status", { exact: true });
    await expect(editor).toBeVisible();
    server.files.delete("Aardvark.md");
    server.changeFile(BASE, BASE_TEXT.replace("order: [file.name, status, budget, formula.double]", "order: [file.name, status]"));
    const { lists } = server;
    await page.clock.fastForward(CHECK_PAUSE_MS);
    await page.waitForTimeout(NO_REQUEST_MS);
    expect(server.lists).toBe(lists);
    await expect(names(page)).toHaveCount(3);
    await editor.press("Escape");
    await expect(names(page)).toHaveText(["Alpha", "Beta"]);
    await expect(page.getByRole("columnheader")).toHaveCount(2);

    // The edit removes the note from the view, so the user decides when it disappears.
    await page.getByRole("button", { name: "View: All" }).click();
    await page.getByRole("menuitem", { name: "Open" }).click();
    await expect(names(page)).toHaveText(["Alpha"]);
    await expect(page.getByRole("grid")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F2");
    await editor.fill("Closed");
    await page.keyboard.press("Enter");
    await expect(show).toBeVisible();
    await page.clock.fastForward(CHECK_PAUSE_MS);
    await page.waitForTimeout(NO_REQUEST_MS);
    await expect(names(page)).toHaveText(["Alpha"]);
    await show.click();
    await expect(names(page)).toHaveCount(0);
  });

  test("has a button for changes of other programs if the list of files is slow", async ({ page }) => {
    await page.clock.install();
    const refresh = page.getByRole("button", { name: "Refresh", exact: true });
    const server = await openBase(page);
    server.listMs = AUTOMATIC_CHECK.SLOW_LISTING_MS + 100;
    // One slow list can be an accident, so the next one decides.
    for (const lists of [2, 3]) {
      await expect(refresh).toBeHidden();
      const listed = page.waitForResponse(/note-list/);
      await page.clock.fastForward(CHECK_PAUSE_MS);
      await listed;
      expect(server.lists).toBe(lists);
    }
    await expect(refresh).toBeEnabled();

    server.changeFile("Beta.md", BETA.replace("status: Done", "status: Closed"));
    await page.clock.fastForward(CHECK_PAUSE_MS);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await page.keyboard.press("Enter");
    await expect(page.getByRole("grid")).toBeHidden();
    await page.keyboard.press("Escape");
    await expect(refresh).toBeEnabled();
    await page.waitForTimeout(NO_REQUEST_MS);
    expect(server.lists).toBe(3);
    await expect(cell(page, "Beta", STATUS)).toHaveText("Done");

    await refresh.click();
    await expect(refresh).toBeDisabled();
    await expect(cell(page, "Beta", STATUS)).toHaveText("Closed");
    await expect(refresh).toBeEnabled();
    await expect(page.getByRole("grid")).toBeFocused();
  });

  test("saves a cell in the note, and restores the original text", async ({ page }) => {
    const server = await openBase(page);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F2");
    const input = page.getByLabel("Edit budget", { exact: true });
    await input.fill("175");
    await input.press("Enter");
    // The formula uses the new value immediately.
    await expect(cell(page, "Alpha", DOUBLE)).toHaveText("350");
    await expect.poll(() => server.files.get("Alpha.md")).toBe(ALPHA.replace("budget: 100", "budget: 175"));

    await page.keyboard.press("Control+z");
    await expect(cell(page, "Alpha", DOUBLE)).toHaveText("200");
    await expect.poll(() => server.files.get("Alpha.md")).toBe(ALPHA);
    expect(server.uploads).toEqual(["Alpha.md", "Alpha.md"]);
    expect(server.files.get("Beta.md")).toBe(BETA);
  });

  test("asks before undo replaces the value of another program", async ({ page }) => {
    const server = await openBase(page);
    const withStatus = (status: string) => ALPHA.replace("status: Open", `status: ${status}`);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F2");
    await page.getByLabel("Edit status", { exact: true }).fill("Waiting");
    await page.keyboard.press("Enter");
    await expect.poll(() => server.files.get("Alpha.md")).toBe(withStatus("Waiting"));

    server.changeFile("Alpha.md", withStatus("Closed"));
    await page.keyboard.press("Control+r");
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Closed");
    await page.keyboard.press("Control+z");
    await expect(page.getByRole("alert")).toContainText("In Alpha, status is now Closed.");
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Open");
    await page.getByRole("button", { name: "Use saved value" }).click();
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Closed");
    await page.keyboard.press("Control+z");
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Closed");
    expect(server.files.get("Alpha.md")).toBe(withStatus("Closed"));
    expect(server.uploads).toEqual(["Alpha.md"]);
  });

  test("keeps a value that it cannot save, and asks before the table closes", async ({ page }) => {
    const server = await openBase(page);
    server.locked.add("Alpha.md");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("F2");
    await page.getByLabel("Edit status", { exact: true }).fill("Waiting");
    await page.keyboard.press("Enter");
    await expect(page.getByText("Alpha is open for editing in another place.")).toBeVisible();
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Waiting");

    const question = page.getByRole("dialog", { name: "Discard changes?" });
    await page.keyboard.press("Escape");
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(question).toBeHidden();
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Waiting");

    // The other person closes the note.
    server.locked.clear();
    await page.getByRole("button", { name: "Retry" }).click();
    await expect.poll(() => server.files.get("Alpha.md")).toBe(ALPHA.replace("status: Open", "status: Waiting"));
    await expect(page.getByText("Alpha is open for editing in another place.")).toBeHidden();
    await page.getByRole("grid").press("Escape");
    await expect(page.getByRole("grid")).toBeHidden();
    await expect(question).toBeHidden();
  });

  test("shows the new value of a note that the user saved in the editor", async ({ page }) => {
    const server = await openBase(page);
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Markdown editor", exact: true });
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await editor.getByText("budget: 100").dblclick();
    await page.keyboard.press("End");
    await page.keyboard.type("0");
    await page.keyboard.press("Control+s");
    await expect.poll(() => server.files.get("Alpha.md")).toBe(ALPHA.replace("budget: 100", "budget: 1000"));
    // The first Back leaves the edit mode.
    await page.goBack();
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("grid")).toBeFocused();
    await expect(cell(page, "Alpha", DOUBLE)).toHaveText(/^2.?000$/);
  });
});

test.describe("Base viewer on a phone", () => {
  test.use({ viewport: PHONE, hasTouch: true });

  test("edits a property in the row sheet and opens the note", async ({ page }) => {
    const server = await openBase(page);
    await page.getByRole("rowheader", { name: "Beta" }).tap();
    await page.getByRole("button", { name: /^Edit status:/ }).tap();
    const input = page.getByLabel("Edit status", { exact: true });
    await input.fill("Op");
    // The suggestions must be above the sheet.
    await page.getByRole("option", { name: "Open", exact: true }).tap();
    await expect.poll(() => server.files.get("Beta.md")).toBe(BETA.replace("status: Done", "status: Open"));

    await page.getByRole("button", { name: "Open note" }).tap();
    await expect(page.getByRole("heading", { name: "Beta", exact: true })).toBeVisible();
    await page.goBack();
    await expect(cell(page, "Beta", STATUS)).toHaveText("Open");
  });
});

/** It is visible only while there are unsaved changes. */
const saveButton = (page: Page) => page.getByRole("button", { name: "Save view", exact: true });
const header = (page: Page, name: string) => page.getByRole("columnheader", { name });
const headers = (page: Page) => page.getByRole("columnheader");

/** Hides the column through its menu. Sambee does not ask before it loses this change. */
async function hideBudget(page: Page): Promise<void> {
  await header(page, "budget").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Hide column" }).click();
  await expect(header(page, "budget")).toBeHidden();
}

/** Adds a sum below the column. Sambee asks before it loses this change. */
async function sumBudget(page: Page): Promise<void> {
  await header(page, "budget").click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Summary/ }).click();
  await page.getByRole("menuitemradio", { name: "Sum", exact: true }).click();
  await expect(sumOfBudget(page)).toBeVisible();
}
const sumOfBudget = (page: Page) => page.getByRole("gridcell", { name: "Sum 350" });
const withSum = (text: string) => text.replace("    rowColor", "    summaries:\n      budget: Sum\n    rowColor");

/** Selects an option of a field in a panel or sheet. */
async function choose(page: Page, field: string, option: string): Promise<void> {
  await page.getByRole("combobox", { name: field }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

/** Moves the mouse in several steps, as a user does. */
async function drag(page: Page, from: { x: number; y: number }, x: number): Promise<void> {
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(x, from.y, { steps: 5 });
}

async function boxOf(page: Page, name: string) {
  const box = await header(page, name).boundingBox();
  if (!box) throw new Error(`Expected the header ${name}`);
  return { ...box, right: box.x + box.width, middle: { x: box.x + box.width / 2, y: box.y + box.height / 2 } };
}

/** Writes another value into the cell Status of the note Alpha. */
async function payAlpha(page: Page): Promise<void> {
  await cell(page, "Alpha", STATUS).click();
  await page.keyboard.press("F2");
  await page.getByLabel("Edit status", { exact: true }).fill("Paid");
  await page.keyboard.press("Enter");
}

// Browsers remove the byte order mark from a text response, and replace each byte that is not UTF-8.
test.describe("The bytes of a file", () => {
  test.use({ viewport: DESKTOP });

  test("keep their byte order mark after a change", async ({ page }) => {
    const mark = "\uFEFF";
    const server = new FakeServer();
    server.files.set("Alpha.md", mark + ALPHA);
    await openBase(page, mark + TEAM_TEXT, server);
    await sumBudget(page);
    await page.keyboard.press("Control+s");
    await expect.poll(() => server.files.get(BASE)).toBe(mark + withSum(TEAM_TEXT));
    await payAlpha(page);
    await expect.poll(() => server.files.get("Alpha.md")).toBe(mark + ALPHA.replace("status: Open", "status: Paid"));
    expect(server.uploads).toEqual([BASE, "Alpha.md"]);
  });

  test("stay the same if they are not UTF-8", async ({ page }) => {
    const text = `# Für alle\n${TEAM_TEXT}`;
    const server = new FakeServer();
    server.bytes.set(BASE, Buffer.from(text, "latin1"));
    server.bytes.set("Alpha.md", Buffer.from(`${ALPHA}Grüße\n`, "latin1"));
    await openBase(page, text, server);
    await hideBudget(page);
    await page.keyboard.press("Control+s");
    await expect(page.getByText("because this base does not use the encoding UTF-8")).toBeVisible();
    await payAlpha(page);
    await expect(page.getByText("Sambee cannot change the properties of Alpha safely.")).toBeVisible();
    expect(server.uploads).toEqual([]);
  });
});

test.describe("Changes of a view", () => {
  test.use({ viewport: DESKTOP });

  test("go into the file only after Save view, and keep all its other parts", async ({ page }) => {
    const server = await openBase(page, TEAM_TEXT);
    await expect(saveButton(page)).toBeHidden();
    await page.getByRole("button", { name: "Sort", exact: true }).click();
    await choose(page, "Direction of Name", "Descending");
    await page.keyboard.press("Escape");
    await expect(names(page)).toHaveText(["Beta", "Alpha"]);
    await page.getByRole("button", { name: "Group", exact: true }).click();
    await choose(page, "Group by", "status");
    await page.keyboard.press("Escape");
    await expect(page.getByRole("treegrid")).toBeFocused();
    await expect(names(page)).toHaveText([/^Done/, "Beta", /^Open/, "Alpha"]);
    await header(page, "budget").click({ button: "right" });
    await page.getByRole("menuitem", { name: /^Summary/ }).click();
    await page.getByRole("menuitemradio", { name: "Sum", exact: true }).click();

    // Budget goes before Status.
    const budget = await boxOf(page, "budget");
    const status = await boxOf(page, "status");
    await drag(page, budget.middle, status.x + 4);
    await expect(page.locator(".base-move-target")).toBeVisible();
    await page.mouse.up();
    await expect(headers(page)).toHaveText([/Name/, /budget/, /status/, /double/]);
    const moved = await boxOf(page, "status");
    await drag(page, { x: moved.right - 2, y: moved.middle.y }, moved.right + 48);
    await page.mouse.up();
    const { width } = await boxOf(page, "status");
    expect(width - moved.width).toBe(50);
    expect(server.files.get(BASE)).toBe(TEAM_TEXT);

    await page.keyboard.press("Control+s");
    await expect(saveButton(page)).toBeHidden();
    const changed = TEAM_TEXT.replace("    order:\n", "    groupBy:\n      property: status\n      direction: ASC\n    order:\n")
      .replace("      - status\n      - budget\n", "      - budget\n      - status\n")
      .replace(
        "direction: ASC\n    rowColor",
        `direction: DESC\n    summaries:\n      budget: Sum\n    columnSize:\n      note.status: ${width}\n    rowColor`
      );
    expect(server.files.get(BASE)).toBe(changed);

    // Without unsaved changes, the base closes without a question.
    await page.keyboard.press("Escape");
    await expect(page.getByRole("treegrid")).toBeHidden();
    await expect(page.getByRole("button", { name: `File: ${BASE}`, exact: true })).toBeVisible();
    expect(server.uploads).toEqual([BASE]);
  });

  test("stay while the user reads a note, and Sambee asks before it loses them", async ({ page }) => {
    const server = await openBase(page, TEAM_TEXT);
    const question = page.getByRole("dialog", { name: "Unsaved changes" });
    const file = page.getByRole("button", { name: `File: ${BASE}`, exact: true });
    await sumBudget(page);
    await payAlpha(page);
    await expect.poll(() => server.uploads).toEqual(["Alpha.md"]);

    await row(page, "Alpha").getByText("Alpha", { exact: true }).click();
    await expect(page.getByRole("heading", { name: "Alpha", exact: true })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("grid")).toBeFocused();
    await expect(sumOfBudget(page)).toBeVisible();
    await expect(cell(page, "Alpha", STATUS)).toHaveText("Paid");

    await page.keyboard.press("Escape");
    await question.getByRole("button", { name: "Cancel" }).click();
    await expect(question).toBeHidden();
    await expect(sumOfBudget(page)).toBeVisible();
    await page.goBack();
    await question.getByRole("button", { name: "Discard" }).click();
    await expect(file).toBeVisible();
    expect(server.uploads).toEqual(["Alpha.md"]);

    await file.click();
    await expect(names(page)).toHaveText(["Alpha", "Beta"]);
    await expect(sumOfBudget(page)).toBeHidden();
    await sumBudget(page);
    await page.keyboard.press("Escape");
    await question.getByRole("button", { name: "Save" }).click();
    await expect(file).toBeVisible();
    expect(server.files.get(BASE)).toBe(withSum(TEAM_TEXT));
  });

  test("do not replace the changes of another program without a question", async ({ page }) => {
    const server = await openBase(page, TEAM_TEXT);
    server.locked.add(BASE);
    await hideBudget(page);
    await saveButton(page).click();
    await expect(page.getByRole("alert")).toContainText("It is open for editing in another place.");
    await expect(headers(page)).toHaveCount(3);
    server.locked.clear();

    const theirs = TEAM_TEXT.replace("name: Board", "name: Cards");
    const conflict = page.getByRole("dialog", { name: "File changed" });
    server.changeFile(BASE, theirs);
    await page.keyboard.press("Control+s");
    await conflict.getByRole("button", { name: "Use saved file" }).click();
    await expect(headers(page)).toHaveCount(4);
    await expect(saveButton(page)).toBeHidden();

    await hideBudget(page);
    server.changeFile(BASE, TEAM_TEXT);
    await page.keyboard.press("Control+s");
    await conflict.getByRole("button", { name: "Keep my draft" }).click();
    await expect(headers(page)).toHaveCount(3);
    expect(server.files.get(BASE)).toBe(TEAM_TEXT);
    await page.keyboard.press("Control+s");
    await expect.poll(() => server.files.get(BASE)).toBe(theirs.replace("      - budget\n", ""));
    await expect(saveButton(page)).toBeHidden();
  });

  test("stay also if another program changes the base, until the user resets the view", async ({ page }) => {
    const server = await openBase(page, TEAM_TEXT);
    await hideBudget(page);
    server.changeFile(BASE, TEAM_TEXT.replace("      - formula.double\n", ""));
    await expect(page.getByRole("button", { name: "Show details: New version of this base" })).toBeVisible({
      timeout: CHECK_PAUSE_MS + 5_000,
    });
    await expect(headers(page)).toHaveText([/Name/, /status/, /double/]);
    await page.getByRole("button", { name: "Reset view", exact: true }).click();
    await expect(headers(page)).toHaveText([/Name/, /status/, /budget/]);
    expect(server.uploads).toEqual([]);
  });
});

test.describe("Changes of a view on a phone", () => {
  test.use({ viewport: PHONE, hasTouch: true });

  test("changes the sort order, the group, and the columns in one sheet", async ({ page }) => {
    const server = await openBase(page, TEAM_TEXT);
    await page.getByRole("button", { name: "Sort, group, and columns" }).tap();
    const sheet = page.getByRole("dialog", { name: "Sort, group, and columns" });
    await choose(page, "Direction of Name", "Descending");
    await choose(page, "Group by", "status");
    await sheet.getByRole("menuitemcheckbox", { name: "budget" }).tap();
    for (const control of await sheet.getByRole("button").all()) {
      const box = await control.boundingBox();
      expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(TOUCH_TARGET_MIN_SIZE_PX);
    }
    await sheet.getByRole("button", { name: "Close" }).tap();
    await expect(names(page)).toHaveText([/^Done/, "Beta", /^Open/, "Alpha"]);
    await saveButton(page).tap();
    await expect(saveButton(page)).toBeHidden();
    expect(server.files.get(BASE)).toBe(
      TEAM_TEXT.replace("    order:\n", "    groupBy:\n      property: status\n      direction: ASC\n    order:\n")
        .replace("      - budget\n", "")
        .replace("direction: ASC\n    rowColor", "direction: DESC\n    rowColor")
    );
  });
});
