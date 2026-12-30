import axios, { type AxiosError, type AxiosInstance, type AxiosRequestConfig } from "axios";
import type { NoteScanRoute } from "../bases/noteScan";
import type { ThemeConfig } from "../theme/types";
import type {
  AboutSettings,
  AdminUser,
  AdminUserCreateInput,
  AdminUserCreateResult,
  AdminUserListQuery,
  AdminUserListResponse,
  AdminUserPasswordResetInput,
  AdminUserPasswordResetResult,
  AdminUserUpdateInput,
  AdvancedSystemSettings,
  AdvancedSystemSettingsUpdate,
  ArchiveCompanionSession,
  ArchiveDirectoryListing,
  ArchiveExtractionDecisionAction,
  ArchiveOperation,
  ArchiveOperationPhase,
  ArchiveOperationPrepare,
  AuthenticationMode,
  AuthenticationModeActivationResponse,
  AuthToken,
  CompanionDownloadMetadata,
  ConflictInfo,
  Connection,
  ConnectionCreate,
  ConnectionVisibilityOption,
  CurrentAccount,
  CurrentUserSettings,
  CurrentUserSettingsUpdate,
  DirectoryIndexPolicyScope,
  DirectoryIndexSettings,
  DirectoryIndexSettingUpdate,
  DirectoryListing,
  DirectorySearchResult,
  DirectorySearchStatus,
  EditLockInfo,
  EditLockStatus,
  FileInfo,
  FileSearchSettingsRead,
  FileSearchSettingsUpdate,
  FilesystemSearchSettings,
  FilesystemSearchSettingUpdate,
  HealthMonitoringClientPolicy,
  HealthMonitoringSettings,
  HealthMonitoringSettingsUpdate,
  HealthMonitoringSnapshot,
  LocalActivationResolution,
  LocalLinkTargetListing,
  NativeEditSettings,
  NativeEditSettingUpdate,
  NetworkSettings,
  NetworkSettingsUpdate,
  OidcAdminConfigurationRead,
  OidcBrowserSessionList,
  OidcBrowserSessionRevokeResult,
  OidcConfigurationCandidate,
  OidcFinalizeResponse,
  OidcMappingMutationResponse,
  OidcReviewedPolicy,
  OidcTestedIdentity,
  OidcTestStartResponse,
  PublicSupportReport,
  RecentDirectory,
  RecentDirectorySearchResponse,
  RecentFile,
  RecentFileSearchResponse,
  SmbSettings,
  SmbSettingsUpdate,
  User,
} from "../types";
import { FileType } from "../types";
import { COMPANION_NATIVE_EDIT_CONTRACT_VERSION } from "../types/companionNativeEdit";
import type { CompanionSettingsGrant, CompanionSettingsGrantBinding, CompanionSettingsMetadata } from "../types/companionSettings";
import { randomUuid } from "../utils/randomUuid";
import {
  AUTH_DISPATCH_MARGIN_MS,
  type AuthDispatch,
  AuthSessionError,
  authSession,
  getAuthRejectionCode,
  OIDC_REFRESH_REQUEST_TIMEOUT_MS,
} from "./authSession";
import {
  getBackendAvailabilitySnapshot,
  isBackendConnectivityError,
  isLocalAbortError,
  markBackendAvailable,
  markBackendReconnecting,
  markBackendUnavailable,
} from "./backendAvailability";
import { getBaseUrl, getBrowseSegment, isLocalDrive } from "./backendRouter";
import { clearBrowserRecoverySnapshot } from "./browserRecoverySnapshot";
import { COMPANION_BASE_URL } from "./companion";
import { companionSession } from "./companionSession";
import { notifyCompanionSettingsChanged } from "./companionSettingsEvents";
import {
  buildTransferWebSocketUrl,
  INACTIVITY_TIMEOUT_MS,
  MAX_BINARY_BLOCK_BYTES,
  SOURCE_FINGERPRINT_HEADER,
  TRANSFER_CANCEL_LOG_THRESHOLD_MS,
  TRANSFER_METADATA_TIMEOUT_MS,
  TRANSFER_PHASES,
  TRANSFER_SOURCE_BLOCK_DEADLINE_MS,
  TRANSFER_SOURCE_DEADLINE_MARGIN_MS,
  TRANSFER_SOURCE_HEADERS_TIMEOUT_MS,
  TRANSFER_START_READY_TIMEOUT_MS,
  TRANSFER_TICKET_TIMEOUT_MS,
  TRANSFER_VERIFIED_DELETE_TIMEOUT_MS,
  TRANSFER_WS_CONNECT_TIMEOUT_MS,
  type TransferErrorCategory,
  type TransferPhase,
  VERIFIED_DELETE_CONFIRMED_UNCHANGED_CODES,
  VERIFIED_DELETE_UNCERTAIN_CODES,
} from "./crossBackendTransferContract";
import { snapshotRegisteredDrafts } from "./draftRecovery";
import { FILE_CHANGED_CODE, FILE_REVISION_HEADER, FileChangedError, type FileRevision } from "./fileRevision";
import { COMPANION_SEARCH_UPDATE_REQUIRED, type FilesystemSearchRecord, type FilesystemSearchRequest } from "./filesystemSearchContract";
import { consumeFilesystemSearchStream } from "./filesystemSearchStream";
import { logger } from "./logger";
import { LOGIN_PATH, loginPath, requireExplicitSignIn } from "./oidcAuth";
import { setPasswordChangeRequired } from "./passwordChange";
import {
  getReadyRequestCredentials,
  getRequestCredentials,
  invalidateAnonymousAuthPolicy,
  type RequestCredentials,
} from "./requestCredentials";
import { getSambeeServerUrl } from "./sambeeServerScope";
import {
  type ContentTransferResult,
  ExpiredEditLockError,
  type StorageDispatchOptions,
  type StorageRequestOptions,
  type StorageTextWriteResult,
  type TargetResolutionPolicy,
} from "./storageContracts";

export { ExpiredEditLockError } from "./storageContracts";

const COMPANION_TIMING_BROWSE_OPERATIONS = new Set(["directories", "list", "info"]);
const COMPANION_TIMING_OTHER_ROUTE = "/{route}";

interface TimedSignal {
  signal: AbortSignal;
  timedOut: () => boolean;
  clearTimer: () => void;
  dispose: () => void;
}

/**
 * Create an AbortSignal bounded by timeoutMs while optionally forwarding parent aborts.
 * Use clearTimer() to stop only the timeout once streaming begins, and dispose() on teardown.
 */
function createTimedSignal(parentSignal: AbortSignal | undefined, timeoutMs: number): TimedSignal {
  const controller = new AbortController();
  if (parentSignal?.aborted) {
    controller.abort(parentSignal.reason);
    return {
      signal: controller.signal,
      timedOut: () => false,
      clearTimer: () => undefined,
      dispose: () => undefined,
    };
  }

  let didTimeout = false;
  let timer: number | null = null;
  const clearTimer = () => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };
  const onParentAbort = () => {
    clearTimer();
    controller.abort(parentSignal?.reason);
  };
  parentSignal?.addEventListener("abort", onParentAbort, { once: true });
  timer = window.setTimeout(() => {
    timer = null;
    didTimeout = true;
    controller.abort(new DOMException("The operation timed out.", "AbortError"));
  }, timeoutMs);

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    clearTimer,
    dispose: () => {
      clearTimer();
      parentSignal?.removeEventListener("abort", onParentAbort);
    },
  };
}

function createAbortDomError(reason?: unknown): DOMException {
  if (reason instanceof DOMException && reason.name === "AbortError") {
    return reason;
  }
  return new DOMException("The operation was aborted.", "AbortError");
}

function raceWithAbortSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    void promise.catch(() => undefined);
    return Promise.reject(createAbortDomError(signal.reason));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      void promise.catch(() => undefined);
      reject(createAbortDomError(signal.reason));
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

export interface DirectorySearchOptions {
  includeDotDirectories?: boolean;
  includeIssueDetails?: boolean;
  scope?: QuickNavigationScope;
  signal?: AbortSignal;
}

export interface QuickNavigationScope {
  path: string;
  mode: "subtree" | "descendants_only";
}

export interface HistorySearchOptions {
  connectionId?: string;
  scope?: QuickNavigationScope;
}

/** `detail` holds the server's own message, if it sent one. */
export class FilesystemSearchStartError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly detail?: string
  ) {
    super(message);
    this.name = "FilesystemSearchStartError";
  }
}

function quickNavigationScopeParams(scope?: QuickNavigationScope) {
  return scope ? { scope_path: scope.path, scope_mode: scope.mode } : {};
}

export interface StoredTheme {
  id: string;
  scope: "user" | "site";
  version: number;
  definition: Omit<ThemeConfig, "id">;
}

export interface ThemeList {
  themes: StoredTheme[];
  site_default_id: string;
}

export function getThemeRequestError(cause: unknown): string {
  if (axios.isAxiosError(cause)) {
    const detail: unknown = cause.response?.data?.detail;
    if (typeof detail === "string") return detail;
  }
  return cause instanceof Error ? cause.message : "Could not change the theme. Check the connection and try again.";
}

export interface CrossBackendTransferOptions extends StorageDispatchOptions {
  transferAttemptId?: string;
  onProgress?: (bytesTransferred: number, totalBytes: number | null) => void;
  onUploadSent?: () => void;
}

type ClientConfig = Pick<AxiosRequestConfig, "headers"> & { _requestSessionEpoch?: number };

function bindStorageDispatch(
  options?: StorageDispatchOptions
): Pick<AxiosRequestConfig, "signal"> & Pick<ClientConfig, "_requestSessionEpoch"> {
  return {
    ...(options?.signal ? { signal: options.signal } : {}),
    ...(options?.sessionEpoch !== undefined ? { _requestSessionEpoch: options.sessionEpoch } : {}),
  };
}

type TransferDirection = "smb-to-local" | "local-to-smb";

type TransferRequestConfig = AxiosRequestConfig &
  Pick<ClientConfig, "_requestSessionEpoch"> & {
    _fixedRequestCredentials?: RequestCredentials;
    _skipAuthRecovery?: boolean;
    _transferEpoch?: number;
  };

type ServerRequestConfig = TransferRequestConfig & {
  _authDispatch?: AuthDispatch;
  _oidcExchangePending?: boolean;
  _oidcRetried?: boolean;
  _skipProactiveRefresh?: boolean;
};

interface TransferRequestContext {
  epoch: number;
  credentials: RequestCredentials | null;
}

class TransferCredentialsError extends Error {
  constructor(
    message: string,
    readonly retryable = false,
    readonly timedOut = false
  ) {
    super(message);
  }
}

class RawFileDownloadError extends Error {
  constructor(
    readonly status: number,
    statusText: string
  ) {
    super(`Download failed (${status}): ${statusText}`);
  }
}

function canDispatchCredentials({ epoch, token, deadline }: RequestCredentials): boolean {
  return token === null
    ? getReadyRequestCredentials(epoch)?.token === null
    : deadline !== null && deadline > Date.now() + AUTH_DISPATCH_MARGIN_MS;
}

function assertTransferDispatch(epoch: number, signal?: AbortSignal, credentials?: RequestCredentials | null): void {
  signal?.throwIfAborted();
  if (epoch !== authSession.getIdentity().epoch || (credentials && credentials.epoch !== epoch)) {
    throw new TransferCredentialsError("The sign-in session changed. Start the transfer again.");
  }
  if (credentials && !canDispatchCredentials(credentials)) {
    throw new TransferCredentialsError("Authentication is not ready. Sign in and try the transfer again.");
  }
}

class TransferTiming {
  private readonly startedAt = performance.now();
  private readonly phases: TransferPhase[] = [];
  private readonly durations: Partial<Record<TransferPhase, number>> = {};
  private active: { phase: TransferPhase; startedAt: number } | null = null;
  private startupLogged = false;

  constructor(readonly direction: TransferDirection) {}

  enter(phase: TransferPhase): void {
    this.end();
    this.phases.push(phase);
    this.active = { phase, startedAt: performance.now() };
  }

  end(): void {
    if (!this.active) return;
    const { phase, startedAt } = this.active;
    this.durations[phase] = (this.durations[phase] ?? 0) + performance.now() - startedAt;
    this.active = null;
  }

  summary() {
    const now = performance.now();
    const durations = { ...this.durations };
    if (this.active) {
      const { phase, startedAt } = this.active;
      durations[phase] = (durations[phase] ?? 0) + now - startedAt;
    }
    return {
      direction: this.direction,
      phases: [...this.phases],
      elapsedMs: Math.round(now - this.startedAt),
      phaseDurationsMs: Object.fromEntries(Object.entries(durations).map(([phase, duration]) => [phase, Math.round(duration)])),
    };
  }

  logStartup(milestone: "first_ack" | "empty_file_result", firstBlockAckMs?: number): void {
    if (this.startupLogged) return;
    this.startupLogged = true;
    logger.debug(
      "Cross-backend transfer startup timing",
      { ...this.summary(), milestone, ...(firstBlockAckMs === undefined ? {} : { firstBlockAckMs: Math.round(firstBlockAckMs) }) },
      "file-browser"
    );
  }
}

const EXPIRED_EDIT_LOCK_CODE = "edit_lock_lost";

function hasErrorCode(body: string, code: string): boolean {
  try {
    const response = JSON.parse(body) as { code?: unknown; detail?: { code?: unknown } };
    return response.code === code || response.detail?.code === code;
  } catch {
    return false;
  }
}

function isExpiredEditLockResponse(status: number | undefined, body: string): boolean {
  return (status === 404 || status === 403) && hasErrorCode(body, EXPIRED_EDIT_LOCK_CODE);
}

const CONNECTIONS_API_BASE = "/connections";
const DIRECTORY_LIST_REQUEST_TIMEOUT_MS = 40_000;
const LOCAL_LINK_TARGET_REQUEST_TIMEOUT_MS = 15_000;
const LOCAL_ARCHIVE_EXECUTION_POLL_INTERVAL_MS = 200;
const LOCAL_ARCHIVE_CANCELLATION_MAX_REVISION_RETRIES = 3;
export interface ArchiveExecutionProgress {
  completedMembers: number;
  totalMembers?: number;
  skippedMembers: number;
  failedMembers: number;
  processedBytes?: number;
  totalBytes?: number;
}

export interface LocalArchiveExecution {
  contract_version: "v2";
  execution_id: string;
  kind: "create" | "extract";
  phase: "accepted" | "streaming" | "awaiting_user_decision" | "completed" | "cancelled" | "failed";
  revision: number;
  progress: ArchiveExecutionProgress;
  cancellation_requested: boolean;
  aggregate_counters?: LocalArchiveRelayExtractionStatus["aggregate_counters"];
  directories_created?: number;
  files_created?: number;
  source_bytes?: number;
  error?: string;
  pendingDecision?:
    | {
        kind: "collision";
        source_session_id: string;
        delivery_sequence: number;
        decision_revision: number;
        member_path: string;
        is_directory: boolean;
        allowed_actions: ("skip" | "skip_all" | "replace" | "replace_all" | "replace_older" | "rename")[];
        source: ArchiveConflictItem;
        target: ArchiveConflictItem;
      }
    | {
        kind: "member_error";
        source_session_id: string;
        delivery_sequence: number;
        decision_revision: number;
        member_path: string;
        target_path: string;
        message: string;
        partial_output: boolean;
        allowed_actions: ("retry" | "ignore")[];
      };
}

export interface LocalArchiveRelayExtractionStatus {
  source_session_id: string;
  phase: "ready" | "current" | "streaming_current" | "awaiting_result" | "awaiting_decision" | "completed" | "failed" | "cancelled";
  aggregate_counters: {
    members_processed: number;
    members_completed: number;
    members_skipped: number;
    encrypted_members_skipped?: number;
    unsupported_compression_members_skipped?: number;
    members_failed: number;
    files_extracted: number;
    directories_created: number;
    extracted_bytes: number;
    files_replaced: number;
  };
  pending_decision:
    | {
        revision: number;
        kind: "collision";
        member_path: string;
        delivery_sequence: number;
        is_directory: boolean;
        allowed_actions: ArchiveExtractionDecisionAction[];
        source: ArchiveConflictItem;
        target: ArchiveConflictItem;
      }
    | {
        revision: number;
        kind: "member_error";
        member_path: string;
        target_path: string | null;
        message: string | null;
        delivery_sequence: number;
        is_directory: boolean;
        allowed_actions: ArchiveExtractionDecisionAction[];
      }
    | null;
}

export interface ArchiveConflictItem {
  path: string;
  size: number | null;
  modified_at: string | null;
}

export interface ArchiveRelayExtractionResponse {
  members_processed: number;
  members_completed: number;
  members_skipped: number;
  encrypted_members_skipped?: number;
  unsupported_compression_members_skipped?: number;
  members_failed: number;
  files_extracted: number;
  directories_created: number;
  extracted_bytes: number;
  files_replaced: number;
  phase?: "awaiting_user_decision";
}

export interface ArchiveLiveExtractionStatus {
  source_session_id: string;
  phase: "ready" | "current" | "streaming_current" | "awaiting_result" | "awaiting_decision" | "completed" | "failed" | "cancelled";
  aggregate_counters: LocalArchiveRelayExtractionStatus["aggregate_counters"];
  pending_decision: LocalArchiveRelayExtractionStatus["pending_decision"];
}

function isLocalArchiveStaleRevisionError(error: unknown): boolean {
  return (error as { response?: { status?: unknown } } | null)?.response?.status === 409;
}

function isLocalArchiveExecutionTerminal(execution: LocalArchiveExecution): boolean {
  return execution.phase === "completed" || execution.phase === "cancelled" || execution.phase === "failed";
}

export const PDF_VIEWER_REQUEST_TIMEOUT_MS = 90_000;
export const OIDC_FINALIZATION_REQUEST_TIMEOUT_MS = 15_000;

function getDevicePixelDimension(value: number | undefined): number | undefined {
  return value === undefined ? undefined : Math.round(value * window.devicePixelRatio);
}

let controlledReauthenticationInProgress = false;
let oidcExchangePending = window.location.pathname === "/login/oidc/callback";
export function setOidcExchangePending(pending: boolean): void {
  oidcExchangePending = pending;
}

export function isOidcExchangePending(): boolean {
  return oidcExchangePending;
}

export function isControlledReauthenticationInProgress(): boolean {
  return controlledReauthenticationInProgress;
}

function isPublicAuthRequest(url: string): boolean {
  try {
    const pathname = new URL(url, window.location.origin).pathname;
    return pathname.endsWith("/auth/token") || pathname.endsWith("/auth/oidc/exchange");
  } catch {
    return false;
  }
}

