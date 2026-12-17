/**
 * CompanionService — HTTP client for the local companion app API.
 *
 * Handles:
 * - Health checks and companion detection
 * - HMAC-SHA256 authentication for companion requests
 * - Pairing protocol (initiate / confirm)
 * - Drive enumeration
 * - Browse operations (list, info)
 *
 * The companion runs on localhost:21549 and uses HMAC-authenticated
 * requests rather than JWT tokens.
 */

import axios, { type AxiosInstance } from "axios";
import { type CompanionDriveCapacityListing, isApiError } from "../types";
import {
  COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
  type CompanionNativeEditActionId,
  type CompanionNativeEditActionOptions,
  type CompanionNativeEditActionResult,
  type CompanionNativeEditDownload,
  type CompanionNativeEditScope,
  type CompanionNativeEditSession,
  type CompanionNativeEditSessionState,
  type CompanionNativeEditStatus,
  type CompanionNativeEditStorageAction,
  type CompanionNativeEditStorageActionId,
  type CompanionNativeEditStorageActionResult,
} from "../types/companionNativeEdit";
import { COMPANION_SETTINGS_VERSION, type CompanionSettingsStatus } from "../types/companionSettings";
import { AuthSessionError, authSession } from "./authSession";
import { companionSession } from "./companionSession";
import { notifyCompanionSettingsChanged } from "./companionSettingsEvents";
import { logger } from "./logger";
import { normalizeSambeeServerUrl } from "./sambeeServerScope";

export { isCompanionTimeoutError } from "../utils/companionErrors";

// ── Constants ────────────────────────────────────────────────────────────────

/** The base URL for the companion's local API server. */
export const COMPANION_BASE_URL = "http://localhost:21549/api";
export const COMPANION_AUTH_PROTOCOL_VERSION = 2;
const COMPANION_NATIVE_EDIT_ROOT = `/native-edit/v${COMPANION_NATIVE_EDIT_CONTRACT_VERSION}`;
// Full sequential action budget: 30s intent + 600s upload + 30s cancel/receipt + 40s lock/status margin.
export const SAVE_AS_COPY_ACTION_TIMEOUT_MS = 700_000;
export const BULK_STORAGE_ACTION_TIMEOUT_MS = 60_000;
export const SHORT_NATIVE_EDIT_ACTION_TIMEOUT_MS = 30_000;
const COMPANION_AUTH_SIGNATURE_MISMATCH_CODE = "companion_auth_signature_mismatch";
const COMPANION_BROWSER_UPDATE_REQUIRED_CODE = "companion_browser_update_required";
const COMPANION_PAIRING_NOT_FOUND_CODE = "companion_pairing_not_found";
export type CompanionAuthProtocolStatus = "compatible" | "companion_update_required" | "browser_update_required";
export type CompanionPairingErrorKind = "signature" | "pairing_required";

export function isCompanionAuthSignatureMismatch(error: unknown): boolean {
  if (!isApiError(error) || error.response?.status !== 403) return false;
  return (
    error.response.data?.code === COMPANION_AUTH_SIGNATURE_MISMATCH_CODE ||
    error.response.data?.code === COMPANION_BROWSER_UPDATE_REQUIRED_CODE ||
    error.response.data?.detail === "Invalid authentication"
  );
}

export function isCompanionPairingMissing(error: unknown): boolean {
  if (!isApiError(error) || error.response?.status !== 403) return false;
  return error.response.data?.code === COMPANION_PAIRING_NOT_FOUND_CODE || error.response.data?.detail === "Not paired with this origin";
}

export function isCompanionPairingRejected(error: unknown): boolean {
  return isCompanionAuthSignatureMismatch(error) || isCompanionPairingMissing(error);
}

export function isCompanionTimestampRejected(error: unknown): boolean {
  return isApiError(error) && error.response?.status === 403 && error.response.data?.detail === "Request timestamp too old or too new";
}

export function isCompanionCapacityUnsupported(error: unknown): boolean {
  if (!isApiError(error)) return false;
  const status = error.response?.status;
  return status === 404 || status === 405 || status === 501;
}

export function getCompanionAuthProtocolStatus(health: CompanionHealthResponse): CompanionAuthProtocolStatus {
  const version = health.auth_protocol_version ?? 0;
  if (version < COMPANION_AUTH_PROTOCOL_VERSION) return "companion_update_required";
  if (version > COMPANION_AUTH_PROTOCOL_VERSION) return "browser_update_required";
  return "compatible";
}

