import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { type BrowserContext, expect, type Page, test, type WebSocketRoute } from "@playwright/test";
import { CI_SCROLL_REFRESH_CASES } from "../scripts/ci-test-policy.mjs";

const ACCESS_TOKEN_LIFETIME_MS = 60 * 60_000;
const SMB_CONNECTION_ID = "00000000-0000-4000-8000-000000000099";
const LOCAL_DRIVE_ID = "c";
const COMPANION_ORIGIN = "http://localhost:21549";
const INITIAL_ROW_COUNT = 100;
const COPIED_NAME = "zzz-new-copy.txt";
const LAST_NAME = "zzz-original-last.txt";
const MOVED_NAME = "zzz-moved-item.txt";
const CREATED_ZIP_NAME = "zzz-archive.zip";

const PRODUCTION_ASSET_CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

async function serveProductionAssets(context: BrowserContext): Promise<void> {
  const dist = resolve(fileURLToPath(new URL("../dist/", import.meta.url)));
  await context.route("http://localhost:3000/**", async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith("/api/")) return route.fallback();
    const filePath = request.isNavigationRequest() ? resolve(dist, "index.html") : resolve(dist, `.${pathname}`);
    if (!filePath.startsWith(`${dist}${sep}`)) return route.abort();
    try {
      const body = await readFile(filePath);
      await route.fulfill({
        body,
        contentType: PRODUCTION_ASSET_CONTENT_TYPES[extname(filePath)] ?? "application/octet-stream",
      });
    } catch {
      await route.fulfill({ status: 404, body: "Production asset not found" });
    }
  });
}

interface MockEntry {
  name: string;
  content: Buffer;
  modifiedAt: string;
}

interface DeferredGate {
  promise: Promise<void>;
  release: () => void;
}

function createGate(): DeferredGate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function makeFileEntry(name: string): MockEntry {
  return { name, content: Buffer.from(`content-${name}`), modifiedAt: "2026-10-01T12:00:00Z" };
}

function makeFileEntries(prefix: string, count: number, extraNames: string[] = []): MockEntry[] {
  const entries: MockEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    const name = `${prefix}-${String(i).padStart(3, "0")}.txt`;
    entries.push(makeFileEntry(name));
  }
  return [...entries, ...extraNames.map(makeFileEntry)];
}

function toApiEntry(entry: MockEntry, folderPath = "") {
  return {
    name: entry.name,
    path: folderPath ? `${folderPath}/${entry.name}` : entry.name,
    type: "file",
    size: entry.content.length,
    modified_at: entry.modifiedAt,
    mime_type: "text/plain",
    is_readable: true,
    is_hidden: false,
  };
}

function setCorsHeaders(headers: Record<string, string>, origin = "http://localhost:3000") {
  return {
    ...headers,
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Credentials": "true",
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type, Origin, X-Companion-Secret, X-Companion-Timestamp",
    "Access-Control-Expose-Headers": "X-Sambee-Source-Fingerprint",
  };
}

