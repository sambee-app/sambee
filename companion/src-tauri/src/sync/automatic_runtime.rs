//! Runtime for persistent automatic SMB native editing.
//!
//! The domain model lives in [`super::automatic`]. This module owns the
//! bounded observer, capture and publication workers, protected grant storage,
//! startup restoration, and shutdown coordination.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::Engine;
use log::{error, warn};
use notify::{Event, RecommendedWatcher, RecursiveMode, Watcher};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use thiserror::Error;
use tokio::sync::{mpsc, Mutex, Notify, Semaphore};
use uuid::Uuid;

#[cfg(any(windows, test))]
use super::automatic::LocalOnlyReceiptOutcome;
use super::automatic::{
    atomic_write_json, delete_reconciled_snapshot, digest_file_bounded, import_legacy_operation_sidecars, reconcile_snapshot_files,
    AttentionReason, AttentionState, AutomaticStorageLayout, AutomaticSyncError, AutomaticTargetStore, ContentDigest, LegacyImportLimits,
    LegacyOperationImport, ObservationState, OrphanSnapshotDisposition, RemovalBlocker, RemovalCheck, RemovalEligibility,
    ResumeWatchingProof, ResumeWatchingRequest, RetainedStorageEntry, SnapshotAccountingRetention, SnapshotDeliveryState,
    StorageAccounting, StorageEntryKind, StorageReservationPurpose, StorageUsage, SyncPhase, TargetIdentity, TargetLifecycle,
    TargetSession, WorkingCopyLocation, WorkingFileObservation,
};
#[cfg(windows)]
use super::automatic::{resolve_windows_local_name, CaptureEnqueueOutcome, PublicationAttemptKind, RemovalReason, WindowsPathLimits};
#[cfg(any(windows, test))]
use super::automatic::{GrantMetadataReference, ProtectedSecretEnvelope, PublicationAttempt, SnapshotRecord, VerifiedTargetScope};
use super::native_edit_client::NativeEditClientError;
#[cfg(windows)]
use super::native_edit_client::{
    NativeEditClient, NativeEditGrantContext, NativeEditGrantExchangeRequest, NativeEditId, NativeEditLockContext,
    NativeEditPublicationMode, NativeEditRemoteState, NativeEditSaveIntentRequest, NativeEditSecret, NativeEditSha256,
};
#[cfg(any(windows, test))]
use super::native_edit_client::{NativeEditPublicationCertainty, NativeEditSaveState};
use crate::http_client::SambeeHttpClientStore;
#[cfg(windows)]
use crate::native_edit_safety::protected_capture::{
    capture_protected_file, remove_immutable_file, rename_snapshot_write_through, CaptureLimits, CaptureRequest,
};
#[cfg(windows)]
use crate::native_edit_safety::safe_removal::{remove_confirmed_file, RemovalExpectation, SafeRemovalError};
use crate::native_edit_safety::{dpapi, protected_capture::CaptureError, restart_manager};
use crate::uri::SambeeUri;

const DEVICE_ID_JOURNAL: &str = "device-id.json";
const STORAGE_LEDGER_JOURNAL: &str = "storage-accounting.json";
const MIGRATION_JOURNAL: &str = "legacy-migration-v1.json";
const RUNTIME_FORMAT_VERSION: u16 = 1;
const DEFAULT_STORAGE_BUDGET_BYTES: u64 = 32 * 1024 * 1024 * 1024;
const MAX_INVENTORY_SESSIONS: usize = 1024;
const MAX_FILES_PER_RECONCILE: usize = 16_384;
const MAX_MIGRATIONS_PER_SCAN: usize = 128;
const MAX_WORK_TARGETS_PER_CYCLE: usize = 16;
const MAX_CAPTURE_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const OBSERVER_WAKE_CAPACITY: usize = 32;
const OBSERVER_DEBOUNCE: Duration = Duration::from_millis(350);
const PERIODIC_RECONCILE_INTERVAL: Duration = Duration::from_secs(5);
const MAX_SHUTDOWN_SETTLE: Duration = Duration::from_secs(10);
const MAX_CONCURRENT_PUBLICATIONS: usize = 4;
const CAPTURE_RETRY_INITIAL: Duration = Duration::from_millis(500);
const CAPTURE_RETRY_MAX: Duration = Duration::from_secs(15);

#[derive(Clone, Debug, Eq, PartialEq)]
struct NativeEditRoutingHints {
    account_id: String,
    destination_revision: String,
}

/// Runtime setup, startup, network, or filesystem failure.
#[derive(Debug, Error)]
pub enum AutomaticRuntimeError {
    #[error("Automatic SMB native editing is available only on Windows with DPAPI and protected capture support")]
    UnsupportedPlatform,
    #[error("Automatic native-edit runtime is shutting down; no new work was accepted")]
    ShuttingDown,
    #[error("Automatic native-edit request does not match contract V1: {0}")]
    ContractMismatch(&'static str),
    #[error("{0}")]
    Rejected(String),
    #[error("{0}")]
    Domain(#[from] AutomaticSyncError),
    #[error("Native-edit V1 request failed: {0}")]
    Client(#[from] NativeEditClientError),
    #[error("Windows could not protect or recover the automatic grant: {0}")]
    Credential(#[from] dpapi::DpapiError),
    #[error("Protected capture did not complete: {0}")]
    Capture(#[from] CaptureError),
    #[cfg(windows)]
    #[error("Protected local-file replacement did not complete: {0}")]
    SafeRemoval(#[from] SafeRemovalError),
    #[error("Automatic native-edit filesystem operation failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("Automatic native-edit journal could not be decoded")]
    InvalidJournal,
}

/// Result of one deep-link open. It never contains a local path or secret.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenUriOutcome {
    pub session_id: String,
    pub attached: bool,
    pub opened: bool,
    pub watching: bool,
    pub message: String,
}

/// Verified account and server scope required by all later status actions.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AutomaticRuntimeScope {
    pub account_id: String,
    pub server_scope: String,
}

/// Browser-safe inventory projection. It deliberately excludes local paths and credentials.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticSessionView {
    pub session_id: String,
    pub account_id: String,
    pub server_scope: String,
    pub server_url: String,
    pub connection_id: String,
    pub original_name: String,
    pub local_name: String,
    pub local_name_adjusted: bool,
    pub observation: ObservationState,
    pub sync_phase: SyncPhase,
    pub lifecycle: TargetLifecycle,
    pub state_changed_at_epoch_seconds: u64,
    pub pending_snapshots: usize,
    pub has_pending_capture: bool,
    pub has_uncertain_publication: bool,
    pub has_local_only_pause: bool,
    pub needs_attention: Option<AttentionReason>,
    pub waiting_for_writer: bool,
    pub has_confirmed_save: bool,
    pub size_bytes: Option<u64>,
}

/// Read-only health projection for one retained session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutomaticSessionHealth {
    pub local_safety: AutomaticLocalSafety,
    pub app_use: AutomaticApplicationUse,
}

/// Whether the retained working copy has passed a bounded local safety check.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AutomaticLocalSafety {
    VerifiedSafe,
    Unverified,
    Unavailable,
}

/// Display-only application-use result from Windows Restart Manager.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum AutomaticApplicationUse {
    InUse(Vec<String>),
    None,
    Unavailable,
}

/// Internal action facts. It never contains a local path or grant secret.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct AutomaticSessionControl {
    pub has_pending_capture: bool,
    pub has_local_only_pause: bool,
    pub can_resume_local_only: bool,
    pub local_only_save_id: Option<String>,
    pub uncertain_save_id: Option<String>,
    pub download_snapshot_id: Option<String>,
    pub never_sent_snapshot_id: Option<String>,
}

/// Browser-safe immutable snapshot state.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticSnapshotView {
    pub snapshot_id: String,
    pub capture_generation: u64,
    pub content_sha256: String,
    pub byte_length: u64,
    pub state: SnapshotDeliveryState,
}

/// Safe result of a Save as copy publication.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticPublicationOutcome {
    pub session_id: String,
    pub snapshot_id: String,
    pub save_id: String,
    pub destination_path: String,
}

/// Browser-safe storage state.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticStorageSummary {
    pub budget_bytes: u64,
    pub retained_working_files: u64,
    pub siblings: u64,
    pub snapshots: u64,
    pub partial_transfers: u64,
    pub outstanding_reservations: u64,
    pub total_charged: u64,
    pub shared_capture_allowance: u64,
}

/// Safe migration projection for a later status surface.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnresolvedMigrationView {
    pub migration_id: String,
    pub original_name: String,
    pub reason: String,
    pub state: MigrationState,
    pub recoverable: bool,
}

/// Startup restoration and non-fatal recovery report.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AutomaticStartupReport {
    pub restored_sessions: usize,
    pub watching_sessions: usize,
    pub publications_marked_uncertain: usize,
    pub interrupted_captures: usize,
    pub migration_records: usize,
    pub recovery_issues: usize,
}

