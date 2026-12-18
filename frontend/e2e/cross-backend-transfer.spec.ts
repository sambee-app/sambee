import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { expect, test } from "@playwright/test";

const PROTECTED_TEST_TOKEN = "browser-fixture-smb-token";
const ACCESS_TOKEN_LIFETIME_MS = 60 * 60_000;
const TRANSFER_SERVICES_PATH = "/e2e/fixtures/transfer-services.ts";

interface StoredFile {
  bytes: Buffer;
  fingerprint: string;
  modifiedAt: string;
}

interface ProviderServer {
  baseUrl: string;
  origin: string;
  files: Map<string, StoredFile>;
  directories: Set<string>;
  deleteItemCalls: number;
  removeVerifiedCalls: Array<{ path: string; fingerprint: string }>;
  notificationSockets: number;
  mode: "normal" | "older-companion-404" | "block-ws-upgrade" | "slow-ack";
  close: () => Promise<void>;
  pushDirectoryNotification: (connectionId: string, path: string) => void;
}

function acceptKey(secKey: string): string {
  return createHash("sha1").update(`${secKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
}

function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x80 | opcode, payload.length]);
  } else if (payload.length <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * Minimal real HTTP/1.1 + RFC 6455 WebSocket provider server used to validate real
 * Chromium and Firefox cross-backend transfers over HTTP/1.1 without direct provider-to-provider traffic.
 */
async function startHttp11Provider(kind: "smb" | "local"): Promise<ProviderServer> {
  const files = new Map<string, StoredFile>();
  const directories = new Set<string>([""]);
  const tickets = new Map<string, { target: string; origin: string }>();
  const notifSockets = new Set<Duplex>();
  let ticketSeq = 0;

  const state: ProviderServer = {
    baseUrl: "",
    origin: "",
    files,
    directories,
    deleteItemCalls: 0,
    removeVerifiedCalls: [],
    notificationSockets: 0,
    mode: "normal",
    close: async () => undefined,
    pushDirectoryNotification(connectionId: string, path: string) {
      const frame = encodeWsFrame(0x1, Buffer.from(JSON.stringify({ type: "directory_changed", connection_id: connectionId, path })));
      for (const sock of notifSockets) {
        if (!sock.destroyed) sock.write(frame);
      }
    },
  };

  const setCors = (req: IncomingMessage, res: ServerResponse) => {
    const reqOrigin = req.headers.origin ?? "*";
    res.setHeader("Access-Control-Allow-Origin", reqOrigin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type, Origin, X-Companion-Secret, X-Companion-Timestamp");
    res.setHeader("Access-Control-Expose-Headers", "X-Sambee-Source-Fingerprint");
  };

  const readJsonBody = async (req: IncomingMessage): Promise<Record<string, unknown>> => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const text = Buffer.concat(chunks).toString("utf8");
    return text ? (JSON.parse(text) as Record<string, unknown>) : {};
  };

  const server = createServer(async (req, res) => {
    setCors(req, res);
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const pathname = url.pathname;
    if (kind === "smb" && req.headers.authorization !== `Bearer ${PROTECTED_TEST_TOKEN}`) {
      res.writeHead(401);
      res.end();
      return;
    }

    // 1. Ticket endpoint
    const ticketMatch = pathname.match(/^\/api\/browse\/([^/]+)\/transfer-ws\/v1\/ticket$/);
    if (req.method === "POST" && ticketMatch) {
      if (state.mode === "older-companion-404") {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Not Found");
        return;
      }
      const origin = req.headers.origin;
      if (!origin) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: "Missing Origin" }));
        return;
      }
      const target = decodeURIComponent(ticketMatch[1]!);
      const ticket = `t-${kind}-${++ticketSeq}`;
      tickets.set(ticket, { target, origin });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ticket, expires_in_seconds: 30, max_block_size: 1_048_576 }));
      return;
    }

    // 2. File info endpoint
    const infoMatch = pathname.match(/^\/api\/browse\/([^/]+)\/info$/);
    if (req.method === "GET" && infoMatch) {
      const itemPath = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const file = files.get(itemPath);
      if (file) {
        const name = itemPath.split("/").pop() ?? itemPath;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name,
            path: itemPath,
            type: "file",
            size: file.bytes.length,
            modified_at: file.modifiedAt,
            is_readable: true,
            is_hidden: false,
          })
        );
        return;
      }
      if (directories.has(itemPath)) {
        const name = itemPath.split("/").pop() ?? "";
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            name,
            path: itemPath,
            type: "directory",
            size: null,
            modified_at: "2026-09-07T12:00:00Z",
            is_readable: true,
            is_hidden: false,
          })
        );
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ detail: "Not found" }));
      return;
    }

    // 3. Viewer download endpoint (emits X-Sambee-Source-Fingerprint)
    const dlMatch = pathname.match(/^\/api\/viewer\/([^/]+)\/download$/);
    if (req.method === "GET" && dlMatch) {
      const itemPath = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const file = files.get(itemPath);
      if (!file) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(file.bytes.length),
        "X-Sambee-Source-Fingerprint": file.fingerprint,
      });
      // Stream in 64 KiB chunks to exercise incremental reading + coalescing
      const chunkSize = 65_536;
      for (let offset = 0; offset < file.bytes.length; offset += chunkSize) {
        res.write(file.bytes.subarray(offset, Math.min(offset + chunkSize, file.bytes.length)));
      }
      res.end();
      return;
    }

    // 4. Verified single-file delete endpoint
    const delVerifiedMatch = pathname.match(/^\/api\/browse\/([^/]+)\/remove-verified-file$/);
    if (req.method === "POST" && delVerifiedMatch) {
      const body = await readJsonBody(req);
      const itemPath = String(body["path"] ?? "").replace(/^\/+/, "");
      const fingerprint = String(body["fingerprint"] ?? "");
      state.removeVerifiedCalls.push({ path: itemPath, fingerprint });
      const file = files.get(itemPath);
      if (!file) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: { code: "item_not_found", message: "Not found" } }));
        return;
      }
      if (file.fingerprint !== fingerprint) {
        res.writeHead(409, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ detail: { code: "source_changed", message: "Changed" } }));
        return;
      }
      files.delete(itemPath);
      res.writeHead(204);
      res.end();
      return;
    }

    // 5. Legacy recursive delete item (should NEVER be called by cross-backend moves!)
    const deleteMatch = pathname.match(/^\/api\/browse\/([^/]+)\/item$/);
    if (req.method === "DELETE" && deleteMatch) {
      state.deleteItemCalls += 1;
      res.writeHead(500);
      res.end("deleteItem must not be called for cross-backend moves");
      return;
    }

    res.writeHead(404);
    res.end();
  });

  server.on("upgrade", (req, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const secKey = req.headers["sec-websocket-key"];
    if (!secKey || typeof secKey !== "string") {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }

    // Directory notification channel (/api/ws)
    if (url.pathname === "/api/ws") {
      if (kind === "smb" && url.searchParams.get("token") !== PROTECTED_TEST_TOKEN) {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(secKey)}\r\n\r\n`
      );
      notifSockets.add(socket);
      state.notificationSockets += 1;
      socket.on("close", () => notifSockets.delete(socket));
      return;
    }

    const wsMatch = url.pathname.match(/^\/api\/browse\/([^/]+)\/transfer-ws\/v1$/);
    if (!wsMatch) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    if (state.mode === "block-ws-upgrade") {
      socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const target = decodeURIComponent(wsMatch[1]!);
    const ticketId = url.searchParams.get("ticket") ?? "";
    const reqOrigin = req.headers.origin ?? "";
    const ticket = tickets.get(ticketId);
    if (!ticket || ticket.target !== target || ticket.origin !== reqOrigin) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    tickets.delete(ticketId);

    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${acceptKey(secKey)}\r\n\r\n`
    );

    let buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
    let started = false;
    let targetPath = "";
    let expectedSize = 0;
    let modifiedAt = "2026-09-07T12:00:00Z";
    const stagedChunks: Buffer[] = [];
    let receivedBytes = 0;
    let currentMessageOpcode: number | null = null;
    let currentMessageParts: Buffer[] = [];

    const sendJson = (payload: Record<string, unknown>) => {
      if (!socket.destroyed) {
        socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(payload))));
      }
    };

    const handleCompleteMessage = async (opcode: number, raw: Buffer) => {
      if (opcode === 0x1) {
        const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
        if (!started && msg["type"] === "start") {
          started = true;
          targetPath = String(msg["path"] ?? "").replace(/^\/+/, "");
          expectedSize = Number(msg["expected_size"]);
          if (typeof msg["source_modified_at"] === "string") modifiedAt = msg["source_modified_at"];
          sendJson({ type: "ready", max_block_size: 1_048_576 });
        } else if (started && msg["type"] === "finish") {
          const bytesSent = Number(msg["bytes_sent"]);
          if (bytesSent !== expectedSize || receivedBytes !== expectedSize) {
            sendJson({
              type: "result",
              http_status: 422,
              category: "protocol_error",
              result: {
                status: "failed",
                replaced: false,
                effects: { source: "unchanged", destination: "unchanged" },
                error: { code: "transport", detail: "Size mismatch" },
              },
            });
            socket.end();
            return;
          }
          const combined = Buffer.concat(stagedChunks);
          files.set(targetPath, {
            bytes: combined,
            fingerprint: `v1:${kind}:${combined.length}:${Date.now()}`,
            modifiedAt,
          });
          sendJson({
            type: "result",
            result: {
              status: "completed",
              replaced: false,
              effects: { source: "unchanged", destination: "mutated" },
            },
          });
          socket.end();
          return;
        } else if (msg["type"] === "cancel") {
          sendJson({
            type: "result",
            result: { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } },
          });
          socket.end();
          return;
        }
      } else if (opcode === 0x2 && started) {
        if (state.mode === "slow-ack") {
          await new Promise((r) => setTimeout(r, 40));
        }
        stagedChunks.push(raw);
        receivedBytes += raw.length;
        sendJson({ type: "ack", bytes_received: receivedBytes });
      }
    };

    const processFrames = async () => {
      while (buffer.length >= 2) {
        const b0 = buffer[0]!;
        const b1 = buffer[1]!;
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;
        if (payloadLen === 126) {
          if (buffer.length < 4) return;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) return;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buffer.length < offset + maskLen + payloadLen) return;
        const maskKey = masked ? buffer.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const raw = Buffer.from(buffer.subarray(offset, offset + payloadLen));
        buffer = buffer.subarray(offset + payloadLen);
        if (maskKey) {
          for (let i = 0; i < raw.length; i++) {
            raw[i] = raw[i]! ^ maskKey[i & 3]!;
          }
        }

        if (opcode === 0x8) {
          socket.end();
          return;
        }
        if (opcode === 0x9) {
          socket.write(encodeWsFrame(0xa, raw));
          continue;
        }
        if (opcode === 0xa) {
          continue;
        }

        if (opcode !== 0x0) {
          currentMessageOpcode = opcode;
          currentMessageParts = [raw];
        } else {
          currentMessageParts.push(raw);
        }

        if (fin && currentMessageOpcode !== null) {
          const fullPayload = currentMessageParts.length === 1 ? currentMessageParts[0]! : Buffer.concat(currentMessageParts);
          const msgOpcode = currentMessageOpcode;
          currentMessageOpcode = null;
          currentMessageParts = [];
          await handleCompleteMessage(msgOpcode, fullPayload);
        }
      }
    };

    let processing = Promise.resolve();
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      processing = processing.then(processFrames);
    });
    if (buffer.length > 0) {
      processing = processing.then(processFrames);
    }
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Failed to bind test provider");
  state.origin = `http://localhost:${address.port}`;
  state.baseUrl = `${state.origin}/api`;
  state.close = () =>
    new Promise<void>((resolve) => {
      for (const sock of notifSockets) sock.destroy();
      server.closeAllConnections();
      server.close(() => resolve());
    });
  return state;
}