async function setupScrollFixture(
  context: BrowserContext,
  options: {
    smbFiles: MockEntry[];
    localFiles: MockEntry[];
    holdNextSmbList?: DeferredGate | null;
    holdNextLocalList?: DeferredGate | null;
    onBeforeSmbTransferResult?: () => Promise<void>;
    compactSelection?: boolean;
    readOnly?: boolean;
  }
) {
  if (process.env.SAMBEE_E2E_PRODUCTION === "1") {
    await serveProductionAssets(context);
  }

  const smbFiles = new Map(options.smbFiles.map((entry) => [entry.name, entry]));
  const localFiles = new Map(options.localFiles.map((entry) => [entry.name, entry]));
  let holdSmbList = options.holdNextSmbList ?? null;
  let holdLocalList = options.holdNextLocalList ?? null;
  let onBeforeSmbTransferResult = options.onBeforeSmbTransferResult ?? null;
  let smbListCount = 0;
  let smbListCompletedCount = 0;
  let localListCount = 0;
  let localListCompletedCount = 0;
  let ticketSeq = 0;
  const smbSockets = new Set<WebSocketRoute>();
  let smbSubscribed = false;

  const pushSmbDirectoryChanged = (path = "") => {
    const payload = JSON.stringify({ type: "directory_changed", connection_id: SMB_CONNECTION_ID, path });
    for (const ws of smbSockets) {
      ws.send(payload);
    }
  };

  await context.addInitScript(() => {
    window.localStorage.setItem("companion_secret", "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef");
    window.localStorage.setItem("dual-pane-mode", "dual");
  });

  // Mock SMB directory notification WebSocket
  await context.routeWebSocket(/\/api\/ws(?:\?|$)/, (socket) => {
    smbSockets.add(socket);
    socket.onMessage((message) => {
      if (typeof message !== "string") return;
      const payload = JSON.parse(message) as { action?: string; connection_id?: string; path?: string; request_id?: string };
      if (payload.action === "ping") {
        socket.send(JSON.stringify({ type: "pong" }));
      } else if (payload.action === "subscribe") {
        socket.send(
          JSON.stringify({
            type: "subscribed",
            request_id: payload.request_id,
            connection_id: payload.connection_id,
            path: payload.path ?? "",
          })
        );
        if (payload.connection_id === SMB_CONNECTION_ID) {
          smbSubscribed = true;
        }
      }
    });
    socket.onClose(() => smbSockets.delete(socket));
  });

  // Mock cross-backend transfer WebSocket in BOTH directions (SMB and Companion)
  const handleTransferWs = (targetFiles: Map<string, MockEntry>, kind: "smb" | "local") => (socket: WebSocketRoute) => {
    let targetPath = "";
    let expectedSize = 0;
    let chunks: Buffer[] = [];
    socket.onMessage(async (message) => {
      if (typeof message === "string") {
        const msg = JSON.parse(message) as Record<string, unknown>;
        if (msg["type"] === "start") {
          targetPath = String(msg["path"] ?? "").replace(/^\/+/, "");
          expectedSize = Number(msg["expected_size"] ?? 0);
          chunks = [];
          socket.send(JSON.stringify({ type: "ready", max_block_size: 1_048_576 }));
        } else if (msg["type"] === "finish") {
          const combined = Buffer.concat(chunks);
          const name = targetPath.split("/").pop() ?? targetPath;
          targetFiles.set(name, { name, content: combined, modifiedAt: "2026-10-01T12:05:00Z" });
          if (kind === "smb" && onBeforeSmbTransferResult) {
            const hook = onBeforeSmbTransferResult;
            onBeforeSmbTransferResult = null;
            await hook();
          }
          socket.send(
            JSON.stringify({
              type: "result",
              result: {
                status: combined.length === expectedSize ? "completed" : "failed",
                replaced: false,
                effects: { source: "unchanged", destination: "mutated" },
              },
            })
          );
          socket.close();
        } else if (msg["type"] === "cancel") {
          socket.send(
            JSON.stringify({
              type: "result",
              result: { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } },
            })
          );
          socket.close();
        }
        return;
      }
      const bytes = Buffer.from(message);
      chunks.push(bytes);
      socket.send(JSON.stringify({ type: "ack", bytes_received: chunks.reduce((sum, part) => sum + part.length, 0) }));
    });
  };
  await context.routeWebSocket(/\/api\/browse\/[^/]+\/transfer-ws\/v1(?:\?|$)/, (socket) => {
    const wsUrl = new URL(socket.url());
    if (wsUrl.port === "21549") {
      handleTransferWs(localFiles, "local")(socket);
    } else {
      handleTransferWs(smbFiles, "smb")(socket);
    }
  });

  // Mock Sambee backend HTTP API (matches both production localhost:3000 and Vite dev 127.0.0.1:4173)
  await context.route("**/api/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.port === "21549") {
      await route.fallback();
      return;
    }
    const token = {
      access_token: "scroll-fixture-token",
      token_type: "bearer",
      user_id: "scroll-test-user",
      username: "admin",
      role: "admin",
      access_token_expires_at: new Date(Date.now() + ACCESS_TOKEN_LIFETIME_MS).toISOString(),
    };

    switch (url.pathname) {
      case "/api/auth/config":
        await route.fulfill({ json: { sign_in_mode: "none", oidc: null } });
        return;
      case "/api/companion/downloads":
        await route.fulfill({ json: { source: "feed", version: "4.0.10", notes: "", assets: {} } });
        return;
      case "/api/auth/me":
      case "/api/auth/account":
        await route.fulfill({ json: { ...token, id: token.user_id, is_active: true, password_change_required: false } });
        return;
      case "/api/auth/me/settings":
      case "/api/user-settings":
      case "/api/users/me/settings":
        await route.fulfill({
          json: {
            appearance: { theme_id: "sambee-light", custom_themes: [] },
            localization: { language: "browser", regional_locale: "browser" },
            browser: {
              quick_nav_include_dot_directories: false,
              quick_bar_shortcut_hint_visibility: "auto",
              touch_friendly_file_selection: options.compactSelection ? "always" : "auto",
              file_browser_view_mode: "list",
              pane_mode: "dual",
              selected_connection_id: null,
              viewer_associations: {},
            },
            text_editor: { max_file_size_bytes: 52428800, word_wrap_enabled: null },
          },
        });
        return;
      case "/api/themes":
        await route.fulfill({ json: { themes: [], site_default_id: "sambee-light" } });
        return;
      case "/api/health":
        await route.fulfill({ json: { status: "healthy" } });
        return;
      case "/api/connections":
      case "/api/connections/":
        await route.fulfill({
          json: [
            {
              id: SMB_CONNECTION_ID,
              name: "Demo SMB",
              slug: "demo-smb",
              type: "smb",
              host: "smb.invalid",
              port: 445,
              share_name: "demo",
              username: "demo",
              scope: "shared",
              access_mode: options.readOnly ? "read_only" : "read_write",
              can_manage: true,
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
          ],
        });
        return;
      case `/api/browse/${SMB_CONNECTION_ID}/list`: {
        smbListCount += 1;
        if (holdSmbList) {
          const gate = holdSmbList;
          holdSmbList = null;
          await gate.promise;
        }
        const items = [...smbFiles.values()].map((entry) => toApiEntry(entry));
        smbListCompletedCount += 1;
        await route.fulfill({ json: { path: "", total: items.length, items } });
        return;
      }
      case `/api/browse/${SMB_CONNECTION_ID}/info`: {
        const name = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
        const entry = smbFiles.get(name);
        if (!entry) {
          await route.fulfill({ status: 404, json: { detail: "Not found" } });
          return;
        }
        await route.fulfill({ json: toApiEntry(entry) });
        return;
      }
      case `/api/viewer/${SMB_CONNECTION_ID}/download`: {
        const name = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
        const entry = smbFiles.get(name);
        if (!entry) {
          await route.fulfill({ status: 404, json: { detail: "Not found" } });
          return;
        }
        await route.fulfill({
          status: 200,
          body: entry.content,
          headers: { "Content-Type": "application/octet-stream", "X-Sambee-Source-Fingerprint": `fp-smb-${name}-${entry.content.length}` },
        });
        return;
      }
      case `/api/browse/${SMB_CONNECTION_ID}/transfer-ws/v1/ticket`:
        await route.fulfill({ json: { ticket: `smb-ticket-${++ticketSeq}`, expires_in_seconds: 30, max_block_size: 1_048_576 } });
        return;
      case `/api/browse/${SMB_CONNECTION_ID}/remove-verified-file`: {
        const body = request.postDataJSON() as { path?: string } | null;
        const target = (body?.path ?? url.searchParams.get("path") ?? "").replace(/^\/+/, "");
        smbFiles.delete(target);
        await route.fulfill({ status: 204 });
        return;
      }
      case `/api/browse/${SMB_CONNECTION_ID}/item`:
      case `/api/browse/${SMB_CONNECTION_ID}/file`:
      case `/api/browse/${SMB_CONNECTION_ID}/remove`: {
        const body = request.method() === "DELETE" ? null : (request.postDataJSON() as { path?: string } | null);
        const target = (body?.path ?? url.searchParams.get("path") ?? "").replace(/^\/+/, "");
        smbFiles.delete(target);
        await route.fulfill({ json: { status: "deleted" } });
        return;
      }
      case "/api/archive/v2/operations":
        if (request.method() === "POST") {
          await route.fulfill({
            json: {
              id: "zip-op-1",
              kind: "create",
              status: "prepared",
              phase: "prepared",
              destination: { connection_id: SMB_CONNECTION_ID, path: CREATED_ZIP_NAME },
            },
          });
          return;
        }
        await route.fulfill({ json: [] });
        return;
      case "/api/archive/v2/operations/zip-op-1/creation/begin":
      case "/api/archive/v2/relay/creation": {
        smbFiles.set(CREATED_ZIP_NAME, { name: CREATED_ZIP_NAME, content: Buffer.from("PK\x05\x06"), modifiedAt: "2026-10-01T12:10:00Z" });
        await route.fulfill({
          json: {
            id: "zip-op-1",
            kind: "create",
            status: "completed",
            phase: "completed",
            archive_path: CREATED_ZIP_NAME,
          },
        });
        return;
      }
      default:
        await route.fulfill({ json: {} });
        return;
    }
  });

  // Mock Companion HTTP API
  await context.route(`${COMPANION_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const origin = request.headers()["origin"] ?? "http://localhost:3000";
    if (request.method() === "OPTIONS") {
      await route.fulfill({ status: 204, headers: setCorsHeaders({}, origin) });
      return;
    }

    const fulfillJson = (json: unknown, status = 200, extraHeaders: Record<string, string> = {}) =>
      route.fulfill({ status, json, headers: setCorsHeaders(extraHeaders, origin) });

    if (url.pathname === "/api/health") {
      await fulfillJson({ status: "ok", auth_protocol_version: 2, version: "4.0.10" });
      return;
    }
    if (url.pathname === "/api/pair/status") {
      await fulfillJson({ status: "paired" });
      return;
    }
    if (url.pathname === "/api/drives") {
      await fulfillJson([{ id: LOCAL_DRIVE_ID, name: "Local C", drive_type: "fixed" }]);
      return;
    }
    if (url.pathname === "/api/native-edit/v1/status") {
      await fulfillJson({ status: "ready", contract_version: 1 });
      return;
    }
    if (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/list`) {
      localListCount += 1;
      if (holdLocalList) {
        const gate = holdLocalList;
        holdLocalList = null;
        await gate.promise;
      }
      const items = [...localFiles.values()].map((entry) => toApiEntry(entry));
      localListCompletedCount += 1;
      await fulfillJson({ path: "", total: items.length, items });
      return;
    }
    if (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/info`) {
      const name = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const entry = localFiles.get(name);
      if (!entry) {
        await fulfillJson({ detail: "Not found" }, 404);
        return;
      }
      await fulfillJson(toApiEntry(entry));
      return;
    }
    if (url.pathname === `/api/viewer/${LOCAL_DRIVE_ID}/download`) {
      const name = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const entry = localFiles.get(name);
      if (!entry) {
        await fulfillJson({ detail: "Not found" }, 404);
        return;
      }
      await route.fulfill({
        status: 200,
        body: entry.content,
        headers: setCorsHeaders(
          { "Content-Type": "application/octet-stream", "X-Sambee-Source-Fingerprint": `fp-local-${name}-${entry.content.length}` },
          origin
        ),
      });
      return;
    }
    if (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/transfer-ws/v1/ticket`) {
      await fulfillJson({ ticket: `local-ticket-${++ticketSeq}`, expires_in_seconds: 30, max_block_size: 1_048_576 });
      return;
    }
    if (
      request.method() === "DELETE" &&
      (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/item` || url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/file`)
    ) {
      const target = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      localFiles.delete(target);
      await fulfillJson({ status: "deleted" });
      return;
    }
    if (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/remove-verified-file`) {
      const body = request.postDataJSON() as { path?: string };
      localFiles.delete(String(body.path ?? "").replace(/^\/+/, ""));
      await route.fulfill({ status: 204, headers: setCorsHeaders({}, origin) });
      return;
    }
    if (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/archive/v2/relay/creation`) {
      smbFiles.set(CREATED_ZIP_NAME, { name: CREATED_ZIP_NAME, content: Buffer.from("PK\x05\x06"), modifiedAt: "2026-10-01T12:10:00Z" });
      await fulfillJson({ id: "zip-op-1", status: "completed", archive_path: CREATED_ZIP_NAME });
      return;
    }
    if (url.pathname === `/api/browse/${LOCAL_DRIVE_ID}/remove`) {
      const body = request.postDataJSON() as { path?: string };
      localFiles.delete(String(body.path ?? "").replace(/^\/+/, ""));
      await fulfillJson({ status: "deleted" });
      return;
    }
    await fulfillJson({ detail: `Unmocked companion route: ${url.pathname}` }, 404);
  });

  return {
    smbFiles,
    localFiles,
    pushSmbDirectoryChanged,
    setHoldNextSmbList: (gate: DeferredGate | null) => {
      holdSmbList = gate;
    },
    setHoldNextLocalList: (gate: DeferredGate | null) => {
      holdLocalList = gate;
    },
    setOnBeforeSmbTransferResult: (hook: (() => Promise<void>) | null) => {
      onBeforeSmbTransferResult = hook;
    },
    getSmbListCount: () => smbListCount,
    getSmbListCompletedCount: () => smbListCompletedCount,
    isSmbSubscribed: () => smbSubscribed,
    getLocalListCount: () => localListCount,
    getLocalListCompletedCount: () => localListCompletedCount,
  };
}

