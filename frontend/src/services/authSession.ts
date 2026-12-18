import axios, { type AxiosError } from "axios";
import type { AuthToken } from "../types";
import { setPasswordChangeRequired } from "./passwordChange";

export type AuthSessionState =
  | "idle"
  | "active"
  | "refreshing"
  | "transiently-unavailable"
  | "reauthentication-required"
  | "refresh-uncertain";

export interface AuthIdentity {
  epoch: number;
  userId: string | null;
}

export interface AuthDispatch {
  epoch: number;
  token: string | null;
}

export function getAuthRejectionCode(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || !("detail" in data)) return;
  const { detail } = data;
  return typeof detail === "object" && detail !== null && "code" in detail && typeof detail.code === "string" ? detail.code : undefined;
}

const API_BASE_URL = import.meta.env["VITE_API_URL"] || (import.meta.env.MODE === "test" ? "http://localhost:3000/api" : "/api");
const REFRESH_SAFETY_MARGIN_MS = 5 * 60_000;
const REFRESH_JITTER_RATIO = 0.05;
const REFRESH_RETRY_DELAY_MS = 30_000;
export const MAX_REFRESH_DELAY_MS = 2_147_483_647;
export const AUTH_DISPATCH_MARGIN_MS = 2_000;
export const OIDC_REFRESH_REQUEST_TIMEOUT_MS = 45_000;
export const OIDC_REFRESH_LOCK_TIMEOUT_MS = 50_000;

function createAbortError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && reason.name === "AbortError") {
    return reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

export function awaitWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    return Promise.reject(createAbortError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(createAbortError(signal.reason));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      }
    );
  });
}

function getBrowserSessionId(token: string): string | null {
  const payload = token.split(".")[1];
  if (!payload) return null;
  try {
    const claims: unknown = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
    return typeof claims === "object" && claims !== null && "sid" in claims && typeof claims.sid === "string" ? claims.sid : null;
  } catch {
    return null;
  }
}

export class AuthSessionError extends Error {
  constructor(
    readonly code: "unauthenticated" | "session-changed" | "reauthentication-required" | "refresh-uncertain" | "transient",
    message: string
  ) {
    super(message);
  }
}

export class AuthSessionManager {
  private accessToken: string | null = null;
  private expiresAt: number | null = null;
  private renewable = false;
  private sessionDeadline: number | null = null;
  private sessionCapability: AuthToken["oidc_session_capability"] = undefined;
  private reauthenticationHandler: ((method?: "password") => void) | null = null;
  private beforeReauthentication: (() => void) | null = null;
  private userId: string | null = null;
  private browserSessionId: string | null = null;
  private refreshPromise: Promise<AuthToken> | null = null;
  private refreshTimer: number | null = null;
  private state: AuthSessionState = "idle";
  private bootstrapPromise: Promise<AuthSessionState> | null = null;
  private bootstrapComplete = false;
  private refreshAt: number | null = null;
  private refreshGeneration: number | null = null;
  private readonly refreshChannel: BroadcastChannel | null;
  private readonly refreshClient = axios.create({
    baseURL: API_BASE_URL,
    withCredentials: true,
    timeout: OIDC_REFRESH_REQUEST_TIMEOUT_MS,
  });
  private readonly clearListeners = new Set<() => void>();
  private readonly identityListeners = new Set<(identity: AuthIdentity) => void>();
  private readonly credentialListeners = new Set<() => void>();
  private readonly bootstrapListeners = new Set<() => void>();
  private identityEpoch = 0;
  private loginGeneration = 0;

  constructor() {
    this.refreshChannel = typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel("sambee-oidc-refresh");
    this.refreshChannel?.addEventListener("message", this.handleRefreshMessage);
    window.addEventListener("visibilitychange", this.refreshAfterReturn);
    window.addEventListener("focus", this.refreshAfterReturn);
    window.addEventListener("online", this.refreshAfterReturn);
  }

  getAccessToken(): string | null {
    return this.accessToken;
  }

