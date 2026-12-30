import { expect, test, type BrowserContext, type Locator, type Page, type Route, type TestInfo } from "@playwright/test";
import { replaceAll as nativeReplaceAll, SearchQuery, search, setSearchQuery } from "@codemirror/search";
import { EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import filesystemSearchContract from "../../shared/filesystem-search/contract.json" with { type: "json" };
import { CI_BROWSER_WIDTHS, CI_MARKDOWN_PRINT_MODES, CI_SOURCE_EDITORS, CI_WORKSPACE_COPY_CASE, markdownPrintCaseTitle, PERFORMANCE_TAG, sourceEditorScrollCaseTitle } from "../scripts/ci-test-policy.mjs";
import type { StoredTheme } from "../src/services/api";
import type { CompanionDownloadMetadata } from "../src/types";
import type { HealthMonitoringClientPolicy } from "../src/types/healthMonitoring";
import { FILE_REVISION_HEADER } from "../src/services/fileRevision";
import { editableDefinition } from "../src/theme/themeDefinition";
import { builtInThemes } from "../src/theme/themes";
import { MARKDOWN_HEADING_ID_PREFIX } from "../src/utils/markdownHeadingLinks";
import { SOURCE_SEARCH_CHUNK_UNITS } from "../src/components/Editor/sourceRegexSearchProtocol";
import { INLINE_MARKDOWN_NORMALIZATION_MAX_UNITS } from "../src/utils/markdownCodePreparationProtocol";
import { evaluateSourceResponsivenessBudgets, evaluateSourceTypingBudgets, evaluateViewerReadinessBudgets, evaluateViewerTimingBudgets, VIEWER_TIMING_TARGETS_MS, type ViewerTimingSamples } from "./viewer-performance-budgets";

const DEMO_CONNECTION_ID = "85610f49-ab40-4d96-8750-ddab3e8e8764";
const DEMO_PATH = "note.md";
const DEMO_DIRECTORY = "Reports";
const DEMO_ARCHIVE = "sample.zip";
const DENSE_SYNTAX_LINE_COUNT = 6_000;
const DENSE_EXPANSION_REPLACEMENT_UNITS = 128;
const DENSE_EXPANSION_OUTPUT_UNITS = 780_000;
const SOURCE_TYPING_PAYLOAD = "abcdefghijklmnopqrst0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrst012345";
const SOURCE_TYPING_KEY_DELAY_MS = 10;
const PROSE_ENVELOPE_PARAGRAPHS = 4_000;
const TABLE_ENVELOPE_ROWS = 2_400;
const TABLE_EDIT_PAYLOAD = "table edit";
const TABLE_EDIT_CASES = [
  { name: "first", row: 1, action: "type" },
  { name: "middle", row: TABLE_ENVELOPE_ROWS / 2, action: "type" },
  { name: "last", row: TABLE_ENVELOPE_ROWS, action: "type" },
  { name: "line-break", row: TABLE_ENVELOPE_ROWS / 2, action: "line-break" },
  { name: "composition", row: TABLE_ENVELOPE_ROWS / 2, action: "composition" },
  { name: "close-flush", row: TABLE_ENVELOPE_ROWS / 2, action: "close" },
  { name: "composition-close", row: TABLE_ENVELOPE_ROWS / 2, action: "composition-close" },
] as const;
const SCROLL_PROBE_STEPS = 60;
const NOMINAL_60HZ_SCROLL_TARGETS_MS = { p95: 16.7, maximum: 33.3 } as const;
const THEME_STATE_LINE_COUNT = 60;
const THEME_STATE_SCROLL = { top: 180, left: 36 };
const MIN_TEXT_CONTRAST_RATIO = 4.5;
const CACHE_PROOF_ORIGIN = "http://localhost:3000";
const CACHE_PROOF_ASSET_MAX_AGE_SECONDS = 31_536_000;
const PRODUCTION_ASSET_CONTENT_TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json", ".woff2": "font/woff2" };
const COMPANION_DOWNLOADS: CompanionDownloadMetadata = {
  source: "feed",
  version: "1.0.0",
  notes: "",
  assets: { "windows-x64": "https://downloads.example.test/Sambee-Companion.exe" },
};
const DISABLED_HEALTH_MONITORING_POLICY: HealthMonitoringClientPolicy = {
  enabled: false,
  permitted: false,
  thresholds: null,
  summary_poll_seconds: 15,
  dialog_poll_seconds: 5,
  host_stale_seconds: 15,
  storage_stale_seconds: 180,
};
const SYNTAX_PUBLICATION_FIXTURES = [
  { name: "dense", blocks: 1, lines: DENSE_SYNTAX_LINE_COUNT },
  { name: "near-safeguard", blocks: 1, lines: 11_111 },
  { name: "host-envelope", blocks: 4, lines: DENSE_SYNTAX_LINE_COUNT },
  { name: "many-blocks", blocks: 600, lines: 101 },
  { name: "long-line", blocks: 1, lines: 6_000 },
] as const;

const LINE_BREAK_MARKDOWN = "alpha\n\n| Col 1 | Col 2 |\n| --- | --- |\n| A1 | B1 |\n| A2 | B2 |\n\nomega\n";
const SEARCH_MARKDOWN = "alpha\n\n| Col 1 | Col 2 |\n| --- | --- |\n| alpha | B1 |\n| A2 | alpha |\n\nomega alpha\n";
const WRAPPED_SELECTION_MARKDOWN = [
  "- **TestOps:** Ongoing improvement of the TestOps integration testing framework, initially to be used with uberAgent, ",
  "but potentially valuable to other teams as well.",
].join("");
const LONG_UNWRAPPED_LINE = "long unwrapped editor content ".repeat(200);
const CURSOR_EDGE_TOLERANCE_PX = 2;
/** Pixels next to the edge of a selection that can have a mixed color, and the distance up to which the area around it is checked. */
const SELECTION_EDGE_PX = 1;
const SELECTION_MARGIN_PX = 5;
/** The sample text needs more than one line at this width, with every font. */
const WRAPPED_SELECTION_VIEWPORT = { width: 800, height: 720 };
const SCROLLED_SELECTION_MARKDOWN = [
  ...Array.from({ length: 120 }, (_, index) => `Filler line ${index + 1}`),
  WRAPPED_SELECTION_MARKDOWN,
].join("\n");

interface MockMarkdownViewerApiOptions {
  initialMarkdown: string;
  filePath?: string;
  additionalFilePaths?: readonly string[];
  mimeType?: (path: string) => string;
  themeId?: () => string;
  wordWrapEnabled?: boolean;
  userRole?: "user" | "admin";
  accessMode?: "read_write" | "read_only";
  includeDirectory?: boolean;
  includeZip?: boolean;
  existingFilePaths?: readonly string[];
  onTransferStream?: (route: Route) => Promise<void>;
  onUploadBody?: (body: string, setCurrentMarkdown: (markdown: string) => void) => void;
}

type ViewerApiRoute = Pick<Route, "fulfill"> & {
  request(): Pick<ReturnType<Route["request"]>, "url" | "method" | "postDataBuffer">;
};

async function fulfillJson(route: ViewerApiRoute, json: unknown, status = 200): Promise<void> {
  await route.fulfill({
    status,
    contentType: "application/json",
    body: JSON.stringify(json),
  });
}

function onlyEntry<T>(entries: readonly T[], label: string): T {
  const [entry] = entries;
  if (entries.length !== 1 || entry === undefined) throw new Error(`Expected one ${label}; found ${entries.length}`);
  return entry;
}

async function readUploadedFile(uploads: readonly { body: Buffer<ArrayBuffer>; contentType: string }[]): Promise<string> {
  const upload = onlyEntry(uploads, "upload");
  const form = await new Response(upload.body, { headers: { "Content-Type": upload.contentType } }).formData();
  return onlyEntry([...form.values()].filter((value): value is File => typeof value !== "string"), "uploaded file").text();
}

/** Without an expiry time, the app never accepts the token and requests a new one again and again. */
const MOCK_TOKEN_EXPIRY = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();

async function mockMarkdownViewerApi(page: Page, options: MockMarkdownViewerApiOptions): Promise<void> {
  // The mock token is not valid on the real server.
  await page.routeWebSocket(/\/api\/ws/, () => {});
  const handler = createMarkdownViewerApiHandler(options);
  await page.route("**/api/**", async route => {
    const request = route.request();
    if (options.onTransferStream && new URL(request.url()).pathname === `/api/browse/${DEMO_CONNECTION_ID}/transfer-stream` && request.method() === "POST") return options.onTransferStream(route);
    await handler(route);
  });
}

/** Reports the version of this build, so that the app does not offer an update. The app does not compare an unknown commit. */
async function mockUnchangedBuild(page: Page): Promise<void> {
  const version = (await readFile(new URL("../../VERSION", import.meta.url), "utf8")).trim();
  await page.route("**/api/version", route => fulfillJson(route, { version, git_commit: "unknown", build_time: "2026-10-22T00:00:00Z" }));
}

test("keeps stacked search rows and keyboard focus aligned when a desktop pane resizes", async ({ page }) => {
  const wideViewport = { width: 1500, height: 800 };
  const narrowViewport = { width: 1240, height: 800 };
  const resultCount = 100;
  const batchSize = filesystemSearchContract.limits.result_batch_items;
  const results = Array.from({ length: resultCount }, (_, index) => {
    const name = `report-${String(index).padStart(3, "0")}.txt`;
    const path = index % 2 === 0 ? `Reports/${name}` : name;
    return { entry: { name, path, type: "file", is_readable: true, is_hidden: false }, target: { kind: "physical", path } };
  });
  await page.setViewportSize(wideViewport);
  await mockMarkdownViewerApi(page, { initialMarkdown: "# Preview\n" });
  await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/filesystem-search`, (route) =>
    route.fulfill({
      contentType: "application/x-ndjson",
      body: [
        { type: "start", version: 1, request_id: "f1b3d56d-6d3e-454d-9456-8c2683e51b69", limits: { max_seconds: 30, max_results: 500 } },
        ...Array.from({ length: Math.ceil(resultCount / batchSize) }, (_, index) => ({
          type: "batch",
          results: results.slice(index * batchSize, (index + 1) * batchSize),
        })),
        { type: "terminal", reason: "complete", counts: { matches: resultCount, scanned_directories: 2, skipped: 0 }, skips: [] },
      ].map((record) => `${JSON.stringify(record)}\n`).join(""),
    })
  );
  await page.goto("/browse/smb/demo");
  await page.getByRole("button", { name: "Toggle dual-pane view" }).click();
  await page.getByRole("button", { name: "Switch quick bar mode" }).click();
  await page.getByRole("menuitem", { name: "Live search" }).click();
  const search = page.getByRole("textbox", { name: "Search files and folders" });
  await search.fill("report");
  await search.press("Enter");

  const searchTab = page.getByRole("button", { name: /^Search results \d+$/, pressed: true });
  const searchPane = page.locator("[data-pane-id]").filter({ has: searchTab });
  const list = searchPane.getByTestId("file-list-container");
  const scroller = list.getByTestId("virtual-list");
  const rows = list.locator("[data-file-row]");
  const focusedResult = list.locator('[data-file-row] [data-selected="true"]');
  const folderRow = page.locator("[data-file-row]").filter({ has: page.getByRole("button", { name: "File: note.md", exact: true }) });
  await expect(rows.first()).toHaveCSS("height", "32px");
  await list.focus();
  await list.press("PageDown");
  await list.press("PageDown");
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await expect(focusedResult).toBeInViewport({ ratio: 0.99 });
  const focusedName = (await focusedResult.getAttribute("aria-label")) ?? "";

  await page.setViewportSize(narrowViewport);
  await expect(rows.first()).toHaveCSS("height", "44px");
  await expect(folderRow).toHaveCSS("height", "32px");
  await expect(list).toBeFocused();
  await expect(focusedResult).toHaveAttribute("aria-label", focusedName);
  await expect(focusedResult).toBeInViewport({ ratio: 0.99 });

  const geometry = await rows.evaluateAll((rows) => {
    const first = rows[0]?.getBoundingClientRect();
    const second = rows[1]?.getBoundingClientRect();
    const row = rows.find((element) => element.querySelector("[data-search-location]"));
    const bounds = row?.getBoundingClientRect();
    const name = row?.querySelector("[data-search-name]")?.getBoundingClientRect();
    const path = row?.querySelector("[data-search-location]")?.getBoundingClientRect();
    if (!first || !second || !bounds || !name || !path) throw new Error("Expected adjacent rows and a result with a path");
    return {
      adjacent: first.bottom === second.top,
      stacked: path.top >= name.bottom,
      top: name.top - bounds.top,
      bottom: bounds.bottom - path.bottom,
    };
  });
  expect(geometry).toMatchObject({ adjacent: true, stacked: true });
  expect(geometry.top).toBeGreaterThanOrEqual(4);
  expect(geometry.bottom).toBeGreaterThanOrEqual(4);

  const focusedRow = rows.filter({ has: page.locator('[data-selected="true"]') });
  const focusedIndex = Number(await focusedRow.getAttribute("data-index"));
  const pageSize = await list.evaluate((element) => Math.floor(element.clientHeight / 44));
  await list.press("PageDown");
  await expect(focusedRow).toHaveAttribute("data-index", String(focusedIndex + pageSize));
  await list.press("PageUp");
  await expect(focusedRow).toHaveAttribute("data-index", String(focusedIndex));

  const topResult = await scroller.evaluate((element) => element.scrollTop / 44);
  await page.setViewportSize(wideViewport);
  await expect(rows.first()).toHaveCSS("height", "32px");
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop / 32)).toBeCloseTo(topResult, 1);
  await expect(focusedResult).toHaveAttribute("aria-label", focusedName);
  await expect(list).toBeFocused();
});

function createMarkdownViewerApiHandler({ initialMarkdown, filePath = DEMO_PATH, additionalFilePaths = [], mimeType = (path) => path.endsWith(".md") ? "text/markdown" : "text/plain", themeId = () => "sambee-light", wordWrapEnabled, userRole = "admin", accessMode = "read_write", includeDirectory, includeZip, existingFilePaths, onUploadBody }: MockMarkdownViewerApiOptions): (route: ViewerApiRoute) => Promise<void> {
  let currentMarkdown = initialMarkdown;
  // Without a revision, the viewer reads the full file again each time the window gets the focus.
  let revision = 1;
  let currentWordWrap = wordWrapEnabled ?? null;

  return async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const pathname = url.pathname;

    if (pathname.endsWith("/auth/config")) {
      await fulfillJson(route, { sign_in_mode: "none", oidc: null });
      return;
    }

    if (pathname.endsWith("/logs/config")) {
      await fulfillJson(route, {
        logging_enabled: false,
        logging_level: "WARNING",
        tracing_enabled: false,
        tracing_level: "ERROR",
        tracing_components: [],
      });
      return;
    }

    if (pathname.endsWith("/auth/me")) {
      await fulfillJson(route, {
        id: "user-1",
        username: "demo-admin",
        role: userRole,
        is_active: true,
      });
      return;
    }

    if (pathname === "/api/health-monitoring/policy" && request.method() === "GET") {
      await fulfillJson(route, DISABLED_HEALTH_MONITORING_POLICY);
      return;
    }

    if (pathname === "/api/companion/downloads" && request.method() === "GET") {
      await fulfillJson(route, COMPANION_DOWNLOADS);
      return;
    }

    if (pathname === "/api/auth/oidc/refresh" && request.method() === "POST") {
      await fulfillJson(route, {
        access_token: "ci-browser-token", access_token_expires_at: MOCK_TOKEN_EXPIRY, token_type: "bearer", username: "demo-admin", user_id: "user-1", role: "admin",
      });
      return;
    }

    if (pathname === "/api/auth/account" && request.method() === "GET") {
      await fulfillJson(route, {
        id: "user-1", username: "demo-admin", role: userRole, is_active: true,
        must_change_password: false, expires_at: null, created_at: "2026-04-12T12:00:00Z",
        has_local_password: true, identity_source: "local", password_change_available: true,
        password_change_required: false, browser_session_management_available: false,
        oidc_provider_name: null, current_session: null,
      });
      return;
    }

    if (pathname === "/api/themes" && request.method() === "GET") {
      await fulfillJson(route, { themes: [], site_default_id: "sambee-light" });
      return;
    }

    if (pathname === "/api/browse/recent-files" && request.method() === "POST") {
      await fulfillJson(route, null);
      return;
    }

    if (pathname.endsWith("/auth/me/settings") && request.method() === "GET") {
      await fulfillJson(route, {
        appearance: { theme_id: themeId(), custom_themes: [] },
        localization: { language: "browser", regional_locale: "browser" },
        browser: {
          quick_nav_include_dot_directories: false,
          quick_bar_shortcut_hint_visibility: "auto",
          file_browser_view_mode: "list",
          pane_mode: "single",
          selected_connection_id: null,
          viewer_associations: {},
        },
        text_editor: { max_file_size_bytes: 52428800, word_wrap_enabled: currentWordWrap },
      });
      return;
    }

    if (pathname.endsWith("/auth/me/settings") && request.method() === "PUT") {
      let update: unknown;
      try {
        update = JSON.parse(request.postDataBuffer()?.toString("utf8") ?? "");
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        await fulfillJson(route, { detail: "Send a valid JSON settings update." }, 400);
        return;
      }
      if (!update || typeof update !== "object" || !("field" in update) || typeof update.field !== "string" || !("value" in update)) {
        await fulfillJson(route, { detail: "A settings update requires a field name and a value." }, 400);
        return;
      }
      if (update.field === "text_editor.word_wrap_enabled") {
        if (typeof update.value !== "boolean" && update.value !== null) {
          await fulfillJson(route, { detail: "Set word wrap to true, false, or null." }, 400);
          return;
        }
        currentWordWrap = update.value;
        await fulfillJson(route, { field: update.field, value: currentWordWrap });
        return;
      }
      await fulfillJson(route, {
        appearance: { theme_id: themeId(), custom_themes: [] },
        localization: { language: "browser", regional_locale: "browser" },
        browser: {
          quick_nav_include_dot_directories: false,
          quick_bar_shortcut_hint_visibility: "auto",
          file_browser_view_mode: "list",
          pane_mode: "single",
          selected_connection_id: null,
          viewer_associations: {},
        },
        text_editor: { max_file_size_bytes: 52428800, word_wrap_enabled: currentWordWrap },
      });
      return;
    }

    if (pathname.endsWith("/version")) {
      await fulfillJson(route, {
        version: "0.8.0-test",
        build_time: "2026-04-12T12:00:00Z",
        git_commit: "deadbeef",
      });
      return;
    }

    if (pathname.endsWith("/connections")) {
      await fulfillJson(route, [
        {
          id: DEMO_CONNECTION_ID,
          name: "Demo",
          slug: "demo",
          type: "smb",
          host: "demo.local",
          port: 445,
          share_name: "data",
          username: "demo\\tester",
          path_prefix: "\\Demo",
          scope: "private",
          access_mode: accessMode,
          can_manage: true,
          created_at: "2026-02-13T20:22:41.779354",
          updated_at: "2026-04-12T10:15:47.930127",
        },
      ]);
      return;
    }

    if (pathname === `/api/browse/${DEMO_CONNECTION_ID}/list`) {
      await fulfillJson(route, {
        path: "/",
        items: [
          ...[filePath, ...additionalFilePaths].map((entryPath) => ({
            name: entryPath,
            path: entryPath,
            type: "file",
            is_readable: true,
            size: currentMarkdown.length,
            mime_type: mimeType(entryPath),
            modified_at: "2026-04-12T12:00:00Z",
          })),
          ...(includeDirectory
            ? [{ name: DEMO_DIRECTORY, path: DEMO_DIRECTORY, type: "directory", is_readable: true, modified_at: "2026-04-12T12:00:00Z" }]
            : []),
          ...(includeZip
            ? [{ name: DEMO_ARCHIVE, path: DEMO_ARCHIVE, type: "file", size: 512, is_readable: true, modified_at: "2026-04-12T12:00:00Z" }]
            : []),
        ],
      });
      return;
    }

    if (pathname === "/api/archive/v2/inspection/directory" && includeZip) {
      await fulfillJson(route, {
        archive: { path: DEMO_ARCHIVE, size: 512 },
        path: "",
        items: [
          { name: "member.txt", path: "member.txt", type: "file", size: 6, state: "readable", is_hidden: false },
          { name: DEMO_DIRECTORY, path: DEMO_DIRECTORY, type: "directory", state: "readable", is_hidden: false },
        ],
        next_cursor: null,
        page_size: 100,
      });
      return;
    }

    if (
      pathname === `/api/browse/${DEMO_CONNECTION_ID}/info` &&
      (existingFilePaths?.includes(url.searchParams.get("path") ?? "") || (includeZip && url.searchParams.get("path") === DEMO_ARCHIVE))
    ) {
      const path = url.searchParams.get("path")!;
      await fulfillJson(route, { name: path, path, type: "file", size: path === DEMO_ARCHIVE ? 512 : 5, is_readable: true, modified_at: "2026-04-12T12:00:00Z", revision: String(revision) });
      return;
    }

    if (pathname === `/api/browse/${DEMO_CONNECTION_ID}/note-list/v1`) {
      await route.fulfill({ status: 200, contentType: "application/x-ndjson", body: `${JSON.stringify({ type: "end", reason: "no_vault" })}\n` });
      return;
    }

    if (pathname === `/api/viewer/${DEMO_CONNECTION_ID}/file`) {
      await route.fulfill({
        status: 200,
        contentType: "text/markdown; charset=utf-8",
        headers: { [FILE_REVISION_HEADER]: String(revision) },
        body: currentMarkdown,
      });
      return;
    }

    if (pathname === "/api/viewer/download-intents" && request.method() === "POST") {
      await fulfillJson(route, { url: "/api/viewer/download-intents/test-ticket" });
      return;
    }

    if (pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock` && request.method() === "POST") {
      await fulfillJson(route, {
        lock_id: "lock-1",
        file_path: filePath,
        locked_by: "demo-admin",
        locked_at: "2026-04-12T12:00:00Z",
         lock_capability: "test-lock-capability",
         operation_id: "test-operation-1",
        revision: String(revision),
      });
      return;
    }

    if (pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock/heartbeat` && request.method() === "POST") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }

    if (pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock` && request.method() === "DELETE") {
      await route.fulfill({ status: 204, body: "" });
      return;
    }

    if (pathname === `/api/browse/${DEMO_CONNECTION_ID}/upload` && request.method() === "POST") {
      const uploadBody = request.postDataBuffer()?.toString("utf8") ?? "";
      onUploadBody?.(uploadBody, (markdown) => {
        currentMarkdown = markdown;
        revision += 1;
      });

      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ path: filePath, revision: String(revision) }),
      });
      return;
    }

    await fulfillJson(route, { detail: `Unhandled mocked route: ${request.method()} ${pathname}` }, 404);
  };
}

async function createCacheableViewerProxy(options: MockMarkdownViewerApiOptions) {
  const handler = createMarkdownViewerApiHandler(options);
  const dist = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
  const requests: string[] = [];
  const errors: string[] = [];
  const uploads: { body: Buffer<ArrayBuffer>; contentType: string }[] = [];
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", CACHE_PROOF_ORIGIN);
      if (url.origin !== CACHE_PROOF_ORIGIN) {
        response.writeHead(403).end("Only the approved demo origin is supported");
        return;
      }
      requests.push(url.pathname);
      if (url.pathname.startsWith("/api/")) {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        if (url.pathname.endsWith("/upload") && request.method === "POST") {
          uploads.push({ body, contentType: request.headers["content-type"] ?? "" });
        }
        await handler({
          request: () => ({ url: () => url.href, method: () => request.method ?? "GET", postDataBuffer: () => body }),
          fulfill: async (result = {}) => {
            if (result.path || result.response) throw new Error("Cache proxy fixtures require an explicit body");
            const headers = { ...result.headers, "Cache-Control": "no-store", ...(result.contentType ? { "Content-Type": result.contentType } : {}) };
            response.writeHead(result.status ?? 200, headers);
            response.end(result.json === undefined ? result.body : JSON.stringify(result.json));
          },
        });
        return;
      }
      const path = url.pathname === "/browse/smb/demo" ? resolve(dist, "index.html") : resolve(dist, `.${url.pathname}`);
      if (!path.startsWith(`${dist}${sep}`)) {
        response.writeHead(403).end("Asset path is outside the production build");
        return;
      }
      try {
        const body = await readFile(path);
        response.writeHead(200, { "Content-Type": PRODUCTION_ASSET_CONTENT_TYPES[extname(path)] ?? "application/octet-stream", "Cache-Control": extname(path) === ".html" ? "no-store" : `public, max-age=${CACHE_PROOF_ASSET_MAX_AGE_SECONDS}, immutable` });
        response.end(body);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        response.writeHead(404).end("Production asset not found");
      }
    })().catch(error => {
      errors.push(error instanceof Error ? error.message : String(error));
      if (!response.headersSent) response.writeHead(500);
      response.end("Cache proof server failed; inspect its recorded errors");
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Cache proof proxy has no TCP address");
  return {
    url: `http://127.0.0.1:${address.port}`, requests, errors, uploads,
    close: () => new Promise<void>((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }),
  };
}

async function openMarkdownViewer(page: Page): Promise<void> {
  await page.goto("/browse/smb/demo");
  await page.getByRole("button", { name: `File: ${DEMO_PATH}` }).click();
}

test.describe("desktop viewer toolbar stability", () => {
  const viewport = { width: 780, height: 760 };
  const tolerance = 1;
  const longName = "A filename long enough to require truncation in the narrow desktop viewer toolbar ".repeat(2).trim();

  async function openFile(page: Page, name: string) {
    await page.addLocatorHandler(page.getByRole("dialog", { name: "Update available" }), async (dialog) => {
      await dialog.getByRole("button", { name: "Later", exact: true }).click();
    });
    await page.goto("/browse/smb/demo");
    const compact = page.getByRole("button", { name: `File: ${name}`, exact: true });
    const desktop = page.getByRole("button", { name, exact: true });
    await compact.or(desktop).click();
  }

  function button(page: Page, name: string) {
    const button = page.getByRole("dialog").getByRole("button", { name, exact: true }).filter({ visible: true });
    return name === "Close" ? button.and(page.getByTitle("Close (Esc)", { exact: true })) : button;
  }

  async function position(control: Locator) {
    await expect(control).toBeVisible();
    const { x, y, width } = await control.evaluate((element) => {
      const { x, y, width } = element.getBoundingClientRect();
      return { x, y, width };
    });
    expect(x, "Control must stay inside the viewport").toBeGreaterThanOrEqual(0);
    expect(x + width, "Control must stay inside the viewport").toBeLessThanOrEqual(viewport.width);
    return { x, y, width };
  }

  async function expectStable(controls: Locator[], before: Awaited<ReturnType<typeof position>>[]) {
    const current = await Promise.all(controls.map(position));
    for (const [index, old] of before.entries()) {
      const now = current[index]!;
      expect(Math.abs(now.x - old.x), `Control ${index + 1}: horizontal shift`).toBeLessThanOrEqual(tolerance);
      expect(Math.abs(now.y - old.y), `Control ${index + 1}: vertical shift`).toBeLessThanOrEqual(tolerance);
      expect(Math.abs(now.width - old.width), `Control ${index + 1}: width change`).toBeLessThanOrEqual(tolerance);
    }
  }

  function onePagePdf() {
    const objects = [
      "<< /Type /Catalog /Pages 2 0 R >>",
      "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
      "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << >> >>",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = objects.map((value, i) => {
      const offset = pdf.length;
      pdf += `${i + 1} 0 obj\n${value}\nendobj\n`;
      return offset;
    });
    return `${pdf}xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`;
  }

  test.use({ viewport });

  for (const width of [viewport.width, 390]) {
    test(`Escape from Markdown Find returns keyboard scrolling to the preview at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ ...viewport, width });
      const markdown = Array.from({ length: 60 }, (_, index) => `Paragraph ${index + 1}`).join("\n\n");
      await mockMarkdownViewerApi(page, { initialMarkdown: markdown });
      await openFile(page, DEMO_PATH);
      const content = page.getByTestId("markdown-viewer-content");
      await expect(content.getByText("Paragraph 60", { exact: true })).toBeAttached();
      if (width === viewport.width) {
        await button(page, "Search").click();
      } else {
        await button(page, "More actions").click();
        await page.getByRole("menuitem", { name: "Find", exact: true }).click();
      }
      const find = page.getByPlaceholder("Search", { exact: true });
      await expect(find).toBeFocused();

      await page.keyboard.press("Escape");
      await expect(find).toHaveCount(0);
      await expect(content).toBeFocused();
      await page.keyboard.press("ArrowDown");
      const scrollTop = () => content.evaluate((element) => element.scrollTop);
      await expect.poll(scrollTop).toBeGreaterThan(0);
      // The browser can scroll smoothly. Wait until it stops.
      let scrolled = 0;
      await expect.poll(async () => {
        const previous = scrolled;
        scrolled = await scrollTop();
        return scrolled === previous;
      }).toBe(true);
      await page.keyboard.press("ArrowUp");
      await expect.poll(scrollTop).toBeLessThan(scrolled);
    });
  }

  test("PDF keeps page navigation and Delete in place before and after loading", async ({ page }) => {
    const filename = `${longName}.pdf`;
    await mockMarkdownViewerApi(page, { initialMarkdown: "", filePath: filename, mimeType: () => "application/pdf" });
    const download = Promise.withResolvers<void>();
    await page.route(`**/api/viewer/${DEMO_CONNECTION_ID}/file?**`, async (route) => {
      await download.promise;
      await route.fulfill({ contentType: "application/pdf", body: onePagePdf() });
    });
    const input = page.getByRole("textbox", { name: "Page number" });
    const remove = button(page, "Delete file");
    const controls = [input, remove, button(page, "Zoom in"), button(page, "Close")];
    try {
      await openFile(page, filename);
      await expect(input).toBeDisabled();
      await expect(input).toHaveValue("1");
      await expect(remove).toBeDisabled();
      const before = await Promise.all(controls.map(position));
      const progress = page.getByTestId("pdf-loading-overlay");
      await expect(progress.getByRole("status", { name: "Loading PDF" })).toBeVisible();
      await expect(progress.locator(".MuiCircularProgress-root")).toHaveCSS("width", "40px");
      download.resolve();
      await expect(input).toBeEnabled();
      await expect(input).toHaveValue("1");
      await expect(remove).toBeEnabled();
      await expect(progress).toHaveCount(0);
      await expectStable(controls, before);
    } finally {
      download.resolve();
    }
  });

  test("image navigation keeps the displayed image controls steady and blocks stale Delete", async ({ page }) => {
    const first = `${longName}.png`;
    const second = `Next - ${longName}.png`;
    const image = await readFile(new URL("../public/icons/icon-180.png", import.meta.url));
    await mockMarkdownViewerApi(page, { initialMarkdown: "", filePath: first, additionalFilePaths: [second], mimeType: () => "image/png" });
    const download = Promise.withResolvers<void>();
    await page.route(`**/api/viewer/${DEMO_CONNECTION_ID}/file?**`, async route => {
      if (new URL(route.request().url()).searchParams.get("path") === second) await download.promise;
      await route.fulfill({ contentType: "image/png", body: image });
    });
    const remove = button(page, "Delete file");
    const zoom = button(page, "Zoom in");
    const controls = [zoom, remove, button(page, "Download"), button(page, "Close")];
    await page.clock.install();
    try {
      await openFile(page, first);
      await expect(remove).toBeEnabled();
      const before = await Promise.all(controls.map(position));
      await button(page, "Next").click();
      await expect(remove).toBeDisabled();
      await expect(zoom).toBeEnabled();
      await expect(page.getByRole("dialog").getByTitle(first, { exact: true })).toBeVisible();
      const progress = page.getByTestId("image-loading-overlay");
      const status = progress.getByRole("status", { name: `Loading image: ${second}` });
      const ring = progress.locator(".MuiCircularProgress-root");
      const slowMessage = status.getByText("This image is taking longer than usual.");
      await expect(status).toHaveCount(1);
      await expect(progress).toHaveCSS("background-color", "rgba(0, 0, 0, 0.6)");
      await expect(progress).toHaveCSS("pointer-events", "none");
      await expect(progress.getByText(`Loading image: ${second}`, { exact: true })).toHaveCSS("clip-path", "inset(50%)");
      await expect(slowMessage).toBeHidden();
      await expect(progress.getByRole("button", { name: "Cancel" })).toHaveCount(0);
      await expect(ring).toHaveCSS("width", "40px");
      const [viewport, spinner, galleryArea] = await Promise.all([
        progress.boundingBox(),
        ring.boundingBox(),
        page.getByRole("region", { name: "Photo gallery" }).boundingBox(),
      ]);
      if (!viewport || !spinner || !galleryArea) throw new Error("Expected the gallery progress to be visible");
      expect(viewport).toEqual({ x: 0, width: page.viewportSize()?.width, y: galleryArea.y, height: galleryArea.height });
      expect(Math.abs(viewport.x + viewport.width / 2 - spinner.x - spinner.width / 2)).toBeLessThan(1);
      expect(Math.abs(viewport.y + viewport.height / 2 - spinner.y - spinner.height / 2)).toBeLessThan(1);
      await page.clock.fastForward(5_000);
      const cancel = progress.getByRole("button", { name: "Cancel" });
      await expect(slowMessage).toBeVisible();
      await expect(cancel).toBeVisible();
      await expect(cancel).toHaveCSS("pointer-events", "auto");
      await expect(progress).toHaveCSS("background-color", "rgba(0, 0, 0, 0.6)");
      expect(await progress.boundingBox()).toEqual(viewport);
      await expectStable(controls, before);
      await page.keyboard.press("Delete");
      await expect(page.getByRole("dialog", { name: "Delete file" })).toHaveCount(0);
      download.resolve();
      await expect(page.getByRole("dialog").getByTitle(second, { exact: true })).toBeVisible();
      await expect(progress).toHaveCount(0);
      await expect(remove).toBeEnabled();
      await expectStable(controls, before);
    } finally {
      download.resolve();
    }
  });

  test("Markdown keeps toolbar geometry and focus through a rejected lock and a successful retry", async ({ page }) => {
    const filename = `${longName}.md`;
    await mockMarkdownViewerApi(page, { initialMarkdown: "# Preview content", filePath: filename });
    const lock = Promise.withResolvers<void>();
    await page.route((url) => url.pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock`, async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      await lock.promise;
      await fulfillJson(route, { detail: "File is locked" }, 409);
    }, { times: 1 });
    const search = button(page, "Search");
    const more = button(page, "More actions");
    const stable = [search, button(page, "Download"), more, button(page, "Close")];
    try {
      await openFile(page, filename);
      const preview = page.getByRole("heading", { name: "Preview content" });
      const edit = button(page, "Edit");
      await expect(edit).toBeEnabled();
      const editColor = await edit.evaluate((element) => getComputedStyle(element).color);
      const before = await Promise.all([...stable, edit].map(position));
      await search.click();
      const closeSearch = button(page, "Close search");
      await expect(closeSearch).toBeVisible();
      await expectStable([...stable, edit], before);
      await closeSearch.click();
      await expect(search).toBeFocused();
      await edit.click();
      await expect(edit).toBeFocused();
      await expect(edit).toHaveAttribute("aria-disabled", "true");
      await expect(edit).toHaveAttribute("aria-busy", "true");
      await expect(edit).toHaveCSS("color", editColor);
      await expect(edit.getByTestId("EditIcon")).toBeVisible();
      await expect(page.getByRole("status", { name: "Opening editor..." })).toBeVisible();
      await expect(preview).toBeVisible();
      await expectStable([...stable, edit], before);

      lock.resolve();
      const retry = button(page, "Retry editing");
      await expect(retry).toBeFocused();
      await expect(preview).toBeVisible();
      await expectStable([...stable, retry], before);
      await retry.click();

      const editor = page.getByRole("textbox", { name: "Markdown editor" });
      await expect(editor).toBeFocused();
      const save = button(page, "Save");
      await expect(save).toBeEnabled();
      await expect(save).toHaveCSS("color", editColor);
      await expectStable([...stable, save], before);
      await more.click();
      const menu = page.getByRole("menu", { name: "More actions" });
      await expect(menu.getByRole("menuitem", { name: "Keyboard shortcuts" })).toBeVisible();
      await expect(menu.getByRole("menuitem", { name: "Print" })).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(more).toBeFocused();
    } finally {
      lock.resolve();
    }
  });

  test("Markdown returns to the viewer without waiting for the lock release", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: "# Preview content" });
    const release = Promise.withResolvers<void>();
    await page.route((url) => url.pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock`, async (route) => {
      if (route.request().method() !== "DELETE") return route.fallback();
      await release.promise;
      await route.fallback();
    });

    try {
      await openFile(page, DEMO_PATH);
      const edit = button(page, "Edit");
      await edit.click();
      const save = button(page, "Save");
      await expect(save).toBeEnabled();
      const saveColor = await save.evaluate((element) => getComputedStyle(element).color);
      const before = await position(save);

      await button(page, "Close").click();
      await expect(edit).toBeEnabled();
      await expect(edit).toHaveCSS("color", saveColor);
      await expectStable([edit], [before]);

      await edit.click();
      await expect(save).toHaveCount(0);
      release.resolve();
      await expect(save).toBeEnabled();
    } finally {
      release.resolve();
    }
  });
});

/** The note index worker lives for the whole page session. All other workers must stop with their document. */
const documentWorkers = (page: Page) => page.workers().filter(worker => !worker.url().includes("noteIndex.worker"));

async function viewerCommand(page: Page, name: string): Promise<Locator> {
  const more = page.getByRole("button", { name: "More actions", exact: true });
  const desktop = (page.viewportSize()?.width ?? Infinity) >= 768;
  if (desktop && name !== "Print") return page.getByRole("button", { name, exact: true });
  const menu = page.getByRole("menu");
  if (!(await menu.isVisible())) await more.click();
  return menu.getByRole("menuitem", { name: name === "Search" ? "Find" : name, exact: true });
}

async function expectPhoneUnsavedDotBeforeSave(page: Page, direction: "ltr" | "rtl" = "ltr") {
  const dot = page.getByRole("status", { name: "Unsaved changes", exact: true });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect.poll(async () => {
    const [marker, button] = await Promise.all([dot.boundingBox(), save.boundingBox()]);
    if (!marker || !button) return false;
    const gap = direction === "rtl" ? marker.x - button.x - button.width : button.x - marker.x - marker.width;
    return gap >= 0 && gap <= 8 && Math.abs(marker.y + marker.height / 2 - button.y - button.height / 2) <= 2;
  }).toBe(true);
}

for (const width of [320, 393]) {
  test(`phone viewer keeps the document still at ${width}px`, async ({ page }) => {
    const longName = `${"QuarterlyBudget".repeat(12)}-approved.md`;
    await page.setViewportSize({ width, height: 800 });
    await page.addInitScript(() => {
      Object.defineProperties(navigator, {
        canShare: { value: () => true },
        share: {
          value: async (data: ShareData) => {
            const payload = data.files?.length ? "file" : data.text ? "text" : "empty";
            document.documentElement.dataset.viewerShareActivation = `${payload}:${navigator.userActivation.isActive}`;
          },
        },
      });
    });
    await mockMarkdownViewerApi(page, {
      initialMarkdown: "# Budget\n\nQuarterly report",
      additionalFilePaths: [longName],
      existingFilePaths: [DEMO_PATH, longName],
    });
    await page.route(`**/api/viewer/${DEMO_CONNECTION_ID}/download?**`, (route) =>
      route.fulfill({ contentType: "text/markdown", body: "# Budget\n\nQuarterly report" }),
    );
    await openMarkdownViewer(page);
    const content = page.getByTestId("markdown-viewer-content");
    const more = page.getByRole("button", { name: "More actions", exact: true });
    const close = page.getByRole("button", { name: "Close", exact: true }).and(page.getByTitle("Close (Esc)", { exact: true }));
    const title = page.getByRole("button", { name: "Show full filename" });
    const bounds = () => Promise.all([close.boundingBox(), more.boundingBox(), content.boundingBox()]);
    await expect(content.getByRole("heading", { name: "Budget" })).toBeVisible();
    await expect(title).toHaveCount(0);
    const original = await bounds();
    expect(original[0]?.x).toBeLessThan(original[1]?.x ?? 0);
    expect(original[0]?.width).toBeGreaterThanOrEqual(44);
    expect(original[1]?.width).toBeGreaterThanOrEqual(44);
    await close.click();
    await page.getByRole("button", { name: `File: ${longName}`, exact: true }).click();
    await expect(content.getByRole("heading", { name: "Budget" })).toBeVisible();
    await expect(title.locator("span")).toHaveCSS("text-overflow", "ellipsis");
    expect(await bounds()).toEqual(original);

    await title.focus();
    await title.press("Enter");
    const panel = page.getByRole("dialog", { name: "Filename", exact: true });
    await expect(panel.getByText(longName, { exact: true })).toHaveCSS("user-select", "text");
    await page.keyboard.press("Escape");
    await expect(title).toBeFocused();
    expect(await bounds()).toEqual(original);

    await (await viewerCommand(page, "Search")).click();
    const search = page.getByPlaceholder("Search", { exact: true });
    await expect(search).toBeFocused();
    expect(await bounds()).toEqual(original);
    await search.press("Escape");
    await expect(page.getByTestId("markdown-viewer-content")).toBeFocused();
    expect(await bounds()).toEqual(original);
    await (await viewerCommand(page, "Share as text")).click();
    await expect(page.locator("html")).toHaveAttribute("data-viewer-share-activation", "text:true");
    await (await viewerCommand(page, "Share as file")).click();
    await expect(page.locator("html")).toHaveAttribute("data-viewer-share-activation", "file:true");
    await expect(more).toBeFocused();
    if (width === 393) {
      const largerText = await page.addStyleTag({ content: "html { font-size: 125% }" });
      await expect.poll(bounds).toEqual(original);
      await largerText.evaluate((style) => style.parentNode?.removeChild(style));
      await expect.poll(bounds).toEqual(original);
    }

    if (width === 393) {
      const pendingEdit = Promise.withResolvers<void>();
      await page.route((url) => url.pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock`, async (route) => {
        if (route.request().method() === "POST") await pendingEdit.promise;
        await route.fallback();
      });
      try {
        await (await viewerCommand(page, "Edit")).click();
        await expect(page.getByRole("menu", { name: "More actions" })).toHaveCount(0);
        await expect(page.getByRole("status", { name: "Opening editor..." })).toBeVisible();
        await expect(content.getByRole("heading", { name: "Budget" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
        expect(await bounds()).toEqual(original);
        await expect((await viewerCommand(page, "Edit")).getByTestId("EditIcon")).toBeVisible();
        await expect(page.getByRole("menuitem", { name: "Edit", exact: true })).toHaveAttribute("aria-disabled", "true");
        await page.keyboard.press("Escape");
        await expect(more).toBeFocused();
      } finally {
        pendingEdit.resolve();
      }
    } else {
      await enterMarkdownEditMode(page);
    }
    await expect(page.getByRole("textbox", { name: "Markdown editor" })).toBeFocused();
    await expect(page.getByRole("status", { name: "Opening editor..." })).toHaveCount(0);
    await more.click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitem", { name: /^(Keyboard shortcuts|Documentation|Issues|Discussions)$/ })).toHaveCount(0);
    await expect(menu.getByRole("menuitem").filter({ hasText: /^(Find|Replace)$/ })).toHaveText(["Find", "Replace"]);
    const download = menu.getByRole("menuitem", { name: "Download", exact: true });
    await expect(download).toBeVisible();
    await expect(menu.locator('[role="menuitem"] > [aria-hidden="true"].MuiListItemIcon-root')).toHaveCount(
      await menu.getByRole("menuitem").count(),
    );
    let largerMenuText: Awaited<ReturnType<Page["addStyleTag"]>> | undefined;
    if (width === 320) {
      const longLabel = "Download a copy of the current file to this device for offline use";
      const label = download.getByText("Download", { exact: true });
      const baseFontSize = await label.evaluate((element) => Number.parseFloat(getComputedStyle(element).fontSize));
      largerMenuText = await page.addStyleTag({ content: "html { font-size: 150% }" });
      await label.evaluate((element, text) => {
        element.textContent = text;
      }, longLabel);
      const wrappedLabel = menu.getByRole("menuitem", { name: longLabel, exact: true }).getByText(longLabel);
      const labelFits = (direction: "ltr" | "rtl") => wrappedLabel.evaluate((element, { baseFontSize, direction }) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const lines = Array.from(range.getClientRects());
        const row = element.closest('[role="menuitem"]');
        const bounds = row?.getBoundingClientRect();
        const icon = row?.querySelector(".MuiListItemIcon-root")?.getBoundingClientRect();
        return Number.parseFloat(getComputedStyle(element).fontSize) > baseFontSize && lines.length > 1 && !!bounds && !!icon && lines.every(
          (line) => line.left >= Math.max(bounds.left, 0) && line.right <= Math.min(bounds.right, window.innerWidth)
            && line.bottom <= bounds.bottom && (direction === "ltr" ? line.left >= icon.right : line.right <= icon.left),
        );
      }, { baseFontSize, direction });
      await expect.poll(() => labelFits("ltr")).toBe(true);
      await menu.evaluate((element) => element.setAttribute("dir", "rtl"));
      await expect.poll(() => labelFits("rtl")).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(menu).toHaveCount(0);
    await expect(more).toBeFocused();
    await largerMenuText?.evaluate((style) => style.parentNode?.removeChild(style));
    await expect(page.getByRole("button", { name: "Save", exact: true })).toBeVisible();
    expect(await close.boundingBox()).toEqual(original[0]);
    expect(await more.boundingBox()).toEqual(original[1]);
    await (await viewerCommand(page, "Search")).click();
    await expect(page.getByRole("textbox", { name: "Find", exact: true })).toBeFocused();
    await expect(page.getByRole("textbox", { name: "Replace", exact: true })).toHaveCount(0);
    await page.keyboard.press("Escape");
    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    await expect(editor).toBeFocused();
    await (await viewerCommand(page, "Replace")).click();
    await expect(page.getByRole("textbox", { name: "Replace", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).toBeFocused();
    await expect(page.getByRole("status", { name: "Unsaved changes", exact: true })).toHaveCount(0);
    const cleanBounds = await bounds();
    const filenameWidth = () => title.locator("span").evaluate((element) => element.getBoundingClientRect().width);
    const cleanFilenameWidth = await filenameWidth();
    const save = page.getByRole("button", { name: "Save", exact: true });
    const cleanSaveBounds = await save.boundingBox();
    await editor.press("End");
    await editor.press("x");
    await expectPhoneUnsavedDotBeforeSave(page);
    await expect.poll(filenameWidth).toBeLessThan(cleanFilenameWidth);
    expect(await save.boundingBox()).toEqual(cleanSaveBounds);
    expect(await bounds()).toEqual(cleanBounds);
    if (width === 320) {
      await page.getByRole("status", { name: "Unsaved changes", exact: true }).evaluate((dot) => {
        dot.closest('[dir="ltr"]')?.setAttribute("dir", "rtl");
      });
      await expectPhoneUnsavedDotBeforeSave(page, "rtl");
    }
  });
}

test("keeps the read-only lock at the end of the filename area on a narrow phone", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mockMarkdownViewerApi(page, { initialMarkdown: "# Budget", accessMode: "read_only" });
  await openMarkdownViewer(page);
  const more = page.getByRole("button", { name: "More actions", exact: true });
  const lock = page.getByRole("img", { name: "Read only", exact: true });
  const filename = page.getByRole("dialog").getByText(DEMO_PATH, { exact: true });

  await expect.poll(async () => {
    const [title, marker, button] = await Promise.all([filename.boundingBox(), lock.boundingBox(), more.boundingBox()]);
    if (!title || !marker || !button) return false;
    const titleGap = marker.x - title.x - title.width;
    const menuGap = button.x - marker.x - marker.width;
    return titleGap >= 0 && titleGap <= 8 && menuGap >= 0 && menuGap <= 8
      && Math.abs(marker.y + marker.height / 2 - button.y - button.height / 2) <= 2;
  }).toBe(true);
});

async function serveProductionAssets(page: Page | BrowserContext, transformJavaScript?: (source: string, pathname: string) => string): Promise<void> {
  const dist = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
  await page.route("http://localhost:3000/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/api/")) return route.fallback();
    const path = request.isNavigationRequest() ? resolve(dist, "index.html") : resolve(dist, `.${pathname}`);
    if (!path.startsWith(`${dist}${sep}`)) return route.abort();
    try {
      const body = await readFile(path);
      await route.fulfill({ body: transformJavaScript && extname(path) === ".js" ? transformJavaScript(body.toString("utf8"), pathname) : body, contentType: PRODUCTION_ASSET_CONTENT_TYPES[extname(path)] ?? "application/octet-stream" });
    } catch {
      await route.fulfill({ status: 404, body: "Production asset not found" });
    }
  });
}