function getPane(page: Page, paneId: "left" | "right") {
  return page.locator(`[data-pane-id="${paneId}"]`);
}

function getVirtualListHandle(page: Page, paneId: "left" | "right") {
  return getList(page, paneId).elementHandle();
}

function getList(page: Page, paneId: "left" | "right" = "left") {
  return getPane(page, paneId).getByTestId("virtual-list");
}

async function getScrollTop(page: Page, paneId: "left" | "right"): Promise<number> {
  return getList(page, paneId).evaluate((el) => el.scrollTop);
}

async function getRowHeight(page: Page, paneId: "left" | "right"): Promise<number> {
  return getPane(page, paneId)
    .locator('[data-file-row="true"]')
    .first()
    .evaluate((el) => el.getBoundingClientRect().height);
}

async function expectActiveFile(page: Page, paneId: "left" | "right", fileName: string): Promise<void> {
  const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const activeRow = getPane(page, paneId).locator('[data-file-row="true"] button[data-selected="true"]');
  await expect(activeRow).toHaveCount(1);
  await expect(activeRow).toHaveAttribute("aria-label", new RegExp(`(?:File|Folder): ${escaped}(?: \\(selected\\))?$`));
}

function rowBounds(page: Page, fileName: string, paneId: "left" | "right" = "left") {
  return getPane(page, paneId)
    .getByText(fileName, { exact: true })
    .evaluate((label) => {
      const rect = label.closest('[data-file-row="true"]')!.getBoundingClientRect();
      const list = label.closest('[data-testid="virtual-list"]')!;
      const viewport = list.getBoundingClientRect();
      const dock = list.parentElement?.querySelector('[data-testid="compact-selection-dock"]');
      const bottom = Math.min(viewport.bottom, dock?.getBoundingClientRect().top ?? Infinity);
      return { top: rect.top - viewport.top, bottom: bottom - rect.bottom };
    });
}

async function expectRowInViewport(page: Page, paneId: "left" | "right", fileName: string): Promise<void> {
  await expect
    .poll(async () => {
      const { top, bottom } = await rowBounds(page, fileName, paneId);
      return Math.min(top, bottom);
    })
    .toBeGreaterThanOrEqual(-0.5);
}

async function focusSmbList(page: Page) {
  await page.goto("/browse/smb/demo-smb");
  await expect(getList(page)).toBeVisible();
  await getPane(page, "left").getByTestId("file-list-container").focus();
}

async function waitForFrames(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

function nextSmbListing(page: Page) {
  return page.waitForResponse((response) => new URL(response.url()).pathname === `/api/browse/${SMB_CONNECTION_ID}/list`);
}

async function refreshSmbList(page: Page) {
  const response = nextSmbListing(page);
  await page.keyboard.press("Control+r");
  await (await response).finished();
  await waitForFrames(page);
}

async function openCompactDock(context: BrowserContext, page: Page) {
  await page.setViewportSize({ width: 390, height: 730 });
  const fixture = await setupScrollFixture(context, {
    smbFiles: makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]),
    localFiles: [],
    compactSelection: true,
  });
  await focusSmbList(page);
  await page.keyboard.press("Space");
  await expect(getPane(page, "left").getByTestId("compact-selection-dock")).toBeVisible();
  return fixture;
}

async function holdEndReconciliation(page: Page) {
  await getList(page).evaluate((list) => {
    const scrollTo = list.scrollTo.bind(list);
    const requestFrame = window.requestAnimationFrame;
    const cancelFrame = window.cancelAnimationFrame;
    let held: FrameRequestCallback | undefined;
    let heldId: number | undefined;
    list.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
      list.scrollTo = scrollTo;
      if (typeof options === "number") scrollTo(options, y ?? 0);
      else scrollTo(options);
      // End writes through scrollTo and then schedules its reconciliation frame.
      window.requestAnimationFrame = (callback) => {
        window.requestAnimationFrame = requestFrame;
        held = callback;
        heldId = requestFrame(() => {
          list.dataset.reconciliationHeld = "true";
        });
        return heldId;
      };
    };
    window.cancelAnimationFrame = (id) => {
      if (id === heldId) held = undefined;
      cancelFrame.call(window, id);
    };
    list.addEventListener(
      "release-test-frame",
      () => {
        window.cancelAnimationFrame = cancelFrame;
        if (held) requestFrame(held);
      },
      { once: true }
    );
  });
}