export class CompanionNativeEditResponseError extends Error {
  constructor(
    readonly code: "malformed" | "scope_mismatch" | "stale" | "contract_mismatch" | "authentication_required",
    message: string
  ) {
    super(message);
    this.name = "CompanionNativeEditResponseError";
  }
}

/** Timeout in milliseconds for the health-check probe. */
const HEALTH_CHECK_TIMEOUT_MS = 1500;

/**
 * How long to wait for the companion-side approval before failing pairing.
 *
 * This should be close to, but below, the companion's own pairing expiry.
 */
const PAIR_CONFIRM_MAX_WAIT_MS = 110_000;

/** Delay between pairing confirmation retries while waiting on companion approval. */
const PAIR_CONFIRM_RETRY_DELAY_MS = 250;

/** Companion API detail used while local pairing approval is still pending. */
export const COMPANION_PAIR_CONFIRMATION_PENDING_DETAIL = "Waiting for companion confirmation";
/** Stable companion API code used while local pairing approval is still pending. */
export const COMPANION_PAIR_CONFIRMATION_PENDING_CODE = "pair_confirmation_pending";

// ── Types ────────────────────────────────────────────────────────────────────

/** Companion health-check response. */
export interface CompanionHealthResponse {
  status: string;
  paired: boolean;
  auth_protocol_version?: number;
}

/** Public pairing status for the current browser origin. */
export interface PairStatusResponse {
  current_origin: string | null;
  current_origin_paired: boolean;
  status: "unpaired" | "pending_local_approval" | "paired";
}

/** Authenticated pairing test response. */
export interface PairTestResponse {
  status: string;
  message: string;
  origin: string;
}

/** Drive/volume information returned by the companion. */
export interface DriveInfo {
  id: string;
  name: string;
  drive_type: "fixed" | "removable" | "network" | "virtual" | "unknown";
}

export interface CompanionArchiveCreationResult {
  files_created: number;
  directories_created: number;
  source_bytes: number;
}

/** Pairing initiation response from the companion. */
interface PairInitiateResponse {
  pairing_id: string;
  nonce_companion: string;
}

interface PairInitiateRequest {
  nonce_browser: string;
  origin?: string;
}

/** Pairing confirmation response from the companion. */
interface PairConfirmResponse {
  secret: string;
}

interface CompanionApiErrorResponse {
  detail?: string;
  code?: string;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function requireString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new CompanionNativeEditResponseError("malformed", `Companion returned an invalid ${key}.`);
  }
  return value;
}

function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.charCodeAt(0);
    return code <= 31 || code === 127;
  });
}

function requireBoolean(record: Record<string, unknown>, key: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") {
    throw new CompanionNativeEditResponseError("malformed", `Companion returned an invalid ${key}.`);
  }
  return value;
}

function requireBasename(record: Record<string, unknown>, key: string): string {
  const value = requireString(record, key);
  if (value === "." || value === ".." || /[\\/]/.test(value) || hasControlCharacter(value)) {
    throw new CompanionNativeEditResponseError("malformed", `Companion returned an invalid ${key}.`);
  }
  return value;
}

function optionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new CompanionNativeEditResponseError("malformed", `Companion returned an invalid ${key}.`);
  }
  return value;
}

function optionalNumber(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new CompanionNativeEditResponseError("malformed", `Companion returned an invalid ${key}.`);
  }
  return value;
}

function oneOf<T extends string>(record: Record<string, unknown>, key: string, values: readonly T[]): T {
  const value = record[key];
  if (typeof value !== "string" || !values.includes(value as T)) {
    throw new CompanionNativeEditResponseError("malformed", `Companion returned an invalid ${key}.`);
  }
  return value as T;
}

function parseNativeEditAction(value: unknown) {
  const record = asRecord(value);
  if (!record) throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid action.");
  return {
    id: oneOf(record, "id", [
      "stop_watching",
      "resume_watching",
      "retry_sync",
      "check_publication_status",
      "download_edited_copy",
      "save_as_copy",
      "discard_local_edits",
      "keep_local_copy_only",
      "resume_editing_session",
      "remove_local_copy",
    ] as const),
    safe: requireBoolean(record, "safe"),
    confirmationRequired: requireBoolean(record, "confirmation_required"),
    requiresExplicitDiscardConfirmation: record["requires_explicit_discard_confirmation"] === true,
  } as const;
}