async function captureViewerScheduling(page: Page, testInfo: TestInfo, action: () => Promise<void>): Promise<void> {
  if (process.env.SAMBEE_E2E_TRACE !== "1" || testInfo.project.name !== "chromium") return action();
  if (process.env.SAMBEE_E2E_MEMORY === "1") throw new Error("Run scheduling traces separately from controlled-GC memory trials");
  const session = await page.context().newCDPSession(page);
  let started = false;
  try {
    await session.send("Tracing.start", { categories: "-*,devtools.timeline,v8,blink.user_timing,toplevel,renderer.scheduler,disabled-by-default-devtools.timeline.frame,disabled-by-default-v8.cpu_profiler", transferMode: "ReturnAsStream" });
    started = true;
    await page.evaluate(() => performance.mark("sambee:viewer-trace:start"));
    await action();
  } finally {
    try {
      if (started) {
        const completed = new Promise<{ stream?: string }>((resolve) => session.once("Tracing.tracingComplete", resolve));
        await session.send("Tracing.end");
        const { stream } = await completed;
        if (!stream) throw new Error("Viewer scheduling trace returned no readable stream");
        const chunks: string[] = [];
        try {
          for (;;) {
            const response = await session.send("IO.read", { handle: stream });
            chunks.push(response.base64Encoded ? Buffer.from(response.data, "base64").toString("utf8") : response.data);
            if (response.eof) break;
          }
        } finally {
          await session.send("IO.close", { handle: stream });
        }
        await testInfo.attach("viewer-scheduling-trace", { body: chunks.join(""), contentType: "application/json" });
      }
    } finally {
      await session.detach();
    }
  }
}

test("saves word wrap settings through the viewer HTTP proxy", async ({ request }) => {
  const proxy = await createCacheableViewerProxy({ initialMarkdown: "# Demo", wordWrapEnabled: true });
  try {
    const url = `${proxy.url}/api/auth/me/settings`;
    const update = { field: "text_editor.word_wrap_enabled", value: false };
    const saved = await request.put(url, { data: update });
    await expect(saved).toBeOK();
    expect(await saved.json()).toEqual(update);

    const malformed = await request.put(url, {
      headers: { "Content-Type": "application/json" },
      data: "{",
    });
    expect(malformed.status()).toBe(400);

    const settings = await request.get(url);
    await expect(settings).toBeOK();
    expect(await settings.json()).toMatchObject({ text_editor: { word_wrap_enabled: false } });
  } finally {
    await proxy.close();
  }
});

test.describe("development settings focus", () => {
  test.skip(process.env.SAMBEE_E2E_DEVELOPMENT !== "1", "Requires the development server and approved demo route");

  test("keeps the category list focused after Strict Mode modal effects and page loading", async ({ page }) => {
    await page.setViewportSize({ width: 1543, height: 900 });
    await page.addLocatorHandler(page.getByRole("dialog", { name: "Update available" }), async dialog => {
      await dialog.getByRole("button", { name: "Later", exact: true }).click();
    });
    await mockMarkdownViewerApi(page, { initialMarkdown: "# Preview\n" });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button", { name: "Open settings", exact: true }).click();
    await expect(page.getByRole("status", { name: /loading/i })).toHaveCount(0);
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(page.getByRole("option", { name: "Appearance", exact: true })).toBeFocused();
    await page.keyboard.press("ArrowUp");
    await expect(page.getByRole("heading", { name: "Your identity", exact: true })).toBeVisible();
    await expect(page.getByRole("option", { name: "Account", exact: true })).toBeFocused();
  });
});

test.describe("production bundle loading", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");

  for (const width of [1543, 390]) {
    test(`loads settings categories at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      const errors: string[] = [];
      const accountRequests: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("request", request => {
        if (/\/assets\/AccountSettings-[^/]+\.js$/.test(new URL(request.url()).pathname)) accountRequests.push(request.url());
      });
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown: "# Preview\n" });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      if (width === 390) await page.getByRole("button", { name: "Open menu", exact: true }).click();
      await page.getByRole("button", { name: "Open settings", exact: true }).click();
      if (width === 1543) {
        await expect(page.getByRole("status", { name: /loading/i })).toHaveCount(0);
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(page.getByRole("option", { name: "Appearance", exact: true })).toBeFocused();
      }
      await expect.poll(() => accountRequests.length).toBe(1);
      await page.getByText("Account", { exact: true }).click();
      await expect(page.getByRole("heading", { name: "Your identity", exact: true })).toBeVisible();
      await page.goBack();
      await page.getByText("Account", { exact: true }).click();
      await expect(page.getByRole("heading", { name: "Your identity", exact: true })).toBeVisible();
      expect(accountRequests).toHaveLength(1);
      expect(errors).toEqual([]);
    });
  }
});

test.describe("source editor scroll past end", () => {
  for (const kind of ["Text", "Markdown"] as const) {
    for (const documentLength of ["short", "long"] as const) {
      test(`${kind} scrolls a ${documentLength} document to the top and adapts to resize`, async ({ page }) => {
        const filePath = kind === "Text" ? "notes.txt" : DEMO_PATH;
        const lineCount = documentLength === "short" ? 3 : 100;
        const document = Array.from({ length: lineCount }, (_, index) =>
          index === 1 ? `Line 2 ${"wrapped content ".repeat(80)}` : `Line ${index + 1}`
        ).join("\n");
        const wordWrap = documentLength === "short";
        const uploads: string[] = [];
        await page.setViewportSize({ width: 1300, height: 900 });
        await mockMarkdownViewerApi(page, {
          initialMarkdown: document,
          filePath,
          wordWrapEnabled: wordWrap,
          onUploadBody: (body) => uploads.push(body),
        });
        await page.addLocatorHandler(page.getByRole("dialog", { name: "Update available" }), async (dialog) => {
          await dialog.getByRole("button", { name: "Later", exact: true }).click();
        });
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: `File: ${filePath}`, exact: true }).click();
        if (kind === "Markdown") await enterMarkdownEditMode(page);

        const editor = page.getByRole("textbox", { name: `${kind} editor`, exact: true });
        await expect(editor).toHaveAttribute("contenteditable", "true");
        if (wordWrap) await expect(editor).toHaveClass(/cm-lineWrapping/);
        else await expect(editor).not.toHaveClass(/cm-lineWrapping/);
        const scroller = editor.locator("xpath=ancestor::div[contains(concat(' ', normalize-space(@class), ' '), ' cm-scroller ')]");
        await editor.focus();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Control+ArrowDown");
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        await scroller.evaluate((element) => { element.scrollTop = 0; });
        await scroller.hover();
        await page.mouse.wheel(0, 1000);
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        const scrollToEnd = async () => {
          await editor.evaluate((content) => {
            const scroller = content.closest(".cm-scroller");
            if (!(scroller instanceof HTMLElement)) throw new Error("Expected a source editor scroller");
            scroller.scrollTop = scroller.scrollHeight;
          });
          await expect.poll(() => editor.evaluate((content, expectedLineCount) => {
            const scroller = content.closest(".cm-scroller");
            const lastLine = content.querySelector(".cm-line:last-child");
            if (!(scroller instanceof HTMLElement) || !(lastLine instanceof HTMLElement)) return null;
            const scrollerRect = scroller.getBoundingClientRect();
            const lineRect = lastLine.getBoundingClientRect();
            return {
              isLastLine: lastLine.textContent === `Line ${expectedLineCount}`,
              nearTop: lineRect.top >= scrollerRect.top - 2 && lineRect.top <= scrollerRect.top + 64,
              spaceBelow: scrollerRect.bottom - lineRect.bottom > scrollerRect.height / 2,
            };
          }, lineCount)).toEqual({ isLastLine: true, nearTop: true, spaceBelow: true });
        };

        await scrollToEnd();
        await page.setViewportSize({ width: 390, height: 700 });
        await scrollToEnd();
        expect(uploads).toEqual([]);
        await editor.focus();
        await page.keyboard.press("Control+End");
        await page.keyboard.insertText("!");
        await expect(editor.locator(".cm-line").last()).toHaveText(`Line ${lineCount}!`);
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => uploads.length).toBe(1);
        expect(uploads[0]).toContain(`${document}!\r\n`);
      });
    }
  }

  test("scrolls a read-only text document past its end", async ({ page }) => {
    const filePath = "notes.txt";
    const document = Array.from({ length: 60 }, (_, index) => `Line ${index + 1}`).join("\n");
    await mockMarkdownViewerApi(page, { initialMarkdown: document, filePath, accessMode: "read_only" });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button", { name: `File: ${filePath}`, exact: true }).click();
    const editor = page.getByRole("textbox", { name: "Text editor", exact: true });
    await expect(editor).toHaveAttribute("contenteditable", "false");
    await editor.evaluate((content) => {
      const scroller = content.closest(".cm-scroller");
      if (!(scroller instanceof HTMLElement)) throw new Error("Expected a source editor scroller");
      scroller.scrollTop = scroller.scrollHeight;
    });
    await expect.poll(() => editor.evaluate((content) => {
      const scroller = content.closest(".cm-scroller");
      const lastLine = content.querySelector(".cm-line:last-child");
      if (!(scroller instanceof HTMLElement) || !(lastLine instanceof HTMLElement)) return false;
      const offset = lastLine.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      return lastLine.textContent === "Line 60" && offset >= -2 && offset <= 64;
    })).toBe(true);
  });
});

test.describe("production unified text editor", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  const filename = "notes.txt";
  for (const width of [1543, 390]) {
    test(`acquisition feedback never shifts the document at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown: "saved text", filePath: filename });
      const fileRead = Promise.withResolvers<void>();
      await page.route((url) => url.pathname === `/api/viewer/${DEMO_CONNECTION_ID}/file`, async route => {
        await fileRead.promise;
        await route.fallback();
      });
      let releaseLock!: () => void;
      const heldLock = new Promise<void>(resolve => { releaseLock = resolve; });
      await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/lock?**`, async route => {
        if (route.request().method() === "POST") await heldLock;
        await route.fallback();
      });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.getByRole("button").filter({ has: page.getByText(filename, { exact: true }) }).click();
      const content = page.getByTestId("text-editor-content");
      const editor = page.locator(".sambee-text-editor .cm-content");
      const save = page.getByRole("button", { name: "Save", exact: true });
      const close = page.getByRole("button", { name: "Close", exact: true });
      await expect(save).toBeVisible();
      await expect(save).toBeDisabled();
      await expect(editor).toHaveCount(0);
      const initialSave = await save.boundingBox();
      const toolbarColor = await close.evaluate(element => getComputedStyle(element).color);
      await expect(save).toHaveCSS("color", toolbarColor);
      fileRead.resolve();
      await expect(editor).toHaveAttribute("contenteditable", "false");
      const initialEditor = await editor.elementHandle();
      if (!initialEditor) throw new Error("Expected the initial read-only editor");
      const initialTop = await content.evaluate(element => element.getBoundingClientRect().top);
      await expect(save).toBeDisabled();
      await expect(save).toHaveCSS("color", toolbarColor);
      expect(await save.boundingBox()).toEqual(initialSave);
      const status = page.getByRole("status", { name: "Checking write access..." });
      await expect(status).toBeVisible();
      expect(await content.evaluate(element => element.getBoundingClientRect().top)).toBe(initialTop);
      await expect(page.locator(".MuiAlert-root")).toHaveCount(0);
      releaseLock();
      await expect(editor).toHaveAttribute("contenteditable", "true");
      expect(await editor.evaluate((element, initial) => element === initial, initialEditor)).toBe(true);
      await expect(editor).toBeFocused();
      await expect(save).toBeEnabled();
      await expect(save).toHaveCSS("color", toolbarColor);
      expect(await save.boundingBox()).toEqual(initialSave);
      await expect(status).toHaveCount(0);
      expect(await content.evaluate(element => element.getBoundingClientRect().top)).toBe(initialTop);
      await close.click();
      await expect(editor).toHaveCount(0);
    });

    test(`Escape closes the text editor without waiting for the lock release at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown: "saved text", filePath: filename });
      const release = Promise.withResolvers<void>();
      await page.route((url) => url.pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock`, async (route) => {
        if (route.request().method() === "DELETE") await release.promise;
        await route.fallback();
      });

      try {
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button").filter({ has: page.getByText(filename, { exact: true }) }).click();
        const save = page.getByRole("button", { name: "Save", exact: true });
        const close = page.getByRole("button", { name: "Close", exact: true });
        await expect(save).toBeEnabled();
        await expect(page.locator(".sambee-text-editor .cm-content")).toBeFocused();

        await page.keyboard.press("Escape");
        await expect(save).toHaveCount(0);
        await expect(close).toHaveCount(0);
        await expect(page).toHaveURL("/browse/smb/demo");
      } finally {
        release.resolve();
      }
    });

    test(`direct editing and one-step dirty Close at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      let writes = 0;
      await mockMarkdownViewerApi(page, { initialMarkdown: "saved text", filePath: filename, existingFilePaths: [filename], onUploadBody: () => { writes += 1; } });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      const file = page.getByRole("button").filter({ has: page.getByText(filename, { exact: true }) });
      await file.click();
      const editor = page.locator(".sambee-text-editor .cm-content");
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await expect(page.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
      expect(new URL(page.url()).searchParams.has("mode")).toBe(false);
      if (width < 600) {
        await (await viewerCommand(page, "Replace")).click();
        await expect(page.getByRole("textbox", { name: "Replace", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(editor).toBeFocused();
      }
      await editor.fill("unsaved text");
      if (width < 600) await expectPhoneUnsavedDotBeforeSave(page);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Unsaved changes", exact: true }) });
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(editor).toHaveText("unsaved text");
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await dialog.getByRole("button", { name: "Save", exact: true }).click();
      await expect(editor).toHaveCount(0);
      await expect(file).toBeVisible();
      expect(writes).toBe(1);
      await expect(page).toHaveURL("/browse/smb/demo");
      await file.click();
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await editor.fill("discard this");
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await dialog.getByRole("button", { name: "Discard", exact: true }).click();
      await expect(editor).toHaveCount(0);
      expect(writes).toBe(1);
    });

    test(`dirty Back and legacy bookmark at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown: "saved text", filePath: filename, existingFilePaths: [filename] });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.getByRole("button").filter({ has: page.getByText(filename, { exact: true }) }).click();
      const editor = page.locator(".sambee-text-editor .cm-content");
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await editor.fill("dirty Back draft");
      await page.goBack();
      const dialog = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Unsaved changes", exact: true }) });
      await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(editor).toHaveText("dirty Back draft");
      await page.goBack();
      await dialog.getByRole("button", { name: "Discard", exact: true }).click();
      await expect(editor).toHaveCount(0);
      await page.goto(`/browse/smb/demo?file=smb%2Fdemo%2F${filename}&viewer=text&mode=view#keep=1`);
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await expect.poll(() => new URL(page.url()).searchParams.has("mode")).toBe(false);
      expect(new URL(page.url()).hash).toBe("#keep=1");
    });

    test(`read-only contention and explicit retry at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown: "saved text", filePath: filename });
      let attempts = 0;
      await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/lock?**`, async route => {
        if (route.request().method() === "POST" && attempts++ === 0) await fulfillJson(route, { detail: "File is locked" }, 409);
        else await route.fallback();
      });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.getByRole("button").filter({ has: page.getByText(filename, { exact: true }) }).click();
      const editor = page.locator(".sambee-text-editor .cm-content");
      await expect(width < 600 ? page.getByRole("img", { name: "Read only" }) : page.getByRole("dialog").getByText("Read only", { exact: true })).toBeVisible();
      await expect(editor).toHaveAttribute("contenteditable", "false");
      await (await viewerCommand(page, "Search")).click();
      await expect(page.getByRole("textbox", { name: "Find", exact: true })).toBeVisible();
      await page.keyboard.press("Escape");
      await (await viewerCommand(page, "Retry editing")).click();
      await expect(editor).toHaveAttribute("contenteditable", "true");
      expect(attempts).toBe(2);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(editor).toHaveCount(0);
    });

    test(`read-only connection never requests a lock at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown: "saved text", filePath: filename, accessMode: "read_only" });
      const lockRequests: string[] = [];
      page.on("request", request => { if (new URL(request.url()).pathname.endsWith("/lock")) lockRequests.push(request.url()); });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.getByRole("button").filter({ has: page.getByText(filename, { exact: true }) }).click();
      await expect(page.locator(".sambee-text-editor .cm-content")).toHaveAttribute("contenteditable", "false");
      await expect(width < 600 ? page.getByRole("img", { name: "Read only" }) : page.getByRole("dialog").getByText("Read only", { exact: true })).toBeVisible();
      expect(lockRequests).toEqual([]);
      if (width < 600) {
        await expect(await viewerCommand(page, "Search")).toBeEnabled();
        await expect(page.getByRole("menuitem", { name: "Replace", exact: true })).toHaveCount(0);
        await page.keyboard.press("Escape");
      }
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(page.locator(".sambee-text-editor")).toHaveCount(0);
    });
  }
});

test.describe("production shared syntax correctness", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  const fixtures = [
    { label: "js", filename: "sample.js", code: 'obj.key = [true, null, /x/, "\\n"];' },
    { label: "ts", filename: "sample.ts", code: 'const greet = (value: string): string => value; // end' },
    { label: "py", filename: "sample.py", code: 'print(True, None) # end' },
    { label: "sql", filename: "sample.sql", code: "SELECT count(*) FROM users WHERE id = 1; -- end" },
    { label: "sh", filename: "sample.sh", code: 'echo "hello" # end' },
    { label: "ps1", filename: "sample.ps1", code: '$sites = Get-Content $siteUrlFile; # end' },
    { label: "json", filename: "sample.json", code: '{"enabled": true, "value": null}' },
    { label: "c", filename: "sample.c", code: '#include <stdio.h> // end' },
    { label: "mssql", filename: null, code: "SELECT TOP 1 [account] FROM [users] WHERE [id] = @id; -- end" },
    { label: "mariadb", filename: null, code: "SELECT `account` FROM `users` LIMIT 1; # end" },
  ];
  const editorTokens = (editor: Locator, text: string) => editor.locator(".cm-line").evaluateAll((lines, source) => {
    const line = lines.find((element) => element.textContent === source);
    if (!line) return [];
    return [...line.querySelectorAll<HTMLElement>('span[class*="sambee-syntax-"]')].flatMap((span) => {
      const prefix = document.createRange();
      prefix.setStart(line, 0);
      prefix.setEnd(span, 0);
      const from = prefix.toString().length;
      return [...span.classList].filter((name) => name.startsWith("sambee-syntax-")).map((name) => ({
        from, to: from + (span.textContent?.length ?? 0), text: span.textContent ?? "", category: name.slice("sambee-syntax-".length),
      }));
    }).sort((left, right) => left.from - right.from || left.category.localeCompare(right.category));
  }, text);

  for (const width of [1543, 390]) {
    for (const fixture of fixtures) {
      test(`${fixture.label} across application surfaces at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        await serveProductionAssets(page);
        let native: Awaited<ReturnType<typeof editorTokens>> | undefined;
        if (fixture.filename) {
          await mockMarkdownViewerApi(page, { initialMarkdown: fixture.code, filePath: fixture.filename, additionalFilePaths: [DEMO_PATH], existingFilePaths: [fixture.filename, DEMO_PATH] });
          await page.goto("/browse/smb/demo");
          await page.getByRole("button", { name: "Later", exact: true }).click();
          await page.getByRole("button").filter({ has: page.getByText(fixture.filename, { exact: true }) }).click();
          const editor = page.locator(".sambee-text-editor");
          await expect(editor.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
          await expect.poll(async () => (await editorTokens(editor, fixture.code)).length).toBeGreaterThan(0);
          native = await editorTokens(editor, fixture.code);
          await expect(editor.locator(".cm-content")).toHaveAttribute("contenteditable", "true");
          await expect.poll(() => editorTokens(editor, fixture.code)).toEqual(native);
          await page.getByRole("button", { name: "Close", exact: true }).click();
        }

        const markdown = `# Source\n\nPlain paragraph\n\n\`\`\`${fixture.label}\n${fixture.code}\n\`\`\`\n\n\`\`\`unknown-fence\n*not prose*\n\`\`\`\n`;
        await mockMarkdownViewerApi(page, { initialMarkdown: markdown, existingFilePaths: [DEMO_PATH] });
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button").filter({ has: page.getByText(DEMO_PATH, { exact: true }) }).click();
        const root = page.locator('[data-markdown-search-root="true"]');
        const code = root.locator("pre code").first();
        await expect(code).toHaveText(`${fixture.code}\n`);
        const node = await code.evaluateHandle((element) => element.firstChild);
        const previewTokens = () => code.evaluate((element) => [...CSS.highlights].flatMap(([name, highlight]) => {
          if (!/^markdown-syntax-\d+-/.test(name)) return [];
          return [...highlight].filter((range) => element.contains(range.startContainer)).map((range) => ({
            from: range.startOffset, to: range.endOffset, text: range.toString(), category: name.replace(/^markdown-syntax-\d+-/, ""),
          }));
        }).sort((left, right) => left.from - right.from || left.category.localeCompare(right.category)));
        await expect.poll(async () => (await previewTokens()).length).toBeGreaterThan(0);
        const preview = await previewTokens();
        await code.evaluate((element) => { const pre = element.closest("pre")!; pre.scrollLeft = pre.scrollWidth; });
        await expect.poll(async () => Math.max(...(await previewTokens()).map((token) => token.to))).toBe(fixture.code.length);
        preview.push(...await previewTokens());
        expect(await code.evaluate((element, original) => element.firstChild === original, node)).toBe(true);
        await node.dispose();
        expect(await root.locator("pre code").last().evaluate((element) => [...CSS.highlights.values()].some((highlight) =>
          [...highlight].some((range) => element.contains(range.startContainer))))).toBe(false);
        await (await viewerCommand(page, "Edit")).click();
        const source = page.getByRole("textbox", { name: "Markdown editor" });
        await expect(source).toHaveAttribute("contenteditable", "true");
        await expect.poll(async () => (await editorTokens(source, fixture.code)).some((token) => token.to === fixture.code.length)).toBe(true);
        const expected = await editorTokens(source, fixture.code);
        const requiredCategories: Record<string, string[]> = {
          js: ["property", "boolean", "null", "regexp", "escape"],
          py: ["boolean", "null"], sh: ["builtin"], ps1: ["builtin", "identifier"],
          json: ["property", "boolean", "null"], c: ["metadata"],
        };
        expect(expected.map(token => token.category)).toEqual(expect.arrayContaining(requiredCategories[fixture.label] ?? []));
        if (native) expect(expected).toEqual(native);
        for (const fragment of preview) {
          expect(expected.some((token) => token.category === fragment.category && token.from <= fragment.from && token.to >= fragment.to)).toBe(true);
          expect(fragment.text).toBe(fixture.code.slice(fragment.from, fragment.to));
        }
        for (const token of expected) {
          let covered = token.from;
          for (const fragment of preview.filter((fragment) => fragment.category === token.category && fragment.to > token.from && fragment.from < token.to).sort((left, right) => left.from - right.from)) {
            expect(fragment.from).toBeLessThanOrEqual(covered);
            covered = Math.max(covered, fragment.to);
          }
          expect(covered).toBe(token.to);
        }
        await expect(source.locator(".sambee-syntax-heading").filter({ hasText: "Source" })).toHaveText(" Source");
        expect(await editorTokens(source, "Plain paragraph")).toEqual([]);
        expect(await editorTokens(source, "*not prose*")).toEqual([]);
        await page.getByRole("button", { name: "Close", exact: true }).click();
      });
    }
  }
});