/// Current applicability of one safe-removal check.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SafeRemovalPreparation {
    pub eligibility: RemovalEligibility,
    pub check: RemovalCheck,
    pub applications: Vec<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MigrationState {
    NeedsRecovery,
    Adopted,
    Discarded,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct DeviceIdJournal {
    format_version: u16,
    device_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct MigrationRecord {
    migration_id: String,
    source_sidecar: PathBuf,
    legacy_operation_reference: Option<String>,
    server_scope: String,
    connection_id: String,
    canonical_target: String,
    local_working_path: PathBuf,
    original_name: String,
    local_name: String,
    had_legacy_lock_context: bool,
    state: MigrationState,
    reason: String,
    adopted_session_id: Option<String>,
}

impl MigrationRecord {
    fn from_import(value: LegacyOperationImport) -> Self {
        Self {
            migration_id: Uuid::new_v4().to_string(),
            source_sidecar: value.source_sidecar,
            legacy_operation_reference: value.legacy_operation_reference,
            server_scope: value.server_scope,
            connection_id: value.connection_id,
            canonical_target: value.canonical_target,
            local_working_path: value.local_working_path,
            original_name: value.original_name,
            local_name: value.local_name,
            had_legacy_lock_context: value.had_legacy_lock_context,
            state: MigrationState::NeedsRecovery,
            reason: "The legacy edit cannot be verified without a current V1 grant. Its path and data remain unchanged; export or discard recovery is available.".to_string(),
            adopted_session_id: None,
        }
    }

    fn to_import(&self) -> LegacyOperationImport {
        LegacyOperationImport {
            source_sidecar: self.source_sidecar.clone(),
            legacy_operation_reference: self.legacy_operation_reference.clone(),
            server_scope: self.server_scope.clone(),
            connection_id: self.connection_id.clone(),
            canonical_target: self.canonical_target.clone(),
            local_working_path: self.local_working_path.clone(),
            original_name: self.original_name.clone(),
            local_name: self.local_name.clone(),
            had_legacy_lock_context: self.had_legacy_lock_context,
            local_digest: None,
            local_byte_length: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct MigrationJournal {
    format_version: u16,
    scan_complete: bool,
    records: Vec<MigrationRecord>,
}

impl Default for MigrationJournal {
    fn default() -> Self {
        Self {
            format_version: RUNTIME_FORMAT_VERSION,
            scan_complete: false,
            records: Vec::new(),
        }
    }
}

#[derive(Clone, Default)]
struct RetryState {
    capture_attempt: u8,
    capture_not_before: Option<std::time::Instant>,
    publication_not_before: Option<std::time::Instant>,
    waiting_for_writer: bool,
    #[cfg_attr(not(windows), allow(dead_code))]
    last_clean_stat: Option<(u64, Option<SystemTime>, ContentDigest)>,
}

struct RuntimeState {
    sessions: BTreeMap<TargetIdentity, TargetSession>,
    accounting: StorageAccounting,
    migrations: MigrationJournal,
    retries: BTreeMap<TargetIdentity, RetryState>,
    scan_cursor: usize,
    recovery_issues: usize,
    migration_issue: Option<String>,
}

struct RuntimeInner {
    app: AppHandle,
    store: AutomaticTargetStore,
    http_clients: SambeeHttpClientStore,
    device_id: String,
    state: Mutex<RuntimeState>,
    open_gate: Mutex<()>,
    target_locks: Mutex<BTreeMap<TargetIdentity, Arc<Mutex<()>>>>,
    accepting_work: AtomicBool,
    started: AtomicBool,
    watcher_dirty: AtomicBool,
    active_work: AtomicUsize,
    observer: Mutex<Option<RecommendedWatcher>>,
    wake: mpsc::Sender<()>,
    wake_rx: Mutex<Option<mpsc::Receiver<()>>>,
    shutdown: Notify,
    worker: Mutex<Option<tokio::task::JoinHandle<()>>>,
    publication_slots: Arc<Semaphore>,
}

/// Persistent automatic SMB native-edit runtime.
#[derive(Clone)]
pub struct AutomaticNativeEditRuntime {
    inner: Arc<RuntimeInner>,
}

impl AutomaticNativeEditRuntime {
    /// Construct the runtime under the Tauri per-user application-data directory.
    pub fn new(
        app: AppHandle,
        app_data_directory: impl Into<PathBuf>,
        http_clients: SambeeHttpClientStore,
    ) -> Result<Self, AutomaticRuntimeError> {
        let layout = AutomaticStorageLayout::from_app_data_directory(app_data_directory)?;
        layout.ensure_private_directories()?;
        let device_id = load_or_create_device_id(&layout)?;
        let (wake, wake_rx) = mpsc::channel(OBSERVER_WAKE_CAPACITY);
        Ok(Self {
            inner: Arc::new(RuntimeInner {
                app,
                store: AutomaticTargetStore::new(layout),
                http_clients,
                device_id,
                state: Mutex::new(RuntimeState {
                    sessions: BTreeMap::new(),
                    accounting: StorageAccounting::new(DEFAULT_STORAGE_BUDGET_BYTES),
                    migrations: MigrationJournal::default(),
                    retries: BTreeMap::new(),
                    scan_cursor: 0,
                    recovery_issues: 0,
                    migration_issue: None,
                }),
                open_gate: Mutex::new(()),
                target_locks: Mutex::new(BTreeMap::new()),
                accepting_work: AtomicBool::new(true),
                started: AtomicBool::new(false),
                watcher_dirty: AtomicBool::new(true),
                active_work: AtomicUsize::new(0),
                observer: Mutex::new(None),
                wake,
                wake_rx: Mutex::new(Some(wake_rx)),
                shutdown: Notify::new(),
                worker: Mutex::new(None),
                publication_slots: Arc::new(Semaphore::new(MAX_CONCURRENT_PUBLICATIONS)),
            }),
        })
    }

    /// Restore durable state, reconcile interrupted work, and start the one observer/worker.
    pub async fn start(&self) -> Result<AutomaticStartupReport, AutomaticRuntimeError> {
        if self.inner.started.swap(true, Ordering::AcqRel) {
            return Err(AutomaticRuntimeError::Rejected(
                "Automatic native-edit runtime is already started".to_string(),
            ));
        }

        let inventory = self.inner.store.load_inventory(MAX_INVENTORY_SESSIONS);
        let mut sessions = BTreeMap::new();
        let mut report = AutomaticStartupReport {
            recovery_issues: inventory.issues.len(),
            ..AutomaticStartupReport::default()
        };
        for mut session in inventory.sessions {
            let working_path = self.working_path(&session);
            let observation_result = if session.pending_smb_reset.is_some() {
                #[cfg(windows)]
                {
                    self.observe_reset_candidate(&session, working_path.as_deref())
                        .await
                        .map(|result| result.map(|(observation, _)| observation))
                }
                #[cfg(not(windows))]
                {
                    Ok(None)
                }
            } else {
                observe_working_file(working_path.as_deref()).await
            };
            let present_snapshot_ids = present_snapshot_ids(self.inner.store.layout(), &session);
            let (reconciliation, observation_failure) =
                reconcile_startup_session(&mut session, observation_result, &present_snapshot_ids, epoch_seconds());
            if let Some(message) = observation_failure {
                report.recovery_issues += 1;
                warn!(
                    "Automatic startup observation failed for target {}; other sessions will continue: {}",
                    session.identity.stable_hash(),
                    message
                );
            }
            if session.pending_smb_reset.is_some() {
                report.recovery_issues += 1;
                warn!(
                    "The interrupted SMB reset could not be verified for target {}; sync remains paused",
                    session.identity.stable_hash()
                );
            }
            report.interrupted_captures += usize::from(reconciliation.interrupted_capture_rescan_required);
            report.publications_marked_uncertain += reconciliation.publications_marked_uncertain;
            report.recovery_issues += reconciliation.missing_unresolved_snapshots.len();
            self.inner.store.save(&session)?;
            sessions.insert(session.identity.clone(), session);
        }

        let reconciliation = reconcile_snapshot_files(
            self.inner.store.layout(),
            &sessions.values().cloned().collect::<Vec<_>>(),
            MAX_FILES_PER_RECONCILE,
        );
        report.recovery_issues += reconciliation.issues.len();
        self.delete_authorized_snapshot_reconciliations(&reconciliation, &mut sessions)?;

        let (mut migrations, migration_issue) = self.restore_or_scan_migration();
        let reconciled_migrations = reconcile_completed_migration_adoptions(&mut migrations, &sessions);
        if reconciled_migrations > 0 {
            if let Err(error) = atomic_write_json(&self.migration_journal_path(), &migrations) {
                warn!("Could not persist reconciled legacy migration adoption: {error}");
                report.recovery_issues += 1;
            }
        }
        if let Some(issue) = &migration_issue {
            report.recovery_issues += 1;
            warn!("Legacy native-edit migration recovery requires attention: {issue}");
        }
        report.migration_records = migrations.records.len();
        let accounting = self.restore_storage_accounting(&sessions)?;

        for session in sessions.values() {
            if matches!(session.observation, ObservationState::Watching) && matches!(session.lifecycle, TargetLifecycle::Active) {
                report.watching_sessions += 1;
            }
        }
        report.restored_sessions = sessions.len();

        {
            let mut state = self.inner.state.lock().await;
            state.sessions = sessions;
            state.accounting = accounting;
            state.migrations = migrations;
            state.recovery_issues = report.recovery_issues;
            state.migration_issue = migration_issue;
        }
        self.persist_storage_accounting().await?;
        self.start_observer().await?;
        self.start_worker().await?;
        self.enable_autostart_if_needed(report.watching_sessions);
        self.wake_worker();
        Ok(report)
    }

    /// Open one V1 SMB deep link or attach to its exact retained local copy.
    pub async fn open_uri(&self, uri: SambeeUri) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        self.require_accepting()?;
        self.require_automatic_uri_contract(&uri)?;
        #[cfg(not(windows))]
        {
            let _ = uri;
            Err(AutomaticRuntimeError::UnsupportedPlatform)
        }

        #[cfg(windows)]
        {
            let _open_gate = self.inner.open_gate.try_lock().map_err(|_| {
                AutomaticRuntimeError::Rejected("Another native-open request is already in progress; retry shortly.".to_string())
            })?;
            self.require_accepting()?;
            let _work = ActiveWorkGuard::new(&self.inner);

            let client = NativeEditClient::new(&uri.server, &self.inner.http_clients)?;
            let routing_hints = decode_native_edit_routing_hints(&uri.token);
            let exact_session = self.existing_session_for_uri(&uri, &client, routing_hints.as_ref()).await?;
            let mut request = NativeEditGrantExchangeRequest::for_current_companion(&uri.token, &self.inner.device_id)?;
            if orphan_grant_replacement_required(exact_session.is_some()) {
                request.set_replace_unavailable_grant(true);
            }
            let existing_grant = match exact_session.as_ref() {
                Some(session) => match self.decrypt_grant(session) {
                    Ok(grant) => Some(grant),
                    Err(error) if protected_grant_recovery_is_required(&error) => {
                        self.set_attention(&session.identity, AttentionReason::AuthorizationRecoveryRequired, None)
                            .await?;
                        request.set_replace_unavailable_grant(true);
                        None
                    }
                    Err(error) => return Err(error),
                },
                None => None,
            };
            let grant = match client.exchange_grant(&request, existing_grant.as_ref()).await {
                Ok(grant) => grant,
                Err(error) if error.is_proxy_auth_required() => {
                    crate::proxy_auth::authenticate_reverse_proxy(&self.inner.app, &uri.server, &self.inner.http_clients)
                        .await
                        .map_err(AutomaticRuntimeError::Rejected)?;
                    client
                        .exchange_grant(&request, existing_grant.as_ref())
                        .await
                        .map_err(|retry_error| {
                            if retry_error.is_proxy_auth_required() {
                                AutomaticRuntimeError::Rejected(
                                    "Authentication completed, but the Sambee V1 grant exchange is still blocked. Check the reverse-proxy cookie domain and retry."
                                        .to_string(),
                                )
                            } else {
                                AutomaticRuntimeError::Client(retry_error)
                            }
                        })?
                }
                Err(error) => return Err(error.into()),
            };
            self.verify_grant_matches_uri(&uri, &grant)?;
            let scope = VerifiedTargetScope::new(
                grant.account_id.to_string(),
                &client.server_url(),
                grant.destination_revision.to_string(),
                grant.connection_id.to_string(),
                &grant.canonical_target,
            )?;
            let identity = scope.identity()?;

            if let Some(mut existing) = exact_session {
                if retained_session_disposition(&existing, &identity, grant.attached)? == RetainedSessionDisposition::ReuseExisting {
                    if retained_grant_exchange_action(grant.attached) == RetainedGrantExchangeAction::ReplaceProtectedGrant {
                        let grant_reference = match self.protect_new_grant(&grant) {
                            Ok(reference) => reference,
                            Err(error) => {
                                self.set_attention(&existing.identity, AttentionReason::AuthorizationRecoveryRequired, None)
                                    .await?;
                                return Err(error);
                            }
                        };
                        existing.replace_unavailable_protected_grant(
                            grant_reference,
                            &grant.server_scope,
                            grant.max_companion_concurrent_publications.max(1),
                            epoch_seconds(),
                        )?;
                        self.persist_session(&existing).await?;
                    }
                    return self.open_existing_session(existing, uri.force_picker).await;
                }
            }

            if grant.attached {
                return Err(AutomaticRuntimeError::Rejected(
                    "The server attached a grant that has no matching automatic target journal. No download was started.".to_string(),
                ));
            }

            let grant_reference = self.protect_new_grant(&grant)?;
            let mut allow_existing_siblings = false;
            if let Some(mut same_destination) = self.load_session(&identity).await {
                if matches!(same_destination.lifecycle, TargetLifecycle::Active) {
                    same_destination.replace_unavailable_protected_grant(
                        grant_reference.clone(),
                        &grant.server_scope,
                        grant.max_companion_concurrent_publications.max(1),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&same_destination).await?;
                    return self.open_existing_session(same_destination, uri.force_picker).await;
                }
                // A previously removed session may still have preserved sibling
                // files in its target directory; allow creating a fresh active
                // working copy without overwriting any sibling.
                allow_existing_siblings = true;
            }
            if let Some(mut migrated) = self
                .attach_legacy_migration(&grant, scope.clone(), grant_reference.clone(), &client)
                .await?
            {
                let original_path = self
                    .working_path(&migrated)
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("The adopted legacy working path is unavailable".to_string()))?;
                self.persist_session(&migrated).await?;
                let outcome = self.launch_retained_path(&migrated, original_path, uri.force_picker, true).await?;
                migrated.attention = migrated.attention.or_else(|| {
                    Some(AttentionState {
                        reason: AttentionReason::RemoteStateUnverified,
                        detected_at_epoch_seconds: epoch_seconds(),
                        snapshot_id: None,
                    })
                });
                migrated.state_changed_at_epoch_seconds = epoch_seconds();
                self.persist_session(&migrated).await?;
                self.wake_worker();
                return Ok(outcome);
            }

            self.open_new_session(
                &client,
                &grant,
                grant_reference,
                scope,
                identity,
                client.server_url(),
                uri.force_picker,
                allow_existing_siblings,
            )
            .await
        }
    }

    /// Stop accepting work, wait briefly, fence the worker, and persist uncertain state.
    pub async fn shutdown(&self) -> Result<(), AutomaticRuntimeError> {
        self.inner.accepting_work.store(false, Ordering::Release);
        self.inner.shutdown.notify_waiters();
        let worker = self.inner.worker.lock().await.take();
        if let Some(mut worker) = worker {
            let deadline = tokio::time::Instant::now() + MAX_SHUTDOWN_SETTLE;
            if tokio::time::timeout_at(deadline, &mut worker).await.is_err() {
                worker.abort();
                let _ = worker.await;
                warn!("Automatic native-edit worker exceeded the shutdown bound and was fenced");
            }
        }

        let active_deadline = tokio::time::Instant::now() + MAX_SHUTDOWN_SETTLE;
        while self.inner.active_work.load(Ordering::Acquire) != 0 && tokio::time::Instant::now() < active_deadline {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        *self.inner.observer.lock().await = None;
        self.mark_inflight_uncertain_after_shutdown().await?;
        self.persist_storage_accounting().await
    }

    /// Return scoped browser-safe session inventory.
    pub async fn session_inventory(&self, scope: &AutomaticRuntimeScope) -> Vec<AutomaticSessionView> {
        let state = self.inner.state.lock().await;
        state
            .sessions
            .values()
            .filter(|session| session.scope.account_scope == scope.account_id && session.scope.server_scope == scope.server_scope)
            .map(|session| {
                let waiting_for_writer = state.retries.get(&session.identity).is_some_and(|retry| retry.waiting_for_writer);
                session_view(self.inner.store.layout(), session, waiting_for_writer)
            })
            .collect()
    }

    /// Return trusted local inventory without pairing or browser-origin data.
    ///
    /// The result is browser-safe and contains no working path or credential.
    pub async fn local_session_inventory(&self) -> Vec<AutomaticSessionView> {
        let state = self.inner.state.lock().await;
        state
            .sessions
            .values()
            .map(|session| {
                let waiting_for_writer = state.retries.get(&session.identity).is_some_and(|retry| retry.waiting_for_writer);
                session_view(self.inner.store.layout(), session, waiting_for_writer)
            })
            .collect()
    }

    /// Return action facts without exposing a working or snapshot path.
    pub async fn session_control(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
    ) -> Result<AutomaticSessionControl, AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        let download_snapshot_id = session
            .queue
            .entries()
            .iter()
            .max_by_key(|entry| entry.snapshot.capture_generation)
            .map(|entry| entry.snapshot.snapshot_id.clone());
        let never_sent_snapshot_id = session
            .queue
            .entries()
            .iter()
            .filter(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent))
            .max_by_key(|entry| entry.snapshot.capture_generation)
            .map(|entry| entry.snapshot.snapshot_id.clone());
        Ok(AutomaticSessionControl {
            has_pending_capture: session.pending_capture.is_some(),
            has_local_only_pause: session.local_only_pause.is_some(),
            can_resume_local_only: session.can_resume_local_only(),
            local_only_save_id: session.local_only_save_id().map(str::to_owned),
            uncertain_save_id: session.uncertain_save.as_ref().map(|save| save.attempt.save_id.clone()),
            download_snapshot_id,
            never_sent_snapshot_id,
        })
    }

    /// Check local safety without querying applications during passive status reads.
    pub async fn session_health(
        &self,
        scope: &AutomaticRuntimeScope,
        session_ids: &[String],
        check_application_use: bool,
    ) -> BTreeMap<String, AutomaticSessionHealth> {
        const MAX_HEALTH_SESSIONS: usize = restart_manager::MAX_RESTART_MANAGER_PATHS;

        let requests = {
            let state = self.inner.state.lock().await;
            session_ids
                .iter()
                .take(MAX_HEALTH_SESSIONS)
                .filter_map(|session_id| {
                    let identity = TargetIdentity::from_stable_hash(session_id).ok()?;
                    let session = state.sessions.get(&identity)?;
                    if session.scope.account_scope != scope.account_id || session.scope.server_scope != scope.server_scope {
                        return None;
                    }
                    Some((session_id.clone(), session.clone(), self.working_path(session)))
                })
                .collect::<Vec<_>>()
        };

        if requests.is_empty() {
            return BTreeMap::new();
        }

        tokio::task::spawn_blocking(move || {
            requests
                .into_iter()
                .map(|(session_id, session, path)| (session_id, inspect_session_health(session, path, check_application_use)))
                .collect()
        })
        .await
        .unwrap_or_default()
    }

    /// Return scoped immutable snapshot status without exposing its path.
    pub async fn snapshot_status(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
    ) -> Result<Vec<AutomaticSnapshotView>, AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        Ok(session
            .queue
            .entries()
            .iter()
            .map(|entry| AutomaticSnapshotView {
                snapshot_id: entry.snapshot.snapshot_id.clone(),
                capture_generation: entry.snapshot.capture_generation,
                content_sha256: entry.snapshot.content_digest.as_str().to_string(),
                byte_length: entry.snapshot.byte_length,
                state: entry.delivery.clone(),
            })
            .collect())
    }

    /// Fence later capture and publication attempts without discarding existing work.
    pub async fn stop_watching(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<(), AutomaticRuntimeError> {
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
        let mut session = self.scoped_session(scope, session_id).await?;
        session.stop_watching()?;
        self.persist_session(&session).await?;
        self.clear_capture_wait(&session.identity).await;
        self.refresh_working_accounting().await?;
        self.wake_worker();
        Ok(())
    }

    /// Rescan a stopped working copy and resume ordinary automatic observation.
    pub async fn resume_watching(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        safety_proof: ResumeWatchingProof,
    ) -> Result<(), AutomaticRuntimeError> {
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
        let mut session = self.scoped_session(scope, session_id).await?;
        let path = self.working_path(&session).ok_or_else(|| {
            AutomaticRuntimeError::Rejected("The retained working path is missing; no replacement download was started".to_string())
        })?;
        let observation = observe_working_file(Some(&path))
            .await?
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working path is missing; rescan did not succeed".to_string()))?;
        session.resume_watching(ResumeWatchingRequest {
            local_observation: observation,
            proof: safety_proof,
        })?;
        self.persist_session(&session).await?;
        self.cleanup_session_snapshots(&session.identity).await?;
        self.invalidate_clean_stat(&session.identity).await;
        self.refresh_working_accounting().await?;
        self.wake_worker();
        Ok(())
    }

    /// Resume a local-only session only when runtime state contains the
    /// persisted proof that its retired publication can no longer take effect.
    pub async fn resume_editing_session(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<(), AutomaticRuntimeError> {
        let control = self.session_control(scope, session_id).await?;
        if !control.has_local_only_pause || !control.can_resume_local_only {
            return Err(AutomaticRuntimeError::Rejected(
                "The retired publication has not been conclusively proved safe to resume.".to_string(),
            ));
        }
        self.resume_watching(scope, session_id, ResumeWatchingProof::OldPublicationCanNoLongerTakeEffect)
            .await
    }

    /// Attach fresh Sambee authorization to the same retained copy without opening a new session.
    pub(crate) async fn recover_editing_authorization(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        bearer: &str,
    ) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = (scope, session_id, bearer);
            Err(AutomaticRuntimeError::UnsupportedPlatform)
        }
        #[cfg(windows)]
        {
            let identity = TargetIdentity::from_stable_hash(session_id)?;
            let _open_gate = self.inner.open_gate.lock().await;
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
            self.require_accepting()?;
            let _work = ActiveWorkGuard::new(&self.inner);
            let mut session = self.scoped_session(scope, session_id).await?;
            if session.lifecycle != TargetLifecycle::Active
                || !session
                    .attention
                    .as_ref()
                    .is_some_and(|attention| attention.reason == AttentionReason::AuthorizationRecoveryRequired)
            {
                return Err(AutomaticRuntimeError::Rejected(
                    "This retained copy does not require authorization recovery. Refresh Companion status.".to_string(),
                ));
            }

            let client = NativeEditClient::new(&scope.server_scope, &self.inner.http_clients)?;
            let connection_id = NativeEditId::parse(&session.scope.connection_id)?;
            let token = client
                .request_recovery_token(
                    bearer,
                    connection_id,
                    &session.scope.canonical_target,
                    &session.scope.destination_revision,
                )
                .await?;
            let mut request = NativeEditGrantExchangeRequest::for_current_companion(&token, &self.inner.device_id)?;
            request.set_replace_unavailable_grant(true);
            let grant = client.exchange_grant(&request, None).await?;
            if grant.account_id.to_string() != scope.account_id
                || grant.connection_id != connection_id
                || grant.destination_revision.to_string() != session.scope.destination_revision
                || grant.canonical_target != session.scope.canonical_target
            {
                return Err(AutomaticRuntimeError::ContractMismatch(
                    "the new grant does not match the retained editing target",
                ));
            }
            let reference = self.protect_new_grant(&grant)?;
            session.replace_unavailable_protected_grant(
                reference,
                &grant.server_scope,
                grant.max_companion_concurrent_publications.max(1),
                epoch_seconds(),
            )?;
            self.persist_session(&session).await?;
            self.wake_worker();
            Ok(())
        }
    }

    /// Resolve an uncertain receipt or schedule the oldest never-sent snapshot.
    pub async fn retry_sync(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<(), AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        self.process_session_receipt(&session.identity).await?;
        self.schedule_publication_now(&session.identity).await;
        self.wake_worker();
        Ok(())
    }

    /// Look up one uncertain save without ever replaying its content.
    pub async fn check_receipt(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<(), AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        self.process_session_receipt(&session.identity).await
    }

    /// Retain an uncertain copy for local export and keep its old save unresolved.
    pub async fn keep_local_only(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        save_id: &str,
    ) -> Result<(), AutomaticRuntimeError> {
        let mut session = self.scoped_session(scope, session_id).await?;
        session.keep_uncertain_copy_local_only(save_id, epoch_seconds())?;
        self.persist_session(&session).await
    }

    /// Publish one blocked immutable snapshot to a unique sibling on SMB without
    /// requiring an exclusive edit lock on the original file.
    #[cfg(windows)]
    pub async fn save_as_copy(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
    ) -> Result<AutomaticPublicationOutcome, AutomaticRuntimeError> {
        self.require_accepting()?;
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
        let _work = ActiveWorkGuard::new(&self.inner);
        self.require_accepting()?;
        let session = self.scoped_session(scope, session_id).await?;
        if session.observation != ObservationState::Watching
            || session.local_only_pause.is_some()
            || session.uncertain_save.is_some()
            || session.pending_smb_reset.is_some()
        {
            return Err(AutomaticRuntimeError::Rejected(
                "Save as copy requires a watching session with no uncertain publication.".to_string(),
            ));
        }
        let snapshot = session
            .queue
            .entries()
            .iter()
            .find(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent))
            .map(|entry| entry.snapshot.clone())
            .ok_or_else(|| {
                AutomaticRuntimeError::Rejected("There is no immutable conflict snapshot ready for Save as copy.".to_string())
            })?;
        self.verify_snapshot_file(&session, &snapshot)?;

        let grant = self.decrypt_grant(&session)?;
        let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;

        let save_id = NativeEditId::new(Uuid::new_v4());
        let attempt = PublicationAttempt::new_save_as_copy(save_id.to_string(), grant.destination_revision.to_string(), epoch_seconds())?;
        {
            let mut current = self
                .load_session(&session.identity)
                .await
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The target journal disappeared before Save as copy".to_string()))?;
            current.begin_publication(attempt)?;
            self.persist_session(&current).await?;
        }
        let intent = NativeEditSaveIntentRequest {
            save_id,
            destination_revision: grant.destination_revision,
            content_sha256: NativeEditSha256::parse(snapshot.content_digest.as_str().trim_start_matches("sha256:"))?,
            content_size: snapshot.byte_length,
            publication_mode: NativeEditPublicationMode::SaveAsCopy,
            baseline_sha256: session
                .baseline_digest
                .as_ref()
                .and_then(|digest| NativeEditSha256::parse(digest.as_str().trim_start_matches("sha256:")).ok()),
            remote_sha256: None,
        };
        let snapshot_path = self.inner.store.layout().snapshot_path(&session.identity, &snapshot)?;
        let publication = async {
            let intent = client.create_save_as_copy_intent(&grant, &intent).await?;
            client.publish_save_as_copy_content_from_path(&grant, &intent, &snapshot_path).await
        }
        .await;
        match publication {
            Ok(response)
                if response.state == NativeEditSaveState::Published
                    && response.publication_certainty == NativeEditPublicationCertainty::Published =>
            {
                if response.destination.connection_id != grant.connection_id
                    || response.destination.destination_revision != grant.destination_revision
                    || response.destination.server_scope != grant.server_scope
                    || response.destination.canonical_target != grant.canonical_target
                    || response.destination.publication_path == grant.canonical_target
                {
                    {
                        let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                            AutomaticRuntimeError::Rejected(
                                "The target journal disappeared after a mismatched Save as copy receipt".to_string(),
                            )
                        })?;
                        current.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                        current.attention = Some(AttentionState {
                            reason: AttentionReason::DestinationRevisionChanged,
                            snapshot_id: Some(snapshot.snapshot_id.clone()),
                            detected_at_epoch_seconds: epoch_seconds(),
                        });
                        current.state_changed_at_epoch_seconds = epoch_seconds();
                        self.persist_session(&current).await?;
                    }
                    Err(AutomaticRuntimeError::Rejected(
                        "The Save as copy response did not match its protected original destination. Its receipt remains uncertain and was not replayed."
                            .to_string(),
                    ))
                } else {
                    let destination_path = response.destination.publication_path;
                    let cleanup = {
                        let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                            AutomaticRuntimeError::Rejected("The target journal disappeared after Save as copy".to_string())
                        })?;
                        let cleanup = current.confirm_save_as_copy_at(
                            &save_id.to_string(),
                            Some(destination_path.clone()),
                            epoch_seconds(),
                        )?;
                        self.persist_session(&current).await?;
                        cleanup
                    };
                    self.cleanup_authorized_snapshot(&session.identity, &cleanup).await?;
                    Ok(AutomaticPublicationOutcome {
                        session_id: session.identity.stable_hash().to_string(),
                        snapshot_id: snapshot.snapshot_id.clone(),
                        save_id: save_id.to_string(),
                        destination_path,
                    })
                }
            }
            Ok(response)
                if response.state == NativeEditSaveState::Failed
                    && response.publication_certainty == NativeEditPublicationCertainty::Failed =>
            {
                let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("The target journal disappeared after Save as copy failed".to_string())
                })?;
                current.mark_publication_retryable_failure(&save_id.to_string())?;
                self.persist_session(&current).await?;
                Err(AutomaticRuntimeError::Rejected(
                    response
                        .failure_message
                        .unwrap_or_else(|| "Save as copy was rejected before publishing. Retry with a fresh save ID.".to_string()),
                ))
            }
            Ok(_) => {
                let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("The target journal disappeared after an inconclusive Save as copy".to_string())
                })?;
                current.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                self.persist_session(&current).await?;
                Err(AutomaticRuntimeError::Rejected(
                    "The Save as copy result is uncertain. Check its receipt before retrying; the body was not replayed.".to_string(),
                ))
            }
            Err(error) if is_confirmed_non_uncertain_error(&error) => {
                let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("The target journal disappeared after Save as copy failed".to_string())
                })?;
                current.mark_publication_retryable_failure(&save_id.to_string())?;
                self.persist_session(&current).await?;
                Err(AutomaticRuntimeError::Client(error))
            }
            Err(error) => {
                let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("The target journal disappeared after Save as copy became uncertain".to_string())
                })?;
                current.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                self.persist_session(&current).await?;
                Err(AutomaticRuntimeError::Client(error))
            }
        }
    }

    /// Replace the retained local file with the verified current SMB version.
    #[cfg(windows)]
    pub async fn use_smb_version(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        expected_snapshot_id: &str,
        confirmed_preserved: bool,
    ) -> Result<(), AutomaticRuntimeError> {
        self.require_accepting()?;
        if !crate::native_edit_safety::safe_removal::supports_protected_replacement() {
            return Err(AutomaticRuntimeError::Rejected(
                SafeRemovalError::AtomicReplacementUnavailable.to_string(),
            ));
        }
        if !confirmed_preserved {
            return Err(AutomaticRuntimeError::Rejected(
                "Preserve or export the local conflict before replacing it with the SMB version.".to_string(),
            ));
        }
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let _open_gate = self.inner.open_gate.lock().await;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
        let _work = ActiveWorkGuard::new(&self.inner);
        self.require_accepting()?;
        let session = self.scoped_session(scope, session_id).await?;
        if session.uncertain_save.is_some()
            || session.pending_capture.is_some()
            || session.local_only_pause.is_some()
            || session.pending_smb_reset.is_some()
            || !session
                .attention
                .as_ref()
                .is_some_and(|attention| attention.reason == AttentionReason::ContentConflict)
        {
            return Err(AutomaticRuntimeError::Rejected(
                "Use SMB version requires a current content conflict with no unresolved capture, publication, or reset.".to_string(),
            ));
        }
        let expected = session
            .queue
            .entries()
            .last()
            .filter(|entry| entry.snapshot.snapshot_id == expected_snapshot_id)
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The reviewed conflict snapshot no longer exists.".to_string()))?;
        if !matches!(expected.delivery, SnapshotDeliveryState::NeverSent) {
            return Err(AutomaticRuntimeError::Rejected(
                "Only a never-sent reviewed snapshot can be replaced by the SMB version.".to_string(),
            ));
        }
        let expected_snapshot = expected.snapshot.clone();
        self.verify_snapshot_file(&session, &expected_snapshot)?;
        let working_path = self
            .working_path(&session)
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working path is unavailable.".to_string()))?;
        let reviewed = observe_working_file(Some(&working_path)).await?.ok_or_else(|| {
            AutomaticRuntimeError::Rejected("The retained working path disappeared during SMB-version review.".to_string())
        })?;
        if reviewed.content_digest != expected_snapshot.content_digest || reviewed.byte_length != expected_snapshot.byte_length {
            return Err(AutomaticRuntimeError::Rejected(
                "The working file changed after the reviewed conflict. Preserve the newer edit and retry.".to_string(),
            ));
        }

        let grant = self.decrypt_grant(&session)?;
        let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
        let partial_name = format!(".smb-version-{}.partial", Uuid::new_v4());
        let partial_path = self.inner.store.layout().partial_path(&session.identity, &partial_name)?;
        let staging_directory = self.inner.store.layout().target_partial_directory(&session.identity)?;
        let capture_paths = capture_paths_for_working_copy(
            self.inner.store.layout(),
            &session.working_copy_location,
            &working_path,
            &staging_directory,
        )?;
        let free_bytes = available_volume_space(self.inner.store.layout().app_data_directory())?;
        let reservation_id = format!("smb-version-{}", Uuid::new_v4());
        let lock = client.acquire_lock(&grant).await?;
        let mut reserved = false;
        let mut partial_created = false;
        let result = async {
            if lock.remote_content.state != NativeEditRemoteState::Present {
                return Err(AutomaticRuntimeError::Rejected(
                    "The SMB version is absent. No local bytes were replaced.".to_string(),
                ));
            }
            let expected_size = lock
                .remote_content
                .size
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The SMB lock did not provide a verified file size.".to_string()))?;
            let mut state = self.inner.state.lock().await;
            state
                .accounting
                .reserve_partial_transfer(&reservation_id, session.identity.clone(), expected_size, free_bytes)
                .map_err(storage_reservation_error)?;
            reserved = true;
            drop(state);
            self.persist_storage_accounting().await?;
            let mut partial = tokio::fs::OpenOptions::new()
                .create_new(true)
                .write(true)
                .read(true)
                .open(&partial_path)
                .await?;
            partial_created = true;
            let downloaded = self
                .with_lock_heartbeat(client.clone(), &lock, async { client.download_to_file(&lock, &mut partial).await })
                .await?;
            drop(partial);

            let (observed, expectation) = self.observe_reset_candidate(&session, Some(&working_path)).await?.ok_or_else(|| {
                AutomaticRuntimeError::Rejected("The working copy disappeared while the SMB version was downloaded.".to_string())
            })?;
            if observed.byte_length != expected_snapshot.byte_length || observed.content_digest != expected_snapshot.content_digest {
                return Err(AutomaticRuntimeError::Rejected(
                    "The working file changed while the SMB version was downloaded. The reviewed local conflict was retained.".to_string(),
                ));
            }

            let mut current = self.scoped_session(scope, session_id).await?;
            current.begin_smb_reset(
                expected_snapshot_id,
                ContentDigest::parse(format!("sha256:{}", downloaded.sha256))?,
                downloaded.bytes_written,
                epoch_seconds(),
            )?;
            self.persist_session(&current).await?;

            let replacement = partial_path.clone();
            let replaced = tokio::task::spawn_blocking(move || {
                crate::native_edit_safety::safe_removal::replace_confirmed_file(
                    &capture_paths.workspace,
                    &capture_paths.selected,
                    &replacement,
                    expectation,
                )
            })
            .await
            .map_err(|error| AutomaticRuntimeError::Rejected(format!("Atomic SMB-version replacement stopped unexpectedly: {error}")))?;
            if let Err(error @ SafeRemovalError::AtomicReplacementUnavailable) = replaced {
                current.cancel_smb_reset(epoch_seconds());
                self.persist_session(&current).await?;
                return Err(AutomaticRuntimeError::Rejected(error.to_string()));
            }
            replaced?;

            current.complete_smb_reset(epoch_seconds())?;
            self.persist_session(&current).await?;
            self.cleanup_session_snapshots(&current.identity).await
        }
        .await;

        if let Err(error) = client.release_lock(lock.operation()).await {
            warn!("Could not release the SMB-version read lock; it will expire: {error}");
        }
        let partial_result = if partial_created {
            remove_immutable_file(&partial_path)
        } else {
            Ok(())
        };
        let reservation_result = if reserved {
            self.inner
                .state
                .lock()
                .await
                .accounting
                .release_reservation(&reservation_id)
                .map(|_| ())
        } else {
            Ok(())
        };
        let accounting_result = self.refresh_working_accounting().await;
        if let Err(error) = &partial_result {
            warn!("Could not remove the SMB-version partial from private storage: {error}");
        }
        if let Err(error) = &reservation_result {
            warn!("Could not release the SMB-version storage reservation: {error}");
        }
        if let Err(error) = &accounting_result {
            warn!("Could not refresh storage accounting after SMB-version recovery: {error}");
        }
        result?;
        partial_result?;
        reservation_result?;
        accounting_result
    }

    /// List migration recovery records without exposing source or destination paths.
    pub async fn unresolved_migrations(&self) -> Vec<UnresolvedMigrationView> {
        let state = self.inner.state.lock().await;
        state
            .migrations
            .records
            .iter()
            .filter(|record| record.state == MigrationState::NeedsRecovery)
            .map(|record| UnresolvedMigrationView {
                migration_id: record.migration_id.clone(),
                original_name: record.original_name.clone(),
                reason: record.reason.clone(),
                state: record.state,
                recoverable: true,
            })
            .chain(state.migration_issue.as_ref().map(|reason| UnresolvedMigrationView {
                migration_id: "migration-journal-recovery".to_string(),
                original_name: "Legacy native-edit migration".to_string(),
                reason: reason.clone(),
                state: MigrationState::NeedsRecovery,
                recoverable: false,
            }))
            .collect()
    }

    /// Copy a verified unresolved legacy working copy to a native-dialog path.
    pub async fn export_migration(&self, migration_id: &str, destination: &Path) -> Result<(), AutomaticRuntimeError> {
        if destination.exists() {
            return Err(AutomaticRuntimeError::Rejected(
                "The migration export destination already exists; select a new file".to_string(),
            ));
        }
        let record = {
            let state = self.inner.state.lock().await;
            state
                .migrations
                .records
                .iter()
                .find(|record| record.migration_id == migration_id && record.state == MigrationState::NeedsRecovery)
                .cloned()
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The legacy recovery item is no longer available".to_string()))?
        };
        if !safe_existing_legacy_path(&record.local_working_path)? {
            return Err(AutomaticRuntimeError::Rejected(
                "The legacy working copy can no longer be verified for export".to_string(),
            ));
        }
        let source = record.local_working_path.clone();
        let expected = tokio::task::spawn_blocking(move || digest_file_bounded(&source, MAX_CAPTURE_BYTES))
            .await
            .map_err(|error| AutomaticRuntimeError::Rejected(format!("Legacy export verification stopped unexpectedly: {error}")))??;
        tokio::fs::copy(&record.local_working_path, destination).await?;
        let exported = tokio::task::spawn_blocking({
            let destination = destination.to_path_buf();
            move || digest_file_bounded(&destination, MAX_CAPTURE_BYTES)
        })
        .await
        .map_err(|error| AutomaticRuntimeError::Rejected(format!("Legacy export check stopped unexpectedly: {error}")))??;
        if exported != expected {
            let _ = tokio::fs::remove_file(destination).await;
            return Err(AutomaticRuntimeError::Rejected(
                "The legacy working copy changed during export; the selected destination was removed".to_string(),
            ));
        }
        Ok(())
    }

    /// Discard one explicitly confirmed unresolved legacy working copy.
    pub async fn discard_migration(&self, migration_id: &str, user_confirmed: bool) -> Result<(), AutomaticRuntimeError> {
        if !user_confirmed {
            return Err(AutomaticRuntimeError::Rejected(
                "Confirm legacy-copy discard before removing its local file".to_string(),
            ));
        }
        let state = self.inner.state.lock().await;
        let record_index = state
            .migrations
            .records
            .iter()
            .position(|record| record.migration_id == migration_id && record.state == MigrationState::NeedsRecovery)
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The legacy recovery item is no longer available".to_string()))?;
        let record = state.migrations.records[record_index].clone();
        drop(state);
        if !safe_existing_legacy_path(&record.local_working_path)? {
            return Err(AutomaticRuntimeError::Rejected(
                "The legacy working copy can no longer be verified for discard".to_string(),
            ));
        }
        tokio::fs::remove_file(&record.local_working_path).await?;

        let mut state = self.inner.state.lock().await;
        let Some(record) = state
            .migrations
            .records
            .iter_mut()
            .find(|record| record.migration_id == migration_id && record.state == MigrationState::NeedsRecovery)
        else {
            return Err(AutomaticRuntimeError::Rejected(
                "The legacy recovery journal changed while discard was in progress".to_string(),
            ));
        };
        record.state = MigrationState::Discarded;
        atomic_write_json(&self.migration_journal_path(), &state.migrations)?;
        let _ = self.inner.app.emit("automatic-native-edit-status-changed", ());
        Ok(())
    }

    /// Copy one scoped immutable snapshot to a caller-selected destination.
    pub async fn download_snapshot(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        snapshot_id: &str,
        destination: &Path,
    ) -> Result<(), AutomaticRuntimeError> {
        if destination.exists() {
            return Err(AutomaticRuntimeError::Rejected(
                "The snapshot export destination already exists; select a new file".to_string(),
            ));
        }
        let source = self.snapshot_path(scope, session_id, snapshot_id).await?;
        tokio::fs::copy(&source, destination).await?;
        Ok(())
    }

    /// Resolve a scoped snapshot path for Rust-only callers. Never serialize this value.
    pub async fn snapshot_path(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        snapshot_id: &str,
    ) -> Result<PathBuf, AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        let snapshot = session
            .queue
            .entries()
            .iter()
            .find(|entry| entry.snapshot.snapshot_id == snapshot_id)
            .map(|entry| entry.snapshot.clone())
            .or_else(|| {
                session
                    .pending_snapshot_cleanup
                    .iter()
                    .find(|record| record.snapshot.snapshot_id == snapshot_id)
                    .map(|record| record.snapshot.clone())
            })
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The requested snapshot is not part of this session".to_string()))?;
        Ok(self.inner.store.layout().snapshot_path(&session.identity, &snapshot)?)
    }

    /// Prepare safe-removal inputs without deleting any working or sibling file.
    pub async fn prepare_safe_removal(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
    ) -> Result<SafeRemovalPreparation, AutomaticRuntimeError> {
        self.prepare_safe_removal_while(scope, session_id, || true).await
    }

    /// Do not start an application-use query if the status view closed during the file check.
    pub(crate) async fn prepare_safe_removal_while(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        can_query_apps: impl Fn() -> bool,
    ) -> Result<SafeRemovalPreparation, AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        let path = self.working_path(&session);
        let observation = observe_working_file(path.as_deref()).await?;
        if !can_query_apps() {
            return Err(AutomaticRuntimeError::Rejected(
                "The Companion status dialog is not visible.".to_string(),
            ));
        }
        let applications = if let Some(path) = &path {
            match restart_manager::query_using_applications(std::slice::from_ref(path)) {
                Ok(applications) => applications
                    .into_iter()
                    .map(|application| application.display_name().to_string())
                    .collect(),
                Err(error) => {
                    return Err(AutomaticRuntimeError::Rejected(format!(
                        "The operating system could not verify application use: {error}"
                    )));
                }
            }
        } else {
            Vec::new()
        };
        let check = RemovalCheck {
            working_file: observation,
            file_identity_verified: path
                .as_deref()
                .is_some_and(|path| safe_existing_legacy_path(path).is_ok_and(|safe| safe)),
            app_in_use: path.as_ref().map(|_| applications.is_empty()).map(|empty| !empty),
        };
        Ok(SafeRemovalPreparation {
            eligibility: session.removal_eligibility(&check),
            check,
            applications,
        })
    }

    /// Remove one stopped, confirmed-clean retained copy without touching siblings.
    pub async fn remove_local_copy(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        user_confirmed: bool,
    ) -> Result<(), AutomaticRuntimeError> {
        self.require_accepting()?;
        if !user_confirmed {
            return Err(AutomaticRuntimeError::Rejected(
                "Confirm removal of the stopped local working copy before retrying.".to_string(),
            ));
        }
        #[cfg(not(windows))]
        {
            let _ = (scope, session_id);
            Err(AutomaticRuntimeError::UnsupportedPlatform)
        }
        #[cfg(windows)]
        {
            let identity = TargetIdentity::from_stable_hash(session_id)?;
            let _open_gate = self.inner.open_gate.lock().await;
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
            let _work = ActiveWorkGuard::new(&self.inner);
            self.require_accepting()?;
            let mut session = self.scoped_session(scope, session_id).await?;
            let path = self
                .working_path(&session)
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working path is unavailable".to_string()))?;
            let applications = restart_manager::query_using_applications(std::slice::from_ref(&path)).map_err(|error| {
                AutomaticRuntimeError::Rejected(format!("Application-use verification failed; no file was removed: {error}"))
            })?;
            if !applications.is_empty() {
                return Err(AutomaticRuntimeError::Rejected(
                    "A native application is still reported to use this working copy. Close it and retry.".to_string(),
                ));
            }

            let staging_directory = self.inner.store.layout().target_partial_directory(&session.identity)?;
            let capture_paths =
                capture_paths_for_working_copy(self.inner.store.layout(), &session.working_copy_location, &path, &staging_directory)?;
            let root = capture_paths.workspace.clone();
            let selected = capture_paths.selected.clone();
            let staging = capture_paths.staging.clone();
            let captured = tokio::task::spawn_blocking(move || {
                capture_protected_file(CaptureRequest {
                    private_workspace: &root,
                    selected_relative_path: &selected,
                    staging_directory_relative_path: &staging,
                    limits: CaptureLimits {
                        max_bytes: MAX_CAPTURE_BYTES,
                        ..CaptureLimits::default()
                    },
                })
            })
            .await
            .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected removal check stopped unexpectedly: {error}")))??;

            remove_immutable_file(&captured.staging_path)?;
            let captured_digest = ContentDigest::parse(format!("sha256:{}", hex::encode(captured.sha256)))?;
            let check = RemovalCheck {
                working_file: Some(WorkingFileObservation {
                    content_digest: captured_digest,
                    byte_length: captured.byte_len,
                    observed_at_epoch_seconds: epoch_seconds(),
                }),
                file_identity_verified: true,
                app_in_use: Some(false),
            };
            if session.removal_eligibility(&check) != RemovalEligibility::Eligible {
                return Err(AutomaticRuntimeError::Rejected(
                    "The local copy no longer qualifies for removal. Resolve pending sync or the changed file before retrying.".to_string(),
                ));
            }

            let workspace = capture_paths.workspace;
            let selected_relative = capture_paths.selected;
            let expectation = RemovalExpectation::from_capture(&captured);
            tokio::task::spawn_blocking(move || remove_confirmed_file(&workspace, &selected_relative, expectation))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected removal task stopped unexpectedly: {error}")))??;
            session.mark_removed(&check, RemovalReason::UserRequested, epoch_seconds())?;
            self.persist_session(&session).await?;
            self.clear_capture_wait(&session.identity).await;
            self.refresh_working_accounting().await?;
            Ok(())
        }
    }

    /// Return one shared storage-budget and reservation summary.
    pub async fn storage_summary(&self) -> AutomaticStorageSummary {
        let state = self.inner.state.lock().await;
        storage_summary(&state.accounting.usage(), state.accounting.budget_bytes())
    }

    /// Update the shared budget without removing or moving retained files.
    pub async fn set_storage_budget(&self, budget_bytes: u64) -> Result<AutomaticStorageSummary, AutomaticRuntimeError> {
        if budget_bytes == 0 {
            return Err(AutomaticRuntimeError::Rejected(
                "The automatic native-edit storage budget must be greater than zero.".to_string(),
            ));
        }
        {
            let mut state = self.inner.state.lock().await;
            state.accounting.set_budget_bytes(budget_bytes);
        }
        self.persist_storage_accounting().await?;
        Ok(self.storage_summary().await)
    }

    fn require_accepting(&self) -> Result<(), AutomaticRuntimeError> {
        if self.inner.accepting_work.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(AutomaticRuntimeError::ShuttingDown)
        }
    }

    fn require_automatic_uri_contract(&self, uri: &SambeeUri) -> Result<(), AutomaticRuntimeError> {
        if uri.native_edit_contract != Some(super::native_edit_client::NATIVE_EDIT_CONTRACT_NUMBER) {
            return Err(AutomaticRuntimeError::ContractMismatch("nativeEditContract must be 1"));
        }
        if uri.mode.as_deref() != Some("automatic-sync") {
            return Err(AutomaticRuntimeError::ContractMismatch("mode must be automatic-sync"));
        }
        Ok(())
    }

    #[cfg(windows)]
    async fn existing_session_for_uri(
        &self,
        uri: &SambeeUri,
        client: &NativeEditClient,
        routing_hints: Option<&NativeEditRoutingHints>,
    ) -> Result<Option<TargetSession>, AutomaticRuntimeError> {
        let canonical = canonical_target_from_uri(&uri.path)?;
        let connection = NativeEditId::parse(&uri.conn_id)?;
        let normalized_server = client.server_url();
        let Some(routing_hints) = routing_hints else {
            return Ok(None);
        };
        let sessions = {
            let state = self.inner.state.lock().await;
            state.sessions.values().cloned().collect::<Vec<_>>()
        };
        select_existing_session_for_route(&sessions, &normalized_server, &connection.to_string(), &canonical, routing_hints)
    }

    #[cfg(windows)]
    fn verify_grant_matches_uri(&self, uri: &SambeeUri, grant: &NativeEditGrantContext) -> Result<(), AutomaticRuntimeError> {
        let expected_connection = NativeEditId::parse(&uri.conn_id)?;
        if grant.connection_id != expected_connection {
            return Err(AutomaticRuntimeError::ContractMismatch("grant connection does not match the URI"));
        }
        if grant.canonical_target != canonical_target_from_uri(&uri.path)? {
            return Err(AutomaticRuntimeError::ContractMismatch("grant target does not match the URI"));
        }
        if grant.device_id != self.inner.device_id {
            return Err(AutomaticRuntimeError::ContractMismatch(
                "grant device does not match the stable Companion device ID",
            ));
        }
        Ok(())
    }

    #[cfg(windows)]
    fn protect_new_grant(&self, grant: &NativeEditGrantContext) -> Result<GrantMetadataReference, AutomaticRuntimeError> {
        let protected = dpapi::protect_current_user(grant.grant_token().as_str().as_bytes())?;
        let envelope = ProtectedSecretEnvelope::new(format!("dpapi:{}", grant.grant_id), protected.into_inner())?;
        Ok(GrantMetadataReference::new(grant.grant_id.to_string(), envelope)?)
    }

    #[cfg(windows)]
    async fn open_existing_session(&self, mut session: TargetSession, force_picker: bool) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        let path = self.working_path(&session).ok_or_else(|| {
            AutomaticRuntimeError::Rejected("The retained local working path is outside the automatic storage boundary".to_string())
        })?;
        match tokio::fs::symlink_metadata(&path).await {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
            Ok(_) => {
                session.attention = Some(AttentionState {
                    reason: AttentionReason::WorkingFileUnreadable,
                    snapshot_id: None,
                    detected_at_epoch_seconds: epoch_seconds(),
                });
                session.state_changed_at_epoch_seconds = epoch_seconds();
                self.persist_session(&session).await?;
                return Err(AutomaticRuntimeError::Rejected(
                    "The retained working copy is not one safe regular file. It was not reopened or redownloaded.".to_string(),
                ));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                session.attention = Some(AttentionState {
                    reason: AttentionReason::WorkingFileMissing,
                    snapshot_id: None,
                    detected_at_epoch_seconds: epoch_seconds(),
                });
                session.state_changed_at_epoch_seconds = epoch_seconds();
                self.persist_session(&session).await?;
                return Err(AutomaticRuntimeError::Rejected(
                    "The retained working copy is missing. It was not redownloaded; use recovery actions to continue.".to_string(),
                ));
            }
            Err(error) => {
                session.attention = Some(AttentionState {
                    reason: AttentionReason::WorkingFileUnreadable,
                    snapshot_id: None,
                    detected_at_epoch_seconds: epoch_seconds(),
                });
                session.state_changed_at_epoch_seconds = epoch_seconds();
                self.persist_session(&session).await?;
                return Err(error.into());
            }
        }

        if session.observation == ObservationState::NotWatching && session.local_only_pause.is_none() {
            let observation = observe_working_file(Some(&path))
                .await?
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained copy could not be rescanned".to_string()))?;
            session.resume_watching(ResumeWatchingRequest {
                local_observation: observation,
                proof: ResumeWatchingProof::LocalRescan,
            })?;
            self.persist_session(&session).await?;
        }

        self.persist_session(&session).await?;
        let attached = true;
        let outcome = self.launch_retained_path(&session, path, force_picker, attached).await?;
        self.wake_worker();
        Ok(outcome)
    }

    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    async fn open_new_session(
        &self,
        client: &NativeEditClient,
        grant: &NativeEditGrantContext,
        grant_reference: GrantMetadataReference,
        scope: VerifiedTargetScope,
        identity: TargetIdentity,
        server_url: String,
        force_picker: bool,
        allow_existing_siblings: bool,
    ) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        let target_working = self.inner.store.layout().target_working_directory(&identity)?;
        self.inner.store.layout().ensure_target_directories(&identity)?;
        if !allow_existing_siblings && directory_has_files(&target_working)? {
            return Err(AutomaticRuntimeError::Rejected(
                "Automatic target storage exists without a valid journal. Refusing to overwrite or redownload it.".to_string(),
            ));
        }
        let original_name = scope
            .canonical_target
            .rsplit('/')
            .next()
            .filter(|name| !name.is_empty())
            .ok_or_else(|| AutomaticRuntimeError::ContractMismatch("grant target has no basename"))?
            .to_string();
        let siblings = bounded_file_names(&target_working, 1024)?;
        let local_name =
            resolve_windows_local_name(&original_name, &identity, &target_working, siblings, WindowsPathLimits::default())?.basename;
        let working_path = self.inner.store.layout().managed_working_file_path(&identity, &local_name)?;
        if working_path.exists() {
            return Err(AutomaticRuntimeError::Rejected(
                "The target working filename already exists in private storage. Refusing to overwrite it.".to_string(),
            ));
        }

        let lock = client.acquire_lock(grant).await?;
        let locked_result = self.download_initial_file(client, &lock, &identity).await;
        let (reservation_id, partial_path, download) = match locked_result {
            Ok(result) => result,
            Err(error) => {
                let _ = client.release_lock(lock.operation()).await;
                return Err(error);
            }
        };

        let mut renamed = false;
        let mut session_persisted = false;
        let setup_result: Result<TargetSession, AutomaticRuntimeError> = async {
            tokio::fs::rename(&partial_path, &working_path).await?;
            renamed = true;
            sync_parent_directory(&working_path).await?;

            let baseline = ContentDigest::parse(format!("sha256:{}", download.sha256))?;
            let mut session = TargetSession::new(scope, original_name, local_name, baseline, grant_reference)?;
            session.server_url = Some(server_url);
            session.backend_server_scope = Some(grant.server_scope.clone());
            session.max_companion_concurrent_publications = grant.max_companion_concurrent_publications.max(1);
            self.persist_session(&session).await?;
            session_persisted = true;
            self.persist_download_accounting(&session, download.bytes_written).await?;
            Ok(session)
        }
        .await;

        let session = match setup_result {
            Ok(session) => session,
            Err(error) => {
                if !renamed {
                    let _ = tokio::fs::remove_file(&partial_path).await;
                } else if !session_persisted {
                    let _ = tokio::fs::remove_file(&working_path).await;
                }
                {
                    let mut state = self.inner.state.lock().await;
                    let _ = state.accounting.release_reservation(&reservation_id);
                }
                let _ = self.persist_storage_accounting().await;
                let _ = client.release_lock(lock.operation()).await;
                return Err(error);
            }
        };

        let launch = self
            .with_lock_heartbeat(
                client.clone(),
                &lock,
                self.launch_retained_path(&session, working_path, force_picker, false),
            )
            .await;
        let release = client.release_lock(lock.operation()).await;
        if let Err(error) = &release {
            warn!("Could not release the initial native-edit lock after shell open; it will expire: {error}");
        }
        self.refresh_working_accounting().await?;
        self.wake_worker();
        launch
    }

    #[cfg(windows)]
    async fn download_initial_file(
        &self,
        client: &NativeEditClient,
        lock: &NativeEditLockContext,
        identity: &TargetIdentity,
    ) -> Result<(String, PathBuf, super::native_edit_client::NativeEditDownloadResult), AutomaticRuntimeError> {
        if lock.remote_content.state != NativeEditRemoteState::Present {
            return Err(AutomaticRuntimeError::Rejected(
                "The locked SMB target is missing. A new retained copy was not created.".to_string(),
            ));
        }
        let expected_size = lock
            .remote_content
            .size
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The V1 lock omitted the required remote file size".to_string()))?;
        if expected_size > MAX_CAPTURE_BYTES {
            return Err(AutomaticRuntimeError::Rejected(format!(
                "The SMB file is {expected_size} bytes, which exceeds the automatic capture limit"
            )));
        }
        let free_bytes = available_volume_space(self.inner.store.layout().app_data_directory())?;
        let reservation_id = format!("download-{}", Uuid::new_v4());
        {
            let mut state = self.inner.state.lock().await;
            state
                .accounting
                .reserve_new_working_copy(&reservation_id, identity.clone(), expected_size, expected_size, free_bytes)
                .map_err(storage_reservation_error)?;
        }
        self.persist_storage_accounting().await?;

        let partial_name = format!(".download-{}.partial", Uuid::new_v4());
        let partial_path = self.inner.store.layout().partial_path(identity, &partial_name)?;
        let download_result = self
            .with_lock_heartbeat(client.clone(), lock, async { client.download_to_path(lock, &partial_path).await })
            .await;
        match download_result {
            Ok(result) => Ok((reservation_id, partial_path, result)),
            Err(error) => {
                let _ = tokio::fs::remove_file(&partial_path).await;
                {
                    let mut state = self.inner.state.lock().await;
                    let _ = state.accounting.release_reservation(&reservation_id);
                }
                self.persist_storage_accounting().await?;
                Err(error.into())
            }
        }
    }

    #[cfg(windows)]
    async fn launch_retained_path(
        &self,
        session: &TargetSession,
        path: PathBuf,
        force_picker: bool,
        attached: bool,
    ) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        let extension = Path::new(&session.scope.canonical_target)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("");
        let selection = crate::commands::open_file::prompt_for_app_selection(&self.inner.app, extension, force_picker)
            .await
            .map_err(AutomaticRuntimeError::Rejected)?;
        let Some(selection) = selection else {
            return Ok(OpenUriOutcome {
                session_id: session.identity.stable_hash().to_string(),
                attached,
                opened: false,
                watching: session.observation == ObservationState::Watching,
                message: "The retained copy is ready, but the application picker was cancelled.".to_string(),
            });
        };
        crate::commands::open_file::open_in_native_app(&self.inner.app, &path, &selection.executable, selection.handler_id.as_deref())
            .await
            .map_err(|error| {
                AutomaticRuntimeError::Rejected(format!("The native application did not accept the retained copy: {error}"))
            })?;
        Ok(OpenUriOutcome {
            session_id: session.identity.stable_hash().to_string(),
            attached,
            opened: true,
            watching: session.observation == ObservationState::Watching,
            message: if attached {
                "Opened the existing retained working copy without refreshing its bytes.".to_string()
            } else {
                "Opened the V1 automatic working copy. Companion is now watching that exact path.".to_string()
            },
        })
    }

    #[cfg(windows)]
    async fn attach_legacy_migration(
        &self,
        grant: &NativeEditGrantContext,
        scope: VerifiedTargetScope,
        grant_reference: GrantMetadataReference,
        client: &NativeEditClient,
    ) -> Result<Option<TargetSession>, AutomaticRuntimeError> {
        let candidate = {
            let state = self.inner.state.lock().await;
            state
                .migrations
                .records
                .iter()
                .find(|record| {
                    record.state == MigrationState::NeedsRecovery
                        && normalize_legacy_server(&record.server_scope).is_ok_and(|value| value == client.server_url())
                        && record.connection_id == grant.connection_id.to_string()
                        && canonical_target_from_uri(&record.canonical_target).is_ok_and(|value| value == grant.canonical_target)
                })
                .cloned()
        };
        let Some(record) = candidate else {
            return Ok(None);
        };
        if !safe_existing_legacy_path(&record.local_working_path)? {
            return Ok(None);
        }
        let local = digest_file_bounded(&record.local_working_path, LegacyImportLimits::default().max_working_file_bytes)?;
        let mut session =
            record
                .to_import()
                .attach_verified(&scope.account_scope, &scope.destination_revision, grant_reference, epoch_seconds())?;
        session.server_url = Some(client.server_url());
        session.backend_server_scope = Some(grant.server_scope.clone());
        session.max_companion_concurrent_publications = grant.max_companion_concurrent_publications.max(1);

        let lock = client.acquire_lock(grant).await?;
        match &lock.remote_content.state {
            NativeEditRemoteState::Present => {
                if lock
                    .remote_content
                    .sha256
                    .as_ref()
                    .is_some_and(|digest| local.0.as_str().strip_prefix("sha256:") == Some(digest.as_str()))
                {
                    session.baseline_digest = Some(local.0);
                    session.attention = None;
                    session.sync_phase = SyncPhase::Idle;
                    session.state_changed_at_epoch_seconds = epoch_seconds();
                }
            }
            NativeEditRemoteState::Missing | NativeEditRemoteState::MissingParent => {}
        }
        let _ = client.release_lock(lock.operation()).await;

        self.persist_session(&session).await?;
        {
            let mut state = self.inner.state.lock().await;
            if let Some(stored) = state
                .migrations
                .records
                .iter_mut()
                .find(|stored| stored.migration_id == record.migration_id)
            {
                stored.state = MigrationState::Adopted;
                stored.adopted_session_id = Some(session.identity.stable_hash().to_string());
                stored.reason =
                    "The legacy path was attached to a verified V1 grant. It remains at its original path until safe recovery is complete."
                        .to_string();
            }
            if let Err(error) = atomic_write_json(&self.migration_journal_path(), &state.migrations) {
                warn!("Legacy migration adoption is journaled in target state but its migration marker could not be persisted: {error}");
            }
        }
        Ok(Some(session))
    }

    async fn target_lock(&self, identity: &TargetIdentity) -> Arc<Mutex<()>> {
        let mut locks = self.inner.target_locks.lock().await;
        Arc::clone(locks.entry(identity.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    async fn start_observer(&self) -> Result<(), AutomaticRuntimeError> {
        let wake = self.inner.wake.clone();
        let inner = Arc::clone(&self.inner);
        let mut watcher = notify::recommended_watcher(move |result: Result<Event, notify::Error>| match result {
            Ok(_) => {
                inner.watcher_dirty.store(true, Ordering::Release);
                let _ = wake.try_send(());
            }
            Err(_) => {
                inner.watcher_dirty.store(true, Ordering::Release);
                let _ = wake.try_send(());
            }
        })
        .map_err(std::io::Error::other)?;
        watcher
            .watch(&self.inner.store.layout().working_root(), RecursiveMode::Recursive)
            .map_err(std::io::Error::other)?;
        *self.inner.observer.lock().await = Some(watcher);
        Ok(())
    }

    async fn start_worker(&self) -> Result<(), AutomaticRuntimeError> {
        let runtime = self.clone();
        let mut wake_rx = self
            .inner
            .wake_rx
            .lock()
            .await
            .take()
            .ok_or_else(|| AutomaticRuntimeError::Rejected("Automatic observer wake channel is unavailable".to_string()))?;
        let worker = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = runtime.inner.shutdown.notified() => break,
                    _ = wake_rx.recv() => {
                        tokio::time::sleep(OBSERVER_DEBOUNCE).await;
                        while wake_rx.try_recv().is_ok() {}
                    }
                    _ = tokio::time::sleep(PERIODIC_RECONCILE_INTERVAL) => {}
                }
                if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                    break;
                }
                if let Err(error) = runtime.reconcile_worker_batch().await {
                    error!("Automatic native-edit reconciliation failed: {error}");
                }
            }
        });
        *self.inner.worker.lock().await = Some(worker);
        Ok(())
    }

    async fn reconcile_worker_batch(&self) -> Result<(), AutomaticRuntimeError> {
        let identities = {
            let mut state = self.inner.state.lock().await;
            let identities = state.sessions.keys().cloned().collect::<Vec<_>>();
            if identities.is_empty() {
                return Ok(());
            }
            let start = state.scan_cursor % identities.len();
            state.scan_cursor = (start + MAX_WORK_TARGETS_PER_CYCLE) % identities.len();
            let mut batch = Vec::new();
            for offset in 0..identities.len().min(MAX_WORK_TARGETS_PER_CYCLE) {
                batch.push(identities[(start + offset) % identities.len()].clone());
            }
            batch
        };
        let force_hash = self.inner.watcher_dirty.swap(false, Ordering::AcqRel);
        let concurrency = Arc::new(Semaphore::new(MAX_CONCURRENT_PUBLICATIONS));
        let mut join_set = tokio::task::JoinSet::new();
        for identity in identities {
            if !self.inner.accepting_work.load(Ordering::Acquire) {
                break;
            }
            let Ok(slot) = concurrency.clone().acquire_owned().await else {
                break;
            };
            let runtime = self.clone();
            join_set.spawn(async move {
                let _slot = slot;
                let target_lock = runtime.target_lock(&identity).await;
                let _target_guard = target_lock.lock().await;
                if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                    return;
                }
                if let Err(error) = runtime.process_session_receipt(&identity).await {
                    warn!(
                        "Automatic receipt reconciliation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.process_session_publication(&identity).await {
                    warn!(
                        "Automatic publication reconciliation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.process_session_capture(&identity, force_hash).await {
                    warn!(
                        "Automatic capture reconciliation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.cleanup_session_snapshots(&identity).await {
                    warn!(
                        "Automatic snapshot cleanup failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
            });
        }
        while join_set.join_next().await.is_some() {}
        self.refresh_working_accounting().await?;
        Ok(())
    }

    #[cfg(windows)]
    async fn process_session_capture(&self, identity: &TargetIdentity, force_hash: bool) -> Result<(), AutomaticRuntimeError> {
        let session = match self.load_session(identity).await {
            Some(session)
                if session.observation == ObservationState::Watching
                    && session.local_only_pause.is_none()
                    && session.pending_smb_reset.is_none()
                    && matches!(session.lifecycle, TargetLifecycle::Active)
                    && session.pending_capture.is_none() =>
            {
                session
            }
            _ => return Ok(()),
        };
        let retry = self.retry_state(identity).await;
        if let Some(not_before) = retry.capture_not_before {
            if std::time::Instant::now() < not_before {
                return Ok(());
            }
        }
        let Some(path) = self.working_path(&session) else {
            return Ok(());
        };
        let metadata = match tokio::fs::symlink_metadata(&path).await {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => {
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileMissing, None).await?;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        if session.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::WorkingFileMissing
                    | AttentionReason::WorkingFileUnreadable
                    | AttentionReason::StorageBudgetUnavailable
                    | AttentionReason::StorageFreeSpaceUnavailable
            )
        }) {
            let mut current = session.clone();
            if matches!(
                current.clear_recoverable_local_attention(epoch_seconds()),
                super::automatic::StateTransitionResult::Changed
            ) {
                self.persist_session(&current).await?;
            }
        }

        let current_modified = metadata.modified().ok();
        let current_len = metadata.len();
        if !force_hash
            && session.queue.is_empty()
            && matches!(session.working_copy_location, WorkingCopyLocation::Managed)
            && session.baseline_digest.as_ref().is_some_and(|baseline| {
                retry
                    .last_clean_stat
                    .as_ref()
                    .is_some_and(|(len, modified, digest)| *len == current_len && *modified == current_modified && digest == baseline)
            })
        {
            return Ok(());
        }

        let hash_path = path.clone();
        let hash_result = tokio::task::spawn_blocking(move || digest_file_bounded(&hash_path, MAX_CAPTURE_BYTES))
            .await
            .map_err(|error| AutomaticRuntimeError::Rejected(format!("Working-file digest check stopped unexpectedly: {error}")))?;
        let (observed, size) = match hash_result {
            Ok(result) => result,
            Err(AutomaticSyncError::Io { ref source, .. }) if source.raw_os_error() == Some(32) => {
                self.defer_capture(identity, &CaptureError::WaitingForWriter).await;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        let newest_digest = session.queue.entries().last().map(|entry| entry.snapshot.content_digest.clone());
        if session.baseline_digest.as_ref() == Some(&observed) && session.queue.is_empty() {
            self.record_clean_stat(identity, current_len, current_modified, observed).await;
            self.clear_capture_retry(identity).await;
            return Ok(());
        }
        if newest_digest.as_ref() == Some(&observed) {
            self.clear_capture_retry(identity).await;
            return Ok(());
        }
        if current_len != size {
            self.defer_capture(identity, &CaptureError::ConcurrentWrite).await;
            return Ok(());
        }

        let staging_absolute_path = self.inner.store.layout().target_partial_directory(identity)?;
        let capture_paths = match capture_paths_for_working_copy(
            self.inner.store.layout(),
            &session.working_copy_location,
            &path,
            &staging_absolute_path,
        ) {
            Ok(paths) => paths,
            Err(_) => {
                self.set_attention(identity, AttentionReason::RemoteStateUnverified, None).await?;
                return Ok(());
            }
        };

        let reservation_id = format!("capture-{}", Uuid::new_v4());
        let free_bytes = available_volume_space(self.inner.store.layout().app_data_directory())?;
        {
            let mut state = self.inner.state.lock().await;
            if let Err(error) = state
                .accounting
                .reserve_snapshot_capture(&reservation_id, identity.clone(), size, free_bytes)
            {
                let message = storage_limit_message(&error);
                drop(state);
                self.set_storage_attention(identity, &error).await?;
                return Err(AutomaticRuntimeError::Rejected(message));
            }
        }
        self.persist_storage_accounting().await?;

        let generation = {
            let mut current = session;
            current.begin_capture(&reservation_id, epoch_seconds())?;
            let generation = current
                .pending_capture
                .as_ref()
                .expect("pending capture was set")
                .capture_generation;
            self.persist_session(&current).await?;
            generation
        };

        let root = capture_paths.workspace;
        let selected = capture_paths.selected;
        let staging = capture_paths.staging;
        let capture = tokio::task::spawn_blocking(move || {
            capture_protected_file(CaptureRequest {
                private_workspace: &root,
                selected_relative_path: &selected,
                staging_directory_relative_path: &staging,
                limits: CaptureLimits {
                    max_bytes: MAX_CAPTURE_BYTES,
                    ..CaptureLimits::default()
                },
            })
        })
        .await
        .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected capture task stopped unexpectedly: {error}")))?;

        let captured = match capture {
            Ok(captured) => captured,
            Err(
                error @ (CaptureError::WaitingForWriter
                | CaptureError::SharingViolation
                | CaptureError::ConcurrentWrite
                | CaptureError::ConcurrentReplacement
                | CaptureError::ProtectionBroken { .. }
                | CaptureError::MappedWriteDetected
                | CaptureError::TimedOut),
            ) => {
                self.abort_capture_after_error(identity, &reservation_id).await?;
                self.defer_capture(identity, &error).await;
                return Ok(());
            }
            Err(error) => {
                self.abort_capture_after_error(identity, &reservation_id).await?;
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                return Err(error.into());
            }
        };
        if captured.byte_len != size {
            remove_capture_partial(&captured.staging_path);
            self.abort_capture_after_error(identity, &reservation_id).await?;
            return Err(AutomaticRuntimeError::Rejected(
                "The working file changed after capture admission; the candidate was discarded".to_string(),
            ));
        }
        let snapshot = SnapshotRecord::new(
            generation,
            ContentDigest::parse(format!("sha256:{}", hex::encode(captured.sha256)))?,
            captured.byte_len,
            epoch_seconds(),
        )?;
        let destination = self.inner.store.layout().snapshot_path(identity, &snapshot)?;
        match rename_snapshot_write_through(&captured.staging_path, &destination) {
            Ok(()) => {}
            Err(error) => {
                remove_capture_partial(&captured.staging_path);
                self.abort_capture_after_error(identity, &reservation_id).await?;
                return Err(error.into());
            }
        }
        let outcome = {
            let mut current = self
                .load_session(identity)
                .await
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The target journal disappeared during capture".to_string()))?;
            let outcome = current.complete_capture(snapshot.clone(), epoch_seconds())?;
            self.persist_session(&current).await?;
            outcome
        };
        {
            let mut state = self.inner.state.lock().await;
            let retention = match &outcome {
                CaptureEnqueueOutcome::Queued | CaptureEnqueueOutcome::SupersededNeverSent(_) => SnapshotAccountingRetention::Unresolved,
                CaptureEnqueueOutcome::SkippedBaselineMatch(skipped) | CaptureEnqueueOutcome::SkippedDuplicateCapture(skipped) => {
                    SnapshotAccountingRetention::CleanupAuthorized {
                        snapshot_id: skipped.snapshot_id.clone(),
                    }
                }
            };
            state.accounting.commit_reservation(
                &reservation_id,
                snapshot_storage_entry_id(identity, &snapshot.snapshot_id),
                snapshot.byte_length,
                StorageEntryKind::Snapshot { retention },
            )?;
        }
        self.persist_storage_accounting().await?;
        if matches!(outcome, CaptureEnqueueOutcome::SupersededNeverSent(_)) {
            self.refresh_working_accounting().await?;
        }
        self.clear_capture_retry(identity).await;
        self.cleanup_session_snapshots(identity).await?;
        self.process_session_publication(identity).await?;
        Ok(())
    }

    #[cfg(not(windows))]
    async fn process_session_capture(&self, _identity: &TargetIdentity, _force_hash: bool) -> Result<(), AutomaticRuntimeError> {
        Ok(())
    }

    async fn process_session_publication(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let session = match self.load_session(identity).await {
                Some(session) => session,
                None => return Ok(()),
            };
            if session.observation != ObservationState::Watching
                || session.local_only_pause.is_some()
                || session.pending_smb_reset.is_some()
                || session.uncertain_save.is_some()
                || session.attention.is_some()
                || !session.queue.has_uploadable_work()
            {
                return Ok(());
            }
            if let Some(not_before) = self.retry_state(identity).await.publication_not_before {
                if std::time::Instant::now() < not_before {
                    return Ok(());
                }
            }

            let permit = self
                .inner
                .publication_slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| AutomaticRuntimeError::ShuttingDown)?;
            let grant = self.decrypt_grant(&session)?;
            let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
            let lock = match client.acquire_lock(&grant).await {
                Ok(lock) => lock,
                Err(error) => {
                    self.handle_network_attention(identity, &error).await?;
                    return Ok(());
                }
            };
            let oldest = session
                .queue
                .entries()
                .iter()
                .find(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent))
                .map(|entry| entry.snapshot.clone());
            let Some(snapshot) = oldest else {
                if let Err(error) = client.release_lock(lock.operation()).await {
                    warn!("Could not release an unused automatic edit lock; it will expire: {error}");
                }
                return Ok(());
            };
            if let Err(error) = self.verify_snapshot_file(&session, &snapshot) {
                self.set_attention(identity, AttentionReason::SnapshotMissing, Some(&snapshot.snapshot_id))
                    .await?;
                if let Err(release_error) = client.release_lock(lock.operation()).await {
                    warn!("Could not release the lock after snapshot verification failed; it will expire: {release_error}");
                }
                return Err(error);
            }

            let remote_digest = lock.remote_content.sha256.as_ref().map(|value| format!("sha256:{value}"));
            let snapshot_digest = snapshot.content_digest.as_str();
            let baseline_digest = session.baseline_digest.as_ref().map(ContentDigest::as_str);
            let mode = match lock.remote_content.state {
                NativeEditRemoteState::Present if remote_digest.as_deref() == Some(snapshot_digest) => {
                    let cleanup = {
                        let mut current = self.load_session(identity).await.ok_or_else(|| {
                            AutomaticRuntimeError::Rejected("Target journal disappeared during lock recovery".to_string())
                        })?;
                        let cleanup = current.confirm_never_sent_content(&snapshot.snapshot_id, epoch_seconds())?;
                        self.persist_session(&current).await?;
                        cleanup
                    };
                    self.cleanup_authorized_snapshot(identity, &cleanup).await?;
                    if let Err(error) = client.release_lock(lock.operation()).await {
                        warn!("Could not release the confirmed-clean lock; it will expire: {error}");
                    }
                    drop(permit);
                    return Ok(());
                }
                NativeEditRemoteState::Present if remote_digest.as_deref() == baseline_digest => NativeEditPublicationMode::Replace,
                NativeEditRemoteState::Missing if lock.remote_content.parent_exists => NativeEditPublicationMode::CreateIfMissing,
                NativeEditRemoteState::Present => {
                    self.set_attention(identity, AttentionReason::ContentConflict, Some(&snapshot.snapshot_id))
                        .await?;
                    if let Err(error) = client.release_lock(lock.operation()).await {
                        warn!("Could not release the conflicted edit lock; it will expire: {error}");
                    }
                    return Ok(());
                }
                NativeEditRemoteState::Missing | NativeEditRemoteState::MissingParent => {
                    self.set_attention(identity, AttentionReason::RemoteStateUnverified, Some(&snapshot.snapshot_id))
                        .await?;
                    if let Err(error) = client.release_lock(lock.operation()).await {
                        warn!("Could not release the unverified edit lock; it will expire: {error}");
                    }
                    return Ok(());
                }
            };

            let save_id = NativeEditId::new(Uuid::new_v4());
            let attempt = PublicationAttempt::new(save_id.to_string(), grant.destination_revision.to_string(), epoch_seconds())?;
            let snapshot = {
                let mut current = self
                    .load_session(identity)
                    .await
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared before publication".to_string()))?;
                let durable = current.begin_publication(attempt)?;
                self.persist_session(&current).await?;
                durable
            };
            let intent = NativeEditSaveIntentRequest {
                save_id,
                destination_revision: grant.destination_revision,
                content_sha256: NativeEditSha256::parse(snapshot.content_digest.as_str().trim_start_matches("sha256:"))?,
                content_size: snapshot.byte_length,
                publication_mode: mode,
                baseline_sha256: session
                    .baseline_digest
                    .as_ref()
                    .and_then(|digest| NativeEditSha256::parse(digest.as_str().trim_start_matches("sha256:")).ok()),
                remote_sha256: lock.remote_content.sha256.clone(),
            };
            let snapshot_path = self.inner.store.layout().snapshot_path(identity, &snapshot)?;
            let response = self
                .with_lock_heartbeat(client.clone(), &lock, async {
                    let intent = client.create_publication_intent(lock.operation(), &intent).await?;
                    client.publish_content_from_path(lock.operation(), &intent, &snapshot_path).await
                })
                .await;
            let publication_result = self.finish_publication_result(identity, save_id, response).await;
            if let Err(error) = client.release_lock(lock.operation()).await {
                warn!("Could not release the publication lock after result handling; it will expire: {error}");
            }
            drop(permit);
            publication_result
        }
    }

    #[cfg(windows)]
    async fn finish_publication_result(
        &self,
        identity: &TargetIdentity,
        save_id: NativeEditId,
        result: Result<super::native_edit_client::NativeEditPublicationResponse, NativeEditClientError>,
    ) -> Result<(), AutomaticRuntimeError> {
        match result {
            Ok(response)
                if response.state == NativeEditSaveState::Published
                    && response.publication_certainty == NativeEditPublicationCertainty::Published =>
            {
                let cleanup = {
                    let mut session = self
                        .load_session(identity)
                        .await
                        .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared after publication".to_string()))?;
                    let cleanup = session.confirm_publication(&save_id.to_string(), epoch_seconds())?;
                    self.persist_session(&session).await?;
                    cleanup
                };
                self.cleanup_authorized_snapshot(identity, &cleanup).await?;
            }
            Ok(response)
                if response.state == NativeEditSaveState::Failed
                    && response.publication_certainty == NativeEditPublicationCertainty::Failed
                    && response.failure_retryable =>
            {
                let mut session = self
                    .load_session(identity)
                    .await
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared after confirmed failure".to_string()))?;
                session.mark_publication_retryable_failure(&save_id.to_string())?;
                self.persist_session(&session).await?;
                self.defer_publication(identity, Duration::from_secs(2)).await;
            }
            Ok(response)
                if response.state == NativeEditSaveState::Failed
                    && response.publication_certainty == NativeEditPublicationCertainty::Failed =>
            {
                let mut session = self
                    .load_session(identity)
                    .await
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared after confirmed rejection".to_string()))?;
                if response.failure_code.as_deref() == Some("destination_conflict") {
                    session.mark_publication_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&session).await?;
                    self.schedule_publication_now(identity).await;
                } else {
                    session.confirm_terminal_failure(
                        &save_id.to_string(),
                        attention_for_failure_code(response.failure_code.as_deref()),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&session).await?;
                }
            }
            Ok(_) => {
                let mut session = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared after an inconclusive publication".to_string())
                })?;
                session.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                self.persist_session(&session).await?;
            }
            Err(error)
                if error.is_request_replay_safe()
                    || matches!(error, NativeEditClientError::LockConflictOrLost { .. })
                    || matches!(
                        &error,
                        NativeEditClientError::AuthorizationExpiredOrRevoked { problem }
                            if problem.code.as_deref() == Some("operation_authorization_expired")
                    ) =>
            {
                let mut session = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared after a pre-dispatch failure".to_string())
                })?;
                session.mark_publication_retryable_failure(&save_id.to_string())?;
                self.persist_session(&session).await?;
                self.defer_publication(identity, Duration::from_secs(2)).await;
            }
            Err(NativeEditClientError::ContentConflict { ref problem }) if problem.code.as_deref() == Some("destination_conflict") => {
                // Another client recreated a missing file before create-only rename.
                // Release and reacquire a lock to reconcile the new remote content.
                let mut session = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared after destination conflict".to_string())
                })?;
                session.mark_publication_retryable_failure(&save_id.to_string())?;
                self.persist_session(&session).await?;
                self.schedule_publication_now(identity).await;
            }
            Err(error) if is_confirmed_non_uncertain_error(&error) => {
                let mut session = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared after confirmed publication rejection".to_string())
                })?;
                session.confirm_terminal_failure(&save_id.to_string(), attention_for_client_error(&error), epoch_seconds())?;
                self.persist_session(&session).await?;
            }
            Err(error) => {
                let mut session = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared after publication uncertainty".to_string())
                })?;
                session.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                self.persist_session(&session).await?;
                return Err(error.into());
            }
        }
        Ok(())
    }

    async fn process_session_receipt(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let session = match self.load_session(identity).await {
                Some(session) => session,
                None => return Ok(()),
            };
            if let Some(pause) = session.local_only_pause.clone() {
                if pause.resume_verified_at_epoch_seconds.is_some() {
                    return Ok(());
                }
                let save_id = NativeEditId::parse(&pause.attempt.save_id)?;
                let grant = self.decrypt_grant(&session)?;
                let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
                let receipt = match client.lookup_publication(&grant, save_id).await {
                    Ok(receipt) => receipt,
                    Err(error) if error.is_request_replay_safe() => {
                        self.defer_publication(identity, Duration::from_secs(5)).await;
                        return Ok(());
                    }
                    Err(error) => return Err(error.into()),
                };
                let outcome = classify_local_only_receipt(receipt.state, receipt.publication_certainty);
                if outcome == LocalOnlyReceiptOutcome::Unknown {
                    self.defer_publication(identity, Duration::from_secs(5)).await;
                    return Ok(());
                }
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during local-only receipt verification".to_string())
                })?;
                if matches!(
                    current.record_local_only_receipt(&pause.attempt.save_id, outcome, epoch_seconds())?,
                    super::automatic::StateTransitionResult::Changed
                ) {
                    self.persist_session(&current).await?;
                }
                return Ok(());
            }
            let Some(uncertain) = session.uncertain_save.clone() else {
                return Ok(());
            };
            let is_save_as_copy = uncertain.attempt.kind == PublicationAttemptKind::SaveAsCopy;
            if session.attention.as_ref().is_some_and(|attention| {
                matches!(
                    attention.reason,
                    AttentionReason::AuthorizationRecoveryRequired
                        | AttentionReason::WriteAccessRevoked
                        | AttentionReason::DestinationRevisionChanged
                        | AttentionReason::RemoteStateUnverified
                        | AttentionReason::SnapshotMissing
                ) || (!is_save_as_copy && attention.reason == AttentionReason::ContentConflict)
            }) {
                return Ok(());
            }
            let save_id = NativeEditId::parse(&uncertain.attempt.save_id)?;
            let grant = self.decrypt_grant(&session)?;
            let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
            let receipt = match client.lookup_publication(&grant, save_id).await {
                Ok(receipt) => receipt,
                Err(NativeEditClientError::BackendRejected { ref problem, .. })
                    if problem.code.as_deref() == Some("receipt_not_found") =>
                {
                    let mut current = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared during missing-intent confirmation".to_string())
                    })?;
                    current.confirm_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&current).await?;
                    self.schedule_publication_now(identity).await;
                    return Ok(());
                }
                Err(error) if error.is_request_replay_safe() => {
                    self.defer_publication(identity, Duration::from_secs(5)).await;
                    return Ok(());
                }
                Err(error) => {
                    self.handle_network_attention(identity, &error).await?;
                    return Ok(());
                }
            };
            if receipt.publication_certainty == NativeEditPublicationCertainty::Published && receipt.state == NativeEditSaveState::Published
            {
                let sibling_publication = is_save_as_copy || receipt.destination.publication_path != grant.canonical_target;
                let cleanup = {
                    let mut current = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared during receipt confirmation".to_string())
                    })?;
                    let cleanup = if sibling_publication {
                        current.confirm_save_as_copy_at(
                            &save_id.to_string(),
                            Some(receipt.destination.publication_path.clone()),
                            epoch_seconds(),
                        )?
                    } else {
                        current.confirm_publication(&save_id.to_string(), epoch_seconds())?
                    };
                    self.persist_session(&current).await?;
                    cleanup
                };
                self.cleanup_authorized_snapshot(identity, &cleanup).await?;
            } else if receipt.publication_certainty == NativeEditPublicationCertainty::NotDispatched
                && matches!(receipt.state, NativeEditSaveState::Ready | NativeEditSaveState::Streaming)
            {
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during never-dispatched receipt confirmation".to_string())
                })?;
                current.confirm_retryable_failure(&save_id.to_string())?;
                self.persist_session(&current).await?;
                self.schedule_publication_now(identity).await;
            } else if receipt.publication_certainty == NativeEditPublicationCertainty::Failed && receipt.failure_retryable {
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during retryable receipt confirmation".to_string())
                })?;
                current.confirm_retryable_failure(&save_id.to_string())?;
                self.persist_session(&current).await?;
            } else if receipt.publication_certainty == NativeEditPublicationCertainty::Failed {
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during terminal receipt confirmation".to_string())
                })?;
                if receipt.failure_code.as_deref() == Some("destination_conflict") || is_save_as_copy {
                    current.confirm_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&current).await?;
                    if !is_save_as_copy {
                        self.schedule_publication_now(identity).await;
                    }
                } else {
                    current.confirm_terminal_failure(
                        &save_id.to_string(),
                        attention_for_failure_code(receipt.failure_code.as_deref()),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&current).await?;
                }
            } else {
                self.defer_publication(identity, Duration::from_secs(5)).await;
            }
            Ok(())
        }
    }

    async fn cleanup_session_snapshots(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        loop {
            let next = {
                let state = self.inner.state.lock().await;
                state
                    .sessions
                    .get(identity)
                    .and_then(|session| session.pending_snapshot_cleanup.first().cloned())
            };
            let Some(cleanup) = next else {
                break;
            };
            self.cleanup_authorized_snapshot(identity, &cleanup).await?;
        }
        Ok(())
    }

    async fn cleanup_authorized_snapshot(
        &self,
        identity: &TargetIdentity,
        cleanup: &super::automatic::SnapshotCleanupRecord,
    ) -> Result<(), AutomaticRuntimeError> {
        let path = self.inner.store.layout().snapshot_path(identity, &cleanup.snapshot)?;
        let reconciled = super::automatic::ReconciledSnapshot {
            path: path.clone(),
            target_identity: identity.clone(),
            snapshot_id: Some(cleanup.snapshot.snapshot_id.clone()),
            byte_length: cleanup.snapshot.byte_length,
            disposition: OrphanSnapshotDisposition::CleanupAuthorized,
        };
        let mut session = self
            .load_session(identity)
            .await
            .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared during snapshot cleanup".to_string()))?;
        match delete_reconciled_snapshot(self.inner.store.layout(), &session, &reconciled) {
            Ok(()) => {}
            Err(AutomaticSyncError::Io { source, .. }) if source.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        session.acknowledge_snapshot_cleanup(&cleanup.snapshot.snapshot_id)?;
        self.persist_session(&session).await?;
        let entry_id = snapshot_storage_entry_id(identity, &cleanup.snapshot.snapshot_id);
        let _ = entry_id;
        self.refresh_working_accounting().await?;
        self.persist_storage_accounting().await
    }

    async fn set_attention(
        &self,
        identity: &TargetIdentity,
        reason: AttentionReason,
        snapshot_id: Option<&str>,
    ) -> Result<(), AutomaticRuntimeError> {
        let mut session = match self.load_session(identity).await {
            Some(session) => session,
            None => return Ok(()),
        };
        session.attention = Some(AttentionState {
            reason,
            snapshot_id: snapshot_id.map(str::to_owned),
            detected_at_epoch_seconds: epoch_seconds(),
        });
        session.state_changed_at_epoch_seconds = epoch_seconds();
        if session.sync_phase != SyncPhase::Capturing && session.sync_phase != SyncPhase::Publishing {
            session.sync_phase = SyncPhase::NeedsAttention;
        }
        self.persist_session(&session).await
    }

    async fn set_storage_attention(&self, identity: &TargetIdentity, error: &AutomaticSyncError) -> Result<(), AutomaticRuntimeError> {
        let reason = match error {
            AutomaticSyncError::StorageLimit("configured budget") => AttentionReason::StorageBudgetUnavailable,
            AutomaticSyncError::StorageLimit("actual free space") => AttentionReason::StorageFreeSpaceUnavailable,
            _ => AttentionReason::StorageBudgetUnavailable,
        };
        self.set_attention(identity, reason, None).await
    }

    #[cfg(windows)]
    async fn handle_network_attention(
        &self,
        identity: &TargetIdentity,
        error: &NativeEditClientError,
    ) -> Result<(), AutomaticRuntimeError> {
        if matches!(error, NativeEditClientError::DestinationChanged { .. }) {
            self.set_attention(identity, AttentionReason::DestinationRevisionChanged, None)
                .await
        } else if matches!(error, NativeEditClientError::AccessRevoked { .. }) {
            self.set_attention(identity, AttentionReason::WriteAccessRevoked, None).await
        } else if matches!(
            error,
            NativeEditClientError::AuthorizationExpiredOrRevoked { .. } | NativeEditClientError::ProxyAuthenticationRequired { .. }
        ) {
            self.set_attention(identity, AttentionReason::AuthorizationRecoveryRequired, None)
                .await
        } else if matches!(error, NativeEditClientError::ContentConflict { .. }) {
            self.set_attention(identity, AttentionReason::ContentConflict, None).await
        } else {
            self.defer_publication(identity, Duration::from_secs(5)).await;
            Ok(())
        }
    }

    #[cfg(windows)]
    fn decrypt_grant(&self, session: &TargetSession) -> Result<NativeEditGrantContext, AutomaticRuntimeError> {
        let plaintext = dpapi::unprotect_current_user(session.grant.envelope().protected_bytes())?;
        let token = std::str::from_utf8(plaintext.as_bytes())
            .map_err(|_| AutomaticRuntimeError::InvalidJournal)?
            .to_string();
        Ok(NativeEditGrantContext::from_stored(
            NativeEditId::parse(&session.scope.account_scope)?,
            NativeEditId::parse(session.grant.grant_id())?,
            NativeEditSecret::new(token)?,
            &self.inner.device_id,
            session.backend_server_scope.as_deref().ok_or_else(|| {
                AutomaticRuntimeError::Rejected(
                    "The target journal has no verified backend grant scope; reopen with a V1 grant to recover it.".to_string(),
                )
            })?,
            NativeEditId::parse(&session.scope.connection_id)?,
            session
                .scope
                .destination_revision
                .parse::<u64>()
                .map_err(|_| AutomaticRuntimeError::InvalidJournal)?,
            &session.scope.canonical_target,
            session.max_companion_concurrent_publications,
        )?)
    }

    #[cfg(windows)]
    fn server_url_for_session<'a>(&self, session: &'a TargetSession) -> Result<&'a str, AutomaticRuntimeError> {
        session
            .server_url
            .as_deref()
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The automatic target journal has no verified backend URL".to_string()))
    }

    #[cfg(windows)]
    fn verify_snapshot_file(&self, session: &TargetSession, snapshot: &SnapshotRecord) -> Result<(), AutomaticRuntimeError> {
        let path = self.inner.store.layout().snapshot_path(&session.identity, snapshot)?;
        let (digest, byte_length) = digest_file_bounded(&path, MAX_CAPTURE_BYTES)?;
        if digest != snapshot.content_digest || byte_length != snapshot.byte_length {
            return Err(AutomaticRuntimeError::Rejected(
                "The immutable snapshot failed local digest or size verification; no upload started.".to_string(),
            ));
        }
        Ok(())
    }

    #[cfg(windows)]
    async fn with_lock_heartbeat<F, T, E>(&self, client: NativeEditClient, lock: &NativeEditLockContext, future: F) -> Result<T, E>
    where
        F: std::future::Future<Output = Result<T, E>>,
    {
        let heartbeat_client = client.clone();
        let operation = lock.operation().clone();
        let interval = Duration::from_secs(lock.renew_after_seconds.clamp(15, 60));
        let heartbeat = tokio::spawn(async move {
            let mut timer = tokio::time::interval(interval);
            timer.tick().await;
            loop {
                timer.tick().await;
                if heartbeat_client.heartbeat(&operation).await.is_err() {
                    break;
                }
            }
        });
        let result = future.await;
        heartbeat.abort();
        result
    }

    async fn persist_session(&self, session: &TargetSession) -> Result<(), AutomaticRuntimeError> {
        self.inner.store.save(session)?;
        let mut state = self.inner.state.lock().await;
        state.sessions.insert(session.identity.clone(), session.clone());
        drop(state);
        let _ = self.inner.app.emit("automatic-native-edit-status-changed", ());
        Ok(())
    }

    async fn load_session(&self, identity: &TargetIdentity) -> Option<TargetSession> {
        self.inner.state.lock().await.sessions.get(identity).cloned()
    }

    async fn scoped_session(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<TargetSession, AutomaticRuntimeError> {
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let session = self
            .load_session(&identity)
            .await
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The requested automatic edit session does not exist".to_string()))?;
        if session.scope.account_scope != scope.account_id || session.scope.server_scope != scope.server_scope {
            return Err(AutomaticRuntimeError::Rejected(
                "The requested automatic edit session is outside the verified account/server scope".to_string(),
            ));
        }
        Ok(session)
    }

    fn working_path(&self, session: &TargetSession) -> Option<PathBuf> {
        match &session.working_copy_location {
            WorkingCopyLocation::Managed => self
                .inner
                .store
                .layout()
                .managed_working_file_path(&session.identity, &session.local_name)
                .ok(),
            WorkingCopyLocation::AdoptedLegacy { absolute_path } => Some(absolute_path.clone()),
        }
    }

    #[cfg(windows)]
    async fn observe_reset_candidate(
        &self,
        session: &TargetSession,
        path: Option<&Path>,
    ) -> Result<Option<(WorkingFileObservation, RemovalExpectation)>, AutomaticRuntimeError> {
        use crate::native_edit_safety::file_identity::windows::{
            expected_resolved_path, final_path, inspect_regular_file, open_regular_file, path_matches, RegularFileError,
            DELETE_GUARD_SHARE_MODE,
        };
        use windows::Win32::Storage::FileSystem::FILE_GENERIC_READ;

        let Some(path) = path else { return Ok(None) };
        let layout = self.inner.store.layout();
        let staging = layout.target_partial_directory(&session.identity)?;
        let paths = capture_paths_for_working_copy(layout, &session.working_copy_location, path, &staging)?;
        let path = path.to_owned();
        tokio::task::spawn_blocking(move || {
            let expected = expected_resolved_path(&paths.workspace, &paths.selected)?;
            let (mut file, initial) = match open_regular_file(&path, FILE_GENERIC_READ.0, DELETE_GUARD_SHARE_MODE) {
                Ok(result) => result,
                Err(RegularFileError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                Err(RegularFileError::Io(error)) => return Err(error.into()),
                Err(_) => {
                    return Err(AutomaticRuntimeError::Rejected(
                        "The reset candidate is not a regular file.".to_string(),
                    ))
                }
            };
            if !path_matches(&final_path(&file)?, &expected) {
                return Err(SafeRemovalError::RedirectedPath.into());
            }
            let (content_digest, byte_length) = super::automatic::digest_open_file_bounded(&mut file, &path, MAX_CAPTURE_BYTES)?;
            if !inspect_regular_file(&file).is_ok_and(|state| state == initial)
                || byte_length != initial.byte_len
                || !path_matches(&final_path(&file)?, &expected)
            {
                return Err(SafeRemovalError::ContentChanged.into());
            }
            let mut sha256 = [0; 32];
            hex::decode_to_slice(content_digest.as_str().trim_start_matches("sha256:"), &mut sha256)
                .map_err(|_| AutomaticSyncError::Invariant("invalid verified reset digest"))?;
            Ok(Some((
                WorkingFileObservation {
                    content_digest,
                    byte_length,
                    observed_at_epoch_seconds: epoch_seconds(),
                },
                RemovalExpectation::new(initial.identity, sha256, byte_length),
            )))
        })
        .await
        .map_err(|error| AutomaticRuntimeError::Rejected(format!("The reset verification task stopped unexpectedly: {error}")))?
    }

    async fn persist_download_accounting(&self, session: &TargetSession, bytes_written: u64) -> Result<(), AutomaticRuntimeError> {
        let mut state = self.inner.state.lock().await;
        let reservation = state
            .accounting
            .reservations()
            .find(|reservation| reservation.target == session.identity && reservation.purpose == StorageReservationPurpose::NewWorkingCopy)
            .cloned();
        let Some(reservation) = reservation else {
            return Err(AutomaticRuntimeError::Rejected(
                "The initial download reservation was not persisted".to_string(),
            ));
        };
        state.accounting.commit_reservation(
            &reservation.reservation_id,
            working_storage_entry_id(&session.identity),
            bytes_written,
            StorageEntryKind::RetainedWorkingFile { watched: true },
        )?;
        drop(state);
        self.persist_storage_accounting().await
    }

    async fn refresh_working_accounting(&self) -> Result<(), AutomaticRuntimeError> {
        let mut state = self.inner.state.lock().await;
        let rebuilt = self.rebuild_storage_accounting(&state.sessions, state.accounting.budget_bytes());
        state.accounting.replace_retained_from(&rebuilt);
        drop(state);
        self.persist_storage_accounting().await
    }

    async fn persist_storage_accounting(&self) -> Result<(), AutomaticRuntimeError> {
        let accounting = self.inner.state.lock().await.accounting.clone();
        atomic_write_json(&self.storage_ledger_path(), &accounting)?;
        let _ = self.inner.app.emit("automatic-native-edit-status-changed", ());
        Ok(())
    }

    fn rebuild_storage_accounting(&self, sessions: &BTreeMap<TargetIdentity, TargetSession>, budget_bytes: u64) -> StorageAccounting {
        let mut accounting = StorageAccounting::new(budget_bytes);
        for session in sessions.values() {
            let working_directory = self.working_path(session).and_then(|path| path.parent().map(Path::to_path_buf));
            if let Some(path) = self.working_path(session) {
                if let Ok(metadata) = std::fs::symlink_metadata(&path) {
                    if metadata.is_file() {
                        let _ = accounting.register_retained(RetainedStorageEntry {
                            entry_id: working_storage_entry_id(&session.identity),
                            target: session.identity.clone(),
                            kind: StorageEntryKind::RetainedWorkingFile {
                                watched: session.observation == ObservationState::Watching,
                            },
                            byte_length: metadata.len(),
                        });
                    }
                }
            }
            if let Some(directory) = working_directory {
                if let Ok(entries) = std::fs::read_dir(directory) {
                    for entry in entries.flatten().take(1024) {
                        let Ok(metadata) = entry.metadata() else {
                            continue;
                        };
                        if metadata.is_file() && self.working_path(session).as_ref() != Some(&entry.path()) {
                            let _ = accounting.register_retained(RetainedStorageEntry {
                                entry_id: format!("sibling:{}:{}", session.identity.stable_hash(), entry.path().to_string_lossy()),
                                target: session.identity.clone(),
                                kind: StorageEntryKind::Sibling,
                                byte_length: metadata.len(),
                            });
                        }
                    }
                }
            }
            if let Ok(snapshot_directory) = self.inner.store.layout().target_snapshot_directory(&session.identity) {
                if let Ok(entries) = std::fs::read_dir(snapshot_directory) {
                    for entry in entries.flatten().take(4096) {
                        let Ok(metadata) = entry.metadata() else {
                            continue;
                        };
                        if !metadata.is_file() {
                            continue;
                        }
                        let name = entry.file_name().to_string_lossy().to_string();
                        let snapshot_id = session
                            .queue
                            .entries()
                            .iter()
                            .find(|queued| queued.snapshot.relative_filename == name)
                            .map(|queued| queued.snapshot.snapshot_id.clone())
                            .or_else(|| {
                                session
                                    .pending_snapshot_cleanup
                                    .iter()
                                    .find(|cleanup| cleanup.snapshot.relative_filename == name)
                                    .map(|cleanup| cleanup.snapshot.snapshot_id.clone())
                            })
                            .unwrap_or_else(|| format!("unknown:{name}"));
                        let retention = if session
                            .pending_snapshot_cleanup
                            .iter()
                            .any(|cleanup| cleanup.snapshot.snapshot_id == snapshot_id)
                        {
                            SnapshotAccountingRetention::CleanupAuthorized {
                                snapshot_id: snapshot_id.clone(),
                            }
                        } else {
                            SnapshotAccountingRetention::Unresolved
                        };
                        let _ = accounting.register_retained(RetainedStorageEntry {
                            entry_id: snapshot_storage_entry_id(&session.identity, &snapshot_id),
                            target: session.identity.clone(),
                            kind: StorageEntryKind::Snapshot { retention },
                            byte_length: metadata.len(),
                        });
                    }
                }
            }
            if let Ok(partial_directory) = self.inner.store.layout().target_partial_directory(&session.identity) {
                if let Ok(entries) = std::fs::read_dir(partial_directory) {
                    for entry in entries.flatten().take(1024) {
                        if let Ok(metadata) = entry.metadata() {
                            if metadata.is_file() {
                                let _ = accounting.register_retained(RetainedStorageEntry {
                                    entry_id: format!("partial:{}:{}", session.identity.stable_hash(), entry.file_name().to_string_lossy()),
                                    target: session.identity.clone(),
                                    kind: StorageEntryKind::PartialTransfer,
                                    byte_length: metadata.len(),
                                });
                            }
                        }
                    }
                }
            }
        }
        accounting
    }

    fn restore_storage_accounting(
        &self,
        sessions: &BTreeMap<TargetIdentity, TargetSession>,
    ) -> Result<StorageAccounting, AutomaticRuntimeError> {
        let path = self.storage_ledger_path();
        let budget_bytes = if path.exists() {
            let bytes = std::fs::read(&path)?;
            let persisted: StorageAccounting = serde_json::from_slice(&bytes).map_err(|_| AutomaticRuntimeError::InvalidJournal)?;
            if persisted.budget_bytes() == 0 {
                return Err(AutomaticRuntimeError::InvalidJournal);
            }
            persisted.budget_bytes()
        } else {
            DEFAULT_STORAGE_BUDGET_BYTES
        };

        // A process restart proves that no prior reservation is active. Existing
        // partial files are immediately counted as retained recovery data.
        Ok(self.rebuild_storage_accounting(sessions, budget_bytes))
    }

    async fn schedule_publication_now(&self, identity: &TargetIdentity) {
        let mut state = self.inner.state.lock().await;
        if let Some(retry) = state.retries.get_mut(identity) {
            retry.publication_not_before = None;
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    async fn retry_state(&self, identity: &TargetIdentity) -> RetryState {
        let state = self.inner.state.lock().await;
        state.retries.get(identity).cloned().unwrap_or_default()
    }

    #[cfg(windows)]
    async fn record_clean_stat(&self, identity: &TargetIdentity, byte_len: u64, modified: Option<SystemTime>, digest: ContentDigest) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .last_clean_stat = Some((byte_len, modified, digest));
    }

    async fn invalidate_clean_stat(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.last_clean_stat = None;
        });
    }

    async fn clear_capture_retry(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.capture_attempt = 0;
            retry.capture_not_before = None;
            retry.waiting_for_writer = false;
        });
    }

    async fn clear_capture_wait(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.waiting_for_writer = false;
        });
    }

    #[cfg(windows)]
    async fn defer_capture(&self, identity: &TargetIdentity, error: &CaptureError) {
        let mut state = self.inner.state.lock().await;
        let retry = state.retries.entry(identity.clone()).or_default();
        retry.capture_attempt = retry.capture_attempt.saturating_add(1);
        retry.waiting_for_writer = true;
        let factor = 1_u32 << retry.capture_attempt.min(5) as u32;
        let delay = (CAPTURE_RETRY_INITIAL * factor).min(CAPTURE_RETRY_MAX);
        retry.capture_not_before = Some(std::time::Instant::now() + delay);
        warn!(
            "Protected capture is waiting to retry for target {}: {error}",
            identity.stable_hash()
        );
    }

    async fn defer_publication(&self, identity: &TargetIdentity, delay: Duration) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .publication_not_before = Some(std::time::Instant::now() + delay);
    }

    #[cfg(windows)]
    async fn abort_capture_after_error(&self, identity: &TargetIdentity, reservation_id: &str) -> Result<(), AutomaticRuntimeError> {
        if let Some(mut session) = self.load_session(identity).await {
            session.abort_capture();
            self.persist_session(&session).await?;
        }
        {
            let mut state = self.inner.state.lock().await;
            if state.accounting.reservations().any(|item| item.reservation_id == reservation_id) {
                state.accounting.release_reservation(reservation_id)?;
            }
        }
        self.persist_storage_accounting().await
    }

    async fn mark_inflight_uncertain_after_shutdown(&self) -> Result<(), AutomaticRuntimeError> {
        let identities = self.inner.state.lock().await.sessions.keys().cloned().collect::<Vec<_>>();
        for identity in identities {
            let mut session = match self.load_session(&identity).await {
                Some(session) => session,
                None => continue,
            };
            let save_ids = session
                .queue
                .entries()
                .iter()
                .filter_map(|entry| match &entry.delivery {
                    SnapshotDeliveryState::InFlight { attempt } => Some(attempt.save_id.clone()),
                    _ => None,
                })
                .collect::<Vec<_>>();
            for save_id in save_ids {
                session.mark_publication_uncertain(&save_id, epoch_seconds())?;
            }
            self.persist_session(&session).await?;
        }
        Ok(())
    }

    fn delete_authorized_snapshot_reconciliations(
        &self,
        reconciliation: &super::automatic::SnapshotReconciliationReport,
        sessions: &mut BTreeMap<TargetIdentity, TargetSession>,
    ) -> Result<(), AutomaticRuntimeError> {
        for item in reconciliation
            .snapshots
            .iter()
            .filter(|item| item.disposition == OrphanSnapshotDisposition::CleanupAuthorized)
        {
            let Some(session) = sessions.get_mut(&item.target_identity) else {
                continue;
            };
            delete_reconciled_snapshot(self.inner.store.layout(), session, item)?;
            if let Some(snapshot_id) = &item.snapshot_id {
                session.acknowledge_snapshot_cleanup(snapshot_id)?;
                self.inner.store.save(session)?;
            }
        }
        Ok(())
    }

    fn restore_or_scan_migration(&self) -> (MigrationJournal, Option<String>) {
        let path = self.migration_journal_path();
        if path.exists() {
            let Ok(bytes) = std::fs::read(&path) else {
                return (
                    MigrationJournal::default(),
                    Some(
                        "The legacy migration journal cannot be read. Legacy files remain unchanged and the migration scan is paused."
                            .to_string(),
                    ),
                );
            };
            let Ok(journal) = serde_json::from_slice::<MigrationJournal>(&bytes) else {
                return (
                    MigrationJournal::default(),
                    Some(
                        "The legacy migration journal is corrupt. Legacy files remain unchanged and the migration scan is paused."
                            .to_string(),
                    ),
                );
            };
            if journal.format_version != RUNTIME_FORMAT_VERSION || !journal.scan_complete {
                return (
                    MigrationJournal::default(),
                    Some(
                        "The legacy migration journal is incomplete or unsupported. Legacy files remain unchanged and the migration scan is paused."
                            .to_string(),
                    ),
                );
            }
            return (journal, None);
        }

        let mut journal = MigrationJournal::default();
        for root in super::automatic::legacy_operation_roots() {
            let batch = import_legacy_operation_sidecars(
                &root,
                LegacyImportLimits {
                    max_operation_directories: MAX_MIGRATIONS_PER_SCAN,
                    ..LegacyImportLimits::default()
                },
            );
            journal
                .records
                .extend(batch.operations.into_iter().map(MigrationRecord::from_import));
        }
        journal.scan_complete = true;
        if let Err(error) = atomic_write_json(&path, &journal) {
            warn!("Could not persist the one-time legacy migration scan: {error}");
            return (
                MigrationJournal::default(),
                Some(
                    "The legacy migration scan could not be persisted. Legacy files remain unchanged and the scan is paused; check Companion logs and retry from a writable app-data directory."
                        .to_string(),
                ),
            );
        }
        (journal, None)
    }

    fn migration_journal_path(&self) -> PathBuf {
        self.inner.store.layout().journals_root().join(MIGRATION_JOURNAL)
    }

    fn storage_ledger_path(&self) -> PathBuf {
        self.inner.store.layout().journals_root().join(STORAGE_LEDGER_JOURNAL)
    }

    fn enable_autostart_if_needed(&self, watching_sessions: usize) {
        #[cfg(desktop)]
        if watching_sessions > 0 {
            use tauri_plugin_autostart::ManagerExt;
            if let Err(error) = self.inner.app.autolaunch().enable() {
                warn!("Could not enable Companion autostart for restored watched sessions: {error}");
            }
        }
    }

    fn wake_worker(&self) {
        let _ = self.inner.wake.try_send(());
    }
}