function parseNativeEditStorageAction(value: unknown): CompanionNativeEditStorageAction {
  const record = asRecord(value);
  if (!record) throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid storage action.");
  const action = {
    id: oneOf(record, "id", ["remove_stopped_local_copies"] as const) satisfies CompanionNativeEditStorageActionId,
    safe: requireBoolean(record, "safe"),
    confirmationRequired: requireBoolean(record, "confirmation_required"),
  };
  if (!action.confirmationRequired) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned a destructive storage action without confirmation.");
  }
  return action;
}

function parseNativeEditStorageActions(value: unknown): CompanionNativeEditStorageAction[] {
  if (!Array.isArray(value)) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid storage actions.");
  }
  const actions = value.map(parseNativeEditStorageAction);
  if (new Set(actions.map((action) => action.id)).size !== actions.length) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned duplicate storage actions.");
  }
  return actions;
}

function parseAppNames(value: unknown): string[] {
  if (!Array.isArray(value)) throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid app names.");
  const names = value.map((name) => {
    if (typeof name !== "string" || !name.trim() || name !== name.trim() || /[\\/]/.test(name) || hasControlCharacter(name)) {
      throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid application display name.");
    }
    return name;
  });
  if (new Set(names).size !== names.length) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned duplicate application display names.");
  }
  return names;
}

function parseNativeEditSession(value: unknown): CompanionNativeEditSession {
  const record = asRecord(value);
  if (!record) throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid session.");
  const actions = record["actions"];
  if (!Array.isArray(actions)) throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid session actions.");
  const appUse = oneOf(record, "app_use", ["checking", "in_use", "none", "unavailable"] as const);
  const appNames = parseAppNames(record["app_names"]);
  if ((appUse === "in_use" && appNames.length === 0) || (appUse !== "in_use" && appNames.length > 0)) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned inconsistent application-use status.");
  }
  return {
    sessionId: requireString(record, "session_id"),
    connectionId: requireString(record, "connection_id"),
    originalName: requireBasename(record, "original_name"),
    localName: requireBasename(record, "local_name"),
    localNameAdjusted: record["local_name_adjusted"] === true,
    localNameReason: optionalString(record, "local_name_reason"),
    state: oneOf(record, "state", [
      "watching",
      "waiting_to_sync",
      "syncing",
      "sync_complete",
      "needs_attention",
      "not_watching",
      "removed",
    ] as const) satisfies CompanionNativeEditSessionState,
    observationState: oneOf(record, "observation_state", ["watching", "not_watching"] as const),
    syncPhase: oneOf(record, "sync_phase", ["idle", "capturing", "publishing", "waiting", "needs_attention"] as const),
    reasonCode: requireString(record, "reason_code"),
    reason: requireString(record, "reason"),
    stateChangedAt: requireString(record, "state_changed_at"),
    localSafety: oneOf(record, "local_safety", ["verified_safe", "unverified", "unavailable"] as const),
    appUse,
    appNames,
    sizeBytes: optionalNumber(record, "size_bytes"),
    reclaimableBytes: optionalNumber(record, "reclaimable_bytes"),
    discardReclaimableBytes: optionalNumber(record, "discard_reclaimable_bytes"),
    discardVersion: optionalString(record, "discard_version"),
    conflictCopyConfirmed: record["conflict_copy_confirmed"] === true,
    confirmedConflictCopyPath: optionalString(record, "confirmed_conflict_copy_path"),
    actions: actions.map(parseNativeEditAction),
  };
}

