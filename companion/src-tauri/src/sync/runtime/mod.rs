//! Runtime for persistent automatic SMB native editing.
//!
//! The domain model lives in [`super::automatic`]. This module owns the
//! bounded observer, capture and publication workers, protected grant storage,
//! startup restoration, and shutdown coordination.

mod accounting;
#[cfg(any(windows, test))]
mod capture_recovery;
mod migration;
mod open;
mod recovery;
mod worker;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use log::warn;
use notify::RecommendedWatcher;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};
use thiserror::Error;
use tokio::sync::{mpsc, Mutex, Notify, Semaphore};
use uuid::Uuid;

use super::automatic::{
    atomic_write_json, digest_file_bounded, reconcile_snapshot_files, AttentionReason, AutomaticStorageLayout, AutomaticSyncError,
    AutomaticTargetStore, ContentDigest, ObservationState, PublicationAttemptKind, RemovalBlocker, RemovalCheck, RemovalEligibility,
    SnapshotDeliveryState, StorageAccounting, SyncPhase, TargetIdentity, TargetLifecycle, TargetSession, WorkingCopyLocation,
    WorkingFileObservation,
};
#[cfg(any(windows, test))]
use super::automatic::{SnapshotRecord, StorageEntryKind};
use super::native_edit_client::NativeEditClientError;
#[cfg(windows)]
use super::native_edit_client::{NativeEditClient, NativeEditGrantContext, NativeEditId, NativeEditLockContext, NativeEditSecret};
use crate::http_client::SambeeHttpClientStore;
#[cfg(windows)]
use crate::native_edit_safety::safe_removal::SafeRemovalError;
use crate::native_edit_safety::{dpapi, protected_capture::CaptureError, restart_manager};

pub(super) const DEVICE_ID_JOURNAL: &str = "device-id.json";
pub(super) const STORAGE_LEDGER_JOURNAL: &str = "storage-accounting.json";
pub(super) const MIGRATION_JOURNAL: &str = "legacy-migration-v1.json";
pub(super) const RUNTIME_FORMAT_VERSION: u16 = 1;
pub(super) const DEFAULT_STORAGE_BUDGET_BYTES: u64 = 32 * 1024 * 1024 * 1024;
const MAX_ARCHIVED_SESSIONS: usize = 256;
const MAX_FILES_PER_RECONCILE: usize = 16_384;
pub(super) const MAX_MIGRATIONS_PER_SCAN: usize = 128;
pub(super) const MAX_WORK_TARGETS_PER_CYCLE: usize = 16;
pub(super) const MAX_CAPTURE_BYTES: u64 = 16 * 1024 * 1024 * 1024;
const OBSERVER_WAKE_CAPACITY: usize = 32;
pub(super) const OBSERVER_DEBOUNCE: Duration = Duration::from_millis(350);
pub(super) const PERIODIC_RECONCILE_INTERVAL: Duration = Duration::from_secs(5);
const MAX_SHUTDOWN_SETTLE: Duration = Duration::from_secs(10);
const SHUTDOWN_POLL_INTERVAL: Duration = Duration::from_millis(50);
pub(super) const MAX_CONCURRENT_PUBLICATIONS: usize = 4;
pub(super) const CAPTURE_RETRY_INITIAL: Duration = Duration::from_millis(500);
pub(super) const CAPTURE_RETRY_MAX: Duration = Duration::from_secs(15);
#[cfg(windows)]
pub(super) const STORAGE_RETRY_INITIAL: Duration = Duration::from_secs(5);
#[cfg(windows)]
pub(super) const STORAGE_RETRY_MAX: Duration = Duration::from_secs(60);
#[cfg(windows)]
pub(super) const HEARTBEAT_INTERVAL_SECONDS: u64 = 30;

/// Runtime setup, startup, network, or filesystem failure.
#[derive(Debug, Error)]
pub enum AutomaticRuntimeError {
    #[cfg_attr(windows, allow(dead_code))]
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
    #[error("Protected local-file removal did not complete: {0}")]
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
    pub conflict_snapshot_bytes: u64,
    pub confirmed_conflict_copy_digest: Option<String>,
    pub confirmed_conflict_copy_path: Option<String>,
}

/// Read-only health projection for one retained session.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutomaticSessionHealth {
    pub local_safety: AutomaticLocalSafety,
    pub app_use: AutomaticApplicationUse,
    pub discard_review: Option<super::automatic::DiscardReview>,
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
    pub conflict_copy_confirmed: bool,
    pub confirmed_conflict_copy_path: Option<String>,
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
    pub budget_bytes: Option<u64>,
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
    pub local_safety: AutomaticLocalSafety,
    pub discard_review: Option<super::automatic::DiscardReview>,
    pub file_version: Option<String>,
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

#[derive(Clone, Default)]
struct RetryState {
    capture_attempt: u8,
    capture_not_before: Option<std::time::Instant>,
    storage_backoff_attempt: u8,
    publication_not_before: Option<std::time::Instant>,
    waiting_for_writer: bool,
    #[cfg_attr(not(windows), allow(dead_code))]
    last_clean_stat: Option<(u64, Option<SystemTime>, ContentDigest)>,
    health_observation: Option<CachedWorkingObservation>,
}