struct ActiveWorkGuard<'a> {
    counter: &'a AtomicUsize,
}

impl<'a> ActiveWorkGuard<'a> {
    fn new(inner: &'a RuntimeInner) -> Self {
        inner.active_work.fetch_add(1, Ordering::AcqRel);
        Self {
            counter: &inner.active_work,
        }
    }
}

impl Drop for ActiveWorkGuard<'_> {
    fn drop(&mut self) {
        self.counter.fetch_sub(1, Ordering::AcqRel);
    }
}

fn load_or_create_device_id(layout: &AutomaticStorageLayout) -> Result<String, AutomaticRuntimeError> {
    let path = layout.journals_root().join(DEVICE_ID_JOURNAL);
    if path.exists() {
        let bytes = std::fs::read(&path)?;
        let journal: DeviceIdJournal = serde_json::from_slice(&bytes).map_err(|_| AutomaticRuntimeError::InvalidJournal)?;
        if journal.format_version != RUNTIME_FORMAT_VERSION || Uuid::parse_str(&journal.device_id).is_err() {
            return Err(AutomaticRuntimeError::InvalidJournal);
        }
        return Ok(journal.device_id);
    }
    let journal = DeviceIdJournal {
        format_version: RUNTIME_FORMAT_VERSION,
        device_id: Uuid::new_v4().to_string(),
    };
    atomic_write_json(&path, &journal)?;
    Ok(journal.device_id)
}

