//! Response models matching the Sambee backend API contract.
//!
//! These structs produce the same JSON shapes as the Python backend's
//! Pydantic models, so the frontend needs zero model changes.

use super::timestamp::UtcTimestamp;
use serde::{Deserialize, Serialize};

/// File type discriminator — matches backend `FileType` enum.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum FileType {
    File,
    Directory,
}

/// Kind of local filesystem link represented by a directory entry.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LinkKind {
    FilesystemLink,
    WindowsShortcut,
}

/// Filesystem category of a resolved local link target.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LinkTargetType {
    File,
    Directory,
    Other,
}

/// Result state for background local link target resolution.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum LinkTargetState {
    Resolved,
    Missing,
    AccessDenied,
    Unresolvable,
    UnmappedDrive,
}

/// Display-safe target metadata for a local filesystem link.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LinkTargetInfo {
    pub name: String,
    /// Full user-facing target path, present only for targets on an exposed local drive.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(rename = "type")]
    pub target_type: LinkTargetType,
}

/// Background resolution result for a local link in a directory listing.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct LinkTargetResolution {
    pub source_path: String,
    pub state: LinkTargetState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<LinkTargetInfo>,
}

/// Batched local link target metadata for one directory.
#[derive(Debug, Serialize)]
pub struct LinkTargetListing {
    pub items: Vec<LinkTargetResolution>,
}

/// Metadata for a single file or directory.
/// Matches the backend `FileInfo` Pydantic model.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileInfo {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub file_type: FileType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<UtcTimestamp>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<UtcTimestamp>,
    pub is_readable: bool,
    pub is_hidden: bool,
    /// Companion-only metadata identifying a local filesystem link source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub link_kind: Option<LinkKind>,
}

/// Metadata for one item. The revision identifies the version of a file.
/// Matches the backend `FileDetails` Pydantic model.
#[derive(Debug, Serialize)]
pub struct FileDetails {
    #[serde(flatten)]
    pub info: FileInfo,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// A listing of directory contents.
/// Matches the backend `DirectoryListing` Pydantic model.
#[derive(Debug, Serialize)]
pub struct DirectoryListing {
    pub path: String,
    pub items: Vec<FileInfo>,
    pub total: usize,
}

/// Start a V2-pinned direct-local archive lifecycle execution.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ArchiveV2ExecutionStartRequest {
    Create {
        contract_version: ArchiveContractVersion,
        source_paths: Vec<String>,
        target_path: String,
    },
    Extract {
        contract_version: ArchiveContractVersion,
        archive_path: String,
        destination_path: String,
        destination_drive: Option<String>,
        selected_member_paths: Option<Vec<String>>,
        #[serde(default)]
        member_base_path: String,
    },
}

/// The only archive contract accepted by the V2 Companion API.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ArchiveContractVersion {
    V2,
}

/// V2 relay creation request when the local drive is the destination.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2RelayCreationLocalDestinationRequest {
    pub contract_version: ArchiveContractVersion,
    pub target_path: String,
    pub server_url: String,
    pub operation_id: String,
    pub operation_token: String,
}

/// V2 relay creation request when the local drive provides source paths.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2RelayCreationLocalSourceRequest {
    pub contract_version: ArchiveContractVersion,
    pub source_paths: Vec<String>,
    pub target_path: String,
    pub server_url: String,
    pub operation_id: String,
    pub operation_token: String,
}

/// An operation-based V2 relay creation request.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum ArchiveV2RelayCreationRequest {
    LocalDestination(ArchiveV2RelayCreationLocalDestinationRequest),
    LocalSource(ArchiveV2RelayCreationLocalSourceRequest),
}

/// Summary returned after a local archive has been written directly.
#[derive(Debug, Serialize)]
pub struct ArchiveCreationResponse {
    pub files_created: u64,
    pub directories_created: u64,
    pub source_bytes: u64,
}

/// V2-pinned cancellation request for a direct-local archive execution.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2ExecutionCancellationRequest {
    pub contract_version: ArchiveContractVersion,
    pub expected_revision: u64,
}

/// V2-pinned decision request for a direct-local archive execution.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2ExecutionDecisionRequest {
    pub contract_version: ArchiveContractVersion,
    pub expected_revision: u64,
    pub source_session_id: String,
    pub delivery_sequence: u64,
    pub decision_revision: u64,
    pub member_path: String,
    pub action: ArchiveExecutionDecisionAction,
    #[serde(default)]
    pub target_path: Option<String>,
}