export function parseCompanionNativeEditStatus(value: unknown): CompanionNativeEditStatus {
  const record = asRecord(value);
  if (!record || record["contract_version"] !== COMPANION_NATIVE_EDIT_CONTRACT_VERSION) {
    throw new CompanionNativeEditResponseError("contract_mismatch", "Companion native-edit contract is incompatible.");
  }
  const connection = asRecord(record["connection"]);
  const capability = asRecord(record["capability"]);
  const sessions = record["sessions"];
  const recentSessions = record["recent_sessions"];
  if (!connection || !capability || !Array.isArray(sessions) || !Array.isArray(recentSessions)) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid native-edit status.");
  }
  const rawStorage = record["storage"];
  const storage = rawStorage === null || rawStorage === undefined ? null : asRecord(rawStorage);
  if (rawStorage !== null && rawStorage !== undefined && !storage) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid native-edit storage data.");
  }
  const parsedSessions = sessions.map(parseNativeEditSession);
  const rawRetainedCopies = storage?.["retained_copies"];
  if (storage && rawRetainedCopies !== undefined && !Array.isArray(rawRetainedCopies)) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid retained-copy storage inventory.");
  }
  const overallStatus =
    record["overall_status"] === undefined
      ? undefined
      : oneOf(record, "overall_status", ["needs_attention", "syncing", "waiting", "watching", "ready"] as const);
  const rawPendingSyncCount = record["pending_sync_count"];
  let pendingSyncCount: number | undefined;
  if (rawPendingSyncCount !== undefined) {
    if (typeof rawPendingSyncCount !== "number" || !Number.isSafeInteger(rawPendingSyncCount) || rawPendingSyncCount < 0) {
      throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid pending sync count.");
    }
    pendingSyncCount = rawPendingSyncCount;
  }
  return {
    contractVersion: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
    accountId: requireString(record, "account_id"),
    serverUrl: requireString(record, "server_url"),
    generatedAt: requireString(record, "generated_at"),
    freshUntil: requireString(record, "fresh_until"),
    ...(overallStatus ? { overallStatus } : {}),
    ...(pendingSyncCount !== undefined ? { pendingSyncCount } : {}),
    connection: {
      state: oneOf(connection, "state", ["connected", "unpaired", "pairing_required", "update_required", "unavailable"] as const),
      reasonCode: requireString(connection, "reason_code"),
      reason: requireString(connection, "reason"),
    },
    capability: {
      automaticSync: capability["automatic_sync"] === true,
      platform: oneOf(capability, "platform", ["windows", "macos", "linux", "unsupported"] as const),
      serverContractVersion:
        capability["server_contract_version"] === null || capability["server_contract_version"] === undefined
          ? null
          : optionalNumber(capability, "server_contract_version"),
      companionContractVersion:
        capability["companion_contract_version"] === null || capability["companion_contract_version"] === undefined
          ? null
          : optionalNumber(capability, "companion_contract_version"),
      reasonCode: requireString(capability, "reason_code"),
      reason: requireString(capability, "reason"),
    },
    sessions: parsedSessions,
    recentSessions: recentSessions.map(parseNativeEditSession),
    storage: storage
      ? {
          usedBytes: optionalNumber(storage, "used_bytes"),
          budgetBytes: optionalNumber(storage, "budget_bytes"),
          siblingsBytes: optionalNumber(storage, "siblings_bytes") ?? 0,
          reclaimableBytes: optionalNumber(storage, "reclaimable_bytes") ?? 0,
          retainedCopies: Array.isArray(rawRetainedCopies) ? rawRetainedCopies.map(parseNativeEditSession) : parsedSessions,
          actions: parseNativeEditStorageActions(storage["actions"]),
        }
      : null,
  };
}

function normalizeNativeEditScope(scope: CompanionNativeEditScope): CompanionNativeEditScope {
  return { accountId: scope.accountId, serverUrl: normalizeSambeeServerUrl(scope.serverUrl) };
}

export function assertCompanionNativeEditStatusCurrent(
  status: CompanionNativeEditStatus,
  scope: CompanionNativeEditScope,
  now = Date.now()
): void {
  const expected = normalizeNativeEditScope(scope);
  if (status.accountId !== expected.accountId || normalizeSambeeServerUrl(status.serverUrl) !== expected.serverUrl) {
    throw new CompanionNativeEditResponseError("scope_mismatch", "Companion returned native-edit data for another account or server.");
  }
  if (!Number.isFinite(Date.parse(status.generatedAt)) || !Number.isFinite(Date.parse(status.freshUntil))) {
    throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid native-edit timestamps.");
  }
  if (Date.parse(status.freshUntil) <= now) {
    throw new CompanionNativeEditResponseError("stale", "Companion native-edit status is stale.");
  }
}

/**
 * Compute SHA-256 of a hex string, returning hex.
 *
 * Used for pairing code derivation.
 */
async function sha256Hex(hexInput: string): Promise<string> {
  const bytes = new Uint8Array(hexInput.match(/.{1,2}/g)!.map((b) => Number.parseInt(b, 16)));
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Generate a random 32-byte nonce as a hex string.
 */
function generateNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Sleep for a short delay while waiting for companion-side confirmation. */
function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/** Return true when the companion is still waiting for local approval. */
function isWaitingForCompanionConfirmation(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }

  const response = (error as { response?: { data?: CompanionApiErrorResponse } }).response;
  return (
    response?.data?.code === COMPANION_PAIR_CONFIRMATION_PENDING_CODE ||
    response?.data?.detail === COMPANION_PAIR_CONFIRMATION_PENDING_DETAIL
  );
}

// ── Secret Persistence ──────────────────────────────────────────────────────