test.describe("production CI correctness", () => {
  test(CI_SCROLL_REFRESH_CASES[0]!, async ({ context, page }) => {
    const fixture = await setupScrollFixture(context, {
      localFiles: makeFileEntries("local", INITIAL_ROW_COUNT, [COPIED_NAME]),
      smbFiles: makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]),
    });

    await page.goto("/browse/local/c?p2=smb%2Fdemo-smb&active=2");
    const rightPane = getPane(page, "right");
    const leftPane = getPane(page, "left");
    await expect(rightPane.locator('[data-testid="virtual-list"]')).toBeVisible();
    await expect(leftPane.locator('[data-testid="virtual-list"]')).toBeVisible();

    await rightPane.locator('[data-testid="file-list-container"]').focus();
    await page.keyboard.press("End");
    await expect(rightPane.getByText(LAST_NAME)).toBeVisible();
    await expectActiveFile(page, "right", LAST_NAME);
    const initialOffset = await getScrollTop(page, "right");
    const rowHeight = await getRowHeight(page, "right");
    expect(initialOffset).toBeGreaterThan(200);
    const initialListEl = await getVirtualListHandle(page, "right");

    // Switch to left pane, select the file that sorts right before LAST_NAME, press F5
    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await expect(leftPane.getByText(COPIED_NAME)).toBeVisible();
    await expectActiveFile(page, "left", COPIED_NAME);

    // Wait until SMB directory subscription is acknowledged so directory_changed notifications are active
    await expect.poll(() => fixture.isSmbSubscribed()).toBe(true);

    const smbListsBeforeCopy = fixture.getSmbListCompletedCount();
    const holdCompletion = createGate();

    // Push SMB notification BEFORE the transfer finishes so notification refresh completes FIRST,
    // then hold the copy completion refresh so we verify the list stays mounted throughout both.
    fixture.setOnBeforeSmbTransferResult(async () => {
      fixture.pushSmbDirectoryChanged("");
      await expect.poll(() => fixture.getSmbListCompletedCount()).toBe(smbListsBeforeCopy + 1);
      await expect(rightPane.getByText(COPIED_NAME)).toBeVisible();
      await expectActiveFile(page, "right", LAST_NAME);
      await expectRowInViewport(page, "right", LAST_NAME);
      await expectRowInViewport(page, "right", COPIED_NAME);
      fixture.setHoldNextSmbList(holdCompletion);
    });

    await page.keyboard.press("F5");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /copy/i }).click();
    await expect(dialog).toBeHidden();

    // Wait until copy completion refresh is in flight and verify list stays mounted during the request
    await expect.poll(() => fixture.getSmbListCount()).toBe(smbListsBeforeCopy + 2);
    const duringListEl = await getVirtualListHandle(page, "right");
    expect(await page.evaluate(([a, b]) => a === b, [initialListEl, duringListEl])).toBe(true);
    expect(await getScrollTop(page, "right")).toBe(initialOffset + rowHeight);

    const completionResponse = nextSmbListing(page);
    holdCompletion.release();
    await (await completionResponse).finished();
    await expect.poll(() => fixture.getSmbListCompletedCount()).toBe(smbListsBeforeCopy + 2);
    await waitForFrames(page);

    await expect(rightPane.getByText(COPIED_NAME)).toBeVisible();
    expect(await getScrollTop(page, "right")).toBe(initialOffset + rowHeight);
    await expectActiveFile(page, "right", LAST_NAME);
    await expectRowInViewport(page, "right", LAST_NAME);
    const afterListEl = await getVirtualListHandle(page, "right");
    expect(await page.evaluate(([a, b]) => a === b, [initialListEl, afterListEl])).toBe(true);
    await expect(leftPane.locator('[data-testid="file-list-container"]')).toBeFocused();
  });

  test(CI_SCROLL_REFRESH_CASES[1]!, async ({ context, page }) => {
    const fixture = await setupScrollFixture(context, {
      localFiles: makeFileEntries("local", INITIAL_ROW_COUNT, [COPIED_NAME]),
      smbFiles: makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]),
    });

    await page.goto("/browse/local/c?p2=smb%2Fdemo-smb&active=2");
    const rightPane = getPane(page, "right");
    const leftPane = getPane(page, "left");
    await expect(rightPane.locator('[data-testid="virtual-list"]')).toBeVisible();
    await expect(leftPane.locator('[data-testid="virtual-list"]')).toBeVisible();

    await rightPane.locator('[data-testid="file-list-container"]').focus();
    await page.keyboard.press("End");
    await expect(rightPane.getByText(LAST_NAME)).toBeVisible();
    await expectActiveFile(page, "right", LAST_NAME);
    const initialOffset = await getScrollTop(page, "right");
    const rowHeight = await getRowHeight(page, "right");
    expect(initialOffset).toBeGreaterThan(200);
    const initialListEl = await getVirtualListHandle(page, "right");

    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await expect(leftPane.getByText(COPIED_NAME)).toBeVisible();

    const smbListsBeforeCopy = fixture.getSmbListCompletedCount();
    const holdCompletion = createGate();
    fixture.setHoldNextSmbList(holdCompletion);

    await page.keyboard.press("F5");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /copy/i }).click();
    await expect(dialog).toBeHidden();

    await expect.poll(() => fixture.getSmbListCount()).toBe(smbListsBeforeCopy + 1);
    const duringListEl = await getVirtualListHandle(page, "right");
    expect(await page.evaluate(([a, b]) => a === b, [initialListEl, duringListEl])).toBe(true);
    holdCompletion.release();
    await expect.poll(() => fixture.getSmbListCompletedCount()).toBe(smbListsBeforeCopy + 1);

    await expect(rightPane.getByText(COPIED_NAME)).toBeVisible();
    await expectActiveFile(page, "right", LAST_NAME);
    await expectRowInViewport(page, "right", LAST_NAME);
    await expectRowInViewport(page, "right", COPIED_NAME);
    expect(await getScrollTop(page, "right")).toBe(initialOffset + rowHeight);
    const afterListEl = await getVirtualListHandle(page, "right");
    expect(await page.evaluate(([a, b]) => a === b, [initialListEl, afterListEl])).toBe(true);
    await expect(leftPane.locator('[data-testid="file-list-container"]')).toBeFocused();
  });

  test(CI_SCROLL_REFRESH_CASES[2]!, async ({ context, page }) => {
    const smbEntries = makeFileEntries("smb", INITIAL_ROW_COUNT, [MOVED_NAME]);
    const precedingSourceName = smbEntries.at(-2)!.name;
    const fixture = await setupScrollFixture(context, {
      smbFiles: smbEntries,
      localFiles: makeFileEntries("local", INITIAL_ROW_COUNT, [LAST_NAME]),
    });

    await page.goto("/browse/smb/demo-smb?p2=local%2Fc&active=2");
    const rightPane = getPane(page, "right");
    const leftPane = getPane(page, "left");
    await expect(rightPane.locator('[data-testid="virtual-list"]')).toBeVisible();
    await expect(leftPane.locator('[data-testid="virtual-list"]')).toBeVisible();

    await rightPane.locator('[data-testid="file-list-container"]').focus();
    await page.keyboard.press("End");
    await expect(rightPane.getByText(LAST_NAME)).toBeVisible();
    await expectActiveFile(page, "right", LAST_NAME);
    const rightInitialOffset = await getScrollTop(page, "right");
    const rightRowHeight = await getRowHeight(page, "right");
    expect(rightInitialOffset).toBeGreaterThan(200);
    const rightListEl = await getVirtualListHandle(page, "right");

    await page.keyboard.press("Tab");
    await page.keyboard.press("End");
    await expect(leftPane.getByText(MOVED_NAME)).toBeVisible();
    await expectActiveFile(page, "left", MOVED_NAME);
    const leftInitialOffset = await getScrollTop(page, "left");
    expect(leftInitialOffset).toBeGreaterThan(200);
    const leftRowHeight = await getRowHeight(page, "left");
    const leftListEl = await getVirtualListHandle(page, "left");

    const localListsBefore = fixture.getLocalListCompletedCount();
    const smbListsBefore = fixture.getSmbListCompletedCount();
    const holdDest = createGate();
    const holdSrc = createGate();
    fixture.setHoldNextLocalList(holdDest);
    fixture.setHoldNextSmbList(holdSrc);

    await page.keyboard.press("F6");
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: /move/i }).click();
    await expect(dialog).toBeHidden();

    await expect.poll(() => fixture.getLocalListCount()).toBe(localListsBefore + 1);
    await expect.poll(() => fixture.getSmbListCount()).toBe(smbListsBefore + 1);
    expect(await page.evaluate(([a, b]) => a === b, [rightListEl, await getVirtualListHandle(page, "right")])).toBe(true);
    expect(await page.evaluate(([a, b]) => a === b, [leftListEl, await getVirtualListHandle(page, "left")])).toBe(true);
    holdDest.release();
    holdSrc.release();
    await expect.poll(() => fixture.getLocalListCompletedCount()).toBe(localListsBefore + 1);
    await expect.poll(() => fixture.getSmbListCompletedCount()).toBe(smbListsBefore + 1);

    await expect(rightPane.getByText(MOVED_NAME)).toBeVisible();
    await expectActiveFile(page, "right", LAST_NAME);
    await expectRowInViewport(page, "right", LAST_NAME);
    await expectRowInViewport(page, "right", MOVED_NAME);
    expect(await getScrollTop(page, "right")).toBe(rightInitialOffset + rightRowHeight);

    const leftAfterOffset = await getScrollTop(page, "left");
    expect(leftAfterOffset).toBeGreaterThan(200);
    expect(Math.abs(leftInitialOffset - leftAfterOffset - leftRowHeight)).toBeLessThanOrEqual(2);
    expect(leftAfterOffset).toBe(await getList(page).evaluate((list) => list.scrollHeight - list.clientHeight));
    await expectActiveFile(page, "left", precedingSourceName);
    await expectRowInViewport(page, "left", precedingSourceName);
    expect(await page.evaluate(([a, b]) => a === b, [rightListEl, await getVirtualListHandle(page, "right")])).toBe(true);
    expect(await page.evaluate(([a, b]) => a === b, [leftListEl, await getVirtualListHandle(page, "left")])).toBe(true);
    await expect(leftPane.locator('[data-testid="file-list-container"]')).toBeFocused();
  });

  test(CI_SCROLL_REFRESH_CASES[3]!, async ({ context, page }) => {
    const entries = makeFileEntries("smb", INITIAL_ROW_COUNT);
    const fixture = await setupScrollFixture(context, { smbFiles: entries, localFiles: [] });
    await focusSmbList(page);
    const anchorIndex = 37;
    const anchor = entries[anchorIndex]!.name;
    const rowHeight = await getRowHeight(page, "left");
    const offset = anchorIndex * rowHeight + 7;
    await getList(page).evaluate((list, top) => {
      list.scrollTop = top;
    }, offset);
    await expect.poll(async () => (await rowBounds(page, anchor)).top).toBe(-7);
    const list = await getVirtualListHandle(page, "left");
    const earlier = makeFileEntries("earlier", 3);

    for (const entry of earlier) fixture.smbFiles.set(entry.name, entry);
    await refreshSmbList(page);
    await expect.poll(() => getScrollTop(page, "left")).toBe(offset + earlier.length * rowHeight);
    expect((await rowBounds(page, anchor)).top).toBe(-7);

    for (const entry of earlier) fixture.smbFiles.delete(entry.name);
    await refreshSmbList(page);
    await expect.poll(() => getScrollTop(page, "left")).toBe(offset);
    expect((await rowBounds(page, anchor)).top).toBe(-7);
    expect(await page.evaluate(([a, b]) => a === b, [list, await getVirtualListHandle(page, "left")])).toBe(true);
  });

  test(CI_SCROLL_REFRESH_CASES[4]!, async ({ context, page }) => {
    const fixture = await openCompactDock(context, page);
    await page.keyboard.press("End");
    await expectActiveFile(page, "left", LAST_NAME);
    await expectRowInViewport(page, "left", LAST_NAME);
    const rowHeight = await getRowHeight(page, "left");
    const list = getList(page);
    const before = await getScrollTop(page, "left");
    expect(before).toBe(await list.evaluate((el) => el.scrollHeight - el.clientHeight));
    const inserted = makeFileEntry(COPIED_NAME);
    fixture.smbFiles.set(inserted.name, inserted);

    await refreshSmbList(page);
    await expectActiveFile(page, "left", LAST_NAME);
    await expectRowInViewport(page, "left", LAST_NAME);
    await expectRowInViewport(page, "left", inserted.name);
    expect(await getScrollTop(page, "left")).toBe(before + rowHeight);
    expect(await getScrollTop(page, "left")).toBe(await list.evaluate((el) => el.scrollHeight - el.clientHeight));
    await expect(getPane(page, "left").getByTestId("compact-selection-dock")).toContainText("1 item selected");
  });

  test(CI_SCROLL_REFRESH_CASES[5]!, async ({ context, page }) => {
    const fixture = await openCompactDock(context, page);
    await waitForFrames(page);
    await holdEndReconciliation(page);
    await page.keyboard.press("End");
    const list = getList(page);
    await expect(list).toHaveAttribute("data-reconciliation-held", "true");
    await expectActiveFile(page, "left", LAST_NAME);
    await expectRowInViewport(page, "left", LAST_NAME);
    const before = await getScrollTop(page, "left");
    const appended = makeFileEntry("zzzz-appended.txt");
    fixture.smbFiles.set(appended.name, appended);
    const previousHeight = await list.evaluate((el) => el.scrollHeight);
    await refreshSmbList(page);
    await expect.poll(() => list.evaluate((el) => el.scrollHeight)).toBeGreaterThan(previousHeight);
    expect(await getScrollTop(page, "left")).toBe(before);

    await list.dispatchEvent("release-test-frame");
    await waitForFrames(page);
    expect(await getScrollTop(page, "left")).toBe(before);
    await expectRowInViewport(page, "left", LAST_NAME);
  });
});