/// Supported local extraction collision decisions.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ArchiveExecutionDecisionAction {
    Skip,
    SkipAll,
    Replace,
    ReplaceAll,
    ReplaceOlder,
    Rename,
    Retry,
    Ignore,
}

/// A conflict in a V2 extraction pending decision.
#[derive(Debug, Serialize)]
pub struct ArchiveExecutionConflictItem {
    pub path: String,
    pub size: Option<u64>,
    pub modified_at: Option<UtcTimestamp>,
}

/// The complete V2 decision state currently awaiting local user input.
#[derive(Debug, Serialize)]
#[serde(untagged)]
pub enum ArchiveExecutionPendingDecision {
    Collision {
        kind: &'static str,
        source_session_id: String,
        delivery_sequence: u64,
        decision_revision: u64,
        member_path: String,
        is_directory: bool,
        allowed_actions: Vec<String>,
        source: ArchiveExecutionConflictItem,
        target: ArchiveExecutionConflictItem,
    },
    MemberError {
        kind: &'static str,
        source_session_id: String,
        delivery_sequence: u64,
        decision_revision: u64,
        member_path: String,
        target_path: String,
        message: String,
        partial_output: bool,
        allowed_actions: Vec<String>,
    },
}

/// V2 relay extraction request when the local drive provides the ZIP source.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2RelayExtractionLocalSourceRequest {
    pub contract_version: ArchiveContractVersion,
    pub archive_path: String,
    pub operation_id: String,
}

/// V2 relay extraction request when the local drive receives output.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2RelayExtractionLocalDestinationRequest {
    pub contract_version: ArchiveContractVersion,
    pub destination_path: String,
    pub operation_id: String,
}

/// One browser-approved, source-fenced decision for a retained local ZIP relay source.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArchiveV2RelayExtractionDecisionRequest {
    pub source_session_id: String,
    pub delivery_sequence: u64,
    pub decision_revision: u64,
    pub action: String,
    pub member_path: String,
    pub target_path: Option<String>,
}

/// An operation-based V2 relay extraction request.
#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum ArchiveV2RelayExtractionRequest {
    LocalSource(ArchiveV2RelayExtractionLocalSourceRequest),
    LocalDestination(ArchiveV2RelayExtractionLocalDestinationRequest),
}

/// Summary returned after a local archive extraction completes.
#[derive(Debug, Serialize)]
pub struct ArchiveExtractionResponse {
    pub members_processed: u64,
    pub members_completed: u64,
    pub members_skipped: u64,
    pub encrypted_members_skipped: u64,
    pub unsupported_compression_members_skipped: u64,
    pub members_failed: u64,
    pub files_extracted: u64,
    pub directories_created: u64,
    pub extracted_bytes: u64,
    pub files_replaced: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub phase: Option<&'static str>,
}

/// Current lifecycle state for a short-lived Companion archive execution.
#[derive(Debug, Serialize)]
pub struct ArchiveExecutionResponse {
    pub contract_version: ArchiveContractVersion,
    pub execution_id: String,
    pub kind: String,
    pub phase: String,
    pub revision: u64,
    pub progress: ArchiveExecutionProgress,
    pub cancellation_requested: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aggregate_counters: Option<ArchiveExtractionAggregate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub directories_created: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files_created: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", rename = "pendingDecision")]
    pub pending_decision: Option<ArchiveExecutionPendingDecision>,
}

/// Aggregate-only extraction outcomes owned by the retained ZIP source.
#[derive(Debug, Serialize)]
pub struct ArchiveExtractionAggregate {
    pub members_processed: u64,
    pub members_completed: u64,
    pub members_skipped: u64,
    pub encrypted_members_skipped: u64,
    pub unsupported_compression_members_skipped: u64,
    pub members_failed: u64,
    pub files_extracted: u64,
    pub directories_created: u64,
    pub extracted_bytes: u64,
    pub files_replaced: u64,
}