test.describe("production nested syntax failures", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  for (const width of [1543, 390]) {
    for (const phase of ["load", "start", "advance", "pending-load"] as const) {
      for (const failedFirst of [true, false]) {
        test(`${phase}, failed first ${failedFirst}, at ${width}px`, async ({ page }) => {
          await page.setViewportSize({ width, height: 900 });
          let injectFailure = true;
          const pendingMarker = "Injected pending Python grammar load";
          let pendingLoad = false;
          page.on("console", message => { if (message.text() === pendingMarker) pendingLoad = true; });
          await serveProductionAssets(page, (source, pathname) => injectFailure ? `${source}\n
import * as syntaxFaultModule from ${JSON.stringify(pathname)};
if (typeof WorkerGlobalScope !== "undefined" && globalThis instanceof WorkerGlobalScope && typeof syntaxFaultModule.python === "function") {
  if (${JSON.stringify(phase)} === "pending-load") {
    console.debug(${JSON.stringify(pendingMarker)});
    await new Promise(() => {});
  }
  const parser = syntaxFaultModule.python().language.parser;
  const originalStart = parser.startParse;
  if (${JSON.stringify(phase)} === "load") throw new Error("Injected Python grammar load failure");
  parser.startParse = function (...args) {
    this.startParse = originalStart;
    if (${JSON.stringify(phase)} === "start") throw new Error("Injected Python parser startup failure");
    const partial = originalStart.apply(this, args);
    partial.advance = () => { throw new Error("Injected Python parser advance failure"); };
    return partial;
  };
}` : source);
          const failed = "def failed(): pass";
          const sibling = "const sibling = 1;";
          const healthy = "def healthy(): pass";
          const failedFence = `\`\`\`python\n${failed}\n\`\`\``;
          const healthyFence = `\`\`\`js\n${sibling}\n\`\`\``;
          let nested = `# Healthy heading\n\n${(failedFirst ? [failedFence, healthyFence] : [healthyFence, failedFence]).join("\n\n")}\n\n\`\`\`python\n${healthy}\n\`\`\``;
          for (const size of [4, 5, 6]) nested = `${"`".repeat(size)}markdown\n${nested}\n${"`".repeat(size)}`;
          const markdown = `\`\`\`\`\`\`\`markdown\n${nested}\n\`\`\`\`\`\`\`\n\n\`\`\`js\nconst independent = 1;\n\`\`\``;
          await mockMarkdownViewerApi(page, { initialMarkdown: markdown });
          await page.goto("/browse/smb/demo");
          await page.getByRole("button", { name: "Later", exact: true }).click();
          const open = () => page.getByRole("button").filter({ has: page.getByText(DEMO_PATH, { exact: true }) }).click();
          await open();
          const root = page.locator('[data-markdown-search-root="true"]');
          const code = root.locator("pre code").first();
          await expect(code).toHaveText(`${nested}\n`);
          const original = await code.evaluateHandle(element => element.firstChild);
          const tokens = () => code.evaluate(element => [...CSS.highlights].flatMap(([name, highlight]) => {
            if (!/^markdown-syntax-\d+-/.test(name)) return [];
            return [...highlight].filter(range => element.contains(range.startContainer)).map(range => ({ from: range.startOffset, to: range.endOffset, text: range.toString(), category: name.replace(/^markdown-syntax-\d+-/, "") }));
          }));
          const from = nested.indexOf(failed);
          if (phase === "pending-load") {
            await expect.poll(() => pendingLoad).toBe(true);
            expect(documentWorkers(page)).toHaveLength(1);
          } else {
            await expect.poll(tokens).toEqual(expect.arrayContaining([
              expect.objectContaining({ text: " Healthy heading", category: "heading" }),
              expect.objectContaining({ from: nested.indexOf(sibling), text: "const", category: "keyword" }),
            ]));
            expect((await tokens()).some(token => token.from < from + failed.length && token.to > from)).toBe(false);
            if (phase !== "load") expect(await tokens()).toEqual(expect.arrayContaining([expect.objectContaining({ from: nested.indexOf(healthy), text: "def", category: "keyword" })]));
            await expect.poll(() => root.locator("pre code").last().evaluate(element => [...CSS.highlights].some(([name, highlight]) => name.endsWith("-keyword") && [...highlight].some(range => element.contains(range.startContainer) && range.toString() === "const")))).toBe(true);
          }
          expect(await code.evaluate((element, original) => element.firstChild === original, original)).toBe(true);
          await original.dispose();
          await (await viewerCommand(page, "Search")).click();
          await page.getByPlaceholder("Search", { exact: true }).fill(failed);
          await expect(page.getByRole("button", { name: "Next match", exact: true }).locator("..").getByText("1 / 1", { exact: true })).toBeVisible();
          await page.getByRole("button", { name: "Close", exact: true }).click();
          await expect(root).toHaveCount(0);
          await expect.poll(() => documentWorkers(page).length).toBe(0);
          await expect.poll(() => page.evaluate(() => [...CSS.highlights.keys()].filter(name => name.startsWith("markdown-syntax-")).length)).toBe(0);
          injectFailure = false;
          await open();
          await expect(code).toHaveText(`${nested}\n`);
          await expect.poll(tokens).toEqual(expect.arrayContaining([expect.objectContaining({ from, text: "def", category: "keyword" })]));
          await page.getByRole("button", { name: "Close", exact: true }).click();
          await expect(root).toHaveCount(0);
          await expect.poll(() => documentWorkers(page).length).toBe(0);
        });
      }
    }
    test(`nesting-depth safeguard preserves independent blocks at ${width}px`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      let nested = "```js\nconst guarded = 1;\n```";
      for (const size of [4, 5, 6, 7]) nested = `${"`".repeat(size)}markdown\n${nested}\n${"`".repeat(size)}`;
      await mockMarkdownViewerApi(page, { initialMarkdown: `\`\`\`\`\`\`\`\`markdown\n${nested}\n\`\`\`\`\`\`\`\`\n\n\`\`\`js\nconst independent = 1;\n\`\`\`` });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.getByRole("button").filter({ has: page.getByText(DEMO_PATH, { exact: true }) }).click();
      const root = page.locator('[data-markdown-search-root="true"]');
      const code = root.locator("pre code");
      await expect(code.first()).toHaveText(`${nested}\n`);
      await expect.poll(() => code.last().evaluate(element => [...CSS.highlights].some(([name, highlight]) => name.endsWith("-keyword") && [...highlight].some(range => element.contains(range.startContainer) && range.toString() === "const")))).toBe(true);
      expect(await code.first().evaluate(element => [...CSS.highlights.values()].some(highlight => [...highlight].some(range => element.contains(range.startContainer))))).toBe(false);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(root).toHaveCount(0);
      await expect.poll(() => documentWorkers(page).length).toBe(0);
      await expect.poll(() => page.evaluate(() => [...CSS.highlights.keys()].filter(name => name.startsWith("markdown-syntax-")).length)).toBe(0);
    });
  }
});

test.describe("production shared syntax theme identity", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  for (const width of [1543, 390]) {
    for (const kind of ["text", "markdown"] as const) {
    for (const editing of [false, true]) {
    test(`${kind} ${editing ? "edit" : "view"} live colors and browser state at ${width}px`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: 900 });
      const grammarGate = "sambee-e2e-theme-grammar";
      const pendingContexts = new Set<string>();
      page.on("console", message => {
        if (message.text().startsWith(grammarGate)) pendingContexts.add(message.text().slice(grammarGate.length));
      });
      await serveProductionAssets(page, source => source.replace(/\.then\((\w+)=>((?:\(\)=>)?)\1\.javascript\(\)\)/g, `.then(async grammar => {
        const gate = new BroadcastChannel(${JSON.stringify(grammarGate)});
        await new Promise(resolve => {
          gate.onmessage = () => { gate.close(); resolve(); };
          console.debug(${JSON.stringify(grammarGate)} + (typeof document === "undefined" ? "worker" : "window"));
        });
        return $2grammar.javascript();
      })`));
      await page.addInitScript(() => {
        const OriginalWorker = window.Worker;
        const requests: string[] = [];
        const preparations: string[] = [];
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) {
            if (/^sambee:preview-preparation:(?:render-parse|render-prepared-tree|render-transform|collection-walk)$/.test(entry.name)) preparations.push(entry.name);
          }
        }).observe({ entryTypes: ["measure"] });
        Object.assign(window, { themeWorkerRequests: requests, themePreparationStages: preparations });
        window.Worker = class extends OriginalWorker {
          postMessage(message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions) {
            requests.push(`${(message as { type?: string }).type}`);
            if (Array.isArray(transferOrOptions)) super.postMessage(message, transferOrOptions);
            else super.postMessage(message, transferOrOptions);
          }
        };
      });
      const code = Array.from({ length: THEME_STATE_LINE_COUNT }, (_, index) => `const alpha = "hello ${index} ${"wide ".repeat(100)}"; let beta = 1;`).join("\n");
      let themeId = "sambee-light";
      const custom = structuredClone(builtInThemes.find((theme) => theme.id === "sambee-dark")!);
      custom.id = "syntax-alpha";
      custom.name = "Syntax alpha";
      custom.components!.syntax!.keyword = "#c8f5d9bb";
      const themes = [...builtInThemes.filter((theme) => theme.id === "sambee-light" || theme.id === "sambee-dark"), custom];
      const filePath = kind === "text" ? "sample.js" : DEMO_PATH;
      const installThemeRoutes = async () => {
        await page.route("**/api/themes", (route) => fulfillJson(route, {
          site_default_id: "sambee-light",
          themes: [{ id: custom.id, definition: custom, scope: "user", version: 1 }],
        }));
        await mockUnchangedBuild(page);
      };
      await mockMarkdownViewerApi(page, {
        initialMarkdown: kind === "text" ? code : `\`\`\`js\n${code}\n\`\`\``, filePath,
        existingFilePaths: [filePath], themeId: () => themeId, wordWrapEnabled: false,
        accessMode: kind === "text" && !editing ? "read_only" : "read_write",
      });
      await installThemeRoutes();
      await page.goto("/browse/smb/demo");
      const file = page.getByRole("button", { name: filePath, exact: true }).or(page.getByRole("button", { name: `File: ${filePath}`, exact: true }));
      await file.click();
      if (editing && kind === "markdown") await (await viewerCommand(page, "Edit")).click();
      if (kind === "text") await expect(page.getByRole("textbox", { name: "Text editor" })).toHaveAttribute("contenteditable", String(editing));

      const checkThemes = async (surface: Locator, preview: boolean) => {
        const hasSyntax = () => surface.evaluate((element, isPreview) => isPreview
          ? [...CSS.highlights].some(([name, highlight]) => name.endsWith("-keyword") && [...highlight].some((range) => element.contains(range.startContainer)))
          : !!element.querySelector(".sambee-syntax-keyword"), preview);
        await expect.poll(() => pendingContexts.has(preview ? "worker" : "window")).toBe(true);
        expect(await hasSyntax()).toBe(false);
        const searchInput = preview ? page.getByPlaceholder("Search", { exact: true }) : page.getByRole("textbox", { name: "Find", exact: true });
        if (!(await searchInput.isVisible())) await (await viewerCommand(page, "Search")).click();
        await searchInput.fill("const");
        const searchControls = preview ? page.getByRole("button", { name: "Next match", exact: true }).locator("..") : page.getByTestId("code-mirror-find-replace-popover");
        await expect(searchControls.getByText(new RegExp(`^[01] / ${THEME_STATE_LINE_COUNT}$`), { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Next match", exact: true }).click();
        await surface.focus();
        const editable = await surface.getAttribute("contenteditable") === "true";
        if (editable) {
          await surface.press("Control+Home");
          if (kind === "markdown") { await surface.press("ArrowDown"); await surface.press("Home"); }
          for (let index = 0; index < "const".length; index += 1) await surface.press("Shift+ArrowRight");
        }
        await surface.evaluate((element, { preview, editable }) => {
          if (!editable) {
            const range = document.createRange();
            const walker = document.createTreeWalker(element.querySelector(preview ? "code" : ".cm-line")!, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode();
            while (node && !node.textContent!.includes("const")) node = walker.nextNode();
            const from = node!.textContent!.indexOf("const");
            range.setStart(node!, from);
            range.setEnd(node!, from + "const".length);
            window.getSelection()!.removeAllRanges();
            window.getSelection()!.addRange(range);
          }
        }, { preview, editable });
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await surface.evaluate((element, { preview, scroll }) => {
          const scroller = preview ? element.parentElement! : element.closest(".cm-scroller")!;
          scroller.scrollTop = scroll.top;
          let horizontal = preview ? element.querySelector("pre")! : scroller;
          while (horizontal.parentElement && horizontal.scrollWidth <= horizontal.clientWidth) horizontal = horizontal.parentElement;
          horizontal.scrollLeft = scroll.left;
        }, { preview, scroll: THEME_STATE_SCROLL });
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const browserState = () => surface.evaluate((element, preview) => {
          const selection = window.getSelection()!;
          const offset = (node: Node | null, offset: number) => {
            if (!node || !element.contains(node)) return null;
            const range = document.createRange();
            range.selectNodeContents(element);
            range.setEnd(node, offset);
            return range.toString().length;
          };
          const scroller = preview ? element.parentElement! : element.closest(".cm-scroller")!;
          let horizontal = preview ? element.querySelector("pre")! : scroller;
          while (horizontal.parentElement && horizontal.scrollWidth <= horizontal.clientWidth) horizontal = horizontal.parentElement;
          return {
            selected: selection.toString(), anchor: offset(selection.anchorNode, selection.anchorOffset), head: offset(selection.focusNode, selection.focusOffset),
            top: scroller.scrollTop, left: horizontal.scrollLeft,
            active: preview ? [...CSS.highlights].filter(([name]) => name.startsWith("markdown-search-") && name.endsWith("-current")).flatMap(([, ranges]) => [...ranges].map(range => ({ text: range.toString(), from: offset(range.startContainer, range.startOffset), to: offset(range.endContainer, range.endOffset) })))
              : [...element.querySelectorAll(".cm-searchMatch-selected, .sambee-passive-search-match-selected")].map(match => ({ text: match.textContent })),
            requests: [...(window as unknown as { themeWorkerRequests: string[] }).themeWorkerRequests],
            renders: [...(window as unknown as { themePreparationStages: string[] }).themePreparationStages],
          };
        }, preview);
        const initialState = await browserState();
        expect(initialState.selected).toBe("const");
        expect(initialState.top).toBeGreaterThan(0);
        expect(initialState.left).toBeGreaterThan(0);
        expect(initialState.active).toHaveLength(1);
        const rootBeforeGrammar = await surface.elementHandle();
        const textBeforeGrammar = await surface.textContent();
        const previewNode = preview ? await surface.evaluateHandle(element => element.querySelector("code")!.firstChild) : undefined;
        await page.evaluate(channel => {
          const gate = new BroadcastChannel(channel);
          gate.postMessage("release");
          gate.close();
        }, grammarGate);
        await expect.poll(hasSyntax).toBe(true);
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const afterGrammar = await browserState();
        await testInfo.attach("late-grammar-state.json", { body: JSON.stringify({ before: initialState, after: afterGrammar }), contentType: "application/json" });
        expect({ ...afterGrammar, requests: [] }).toEqual({ ...initialState, requests: [] });
        expect(afterGrammar.requests.filter(type => type === "start" || type === "source")).toEqual(initialState.requests.filter(type => type === "start" || type === "source"));
        expect(await surface.evaluate((element, original) => element === original, rootBeforeGrammar)).toBe(true);
        expect(await surface.textContent()).toBe(textBeforeGrammar);
        if (previewNode) {
          expect(await surface.evaluate((element, original) => element.querySelector("code")!.firstChild === original, previewNode)).toBe(true);
          await previewNode.dispose();
        }
        await rootBeforeGrammar?.dispose();
        const settledState = afterGrammar;
        const initialCount = await searchControls.textContent();
        const original = await surface.elementHandle();
        const text = await surface.textContent();
        const selector = preview ? "code" : ".cm-line";
        const node = await surface.evaluateHandle((element, selector) => element.querySelector(selector)!.firstChild, selector);
        const initialWorkers = page.workers();
        for (const theme of themes) {
          themeId = theme.id;
          await page.evaluate(() => window.dispatchEvent(new Event("focus")));
          const expected = theme.components!.syntax!.keyword;
          await expect.poll(() => surface.evaluate((element, { preview, expected }) => {
            const target = preview ? element.querySelector("code")! : [...element.querySelectorAll(".sambee-syntax-keyword")].find(token => !token.closest(".cm-searchMatch, .sambee-passive-search-match") && !token.querySelector(".cm-searchMatch, .sambee-passive-search-match"))!;
            const name = preview ? [...CSS.highlights].find(([name, highlight]) => name.endsWith("-keyword") && [...highlight].some((range) => target.contains(range.startContainer)))?.[0] : undefined;
            const reference = document.createElement("span");
            reference.style.color = expected;
            document.body.append(reference);
            const desired = getComputedStyle(reference).color;
            reference.remove();
            return getComputedStyle(target, name ? `::highlight(${name})` : null).color === desired;
          }, { preview, expected })).toBe(true);
          expect(await browserState()).toEqual(settledState);
          expect(await searchControls.textContent()).toBe(initialCount);
          const contrast = await surface.evaluate((element, preview) => {
            const canvas = document.createElement("canvas");
            canvas.width = canvas.height = 1;
            const context = canvas.getContext("2d", { willReadFrequently: true })!;
            type Rgba = [number, number, number, number];
            const parse = (color: string): Rgba => {
              context.clearRect(0, 0, 1, 1);
              context.fillStyle = color;
              context.fillRect(0, 0, 1, 1);
              const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
              if (red === undefined || green === undefined || blue === undefined || alpha === undefined) throw new Error("Expected one RGBA pixel");
              return [red, green, blue, alpha / 255];
            };
            const over = ([red, green, blue, alpha]: Rgba, [bgRed, bgGreen, bgBlue]: Rgba): Rgba => {
              const blend = (channel: number, behind: number) => channel * alpha + behind * (1 - alpha);
              return [blend(red, bgRed), blend(green, bgGreen), blend(blue, bgBlue), 1];
            };
            const background = (target: Element) => {
              const ancestors: Element[] = [];
              for (let ancestor: Element | null = target; ancestor; ancestor = ancestor.parentElement) ancestors.unshift(ancestor);
              return ancestors.reduce<Rgba>((color, ancestor) => over(parse(getComputedStyle(ancestor).backgroundColor), color), [255, 255, 255, 1]);
            };
            const luminance = ([red, green, blue]: Rgba) => {
              const linear = (value: number) => {
                const channel = value / 255;
                return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
              };
              return linear(red) * 0.2126 + linear(green) * 0.7152 + linear(blue) * 0.0722;
            };
            const ratio = (foreground: Rgba, background: Rgba) => {
              const front = luminance(over(foreground, background));
              const back = luminance(background);
              return (Math.max(front, back) + 0.05) / (Math.min(front, back) + 0.05);
            };
            const target = preview ? element.querySelector("code")! : [...element.querySelectorAll(".sambee-syntax-keyword")].find(token => !token.closest(".cm-searchMatch, .sambee-passive-search-match") && !token.querySelector(".cm-searchMatch, .sambee-passive-search-match"))!;
            const base = background(target);
            const results: { role: string; ratio: number }[] = [];
            const syntaxName = preview ? [...CSS.highlights.keys()].find(name => /^markdown-syntax-\d+-keyword$/.test(name)) : undefined;
            results.push({ role: "keyword", ratio: ratio(parse(getComputedStyle(target, syntaxName ? `::highlight(${syntaxName})` : null).color), base) });
            const searchTargets = preview
              ? [...CSS.highlights.keys()].filter(name => name.startsWith("markdown-search-")).map(name => ({ role: name.endsWith("-current") ? "current-search" : "other-search", target, style: getComputedStyle(target, `::highlight(${name})`) }))
              : [...element.querySelectorAll(".cm-searchMatch, .sambee-passive-search-match")].slice(0, 3).map(match => ({ role: match.className.includes("selected") ? "current-search" : "other-search", target: match, style: getComputedStyle(match) }));
            for (const match of searchTargets) {
              const backdrop = over(parse(match.style.backgroundColor), background(match.target.parentElement!));
              results.push({ role: match.role, ratio: ratio(parse(match.style.color), backdrop) });
            }
            const selected = element.querySelector(".sambee-editor-selection-range");
            const selectionTarget = selected ?? target;
            const selectionStyle = getComputedStyle(selectionTarget, selected ? null : "::selection");
            const selectionBackground = over(parse(selectionStyle.backgroundColor), background(selectionTarget.parentElement!));
            results.push({ role: "selection", ratio: ratio(parse(selectionStyle.color), selectionBackground) });
            return results;
          }, preview);
          await testInfo.attach(`${theme.id}-contrast.json`, { body: JSON.stringify({ kind, editing, width, contrast, state: await browserState() }), contentType: "application/json" });
          for (const sample of contrast) expect(sample.ratio, `${kind}/${preview ? "preview" : "source"}/${theme.id}/${sample.role}`).toBeGreaterThanOrEqual(MIN_TEXT_CONTRAST_RATIO);
          expect(await surface.evaluate((element, original) => element === original, original)).toBe(true);
          expect(await surface.evaluate((element, { node, selector }) => element.querySelector(selector)!.firstChild === node, { node, selector })).toBe(true);
          expect(await surface.textContent()).toBe(text);
          expect(page.workers()).toEqual(initialWorkers);
          expect(await surface.evaluate((element) => {
            const probe = document.createElement("span");
            probe.className = "sambee-syntax-keyword";
            probe.style.setProperty("--sambee-syntax-keyword", "rgb(225, 0, 102)");
            element.parentElement!.append(probe);
            const color = getComputedStyle(probe).color;
            probe.remove();
            return color;
          })).toBe("rgb(225, 0, 102)");
        }
        await node.dispose();
        await original?.dispose();
        if (preview) await page.getByRole("button", { name: "Close search", exact: true }).click();
        else {
          await searchControls.getByRole("button", { name: "Close", exact: true }).click();
          await expect(searchControls).toBeHidden();
        }
      };

      const preview = kind === "markdown" && !editing;
      const surface = preview ? page.locator('[data-markdown-search-root="true"]') : page.getByRole("textbox", { name: kind === "text" ? "Text editor" : "Markdown editor" });
      await checkThemes(surface, preview);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      if (editing && kind === "markdown") {
        await expect(await viewerCommand(page, "Edit")).toBeVisible();
        if (width < 600) await page.keyboard.press("Escape");
        await page.getByRole("button", { name: "Close", exact: true }).click();
      }
      await expect(surface).toHaveCount(0);
      await expect(page).toHaveURL("/browse/smb/demo");
      await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeHidden();
      await expect(file).toBeVisible();
      await expect.poll(() => documentWorkers(page).length).toBe(0);
    });
    }
    }
  }
});

test.describe("production syntax theme dialog", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");

  async function openEditor(page: Page, width: number, mode: "light" | "dark", target: "user" | "site" | "built-in" = "user", isAdmin = true) {
    await page.setViewportSize({ width, height: width < 600 ? 600 : 900 });
    await serveProductionAssets(page);
    const selected: StoredTheme = {
      id: target === "site" ? "dialog-site" : "dialog-personal", scope: target === "site" ? "site" : "user", version: 3,
      definition: { ...editableDefinition(builtInThemes.find(theme => theme.mode === mode)!), name: "Dialog theme" },
    };
    const base = builtInThemes.find(theme => theme.mode === mode)!;
    const selectedId = target === "built-in" ? base.id : selected.id;
    const selectedName = target === "built-in" ? base.name : selected.definition.name;
    const storedThemes: StoredTheme[] = target === "built-in" ? [] : [selected];
    const writes: { method: string; path: string; body: unknown }[] = [];
    const settingsWrites: unknown[] = [];
    let nextFailure: { status: number; detail: string } | undefined;
    await mockMarkdownViewerApi(page, { initialMarkdown: "# Theme dialog fixture", themeId: () => selectedId, userRole: isAdmin ? "admin" : "user" });
    await mockUnchangedBuild(page);
    await page.route("**/api/auth/me/settings", async route => {
      if (route.request().method() !== "PUT") return route.fallback();
      const update = route.request().postDataJSON();
      if (update.field === "appearance.theme_id") settingsWrites.push(update);
      await route.fallback();
    });
    await page.route("**/api/themes**", async route => {
      const request = route.request();
      if (request.method() === "GET") return fulfillJson(route, { site_default_id: "sambee-light", themes: storedThemes });
      const body = request.postDataJSON();
      const path = new URL(request.url()).pathname;
      writes.push({ method: request.method(), path, body });
      if (nextFailure) {
        const failure = nextFailure;
        nextFailure = undefined;
        return fulfillJson(route, { detail: failure.detail }, failure.status);
      }
      if (request.method() === "POST" && path === "/api/themes") {
        const created: StoredTheme = { id: `dialog-copy-${writes.length}`, scope: body.scope, version: 1, definition: body.definition };
        storedThemes.push(created);
        return fulfillJson(route, created);
      }
      if (request.method() !== "PUT" || path !== `/api/themes/${selected.id}`) return fulfillJson(route, { detail: "Unexpected theme write" }, 400);
      selected.definition = body.definition;
      selected.version += 1;
      await fulfillJson(route, selected);
    });
    await page.goto("/browse/smb/demo");
    if (width < 600) await page.getByRole("button", { name: "Open menu", exact: true }).click();
    await page.getByRole("button", { name: "Open settings", exact: true }).click();
    if (width < 600) await page.getByRole("list").getByText("Appearance", { exact: true }).click();
    else await page.getByRole("listbox", { name: "Settings categories", exact: true }).getByText("Appearance", { exact: true }).click();
    const selectedRadio = page.getByText(target === "site" ? "Site themes" : target === "user" ? "Your themes" : "Built-in themes", { exact: true }).locator("..").getByRole("radio", { name: selectedName, exact: true });
    await expect(selectedRadio).toBeChecked();
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    const editor = page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: `Edit ${selectedName} (${target === "user" ? "personal" : target})`, exact: true }) });
    await expect(editor).toBeVisible();
    return { editor, selected, selectedName, selectedRadio, storedThemes, writes, settingsWrites,
      rejectNextWrite: (status: number, detail: string) => { nextFailure = { status, detail }; },
    };
  }

  for (const width of [1543, 390]) {
    for (const mode of ["light", "dark"] as const) {
    for (const target of ["user", "site"] as const) {
      test(`${target === "user" ? "personal" : "site"} ${mode} syntax cancel, validation and versioned save at ${width}px`, async ({ page }) => {
        const { editor, selected, selectedRadio, writes, settingsWrites } = await openEditor(page, width, mode, target, target === "site");
        const original = structuredClone(selected.definition);
        const expandSyntax = () => editor.getByRole("button", { name: "Syntax", exact: true }).click();
        await expandSyntax();
        await editor.getByRole("button", { name: "Choose Keyword color", exact: true }).click();
        await expect(page.locator(".react-colorful__alpha")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(page.locator(".react-colorful__alpha")).toHaveCount(0);
        const keyword = editor.getByRole("textbox", { name: "Keyword", exact: true });
        const punctuation = editor.getByRole("textbox", { name: "Punctuation", exact: true });
        await punctuation.scrollIntoViewIfNeeded();
        await expect(punctuation).toBeInViewport();
        const actions = await Promise.all(["Import", "Export", "Cancel", "Save copy", "Save"].map(async name => {
          const button = editor.getByRole("button", { name, exact: true });
          await expect(button).toBeInViewport();
          return (await button.boundingBox())!;
        }));
        const field = (await punctuation.boundingBox())!;
        expect(field.y + field.height).toBeLessThanOrEqual(Math.min(...actions.map(action => action.y)));
        await keyword.fill("#12345678");
        expect(writes).toEqual([]);
        expect(selected.definition).toEqual(original);
        await editor.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(editor).toHaveCount(0);
        await page.getByRole("button", { name: "Edit", exact: true }).click();
        const name = editor.getByRole("textbox", { name: "Name", exact: true });
        await name.fill(" ");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await expect(name).toBeFocused();
        expect(writes).toEqual([]);
        await name.fill(original.name);
        await expandSyntax();
        await expect(keyword).toHaveValue(original.components!.syntax!.keyword);
        await keyword.fill("#bad");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await expect(keyword).toBeFocused();
        await expect(keyword).toHaveAttribute("aria-invalid", "true");
        expect(writes).toEqual([]);
        await keyword.fill("#12345678");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await expect(editor).toHaveCount(0);
        expect(writes).toEqual([{ method: "PUT", path: `/api/themes/${selected.id}`, body: {
          scope: target, version: 3,
          definition: { ...original, components: { ...original.components, syntax: { ...original.components!.syntax!, keyword: "#12345678" } } },
        } }]);
        expect(settingsWrites).toEqual([]);
        await expect(selectedRadio).toBeChecked();
      });
    }
    }
    for (const target of ["built-in", "site", "user"] as const) {
      for (const isAdmin of [false, true]) {
        test(`${isAdmin ? "admin" : "user"} ${target} syntax permissions and copy at ${width}px`, async ({ page }) => {
          const { editor, selected, selectedRadio, writes, settingsWrites } = await openEditor(page, width, "light", target, isAdmin);
          const original = target === "built-in" ? editableDefinition(builtInThemes[0]!) : structuredClone(selected.definition);
          const writable = target === "user" || (target === "site" && isAdmin);
          if (writable) await expect(editor.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
          else await expect(editor.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
          await editor.getByRole("button", { name: "Syntax", exact: true }).click();
          const keyword = editor.getByRole("textbox", { name: "Keyword", exact: true });
          await keyword.fill("#bad");
          await editor.getByRole("button", { name: "Core", exact: true }).click();
          await editor.getByRole("button", { name: "Save copy", exact: true }).click();
          await expect(page.getByRole("menuitem", { name: "Your themes", exact: true })).toBeVisible();
          if (isAdmin) await expect(page.getByRole("menuitem", { name: "Site themes", exact: true })).toBeVisible();
          else await expect(page.getByRole("menuitem", { name: "Site themes", exact: true })).toHaveCount(0);
          const destination = isAdmin ? "site" : "user";
          await page.getByRole("menuitem", { name: isAdmin ? "Site themes" : "Your themes", exact: true }).click();
          await expect(keyword).toBeFocused();
          await expect(keyword).toHaveAttribute("aria-invalid", "true");
          await expect(editor.getByRole("button", { name: "Syntax", exact: true })).toHaveAttribute("aria-expanded", "true");
          expect(writes).toEqual([]);
          await keyword.fill("#12345678");
          await editor.getByRole("button", { name: "Save copy", exact: true }).click();
          await page.keyboard.press("Escape");
          await expect(editor.getByRole("button", { name: "Save copy", exact: true })).toBeFocused();
          await expect(page.getByRole("menuitem", { name: "Your themes", exact: true })).toHaveCount(0);
          await expect(editor).toBeVisible();
          await editor.getByRole("button", { name: "Save copy", exact: true }).click();
          await page.getByRole("menuitem", { name: isAdmin ? "Site themes" : "Your themes", exact: true }).click();
          await expect(editor).toHaveCount(0);
          const copiedName = target === destination ? `${original.name} (copy)` : original.name;
          expect(writes).toEqual([{ method: "POST", path: "/api/themes", body: {
            scope: destination,
            definition: { ...original, name: copiedName, components: { ...original.components, syntax: { ...original.components!.syntax!, keyword: "#12345678" } } },
          } }]);
          expect(settingsWrites).toEqual([]);
          await expect(selectedRadio).toBeChecked();
          expect(selected.definition.components!.syntax).toEqual(original.components!.syntax);
        });
      }
    }
    for (const status of [403, 409]) {
      test(`${status} save rejection preserves syntax draft at ${width}px`, async ({ page }) => {
        const { editor, selected, writes, settingsWrites, rejectNextWrite } = await openEditor(page, width, "dark", status === 409 ? "site" : "user", status === 409);
        const original = structuredClone(selected);
        const detail = status === 409 ? "Theme changed in another tab. Refresh and try again." : "Theme permission changed. Refresh to check your access.";
        rejectNextWrite(status, detail);
        await editor.getByRole("button", { name: "Syntax", exact: true }).click();
        const keyword = editor.getByRole("textbox", { name: "Keyword", exact: true });
        await keyword.fill("#abcdef80");
        await editor.getByRole("button", { name: "Save", exact: true }).click();
        await expect(editor.getByRole("alert")).toHaveText(detail);
        await expect(keyword).toHaveValue("#ABCDEF80");
        await expect(editor.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
        expect(selected).toEqual(original);
        expect(writes).toEqual([{ method: "PUT", path: `/api/themes/${selected.id}`, body: {
          scope: original.scope, version: original.version,
          definition: { ...original.definition, components: { ...original.definition.components, syntax: { ...original.definition.components!.syntax!, keyword: "#ABCDEF80" } } },
        } }]);
        await editor.getByRole("button", { name: "Cancel", exact: true }).click();
        await expect(editor).toHaveCount(0);
        expect(writes).toHaveLength(1);
        expect(settingsWrites).toEqual([]);
      });
    }
  }
});

interface CiWorkerProbe {
  jobs: { kind: string; terminated: boolean; messages: string[] }[];
  errors: string[];
  held: boolean;
  release: () => void;
}

async function installCiWorkerProbe(page: Page, holdNormalization = false): Promise<void> {
  await page.addInitScript((holdNext) => {
    const probe: CiWorkerProbe = { jobs: [], errors: [], held: false, release: () => {} };
    Object.assign(window, { ciWorkerProbe: probe });
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      private job: CiWorkerProbe["jobs"][number];
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options);
        const path = String(url);
        this.job = { kind: path.includes("markdownCodePreparation.worker") ? "normalization" : path.includes("markdownSyntax.worker") ? "syntax" : path.includes("sourceRegexSearch.worker") ? "regex" : "other", terminated: false, messages: [] };
        probe.jobs.push(this.job);
        this.addEventListener("error", event => probe.errors.push(event.message));
        this.addEventListener("messageerror", () => probe.errors.push("Worker message could not be decoded"));
        this.addEventListener("message", event => {
          this.job.messages.push(event.data?.type);
          if (event.data?.type === "error") probe.errors.push(event.data.message);
          if (holdNext && this.job.kind === "normalization" && event.data?.type === "complete") {
            event.stopImmediatePropagation();
            holdNext = false;
            probe.held = true;
            probe.release = () => {
              probe.held = false;
              this.dispatchEvent(new MessageEvent("message", { data: event.data }));
            };
          }
        });
      }
      terminate() {
        this.job.terminated = true;
        super.terminate();
      }
    };
  }, holdNormalization);
}

const readCiProbe = (page: Page) => page.evaluate(() => {
  const probe = (window as typeof window & { ciWorkerProbe: CiWorkerProbe }).ciWorkerProbe;
  return { jobs: probe.jobs, errors: probe.errors, held: probe.held };
});