/** Store the pairing secret. */
function storeSecret(secret: string): void {
  companionSession.storeSecret(secret);
}

/** Remove the stored pairing secret. */
export function clearStoredSecret(): void {
  companionSession.clearPairing();
}

/** Check if we have a stored pairing secret. */
export function hasStoredSecret(): boolean {
  return companionSession.hasSecret();
}

// ── CompanionService ─────────────────────────────────────────────────────────

class CompanionService {
  private client: AxiosInstance;

  constructor() {
    this.client = axios.create({
      baseURL: COMPANION_BASE_URL,
      timeout: 10_000,
    });

    this.checkHealth = this.checkHealth.bind(this);
    this.initiatePairing = this.initiatePairing.bind(this);
    this.confirmPairing = this.confirmPairing.bind(this);
    this.cancelPairing = this.cancelPairing.bind(this);
    this.getPairStatus = this.getPairStatus.bind(this);
    this.unpairCurrentOrigin = this.unpairCurrentOrigin.bind(this);
    this.testPairing = this.testPairing.bind(this);
    this.getDrives = this.getDrives.bind(this);
    this.getDrivesCapacity = this.getDrivesCapacity.bind(this);
    this.getNativeEditStatus = this.getNativeEditStatus.bind(this);
    this.performNativeEditAction = this.performNativeEditAction.bind(this);
    this.performNativeEditStorageAction = this.performNativeEditStorageAction.bind(this);
    this.downloadNativeEditSnapshot = this.downloadNativeEditSnapshot.bind(this);
    this.listDirectory = this.listDirectory.bind(this);
    this.getFileInfo = this.getFileInfo.bind(this);
    this.createArchive = this.createArchive.bind(this);
  }

  // ── Auth Header Construction ─────────────────────────────────────────────

  /**
   * Build the HMAC auth headers required by non-public companion endpoints.
   *
   * Returns an object with `X-Companion-Secret` (HMAC digest) and
   * `X-Companion-Timestamp` headers.
   */
  private async buildAuthHeaders(method: string, path: string): Promise<Record<string, string>> {
    return companionSession.getSigningHeaders(method, `${COMPANION_BASE_URL}${path}`);
  }

  private async buildNativeEditAuthHeaders(method: string, path: string): Promise<Record<string, string>> {
    const accessToken = authSession.getAccessToken();
    if (!accessToken) {
      throw new CompanionNativeEditResponseError(
        "authentication_required",
        "Sign in to Sambee again before accessing Companion native-edit status or recovery."
      );
    }
    return {
      ...(await this.buildAuthHeaders(method, path)),
      Authorization: `Bearer ${accessToken}`,
    };
  }

  // ── Health ───────────────────────────────────────────────────────────────

  /**
   * Probe the companion with a short timeout.
   *
   * Returns the health response if reachable, or `null` if the companion
   * is not running or unreachable.
   */
  async checkHealth(): Promise<CompanionHealthResponse | null> {
    try {
      const response = await this.client.get<CompanionHealthResponse>("/health", {
        timeout: HEALTH_CHECK_TIMEOUT_MS,
      });
      return response.data;
    } catch {
      return null;
    }
  }

  // ── Pairing ──────────────────────────────────────────────────────────────

  /**
   * Initiate pairing with the companion.
   *
   * Generates a browser-side nonce, sends it to the companion, receives
   * the companion's nonce, and computes the 6-character pairing code.
   *
   * @returns Object with `pairingId`, `pairingCode`, and the internal
   *          `nonceBrowser` used to derive the pairing code.
   */
  async initiatePairing(): Promise<{
    pairingId: string;
    pairingCode: string;
    nonceBrowser: string;
  }> {
    const nonceBrowser = generateNonce();
    const requestBody: PairInitiateRequest = {
      nonce_browser: nonceBrowser,
      origin: window.location.origin || undefined,
    };

    const response = await this.client.post<PairInitiateResponse>("/pair/initiate", requestBody);

    const { pairing_id, nonce_companion } = response.data;

    // Compute code = SHA-256(nonce_browser ‖ nonce_companion), first 6 hex chars uppercased
    const combined = nonceBrowser + nonce_companion;
    const hash = await sha256Hex(combined);
    const pairingCode = hash.slice(0, 6).toUpperCase();

    logger.info("Pairing initiated", {}, "companion");

    return { pairingId: pairing_id, pairingCode, nonceBrowser };
  }