test("keeps an already visible active row at the anchored offset, then reveals it if the anchor is deleted", async ({ context, page }) => {
  const entries = makeFileEntries("smb", INITIAL_ROW_COUNT);
  const fixture = await setupScrollFixture(context, { smbFiles: entries, localFiles: [] });
  await focusSmbList(page);
  await page.keyboard.press("PageDown");
  await page.keyboard.press("PageDown");
  const activeRow = getList(page)
    .locator('[data-file-row="true"]')
    .filter({ has: page.locator('button[data-selected="true"]') });
  const activeIndex = Number(await activeRow.getAttribute("data-index"));
  expect(activeIndex).toBeGreaterThan(10);
  const active = entries[activeIndex]!.name;
  const height = await getRowHeight(page, "left");
  const offset = (activeIndex - 5) * height;
  await getList(page).evaluate((list, top) => {
    list.scrollTop = top;
  }, offset);
  await expectRowInViewport(page, "left", active);
  const earlier = makeFileEntries("earlier", 2);
  for (const entry of earlier) fixture.smbFiles.set(entry.name, entry);
  await refreshSmbList(page);
  expect(await getScrollTop(page, "left")).toBe(offset + earlier.length * height);
  await expectRowInViewport(page, "left", active);

  for (const entry of [...earlier, ...entries.slice(0, 10), entries[activeIndex - 5]!]) fixture.smbFiles.delete(entry.name);
  await refreshSmbList(page);
  const expected = (activeIndex - 11) * height;
  expect(await getScrollTop(page, "left")).toBe(expected);
  expect(await getList(page).evaluate((list) => list.scrollHeight - list.clientHeight)).toBeGreaterThan(offset);
  await expectActiveFile(page, "left", active);
  await expectRowInViewport(page, "left", active);
});

