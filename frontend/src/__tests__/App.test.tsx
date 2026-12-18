import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-router-dom", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router-dom")>();

  return {
    ...actual,
    createBrowserRouter: (routes: Parameters<typeof actual.createMemoryRouter>[0]) =>
      actual.createMemoryRouter(routes, { initialEntries: ["/browse"] }),
  };
});

import App from "../App";
import api from "../services/api";
import { authSession } from "../services/authSession";
import { markBackendUnavailable, resetBackendAvailabilityForTests } from "../services/backendAvailability";
import { subscribeBackendRecoveryConfirmed, subscribeBackendRecoveryReconnect } from "../services/backendRecoveryEvents";
import { requireExplicitSignIn } from "../services/oidcAuth";

vi.mock("../components/AppUpdatePrompt", () => ({
  __esModule: true,
  default: () => null,
}));

vi.mock("../i18n/CompanionSettingsSync", () => ({
  CompanionSettingsSync: () => null,
}));

vi.mock("../pages/Login", () => ({
  __esModule: true,
  default: () => <div>Login Page</div>,
}));

vi.mock("../services/authSession", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/authSession")>();

  return {
    ...actual,
    authSession: {
      isBootstrapComplete: vi.fn(() => true),
      bootstrap: vi.fn().mockResolvedValue("idle"),
      subscribeToBootstrap: vi.fn(() => () => undefined),
      getAccessToken: vi.fn<() => string | null>(() => null),
      getCredentialDeadline: () => null,
      getState: vi.fn<typeof actual.authSession.getState>(() => "idle"),
      getIdentity: () => ({ epoch: 0, userId: null }),
      assertCurrentEpoch: vi.fn(),
      getUserId: () => null,
      hasUsableAccessToken: () => false,
      canRenewAccessToken: () => false,
      canStartScheduledRefresh: () => false,
      rejectPasswordCredentials: vi.fn(),
      canRecoverRejectedAccess: () => false,
      checkUncertainSessionExpiry: vi.fn(),
      subscribeToCredentials: vi.fn(() => () => undefined),
      subscribeToClear: vi.fn(() => () => undefined),
      subscribeToIdentity: vi.fn(() => () => undefined),
      requestRefresh: vi.fn().mockRejectedValue(new Error("No renewable session")),
      refreshIfNeeded: vi.fn().mockResolvedValue(undefined),
      setAuthenticated: vi.fn(),
      installLogin: vi.fn(),
      setReauthenticationHandler: vi.fn(),
      beginNewLogin: vi.fn(),
      completeLoginBootstrap: vi.fn(),
      notifyNewLogin: vi.fn(),
      clear: vi.fn(),
      logout: vi.fn().mockResolvedValue(undefined),
    } satisfies Pick<typeof actual.authSession, keyof typeof actual.authSession>,
  };
});

vi.mock("../pages/FileBrowser", () => ({
  __esModule: true,
  default: function MockFileBrowser() {
    const location = useLocation();
    const navigate = useNavigate();
    const [lastReason, setLastReason] = useState<string>("none");
    const [recoveredReason, setRecoveredReason] = useState<string>("none");

    useEffect(() => {
      const unsubscribeReconnect = subscribeBackendRecoveryReconnect(({ reason }) => {
        setLastReason(reason);
      });

      const unsubscribeRecovered = subscribeBackendRecoveryConfirmed(({ reason }) => {
        setRecoveredReason(reason);
      });

      return () => {
        unsubscribeReconnect();
        unsubscribeRecovered();
      };
    }, []);

    return (
      <div>
        <div data-testid="mock-file-browser">{lastReason}</div>
        <div data-testid="mock-file-browser-recovered">{recoveredReason}</div>
        <div data-testid="mock-file-browser-location">{location.search}</div>
        <button
          type="button"
          onKeyDown={(event) => {
            if (event.key !== "ArrowDown") return;
            void navigate({ search: "?settings=account" }, { flushSync: true });
            event.currentTarget.dataset["committedSearch"] = screen.getByTestId("mock-file-browser-location").textContent ?? "";
          }}
        >
          Next settings category
        </button>
      </div>
    );
  },
}));

describe("App backend recovery integration", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.mocked(authSession.getAccessToken).mockReturnValue(null);
    vi.spyOn(api, "getThemes").mockResolvedValue({ themes: [], site_default_id: "sambee-light" });
    vi.spyOn(api, "getCurrentUser").mockRejectedValue(new Error("No authenticated user"));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("leaves the protected-route fallback when login completes before bootstrap", async () => {
    vi.mocked(authSession.isBootstrapComplete).mockReturnValueOnce(false);
    vi.mocked(authSession.bootstrap).mockReturnValueOnce(new Promise(() => undefined));
    let completeBootstrap!: () => void;
    vi.mocked(authSession.subscribeToBootstrap).mockImplementationOnce((listener) => {
      completeBootstrap = listener;
      return () => undefined;
    });

    render(<App />);
    expect(screen.queryByTestId("mock-file-browser")).not.toBeInTheDocument();
    act(() => completeBootstrap());
    expect(await screen.findByTestId("mock-file-browser")).toBeInTheDocument();
  });

  it("does not restore the shared OIDC cookie after password reauthentication", async () => {
    requireExplicitSignIn();
    vi.mocked(authSession.bootstrap).mockClear();
    vi.mocked(authSession.completeLoginBootstrap).mockClear();

    render(<App />);

    await waitFor(() => expect(authSession.completeLoginBootstrap).toHaveBeenCalledOnce());
    expect(authSession.bootstrap).not.toHaveBeenCalled();
  });

  it("commits synchronous category navigation before the keyboard handler returns", async () => {
    render(<App />);
    const category = await screen.findByRole("button", { name: "Next settings category" });
    fireEvent.keyDown(category, { key: "ArrowDown" });
    expect(category).toHaveAttribute("data-committed-search", "?settings=account");
  });

  it("waits for a successful probe before it emits a reconnect event", async () => {
    resetBackendAvailabilityForTests();

    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
    vi.mocked(authSession.getAccessToken).mockReturnValue("current-token");
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    expect(await screen.findByTestId("mock-file-browser")).toHaveTextContent("none");

    act(() => {
      markBackendUnavailable("offline");
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalled();
    });
    expect(screen.getByTestId("mock-file-browser")).toHaveTextContent("none");

    fetchMock.mockResolvedValue(new Response(null, { status: 200 }));
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("mock-file-browser")).toHaveTextContent("health-probe-success");
    });
    expect(fetchMock).toHaveBeenCalled();
  });

  it("emits a confirmed recovery event when a proactive probe succeeds", async () => {
    resetBackendAvailabilityForTests();

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    expect(await screen.findByTestId("mock-file-browser-recovered")).toHaveTextContent("none");

    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("mock-file-browser-recovered")).toHaveTextContent("health-probe-success");
    });
  });

  it("publishes confirmed recovery during an availability transition", async () => {
    markBackendUnavailable("offline");
    vi.mocked(authSession.getAccessToken).mockReturnValue("current-token");

    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    render(<App />);

    await waitFor(() => {
      expect(screen.getByTestId("mock-file-browser")).toHaveTextContent("health-probe-success");
    });

    expect(screen.getByTestId("mock-file-browser-recovered")).toHaveTextContent("health-probe-success");
  });
});