test.describe("production CI correctness", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires a normal production build");
  const markdown = "# CI preview\n\n[CI tail](#ci-tail)\n\nA &amp; B and &#x1F680;\n\n```javascript\nconst alpha = 1;\n```\n\n## CI tail\n\nLast paragraph.\n" + " ".repeat(INLINE_MARKDOWN_NORMALIZATION_MAX_UNITS);

  test(CI_WORKSPACE_COPY_CASE, async ({ context, page }) => {
    await serveProductionAssets(context);
    const handleApi = createMarkdownViewerApiHandler({ initialMarkdown: markdown, includeDirectory: true });
    let noConnections = false;
    await context.route("**/api/**", async (route) => {
      switch (new URL(route.request().url()).pathname) {
        case "/api/auth/config":
          return fulfillJson(route, { sign_in_mode: "password_only", oidc: null });
        case "/api/auth/oidc/refresh":
          return fulfillJson(route, { detail: "No OIDC session" }, 401);
        case "/api/auth/token":
          return fulfillJson(route, { access_token: "ci-browser-token", token_type: "bearer", username: "admin", user_id: "user-1" });
        case "/api/connections":
          return noConnections ? fulfillJson(route, []) : handleApi(route);
        case `/api/browse/${DEMO_CONNECTION_ID}/filesystem-search`:
          return route.fulfill({
            contentType: "application/x-ndjson",
            body: [
              { type: "start", version: 1, request_id: "f1b3d56d-6d3e-454d-9456-8c2683e51b69", limits: { max_seconds: 30, max_results: 500 } },
              { type: "terminal", reason: "complete", counts: { matches: 0, scanned_directories: 1, skipped: 0 }, skips: [] },
            ].map((record) => `${JSON.stringify(record)}\n`).join(""),
          });
        default:
          return handleApi(route);
      }
    });

    async function signIn(tab: Page) {
      await tab.getByRole("button", { name: "Later", exact: true }).click();
      await tab.getByRole("textbox", { name: "Username" }).fill("admin");
      await tab.locator('input[type="password"]').fill("123");
      await tab.getByRole("button", { name: "Sign In", exact: true }).click();
    }

    await page.goto("/browse/smb/demo");
    await signIn(page);
    const addTab = (tab: Page, pane: "left" | "right") => tab.getByTestId(`pane-tab-add-${pane}`);
    const tabs = (tab: Page, pane: "left" | "right") => tab.getByTestId(new RegExp(`^pane-tab-item-${pane}-`));
    await page.getByRole("button", { name: "Toggle dual-pane view" }).click();
    await addTab(page, "left").click();
    await addTab(page, "right").click();
    await expect(tabs(page, "left")).toHaveCount(2);
    await expect(tabs(page, "right")).toHaveCount(2);
    const rightList = page.locator('[data-pane-id="right"]').getByTestId("file-list-container");
    await rightList.press("/");
    await page.getByRole("textbox", { name: "Search files and folders" }).fill("report");
    await page.getByRole("textbox", { name: "Search files and folders" }).press("Enter");
    const searchTab = (tab: Page) => tab.getByRole("button", { name: "Search results 1", exact: true });
    await expect(searchTab(page)).toBeVisible();
    const closedKey = "sambee:workspace-tabs:closed-copy-test";
    await page.evaluate((key) => {
      const tabs = ["one", "two", "three"].map((id) => ({ id, kind: "smb", targetId: "demo", path: "" }));
      localStorage.setItem(key, JSON.stringify({
        schemaVersion: 2, userScope: "user-1", updatedAt: Date.now(), paneMode: "single", activePaneId: "left",
        left: { selectedTabId: "one", tabs }, right: null,
      }));
    }, closedKey);
    await rightList.focus();
    const [copy] = await Promise.all([context.waitForEvent("page"), page.keyboard.press("Control+Alt+t")]);
    await expect(copy).toHaveURL(/\/login\?return_path=.*workspace-copy/);
    await signIn(copy);
    await expect(copy).toHaveURL(/\/browse\/smb\/demo\?p2=smb%2Fdemo&active=2$/);
    await expect(tabs(copy, "left")).toHaveCount(2);
    await expect(tabs(copy, "right")).toHaveCount(2);
    await expect(tabs(copy, "left").nth(1)).toHaveAttribute("data-selected", "true");
    await expect(tabs(copy, "right").first()).toHaveAttribute("data-selected", "true");
    await expect(searchTab(copy)).toHaveCount(0);
    expect(await copy.evaluate(() => window.opener)).toBeNull();
    expect(await copy.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? "null")?.left.tabs.length, closedKey)).toBe(3);

    await addTab(copy, "left").click();
    await expect(tabs(copy, "left")).toHaveCount(3);
    await expect(tabs(page, "left")).toHaveCount(2);
    await expect(searchTab(page)).toBeVisible();
    await copy.reload();
    await signIn(copy);
    await expect(tabs(copy, "left")).toHaveCount(3);
    await expect(tabs(copy, "right")).toHaveCount(2);
    await copy.close();

    const fresh = await context.newPage();
    const marker = "sambeeFreshWorkspace";
    await fresh.addInitScript((markerKey) => {
      const workspaceKeys = new Set([markerKey, "sambee:workspace-page-id"]);
      const { getItem, setItem } = Storage.prototype;
      Storage.prototype.getItem = function (key) {
        if (this === sessionStorage && workspaceKeys.has(key)) throw new DOMException("Storage unavailable", "SecurityError");
        return getItem.call(this, key);
      };
      Storage.prototype.setItem = function (key, value) {
        if (this === sessionStorage && workspaceKeys.has(key)) throw new DOMException("Storage unavailable", "SecurityError");
        return setItem.call(this, key, value);
      };
    }, marker);
    const freshMarker = () => fresh.evaluate((key) => history.state?.[key], marker);
    noConnections = true;
    await fresh.goto(`/browse?workspace-copy=${crypto.randomUUID()}`);
    await signIn(fresh);
    await expect(fresh).toHaveURL(/\/browse$/);
    await expect(fresh.getByText(/Sambee could not restore the copy/)).toBeVisible();
    await expect(fresh.getByText("Welcome to Sambee!", { exact: true })).toBeVisible();
    await expect.poll(freshMarker).toMatchObject({ userScope: "user-1", pageId: expect.any(String) });
    expect(await fresh.evaluate((key) => history.state?.usr?.[key], marker)).toBeUndefined();

    noConnections = false;
    await fresh.reload();
    await signIn(fresh);
    await expect(tabs(fresh, "left")).toHaveCount(1);
    await expect.poll(async () => (await freshMarker()) ?? null).toBeNull();
    await fresh.getByRole("button", { name: `Folder: ${DEMO_DIRECTORY}`, exact: true }).dblclick();
    await expect(fresh).toHaveURL(new RegExp(`/browse/smb/demo/${DEMO_DIRECTORY}`));
    expect((await freshMarker()) ?? null).toBeNull();
    await fresh.close();
  });

  for (const kind of CI_SOURCE_EDITORS) {
    for (const width of CI_BROWSER_WIDTHS) {
      test(sourceEditorScrollCaseTitle(kind, width), async ({ page }) => {
        await page.setViewportSize({ width, height: 900 });
        const filePath = kind === "Text" ? "notes.txt" : DEMO_PATH;
        const line = LONG_UNWRAPPED_LINE.trimEnd();
        await serveProductionAssets(page);
        await mockMarkdownViewerApi(page, { initialMarkdown: line, filePath, wordWrapEnabled: false });
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: `File: ${filePath}`, exact: true }).click();
        if (kind === "Markdown") await enterMarkdownEditMode(page);

        const editor = page.getByRole("textbox", { name: `${kind} editor`, exact: true });
        await expect(editor).toHaveAttribute("contenteditable", "true");
        await expect(editor).not.toHaveClass(/cm-lineWrapping/);
        await editor.focus();
        await page.keyboard.press("Home");
        await expect.poll(async () => (await readSourceEditorScroll(editor)).head).toBe(0);
        const start = await readSourceEditorScroll(editor);
        expect(start.scrollRange, "The source scroller must have horizontal overflow").toBeGreaterThan(0);

        const arrowCount = 12;
        await page.mouse.click(start.visibleRight - 56, start.caretY);
        const beforeArrows = await readSourceEditorScroll(editor);
        expect(beforeArrows.head).toBeGreaterThan(0);
        expect(beforeArrows.scrollLeft).toBe(start.scrollLeft);
        for (let step = 0; step < arrowCount; step++) await page.keyboard.press("ArrowRight");

        const expectCaretAt = async (head: number, didScroll: (left: number) => boolean) => {
          await expect.poll(async () => {
            const state = await readSourceEditorScroll(editor);
            return {
              head: state.head,
              caretVisible: state.caretVisible,
              ancestorScroll: state.ancestorScroll,
              didScroll: didScroll(state.scrollLeft),
            };
          }).toEqual({ head, caretVisible: true, ancestorScroll: start.ancestorScroll, didScroll: true });
        };
        await expectCaretAt(beforeArrows.head + arrowCount, (left) => left > start.scrollLeft);

        await page.keyboard.press("End");
        await expectCaretAt(line.length, (left) => left > start.scrollLeft);
        await page.keyboard.press("Home");
        await expectCaretAt(0, (left) => left === start.scrollLeft);

        await page.keyboard.press("End");
        await expectCaretAt(line.length, (left) => left > start.scrollLeft);
        const beforeTyping = await readSourceEditorScroll(editor);
        const suffix = " appended";
        await page.keyboard.insertText(suffix);
        await expectCaretAt(line.length + suffix.length, (left) => left > beforeTyping.scrollLeft);
      });
    }
  }

  for (const mode of CI_MARKDOWN_PRINT_MODES) {
    test(markdownPrintCaseTitle(mode), async ({ page }, testInfo) => {
      const initialMarkdown = "# Print links\n\n[**External** `code`](https://example.org/print) [Relative](child.md) [Heading](#target) [Rejected](javascript:void)\n\n## Target";
      await serveProductionAssets(page);
      await mockMarkdownViewerApi(page, { initialMarkdown, themeId: () => `sambee-${mode}` });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }).click();
      const root = page.locator('[data-markdown-search-root="true"]');
      const external = root.getByRole("link", { name: "External code", exact: true });
      const rejected = root.getByText("Rejected", { exact: true });

      await expect(external).toHaveCSS("text-decoration-line", "none");
      await page.emulateMedia({ media: "print" });
      for (const link of [external, root.getByRole("link", { name: "Relative", exact: true }), root.getByRole("link", { name: "Heading", exact: true })]) {
        await expect(link).toHaveCSS("color", "rgb(194, 68, 0)");
        await expect(link).toHaveCSS("text-decoration-line", "underline");
      }
      await expect(external.locator("strong")).toHaveCSS("color", "rgb(194, 68, 0)");
      await expect(external.locator("code")).toHaveCSS("color", "rgb(194, 68, 0)");
      await expect(rejected).not.toHaveAttribute("href");
      await expect(rejected).toHaveCSS("color", "rgb(0, 0, 0)");
      await expect(rejected).toHaveCSS("text-decoration-line", "none");

      if (testInfo.project.name === "chromium") {
        const pdf = await page.pdf({ printBackground: false });
        await testInfo.attach(`print-links-${mode}.pdf`, { body: pdf, contentType: "application/pdf" });
      }
      await page.emulateMedia({ media: "screen" });
      await expect(external).toHaveCSS("text-decoration-line", "none");
    });
  }

  for (const width of [1543, 390]) {
    for (const scenario of ["real workers", "native contracts", "edit and save", "cancel and reopen"] as const) {
      test(`CI ${scenario} at ${width}px`, async ({ browser }) => {
        const original = scenario === "edit and save" ? "one=1 two=2\n" : markdown;
        const proxy = await createCacheableViewerProxy({ initialMarkdown: original, existingFilePaths: [DEMO_PATH], wordWrapEnabled: false });
        let context: BrowserContext | undefined;
        try {
          context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("pageerror", error => errors.push(error.message));
          page.on("response", response => { if (new URL(response.url()).origin === CACHE_PROOF_ORIGIN && response.status() >= 400) errors.push(`${response.status()} ${response.url()}`); });
          await installCiWorkerProbe(page, scenario === "cancel and reopen");
          await page.goto("/browse/smb/demo");
          await page.getByRole("button", { name: "Later", exact: true }).click();
          const file = page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }));
          await file.click();
          const root = page.locator('[data-markdown-search-root="true"]');

          if (scenario === "cancel and reopen") {
            await expect.poll(async () => (await readCiProbe(page)).held).toBe(true);
            await page.getByRole("button", { name: "Close", exact: true }).click();
            await expect.poll(() => documentWorkers(page).length).toBe(0);
            await page.evaluate(() => (window as typeof window & { ciWorkerProbe: CiWorkerProbe }).ciWorkerProbe.release());
            await expect(root).toHaveCount(0);
            await file.click();
          }

          await expect(root).toBeVisible();
          if (scenario !== "edit and save") {
            await expect(root.locator("p").nth(1)).toHaveText("A & B and \u{1F680}");
            await expect(root.locator("pre code")).toHaveText("const alpha = 1;\n");
            await expect.poll(async () => (await readCiProbe(page)).jobs.some(job => job.kind === "syntax" && job.messages.includes("ranges") && job.messages.includes("complete"))).toBe(true);
            expect((await readCiProbe(page)).jobs.some(job => job.kind === "normalization" && job.messages.includes("normalized-source") && job.messages.includes("tree-chunk") && job.messages.includes("complete"))).toBe(true);
          }

          if (scenario === "native contracts") {
            const viewport = root.locator("..");
            await expect(viewport).toBeFocused();
            await page.keyboard.press("Tab");
            await expect(root.getByRole("link", { name: "CI tail", exact: true })).toBeFocused();
            await page.keyboard.press("Enter");
            await expect(root.getByRole("heading", { name: "CI tail", exact: true })).toHaveAttribute("id", "sambee-markdown-ci-tail");
            await viewport.focus();
            await page.keyboard.press("Control+a");
            const selected = await page.evaluate(() => window.getSelection()?.toString() ?? "");
            expect(selected).toContain("const alpha = 1;");
            expect(selected).toContain("Last paragraph.");
            expect(await root.ariaSnapshot()).toContain('heading "CI preview" [level=1]');
            await (await viewerCommand(page, "Search")).click();
            await page.getByPlaceholder("Search", { exact: true }).fill("alpha");
            await expect(page.getByText("1 / 1", { exact: true })).toBeVisible();
          }

          if (scenario === "edit and save") {
            await enterMarkdownEditMode(page);
            const editor = page.getByRole("textbox", { name: "Markdown editor" });
            await editor.click();
            await page.keyboard.press("Control+h");
            const controls = page.getByRole("search");
            await controls.getByRole("button", { name: "Use regular expression", exact: true }).click();
            await controls.getByRole("textbox", { name: "Find", exact: true }).fill("(one|two)=(\\d)");
            await controls.getByRole("textbox", { name: "Replace", exact: true }).fill("$2:$1");
            await expect(controls.getByText("0 / 2", { exact: true })).toBeVisible();
            await page.mouse.move(0, 0);
            await expect(page.getByRole("tooltip")).toHaveCount(0);
            await controls.getByRole("button", { name: "Replace all", exact: true }).click();
            await expect(editor).toContainText("1:one 2:two");
            await controls.getByRole("button", { name: "Close", exact: true }).click();
            await editor.focus();
            await page.keyboard.press("Control+z");
            await expect(editor).toContainText("one=1 two=2");
            await page.keyboard.press("Control+Shift+Z");
            await expect(editor).toContainText("1:one 2:two");
            await page.getByRole("button", { name: "Save", exact: true }).click();
            await expect.poll(() => proxy.uploads.length).toBe(1);
            expect(await readUploadedFile(proxy.uploads)).toBe("1:one 2:two\n");
            expect((await readCiProbe(page)).jobs.some(job => job.kind === "regex" && job.messages.includes("complete"))).toBe(true);
            await page.getByRole("button", { name: "Close", exact: true }).click();
            await expect(editor).toHaveCount(0);
          }

          await page.getByRole("button", { name: "Close", exact: true }).click();
          await expect(root).toHaveCount(0);
          await expect.poll(() => documentWorkers(page).length).toBe(0);
          expect((await readCiProbe(page)).errors).toEqual([]);
          expect(errors).toEqual([]);
          expect(proxy.errors).toEqual([]);
        } finally {
          try {
            await context?.close();
          } finally {
            await proxy.close();
          }
        }
      });
    }
  }
});

test.describe("development Markdown worker", () => {
  test.skip(process.env.SAMBEE_E2E_DEVELOPMENT !== "1", "Requires the development server and approved demo route");
  test("renders small notes without starting a normalization worker", async ({ page }, testInfo) => {
    const workers: string[] = [];
    const errors: string[] = [];
    page.on("worker", worker => workers.push(worker.url()));
    page.on("pageerror", error => errors.push(error.message));
    await mockMarkdownViewerApi(page, { initialMarkdown: "# Small note\n\nA **formatted** note.\n\n| Column |\n| --- |\n| first<br>second |\n", existingFilePaths: [DEMO_PATH] });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button").filter({ has: page.getByText(DEMO_PATH, { exact: true }) }).click();
    const root = page.locator('[data-markdown-search-root="true"]');
    await expect(root.getByRole("heading", { name: "Small note" })).toBeVisible();
    await expect(root.locator("strong")).toHaveText("formatted");
    await expect(root.locator("td br")).toHaveCount(1);
    expect(workers.filter(url => url.includes("markdownCodePreparation.worker"))).toEqual([]);
    const normalization = await page.evaluate(() => performance.getEntriesByName("sambee:preview-preparation:load-normalization-elapsed").map(entry => entry.duration));
    expect(normalization).toHaveLength(1);
    await testInfo.attach("small-note-normalization-ms", { body: JSON.stringify(normalization), contentType: "application/json" });
    await page.getByTitle("Close (Esc)", { exact: true }).click();
    await expect(root).toHaveCount(0);
    expect(errors).toEqual([]);
  });

  test("normalizes and renders entity text without DOM globals in the worker", async ({ page }) => {
    const errors: string[] = [];
    const workers: string[] = [];
    page.on("worker", worker => workers.push(worker.url()));
    page.on("pageerror", (error) => errors.push(error.message));
    await page.addLocatorHandler(page.getByRole("dialog", { name: "Update available" }), async (dialog) => {
      await dialog.getByRole("button", { name: "Later", exact: true }).click();
    });
    const markdown = `# Preview\n\nA &amp; B and &#x1F680;\n\n\`\`\`js\nconst alpha = 1;\n\`\`\`\n${" ".repeat(INLINE_MARKDOWN_NORMALIZATION_MAX_UNITS)}`;
    await mockMarkdownViewerApi(page, { initialMarkdown: markdown, existingFilePaths: [DEMO_PATH] });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button").filter({ has: page.getByText(DEMO_PATH, { exact: true }) }).click();
    const root = page.locator('[data-markdown-search-root="true"]');
    await expect(root.getByRole("heading", { name: "Preview" })).toBeVisible();
    await expect(root.locator("p")).toHaveText("A & B and 🚀");
    await expect(root.locator("pre code")).toHaveText("const alpha = 1;\n");
    expect(workers.some(url => url.includes("markdownCodePreparation.worker"))).toBe(true);
    await expect(page.getByRole("alert").filter({ hasText: "Server is busy" })).toHaveCount(0);
    expect(errors).toEqual([]);
  });
});

test.describe("production source regex containment", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  for (const width of [1543, 390]) {
    test(`native commands and stalled workers at ${width}px`, async ({ page }, testInfo) => {
      test.setTimeout(60_000);
      await page.setViewportSize({ width, height: 900 });
      await serveProductionAssets(page);
      await page.addInitScript(() => {
        const OriginalWorker = window.Worker;
        const state = { stall: "", observed: "", live: 0, requests: [] as string[], created: 0, sources: 0, navigations: 0, holdNavigation: false, held: false, release: null as (() => void) | null };
        Object.assign(window, { sourceRegexProbe: state });
        window.Worker = class extends OriginalWorker {
          private owned = false;
          constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            this.owned = String(url).includes("sourceRegexSearch.worker");
            if (this.owned) {
              state.live += 1;
              state.created += 1;
              this.addEventListener("message", (event) => {
                if (!state.holdNavigation || event.data.type !== "complete") return;
                event.stopImmediatePropagation();
                state.holdNavigation = false;
                state.held = true;
                state.release = () => {
                  state.held = false;
                  state.release = null;
                  this.dispatchEvent(new MessageEvent("message", { data: event.data }));
                };
              });
            }
          }
          postMessage(message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions) {
            const request = message as { type?: string; operation?: string; query?: { search: string } };
            if (this.owned && request.type === "source") state.sources += 1;
            if (this.owned && request.type === "navigate") state.navigations += 1;
            if (this.owned && request.type === "start") {
              state.requests.push(request.operation!);
              if (request.operation === state.stall) {
                state.observed = state.stall;
                state.stall = "";
                request.query!.search = "(a+)+$";
              }
            }
            if (Array.isArray(transferOrOptions)) super.postMessage(message, transferOrOptions);
            else super.postMessage(message, transferOrOptions);
          }
          terminate() {
            if (this.owned) { state.live -= 1; this.owned = false; }
            super.terminate();
          }
        };
      });
      const original = `one=1 two=2\n\n${"a".repeat(128)}!`;
      await mockMarkdownViewerApi(page, { initialMarkdown: original, existingFilePaths: [DEMO_PATH] });
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await (width < 600 ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }) : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
      await (await viewerCommand(page, "Edit")).click();
      const editor = page.getByRole("textbox", { name: "Markdown editor" });
      await expect(editor).toHaveAttribute("contenteditable", "true");
      await editor.focus();
      await page.keyboard.press("Control+h");
      const controls = page.getByTestId("code-mirror-find-replace-popover");
      const find = controls.getByRole("textbox", { name: "Find", exact: true });
      const replace = controls.getByRole("textbox", { name: "Replace", exact: true });
      await controls.getByRole("button", { name: "Use regular expression", exact: true }).click();
      await find.fill("(one|two)=(\\d)");
      await expect(controls.getByText("0 / 2", { exact: true })).toBeVisible();
      await controls.getByRole("button", { name: "Next match", exact: true }).click();
      await expect(controls.getByText("1 / 2", { exact: true })).toBeVisible();
      await controls.getByRole("button", { name: "Next match", exact: true }).click();
      await expect(controls.getByText("2 / 2", { exact: true })).toBeVisible();
      await controls.getByRole("button", { name: "Previous match", exact: true }).click();
      await expect(controls.getByText("1 / 2", { exact: true })).toBeVisible();
      const beforeBurst = await page.evaluate(() => {
        const state = (window as unknown as { sourceRegexProbe: { holdNavigation: boolean; created: number; sources: number; navigations: number } }).sourceRegexProbe;
        state.holdNavigation = true;
        return { created: state.created, sources: state.sources, navigations: state.navigations };
      });
      await controls.getByRole("button", { name: "Next match", exact: true }).click();
      await expect.poll(() => page.evaluate(() => (window as unknown as { sourceRegexProbe: { held: boolean } }).sourceRegexProbe.held)).toBe(true);
      await controls.getByRole("button", { name: "Next match", exact: true }).click();
      await controls.getByRole("button", { name: "Previous match", exact: true }).click();
      await controls.getByRole("button", { name: "Next match", exact: true }).click();
      await page.evaluate(() => (window as unknown as { sourceRegexProbe: { release: (() => void) | null } }).sourceRegexProbe.release!());
      await expect.poll(() => page.evaluate(() => {
        const { live, created, sources, navigations } = (window as unknown as { sourceRegexProbe: { live: number; created: number; sources: number; navigations: number } }).sourceRegexProbe;
        return { live, created, sources, navigations };
      })).toEqual({ live: 0, created: beforeBurst.created + 1, sources: beforeBurst.sources + 1, navigations: beforeBurst.navigations + 3 });
      await expect(controls.getByText("1 / 2", { exact: true })).toBeVisible();
      await replace.fill("$2:$1");
      await expect(controls.getByText("1 / 2", { exact: true })).toBeVisible();
      await controls.getByRole("button", { name: "Replace current match", exact: true }).click();
      await expect(editor).toContainText("1:one two=2");
      await expect(controls.getByText("1 / 1", { exact: true })).toBeVisible();
      await controls.getByRole("button", { name: "Replace all", exact: true }).click();
      await expect(editor).toContainText("1:one 2:two");
      await editor.focus();
      await page.keyboard.press("Control+z");
      await expect(editor).toContainText("1:one two=2");
      await find.fill("a+");
      await expect(controls.getByText(/^[01] \/ 1$/)).toBeVisible();
      const measurements: { operation: string; keyboardMs: number }[] = [];
      for (const operation of ["count", "next", "previous", "replace-one", "replace-all"]) {
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        await page.evaluate((operation) => {
          const state = (window as unknown as { sourceRegexProbe: { stall: string; observed: string } }).sourceRegexProbe;
          state.stall = operation; state.observed = "";
        }, operation);
        if (operation === "count") await find.fill("a{1,}");
        else await controls.getByRole("button", { name: { next: "Next match", previous: "Previous match", "replace-one": "Replace current match", "replace-all": "Replace all" }[operation]!, exact: true }).click();
        await expect.poll(() => page.evaluate(() => (window as unknown as { sourceRegexProbe: { observed: string } }).sourceRegexProbe.observed)).toBe(operation);
        await find.focus();
        const before = await find.evaluate((element: HTMLInputElement) => { element.setSelectionRange(element.value.length, element.value.length); return element.selectionStart; });
        const start = Date.now();
        await find.press("ArrowLeft");
        expect(await find.evaluate((element: HTMLInputElement) => element.selectionStart)).toBe(before! - 1);
        measurements.push({ operation, keyboardMs: Date.now() - start });
        await expect(controls.getByText("Loading...", { exact: true })).toBeVisible();
        await expect(controls.getByRole("alert")).toContainText("timed out");
        await expect(editor).toContainText("1:one two=2");
        await find.fill("a");
        await expect(controls.getByText(/^[0-9]+ \/ 128$/)).toBeVisible();
        await find.fill("a+");
        await expect(controls.getByText(/^[01] \/ 1$/)).toBeVisible();
      }
      await find.fill("(a+)+$");
      await expect(controls.getByText("Loading...", { exact: true })).toBeVisible();
      await find.press("ArrowLeft");
      await expect(controls.getByRole("alert")).toContainText("timed out");
      await find.fill("a+");
      await expect(controls.getByText(/^[01] \/ 1$/)).toBeVisible();
      await expect.poll(() => page.evaluate(() => (window as unknown as { sourceRegexProbe: { live: number } }).sourceRegexProbe.live)).toBe(0);
      const commit = await page.evaluate(() => performance.getEntriesByName("sambee:source-search:commit").map((entry) => ({ duration: entry.duration, detail: (entry as PerformanceMeasure).detail })));
      await testInfo.attach("source-regex-containment.json", { body: JSON.stringify({ width, measurements, commit, note: "Real viewer worker termination/restart and keyboard servicing; small-document commit samples, not large replace-all or hardware input-to-paint acceptance." }, null, 2), contentType: "application/json" });
    });
  }
});

test("Markdown viewer API fixtures preserve transfer-stream request handling", async ({ page }) => {
  let receivedBody: string | undefined;
  await mockMarkdownViewerApi(page, {
    initialMarkdown: "hello",
    onTransferStream: async route => {
      const request = route.request();
      expect(await request.headerValue("content-type")).toBe("application/octet-stream");
      receivedBody = request.postDataBuffer()?.toString("utf8");
      await fulfillJson(route, { status: "completed" });
    },
  });
  await page.goto("http://localhost:3000/browse/smb/demo");
  const result = await page.evaluate(async connectionId => {
    const response = await fetch(`/api/browse/${connectionId}/transfer-stream?path=fixture.txt`, {
      method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "fixture body",
    });
    return { status: response.status, body: await response.json() };
  }, DEMO_CONNECTION_ID);
  expect(receivedBody).toBe("fixture body");
  expect(result).toEqual({ status: 200, body: { status: "completed" } });
});