  /**
   * Confirm a pairing after both sides have verified the code.
   *
   * Receives and stores the shared secret.
   */
  async confirmPairing(pairingId: string): Promise<void> {
    const deadline = Date.now() + PAIR_CONFIRM_MAX_WAIT_MS;

    while (true) {
      try {
        const response = await this.client.post<PairConfirmResponse>("/pair/confirm", {
          pairing_id: pairingId,
          origin: window.location.origin || undefined,
        });

        storeSecret(response.data.secret);
        notifyCompanionSettingsChanged(true);
        logger.info("Pairing confirmed — secret stored", {}, "companion");
        return;
      } catch (error) {
        if (!isWaitingForCompanionConfirmation(error) || Date.now() >= deadline) {
          throw error;
        }

        await delay(PAIR_CONFIRM_RETRY_DELAY_MS);
      }
    }
  }

  /** Cancel a pending pairing for the current browser origin. */
  async cancelPairing(pairingId: string): Promise<void> {
    await this.client.post("/pair/cancel", {
      pairing_id: pairingId,
      origin: window.location.origin || undefined,
    });
  }

  /** Query the companion for the current browser origin's pairing status. */
  async getPairStatus(): Promise<PairStatusResponse> {
    const response = await this.client.get<PairStatusResponse>("/pair/status", {
      params: { origin: window.location.origin || undefined },
    });
    return response.data;
  }

  /** Remove the current browser origin from the companion. */
  async unpairCurrentOrigin(): Promise<void> {
    const headers = await this.buildAuthHeaders("DELETE", "/pair/current");
    await this.client.delete("/pair/current", { headers });
  }

  /** Validate the current browser's authenticated pairing with the companion. */
  async testPairing(): Promise<PairTestResponse> {
    const headers = await this.buildAuthHeaders("POST", "/pair/test");
    const response = await this.client.post<PairTestResponse>("/pair/test", undefined, { headers });
    return response.data;
  }

  async getSettingsStatus(options?: { signal?: AbortSignal }): Promise<CompanionSettingsStatus> {
    const headers = await this.buildAuthHeaders("GET", "/settings");
    return (
      await this.client.get<CompanionSettingsStatus>("/settings", { headers, ...(options?.signal ? { signal: options.signal } : {}) })
    ).data;
  }

  async requestSettingsChallenge(options?: { signal?: AbortSignal }): Promise<CompanionSettingsStatus> {
    const headers = await this.buildAuthHeaders("POST", "/settings/challenge");
    return (
      await this.client.post<CompanionSettingsStatus>("/settings/challenge", undefined, {
        headers,
        ...(options?.signal ? { signal: options.signal } : {}),
      })
    ).data;
  }

  async redeemSettingsGrant(grant: string, options?: { signal?: AbortSignal }): Promise<CompanionSettingsStatus> {
    const headers = await this.buildAuthHeaders("POST", "/settings/redeem");
    return (
      await this.client.post<CompanionSettingsStatus>(
        "/settings/redeem",
        { version: COMPANION_SETTINGS_VERSION, grant },
        { headers, ...(options?.signal ? { signal: options.signal } : {}) }
      )
    ).data;
  }

  // ── Drives ───────────────────────────────────────────────────────────────

  /**
   * Enumerate all accessible drives/volumes.
   *
   * Requires an active pairing (HMAC auth).
   */
  async getDrives(): Promise<DriveInfo[]> {
    const headers = await this.buildAuthHeaders("GET", "/drives");
    const response = await this.client.get<DriveInfo[]>("/drives", { headers });
    return response.data;
  }