test("reveals a partly visible active row only when it would leave the viewport", async ({ context, page }) => {
  const fixture = await setupScrollFixture(context, { smbFiles: makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]), localFiles: [] });
  await focusSmbList(page);
  await page.keyboard.press("End");
  await expectRowInViewport(page, "left", LAST_NAME);
  const clipped = 8;
  const offset = (await getScrollTop(page, "left")) - clipped;
  await getList(page).evaluate((list, top) => {
    list.scrollTop = top;
  }, offset);
  expect((await rowBounds(page, LAST_NAME)).bottom).toBe(-clipped);
  const height = await getRowHeight(page, "left");
  const earlier = makeFileEntries("earlier", 1)[0]!;
  fixture.smbFiles.set(earlier.name, earlier);
  await refreshSmbList(page);
  expect(await getScrollTop(page, "left")).toBe(offset + height);
  expect((await rowBounds(page, LAST_NAME)).bottom).toBe(-clipped);

  const inserted = makeFileEntry(COPIED_NAME);
  fixture.smbFiles.set(inserted.name, inserted);
  await refreshSmbList(page);
  expect(await getScrollTop(page, "left")).toBe(offset + 2 * height + clipped);
  await expectRowInViewport(page, "left", LAST_NAME);
});

for (const input of ["scroll", "queued End"] as const) {
  test(`captures the latest ${input} when a held listing arrives`, async ({ context, page }) => {
    const entries = makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]);
    const fixture = await setupScrollFixture(context, { smbFiles: entries, localFiles: [] });
    await focusSmbList(page);
    const list = getList(page);
    const height = await getRowHeight(page, "left");
    const gate = createGate();
    fixture.setHoldNextSmbList(gate);
    const requested = fixture.getSmbListCount();
    const response = nextSmbListing(page);
    await page.keyboard.press("Control+r");
    await expect.poll(() => fixture.getSmbListCount()).toBe(requested + 1);

    const earlier = makeFileEntries("earlier", 1)[0]!;
    fixture.smbFiles.set(earlier.name, earlier);
    const index = 30;
    const offset = index * height + 5;
    if (input === "scroll") {
      await list.evaluate((el, top) => {
        el.scrollTop = top;
      }, offset);
      await expect.poll(async () => (await rowBounds(page, entries[index]!.name)).top).toBe(-5);
    } else {
      await list.evaluate((el) => {
        const requestFrame = window.requestAnimationFrame;
        const cancelFrame = window.cancelAnimationFrame;
        const held = new Map<number, FrameRequestCallback>();
        window.cancelAnimationFrame = (frameId) => {
          held.delete(frameId);
          cancelFrame.call(window, frameId);
        };
        window.requestAnimationFrame = (callback) => {
          const id = requestFrame(() => {});
          cancelFrame(id);
          held.set(id, callback);
          return id;
        };
        try {
          document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }));
        } finally {
          window.requestAnimationFrame = requestFrame;
        }
        el.setAttribute("data-keyboard-frames-held", String(held.size));
        el.addEventListener(
          "release-test-frame",
          () => {
            window.cancelAnimationFrame = cancelFrame;
            for (const callback of held.values()) requestFrame(callback);
          },
          { once: true }
        );
      });
      await expect(list).toHaveAttribute("data-keyboard-frames-held", /^[1-9]/);
      await expectActiveFile(page, "left", entries[0]!.name);
    }

    gate.release();
    await (await response).finished();
    if (input === "scroll") {
      await expect.poll(() => getScrollTop(page, "left")).toBe(offset + height);
      expect((await rowBounds(page, entries[index]!.name)).top).toBe(-5);
      expect(await list.locator('button[data-selected="true"]').count()).toBe(0);
    } else {
      await expectActiveFile(page, "left", LAST_NAME);
      await expectRowInViewport(page, "left", LAST_NAME);
      const before = await getScrollTop(page, "left");
      await list.dispatchEvent("release-test-frame");
      await waitForFrames(page);
      expect(await getScrollTop(page, "left")).toBe(before);
    }
  });
}

test("uses the bottom band in a read-only compact pane without a selection", async ({ context, page }) => {
  await page.setViewportSize({ width: 390, height: 730 });
  const fixture = await setupScrollFixture(context, {
    smbFiles: makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]),
    localFiles: [],
    readOnly: true,
  });
  await focusSmbList(page);
  const list = getList(page);
  await expect(page.getByRole("button", { name: /create new item/i })).toHaveCount(0);
  expect(await list.evaluate((el) => getComputedStyle(el).paddingBottom)).toBe("0px");
  await page.keyboard.press("End");
  await expectRowInViewport(page, "left", LAST_NAME);
  const before = await getScrollTop(page, "left");
  const height = await getRowHeight(page, "left");
  expect(Math.abs((await rowBounds(page, LAST_NAME)).bottom)).toBeLessThanOrEqual(0.5);

  const inserted = makeFileEntry(COPIED_NAME);
  fixture.smbFiles.set(inserted.name, inserted);
  await refreshSmbList(page);
  expect(await getScrollTop(page, "left")).toBe(before + height);
  await expectActiveFile(page, "left", LAST_NAME);
  await expectRowInViewport(page, "left", LAST_NAME);
});