fn epoch_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn protected_grant_recovery_is_required(error: &AutomaticRuntimeError) -> bool {
    matches!(error, AutomaticRuntimeError::Credential(_))
}

fn decode_native_edit_routing_hints(uri_token: &str) -> Option<NativeEditRoutingHints> {
    const MAX_JWT_PAYLOAD_BYTES: usize = 64 * 1024;
    let mut segments = uri_token.split('.');
    let header = segments.next()?;
    let payload = segments.next()?;
    let signature = segments.next()?;
    if header.is_empty() || payload.is_empty() || signature.is_empty() || segments.next().is_some() || payload.len() > MAX_JWT_PAYLOAD_BYTES
    {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    if value.get("native_edit") != Some(&serde_json::Value::Bool(true))
        || value.get("contract").and_then(serde_json::Value::as_str) != Some("v1")
    {
        return None;
    }
    let account_id = value.get("uid").and_then(serde_json::Value::as_str)?;
    Uuid::parse_str(account_id).ok()?;
    let destination_revision = value
        .get("destination_revision")
        .and_then(serde_json::Value::as_u64)
        .filter(|revision| *revision > 0)?;
    Some(NativeEditRoutingHints {
        account_id: account_id.to_string(),
        destination_revision: destination_revision.to_string(),
    })
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RetainedGrantExchangeAction {
    ReuseAttachedGrant,
    ReplaceProtectedGrant,
}

#[cfg(any(windows, test))]
fn retained_grant_exchange_action(attached: bool) -> RetainedGrantExchangeAction {
    if attached {
        RetainedGrantExchangeAction::ReuseAttachedGrant
    } else {
        RetainedGrantExchangeAction::ReplaceProtectedGrant
    }
}

#[cfg(any(windows, test))]
fn orphan_grant_replacement_required(has_exact_session: bool) -> bool {
    !has_exact_session
}

#[cfg(any(windows, test))]
fn select_existing_session_for_route(
    sessions: &[TargetSession],
    normalized_server: &str,
    connection_id: &str,
    canonical_target: &str,
    routing_hints: &NativeEditRoutingHints,
) -> Result<Option<TargetSession>, AutomaticRuntimeError> {
    let candidates = sessions
        .iter()
        .filter(|session| {
            session_matches_normalized_server(session, normalized_server)
                && session.scope.connection_id == connection_id
                && session.scope.canonical_target == canonical_target
                && session.scope.account_scope == routing_hints.account_id
                && session.scope.destination_revision == routing_hints.destination_revision
                && matches!(session.lifecycle, TargetLifecycle::Active)
        })
        .cloned()
        .collect::<Vec<_>>();
    if candidates.len() > 1 {
        return Err(AutomaticRuntimeError::Rejected(
            "More than one retained destination revision matches this request. Refusing an ambiguous attached-grant lookup.".to_string(),
        ));
    }
    Ok(candidates.into_iter().next())
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RetainedSessionDisposition {
    ReuseExisting,
    OpenDistinctTarget,
}

#[cfg(any(windows, test))]
fn retained_session_disposition(
    existing: &TargetSession,
    verified_identity: &TargetIdentity,
    attached: bool,
) -> Result<RetainedSessionDisposition, AutomaticRuntimeError> {
    if &existing.identity == verified_identity {
        return Ok(RetainedSessionDisposition::ReuseExisting);
    }
    if attached {
        return Err(AutomaticRuntimeError::ContractMismatch(
            "attached grant identity does not match the exact protected local session",
        ));
    }
    Ok(RetainedSessionDisposition::OpenDistinctTarget)
}

fn session_matches_normalized_server(session: &TargetSession, normalized_server: &str) -> bool {
    [session.server_url.as_deref(), Some(session.scope.server_scope.as_str())]
        .into_iter()
        .flatten()
        .filter_map(normalize_server_url_for_scope_match)
        .any(|server| server == normalized_server)
}

fn normalize_server_url_for_scope_match(value: &str) -> Option<String> {
    let mut url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = url.path().trim_end_matches('/').to_string();
    url.set_path(&path);
    Some(url.as_str().trim_end_matches('/').to_string())
}

fn canonical_target_from_uri(path: &str) -> Result<String, AutomaticRuntimeError> {
    if path.starts_with("\\\\") || path.chars().any(|character| character.is_control()) {
        return Err(AutomaticRuntimeError::ContractMismatch(
            "URI target is not a safe SMB-relative path",
        ));
    }
    let normalized = path.replace('\\', "/");
    let segments = normalized.trim_matches('/').split('/').collect::<Vec<_>>();
    if segments.is_empty() || segments.iter().any(|segment| segment.is_empty() || matches!(*segment, "." | "..")) {
        return Err(AutomaticRuntimeError::ContractMismatch("URI target is not a canonical SMB path"));
    }
    Ok(segments.join("/"))
}

fn normalize_legacy_server(value: &str) -> Result<String, AutomaticRuntimeError> {
    let client = url::Url::parse(value)
        .map_err(|_| AutomaticRuntimeError::Rejected("A legacy server URL cannot be safely attached to V1".to_string()))?;
    if !matches!(client.scheme(), "http" | "https") || client.query().is_some() || client.fragment().is_some() {
        return Err(AutomaticRuntimeError::Rejected(
            "A legacy server URL cannot be safely attached to V1".to_string(),
        ));
    }
    Ok(client.as_str().trim_end_matches('/').to_string())
}

fn safe_existing_legacy_path(path: &Path) -> Result<bool, AutomaticRuntimeError> {
    if !path.is_absolute() {
        return Ok(false);
    }
    let mut current = PathBuf::new();
    for component in path.components() {
        current.push(component.as_os_str());
        if current.exists() {
            let metadata = std::fs::symlink_metadata(&current)?;
            if metadata.file_type().is_symlink() {
                return Ok(false);
            }
        }
    }
    Ok(std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file()))
}

#[cfg(windows)]
#[derive(Clone, Debug)]
struct ProtectedCapturePaths {
    workspace: PathBuf,
    selected: PathBuf,
    staging: PathBuf,
}

#[cfg(windows)]
fn capture_paths_for_working_copy(
    layout: &AutomaticStorageLayout,
    location: &WorkingCopyLocation,
    selected_path: &Path,
    staging_directory: &Path,
) -> Result<ProtectedCapturePaths, AutomaticRuntimeError> {
    let workspace = match location {
        WorkingCopyLocation::Managed => layout.root().to_path_buf(),
        WorkingCopyLocation::AdoptedLegacy { .. } => {
            let selected_root = windows_volume_root(selected_path)
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The adopted path has no verifiable Windows volume root".to_string()))?;
            let staging_root = windows_volume_root(staging_directory).ok_or_else(|| {
                AutomaticRuntimeError::Rejected("The automatic staging path has no verifiable Windows volume root".to_string())
            })?;
            if !selected_root
                .to_string_lossy()
                .eq_ignore_ascii_case(&staging_root.to_string_lossy())
            {
                return Err(AutomaticRuntimeError::Rejected(
                    "The adopted working copy and automatic snapshot area are on different volumes".to_string(),
                ));
            }
            selected_root
        }
    };
    let selected = selected_path.strip_prefix(&workspace).map_err(|_| {
        AutomaticRuntimeError::Rejected("The selected path cannot be safely related to its protection workspace".to_string())
    })?;
    let staging = staging_directory.strip_prefix(&workspace).map_err(|_| {
        AutomaticRuntimeError::Rejected("The staging path cannot be safely related to its protection workspace".to_string())
    })?;
    if selected.as_os_str().is_empty() || staging.as_os_str().is_empty() {
        return Err(AutomaticRuntimeError::Rejected(
            "Protected capture paths must be ordinary relative paths".to_string(),
        ));
    }
    Ok(ProtectedCapturePaths {
        workspace,
        selected: selected.to_path_buf(),
        staging: staging.to_path_buf(),
    })
}

#[cfg(windows)]
fn windows_volume_root(path: &Path) -> Option<PathBuf> {
    use std::path::Component;

    let mut root = PathBuf::new();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => root.push(prefix.as_os_str()),
            Component::RootDir => {
                root.push(Path::new(std::path::MAIN_SEPARATOR_STR));
                return Some(root);
            }
            _ => return None,
        }
    }
    None
}