function prepareControlledReauthentication(): void {
  if (oidcExchangePending) return;
  clearBrowserRecoverySnapshot();
  snapshotRegisteredDrafts();
}

function redirectForControlledReauthentication(method?: "password"): void {
  if (oidcExchangePending) return;
  if (method === "password") requireExplicitSignIn();
  controlledReauthenticationInProgress = true;
  if (window.location.pathname !== LOGIN_PATH) {
    window.location.assign(loginPath(window.location.pathname + window.location.search));
  }
}

export function startControlledReauthentication(): void {
  prepareControlledReauthentication();
  redirectForControlledReauthentication();
}

authSession.setReauthenticationHandler(redirectForControlledReauthentication, prepareControlledReauthentication);

function isViewerBlobRequest(config: AxiosError["config"] | undefined): boolean {
  const method = config?.method?.toLowerCase();
  if (method && method !== "get") {
    return false;
  }

  const rawUrl = config?.url;
  if (!rawUrl) {
    return false;
  }

  try {
    const resolvedUrl = new URL(rawUrl, window.location.origin);
    return /^\/api\/viewer\/[^/]+\/file$/.test(resolvedUrl.pathname) || /^\/viewer\/[^/]+\/file$/.test(resolvedUrl.pathname);
  } catch {
    return false;
  }
}

function normalizeUser(user: User): User {
  return { ...user };
}