for (const change of ["bulk insert", "browser clamp"] as const) {
  test(`renders the correct window on the first frame after ${change}`, async ({ context, page }) => {
    // Buffer the list observer, not the browser scroll. Other scroll listeners stay attached.
    await context.addInitScript(() => {
      const add = Element.prototype.addEventListener;
      const remove = Element.prototype.removeEventListener;
      const wrappers = new WeakMap<EventListener, EventListener>();
      Element.prototype.addEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | AddEventListenerOptions
      ) {
        if (listener === null) return;
        if (
          type !== "scroll" ||
          !(this instanceof HTMLElement) ||
          this.dataset.testid !== "virtual-list" ||
          typeof listener !== "function"
        ) {
          add.call(this, type, listener, options);
          return;
        }
        let buffered: Event | undefined;
        const flush = () => {
          if (buffered) listener.call(this, buffered);
        };
        const wrapped = (event: Event) => {
          if (this.dataset.holdScrollObserver === "true") buffered = event;
          else listener.call(this, event);
        };
        wrappers.set(listener, wrapped);
        add.call(this, "release-test-observer", flush, { once: true });
        add.call(this, type, wrapped, options);
      };
      Element.prototype.removeEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject | null,
        options?: boolean | EventListenerOptions
      ) {
        if (listener === null) return;
        remove.call(this, type, (typeof listener === "function" && wrappers.get(listener)) || listener, options);
      };
    });
    const entries = makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]);
    const fixture = await setupScrollFixture(context, { smbFiles: entries, localFiles: [] });
    await focusSmbList(page);
    await page.keyboard.press("End");
    await expectRowInViewport(page, "left", LAST_NAME);
    await waitForFrames(page);
    const list = getList(page);
    const before = await getScrollTop(page, "left");
    const rowHeight = await getRowHeight(page, "left");
    const extra = makeFileEntries("zzz-added", 30);
    const removed = entries.slice(-30);
    const index = change === "bulk insert" ? entries.length + extra.length - 1 : entries.length - removed.length - 1;
    await list.evaluate((el, targetIndex) => {
      const list = el as HTMLElement;
      const sizer = list.firstElementChild as HTMLElement;
      const previousHeight = sizer.style.height;
      const scrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
      const scrollTo = list.scrollTo.bind(list);
      let writes = 0;
      Object.defineProperty(list, "scrollTop", {
        get: () => scrollTop.get!.call(list),
        set: (value: number) => {
          writes++;
          scrollTop.set!.call(list, value);
        },
      });
      list.scrollTo = (options?: ScrollToOptions | number, y?: number) => {
        writes++;
        if (typeof options === "number") scrollTo(options, y ?? 0);
        else scrollTo(options);
      };
      list.dataset.holdScrollObserver = "true";
      const observer = new MutationObserver(() => {
        if (sizer.style.height === previousHeight) return;
        observer.disconnect();
        requestAnimationFrame(() => {
          const row = list.querySelector(`[data-file-row="true"][data-index="${targetIndex}"]`);
          const rect = row?.getBoundingClientRect();
          const viewport = list.getBoundingClientRect();
          list.dataset.firstFrame = JSON.stringify({
            visible: rect !== undefined && rect.top >= viewport.top - 0.5 && rect.bottom <= viewport.bottom + 0.5,
            offset: list.scrollTop,
            writes,
          });
        });
      });
      observer.observe(sizer, { attributes: true, attributeFilter: ["style"] });
    }, index);
    if (change === "bulk insert") {
      for (const entry of extra) fixture.smbFiles.set(entry.name, entry);
    } else {
      for (const entry of removed) fixture.smbFiles.delete(entry.name);
    }
    await refreshSmbList(page);
    await expect(list).toHaveAttribute("data-first-frame", /.+/);
    expect(JSON.parse((await list.getAttribute("data-first-frame"))!)).toEqual({
      visible: true,
      offset: before + (change === "bulk insert" ? extra.length : -removed.length) * rowHeight,
      writes: change === "bulk insert" ? 1 : 0,
    });
    await list.evaluate((el) => {
      (el as HTMLElement).dataset.holdScrollObserver = "false";
      el.dispatchEvent(new Event("release-test-observer"));
    });
    const active = change === "bulk insert" ? LAST_NAME : entries[index]!.name;
    await expectActiveFile(page, "left", active);
    await expectRowInViewport(page, "left", active);
  });
}

test("leaves a fractional browser scroll maximum unchanged on repeated refresh", async ({ context, page }) => {
  const entries = makeFileEntries("smb", INITIAL_ROW_COUNT);
  await setupScrollFixture(context, { smbFiles: entries, localFiles: [] });
  await focusSmbList(page);
  const range = await getList(page).evaluate((el) => {
    const list = el as HTMLElement;
    list.style.flex = "0 0 auto";
    for (const zoom of [1.25, 1.2, 1.1]) {
      list.style.zoom = String(zoom);
      for (let step = 0; step < 10; step++) {
        list.style.height = `${520 + step / 5}px`;
        list.scrollTop = list.scrollHeight;
        const limit = list.scrollHeight - list.clientHeight;
        const offset = list.scrollTop;
        if (offset > limit && offset < limit + 1 && !Number.isInteger(offset)) return { offset, limit };
      }
    }
    return { offset: list.scrollTop, limit: list.scrollHeight - list.clientHeight };
  });
  expect(range.offset).toBeGreaterThan(range.limit);
  expect(Number.isInteger(range.offset)).toBe(false);
  await waitForFrames(page);
  for (let refresh = 0; refresh < 3; refresh++) {
    await refreshSmbList(page);
    expect(await getScrollTop(page, "left")).toBe(range.offset);
  }
});