async fn observe_working_file(path: Option<&Path>) -> Result<Option<WorkingFileObservation>, AutomaticRuntimeError> {
    let Some(path) = path else {
        return Ok(None);
    };
    match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
            let (digest, byte_length) = digest_file_bounded(path, MAX_CAPTURE_BYTES)?;
            Ok(Some(WorkingFileObservation {
                content_digest: digest,
                byte_length,
                observed_at_epoch_seconds: epoch_seconds(),
            }))
        }
        Ok(_) => Ok(None),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn present_snapshot_ids(layout: &AutomaticStorageLayout, session: &TargetSession) -> BTreeSet<String> {
    let Ok(directory) = layout.target_snapshot_directory(&session.identity) else {
        return BTreeSet::new();
    };
    let Ok(entries) = std::fs::read_dir(directory) else {
        return BTreeSet::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            session
                .queue
                .entries()
                .iter()
                .find(|queued| queued.snapshot.relative_filename == name)
                .map(|queued| queued.snapshot.snapshot_id.clone())
                .or_else(|| {
                    session
                        .pending_snapshot_cleanup
                        .iter()
                        .find(|cleanup| cleanup.snapshot.relative_filename == name)
                        .map(|cleanup| cleanup.snapshot.snapshot_id.clone())
                })
        })
        .collect()
}