/// Contract-shaped aggregate progress counters for an archive lifecycle execution.
#[derive(Debug, Serialize)]
pub struct ArchiveExecutionProgress {
    #[serde(rename = "completedMembers")]
    pub completed_members: u64,
    #[serde(skip_serializing_if = "Option::is_none", rename = "totalMembers")]
    pub total_members: Option<u64>,
    #[serde(rename = "skippedMembers")]
    pub skipped_members: u64,
    #[serde(rename = "failedMembers")]
    pub failed_members: u64,
    #[serde(rename = "processedBytes")]
    pub processed_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none", rename = "totalBytes")]
    pub total_bytes: Option<u64>,
}

/// Stable identity for a locally hosted archive.
#[derive(Debug, Serialize)]
pub struct ArchiveIdentity {
    pub path: String,
    pub size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<UtcTimestamp>,
}

/// Whether an archive entry can be activated by the current Companion capability.
///
/// Directories are always readable because they can be navigated, even though
/// they do not expose member bytes for download or preview.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ArchiveEntryState {
    Readable,
    Blocked,
    Unavailable,
}

/// Metadata for a single immediate virtual archive child.
#[derive(Debug, Serialize)]
pub struct ArchiveEntryInfo {
    pub name: String,
    pub path: String,
    #[serde(rename = "type")]
    pub file_type: FileType,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compressed_size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compression_method: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crc32: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at: Option<UtcTimestamp>,
    pub state: ArchiveEntryState,
    pub is_hidden: bool,
}

/// A bounded page of virtual ZIP directory entries.
#[derive(Debug, Serialize)]
pub struct ArchiveDirectoryListing {
    pub archive: ArchiveIdentity,
    pub path: String,
    pub items: Vec<ArchiveEntryInfo>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    pub page_size: usize,
}

/// The final local-drive target selected for an activation request.
#[derive(Debug, Serialize)]
pub struct ActivationResolution {
    /// Companion drive ID containing the canonical target.
    pub drive_id: String,
    /// Canonical target path relative to `drive_id`.
    pub path: String,
    /// Metadata for the target used to choose navigation or file opening.
    pub item: FileInfo,
}

/// A mounted drive / volume visible to the companion.
#[derive(Debug, Clone, Serialize)]
pub struct DriveInfo {
    pub id: String,
    pub name: String,
    pub drive_type: DriveType,
}

/// Classification of a drive's physical/logical type.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
#[allow(dead_code)]
pub enum DriveType {
    Fixed,
    Removable,
    Network,
    Virtual,
    #[default]
    Unknown,
}

/// Health check response.
#[derive(Debug, Serialize)]
pub struct HealthResponse {
    pub status: String,
    pub paired: bool,
    pub auth_protocol_version: u32,
}

/// Public pairing state for the current browser origin.
#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum PublicPairingStatus {
    Unpaired,
    PendingLocalApproval,
    Paired,
}

/// Response from `POST /api/pair/initiate`.
#[derive(Debug, Serialize)]
pub struct PairInitiateResponse {
    pub pairing_id: String,
    pub nonce_companion: String,
}

/// Response from `POST /api/pair/confirm`.
#[derive(Debug, Serialize)]
pub struct PairConfirmResponse {
    pub secret: String,
}

/// Public pairing status for the current browser origin.
#[derive(Debug, Serialize)]
pub struct PairStatusResponse {
    pub current_origin: Option<String>,
    pub current_origin_paired: bool,
    pub status: PublicPairingStatus,
}

/// Response from `POST /api/pair/test`.
#[derive(Debug, Serialize)]
pub struct PairTestResponse {
    pub status: String,
    pub message: String,
    pub origin: String,
}

/// Browser-sourced localization update payload.
#[derive(Debug, Deserialize)]
pub struct LocalizationSyncRequest {
    pub language: String,
    pub regional_locale: String,
    pub updated_at: String,
}

/// Companion localization state synchronized from the browser.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CompanionLocalizationState {
    pub language: String,
    pub regional_locale: String,
    pub updated_at: UtcTimestamp,
    pub source_origin: String,
}

/// Response after attempting to sync browser localization.
#[derive(Debug, Serialize)]
#[allow(dead_code)]
pub struct LocalizationSyncResponse {
    pub applied: bool,
    #[serde(flatten)]
    pub state: CompanionLocalizationState,
}

