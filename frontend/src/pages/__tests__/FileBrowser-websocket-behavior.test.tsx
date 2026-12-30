import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import axios from "axios";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseCompanionResult } from "../../hooks/useCompanion";
import api from "../../services/api";
import { clearAuthConfigCache } from "../../services/authConfig";
import { authSession, MAX_REFRESH_DELAY_MS } from "../../services/authSession";
import {
  getBackendAvailabilitySnapshot,
  markBackendAvailable,
  markBackendUnavailable,
  resetBackendAvailabilityForTests,
} from "../../services/backendAvailability";
import { emitBackendRecoveryReconnect } from "../../services/backendRecoveryEvents";
import { probeBackend } from "../../services/backendRecoveryProbe";
import { subscribeDirectoryChanges } from "../../services/directoryChangeEvents";
import { logger } from "../../services/logger";
import { createMockAuthToken } from "../../test/fixtures/users";
import { type ApiMock, setupSuccessfulApiMocks } from "../../test/helpers";
import { requireTestValue } from "../../test/helpers/assertions";
import { FileType } from "../../types";
import { renderBrowserAndFlush } from "./FileBrowser.test.utils";

const mockUseCompanion = vi.fn<() => UseCompanionResult>();
const mockBuildCompanionWsUrl = vi.fn<() => Promise<string | null>>();
const mockCopyMoveDialog = vi.fn();
const SUBSCRIPTION_ACK_TIMEOUT_MS = 30_000;

vi.mock("../../services/api");
vi.mock("../../components/FileBrowser/CopyMoveDialog", () => ({
  default: (props: unknown) => {
    mockCopyMoveDialog(props);
    return null;
  },
}));
vi.mock("../../hooks/useCompanion", () => ({
  useCompanion: () => mockUseCompanion(),
}));
vi.mock("../../services/companion", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../services/companion")>();
  return {
    ...actual,
    buildCompanionWsUrl: () => mockBuildCompanionWsUrl(),
  };
});

class InspectableWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: InspectableWebSocket[] = [];

  url: string;
  readyState = InspectableWebSocket.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onclose: ((event: CloseEvent) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  sentMessages: string[] = [];

  constructor(url: string) {
    this.url = url;
    InspectableWebSocket.instances.push(this);
  }

  close() {
    this.readyState = InspectableWebSocket.CLOSED;
    this.onclose?.(new CloseEvent("close"));
  }

  open() {
    this.readyState = InspectableWebSocket.OPEN;
    this.onopen?.(new Event("open"));
  }

  send(data: string) {
    this.sentMessages.push(data);
  }
  addEventListener() {}
  removeEventListener() {}
}

const parseSentMessages = (socket: InspectableWebSocket | undefined) =>
  socket
    ? socket.sentMessages.map((message) => {
        const { request_id: _requestId, ...payload } = JSON.parse(message);
        return payload as { action: string; connection_id: string; path: string };
      })
    : [];

const isServerSocket = (socket: InspectableWebSocket) => socket.url.startsWith("ws://localhost:3000/api/ws");
const isCompanionSocket = (socket: InspectableWebSocket) => socket.url.includes("21549");

function getServerSocket() {
  return requireTestValue(InspectableWebSocket.instances.filter(isServerSocket).at(-1));
}

async function advanceTimers(ms: number) {
  await act(async () => vi.advanceTimersByTimeAsync(ms));
}

function useSocketTimers() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
}

async function acknowledgeSubscriptions(socket: InspectableWebSocket | undefined) {
  await waitFor(() => expect(socket?.sentMessages.length).toBeGreaterThan(0));
  act(() => {
    for (const payload of socket?.sentMessages ?? []) {
      const request = JSON.parse(payload);
      if (request.action === "subscribe")
        socket?.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ ...request, type: "subscribed" }) }));
    }
  });
}

const buildDefaultCompanionResult = (): UseCompanionResult => ({
  status: "unavailable",
  drives: [],
  initiatePairing: vi.fn(),
  confirmPairing: vi.fn(),
  refresh: vi.fn(),
  refreshFresh: vi.fn().mockResolvedValue({ ok: false, status: "unavailable" }),
  loading: false,
});