test("fully reveals a row after a fractional-height viewport loses its anchor", async ({ context, page }) => {
  const entries = makeFileEntries("smb", INITIAL_ROW_COUNT);
  const fixture = await setupScrollFixture(context, { smbFiles: entries, localFiles: [] });
  await focusSmbList(page);
  const list = getList(page);
  const rowHeight = await getRowHeight(page, "left");
  const geometry = await list.evaluate((el, height) => {
    const list = el as HTMLElement;
    list.style.flex = "0 0 auto";
    for (const zoom of [1.25, 1.2, 1.1]) {
      list.style.zoom = String(zoom);
      for (let step = 0; step < 10; step++) {
        list.style.height = `${520 + step / 5}px`;
        const index = Math.floor(list.clientHeight / height);
        const row = list.querySelector(`[data-file-row="true"][data-index="${index}"]`)!;
        list.scrollTop = (index + 1) * height - Number.parseFloat(getComputedStyle(list).height);
        const offset = list.scrollTop;
        if (
          offset + list.clientHeight < (index + 1) * height &&
          row.getBoundingClientRect().bottom <= list.getBoundingClientRect().bottom + 0.02
        ) {
          return { index, offset };
        }
      }
    }
    return null;
  }, rowHeight);
  expect(geometry).not.toBeNull();
  const { index, offset } = geometry!;
  const active = entries[index]!.name;
  await getPane(page, "left")
    .getByRole("checkbox", { name: `Select: ${active}` })
    .click();
  await list.evaluate((el, top) => {
    el.scrollTop = top;
  }, offset);
  await expectActiveFile(page, "left", active);
  expect((await rowBounds(page, active)).bottom).toBeGreaterThanOrEqual(-0.02);
  expect(offset + (await list.evaluate((el) => el.clientHeight))).toBeLessThan((index + 1) * rowHeight);
  expect(offset).toBeGreaterThan(0);
  expect(offset).toBeLessThan(rowHeight);
  for (const entry of entries.slice(0, index)) fixture.smbFiles.delete(entry.name);

  await expect.poll(fixture.isSmbSubscribed).toBe(true);
  const response = nextSmbListing(page);
  fixture.pushSmbDirectoryChanged();
  await (await response).finished();
  expect(await list.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(offset);
  await expect.poll(() => getScrollTop(page, "left")).toBe(0);
  await expectRowInViewport(page, "left", active);
});

test("keeps the active destination row in view when creating a ZIP", async ({ context, page }) => {
  const fixture = await setupScrollFixture(context, {
    localFiles: makeFileEntries("local", INITIAL_ROW_COUNT, ["source.txt"]),
    smbFiles: makeFileEntries("smb", INITIAL_ROW_COUNT, [LAST_NAME]),
  });

  await page.goto("/browse/local/c?p2=smb%2Fdemo-smb&active=2");
  const rightPane = getPane(page, "right");
  const leftPane = getPane(page, "left");
  await expect(rightPane.locator('[data-testid="virtual-list"]')).toBeVisible();
  await expect(leftPane.locator('[data-testid="virtual-list"]')).toBeVisible();

  await rightPane.locator('[data-testid="file-list-container"]').focus();
  await page.keyboard.press("End");
  await expect(rightPane.getByText(LAST_NAME)).toBeVisible();
  await expectActiveFile(page, "right", LAST_NAME);
  const initialOffset = await getScrollTop(page, "right");
  const rowHeight = await getRowHeight(page, "right");
  expect(initialOffset).toBeGreaterThan(200);
  const initialListEl = await getVirtualListHandle(page, "right");

  await page.keyboard.press("Tab");
  await page.keyboard.press("End");
  await expect(leftPane.getByText("source.txt")).toBeVisible();

  const smbListsBefore = fixture.getSmbListCompletedCount();
  const holdRefresh = createGate();
  fixture.setHoldNextSmbList(holdRefresh);

  await page.keyboard.press("Alt+F5");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("textbox", { name: /archive name/i }).fill(CREATED_ZIP_NAME);
  await dialog.getByRole("button", { name: /create archive/i }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => fixture.getSmbListCount()).toBe(smbListsBefore + 1);
  expect(await page.evaluate(([a, b]) => a === b, [initialListEl, await getVirtualListHandle(page, "right")])).toBe(true);
  holdRefresh.release();
  await expect.poll(() => fixture.getSmbListCompletedCount()).toBe(smbListsBefore + 1);

  await expect(rightPane.getByText(CREATED_ZIP_NAME)).toBeVisible();
  await expectActiveFile(page, "right", LAST_NAME);
  await expectRowInViewport(page, "right", LAST_NAME);
  await expectRowInViewport(page, "right", CREATED_ZIP_NAME);
  expect(await getScrollTop(page, "right")).toBe(initialOffset + rowHeight);
  expect(await page.evaluate(([a, b]) => a === b, [initialListEl, await getVirtualListHandle(page, "right")])).toBe(true);
  await expect(leftPane.locator('[data-testid="file-list-container"]')).toBeFocused();
});

test("keeps list mounted and activates preceding file when deleting the last file", async ({ context, page }) => {
  const entries = makeFileEntries("local", INITIAL_ROW_COUNT);
  const lastEntry = entries.at(-1)!;
  const prevEntry = entries.at(-2)!;
  const fixture = await setupScrollFixture(context, { localFiles: entries, smbFiles: [] });

  await page.goto("/browse/local/c");
  const leftPane = getPane(page, "left");
  await expect(leftPane.locator('[data-testid="virtual-list"]')).toBeVisible();

  await leftPane.locator('[data-testid="file-list-container"]').focus();
  await page.keyboard.press("End");
  await expect(leftPane.getByText(lastEntry.name)).toBeVisible();
  await expectActiveFile(page, "left", lastEntry.name);
  const initialOffset = await getScrollTop(page, "left");
  expect(initialOffset).toBeGreaterThan(200);
  const rowHeight = await getRowHeight(page, "left");
  const initialListEl = await getVirtualListHandle(page, "left");

  const localListsBefore = fixture.getLocalListCompletedCount();
  const holdRefresh = createGate();
  fixture.setHoldNextLocalList(holdRefresh);

  await page.keyboard.press("Delete");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: /delete/i }).click();
  await expect(dialog).toBeHidden();

  await expect.poll(() => fixture.getLocalListCount()).toBe(localListsBefore + 1);
  expect(await page.evaluate(([a, b]) => a === b, [initialListEl, await getVirtualListHandle(page, "left")])).toBe(true);
  holdRefresh.release();
  await expect.poll(() => fixture.getLocalListCompletedCount()).toBe(localListsBefore + 1);

  await expect(leftPane.getByText(lastEntry.name)).toBeHidden();
  await expect(leftPane.getByText(prevEntry.name)).toBeVisible();
  const afterOffset = await getScrollTop(page, "left");
  expect(afterOffset).toBeGreaterThan(200);
  expect(Math.abs(initialOffset - afterOffset - rowHeight)).toBeLessThanOrEqual(2);
  await expectActiveFile(page, "left", prevEntry.name);
  await expectRowInViewport(page, "left", prevEntry.name);
  expect(await page.evaluate(([a, b]) => a === b, [initialListEl, await getVirtualListHandle(page, "left")])).toBe(true);
});

test("preserves scroll offset and active file on Ctrl+R in a local-drive folder", async ({ context, page }) => {
  const entries = makeFileEntries("local", INITIAL_ROW_COUNT);
  const lastEntry = entries.at(-1)!;
  const fixture = await setupScrollFixture(context, { localFiles: entries, smbFiles: [] });

  await page.goto("/browse/local/c");
  const leftPane = getPane(page, "left");
  await expect(leftPane.locator('[data-testid="virtual-list"]')).toBeVisible();

  await leftPane.locator('[data-testid="file-list-container"]').focus();
  await page.keyboard.press("End");
  await expect(leftPane.getByText(lastEntry.name)).toBeVisible();
  await expectActiveFile(page, "left", lastEntry.name);
  const initialOffset = await getScrollTop(page, "left");
  expect(initialOffset).toBeGreaterThan(200);
  const initialListEl = await getVirtualListHandle(page, "left");
  const callsBefore = fixture.getLocalListCompletedCount();

  const holdRefresh = createGate();
  fixture.setHoldNextLocalList(holdRefresh);

  await page.keyboard.press("Control+r");
  await expect.poll(() => fixture.getLocalListCount()).toBe(callsBefore + 1);
  expect(await page.evaluate(([a, b]) => a === b, [initialListEl, await getVirtualListHandle(page, "left")])).toBe(true);
  holdRefresh.release();
  await expect.poll(() => fixture.getLocalListCompletedCount()).toBe(callsBefore + 1);

  expect(await getScrollTop(page, "left")).toBe(initialOffset);
  await expectActiveFile(page, "left", lastEntry.name);
  expect(await page.evaluate(([a, b]) => a === b, [initialListEl, await getVirtualListHandle(page, "left")])).toBe(true);
});