  getState(): AuthSessionState {
    return this.state;
  }

  getUserId(): string | null {
    return this.userId;
  }

  getIdentity(): AuthIdentity {
    return { epoch: this.identityEpoch, userId: this.userId };
  }

  assertCurrentEpoch(epoch?: number): void {
    if (epoch !== undefined && epoch !== this.identityEpoch) {
      throw new AuthSessionError("session-changed", "The sign-in session changed before the request was sent.");
    }
  }

  isBootstrapComplete(): boolean {
    return this.bootstrapComplete;
  }

  getCredentialDeadline(): number | null {
    if (this.expiresAt === null && this.sessionDeadline === null) return null;
    return Math.min(this.expiresAt ?? Infinity, this.sessionDeadline ?? Infinity);
  }

  hasUsableAccessToken(marginMs = 0): boolean {
    const deadline = this.getCredentialDeadline();
    return (
      this.accessToken !== null && (marginMs === 0 || this.expiresAt !== null) && (deadline === null || deadline > Date.now() + marginMs)
    );
  }

  canRenewAccessToken(): boolean {
    return this.renewable && this.state !== "refresh-uncertain" && this.state !== "reauthentication-required";
  }

  canStartScheduledRefresh(): boolean {
    return this.state !== "transiently-unavailable" || this.refreshAt === null || this.refreshAt <= Date.now();
  }

  setReauthenticationHandler(handler: (method?: "password") => void, beforeClear?: () => void): void {
    this.reauthenticationHandler = handler;
    this.beforeReauthentication = beforeClear ?? null;
  }

  rejectPasswordCredentials(): void {
    if (this.accessToken === null || this.renewable) return;
    this.beforeReauthentication?.();
    this.clear();
    this.state = "reauthentication-required";
    this.reauthenticationHandler?.("password");
  }

  /** Returns true only when the rejected credentials still belong to a session that can refresh. */
  canRecoverRejectedAccess({ epoch, token }: AuthDispatch, code?: string): boolean {
    if (epoch !== this.identityEpoch || token === null || token !== this.accessToken) return false;
    if (!this.renewable) {
      this.rejectPasswordCredentials();
      return false;
    }
    if (code === "oidc_reauthentication_required" || this.state === "refresh-uncertain") {
      this.clearForOidcReauthentication();
      return false;
    }
    return this.canRenewAccessToken();
  }

  checkUncertainSessionExpiry(): void {
    if (this.state === "refresh-uncertain" && !this.hasUsableAccessToken()) this.requireReauthentication();
  }

  installLogin(response: AuthToken, renewable: boolean): void {
    this.beginNewLogin();
    this.setAuthenticated(response, renewable, true);
  }

  setAuthenticated(response: AuthToken, renewable: boolean, newLogin = false): void {
    setPasswordChangeRequired(response.password_change_required ?? false);
    const nextUserId = response.user_id ?? null;
    // The JWT claim identifies browser session continuity only. The server authorizes requests.
    const nextSessionId = renewable ? getBrowserSessionId(response.access_token) : null;
    const identityChanged = newLogin || this.userId !== nextUserId || this.browserSessionId !== nextSessionId;
    this.userId = nextUserId;
    this.browserSessionId = nextSessionId;
    this.accessToken = response.access_token;
    this.renewable = renewable;
    this.expiresAt = response.access_token_expires_at ? Date.parse(response.access_token_expires_at) : null;
    this.sessionDeadline = response.oidc_session_expires_at ? Date.parse(response.oidc_session_expires_at) : null;
    this.sessionCapability = response.oidc_session_capability;
    this.refreshGeneration = response.oidc_refresh_generation ?? (identityChanged ? null : this.refreshGeneration);
    this.refreshAt = this.expiresAt === null ? null : Date.now() + Math.max(0, (this.expiresAt - Date.now()) / 2);
    this.state = "active";
    if (identityChanged) this.publishIdentityChange();
    for (const listener of this.credentialListeners) listener();
    this.scheduleRefresh();
  }