test.describe("production syntax readiness", { tag: PERFORMANCE_TAG }, () => {
  const enforceBudgets = process.env.SAMBEE_E2E_BUDGETS === "1";
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  test.beforeAll(() => {
    if (process.env.SAMBEE_E2E_MEMORY === "1" || process.env.SAMBEE_E2E_TRACE === "1") throw new Error("Readiness acceptance must run without forced GC or diagnostic tracing.");
  });
  for (const width of [1543, 390]) {
    for (const fixture of SYNTAX_PUBLICATION_FIXTURES) {
    test(`unheld ${fixture.name} readiness at ${width}px`, async ({ page: defaultPage, browser }, testInfo) => {
      const longLine = fixture.name === "long-line";
      const line = longLine ? "let x=1; " : "let x=1;\n";
      const text = `${line.repeat(fixture.lines)}${longLine ? "\n" : ""}`;
      const markdown = Array.from({ length: fixture.blocks }, () => `\`\`\`js\n${text}\`\`\``).join("\n\n");
      const cacheProxy = process.env.SAMBEE_E2E_HTTP_CACHE === "1" ? await createCacheableViewerProxy({ initialMarkdown: markdown }) : undefined;
      let cacheContext: BrowserContext | undefined;
      try {
      cacheContext = cacheProxy ? await browser.newContext({ proxy: { server: cacheProxy.url, bypass: "<-loopback>" }, serviceWorkers: "block" }) : undefined;
      const page = cacheContext ? await cacheContext.newPage() : defaultPage;
      await page.setViewportSize({ width, height: 900 });
      if (!cacheProxy) await serveProductionAssets(page);
      await page.addInitScript(({ line, text: expectedText, lines, blocks, longLine, filename, phone }) => {
        const metrics: Record<string, number> = {};
        const outcomes: { block: number; reason?: string }[] = [];
        const syntaxWorkerUrls: string[] = [];
        let openedAt: number | undefined;
        let firstBlockPreparedAt: number | undefined;
        let preparedAt: number | undefined;
        let expected: { from: number; to: number; category: string }[] | undefined;
        const scheduled = new Set<string>();
        const afterFrames = (metric: string) => {
          if (scheduled.has(metric)) return;
          scheduled.add(metric);
          requestAnimationFrame(() => requestAnimationFrame(() => {
            metrics[metric] = performance.now() - openedAt!;
          }));
        };
        document.addEventListener("click", (event) => {
          const button = event.target instanceof Element ? event.target.closest("button") : null;
          if (!(button?.getAttribute("aria-label") === `File: ${filename}` || button?.textContent?.trim() === filename)) return;
          for (const key of Object.keys(metrics)) delete metrics[key];
          outcomes.length = 0;
          scheduled.clear();
          expected = undefined;
          firstBlockPreparedAt = undefined;
          preparedAt = undefined;
          openedAt = performance.now();
          const inspect = () => {
            const root = document.querySelector<HTMLElement>('[data-markdown-search-root="true"]');
            const codes = root?.querySelectorAll("pre > code");
            const code = codes?.[0];
            const search = document.querySelector<HTMLButtonElement>('button[aria-label="Search"]');
            const searchReady = phone || (search && !search.disabled);
            if (code && codes?.length === blocks && [...codes].every(element => element.textContent === expectedText) && searchReady) {
              afterFrames("firstUsableText");
              if (!expected) {
                expected = [];
                const bounds = root!.parentElement!.getBoundingClientRect();
                const preBounds = code.closest("pre")!.getBoundingClientRect();
                const left = Math.max(bounds.left, preBounds.left);
                const right = Math.min(bounds.right, preBounds.right);
                const node = code.firstChild!;
                const tokens = [[0, 3, "keyword"], [4, 5, "identifier"], [5, 6, "operator"], [6, 7, "number"], [7, 8, "punctuation"]] as const;
                for (let index = 0; index < lines; index += 1) {
                  const from = index * line.length;
                  const range = new Range();
                  range.setStart(node, from);
                  range.setEnd(node, from + line.length - 1);
                  const rect = range.getBoundingClientRect();
                  if (rect.top >= bounds.bottom) break;
                  if (longLine && rect.left >= right) break;
                  if (rect.top < bounds.top || rect.bottom > bounds.bottom) continue;
                  for (const [start, end, category] of tokens) {
                    if (!longLine) {
                      expected.push({ from: from + start, to: from + end, category });
                      continue;
                    }
                    for (let offset = from + start; offset < from + end; offset += 1) {
                      range.setStart(node, offset);
                      range.setEnd(node, offset + 1);
                      const character = range.getBoundingClientRect();
                      if (character.left >= left && character.right <= right) expected.push({ from: offset, to: offset + 1, category });
                    }
                  }
                }
              }
              const published = new Map<string, Range[]>();
              for (const [name, ranges] of CSS.highlights) {
                const match = /^markdown-syntax-\d+-(.+)$/.exec(name);
                const category = match?.[1];
                if (category) published.set(category, [...ranges] as Range[]);
              }
              const completeWindow = expected.length > 0 && expected.every(token => (published.get(token.category) ?? []).some(range =>
                range.startContainer === code.firstChild && range.endContainer === code.firstChild && range.startOffset <= token.from && range.endOffset >= token.to));
              if (completeWindow) {
                afterFrames("firstVisibleSyntax");
                if (outcomes.length === blocks) afterFrames("fullSyntaxPreparation");
              }
            }
            if (Object.keys(metrics).length < 3) requestAnimationFrame(inspect);
          };
          requestAnimationFrame(inspect);
        }, true);
        const OriginalWorker = window.Worker;
        window.Worker = class extends OriginalWorker {
          constructor(url: string | URL, options?: WorkerOptions) {
            super(url, options);
            if (String(url).includes("markdownSyntax.worker")) {
              syntaxWorkerUrls.push(String(url));
              this.addEventListener("message", (event) => {
              const response = event.data as { type?: string; block: number; reason?: string };
              if (response.type === "complete") {
                outcomes.push({ block: response.block, reason: response.reason });
                firstBlockPreparedAt ??= performance.now();
                preparedAt = performance.now();
              }
              });
            }
          }
        };
        Object.assign(window, { syntaxReadiness: () => ({ metrics, outcomes, syntaxWorkerUrls: [...syntaxWorkerUrls], expectedVisibleTokens: expected?.length ?? 0, workerFirstBlockMs: firstBlockPreparedAt === undefined || openedAt === undefined ? null : firstBlockPreparedAt - openedAt, workerResultsMs: preparedAt === undefined || openedAt === undefined ? null : preparedAt - openedAt }) });
      }, { line, text, lines: fixture.lines, blocks: fixture.blocks, longLine, filename: DEMO_PATH, phone: width < 600 });
      if (!cacheProxy) await mockMarkdownViewerApi(page, { initialMarkdown: markdown });
      await page.goto("http://localhost:3000/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      let coldSyntaxRequests: string[] = [];
      for (const cycle of cacheProxy ? [0, 1] : [0]) {
      const beforeOpen = cacheProxy?.requests.length ?? 0;
      await (width < 600 ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }) : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
      const sample = () => page.evaluate(() => (window as unknown as { syntaxReadiness: () => { metrics: Record<string, number>; outcomes: { block: number; reason?: string }[]; syntaxWorkerUrls: string[]; expectedVisibleTokens: number; workerFirstBlockMs: number | null; workerResultsMs: number | null } }).syntaxReadiness());
      await expect.poll(async () => Object.keys((await sample()).metrics).length).toBe(3);
      const report = await sample();
      const budget = evaluateViewerReadinessBudgets(report.metrics);
      const networkAssets = cacheProxy?.requests.slice(beforeOpen).filter(path => path.endsWith(".js")) ?? [];
      if (cacheProxy && cycle === 0) coldSyntaxRequests = networkAssets;
      expect(report.expectedVisibleTokens).toBeGreaterThan(0);
      expect(report.outcomes).toEqual(Array.from({ length: fixture.blocks }, (_, block) => ({ block, reason: undefined })));
      expect(Object.values(report.metrics).every(value => Number.isFinite(value) && value >= 0)).toBe(true);
      const root = page.locator('[data-markdown-search-root="true"]');
      expect(await root.locator("pre > code").evaluateAll((elements, expected) => elements.every(element => element.textContent === expected), text)).toBe(true);
      expect(await root.locator("pre > code").first().evaluate(element => {
        const range = new Range();
        range.setStart(element.firstChild!, 0);
        range.setEnd(element.firstChild!, 8);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        return window.getSelection()?.toString();
      })).toBe(line.trimEnd());
      await (await viewerCommand(page, "Search")).click();
      await page.getByPlaceholder("Search", { exact: true }).fill("let x");
      await expect(page.getByRole("button", { name: "Next match", exact: true }).locator("..").getByText(`1 / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
      await testInfo.attach("syntax-readiness.json", { body: JSON.stringify({ fixture: fixture.name, width, engine: testInfo.project.name, trial: testInfo.repeatEachIndex, surface: "markdown-preview", cacheState: cacheProxy ? cycle === 0 ? "cold" : "warm-http-fresh-workers" : "routed-no-cache", ...report, budget, enforced: enforceBudgets, networkAssets, coldSyntaxRequests, cacheCondition: cacheProxy ? cycle === 0 ? "Fresh context and fresh syntax worker; ordinary HTTP with an initially empty browser cache, no preloading or request routing." : "Same page after close and zero live workers; fresh syntax worker with browser HTTP cache populated only by the measured first open." : "Fresh context and worker; routed assets disable normal HTTP caching. No cold/warm-cache acceptance claim.", scope: "Unheld file-open through exact text/control readiness and initial visible token coverage plus two frames. Functional selection/search follow timing, not hardware input/paint. Approved readiness limits enforced; no resource or full-rollout acceptance." }, null, 2), contentType: "application/json" });
      await page.getByRole("button", { name: "Close", exact: true }).click();
      await expect(root).toHaveCount(0);
      await expect.poll(() => documentWorkers(page).length).toBe(0);
      await expect.poll(() => page.evaluate(() => [...CSS.highlights.keys()].filter(name => name.startsWith("markdown-syntax-")).length)).toBe(0);
      if (enforceBudgets) expect.soft(budget.status, JSON.stringify({ cacheState: cacheProxy ? cycle === 0 ? "cold" : "warm-http-fresh-workers" : "routed-no-cache", failures: budget.metrics.filter(metric => metric.status !== "pass") })).toBe("pass");
      expect(report.syntaxWorkerUrls).toHaveLength(cycle + 1);
      if (cacheProxy) {
        expect(cacheProxy.errors).toEqual([]);
        if (cycle === 0) {
          const syntaxWorkerUrl = onlyEntry(report.syntaxWorkerUrls, "cold syntax worker URL");
          expect(coldSyntaxRequests).toContain(new URL(syntaxWorkerUrl).pathname);
          expect(coldSyntaxRequests.length).toBeGreaterThan(1);
        } else {
          expect(report.syntaxWorkerUrls[1]).toBe(report.syntaxWorkerUrls[0]);
          expect(networkAssets.filter(path => coldSyntaxRequests.includes(path))).toEqual([]);
        }
      }
      }
      } finally {
        try { await cacheContext?.close(); } finally { await cacheProxy?.close(); }
      }
    });
    }
  }
});

test.describe("production native Markdown constraints", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  const lineCount = 120;
  const longLine = `const nativeLongLine = "${"horizontal native content ".repeat(240)}NATIVE_LONG_END";`;
  const fixtures = [
    { name: "multiline", code: Array.from({ length: lineCount }, (_, index) => `const nativeLine${index} = ${index};`).join("\n"), fence: "javascript" },
    { name: "long-line", code: longLine, fence: "javascript" },
    { name: "nested", code: "## Nested native heading\n\nNested native paragraph.\n\n```javascript\nconst nestedNative = 42;\n```\n\nNested native tail.", fence: "markdown" },
  ];
  for (const width of [1543, 390]) {
    for (const fixture of fixtures) {
      test(`${fixture.name} selection, clipboard, focus and output at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 900 });
        await serveProductionAssets(page);
        const markdown = `# Native constraints\n\n[Native tail](#native-tail)\n\nNATIVE_SELECTION_START\n\n\`\`\`\`${fixture.fence}\n${fixture.code}\n\`\`\`\`\n\nNATIVE_SELECTION_END\n\n${Array.from({ length: lineCount }, (_, index) => `Native spacer ${index}.\n`).join("\n")}\n## Native tail\n\nNATIVE_FIND_TAIL\n`;
        await mockMarkdownViewerApi(page, { initialMarkdown: markdown, wordWrapEnabled: false });
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await (width < 600 ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }) : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
        const root = page.locator('[data-markdown-search-root="true"]');
        const viewport = root.locator("..");
        const code = root.locator("pre > code");
        await expect(code).toHaveText(`${fixture.code}\n`);
        const renderedText = await root.innerText();
        await expect(viewport).toBeFocused();
        await page.keyboard.press("Tab");
        const link = root.getByRole("link", { name: "Native tail", exact: true });
        await expect(link).toBeFocused();
        const previewNode = await root.elementHandle();
        const routeBefore = new URL(page.url());
        await page.keyboard.press("Enter");
        const target = root.getByRole("heading", { name: "Native tail", exact: true });
        await expect(target).toHaveAttribute("id", `${MARKDOWN_HEADING_ID_PREFIX}native-tail`);
        await expect(target).toBeInViewport();
        expect(new URL(page.url()).pathname + new URL(page.url()).search).toBe(routeBefore.pathname + routeBefore.search);
        expect(await root.evaluate((element, original) => element === original, previewNode)).toBe(true);
        await previewNode?.dispose();
        await viewport.focus();
        await page.keyboard.press("Control+Home");
        await page.keyboard.press("Control+a");
        const selectAll = await page.evaluate(() => window.getSelection()?.toString() ?? "");
        expect(selectAll).toContain("NATIVE_SELECTION_START");
        expect(selectAll).toContain(fixture.code);
        expect(selectAll).toContain("NATIVE_FIND_TAIL");
        const selected = await root.evaluate(element => {
          const paragraphs = [...element.querySelectorAll("p")];
          const start = paragraphs.find(paragraph => paragraph.textContent === "NATIVE_SELECTION_START")!;
          const end = paragraphs.find(paragraph => paragraph.textContent === "NATIVE_SELECTION_END")!;
          const range = new Range();
          range.setStart(start.firstChild!, 0);
          range.setEnd(end.firstChild!, end.textContent!.length);
          window.getSelection()?.removeAllRanges();
          window.getSelection()?.addRange(range);
          return window.getSelection()?.toString() ?? "";
        });
        expect(selected).toContain(fixture.code);
        expect(selected.startsWith("NATIVE_SELECTION_START")).toBe(true);
        expect(selected.endsWith("NATIVE_SELECTION_END")).toBe(true);
        await page.keyboard.press("Control+c");
        await viewport.evaluate(element => {
          const target = document.createElement("textarea");
          target.setAttribute("aria-label", "Native clipboard probe");
          Object.assign(target.style, { position: "fixed", top: "0", left: "0", width: "1px", height: "1px" });
          element.append(target);
          target.focus({ preventScroll: true });
        });
        await page.keyboard.press("Control+v");
        const clipboard = page.getByRole("textbox", { name: "Native clipboard probe", exact: true });
        await expect(clipboard).toHaveValue(selected);
        await clipboard.evaluate(element => element.remove());
        await viewport.focus();
        await page.keyboard.press("Control+Home");
        await expect(root.getByRole("heading", { name: "Native constraints", exact: true })).toBeInViewport();
        const find = await page.evaluate(() => {
          window.getSelection()?.removeAllRanges();
          if (!("find" in window) || typeof window.find !== "function") throw new Error("This browser does not support window.find");
          return window.find("NATIVE_FIND_TAIL") === true;
        });
        expect(find).toBe(true);
        expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("NATIVE_FIND_TAIL");
        await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const findReveal = await root.evaluate(element => {
          const target = [...element.querySelectorAll("p")].find(paragraph => paragraph.textContent === "NATIVE_FIND_TAIL")!;
          const bounds = target.getBoundingClientRect();
          const viewport = element.parentElement!.getBoundingClientRect();
          return { target: bounds.toJSON(), viewport: viewport.toJSON(), scrollTop: element.parentElement!.scrollTop, revealed: bounds.top >= viewport.top && bounds.bottom <= viewport.bottom };
        });
        await testInfo.attach("native-find-reveal.json", { body: JSON.stringify(findReveal, null, 2), contentType: "application/json" });
        if (testInfo.project.name === "firefox") {
          expect.soft(findReveal.revealed, "Firefox window.find must reveal the complete match inside the content viewport").toBe(true);
          await expect.soft(root.getByText("NATIVE_FIND_TAIL", { exact: true })).toBeInViewport();
        }
        if (testInfo.project.name === "chromium") {
          const screenState = () => root.evaluate(element => ({
            text: element.textContent,
            selection: window.getSelection()?.toString(),
            top: element.parentElement!.scrollTop,
            left: element.querySelector("pre")!.scrollLeft,
          }));
          const beforePrint = await screenState();
          const pdf = await page.pdf({ printBackground: true });
          await testInfo.attach(`native-${fixture.name}-${width}.pdf`, { body: pdf, contentType: "application/pdf" });
          await expect.poll(screenState).toEqual(beforePrint);
        }
        await testInfo.attach("native-constraints.json", { body: JSON.stringify({ fixture: fixture.name, width, engine: testInfo.project.name, renderedText, selectAll, selected, headingTargetRevealed: true, findReveal, findRevealRequired: testInfo.project.name === "firefox", clipboard: "Trusted keyboard copy and paste into a temporary textarea; exact payload checked.", find: "window.find exact selection is required in both engines; reveal is required in Firefox and diagnostic-only in Chromium. Actual browser Find remains separate manual evidence.", print: testInfo.project.name === "chromium" ? "Real headless PDF attached; run scripts.check_native_markdown_pdf separately. PDF generation is not a print acceptance pass." : "Firefox print/PDF remains a manual gate." }, null, 2), contentType: "application/json" });
      });
    }
  }
});

test.describe("production Markdown printing", () => {
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  const lineCount = 120;
  const fixtures = [
    { name: "multiline", code: Array.from({ length: lineCount }, (_, index) => `const printLine${index} = ${index};`).join("\n"), fence: "javascript" },
    { name: "long-line", code: `const printLongLine = "${"printable horizontal content ".repeat(240)}PRINT_LONG_END";`, fence: "javascript" },
    { name: "nested", code: "## Printed nested heading\n\nNested printed paragraph.\n\n```javascript\nconst nestedPrint = 42;\n```\n\nNested printed tail.", fence: "markdown" },
  ];
  for (const width of [1543, 390]) {
    for (const mode of ["light", "dark"] as const) {
      for (const fixture of fixtures) {
        test(`${fixture.name} ${mode} complete output and state at ${width}px`, async ({ page }, testInfo) => {
          await page.setViewportSize({ width, height: 900 });
          await serveProductionAssets(page);
          const markdown = `# Printed document\n\nPRINT_DOCUMENT_START\n\n![Printed image](/icons/icon-180.png)\n\n\`\`\`\`${fixture.fence}\n${fixture.code}\n\`\`\`\`\n\n| Printed column | Printed value |\n| --- | --- |\n| PRINT_TABLE_START | ${"LongTableCell".repeat(30)} |\n| PRINT_TABLE_END | Complete table |\n\n${Array.from({ length: lineCount }, (_, index) => `Printed paragraph ${index}.\n`).join("\n")}\n## Printed tail\n\nPRINT_DOCUMENT_END\n`;
          await mockMarkdownViewerApi(page, { initialMarkdown: markdown, themeId: () => `sambee-${mode}`, wordWrapEnabled: false });
          const image = await readFile(new URL("../public/icons/icon-180.png", import.meta.url));
          await page.route(url => url.pathname === `/api/viewer/${DEMO_CONNECTION_ID}/file` && url.searchParams.get("path") === "icons/icon-180.png", route => route.fulfill({ contentType: "image/png", body: image }));
          await page.goto("/browse/smb/demo");
          await page.getByRole("button", { name: "Later", exact: true }).click();
          await (width < 600 ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }) : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
          const root = page.locator('[data-markdown-search-root="true"]');
          await expect(root.getByRole("heading", { name: "Printed document", exact: true })).toBeVisible();
          await expect(root.locator("pre > code")).toHaveText(`${fixture.code}\n`);
          await expect.poll(() => root.getByRole("img", { name: "Printed image", exact: true }).evaluate(element => (element as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
          await page.evaluate(() => document.fonts.ready);
          await page.evaluate(() => {
            Object.assign(window, { printCalls: 0 });
            window.print = () => { (window as unknown as { printCalls: number }).printCalls += 1; };
          });
          const printButton = await viewerCommand(page, "Print");
          await expect(printButton).toHaveAttribute("title", "Print / Save as PDF");
          await printButton.click();
          expect(await page.evaluate(() => (window as unknown as { printCalls: number }).printCalls)).toBe(1);
          const renderedText = await root.innerText();
          await page.emulateMedia({ media: "print" });
          await expect(root).toHaveCSS("color", "rgb(0, 0, 0)");
          await expect(root).toHaveCSS("background-color", "rgb(255, 255, 255)");
          await expect(root.locator("pre > code")).toHaveCSS("color", "rgb(0, 0, 0)");
          await expect(root.locator("pre > code")).toHaveCSS("white-space", "pre-wrap");
          await expect(root.locator("pre > code")).toHaveCSS("min-width", "0px");
          await expect(root.locator("pre")).toHaveCSS("overflow", "visible");
          await expect(printButton).not.toBeVisible();
          expect(await root.locator("pre, table, img").evaluateAll(elements => elements.every(element => element.getBoundingClientRect().width <= element.closest('[data-markdown-search-root]')!.getBoundingClientRect().width))).toBe(true);
          await page.emulateMedia({ media: null });
          await root.getByText("PRINT_DOCUMENT_END", { exact: true }).scrollIntoViewIfNeeded();
          const node = await root.elementHandle();
          await root.locator("pre").evaluate(element => { element.scrollLeft = element.scrollWidth; });
          await root.getByText("PRINT_DOCUMENT_END", { exact: true }).evaluate(element => {
            const range = new Range();
            range.selectNodeContents(element);
            window.getSelection()?.removeAllRanges();
            window.getSelection()?.addRange(range);
          });
          const screenState = () => root.evaluate(element => ({ text: element.textContent, selection: window.getSelection()?.toString(), top: element.parentElement!.scrollTop, left: element.querySelector("pre")!.scrollLeft, url: location.href }));
          const beforePrint = await screenState();
          expect(beforePrint.top).toBeGreaterThan(0);
          if (testInfo.project.name === "chromium") {
            const pdf = await page.pdf({ printBackground: false, format: "A4", margin: { top: "12mm", bottom: "12mm", left: "12mm", right: "12mm" } });
            await testInfo.attach(`print-${fixture.name}-${mode}-${width}.pdf`, { body: pdf, contentType: "application/pdf" });
          }
          await expect.poll(screenState).toEqual(beforePrint);
          expect(await root.evaluate((element, original) => element === original, node)).toBe(true);
          await node?.dispose();
          await testInfo.attach("markdown-print.json", { body: JSON.stringify({ fixture: fixture.name, width, mode, engine: testInfo.project.name, renderedText, requiresImages: true, scope: testInfo.project.name === "chromium" ? "Real browser PDF; inspect text and visual output separately." : "Print CSS and state restoration only; actual Firefox print output remains a manual check." }, null, 2), contentType: "application/json" });
        });
      }
    }
  }
});

test.describe("production syntax publication", () => {
  const collectMemory = process.env.SAMBEE_E2E_MEMORY === "1";
  const enforceBudgets = process.env.SAMBEE_E2E_BUDGETS === "1";
  const diagnostic = collectMemory || process.env.SAMBEE_E2E_TRACE === "1";
  test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the production build and approved demo route");
  test.beforeAll(() => {
    if (enforceBudgets && diagnostic) throw new Error("Timing budget acceptance must run without forced GC or diagnostic tracing.");
  });
  const fixtures = SYNTAX_PUBLICATION_FIXTURES;
  const viewportRangeLimit = 4_000;

  test("native viewer contracts retain semantic text, keyboard selection, links and print content", async ({ page }, testInfo) => {
    const markdown = "# Viewer contract\n\nAlpha **bold** and *emphasis*.\n\n[External](https://example.org/contract) [Relative](child.md) [Hash](#tail) [Unsafe](javascript:alert(1))\n\n- [x] Complete\n- [ ] Pending\n\n| Name | Value |\n| --- | --- |\n| Alpha | beta |\n\n```javascript\nconst contract = 1;\nconsole.log(contract);\n```\n\n<script>globalThis.unsafePayload = true</script>\n\n## Tail\n\nOmega contract.\n";
    await serveProductionAssets(page);
    await mockMarkdownViewerApi(page, { initialMarkdown: markdown, existingFilePaths: [DEMO_PATH] });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button", { name: "Later", exact: true }).click();
    await page.getByRole("button").filter({ hasText: /^note\.md$/ }).click();
    const root = page.locator('[data-markdown-search-root="true"]');
    await expect(root.getByRole("heading", { name: "Viewer contract", exact: true })).toBeVisible();
    await expect(root.getByRole("table")).toHaveCount(1);
    await expect(root.getByRole("checkbox", { checked: true })).toBeDisabled();
    await expect(root.getByRole("checkbox", { checked: false })).toBeDisabled();
    await expect(root.locator("pre code")).toHaveText("const contract = 1;\nconsole.log(contract);\n");
    await expect(root.getByRole("link", { name: "External", exact: true })).toHaveAttribute("href", "https://example.org/contract");
    await expect(root.getByRole("link", { name: "Relative", exact: true })).toHaveAttribute("href", "#");
    const expectedHeadingId = "sambee-markdown-tail";
    await expect(root.getByRole("heading", { name: "Tail", exact: true })).toHaveAttribute("id", expectedHeadingId);
    await expect(root.getByRole("link", { name: "Hash", exact: true })).toHaveAttribute("href", `#${expectedHeadingId}`);
    await expect(root.getByText("Unsafe", { exact: true })).not.toHaveAttribute("href");
    await expect(root.locator("script")).toHaveCount(0);
    expect(await page.evaluate(() => "unsafePayload" in globalThis)).toBe(false);
    const viewport = root.locator("..");
    await expect(viewport).toBeFocused();
    await viewport.focus();
    await page.keyboard.press("Tab");
    await expect(root.getByRole("link", { name: "External", exact: true })).toBeFocused();
    const text = await root.innerText();
    await viewport.focus();
    await page.keyboard.press("Control+a");
    const selectAll = await page.evaluate(() => window.getSelection()?.toString() ?? "");
    expect(selectAll).toContain("Viewer contract");
    expect(selectAll).toContain("Omega contract.");
    const selectedCode = await root.evaluate((element) => {
      const range = document.createRange();
      range.selectNodeContents(element.querySelector("pre code")!);
      window.getSelection()?.removeAllRanges();
      window.getSelection()?.addRange(range);
      document.addEventListener("copy", () => { document.documentElement.dataset.contractCopy = window.getSelection()?.toString() ?? ""; }, { once: true });
      return window.getSelection()?.toString() ?? "";
    });
    expect(selectedCode.trimEnd()).toBe("const contract = 1;\nconsole.log(contract);");
    await page.keyboard.press("Control+c");
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.contractCopy)).toBe(selectedCode);
    const selectedNode = await root.locator("pre code").evaluateHandle((element) => element.firstChild);
    await root.locator("pre code").evaluate((element) => (element as HTMLElement).style.setProperty("--sambee-syntax-keyword", "rgb(1, 2, 3)"));
    await expect.poll(() => root.locator("pre code").evaluate((element) => {
      const name = [...CSS.highlights.keys()].find((name) => /^markdown-(?:syntax|retained)-/.test(name) && name.endsWith("-keyword"));
      return name ? getComputedStyle(element, `::highlight(${name})`).color : null;
    })).toBe("rgb(1, 2, 3)");
    expect(await root.locator("pre code").evaluate((element, node) => element.firstChild === node, selectedNode)).toBe(true);
    expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selectedCode);
    await selectedNode.dispose();
    await root.locator("pre code").evaluate((element) => (element as HTMLElement).style.removeProperty("--sambee-syntax-keyword"));
    await (await viewerCommand(page, "Search")).click();
    const searchInput = page.getByPlaceholder("Search", { exact: true });
    await searchInput.fill("contract");
    await expect(page.getByText("1 / 4", { exact: true })).toBeVisible();
    await searchInput.press("Enter");
    await expect(page.getByText("2 / 4", { exact: true })).toBeVisible();
    await expect(searchInput).toBeFocused();
    const semantics = await root.ariaSnapshot();
    expect(semantics).toContain('heading "Viewer contract" [level=1]');
    expect(semantics).toContain('heading "Tail" [level=2]');
    expect(semantics).toContain("table:");
    if (testInfo.project.name === "chromium") {
      await page.emulateMedia({ media: "print" });
      try {
        await expect(root.getByRole("heading", { name: "Tail", exact: true })).toBeVisible();
        expect(await root.innerText()).toBe(text);
        const pdf = await page.pdf();
        expect(pdf.byteLength).toBeGreaterThan(1_000);
        await testInfo.attach("viewer-contract.pdf", { body: pdf, contentType: "application/pdf" });
      } finally {
        await page.emulateMedia({ media: null });
      }
    }
    await testInfo.attach("native-viewer-contracts.json", { body: JSON.stringify({ renderer: "react-markdown", text, selectAll, selectedCode, semantics, clipboardScope: "Trusted native copy event and exact selected text; OS clipboard payload and assistive-technology behavior remain manual gates." }, null, 2), contentType: "application/json" });
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(root).toHaveCount(0);
  });

  for (const width of [1543, 390]) {
    for (const fixture of fixtures) {
      test(`${fixture.name} at ${width}px preserves active search and selection`, { tag: PERFORMANCE_TAG }, async ({ page }, testInfo) => {
        test.setTimeout(90_000);
        const phases: { name: string; startTime: number; duration: number }[] = [];
        const phase = async (name: string, action: () => Promise<unknown>) => {
          const startTime = await page.evaluate(() => performance.now());
          await action();
          const endTime = await page.evaluate(() => new Promise<number>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done(performance.now())))));
          phases.push({ name, startTime, duration: endTime - startTime });
        };
        await page.setViewportSize({ width, height: 900 });
        await serveProductionAssets(page);
        await page.addInitScript(({ expectedBlocks, expectedMatches, filename }) => {
          const OriginalWorker = window.Worker;
          const pending: (() => void)[] = [];
          let held = true;
          let liveWorkers = 0;
          const longTasks: { startTime: number; duration: number }[] = [];
          const taskGaps: { startTime: number; duration: number }[] = [];
          const searchStages: { name: string; startTime: number; duration: number }[] = [];
          const syntaxStages: { name: string; startTime: number; duration: number }[] = [];
          const preparationStages: { name: string; startTime: number; duration: number }[] = [];
          const workerStages: { name: string; block: number; startTime: number; duration: number }[] = [];
          const navigationFrames: { action: string; startTime: number; duration: number; firstFrameMs: number }[] = [];
          const renderMilestones: { name: string; time: number }[] = [];
          const timingSamples: ViewerTimingSamples = {};
          let openedAt: number | undefined;
          let navigationClicks = 0;
          const measureExactResult = (metric: "firstExactSearch" | "changedQuery" | "lastMatchNavigation", query: string, ordinal: number) => {
            const started = performance.now();
            const inspect = () => {
              const next = document.querySelector('button[aria-label="Next match"]');
              const count = next?.parentElement?.textContent?.replace(/\s/g, "") ?? "";
              const current = [...CSS.highlights.entries()].find(([name]) => name.startsWith("markdown-search-") && name.endsWith("-current"));
              const active = current ? [...current[1]][0] as Range | undefined : undefined;
              if (count.includes(`${ordinal}/${expectedMatches}`) && active?.toString() === query) {
                requestAnimationFrame(() => requestAnimationFrame(() => {
                  timingSamples[metric] = performance.now() - started;
                }));
              } else requestAnimationFrame(inspect);
            };
            requestAnimationFrame(inspect);
          };
          new PerformanceObserver((entries) => {
            for (const entry of entries.getEntries()) {
              const resource = entry as PerformanceResourceTiming;
              if (/\/api\/viewer\/[^/]+\/file$/.test(new URL(resource.name).pathname)) {
                renderMilestones.push({ name: "source-response-end", time: resource.responseEnd });
              }
            }
          }).observe({ type: "resource", buffered: true });
          const initialCommit = new MutationObserver(() => {
            const root = document.querySelector('[data-markdown-search-root="true"]');
            if (root?.querySelectorAll("pre > code").length !== expectedBlocks) return;
            initialCommit.disconnect();
            renderMilestones.push({ name: "dom-commit-observed", time: performance.now() });
            requestAnimationFrame(() => {
              renderMilestones.push({ name: "first-frame", time: performance.now() });
              requestAnimationFrame(() => {
                const completed = performance.now();
                renderMilestones.push({ name: "second-frame", time: completed });
                if (openedAt !== undefined) timingSamples.documentCompletion = completed - openedAt;
              });
            });
          });
          initialCommit.observe(document, { childList: true, subtree: true });
          const keyboardFrames: { event: string; startTime: number; duration: number; firstFrameMs: number; eventAgeMs: number; value: string }[] = [];
          new PerformanceObserver((entries) => {
            for (const entry of entries.getEntries()) {
              if (entry.name.startsWith("sambee:preview-search:")) searchStages.push({ name: entry.name, startTime: entry.startTime, duration: entry.duration });
              if (entry.name.startsWith("sambee:preview-syntax:")) syntaxStages.push({ name: entry.name, startTime: entry.startTime, duration: entry.duration });
              if (entry.name.startsWith("sambee:preview-preparation:")) preparationStages.push({ name: entry.name, startTime: entry.startTime, duration: entry.duration });
            }
          }).observe({ type: "measure", buffered: true });
          document.addEventListener("click", (event) => {
            const button = event.target instanceof Element ? event.target.closest("button") : null;
            const action = button?.getAttribute("aria-label");
            if (openedAt === undefined && (action === `File: ${filename}` || button?.textContent?.trim() === filename)) openedAt = performance.now();
            if (action !== "Next match" && action !== "Previous match") return;
            navigationClicks += 1;
            if (navigationClicks === 3) measureExactResult("lastMatchNavigation", "let x", expectedMatches);
            const startTime = performance.now();
            requestAnimationFrame(() => {
              const firstFrameMs = performance.now() - startTime;
              requestAnimationFrame(() => navigationFrames.push({ action, startTime, firstFrameMs, duration: performance.now() - startTime }));
            });
          }, true);
          for (const eventName of ["keydown", "input"]) {
            document.addEventListener(eventName, (event) => {
              const target = event.target;
              if (!(target instanceof HTMLInputElement) || target.placeholder !== "Search") return;
              const startTime = performance.now();
              const eventAgeMs = Math.max(0, startTime - event.timeStamp);
              const value = target.value;
              if (eventName === "input" && value === "l") measureExactResult("firstExactSearch", value, 1);
              if (eventName === "input" && value === "x=1") measureExactResult("changedQuery", value, 1);
              requestAnimationFrame(() => {
                const firstFrameMs = performance.now() - startTime;
                requestAnimationFrame(() => keyboardFrames.push({ event: eventName, startTime, firstFrameMs, eventAgeMs, duration: performance.now() - startTime, value }));
              });
            }, true);
          }
          const longTasksSupported = PerformanceObserver.supportedEntryTypes.includes("longtask");
          if (longTasksSupported) {
            new PerformanceObserver((entries) => {
              for (const entry of entries.getEntries()) longTasks.push({ startTime: entry.startTime, duration: entry.duration });
            }).observe({ type: "longtask", buffered: true });
          }
          let lastTask = performance.now();
          setInterval(() => {
            const now = performance.now();
            taskGaps.push({ startTime: lastTask, duration: now - lastTask });
            lastTask = now;
          }, 10);
          let heldNormalization = false;
          const pendingNormalization: (() => void)[] = [];
          Object.assign(window, {
            syntaxResources: () => ({ liveWorkers, heldMessages: pending.length, heldNormalizationMessages: pendingNormalization.length }),
            holdNormalization: () => { heldNormalization = true; },
            releaseNormalization: () => { heldNormalization = false; for (const send of pendingNormalization.splice(0)) send(); },
            syntaxResponsiveness: () => {
              const viewerGaps = taskGaps.filter((gap) => openedAt !== undefined && gap.startTime + gap.duration >= openedAt);
              return { longTasksSupported, longTasks, taskGaps: viewerGaps, searchStages, syntaxStages, preparationStages, workerStages, navigationFrames, renderMilestones, keyboardFrames, timingSamples: { ...timingSamples, maximumTimerGap: viewerGaps.length ? Math.max(...viewerGaps.map((gap) => gap.duration)) : null } };
            },
            holdSyntax: () => { held = true; },
            releaseSyntax: () => {
              held = false;
              for (const send of pending.splice(0)) send();
            },
          });
          window.Worker = class extends OriginalWorker {
            private disposed = false;
            private syntaxWorker: boolean;
            private blocks = new Map<number, { source: number; final?: number; firstResult?: number }>();
            constructor(url: string | URL, options?: WorkerOptions) {
              super(url, options);
              this.syntaxWorker = String(url).includes("markdownSyntax.worker");
              liveWorkers += 1;
              this.addEventListener("message", (event) => {
                const response = event.data as { type?: string; block?: number };
                if (response.block === undefined) return;
                const block = this.blocks.get(response.block);
                if (!block) return;
                const now = performance.now();
                if ((response.type === "ranges" || response.type === "complete") && block.firstResult === undefined) {
                  block.firstResult = now;
                  workerStages.push({ name: "final-source-to-first-result", block: response.block, startTime: block.final ?? block.source, duration: now - (block.final ?? block.source) });
                }
                if (response.type === "complete") {
                  workerStages.push({ name: "source-to-complete", block: response.block, startTime: block.source, duration: now - block.source });
                  this.blocks.delete(response.block);
                }
              });
            }
            terminate() {
              if (!this.disposed) liveWorkers -= 1;
              this.disposed = true;
              super.terminate();
            }
            postMessage(message: unknown, transferOrOptions?: Transferable[] | StructuredSerializeOptions) {
              const kind = message as { type?: string };
              const send = () => {
                if (this.disposed) return;
                const request = message as { type?: string; block?: number; final?: boolean };
                if (this.syntaxWorker && request.type === "source" && request.block !== undefined) {
                  const block = this.blocks.get(request.block) ?? { source: performance.now() };
                  if (request.final) block.final = performance.now();
                  this.blocks.set(request.block, block);
                }
                if (Array.isArray(transferOrOptions)) super.postMessage(message, transferOrOptions);
                else super.postMessage(message, transferOrOptions);
              };
              if (held && this.syntaxWorker && kind.type === "source") pending.push(send);
              else if (heldNormalization && !this.syntaxWorker && kind.type === "source") pendingNormalization.push(send);
              else send();
            }
          };
        }, { expectedBlocks: fixture.blocks, expectedMatches: fixture.lines * fixture.blocks, filename: DEMO_PATH });
        const text = fixture.name === "long-line" ? `${"let x=1; ".repeat(fixture.lines)}\n` : "let x=1;\n".repeat(fixture.lines);
        const markdown = Array.from({ length: fixture.blocks }, () => `\`\`\`js\n${text}\`\`\``).join("\n\n");
        await mockMarkdownViewerApi(page, { initialMarkdown: markdown });
        const started = Date.now();
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        const heapSession = testInfo.project.name === "chromium" ? await page.context().newCDPSession(page) : null;
        await heapSession?.send("Performance.enable");
        if (collectMemory) await heapSession?.send("HeapProfiler.collectGarbage");
        const sampleHeap = async () => heapSession ? await heapSession.send("Runtime.getHeapUsage") : null;
        const sampleBrowserMetrics = async () => heapSession ? (await heapSession.send("Performance.getMetrics")).metrics.filter((metric) => ["LayoutDuration", "RecalcStyleDuration", "ScriptDuration", "Nodes"].includes(metric.name)) : null;
        const browserMetrics = { beforeOpen: await sampleBrowserMetrics(), afterInitialRender: null as Awaited<ReturnType<typeof sampleBrowserMetrics>>, afterComplete: null as Awaited<ReturnType<typeof sampleBrowserMetrics>> };
        const memory = { scope: "Chromium renderer heap only; excludes worker heaps and aggregate native/DOM memory. Firefox unsupported. GC runs are separate from responsiveness trials.", controlledGC: collectMemory, browserMetrics, documentStats: null as { elements: number; textNodes: number } | null, beforeOpen: await sampleHeap(), afterComplete: null as Awaited<ReturnType<typeof sampleHeap>>, afterClose: null as Awaited<ReturnType<typeof sampleHeap>>, afterCompleteGC: null as Awaited<ReturnType<typeof sampleHeap>>, afterCloseGC: null as Awaited<ReturnType<typeof sampleHeap>> };
        const root = page.locator('[data-markdown-search-root="true"]');
        await captureViewerScheduling(page, testInfo, async () => {
        await phase("initial-render-through-two-frames", async () => {
          await (width < 600
            ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })
            : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
          await expect(root.locator("pre > code")).toHaveCount(fixture.blocks);
        });
        const openMs = Date.now() - started;
        browserMetrics.afterInitialRender = await sampleBrowserMetrics();
        await (await viewerCommand(page, "Search")).click();
        const searchControls = page.getByRole("button", { name: "Next match", exact: true }).locator("..");
        const searchStarted = Date.now();
        await phase("first-search-keyboard", async () => {
          await page.getByPlaceholder("Search", { exact: true }).pressSequentially("l");
          await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResponsiveness: () => { timingSamples: ViewerTimingSamples } }).syntaxResponsiveness().timingSamples.firstExactSearch)).toBeGreaterThanOrEqual(0);
          await page.getByPlaceholder("Search", { exact: true }).pressSequentially("et x");
          await expect(searchControls.getByText(`1 / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
          await expect.poll(() => page.evaluate(() => {
            const current = [...CSS.highlights.entries()].find(([name]) => name.startsWith("markdown-search-") && name.endsWith("-current"));
            return current ? [...current[1]][0]?.toString() : null;
          })).toBe("let x");
        });
        const searchMs = Date.now() - searchStarted;
        const before = await root.evaluate((element) => {
          const code = element.querySelector("code")!;
          const node = document.createTreeWalker(code, NodeFilter.SHOW_TEXT).nextNode()!;
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
          Object.assign(window, { selectedSyntaxNode: node });
          return { selected: selection.toString(), text: element.textContent };
        });
        const publicationStarted = Date.now();
        await phase("syntax-release-with-active-search", async () => {
          await page.evaluate(() => (window as unknown as { releaseSyntax: () => void }).releaseSyntax());
          await expect.poll(() => page.evaluate(() => [...CSS.highlights.entries()].filter(([name]) => /^markdown-(?:syntax|retained)-/.test(name)).reduce((count, [, ranges]) => count + ranges.size, 0))).toBeGreaterThan(0);
        });
        const publicationMs = Date.now() - publicationStarted;
        const after = await root.evaluate((element) => ({
          text: element.textContent,
          selected: window.getSelection()!.toString(),
          retainedNode: element.contains((window as unknown as { selectedSyntaxNode: Node }).selectedSyntaxNode),
          ranges: [...CSS.highlights.entries()].filter(([name]) => /^markdown-(?:syntax|retained)-/.test(name)).reduce((count, [, ranges]) => count + ranges.size, 0),
          tokenSpans: element.querySelectorAll('[class*="sambee-syntax-"]').length,
          searchColors: [...CSS.highlights.keys()].filter((name) => name.startsWith("markdown-search-")).map((name) => ({
            name,
            background: getComputedStyle(element.querySelector("code")!, `::highlight(${name})`).backgroundColor,
          })),
        }));
        expect(after.text).toBe(before.text);
        expect(after.selected).toBe(before.selected);
        expect(after.retainedNode).toBe(true);
        expect(after.ranges).toBeLessThanOrEqual(viewportRangeLimit);
        expect(after.tokenSpans).toBe(0);
        expect(after.searchColors).toHaveLength(2);
        expect(new Set(after.searchColors.map((entry) => entry.background)).size).toBe(2);
        expect(after.searchColors.every((entry) => entry.background && entry.background !== "rgba(0, 0, 0, 0)")).toBe(true);
        await expect(root.locator("mark")).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => [...CSS.highlights.entries()].filter(([name]) => name.startsWith("markdown-search-") && name.endsWith("-other")).reduce((count, [, ranges]) => count + ranges.size, 0))).toBeGreaterThan(0);
        expect(await page.evaluate(() => [...CSS.highlights.entries()].filter(([name]) => name.startsWith("markdown-search-")).reduce((count, [, ranges]) => count + ranges.size, 0))).toBeLessThanOrEqual(1_001);
        await expect(searchControls.getByText(`1 / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
        await page.evaluate(() => window.getSelection()?.removeAllRanges());
        await phase("next-match", async () => {
          await page.getByRole("button", { name: "Next match", exact: true }).click();
          await expect(searchControls.getByText(`2 / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
        });
        await phase("previous-match", async () => {
          await page.getByRole("button", { name: "Previous match", exact: true }).click();
          await expect(searchControls.getByText(`1 / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
        });
        await phase("last-match-wrap", async () => {
          await page.getByRole("button", { name: "Previous match", exact: true }).click();
          await expect(searchControls.getByText(`${fixture.lines * fixture.blocks} / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
          const destination = await root.evaluate((element) => {
            const entry = [...CSS.highlights.entries()].find(([name]) => name.startsWith("markdown-search-") && name.endsWith("-current"));
            const range = entry ? [...entry[1]][0] as Range : null;
            const rect = range?.getBoundingClientRect();
            const viewport = element.parentElement!.getBoundingClientRect();
            return { text: range?.toString(), visible: !!rect && rect.bottom >= viewport.top && rect.top <= viewport.bottom && rect.right >= viewport.left && rect.left <= viewport.right };
          });
          expect(destination).toEqual({ text: "let x", visible: true });
        });
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResponsiveness: () => { timingSamples: ViewerTimingSamples } }).syntaxResponsiveness().timingSamples.lastMatchNavigation)).toBeGreaterThanOrEqual(0);
        if (fixture.name === "long-line") {
          await expect.poll(() => page.evaluate(() => {
            const current = [...CSS.highlights.entries()].find(([name]) => name.startsWith("markdown-search-") && name.endsWith("-current"));
            const active = current ? [...current[1]][0] as Range : null;
            if (!active) return false;
            return [...CSS.highlights.entries()].filter(([name]) => /^markdown-(?:syntax|retained)-/.test(name)).some(([, ranges]) => [...ranges].some((entry) => {
              const range = entry as Range;
                    return range.startContainer === active.startContainer && range.startOffset <= active.startOffset && range.endOffset > active.startOffset;
            }));
          })).toBe(true);
          expect(await page.evaluate(() => [...CSS.highlights.entries()].filter(([name]) => /^markdown-(?:syntax|retained)-/.test(name)).reduce((total, [, ranges]) => total + ranges.size, 0))).toBeLessThan(500);
        }
        await phase("scroll-with-active-search", async () => {
          await root.evaluate((element) => {
            const viewport = element.parentElement!;
            viewport.scrollTop = Math.max(0, viewport.scrollTop - viewport.clientHeight);
          });
          await expect(page.getByPlaceholder("Search", { exact: true })).toBeVisible();
          if (fixture.name === "many-blocks") {
            const scrolling = await root.evaluate(async (element) => {
              const viewport = element.parentElement!;
              const initialScroll = viewport.scrollTop;
              const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
              const visible = (pattern: RegExp) => [...CSS.highlights.entries()]
                .filter(([name]) => pattern.test(name))
                .some(([, ranges]) => [...ranges].some((entry) => {
                  const rect = (entry as Range).getBoundingClientRect();
                  const bounds = viewport.getBoundingClientRect();
                  return rect.bottom > bounds.top && rect.top < bounds.bottom;
                }));
              const painted = () => visible(/^markdown-(?:syntax|retained)-/) && visible(/^markdown-search-.*-other$/);
              let ready = painted();
              for (let attempt = 0; !ready && attempt < 10; attempt += 1) {
                await frame();
                ready = painted();
              }
              let searchFrames = 0;
              let syntaxFrames = 0;
              for (let index = 0; index < 60; index += 1) {
                viewport.scrollTop = initialScroll + (index % 2) * 8;
                await frame();
                if (visible(/^markdown-search-.*-other$/)) searchFrames += 1;
                if (visible(/^markdown-(?:syntax|retained)-/)) syntaxFrames += 1;
              }
              return { ready, searchFrames, syntaxFrames };
            });
            await testInfo.attach("continuous-scroll", { body: JSON.stringify({ renderer: "react-markdown", ...scrolling }), contentType: "application/json" });
            expect(scrolling.ready).toBe(true);
            expect(scrolling.searchFrames).toBe(60);
            expect(scrolling.syntaxFrames).toBe(60);
          }
        });
        await phase("changed-query", async () => {
          await page.getByPlaceholder("Search", { exact: true }).fill("x=1");
          await expect(searchControls.getByText(`1 / ${fixture.lines * fixture.blocks}`, { exact: true })).toBeVisible();
          expect(await root.evaluate((element) => element.contains((window as unknown as { selectedSyntaxNode: Node }).selectedSyntaxNode))).toBe(true);
        });
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResponsiveness: () => { timingSamples: ViewerTimingSamples } }).syntaxResponsiveness().timingSamples.changedQuery)).toBeGreaterThanOrEqual(0);
        await phase("clear-query", async () => {
          await page.getByPlaceholder("Search", { exact: true }).fill("");
          await expect(root.locator("mark")).toHaveCount(0);
          expect(await page.evaluate(() => [...CSS.highlights.keys()].filter((name) => name.startsWith("markdown-search-")).length)).toBe(0);
        });
        const responsiveness = await page.evaluate(() => (window as unknown as { syntaxResponsiveness: () => {
          timingSamples: ViewerTimingSamples;
          taskGaps: { startTime: number; duration: number }[];
          longTasksSupported: boolean;
          longTasks: { startTime: number; duration: number }[];
          searchStages: { name: string; startTime: number; duration: number }[];
          syntaxStages: { name: string; startTime: number; duration: number }[];
                  preparationStages: { name: string; startTime: number; duration: number }[];
          workerStages: { name: string; startTime: number; duration: number }[];
          navigationFrames: { action: string; startTime: number; duration: number; firstFrameMs: number }[];
          renderMilestones: { name: string; time: number }[];
          keyboardFrames: { event: string; startTime: number; duration: number; firstFrameMs: number; eventAgeMs: number; value: string }[];
        } }).syntaxResponsiveness());
        const budgetReport = evaluateViewerTimingBudgets(responsiveness.timingSamples, diagnostic);
        Object.assign(responsiveness, { measurementVersion: "scoped-controls-v2", traceRequested: process.env.SAMBEE_E2E_TRACE === "1", traceSupported: testInfo.project.name === "chromium" });
        for (const stage of ["capture", "matching", "presentation", "clear", "navigation-lookup", "navigation-publication", "navigation-geometry", "navigation-scroll"]) {
          expect(responsiveness.searchStages.some((entry) => entry.name === `sambee:preview-search:${stage}`)).toBe(true);
        }
        for (const stage of ["task", "viewport-geometry", "block-geometry", "mapping", "offset-geometry", "ranges", "publication"]) {
          expect(responsiveness.syntaxStages.some((entry) => entry.name === `sambee:preview-syntax:${stage}`)).toBe(true);
        }
        for (const stage of [
          "decode-elapsed",
          "load-normalization-elapsed",
          "collection-walk", "render-prepared-tree", "render-transform", "hast-ready-to-layout-effect",
        ]) {
          expect(responsiveness.preparationStages.some((entry) => entry.name === `sambee:preview-preparation:${stage}`)).toBe(true);
        }
        expect(responsiveness.preparationStages.some((entry) => entry.name === "sambee:preview-preparation:collection-parse")).toBe(false);
        expect(responsiveness.preparationStages.some((entry) => entry.name === "sambee:preview-preparation:render-parse")).toBe(false);
        expect(responsiveness.workerStages.filter((entry) => entry.name === "source-to-complete")).toHaveLength(fixture.blocks);
        expect(responsiveness.navigationFrames).toHaveLength(3);
        for (const milestone of ["source-response-end", "dom-commit-observed", "first-frame", "second-frame"]) {
          expect(responsiveness.renderMilestones.filter((entry) => entry.name === milestone)).toHaveLength(1);
        }
        expect(responsiveness.searchStages.filter((entry) => entry.name === "sambee:preview-search:capture")).toHaveLength(1);
        expect(responsiveness.searchStages.some((entry) => entry.name.endsWith(":markers") || entry.name.endsWith(":slices"))).toBe(false);
        expect(responsiveness.keyboardFrames.some((entry) => entry.event === "keydown")).toBe(true);
        expect(responsiveness.keyboardFrames.some((entry) => entry.event === "input" && entry.value === "let x")).toBe(true);
        for (const entry of [...responsiveness.keyboardFrames, ...responsiveness.navigationFrames]) {
          expect(Number.isFinite(entry.firstFrameMs) && entry.firstFrameMs >= 0 && entry.firstFrameMs <= entry.duration).toBe(true);
        }
        expect(responsiveness.keyboardFrames.every((entry) => Number.isFinite(entry.eventAgeMs) && entry.eventAgeMs >= 0)).toBe(true);
        memory.documentStats = await root.evaluate((element) => {
          const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
          let textNodes = 0;
          while (walker.nextNode()) textNodes += 1;
          return { elements: element.querySelectorAll("*").length, textNodes };
        });
        browserMetrics.afterComplete = await sampleBrowserMetrics();
        memory.afterComplete = await sampleHeap();
        await page.evaluate(() => Reflect.deleteProperty(window, "selectedSyntaxNode"));
        if (collectMemory) {
          await heapSession?.send("HeapProfiler.collectGarbage");
          memory.afterCompleteGC = await sampleHeap();
        }
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(root).toHaveCount(0);
        await expect.poll(() => page.evaluate(() => [...CSS.highlights.keys()].filter((name) => /^markdown-(?:syntax|retained)-/.test(name)).length)).toBe(0);
        expect(await page.evaluate(() => [...CSS.highlights.keys()].filter((name) => name.startsWith("markdown-search-")).length)).toBe(0);
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResources: () => { liveWorkers: number } }).syntaxResources().liveWorkers)).toBe(0);
        memory.afterClose = await sampleHeap();
        if (collectMemory) {
          await heapSession?.send("HeapProfiler.collectGarbage");
          memory.afterCloseGC = await sampleHeap();
        }
        await heapSession?.detach();
        await page.evaluate(() => (window as unknown as { holdNormalization: () => void }).holdNormalization());
        await (width < 600
          ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })
          : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResources: () => { heldNormalizationMessages: number } }).syntaxResources().heldNormalizationMessages)).toBeGreaterThan(0);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResources: () => { liveWorkers: number } }).syntaxResources().liveWorkers)).toBe(0);
        await page.evaluate(() => (window as unknown as { releaseNormalization: () => void }).releaseNormalization());
        await expect(root).toHaveCount(0);
        await page.evaluate(() => (window as unknown as { holdSyntax: () => void }).holdSyntax());
        await (width < 600
          ? page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })
          : page.getByRole("button").filter({ hasText: /^note\.md$/ })).click();
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResources: () => { heldMessages: number } }).syntaxResources().heldMessages)).toBeGreaterThan(0);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect.poll(() => page.evaluate(() => (window as unknown as { syntaxResources: () => { liveWorkers: number } }).syntaxResources().liveWorkers)).toBe(0);
        await page.evaluate(() => (window as unknown as { releaseSyntax: () => void }).releaseSyntax());
        await expect(root).toHaveCount(0);
        expect(await page.evaluate(() => [...CSS.highlights.keys()].filter((name) => /^markdown-(?:syntax|retained)-/.test(name)).length)).toBe(0);
        await testInfo.attach("publication-measurements", { body: JSON.stringify({ renderer: "react-markdown", fixture: fixture.name, width, openMs, searchMs, publicationMs, mountedRanges: after.ranges, phases, responsiveness, memory, timingScope: "Real viewer with production-built assets. Phases include Playwright synchronization and two frames. Search/syntax stages measure synchronous calls: geometry may force layout; publication does not include deferred paint. Load-normalization-elapsed includes worker startup, transfer, parsing, acknowledgements and scheduling, not main-thread CPU time. Collection reuses the render tree and is included in render-transform time. Decode is asynchronous elapsed time. HAST-ready-to-layout-effect includes element construction, reconciliation, commit and scheduling, not isolated React CPU. Keyboard/navigation samples measure event-handler entry through two frames, not hardware input-to-visible-paint latency. Syntax worker round trips start after intentional holds and include transfer, scheduling, grammar loading and result acknowledgements, not isolated parser CPU.", }), contentType: "application/json", });
        await testInfo.attach("viewer-timing-budgets.json", { body: JSON.stringify({ renderer: "react-markdown", fixture: fixture.name, width, engine: testInfo.project.name, trial: testInfo.repeatEachIndex, enforced: enforceBudgets, measurementVersion: "browser-action-boundaries-v1", scope: "Text load from file click through two frames; first exact query from its first input event, and warm query/navigation from their input/click events through exact count/highlight readiness and two frames. Timer gaps cover the viewer window, not hardware latency or CPU attribution. Syntax is deliberately held for the existing active-search test; load completion excludes syntax preparation. This subset is not full rollout acceptance.", ...budgetReport }, null, 2), contentType: "application/json" });
        expect(budgetReport.metrics.filter((metric) => metric.status === "invalid"), "Required timing measurements must be present and valid").toEqual([]);
        if (enforceBudgets) expect(budgetReport.status, JSON.stringify(budgetReport.metrics.filter((metric) => metric.status !== "pass"))).toBe("pass");
        });
      });
    }
  }
});

test("edit sessions can reopen immediately after release", async ({ page }) => {
  await mockMarkdownViewerApi(page, { initialMarkdown: "Immediate re-entry\n" });
  await openMarkdownViewer(page);

  await page.evaluate(async ({ connectionId, path }) => {
    const modulePath = "/src/services/storageBackends.ts";
    const { SambeeSmbBackend } = await import(modulePath);
    const target = { kind: "smb", connectionId };
    const source = {
      target,
      path,
      resolvedTarget: {
        target,
        connection: { access_mode: "read_write" },
        capabilitySnapshot: { companion: { status: "unavailable" } },
      },
    };
    const backend = new SambeeSmbBackend();
    const first = await backend.editing.begin(source);
    if (first.kind !== "acquired") throw new Error("Expected the first edit session to be acquired");
    await first.session.release();
    const second = await backend.editing.begin(source);
    if (second.kind !== "acquired") throw new Error("Expected immediate edit-session re-entry to succeed");
    await second.session.release();
  }, { connectionId: DEMO_CONNECTION_ID, path: DEMO_PATH });

  await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("sambee:edit-lock:")))).toEqual([]);
});

for (const reloadKind of ["browser", "update"] as const) {
  test(`${reloadKind} reload resumes the existing Markdown edit lock`, async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: "Reload recovery\n", existingFilePaths: [DEMO_PATH] });
    let acquisitions = 0;
    let heartbeats = 0;
    await page.route((url) => url.pathname === `/api/browse/${DEMO_CONNECTION_ID}/lock`, async (route) => {
      if (route.request().method() === "DELETE") {
        await route.fulfill({ status: 204, body: "" });
        return;
      }
      acquisitions += 1;
      if (acquisitions > 1) {
        await fulfillJson(route, { detail: "File is locked for editing by demo-admin" }, 409);
        return;
      }
      await fulfillJson(route, {
        lock_id: "reload-lock",
        lock_capability: "reload-capability",
        operation_id: "reload-operation",
        file_path: DEMO_PATH,
        locked_by: "demo-admin",
        locked_at: "2026-10-19T12:00:00Z",
      });
    });
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/lock/heartbeat*`, async (route) => {
      expect(route.request().postDataJSON()).toEqual({
        lock_id: "reload-lock",
        lock_capability: "reload-capability",
        operation_id: "reload-operation",
      });
      heartbeats += 1;
      await route.fulfill({ status: 204, body: "" });
    });
    await openMarkdownViewer(page);
    await page.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveAttribute("contenteditable", "true");
    if (reloadKind === "browser") {
      await page.reload();
    } else {
      await Promise.all([page.waitForEvent("domcontentloaded"), page.evaluate(() => window.location.reload())]);
    }
    await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveAttribute("contenteditable", "true");
    await expect(page).toHaveURL(/mode=edit/);
    expect(acquisitions).toBe(1);
    expect(heartbeats).toBeGreaterThanOrEqual(1);
    await expect(page.getByText(/Unable to enter edit mode/)).toHaveCount(0);
    await page.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page).not.toHaveURL(/mode=edit/);
    await expect.poll(() => page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.startsWith("sambee:edit-lock:")))).toEqual([]);
  });
}

for (const layout of ["desktop", "compact"] as const) {
  test(`${layout} Ctrl+D downloads the focused file`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello" });
    await page.goto("/browse/smb/demo");
    await page.getByTestId("file-list-container").press("ArrowDown");
    await expect(page.getByRole("button", { name: `File: ${DEMO_PATH}` })).toHaveAttribute("data-selected", "true");
    // The browser starts the download itself, so the test cannot intercept the request.
    await page.evaluate(() => document.addEventListener("click", event => {
      const link = event.target;
      if (!(link instanceof HTMLAnchorElement) || !link.download) return;
      event.preventDefault();
      Object.assign(window, { nativeDownload: { path: new URL(link.href).pathname, filename: link.download } });
    }));
    await page.keyboard.press("Control+d");
    await expect.poll(() => page.evaluate(() => Reflect.get(window, "nativeDownload"))).toEqual({ path: "/api/viewer/download-intents/test-ticket", filename: DEMO_PATH });
  });

  test(`${layout} Ctrl+D downloads the current selection as a ZIP`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeDirectory: true });
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/download-selection`, async (route) => {
      await fulfillJson(route, { detail: "Download intentionally blocked in E2E" }, 503);
    });
    await page.goto("/browse/smb/demo");
    // Ctrl+A selects only the items that are already in the list.
    await expect(page.getByRole("button", { name: `File: ${DEMO_PATH}` })).toBeVisible();
    await page.getByTestId("file-list-container").focus();
    await page.keyboard.press("Control+a");
    const downloadRequest = page.waitForRequest((request) =>
      request.url().endsWith(`/api/browse/${DEMO_CONNECTION_ID}/download-selection`)
    );
    await page.keyboard.press("Control+d");
    const request = await downloadRequest;
    expect(request.method()).toBe("POST");
    expect(request.postDataJSON()).toEqual(expect.arrayContaining([DEMO_PATH, DEMO_DIRECTORY]));
  });

  test(`${layout} Ctrl+D downloads a focused ZIP member`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeZip: true });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button", { name: `File: ${DEMO_ARCHIVE}` }).click();
    await page.getByTestId("file-list-container").press("ArrowDown");
    await expect(page.getByRole("button", { name: "File: member.txt" })).toHaveAttribute("data-selected", "true");
    const downloadRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/viewer/download-intents");
    await page.keyboard.press("Control+d");
    expect((await downloadRequest).postDataJSON()).toMatchObject({ path: DEMO_ARCHIVE, member_path: "member.txt" });
  });

  test(`${layout} Ctrl+D asks for a selection when the file list is empty of selections`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello" });
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/list**`, async (route) => {
      await fulfillJson(route, { path: "/", items: [] });
    });
    await page.goto("/browse/smb/demo");
    await page.getByTestId("file-list-container").focus();
    await page.keyboard.press("Control+d");
    await expect(page.getByText("Select one or more items to download.")).toBeVisible();
  });

  test(`${layout} file menu dispatches a physical download request`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello" });
    const downloadRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/viewer/download-intents");
    await page.goto("/browse/smb/demo");
    if (layout === "compact") {
      await page.getByRole("button", { name: `More actions for ${DEMO_PATH}` }).click();
      await page.getByRole("menuitem", { name: "Download" }).click();
    } else {
      await page.getByRole("button", { name: `File: ${DEMO_PATH}` }).click({ button: "right" });
      await page.getByRole("button", { name: "Download" }).click();
    }
    expect((await downloadRequest).postDataJSON()).toMatchObject({ path: DEMO_PATH });
  });

  test(`${layout} directory download requests a temporary ZIP without saving`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeDirectory: true });
    const downloadRequest = page.waitForRequest((request) =>
      request.url().endsWith(`/api/browse/${DEMO_CONNECTION_ID}/download-selection`)
    );
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/download-selection`, async (route) => {
      await fulfillJson(route, { detail: "Download intentionally blocked in E2E" }, 503);
    });
    await page.goto("/browse/smb/demo");
    if (layout === "compact") {
      await page.getByRole("button", { name: `More actions for ${DEMO_DIRECTORY}` }).click();
      await page.getByRole("menuitem", { name: "Download" }).click();
    } else {
      await page.getByRole("button", { name: `Folder: ${DEMO_DIRECTORY}` }).click({ button: "right" });
      await page.getByRole("button", { name: "Download" }).click();
    }
    const request = await downloadRequest;
    expect(request.method()).toBe("POST");
    expect(request.postDataJSON()).toEqual([DEMO_DIRECTORY]);
  });

  test(`${layout} ZIP member directory download requests a temporary archive`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeZip: true });
    const downloadRequest = page.waitForRequest((request) =>
      request.url().endsWith(`/api/browse/${DEMO_CONNECTION_ID}/archive/download-selection`)
    );
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/archive/download-selection`, async (route) => {
      await fulfillJson(route, { detail: "Download intentionally blocked in E2E" }, 503);
    });
    await page.goto("/browse/smb/demo");
    await page.getByRole("button", { name: `File: ${DEMO_ARCHIVE}` }).click();
    if (layout === "compact") {
      await page.getByRole("button", { name: `More actions for ${DEMO_DIRECTORY}` }).click();
      await page.getByRole("menuitem", { name: "Download" }).click();
    } else {
      await page.getByRole("button", { name: `Folder: ${DEMO_DIRECTORY}` }).click({ button: "right" });
      await page.getByRole("button", { name: "Download" }).click();
    }
    const request = await downloadRequest;
    expect(request.method()).toBe("POST");
    expect(request.postDataJSON()).toEqual({ archive_path: DEMO_ARCHIVE, paths: [DEMO_DIRECTORY] });
  });

  test(`${layout} ZIP file member download requests original content`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeZip: true });
    const downloadRequest = page.waitForRequest((request) => new URL(request.url()).pathname === "/api/viewer/download-intents");
    await page.goto("/browse/smb/demo");
    await page.getByRole("button", { name: `File: ${DEMO_ARCHIVE}` }).click();
    if (layout === "compact") {
      await page.getByRole("button", { name: "More actions for member.txt" }).click();
      await page.getByRole("menuitem", { name: "Download" }).click();
    } else {
      await page.getByTestId("file-list-container").press("ArrowDown");
      await expect(page.getByRole("button", { name: "File: member.txt" })).toHaveAttribute("data-selected", "true");
      await page.getByRole("button", { name: "Download" }).click();
    }
    const request = await downloadRequest;
    expect(request.postDataJSON()).toMatchObject({ path: DEMO_ARCHIVE, member_path: "member.txt" });
  });

  test(`${layout} directory ZIP preparation reports a size-limit failure`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeDirectory: true });
    let releaseResponse: () => void = () => undefined;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/download-selection`, async (route) => {
      await responseGate;
      await fulfillJson(route, { detail: "temporary_archive_size_limit_exceeded" }, 413);
    });
    await page.goto("/browse/smb/demo");
    if (layout === "compact") {
      await page.getByRole("button", { name: `More actions for ${DEMO_DIRECTORY}` }).click();
      await page.getByRole("menuitem", { name: "Download" }).click();
    } else {
      await page.getByRole("button", { name: `Folder: ${DEMO_DIRECTORY}` }).click({ button: "right" });
      await page.getByRole("button", { name: "Download" }).click();
    }
    await expect(page.getByText("Preparing archive")).toBeVisible();
    releaseResponse();
    await expect(page.getByText("The selected ZIP exceeds the temporary download size limit.")).toBeVisible();
  });

  test(`${layout} cancels directory ZIP preparation before any download response`, async ({ page }) => {
    if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
    await mockMarkdownViewerApi(page, { initialMarkdown: "hello", includeDirectory: true });
    let releaseResponse: () => void = () => undefined;
    const responseGate = new Promise<void>((resolve) => {
      releaseResponse = resolve;
    });
    await page.route(`**/api/browse/${DEMO_CONNECTION_ID}/download-selection`, async (route) => {
      await responseGate;
      await route.abort("failed").catch(() => undefined);
    });
    await page.goto("/browse/smb/demo");
    if (layout === "compact") {
      await page.getByRole("button", { name: `More actions for ${DEMO_DIRECTORY}` }).click();
      await page.getByRole("menuitem", { name: "Download" }).click();
    } else {
      await page.getByRole("button", { name: `Folder: ${DEMO_DIRECTORY}` }).click({ button: "right" });
      await page.getByRole("button", { name: "Download" }).click();
    }
    await expect(page.getByText("Preparing archive")).toBeVisible();
    // The tooltip of the Download button can cover the notice.
    await page.mouse.move(0, 0);
    await page.getByRole("button", { name: "Cancel" }).click();
    releaseResponse();
    await expect(page.getByText("Preparing archive")).toBeHidden();
  });
}

for (const layout of ["desktop", "compact"] as const) {
test(`${layout} Ctrl+U opens the upload picker for the active folder`, async ({ page }) => {
  if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
  await mockMarkdownViewerApi(page, {
    initialMarkdown: "hello",
    onTransferStream: async (route) => {
      await fulfillJson(route, { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } });
    },
  });
  await page.goto("/browse/smb/demo");
  await page.getByTestId("file-list-container").focus();
  const fileChooser = page.waitForEvent("filechooser");
  await page.keyboard.press("Control+u");
  await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  await (await fileChooser).setFiles({ name: "shortcut.txt", mimeType: "text/plain", buffer: Buffer.from("shortcut") });
  await expect(page.getByText("Uploaded 1 file")).toBeVisible();
});

test(`${layout} upload picker publishes two files in order`, async ({ page }) => {
  if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
  const uploadedPaths: string[] = [];
  await mockMarkdownViewerApi(page, {
    initialMarkdown: "hello",
    onTransferStream: async (route) => {
      const request = route.request();
      uploadedPaths.push(new URL(request.url()).searchParams.get("path") ?? "");
      expect(await request.headerValue("content-type")).toBe("application/octet-stream");
      await fulfillJson(route, { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } });
    },
  });
  await page.goto("/browse/smb/demo");
  const fileChooser = page.waitForEvent("filechooser");
  if (layout === "compact") {
    await page.getByRole("button", { name: "Create new item" }).click();
    await page.getByRole("menuitem", { name: "Upload files", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Upload" }).click();
    await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  }
  await (await fileChooser).setFiles([
    { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first") },
    { name: "second.txt", mimeType: "text/plain", buffer: Buffer.from("second") },
  ]);
  await expect(page.getByText("Uploaded 2 files")).toBeVisible();
  expect(uploadedPaths).toEqual(["first.txt", "second.txt"]);
  // The notice stays open while the pointer is on it.
  await page.mouse.move(0, 0);
  await expect(page.getByText("Uploaded 2 files")).toBeHidden({ timeout: 8_000 });
});

test(`${layout} upload reports a failed file and continues the queue`, async ({ page }) => {
  if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
  const uploadedPaths: string[] = [];
  await mockMarkdownViewerApi(page, {
    initialMarkdown: "hello",
    onTransferStream: async (route) => {
      const path = new URL(route.request().url()).searchParams.get("path") ?? "";
      uploadedPaths.push(path);
      if (path === "first.txt") {
        await fulfillJson(route, { detail: "Temporary server error" }, 503);
      } else {
        await fulfillJson(route, { status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } });
      }
    },
  });
  await page.goto("/browse/smb/demo");
  const fileChooser = page.waitForEvent("filechooser");
  if (layout === "compact") {
    await page.getByRole("button", { name: "Create new item" }).click();
    await page.getByRole("menuitem", { name: "Upload files", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Upload" }).click();
    await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  }
  await (await fileChooser).setFiles([
    { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first") },
    { name: "second.txt", mimeType: "text/plain", buffer: Buffer.from("second") },
  ]);
  await expect(page.getByText("Uploaded 1 file · 1 failed")).toBeVisible();
  expect(uploadedPaths).toEqual(["first.txt", "second.txt"]);
});

test(`${layout} upload resolves a conflict before publishing the next file`, async ({ page }) => {
  if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
  const attempts: string[] = [];
  await mockMarkdownViewerApi(page, {
    initialMarkdown: "hello",
    existingFilePaths: ["first.txt"],
    onTransferStream: async (route) => {
      const url = new URL(route.request().url());
      const path = url.searchParams.get("path") ?? "";
      const policy = url.searchParams.get("target_resolution_policy") ?? "";
      attempts.push(`${path}:${policy}`);
      if (path === "first.txt" && policy === "ask") {
        await fulfillJson(route, { detail: "Destination already exists" }, 409);
      } else {
        await fulfillJson(route, { status: "completed", replaced: policy === "replace", effects: { source: "unchanged", destination: "mutated" }, });
      }
    },
  });
  await page.goto("/browse/smb/demo");
  const fileChooser = page.waitForEvent("filechooser");
  if (layout === "compact") {
    await page.getByRole("button", { name: "Create new item" }).click();
    await page.getByRole("menuitem", { name: "Upload files", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Upload" }).click();
    await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  }
  await (await fileChooser).setFiles([
    { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first") },
    { name: "second.txt", mimeType: "text/plain", buffer: Buffer.from("second") },
  ]);
  await page.getByRole("radio", { name: "Overwrite", exact: true }).check();
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("Uploaded 2 files")).toBeVisible();
  expect(attempts).toEqual(["first.txt:ask", "first.txt:replace", "second.txt:ask"]);
});

test(`${layout} upload cancellation stops the queue and reports an uncertain current file`, async ({ page }) => {
  if (layout === "compact") await page.setViewportSize({ width: 390, height: 780 });
  const attempts: string[] = [];
  let releaseResponse: () => void = () => undefined;
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  await mockMarkdownViewerApi(page, {
    initialMarkdown: "hello",
    onTransferStream: async (route) => {
      attempts.push(new URL(route.request().url()).searchParams.get("path") ?? "");
      await responseGate;
      await route.abort("failed").catch(() => undefined);
    },
  });
  await page.goto("/browse/smb/demo");
  const firstUpload = page.waitForRequest((request) => request.url().includes(`/api/browse/${DEMO_CONNECTION_ID}/transfer-stream`));
  const fileChooser = page.waitForEvent("filechooser");
  if (layout === "compact") {
    await page.getByRole("button", { name: "Create new item" }).click();
    await page.getByRole("menuitem", { name: "Upload files", exact: true }).click();
  } else {
    await page.getByRole("button", { name: "Upload" }).click();
    await page.getByRole("menuitem", { name: "Files", exact: true }).click();
  }
  await (await fileChooser).setFiles([
    { name: "first.txt", mimeType: "text/plain", buffer: Buffer.from("first") },
    { name: "second.txt", mimeType: "text/plain", buffer: Buffer.from("second") },
  ]);
  await firstUpload;
  await expect(page.getByText("Uploading first.txt (1/2) · Sending")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  releaseResponse();
  await expect(page.getByText("Uploaded 0 files · 1 outcome uncertain, 1 cancelled")).toBeVisible();
  expect(attempts).toEqual(["first.txt"]);
});
}

async function enterMarkdownEditMode(page: Page): Promise<void> {
  await (await viewerCommand(page, "Edit")).click();
  await page.getByRole("textbox", { name: "Markdown editor" }).waitFor();
}

interface SourceResponsivenessProbe {
  measures: { name: string; startTime: number; duration: number; detail: Record<string, unknown> }[];
  jobs: { url: string; ranges: number; rangeBatches: number; changeChunks: number; changeUnits: number; maximumChunkUnits: number; terminated: boolean }[];
  timerGaps: number[];
  completionMs: number | null;
  stop: () => void;
}

interface SourceTypingProbe {
  inputs: { key: string; trusted: boolean; at: number; firstFrameMs: number | null; twoFrameMs: number | null }[];
  measures: { name: string; startTime: number; duration: number; detail: { revision?: number; documentUnits: number } }[];
  gaps: number[];
  longTasks: { startTime: number; duration: number }[];
  longTasksSupported: boolean;
  stop: () => void;
}

for (const width of [1543, 390]) {
  test(`production progressive Markdown loading cancellation at ${width}px`, async ({ browser }, testInfo) => {
    test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
    const source = Array.from({ length: PROSE_ENVELOPE_PARAGRAPHS }, (_, index) => `Paragraph ${index + 1}: **formatted** needle and [link](https://example.com/).`).join("\n\n");
    const proxy = await createCacheableViewerProxy({ initialMarkdown: source });
    let context: BrowserContext | undefined;
    try {
      context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
      const page = await context.newPage();
      await page.goto("/browse/smb/demo");
      await page.getByRole("button", { name: "Later", exact: true }).click();
      await page.evaluate(() => {
        const nativeFrame = window.requestAnimationFrame.bind(window);
        const held: FrameRequestCallback[] = [];
        const probe = { hold: true, held, release: () => { probe.hold = false; for (const callback of held.splice(0)) nativeFrame(callback); } };
        (window as typeof window & { progressiveProbe: typeof probe }).progressiveProbe = probe;
        window.requestAnimationFrame = (callback) => nativeFrame((time) => {
          const stage = document.querySelector('[data-markdown-publication="loading"]');
          const viewport = document.querySelector('[data-testid="markdown-viewer-content"]');
          if (probe.hold && stage && viewport && stage.getBoundingClientRect().height >= viewport.clientHeight * 2) held.push(callback);
          else callback(time);
        });
      });
      const file = page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true }));
      await file.click();
      await page.waitForFunction(() => (window as typeof window & { progressiveProbe: { held: unknown[] } }).progressiveProbe.held.length > 0, undefined, { polling: 25 });
      const preview = page.locator('[data-markdown-search-root="true"]');
      expect(await preview.locator("p").count()).toBeLessThan(PROSE_ENVELOPE_PARAGRAPHS);
      for (const command of ["Search", "Edit", "Print"]) await expect(await viewerCommand(page, command)).toBeDisabled();
      // The open menu hides the rest of the page from assistive technology.
      await page.keyboard.press("Escape");
      await expect(page.getByRole("status", { name: "Loading...", exact: true })).toBeVisible();
      await expect(page.getByRole("status", { name: "Loading...", exact: true }).getByRole("progressbar")).toBeInViewport({ ratio: 1 });
      await testInfo.attach("progressive-loading", { body: await page.screenshot(), contentType: "image/png" });
      await page.emulateMedia({ media: "print" });
      await expect(preview).toBeHidden();
      await expect(page.getByText("The document is still loading. Close the print dialog and try again when loading finishes.", { exact: true })).toBeVisible();
      await page.emulateMedia({ media: null });
      await page.keyboard.press("Escape");
      await expect(preview).toHaveCount(0);
      await page.evaluate(() => (window as typeof window & { progressiveProbe: { release: () => void } }).progressiveProbe.release());
      await file.click();
      await expect(page.locator('[data-markdown-publication="complete"]')).toBeVisible();
      await expect(preview.locator("p")).toHaveCount(PROSE_ENVELOPE_PARAGRAPHS);
      for (const command of ["Search", "Print"]) await expect(await viewerCommand(page, command)).toBeEnabled();
      await page.keyboard.press("Escape");
      await expect(page.getByRole("status", { name: "Loading...", exact: true })).toHaveCount(0);
      await page.getByRole("button", { name: "Close", exact: true }).click();
      expect(proxy.errors).toEqual([]);
    } finally {
      await context?.close();
      await proxy.close();
    }
  });
}