function getResponseContentType(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

class ApiService {
  private api: AxiosInstance;
  /** Separate axios instance for companion requests (no Bearer interceptor). */
  private companionApi: AxiosInstance;
  private companionRequestStarts = new WeakMap<AxiosRequestConfig, number>();

  constructor() {
    // Use absolute URL for tests (required by MSW), relative for production
    const baseURL = import.meta.env["VITE_API_URL"] || (import.meta.env.MODE === "test" ? "http://localhost:3000/api" : "/api");
    this.api = axios.create({
      baseURL,
    });

    // Add auth token to requests
    this.api.interceptors.request.use(
      async (config) => {
        const requestConfig = config as typeof config & ServerRequestConfig;
        const url = config.url ?? "";
        const publicAuthRequest = isPublicAuthRequest(url);
        const signal = config.signal instanceof AbortSignal ? config.signal : undefined;
        const epoch = authSession.getIdentity().epoch;
        const expectedEpoch = requestConfig._requestSessionEpoch;
        signal?.throwIfAborted();
        authSession.assertCurrentEpoch(expectedEpoch);
        const fixed = requestConfig._fixedRequestCredentials;
        if (fixed) {
          if (requestConfig._oidcRetried) {
            if (oidcExchangePending) {
              throw new AuthSessionError("unauthenticated", "Sign-in started before the read could be retried.");
            }
            if (requestConfig._transferEpoch !== undefined) {
              assertTransferDispatch(requestConfig._transferEpoch, signal, fixed);
            } else {
              authSession.assertCurrentEpoch(fixed.epoch);
              if (!canDispatchCredentials(fixed)) {
                throw new AuthSessionError("unauthenticated", "Authentication is not ready. Sign in and try the request again.");
              }
            }
          } else {
            assertTransferDispatch(fixed.epoch, signal, fixed);
          }
          requestConfig._authDispatch = { epoch: fixed.epoch, token: fixed.token };
          requestConfig._oidcExchangePending = oidcExchangePending;
          if (fixed.token) {
            config.headers["Authorization"] = `Bearer ${fixed.token}`;
          } else {
            delete config.headers["Authorization"];
          }
          return config;
        }
        if (!publicAuthRequest && !oidcExchangePending && !requestConfig._skipProactiveRefresh) {
          try {
            await authSession.refreshIfNeeded(signal ? { signal } : undefined);
          } catch (error) {
            if (!(error instanceof AuthSessionError) || error.code === "reauthentication-required") {
              return Promise.reject(error);
            }
          }
        }
        signal?.throwIfAborted();
        if (!publicAuthRequest) authSession.assertCurrentEpoch(expectedEpoch ?? epoch);
        const token = authSession.getAccessToken();
        requestConfig._authDispatch = { epoch, token };
        requestConfig._oidcExchangePending = oidcExchangePending;
        if (token) {
          config.headers["Authorization"] = `Bearer ${token}`;
        } else {
          delete config.headers["Authorization"];
        }

        // Log API request
        logger.debug(
          `API Request: ${config.method?.toUpperCase()} ${config.url}`,
          {
            method: config.method,
            url: config.url,
          },
          "api"
        );
        return config;
      },
      (error) => {
        logger.error("API request setup failed", { error: error.message }, "api");
        return Promise.reject(error);
      }
    );

    // Handle auth errors and log responses
    this.api.interceptors.response.use(
      (response) => {
        markBackendAvailable();
        logger.debug(
          `API Response: ${response.config.method?.toUpperCase()} ${response.config.url}`,
          {
            status: response.status,
            statusText: response.statusText,
          },
          "api"
        );
        return response;
      },
      async (error: AxiosError) => {
        const config = error.config as ServerRequestConfig | undefined;
        const sent = config?._authDispatch;
        const signal = config?.signal instanceof AbortSignal ? config.signal : undefined;
        const obsoleteSession = () => !sent || authSession.getIdentity().epoch !== sent.epoch;
        const obsoleteCredentials = () => obsoleteSession() || sent?.token !== authSession.getAccessToken();
        const status = error.response?.status;
        if (signal?.aborted || axios.isCancel(error) || error.code === "ERR_CANCELED" || isLocalAbortError(error)) {
          throw error;
        }
        if (status === 403 && !obsoleteCredentials()) {
          const body = error.response?.data as { detail?: { code?: string } } | undefined;
          if (body?.detail?.code === "password_change_required") {
            setPasswordChangeRequired(true);
            return Promise.reject(error);
          }
        }
        if (status === 401 && (oidcExchangePending || config?._oidcExchangePending || obsoleteCredentials())) {
          return Promise.reject(error);
        }
        const backendSnapshot = getBackendAvailabilitySnapshot();
        const viewerBlobRequest = isViewerBlobRequest(error.config);
        const suppressViewerBlobErrorLog = viewerBlobRequest && isBackendConnectivityError(error);

        if (!viewerBlobRequest && isBackendConnectivityError(error)) {
          if (backendSnapshot.status === "unavailable") {
            markBackendUnavailable(error.message);
          } else {
            markBackendReconnecting(error.message);
          }
        } else if (!viewerBlobRequest && error.response?.status) {
          if (error.response.status === 401 && backendSnapshot.recoveryLock) {
            markBackendReconnecting("Authenticated backend session is not ready yet.");
          } else {
            markBackendAvailable();
          }
        }

        // Log the error with context
        if (!suppressViewerBlobErrorLog) {
          logger.error(
            "API request failed",
            {
              method: error.config?.method,
              url: error.config?.url,
              status: error.response?.status,
              statusText: error.response?.statusText,
              message: error.message,
            },
            "api"
          );
        }
        if (status === 401 && config && sent && !isPublicAuthRequest(config.url ?? "")) {
          if (sent.token === null) invalidateAnonymousAuthPolicy();
          if (config._skipAuthRecovery || sent.token === null) throw error;
          if (!authSession.canRecoverRejectedAccess(sent, getAuthRejectionCode(error.response?.data))) throw error;
          const method = config?.method?.toLowerCase();
          const safeMethod = method === "get" || method === "head" || method === "options";
          if (safeMethod && !config._oidcRetried && !backendSnapshot.recoveryLock) {
            try {
              await authSession.requestRefresh(signal ? { signal } : undefined);
            } catch (refreshError) {
              signal?.throwIfAborted();
              if (isLocalAbortError(refreshError)) throw refreshError;
              if (!obsoleteSession() && !oidcExchangePending) {
                if (refreshError instanceof AuthSessionError && refreshError.code === "refresh-uncertain") {
                  authSession.canRecoverRejectedAccess(sent);
                }
                logger.warn(
                  "Cannot renew credentials for the rejected read",
                  { code: refreshError instanceof AuthSessionError ? refreshError.code : "unexpected" },
                  "auth"
                );
              }
              throw error;
            }
            signal?.throwIfAborted();
            const credentials = getReadyRequestCredentials(sent.epoch);
            if (oidcExchangePending || !credentials?.token || credentials.token === sent.token) throw error;
            config._oidcRetried = true;
            config._fixedRequestCredentials = credentials;
            return this.api.request(config);
          }
        }
        return Promise.reject(error);
      }
    );

    // Companion requests are signed after axios has assembled their URL and query.
    this.companionApi = axios.create({
      baseURL: COMPANION_BASE_URL,
      timeout: 10_000,
    });
    this.companionApi.interceptors.request.use(async (config) => {
      const { _transferEpoch: epoch, _requestSessionEpoch: expectedEpoch } = config as typeof config & TransferRequestConfig;
      const signal = config.signal instanceof AbortSignal ? config.signal : undefined;
      authSession.assertCurrentEpoch(expectedEpoch);
      if (epoch !== undefined) assertTransferDispatch(epoch, signal);
      const headers = await companionSession.getSigningHeaders(config.method ?? "GET", this.companionApi.getUri(config));
      authSession.assertCurrentEpoch(expectedEpoch);
      if (epoch !== undefined) assertTransferDispatch(epoch, signal);
      Object.assign(config.headers, headers);
      this.companionRequestStarts.set(config, performance.now());
      return config;
    });
    this.companionApi.interceptors.response.use(
      (response) => {
        this.logCompanionTiming(response.config, response.status, false, response.data?.accepted_revision);
        return response;
      },
      (error: AxiosError) => {
        this.logCompanionTiming(error.config, error.response?.status ?? null, isLocalAbortError(error));
        return Promise.reject(error);
      }
    );
  }

  // ── Routing helpers ─────────────────────────────────────────────────────

  private logCompanionTiming(config: AxiosRequestConfig | undefined, status: number | null, cancelled: boolean, revision?: unknown): void {
    if (!config) return;
    const started = this.companionRequestStarts.get(config);
    if (started === undefined) return;
    this.companionRequestStarts.delete(config);
    let route = COMPANION_TIMING_OTHER_ROUTE;
    try {
      const segments = new URL(config.url ?? "", `${COMPANION_BASE_URL}/`).pathname.split("/").filter(Boolean);
      if (segments[0] === "api") segments.shift();
      const operation = segments[2];
      if (segments.length === 3 && segments[0] === "browse" && operation && COMPANION_TIMING_BROWSE_OPERATIONS.has(operation)) {
        route = `/browse/{drive}/${operation}`;
      }
    } catch {
      route = COMPANION_TIMING_OTHER_ROUTE;
    }
    logger.debug(
      "Companion API request finished",
      {
        method: config.method?.toUpperCase() ?? "GET",
        route,
        status,
        duration_ms: Math.max(0, performance.now() - started),
        cancelled,
        ...(typeof revision === "number" && Number.isSafeInteger(revision) && revision >= 0 ? { accepted_revision: revision } : {}),
      },
      "companion"
    );
  }

  /**
   * Build HMAC auth headers for companion requests.
   */
  private async buildCompanionHeaders(method: string, url: string): Promise<Record<string, string>> {
    return companionSession.getSigningHeaders(method, url);
  }

  /**
   * Build HMAC auth as URL query parameters for companion viewer URLs.
   *
   * Used for `<img src>` / `<iframe>` contexts where headers can't be set.
   * Returns a query string fragment: `hmac=...&ts=...&origin=...`
   */
  private async buildCompanionQueryAuth(url: string): Promise<string> {
    return companionSession.getSignedQuery("GET", url);
  }

  /**
   * Get the correct axios instance and extra config for a connection.
   *
   * For local drives: returns the companion instance + HMAC headers.
   * For server connections: returns the main instance (Bearer via interceptor).
   */
  private async getClientConfig(connectionId: string): Promise<{ client: AxiosInstance; extraConfig: ClientConfig }> {
    if (isLocalDrive(connectionId)) {
      return { client: this.companionApi, extraConfig: {} };
    }
    return { client: this.api, extraConfig: {} };
  }

  private authenticatedArchiveRelayConfig(extraConfig: ClientConfig): ClientConfig {
    const accessToken = authSession.getAccessToken();
    if (!accessToken) {
      throw new Error("Authentication is required to start archive extraction");
    }
    return {
      ...extraConfig,
      headers: {
        ...extraConfig.headers,
        Authorization: `Bearer ${accessToken}`,
      },
    };
  }

  supportsEditLocks(connectionId: string): boolean {
    return Boolean(connectionId);
  }

  // Auth endpoints
  async login(username: string, password: string): Promise<AuthToken> {
    logger.info("Login attempt", { username }, "api");

    const formData = new FormData();
    formData.append("username", username);
    formData.append("password", password);

    const response = await this.api.post<AuthToken>("/auth/token", formData);

    logger.info(
      "Login successful",
      {
        username: response.data.username,
        hasToken: !!response.data.access_token,
        isAdmin: response.data.role === "admin",
      },
      "api"
    );
    return response.data;
  }

  async exchangeOidcGrant(grant: string): Promise<AuthToken> {
    const response = await this.api.post<AuthToken>("/auth/oidc/exchange", { grant });
    return response.data;
  }

  async getCurrentUser(): Promise<User> {
    logger.debug("Fetching current user info", {}, "api");
    const response = await this.api.get<User>("/auth/me");
    return normalizeUser(response.data);
  }

  async getCurrentAccount(): Promise<CurrentAccount> {
    const response = await this.api.get<CurrentAccount>("/auth/account");
    return normalizeUser(response.data) as CurrentAccount;
  }

  async getOidcBrowserSessions(): Promise<OidcBrowserSessionList> {
    const response = await this.api.get<OidcBrowserSessionList>("/auth/oidc/sessions");
    return response.data;
  }

  async revokeOidcBrowserSession(sessionId: string): Promise<OidcBrowserSessionRevokeResult> {
    const response = await this.api.post<OidcBrowserSessionRevokeResult>(`/auth/oidc/sessions/${sessionId}/revoke`);
    return response.data;
  }

  async getCurrentUserSettings(): Promise<CurrentUserSettings> {
    const response = await this.api.get<CurrentUserSettings>("/auth/me/settings");
    return response.data;
  }

  async getThemes(): Promise<ThemeList> {
    const response = await this.api.get<ThemeList>("/themes");
    return response.data;
  }

  async createTheme(definition: Omit<ThemeConfig, "id">, scope: StoredTheme["scope"]): Promise<StoredTheme> {
    const response = await this.api.post<StoredTheme>("/themes", { definition, scope });
    return response.data;
  }

  async updateTheme(theme: StoredTheme, definition: Omit<ThemeConfig, "id">): Promise<StoredTheme> {
    const identity = authSession.getIdentity().epoch;
    const response = await this.api.put<StoredTheme>(`/themes/${theme.id}`, { definition, scope: theme.scope, version: theme.version });
    if (identity === authSession.getIdentity().epoch) notifyCompanionSettingsChanged(true);
    return response.data;
  }

  async deleteTheme(theme: StoredTheme): Promise<void> {
    const identity = authSession.getIdentity().epoch;
    await this.api.delete(`/themes/${theme.id}`, { params: { version: theme.version } });
    if (identity === authSession.getIdentity().epoch) notifyCompanionSettingsChanged(true);
  }

  async setSiteDefaultTheme(themeId: string): Promise<ThemeList> {
    const identity = authSession.getIdentity().epoch;
    const response = await this.api.put<ThemeList>(`/themes/default/${themeId}`);
    if (identity === authSession.getIdentity().epoch) notifyCompanionSettingsChanged(true);
    return response.data;
  }

  async updateCurrentUserSettings(
    payload: CurrentUserSettingsUpdate,
    options?: { signal?: AbortSignal }
  ): Promise<CurrentUserSettingsUpdate> {
    const response = options
      ? await this.api.put<CurrentUserSettingsUpdate>("/auth/me/settings", payload, options)
      : await this.api.put<CurrentUserSettingsUpdate>("/auth/me/settings", payload);
    return response.data;
  }

  async validateToken(): Promise<boolean> {
    try {
      await this.getCurrentUser();
      return true;
    } catch {
      return false;
    }
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.api.post("/auth/change-password", {
      current_password: currentPassword,
      new_password: newPassword,
    });
  }

  // Connection endpoints
  async getConnections(): Promise<Connection[]> {
    const response = await this.api.get<Connection[]>(CONNECTIONS_API_BASE);
    return response.data;
  }

  async createConnection(connection: ConnectionCreate): Promise<Connection> {
    const response = await this.api.post<Connection>(CONNECTIONS_API_BASE, connection);
    return response.data;
  }

  async getConnectionVisibilityOptions(): Promise<ConnectionVisibilityOption[]> {
    const response = await this.api.get<ConnectionVisibilityOption[]>(`${CONNECTIONS_API_BASE}/visibility-options`);
    return response.data;
  }

  async updateConnection(connectionId: string, connection: Partial<ConnectionCreate>): Promise<Connection> {
    const response = await this.api.put<Connection>(`${CONNECTIONS_API_BASE}/${connectionId}`, connection);
    return response.data;
  }

  async deleteConnection(connectionId: string): Promise<void> {
    await this.api.delete(`${CONNECTIONS_API_BASE}/${connectionId}`);
  }

  async testConnection(connectionId: string, connection?: Partial<ConnectionCreate>): Promise<{ status: string; message: string }> {
    const response = connection
      ? await this.api.post(`${CONNECTIONS_API_BASE}/${connectionId}/test`, connection)
      : await this.api.post(`${CONNECTIONS_API_BASE}/${connectionId}/test`);
    return response.data;
  }

  async testConnectionConfig(connection: ConnectionCreate): Promise<{ status: string; message: string }> {
    const response = await this.api.post(`${CONNECTIONS_API_BASE}/test-config`, connection);
    return response.data;
  }

  async getUsers(query: AdminUserListQuery = {}): Promise<AdminUserListResponse> {
    const params = new URLSearchParams();
    if (query.q) params.set("q", query.q);
    for (const role of query.roles ?? []) params.append("role", role);
    for (const state of query.states ?? []) params.append("state", state);
    for (const authentication of query.authentication ?? []) params.append("auth", authentication);
    for (const oidcState of query.oidcStates ?? []) params.append("oidc_state", oidcState);
    for (const roleSource of query.roleSources ?? []) params.append("role_source", roleSource);
    if (query.expiration) params.set("expiration", query.expiration);
    if (query.sort) params.set("sort", query.sort);
    if (query.direction) params.set("direction", query.direction);
    if (query.page) params.set("page", String(query.page));
    if (query.pageSize) params.set("page_size", String(query.pageSize));

    const suffix = params.size > 0 ? `?${params.toString()}` : "";
    const response = await this.api.get<AdminUserListResponse>(`/admin/users${suffix}`);
    return response.data;
  }

  async getOidcConfiguration(): Promise<OidcAdminConfigurationRead> {
    const response = await this.api.get<OidcAdminConfigurationRead>("/admin/auth/oidc");
    return response.data;
  }

  async startOidcTest(candidate: OidcConfigurationCandidate): Promise<OidcTestStartResponse> {
    const response = await this.api.post<OidcTestStartResponse>("/admin/auth/oidc/test", candidate);
    return response.data;
  }

  async getOidcTestResult(flowId: string, reviewedPolicy?: OidcReviewedPolicy): Promise<OidcTestedIdentity> {
    const response = await this.api.post<OidcTestedIdentity>(`/admin/auth/oidc/test-flows/${flowId}/preview`, {
      reviewed_policy: reviewedPolicy,
    });
    return response.data;
  }

  async cancelOidcTestFlow(flowId: string): Promise<void> {
    await this.api.delete(`/admin/auth/oidc/test-flows/${flowId}`);
  }

  async finalizeOidcConfiguration(
    flowId: string,
    reviewedPolicy: OidcReviewedPolicy,
    replacementMappings: Array<{ target_user_id: string; expected_username: string }>,
    expectedIdentityMappingRevision: number | null,
    omittedAccountAcknowledgements: string[]
  ): Promise<OidcFinalizeResponse> {
    const response = await this.api.post<OidcFinalizeResponse>(
      "/admin/auth/oidc/finalize",
      {
        flow_id: flowId,
        reviewed_policy: reviewedPolicy,
        replacement_mappings: replacementMappings,
        expected_identity_mapping_revision: expectedIdentityMappingRevision,
        omitted_account_acknowledgements: omittedAccountAcknowledgements,
      },
      {
        timeout: OIDC_FINALIZATION_REQUEST_TIMEOUT_MS,
      }
    );
    return response.data;
  }

  async setPasswordOnlyAuthentication(
    expectedConfigurationRevision: number,
    expectedActivePasswordlessUserCount: number,
    acknowledgePasswordlessAccountLoss: boolean
  ): Promise<OidcFinalizeResponse> {
    const response = await this.api.post<OidcFinalizeResponse>("/admin/auth/password-only", {
      expected_configuration_revision: expectedConfigurationRevision,
      expected_active_passwordless_user_count: expectedActivePasswordlessUserCount,
      acknowledge_passwordless_account_loss: acknowledgePasswordlessAccountLoss,
    });
    return response.data;
  }

  async activateAuthenticationMode(
    mode: Exclude<AuthenticationMode, "oidc_or_password" | "oidc_only">,
    acknowledgeNoAuthentication = false
  ): Promise<AuthenticationModeActivationResponse> {
    const response = await this.api.post<AuthenticationModeActivationResponse>("/admin/auth/mode", {
      mode,
      acknowledge_no_authentication: acknowledgeNoAuthentication,
    });
    return response.data;
  }

  async putPendingOidcMappings(
    expectedIdentityMappingRevision: number,
    mappings: Array<{ target_user_id: string; expected_username: string }>
  ): Promise<OidcMappingMutationResponse> {
    const response = await this.api.put<OidcMappingMutationResponse>("/admin/auth/oidc/mappings/pending", {
      expected_identity_mapping_revision: expectedIdentityMappingRevision,
      mappings,
    });
    return response.data;
  }

  async cancelPendingOidcMapping(userId: string, expectedIdentityMappingRevision: number): Promise<OidcMappingMutationResponse> {
    const response = await this.api.delete<OidcMappingMutationResponse>(`/admin/auth/oidc/mappings/${userId}/pending`, {
      params: { expected_identity_mapping_revision: expectedIdentityMappingRevision },
    });
    return response.data;
  }

  async changeOidcIdentity(
    userId: string,
    expectedIdentityMappingRevision: number,
    expectedUsername: string
  ): Promise<OidcMappingMutationResponse> {
    const response = await this.api.post<OidcMappingMutationResponse>(`/admin/auth/oidc/mappings/${userId}/change`, {
      expected_identity_mapping_revision: expectedIdentityMappingRevision,
      expected_username: expectedUsername,
    });
    return response.data;
  }

  async moveOidcIdentity(
    identityId: string,
    expectedIdentityMappingRevision: number,
    targetUserId: string
  ): Promise<OidcMappingMutationResponse> {
    const response = await this.api.post<OidcMappingMutationResponse>(`/admin/auth/oidc/mappings/${identityId}/move`, {
      expected_identity_mapping_revision: expectedIdentityMappingRevision,
      target_user_id: targetUserId,
    });
    return response.data;
  }

  async detachOidcIdentity(userId: string, expectedIdentityMappingRevision: number): Promise<OidcMappingMutationResponse> {
    const response = await this.api.delete<OidcMappingMutationResponse>(`/admin/auth/oidc/mappings/${userId}`, {
      params: { expected_identity_mapping_revision: expectedIdentityMappingRevision },
    });
    return response.data;
  }

  async createUser(user: AdminUserCreateInput): Promise<AdminUserCreateResult> {
    const response = await this.api.post<AdminUserCreateResult>("/admin/users", user);
    return response.data;
  }

  async updateUser(userId: string, user: AdminUserUpdateInput): Promise<AdminUser> {
    const response = await this.api.patch<AdminUser>(`/admin/users/${userId}`, user);
    return response.data;
  }

  async resetUserPassword(userId: string, payload: AdminUserPasswordResetInput): Promise<AdminUserPasswordResetResult> {
    const response = await this.api.post<AdminUserPasswordResetResult>(`/admin/users/${userId}/reset-password`, payload);
    return response.data;
  }

  async deleteUser(userId: string): Promise<void> {
    await this.api.delete(`/admin/users/${userId}`);
  }

  async getAdvancedSettings(): Promise<AdvancedSystemSettings> {
    const response = await this.api.get<AdvancedSystemSettings>("/admin/settings/advanced");
    return response.data;
  }

  async getDirectoryIndexSettings(scope: DirectoryIndexPolicyScope): Promise<DirectoryIndexSettings> {
    const response = await this.api.get<DirectoryIndexSettings>(`/admin/settings/directory-index/${scope}`);
    return response.data;
  }

  async getFilesystemSearchSettings(): Promise<FilesystemSearchSettings> {
    return (await this.api.get<FilesystemSearchSettings>("/admin/settings/filesystem-search")).data;
  }

  async updateFilesystemSearchSettings(
    payload: FilesystemSearchSettingUpdate,
    options?: { signal?: AbortSignal }
  ): Promise<FilesystemSearchSettingUpdate> {
    const result = (await this.api.put<FilesystemSearchSettingUpdate>("/admin/settings/filesystem-search", payload, options)).data;
    notifyCompanionSettingsChanged();
    return result;
  }

  async getNativeEditSettings(): Promise<NativeEditSettings> {
    return (await this.api.get<NativeEditSettings>("/admin/settings/native-edit")).data;
  }

  async updateNativeEditSettings(payload: NativeEditSettingUpdate, options?: { signal?: AbortSignal }): Promise<NativeEditSettingUpdate> {
    const result = (await this.api.put<NativeEditSettingUpdate>("/admin/settings/native-edit", payload, options)).data;
    notifyCompanionSettingsChanged();
    return result;
  }

  async getCompanionSettingsMetadata(options?: {
    signal?: AbortSignal;
    params?: {
      browser_language: string;
      browser_regional_locale: string;
      include_filesystem_search?: boolean;
      include_native_edit?: boolean;
    };
  }): Promise<CompanionSettingsMetadata> {
    return (await this.api.get<CompanionSettingsMetadata>("/admin/settings/companion", options)).data;
  }

  async issueCompanionSettingsGrant(
    binding: CompanionSettingsGrantBinding,
    options?: {
      signal?: AbortSignal;
      params?: {
        browser_language: string;
        browser_regional_locale: string;
        include_filesystem_search?: boolean;
        include_native_edit?: boolean;
      };
    }
  ): Promise<CompanionSettingsGrant> {
    return (await this.api.post<CompanionSettingsGrant>("/admin/settings/companion/grants", binding, options)).data;
  }

  async updateDirectoryIndexSettings(
    scope: DirectoryIndexPolicyScope,
    payload: DirectoryIndexSettingUpdate,
    options?: { signal?: AbortSignal }
  ): Promise<DirectoryIndexSettingUpdate> {
    const response = await this.api.put<DirectoryIndexSettingUpdate>(`/admin/settings/directory-index/${scope}`, payload, options);
    if (scope === "companion") notifyCompanionSettingsChanged();
    return response.data;
  }

  async getAboutSettings(): Promise<AboutSettings> {
    const response = await this.api.get<AboutSettings>("/admin/settings/about");
    return response.data;
  }

  async getPublicSupportReport(): Promise<PublicSupportReport> {
    const response = await this.api.get<PublicSupportReport>("/admin/settings/support-report");
    return response.data;
  }

  async getCompanionDownloads(): Promise<CompanionDownloadMetadata> {
    const response = await this.api.get<CompanionDownloadMetadata>("/companion/downloads");
    return response.data;
  }

  async updateAdvancedSettings(
    payload: AdvancedSystemSettingsUpdate,
    options?: { signal?: AbortSignal }
  ): Promise<AdvancedSystemSettingsUpdate> {
    const response = options
      ? await this.api.put<AdvancedSystemSettingsUpdate>("/admin/settings/advanced", payload, options)
      : await this.api.put<AdvancedSystemSettingsUpdate>("/admin/settings/advanced", payload);
    return response.data;
  }

  async getFileSearchSettings(): Promise<FileSearchSettingsRead> {
    const response = await this.api.get<FileSearchSettingsRead>("/admin/settings/file-search");
    return response.data;
  }

  async updateFileSearchSettings(payload: FileSearchSettingsUpdate, options?: { signal?: AbortSignal }): Promise<FileSearchSettingsUpdate> {
    const response = options
      ? await this.api.put<FileSearchSettingsUpdate>("/admin/settings/file-search", payload, options)
      : await this.api.put<FileSearchSettingsUpdate>("/admin/settings/file-search", payload);
    return response.data;
  }

  // Recent-file history is server-owned metadata, including for local-drive files.
  async recordRecentFile(connectionId: string, path: string): Promise<RecentFile | null> {
    const response = await this.api.post<RecentFile | null>("/browse/recent-files", {
      connection_id: connectionId,
      path,
      is_regular_file: true,
    });
    return response.data;
  }

  async searchRecentFiles(
    query: string,
    limit: number,
    signal?: AbortSignal,
    options?: HistorySearchOptions
  ): Promise<RecentFileSearchResponse> {
    const response = await this.api.get<RecentFileSearchResponse>("/browse/recent-files", {
      params: {
        q: query,
        limit,
        ...(options?.connectionId ? { connection_id: options.connectionId } : {}),
        ...quickNavigationScopeParams(options?.scope),
      },
      signal,
    });
    return response.data;
  }

  async validateRecentFileTarget(recordId: string): Promise<FileInfo> {
    const response = await this.api.get<FileInfo>(`/browse/recent-files/${recordId}/target`);
    return response.data;
  }

  async removeRecentFile(recordId: string): Promise<void> {
    await this.api.delete(`/browse/recent-files/${recordId}`);
  }

  async clearRecentFiles(): Promise<number> {
    const response = await this.api.delete<{ deleted_count: number }>("/browse/recent-files");
    return response.data.deleted_count;
  }

  async recordRecentDirectory(connectionId: string, path: string): Promise<RecentDirectory | null> {
    const response = await this.api.post<RecentDirectory | null>("/browse/recent-directories", {
      connection_id: connectionId,
      path,
      is_directory: true,
    });
    return response.data;
  }

  async searchRecentDirectories(
    query: string,
    limit: number,
    signal?: AbortSignal,
    options?: HistorySearchOptions
  ): Promise<RecentDirectorySearchResponse> {
    const response = await this.api.get<RecentDirectorySearchResponse>("/browse/recent-directories", {
      params: {
        q: query,
        limit,
        ...(options?.connectionId ? { connection_id: options.connectionId } : {}),
        ...quickNavigationScopeParams(options?.scope),
      },
      signal,
    });
    return response.data;
  }

  async removeRecentDirectory(recordId: string): Promise<void> {
    await this.api.delete(`/browse/recent-directories/${recordId}`);
  }

  async clearRecentDirectories(): Promise<number> {
    const response = await this.api.delete<{ deleted_count: number }>("/browse/recent-directories");
    return response.data.deleted_count;
  }

  async getSmbSettings(): Promise<SmbSettings> {
    const response = await this.api.get<SmbSettings>("/admin/settings/smb");
    return response.data;
  }

  async updateSmbSettings(payload: SmbSettingsUpdate, options?: { signal?: AbortSignal }): Promise<SmbSettingsUpdate> {
    const response = options
      ? await this.api.put<SmbSettingsUpdate>("/admin/settings/smb", payload, options)
      : await this.api.put<SmbSettingsUpdate>("/admin/settings/smb", payload);
    return response.data;
  }

  async getNetworkSettings(): Promise<NetworkSettings> {
    const response = await this.api.get<NetworkSettings>("/admin/settings/network");
    return response.data;
  }

  async updateNetworkSettings(payload: NetworkSettingsUpdate, options?: { signal?: AbortSignal }): Promise<NetworkSettingsUpdate> {
    const response = options
      ? await this.api.put<NetworkSettingsUpdate>("/admin/settings/network", payload, options)
      : await this.api.put<NetworkSettingsUpdate>("/admin/settings/network", payload);
    return response.data;
  }

  async getHealthMonitoringSettings(options?: { signal?: AbortSignal }): Promise<HealthMonitoringSettings> {
    const response = options
      ? await this.api.get<HealthMonitoringSettings>("/admin/settings/health-monitoring", options)
      : await this.api.get<HealthMonitoringSettings>("/admin/settings/health-monitoring");
    return response.data;
  }

  async updateHealthMonitoringSettings(
    payload: HealthMonitoringSettingsUpdate,
    options?: { signal?: AbortSignal }
  ): Promise<HealthMonitoringSettingsUpdate> {
    const response = options
      ? await this.api.put<HealthMonitoringSettingsUpdate>("/admin/settings/health-monitoring", payload, options)
      : await this.api.put<HealthMonitoringSettingsUpdate>("/admin/settings/health-monitoring", payload);
    return response.data;
  }

  async getHealthMonitoringClientPolicy(options?: { signal?: AbortSignal }): Promise<HealthMonitoringClientPolicy> {
    const response = await this.api.get<HealthMonitoringClientPolicy>("/health-monitoring/policy", {
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return response.data;
  }

  async getHealthMonitoringSnapshot(
    connectionIds: readonly string[],
    options?: { signal?: AbortSignal }
  ): Promise<HealthMonitoringSnapshot> {
    const params = new URLSearchParams();
    for (const id of connectionIds.slice(0, 2)) {
      params.append("connection_id", id);
    }
    const response = await this.api.get<HealthMonitoringSnapshot>("/health-monitoring/snapshot", {
      params,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return response.data;
  }

  // Browse endpoints
  async listDirectory(
    connectionId: string,
    path: string = "",
    options?: StorageDispatchOptions & { timeoutMs?: number }
  ): Promise<DirectoryListing> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<DirectoryListing>(`/browse/${segment}/list`, {
      ...extraConfig,
      params: { path },
      timeout: options?.timeoutMs ?? DIRECTORY_LIST_REQUEST_TIMEOUT_MS,
      ...bindStorageDispatch(options),
    });
    return response.data;
  }

  async listArchiveDirectory(
    connectionId: string,
    archivePath: string,
    virtualPath = "",
    options?: { cursor?: string; pageSize?: number; signal?: AbortSignal }
  ): Promise<ArchiveDirectoryListing> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const path = isLocalDrive(connectionId) ? `/browse/${segment}/archive/v2/list` : "/archive/v2/inspection/directory";
    const response = await client.get<ArchiveDirectoryListing>(path, {
      ...extraConfig,
      params: {
        ...(isLocalDrive(connectionId) ? {} : { connection_id: connectionId }),
        contract_version: "v2",
        archive_path: archivePath,
        virtual_path: virtualPath,
        cursor: options?.cursor,
        page_size: options?.pageSize,
      },
      signal: options?.signal,
    });
    return response.data;
  }

  async getArchiveMember(
    connectionId: string,
    archivePath: string,
    memberPath: string,
    options: {
      download?: boolean;
      request?:
        | { kind: "raw" }
        | { kind: "text" }
        | { kind: "image"; viewportWidth?: number; viewportHeight?: number; noResizing?: boolean }
        | { kind: "pdf"; variant?: "normalized"; screenProfile?: { width: number; height: number; zoomPercent: number } };
      signal?: AbortSignal;
    } = {}
  ): Promise<Blob> {
    try {
      const segment = getBrowseSegment(connectionId);
      const { client, extraConfig } = await this.getClientConfig(connectionId);
      const localDrive = isLocalDrive(connectionId);
      const path = localDrive ? `/viewer/${segment}/archive/v2/member` : "/archive/v2/inspection/member";
      const response = await client.get<Blob>(path, {
        ...extraConfig,
        params: {
          ...(localDrive ? {} : { connection_id: connectionId }),
          contract_version: "v2",
          archive_path: archivePath,
          member_path: memberPath,
          download: options.download ?? false,
          ...(!localDrive ? { view_kind: options.request?.kind ?? "raw" } : {}),
          ...(!localDrive && options.request?.kind === "image"
            ? {
                viewport_width: getDevicePixelDimension(options.request.viewportWidth),
                viewport_height: getDevicePixelDimension(options.request.viewportHeight),
                no_resizing: options.request.noResizing ? 1 : undefined,
              }
            : {}),
          ...(!localDrive && options.request?.kind === "pdf"
            ? {
                pdf_variant: options.request.variant,
                screen_width: options.request.screenProfile?.width,
                screen_height: options.request.screenProfile?.height,
                screen_zoom_percent: options.request.screenProfile?.zoomPercent,
              }
            : {}),
        },
        responseType: "blob",
        signal: options.signal,
      });
      return response.data;
    } catch (error) {
      if (axios.isAxiosError(error) && error.response?.data instanceof Blob) {
        try {
          const data = JSON.parse(await error.response.data.text());
          throw { ...error, response: { ...error.response, data } };
        } catch (parseError) {
          if (!(parseError instanceof SyntaxError)) {
            throw parseError;
          }
        }
      }
      throw error;
    }
  }

  async startLocalArchiveExtraction(
    connectionId: string,
    archivePath: string,
    destinationPath: string,
    selectedMemberPaths?: string[],
    destinationConnectionId?: string,
    memberBasePath?: string
  ): Promise<LocalArchiveExecution> {
    return this.startLocalArchiveExecution(connectionId, {
      kind: "extract",
      contract_version: "v2",
      archive_path: archivePath,
      destination_path: destinationPath,
      ...(selectedMemberPaths ? { selected_member_paths: selectedMemberPaths } : {}),
      ...(memberBasePath ? { member_base_path: memberBasePath } : {}),
      ...(destinationConnectionId && destinationConnectionId !== connectionId
        ? { destination_drive: getBrowseSegment(destinationConnectionId) }
        : {}),
    });
  }

  async startLocalArchiveCreation(connectionId: string, sourcePaths: string[], targetPath: string): Promise<LocalArchiveExecution> {
    return this.startLocalArchiveExecution(connectionId, {
      kind: "create",
      contract_version: "v2",
      source_paths: sourcePaths,
      target_path: targetPath,
    });
  }

  private async startLocalArchiveExecution(
    connectionId: string,
    body:
      | {
          kind: "extract";
          contract_version: "v2";
          archive_path: string;
          destination_path: string;
          selected_member_paths?: string[];
          member_base_path?: string;
          destination_drive?: string;
        }
      | { kind: "create"; contract_version: "v2"; source_paths: string[]; target_path: string }
  ): Promise<LocalArchiveExecution> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post<LocalArchiveExecution>(`/browse/${segment}/archive/v2/executions`, body, extraConfig);
    return response.data;
  }

  async getLocalArchiveExtraction(connectionId: string, executionId: string): Promise<LocalArchiveExecution> {
    return this.getLocalArchiveExecution(connectionId, executionId);
  }

  async getLocalArchiveExecution(connectionId: string, executionId: string): Promise<LocalArchiveExecution> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<LocalArchiveExecution>(
      `/browse/${segment}/archive/v2/executions/${encodeURIComponent(executionId)}`,
      extraConfig
    );
    return response.data;
  }

  async cancelLocalArchiveExtraction(connectionId: string, executionId: string, expectedRevision: number): Promise<LocalArchiveExecution> {
    return this.cancelLocalArchiveExecution(connectionId, executionId, expectedRevision);
  }

  async cancelLocalArchiveExecution(connectionId: string, executionId: string, expectedRevision: number): Promise<LocalArchiveExecution> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post<LocalArchiveExecution>(
      `/browse/${segment}/archive/v2/executions/${encodeURIComponent(executionId)}/cancellation`,
      { contract_version: "v2", expected_revision: expectedRevision },
      extraConfig
    );
    return response.data;
  }

  async decideLocalArchiveExecution(
    connectionId: string,
    executionId: string,
    expectedRevision: number,
    sourceSessionId: string,
    deliverySequence: number,
    decisionRevision: number,
    memberPath: string,
    action: "skip" | "skip_all" | "replace" | "replace_all" | "replace_older" | "rename" | "retry" | "ignore",
    targetPath?: string
  ): Promise<LocalArchiveExecution> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post<LocalArchiveExecution>(
      `/browse/${segment}/archive/v2/executions/${encodeURIComponent(executionId)}/decision`,
      {
        contract_version: "v2",
        expected_revision: expectedRevision,
        source_session_id: sourceSessionId,
        delivery_sequence: deliverySequence,
        decision_revision: decisionRevision,
        member_path: memberPath,
        action,
        target_path: targetPath,
      },
      extraConfig
    );
    return response.data;
  }

  async cancelLocalArchiveExecutionWithRevisionRetry(
    connectionId: string,
    executionId: string,
    expectedRevision: number
  ): Promise<LocalArchiveExecution> {
    let execution = { execution_id: executionId, revision: expectedRevision };
    for (let attempt = 0; attempt < LOCAL_ARCHIVE_CANCELLATION_MAX_REVISION_RETRIES; attempt += 1) {
      try {
        return await this.cancelLocalArchiveExecution(connectionId, execution.execution_id, execution.revision);
      } catch (error) {
        if (!isLocalArchiveStaleRevisionError(error) || attempt + 1 === LOCAL_ARCHIVE_CANCELLATION_MAX_REVISION_RETRIES) {
          throw error;
        }
        const latest = await this.getLocalArchiveExecution(connectionId, execution.execution_id);
        if (isLocalArchiveExecutionTerminal(latest)) {
          return latest;
        }
        execution = latest;
      }
    }
    throw new Error("Local archive execution changed too frequently to cancel");
  }

  async waitForLocalArchiveExecution(
    connectionId: string,
    executionId: string,
    onUpdate?: (execution: LocalArchiveExecution) => void
  ): Promise<LocalArchiveExecution> {
    let execution = await this.getLocalArchiveExecution(connectionId, executionId);
    onUpdate?.(execution);
    while (!isLocalArchiveExecutionTerminal(execution) && execution.phase !== "awaiting_user_decision") {
      await new Promise<void>((resolve) => window.setTimeout(resolve, LOCAL_ARCHIVE_EXECUTION_POLL_INTERVAL_MS));
      execution = await this.getLocalArchiveExecution(connectionId, executionId);
      onUpdate?.(execution);
    }
    return execution;
  }

  async extractLocalArchiveToSmb(connectionId: string, archivePath: string, operationId: string): Promise<ArchiveRelayExtractionResponse> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post(
      `/browse/${segment}/archive/v2/relay/extraction`,
      {
        contract_version: "v2",
        archive_path: archivePath,
        operation_id: operationId,
      },
      this.authenticatedArchiveRelayConfig(extraConfig)
    );
    return response.data;
  }

  async decideLocalArchiveRelayExtraction(
    connectionId: string,
    operationId: string,
    sourceSessionId: string,
    deliverySequence: number,
    decisionRevision: number,
    action: ArchiveExtractionDecisionAction,
    memberPath: string,
    targetPath?: string
  ): Promise<ArchiveRelayExtractionResponse> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post(
      `/browse/${segment}/archive/v2/relay/extraction/${operationId}/decision`,
      {
        source_session_id: sourceSessionId,
        delivery_sequence: deliverySequence,
        decision_revision: decisionRevision,
        action,
        member_path: memberPath,
        target_path: targetPath,
      },
      extraConfig
    );
    return response.data;
  }

  async getLocalArchiveRelayExtractionStatus(connectionId: string, operationId: string): Promise<LocalArchiveRelayExtractionStatus> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get(`/browse/${segment}/archive/v2/relay/extraction/${operationId}/status`, extraConfig);
    return response.data;
  }

  async extractSmbArchiveToLocal(
    destinationConnectionId: string,
    destinationPath: string,
    operationId: string
  ): Promise<ArchiveRelayExtractionResponse> {
    const segment = getBrowseSegment(destinationConnectionId);
    const { client, extraConfig } = await this.getClientConfig(destinationConnectionId);
    const response = await client.post(
      `/browse/${segment}/archive/v2/relay/extraction`,
      {
        contract_version: "v2",
        destination_path: destinationPath,
        operation_id: operationId,
      },
      this.authenticatedArchiveRelayConfig(extraConfig)
    );
    return response.data;
  }

  async createSmbArchiveToLocal(
    destinationConnectionId: string,
    targetPath: string,
    operationId: string,
    operationToken: string
  ): Promise<{ files_created: number; directories_created: number; source_bytes: number }> {
    const segment = getBrowseSegment(destinationConnectionId);
    const { client, extraConfig } = await this.getClientConfig(destinationConnectionId);
    const response = await client.post(
      `/browse/${segment}/archive/v2/relay/creation`,
      {
        contract_version: "v2",
        target_path: targetPath,
        server_url: getSambeeServerUrl(this.api.defaults.baseURL),
        operation_id: operationId,
        operation_token: operationToken,
      },
      extraConfig
    );
    return response.data;
  }

  async createLocalArchiveToSmb(
    sourceConnectionId: string,
    sourcePaths: string[],
    targetPath: string,
    operationId: string,
    operationToken: string
  ): Promise<{ files_created: number; directories_created: number; source_bytes: number }> {
    const segment = getBrowseSegment(sourceConnectionId);
    const { client, extraConfig } = await this.getClientConfig(sourceConnectionId);
    const response = await client.post(
      `/browse/${segment}/archive/v2/relay/creation`,
      {
        contract_version: "v2",
        source_paths: sourcePaths,
        target_path: targetPath,
        server_url: getSambeeServerUrl(this.api.defaults.baseURL),
        operation_id: operationId,
        operation_token: operationToken,
      },
      extraConfig
    );
    return response.data;
  }

  async prepareArchiveOperation(payload: ArchiveOperationPrepare): Promise<ArchiveOperation> {
    const response = await this.api.post<ArchiveOperation>("/archive/v2/operations", payload);
    return response.data;
  }

  async getArchiveOperation(operationId: string): Promise<ArchiveOperation> {
    const response = await this.api.get<ArchiveOperation>(`/archive/v2/operations/${operationId}`);
    return response.data;
  }

  async listArchiveOperations(activeOnly = false): Promise<ArchiveOperation[]> {
    const response = await this.api.get<ArchiveOperation[]>("/archive/v2/operations", { params: { active_only: activeOnly } });
    return response.data;
  }

  async getArchiveCompanionSession(operationId: string): Promise<ArchiveCompanionSession> {
    const response = await this.api.post<ArchiveCompanionSession>(`/archive/v2/operations/${operationId}/companion-session`);
    return response.data;
  }

  async transitionArchiveOperation(
    operationId: string,
    expectedPhase: ArchiveOperationPhase,
    nextPhase: ArchiveOperationPhase
  ): Promise<ArchiveOperation> {
    const response = await this.api.post<ArchiveOperation>(`/archive/v2/operations/${operationId}/phase`, {
      expected_phase: expectedPhase,
      next_phase: nextPhase,
    });
    return response.data;
  }

  async executeArchiveCreation(operationId: string): Promise<ArchiveOperation> {
    const response = await this.api.post<ArchiveOperation>(`/archive/v2/operations/${operationId}/creation/begin`);
    return response.data;
  }

  async executeArchiveExtraction(operationId: string): Promise<ArchiveOperation> {
    const response = await this.api.post<ArchiveOperation>(`/archive/v2/operations/${operationId}/extraction/begin`);
    return response.data;
  }

  async getArchiveLiveExtractionStatus(operationId: string): Promise<ArchiveLiveExtractionStatus> {
    const response = await this.api.get<ArchiveLiveExtractionStatus>(`/archive/v2/operations/${operationId}/extraction/live-status`);
    return response.data;
  }

  async decideArchiveExtraction(
    operationId: string,
    action: ArchiveExtractionDecisionAction,
    memberPath?: string,
    targetPath?: string,
    liveDecision?: { sourceSessionId: string; deliverySequence: number; decisionRevision: number }
  ): Promise<ArchiveOperation> {
    const response = await this.api.post<ArchiveOperation>(`/archive/v2/operations/${operationId}/extraction/decision`, {
      action,
      member_path: memberPath,
      target_path: targetPath,
      source_session_id: liveDecision?.sourceSessionId,
      delivery_sequence: liveDecision?.deliverySequence,
      decision_revision: liveDecision?.decisionRevision,
    });
    return response.data;
  }

  async cancelArchiveOperation(operationId: string): Promise<ArchiveOperation> {
    const response = await this.api.post<ArchiveOperation>(`/archive/v2/operations/${operationId}/cancel`);
    return response.data;
  }

  async getFileInfo(
    connectionId: string,
    path: string,
    options: StorageDispatchOptions & { transfer?: TransferRequestContext; skipAuthRecovery?: boolean } = {}
  ): Promise<FileInfo> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const { transfer, signal } = options;
    if (transfer) assertTransferDispatch(transfer.epoch, signal, transfer.credentials);
    const requestConfig: TransferRequestConfig = {
      ...extraConfig,
      params: { path },
      ...bindStorageDispatch(options),
      ...(transfer?.credentials ? { _fixedRequestCredentials: transfer.credentials } : {}),
      ...(transfer ? { _transferEpoch: transfer.epoch } : {}),
      ...(options.skipAuthRecovery ? { _skipAuthRecovery: true } : {}),
    };
    const request = client.get<FileInfo>(`/browse/${segment}/info`, requestConfig);
    const response = await (transfer ? raceWithAbortSignal(request, signal) : request);
    return response.data;
  }

  /** Resolve a local entry to its canonical drive-relative activation target. */
  async resolveLocalActivation(connectionId: string, path: string): Promise<LocalActivationResolution> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<LocalActivationResolution>(`/browse/${segment}/resolve-activation`, {
      ...extraConfig,
      params: { path },
    });
    return response.data;
  }

  /** Resolve display-safe target metadata for link sources in a local directory. */
  async listLocalLinkTargets(connectionId: string, path: string, options?: { signal?: AbortSignal }): Promise<LocalLinkTargetListing> {
    if (!isLocalDrive(connectionId)) {
      throw new Error("Link target metadata is only available for local drives");
    }

    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<LocalLinkTargetListing>(`/browse/${segment}/link-targets`, {
      ...extraConfig,
      params: { path },
      timeout: LOCAL_LINK_TARGET_REQUEST_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return response.data;
  }

  /**
   * Search for directories across an entire connection.
   * Returns matching directory paths from the server-side cache.
   */
  async searchDirectories(connectionId: string, query: string, options?: DirectorySearchOptions): Promise<DirectorySearchResult> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<DirectorySearchResult>(`/browse/${segment}/directories`, {
      ...extraConfig,
      params: {
        q: query,
        include_dot_directories: options?.includeDotDirectories ?? false,
        ...(options?.includeIssueDetails ? { include_issue_details: true } : {}),
        ...quickNavigationScopeParams(options?.scope),
      },
      signal: options?.signal,
    });
    return response.data;
  }

  async getDirectorySearchStatus(connectionId: string, options: { signal: AbortSignal }): Promise<DirectorySearchStatus> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<DirectorySearchStatus>(`/browse/${segment}/directories/status`, {
      ...extraConfig,
      signal: options.signal,
    });
    return response.data;
  }

  /**
   * Delete a file or directory.
   */
  async deleteItem(connectionId: string, path: string): Promise<void> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.delete(`/browse/${segment}/item`, {
      ...extraConfig,
      params: { path },
    });
  }

  async removeFile(connectionId: string, path: string): Promise<void> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.delete(`/browse/${segment}/file`, { ...extraConfig, params: { path } });
  }

  /** Remove a directory only when it contains no entries. */
  async removeEmptyDirectory(connectionId: string, path: string, options?: StorageDispatchOptions): Promise<void> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.delete(`/browse/${segment}/empty-directory`, {
      ...extraConfig,
      params: { path },
      ...bindStorageDispatch(options),
    });
  }

  /**
   * Rename a file or directory.
   *
   * Returns the updated FileInfo for the renamed item.
   */
  async renameItem(connectionId: string, path: string, newName: string): Promise<FileInfo> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post<FileInfo>(
      `/browse/${segment}/rename`,
      {
        path,
        new_name: newName,
      },
      extraConfig
    );
    return response.data;
  }

  /**
   * Create a new file or directory.
   *
   * Returns the FileInfo for the newly created item.
   */
  async createItem(
    connectionId: string,
    parentPath: string,
    name: string,
    type: "file" | "directory",
    options?: StorageDispatchOptions
  ): Promise<FileInfo> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post<FileInfo>(
      `/browse/${segment}/create`,
      {
        parent_path: parentPath,
        name,
        type,
      },
      { ...extraConfig, ...bindStorageDispatch(options) }
    );
    return response.data;
  }

  /**
   * Copy a file or directory to a new location.
   *
   * When ``destConnectionId`` is provided and differs from ``connectionId``,
   * a same-owner cross-connection copy is performed. Different provider kinds
   * are streamed through the active browser relay.
   */
  async copyItem(
    connectionId: string,
    sourcePath: string,
    destPath: string,
    idempotencyKey: string,
    destConnectionId?: string,
    targetResolutionPolicy: TargetResolutionPolicy = "ask",
    options: StorageDispatchOptions & Pick<CrossBackendTransferOptions, "transferAttemptId"> = {}
  ): Promise<ContentTransferResult> {
    if (destConnectionId && this.isCrossBackendTransfer(connectionId, destConnectionId)) {
      return this.transferAcrossBackends("copy", connectionId, sourcePath, destConnectionId, destPath, targetResolutionPolicy, options);
    }
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const transferAttemptId = options.transferAttemptId ?? randomUuid();
    return this.postTransfer(
      client,
      `/browse/${segment}/copy`,
      {
        source_path: sourcePath,
        dest_path: destPath,
        dest_connection_id: destConnectionId,
        target_resolution_policy: targetResolutionPolicy,
        idempotency_key: idempotencyKey,
        transfer_attempt_id: transferAttemptId,
      },
      { ...extraConfig, ...bindStorageDispatch(options) },
      () => this.cancelTransferAttempt(client, segment, transferAttemptId, { ...extraConfig, _requestSessionEpoch: options.sessionEpoch })
    );
  }

  /** Move a file or directory through its owning provider. */
  async moveItem(
    connectionId: string,
    sourcePath: string,
    destPath: string,
    idempotencyKey: string,
    destConnectionId?: string,
    targetResolutionPolicy: TargetResolutionPolicy = "ask",
    options: StorageDispatchOptions & Pick<CrossBackendTransferOptions, "transferAttemptId"> = {}
  ): Promise<ContentTransferResult> {
    if (destConnectionId && this.isCrossBackendTransfer(connectionId, destConnectionId)) {
      return this.transferAcrossBackends("move", connectionId, sourcePath, destConnectionId, destPath, targetResolutionPolicy, options);
    }
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const transferAttemptId = options.transferAttemptId ?? randomUuid();
    return this.postTransfer(
      client,
      `/browse/${segment}/move`,
      {
        source_path: sourcePath,
        dest_path: destPath,
        dest_connection_id: destConnectionId,
        target_resolution_policy: targetResolutionPolicy,
        idempotency_key: idempotencyKey,
        transfer_attempt_id: transferAttemptId,
      },
      { ...extraConfig, ...bindStorageDispatch(options) },
      () => this.cancelTransferAttempt(client, segment, transferAttemptId, { ...extraConfig, _requestSessionEpoch: options.sessionEpoch })
    );
  }

  private logTransferFailure(timing: TransferTiming, phase: TransferPhase, category: TransferErrorCategory, timedOut = false): void {
    logger.warn(
      "Cross-backend transfer failed",
      {
        ...timing.summary(),
        phase,
        category,
        timedOut,
      },
      "file-browser"
    );
  }

  private logTransferCancellation(timing: TransferTiming, phase: TransferPhase, bytesSent: number): void {
    const summary = timing.summary();
    if (summary.elapsedMs >= TRANSFER_CANCEL_LOG_THRESHOLD_MS || bytesSent === 0) {
      logger.warn(
        "Cross-backend transfer cancelled",
        {
          ...summary,
          phase,
          bytesSent,
        },
        "file-browser"
      );
    }
  }

  private createFailedTransferResult(
    timing: TransferTiming,
    category: TransferErrorCategory,
    detail: string,
    phase: TransferPhase,
    retryable = false,
    timedOut = false
  ): ContentTransferResult {
    this.logTransferFailure(timing, phase, category, timedOut);
    return {
      status: "failed",
      replaced: false,
      effects: { source: "unchanged", destination: "unchanged" },
      error: { code: "transport", detail, category, retryable },
    };
  }

  private createCancelledTransferResult(timing: TransferTiming, phase: TransferPhase, bytesSent: number): ContentTransferResult {
    this.logTransferCancellation(timing, phase, bytesSent);
    return { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } };
  }

  private async getTransferCredentials(
    epoch: number,
    signal: AbortSignal | undefined,
    timing: TransferTiming
  ): Promise<RequestCredentials> {
    assertTransferDispatch(epoch, signal);
    const ready = getReadyRequestCredentials(epoch);
    if (ready) return ready;

    timing.enter(TRANSFER_PHASES.AUTH_REFRESH);
    const authTimed = createTimedSignal(signal, OIDC_REFRESH_REQUEST_TIMEOUT_MS);
    try {
      const credentials = await raceWithAbortSignal(getRequestCredentials(epoch, { signal: authTimed.signal }), authTimed.signal);
      assertTransferDispatch(epoch, signal, credentials);
      if (!credentials) {
        throw new TransferCredentialsError("Authentication is not ready. Sign in and try the transfer again.");
      }
      return credentials;
    } catch (error) {
      assertTransferDispatch(epoch, signal);
      if (error instanceof TransferCredentialsError) throw error;
      const retryable = authTimed.timedOut() || !(error instanceof AuthSessionError) || error.code === "transient";
      throw new TransferCredentialsError(
        retryable
          ? "Could not check authentication. Wait a moment and try the transfer again."
          : "Authentication failed. Sign in and try the transfer again.",
        retryable,
        authTimed.timedOut()
      );
    } finally {
      authTimed.dispose();
      timing.end();
    }
  }

  /**
   * Relay one regular file between different provider origins without reading
   * its bytes into browser memory. The destination endpoint owns staging and
   * exclusive publication; this coordinator owns no filesystem capability.
   */
  async transferAcrossBackends(
    kind: "copy" | "move",
    sourceConnectionId: string,
    sourcePath: string,
    destinationConnectionId: string,
    destinationPath: string,
    targetResolutionPolicy: TargetResolutionPolicy = "ask",
    options: CrossBackendTransferOptions = {}
  ): Promise<ContentTransferResult> {
    const sourceIsLocal = isLocalDrive(sourceConnectionId);
    const timing = new TransferTiming(sourceIsLocal ? "local-to-smb" : "smb-to-local");
    const epoch = options.sessionEpoch ?? authSession.getIdentity().epoch;

    if (options.signal?.aborted) {
      return this.createCancelledTransferResult(timing, TRANSFER_PHASES.SOURCE_INFO, 0);
    }

    let sourceInfo: FileInfo;
    let phase: TransferPhase = sourceIsLocal ? TRANSFER_PHASES.SOURCE_INFO : TRANSFER_PHASES.AUTH_REFRESH;
    let metadataTimed: TimedSignal | undefined;
    try {
      const credentials = sourceIsLocal ? null : await this.getTransferCredentials(epoch, options.signal, timing);
      phase = TRANSFER_PHASES.SOURCE_INFO;
      timing.enter(phase);
      metadataTimed = createTimedSignal(options.signal, TRANSFER_METADATA_TIMEOUT_MS);
      sourceInfo = await this.getFileInfo(sourceConnectionId, sourcePath, {
        signal: metadataTimed.signal,
        transfer: { epoch, credentials },
      });
      assertTransferDispatch(epoch, options.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        return this.createCancelledTransferResult(timing, phase, 0);
      }
      if (error instanceof TransferCredentialsError) {
        return this.createFailedTransferResult(timing, "auth_failed", error.message, phase, error.retryable, error.timedOut);
      }
      if (!sourceIsLocal && axios.isAxiosError(error) && error.response?.status === 401) {
        return this.createFailedTransferResult(timing, "auth_failed", "Authentication failed. Sign in and try the transfer again.", phase);
      }
      if (metadataTimed?.timedOut()) {
        return this.createFailedTransferResult(
          timing,
          "source_read_failed",
          "Transfer source timed out while reading the file. Check the source drive or connection and try again.",
          phase,
          true,
          true
        );
      }
      throw error;
    } finally {
      metadataTimed?.dispose();
      timing.end();
    }

    if (sourceInfo.type === "directory") {
      return {
        status: "failed",
        replaced: false,
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "unavailable", reason: "unsupported" },
      };
    }
    if (sourceInfo.type !== "file") {
      return {
        status: "failed",
        replaced: false,
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "unavailable", reason: "unsupported" },
      };
    }
    const sourceSize = sourceInfo.size;
    if (typeof sourceSize !== "number" || !Number.isSafeInteger(sourceSize) || sourceSize < 0) {
      return {
        status: "failed",
        replaced: false,
        effects: { source: "unchanged", destination: "unchanged" },
        error: { code: "unavailable", reason: "source_size_unknown" },
      };
    }

    const { result, sourceFingerprint } = await this.publishTransferOverWebSocket(
      timing,
      sourceConnectionId,
      sourcePath,
      sourceSize,
      sourceInfo,
      destinationConnectionId,
      destinationPath,
      targetResolutionPolicy,
      options,
      epoch
    );
    if (kind !== "move" || result.status !== "completed") {
      return result;
    }
    return this.removeVerifiedSourceFile(timing, sourceConnectionId, sourcePath, sourceFingerprint, result, options.signal, epoch);
  }

  async publishBrowserFile(
    file: File,
    destinationConnectionId: string,
    destinationPath: string,
    targetResolutionPolicy: TargetResolutionPolicy = "ask",
    options: CrossBackendTransferOptions = {}
  ): Promise<ContentTransferResult> {
    const epoch = options.sessionEpoch ?? authSession.getIdentity().epoch;
    authSession.assertCurrentEpoch(epoch);
    if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error("Invalid upload file size");
    if (!file.name || file.name === "." || file.name === ".." || /[/\\\0]/.test(file.name)) {
      throw new Error("Invalid upload filename");
    }
    const sourceInfo = {
      name: file.name,
      path: file.name,
      type: FileType.FILE,
      size: file.size,
      modified_at: new Date(file.lastModified).toISOString(),
      is_readable: true,
      is_hidden: file.name.startsWith("."),
    };
    const startedAt = performance.now();
    let sourceConsumedAt: number | null = null;
    try {
      const destinationUrl = `${getBaseUrl(destinationConnectionId)}/browse/${getBrowseSegment(destinationConnectionId)}/transfer-stream?path=${encodeURIComponent(destinationPath)}&target_resolution_policy=${encodeURIComponent(targetResolutionPolicy)}&expected_size=${file.size}&source_modified_at=${encodeURIComponent(sourceInfo.modified_at)}`;
      const headers = await this.getTransferFetchHeaders(destinationConnectionId, "POST", destinationUrl);
      if (options.signal?.aborted) {
        return { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } };
      }
      if (epoch !== authSession.getIdentity().epoch) {
        return {
          status: "failed",
          replaced: false,
          effects: { source: "unchanged", destination: "unchanged" },
          error: {
            code: "transport",
            category: "auth_failed",
            detail: "The sign-in session changed. Start the upload again.",
            retryable: false,
          },
        };
      }
      let sent = false;
      const response = await new Promise<Response | null>((resolve) => {
        const xhr = new XMLHttpRequest();
        const cleanup = () => {
          options.signal?.removeEventListener("abort", abort);
          xhr.upload.onprogress = null;
          xhr.upload.onload = null;
          xhr.onload = null;
          xhr.onerror = null;
          xhr.ontimeout = null;
          xhr.onabort = null;
        };
        const settle = (result: Response | null) => {
          cleanup();
          resolve(result);
        };
        const abort = () => xhr.abort();
        xhr.open("POST", destinationUrl);
        for (const [name, value] of Object.entries(headers)) xhr.setRequestHeader(name, String(value));
        xhr.setRequestHeader("Content-Type", "application/octet-stream");
        xhr.upload.onprogress = (event) => {
          if (event.lengthComputable) options.onProgress?.(event.loaded, file.size);
        };
        xhr.upload.onload = () => {
          sourceConsumedAt = performance.now();
          options.onUploadSent?.();
        };
        xhr.onload = () => settle(xhr.status ? new Response(xhr.responseText, { status: xhr.status, statusText: xhr.statusText }) : null);
        xhr.onerror = () => settle(null);
        xhr.ontimeout = () => settle(null);
        xhr.onabort = () => settle(null);
        options.signal?.addEventListener("abort", abort, { once: true });
        if (options.signal?.aborted) {
          cleanup();
          resolve(null);
          return;
        }
        sent = true;
        try {
          xhr.send(file);
        } catch {
          settle(null);
        }
      });
      if (!response) {
        return sent
          ? { status: "outcome_unknown", replaced: false, effects: { source: "unchanged", destination: "unknown" } }
          : { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } };
      }
      if (
        response.status === 401 &&
        !isLocalDrive(destinationConnectionId) &&
        !headers["Authorization"] &&
        epoch === authSession.getIdentity().epoch
      ) {
        invalidateAnonymousAuthPolicy();
      }
      return await this.resolveTransferResponse(response, destinationConnectionId, destinationPath, sourceInfo, epoch, options.signal);
    } finally {
      const finishedAt = performance.now();
      logger.debug(
        "Browser file upload timing",
        {
          bytes: file.size,
          totalMs: Math.round(finishedAt - startedAt),
          sourceConsumedMs: sourceConsumedAt === null ? null : Math.round(sourceConsumedAt - startedAt),
          responseAfterSourceConsumedMs: sourceConsumedAt === null ? null : Math.round(finishedAt - sourceConsumedAt),
        },
        "file-browser"
      );
    }
  }

  private async parseErrorResponse(
    response: Response,
    signal?: AbortSignal
  ): Promise<{ detail: unknown; code?: string; message?: string }> {
    const text = await raceWithAbortSignal(response.text(), signal).catch(() => "");
    let payload: unknown;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      payload = undefined;
    }
    const obj = payload && typeof payload === "object" ? (payload as Record<string, unknown>) : undefined;
    const detail = obj && "detail" in obj ? obj["detail"] : text || undefined;
    const nested = detail && typeof detail === "object" ? (detail as Record<string, unknown>) : undefined;
    const code = typeof obj?.["code"] === "string" ? obj["code"] : typeof nested?.["code"] === "string" ? nested["code"] : undefined;
    const message =
      typeof nested?.["message"] === "string"
        ? nested["message"]
        : typeof detail === "string"
          ? detail
          : typeof obj?.["message"] === "string"
            ? obj["message"]
            : response.statusText || undefined;
    return { detail, code, message };
  }

  private async publishTransferOverWebSocket(
    timing: TransferTiming,
    sourceConnectionId: string,
    sourcePath: string,
    expectedSize: number,
    sourceInfo: FileInfo,
    destinationConnectionId: string,
    destinationPath: string,
    targetResolutionPolicy: TargetResolutionPolicy,
    options: CrossBackendTransferOptions,
    epoch: number
  ): Promise<{ result: ContentTransferResult; sourceFingerprint: string | null }> {
    let phase: TransferPhase = TRANSFER_PHASES.TICKET;
    let bytesSent = 0;

    const failed = (
      category: TransferErrorCategory,
      detail: string,
      failedPhase: TransferPhase,
      retryable = false,
      timedOut = false
    ): { result: ContentTransferResult; sourceFingerprint: string | null } => ({
      sourceFingerprint: null,
      result: this.createFailedTransferResult(timing, category, detail, failedPhase, retryable, timedOut),
    });

    const authFailed = (error: TransferCredentialsError, failedPhase: TransferPhase = phase) =>
      failed("auth_failed", error.message, failedPhase, error.retryable, error.timedOut);

    const cancelled = (cancelPhase: TransferPhase = phase): { result: ContentTransferResult; sourceFingerprint: string | null } => ({
      sourceFingerprint: null,
      result: this.createCancelledTransferResult(timing, cancelPhase, bytesSent),
    });

    if (options.signal?.aborted) {
      return cancelled();
    }

    const destBaseUrl = getBaseUrl(destinationConnectionId);
    const destSegment = getBrowseSegment(destinationConnectionId);
    const ticketUrl = `${destBaseUrl}/browse/${destSegment}/transfer-ws/v1/ticket`;

    let ticketCredentials: RequestCredentials | null = null;
    if (!isLocalDrive(destinationConnectionId)) {
      try {
        ticketCredentials = await this.getTransferCredentials(epoch, options.signal, timing);
      } catch (error) {
        if (options.signal?.aborted) return cancelled(TRANSFER_PHASES.AUTH_REFRESH);
        if (error instanceof TransferCredentialsError) return authFailed(error, TRANSFER_PHASES.AUTH_REFRESH);
        throw error;
      }
    }

    timing.enter(phase);
    let ticketPayload: { ticket?: unknown; max_block_size?: unknown };
    const ticketTimed = createTimedSignal(options.signal, TRANSFER_TICKET_TIMEOUT_MS);
    try {
      let ticketResponse: Response;
      try {
        assertTransferDispatch(epoch, ticketTimed.signal, ticketCredentials);
        const headers = ticketCredentials
          ? this.getCredentialHeaders(ticketCredentials)
          : await raceWithAbortSignal(this.buildCompanionHeaders("POST", ticketUrl), ticketTimed.signal);
        if (options.signal?.aborted) return cancelled();
        if (ticketTimed.timedOut()) {
          return failed("connection_failed", "Transfer destination timed out while starting the transfer.", phase, true, true);
        }
        assertTransferDispatch(epoch, ticketTimed.signal, ticketCredentials);
        ticketResponse = await fetch(ticketUrl, { method: "POST", headers, signal: ticketTimed.signal });
      } catch (error) {
        if (options.signal?.aborted) return cancelled();
        if (error instanceof TransferCredentialsError) return authFailed(error);
        if (ticketTimed.timedOut()) {
          return failed("connection_failed", "Transfer destination timed out while starting the transfer.", phase, true, true);
        }
        return failed("connection_failed", "Could not connect to the transfer destination.", phase);
      }

      if (!ticketResponse.ok) {
        this.handleAnonymousTransferRejection(ticketResponse, ticketCredentials);
        const { detail, message } = await this.parseErrorResponse(ticketResponse, ticketTimed.signal);
        if (options.signal?.aborted) return cancelled();
        if (ticketTimed.timedOut()) {
          return failed("connection_failed", "Transfer destination timed out while starting the transfer.", phase, true, true);
        }
        const isOlderCompanion =
          isLocalDrive(destinationConnectionId) && ticketResponse.status === 404 && (detail === undefined || detail === "Not Found");
        if (isOlderCompanion) {
          logger.warn(
            "Cross-backend transfer destination requires Companion update",
            {
              ...timing.summary(),
              phase,
              category: "companion_update_required",
              timedOut: false,
            },
            "file-browser"
          );
          return {
            sourceFingerprint: null,
            result: {
              status: "failed",
              replaced: false,
              effects: { source: "unchanged", destination: "unchanged" },
              error: { code: "unavailable", reason: "companion-update-required" },
            },
          };
        }
        if (ticketResponse.status === 401) {
          return failed("auth_failed", message ?? "Authentication failed.", phase);
        }
        if (ticketResponse.status === 403) {
          return failed("permission_denied", message ?? "Write access to the destination was denied.", phase);
        }
        if (ticketResponse.status === 503) {
          return failed("destination_busy", message ?? "Too many active transfers on the destination.", phase, true);
        }
        return failed("destination_write_failed", message ?? `Transfer destination rejected request (${ticketResponse.status}).`, phase);
      }

      try {
        ticketPayload = (await raceWithAbortSignal(ticketResponse.json(), ticketTimed.signal)) as {
          ticket?: unknown;
          max_block_size?: unknown;
        };
      } catch {
        if (options.signal?.aborted) return cancelled();
        if (ticketTimed.timedOut()) {
          return failed("connection_failed", "Transfer destination timed out while starting the transfer.", phase, true, true);
        }
        return failed("protocol_error", "Transfer destination returned an invalid ticket response.", phase);
      }
    } finally {
      ticketTimed.dispose();
      timing.end();
    }

    if (typeof ticketPayload.ticket !== "string" || !ticketPayload.ticket) {
      return failed("protocol_error", "Transfer destination returned an empty transfer ticket.", phase);
    }

    if (options.signal?.aborted) return cancelled();
    try {
      assertTransferDispatch(epoch);
    } catch (error) {
      if (error instanceof TransferCredentialsError) return authFailed(error);
      throw error;
    }

    phase = TRANSFER_PHASES.WS_CONNECT;
    const wsUrl = buildTransferWebSocketUrl(destBaseUrl, destSegment, ticketPayload.ticket);
    timing.enter(phase);
    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";

    type SocketEvent =
      | { kind: "message"; data: Record<string, unknown> }
      | { kind: "protocol_error"; detail: string }
      | { kind: "closed"; code?: number }
      | { kind: "timeout" }
      | { kind: "aborted" };

    type OpenOutcome = "opened" | "failed" | "timeout" | "aborted";

    const incomingQueue: SocketEvent[] = [];
    let waiter: ((event: SocketEvent) => void) | null = null;
    let socketClosed = false;
    let opened = false;
    let finishSent = false;
    let sourceBlockTimer: number | null = null;
    let sourceBlockTimedOut = false;
    let disposeHeadersSignal: (() => void) | null = null;

    const pushEvent = (event: SocketEvent) => {
      if (waiter) {
        const resolve = waiter;
        waiter = null;
        resolve(event);
      } else {
        incomingQueue.push(event);
      }
    };

    const nextSocketEvent = (timeoutMs: number): Promise<SocketEvent> => {
      const queued = incomingQueue.shift();
      if (queued) return Promise.resolve(queued);
      if (socketClosed) return Promise.resolve({ kind: "closed" });
      return new Promise<SocketEvent>((resolve) => {
        const timer = window.setTimeout(() => {
          if (waiter === onEvent) {
            waiter = null;
            resolve({ kind: "timeout" });
          }
        }, timeoutMs);
        const onEvent = (event: SocketEvent) => {
          window.clearTimeout(timer);
          resolve(event);
        };
        waiter = onEvent;
      });
    };

    const closeSocketSafely = (sendCancel = false) => {
      try {
        if (sendCancel && ws.readyState === WebSocket.OPEN && !finishSent) {
          ws.send(JSON.stringify({ type: "cancel" }));
        }
      } catch {
        // Best-effort cancellation before closing.
      }
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      } catch {
        // Ignore close errors during teardown.
      }
    };

    const sourceAbortController = new AbortController();

    const clearSourceBlockTimer = () => {
      if (sourceBlockTimer !== null) {
        window.clearTimeout(sourceBlockTimer);
        sourceBlockTimer = null;
      }
    };

    const armSourceBlockTimer = (budgetMs: number) => {
      clearSourceBlockTimer();
      sourceBlockTimer = window.setTimeout(() => {
        sourceBlockTimer = null;
        sourceBlockTimedOut = true;
        sourceAbortController.abort(new DOMException("Transfer source timed out.", "AbortError"));
        closeSocketSafely(true);
      }, budgetMs);
    };

    let openSettled = false;
    let openTimer: number | null = null;
    let resolveOpen!: (outcome: OpenOutcome) => void;
    const clearOpenTimer = () => {
      if (openTimer !== null) {
        window.clearTimeout(openTimer);
        openTimer = null;
      }
    };
    const settleOpen = (outcome: OpenOutcome) => {
      if (openSettled) return;
      openSettled = true;
      clearOpenTimer();
      resolveOpen(outcome);
    };

    const openPromise = new Promise<OpenOutcome>((resolve) => {
      resolveOpen = resolve;
      openTimer = window.setTimeout(() => {
        openTimer = null;
        if (!opened && !openSettled) {
          settleOpen("timeout");
          closeSocketSafely(false);
        }
      }, TRANSFER_WS_CONNECT_TIMEOUT_MS);
      ws.onopen = () => {
        if (!openSettled) timing.end();
        opened = true;
        settleOpen("opened");
      };
      ws.onmessage = (event: MessageEvent) => {
        if (typeof event.data !== "string") {
          pushEvent({ kind: "protocol_error", detail: "Unexpected binary response from transfer destination." });
          return;
        }
        try {
          const parsed = JSON.parse(event.data) as unknown;
          if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            pushEvent({ kind: "protocol_error", detail: "Invalid control message from transfer destination." });
            return;
          }
          if ((parsed as Record<string, unknown>)["type"] === "result") {
            sourceAbortController.abort();
          }
          pushEvent({ kind: "message", data: parsed as Record<string, unknown> });
        } catch {
          pushEvent({ kind: "protocol_error", detail: "Malformed JSON message from transfer destination." });
        }
      };
      ws.onerror = () => {
        if (!opened) {
          socketClosed = true;
          settleOpen("failed");
        }
      };
      ws.onclose = (closeEvent: CloseEvent) => {
        socketClosed = true;
        if (!finishSent) {
          sourceAbortController.abort();
        }
        if (!opened) {
          settleOpen("failed");
        } else {
          pushEvent({ kind: "closed", code: closeEvent.code });
        }
      };
    });

    const onAbort = () => {
      clearSourceBlockTimer();
      sourceAbortController.abort();
      if (!opened) {
        settleOpen("aborted");
      }
      if (!finishSent) {
        pushEvent({ kind: "aborted" });
        closeSocketSafely(true);
      }
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) {
      onAbort();
    }

    const handleServerTerminalMessage = async (
      msg: Record<string, unknown>,
      sourceFingerprint: string | null
    ): Promise<{ result: ContentTransferResult; sourceFingerprint: string | null }> => {
      const rawResult = msg["result"] as ContentTransferResult | undefined;
      const httpStatus = typeof msg["http_status"] === "number" ? msg["http_status"] : undefined;
      const category = typeof msg["category"] === "string" ? (msg["category"] as TransferErrorCategory) : undefined;
      const retryable = typeof msg["retryable"] === "boolean" ? msg["retryable"] : undefined;
      if (!rawResult || typeof rawResult !== "object") {
        return failed("protocol_error", "Transfer destination returned an invalid result.", phase);
      }
      if (expectedSize === 0) timing.logStartup("empty_file_result");
      if (httpStatus === 409 || (rawResult.status === "failed" && rawResult.error.code === "conflict")) {
        if (options.signal?.aborted) {
          return cancelled();
        }
        const existingFile = await this.getTransferConflictFile(destinationConnectionId, destinationPath, epoch, options.signal);
        if (options.signal?.aborted) {
          return cancelled();
        }
        if (existingFile && epoch === authSession.getIdentity().epoch) {
          throw this.createTransferConflictError(existingFile, sourceInfo);
        }
      }
      const normalized = this.normalizeTransferResult(rawResult);
      if (normalized.status === "failed" && normalized.error.code === "transport" && (category || retryable !== undefined)) {
        this.logTransferFailure(timing, phase, category ?? "destination_write_failed");
        return {
          sourceFingerprint,
          result: {
            ...normalized,
            error: {
              ...normalized.error,
              ...(category ? { category } : {}),
              ...(retryable !== undefined ? { retryable } : {}),
            },
          },
        };
      }
      return { sourceFingerprint, result: normalized };
    };

    try {
      const connectStatus = await openPromise;
      if (connectStatus === "aborted" || options.signal?.aborted) {
        closeSocketSafely(true);
        return cancelled();
      }
      if (connectStatus === "timeout") {
        return failed("connection_failed", "Transfer destination timed out while opening the transfer connection.", phase, true, true);
      }
      if (connectStatus !== "opened") {
        return failed(
          "websocket_upgrade_blocked",
          "The WebSocket transfer connection could not be established after ticket issuance.",
          phase
        );
      }

      assertTransferDispatch(epoch);
      phase = TRANSFER_PHASES.AWAIT_READY;
      timing.enter(phase);
      ws.send(
        JSON.stringify({
          type: "start",
          path: destinationPath,
          expected_size: expectedSize,
          source_modified_at: sourceInfo.modified_at ?? null,
          target_resolution_policy: targetResolutionPolicy,
        })
      );

      const startReply = await nextSocketEvent(TRANSFER_START_READY_TIMEOUT_MS);
      if (startReply.kind === "aborted" || options.signal?.aborted) return cancelled();
      if (startReply.kind === "timeout") {
        return failed(
          "destination_write_failed",
          "Transfer destination timed out while preparing the file. Wait briefly and try again.",
          phase,
          true,
          true
        );
      }
      if (startReply.kind === "closed") return failed("connection_failed", "Transfer connection closed before ready.", phase);
      if (startReply.kind === "protocol_error") return failed("protocol_error", startReply.detail, phase);

      if (startReply.data["type"] === "result") {
        return await handleServerTerminalMessage(startReply.data, null);
      }
      if (startReply.data["type"] !== "ready") {
        return failed("protocol_error", "Unexpected start response from transfer destination.", phase);
      }
      const advertisedLimit = startReply.data["max_block_size"];
      if (typeof advertisedLimit !== "number" || !Number.isSafeInteger(advertisedLimit) || advertisedLimit < 1) {
        return failed("protocol_error", "Transfer destination advertised an invalid block size.", phase);
      }
      const maxBlockSize = Math.min(advertisedLimit, MAX_BINARY_BLOCK_BYTES);
      timing.end();

      const resolveEarlyDestinationEvent = async (
        fingerprint: string | null
      ): Promise<{ result: ContentTransferResult; sourceFingerprint: string | null } | null> => {
        if (incomingQueue.length === 0 && !socketClosed) {
          return null;
        }
        const early = await nextSocketEvent(0);
        if (early.kind === "message" && early.data["type"] === "result") {
          return await handleServerTerminalMessage(early.data, fingerprint);
        }
        if (early.kind === "protocol_error") {
          return failed("protocol_error", early.detail, phase);
        }
        return failed("connection_failed", "Transfer connection closed unexpectedly.", phase);
      };

      // Bound the time to produce and send the first WebSocket frame starting at ready.
      armSourceBlockTimer(TRANSFER_SOURCE_BLOCK_DEADLINE_MS);

      const earlyBeforeDownload = await resolveEarlyDestinationEvent(null);
      if (earlyBeforeDownload) {
        closeSocketSafely(false);
        return earlyBeforeDownload;
      }

      let sourceCredentials: RequestCredentials | null = null;
      if (!isLocalDrive(sourceConnectionId)) {
        phase = TRANSFER_PHASES.AUTH_REFRESH;
        try {
          sourceCredentials = await this.getTransferCredentials(epoch, sourceAbortController.signal, timing);
        } catch (error) {
          if (options.signal?.aborted) return cancelled();
          if (sourceBlockTimedOut) {
            return failed(
              "source_read_failed",
              "Transfer source timed out while reading the file. Check the source drive or connection and try again.",
              phase,
              true,
              true
            );
          }
          const earlyAfterAuth = await resolveEarlyDestinationEvent(null);
          if (earlyAfterAuth) return earlyAfterAuth;
          throw error;
        }
      }

      phase = TRANSFER_PHASES.SOURCE_DOWNLOAD;
      timing.enter(phase);
      const headersTimed = createTimedSignal(sourceAbortController.signal, TRANSFER_SOURCE_HEADERS_TIMEOUT_MS);
      disposeHeadersSignal = headersTimed.dispose;
      let sourceResponse: Response;
      try {
        sourceResponse = await this.fetchRawFileStream(sourceConnectionId, sourcePath, {
          signal: headersTimed.signal,
          transfer: { epoch, credentials: sourceCredentials },
        });
        // Keep the parent abort link active for body streaming; clear only the headers deadline timer.
        headersTimed.clearTimer();
      } catch (error) {
        headersTimed.dispose();
        disposeHeadersSignal = null;
        if (options.signal?.aborted) {
          closeSocketSafely(true);
          return cancelled();
        }
        if (headersTimed.timedOut() || sourceBlockTimedOut) {
          closeSocketSafely(true);
          return failed(
            "source_read_failed",
            "Transfer source timed out while reading the file. Check the source drive or connection and try again.",
            phase,
            true,
            true
          );
        }
        const earlyOnDownloadError = await resolveEarlyDestinationEvent(null);
        if (earlyOnDownloadError) {
          closeSocketSafely(false);
          return earlyOnDownloadError;
        }
        closeSocketSafely(true);
        if (error instanceof TransferCredentialsError) return authFailed(error);
        if (!isLocalDrive(sourceConnectionId) && error instanceof RawFileDownloadError && error.status === 401) {
          return failed("auth_failed", "Authentication failed. Sign in and try the transfer again.", phase);
        }
        return failed(
          "source_read_failed",
          `Transfer source download failed: ${error instanceof Error ? error.message : "unknown error"}`,
          phase
        );
      }

      const sourceFingerprint = sourceResponse.headers.get(SOURCE_FINGERPRINT_HEADER);
      if (!sourceResponse.body) {
        closeSocketSafely(true);
        return failed("source_read_failed", "Transfer source did not return a readable stream.", phase);
      }

      phase = TRANSFER_PHASES.STREAMING;
      timing.enter(phase);
      const reader = sourceResponse.body.getReader();
      const pendingParts: Uint8Array[] = [];
      let pendingBytes = 0;

      const sendBlockAndAwaitAck = async (
        block: Uint8Array
      ): Promise<{ result: ContentTransferResult; sourceFingerprint: string | null } | null> => {
        if (options.signal?.aborted) return cancelled();
        assertTransferDispatch(epoch);
        if (block.byteLength === 0 || block.byteLength > maxBlockSize) {
          return failed("protocol_error", "Internal transfer block size out of bounds.", phase);
        }
        if (bytesSent + block.byteLength > expectedSize) {
          return failed("source_read_failed", `Transfer source size mismatch: expected ${expectedSize} bytes but received more.`, phase);
        }
        clearSourceBlockTimer();
        const sentAt = performance.now();
        bytesSent += block.byteLength;
        ws.send(block.buffer instanceof ArrayBuffer ? (block as Uint8Array<ArrayBuffer>) : new Uint8Array(block));
        const reply = await nextSocketEvent(INACTIVITY_TIMEOUT_MS);
        if (reply.kind === "aborted" || options.signal?.aborted) return cancelled();
        if (reply.kind === "timeout") {
          return failed("destination_write_failed", "Transfer destination timed out acknowledging data.", phase, true, true);
        }
        if (reply.kind === "closed") return failed("connection_failed", "Transfer connection closed before completion.", phase);
        if (reply.kind === "protocol_error") return failed("protocol_error", reply.detail, phase);
        if (reply.data["type"] === "result") {
          return await handleServerTerminalMessage(reply.data, sourceFingerprint);
        }
        if (reply.data["type"] !== "ack" || reply.data["bytes_received"] !== bytesSent) {
          return failed("protocol_error", "Transfer destination returned an invalid byte acknowledgment.", phase);
        }
        timing.logStartup("first_ack", performance.now() - sentAt);
        options.onProgress?.(bytesSent, expectedSize);
        // Companion starts its inactivity timer after sending ack; SMB starts receiving while writing the block.
        const nextBlockBudgetMs = isLocalDrive(destinationConnectionId)
          ? TRANSFER_SOURCE_BLOCK_DEADLINE_MS
          : (() => {
              const ackElapsedMs = performance.now() - sentAt;
              const remainingMs = Math.max(0, INACTIVITY_TIMEOUT_MS - ackElapsedMs);
              return Math.min(
                TRANSFER_SOURCE_BLOCK_DEADLINE_MS,
                remainingMs > TRANSFER_SOURCE_DEADLINE_MARGIN_MS
                  ? remainingMs - TRANSFER_SOURCE_DEADLINE_MARGIN_MS
                  : Math.max(1_000, Math.floor(remainingMs / 2))
              );
            })();
        armSourceBlockTimer(nextBlockBudgetMs);
        return null;
      };

      const assemblePending = (): Uint8Array => {
        if (pendingParts.length === 1) {
          const single = pendingParts[0]!;
          pendingParts.length = 0;
          pendingBytes = 0;
          return single;
        }
        const merged = new Uint8Array(pendingBytes);
        let offset = 0;
        for (const part of pendingParts) {
          merged.set(part, offset);
          offset += part.byteLength;
        }
        pendingParts.length = 0;
        pendingBytes = 0;
        return merged;
      };

      try {
        while (true) {
          if (options.signal?.aborted) {
            closeSocketSafely(true);
            return cancelled();
          }
          if (sourceBlockTimedOut) {
            closeSocketSafely(true);
            return failed(
              "source_read_failed",
              "Transfer source timed out while reading the file. Check the source drive or connection and try again.",
              phase,
              true,
              true
            );
          }
          // Check if the destination already sent an early terminal message or closed.
          const earlyBeforeRead = await resolveEarlyDestinationEvent(sourceFingerprint);
          if (earlyBeforeRead) return earlyBeforeRead;

          let readResult: ReadableStreamReadResult<Uint8Array>;
          try {
            readResult = await raceWithAbortSignal(reader.read(), sourceAbortController.signal);
          } catch (error) {
            if (options.signal?.aborted) {
              closeSocketSafely(true);
              return cancelled();
            }
            if (sourceBlockTimedOut) {
              closeSocketSafely(true);
              return failed(
                "source_read_failed",
                "Transfer source timed out while reading the file. Check the source drive or connection and try again.",
                phase,
                true,
                true
              );
            }
            const earlyOnReadError = await resolveEarlyDestinationEvent(sourceFingerprint);
            if (earlyOnReadError) {
              closeSocketSafely(false);
              return earlyOnReadError;
            }
            closeSocketSafely(true);
            return failed(
              "source_read_failed",
              `Transfer source stream failed: ${error instanceof Error ? error.message : "unknown error"}`,
              phase
            );
          }

          if (readResult.done) {
            break;
          }
          const chunk = readResult.value;
          if (!chunk || chunk.byteLength === 0) {
            continue;
          }

          let offset = 0;
          while (offset < chunk.byteLength) {
            const space = maxBlockSize - pendingBytes;
            const take = Math.min(space, chunk.byteLength - offset);
            const slice = offset === 0 && take === chunk.byteLength ? chunk : chunk.subarray(offset, offset + take);
            offset += take;

            if (pendingBytes === 0 && slice.byteLength === maxBlockSize) {
              const earlyResult = await sendBlockAndAwaitAck(slice);
              if (earlyResult) return earlyResult;
            } else {
              pendingParts.push(slice);
              pendingBytes += slice.byteLength;
              if (pendingBytes === maxBlockSize) {
                const earlyResult = await sendBlockAndAwaitAck(assemblePending());
                if (earlyResult) return earlyResult;
              }
            }
          }
        }

        if (pendingBytes > 0) {
          const earlyResult = await sendBlockAndAwaitAck(assemblePending());
          if (earlyResult) return earlyResult;
        }
      } finally {
        clearSourceBlockTimer();
        await reader.cancel().catch(() => undefined);
      }

      phase = TRANSFER_PHASES.FINISH;
      timing.enter(phase);
      if (bytesSent !== expectedSize) {
        closeSocketSafely(true);
        return failed(
          "source_read_failed",
          `Transfer source size mismatch: expected ${expectedSize} bytes but received ${bytesSent} bytes.`,
          phase
        );
      }

      if (options.signal?.aborted) {
        closeSocketSafely(true);
        return cancelled();
      }

      assertTransferDispatch(epoch);
      finishSent = true;
      ws.send(JSON.stringify({ type: "finish", bytes_sent: bytesSent }));

      const finalEvent = await nextSocketEvent(INACTIVITY_TIMEOUT_MS);
      if (finalEvent.kind !== "message" || finalEvent.data["type"] !== "result") {
        logger.warn(
          "Cross-backend transfer publication confirmation lost",
          {
            ...timing.summary(),
            phase,
            category: "destination_write_failed",
            timedOut: finalEvent.kind === "timeout",
          },
          "file-browser"
        );
        return {
          sourceFingerprint,
          result: {
            status: "outcome_unknown",
            replaced: false,
            effects: { source: "unchanged", destination: "unknown" },
            uncertainPhase: "publication",
          },
        };
      }
      return await handleServerTerminalMessage(finalEvent.data, sourceFingerprint);
    } catch (error) {
      if (!(error instanceof TransferCredentialsError)) throw error;
      closeSocketSafely(true);
      return authFailed(error);
    } finally {
      timing.end();
      clearOpenTimer();
      clearSourceBlockTimer();
      disposeHeadersSignal?.();
      disposeHeadersSignal = null;
      options.signal?.removeEventListener("abort", onAbort);
      sourceAbortController.abort();
      closeSocketSafely(false);
    }
  }

  private async removeVerifiedSourceFile(
    timing: TransferTiming,
    sourceConnectionId: string,
    sourcePath: string,
    sourceFingerprint: string | null,
    destinationResult: Extract<ContentTransferResult, { status: "completed" }>,
    signal: AbortSignal | undefined,
    epoch: number
  ): Promise<ContentTransferResult> {
    const retained = (detail: string): ContentTransferResult => ({
      status: "completed_with_source_retained",
      replaced: destinationResult.replaced,
      effects: { source: "unchanged", destination: "mutated" },
      error: { code: "source_delete_failed", detail },
    });

    const uncertain = (timedOut = false): ContentTransferResult => {
      logger.warn(
        "Cross-backend move source deletion outcome uncertain",
        {
          ...timing.summary(),
          phase: TRANSFER_PHASES.REMOVE_SOURCE,
          category: "source_read_failed",
          timedOut,
        },
        "file-browser"
      );
      return {
        status: "outcome_unknown",
        replaced: destinationResult.replaced,
        effects: { source: "unknown", destination: "mutated" },
        uncertainPhase: "source_delete",
      };
    };

    if (signal?.aborted) {
      return retained("Move was cancelled after destination publication; the original file was kept.");
    }
    if (!sourceFingerprint) {
      return retained("The copy succeeded, but the original file could not be verified for removal.");
    }

    const deleteUrl = `${getBaseUrl(sourceConnectionId)}/browse/${getBrowseSegment(sourceConnectionId)}/remove-verified-file`;
    let credentials: RequestCredentials | null;
    let headers: Record<string, string>;
    try {
      assertTransferDispatch(epoch, signal);
      credentials = isLocalDrive(sourceConnectionId) ? null : await this.getTransferCredentials(epoch, signal, timing);
      headers = credentials
        ? this.getCredentialHeaders(credentials)
        : await raceWithAbortSignal(this.buildCompanionHeaders("POST", deleteUrl), signal);
      assertTransferDispatch(epoch, signal, credentials);
    } catch (error) {
      if (signal?.aborted) return retained("Move was cancelled after destination publication; the original file was kept.");
      if (epoch !== authSession.getIdentity().epoch) {
        return retained("The copy succeeded, and the original file was kept because the sign-in session changed.");
      }
      return retained(
        error instanceof TransferCredentialsError
          ? "The copy succeeded, and the original file was kept because authentication is not ready."
          : "The copy succeeded, and the original file was kept because deletion could not be signed."
      );
    }

    timing.enter(TRANSFER_PHASES.REMOVE_SOURCE);
    const deleteTimed = createTimedSignal(undefined, TRANSFER_VERIFIED_DELETE_TIMEOUT_MS);
    try {
      let response: Response;
      try {
        response = await fetch(deleteUrl, {
          method: "POST",
          redirect: "manual",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ path: sourcePath, fingerprint: sourceFingerprint }),
          signal: deleteTimed.signal,
        });
      } catch {
        return uncertain(deleteTimed.timedOut());
      }
      this.handleAnonymousTransferRejection(response, credentials);

      if (response.status === 204 && response.type !== "opaqueredirect") {
        return { ...destinationResult, effects: { source: "mutated", destination: "mutated" } };
      }
      if (response.type === "opaqueredirect" || response.ok || (response.status >= 300 && response.status < 400)) {
        return uncertain(false);
      }

      const { detail, code, message } = await this.parseErrorResponse(response, deleteTimed.signal);
      if (deleteTimed.timedOut()) {
        return uncertain(true);
      }
      const isOlderCompanionMissingRoute =
        isLocalDrive(sourceConnectionId) && response.status === 404 && (detail === undefined || detail === "Not Found");
      if (isOlderCompanionMissingRoute) {
        return retained("The copy succeeded, and the original file was kept because Companion needs an update.");
      }
      if (response.status === 403 || response.status === 401 || response.status === 400) {
        return retained(message ?? "The copy succeeded, and the original file was kept.");
      }
      if (response.status === 409) {
        if (code && VERIFIED_DELETE_UNCERTAIN_CODES.has(code)) {
          return uncertain(false);
        }
        if (code && VERIFIED_DELETE_CONFIRMED_UNCHANGED_CODES.has(code)) {
          return retained(message ?? "The copy succeeded, and the original file was kept because it changed.");
        }
      }
      return uncertain(false);
    } finally {
      deleteTimed.dispose();
      timing.end();
    }
  }

  private async resolveTransferResponse(
    destinationResponse: Response,
    destinationConnectionId: string,
    destinationPath: string,
    sourceInfo: FileInfo,
    epoch: number,
    signal?: AbortSignal
  ): Promise<ContentTransferResult> {
    if (!destinationResponse.ok) {
      if (destinationResponse.status === 409) {
        if (signal?.aborted) {
          return { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } };
        }
        const existingFile = await this.getTransferConflictFile(destinationConnectionId, destinationPath, epoch, signal);
        if (signal?.aborted) {
          return { status: "cancelled", replaced: false, effects: { source: "unchanged", destination: "unchanged" } };
        }
        if (existingFile && epoch === authSession.getIdentity().epoch) {
          throw this.createTransferConflictError(existingFile, sourceInfo);
        }
      }
      const detail = await destinationResponse.text().catch(() => destinationResponse.statusText);
      return {
        status: "failed",
        replaced: false,
        effects: { source: "unchanged", destination: "unchanged" },
        error:
          destinationResponse.status === 409
            ? { code: "conflict", detail }
            : { code: "transport", detail: `Transfer destination failed (${destinationResponse.status}): ${detail}` },
      };
    }
    return this.normalizeTransferResult((await destinationResponse.json()) as ContentTransferResult);
  }

  private async getTransferConflictFile(connectionId: string, path: string, epoch: number, signal?: AbortSignal): Promise<FileInfo | null> {
    if (signal?.aborted || epoch !== authSession.getIdentity().epoch) return null;
    const local = isLocalDrive(connectionId);
    const credentials = local ? null : getReadyRequestCredentials(epoch);
    if (!local && !credentials) return null;

    const timed = createTimedSignal(signal, TRANSFER_METADATA_TIMEOUT_MS);
    try {
      const info = await this.getFileInfo(connectionId, path, {
        signal: timed.signal,
        transfer: { epoch, credentials },
        skipAuthRecovery: true,
      });
      return epoch === authSession.getIdentity().epoch && !timed.signal.aborted ? info : null;
    } catch (error) {
      if (!timed.signal.aborted && epoch === authSession.getIdentity().epoch) {
        logger.debug(
          "Could not read the existing destination; keeping the conflict without overwrite details",
          { status: axios.isAxiosError(error) ? error.response?.status : undefined },
          "file-browser"
        );
      }
      return null;
    } finally {
      timed.dispose();
    }
  }

  // ── Transfer routing helpers ────────────────────────────────────────────

  private async postTransfer(
    client: AxiosInstance,
    path: string,
    payload: Record<string, unknown>,
    config: AxiosRequestConfig,
    onCancel?: () => Promise<void>
  ): Promise<ContentTransferResult> {
    const abortHandler = () => {
      void onCancel?.();
    };
    const signal = config.signal;
    signal?.addEventListener?.("abort", abortHandler, { once: true });
    if (signal?.aborted) {
      abortHandler();
    }
    try {
      return this.normalizeTransferResult((await client.post<ContentTransferResult>(path, payload, config)).data);
    } catch (firstError) {
      if (!axios.isAxiosError(firstError) || firstError.response) {
        throw firstError;
      }
      return { status: "outcome_unknown", replaced: false, effects: { source: "unknown", destination: "unknown" } };
    } finally {
      signal?.removeEventListener?.("abort", abortHandler);
    }
  }

  private async cancelTransferAttempt(
    client: AxiosInstance,
    segment: string,
    transferAttemptId: string,
    extraConfig: ClientConfig
  ): Promise<void> {
    try {
      await client.post(`/browse/${segment}/transfer-attempts/${encodeURIComponent(transferAttemptId)}/cancel`, {}, extraConfig);
    } catch {
      // The active request may already have completed or the provider may be unreachable.
    }
  }

  private normalizeTransferResult(result: ContentTransferResult): ContentTransferResult {
    if (result.status === "failed" && result.error.code === "unavailable" && "detail" in result.error) {
      return { ...result, error: { code: "unavailable", reason: "unsupported" } };
    }
    return result;
  }

  private createTransferConflictError(
    existingFile: FileInfo,
    incomingFile: FileInfo
  ): Error & { response: { status: number; data: { detail: ConflictInfo } } } {
    const error = new Error("Destination already exists") as Error & { response: { status: number; data: { detail: ConflictInfo } } };
    error.response = { status: 409, data: { detail: { existing_file: existingFile, incoming_file: incomingFile } } };
    return error;
  }

  /** Check whether source and destination are on different backend types. */
  private isCrossBackendTransfer(sourceConnectionId: string, destConnectionId: string): boolean {
    return isLocalDrive(sourceConnectionId) !== isLocalDrive(destConnectionId);
  }

  private getCredentialHeaders({ token }: RequestCredentials): Record<string, string> {
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  private handleAnonymousTransferRejection(response: Response, credentials: RequestCredentials | null): void {
    if (response.status === 401 && credentials?.token === null && credentials.epoch === authSession.getIdentity().epoch) {
      invalidateAnonymousAuthPolicy();
    }
  }

  private async getTransferFetchHeaders(connectionId: string, method: string, url: string): Promise<Record<string, string>> {
    if (isLocalDrive(connectionId)) {
      return this.buildCompanionHeaders(method, url);
    }
    const token = authSession.getAccessToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  }

  /** The address and headers for a request that a worker sends, because only this class can sign requests. */
  async prepareNoteScanRequest(connectionId: string, route: NoteScanRoute): Promise<{ url: string; headers: Record<string, string> }> {
    const url = `${getBaseUrl(connectionId)}/browse/${encodeURIComponent(getBrowseSegment(connectionId))}/${route}/v1`;
    let headers: Record<string, string>;
    if (isLocalDrive(connectionId)) {
      headers = await this.buildCompanionHeaders("POST", url);
    } else {
      const credentials = await getRequestCredentials(authSession.getIdentity().epoch);
      if (!credentials) throw new Error("The session ended. Sign in again to read notes.");
      headers = this.getCredentialHeaders(credentials);
    }
    return { url: new URL(url, window.location.href).href, headers };
  }

  async startFilesystemSearch(
    request: FilesystemSearchRequest,
    signal: AbortSignal,
    onRecord: (record: FilesystemSearchRecord) => void | Promise<void>
  ): Promise<Extract<FilesystemSearchRecord, { type: "terminal" }>> {
    const connectionId = request.source.id;
    const local = isLocalDrive(connectionId);
    if (request.source.kind !== (local ? "local" : "smb")) {
      throw new Error("The search source does not match the selected connection. Select the connection and try again.");
    }
    signal.throwIfAborted();
    const url = `${getBaseUrl(connectionId)}/browse/${encodeURIComponent(getBrowseSegment(connectionId))}/filesystem-search`;
    const headers = await this.getTransferFetchHeaders(connectionId, "POST", url);
    signal.throwIfAborted();
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", Accept: "application/x-ndjson" },
      body: JSON.stringify(request),
      signal,
    });
    if (!response.ok) {
      const text = await response.text();
      let payload: unknown;
      try {
        payload = JSON.parse(text);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
      }
      const detail = payload && typeof payload === "object" && "detail" in payload ? payload.detail : undefined;
      const needsCompanionUpdate = local && response.status === 404 && (detail === undefined || detail === "Not Found");
      const serverMessage = needsCompanionUpdate
        ? undefined
        : typeof detail === "string"
          ? detail
          : detail && typeof detail === "object" && "message" in detail && typeof detail.message === "string"
            ? detail.message
            : undefined;
      const message = needsCompanionUpdate
        ? "This Companion does not support live search. Update Companion and try again."
        : (serverMessage ?? `Search could not start (${response.status}). Check the source connection and try again.`);
      const code = needsCompanionUpdate
        ? COMPANION_SEARCH_UPDATE_REQUIRED
        : detail && typeof detail === "object" && "code" in detail && typeof detail.code === "string"
          ? detail.code
          : undefined;
      throw new FilesystemSearchStartError(message, response.status, code, serverMessage);
    }
    if (!response.body) {
      throw new FilesystemSearchStartError(
        "Search did not return a response stream. Check the source connection and try again.",
        response.status
      );
    }
    return consumeFilesystemSearchStream(response.body, onRecord);
  }

  private async fetchRawFileStream(
    connectionId: string,
    path: string,
    { signal, transfer }: { signal?: AbortSignal; transfer?: TransferRequestContext } = {}
  ): Promise<Response> {
    const url = `${getBaseUrl(connectionId)}/viewer/${getBrowseSegment(connectionId)}/download?path=${encodeURIComponent(path)}`;
    if (transfer) assertTransferDispatch(transfer.epoch, signal, transfer.credentials);
    const headers = transfer
      ? transfer.credentials
        ? this.getCredentialHeaders(transfer.credentials)
        : await raceWithAbortSignal(this.buildCompanionHeaders("GET", url), signal)
      : await this.getTransferFetchHeaders(connectionId, "GET", url);
    if (transfer) assertTransferDispatch(transfer.epoch, signal, transfer.credentials);
    const response = await fetch(url, { headers, signal });
    if (!response.ok) {
      if (transfer) this.handleAnonymousTransferRejection(response, transfer.credentials);
      throw new RawFileDownloadError(response.status, response.statusText);
    }
    return response;
  }

  /**
   * Download a file's raw bytes from any backend (companion or server).
   * Returns the data as a `Blob`.
   */
  async getOriginalFileBlob(connectionId: string, path: string, options: { signal?: AbortSignal } = {}): Promise<Blob> {
    const response = await this.fetchRawFileStream(connectionId, path, options);
    return response.blob();
  }

  /**
   * Upload a `Blob` to a destination path on any backend.
   *
   * Uses multipart form data with a single `file` field, matching both
   * the Python backend and the companion upload endpoints.
   */
  private async uploadFileBlob(
    connectionId: string,
    destPath: string,
    blob: Blob,
    filename: string,
    params?: Record<string, string>
  ): Promise<Response> {
    const baseUrl = getBaseUrl(connectionId);
    const segment = getBrowseSegment(connectionId);
    const url = `${baseUrl}/browse/${segment}/upload?path=${encodeURIComponent(destPath)}`;

    const formData = new FormData();
    formData.append("file", blob, filename);

    const headers: Record<string, string> = {};
    const requestUrl = params ? `${url}&${new URLSearchParams(params).toString()}` : url;
    if (isLocalDrive(connectionId)) {
      Object.assign(headers, await this.buildCompanionHeaders("POST", requestUrl));
    } else {
      const token = authSession.getAccessToken();
      if (token) headers["Authorization"] = `Bearer ${token}`;
    }

    const response = await fetch(requestUrl, {
      method: "POST",
      headers,
      body: formData,
    });

    if (!response.ok) {
      const text = await response.text().catch(() => response.statusText);
      if (isExpiredEditLockResponse(response.status, text)) {
        throw new ExpiredEditLockError();
      }
      if (hasErrorCode(text, FILE_CHANGED_CODE)) throw new FileChangedError();
      if (params?.["editor_operation_id"]) {
        const { normalizePhysicalFileFailure } = await import("../utils/apiErrors");
        throw await normalizePhysicalFileFailure(
          {
            response: {
              status: response.status,
              data: text,
              headers: { "content-type": response.headers.get("content-type") ?? "" },
            },
          },
          destPath
        );
      }
      throw new Error(`Upload failed (${response.status}): ${text}`);
    }
    return response;
  }

  async writeFile(connectionId: string, destinationPath: string, content: Blob, filename: string): Promise<void> {
    await this.uploadFileBlob(connectionId, destinationPath, content, filename);
  }

  // Viewer endpoints

  /**
   * Build a direct URL for viewing a file.
   *
   * For companion connections, embeds HMAC auth in query params since
   * these URLs may be used in `<img src>` / `<iframe>` where headers can't be set.
   * Async because companion HMAC computation uses the Web Crypto API.
   */
  async getViewUrl(connectionId: string, path: string): Promise<string> {
    const baseUrl = getBaseUrl(connectionId);
    const segment = getBrowseSegment(connectionId);
    if (isLocalDrive(connectionId)) {
      const authParams = await this.buildCompanionQueryAuth(`${baseUrl}/viewer/${segment}/file?path=${encodeURIComponent(path)}`);
      return `${baseUrl}/viewer/${segment}/file?path=${encodeURIComponent(path)}&${authParams}`;
    }
    return `${baseUrl}/viewer/${segment}/file?path=${encodeURIComponent(path)}`;
  }

  async getDownloadUrl(connectionId: string, path: string): Promise<string> {
    const baseUrl = getBaseUrl(connectionId);
    const segment = getBrowseSegment(connectionId);
    if (isLocalDrive(connectionId)) {
      const authParams = await this.buildCompanionQueryAuth(`${baseUrl}/viewer/${segment}/download?path=${encodeURIComponent(path)}`);
      return `${baseUrl}/viewer/${segment}/download?path=${encodeURIComponent(path)}&${authParams}`;
    }
    return `${baseUrl}/viewer/${segment}/download?path=${encodeURIComponent(path)}`;
  }

  async getFileBlob(connectionId: string, path: string, options: { signal?: AbortSignal } = {}): Promise<Blob> {
    try {
      const segment = getBrowseSegment(connectionId);
      const { client, extraConfig } = await this.getClientConfig(connectionId);
      const response = await client.get<ArrayBuffer>(`/viewer/${segment}/file`, {
        ...extraConfig,
        params: { path },
        responseType: "arraybuffer",
        signal: options.signal,
      });

      const contentType = getResponseContentType(response.headers["content-type"], "application/octet-stream");
      const data = response.data instanceof ArrayBuffer ? response.data : new ArrayBuffer(0);
      return new Blob([data], { type: contentType });
    } catch (error) {
      if (axios.isAxiosError(error)) {
        if (typeof error.response?.data === "string") {
          try {
            const json = JSON.parse(error.response.data);
            throw {
              ...error,
              response: {
                ...error.response,
                data: json,
              },
            };
          } catch {
            // Ignore parsing failures and continue to the ArrayBuffer branch.
          }
        }
      }

      if (axios.isAxiosError(error) && error.response?.data instanceof ArrayBuffer) {
        const decoder = new TextDecoder();
        const text = decoder.decode(error.response.data);
        try {
          const json = JSON.parse(text);
          const newError = {
            ...error,
            response: {
              ...error.response,
              data: json,
            },
          };
          throw newError;
        } catch (parseError) {
          if (parseError instanceof SyntaxError) {
            throw error;
          }
          throw parseError;
        }
      }

      throw error;
    }
  }

  async downloadFile(connectionId: string, path: string, filename: string, signal?: AbortSignal): Promise<void> {
    const url = await this.issueBrowserDownloadUrl(connectionId, path, undefined, signal);
    if (!signal?.aborted) this.startNativeDownload(url, filename);
  }

  async downloadArchiveMember(
    connectionId: string,
    archivePath: string,
    memberPath: string,
    filename: string,
    signal?: AbortSignal
  ): Promise<void> {
    const url = await this.issueBrowserDownloadUrl(connectionId, archivePath, memberPath, signal);
    if (!signal?.aborted) this.startNativeDownload(url, filename);
  }

  private async issueBrowserDownloadUrl(connectionId: string, path: string, memberPath?: string, signal?: AbortSignal): Promise<string> {
    const baseUrl = getBaseUrl(connectionId);
    const localDrive = isLocalDrive(connectionId);
    const issueUrl = `${baseUrl}/${localDrive ? "download-intents" : "viewer/download-intents"}`;
    const response = await fetch(issueUrl, {
      method: "POST",
      headers: {
        ...(await this.getTransferFetchHeaders(connectionId, "POST", issueUrl)),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        [localDrive ? "drive" : "connection_id"]: getBrowseSegment(connectionId),
        path,
        ...(memberPath === undefined ? {} : { member_path: memberPath }),
      }),
      signal,
    });
    if (!response.ok) throw new Error(`Download preparation failed (${response.status})`);
    const { url } = (await response.json()) as { url: string };
    return new URL(url, new URL(baseUrl, location.href)).href;
  }

  private startNativeDownload(url: string, filename: string): void {
    const link = document.createElement("a");
    link.href = url;
    link.download = filename;
    link.rel = "noreferrer";
    link.style.display = "none";
    document.body.append(link);
    link.click();
    link.remove();
  }

  private async getSelectionDownloadHeaders(connectionId: string, url: string): Promise<Record<string, string>> {
    const headers = await this.getTransferFetchHeaders(connectionId, "POST", url);
    if (isLocalDrive(connectionId)) {
      const token = authSession.getAccessToken();
      if (!token) throw new Error("Authentication is required to download a local selection");
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }

  async downloadSelectionArchive(connectionId: string, paths: string[], signal?: AbortSignal): Promise<void> {
    const url = `${getBaseUrl(connectionId)}/browse/${getBrowseSegment(connectionId)}/download-selection`;
    const headers = await this.getSelectionDownloadHeaders(connectionId, url);
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify(paths),
      signal,
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as { detail?: string } | null;
      throw new Error(failure?.detail ?? `Archive download failed (${response.status})`);
    }
    const blob = await response.blob();
    if (!signal?.aborted) this.saveDownloadBlob(blob, "Sambee-download.zip");
  }

  async downloadZipSelectionArchive(connectionId: string, archivePath: string, paths: string[], signal?: AbortSignal): Promise<void> {
    const url = `${getBaseUrl(connectionId)}/browse/${getBrowseSegment(connectionId)}/archive/download-selection`;
    const headers = await this.getSelectionDownloadHeaders(connectionId, url);
    const response = await fetch(url, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ archive_path: archivePath, paths }),
      signal,
    });
    if (!response.ok) {
      const failure = (await response.json().catch(() => null)) as { detail?: string } | null;
      throw new Error(failure?.detail ?? `Archive download failed (${response.status})`);
    }
    const blob = await response.blob();
    if (!signal?.aborted) this.saveDownloadBlob(blob, "Sambee-download.zip");
  }

  saveDownloadBlob(blob: Blob, filename: string): void {
    const blobUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
  }

  async getFileContent(
    connectionId: string,
    path: string,
    options: Pick<StorageRequestOptions, "signal" | "onRevision"> = {}
  ): Promise<string> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get(`/viewer/${segment}/file`, {
      ...extraConfig,
      params: { path },
      responseType: "text",
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const revision: unknown = response.headers?.[FILE_REVISION_HEADER];
    if (typeof revision === "string" && revision) options.onRevision?.(revision);
    return response.data;
  }

  async saveTextFile(
    connectionId: string,
    path: string,
    content: string,
    options: { filename?: string; mimeType?: string } = {}
  ): Promise<void> {
    const filename = options.filename ?? path.split("/").pop() ?? path;
    const mimeType = options.mimeType ?? "text/plain;charset=utf-8";
    const blob = new Blob([content], { type: mimeType });
    await this.uploadFileBlob(connectionId, path, blob, filename);
  }

  async writeTextWithEditLock(
    connectionId: string,
    path: string,
    content: string,
    lockInfo: Required<Pick<EditLockInfo, "lock_id" | "lock_capability" | "operation_id">>,
    options: { filename?: string; mimeType?: string; expectedRevision?: FileRevision | null } = {}
  ): Promise<StorageTextWriteResult> {
    const filename = options.filename ?? path.split("/").pop() ?? path;
    const mimeType = options.mimeType ?? "text/plain;charset=utf-8";
    const response = await this.uploadFileBlob(connectionId, path, new Blob([content], { type: mimeType }), filename, {
      editor_lock_id: lockInfo.lock_id,
      editor_lock_capability: lockInfo.lock_capability,
      editor_operation_id: lockInfo.operation_id,
      ...(options.expectedRevision ? { expected_revision: options.expectedRevision } : {}),
    });
    try {
      const saved = (await response.json()) as { revision?: unknown };
      return { revision: typeof saved.revision === "string" ? saved.revision : null };
    } catch (error) {
      logger.warn("The file is saved, but its new version is unknown.", { error }, "api");
      return { revision: null };
    }
  }

  async acquireEditLock(connectionId: string, path: string, _sessionId?: string): Promise<EditLockInfo> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.post<EditLockInfo>(`/browse/${segment}/lock`, undefined, {
      ...extraConfig,
      params: { path, check_write_access: true },
    });

    return response.data;
  }

  async heartbeatEditLock(connectionId: string, path: string, lockInfo: EditLockInfo): Promise<void> {
    if (!lockInfo.operation_id || !lockInfo.lock_capability) {
      throw new Error("Edit lock context is incomplete");
    }

    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    try {
      await client.post(
        `/browse/${segment}/lock/heartbeat`,
        {
          operation_id: lockInfo.operation_id,
          lock_id: lockInfo.lock_id,
          lock_capability: lockInfo.lock_capability,
        },
        {
          ...extraConfig,
          params: { path },
        }
      );
    } catch (error) {
      const response = axios.isAxiosError(error) ? error.response : undefined;
      if (response && isExpiredEditLockResponse(response.status, JSON.stringify(response.data))) {
        throw new ExpiredEditLockError();
      }
      throw error;
    }
  }

  async releaseEditLock(connectionId: string, path: string, lockInfo: EditLockInfo): Promise<void> {
    if (!lockInfo.operation_id || !lockInfo.lock_capability) {
      throw new Error("Edit lock context is incomplete");
    }

    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.delete(`/browse/${segment}/lock`, {
      ...extraConfig,
      params: { path },
      data: {
        operation_id: lockInfo.operation_id,
        lock_id: lockInfo.lock_id,
        lock_capability: lockInfo.lock_capability,
      },
    });
  }

  async getEditLockStatus(connectionId: string, path: string): Promise<EditLockStatus> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    const response = await client.get<EditLockStatus>(`/browse/${segment}/lock-status`, {
      ...extraConfig,
      params: { path },
    });

    return response.data;
  }

  /**
   * Fetch image as blob with authentication headers.
   * Returns blob data that can be used to create object URLs.
   * Optionally resizes images to fit viewport dimensions.
   */
  async getImageBlob(
    connectionId: string,
    path: string,
    options: { signal?: AbortSignal; viewportWidth?: number; viewportHeight?: number; no_resizing?: boolean } = {}
  ): Promise<Blob> {
    try {
      const params: Record<string, string | number> = { path };

      // Add viewport dimensions if provided (for server-side resizing)
      const viewportWidth = getDevicePixelDimension(options.viewportWidth);
      if (viewportWidth !== undefined) {
        params["viewport_width"] = viewportWidth;
      }
      const viewportHeight = getDevicePixelDimension(options.viewportHeight);
      if (viewportHeight !== undefined) {
        params["viewport_height"] = viewportHeight;
      }
      if (options.no_resizing) {
        params["no_resizing"] = 1;
      }

      const segment = getBrowseSegment(connectionId);
      const { client, extraConfig } = await this.getClientConfig(connectionId);

      // Companion serves raw files without resizing (no pyvips)
      if (isLocalDrive(connectionId)) {
        delete params["viewport_width"];
        delete params["viewport_height"];
        delete params["no_resizing"];
      }

      const response = await client.get<ArrayBuffer>(`/viewer/${segment}/file`, {
        ...extraConfig,
        params,
        responseType: "arraybuffer",
        signal: options.signal,
      });

      const contentType = getResponseContentType(response.headers["content-type"], "application/octet-stream");
      const data = response.data instanceof ArrayBuffer ? response.data : new ArrayBuffer(0);
      return new Blob([data], { type: contentType });
    } catch (error) {
      // When responseType is 'arraybuffer', error responses come as ArrayBuffer
      // We need to convert them to JSON to access the detail field
      if (axios.isAxiosError(error)) {
        // Check if data is a string (common when responseType is arraybuffer but error is JSON)
        if (typeof error.response?.data === "string") {
          try {
            const json = JSON.parse(error.response.data);
            // Re-throw with parsed data
            throw {
              ...error,
              response: {
                ...error.response,
                data: json,
              },
            };
          } catch {
            // If parsing fails, continue to next check
          }
        }
      }

      if (axios.isAxiosError(error) && error.response?.data instanceof ArrayBuffer) {
        const decoder = new TextDecoder();
        const text = decoder.decode(error.response.data);
        try {
          const json = JSON.parse(text);
          // Create error with parsed JSON data
          const newError = {
            ...error,
            response: {
              ...error.response,
              data: json,
            },
          };
          throw newError;
        } catch (parseError) {
          // If JSON.parse fails, throw original error
          if (parseError instanceof SyntaxError) {
            throw error;
          }
          // If it's not a SyntaxError, it's our thrown newError - re-throw it
          throw parseError;
        }
      }
      throw error;
    }
  }

  /**
   * Fetch PDF as blob with authentication headers.
   * Returns blob data that can be used to create object URLs for react-pdf.
   */
  async getPdfBlob(
    connectionId: string,
    path: string,
    options: {
      signal?: AbortSignal;
      pdfVariant?: "normalized";
      screenProfile?: { width: number; height: number; zoomPercent: number };
    } = {}
  ): Promise<Blob> {
    try {
      const segment = getBrowseSegment(connectionId);
      const { client, extraConfig } = await this.getClientConfig(connectionId);
      const response = await client.get<ArrayBuffer>(`/viewer/${segment}/file`, {
        ...extraConfig,
        params: {
          path,
          ...(options.pdfVariant ? { pdf_variant: options.pdfVariant } : {}),
          ...(options.screenProfile
            ? {
                screen_width: options.screenProfile.width,
                screen_height: options.screenProfile.height,
                screen_zoom_percent: options.screenProfile.zoomPercent,
              }
            : {}),
        },
        responseType: "arraybuffer",
        signal: options.signal,
        timeout: PDF_VIEWER_REQUEST_TIMEOUT_MS,
      });

      const contentType = getResponseContentType(response.headers["content-type"], "application/pdf");
      return new Blob([response.data], { type: contentType });
    } catch (error) {
      if (axios.isAxiosError(error) && typeof error.response?.data === "string") {
        try {
          throw {
            ...error,
            response: {
              ...error.response,
              data: JSON.parse(error.response.data),
            },
          };
        } catch (parseError) {
          if (!(parseError instanceof SyntaxError)) {
            throw parseError;
          }
        }
      }
      if (axios.isAxiosError(error) && error.response?.data instanceof ArrayBuffer) {
        const text = new TextDecoder().decode(error.response.data);
        try {
          throw {
            ...error,
            response: {
              ...error.response,
              data: JSON.parse(text),
            },
          };
        } catch (parseError) {
          if (!(parseError instanceof SyntaxError)) {
            throw parseError;
          }
        }
      }
      throw error;
    }
  }

  async invalidatePdfDerivative(
    connectionId: string,
    path: string,
    screenProfile?: { width: number; height: number; zoomPercent: number }
  ): Promise<void> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.delete(`/viewer/${segment}/pdf-derivative`, {
      ...extraConfig,
      params: {
        path,
        ...(screenProfile
          ? {
              screen_width: screenProfile.width,
              screen_height: screenProfile.height,
              screen_zoom_percent: screenProfile.zoomPercent,
            }
          : {}),
      },
    });
  }

  async invalidateArchiveMemberPdfDerivative(
    connectionId: string,
    archivePath: string,
    memberPath: string,
    screenProfile?: { width: number; height: number; zoomPercent: number }
  ): Promise<void> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.delete(`/viewer/${segment}/archive/member/pdf-derivative`, {
      ...extraConfig,
      params: {
        archive_path: archivePath,
        member_path: memberPath,
        ...(screenProfile
          ? {
              screen_width: screenProfile.width,
              screen_height: screenProfile.height,
              screen_zoom_percent: screenProfile.zoomPercent,
            }
          : {}),
      },
    });
  }

  /**
   * Get frontend logging configuration
   */
  async getLoggingConfig() {
    const response = await this.api.get<{
      logging_enabled: boolean;
      logging_level: string;
      tracing_enabled: boolean;
      tracing_level: string;
      tracing_components: string[];
    }>("/logs/config");
    return response.data;
  }

  /**
   * Send mobile log entries to server
   */
  async sendMobileLogs(batch: {
    session_id: string;
    device_info: Record<string, unknown>;
    logs: Array<{
      timestamp: number;
      level: string;
      message: string;
      context?: Record<string, unknown>;
      component?: string;
    }>;
  }) {
    const response = await this.api.post<{
      status: string;
      filename: string;
      logs_received: number;
    }>("/logs/mobile", batch);
    return response.data;
  }

  // ──────────────────────────────────────────────────────────────────────────
  // Companion App
  // ──────────────────────────────────────────────────────────────────────────

  /**
   * Request a short-lived URI token and build a sambee:// URI for the companion app.
   *
   * The returned URI encodes the server origin, token, connection, path,
   * and (optionally) the current UI theme so the companion can match it.
   */
  async getCompanionUri(connectionId: string, path: string, themeJson?: string, options?: { forcePicker?: boolean }): Promise<string> {
    const response = await this.api.post<{
      uri_token: string;
      expires_in: number;
      native_edit_contract_version?: number;
      automatic_sync?: boolean;
      canonical_target?: string | null;
      reason?: string;
    }>("/companion/uri-token", {
      connection_id: connectionId,
      path,
      native_edit_contract_version: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
      automatic_sync: true,
    });

    if (response.data.native_edit_contract_version !== COMPANION_NATIVE_EDIT_CONTRACT_VERSION || response.data.automatic_sync !== true) {
      throw new Error(
        response.data.reason?.trim() ||
          "The Sambee server does not support the required automatic native-edit save contract. Update Sambee before retrying."
      );
    }

    const { uri_token } = response.data;
    const serverUrl = encodeURIComponent(getSambeeServerUrl(this.api.defaults.baseURL));
    const encodedPath = encodeURIComponent(response.data.canonical_target ?? path);

    let uri = `sambee://open?server=${serverUrl}&token=${uri_token}&connId=${connectionId}&path=${encodedPath}&nativeEditContract=${COMPANION_NATIVE_EDIT_CONTRACT_VERSION}&mode=automatic-sync`;

    if (themeJson && !companionSession.hasSecret()) {
      uri += `&theme=${btoa(themeJson)}`;
    }

    if (options?.forcePicker) {
      uri += "&forcePicker=1";
    }

    return uri;
  }

  /**
   * Open a local-drive file directly with the system default application.
   *
   * This is a companion-only operation (Phase 3a "direct local open"):
   * no download, no edit lock, no upload — the file is already on disk.
   */
  async openLocalFile(connectionId: string, path: string, options?: { forcePicker?: boolean }): Promise<void> {
    const segment = getBrowseSegment(connectionId);
    const { client, extraConfig } = await this.getClientConfig(connectionId);
    await client.post(`/browse/${segment}/open`, { path, force_picker: options?.forcePicker ?? false }, extraConfig);
  }

  /**
   * List available mobile log files
   */
  async listMobileLogs() {
    const response = await this.api.get<{
      files: Array<{
        filename: string;
        size: number;
        modified: string;
        session_id: string;
        log_count: number;
      }>;
      total_size: number;
    }>("/logs/list");
    return response.data;
  }

  /**
   * Get download URL for a mobile log file
   */
  getLogDownloadUrl(filename: string): string {
    const baseURL = this.api.defaults.baseURL || "/api";
    return `${baseURL}/logs/download/${encodeURIComponent(filename)}`;
  }
}

export const apiService = new ApiService();
export default apiService;

// Export convenience functions
export const login = (username: string, password: string) => apiService.login(username, password);
export const exchangeOidcGrant = (grant: string) => apiService.exchangeOidcGrant(grant);

export const browseFiles = async (path: string, _token: string) => {
  // For simple browsing, we'll use a default connection
  // This should be updated when connections are properly configured
  try {
    const connections = await apiService.getConnections();
    if (connections.length === 0) {
      return [];
    }
    const listing = await apiService.listDirectory(connections[0]!.id, path);
    return listing.items;
  } catch (err) {
    logger.error("Error browsing files", { error: err }, "api");
    return [];
  }
};