  beginNewLogin(): void {
    this.loginGeneration += 1;
    this.refreshPromise = null;
  }

  completeLoginBootstrap(): void {
    this.bootstrapComplete = true;
    for (const listener of this.bootstrapListeners) listener();
  }

  subscribeToBootstrap(listener: () => void): () => void {
    this.bootstrapListeners.add(listener);
    return () => this.bootstrapListeners.delete(listener);
  }

  notifyNewLogin(): void {
    this.publishIdentityChange();
  }

  subscribeToClear(listener: () => void): () => void {
    this.clearListeners.add(listener);
    return () => {
      this.clearListeners.delete(listener);
    };
  }

  subscribeToIdentity(listener: (identity: AuthIdentity) => void): () => void {
    this.identityListeners.add(listener);
    return () => {
      this.identityListeners.delete(listener);
    };
  }

  subscribeToCredentials(listener: () => void): () => void {
    this.credentialListeners.add(listener);
    return () => this.credentialListeners.delete(listener);
  }

  clear(): void {
    this.beginNewLogin();
    setPasswordChangeRequired(false);
    this.accessToken = null;
    this.expiresAt = null;
    this.sessionDeadline = null;
    this.sessionCapability = undefined;
    this.renewable = false;
    this.userId = null;
    this.browserSessionId = null;
    this.refreshAt = null;
    this.refreshGeneration = null;
    this.state = "idle";
    this.clearRefreshTimer();
    this.publishIdentityChange();
    for (const listener of this.credentialListeners) listener();
    for (const listener of this.clearListeners) {
      listener();
    }
  }

  private publishIdentityChange(): void {
    this.identityEpoch += 1;
    const identity = this.getIdentity();
    for (const listener of this.identityListeners) {
      listener(identity);
    }
  }

  async bootstrap(): Promise<AuthSessionState> {
    if (this.bootstrapPromise) {
      return this.bootstrapPromise;
    }
    this.bootstrapPromise = (async () => {
      if (!this.accessToken) {
        try {
          await this.requestRefresh();
        } catch {
          // A bootstrap attempt must settle before protected routes make decisions.
        }
      }
      this.completeLoginBootstrap();
      return this.state;
    })();
    return this.bootstrapPromise;
  }