for (const width of [1543, 390]) {
  for (const fixture of ["prose", "table"] as const) {
    test(`production prose table responsiveness ${fixture} at ${width}px`, { tag: PERFORMANCE_TAG }, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      const profiling = process.env.SAMBEE_E2E_TRACE === "1";
      test.skip(profiling && testInfo.project.name !== "chromium", "Load CPU profiling requires Chromium CDP");
      if (process.env.SAMBEE_E2E_MEMORY === "1" || (profiling && process.env.SAMBEE_E2E_BUDGETS === "1")) throw new Error("Document/scroll timing must run separately from GC and profiling");
      const paragraphs = Array.from({ length: PROSE_ENVELOPE_PARAGRAPHS }, (_, index) => `Paragraph ${index + 1}: **formatted** needle and [link](https://example.com/).`);
      const rows = Array.from({ length: TABLE_ENVELOPE_ROWS }, (_, index) => `| ${index + 1} | row ${index + 1} needle |`);
      const source = fixture === "prose" ? `${paragraphs.join("\n\n")}\n` : `| Key | Value |\n| --- | --- |\n${rows.join("\n")}\n`;
      const expectedBlocks = fixture === "prose" ? paragraphs.map((_, index) => `Paragraph ${index + 1}: formatted needle and link.`) : ["Key", "Value", ...rows.flatMap((_, index) => [`${index + 1}`, `row ${index + 1} needle`])];
      const expectedItems = fixture === "prose" ? PROSE_ENVELOPE_PARAGRAPHS : TABLE_ENVELOPE_ROWS;
      const proxy = await createCacheableViewerProxy({ initialMarkdown: source });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        const page = await context.newPage();
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.evaluate(({ fixture, expectedItems, profiling }) => {
          const probe = { openAt: null as number | null, completedMs: null as number | null, firstViewportMs: null as number | null, firstViewportItems: null as number | null, maximumTimerGap: 0, stop: () => {} };
          (window as typeof window & { proseTableProbe: typeof probe }).proseTableProbe = probe;
          let previousTick: number | undefined;
          let completing = false;
          document.addEventListener("click", () => { probe.openAt = performance.now(); previousTick = probe.openAt; if (profiling) performance.mark("sambee:viewer-load:start"); }, { once: true, capture: true });
          const timer = setInterval(() => {
            if (previousTick === undefined || probe.completedMs !== null) return;
            const now = performance.now();
            probe.maximumTimerGap = Math.max(probe.maximumTimerGap, now - previousTick);
            previousTick = now;
          }, 0);
          const observer = new MutationObserver(() => {
            const root = document.querySelector('[data-markdown-search-root="true"]');
            if (!root || completing || probe.openAt === null) return;
            const count = root.querySelectorAll(fixture === "prose" ? "p" : "tbody tr").length;
            const viewport = root.parentElement;
            if (probe.firstViewportMs === null && viewport && root.getBoundingClientRect().height >= viewport.clientHeight * 2) {
              probe.firstViewportMs = performance.now() - probe.openAt;
              probe.firstViewportItems = count;
            }
            if (count !== expectedItems) return;
            completing = true;
            requestAnimationFrame(() => requestAnimationFrame(() => { probe.completedMs = performance.now() - (probe.openAt as number); if (profiling) performance.mark("sambee:viewer-load:complete"); }));
          });
          observer.observe(document.body, { childList: true, subtree: true });
          probe.stop = () => { observer.disconnect(); clearInterval(timer); };
        }, { fixture, expectedItems, profiling });
        const profiler = profiling ? await context.newCDPSession(page) : undefined;
        const traceEvents: unknown[] = [];
        if (profiler) {
          profiler.on("Tracing.dataCollected", event => traceEvents.push(...event.value));
          await profiler.send("Profiler.enable");
          await profiler.send("Profiler.start");
          await profiler.send("Tracing.start", { categories: "devtools.timeline,blink.user_timing,v8", transferMode: "ReportEvents" });
        }
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await page.waitForFunction(() => (window as typeof window & { proseTableProbe: { completedMs: number | null } }).proseTableProbe.completedMs !== null);
        if (profiler) {
          const profile = await profiler.send("Profiler.stop");
          const tracingComplete = new Promise<void>(resolve => profiler.once("Tracing.tracingComplete", () => resolve()));
          await profiler.send("Tracing.end");
          await tracingComplete;
          expect(profile.profile.samples?.length ?? 0).toBeGreaterThan(0);
          expect(traceEvents).toEqual(expect.arrayContaining([
            expect.objectContaining({ name: "sambee:viewer-load:start", ph: "I" }),
            expect.objectContaining({ name: "sambee:viewer-load:complete", ph: "I" }),
          ]));
          await testInfo.attach("viewer-load-cpu-profile", { contentType: "application/json", body: JSON.stringify(profile) });
          await testInfo.attach("viewer-load-timeline", { contentType: "application/json", body: JSON.stringify({ traceEvents }) });
          await profiler.detach();
        }
        const load = await page.evaluate(() => {
          const probe = (window as typeof window & { proseTableProbe: { completedMs: number; firstViewportMs: number | null; firstViewportItems: number | null; maximumTimerGap: number; stop: () => void } }).proseTableProbe;
          probe.stop();
          return { documentCompletion: probe.completedMs, maximumTimerGap: probe.maximumTimerGap, firstViewportMs: probe.firstViewportMs, firstViewportItems: probe.firstViewportItems };
        });
        const preview = page.locator('[data-markdown-search-root="true"]');
        const initialRenderedText = await preview.textContent();
        expect(await preview.locator(fixture === "prose" ? "p" : "th, td").allTextContents()).toEqual(expectedBlocks);
        await expect(await viewerCommand(page, "Search")).toBeEnabled();
        if (width < 600) await page.keyboard.press("Escape");
        const scrolling = await preview.evaluate(async (root, steps) => {
          const scroller = root.parentElement;
          if (!(scroller instanceof HTMLElement) || scroller.scrollHeight <= scroller.clientHeight) throw new Error("Expected a scrollable full document");
          const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const nodes: Node[] = [];
          for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node);
          const intervals: number[] = [];
          const offsets: number[] = [];
          const start = performance.now();
          let previous: number | undefined;
          await new Promise<void>(resolve => {
            const frame = (now: number) => {
              if (previous !== undefined) intervals.push(now - previous);
              if (offsets.length === steps) { resolve(); return; }
              previous = now;
              scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * offsets.length / (steps - 1);
              offsets.push(scroller.scrollTop);
              requestAnimationFrame(frame);
            };
            requestAnimationFrame(frame);
          });
          const after = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          const unchanged = nodes.every(node => after.nextNode() === node) && after.nextNode() === null;
          const selection = window.getSelection();
          if (!selection || !nodes.length) throw new Error("Expected native selectable document text");
          const range = document.createRange();
          range.selectNodeContents(root);
          selection.removeAllRanges();
          selection.addRange(range);
          const selected = selection.toString();
          selection.removeAllRanges();
          return { intervals, offsets, elapsedMs: performance.now() - start, unchangedTextNodes: unchanged, sameRoot: document.querySelector('[data-markdown-search-root="true"]') === root, selectedText: selected, physicalRefreshHz: null };
        }, SCROLL_PROBE_STEPS);
        const intervals = [...scrolling.intervals].sort((left, right) => left - right);
        const p95 = intervals[Math.ceil(intervals.length * 0.95) - 1];
        if (p95 === undefined) throw new Error("Expected scroll frame intervals");
        const frameProxy = { p95, maximumMs: Math.max(...intervals), nominal60HzP95TargetMs: NOMINAL_60HZ_SCROLL_TARGETS_MS.p95, nominal60HzMaximumTargetMs: NOMINAL_60HZ_SCROLL_TARGETS_MS.maximum, status: "diagnostic", physicalRefreshHz: null, p95ExceedsNominal: p95 > NOMINAL_60HZ_SCROLL_TARGETS_MS.p95 };
        const budgets = { status: profiling ? "diagnostic" : load.documentCompletion <= VIEWER_TIMING_TARGETS_MS.documentCompletion && load.maximumTimerGap <= VIEWER_TIMING_TARGETS_MS.maximumTimerGap ? "pass" : "fail", documentCompletion: { observedMs: load.documentCompletion, targetMs: VIEWER_TIMING_TARGETS_MS.documentCompletion }, maximumTimerGap: { observedMs: load.maximumTimerGap, targetMs: VIEWER_TIMING_TARGETS_MS.maximumTimerGap } };
        await testInfo.attach("prose-table-responsiveness", { contentType: "application/json", body: JSON.stringify({ fixture, width, engine: testInfo.project.name, trial: testInfo.repeatEachIndex, browserVersion: browser.version(), sourceUnits: source.length, expectedItems, load, budgets, scrolling: { ...scrolling, selectedText: undefined }, frameProxy, enforced: process.env.SAMBEE_E2E_BUDGETS === "1", limitations: ["Programmatic main-thread scroll and rAF intervals, not wheel/touch/compositor smoothness or hardware paint", "Physical refresh rate and power mode unverified; no physical 60 Hz acceptance", "No eligible fenced syntax in these fixtures; syntax readiness is not applicable", "No application/native CPU attribution is inferred from interval or timer gaps"] }) });
        expect(scrolling.sameRoot && scrolling.unchangedTextNodes).toBe(true);
        expect(scrolling.offsets).toHaveLength(SCROLL_PROBE_STEPS);
        expect(scrolling.offsets[0]).toBe(0);
        expect(scrolling.offsets.at(-1)).toBeGreaterThan(0);
        expect(intervals).toHaveLength(SCROLL_PROBE_STEPS);
        expect(intervals.every(value => Number.isFinite(value) && value > 0)).toBe(true);
        expect(scrolling.selectedText).toContain(fixture === "prose" ? "Paragraph 1: formatted needle and link." : "row 1 needle");
        expect(scrolling.selectedText).toContain(fixture === "prose" ? `Paragraph ${expectedItems}: formatted needle and link.` : `row ${expectedItems} needle`);
        expect(await preview.textContent()).toBe(initialRenderedText);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(preview).toHaveCount(0);
        expect(proxy.errors).toEqual([]);
        expect(Number.isFinite(load.documentCompletion) && load.documentCompletion >= 0).toBe(true);
        expect(Number.isFinite(load.maximumTimerGap) && load.maximumTimerGap >= 0).toBe(true);
        if (process.env.SAMBEE_E2E_BUDGETS === "1") expect(budgets.status, JSON.stringify(budgets)).toBe("pass");
      } finally {
        await context?.close();
        await proxy.close();
      }
    });
  }
}

