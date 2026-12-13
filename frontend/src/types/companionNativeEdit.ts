export const COMPANION_NATIVE_EDIT_CONTRACT_VERSION = 1 as const;
export const NATIVE_SMB_UNSUPPORTED_PLATFORM_MESSAGE =
  "Native SMB editing is available only on Windows with a compatible Sambee Companion. Open the file in a Sambee viewer or use a supported system.";

export type CompanionNativeEditPlatform = "windows" | "macos" | "linux" | "unsupported";

export type CompanionNativeEditConnectionState = "connected" | "unpaired" | "pairing_required" | "update_required" | "unavailable";

export type CompanionNativeEditSessionState =
  | "watching"
  | "waiting_to_sync"
  | "syncing"
  | "sync_complete"
  | "needs_attention"
  | "not_watching"
  | "removed";

export type CompanionNativeEditObservationState = "watching" | "not_watching";

export type CompanionNativeEditSyncPhase = "idle" | "capturing" | "publishing" | "waiting" | "needs_attention";

export type CompanionNativeEditLocalSafety = "verified_safe" | "unverified" | "unavailable";
export type CompanionNativeEditAppUse = "checking" | "in_use" | "none" | "unavailable";

export type CompanionNativeEditOverallStatus = "needs_attention" | "syncing" | "waiting" | "watching" | "ready";

export type CompanionNativeEditActionId =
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

export type CompanionNativeEditStorageActionId = "remove_stopped_local_copies";

export interface CompanionNativeEditScope {
  accountId: string;
  serverUrl: string;
}

export type NativeSmbEditCapability =
  | { state: "checking"; reason: string | null }
  | { state: "supported"; contractVersion: typeof COMPANION_NATIVE_EDIT_CONTRACT_VERSION; reason: string }
  | { state: "unavailable"; code: string; reason: string };

export interface CompanionNativeEditAction {
  id: CompanionNativeEditActionId;
  safe: boolean;
  confirmationRequired: boolean;
  requiresExplicitDiscardConfirmation?: boolean;
}

export type CompanionNativeEditStorageAction = Omit<CompanionNativeEditAction, "id" | "requiresExplicitDiscardConfirmation"> & {
  id: CompanionNativeEditStorageActionId;
};

export interface CompanionNativeEditActionOptions {
  discardVersion?: string;
  confirmedDiscardWithoutCopy?: boolean;
}

export interface CompanionNativeEditSession {
  sessionId: string;
  connectionId: string;
  originalName: string;
  localName: string;
  localNameAdjusted: boolean;
  localNameReason: string | null;
  state: CompanionNativeEditSessionState;
  observationState: CompanionNativeEditObservationState;
  syncPhase: CompanionNativeEditSyncPhase;
  reasonCode: string;
  reason: string;
  stateChangedAt: string;
  localSafety: CompanionNativeEditLocalSafety;
  appUse: CompanionNativeEditAppUse;
  appNames: readonly string[];
  sizeBytes: number | null;
  reclaimableBytes: number | null;
  discardReclaimableBytes?: number | null;
  discardVersion?: string | null;
  conflictCopyConfirmed?: boolean;
  confirmedConflictCopyPath?: string | null;
  actions: readonly CompanionNativeEditAction[];
}

export interface CompanionNativeEditStatus {
  contractVersion: typeof COMPANION_NATIVE_EDIT_CONTRACT_VERSION;
  accountId: string;
  serverUrl: string;
  generatedAt: string;
  freshUntil: string;
  overallStatus?: CompanionNativeEditOverallStatus;
  pendingSyncCount?: number;
  connection: {
    state: CompanionNativeEditConnectionState;
    reasonCode: string;
    reason: string;
  };
  capability: {
    automaticSync: boolean;
    platform: CompanionNativeEditPlatform;
    serverContractVersion: number | null;
    companionContractVersion: number | null;
    reasonCode: string;
    reason: string;
  };
  sessions: readonly CompanionNativeEditSession[];
  recentSessions: readonly CompanionNativeEditSession[];
  storage: {
    usedBytes: number | null;
    budgetBytes: number | null;
    siblingsBytes: number;
    reclaimableBytes: number;
    retainedCopies: readonly CompanionNativeEditSession[];
    actions: readonly CompanionNativeEditStorageAction[];
  } | null;
}

export interface CompanionNativeEditActionResult {
  accepted: boolean;
  message: string | null;
  resultPath: string | null;
  status: CompanionNativeEditStatus | null;
}

export interface CompanionNativeEditStorageActionOutcome {
  sessionId: string;
  originalName: string;
  result: "removed" | "kept";
  reasonCode: string | null;
  reason: string;
}

export interface CompanionNativeEditStorageActionResult {
  accepted: boolean;
  message: string | null;
  outcomes: readonly CompanionNativeEditStorageActionOutcome[];
  status: CompanionNativeEditStatus | null;
}

export interface CompanionNativeEditDownload {
  url: string;
  fileName: string;
}