  /**
   * Read cached non-blocking capacity counters for exposed local drives.
   */
  async getDrivesCapacity(options?: { signal?: AbortSignal }): Promise<CompanionDriveCapacityListing> {
    const headers = await this.buildAuthHeaders("GET", "/drives/capacity");
    options?.signal?.throwIfAborted();
    const response = await this.client.get<CompanionDriveCapacityListing>("/drives/capacity", {
      headers,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    return response.data;
  }

  async getNativeEditStatus(
    scope: CompanionNativeEditScope,
    options?: { signal?: AbortSignal; includeAppUse?: boolean }
  ): Promise<CompanionNativeEditStatus> {
    const normalized = normalizeNativeEditScope(scope);
    const params: Record<string, string> = { account_id: normalized.accountId, server_url: normalized.serverUrl };
    if (options?.includeAppUse) params["include_app_use"] = "true";
    const query = new URLSearchParams(params).toString();
    const path = `${COMPANION_NATIVE_EDIT_ROOT}/status?${query}`;
    options?.signal?.throwIfAborted();
    try {
      await authSession.refreshIfNeeded();
    } catch (error) {
      if (
        !(error instanceof AuthSessionError) ||
        (error.code !== "transient" && error.code !== "refresh-uncertain") ||
        !authSession.hasUsableAccessToken()
      ) {
        throw error;
      }
    }
    options?.signal?.throwIfAborted();
    const headers = await this.buildNativeEditAuthHeaders("GET", path);
    options?.signal?.throwIfAborted();
    const response = await this.client.get<unknown>(`${COMPANION_NATIVE_EDIT_ROOT}/status`, {
      headers,
      params,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const status = parseCompanionNativeEditStatus(response.data);
    assertCompanionNativeEditStatusCurrent(status, normalized);
    return status;
  }

  async performNativeEditAction(
    scope: CompanionNativeEditScope,
    sessionId: string,
    action: CompanionNativeEditActionId,
    options?: CompanionNativeEditActionOptions & { signal?: AbortSignal }
  ): Promise<CompanionNativeEditActionResult> {
    if (action === "discard_local_edits" && !options?.discardVersion) {
      throw new Error("Refresh Companion status and confirm the local version before discarding it.");
    }
    const normalized = normalizeNativeEditScope(scope);
    const path = `${COMPANION_NATIVE_EDIT_ROOT}/sessions/${encodeURIComponent(sessionId)}/action`;
    const headers = await this.buildNativeEditAuthHeaders("POST", path);
    const timeout = action === "save_as_copy" ? SAVE_AS_COPY_ACTION_TIMEOUT_MS : SHORT_NATIVE_EDIT_ACTION_TIMEOUT_MS;
    const response = await this.client.post<unknown>(
      path,
      {
        account_id: normalized.accountId,
        server_url: normalized.serverUrl,
        contract_version: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
        action,
        ...(options?.confirmedDiscardWithoutCopy ? { confirmed_discard_without_copy: true } : {}),
        ...(options?.discardVersion ? { discard_version: options.discardVersion } : {}),
      },
      { headers, timeout, ...(options?.signal ? { signal: options.signal } : {}) }
    );
    const record = asRecord(response.data);
    if (!record) {
      throw new CompanionNativeEditResponseError("malformed", "Companion did not accept the native-edit action.");
    }
    if (record["accepted"] !== true) {
      const reason = typeof record["message"] === "string" ? record["message"].trim() : "";
      throw new Error(reason || "Companion did not accept the native-edit action.");
    }
    const rawStatus = record["status"];
    const status = rawStatus === null || rawStatus === undefined ? null : parseCompanionNativeEditStatus(rawStatus);
    if (status) assertCompanionNativeEditStatusCurrent(status, normalized);
    return {
      accepted: true,
      message: optionalString(record, "message"),
      resultPath: optionalString(record, "smb_result_path"),
      status,
    };
  }

  async performNativeEditStorageAction(
    scope: CompanionNativeEditScope,
    action: CompanionNativeEditStorageActionId,
    options?: { signal?: AbortSignal }
  ): Promise<CompanionNativeEditStorageActionResult> {
    const normalized = normalizeNativeEditScope(scope);
    const path = `${COMPANION_NATIVE_EDIT_ROOT}/storage/action`;
    const headers = await this.buildNativeEditAuthHeaders("POST", path);
    const response = await this.client.post<unknown>(
      path,
      {
        account_id: normalized.accountId,
        server_url: normalized.serverUrl,
        contract_version: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
        action,
      },
      { headers, timeout: BULK_STORAGE_ACTION_TIMEOUT_MS, ...(options?.signal ? { signal: options.signal } : {}) }
    );
    const record = asRecord(response.data);
    if (!record) {
      throw new CompanionNativeEditResponseError("malformed", "Companion did not accept the native-edit storage action.");
    }
    if (record["accepted"] !== true) {
      const reason = typeof record["message"] === "string" ? record["message"].trim() : "";
      throw new Error(reason || "Companion did not accept the native-edit storage action.");
    }
    const outcomesValue = record["outcomes"];
    if (!Array.isArray(outcomesValue)) {
      throw new CompanionNativeEditResponseError("malformed", "Companion returned invalid storage action results.");
    }
    const outcomes = outcomesValue.map((value) => {
      const outcome = asRecord(value);
      if (!outcome) throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid storage result.");
      return {
        sessionId: requireString(outcome, "session_id"),
        originalName: requireBasename(outcome, "original_name"),
        result: oneOf(outcome, "result", ["removed", "kept"] as const),
        reasonCode: optionalString(outcome, "reason_code"),
        reason: requireString(outcome, "reason"),
      };
    });
    const rawStatus = record["status"];
    const status = rawStatus === null || rawStatus === undefined ? null : parseCompanionNativeEditStatus(rawStatus);
    if (status) assertCompanionNativeEditStatusCurrent(status, normalized);
    return {
      accepted: true,
      message: optionalString(record, "message"),
      outcomes,
      status,
    };
  }

  async downloadNativeEditSnapshot(
    scope: CompanionNativeEditScope,
    session: Pick<CompanionNativeEditSession, "sessionId" | "originalName">,
    options?: { signal?: AbortSignal }
  ): Promise<CompanionNativeEditDownload> {
    if (/[\\/]/.test(session.originalName) || session.originalName === "." || session.originalName === "..") {
      throw new Error("Companion returned an invalid original file name.");
    }
    const normalized = normalizeNativeEditScope(scope);
    const path = `${COMPANION_NATIVE_EDIT_ROOT}/sessions/${encodeURIComponent(session.sessionId)}/download-intent`;
    const headers = await this.buildNativeEditAuthHeaders("POST", path);
    const response = await this.client.post<unknown>(
      path,
      {
        account_id: normalized.accountId,
        server_url: normalized.serverUrl,
        contract_version: COMPANION_NATIVE_EDIT_CONTRACT_VERSION,
      },
      {
        headers,
        timeout: SHORT_NATIVE_EDIT_ACTION_TIMEOUT_MS,
        ...(options?.signal ? { signal: options.signal } : {}),
      }
    );
    const record = asRecord(response.data);
    const rawUrl = record ? optionalString(record, "url") : null;
    if (!rawUrl?.startsWith("/api/download-intents/") || hasControlCharacter(rawUrl)) {
      throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid edited-copy download.");
    }
    const companionOrigin = new URL(COMPANION_BASE_URL).origin;
    const resolved = new URL(rawUrl, companionOrigin);
    if (resolved.origin !== companionOrigin || !resolved.pathname.startsWith("/api/download-intents/")) {
      throw new CompanionNativeEditResponseError("malformed", "Companion returned an invalid edited-copy download.");
    }
    return { url: resolved.href, fileName: session.originalName };
  }

  // ── Browse ───────────────────────────────────────────────────────────────

  /**
   * List directory contents on a local drive.
   */
  async listDirectory(driveId: string, path = ""): Promise<{ path: string; items: unknown[]; total: number }> {
    const headers = await this.buildAuthHeaders("GET", `/browse/${driveId}/list?${new URLSearchParams({ path })}`);
    const response = await this.client.get(`/browse/${driveId}/list`, {
      headers,
      params: { path },
    });
    return response.data;
  }

  /**
   * Get file/directory metadata on a local drive.
   */
  async getFileInfo(driveId: string, path = ""): Promise<unknown> {
    const headers = await this.buildAuthHeaders("GET", `/browse/${driveId}/info?${new URLSearchParams({ path })}`);
    const response = await this.client.get(`/browse/${driveId}/info`, {
      headers,
      params: { path },
    });
    return response.data;
  }

  /** Create a ZIP directly from selected local paths. */
  async createArchive(
    driveId: string,
    sourcePaths: string[],
    targetPath: string,
    signal?: AbortSignal
  ): Promise<CompanionArchiveCreationResult> {
    const headers = await this.buildAuthHeaders("POST", `/browse/${driveId}/archive`);
    const response = await this.client.post<CompanionArchiveCreationResult>(
      `/browse/${driveId}/archive`,
      { source_paths: sourcePaths, target_path: targetPath },
      { headers, signal }
    );
    return response.data;
  }
}

export const companionService = new CompanionService();
export default companionService;

// ── WebSocket helpers ────────────────────────────────────────────────────────

/**
 * Build an authenticated WebSocket URL for the companion.
 *
 * The browser WebSocket API does not support custom headers, so HMAC
 * credentials are passed as query parameters on the upgrade request.
 * Returns `null` if no pairing secret is stored.
 */
export async function buildCompanionWsUrl(): Promise<string | null> {
  if (!companionSession.hasSecret()) return null;

  // Derive ws:// URL from the HTTP base URL
  const wsBase = COMPANION_BASE_URL.replace(/^http/, "ws");
  return `${wsBase}/ws?${await companionSession.getSignedQuery("GET", `${COMPANION_BASE_URL}/ws`)}`;
}