struct RuntimeState {
    sessions: BTreeMap<TargetIdentity, TargetSession>,
    blocked_journals: BTreeSet<TargetIdentity>,
    accounting: StorageAccounting,
    migrations: migration::MigrationJournal,
    retries: BTreeMap<TargetIdentity, RetryState>,
    scan_cursor: usize,
    recovery_issues: usize,
    migration_issue: Option<String>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            sessions: BTreeMap::new(),
            blocked_journals: BTreeSet::new(),
            accounting: StorageAccounting::new(DEFAULT_STORAGE_BUDGET_BYTES),
            migrations: migration::MigrationJournal::default(),
            retries: BTreeMap::new(),
            scan_cursor: 0,
            recovery_issues: 0,
            migration_issue: None,
        }
    }

    #[cfg(any(windows, test))]
    fn commit_reserved_session(
        &mut self,
        store: &AutomaticTargetStore,
        session: &TargetSession,
        reservation_id: &str,
        entry_id: String,
        committed_bytes: u64,
        kind: StorageEntryKind,
    ) -> Result<(), AutomaticRuntimeError> {
        self.require_reconciled_target(&session.identity)?;
        let previous_accounting = self.accounting.clone();
        self.accounting
            .commit_reservation(reservation_id, entry_id, committed_bytes, kind)?;
        if let Err(error) = store.save(session) {
            self.accounting = previous_accounting;
            return Err(error.into());
        }
        self.sessions.insert(session.identity.clone(), session.clone());
        Ok(())
    }

    #[cfg(any(windows, test))]
    fn commit_captured_snapshot(
        &mut self,
        store: &AutomaticTargetStore,
        identity: &TargetIdentity,
        snapshot: SnapshotRecord,
    ) -> Result<(), AutomaticRuntimeError> {
        self.require_reconciled_target(identity)?;
        let mut session = self
            .sessions
            .get(identity)
            .ok_or(AutomaticSyncError::MissingRecord("target journal"))?
            .clone();
        let reservation_id = session
            .pending_capture
            .as_ref()
            .ok_or(AutomaticSyncError::MissingRecord("pending capture"))?
            .reservation_id
            .clone();
        let entry_id = accounting::snapshot_storage_entry_id(identity, &snapshot.relative_filename);
        let byte_length = snapshot.byte_length;
        session.complete_capture(snapshot, epoch_seconds())?;
        if !self.accounting.reservations().any(|entry| entry.reservation_id == reservation_id) {
            // Restart already counted these bytes. Adopt the verified file without reserving them again.
            store.save(&session)?;
            self.sessions.insert(identity.clone(), session);
            return Ok(());
        }
        self.commit_reserved_session(store, &session, &reservation_id, entry_id, byte_length, StorageEntryKind::Snapshot)
    }

    fn require_reconciled_target(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        if self.blocked_journals.contains(identity) {
            return Err(AutomaticRuntimeError::Rejected(
                "Companion could not recover this local edit. Check local storage access and restart Companion. No edit was removed."
                    .into(),
            ));
        }
        Ok(())
    }

    fn restore_reconciled_session(
        &mut self,
        store: &AutomaticTargetStore,
        original: TargetSession,
        reconciled: TargetSession,
    ) -> Result<(), AutomaticRuntimeError> {
        if original != reconciled {
            if let Err(error) = store.save(&reconciled) {
                self.blocked_journals.insert(original.identity.clone());
                self.sessions.insert(original.identity.clone(), original);
                return Err(error.into());
            }
        }
        self.sessions.insert(reconciled.identity.clone(), reconciled);
        Ok(())
    }
}

struct RuntimeInner {
    app: AppHandle,
    store: AutomaticTargetStore,
    http_clients: SambeeHttpClientStore,
    device_id: String,
    state: Mutex<RuntimeState>,
    open_gate: Mutex<()>,
    target_locks: Mutex<BTreeMap<TargetIdentity, Arc<Mutex<()>>>>,
    target_network_locks: Mutex<BTreeMap<TargetIdentity, Arc<Mutex<()>>>>,
    network_tasks: std::sync::Mutex<BTreeMap<TargetIdentity, tokio::task::AbortHandle>>,
    accepting_work: AtomicBool,
    started: AtomicBool,
    dirty_targets: std::sync::Mutex<BTreeSet<TargetIdentity>>,
    dirty_all: AtomicBool,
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
                state: Mutex::new(RuntimeState::new()),
                open_gate: Mutex::new(()),
                target_locks: Mutex::new(BTreeMap::new()),
                target_network_locks: Mutex::new(BTreeMap::new()),
                network_tasks: std::sync::Mutex::new(BTreeMap::new()),
                accepting_work: AtomicBool::new(true),
                started: AtomicBool::new(false),
                dirty_targets: std::sync::Mutex::new(BTreeSet::new()),
                dirty_all: AtomicBool::new(true),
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

        let initial_open_issues = open::recover_initial_opens(&self.inner.store).await;
        let inventory = self.inner.store.load_inventory(MAX_ARCHIVED_SESSIONS);
        let mut restored = RuntimeState::new();
        let mut report = AutomaticStartupReport {
            recovery_issues: inventory.issues.len() + initial_open_issues,
            ..AutomaticStartupReport::default()
        };
        for original in inventory.sessions {
            let mut session = original.clone();
            let observation_result = if session.lifecycle == TargetLifecycle::Active && session.observation == ObservationState::Watching {
                startup_working_file_present(self.working_path(&session).as_deref()).await
            } else {
                Ok(true)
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
            report.interrupted_captures += usize::from(reconciliation.interrupted_capture_rescan_required);
            report.publications_marked_uncertain += reconciliation.publications_marked_uncertain;
            report.recovery_issues += reconciliation.missing_unresolved_snapshots.len();
            let identity = session.identity.clone();
            if let Err(error) = restored.restore_reconciled_session(&self.inner.store, original, session) {
                report.recovery_issues += 1;
                warn!("Could not record startup recovery for target {}: {error}", identity.stable_hash());
            }
        }

        let reconciliation = reconcile_snapshot_files(
            self.inner.store.layout(),
            &restored.sessions.values().cloned().collect::<Vec<_>>(),
            MAX_FILES_PER_RECONCILE,
        );
        report.recovery_issues += reconciliation.issues.len();

        let (migrations, migration_issue) = self.restore_or_scan_migration();
        if let Some(issue) = &migration_issue {
            report.recovery_issues += 1;
            warn!("Legacy native-edit migration recovery requires attention: {issue}");
        }
        report.migration_records = migrations.records.len();
        restored.accounting = self.restore_storage_accounting(&restored.sessions);

        for session in restored.sessions.values() {
            if matches!(session.observation, ObservationState::Watching) && matches!(session.lifecycle, TargetLifecycle::Active) {
                report.watching_sessions += 1;
            }
        }
        report.restored_sessions = restored.sessions.len();

        restored.migrations = migrations;
        restored.recovery_issues = report.recovery_issues;
        restored.migration_issue = migration_issue;
        *self.inner.state.lock().await = restored;
        self.start_observer().await?;
        self.start_worker().await?;
        self.enable_autostart_if_needed(report.watching_sessions);
        self.wake_worker();
        Ok(report)
    }

