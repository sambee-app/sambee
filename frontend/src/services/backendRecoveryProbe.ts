import { type AuthDispatch, authSession, awaitWithAbortSignal, getAuthRejectionCode } from "./authSession";
import { getServerBaseUrl } from "./backendRouter";

const HEALTH_CHECK_PATH = "/health";
const AUTHENTICATED_PROBE_PATH = "/auth/me";
const HEALTH_CHECK_TIMEOUT_MS = 2_500;

export interface BackendProbeResult {
  ok: boolean;
  status: number;
  authCode?: string;
}

interface SuccessfulProbe {
  credentials: AuthDispatch;
  sequence: number;
}

const inFlightProbes = new Map<number, Map<string | null, Promise<BackendProbeResult>>>();
const authRejectionListeners = new Set<(credentials: AuthDispatch) => void>();
let sequence = 0;
let latestSuccess: SuccessfulProbe | null = null;
let rejectedCredentials: AuthDispatch | null = null;

export function isCurrentBackendProbe({ epoch, token }: AuthDispatch): boolean {
  return authSession.getIdentity().epoch === epoch && authSession.getAccessToken() === token;
}

export function getBackendProbeSequence(): number {
  return sequence;
}

/** A rejected session needs a live authenticated check before starting another socket. */
export function getBackendAuthCheck(credentials: AuthDispatch): "not-required" | "rejected" | "required" {
  if (rejectedCredentials?.epoch !== credentials.epoch) return "not-required";
  return rejectedCredentials.token === credentials.token ? "rejected" : "required";
}

export function subscribeBackendProbeAuthRejection(listener: (credentials: AuthDispatch) => void): () => void {
  authRejectionListeners.add(listener);
  return () => {
    authRejectionListeners.delete(listener);
  };
}

export function hasSuccessfulBackendProbe(credentials: AuthDispatch, afterSequence: number): boolean {
  return (
    latestSuccess !== null &&
    latestSuccess.sequence > afterSequence &&
    latestSuccess.credentials.epoch === credentials.epoch &&
    latestSuccess.credentials.token === credentials.token
  );
}

async function fetchProbe(credentials: AuthDispatch): Promise<BackendProbeResult> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);
  const { token } = credentials;
  const path = token === null ? HEALTH_CHECK_PATH : AUTHENTICATED_PROBE_PATH;
  try {
    const response = await awaitWithAbortSignal(
      fetch(`${getServerBaseUrl()}${path}`, {
        method: "GET",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "Cache-Control": "no-cache",
          ...(token === null ? {} : { Authorization: `Bearer ${token}` }),
        },
      }),
      controller.signal
    );
    let authCode: string | undefined;
    if (response.status === 401 && token !== null && response.body) {
      try {
        authCode = getAuthRejectionCode(await awaitWithAbortSignal(response.json(), controller.signal));
      } catch (error) {
        // A proxy can return a non-JSON 401. It still rejects the dispatched token.
        if (!(error instanceof SyntaxError)) throw error;
      }
    }
    if (isCurrentBackendProbe(credentials)) {
      if (response.ok) {
        latestSuccess = { credentials, sequence: ++sequence };
        if (credentials.token !== null && rejectedCredentials?.epoch === credentials.epoch) rejectedCredentials = null;
      } else if (response.status === 401 && credentials.token !== null) {
        rejectedCredentials = credentials;
        for (const listener of authRejectionListeners) listener(credentials);
      }
    }
    return { ok: response.ok, status: response.status, ...(authCode ? { authCode } : {}) };
  } finally {
    window.clearTimeout(timeout);
  }
}

/** Share one bounded HTTP check per credential, without sharing caller cancellation. */
export function probeBackend(credentials: AuthDispatch, signal: AbortSignal): Promise<BackendProbeResult> {
  const { epoch, token } = credentials;
  if (signal.aborted) {
    return Promise.reject(new DOMException("The backend recovery check was canceled.", "AbortError"));
  }
  const sessionProbes = inFlightProbes.get(epoch) ?? new Map<string | null, Promise<BackendProbeResult>>();
  inFlightProbes.set(epoch, sessionProbes);
  let probe = sessionProbes.get(token);
  if (!probe) {
    probe = fetchProbe(credentials).finally(() => {
      sessionProbes.delete(token);
      if (sessionProbes.size === 0) inFlightProbes.delete(epoch);
    });
    sessionProbes.set(token, probe);
  }
  return awaitWithAbortSignal(probe, signal);
}
