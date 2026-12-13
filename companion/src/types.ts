/**
 * TypeScript types for the Sambee Companion app.
 *
 * These types mirror the Rust structs exposed via Tauri commands, ensuring
 * type-safe communication between the frontend and backend.
 */

/**
 * A native desktop application that can open a given file type.
 *
 * Mirrors the Rust `NativeApp` struct from `app_registry/mod.rs`.
 */
export interface NativeApp {
  /** Display name shown in the app picker (e.g. "LibreOffice Writer"). */
  name: string;

  /** Path to the application executable. */
  executable: string;

  /** Optional OS-specific handler identifier used to re-select this app later. */
  handler_id?: string | null;

  /** Optional Base64-encoded PNG icon for display in the picker UI. */
  icon: string | null;

  /** Whether this app is the OS default handler for the file type. */
  is_default: boolean;

  /** Whether the OS reports this app as a recommended/suggested handler. */
  is_recommended: boolean;
}

export interface PendingAppPickerRequest {
  extension: string;
  request_id: string;
  force_picker?: boolean;
}

export type NativeEditOverallStatus = "needs_attention" | "syncing" | "waiting" | "watching" | "ready";
export type NativeEditSessionState =
  | "watching"
  | "sync_complete"
  | "waiting_to_sync"
  | "syncing"
  | "needs_attention"
  | "not_watching"
  | "removed";
export type NativeEditObservation = "watching" | "not_watching";
export type NativeEditSyncPhase = "idle" | "capturing" | "publishing" | "needs_attention";
export type NativeEditAttentionReason =
  | "local_journal_recovery_required"
  | "storage_budget_invalid"
  | "working_file_missing"
  | "working_file_unreadable"
  | "snapshot_missing"
  | "authorization_recovery_required"
  | "write_access_revoked"
  | "destination_revision_changed"
  | "content_conflict"
  | "remote_state_unverified"
  | "storage_budget_unavailable"
  | "storage_free_space_unavailable";

export type NativeEditAction =
  | "stop_watching"
  | "resume_watching"
  | "retry_sync"
  | "check_publication_status"
  | "download_edited_copy"
  | "save_as_copy"
  | "discard_local_edits"
  | "keep_local_copy_only"
  | "resume_editing_session"
  | "remove_local_copy";

export interface NativeEditSessionStatus {
  sessionId: string;
  originalName: string;
  localName: string;
  localNameAdjusted: boolean;
  state: NativeEditSessionState;
  observation: NativeEditObservation;
  syncPhase: NativeEditSyncPhase;
  stateChangedAtEpochSeconds: number;
  pendingSnapshots: number;
  needsAttention: NativeEditAttentionReason | null;
  waitingForWriter: boolean;
  hasUncertainPublication: boolean;
  hasLocalOnlyPause: boolean;
  sizeBytes: number | null;
  fileVersion?: string | null;
  localSafety: "verified_safe" | "unverified" | "unavailable";
  appNames: string[];
  appUseAvailable: boolean;
  reclaimableBytes: number | null;
  discardReclaimableBytes?: number | null;
  discardVersion?: string | null;
  conflictCopyConfirmed?: boolean;
  confirmedConflictCopyPath?: string | null;
  actions: NativeEditAction[];
}

export interface NativeEditMigrationStatus {
  migrationId: string;
  originalName: string;
  recoverable: boolean;
  reason: string;
}

export interface NativeEditStorageSummary {
  budgetBytes: number | null;
  retainedWorkingFiles: number;
  siblings: number;
  snapshots: number;
  partialTransfers: number;
  outstandingReservations: number;
  totalCharged: number;
  sharedCaptureAllowance: number;
  policySynced?: boolean;
  autoCleanupEnabled?: boolean | null;
  cleanupRetentionHours?: number | null;
}

export interface NativeEditStatusResponse {
  runtimeAvailable: boolean;
  automaticSmbSupported: boolean;
  overall: NativeEditOverallStatus;
  startupRecoveryIssueCount?: number;
  sessions: NativeEditSessionStatus[];
  retainedCopies?: NativeEditSessionStatus[];
  reclaimableBytes?: number;
  migrations: NativeEditMigrationStatus[];
  storage: NativeEditStorageSummary | null;
}

export interface NativeEditRemovalOutcome {
  sessionId: string;
  originalName: string;
  result: "removed" | "kept";
  reasonCode: string | null;
}

export interface NativeEditRemovalResult {
  outcomes: NativeEditRemovalOutcome[];
}