/// Response from `POST /api/browse/{drive}/upload`.
/// Matches the backend `UploadResponse` Pydantic model.
#[derive(Debug, Serialize)]
#[allow(dead_code)]
pub struct UploadResponse {
    pub status: String,
    pub path: String,
    pub size: u64,
    pub last_modified: Option<String>,
    pub revision: Option<String>,
}

/// Opaque edit-lock control material sent by a browser editor.
#[derive(Debug, Deserialize)]
pub struct EditLockControlRequest {
    pub operation_id: String,
    pub lock_id: String,
    pub lock_capability: String,
}

/// Active edit-lock state returned to a browser editor.
#[derive(Debug, Serialize)]
pub struct EditLockResponse {
    pub lock_id: String,
    pub lock_capability: String,
    pub operation_id: String,
    pub file_path: String,
    pub locked_by: String,
    pub locked_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revision: Option<String>,
}

/// Display-safe edit-lock status that intentionally omits secret material.
#[derive(Debug, Serialize)]
pub struct EditLockStatusResponse {
    pub locked: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_by: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub locked_at: Option<String>,
}

/// Conflict detail for copy/move when the destination already exists.
/// Matches the backend `ConflictInfo` Pydantic model.
#[derive(Debug, Serialize)]
pub struct ConflictInfo {
    pub existing_file: FileInfo,
    pub incoming_file: FileInfo,
}

/// Response for directory search (quick navigate).
/// Matches the backend `DirectorySearchResult` Pydantic model.
#[derive(Clone, Debug, Serialize)]
pub struct ScanProgress {
    pub phase: &'static str,
    pub parents_done: usize,
    pub parents_queued: usize,
    pub directories_found: usize,
    pub started_at_ms: i64,
}

#[derive(Debug, Serialize)]
pub struct DirectoryIssueDetail {
    pub path: String,
    pub code: &'static str,
    pub scope: &'static str,
}

#[derive(Debug, Serialize)]
pub struct DirectorySearchStatus {
    pub cache_state: String,
    pub directory_count: usize,
    pub search_contract_version: Option<u32>,
    pub accepted_revision: Option<i64>,
    pub coverage: Option<String>,
    pub coverage_issue_count: usize,
    pub issue_details_available: bool,
    pub status_message: Option<String>,
    pub source_unavailable: bool,
    pub source_removable: bool,
    /// Time until a search can reopen paused media, or zero when it can retry now.
    pub reopen_after_ms: Option<u64>,
    pub monitoring_state: Option<String>,
    pub retry_after_ms: Option<u64>,
    /// Earliest scheduled verification as Unix time, or zero when ready to start.
    pub next_verification_at_ms: Option<i64>,
    pub scan_progress: Option<ScanProgress>,
}

#[derive(Debug, Serialize)]
pub struct DirectorySearchResult {
    #[serde(flatten)]
    pub status: DirectorySearchStatus,
    pub results: Vec<String>,
    pub total_matches: usize,
    pub scope_not_indexed: bool,
    pub match_ranks: std::collections::HashMap<String, i64>,
    pub matched_term_counts: std::collections::HashMap<String, usize>,
    pub issue_details: Option<Vec<DirectoryIssueDetail>>,
    pub issue_details_incomplete: bool,
    pub last_verified_at_ms: Option<i64>,
}

impl std::ops::Deref for DirectorySearchResult {
    type Target = DirectorySearchStatus;

    fn deref(&self) -> &Self::Target {
        &self.status
    }
}

/// Availability state for a Companion local-drive capacity reading.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DriveCapacityAvailability {
    Available,
    Collecting,
    Unsupported,
    PermissionDenied,
    Offline,
    Timeout,
    Stale,
    Invalid,
    Unavailable,
}

/// Space accounting semantics reported by the underlying operating system.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DriveSpaceSemantics {
    PosixUnprivilegedBlocks,
    CallerQuota,
}