    /// Stop accepting work and allow active tasks one shared settlement window.
    pub async fn shutdown(&self) {
        let deadline = tokio::time::Instant::now() + MAX_SHUTDOWN_SETTLE;
        self.inner.accepting_work.store(false, Ordering::Release);
        self.inner.publication_slots.close();
        self.inner.shutdown.notify_one();

        let worker = self.inner.worker.lock().await.take();
        if let Some(mut worker) = worker {
            if tokio::time::timeout_at(deadline, &mut worker).await.is_err() {
                worker.abort();
                warn!("Automatic native-edit worker exceeded the shutdown bound and was fenced");
            }
        }

        let settled = wait_for_active_work(&self.inner.active_work, deadline).await;
        let stalled_network_tasks = {
            let tasks = self.inner.network_tasks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            tasks.values().cloned().collect::<Vec<_>>()
        };
        if !stalled_network_tasks.is_empty() {
            for handle in stalled_network_tasks {
                handle.abort();
            }
        }
        if !settled {
            warn!("Automatic native-edit work exceeded the shutdown bound; startup will reconcile durable state");
        }
        // Do not wait on target locks after the deadline. Startup already
        // reconciles journaled in-flight saves before allowing another upload.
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
                session_view(
                    self.inner.store.layout(),
                    session,
                    waiting_for_writer,
                    state.blocked_journals.contains(&session.identity),
                )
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
                session_view(
                    self.inner.store.layout(),
                    session,
                    waiting_for_writer,
                    state.blocked_journals.contains(&session.identity),
                )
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
        let newest_snapshot = session.queue.entries().iter().max_by_key(|entry| entry.snapshot.capture_generation);
        let download_snapshot_id = newest_snapshot.map(|entry| entry.snapshot.snapshot_id.clone());
        let never_sent_snapshot_id = session
            .queue
            .next_publication_snapshot(PublicationAttemptKind::SaveAsCopy)
            .map(|snapshot| snapshot.snapshot_id.clone());
        let conflict_copy_confirmed =
            newest_snapshot.is_some_and(|entry| session.has_confirmed_conflict_copy_for(&entry.snapshot.content_digest));
        Ok(AutomaticSessionControl {
            has_pending_capture: session.pending_capture.is_some(),
            has_local_only_pause: session.local_only_pause.is_some(),
            can_resume_local_only: session.can_resume_local_only(),
            local_only_save_id: session.local_only_save_id().map(str::to_owned),
            uncertain_save_id: session.uncertain_save.as_ref().map(|save| save.attempt.save_id.clone()),
            download_snapshot_id,
            never_sent_snapshot_id,
            conflict_copy_confirmed,
            confirmed_conflict_copy_path: session.confirmed_conflict_copy_path.clone(),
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
                    let cached = state.retries.get(&identity).and_then(|retry| retry.health_observation.clone());
                    Some((session_id.clone(), session.clone(), self.working_path(session), cached))
                })
                .collect::<Vec<_>>()
        };

        if requests.is_empty() {
            return BTreeMap::new();
        }

        let results = match tokio::task::spawn_blocking(move || {
            requests
                .into_iter()
                .map(|(session_id, session, path, cached)| {
                    let (health, observation) = inspect_session_health(&session, path, cached, check_application_use);
                    (session_id, session.identity, health, observation)
                })
                .collect::<Vec<_>>()
        })
        .await
        {
            Ok(results) => results,
            Err(error) => {
                warn!("Native-edit status file checks stopped unexpectedly: {error}");
                return BTreeMap::new();
            }
        };
        let mut state = self.inner.state.lock().await;
        results
            .into_iter()
            .map(|(session_id, identity, health, observation)| {
                if let Some(retry) = state.retries.get_mut(&identity) {
                    retry.health_observation = observation;
                } else if observation.is_some() {
                    state.retries.entry(identity).or_default().health_observation = observation;
                }
                (session_id, health)
            })
            .collect()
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

    pub(super) fn require_accepting(&self) -> Result<(), AutomaticRuntimeError> {
        if self.inner.accepting_work.load(Ordering::Acquire) {
            Ok(())
        } else {
            Err(AutomaticRuntimeError::ShuttingDown)
        }
    }