fn inspect_session_health(session: TargetSession, path: Option<PathBuf>, check_application_use: bool) -> AutomaticSessionHealth {
    let Some(path) = path else {
        return AutomaticSessionHealth {
            local_safety: AutomaticLocalSafety::Unavailable,
            app_use: AutomaticApplicationUse::Unavailable,
        };
    };

    let app_use = if check_application_use {
        match restart_manager::query_using_applications(std::slice::from_ref(&path)) {
            Ok(applications) => {
                let names = applications
                    .into_iter()
                    .map(|application| application.display_name().to_string())
                    .collect::<Vec<_>>();
                if names.is_empty() {
                    AutomaticApplicationUse::None
                } else {
                    AutomaticApplicationUse::InUse(names)
                }
            }
            Err(_) => AutomaticApplicationUse::Unavailable,
        }
    } else {
        AutomaticApplicationUse::Unavailable
    };

    let metadata = match std::fs::symlink_metadata(&path) {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => metadata,
        _ => {
            return AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::Unavailable,
                app_use,
            };
        }
    };
    let observation = match digest_file_bounded(&path, MAX_CAPTURE_BYTES) {
        Ok((content_digest, byte_length)) => WorkingFileObservation {
            content_digest,
            byte_length,
            observed_at_epoch_seconds: epoch_seconds(),
        },
        Err(_) => {
            return AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::Unavailable,
                app_use,
            };
        }
    };
    if observation.byte_length != metadata.len() {
        return AutomaticSessionHealth {
            local_safety: AutomaticLocalSafety::Unavailable,
            app_use,
        };
    }

    let check = RemovalCheck {
        working_file: Some(observation),
        file_identity_verified: safe_existing_legacy_path(&path).unwrap_or(false),
        app_in_use: Some(false),
    };
    let local_safety = match session.removal_eligibility(&check) {
        RemovalEligibility::Eligible => AutomaticLocalSafety::VerifiedSafe,
        RemovalEligibility::Blocked(blockers) if blockers.len() == 1 && blockers.first() == Some(&RemovalBlocker::Watching) => {
            AutomaticLocalSafety::VerifiedSafe
        }
        RemovalEligibility::Blocked(_) => AutomaticLocalSafety::Unverified,
    };

    AutomaticSessionHealth { local_safety, app_use }
}