for (const width of [1543, 390]) {
  for (const fixture of ["dense", "long-line"] as const) {
    test(`production source typing ${fixture} at ${width}px`, { tag: PERFORMANCE_TAG }, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      if (process.env.SAMBEE_E2E_MEMORY === "1" || process.env.SAMBEE_E2E_TRACE === "1") throw new Error("Typing timing must run separately from GC and profiling");
      const initialMarkdown = `abc 123;${fixture === "dense" ? "\n" : " "}`.repeat(DENSE_SYNTAX_LINE_COUNT);
      const proxy = await createCacheableViewerProxy({ initialMarkdown, wordWrapEnabled: false });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        const page = await context.newPage();
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await enterMarkdownEditMode(page);
        const editor = page.getByRole("textbox", { name: "Markdown editor" });
        await editor.click();
        await page.keyboard.press("Control+End");
        await editor.evaluate(async element => {
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          const probe: SourceTypingProbe = { inputs: [], measures: [], gaps: [], longTasks: [], longTasksSupported: PerformanceObserver.supportedEntryTypes.includes("longtask"), stop: () => {} };
          (window as typeof window & { sourceTypingProbe: SourceTypingProbe }).sourceTypingProbe = probe;
          let previousTick: number | undefined;
          const timer = setInterval(() => {
            if (previousTick === undefined) return;
            const now = performance.now();
            probe.gaps.push(now - previousTick);
            previousTick = now;
          }, 0);
          const keydown = (event: Event) => {
            if (!(event instanceof KeyboardEvent) || event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;
            const sample = { key: event.key, trusted: event.isTrusted, at: performance.now(), firstFrameMs: null as number | null, twoFrameMs: null as number | null };
            previousTick ??= sample.at;
            probe.inputs.push(sample);
            requestAnimationFrame(() => {
              sample.firstFrameMs = performance.now() - sample.at;
              requestAnimationFrame(() => { sample.twoFrameMs = performance.now() - sample.at; });
            });
          };
          element.addEventListener("keydown", keydown, true);
          const measures = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              if (!entry.name.startsWith("sambee:source-editor:")) continue;
              const measure = entry as PerformanceMeasure;
              probe.measures.push({ name: measure.name, startTime: measure.startTime, duration: measure.duration, detail: measure.detail });
            }
          });
          measures.observe({ type: "measure" });
          const longTasks = probe.longTasksSupported ? new PerformanceObserver(list => {
            for (const entry of list.getEntries()) probe.longTasks.push({ startTime: entry.startTime, duration: entry.duration });
          }) : undefined;
          longTasks?.observe({ type: "longtask" });
          probe.stop = () => { clearInterval(timer); measures.disconnect(); longTasks?.disconnect(); element.removeEventListener("keydown", keydown, true); };
        });
        await page.keyboard.type(SOURCE_TYPING_PAYLOAD, { delay: SOURCE_TYPING_KEY_DELAY_MS });
        await page.waitForFunction(expected => {
          const probe = (window as typeof window & { sourceTypingProbe: SourceTypingProbe }).sourceTypingProbe;
          return probe.inputs.length === expected && probe.inputs.every(sample => sample.twoFrameMs !== null) && probe.measures.filter(entry => entry.name === "sambee:source-editor:publish").length === expected;
        }, SOURCE_TYPING_PAYLOAD.length);
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        const evidence = await page.evaluate(() => {
          const probe = (window as typeof window & { sourceTypingProbe: SourceTypingProbe }).sourceTypingProbe;
          probe.stop();
          return { inputs: probe.inputs, measures: probe.measures, gaps: probe.gaps, longTasks: probe.longTasks, longTasksSupported: probe.longTasksSupported };
        });
        const frames = evidence.inputs.map(sample => sample.twoFrameMs ?? Number.NaN).sort((left, right) => left - right);
        const maximumStage = (name: string) => { const stages = evidence.measures.filter(entry => entry.name === name); return stages.length ? Math.max(...stages.map(entry => entry.duration)) : null; };
        const budgets = evaluateSourceTypingBudgets({ keyboardTwoFrameP95: frames[Math.ceil(frames.length * 0.95) - 1], maximumTimerGap: evidence.gaps.length ? Math.max(...evidence.gaps) : null, serialization: maximumStage("sambee:source-editor:serialize"), synchronousPublication: maximumStage("sambee:source-editor:publish") });
        await testInfo.attach("source-typing", { contentType: "application/json", body: JSON.stringify({ fixture, width, engine: testInfo.project.name, trial: testInfo.repeatEachIndex, browserVersion: browser.version(), sourceUnits: initialMarkdown.length, inputCount: SOURCE_TYPING_PAYLOAD.length, keyDelayMs: SOURCE_TYPING_KEY_DELAY_MS, evidence, budgets, enforced: process.env.SAMBEE_E2E_BUDGETS === "1", limitations: ["Browser keydown-to-two-frame scheduling proxy, not hardware input or physical paint", "Long Task entries are whole-renderer observations, not isolated application CPU attribution", "Missing Long Tasks support is unmeasured, not a pass"] }) });
        expect(evidence.inputs.map(sample => sample.key).join("")).toBe(SOURCE_TYPING_PAYLOAD);
        expect(evidence.inputs.every(sample => sample.trusted)).toBe(true);
        for (const name of ["serialize", "publish", "normalize", "parent-update"]) {
          const stages = evidence.measures.filter(entry => entry.name === `sambee:source-editor:${name}`);
          expect(stages).toHaveLength(SOURCE_TYPING_PAYLOAD.length);
          expect(stages.map(entry => entry.detail.documentUnits)).toEqual(Array.from({ length: SOURCE_TYPING_PAYLOAD.length }, (_, index) => initialMarkdown.length + index + 1));
        }
        expect(budgets.metrics.filter(metric => metric.status === "invalid")).toEqual([]);
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => proxy.uploads.length).toBe(1);
        expect(await readUploadedFile(proxy.uploads)).toBe(`${initialMarkdown}${SOURCE_TYPING_PAYLOAD}`);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveCount(0);
        expect(proxy.errors).toEqual([]);
        if (process.env.SAMBEE_E2E_BUDGETS === "1") expect(budgets.status, JSON.stringify(budgets)).toBe("pass");
      } finally {
        await context?.close();
        await proxy.close();
      }
    });
  }
}

const SOURCE_REGEX_PARITY_FIXTURES = [
  { name: "zero-length", source: "alpha beta\nalpha\n", query: "(?=alpha)", replacement: "!", caseSensitive: false, wholeWord: false },
  { name: "case-sensitive", source: "Alpha alpha ALPHA alphabet alpha2\nalpha\n", query: "alpha", replacement: "done", caseSensitive: true, wholeWord: false },
  { name: "whole-word", source: "Alpha alpha alphabet alpha2 _alpha alpha_\nalpha\n", query: "alpha", replacement: "done", caseSensitive: false, wholeWord: true },
  { name: "large-output", source: "alpha\ntail\n", query: "alpha", replacement: "x".repeat(SOURCE_SEARCH_CHUNK_UNITS * 2 + 1), caseSensitive: false, wholeWord: false },
] as const;

function nativeSourceRegexOutcome(fixture: typeof SOURCE_REGEX_PARITY_FIXTURES[number]) {
  const query = new SearchQuery({ search: fixture.query, replace: fixture.replacement, regexp: true, literal: true, caseSensitive: fixture.caseSensitive, wholeWord: fixture.wholeWord });
  let state = EditorState.create({ doc: fixture.source, extensions: [search()] });
  state = state.update({ effects: setSearchQuery.of(query) }).state;
  const cursor = query.getCursor(state);
  let count = 0;
  for (let match = cursor.next(); !match.done; match = cursor.next()) count += 1;
  nativeReplaceAll({ get state() { return state; }, plugin: () => null, dispatch: (spec: TransactionSpec) => { state = state.update(spec).state; } } as unknown as EditorView);
  return { count, output: state.doc.toString() };
}

for (const width of [1543, 390]) {
  for (const fixture of SOURCE_REGEX_PARITY_FIXTURES) {
    test(`production source regex parity ${fixture.name} at ${width}px`, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      const expected = nativeSourceRegexOutcome(fixture);
      expect(expected.count).toBeGreaterThan(0);
      expect(expected.output).not.toBe(fixture.source);
      const proxy = await createCacheableViewerProxy({ initialMarkdown: fixture.source, wordWrapEnabled: false });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        await context.addInitScript(() => {
          const jobs: { url: string; terminated: boolean; changeChunks: number; continuedChunks: number; maximumChunkUnits: number; insertedUnits: number }[] = [];
          (window as typeof window & { sourceParityJobs: typeof jobs }).sourceParityJobs = jobs;
          const NativeWorker = window.Worker;
          window.Worker = class extends NativeWorker {
            private job: typeof jobs[number];
            constructor(url: string | URL, options?: WorkerOptions) {
              super(url, options);
              this.job = { url: String(url), terminated: false, changeChunks: 0, continuedChunks: 0, maximumChunkUnits: 0, insertedUnits: 0 };
              jobs.push(this.job);
              this.addEventListener("message", event => {
                const message = event.data;
                if (message?.type !== "change") return;
                this.job.changeChunks += 1;
                this.job.continuedChunks += Number(message.continued);
                this.job.insertedUnits += message.insert.length;
                this.job.maximumChunkUnits = Math.max(this.job.maximumChunkUnits, message.insert.length);
              });
            }
            terminate() { this.job.terminated = true; super.terminate(); }
          };
        });
        const page = await context.newPage();
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await enterMarkdownEditMode(page);
        await page.getByRole("textbox", { name: "Markdown editor" }).click();
        await page.keyboard.press("Control+h");
        const controls = page.getByRole("search");
        await controls.getByRole("button", { name: "Use regular expression", exact: true }).click();
        if (fixture.caseSensitive) await controls.getByRole("button", { name: "Match case", exact: true }).click();
        if (fixture.wholeWord) await controls.getByRole("button", { name: "Match whole word", exact: true }).click();
        await controls.getByRole("textbox", { name: "Find", exact: true }).fill(fixture.query);
        await controls.getByRole("textbox", { name: "Replace", exact: true }).fill(fixture.replacement);
        await expect(controls.getByText(`0 / ${expected.count}`, { exact: true })).toBeVisible();
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        await controls.getByRole("button", { name: "Replace all", exact: true }).click();
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        await expect(controls.getByRole("alert")).toHaveCount(0);
        await controls.getByRole("button", { name: "Close", exact: true }).click();
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => proxy.uploads.length).toBe(1);
        expect(await readUploadedFile(proxy.uploads)).toBe(expected.output);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveCount(0);
        await expect.poll(() => documentWorkers(page).length).toBe(0);
        const jobs = await page.evaluate(() => (window as typeof window & { sourceParityJobs: unknown[] }).sourceParityJobs);
        const replacements = (jobs as { changeChunks: number; continuedChunks: number; maximumChunkUnits: number; insertedUnits: number }[]).filter(job => job.changeChunks > 0);
        const replacement = onlyEntry(replacements, "replacement job");
        expect(replacement.maximumChunkUnits).toBeLessThanOrEqual(SOURCE_SEARCH_CHUNK_UNITS);
        if (fixture.name === "large-output") {
          expect(replacement.changeChunks).toBe(3);
          expect(replacement.continuedChunks).toBe(2);
          expect(replacement.insertedUnits).toBe(fixture.replacement.length);
        }
        await testInfo.attach("source-regex-parity", { contentType: "application/json", body: JSON.stringify({ fixture: fixture.name, width, count: expected.count, sourceUnits: fixture.source.length, outputUnits: expected.output.length, jobs, policy: "Functional parity with native CodeMirror commands; not timing or memory acceptance" }) });
        expect(proxy.errors).toEqual([]);
      } finally {
        await context?.close();
        await proxy.close();
      }
    });
  }
}

for (const width of [1543, 390]) {
  for (const fault of ["startup", "crash", "decode", "timeout", "delivery-cancel"] as const) {
    test(`production source regex lifecycle ${fault} at ${width}px`, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      const initialMarkdown = "abc 123;\n".repeat(DENSE_SYNTAX_LINE_COUNT);
      const proxy = await createCacheableViewerProxy({ initialMarkdown, wordWrapEnabled: false });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        await context.addInitScript((fault) => {
          const probe = { injected: 0, deliveredChanges: 0, jobs: [] as { sourceSearch: boolean; terminated: boolean }[], replay: () => {} };
          (window as typeof window & { sourceLifecycleProbe: typeof probe }).sourceLifecycleProbe = probe;
          const NativeWorker = window.Worker;
          window.Worker = class extends NativeWorker {
            private job: typeof probe.jobs[number];
            constructor(url: string | URL, options?: WorkerOptions) {
              const sourceSearch = String(url).includes("sourceRegexSearch.worker");
              if (sourceSearch && fault === "startup" && probe.injected === 0) {
                probe.injected += 1;
                throw new Error("Injected source-search construction failure");
              }
              super(url, options);
              this.job = { sourceSearch, terminated: false };
              probe.jobs.push(this.job);
              this.addEventListener("message", event => {
                if (!sourceSearch || probe.injected > 0) return;
                if (fault === "delivery-cancel") {
                  if (event.data?.type !== "change") return;
                  if (probe.deliveredChanges++ === 0) return;
                  event.stopImmediatePropagation();
                  probe.injected += 1;
                  const stale = event.data;
                  probe.replay = () => {
                    this.dispatchEvent(new MessageEvent("message", { data: stale }));
                    this.dispatchEvent(new MessageEvent("message", { data: { type: "complete", announcements: [], userEvent: "input.replace.all" } }));
                  };
                } else if (event.data?.type === "ready") {
                  event.stopImmediatePropagation();
                  probe.injected += 1;
                  if (fault === "crash") this.dispatchEvent(new ErrorEvent("error", { message: "Injected source-search execution failure", cancelable: true }));
                  if (fault === "decode") this.dispatchEvent(new MessageEvent("messageerror"));
                }
              }, { capture: true });
            }
            terminate() { this.job.terminated = true; super.terminate(); }
          };
        }, fault);
        const page = await context.newPage();
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await enterMarkdownEditMode(page);
        const editor = page.getByRole("textbox", { name: "Markdown editor" });
        await editor.click();
        await page.keyboard.press("Control+h");
        const controls = page.getByRole("search");
        await controls.getByRole("button", { name: "Use regular expression", exact: true }).click();
        await controls.getByRole("textbox", { name: "Find", exact: true }).fill("abc (123)");
        if (fault === "delivery-cancel") {
          await controls.getByRole("textbox", { name: "Replace", exact: true }).fill("replaced-$1");
          await expect(controls.getByText(`0 / ${DENSE_SYNTAX_LINE_COUNT}`, { exact: true })).toBeVisible();
          await page.mouse.move(0, 0);
          await expect(page.getByRole("tooltip")).toHaveCount(0);
          await controls.getByRole("button", { name: "Replace all", exact: true }).click();
          await page.waitForFunction(() => (window as typeof window & { sourceLifecycleProbe: { injected: number } }).sourceLifecycleProbe.injected === 1);
          await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
        } else {
          const messages = { startup: /requires a working dedicated worker/, crash: /worker failed/, decode: /could not be decoded/, timeout: /did not start/ };
          await expect(controls.getByRole("alert")).toContainText(messages[fault]);
          await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
          await page.mouse.move(0, 0);
          await expect(page.getByRole("tooltip")).toHaveCount(0);
          await controls.getByRole("button", { name: "Next match", exact: true }).click();
          await expect(controls.getByText(new RegExp(`^\\d+ / ${DENSE_SYNTAX_LINE_COUNT}$`))).toBeVisible();
          await expect(controls.getByRole("alert")).toHaveCount(0);
        }
        await editor.focus();
        await page.keyboard.press("Control+End");
        await page.keyboard.type("!");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        if (fault === "delivery-cancel") await page.evaluate(() => (window as typeof window & { sourceLifecycleProbe: { replay: () => void } }).sourceLifecycleProbe.replay());
        await controls.getByRole("button", { name: "Close", exact: true }).click();
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => proxy.uploads.length).toBe(1);
        expect(await readUploadedFile(proxy.uploads)).toBe(`${initialMarkdown}!`);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveCount(0);
        await expect.poll(() => documentWorkers(page).length).toBe(0);
        const evidence = await page.evaluate(() => {
          const probe = (window as typeof window & { sourceLifecycleProbe: { injected: number; deliveredChanges: number; jobs: { sourceSearch: boolean; terminated: boolean }[] } }).sourceLifecycleProbe;
          return { injected: probe.injected, deliveredChanges: probe.deliveredChanges, jobs: probe.jobs };
        });
        expect(evidence.injected).toBe(1);
        expect(evidence.jobs.filter(job => job.sourceSearch).length).toBeGreaterThan(1);
        if (fault === "delivery-cancel") expect(evidence.deliveredChanges).toBe(2);
        await testInfo.attach("source-regex-lifecycle", { contentType: "application/json", body: JSON.stringify({ fault, width, evidence, policy: "Test-only constructor/event/ready-message injection; functional recovery and stale-delivery rejection, not timing or memory acceptance" }) });
        expect(proxy.errors).toEqual([]);
      } finally {
        await context?.close();
        await proxy.close();
      }
    });
  }
}

interface ReplacementFeedbackProbe {
  hold: boolean;
  additions: number;
  frames: { width: number; height: number; original: boolean; animation: string }[];
  release: () => void;
}

for (const width of [1543, 390]) {
  for (const regexp of [false, true]) {
    test(`production replacement feedback ${regexp ? "regex keyboard" : "literal toolbar"} at ${width}px`, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      const initialMarkdown = `${"abc 123;\n".repeat(DENSE_SYNTAX_LINE_COUNT)}tail`;
      const replacement = "x".repeat(DENSE_EXPANSION_REPLACEMENT_UNITS);
      const expected = `${`${replacement};\n`.repeat(DENSE_SYNTAX_LINE_COUNT)}tail`;
      const proxy = await createCacheableViewerProxy({ initialMarkdown, wordWrapEnabled: false });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        await context.addInitScript(() => {
          const nativeFrame = window.requestAnimationFrame.bind(window);
          const held: FrameRequestCallback[] = [];
          const probe: ReplacementFeedbackProbe = { hold: false, additions: 0, frames: [], release: () => {
            probe.hold = false;
            for (const callback of held.splice(0)) nativeFrame(callback);
          } };
          (window as typeof window & { replacementFeedbackProbe: ReplacementFeedbackProbe }).replacementFeedbackProbe = probe;
          window.requestAnimationFrame = callback => nativeFrame(time => {
            if (probe.hold && document.querySelector(".sambee-source-replacement-feedback")) held.push(callback);
            else callback(time);
          });
          new MutationObserver(records => {
            for (const record of records) for (const node of record.addedNodes) {
              if (!(node instanceof HTMLElement) || !node.matches(".sambee-source-replacement-feedback")) continue;
              probe.additions += 1;
              nativeFrame(() => {
                const rect = node.getBoundingClientRect();
                probe.frames.push({ width: rect.width, height: rect.height, original: Boolean(document.querySelector(".cm-content")?.textContent?.includes("abc 123")), animation: node.querySelector("span")?.getAnimations()[0]?.playState ?? "unavailable" });
              });
            }
          }).observe(document, { childList: true, subtree: true });
        });
        const page = await context.newPage();
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await enterMarkdownEditMode(page);
        const editor = page.getByRole("textbox", { name: "Markdown editor" });
        await editor.click();
        await page.keyboard.press("Control+h");
        const controls = page.getByRole("search");
        if (regexp) await controls.getByRole("button", { name: "Use regular expression", exact: true }).click();
        const find = controls.getByRole("textbox", { name: "Find", exact: true });
        const replace = controls.getByRole("textbox", { name: "Replace", exact: true });
        await find.fill("tail");
        await replace.fill("done");
        await expect(controls.getByText(/^[01] \/ 1$/)).toBeVisible();
        await page.mouse.move(0, 0);
        await controls.getByRole("button", { name: "Replace all", exact: true }).click();
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        expect(await page.evaluate(() => (window as typeof window & { replacementFeedbackProbe: ReplacementFeedbackProbe }).replacementFeedbackProbe.additions)).toBe(0);
        await editor.focus();
        await page.keyboard.press("Control+z");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
        await find.fill("abc 123");
        await replace.fill(replacement);
        await expect(controls.getByText(`0 / ${DENSE_SYNTAX_LINE_COUNT}`, { exact: true })).toBeVisible();
        await page.evaluate(() => { (window as typeof window & { replacementFeedbackProbe: ReplacementFeedbackProbe }).replacementFeedbackProbe.hold = true; });
        if (regexp) { await replace.focus(); await replace.press("Control+Alt+Enter"); }
        else await controls.getByRole("button", { name: "Replace all", exact: true }).click();
        const feedback = page.locator(".sambee-source-replacement-feedback");
        await expect(feedback).toBeVisible();
        await expect(feedback).toHaveAttribute("role", "status");
        await expect(editor).toHaveAttribute("aria-busy", "true");
        await expect.poll(() => page.evaluate(() => (window as typeof window & { replacementFeedbackProbe: ReplacementFeedbackProbe }).replacementFeedbackProbe.frames.length)).toBeGreaterThan(0);
        await testInfo.attach("replacement-feedback.png", { body: await page.screenshot(), contentType: "image/png" });
        const frames = await page.evaluate(() => (window as typeof window & { replacementFeedbackProbe: ReplacementFeedbackProbe }).replacementFeedbackProbe.frames);
        expect(frames.every(frame => frame.width > 0 && frame.height > 0 && frame.original && frame.animation === "running")).toBe(true);
        await page.evaluate(() => (window as typeof window & { replacementFeedbackProbe: ReplacementFeedbackProbe }).replacementFeedbackProbe.release());
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        await expect(feedback).toHaveCount(0);
        await expect(editor).not.toHaveAttribute("aria-busy");
        await editor.focus();
        await page.keyboard.press("Control+z");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
        await page.keyboard.press("Control+Shift+Z");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        await controls.getByRole("button", { name: "Close", exact: true }).click();
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => proxy.uploads.length).toBe(1);
        expect(await readUploadedFile(proxy.uploads)).toBe(expected);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(editor).toHaveCount(0);
        await expect(feedback).toHaveCount(0);
        expect(errors).toEqual([]);
        expect(proxy.errors).toEqual([]);
        await testInfo.attach("replacement-feedback", { contentType: "application/json", body: JSON.stringify({ width, regexp, frames, exactSaveUnits: expected.length, policy: "Functional feedback/paint and atomic-history check with held animation frames; not timing acceptance." }) });
      } finally {
        await context?.close();
        await proxy.close();
      }
    });
  }
}

for (const width of [1543, 390]) {
  for (const fixture of ["dense", "long-line"] as const) {
    for (const expansion of [false, true]) {
    test(`production source ${expansion ? "dense expansion" : "responsiveness"} ${fixture} at ${width}px`, { tag: PERFORMANCE_TAG }, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      const profiling = process.env.SAMBEE_E2E_TRACE === "1";
      const memoryMode = process.env.SAMBEE_E2E_MEMORY === "1";
      const diagnostic = profiling || memoryMode;
      test.skip(diagnostic && testInfo.project.name !== "chromium", "Source memory/CPU diagnostics require Chromium CDP");
      if ((memoryMode && profiling) || (diagnostic && process.env.SAMBEE_E2E_BUDGETS === "1")) throw new Error("Source timing, GC and tracing must run separately");
      const initialMarkdown = `abc 123;${fixture === "dense" ? "\n" : " "}`.repeat(DENSE_SYNTAX_LINE_COUNT);
      const replacement = expansion ? "x".repeat(DENSE_EXPANSION_REPLACEMENT_UNITS) : "replaced-$1";
      const expectedMarkdown = initialMarkdown.replace(/abc (123)/g, replacement);
      if (expansion) {
        expect(initialMarkdown).toHaveLength(54_000);
        expect(expectedMarkdown).toHaveLength(DENSE_EXPANSION_OUTPUT_UNITS);
      }
      const proxy = await createCacheableViewerProxy({ initialMarkdown, wordWrapEnabled: false });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        await context.addInitScript(() => {
          const probe: SourceResponsivenessProbe = { measures: [], jobs: [], timerGaps: [], completionMs: null, stop: () => {} };
          (window as typeof window & { sourceResponsivenessProbe: SourceResponsivenessProbe }).sourceResponsivenessProbe = probe;
          const NativeWorker = window.Worker;
          window.Worker = class extends NativeWorker {
            private job: SourceResponsivenessProbe["jobs"][number];
            constructor(url: string | URL, options?: WorkerOptions) {
              super(url, options);
              this.job = { url: String(url), ranges: 0, rangeBatches: 0, changeChunks: 0, changeUnits: 0, maximumChunkUnits: 0, terminated: false };
              probe.jobs.push(this.job);
              this.addEventListener("message", event => {
                const message = event.data;
                if (message?.type === "ranges") { this.job.ranges += message.ranges.length; this.job.rangeBatches += 1; }
                if (message?.type === "change") { this.job.changeChunks += 1; this.job.changeUnits += message.insert.length; this.job.maximumChunkUnits = Math.max(this.job.maximumChunkUnits, message.insert.length); }
              });
            }
            terminate() { this.job.terminated = true; super.terminate(); }
          };
          let commandStart: number | undefined;
          let previousTick: number | undefined;
          const timer = window.setInterval(() => {
            if (commandStart === undefined || probe.completionMs !== null) return;
            const now = performance.now();
            if (previousTick !== undefined) probe.timerGaps.push(now - previousTick);
            previousTick = now;
          }, 0);
          document.addEventListener("click", event => {
            if (!(event.target instanceof Element) || !event.target.closest('button[aria-label="Replace all"]')) return;
            commandStart = performance.now();
            previousTick = commandStart;
          }, true);
          const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) {
              if (!entry.name.startsWith("sambee:source-")) continue;
              const measure = entry as PerformanceMeasure;
              probe.measures.push({ name: measure.name, startTime: measure.startTime, duration: measure.duration, detail: measure.detail });
              if (measure.name === "sambee:source-search:commit" && measure.detail.operation === "replace-all") {
                const start = commandStart;
                if (start === undefined) continue;
                const observeParentUpdate = () => {
                  if (!document.querySelector('[role="status"][aria-label="Unsaved changes"]')) {
                    requestAnimationFrame(observeParentUpdate);
                    return;
                  }
                  requestAnimationFrame(() => requestAnimationFrame(() => { probe.completionMs = performance.now() - start; }));
                };
                requestAnimationFrame(observeParentUpdate);
              }
            }
          });
          observer.observe({ type: "measure" });
          probe.stop = () => { observer.disconnect(); clearInterval(timer); };
        });
        const page = await context.newPage();
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        const memorySession = memoryMode ? await context.newCDPSession(page) : undefined;
        const memorySamples: { stage: string; usedSize: number; totalSize: number }[] = [];
        const sampleMemory = async (stage: string) => {
          if (!memorySession) return;
          await memorySession.send("HeapProfiler.collectGarbage");
          const heap = await memorySession.send("Runtime.getHeapUsage");
          memorySamples.push({ stage, usedSize: heap.usedSize, totalSize: heap.totalSize });
        };
        await sampleMemory("pre-open");
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await enterMarkdownEditMode(page);
        const editor = page.getByRole("textbox", { name: "Markdown editor" });
        await editor.click();
        await page.keyboard.press("Control+h");
        const search = page.getByRole("search");
        await search.getByRole("button", { name: "Use regular expression", exact: true }).click();
        await search.getByRole("textbox", { name: "Find", exact: true }).fill("abc (123)");
        await search.getByRole("textbox", { name: "Replace", exact: true }).fill(replacement);
        await expect(search.getByText(`0 / ${DENSE_SYNTAX_LINE_COUNT}`, { exact: true })).toBeVisible();
        await sampleMemory("counted-results");
        await page.mouse.move(0, 0);
        await expect(page.getByRole("tooltip")).toHaveCount(0);
        const profiler = profiling ? await context.newCDPSession(page) : undefined;
        if (profiler) {
          await profiler.send("Profiler.enable");
          await profiler.send("Profiler.start");
        }
        await search.getByRole("button", { name: "Replace all", exact: true }).click();
        await page.waitForFunction(() => (window as typeof window & { sourceResponsivenessProbe: SourceResponsivenessProbe }).sourceResponsivenessProbe.completionMs !== null);
        await expect(search.getByText("0 / 0", { exact: true })).toBeVisible();
        await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
        await sampleMemory("post-replacement");
        const evidence = await page.evaluate(() => {
          const probe = (window as typeof window & { sourceResponsivenessProbe: SourceResponsivenessProbe }).sourceResponsivenessProbe;
          probe.stop();
          return { measures: probe.measures, jobs: probe.jobs, completionMs: probe.completionMs, maximumTimerGap: probe.timerGaps.length ? Math.max(...probe.timerGaps) : null };
        });
        if (profiler) {
          const profile = await profiler.send("Profiler.stop");
          await testInfo.attach("source-dispatch-cpu-profile", { contentType: "application/json", body: JSON.stringify(profile) });
          await profiler.detach();
        }
        const commit = evidence.measures.filter(entry => entry.name === "sambee:source-search:commit" && entry.detail.operation === "replace-all");
        const serialization = evidence.measures.filter(entry => entry.name === "sambee:source-editor:serialize");
        const publication = evidence.measures.filter(entry => entry.name === "sambee:source-editor:publish");
        const budgets = evaluateSourceResponsivenessBudgets({ atomicCommit: commit[0]?.duration, serialization: serialization[0]?.duration, synchronousPublication: publication[0]?.duration, maximumTimerGap: evidence.maximumTimerGap }, diagnostic);
        await testInfo.attach("source-responsiveness", { contentType: "application/json", body: JSON.stringify({ fixture, width, engine: testInfo.project.name, trial: testInfo.repeatEachIndex, operation: expansion ? "dense-expansion" : "original", surface: "markdown-source", cacheState: "fresh-context/fresh-workers", sourceUnits: initialMarkdown.length, outputUnits: expectedMarkdown.length, evidence, budgets, enforced: process.env.SAMBEE_E2E_BUDGETS === "1", command: `SAMBEE_E2E_PRODUCTION=1 SAMBEE_E2E_BUDGETS=1 npm run test:e2e:all -- --grep 'production source ${expansion ? "dense expansion" : "responsiveness"}' --workers=1 --repeat-each=3 --reporter=json`, limitations: ["Two animation frames are a scheduling proxy, not hardware paint or isolated React CPU", "Transfer counts are not retained/peak heap measurements", "Synchronous publication includes normalization and the parent callback, not deferred React work"] }) });
        expect(publication).toHaveLength(1);
        expect(evidence.measures.filter(entry => entry.name === "sambee:source-editor:normalize")).toHaveLength(1);
        expect(evidence.measures.filter(entry => entry.name === "sambee:source-editor:parent-update")).toHaveLength(1);
        expect(budgets.metrics.filter(metric => metric.status === "invalid")).toEqual([]);
        expect(onlyEntry(commit, "commit measurement").detail).toMatchObject({ documentUnits: initialMarkdown.length, changes: DENSE_SYNTAX_LINE_COUNT });
        expect(onlyEntry(serialization, "serialization measurement").detail.documentUnits).toBe(expectedMarkdown.length);
        expect(evidence.jobs.some(job => job.ranges === DENSE_SYNTAX_LINE_COUNT && job.rangeBatches > 1)).toBe(true);
        const replacementJobs = evidence.jobs.filter(job => job.changeChunks > 0);
        const replacementJob = onlyEntry(replacementJobs, "replacement job");
        expect(replacementJob.changeUnits).toBe((expansion ? DENSE_EXPANSION_REPLACEMENT_UNITS : "replaced-123".length) * DENSE_SYNTAX_LINE_COUNT);
        expect(replacementJob.maximumChunkUnits).toBeLessThanOrEqual(SOURCE_SEARCH_CHUNK_UNITS);
        await search.getByRole("button", { name: "Close", exact: true }).click();
        await editor.focus();
        await page.keyboard.press("Control+z");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
        await page.keyboard.press("Control+h");
        await search.getByRole("textbox", { name: "Find", exact: true }).fill("abc (123)");
        await expect(search.getByText(`0 / ${DENSE_SYNTAX_LINE_COUNT}`, { exact: true })).toBeVisible();
        await search.getByRole("button", { name: "Close", exact: true }).click();
        await editor.focus();
        await page.keyboard.press("Control+Shift+z");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
        await page.getByRole("button", { name: "Save", exact: true }).click();
        await expect.poll(() => proxy.uploads.length).toBe(1);
        expect(await readUploadedFile(proxy.uploads)).toBe(expectedMarkdown);
        await page.getByRole("button", { name: "Close", exact: true }).click();
        await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveCount(0);
        await expect.poll(() => documentWorkers(page).length).toBe(0);
        await sampleMemory("post-close");
        if (memorySession) {
          const loadedRendererHeapCeilingBytes = 64 * 1024 * 1024;
          await testInfo.attach("source-renderer-memory", { contentType: "application/json", body: JSON.stringify({ fixture, width, browserVersion: browser.version(), method: "Chromium CDP Runtime.getHeapUsage after HeapProfiler.collectGarbage at named boundaries", samples: memorySamples, loadedRendererHeapCeilingBytes, limitations: ["Observed post-GC renderer heap, not peak/worker/native/private-process memory", "Counted-results includes the whole loaded viewer, not isolated match-range bytes", "One close isn't six warmed close/reopen growth acceptance"] }) });
          expect(memorySamples.map(sample => sample.stage)).toEqual(["pre-open", "counted-results", "post-replacement", "post-close"]);
          for (const sample of memorySamples) expect(Number.isFinite(sample.usedSize) && sample.usedSize > 0).toBe(true);
          for (const sample of memorySamples.filter(sample => sample.stage === "counted-results" || sample.stage === "post-replacement")) expect(sample.usedSize).toBeLessThanOrEqual(loadedRendererHeapCeilingBytes);
          await memorySession.detach();
        }
        expect(proxy.errors).toEqual([]);
        if (process.env.SAMBEE_E2E_BUDGETS === "1") expect(budgets.status, JSON.stringify(budgets)).toBe("pass");
      } finally {
        await context?.close();
        await proxy.close();
      }
    });
    }
  }
}