test.describe("cross-backend WebSocket streaming transfer over HTTP/1.1", () => {
  test("transfers both directions (empty, multi-block, Unicode, slow destination, verified move), keeps notifications alive, and classifies 404/1006", async ({
    browserName,
    context,
    page,
  }) => {
    const smbServer = await startHttp11Provider("smb");
    const companionServer = await startHttp11Provider("local");
    try {
      // Seed files on SMB and Companion
      const multiBlockData = Buffer.alloc(2 * 1024 * 1024 + 137);
      for (let i = 0; i < multiBlockData.length; i++) {
        multiBlockData[i] = (i * 31 + 17) & 0xff;
      }
      const expectedSha = createHash("sha256").update(multiBlockData).digest("hex");

      smbServer.files.set("empty.txt", {
        bytes: Buffer.alloc(0),
        fingerprint: "v1:smb:1:0:100",
        modifiedAt: "2026-09-07T12:00:00Z",
      });
      smbServer.files.set("folder/日本語-über-📄.bin", {
        bytes: multiBlockData,
        fingerprint: "v1:smb:2:2097289:200",
        modifiedAt: "2026-09-07T12:00:00Z",
      });
      companionServer.files.set("local-move.bin", {
        bytes: multiBlockData,
        fingerprint: "v1:unix:1:42:2097289:300",
        modifiedAt: "2026-09-07T12:00:00Z",
      });

      await page.route("**/browse/smb/demo", (route) =>
        route.fulfill({ contentType: "text/html", body: "<!doctype html><title>Transfer fixture</title>" })
      );
      await page.goto("/browse/smb/demo", { waitUntil: "domcontentloaded" });
      if (browserName === "chromium") {
        await context.grantPermissions(["local-network-access"], { origin: new URL(page.url()).origin });
      }

      // Push a directory notification while the browser is connected to confirm /api/ws delivers live events
      const notifPushTimer = setInterval(() => smbServer.pushDirectoryNotification("smb-conn", "folder"), 50);
      const outcome = await page
        .evaluate(
          async ({ smbBase, companionBase, token, lifetimeMs, servicesPath }) => {
            const { apiService, backendRouter, companionSession, authSession } = (await import(
              /* @vite-ignore */ servicesPath
            )) as typeof import("./fixtures/transfer-services");
            authSession.installLogin(
              {
                access_token: token,
                token_type: "bearer",
                username: "browser-fixture",
                access_token_expires_at: new Date(Date.now() + lifetimeMs).toISOString(),
              },
              false
            );

            // Verify directory notification WebSocket stays alive and receives events while transfers run
            const notifReceived: string[] = [];
            const notifWs = new WebSocket(`${smbBase.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(token)}`);
            await new Promise<void>((resolve, reject) => {
              notifWs.onopen = () => resolve();
              notifWs.onerror = () => reject(new Error("notif ws failed"));
            });
            notifWs.onmessage = (event) => notifReceived.push(String(event.data));

            localStorage.setItem("companion_secret", "e2e-secret");
            companionSession.getSigningHeaders = async () => ({
              "X-Companion-Secret": "e2e-hmac",
              "X-Companion-Timestamp": String(Math.floor(Date.now() / 1000)),
            });

            const smbApi = smbBase;
            const compApi = companionBase;
            const configuredSmbBase = backendRouter.SERVER_API_BASE_URL;
            const configuredSmbWsBase = new URL(configuredSmbBase, window.location.href)
              .toString()
              .replace(/^http/, "ws")
              .replace(/\/$/, "");

            const realFetch = window.fetch.bind(window);
            const RealWebSocket = window.WebSocket;
            const rewriteHttp = (input: string) => {
              if (input.startsWith("http://127.0.0.1:21549/api")) return input.replace("http://127.0.0.1:21549/api", compApi);
              if (input.startsWith("http://localhost:21549/api")) return input.replace("http://localhost:21549/api", compApi);
              if (configuredSmbBase && input.startsWith(configuredSmbBase)) return input.replace(configuredSmbBase, smbApi);
              if (input.startsWith("/api/")) return `${smbApi}${input.slice(4)}`;
              if (input.startsWith(`${window.location.origin}/api/`)) return `${smbApi}${input.slice(window.location.origin.length + 4)}`;
              return input;
            };
            const rewriteWs = (input: string) => {
              const compWs = compApi.replace(/^http/, "ws");
              const smbWs = smbApi.replace(/^http/, "ws");
              if (input.startsWith("ws://127.0.0.1:21549/api")) return input.replace("ws://127.0.0.1:21549/api", compWs);
              if (input.startsWith("ws://localhost:21549/api")) return input.replace("ws://localhost:21549/api", compWs);
              if (input.startsWith(configuredSmbWsBase)) return input.replace(configuredSmbWsBase, smbWs);
              if (input.includes(`${window.location.host}/api/`)) {
                return input.replace(`${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/api`, smbWs);
              }
              return input;
            };

            window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
              const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
              return realFetch(rewriteHttp(rawUrl), init);
            }) as typeof fetch;

            class RoutedWebSocket extends RealWebSocket {
              constructor(url: string | URL, protocols?: string | string[]) {
                super(rewriteWs(String(url)), protocols);
              }
            }
            window.WebSocket = RoutedWebSocket as typeof WebSocket;

            apiService.getFileInfo = async (connectionId: string, path: string) => {
              const base = backendRouter.isLocalDrive(connectionId) ? compApi : smbApi;
              const seg = backendRouter.getBrowseSegment(connectionId);
              const headers = backendRouter.isLocalDrive(connectionId) ? undefined : { Authorization: `Bearer ${token}` };
              const r = await realFetch(`${base}/browse/${seg}/info?path=${encodeURIComponent(path)}`, { headers });
              if (!r.ok) throw new Error(`info ${r.status}`);
              return r.json();
            };

            const progressEvents: Array<[number, number | null]> = [];

            // 1. SMB -> Local: empty file
            const emptyRes = await apiService.transferAcrossBackends("copy", "smb-conn", "empty.txt", "local-drive:d", "empty-copy.txt");

            // 2. SMB -> Local: multi-block (>2 MiB) Unicode file with progress
            const unicodeRes = await apiService.transferAcrossBackends(
              "copy",
              "smb-conn",
              "folder/日本語-über-📄.bin",
              "local-drive:d",
              "dest/日本語-über-📄.bin",
              "ask",
              { onProgress: (b, t) => progressEvents.push([b, t]) }
            );

            // 3. Local -> SMB: verified move (must call remove-verified-file, NOT deleteItem)
            const moveRes = await apiService.transferAcrossBackends(
              "move",
              "local-drive:d",
              "local-move.bin",
              "smb-conn",
              "moved-to-smb.bin"
            );

            const notifOpen = notifWs.readyState === RealWebSocket.OPEN;
            notifWs.close();
            return {
              emptyRes,
              unicodeRes,
              moveRes,
              progressEvents,
              notifOpen,
              notifCount: notifReceived.length,
            };
          },
          {
            smbBase: smbServer.baseUrl,
            companionBase: companionServer.baseUrl,
            token: PROTECTED_TEST_TOKEN,
            lifetimeMs: ACCESS_TOKEN_LIFETIME_MS,
            servicesPath: TRANSFER_SERVICES_PATH,
          }
        )
        .finally(() => clearInterval(notifPushTimer));

      expect(outcome.emptyRes).toEqual({ status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } });
      expect(outcome.unicodeRes).toEqual({
        status: "completed",
        replaced: false,
        effects: { source: "unchanged", destination: "mutated" },
      });
      expect(outcome.moveRes).toMatchObject({
        status: "completed",
        effects: { source: "mutated", destination: "mutated" },
      });
      expect(outcome.progressEvents.length).toBeGreaterThanOrEqual(2);
      expect(outcome.progressEvents.at(-1)).toEqual([multiBlockData.length, multiBlockData.length]);
      expect(outcome.notifOpen).toBe(true);
      expect(outcome.notifCount).toBeGreaterThan(0);

      // Verify byte-for-byte SHA-256 hashes on both HTTP/1.1 receivers
      expect(companionServer.files.get("empty-copy.txt")?.bytes.length).toBe(0);
      expect(createHash("sha256").update(companionServer.files.get("dest/日本語-über-📄.bin")!.bytes).digest("hex")).toBe(expectedSha);
      expect(createHash("sha256").update(smbServer.files.get("moved-to-smb.bin")!.bytes).digest("hex")).toBe(expectedSha);
      // Verify move used remove-verified-file and NEVER called recursive deleteItem
      expect(companionServer.files.has("local-move.bin")).toBe(false);
      expect(companionServer.removeVerifiedCalls).toEqual([{ path: "local-move.bin", fingerprint: "v1:unix:1:42:2097289:300" }]);
      expect(companionServer.deleteItemCalls).toBe(0);

      // 4. Slow destination backpressure test + older Companion 404 + blocked WebSocket upgrade (1006)
      companionServer.mode = "slow-ack";
      const slowOutcome = await page.evaluate(async (servicesPath) => {
        const { apiService } = (await import(/* @vite-ignore */ servicesPath)) as typeof import("./fixtures/transfer-services");
        return apiService.transferAcrossBackends("copy", "smb-conn", "folder/日本語-über-📄.bin", "local-drive:d", "slow-copy.bin");
      }, TRANSFER_SERVICES_PATH);
      expect(slowOutcome.status).toBe("completed");
      expect(createHash("sha256").update(companionServer.files.get("slow-copy.bin")!.bytes).digest("hex")).toBe(expectedSha);

      companionServer.mode = "older-companion-404";
      const olderCompanionOutcome = await page.evaluate(async (servicesPath) => {
        const { apiService } = (await import(/* @vite-ignore */ servicesPath)) as typeof import("./fixtures/transfer-services");
        return apiService.transferAcrossBackends("move", "smb-conn", "empty.txt", "local-drive:d", "should-not-write.txt");
      }, TRANSFER_SERVICES_PATH);
      expect(olderCompanionOutcome).toEqual({
        status: "failed",
        replaced: false,
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "unavailable", reason: "companion-update-required" },
      });
      expect(smbServer.files.has("empty.txt")).toBe(true);

      companionServer.mode = "block-ws-upgrade";
      const blockedUpgradeOutcome = await page.evaluate(async (servicesPath) => {
        const { apiService } = (await import(/* @vite-ignore */ servicesPath)) as typeof import("./fixtures/transfer-services");
        return apiService.transferAcrossBackends("move", "smb-conn", "empty.txt", "local-drive:d", "blocked-upgrade.txt");
      }, TRANSFER_SERVICES_PATH);
      expect(blockedUpgradeOutcome).toMatchObject({
        status: "failed",
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "transport", category: "websocket_upgrade_blocked" },
      });
      expect(smbServer.files.has("empty.txt")).toBe(true);
    } finally {
      await smbServer.close();
      await companionServer.close();
    }
  });
});