  async requestRefresh(options?: { newLogin?: boolean; signal?: AbortSignal }): Promise<AuthToken> {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }
    if (options?.newLogin) {
      this.beginNewLogin();
    }
    let refresh = this.refreshPromise;
    if (!refresh) {
      const generation = this.loginGeneration;
      refresh = this.performRefresh(generation, options?.newLogin ?? false).finally(() => {
        if (this.refreshPromise === refresh) this.refreshPromise = null;
      });
      // Prevent an unhandled rejection if the initiating caller aborts before the shared refresh settles.
      void refresh.catch(() => undefined);
      this.refreshPromise = refresh;
    }
    return awaitWithAbortSignal(refresh, options?.signal);
  }

  async refreshIfNeeded(options?: { signal?: AbortSignal }): Promise<void> {
    if (options?.signal?.aborted) {
      throw createAbortError(options.signal.reason);
    }
    if (this.sessionDeadline !== null && this.sessionDeadline <= Date.now()) {
      this.requireReauthentication();
    }
    this.checkUncertainSessionExpiry();
    if (!this.renewable || this.expiresAt === null || this.state === "refresh-uncertain") {
      return;
    }
    if (this.sessionDeadline !== null && this.accessToken !== null && this.expiresAt >= this.sessionDeadline) {
      return;
    }
    if (this.expiresAt - Date.now() <= REFRESH_SAFETY_MARGIN_MS) {
      await this.requestRefresh(options?.signal ? { signal: options.signal } : undefined);
    }
  }

  async logout(): Promise<void> {
    if (this.accessToken !== null || this.refreshPromise !== null) this.clear();
    try {
      await this.refreshClient.post("/auth/oidc/logout");
    } catch {
      // The local state is already cleared if the server session expired.
    }
  }

  private async performRefresh(generation: number, newLogin: boolean): Promise<AuthToken> {
    if (typeof navigator !== "undefined" && "locks" in navigator) {
      const tokenBeforeRefresh = this.accessToken;
      const lockController = new AbortController();
      let lockTimedOut = false;
      let lockTimer: number | null = window.setTimeout(() => {
        lockTimer = null;
        lockTimedOut = true;
        lockController.abort(createAbortError());
      }, OIDC_REFRESH_LOCK_TIMEOUT_MS);
      const clearLockTimer = () => {
        if (lockTimer !== null) {
          window.clearTimeout(lockTimer);
          lockTimer = null;
        }
      };
      try {
        return await navigator.locks.request("sambee-oidc-refresh", { mode: "exclusive", signal: lockController.signal }, () => {
          clearLockTimer();
          return this.performRefreshRequest(generation, newLogin);
        });
      } catch (error) {
        clearLockTimer();
        if (lockTimedOut) {
          if (generation !== this.loginGeneration) {
            throw new AuthSessionError("unauthenticated", "An earlier refresh was superseded by a new sign-in.");
          }
          if (this.accessToken !== tokenBeforeRefresh) {
            throw new AuthSessionError("transient", "The authentication service is unavailable.");
          }
          this.state = "transiently-unavailable";
          this.scheduleRefresh(REFRESH_RETRY_DELAY_MS);
          throw new AuthSessionError("transient", "The authentication service is unavailable.");
        }
        throw error;
      } finally {
        clearLockTimer();
      }
    }
    return this.performRefreshRequest(generation, newLogin);
  }

  private async performRefreshRequest(generation: number, newLogin: boolean): Promise<AuthToken> {
    if (generation !== this.loginGeneration)
      throw new AuthSessionError("unauthenticated", "An earlier refresh was superseded by a new sign-in.");
    if (!newLogin && this.sessionDeadline !== null && this.sessionDeadline <= Date.now()) this.requireReauthentication();
    const tokenBeforeRefresh = this.accessToken;
    this.state = "refreshing";
    try {
      const response = await this.refreshClient.post<AuthToken>("/auth/oidc/refresh", undefined, {
        headers:
          newLogin || this.refreshGeneration === null
            ? undefined
            : { "X-Sambee-OIDC-Refresh-Generation": this.refreshGeneration.toString() },
      });
      if (generation !== this.loginGeneration)
        throw new AuthSessionError("unauthenticated", "An earlier refresh was superseded by a new sign-in.");
      if (this.accessToken === tokenBeforeRefresh) this.setAuthenticated(response.data, true, newLogin);
      this.refreshChannel?.postMessage({ type: "completed" });
      return response.data;
    } catch (error) {
      if (generation !== this.loginGeneration || this.accessToken !== tokenBeforeRefresh) throw error;
      const response = (error as AxiosError<{ detail?: { code?: string } }>).response;
      const code = response?.data?.detail?.code;
      if (response?.status === 401 && code === "oidc_refresh_uncertain") {
        this.state = "refresh-uncertain";
        this.checkUncertainSessionExpiry();
        this.scheduleRefresh();
        throw new AuthSessionError("refresh-uncertain", "The OIDC refresh result is uncertain.");
      }
      if (response?.status === 401 && !newLogin) {
        const wasAuthenticated = this.userId !== null;
        if (wasAuthenticated) this.beforeReauthentication?.();
        if (wasAuthenticated || tokenBeforeRefresh !== null) this.clear();
        this.state = "reauthentication-required";
        if (wasAuthenticated) this.reauthenticationHandler?.();
        throw new AuthSessionError("reauthentication-required", "OIDC sign-in is required.");
      }
      if (!response || response.status === 429 || response.status >= 500) {
        this.state = "transiently-unavailable";
        this.scheduleRefresh(REFRESH_RETRY_DELAY_MS);
        throw new AuthSessionError("transient", "The authentication service is unavailable.");
      }
      this.state = "idle";
      throw new AuthSessionError("unauthenticated", "No renewable OIDC session is available.");
    }
  }

  private scheduleRefresh(delayOverride?: number): void {
    this.clearRefreshTimer();
    if (delayOverride !== undefined) this.refreshAt = Date.now() + delayOverride;
    if (!this.renewable || document.visibilityState !== "visible") {
      return;
    }
    if (this.state === "refresh-uncertain") {
      const deadline = this.getCredentialDeadline();
      if (deadline !== null) {
        this.refreshTimer = window.setTimeout(
          () => {
            if (!this.hasUsableAccessToken()) this.clearForOidcReauthentication();
            else this.scheduleRefresh();
          },
          Math.min(MAX_REFRESH_DELAY_MS, Math.max(0, deadline - Date.now()))
        );
      }
      return;
    }
    if (this.expiresAt === null) return;
    if (this.sessionDeadline !== null && this.sessionDeadline <= Date.now()) {
      this.requireReauthentication();
    }
    if (
      this.sessionCapability === "reauthorization_only" &&
      this.sessionDeadline !== null &&
      this.sessionDeadline - Date.now() <= REFRESH_SAFETY_MARGIN_MS
    ) {
      this.refreshTimer = window.setTimeout(
        () => {
          void this.requestRefresh().catch(() => undefined);
        },
        Math.min(MAX_REFRESH_DELAY_MS, Math.max(0, this.sessionDeadline - Date.now()))
      );
      return;
    }
    const remaining = this.expiresAt - Date.now();
    const jitter = Math.floor(remaining * REFRESH_JITTER_RATIO * (Math.random() - 0.5) * 2);
    const nextRefreshAt = this.refreshAt ?? Date.now() + remaining / 2;
    const deadline = this.getCredentialDeadline() ?? this.expiresAt;
    const nextAttempt =
      this.state === "transiently-unavailable" ? nextRefreshAt : Math.min(nextRefreshAt + jitter, deadline - AUTH_DISPATCH_MARGIN_MS);
    const delay = Math.max(0, Math.min(MAX_REFRESH_DELAY_MS, Math.floor(nextAttempt - Date.now())));
    this.refreshTimer = window.setTimeout(() => {
      void this.requestRefresh().catch(() => undefined);
    }, delay);
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      window.clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private clearForOidcReauthentication(): void {
    const wasAuthenticated = this.accessToken !== null || this.userId !== null;
    if (wasAuthenticated) this.beforeReauthentication?.();
    this.clear();
    this.state = "reauthentication-required";
    if (wasAuthenticated) this.reauthenticationHandler?.();
  }

  private requireReauthentication(): never {
    this.clearForOidcReauthentication();
    throw new AuthSessionError("reauthentication-required", "OIDC sign-in is required.");
  }

  private refreshAfterReturn = (): void => {
    if (document.visibilityState !== "visible") {
      this.clearRefreshTimer();
      return;
    }
    if (this.state === "refresh-uncertain") {
      if (!this.hasUsableAccessToken()) this.clearForOidcReauthentication();
      else this.scheduleRefresh();
      return;
    }
    if (this.renewable && this.refreshAt !== null && this.refreshAt <= Date.now()) {
      void this.requestRefresh().catch(() => undefined);
      return;
    }
    this.scheduleRefresh();
  };

  private handleRefreshMessage = (event: MessageEvent<{ type?: string }>): void => {
    if (event.data?.type !== "completed" || !this.renewable || this.expiresAt === null) {
      return;
    }
    const deadline = this.getCredentialDeadline();
    if (deadline === null || this.state === "transiently-unavailable") return;
    this.refreshAt = Math.min(Math.max(this.refreshAt ?? 0, Date.now() + REFRESH_SAFETY_MARGIN_MS), deadline - AUTH_DISPATCH_MARGIN_MS);
    this.scheduleRefresh();
  };
}

export const authSession = new AuthSessionManager();