/// Cached or unavailable capacity snapshot for one exposed Companion drive.
#[derive(Debug, Clone, Serialize)]
pub struct DriveCapacityItem {
    pub id: String,
    pub name: String,
    pub drive_type: DriveType,
    pub availability: DriveCapacityAvailability,
    pub semantics: DriveSpaceSemantics,
    pub available_bytes: Option<u64>,
    pub total_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actual_free_bytes: Option<u64>,
    pub sampled_at: Option<UtcTimestamp>,
    pub age_seconds: Option<f64>,
    pub is_stale: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Immediate non-blocking local-drive capacity snapshot returned by `GET /api/drives/capacity`.
#[derive(Debug, Clone, Serialize)]
pub struct DriveCapacityListing {
    pub generated_at: UtcTimestamp,
    pub items: Vec<DriveCapacityItem>,
}

#[cfg(test)]
mod tests {
    use super::{
        ArchiveV2ExecutionCancellationRequest, ArchiveV2ExecutionDecisionRequest, ArchiveV2ExecutionStartRequest,
        ArchiveV2RelayCreationRequest, ArchiveV2RelayExtractionRequest,
    };

    #[test]
    fn accepts_only_strict_v2_direct_local_execution_requests() {
        assert!(matches!(
            serde_json::from_str::<ArchiveV2ExecutionStartRequest>(
                r#"{"kind":"create","contract_version":"v2","source_paths":["source.txt"],"target_path":"archive.zip"}"#
            ),
            Ok(ArchiveV2ExecutionStartRequest::Create { .. })
        ));
        assert!(matches!(
            serde_json::from_str::<ArchiveV2ExecutionStartRequest>(
                r#"{"kind":"extract","contract_version":"v2","archive_path":"archive.zip","destination_path":"output","selected_member_paths":["docs"]}"#
            ),
            Ok(ArchiveV2ExecutionStartRequest::Extract {
                selected_member_paths: Some(paths),
                ..
            }) if paths == ["docs"]
        ));
        assert!(serde_json::from_str::<ArchiveV2ExecutionStartRequest>(
            r#"{"kind":"extract","contract_version":"v1","archive_path":"archive.zip","destination_path":"output"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ArchiveV2ExecutionStartRequest>(
            r#"{"kind":"create","contract_version":"v2","source_paths":["source.txt"],"target_path":"archive.zip","archive_path":"archive.zip"}"#
        )
        .is_err());
    }

    #[test]
    fn accepts_strict_normalized_v2_relay_requests() {
        assert!(matches!(
            serde_json::from_str::<ArchiveV2RelayCreationRequest>(
                r#"{"contract_version":"v2","source_paths":["source.txt"],"target_path":"archive.zip","server_url":"http://localhost:3000","operation_id":"a8ddf5e8-4d57-46ca-ae79-80bc85610d23","operation_token":"token"}"#
            ),
            Ok(ArchiveV2RelayCreationRequest::LocalSource(_))
        ));
        assert!(matches!(
            serde_json::from_str::<ArchiveV2RelayExtractionRequest>(
                r#"{"contract_version":"v2","destination_path":"output","operation_id":"a8ddf5e8-4d57-46ca-ae79-80bc85610d23"}"#
            ),
            Ok(ArchiveV2RelayExtractionRequest::LocalDestination(_))
        ));
        assert!(serde_json::from_str::<ArchiveV2RelayExtractionRequest>(
            r#"{"contract_version":"v2","destination_path":"output","server_url":"http://localhost:3000","operation_id":"a8ddf5e8-4d57-46ca-ae79-80bc85610d23","operation_token":"token"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ArchiveV2RelayExtractionRequest>(
            r#"{"contract_version":"v2","archive_path":"archive.zip","destination_path":"output","server_url":"http://localhost:3000","operation_id":"a8ddf5e8-4d57-46ca-ae79-80bc85610d23","operation_token":"token"}"#
        )
        .is_err());
        assert!(serde_json::from_str::<ArchiveV2RelayCreationRequest>(
            r#"{"contract_version":"v1","target_path":"archive.zip","server_url":"http://localhost:3000","operation_id":"a8ddf5e8-4d57-46ca-ae79-80bc85610d23","operation_token":"token"}"#
        )
        .is_err());
    }

    #[test]
    fn rejects_legacy_revision_aliases_in_v2_requests() {
        assert!(
            serde_json::from_str::<ArchiveV2ExecutionCancellationRequest>(r#"{"contract_version":"v2","expectedRevision":2}"#).is_err()
        );
        assert!(serde_json::from_str::<ArchiveV2ExecutionDecisionRequest>(
            r#"{"contract_version":"v2","expectedRevision":2,"member_path":"source.txt","action":"skip"}"#
        )
        .is_err());
    }
}