fn bounded_file_names(directory: &Path, limit: usize) -> Result<Vec<String>, AutomaticRuntimeError> {
    let entries = std::fs::read_dir(directory)?;
    let mut names = Vec::new();
    for entry in entries.take(limit + 1) {
        let entry = entry?;
        if names.len() == limit {
            return Err(AutomaticRuntimeError::Rejected(
                "The private target directory contains too many sibling files to resolve a safe basename".to_string(),
            ));
        }
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

fn directory_has_files(directory: &Path) -> Result<bool, AutomaticRuntimeError> {
    Ok(std::fs::read_dir(directory)?.flatten().take(1).next().is_some())
}

fn storage_limit_message(error: &AutomaticSyncError) -> String {
    match error {
        AutomaticSyncError::StorageLimit("configured budget") => {
            "Not enough automatic native-edit budget is available. Reclaim removable copies in Companion storage management and retry."
                .to_string()
        }
        AutomaticSyncError::StorageLimit("actual free space") => {
            "Not enough free space is available on the Companion data volume. Free disk space and retry.".to_string()
        }
        AutomaticSyncError::StorageLimit(reason) => {
            format!("Automatic native-edit storage cannot admit this copy because of {reason}. Free storage and retry.")
        }
        _ => "Automatic native-edit storage reservation failed. Review storage and retry.".to_string(),
    }
}

fn storage_reservation_error(error: AutomaticSyncError) -> AutomaticRuntimeError {
    AutomaticRuntimeError::Rejected(storage_limit_message(&error))
}

fn safe_runtime_error_message(error: &AutomaticRuntimeError) -> String {
    match error {
        AutomaticRuntimeError::Io(_) | AutomaticRuntimeError::Domain(AutomaticSyncError::Io { .. }) => {
            "filesystem recovery failed; inspect Companion logs for the private storage path".to_string()
        }
        AutomaticRuntimeError::Credential(_) => "the protected grant could not be recovered".to_string(),
        AutomaticRuntimeError::Capture(_) => "protected capture could not complete".to_string(),
        AutomaticRuntimeError::Client(inner) => match inner {
            NativeEditClientError::LocalIo { .. } => "a native-edit file operation failed".to_string(),
            other => other.to_string(),
        },
        other => other.to_string(),
    }
}

#[cfg(any(windows, test))]
fn classify_local_only_receipt(state: NativeEditSaveState, certainty: NativeEditPublicationCertainty) -> LocalOnlyReceiptOutcome {
    match (state, certainty) {
        (NativeEditSaveState::Published, NativeEditPublicationCertainty::Published) => LocalOnlyReceiptOutcome::Published,
        (NativeEditSaveState::Failed, NativeEditPublicationCertainty::Failed) => LocalOnlyReceiptOutcome::Failed,
        _ => LocalOnlyReceiptOutcome::Unknown,
    }
}

fn working_storage_entry_id(identity: &TargetIdentity) -> String {
    format!("working:{}", identity.stable_hash())
}

fn snapshot_storage_entry_id(identity: &TargetIdentity, snapshot_id: &str) -> String {
    format!("snapshot:{}:{snapshot_id}", identity.stable_hash())
}

fn storage_summary(usage: &StorageUsage, budget_bytes: u64) -> AutomaticStorageSummary {
    AutomaticStorageSummary {
        budget_bytes,
        retained_working_files: usage.retained_working_files,
        siblings: usage.siblings,
        snapshots: usage.snapshots,
        partial_transfers: usage.partial_transfers,
        outstanding_reservations: usage.outstanding_reservations,
        total_charged: usage.total_charged,
        shared_capture_allowance: usage.shared_capture_allowance,
    }
}

fn session_view(layout: &AutomaticStorageLayout, session: &TargetSession, waiting_for_writer: bool) -> AutomaticSessionView {
    let path = match &session.working_copy_location {
        WorkingCopyLocation::Managed => layout.managed_working_file_path(&session.identity, &session.local_name).ok(),
        WorkingCopyLocation::AdoptedLegacy { absolute_path } => Some(absolute_path.clone()),
    };
    AutomaticSessionView {
        session_id: session.identity.stable_hash().to_string(),
        account_id: session.scope.account_scope.clone(),
        server_scope: session.scope.server_scope.clone(),
        server_url: session.server_url.clone().unwrap_or_default(),
        connection_id: session.scope.connection_id.clone(),
        original_name: session.original_name.clone(),
        local_name: session.local_name.clone(),
        local_name_adjusted: session.local_name_changed,
        observation: session.observation,
        sync_phase: session.sync_phase,
        lifecycle: session.lifecycle.clone(),
        state_changed_at_epoch_seconds: session.state_changed_at_epoch_seconds,
        pending_snapshots: session.queue.entries().len(),
        has_pending_capture: session.pending_capture.is_some(),
        has_uncertain_publication: session.uncertain_save.is_some(),
        has_local_only_pause: session.local_only_pause.is_some(),
        needs_attention: session.attention.as_ref().map(|attention| attention.reason.clone()),
        waiting_for_writer,
        has_confirmed_save: session.last_confirmed_save_at_epoch_seconds.is_some(),
        size_bytes: path.and_then(|path| std::fs::metadata(path).ok().map(|metadata| metadata.len())),
    }
}

#[cfg(windows)]
fn is_confirmed_non_uncertain_error(error: &NativeEditClientError) -> bool {
    matches!(
        error,
        NativeEditClientError::UnsupportedOrUpgrade { .. }
            | NativeEditClientError::AuthorizationExpiredOrRevoked { .. }
            | NativeEditClientError::LockConflictOrLost { .. }
            | NativeEditClientError::DestinationChanged { .. }
            | NativeEditClientError::AccessRevoked { .. }
            | NativeEditClientError::ContentConflict { .. }
            | NativeEditClientError::UnsupportedSmbPublication { .. }
            | NativeEditClientError::BodyVerificationFailure { .. }
            | NativeEditClientError::BackendRejected { .. }
            | NativeEditClientError::RetryablePreDispatch { .. }
            | NativeEditClientError::ProxyAuthenticationRequired { .. }
    )
}

#[cfg(windows)]
fn attention_for_client_error(error: &NativeEditClientError) -> AttentionReason {
    match error {
        NativeEditClientError::AccessRevoked { .. } => AttentionReason::WriteAccessRevoked,
        NativeEditClientError::AuthorizationExpiredOrRevoked { .. }
        | NativeEditClientError::ProxyAuthenticationRequired { .. } => AttentionReason::AuthorizationRecoveryRequired,
        NativeEditClientError::DestinationChanged { .. } => AttentionReason::DestinationRevisionChanged,
        NativeEditClientError::ContentConflict { .. } => AttentionReason::ContentConflict,
        _ => AttentionReason::RemoteStateUnverified,
    }
}

#[cfg(windows)]
fn attention_for_failure_code(code: Option<&str>) -> AttentionReason {
    match code {
        Some("file_access_denied" | "smb_access_failure") => AttentionReason::WriteAccessRevoked,
        Some("destination_revision_mismatch") => AttentionReason::DestinationRevisionChanged,
        Some("grant_invalid" | "grant_revoked" | "server_scope_mismatch") => AttentionReason::AuthorizationRecoveryRequired,
        Some("content_conflict" | "reconciliation_stale" | "reconciliation_mismatch") => AttentionReason::ContentConflict,
        _ => AttentionReason::RemoteStateUnverified,
    }
}

#[cfg(windows)]
fn remove_capture_partial(path: &Path) {
    if let Err(error) = remove_immutable_file(path) {
        warn!("Could not remove a native-edit partial from private storage: {error}");
    }
}

async fn sync_parent_directory(path: &Path) -> Result<(), AutomaticRuntimeError> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let parent = path
            .parent()
            .ok_or_else(|| AutomaticRuntimeError::Rejected("A durable file has no parent directory".to_string()))?;
        tokio::task::block_in_place(|| {
            let file = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_DIRECTORY)
                .open(parent)?;
            file.sync_all()
        })?;
    }
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