    pub(super) async fn target_lock(&self, identity: &TargetIdentity) -> Arc<Mutex<()>> {
        let mut locks = self.inner.target_locks.lock().await;
        Arc::clone(locks.entry(identity.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    pub(super) async fn target_network_lock(&self, identity: &TargetIdentity) -> Arc<Mutex<()>> {
        let mut locks = self.inner.target_network_locks.lock().await;
        Arc::clone(locks.entry(identity.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    #[cfg(windows)]
    pub(super) fn decrypt_grant(&self, session: &TargetSession) -> Result<NativeEditGrantContext, AutomaticRuntimeError> {
        if session.grant.is_revoked() {
            return Err(AutomaticRuntimeError::Rejected(
                "The target background grant was already revoked.".to_string(),
            ));
        }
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
    pub(super) async fn decrypt_grant_for_background(
        &self,
        session: &TargetSession,
    ) -> Result<Option<NativeEditGrantContext>, AutomaticRuntimeError> {
        match self.decrypt_grant(session) {
            Ok(grant) => Ok(Some(grant)),
            Err(AutomaticRuntimeError::Credential(error)) => {
                warn!(
                    "Protected grant decryption failed for target {}; marking authorization recovery required: {error}",
                    session.identity.stable_hash()
                );
                self.set_attention(&session.identity, AttentionReason::AuthorizationRecoveryRequired, None)
                    .await?;
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    #[cfg(windows)]
    pub(super) fn server_url_for_session<'a>(&self, session: &'a TargetSession) -> Result<&'a str, AutomaticRuntimeError> {
        session
            .server_url
            .as_deref()
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The automatic target journal has no verified backend URL".to_string()))
    }

    #[cfg(windows)]
    pub(super) fn verify_snapshot_file(&self, session: &TargetSession, snapshot: &SnapshotRecord) -> Result<(), AutomaticRuntimeError> {
        let path = self.inner.store.layout().snapshot_path(&session.identity, snapshot)?;
        let (digest, byte_length) = digest_file_bounded(&path, MAX_CAPTURE_BYTES)?;
        if digest != snapshot.content_digest || byte_length != snapshot.byte_length {
            return Err(AutomaticRuntimeError::Rejected(
                "The immutable edit snapshot failed integrity verification".to_string(),
            ));
        }
        Ok(())
    }

    #[cfg(windows)]
    pub(super) async fn with_lock_heartbeat<F, T>(&self, client: NativeEditClient, lock: &NativeEditLockContext, future: F) -> T
    where
        F: std::future::Future<Output = T>,
    {
        let heartbeat_client = client.clone();
        let operation = lock.operation().clone();
        let interval = Duration::from_secs(HEARTBEAT_INTERVAL_SECONDS);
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

    pub(super) async fn persist_session(&self, session: &TargetSession) -> Result<(), AutomaticRuntimeError> {
        let mut state = self.inner.state.lock().await;
        state.require_reconciled_target(&session.identity)?;
        self.inner.store.save(session)?;
        state.sessions.insert(session.identity.clone(), session.clone());
        drop(state);
        let _ = self.inner.app.emit("automatic-native-edit-status-changed", ());
        Ok(())
    }

    /// Atomically commit a storage reservation and persist the session under
    /// the same `state` lock. Commits the reservation before saving to disk
    /// (and rolls back accounting if disk save fails) so a reservation error
    /// never leaves an orphaned `Active` journal on disk.
    #[cfg(windows)]
    pub(super) async fn persist_session_and_commit_reservation(
        &self,
        session: &TargetSession,
        reservation_id: &str,
        entry_id: String,
        committed_bytes: u64,
        kind: StorageEntryKind,
    ) -> Result<(), AutomaticRuntimeError> {
        self.inner.state.lock().await.commit_reserved_session(
            &self.inner.store,
            session,
            reservation_id,
            entry_id,
            committed_bytes,
            kind,
        )?;
        // The target journal is the commit boundary; accounting is in memory only.
        let _ = self.inner.app.emit("automatic-native-edit-status-changed", ());
        Ok(())
    }

    pub(super) async fn load_session(&self, identity: &TargetIdentity) -> Option<TargetSession> {
        self.inner.state.lock().await.sessions.get(identity).cloned()
    }

    pub(super) async fn scoped_session(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
    ) -> Result<TargetSession, AutomaticRuntimeError> {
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

    pub(super) async fn editable_session(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
    ) -> Result<TargetSession, AutomaticRuntimeError> {
        let session = self.scoped_session(scope, session_id).await?;
        self.require_reconciled_target(&session.identity).await?;
        Ok(session)
    }

    pub(super) async fn require_reconciled_target(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        self.inner.state.lock().await.require_reconciled_target(identity)
    }

    pub(crate) async fn session_file_version(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Option<String> {
        let session = self.scoped_session(scope, session_id).await.ok()?;
        let path = self.working_path(&session)?;
        match tokio::task::spawn_blocking(move || working_file_version(&path).map(WorkingFileVersion::token)).await {
            Ok(version) => version,
            Err(error) => {
                warn!("Native-edit file version check stopped unexpectedly: {error}");
                None
            }
        }
    }

    pub(super) fn working_path(&self, session: &TargetSession) -> Option<PathBuf> {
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

    pub(super) fn enable_autostart_if_needed(&self, watching_sessions: usize) {
        #[cfg(desktop)]
        if watching_sessions > 0 {
            use tauri_plugin_autostart::ManagerExt;
            if let Err(error) = self.inner.app.autolaunch().enable() {
                warn!("Could not enable Companion autostart for watched sessions: {error}");
            }
        }
    }

    pub(super) fn wake_worker(&self) {
        let _ = self.inner.wake.try_send(());
    }
}

struct ActiveWorkGuard<'a> {
    counter: &'a AtomicUsize,
}

impl<'a> ActiveWorkGuard<'a> {
    #[cfg(windows)]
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

async fn wait_for_active_work(active_work: &AtomicUsize, deadline: tokio::time::Instant) -> bool {
    while active_work.load(Ordering::Acquire) != 0 {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            return false;
        }
        tokio::time::sleep_until((now + SHUTDOWN_POLL_INTERVAL).min(deadline)).await;
    }
    true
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

pub(super) fn epoch_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

pub(super) fn safe_existing_legacy_path(path: &Path) -> Result<bool, AutomaticRuntimeError> {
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
pub(super) struct ProtectedCapturePaths {
    pub workspace: PathBuf,
    pub selected: PathBuf,
    pub staging: PathBuf,
}

#[cfg(windows)]
pub(super) fn capture_paths_for_working_copy(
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

pub(super) async fn observe_working_file(path: Option<&Path>) -> Result<Option<WorkingFileObservation>, AutomaticRuntimeError> {
    let Some(path) = path else {
        return Ok(None);
    };
    match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
            let owned = path.to_path_buf();
            let (digest, byte_length) = tokio::task::spawn_blocking(move || digest_file_bounded(&owned, MAX_CAPTURE_BYTES))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Working-file observation stopped unexpectedly: {error}")))??;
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

async fn startup_working_file_present(path: Option<&Path>) -> Result<bool, AutomaticRuntimeError> {
    let Some(path) = path else { return Ok(false) };
    match tokio::fs::symlink_metadata(path).await {
        Ok(metadata) if metadata.is_file() => Ok(true),
        Ok(_) => Err(AutomaticSyncError::PathBoundary { area: "working copy" }.into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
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

#[derive(Clone, Debug)]
struct CachedWorkingObservation {
    version: WorkingFileVersion,
    file: WorkingFileObservation,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
struct WorkingFileVersion {
    byte_len: u64,
    #[cfg(windows)]
    state: crate::native_edit_safety::file_identity::FileState,
    #[cfg(windows)]
    changed_at: i64,
    #[cfg(unix)]
    unix_metadata: (u64, u64, i64, i64, i64, i64),
}

impl WorkingFileVersion {
    // This is a local UI invalidation token, not proof for a removal.
    fn token(self) -> String {
        use std::hash::{DefaultHasher, Hash, Hasher};
        let mut hasher = DefaultHasher::new();
        self.hash(&mut hasher);
        format!("{:016x}", hasher.finish())
    }
}

fn working_file_version(path: &Path) -> Option<WorkingFileVersion> {
    #[cfg(windows)]
    {
        let (state, changed_at) = crate::native_edit_safety::file_identity::windows::probe_file_version(path).ok()?;
        (changed_at != 0).then_some(WorkingFileVersion {
            byte_len: state.byte_len,
            state,
            changed_at,
        })
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let metadata = std::fs::symlink_metadata(path).ok()?;
        metadata.is_file().then(|| WorkingFileVersion {
            byte_len: metadata.len(),
            unix_metadata: (
                metadata.dev(),
                metadata.ino(),
                metadata.ctime(),
                metadata.ctime_nsec(),
                metadata.mtime(),
                metadata.mtime_nsec(),
            ),
        })
    }
}

fn observe_for_health(
    path: &Path,
    cached: Option<CachedWorkingObservation>,
    verify_again: bool,
    read_digest: impl FnOnce(&Path, u64) -> Result<(ContentDigest, u64), AutomaticSyncError>,
) -> Option<CachedWorkingObservation> {
    let version = working_file_version(path)?;
    if let Some(cached) = cached {
        if !verify_again && cached.version == version {
            return Some(cached);
        }
    }
    let (content_digest, byte_length) = read_digest(path, MAX_CAPTURE_BYTES).ok()?;
    if byte_length != version.byte_len || working_file_version(path)? != version {
        return None;
    }
    Some(CachedWorkingObservation {
        version,
        file: WorkingFileObservation {
            content_digest,
            byte_length,
            observed_at_epoch_seconds: epoch_seconds(),
        },
    })
}

fn inspect_session_health(
    session: &TargetSession,
    path: Option<PathBuf>,
    cached: Option<CachedWorkingObservation>,
    check_application_use: bool,
) -> (AutomaticSessionHealth, Option<CachedWorkingObservation>) {
    let Some(path) = path else {
        return (
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::Unavailable,
                app_use: AutomaticApplicationUse::Unavailable,
                discard_review: None,
            },
            None,
        );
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

    let Some(observation) = observe_for_health(&path, cached, check_application_use, digest_file_bounded) else {
        return (
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::Unavailable,
                app_use,
                discard_review: None,
            },
            None,
        );
    };

    // Evaluate local safety independently of Restart Manager availability so a
    // Restart Manager error never downgrades verified local_safety to Unavailable.
    let check = RemovalCheck {
        working_file: Some(observation.file.clone()),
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

    (
        AutomaticSessionHealth {
            local_safety,
            app_use,
            discard_review: session.discard_review(&check),
        },
        Some(observation),
    )
}

pub(super) fn safe_runtime_error_message(error: &AutomaticRuntimeError) -> String {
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

fn session_view(
    layout: &AutomaticStorageLayout,
    session: &TargetSession,
    waiting_for_writer: bool,
    journal_blocked: bool,
) -> AutomaticSessionView {
    let path = match &session.working_copy_location {
        WorkingCopyLocation::Managed => layout.managed_working_file_path(&session.identity, &session.local_name).ok(),
        WorkingCopyLocation::AdoptedLegacy { absolute_path } => Some(absolute_path.clone()),
    };
    let conflict_snapshot_bytes = session
        .queue
        .entries()
        .iter()
        .map(|entry| entry.snapshot.byte_length)
        .sum();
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
        needs_attention: if journal_blocked {
            Some(AttentionReason::LocalJournalRecoveryRequired)
        } else {
            session.attention.as_ref().map(|attention| attention.reason.clone())
        },
        waiting_for_writer,
        has_confirmed_save: session.last_confirmed_save_at_epoch_seconds.is_some(),
        size_bytes: path.and_then(|path| std::fs::metadata(path).ok().map(|metadata| metadata.len())),
        conflict_snapshot_bytes,
        confirmed_conflict_copy_digest: session
            .confirmed_conflict_copy_digest
            .as_ref()
            .map(|digest| digest.as_str().to_string()),
        confirmed_conflict_copy_path: session.confirmed_conflict_copy_path.clone(),
    }
}

fn reconcile_startup_session(
    session: &mut TargetSession,
    observation: Result<bool, AutomaticRuntimeError>,
    present_snapshot_ids: &BTreeSet<String>,
    now: u64,
) -> (super::automatic::RestartReconciliation, Option<String>) {
    let (observation, failure) = match observation {
        Ok(observation) => (observation, None),
        Err(error) => (false, Some(safe_runtime_error_message(&error))),
    };
    let reconciliation = session.reconcile_after_restart(observation, present_snapshot_ids, now);
    if failure.is_some() {
        session.record_attention(AttentionReason::WorkingFileUnreadable, None, now);
    }
    (reconciliation, failure)
}

#[cfg(test)]
mod tests {
    use base64::Engine;

    use super::accounting::{rebuild_storage_accounting_for_layout, snapshot_storage_entry_id, storage_limit_message};
    use super::migration::scan_legacy_roots;
    use super::open::{
        canonical_target_from_uri, decode_native_edit_routing_hints, orphan_grant_replacement_required,
        protected_grant_recovery_is_required, retained_grant_exchange_action, retained_session_disposition,
        select_existing_session_for_route, RetainedGrantExchangeAction, RetainedSessionDisposition,
    };
    use super::worker::{classify_local_only_receipt, select_worker_batch_identities, target_identity_from_working_path};
    use super::*;
    use crate::sync::automatic::{
        AttentionState, GrantMetadataReference, LocalOnlyReceiptOutcome, ProtectedSecretEnvelope, PublicationAttempt, SnapshotRecord,
        StorageAccounting, StorageEntryKind, VerifiedTargetScope,
    };
    use crate::sync::native_edit_client::{
        NativeEditGrantExchangeRequest, NativeEditPublicationCertainty, NativeEditSaveState,
    };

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
    fn capture_commit_retries_the_same_snapshot_after_a_failed_journal_write() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path()).unwrap();
        layout.ensure_private_directories().unwrap();
        let store = AutomaticTargetStore::new(layout);
        let mut state = RuntimeState::new();
        let mut session = test_retained_session("account", "https://sambee.example.com", 1);
        let identity = session.identity.clone();
        store.layout().ensure_target_directories(&identity).unwrap();
        let bytes = b"saved edit";
        let size = bytes.len() as u64;
        let pending = session.begin_protected_capture(Uuid::new_v4(), size, 1).unwrap();
        let reservation = pending.reservation_id.as_str();
        let snapshot = SnapshotRecord::from_protected_capture(&pending, ContentDigest::from_bytes(bytes), size).unwrap();
        let working_snapshot = store.layout().snapshot_path(&identity, &snapshot).unwrap();
        std::fs::write(&working_snapshot, bytes).unwrap();
        let mut permissions = std::fs::metadata(&working_snapshot).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&working_snapshot, permissions).unwrap();
        state.sessions.insert(identity.clone(), session);
        state
            .accounting
            .reserve_snapshot_capture(reservation, identity.clone(), size, 10_000)
            .unwrap();
        state
            .accounting
            .set_reservation_partial_filename(reservation, &snapshot.relative_filename)
            .unwrap();
        let journal_path = store.layout().target_journal_path(&identity).unwrap();
        std::fs::create_dir(&journal_path).unwrap();
        assert!(state.commit_captured_snapshot(&store, &identity, snapshot.clone()).is_err());
        assert!(state.sessions[&identity].pending_capture.is_some());
        assert_eq!(state.accounting.usage().outstanding_reservations, size);
        let reservations = state.accounting.reservations().cloned().collect::<Vec<_>>();
        let rebuilt = rebuild_storage_accounting_for_layout(store.layout(), &state.sessions, &reservations, 10_000);
        assert_eq!(rebuilt.usage().snapshots, 0);

        std::fs::remove_dir(&journal_path).unwrap();
        let recovered = capture_recovery::recover_pending_snapshot(store.layout(), &state.sessions[&identity])
            .unwrap()
            .unwrap();
        state.commit_captured_snapshot(&store, &identity, recovered).unwrap();
        assert_eq!(state.accounting.usage().outstanding_reservations, 0);
        assert_eq!(state.accounting.usage().snapshots, size);
        let saved = store.load(&identity).unwrap();
        assert!(saved.pending_capture.is_none());
        assert_eq!(saved.queue.entries()[0].snapshot, snapshot);
        crate::native_edit_safety::protected_capture::remove_immutable_file(&working_snapshot).unwrap();
    }

    #[test]
    fn restart_adopts_only_the_sealed_attempt_with_no_additional_space_reserved() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let store = AutomaticTargetStore::new(layout);
        let mut session = test_retained_session("account", "https://sambee.example.com", 1);
        let identity = session.identity.clone();
        store.layout().ensure_target_directories(&identity).unwrap();
        let bytes = b"saved edit";
        let size = bytes.len() as u64;
        let working = store.layout().managed_working_file_path(&identity, &session.local_name).unwrap();
        std::fs::write(&working, b"later edit").unwrap();
        let pending = session.begin_protected_capture(Uuid::new_v4(), size, 1).unwrap();
        store.save(&session).unwrap();
        let stage = store
            .layout()
            .partial_path(&identity, &pending.staging_basename().unwrap())
            .unwrap();
        std::fs::write(&stage, bytes).unwrap();
        let mut permissions = std::fs::metadata(&stage).unwrap().permissions();
        permissions.set_readonly(true);
        std::fs::set_permissions(&stage, permissions).unwrap();
        assert!(capture_recovery::recover_pending_snapshot(store.layout(), &session)
            .unwrap()
            .is_none());
        assert_eq!(std::fs::read(&stage).unwrap(), bytes);

        let snapshot = SnapshotRecord::from_protected_capture(&pending, ContentDigest::from_bytes(bytes), size).unwrap();
        let promoted = store.layout().snapshot_path(&identity, &snapshot).unwrap();
        #[cfg(windows)]
        crate::native_edit_safety::protected_capture::rename_snapshot_write_through(&stage, &promoted).unwrap();
        #[cfg(not(windows))]
        std::fs::rename(&stage, &promoted).unwrap();
        let unrelated = SnapshotRecord::from_protected_capture(&pending, ContentDigest::from_bytes(b"other edit"), size).unwrap();
        let ambiguous = store.layout().snapshot_path(&identity, &unrelated).unwrap();
        std::fs::write(&ambiguous, b"other edit").unwrap();
        assert!(capture_recovery::recover_pending_snapshot(store.layout(), &session).is_err());
        assert_eq!(std::fs::read(&ambiguous).unwrap(), b"other edit");
        std::fs::remove_file(ambiguous).unwrap();
        let mut restarted = store.load(&identity).unwrap();
        let report = restarted.reconcile_after_restart(true, &BTreeSet::new(), 2);
        assert!(report.interrupted_capture_rescan_required);
        assert_eq!(restarted.pending_capture.as_ref(), Some(&pending));
        let mut state = RuntimeState::new();
        state.sessions.insert(identity.clone(), restarted);
        state.accounting = rebuild_storage_accounting_for_layout(store.layout(), &state.sessions, &[], 2 * size);
        assert_eq!(state.accounting.usage().total_charged, 2 * size);
        assert_eq!(state.accounting.usage().outstanding_reservations, 0);
        let recovered = capture_recovery::recover_pending_snapshot(store.layout(), &state.sessions[&identity])
            .unwrap()
            .unwrap();
        state.commit_captured_snapshot(&store, &identity, recovered).unwrap();
        assert_eq!(state.accounting.usage().total_charged, 2 * size);
        let stored = store.load(&identity).unwrap();
        assert!(stored.pending_capture.is_none());
        assert_eq!(stored.queue.entries()[0].snapshot, snapshot);
        assert_eq!(std::fs::read(working).unwrap(), b"later edit");
        crate::native_edit_safety::protected_capture::remove_immutable_file(&promoted).unwrap();
    }

    #[cfg(windows)]
    #[test]
    fn interrupted_scratch_is_reclaimed_only_if_the_protected_working_copy_has_its_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let mut session = test_retained_session("account", "https://sambee.example.com", 1);
        layout.ensure_target_directories(&session.identity).unwrap();
        let pending = session.begin_protected_capture(Uuid::new_v4(), 10, 1).unwrap();
        let scratch = layout
            .partial_path(&session.identity, &pending.staging_basename().unwrap())
            .unwrap();
        let working = layout.managed_working_file_path(&session.identity, &session.local_name).unwrap();
        std::fs::write(&working, b"saved edit").unwrap();
        std::fs::write(&scratch, b"other").unwrap();
        capture_recovery::reclaim_redundant_scratch(&layout, &session, Some(&working)).unwrap();
        assert_eq!(std::fs::read(&scratch).unwrap(), b"other");
        std::fs::write(&scratch, b"saved").unwrap();
        capture_recovery::reclaim_redundant_scratch(&layout, &session, Some(&working)).unwrap();
        assert!(!scratch.exists());
        assert_eq!(std::fs::read(&working).unwrap(), b"saved edit");
    }

    #[test]
    fn a_failed_startup_journal_write_blocks_only_the_changed_target() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        layout.ensure_private_directories().unwrap();
        let store = AutomaticTargetStore::new(layout);
        let mut state = RuntimeState::new();
        let original = test_retained_session("account", "https://sambee.example.com", 1);
        let other = test_retained_session("account", "https://sambee.example.com", 2);
        for session in [&original, &other] {
            std::fs::create_dir(store.layout().target_journal_path(&session.identity).unwrap()).unwrap();
        }
        let mut reconciled = original.clone();
        reconciled.record_attention(AttentionReason::WorkingFileMissing, None, 2);
        assert!(state.restore_reconciled_session(&store, original.clone(), reconciled).is_err());
        assert_eq!(state.sessions[&original.identity], original);
        assert!(state.require_reconciled_target(&original.identity).is_err());
        state.restore_reconciled_session(&store, other.clone(), other.clone()).unwrap();
        assert!(state.require_reconciled_target(&other.identity).is_ok());
    }

    #[test]
    fn passive_health_reuses_a_digest_only_for_the_same_file_version() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("working");
        std::fs::write(&path, b"first").unwrap();
        let first = observe_for_health(&path, None, false, digest_file_bounded).unwrap();
        let reused = observe_for_health(&path, Some(first.clone()), false, |_, _| {
            panic!("Unchanged files must not be rehashed")
        })
        .unwrap();
        assert_eq!(reused.file.content_digest, first.file.content_digest);
        let explicit = observe_for_health(&path, Some(first.clone()), true, |_, _| {
            Err(AutomaticSyncError::MissingRecord("test read"))
        });
        assert!(explicit.is_none(), "An explicit verification must not hide a read failure");

        std::fs::rename(&path, temp.path().join("original")).unwrap();
        std::fs::write(&path, b"later").unwrap();
        let replacement = observe_for_health(&path, Some(first), false, digest_file_bounded).unwrap();
        assert_eq!(replacement.file.content_digest, ContentDigest::from_bytes(b"later"));
    }

    #[tokio::test]
    async fn shutdown_does_not_wait_again_if_a_command_is_active_at_the_deadline() {
        let active = AtomicUsize::new(1);
        let deadline = tokio::time::Instant::now();
        assert!(!wait_for_active_work(&active, deadline).await);
        active.store(0, Ordering::Release);
        assert!(wait_for_active_work(&active, deadline).await);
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
            classify_local_only_receipt(NativeEditSaveState::Published, NativeEditPublicationCertainty::Published),
            LocalOnlyReceiptOutcome::Published
        );
        assert_eq!(
            classify_local_only_receipt(NativeEditSaveState::Failed, NativeEditPublicationCertainty::Failed),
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
        let (_, second_failure) = reconcile_startup_session(&mut readable, Ok(true), &present, 10);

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

    #[tokio::test]
    async fn startup_reconciles_initial_downloads_before_loading_active_journals() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let store = AutomaticTargetStore::new(layout.clone());
        let account = "00000000-0000-0000-0000-000000000001";
        let server = "https://sambee.example.com";
        let interrupted = test_retained_session(account, server, 1);
        let finalized = test_retained_session(account, server, 2);
        let changed = test_retained_session(account, server, 3);
        let committed = test_retained_session(account, server, 4);
        for session in [&interrupted, &finalized, &changed, &committed] {
            layout.ensure_target_directories(&session.identity).unwrap();
            store.save_initial_open(session).unwrap();
        }

        let partial = layout.partial_path(&interrupted.identity, open::INITIAL_DOWNLOAD_PARTIAL).unwrap();
        std::fs::write(&partial, b"partial download").unwrap();
        let sibling = layout.target_working_directory(&interrupted.identity).unwrap().join("backup.docx");
        std::fs::write(&sibling, b"backup").unwrap();
        for (session, bytes) in [
            (&finalized, b"baseline".as_slice()),
            (&changed, b"changed"),
            (&committed, b"saved edit"),
        ] {
            let path = layout.managed_working_file_path(&session.identity, &session.local_name).unwrap();
            std::fs::write(path, bytes).unwrap();
        }
        let mut stopped = committed.clone();
        stopped.stop_watching().unwrap();
        store.save(&stopped).unwrap();

        let accounted = rebuild_storage_accounting_for_layout(&layout, &BTreeMap::new(), &[], 10_000);
        assert_eq!(accounted.usage().partial_transfers, b"partial download".len() as u64);

        assert_eq!(open::recover_initial_opens(&store).await, 0);
        assert!(store.load_initial_opens().sessions.is_empty());
        assert!(store.load(&interrupted.identity).is_err());
        assert!(!partial.exists());
        assert_eq!(std::fs::read(sibling).unwrap(), b"backup");
        assert_eq!(store.load(&finalized.identity).unwrap(), finalized);
        assert_eq!(store.load(&committed.identity).unwrap(), stopped);

        let retained = store.load(&changed.identity).unwrap();
        assert_eq!(retained.observation, ObservationState::NotWatching);
        assert_eq!(retained.attention.unwrap().reason, AttentionReason::RemoteStateUnverified);
        let path = layout.managed_working_file_path(&changed.identity, &changed.local_name).unwrap();
        assert_eq!(std::fs::read(path).unwrap(), b"changed");
    }

    #[test]
    fn accounting_rebuild_excludes_active_reservation_partials_from_double_counting() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let session = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        layout.ensure_target_directories(&session.identity).unwrap();

        // Create an active download partial AND an orphaned partial in the target partial directory.
        let active_partial = ".download-active.partial";
        let orphan_partial = ".download-orphan.partial";
        std::fs::write(layout.partial_path(&session.identity, active_partial).unwrap(), vec![7_u8; 400]).unwrap();
        std::fs::write(layout.partial_path(&session.identity, orphan_partial).unwrap(), vec![8_u8; 150]).unwrap();

        let mut accounting = StorageAccounting::new(10_000);
        accounting
            .reserve_new_working_copy("res-1", session.identity.clone(), 400, 400, 10_000)
            .unwrap();
        accounting
            .set_reservation_partial_filename("res-1", active_partial)
            .unwrap();

        let sessions = BTreeMap::from([(session.identity.clone(), session.clone())]);
        let reservations = accounting.reservations().cloned().collect::<Vec<_>>();
        let rebuilt = rebuild_storage_accounting_for_layout(&layout, &sessions, &reservations, 10_000);
        accounting.replace_retained_from(rebuilt);

        // Active partial is counted ONLY in outstanding_reservations (400), never in partial_transfers.
        // Orphan partial (150) IS counted in partial_transfers.
        assert_eq!(accounting.usage().outstanding_reservations, 400);
        assert_eq!(accounting.usage().partial_transfers, 150);
        assert_eq!(accounting.usage().total_charged, 550);

        // Now verify capture reservation excludes active capture partials and commits cleanly without race.
        accounting.release_reservation("res-1").unwrap();
        std::fs::remove_file(layout.partial_path(&session.identity, active_partial).unwrap()).unwrap();
        let active_capture = "capture-owned.partial";
        std::fs::write(layout.partial_path(&session.identity, active_capture).unwrap(), vec![7_u8; 200]).unwrap();
        accounting
            .reserve_snapshot_capture("cap-1", session.identity.clone(), 200, 10_000)
            .unwrap();
        accounting.set_reservation_partial_filename("cap-1", active_capture).unwrap();
        let reservations = accounting.reservations().cloned().collect::<Vec<_>>();
        let rebuilt_during_capture = rebuild_storage_accounting_for_layout(&layout, &sessions, &reservations, 10_000);
        accounting.replace_retained_from(rebuilt_during_capture);
        assert_eq!(accounting.usage().partial_transfers, 150);
        assert_eq!(accounting.usage().outstanding_reservations, 200);

        // Committing the snapshot reservation succeeds cleanly because rebuild did not pre-register it.
        accounting
            .commit_reservation(
                "cap-1",
                snapshot_storage_entry_id(&session.identity, "snap-1"),
                200,
                StorageEntryKind::Snapshot,
            )
            .unwrap();
        assert_eq!(accounting.usage().outstanding_reservations, 0);
        assert_eq!(accounting.usage().snapshots, 200);
    }

    #[test]
    fn retry_sync_clears_remote_state_unverified_but_preserves_conflict_and_access_revoked() {
        let mut transient = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        transient.attention = Some(AttentionState {
            reason: AttentionReason::RemoteStateUnverified,
            snapshot_id: None,
            detected_at_epoch_seconds: 1,
        });
        assert_eq!(
            transient.clear_recoverable_attention_for_retry(2),
            super::super::automatic::StateTransitionResult::Changed
        );
        assert!(transient.attention.is_none());

        for non_recoverable in [
            AttentionReason::ContentConflict,
            AttentionReason::WriteAccessRevoked,
            AttentionReason::DestinationRevisionChanged,
            AttentionReason::AuthorizationRecoveryRequired,
        ] {
            let mut blocked = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
            blocked.attention = Some(AttentionState {
                reason: non_recoverable.clone(),
                snapshot_id: None,
                detected_at_epoch_seconds: 1,
            });
            assert_eq!(
                blocked.clear_recoverable_attention_for_retry(2),
                super::super::automatic::StateTransitionResult::Unchanged
            );
            assert_eq!(blocked.attention.as_ref().map(|a| &a.reason), Some(&non_recoverable));
        }
    }

    #[test]
    fn legacy_migration_scan_never_marks_incomplete_scan_complete_and_stays_isolated() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sambee-companion");
        // Create 3 legacy operations and scan with a limit of 2 so truncation occurs.
        for index in 0..3 {
            let op_dir = root.join(format!("op-{index}"));
            std::fs::create_dir_all(&op_dir).unwrap();
            let working = op_dir.join(format!("doc-{index}.docx"));
            std::fs::write(&working, b"legacy edit").unwrap();
            let sidecar = serde_json::json!({
                "id": format!("op-{index}"),
                "server_url": "https://sambee.example.com",
                "connection_id": "conn-1",
                "remote_path": format!("/docs/doc-{index}.docx"),
                "local_path": working
            });
            std::fs::write(op_dir.join("operation.json"), serde_json::to_vec(&sidecar).unwrap()).unwrap();
        }

        let (journal, issue) = scan_legacy_roots(&[root], 2);
        assert!(!journal.scan_complete, "truncated scan must not set scan_complete = true");
        assert!(issue.is_some(), "truncated scan must surface an incomplete-scan recovery issue");
        assert_eq!(journal.records.len(), 2);
        assert!(journal.records.iter().all(|record| record.state == MigrationState::NeedsRecovery));
    }

    #[test]
    fn dirty_target_set_preserves_unprocessed_targets_across_batch_slices() {
        let mut all = Vec::new();
        for index in 0..20 {
            let id = VerifiedTargetScope::new(
                "account",
                "https://sambee.example.com",
                "1",
                "conn-1",
                format!("docs/file-{index:02}.docx"),
            )
            .unwrap()
            .identity()
            .unwrap();
            all.push(id);
        }
        let mut dirty: BTreeSet<TargetIdentity> = all.iter().cloned().collect();
        let mut cursor = 0_usize;

        let (first_batch, first_dirty_all) = select_worker_batch_identities(&all, &mut cursor, &mut dirty, false, 16);
        assert_eq!(first_batch.len(), 16);
        assert!(!first_dirty_all);
        assert_eq!(dirty.len(), 4, "the 4 unprocessed dirty targets must remain dirty for the next cycle");

        let (second_batch, _) = select_worker_batch_identities(&all, &mut cursor, &mut dirty, false, 16);
        assert_eq!(dirty.len(), 0, "remaining 4 dirty targets must be scheduled and cleared in the next batch");
        assert!(second_batch.len() >= 4);

        // Repeated events on the first 16 targets must not starve targets 16..20.
        let mut cursor = 0_usize;
        let mut dirty: BTreeSet<TargetIdentity> = all.iter().cloned().collect();
        let (batch1, _) = select_worker_batch_identities(&all, &mut cursor, &mut dirty, false, 16);
        assert_eq!(batch1.len(), 16);
        // Re-mark all first-batch targets dirty again before the second cycle.
        for (id, _) in &batch1 {
            dirty.insert(id.clone());
        }
        let (batch2, _) = select_worker_batch_identities(&all, &mut cursor, &mut dirty, false, 16);
        let batch2_ids: BTreeSet<&TargetIdentity> = batch2.iter().map(|(id, _)| id).collect();
        for tail in &all[16..20] {
            assert!(batch2_ids.contains(tail), "tail dirty target must not be starved by repeated front events");
        }
    }

    #[test]
    fn observer_path_matcher_extracts_identity_from_target_prefixed_working_directories() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let session = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        let working_file = layout
            .managed_working_file_path(&session.identity, &session.local_name)
            .unwrap();
        let sibling_file = layout
            .target_working_directory(&session.identity)
            .unwrap()
            .join("~$report.docx");

        assert_eq!(
            target_identity_from_working_path(&layout.working_root(), &working_file),
            Some(session.identity.clone())
        );
        assert_eq!(
            target_identity_from_working_path(&layout.working_root(), &sibling_file),
            Some(session.identity.clone())
        );
        // Bare hash without "target-" prefix or paths outside working_root must not match.
        let bare = layout.working_root().join(session.identity.stable_hash()).join("report.docx");
        assert_eq!(target_identity_from_working_path(&layout.working_root(), &bare), None);
        assert_eq!(
            target_identity_from_working_path(&layout.working_root(), temp.path().join("other.docx").as_path()),
            None
        );
    }

    #[tokio::test]
    async fn stop_fence_keeps_inflight_state_in_domain() {
        let scope = VerifiedTargetScope::new("account", "server", "1", "connection", "report.docx").unwrap();
        let grant = GrantMetadataReference::new("grant", ProtectedSecretEnvelope::new("envelope", vec![1]).unwrap()).unwrap();
        let mut session = TargetSession::new(scope, "report.docx", "report.docx", ContentDigest::from_bytes(b"baseline"), grant).unwrap();
        session.begin_capture("reservation", 1).unwrap();
        let snapshot = SnapshotRecord::new(1, ContentDigest::from_bytes(b"edited"), 6, 1).unwrap();
        session.complete_capture(snapshot.clone(), 1).unwrap();
        assert!(session.try_begin_verified_publication(&snapshot, PublicationAttempt::new("save", "1", 2).unwrap()).unwrap());
        session.stop_watching().unwrap();
        assert!(session.queue.in_flight_save().is_some());
        assert_eq!(session.observation, ObservationState::NotWatching);
    }

    #[test]
    fn rebuild_storage_accounting_excludes_removed_and_new_working_copy_reservation() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        layout.ensure_private_directories().unwrap();
        let mut session = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        layout.ensure_target_directories(&session.identity).unwrap();
        let working_path = layout.managed_working_file_path(&session.identity, &session.local_name).unwrap();
        // Simulate a newly renamed working copy while reopening a previously Removed target.
        session.stop_watching().unwrap();
        let check = RemovalCheck {
            working_file: Some(WorkingFileObservation {
                content_digest: session.baseline_digest.clone().unwrap(),
                byte_length: 8,
                observed_at_epoch_seconds: 1,
            }),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        session.mark_removed(&check, super::super::automatic::RemovalReason::UserRequested, 2).unwrap();
        std::fs::write(&working_path, vec![b'w'; 128]).unwrap();

        let mut sessions = BTreeMap::new();
        sessions.insert(session.identity.clone(), session.clone());

        let mut accounting = StorageAccounting::new(10_000);
        accounting
            .reserve_new_working_copy("dl-1", session.identity.clone(), 128, 128, 10_000)
            .unwrap();
        let active_reservations = accounting.reservations().cloned().collect::<Vec<_>>();
        let rebuilt = rebuild_storage_accounting_for_layout(&layout, &sessions, &active_reservations, 10_000);
        accounting.replace_retained_from(rebuilt);

        // Committing the reservation succeeds cleanly because rebuild did not pre-register the Removed/reserved working path.
        accounting
            .commit_reservation(
                "dl-1",
                super::accounting::working_storage_entry_id(&session.identity),
                128,
                StorageEntryKind::RetainedWorkingFile { watched: true },
            )
            .unwrap();
        assert_eq!(accounting.usage().retained_working_files, 128);
        assert_eq!(accounting.usage().outstanding_reservations, 0);
    }
}