describe("FileBrowser WebSocket behavior", () => {
  afterEach(() => {
    cleanup();
    authSession.clear();
    clearAuthConfigCache();
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetBackendAvailabilityForTests();
    authSession.setAuthenticated(createMockAuthToken({ access_token: "fake-token", token_type: "bearer" }), false);
    vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 })));
    InspectableWebSocket.instances = [];
    Object.defineProperty(globalThis, "WebSocket", {
      configurable: true,
      writable: true,
      value: InspectableWebSocket,
    });

    mockUseCompanion.mockReturnValue(buildDefaultCompanionResult());
    mockBuildCompanionWsUrl.mockResolvedValue("ws://localhost:21549/api/ws?hmac=test&ts=1&origin=http%3A%2F%2Flocalhost%3A3000");

    setupSuccessfulApiMocks(api as unknown as ApiMock);
  });

  it("subscribes to directory changes without the secure-context UUID method", async () => {
    const getRandomValues = crypto.getRandomValues.bind(crypto);
    vi.stubGlobal("crypto", { getRandomValues });
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await waitFor(() => expect(InspectableWebSocket.instances.some(isServerSocket)).toBe(true));
    const socket = requireTestValue(InspectableWebSocket.instances.find(isServerSocket));
    act(() => socket.open());

    await waitFor(() =>
      expect(socket.sentMessages.map((message) => JSON.parse(message))).toContainEqual(
        expect.objectContaining({
          action: "subscribe",
          connection_id: "conn-1",
          path: "",
          request_id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
        })
      )
    );
    await acknowledgeSubscriptions(socket);
  });

  it("follows the folder of an open document, and reports its changes", async () => {
    vi.mocked(api.getFileInfo).mockResolvedValue({
      name: "note.md",
      path: "Notes/note.md",
      type: FileType.FILE,
      is_readable: true,
      is_hidden: false,
    });
    vi.mocked(api.getFileContent).mockResolvedValue("# Note");
    const reported = vi.fn();
    const unsubscribe = subscribeDirectoryChanges(reported);
    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1?file=smb%2Ftest-server-1%2FNotes%2Fnote.md&viewer=markdown");
      await waitFor(() => expect(InspectableWebSocket.instances.some(isServerSocket)).toBe(true));
      const socket = getServerSocket();
      act(() => socket.open());
      const folder = { connection_id: "conn-1", path: "Notes" };
      await waitFor(() => expect(parseSentMessages(socket)).toContainEqual({ action: "subscribe", ...folder }));
      await acknowledgeSubscriptions(socket);
      reported.mockClear();
      act(() => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type: "directory_changed", ...folder }) })));
      expect(reported).toHaveBeenCalledExactlyOnceWith({ connectionId: "conn-1", path: "Notes" });
    } finally {
      unsubscribe();
    }
  });

  it("redacts the server WebSocket token from connection logs", async () => {
    const infoSpy = vi.spyOn(logger, "info");
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(infoSpy).toHaveBeenCalledWith(
        "Connecting to WebSocket",
        { wsUrl: "ws://localhost:3000/api/ws", reason: "initial" },
        "websocket"
      );
    });

    expect(infoSpy.mock.calls.some(([, context]) => JSON.stringify(context).includes("fake-token"))).toBe(false);
  });

  it("redacts the companion WebSocket signature from connection logs", async () => {
    mockUseCompanion.mockReturnValue({
      ...buildDefaultCompanionResult(),
      status: "paired",
    });
    const infoSpy = vi.spyOn(logger, "info");
    await renderBrowserAndFlush("/browse/local/c/Users");

    await waitFor(() => {
      expect(infoSpy).toHaveBeenCalledWith("Connecting to companion WebSocket", { wsUrl: "ws://localhost:21549/api/ws" }, "websocket");
    });

    expect(infoSpy.mock.calls.some(([, context]) => JSON.stringify(context).includes("hmac=test"))).toBe(false);
  });

  it("does not mark the backend as reconnecting when the realtime socket closes", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.length).toBeGreaterThan(0);
    });

    const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
    expect(backendSocket?.url).toBe("ws://localhost:3000/api/ws?token=fake-token");

    await act(async () => {
      backendSocket?.close();
    });

    expect(getBackendAvailabilitySnapshot().status).toBe("available");
  });

  it("uses one liveness ping for nearby return events and retries through HTTP when a pong is missing", async () => {
    useSocketTimers();
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    const socket = getServerSocket();
    act(() => socket.open());

    act(() => {
      window.dispatchEvent(new Event("focus"));
      socket.onmessage?.(new MessageEvent("message", { data: '{"type":"pong"}' }));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(parseSentMessages(socket).filter(({ action }) => action === "ping")).toHaveLength(1);
    await advanceTimers(2_000);
    expect(socket.readyState).toBe(InspectableWebSocket.OPEN);

    act(() => window.dispatchEvent(new Event("focus")));
    await advanceTimers(2_000);
    expect(socket.readyState).toBe(InspectableWebSocket.CLOSED);
    act(() => emitBackendRecoveryReconnect("health-probe-success"));
    await advanceTimers(499);
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();

    await advanceTimers(1);
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(2);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "http://localhost:3000/api/auth/me",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer fake-token" }) })
    );
  });

  it("closes a stuck upgrade, ignores late open, and reuses recovery proof without bypassing cooldown", async () => {
    useSocketTimers();
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    const socket = getServerSocket();
    const lateOpen = requireTestValue(socket.onopen);
    await advanceTimers(5_000);
    expect(socket.readyState).toBe(InspectableWebSocket.CLOSED);
    act(() => lateOpen(new Event("open")));
    expect(socket.sentMessages).toHaveLength(0);

    act(() => markBackendUnavailable());
    act(() => window.dispatchEvent(new Event("focus")));
    await advanceTimers(500);
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => {
      await probeBackend({ epoch: authSession.getIdentity().epoch, token: "fake-token" }, new AbortController().signal);
      markBackendAvailable();
      emitBackendRecoveryReconnect("health-probe-success");
    });
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("requires a successful authenticated check after a 401 even when availability does not change", async () => {
    let finishFollowUp!: (response: Response) => void;
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockReturnValueOnce(new Promise((resolve) => (finishFollowUp = resolve)));
    vi.stubGlobal("fetch", fetchMock);
    const { epoch } = authSession.getIdentity();
    await probeBackend({ epoch, token: "fake-token" }, new AbortController().signal);
    expect(getBackendAvailabilitySnapshot().status).toBe("available");

    await renderBrowserAndFlush("/browse/smb/test-server-1");
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(0);

    await act(async () => authSession.setAuthenticated(createMockAuthToken({ access_token: "replacement" }), false));
    expect(authSession.getIdentity().epoch).toBe(epoch);
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "http://localhost:3000/api/auth/me",
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: "Bearer replacement" }) })
    );
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(0);

    await act(async () => finishFollowUp(new Response(null, { status: 200 })));
    expect(getServerSocket().url).toContain("token=replacement");
    expect(getBackendAvailabilitySnapshot().status).toBe("available");
  });

  it("advances the retry ladder on brief connections and resets it only after a stable connection", async () => {
    useSocketTimers();
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    for (const delay of [500, 1_000, 2_000, 5_000, 10_000, 20_000, 30_000, 30_000]) {
      const socket = getServerSocket();
      act(() => {
        socket.open();
        socket.close();
        window.dispatchEvent(new Event("focus"));
      });
      await advanceTimers(delay - 1);
      expect(getServerSocket()).toBe(socket);
      await advanceTimers(1);
      expect(getServerSocket()).not.toBe(socket);
    }

    const stable = getServerSocket();
    act(() => stable.open());
    await advanceTimers(30_000);
    act(() => stable.close());
    await advanceTimers(500);
    expect(getServerSocket()).not.toBe(stable);
  });

  it("keeps a pending upgrade through same-session replacement and closes it at the captured deadline", async () => {
    useSocketTimers();
    authSession.setAuthenticated(
      createMockAuthToken({ access_token: "fake-token", access_token_expires_at: new Date(Date.now() + 10_000).toISOString() }),
      false
    );
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    const pending = getServerSocket();
    await act(async () => {
      authSession.setAuthenticated(createMockAuthToken({ access_token: "replacement" }), false);
    });
    expect(pending.readyState).toBe(InspectableWebSocket.CONNECTING);
    expect(getServerSocket()).toBe(pending);
    act(() => pending.open());
    await advanceTimers(9_999);
    expect(pending.readyState).toBe(InspectableWebSocket.OPEN);
    await advanceTimers(1);
    expect(pending.readyState).toBe(InspectableWebSocket.CLOSED);
    const next = getServerSocket();
    expect(next.url).toContain("token=replacement");

    await act(async () => authSession.installLogin(createMockAuthToken({ access_token: "new-session" }), false));
    expect(next.readyState).toBe(InspectableWebSocket.CLOSED);
    expect(getServerSocket().url).toContain("token=new-session");
  });

  it("clamps a long expiry timer and rechecks the wall clock before closing", async () => {
    useSocketTimers();
    const timer = vi.spyOn(window, "setTimeout");
    const now = Date.now();
    authSession.setAuthenticated(
      createMockAuthToken({
        access_token: "fake-token",
        access_token_expires_at: new Date(now + MAX_REFRESH_DELAY_MS + 10_000).toISOString(),
      }),
      false
    );
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    const socket = getServerSocket();
    act(() => socket.open());
    const expiryCallbacks = (delay: number) => timer.mock.calls.filter(([, ms]) => ms === delay).map(([callback]) => callback);

    vi.setSystemTime(now + MAX_REFRESH_DELAY_MS);
    const first = requireTestValue(expiryCallbacks(MAX_REFRESH_DELAY_MS)[0]);
    const pendingExpiryCount = expiryCallbacks(10_000).length;
    act(() => {
      if (typeof first === "function") first();
    });
    expect(socket.readyState).toBe(InspectableWebSocket.OPEN);
    expect(expiryCallbacks(10_000)).toHaveLength(pendingExpiryCount + 1);
  });

  it("waits while hidden with expired credentials and opens one socket after renewal on return", async () => {
    useSocketTimers();
    const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
    const replacement = createMockAuthToken({ access_token: "replacement" });
    let finishRefresh!: () => void;
    const refresh = vi.spyOn(authSession, "requestRefresh").mockReturnValue(
      new Promise((resolve) => {
        finishRefresh = () => {
          authSession.setAuthenticated(replacement, true);
          resolve(replacement);
        };
      })
    );
    authSession.setAuthenticated(
      createMockAuthToken({ access_token: "expired", access_token_expires_at: new Date(Date.now() - 1).toISOString() }),
      true
    );
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    expect(refresh).not.toHaveBeenCalled();
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(0);

    visibility.mockReturnValue("visible");
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
      window.dispatchEvent(new Event("focus"));
    });
    expect(refresh).toHaveBeenCalled();
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(0);
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => finishRefresh());
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(1);
    expect(getServerSocket().url).toContain("token=replacement");
  });

  it("retries a failed policy lookup and rechecks policy after an anonymous upgrade fails", async () => {
    useSocketTimers();
    authSession.clear();
    clearAuthConfigCache();
    let failLookup!: () => void;
    const lookup = vi
      .spyOn(axios, "get")
      .mockReturnValueOnce(
        new Promise((_, reject) => {
          failLookup = () => reject(new Error("Policy request timed out."));
        })
      )
      .mockResolvedValueOnce({ data: { sign_in_mode: "none", oidc: null } })
      .mockResolvedValueOnce({ data: { sign_in_mode: "password_only", oidc: null } });
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(0);
    expect(lookup).toHaveBeenCalledTimes(1);
    await act(async () => failLookup());
    await advanceTimers(500);
    expect(lookup).toHaveBeenCalledTimes(2);
    const anonymous = getServerSocket();
    expect(anonymous.url).toBe("ws://localhost:3000/api/ws");
    act(() => anonymous.close());
    await advanceTimers(500);
    expect(lookup).toHaveBeenCalledTimes(3);
    expect(InspectableWebSocket.instances.filter(isServerSocket)).toHaveLength(1);
  });

  it("ignores malformed WebSocket frames and continues handling later directory changes", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.length).toBeGreaterThan(0);
      expect(api.listDirectory).toHaveBeenCalledTimes(1);
    });
    const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
    expect(backendSocket).toBeDefined();
    await act(async () => {
      backendSocket?.open();
    });

    expect(() => {
      act(() => {
        backendSocket?.onmessage?.(new MessageEvent("message", { data: "not-json" }));
      });
    }).not.toThrow();
    expect(warnSpy).toHaveBeenCalledWith("Ignoring malformed WebSocket message", undefined, "websocket");

    act(() =>
      backendSocket?.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ type: "directory_changed", connection_id: "conn-1", path: "" }) })
      )
    );
    expect(api.listDirectory).toHaveBeenCalledTimes(1);
    await acknowledgeSubscriptions(backendSocket);

    act(() => {
      backendSocket?.onmessage?.(
        new MessageEvent("message", { data: JSON.stringify({ type: "directory_changed", connection_id: "conn-1", path: "" }) })
      );
    });

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalledTimes(2);
    });
  });

  it("refreshes a missing subscription target only for its matching request", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await waitFor(() => expect(InspectableWebSocket.instances.some(isServerSocket)).toBe(true));
    const socket = requireTestValue(InspectableWebSocket.instances.find(isServerSocket));
    act(() => socket.open());
    await waitFor(() => expect(socket.sentMessages.length).toBeGreaterThan(0));
    const request = JSON.parse(requireTestValue(socket.sentMessages[0]));
    const initialCalls = vi.mocked(api.listDirectory).mock.calls.length;
    const reply = { ...request, type: "error", code: "directory_not_found" };
    act(() => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ ...reply, request_id: "old-request" }) })));
    expect(api.listDirectory).toHaveBeenCalledTimes(initialCalls);
    act(() => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify(reply) })));
    await waitFor(() => expect(api.listDirectory).toHaveBeenCalledTimes(initialCalls + 1));
  });

  it("ignores subscription errors after navigation unsubscribes the old location", async () => {
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1");
    await waitFor(() => expect(InspectableWebSocket.instances.some(isServerSocket)).toBe(true));
    const socket = requireTestValue(InspectableWebSocket.instances.find(isServerSocket));
    act(() => socket.open());
    await waitFor(() => expect(socket.sentMessages.length).toBeGreaterThan(0));
    const request = JSON.parse(requireTestValue(socket.sentMessages[0]));
    await act(() => router.navigate("/browse/smb/test-server-1/Documents"));
    await waitFor(() => expect(parseSentMessages(socket).some((message) => message.action === "unsubscribe")).toBe(true));
    const calls = vi.mocked(api.listDirectory).mock.calls.length;
    act(() =>
      socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ ...request, type: "error", code: "directory_not_found" }) }))
    );
    expect(api.listDirectory).toHaveBeenCalledTimes(calls);
  });

  it.each(["server", "companion"])("keeps rows and retries a denied %s subscription only after user action", async (transport) => {
    mockUseCompanion.mockReturnValue({
      ...buildDefaultCompanionResult(),
      status: "paired",
      drives: [{ id: "local-drive:c", name: "Drive C", drive_type: "fixed" }],
    });
    await renderBrowserAndFlush(transport === "server" ? "/browse/smb/test-server-1" : "/browse/local/c/Users");
    const matches = transport === "server" ? isServerSocket : isCompanionSocket;
    await waitFor(() => expect(InspectableWebSocket.instances.some(matches)).toBe(true));
    const socket = requireTestValue(InspectableWebSocket.instances.find(matches));
    act(() => socket.open());
    await waitFor(() => expect(socket.sentMessages.length).toBeGreaterThan(0));
    const request = JSON.parse(requireTestValue(socket.sentMessages[0]));
    const refreshControl = screen.getByRole("button", { name: "Refresh" });
    await act(async () =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({ ...request, type: "error", code: "directory_access_denied" }),
        })
      )
    );
    await waitFor(() => expect(screen.getByText("You do not have permission to open this folder.")).toBeInTheDocument());
    expect(refreshControl).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(parseSentMessages(socket).filter((message) => message.action === "subscribe")).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("You do not have permission to open this folder.")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Automatic updates stopped" }));
    await waitFor(() => expect(parseSentMessages(socket).filter((message) => message.action === "subscribe")).toHaveLength(2));
    const retryRequest = JSON.parse(requireTestValue(socket.sentMessages.at(-1)));
    expect(retryRequest.request_id).not.toBe(request.request_id);
    await act(async () =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({ ...retryRequest, type: "error", code: "directory_access_denied" }),
        })
      )
    );
    await waitFor(() => expect(screen.getByText("You do not have permission to open this folder.")).toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => expect(parseSentMessages(socket).filter((message) => message.action === "subscribe")).toHaveLength(3));
    const recoveryRequest = JSON.parse(requireTestValue(socket.sentMessages.at(-1)));
    await act(async () =>
      socket.onmessage?.(
        new MessageEvent("message", {
          data: JSON.stringify({ ...recoveryRequest, type: "subscribed" }),
        })
      )
    );
    expect(screen.queryByText("You do not have permission to open this folder.")).not.toBeInTheDocument();
  });

  it("keeps timeout recovery visible and ignores a late acknowledgement", async () => {
    const timer = vi.spyOn(window, "setTimeout");
    await renderBrowserAndFlush("/browse/smb/test-server-1");
    await waitFor(() => expect(InspectableWebSocket.instances.some(isServerSocket)).toBe(true));
    const socket = requireTestValue(InspectableWebSocket.instances.find(isServerSocket));
    act(() => socket.open());
    await waitFor(() => expect(socket.sentMessages.length).toBeGreaterThan(0));
    const request = JSON.parse(requireTestValue(socket.sentMessages[0]));
    const timeout = requireTestValue(timer.mock.calls.find(([, delay]) => delay === SUBSCRIPTION_ACK_TIMEOUT_MS));
    act(() => {
      if (typeof timeout[0] === "function") timeout[0]();
    });
    const message = "Directory monitoring did not start in time. Refresh the folder to retry.";
    await waitFor(() => expect(screen.getByText(message)).toBeInTheDocument());
    act(() => socket.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ ...request, type: "subscribed" }) })));
    expect(screen.getByText(message)).toBeInTheDocument();
    expect(parseSentMessages(socket).filter((entry) => entry.action === "subscribe")).toHaveLength(1);
    expect(screen.getByRole("button", { name: /retry/i })).toBeEnabled();
    timer.mockRestore();
  });

  it("coalesces directory notifications during an upload into one final listing refresh", async () => {
    let finishUpload:
      | ((result: { status: "completed"; replaced: false; effects: { source: "unchanged"; destination: "mutated" } }) => void)
      | undefined;
    vi.mocked(api.publishBrowserFile).mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        })
    );
    const pickerClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      if (this.type !== "file") return;
      Object.defineProperty(this, "files", { value: [new File(["data"], "new.txt")] });
      this.dispatchEvent(new Event("change", { bubbles: true }));
    });
    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1");
      await waitFor(() => expect(api.listDirectory).toHaveBeenCalledTimes(1));
      const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
      await act(async () => {
        backendSocket?.open();
      });
      await acknowledgeSubscriptions(backendSocket);
      fireEvent.click(screen.getByRole("button", { name: "Upload" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Files" }));
      await waitFor(() => expect(finishUpload).toBeDefined());

      act(() => {
        for (let index = 0; index < 2; index++) {
          backendSocket?.onmessage?.(
            new MessageEvent("message", { data: JSON.stringify({ type: "directory_changed", connection_id: "conn-1", path: "" }) })
          );
        }
      });
      expect(api.listDirectory).toHaveBeenCalledTimes(1);

      await act(async () => {
        finishUpload!({ status: "completed", replaced: false, effects: { source: "unchanged", destination: "mutated" } });
      });
      await waitFor(() => expect(api.listDirectory).toHaveBeenCalledTimes(2));
      act(() => {
        backendSocket?.onmessage?.(
          new MessageEvent("message", { data: JSON.stringify({ type: "directory_changed", connection_id: "conn-1", path: "" }) })
        );
      });
      expect(api.listDirectory).toHaveBeenCalledTimes(2);
    } finally {
      pickerClick.mockRestore();
    }
  });

  it("refreshes a deferred directory change when an upload is cancelled", async () => {
    vi.mocked(api.publishBrowserFile).mockImplementation(
      (_file, _connectionId, _path, _policy, options) =>
        new Promise((resolve) => {
          requireTestValue(options).signal?.addEventListener(
            "abort",
            () => resolve({ status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } }),
            { once: true }
          );
        })
    );
    const pickerClick = vi.spyOn(HTMLInputElement.prototype, "click").mockImplementation(function (this: HTMLInputElement) {
      if (this.type !== "file") return;
      Object.defineProperty(this, "files", { value: [new File(["data"], "new.txt")] });
      this.dispatchEvent(new Event("change", { bubbles: true }));
    });
    try {
      await renderBrowserAndFlush("/browse/smb/test-server-1");
      await waitFor(() => expect(api.listDirectory).toHaveBeenCalledTimes(1));
      const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
      await act(async () => {
        backendSocket?.open();
      });
      await acknowledgeSubscriptions(backendSocket);
      fireEvent.click(screen.getByRole("button", { name: "Upload" }));
      fireEvent.click(await screen.findByRole("menuitem", { name: "Files" }));
      await waitFor(() => expect(api.publishBrowserFile).toHaveBeenCalledOnce());

      act(() => {
        backendSocket?.onmessage?.(
          new MessageEvent("message", { data: JSON.stringify({ type: "directory_changed", connection_id: "conn-1", path: "" }) })
        );
      });
      expect(api.listDirectory).toHaveBeenCalledTimes(1);
      fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(api.listDirectory).toHaveBeenCalledTimes(2));
    } finally {
      pickerClick.mockRestore();
    }
  });

  it("ignores acknowledged WebSocket control frames without malformed-message warnings", async () => {
    const warnSpy = vi.spyOn(logger, "warn");
    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.length).toBeGreaterThan(0);
    });
    const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
    expect(backendSocket).toBeDefined();
    await act(async () => {
      backendSocket?.open();
    });
    warnSpy.mockClear();
    mockCopyMoveDialog.mockClear();

    act(() => {
      for (const type of ["subscribed", "unsubscribed", "pong"]) {
        backendSocket?.onmessage?.(new MessageEvent("message", { data: JSON.stringify({ type }) }));
      }
    });

    expect(warnSpy).not.toHaveBeenCalledWith("Ignoring malformed WebSocket message", undefined, "websocket");
    expect(mockCopyMoveDialog).not.toHaveBeenCalled();
  });

  it("does not build a companion WebSocket while viewing only SMB panes", async () => {
    mockUseCompanion.mockReturnValue({
      ...buildDefaultCompanionResult(),
      status: "paired",
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1");

    await waitFor(() => {
      expect(api.listDirectory).toHaveBeenCalled();
    });

    expect(mockBuildCompanionWsUrl).not.toHaveBeenCalled();
    expect(InspectableWebSocket.instances.every((socket) => !socket.url.includes("21549"))).toBe(true);
  });

  it("builds a companion WebSocket after a visible local-drive pane becomes active", async () => {
    mockUseCompanion.mockReturnValue({
      ...buildDefaultCompanionResult(),
      status: "paired",
    });

    await renderBrowserAndFlush("/browse/local/c/Users");

    await waitFor(() => {
      expect(mockBuildCompanionWsUrl).toHaveBeenCalled();
    });

    expect(InspectableWebSocket.instances.some((socket) => socket.url.includes("21549"))).toBe(true);
  });

  it("re-subscribes only on the reconnecting transport", async () => {
    mockUseCompanion.mockReturnValue({
      ...buildDefaultCompanionResult(),
      status: "paired",
      drives: [
        {
          id: "local-drive:c",
          name: "Drive C",
          drive_type: "fixed",
        },
      ],
    });

    await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=local/c/Users");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.length).toBeGreaterThanOrEqual(2);
    });

    const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
    const companionSocket = InspectableWebSocket.instances.find(isCompanionSocket);

    expect(backendSocket).toBeDefined();
    expect(companionSocket).toBeDefined();

    await act(async () => {
      backendSocket?.open();
    });
    await act(async () => {
      companionSocket?.open();
    });

    await waitFor(() => {
      expect(parseSentMessages(backendSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "conn-1",
        path: "Documents",
      });
      expect(parseSentMessages(companionSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "local-drive:c",
        path: "Users",
      });
    });

    const companionMessageCountBeforeReconnect = companionSocket?.sentMessages.length ?? 0;

    await act(async () => {
      backendSocket?.close();
    });

    await waitFor(() => {
      expect(InspectableWebSocket.instances.filter(isServerSocket).length).toBeGreaterThanOrEqual(2);
    });

    const replacementBackendSocket = [...InspectableWebSocket.instances]
      .reverse()
      .find((socket) => isServerSocket(socket) && socket !== backendSocket);

    expect(replacementBackendSocket).toBeDefined();

    await act(async () => {
      replacementBackendSocket?.open();
    });

    await waitFor(() => {
      expect(parseSentMessages(replacementBackendSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "conn-1",
        path: "Documents",
      });
    });

    expect(companionSocket?.sentMessages.length).toBe(companionMessageCountBeforeReconnect);
  });

  it("deduplicates same-directory subscriptions across dual SMB panes", async () => {
    await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=smb/test-server-1/Documents");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.length).toBeGreaterThan(0);
    });

    const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
    expect(backendSocket).toBeDefined();

    await act(async () => {
      backendSocket?.open();
    });

    await waitFor(() => {
      const subscribeMessages = parseSentMessages(backendSocket).filter((message) => message.action === "subscribe");
      expect(subscribeMessages).toEqual([
        {
          action: "subscribe",
          connection_id: "conn-1",
          path: "Documents",
        },
      ]);
    });
  });

  it("does not churn the unchanged SMB sibling path when one dual-pane path changes", async () => {
    const { router } = await renderBrowserAndFlush("/browse/smb/test-server-1/Documents?p2=smb/test-server-1/Pictures");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.length).toBeGreaterThan(0);
    });

    const backendSocket = InspectableWebSocket.instances.find(isServerSocket);
    expect(backendSocket).toBeDefined();

    await act(async () => {
      backendSocket?.open();
    });

    await waitFor(() => {
      expect(parseSentMessages(backendSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "conn-1",
        path: "Documents",
      });
      expect(parseSentMessages(backendSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "conn-1",
        path: "Pictures",
      });
    });

    const previousMessageCount = backendSocket?.sentMessages.length ?? 0;

    await act(() => router.navigate("/browse/smb/test-server-1?p2=smb/test-server-1/Pictures"));

    await waitFor(() => {
      const delta = parseSentMessages(backendSocket).slice(previousMessageCount);
      expect(delta).toEqual([
        {
          action: "unsubscribe",
          connection_id: "conn-1",
          path: "Documents",
        },
        {
          action: "subscribe",
          connection_id: "conn-1",
          path: "",
        },
      ]);
    });
  });

  it("does not churn the unchanged local-drive sibling path when one dual-pane path changes", async () => {
    mockUseCompanion.mockReturnValue({
      ...buildDefaultCompanionResult(),
      status: "paired",
      drives: [
        {
          id: "local-drive:c",
          name: "Drive C",
          drive_type: "fixed",
        },
      ],
    });

    const { router } = await renderBrowserAndFlush("/browse/local/c/Users?p2=local/c/Documents");

    await waitFor(() => {
      expect(InspectableWebSocket.instances.some(isCompanionSocket)).toBe(true);
    });

    const companionSocket = InspectableWebSocket.instances.find(isCompanionSocket);
    expect(companionSocket).toBeDefined();

    await act(async () => {
      companionSocket?.open();
    });

    await waitFor(() => {
      expect(parseSentMessages(companionSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "local-drive:c",
        path: "Users",
      });
      expect(parseSentMessages(companionSocket)).toContainEqual({
        action: "subscribe",
        connection_id: "local-drive:c",
        path: "Documents",
      });
    });

    const previousMessageCount = companionSocket?.sentMessages.length ?? 0;

    await act(() => router.navigate("/browse/local/c?p2=local/c/Documents"));

    await waitFor(() => {
      const delta = parseSentMessages(companionSocket).slice(previousMessageCount);
      expect(delta).toEqual([
        {
          action: "unsubscribe",
          connection_id: "local-drive:c",
          path: "Users",
        },
        {
          action: "subscribe",
          connection_id: "local-drive:c",
          path: "",
        },
      ]);
    });
  });
});