fn reconcile_startup_session(
    session: &mut TargetSession,
    observation: Result<Option<WorkingFileObservation>, AutomaticRuntimeError>,
    present_snapshot_ids: &BTreeSet<String>,
    now: u64,
) -> (super::automatic::RestartReconciliation, Option<String>) {
    let (observation, failure) = match observation {
        Ok(observation) => (observation, None),
        Err(error) => {
            session.attention = Some(AttentionState {
                reason: AttentionReason::WorkingFileUnreadable,
                snapshot_id: None,
                detected_at_epoch_seconds: now,
            });
            session.sync_phase = SyncPhase::NeedsAttention;
            session.state_changed_at_epoch_seconds = now;
            (None, Some(safe_runtime_error_message(&error)))
        }
    };
    let reconciliation = session.reconcile_after_restart(observation.as_ref(), present_snapshot_ids, now);
    if failure.is_some() {
        session.attention = Some(AttentionState {
            reason: AttentionReason::WorkingFileUnreadable,
            snapshot_id: None,
            detected_at_epoch_seconds: now,
        });
        session.sync_phase = SyncPhase::NeedsAttention;
        session.state_changed_at_epoch_seconds = now;
    }
    (reconciliation, failure)
}

fn reconcile_completed_migration_adoptions(migrations: &mut MigrationJournal, sessions: &BTreeMap<TargetIdentity, TargetSession>) -> usize {
    let mut reconciled = 0;
    for record in &mut migrations.records {
        if record.state != MigrationState::NeedsRecovery {
            continue;
        }
        let expected_target = canonical_target_from_uri(&record.canonical_target).ok();
        let expected_server = normalize_legacy_server(&record.server_scope).ok();
        let matches = sessions.values().filter(|session| {
            let WorkingCopyLocation::AdoptedLegacy { absolute_path } = &session.working_copy_location else {
                return false;
            };
            absolute_path == &record.local_working_path
                && session.scope.connection_id == record.connection_id
                && expected_target.as_deref() == Some(session.scope.canonical_target.as_str())
                && expected_server.as_deref().is_some_and(|server| {
                    session.server_url.as_deref().is_some_and(|stored| stored == server)
                        || normalize_server_url_for_scope_match(&session.scope.server_scope).as_deref() == Some(server)
                })
        });
        let candidates = matches.cloned().collect::<Vec<_>>();
        let [session] = candidates.as_slice() else {
            continue;
        };
        record.state = MigrationState::Adopted;
        record.adopted_session_id = Some(session.identity.stable_hash().to_string());
        record.reason =
            "The existing adopted-legacy target journal was found during startup reconciliation; the legacy path remains unchanged."
                .to_string();
        reconciled += 1;
    }
    reconciled
}

#[cfg(windows)]
fn available_volume_space(path: &Path) -> Result<u64, AutomaticRuntimeError> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let mut wide: Vec<u16> = path.as_os_str().encode_wide().collect();
    wide.push(0);
    let mut available = 0_u64;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut available), None, None) }
        .map_err(|error| std::io::Error::from_raw_os_error((error.code().0 as u32 & 0xffff) as i32))?;
    Ok(available)
}

#[cfg(unix)]
fn available_volume_space(path: &Path) -> Result<u64, AutomaticRuntimeError> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let path = CString::new(path.as_os_str().as_bytes())
        .map_err(|_| AutomaticRuntimeError::Rejected("The data volume path contains a null byte".to_string()))?;
    let mut stats: libc::statvfs = unsafe { std::mem::zeroed() };
    let result = unsafe { libc::statvfs(path.as_ptr(), &mut stats) };
    if result != 0 {
        return Err(std::io::Error::last_os_error().into());
    }
    Ok(stats.f_bavail.saturating_mul(stats.f_frsize as u64))
}

#[cfg(all(not(windows), not(unix)))]
fn available_volume_space(_path: &Path) -> Result<u64, AutomaticRuntimeError> {
    Err(AutomaticRuntimeError::Rejected(
        "Actual free-space verification is unavailable on this platform".to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::classify_local_only_receipt;
    use super::*;
    use crate::sync::automatic::LocalOnlyReceiptOutcome;
    use crate::sync::native_edit_client::NativeEditGrantExchangeRequest;
    use crate::sync::native_edit_client::{NativeEditPublicationCertainty, NativeEditSaveState};

    fn test_grant(label: &str) -> GrantMetadataReference {
        GrantMetadataReference::new(
            format!("{label}-grant"),
            ProtectedSecretEnvelope::new(format!("{label}-envelope"), vec![1, 2, 3]).unwrap(),
        )
        .unwrap()
    }

    fn test_retained_session(account_id: &str, server: &str, revision: u64) -> TargetSession {
        let scope = VerifiedTargetScope::new(
            account_id,
            server,
            revision.to_string(),
            "00000000-0000-0000-0000-000000000003",
            "docs/report.docx",
        )
        .unwrap();
        let mut session = TargetSession::new(
            scope,
            "report.docx",
            "report.docx",
            ContentDigest::from_bytes(b"baseline"),
            test_grant(&revision.to_string()),
        )
        .unwrap();
        session.server_url = Some(server.to_string());
        session.backend_server_scope = Some("backend-scope".to_string());
        session
    }

    fn routing_token(account_id: &str, revision: u64) -> String {
        let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&serde_json::json!({
                "native_edit": true,
                "contract": "v1",
                "uid": account_id,
                "destination_revision": revision
            }))
            .unwrap(),
        );
        format!("e30.{payload}.signature")
    }

    #[test]
    fn canonicalizes_uri_target_without_silent_traversal() {
        assert_eq!(canonical_target_from_uri("/docs/report.docx").unwrap(), "docs/report.docx");
        assert!(canonical_target_from_uri("/docs/../report.docx").is_err());
    }

    #[test]
    fn storage_errors_are_actionable() {
        assert!(storage_limit_message(&AutomaticSyncError::StorageLimit("configured budget")).contains("budget"));
        assert!(storage_limit_message(&AutomaticSyncError::StorageLimit("actual free space")).contains("free space"));
    }

    #[test]
    fn snapshot_storage_ids_are_target_scoped() {
        let identity = VerifiedTargetScope::new("account", "server", "1", "connection", "docs/report.docx")
            .unwrap()
            .identity()
            .unwrap();
        assert_ne!(
            snapshot_storage_entry_id(&identity, "one"),
            snapshot_storage_entry_id(&identity, "two")
        );
    }

    #[test]
    fn retry_backoff_is_bounded() {
        let mut retry = RetryState::default();
        for _ in 0..10 {
            retry.capture_attempt = retry.capture_attempt.saturating_add(1);
        }
        let factor = 1_u32 << retry.capture_attempt.min(5) as u32;
        assert_eq!((CAPTURE_RETRY_INITIAL * factor).min(CAPTURE_RETRY_MAX), CAPTURE_RETRY_MAX);
    }

    #[test]
    fn only_terminal_local_only_receipts_authorize_resume() {
        assert_eq!(
            classify_local_only_receipt(NativeEditSaveState::Published, NativeEditPublicationCertainty::Published,),
            LocalOnlyReceiptOutcome::Published
        );
        assert_eq!(
            classify_local_only_receipt(NativeEditSaveState::Failed, NativeEditPublicationCertainty::Failed,),
            LocalOnlyReceiptOutcome::Failed
        );
        for (state, certainty) in [
            (NativeEditSaveState::Uncertain, NativeEditPublicationCertainty::Unknown),
            (NativeEditSaveState::Ready, NativeEditPublicationCertainty::NotDispatched),
            (NativeEditSaveState::Streaming, NativeEditPublicationCertainty::NotDispatched),
        ] {
            assert_eq!(classify_local_only_receipt(state, certainty), LocalOnlyReceiptOutcome::Unknown);
        }
    }

    #[test]
    fn unreadable_dpapi_grant_requests_targeted_replacement() {
        let error = AutomaticRuntimeError::Credential(dpapi::DpapiError::UnprotectFailed { code: 13 });
        assert!(protected_grant_recovery_is_required(&error));
        assert!(!protected_grant_recovery_is_required(&AutomaticRuntimeError::Rejected(
            "not a DPAPI failure".to_string()
        )));
    }

    #[test]
    fn server_revoked_grant_reopens_by_replacing_only_the_retained_token() {
        assert_eq!(
            retained_grant_exchange_action(false),
            RetainedGrantExchangeAction::ReplaceProtectedGrant
        );
        assert_eq!(
            retained_grant_exchange_action(true),
            RetainedGrantExchangeAction::ReuseAttachedGrant
        );
    }

    #[test]
    fn orphan_first_open_replaces_unavailable_server_grant() {
        let mut request = NativeEditGrantExchangeRequest::for_current_companion("opaque-uri-token", "windows-device-01").unwrap();
        assert!(!request.replace_unavailable_grant());
        if orphan_grant_replacement_required(false) {
            request.set_replace_unavailable_grant(true);
        }
        assert!(request.replace_unavailable_grant());
        assert!(!orphan_grant_replacement_required(true));
    }

    #[test]
    fn changed_destination_hints_select_only_the_verified_new_target() {
        let server = "https://sambee.example.com";
        let old_account = "00000000-0000-0000-0000-000000000001";
        let new_account = "00000000-0000-0000-0000-000000000002";
        let old = test_retained_session(old_account, server, 1);
        let current = test_retained_session(new_account, server, 2);
        let old_before = old.clone();
        let token = routing_token(new_account, 2);
        let hints = decode_native_edit_routing_hints(&token).unwrap();

        let selected = select_existing_session_for_route(
            &[old.clone(), current.clone()],
            server,
            "00000000-0000-0000-0000-000000000003",
            "docs/report.docx",
            &hints,
        )
        .unwrap()
        .unwrap();
        assert_eq!(selected.identity, current.identity);
        assert_eq!(
            retained_session_disposition(&old, &current.identity, false).unwrap(),
            RetainedSessionDisposition::OpenDistinctTarget
        );
        assert!(retained_session_disposition(&old, &current.identity, true).is_err());
        assert_eq!(old, old_before);
    }

    #[test]
    fn malformed_untrusted_routing_hints_never_select_a_session() {
        assert!(decode_native_edit_routing_hints("not-a-jwt").is_none());
        let token = routing_token("00000000-0000-0000-0000-000000000001", 1).replacen("signature", "", 1);
        assert!(decode_native_edit_routing_hints(&token).is_none());
    }

    #[test]
    fn startup_observation_failure_isolated_to_one_session() {
        let mut unreadable = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        let mut readable = test_retained_session("00000000-0000-0000-0000-000000000002", "https://sambee.example.com", 1);
        let present = BTreeSet::new();
        let (_, failure) = reconcile_startup_session(
            &mut unreadable,
            Err(AutomaticRuntimeError::Domain(AutomaticSyncError::StorageLimit(
                "legacy import size limit",
            ))),
            &present,
            10,
        );
        let readable_observation = WorkingFileObservation {
            content_digest: readable.baseline_digest.clone().unwrap(),
            byte_length: 8,
            observed_at_epoch_seconds: 10,
        };
        let (_, second_failure) = reconcile_startup_session(&mut readable, Ok(Some(readable_observation)), &present, 10);

        assert!(failure.is_some());
        assert_eq!(
            unreadable.attention.as_ref().map(|attention| attention.reason.clone()),
            Some(AttentionReason::WorkingFileUnreadable)
        );
        assert_eq!(unreadable.sync_phase, SyncPhase::NeedsAttention);
        assert!(second_failure.is_none());
        assert!(readable.attention.is_none());
        assert_eq!(readable.sync_phase, SyncPhase::Idle);
    }

    #[test]
    fn startup_reconciles_session_before_migration_marker_after_crash() {
        let old_path = PathBuf::from("/private/legacy/report-copy.docx");
        let imported = LegacyOperationImport {
            source_sidecar: old_path.parent().unwrap().join("operation.json"),
            legacy_operation_reference: Some("legacy-operation".to_string()),
            server_scope: "https://sambee.example.com".to_string(),
            connection_id: "00000000-0000-0000-0000-000000000003".to_string(),
            canonical_target: "docs/report.docx".to_string(),
            local_working_path: old_path,
            original_name: "report.docx".to_string(),
            local_name: "report-copy.docx".to_string(),
            had_legacy_lock_context: true,
            local_digest: Some(ContentDigest::from_bytes(b"legacy")),
            local_byte_length: Some(6),
        };
        let adopted = imported
            .attach_verified("00000000-0000-0000-0000-000000000001", "1", test_grant("migration"), 10)
            .unwrap();
        let mut journal = MigrationJournal {
            format_version: RUNTIME_FORMAT_VERSION,
            scan_complete: true,
            records: vec![MigrationRecord::from_import(imported)],
        };
        let sessions = BTreeMap::from([(adopted.identity.clone(), adopted.clone())]);

        assert_eq!(journal.records[0].state, MigrationState::NeedsRecovery);
        assert_eq!(reconcile_completed_migration_adoptions(&mut journal, &sessions), 1);
        assert_eq!(journal.records[0].state, MigrationState::Adopted);
        assert_eq!(
            journal.records[0].adopted_session_id.as_deref(),
            Some(adopted.identity.stable_hash())
        );
        assert_eq!(reconcile_completed_migration_adoptions(&mut journal, &sessions), 0);
    }

    #[tokio::test]
    async fn stop_fence_keeps_inflight_state_in_domain() {
        let scope = VerifiedTargetScope::new("account", "server", "1", "connection", "report.docx").unwrap();
        let grant = GrantMetadataReference::new("grant", ProtectedSecretEnvelope::new("envelope", vec![1]).unwrap()).unwrap();
        let mut session = TargetSession::new(scope, "report.docx", "report.docx", ContentDigest::from_bytes(b"baseline"), grant).unwrap();
        session.begin_capture("reservation", 1).unwrap();
        session
            .complete_capture(SnapshotRecord::new(1, ContentDigest::from_bytes(b"edited"), 6, 1).unwrap(), 1)
            .unwrap();
        session.begin_publication(PublicationAttempt::new("save", "1", 2).unwrap()).unwrap();
        session.stop_watching().unwrap();
        assert!(session.queue.in_flight_save().is_some());
        assert_eq!(session.observation, ObservationState::NotWatching);
    }
}