for (const width of [1543, 390]) {
  for (const fixture of TABLE_EDIT_CASES) {
    test(`production large table editing ${fixture.name} at ${width}px`, { tag: PERFORMANCE_TAG }, async ({ browser }, testInfo) => {
      test.skip(process.env.SAMBEE_E2E_PRODUCTION !== "1", "Requires the normal production build");
      const profiling = process.env.SAMBEE_E2E_TRACE === "1";
      if (process.env.SAMBEE_E2E_MEMORY === "1" || (profiling && process.env.SAMBEE_E2E_BUDGETS === "1")) throw new Error("Table editing timing must run separately from GC and profiling");
      if (profiling && testInfo.project.name !== "chromium" && (process.env.MOZ_PROFILER_STARTUP !== "1" || !process.env.MOZ_PROFILER_SHUTDOWN)) throw new Error("Firefox table diagnostics require native startup profiling and a shutdown profile path");
      const startedAt = performance.now();
      const lifecycle: { stage: string; elapsedMs: number }[] = [];
      const recordStage = (stage: string) => lifecycle.push({ stage, elapsedMs: performance.now() - startedAt });
      const pageErrors: string[] = [];
      const rows = Array.from({ length: TABLE_ENVELOPE_ROWS }, (_, index) => `| ${index + 1} | row ${index + 1} needle |`);
      const source = `| Key | Value |\n| --- | --- |\n${rows.join("\n")}\n`;
      const cellWidth = Math.max(String(TABLE_ENVELOPE_ROWS).length, String(fixture.row).length + (fixture.action === "line-break" ? "<br>".length : 0) + TABLE_EDIT_PAYLOAD.length);
      const valueWidth = `row ${TABLE_ENVELOPE_ROWS} needle`.length;
      const expectedRows = rows.map((_, index) => {
        const value = `${index + 1}${index + 1 === fixture.row ? `${fixture.action === "line-break" ? "<br>" : ""}${TABLE_EDIT_PAYLOAD}` : ""}`;
        return `| ${value.padEnd(cellWidth)} | ${`row ${index + 1} needle`.padEnd(valueWidth)} |`;
      });
      const expected = `\n| ${"Key".padEnd(cellWidth)} | ${"Value".padEnd(valueWidth)} |\n| ${"-".repeat(cellWidth)} | ${"-".repeat(valueWidth)} |\n${expectedRows.join("\n")}\n`.replace("<br>", "<br />");
      const proxy = await createCacheableViewerProxy({ initialMarkdown: source });
      let context: BrowserContext | undefined;
      try {
        context = await browser.newContext({ viewport: { width, height: 900 }, serviceWorkers: "block", proxy: { server: proxy.url, bypass: "<-loopback>" } });
        const page = await context.newPage();
        page.on("pageerror", error => pageErrors.push(error.stack ?? error.message));
        const markPhase = async (phase: string) => {
          if (profiling) await page.evaluate(name => performance.mark(`sambee:table-phase:${name}`), phase);
        };
        await page.goto("/browse/smb/demo");
        await page.getByRole("button", { name: "Later", exact: true }).click();
        await page.getByRole("button", { name: DEMO_PATH, exact: true }).or(page.getByRole("button", { name: `File: ${DEMO_PATH}`, exact: true })).click();
        await enterMarkdownEditModeWithTable(page);
        await expect(page.locator(".tbl-data-cell")).toHaveCount(TABLE_ENVELOPE_ROWS * 2);
        const cell = page.locator(".tbl-data-cell .tbl-cell-view").nth((fixture.row - 1) * 2);
        const nested = await activateCellEditor(cell);
        await expect(nested).toHaveText(String(fixture.row));
        await page.keyboard.press("End");
        recordStage("cell-ready");
        await page.evaluate(() => {
          const probe = { content: document.activeElement, measures: [] as { name: string; duration: number; startTime: number; detail: unknown }[], inputs: [] as number[], gaps: [] as number[], events: [] as { type: string; phase: string; contentId: number | null; connected: boolean; trusted: boolean; key?: string; data?: string | null; inputType?: string; isComposing?: boolean; text: string | null; nested: boolean; prevented: boolean; activeText: string | null; selectionText: string | null }[], stop: () => {} };
          (window as typeof window & { tableEditProbe: typeof probe }).tableEditProbe = probe;
          let previous: number | undefined;
          const input = () => {
            const start = performance.now();
            previous ??= start;
            requestAnimationFrame(() => requestAnimationFrame(() => probe.inputs.push(performance.now() - start)));
          };
          document.addEventListener("beforeinput", input, true);
          const contentIds = new WeakMap<Element, number>();
          let nextContentId = 0;
          const observeInput = (event: Event) => {
            if (!(event.target instanceof Element) || probe.events.length >= 256) return;
            const content = event.target.closest(".cm-content");
            if (content && !contentIds.has(content)) contentIds.set(content, ++nextContentId);
            const record = (phase: string) => {
              if (probe.events.length >= 256) return;
              const selection = document.getSelection();
              probe.events.push({ type: event.type, phase, contentId: content ? contentIds.get(content) ?? null : null, connected: content?.isConnected ?? false, trusted: event.isTrusted, key: event instanceof KeyboardEvent ? event.key : undefined, data: event instanceof InputEvent || event instanceof CompositionEvent ? event.data : undefined, inputType: event instanceof InputEvent ? event.inputType : undefined, isComposing: event instanceof InputEvent ? event.isComposing : undefined, text: content?.closest(".tbl-cell-editor") ? content.textContent : null, nested: Boolean(content?.closest(".tbl-cell-editor")), prevented: event.defaultPrevented, activeText: document.activeElement?.closest(".tbl-cell-editor")?.textContent ?? null, selectionText: selection?.anchorNode?.textContent ?? null });
            };
            record("capture");
            queueMicrotask(() => record("after-event"));
          };
          const eventTypes = ["keydown", "beforeinput", "input", "compositionstart", "compositionend", "focusin", "focusout"];
          for (const type of eventTypes) document.addEventListener(type, observeInput, true);
          const timer = setInterval(() => {
            if (previous === undefined) return;
            const now = performance.now();
            probe.gaps.push(now - previous);
            previous = now;
          }, 0);
          const observer = new PerformanceObserver(list => {
            for (const entry of list.getEntries()) if (entry.name.startsWith("sambee:source-editor:") || entry.name.startsWith("sambee:edit-preparation:")) probe.measures.push({ name: entry.name, duration: entry.duration, startTime: entry.startTime, detail: entry instanceof PerformanceMeasure ? entry.detail : null });
          });
          observer.observe({ type: "measure" });
          probe.stop = () => { observer.disconnect(); clearInterval(timer); document.removeEventListener("beforeinput", input, true); for (const type of eventTypes) document.removeEventListener(type, observeInput, true); };
        });
        await captureViewerScheduling(page, testInfo, async () => {
        await markPhase("typing-start");
        let compositionMethod: string | null = null;
        const composing = fixture.action === "composition" || fixture.action === "composition-close";
        const saveOnClose = fixture.action === "close" || fixture.action === "composition-close";
          if (fixture.action === "line-break") await page.keyboard.press("Shift+Enter");
          if (composing && testInfo.project.name === "chromium") {
            compositionMethod = "Chromium CDP composition and commit with untrusted composition-end event; not physical IME";
            const session = await page.context().newCDPSession(page);
            try {
              await session.send("Input.imeSetComposition", { text: TABLE_EDIT_PAYLOAD, selectionStart: TABLE_EDIT_PAYLOAD.length, selectionEnd: TABLE_EDIT_PAYLOAD.length });
              await session.send("Input.insertText", { text: TABLE_EDIT_PAYLOAD });
            } finally { await session.detach(); }
          } else if (composing) {
            compositionMethod = "Firefox browser composition from Playwright text insertion; not physical IME acceptance";
            await page.keyboard.insertText(TABLE_EDIT_PAYLOAD);
          } else await page.keyboard.type(TABLE_EDIT_PAYLOAD, { delay: SOURCE_TYPING_KEY_DELAY_MS });
        recordStage("input-complete");
        await markPhase("typing-complete");
        await expect(nested).toBeFocused();
        await markPhase("save-start");
        if (saveOnClose) {
          await page.getByRole("button", { name: "Close", exact: true }).click();
          await page.getByRole("dialog").filter({ has: page.getByRole("heading", { name: "Unsaved changes", exact: true }) }).getByRole("button", { name: "Save", exact: true }).click();
        } else await page.getByRole("button", { name: "Save", exact: true }).click();
        recordStage("save-clicked");
        await testInfo.attach("large-table-input", { contentType: "application/json", body: JSON.stringify(await page.evaluate(() => (window as typeof window & { tableEditProbe: { events: unknown[] } }).tableEditProbe.events)) });
        await expect.poll(() => proxy.uploads.length).toBe(1);
        if (composing) {
          const compositionEvents = await page.evaluate(() => (window as typeof window & { tableEditProbe: { events: { type: string; trusted: boolean; phase: string; isComposing?: boolean }[] } }).tableEditProbe.events.filter(event => event.phase === "capture"));
          expect(compositionEvents.some(event => event.type === "compositionstart" && event.trusted)).toBe(true);
          expect(compositionEvents.some(event => event.type === "beforeinput" && event.isComposing && event.trusted)).toBe(true);
          expect(compositionEvents.some(event => event.type === "compositionend" && (event.trusted || testInfo.project.name === "chromium")), JSON.stringify(compositionEvents)).toBe(true);
        }
        const saved = await readUploadedFile(proxy.uploads);
        await testInfo.attach("large-table-save.txt", { contentType: "text/plain", body: saved });
        expect(saved === expected, `Exact canonical Save mismatch: expected ${expected.length} units, received ${saved.length}`).toBe(true);
        recordStage("save-verified");
        await markPhase("save-verified");
        const evidence = await page.evaluate(async () => {
          await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          const probe = (window as typeof window & { tableEditProbe: { content: Element | null; measures: { name: string; duration: number }[]; inputs: number[]; gaps: number[]; stop: () => void } }).tableEditProbe;
          probe.stop();
          return { measures: probe.measures, inputs: probe.inputs, gaps: probe.gaps, retainedCell: probe.content?.isConnected ?? false, cellFocused: document.activeElement === probe.content };
        });
        const frames = [...evidence.inputs].sort((left, right) => left - right);
        const maximumStage = (name: string) => { const stages = evidence.measures.filter(entry => entry.name === name); return stages.length ? Math.max(...stages.map(entry => entry.duration)) : null; };
        const budgets = evaluateSourceTypingBudgets({ keyboardTwoFrameP95: frames[Math.ceil(frames.length * 0.95) - 1], maximumTimerGap: evidence.gaps.length ? Math.max(...evidence.gaps) : null, serialization: maximumStage("sambee:source-editor:serialize"), synchronousPublication: maximumStage("sambee:source-editor:publish") });
        await testInfo.attach("large-table-editing", { contentType: "application/json", body: JSON.stringify({ fixture: fixture.name, row: fixture.row, rows: TABLE_ENVELOPE_ROWS, width, engine: testInfo.project.name, trial: testInfo.repeatEachIndex, surface: "markdown-table", cacheState: "fresh-context/fresh-workers", sourceUnits: source.length, outputUnits: expected.length, payload: TABLE_EDIT_PAYLOAD, compositionMethod, saveOnClose, evidence, budgets, diagnostic: profiling, enforced: process.env.SAMBEE_E2E_BUDGETS === "1", limitations: ["Beforeinput-to-two-frame scheduling proxy, not physical input/paint", "Final native dispatch is not independently attributed", "Physical IME remains a separate gate"] }) });
        for (const stage of ["serialize", "publish", "normalize", "parent-update"]) expect(evidence.measures.some(entry => entry.name === `sambee:source-editor:${stage}`)).toBe(true);
        expect(budgets.metrics.filter(metric => metric.status === "invalid")).toEqual([]);
        if (!saveOnClose) {
          expect(evidence.retainedCell).toBe(true);
          expect(evidence.cellFocused).toBe(true);
        }
        if (saveOnClose) await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveCount(0);
        recordStage("before-clean-check");
        await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
        if (fixture.action === "line-break") {
          const savedCellText = await nested.textContent();
          const renderedCellText = `${fixture.row}\n${TABLE_EDIT_PAYLOAD}`;
          await page.keyboard.type("!");
          await expect(nested).toHaveText(`${savedCellText}!`);
          await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
          await page.keyboard.press("Control+z");
          await expect(cell).toHaveText(renderedCellText);
          await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
          await page.keyboard.press("Control+Shift+Z");
          await expect(cell).toHaveText(`${renderedCellText}!`);
          await expect(page.getByLabel("Unsaved changes", { exact: true })).toBeVisible();
          await page.keyboard.press("Control+z");
          await expect(cell).toHaveText(renderedCellText);
          await expect(page.getByLabel("Unsaved changes", { exact: true })).toHaveCount(0);
          recordStage("post-save-history-verified");
        }
        recordStage("before-close");
        await markPhase("close-start");
        await page.getByRole("button", { name: "Close", exact: true }).click();
        recordStage("close-clicked");
        await expect(page.getByRole("textbox", { name: "Markdown editor" })).toHaveCount(0);
        await expect.poll(() => documentWorkers(page).length).toBe(0);
        recordStage("closed");
        await markPhase("closed");
        expect(pageErrors).toEqual([]);
        expect(proxy.errors).toEqual([]);
        if (process.env.SAMBEE_E2E_BUDGETS === "1") expect(budgets.status, JSON.stringify(budgets)).toBe("pass");
        });
      } finally {
        await testInfo.attach("large-table-lifecycle", { contentType: "application/json", body: JSON.stringify({ lifecycle, pageErrors }) });
        await context?.close();
        await proxy.close();
      }
    });
  }
}

async function enterMarkdownEditModeWithTable(page: Page): Promise<void> {
  await enterMarkdownEditMode(page);
  await page.locator(".tbl-table-widget").first().waitFor();
}

async function activateCellEditor(cellLocator: Locator): Promise<Locator> {
  await cellLocator.click();

  const cellRoot = cellLocator.locator(
    "xpath=ancestor::*[contains(concat(' ', normalize-space(@class), ' '), ' tbl-cell ')][1]"
  );
  const nestedEditor = cellRoot.locator(".tbl-cell-editor .cm-content[role='textbox']");

  try {
    await nestedEditor.waitFor({ state: "visible", timeout: 1000 });
  } catch {
    await cellLocator.click();
    await nestedEditor.waitFor({ state: "visible" });
  }

  await nestedEditor.click();

  return nestedEditor;
}

async function readSourceEditorScroll(editor: Locator) {
  return editor.evaluate((content, tolerance) => {
    const root = content.closest(".cm-editor");
    const scroller = root?.querySelector(":scope > .cm-scroller");
    const caret = scroller?.querySelector(":scope > .cm-cursorLayer .cm-cursor-primary");
    const dialog = content.closest('[role="dialog"]');
    const view = (content as HTMLElement & { cmTile?: { view: EditorView } }).cmTile?.view;
    if (!(scroller instanceof HTMLElement) || !(caret instanceof HTMLElement) || !dialog || !view) {
      throw new Error("Expected a focused source editor with a caret and scroll container inside the dialog");
    }

    const rect = scroller.getBoundingClientRect();
    let visibleLeft = rect.left + scroller.clientLeft;
    let visibleRight = visibleLeft + scroller.clientWidth;
    const ancestorScroll: number[] = [];
    for (let ancestor = scroller.parentElement; ancestor; ancestor = ancestor.parentElement) {
      ancestorScroll.push(ancestor.scrollLeft);
      if (ancestor === dialog || getComputedStyle(ancestor).overflowX !== "visible") {
        const left = ancestor.getBoundingClientRect().left + ancestor.clientLeft;
        visibleLeft = Math.max(visibleLeft, left);
        visibleRight = Math.min(visibleRight, left + ancestor.clientWidth);
      }
      if (ancestor === dialog) break;
    }

    const cursor = caret.getBoundingClientRect();
    const inset = Number.parseFloat(getComputedStyle(content).getPropertyValue("--sambee-codemirror-editor-horizontal-inset"));
    return {
      head: view.state.selection.main.head,
      visibleRight,
      caretY: (cursor.top + cursor.bottom) / 2,
      caretVisible: cursor.left >= visibleLeft - tolerance && cursor.right <= visibleRight + tolerance,
      rightInsetVisible: cursor.right <= visibleRight - inset + tolerance,
      scrollLeft: scroller.scrollLeft,
      scrollRange: scroller.scrollWidth - scroller.clientWidth,
      ancestorScroll,
    };
  }, CURSOR_EDGE_TOLERANCE_PX);
}

async function getActiveCursorViewportPosition(editorRoot: Locator): Promise<{ position: "bottom" | "other" | "top" } | null> {
  return editorRoot.evaluate((root, edgeTolerance) => {
    const activeLine = root.querySelector(".cm-activeLine");
    const scroller = root.querySelector(".cm-scroller");

    if (!(activeLine instanceof HTMLElement) || !(scroller instanceof HTMLElement)) {
      return null;
    }

    const activeLineRect = activeLine.getBoundingClientRect();
    const scrollerRect = scroller.getBoundingClientRect();
    const activeLineIsFullyVisible =
      activeLineRect.top >= scrollerRect.top - edgeTolerance && activeLineRect.bottom <= scrollerRect.bottom + edgeTolerance;

    if (activeLineIsFullyVisible && activeLineRect.top <= scrollerRect.top + activeLineRect.height + edgeTolerance) {
      return { position: "top" as const };
    }

    if (activeLineIsFullyVisible && activeLineRect.bottom >= scrollerRect.bottom - activeLineRect.height - edgeTolerance) {
      return { position: "bottom" as const };
    }

    return { position: "other" as const };
  }, CURSOR_EDGE_TOLERANCE_PX);
}

async function getActiveLineScrollState(editorRoot: Locator): Promise<{ activeLineText: string; scrollTop: number } | null> {
  return editorRoot.evaluate((root) => {
    const activeLine = root.querySelector(".cm-activeLine");
    const scroller = root.querySelector(".cm-scroller");

    if (!(activeLine instanceof HTMLElement) || !(scroller instanceof HTMLElement)) {
      return null;
    }

    return {
      activeLineText: activeLine.textContent ?? "",
      scrollTop: scroller.scrollTop,
    };
  });
}

/** CodeMirror removes a message for screen readers after 200 ms. This records all messages, so that a slow computer misses none. */
async function recordEditorAnnouncements(page: Page): Promise<() => Promise<string[]>> {
  const recorded = await page.evaluateHandle(() => {
    const messages: string[] = [];
    new MutationObserver(records => {
      for (const { target, addedNodes } of records) {
        if (!(target instanceof Element && target.matches(".cm-announced"))) continue;
        for (const node of addedNodes) if (node.textContent?.trim()) messages.push(node.textContent);
      }
    }).observe(document.body, { childList: true, subtree: true });
    return messages;
  });
  return () => recorded.jsonValue();
}

async function setCaretToCellEnd(cellEditorLocator: Locator): Promise<void> {
  await cellEditorLocator.evaluate((element) => {
    if (!(element instanceof HTMLElement)) {
      throw new Error("Expected table cell editable to be an HTMLElement");
    }

    const selection = window.getSelection();

    if (!selection) {
      throw new Error("Expected a DOM selection");
    }

    selection.removeAllRanges();

    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        return (node.textContent?.length ?? 0) > 0 ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
      },
    });

    let targetNode = walker.nextNode();
    let currentNode = targetNode;

    while (currentNode) {
      targetNode = currentNode;
      currentNode = walker.nextNode();
    }

    if (!(targetNode instanceof Text)) {
      throw new Error("Expected the table cell editable to contain text");
    }

    const range = document.createRange();
    range.setStart(targetNode, targetNode.textContent?.length ?? 0);
    range.collapse(true);
    selection.addRange(range);
    element.focus();
  });
}

test.describe("markdown viewer table editing", () => {
  test("saves Shift+Enter table-cell edits as canonical br tags and reopens cleanly", async ({ page }) => {
    const expectedSavedMarkdown = "alpha\n\n| Col 1 | Col 2 |\n| --- | --- |\n| A1<br />bar | B1 |\n| A2 | B2 |\n\nomega\n";
    const uploadBodies: string[] = [];

    await mockMarkdownViewerApi(page, {
      initialMarkdown: LINE_BREAK_MARKDOWN,
      onUploadBody: (body, setCurrentMarkdown) => {
        uploadBodies.push(body);
        setCurrentMarkdown(expectedSavedMarkdown);
      },
    });

    await openMarkdownViewer(page);
    await enterMarkdownEditModeWithTable(page);
    const targetCell = page.locator(".tbl-data-cell .tbl-cell-view").first();
    await targetCell.waitFor();
    const activeCellEditor = await activateCellEditor(targetCell);
    await expect(activeCellEditor.evaluate((content) => content.style.paddingBottom)).resolves.toBe("");
    await setCaretToCellEnd(activeCellEditor);

    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("bar");
    await page.getByRole("button", { name: "Save" }).click();

    await expect.poll(() => uploadBodies.length).toBe(1);
    expect(uploadBodies[0]).toContain("A1<br />bar");
    expect(uploadBodies[0]).not.toContain("A1&#10;bar");

    await page.reload();
    await openMarkdownViewer(page);
    await expect(page.getByRole("cell", { name: /A1\s+bar/ })).toBeVisible();

    await page.getByRole("button", { name: "Edit" }).click();
    await expect(page.getByText("Unsaved changes")).toHaveCount(0);
  });

  test("keeps root-document search results and Mod-g navigation active while a table cell editor is focused", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: SEARCH_MARKDOWN });

    await openMarkdownViewer(page);
    await enterMarkdownEditModeWithTable(page);
    const targetCell = page.locator(".tbl-data-cell .tbl-cell-view").first();
    await targetCell.waitFor();
    await activateCellEditor(targetCell);
    const announcements = await recordEditorAnnouncements(page);

    await page.getByRole("button", { name: "Search" }).click();
    await page.getByPlaceholder("Search").fill("alpha");

    await expect(page.getByText("0 / 4")).toBeVisible();

    await page.getByRole("button", { name: "Next match" }).click();
    await expect.poll(async () => (await announcements()).at(-1)).toMatch(/current match\..*on line 6\./);
    await expect(page.getByText("3 / 4")).toBeVisible();

    await page.getByRole("button", { name: "Previous match" }).click();
    await expect.poll(async () => (await announcements()).at(-1)).toMatch(/current match\..*on line 5\./);
    await expect(page.getByText("2 / 4")).toBeVisible();
  });
});

/**
 * Checks the pixels of the selection: they fill the selected text without gaps, and stop at its start and end.
 * The text is hidden for this check, because its rendering differs between computers.
 */
async function expectPaintedSelection(page: Page, editorRoot: Locator, selectedText: string): Promise<{ rows: number }> {
  const { text, color, rows } = await editorRoot.evaluate(root => {
    const marks = [...root.querySelectorAll<HTMLElement>(".cm-content .sambee-editor-selection-range")];
    const merged: { left: number; top: number; right: number; bottom: number }[] = [];
    for (const rect of marks.flatMap(mark => [...mark.getClientRects()])) {
      const middle = (rect.top + rect.bottom) / 2;
      const row = merged.find(({ top, bottom }) => top < middle && middle < bottom);
      if (!row) merged.push({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom });
      else Object.assign(row, { left: Math.min(row.left, rect.left), top: Math.min(row.top, rect.top), right: Math.max(row.right, rect.right), bottom: Math.max(row.bottom, rect.bottom) });
    }
    return { text: marks.map(mark => mark.textContent).join(""), color: marks[0] ? getComputedStyle(marks[0]).backgroundColor : "", rows: merged.sort((first, second) => first.top - second.top) };
  });
  expect(text).toBe(selectedText);
  const first = onlyEntry(rows.slice(0, 1), "first selection row");
  const last = onlyEntry(rows.slice(-1), "last selection row");
  const inside = rows.map(row => ({ ...row, left: row.left + SELECTION_EDGE_PX, top: row.top + SELECTION_EDGE_PX, right: row.right - SELECTION_EDGE_PX, bottom: row.bottom - SELECTION_EDGE_PX }));
  // This area includes the borders between the rows.
  inside.push({ left: Math.max(...inside.map(row => row.left)), top: inside[0]!.top, right: Math.min(...inside.map(row => row.right)), bottom: inside.at(-1)!.bottom });
  const outside = [
    { ...first, left: first.left - SELECTION_MARGIN_PX, right: first.left - SELECTION_EDGE_PX },
    // Rows overlap, so this area starts below the row before the last row.
    { ...last, top: (rows.at(-2)?.bottom ?? last.top) + SELECTION_EDGE_PX, left: last.right + SELECTION_EDGE_PX, right: last.right + SELECTION_MARGIN_PX },
  ];
  const image = (await page.screenshot({ style: ".cm-editor .cm-content * { color: transparent !important; } .cm-editor .cm-cursorLayer { visibility: hidden !important; }" })).toString("base64");
  const painted = await page.evaluate(async ({ image, color, areas }) => {
    const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(image), character => character.charCodeAt(0))], { type: "image/png" }));
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d", { willReadFrequently: true })!;
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const expected = context.getImageData(0, 0, 1, 1).data;
    context.drawImage(bitmap, 0, 0);
    return areas.map(({ left, top, right, bottom }) => {
      const x = Math.ceil(left);
      const y = Math.ceil(top);
      const { data } = context.getImageData(x, y, Math.max(1, Math.floor(right) - x), Math.max(1, Math.floor(bottom) - y));
      let matches = 0;
      for (let index = 0; index < data.length; index += 4) {
        // The color conversion can round each channel by one.
        if ([0, 1, 2].every(channel => Math.abs(data[index + channel]! - expected[channel]!) <= 1)) matches += 1;
      }
      return matches / (data.length / 4);
    });
  }, { image, color, areas: [...inside, ...outside] });
  expect(painted, "Painted share of the areas inside and outside the selection").toEqual([...inside.map(() => 1), ...outside.map(() => 0)]);
  return { rows: rows.length };
}

test.describe("markdown editor selection", () => {
  test("toggles word wrapping with Alt+Z", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 900 });
    await mockMarkdownViewerApi(page, { initialMarkdown: WRAPPED_SELECTION_MARKDOWN.repeat(3) });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    const line = editor.locator(".cm-line");
    await expect(editor).toHaveClass(/cm-lineWrapping/);
    const wrapped = await line.boundingBox();
    if (!wrapped) throw new Error("Expected the wrapped Markdown line to be visible");

    await editor.click();
    const unwrap = page.waitForResponse((response) =>
      response.url().endsWith("/auth/me/settings") && response.request().method() === "PUT" && response.ok()
    );
    await page.keyboard.press("Alt+Z");
    await unwrap;
    await expect(editor).not.toHaveClass(/cm-lineWrapping/);
    await expect.poll(async () => (await line.boundingBox())?.height).toBeLessThan(wrapped.height);

    await page.keyboard.press("Alt+Z");
    await expect(editor).toHaveClass(/cm-lineWrapping/);
    await expect.poll(async () => (await line.boundingBox())?.height).toBe(wrapped.height);
  });

  for (const wordWrapEnabled of [true, false]) {
    test(`keeps the rightmost Markdown table cell editable with wrapping ${wordWrapEnabled ? "on" : "off"}`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 900 });
      const columns = Array.from({ length: 12 }, (_, index) => `Column ${index + 1}`);
      const table = [
        columns,
        columns.map(() => "---"),
        columns.map((column) => `Value for ${column}`),
      ].map((row) => `| ${row.join(" | ")} |`).join("\n");
      await mockMarkdownViewerApi(page, { initialMarkdown: table, wordWrapEnabled });
      await openMarkdownViewer(page);
      await enterMarkdownEditModeWithTable(page);

      const widget = page.locator(".tbl-table-widget");
      const header = widget.getByRole("columnheader").last();
      const cell = widget.getByRole("gridcell").last();
      const cellView = cell.locator(".tbl-cell-view");
      const scroller = page.locator(".sambee-markdown-editor > .cm-editor > .cm-scroller");
      const scrollRange = (element: Element) => element.scrollWidth - element.clientWidth;
      const tableScroller = (await widget.evaluate(scrollRange)) > 0 ? widget : scroller;
      await expect.poll(() => tableScroller.evaluate(scrollRange)).toBeGreaterThan(0);
      await tableScroller.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
      await expect(cellView).toBeInViewport();
      await expect(header.locator(".tbl-handle").first()).toBeInViewport();

      const nested = await activateCellEditor(cellView);
      await expect(nested).toBeFocused();
      const edit = "edited";
      await page.keyboard.insertText(edit);
      await expect(cell).toContainText(edit);
    });
  }

  test("keeps the caret at the document end after toggling word wrap", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: WRAPPED_SELECTION_MARKDOWN });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    await editor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Alt+Z");

    // Wait past the persistence cooldown and its settings-response render.
    await page.waitForTimeout(500);
    await page.keyboard.type("!");

    await expect(editor).toContainText("well.!");
  });

  test("keeps the end caret visible after the word-wrap settings response", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: SCROLLED_SELECTION_MARKDOWN });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    await editor.click();
    await page.keyboard.press("Control+End");
    await page.keyboard.press("Alt+Z");

    // Wait past the persistence cooldown and its settings-response render.
    await page.waitForTimeout(500);

    await expect.poll(() =>
      editor.evaluate((content) => {
        const editorRoot = content.closest(".cm-editor");
        const scroller = editorRoot?.querySelector(".cm-scroller");
        const cursor = editorRoot?.querySelector(".cm-cursor");

        if (!(scroller instanceof HTMLElement) || !(cursor instanceof HTMLElement)) {
          return false;
        }

        const scrollerRect = scroller.getBoundingClientRect();
        const cursorRect = cursor.getBoundingClientRect();
        return cursorRect.top >= scrollerRect.top && cursorRect.bottom <= scrollerRect.bottom;
      })
    ).toBe(true);
  });

  test("keeps the right gutter visible at the end of an unwrapped long line", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: LONG_UNWRAPPED_LINE, wordWrapEnabled: false });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    await expect(editor).not.toHaveClass(/cm-lineWrapping/);
    await editor.focus();
    await page.keyboard.press("Control+End");

    await expect.poll(async () => {
      const { head, caretVisible, rightInsetVisible } = await readSourceEditorScroll(editor);
      return { head, caretVisible, rightInsetVisible };
    }).toEqual({ head: LONG_UNWRAPPED_LINE.length, caretVisible: true, rightInsetVisible: true });
  });

  test("keeps the cursor on a viewport edge while scrolling a wrapped editor with Ctrl+Arrow keys", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: SCROLLED_SELECTION_MARKDOWN });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    const editorRoot = page.locator(".sambee-markdown-editor .cm-editor");
    const scroller = editorRoot.locator(".cm-scroller");
    await editor.click();

    await scroller.evaluate((element) => {
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2);
      element.dispatchEvent(new Event("scroll"));
    });

    const scrollerBox = await scroller.boundingBox();

    if (!scrollerBox) {
      throw new Error("Expected Markdown editor scroller to be visible");
    }

    await page.mouse.click(scrollerBox.x + 80, scrollerBox.y + 8);
    const beforeScrollDown = await getActiveLineScrollState(editorRoot);

    if (!beforeScrollDown) {
      throw new Error("Expected an active line before scrolling down");
    }

    await page.keyboard.press("Control+ArrowDown");
    await page.keyboard.press("Control+ArrowDown");

    await expect.poll(() => getActiveLineScrollState(editorRoot)).not.toEqual(beforeScrollDown);
    const afterScrollDown = await getActiveLineScrollState(editorRoot);

    expect(afterScrollDown?.scrollTop).toBeGreaterThan(beforeScrollDown.scrollTop);
    expect(afterScrollDown?.activeLineText).not.toBe(beforeScrollDown.activeLineText);

    await expect.poll(() => getActiveCursorViewportPosition(editorRoot)).toEqual({ position: "top" });

    await scroller.evaluate((element) => {
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2);
      element.dispatchEvent(new Event("scroll"));
    });

    await page.mouse.click(scrollerBox.x + 80, scrollerBox.y + scrollerBox.height - 8);
    const beforeScrollUp = await getActiveLineScrollState(editorRoot);

    if (!beforeScrollUp) {
      throw new Error("Expected an active line before scrolling up");
    }

    await page.keyboard.press("Control+ArrowUp");
    await page.keyboard.press("Control+ArrowUp");

    await expect.poll(() => getActiveLineScrollState(editorRoot)).not.toEqual(beforeScrollUp);
    const afterScrollUp = await getActiveLineScrollState(editorRoot);

    expect(afterScrollUp?.scrollTop).toBeLessThan(beforeScrollUp.scrollTop);
    expect(afterScrollUp?.activeLineText).not.toBe(beforeScrollUp.activeLineText);

    await expect.poll(() => getActiveCursorViewportPosition(editorRoot)).toEqual({ position: "bottom" });
  });

  test("keeps empty editor lines at the normal line height", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: "First line\n\nSecond line" });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    const editorRoot = page.locator(".sambee-markdown-editor .cm-editor");

    await expect.poll(() =>
      editor.evaluate((content) => {
        const lines = Array.from(content.querySelectorAll(".cm-line"));
        const nonEmptyLine = lines.find((line) => line.textContent === "First line");
        const emptyLine = lines.find((line) => line.textContent === "");

        if (!(nonEmptyLine instanceof HTMLElement) || !(emptyLine instanceof HTMLElement)) {
          return null;
        }

        return {
          emptyLineHeight: emptyLine.getBoundingClientRect().height,
          normalLineHeight: nonEmptyLine.getBoundingClientRect().height,
          emptyLineSpacer: getComputedStyle(emptyLine, "::after").content,
        };
      })
    ).toEqual({ emptyLineHeight: expect.any(Number), normalLineHeight: expect.any(Number), emptyLineSpacer: "none" });

    await expect(editor.evaluate((content) => {
      const lines = Array.from(content.querySelectorAll(".cm-line"));
      const nonEmptyLine = lines.find((line) => line.textContent === "First line");
      const emptyLine = lines.find((line) => line.textContent === "");
      return (
        nonEmptyLine instanceof HTMLElement &&
        emptyLine instanceof HTMLElement &&
        Math.abs(emptyLine.getBoundingClientRect().height - nonEmptyLine.getBoundingClientRect().height) < 1
      );
    })).resolves.toBe(true);

    await editor.click();
    await page.keyboard.press("Control+A");
    await expect(editor.evaluate((content) => {
      const line = content.querySelector(".cm-line");
      return line ? getComputedStyle(line, "::selection").backgroundColor : null;
    })).resolves.toBe("rgba(0, 0, 0, 0)");
    await expect(editorRoot.locator(".cm-layer .sambee-editor-selection-range").first()).toHaveCSS(
      "background-color",
      "rgb(241, 216, 200)"
    );
    await expect(editor.evaluate((content) => {
      const editorRoot = content.closest(".cm-editor");
      const emptyLine = Array.from(content.querySelectorAll(".cm-line")).find((line) => line.textContent === "");
      const markers = Array.from(editorRoot?.querySelectorAll(".sambee-editor-selection-range") ?? []);

      if (!(emptyLine instanceof HTMLElement) || markers.length === 0) {
        return false;
      }

      const lineRect = emptyLine.getBoundingClientRect();
      return markers.some((marker) => {
        const markerRect = marker.getBoundingClientRect();
        return Math.abs(markerRect.top - lineRect.top) < 0.1 && Math.abs(markerRect.bottom - lineRect.bottom) < 0.1;
      });
    })).resolves.toBe(true);
  });

  test("renders a character-tight wrapped selection", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: WRAPPED_SELECTION_MARKDOWN });

    await page.setViewportSize(WRAPPED_SELECTION_VIEWPORT);
    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    const editorRoot = page.locator(".sambee-markdown-editor .cm-editor");
    await editor.click();
    await page.keyboard.press("Control+A");

    await expect(page.locator(".cm-selectionLayer")).toHaveCount(1);
    await expect(page.locator(".sambee-editor-selection-layer")).toHaveCount(1);
    await expect(editorRoot.locator(".cm-content .sambee-editor-selection-range").first()).toBeVisible();
    await expect(editorRoot.locator(".cm-cursor-primary")).toBeVisible();
    await expect(editorRoot.locator(".cm-selectionBackground").first()).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(editorRoot.locator(".cm-activeLine")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
    await expect(editor.evaluate((content) => {
      const line = content.querySelector(".cm-line");
      return line ? getComputedStyle(line, "::selection").backgroundColor : null;
    })).resolves.toBe("rgba(0, 0, 0, 0)");
    await expect(editorRoot.evaluate((root) => {
      const marker = root.querySelector(".cm-content .sambee-editor-selection-range");

      if (!(marker instanceof HTMLElement)) {
        return false;
      }

      const fragments = Array.from(marker.getClientRects());
      return fragments.length > 1 && fragments.every((fragment, index) => {
        const next = fragments[index + 1];
        return next === undefined || next.top <= fragment.bottom;
      });
    })).resolves.toBe(true);
    const wrapped = await expectPaintedSelection(page, editorRoot, WRAPPED_SELECTION_MARKDOWN);
    expect(wrapped.rows).toBeGreaterThan(1);

    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("Control+Shift+ArrowLeft");
    await expect(editorRoot.locator(".cm-content .sambee-editor-selection-range").first()).toBeVisible();
    expect(await expectPaintedSelection(page, editorRoot, ".")).toEqual({ rows: 1 });

    await page.keyboard.press("ArrowRight");
    await page.keyboard.type("!");
    await expect(editor).toContainText("well.!");
  });

  test("keeps a selection visible after scrolling", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: SCROLLED_SELECTION_MARKDOWN });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    const editorRoot = page.locator(".sambee-markdown-editor .cm-editor");
    const scroller = editorRoot.locator(".cm-scroller");
    await editor.click();
    await page.keyboard.press("Control+End");
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);

    await page.keyboard.press("Control+Shift+ArrowLeft");

    const selectionInsideViewport = await editorRoot.evaluate((root) => {
      const selection = root.querySelector(".cm-content .sambee-editor-selection-range");
      const scrollContainer = root.querySelector(".cm-scroller");

      if (!(selection instanceof HTMLElement) || !(scrollContainer instanceof HTMLElement)) {
        return false;
      }

      const scrollerRect = scrollContainer.getBoundingClientRect();
      const selectionRect = selection.getBoundingClientRect();
      return selectionRect.top >= scrollerRect.top && selectionRect.bottom <= scrollerRect.bottom;
    });

    expect(selectionInsideViewport).toBe(true);
  });

  test("keeps a document-spanning selection visible at the scroll viewport", async ({ page }) => {
    await mockMarkdownViewerApi(page, { initialMarkdown: SCROLLED_SELECTION_MARKDOWN });

    await openMarkdownViewer(page);
    await enterMarkdownEditMode(page);

    const editor = page.getByRole("textbox", { name: "Markdown editor" });
    const editorRoot = page.locator(".sambee-markdown-editor .cm-editor");
    const scroller = editorRoot.locator(".cm-scroller");

    await editor.click();
    await page.keyboard.press("Control+Home");
    await page.keyboard.press("Control+Shift+End");

    await scroller.evaluate((element) => {
      element.scrollTop = Math.floor((element.scrollHeight - element.clientHeight) / 2);
      element.dispatchEvent(new Event("scroll"));
    });

    await expect.poll(() =>
      editorRoot.evaluate((root) => {
        const selection = root.querySelector(".cm-content .sambee-editor-selection-range");
        const activeLine = root.querySelector(".cm-activeLine");
        const scrollContainer = root.querySelector(".cm-scroller");

        if (!(selection instanceof HTMLElement) || !(activeLine instanceof HTMLElement) || !(scrollContainer instanceof HTMLElement)) {
          return null;
        }

        const scrollRect = scrollContainer.getBoundingClientRect();
        const viewportCenterY = scrollRect.top + scrollRect.height / 2;
        const selectionRect = Array.from(root.querySelectorAll(".cm-content .sambee-editor-selection-range")).find((marker) => {
          const markerRect = marker.getBoundingClientRect();
          return markerRect.top <= viewportCenterY && markerRect.bottom >= viewportCenterY;
        });

        if (!(selectionRect instanceof HTMLElement)) {
          return null;
        }

        return {
          coversViewportCenter: true,
          activeLineBackground: getComputedStyle(activeLine).backgroundColor,
        };
      })
    ).toEqual({ coversViewportCenter: true, activeLineBackground: "rgba(0, 0, 0, 0)" });
  });
});
