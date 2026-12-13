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
#[cfg(windows)]
use std::future::Future;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use log::warn;
use notify::RecommendedWatcher;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use thiserror::Error;
use tokio::sync::{mpsc, Mutex, Notify, Semaphore};
use uuid::Uuid;

use super::automatic::{
    atomic_write_json, digest_file_bounded, reconcile_snapshot_files, AttentionReason, AutomaticStorageArea, AutomaticStorageLayout,
    AutomaticSyncError, AutomaticTargetStore, ContentDigest, ObservationState, PublicationAttemptKind, RecoveryIssueKind, RemovalBlocker,
    RemovalCheck, RemovalEligibility, SnapshotDeliveryState, StorageAccounting, StorageRecoveryIssue, SyncPhase, TargetIdentity,
    TargetLifecycle, TargetSession, WorkingFileObservation,
};
#[cfg(any(windows, test))]
use super::automatic::{SnapshotRecord, StorageEntryKind};
use super::native_edit_client::NativeEditClientError;
#[cfg(windows)]
use super::native_edit_client::{NativeEditClient, NativeEditGrantContext, NativeEditId, NativeEditLockContext, NativeEditSecret};
use crate::http_client::SambeeHttpClientStore;
#[cfg(any(windows, test))]
use crate::native_edit_safety::safe_removal::SafeRemovalError;
use crate::native_edit_safety::{dpapi, protected_capture::CaptureError, restart_manager};
use crate::server::directory_policy::NativeEditPolicy;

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
#[cfg(any(windows, test))]
pub(super) const CAPTURE_STAT_SAFETY_REHASH_INTERVAL: Duration = Duration::from_secs(60);
#[cfg(any(windows, test))]
pub(super) const PUBLICATION_RETRY_INITIAL: Duration = Duration::from_secs(5);
#[cfg(any(windows, test))]
pub(super) const PUBLICATION_RETRY_MAX: Duration = Duration::from_secs(300);
pub(super) const ACCOUNTING_IDLE_REFRESH_INTERVAL: Duration = Duration::from_secs(60);
pub(super) const AUTO_CLEANUP_SWEEP_INTERVAL: Duration = Duration::from_secs(15 * 60);
pub(super) const AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP: usize = 8;
pub(super) const AUTO_CLEANUP_MAX_BYTES_PER_SWEEP: u64 = 256 * 1024 * 1024;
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
    #[cfg(any(windows, test))]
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

/// Authority-bound server-managed native editing policy active in Companion.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ActiveNativeEditPolicy {
    pub policy: NativeEditPolicy,
    pub origin: String,
    pub authority_generation: u64,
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
    pub policy_synced: bool,
    pub auto_cleanup_enabled: Option<bool>,
    pub cleanup_retention_hours: Option<u32>,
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

/// Explicit scope boundary for bulk removal of stopped local copies.
///
/// Browser API callers must always pass `AccountServer`; only trusted desktop
/// Tauri commands may pass `AllLocal`.
#[derive(Clone, Copy, Debug)]
pub enum BulkRemovalScope<'a> {
    AccountServer(&'a AutomaticRuntimeScope),
    AllLocal,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum BulkRemovalOutcomeStatus {
    Removed,
    Kept,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct BulkRemovalOutcome {
    pub session_id: String,
    pub original_name: String,
    pub status: BulkRemovalOutcomeStatus,
    pub reason_code: Option<&'static str>,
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
    pub recovery_issue_kinds: BTreeMap<String, usize>,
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
pub(super) struct RetryState {
    pub(super) capture_attempt: u8,
    pub(super) capture_not_before: Option<Instant>,
    pub(super) storage_backoff_attempt: u8,
    pub(super) publication_attempt: u32,
    pub(super) publication_not_before: Option<Instant>,
    pub(super) waiting_for_writer: bool,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub(super) last_observed_version: Option<(WorkingFileVersion, ContentDigest, Instant)>,
    pub(super) health_observation: Option<CachedWorkingObservation>,
}

impl RetryState {
    #[cfg(any(windows, test))]
    pub(super) fn defer_publication_backoff(&mut self, server_retry_after_ms: Option<u64>, now: Instant) -> Duration {
        let delay = compute_publication_backoff(self.publication_attempt, server_retry_after_ms);
        self.publication_attempt = self.publication_attempt.saturating_add(1);
        self.publication_not_before = Some(now + delay);
        delay
    }

    pub(super) fn reset_publication_backoff(&mut self) {
        self.publication_attempt = 0;
        self.publication_not_before = None;
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) struct AccountingRefreshOutcome {
    pub(super) committed: bool,
    pub(super) changed: bool,
}

struct RuntimeState {
    sessions: BTreeMap<TargetIdentity, TargetSession>,
    blocked_journals: BTreeSet<TargetIdentity>,
    accounting: StorageAccounting,
    fallback_budget_bytes: u64,
    accounting_generation: u64,
    last_committed_accounting_generation: Option<u64>,
    last_accounting_refresh: Option<Instant>,
    migrations: migration::MigrationJournal,
    retries: BTreeMap<TargetIdentity, RetryState>,
    scan_cursor: usize,
    cleanup_cursor: usize,
    last_cleanup_sweep: Instant,
    recovery_issues: usize,
    migration_issue: Option<String>,
}

impl RuntimeState {
    fn new() -> Self {
        Self {
            sessions: BTreeMap::new(),
            blocked_journals: BTreeSet::new(),
            accounting: StorageAccounting::new(DEFAULT_STORAGE_BUDGET_BYTES),
            fallback_budget_bytes: DEFAULT_STORAGE_BUDGET_BYTES,
            accounting_generation: 0,
            last_committed_accounting_generation: None,
            last_accounting_refresh: None,
            migrations: migration::MigrationJournal::default(),
            retries: BTreeMap::new(),
            scan_cursor: 0,
            cleanup_cursor: 0,
            last_cleanup_sweep: Instant::now(),
            recovery_issues: 0,
            migration_issue: None,
        }
    }

    pub(super) fn bump_accounting_generation(&mut self) {
        self.accounting_generation = self.accounting_generation.wrapping_add(1);
    }

    pub(super) fn commit_accounting_refresh(
        &mut self,
        expected_generation: u64,
        rebuilt: StorageAccounting,
        now: Instant,
    ) -> AccountingRefreshOutcome {
        if self.accounting_generation != expected_generation {
            return AccountingRefreshOutcome {
                committed: false,
                changed: false,
            };
        }
        self.last_committed_accounting_generation = Some(expected_generation);
        self.last_accounting_refresh = Some(now);
        let changed = self.accounting.replace_retained_from(rebuilt);
        AccountingRefreshOutcome { committed: true, changed }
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
        self.bump_accounting_generation();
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
        let keep_unresolved_backoff = has_unresolved_receipt(&session);
        if !self.accounting.reservations().any(|entry| entry.reservation_id == reservation_id) {
            // Restart already counted these bytes. Adopt the verified file without reserving them again.
            store.save(&session)?;
            self.sessions.insert(identity.clone(), session);
            self.bump_accounting_generation();
        } else {
            self.commit_reserved_session(store, &session, &reservation_id, entry_id, byte_length, StorageEntryKind::Snapshot)?;
        }
        if !keep_unresolved_backoff {
            if let Some(retry) = self.retries.get_mut(identity) {
                retry.reset_publication_backoff();
            }
        }
        Ok(())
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
                self.bump_accounting_generation();
                return Err(error.into());
            }
        }
        self.sessions.insert(reconciled.identity.clone(), reconciled);
        self.bump_accounting_generation();
        Ok(())
    }
}

#[cfg(test)]
type TestAppInUseHook = Arc<dyn Fn(&Path) -> Result<Vec<String>, String> + Send + Sync>;
#[cfg(test)]
type TestBeforeDeleteHook = Arc<dyn Fn() + Send + Sync>;

const AUTOMATIC_STATUS_CHANGED_EVENT: &str = "automatic-native-edit-status-changed";
#[cfg(all(windows, test))]
const UNAVAILABLE_APP_HANDLE_MESSAGE: &str = "Companion app handle is unavailable.";

#[cfg(windows)]
type HostFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Host services that the automatic native-edit runtime needs from Companion.
///
/// Kept behind a trait object so [`RuntimeInner`] does not store a concrete
/// `Option<tauri::AppHandle>`: on Windows, `tauri_build::build()` links the
/// Common Controls v6 manifest only into `[[bin]]` targets
/// (`rustc-link-arg-bins`), so dropping `tauri::AppHandle<tauri::Wry>` in
/// `--lib` unit tests pulls in `comctl32.dll` v6-only imports and fails at
/// process startup with `STATUS_ENTRYPOINT_NOT_FOUND` (`0xc0000139`).
trait RuntimeHost: Send + Sync {
    fn emit_status_changed(&self);
    fn pairing_state(&self) -> Option<Arc<crate::server::pairing::PairingState>>;
    fn enable_autostart(&self);
    #[cfg(windows)]
    fn authenticate_reverse_proxy<'a>(
        &'a self,
        server: &'a str,
        http_clients: &'a SambeeHttpClientStore,
    ) -> HostFuture<'a, Result<(), String>>;
    #[cfg(windows)]
    fn prompt_for_app_selection<'a>(
        &'a self,
        extension: &'a str,
        force_picker: bool,
    ) -> HostFuture<'a, Result<Option<crate::commands::app_picker::SelectedApp>, String>>;
    #[cfg(windows)]
    fn open_in_native_app<'a>(
        &'a self,
        local_path: &'a Path,
        app_executable: &'a str,
        handler_id: Option<&'a str>,
    ) -> HostFuture<'a, Result<(), String>>;
}

struct TauriRuntimeHost(AppHandle);

impl RuntimeHost for TauriRuntimeHost {
    fn emit_status_changed(&self) {
        let _ = self.0.emit(AUTOMATIC_STATUS_CHANGED_EVENT, ());
    }

    fn pairing_state(&self) -> Option<Arc<crate::server::pairing::PairingState>> {
        self.0
            .try_state::<Arc<crate::server::pairing::PairingState>>()
            .map(|pairing| pairing.inner().clone())
    }

    fn enable_autostart(&self) {
        #[cfg(desktop)]
        {
            use tauri_plugin_autostart::ManagerExt;
            if let Err(error) = self.0.autolaunch().enable() {
                warn!("Could not enable Companion autostart for watched sessions: {error}");
            }
        }
    }

    #[cfg(windows)]
    fn authenticate_reverse_proxy<'a>(
        &'a self,
        server: &'a str,
        http_clients: &'a SambeeHttpClientStore,
    ) -> HostFuture<'a, Result<(), String>> {
        Box::pin(crate::proxy_auth::authenticate_reverse_proxy(&self.0, server, http_clients))
    }

    #[cfg(windows)]
    fn prompt_for_app_selection<'a>(
        &'a self,
        extension: &'a str,
        force_picker: bool,
    ) -> HostFuture<'a, Result<Option<crate::commands::app_picker::SelectedApp>, String>> {
        Box::pin(crate::commands::open_file::prompt_for_app_selection(
            &self.0,
            extension,
            force_picker,
        ))
    }

    #[cfg(windows)]
    fn open_in_native_app<'a>(
        &'a self,
        local_path: &'a Path,
        app_executable: &'a str,
        handler_id: Option<&'a str>,
    ) -> HostFuture<'a, Result<(), String>> {
        Box::pin(crate::commands::open_file::open_in_native_app(
            &self.0,
            local_path,
            app_executable,
            handler_id,
        ))
    }
}

#[cfg(test)]
struct TestRuntimeHost {
    pairing: Option<Arc<crate::server::pairing::PairingState>>,
}

#[cfg(test)]
impl RuntimeHost for TestRuntimeHost {
    fn emit_status_changed(&self) {}

    fn pairing_state(&self) -> Option<Arc<crate::server::pairing::PairingState>> {
        self.pairing.as_ref().map(Arc::clone)
    }

    fn enable_autostart(&self) {}

    #[cfg(windows)]
    fn authenticate_reverse_proxy<'a>(
        &'a self,
        _server: &'a str,
        _http_clients: &'a SambeeHttpClientStore,
    ) -> HostFuture<'a, Result<(), String>> {
        Box::pin(std::future::ready(Err(UNAVAILABLE_APP_HANDLE_MESSAGE.to_string())))
    }

    #[cfg(windows)]
    fn prompt_for_app_selection<'a>(
        &'a self,
        _extension: &'a str,
        _force_picker: bool,
    ) -> HostFuture<'a, Result<Option<crate::commands::app_picker::SelectedApp>, String>> {
        Box::pin(std::future::ready(Err(UNAVAILABLE_APP_HANDLE_MESSAGE.to_string())))
    }

    #[cfg(windows)]
    fn open_in_native_app<'a>(
        &'a self,
        _local_path: &'a Path,
        _app_executable: &'a str,
        _handler_id: Option<&'a str>,
    ) -> HostFuture<'a, Result<(), String>> {
        Box::pin(std::future::ready(Err(UNAVAILABLE_APP_HANDLE_MESSAGE.to_string())))
    }
}

struct RuntimeInner {
    host: Arc<dyn RuntimeHost>,
    store: AutomaticTargetStore,
    http_clients: SambeeHttpClientStore,
    device_id: String,
    managed_policy: std::sync::Mutex<Option<ActiveNativeEditPolicy>>,
    #[cfg(test)]
    test_app_in_use_hook: std::sync::Mutex<Option<TestAppInUseHook>>,
    #[cfg(test)]
    test_before_delete_hook: std::sync::Mutex<Option<TestBeforeDeleteHook>>,
    state: Mutex<RuntimeState>,
    open_gate: Mutex<()>,
    target_open_locks: Mutex<BTreeMap<TargetIdentity, Arc<Mutex<()>>>>,
    target_locks: Mutex<BTreeMap<TargetIdentity, Arc<Mutex<()>>>>,
    target_network_locks: Mutex<BTreeMap<TargetIdentity, Arc<Mutex<()>>>>,
    network_tasks: std::sync::Mutex<BTreeMap<TargetIdentity, tokio::task::AbortHandle>>,
    accepting_work: AtomicBool,
    started: AtomicBool,
    dirty_targets: std::sync::Mutex<BTreeSet<TargetIdentity>>,
    dirty_all: AtomicBool,
    working_root_dirty: AtomicBool,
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
        Self::with_host(Arc::new(TauriRuntimeHost(app)), app_data_directory, http_clients)
    }

    #[cfg(test)]
    pub(crate) fn new_for_test(
        app_data_directory: impl Into<PathBuf>,
        pairing: Option<Arc<crate::server::pairing::PairingState>>,
    ) -> Result<Self, AutomaticRuntimeError> {
        Self::with_host(
            Arc::new(TestRuntimeHost { pairing }),
            app_data_directory,
            SambeeHttpClientStore::default(),
        )
    }

    fn with_host(
        host: Arc<dyn RuntimeHost>,
        app_data_directory: impl Into<PathBuf>,
        http_clients: SambeeHttpClientStore,
    ) -> Result<Self, AutomaticRuntimeError> {
        let layout = AutomaticStorageLayout::from_app_data_directory(app_data_directory)?;
        layout.ensure_private_directories()?;
        let device_id = load_or_create_device_id(&layout)?;
        let (wake, wake_rx) = mpsc::channel(OBSERVER_WAKE_CAPACITY);
        Ok(Self {
            inner: Arc::new(RuntimeInner {
                host,
                store: AutomaticTargetStore::new(layout),
                http_clients,
                device_id,
                managed_policy: std::sync::Mutex::new(None),
                #[cfg(test)]
                test_app_in_use_hook: std::sync::Mutex::new(None),
                #[cfg(test)]
                test_before_delete_hook: std::sync::Mutex::new(None),
                state: Mutex::new(RuntimeState::new()),
                open_gate: Mutex::new(()),
                target_open_locks: Mutex::new(BTreeMap::new()),
                target_locks: Mutex::new(BTreeMap::new()),
                target_network_locks: Mutex::new(BTreeMap::new()),
                network_tasks: std::sync::Mutex::new(BTreeMap::new()),
                accepting_work: AtomicBool::new(true),
                started: AtomicBool::new(false),
                dirty_targets: std::sync::Mutex::new(BTreeSet::new()),
                dirty_all: AtomicBool::new(true),
                working_root_dirty: AtomicBool::new(false),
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

    pub(super) fn emit_status_changed(&self) {
        self.inner.host.emit_status_changed();
    }

    pub(super) fn pairing_state(&self) -> Option<Arc<crate::server::pairing::PairingState>> {
        self.inner.host.pairing_state()
    }

    /// Restore durable state, reconcile interrupted work, and start the one observer/worker.
    pub async fn start(&self) -> Result<AutomaticStartupReport, AutomaticRuntimeError> {
        if self.inner.started.swap(true, Ordering::AcqRel) {
            return Err(AutomaticRuntimeError::Rejected(
                "Automatic native-edit runtime is already started".to_string(),
            ));
        }

        let initial_open_report = open::recover_initial_opens(&self.inner.store).await;
        let inventory = self.inner.store.load_inventory(MAX_ARCHIVED_SESSIONS);
        let mut restored = RuntimeState::new();
        let mut report = AutomaticStartupReport::default();
        for issue in initial_open_report.issues.iter().chain(inventory.issues.iter()) {
            report.recovery_issues += 1;
            record_recovery_issue_kind(&mut report.recovery_issue_kinds, recovery_issue_kind_label(issue.kind));
        }
        for _ in &initial_open_report.failed_identities {
            report.recovery_issues += 1;
            record_recovery_issue_kind(&mut report.recovery_issue_kinds, "initial_open_recovery");
        }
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
                record_recovery_issue_kind(&mut report.recovery_issue_kinds, "startup_observation");
                warn!(
                    "Automatic startup observation failed for target {}; other sessions will continue: {}",
                    session.identity.stable_hash(),
                    message
                );
            }
            report.interrupted_captures += usize::from(reconciliation.interrupted_capture_rescan_required);
            report.publications_marked_uncertain += reconciliation.publications_marked_uncertain;
            for _ in &reconciliation.missing_unresolved_snapshots {
                report.recovery_issues += 1;
                record_recovery_issue_kind(&mut report.recovery_issue_kinds, "missing_snapshot");
            }
            let identity = session.identity.clone();
            if let Err(error) = restored.restore_reconciled_session(&self.inner.store, original, session) {
                report.recovery_issues += 1;
                record_recovery_issue_kind(&mut report.recovery_issue_kinds, "journal_save");
                warn!("Could not record startup recovery for target {}: {error}", identity.stable_hash());
            }
        }

        let snapshot_issues = reconcile_snapshot_files(self.inner.store.layout(), MAX_FILES_PER_RECONCILE);
        for issue in &snapshot_issues {
            report.recovery_issues += 1;
            record_recovery_issue_kind(&mut report.recovery_issue_kinds, recovery_issue_kind_label(issue.kind));
        }

        // Sweep partials only AFTER both recover_initial_opens and load_inventory finish.
        let partials_sweep = sweep_startup_partials(
            &self.inner.store,
            &restored.sessions,
            &restored.blocked_journals,
            &initial_open_report.issues,
            &initial_open_report.failed_identities,
            &inventory.issues,
            MAX_FILES_PER_RECONCILE,
        );
        if partials_sweep.unverified_files > 0 {
            report.recovery_issues += partials_sweep.unverified_files;
            *report.recovery_issue_kinds.entry("unverified_capture".to_string()).or_insert(0) += partials_sweep.unverified_files;
        }
        for issue in &partials_sweep.issues {
            report.recovery_issues += 1;
            record_recovery_issue_kind(&mut report.recovery_issue_kinds, recovery_issue_kind_label(issue.kind));
        }

        let (migrations, migration_issue) = self.restore_or_scan_migration();
        if let Some(issue) = &migration_issue {
            report.recovery_issues += 1;
            record_recovery_issue_kind(&mut report.recovery_issue_kinds, "legacy_migration");
            warn!("Legacy native-edit migration recovery requires attention: {issue}");
        }
        report.migration_records = migrations.records.len();
        let (accounting, fallback_budget_bytes) = self.restore_storage_accounting(&restored.sessions);
        restored.accounting = accounting;
        restored.fallback_budget_bytes = fallback_budget_bytes;
        restored.last_committed_accounting_generation = Some(restored.accounting_generation);
        restored.last_accounting_refresh = Some(Instant::now());
        if restored.accounting.budget_bytes() > 0 {
            let stale_identities = restored
                .sessions
                .iter()
                .filter(|(_, session)| {
                    session.lifecycle == TargetLifecycle::Active
                        && session
                            .attention
                            .as_ref()
                            .is_some_and(|attention| attention.reason == AttentionReason::StorageBudgetInvalid)
                })
                .map(|(identity, _)| identity.clone())
                .collect::<Vec<_>>();
            for identity in stale_identities {
                if let Some(session) = restored.sessions.get_mut(&identity) {
                    session.attention = None;
                    if session.sync_phase == SyncPhase::NeedsAttention {
                        session.sync_phase = SyncPhase::Idle;
                    }
                    if let Err(error) = self.inner.store.save(session) {
                        warn!(
                            "Could not clear stale StorageBudgetInvalid attention for target {}: {error}",
                            identity.stable_hash()
                        );
                    }
                }
            }
        }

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

    /// Return the current device-local startup/storage recovery issue count.
    /// Never expose this device-global value in scoped browser status APIs.
    pub async fn recovery_issue_count(&self) -> usize {
        self.inner.state.lock().await.recovery_issues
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

    #[cfg(windows)]
    pub(super) async fn target_open_lock(&self, identity: &TargetIdentity) -> Arc<Mutex<()>> {
        let mut locks = self.inner.target_open_locks.lock().await;
        Arc::clone(locks.entry(identity.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    pub(super) async fn target_lock(&self, identity: &TargetIdentity) -> Arc<Mutex<()>> {
        let mut locks = self.inner.target_locks.lock().await;
        Arc::clone(locks.entry(identity.clone()).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    #[cfg(windows)]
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
        state.bump_accounting_generation();
        drop(state);
        self.emit_status_changed();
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
        self.emit_status_changed();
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
        self.inner
            .store
            .layout()
            .managed_working_file_path(&session.identity, &session.local_name)
            .ok()
    }

    pub(super) fn enable_autostart_if_needed(&self, watching_sessions: usize) {
        if watching_sessions > 0 {
            self.inner.host.enable_autostart();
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
    #[cfg(any(windows, test))]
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

#[cfg(any(windows, test))]
#[derive(Clone, Debug)]
pub(super) struct ProtectedCapturePaths {
    pub workspace: PathBuf,
    pub selected: PathBuf,
    #[cfg_attr(not(windows), allow(dead_code))]
    pub staging: PathBuf,
}

#[cfg(any(windows, test))]
pub(super) fn capture_paths_for_working_copy(
    layout: &AutomaticStorageLayout,
    selected_path: &Path,
    staging_directory: &Path,
) -> Result<ProtectedCapturePaths, AutomaticRuntimeError> {
    let workspace = layout.root().to_path_buf();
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
pub(super) struct CachedWorkingObservation {
    pub(super) version: WorkingFileVersion,
    pub(super) file: WorkingFileObservation,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) struct WorkingFileVersion {
    pub(super) byte_len: u64,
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

pub(super) fn working_file_version(path: &Path) -> Option<WorkingFileVersion> {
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
    let path = layout.managed_working_file_path(&session.identity, &session.local_name).ok();
    let conflict_snapshot_bytes = session.queue.entries().iter().map(|entry| entry.snapshot.byte_length).sum();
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

#[cfg(any(windows, test))]
pub(super) fn compute_publication_backoff(attempt: u32, server_retry_after_ms: Option<u64>) -> Duration {
    let shift = attempt.min(10);
    let factor = 1_u32 << shift;
    let backoff = PUBLICATION_RETRY_INITIAL.saturating_mul(factor).min(PUBLICATION_RETRY_MAX);
    let clamped_server = server_retry_after_ms
        .map(Duration::from_millis)
        .map(|delay| delay.min(PUBLICATION_RETRY_MAX));
    match clamped_server {
        Some(server_delay) => backoff.max(server_delay),
        None => backoff,
    }
}

#[cfg(any(windows, test))]
pub(super) fn has_unresolved_receipt(session: &TargetSession) -> bool {
    session.uncertain_save.is_some()
        || session.queue.entries().iter().any(|entry| {
            matches!(
                entry.delivery,
                SnapshotDeliveryState::InFlight { .. }
                    | SnapshotDeliveryState::Uncertain { .. }
                    | SnapshotDeliveryState::RetainedLocalOnly { .. }
            )
        })
}

#[cfg(any(windows, test))]
pub(super) fn can_skip_capture_hash(
    session: &TargetSession,
    force_hash: bool,
    current_version: Option<WorkingFileVersion>,
    cached: Option<&(WorkingFileVersion, ContentDigest, Instant)>,
    now: Instant,
) -> bool {
    if force_hash {
        return false;
    }
    if session.attention.as_ref().is_some_and(|attention| {
        matches!(
            attention.reason,
            AttentionReason::WorkingFileMissing
                | AttentionReason::WorkingFileUnreadable
                | AttentionReason::StorageBudgetUnavailable
                | AttentionReason::StorageBudgetInvalid
                | AttentionReason::StorageFreeSpaceUnavailable
        )
    }) {
        return false;
    }
    let Some(current_version) = current_version else {
        return false;
    };
    let Some((cached_version, cached_digest, cached_at)) = cached else {
        return false;
    };
    if *cached_version != current_version {
        return false;
    }
    if now.saturating_duration_since(*cached_at) >= CAPTURE_STAT_SAFETY_REHASH_INTERVAL {
        return false;
    }
    let expected_digest = if session.queue.is_empty() {
        session.baseline_digest.as_ref()
    } else {
        session.queue.entries().last().map(|entry| &entry.snapshot.content_digest)
    };
    expected_digest == Some(cached_digest)
}

fn recovery_issue_kind_label(kind: RecoveryIssueKind) -> &'static str {
    match kind {
        RecoveryIssueKind::Io => "io",
        RecoveryIssueKind::CorruptJournal => "corrupt_journal",
        RecoveryIssueKind::UnsupportedVersion => "unsupported_version",
        RecoveryIssueKind::InconsistentState => "inconsistent_state",
        RecoveryIssueKind::UnsafeFilesystemObject => "unsafe_filesystem_object",
        RecoveryIssueKind::Oversized => "oversized",
        RecoveryIssueKind::ScanLimitReached => "scan_limit_reached",
    }
}

fn record_recovery_issue_kind(summary: &mut BTreeMap<String, usize>, label: &str) {
    *summary.entry(label.to_string()).or_insert(0) += 1;
}

#[derive(Default)]
pub(super) struct StartupPartialsSweepReport {
    pub unverified_files: usize,
    pub deleted_partials: usize,
    pub issues: Vec<StorageRecoveryIssue>,
}

fn is_file_read_only(metadata: &std::fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows::Win32::Storage::FileSystem::FILE_ATTRIBUTE_READONLY;
        metadata.file_attributes() & FILE_ATTRIBUTE_READONLY.0 != 0
    }
    #[cfg(not(windows))]
    {
        metadata.permissions().readonly()
    }
}

/// Sweep `partials/` strictly AFTER both `recover_initial_opens` and `load_inventory`.
///
/// - Counts every `*.unverified` file into `unverified_files` (never deletes them).
/// - Never deletes read-only (`FILE_ATTRIBUTE_READONLY`) files.
/// - Deletes writable `*.partial` files only when both inventories had no directory
///   or scan-limit errors, the target `<hash>` has no `StorageRecoveryIssue` and no
///   unreadable `.json` or `.opening` file on disk, and `<hash>` has no loaded
///   `pending_capture`.
pub(super) fn sweep_startup_partials(
    store: &AutomaticTargetStore,
    sessions: &BTreeMap<TargetIdentity, TargetSession>,
    blocked_journals: &BTreeSet<TargetIdentity>,
    initial_open_issues: &[StorageRecoveryIssue],
    initial_open_failed_identities: &BTreeSet<TargetIdentity>,
    inventory_issues: &[StorageRecoveryIssue],
    max_files: usize,
) -> StartupPartialsSweepReport {
    let mut report = StartupPartialsSweepReport::default();
    let layout = store.layout();
    let targets_dir = layout.target_journals_directory();
    let archived_dir = layout.archived_journals_directory();

    let mut had_directory_or_limit_error = false;
    let mut issue_identities: BTreeSet<TargetIdentity> = blocked_journals.clone();
    issue_identities.extend(initial_open_failed_identities.iter().cloned());

    for issue in initial_open_issues.iter().chain(inventory_issues.iter()) {
        if issue.kind == RecoveryIssueKind::ScanLimitReached || issue.path == targets_dir || issue.path == archived_dir {
            had_directory_or_limit_error = true;
            continue;
        }
        match issue
            .path
            .file_stem()
            .and_then(|stem| stem.to_str())
            .and_then(|stem| TargetIdentity::from_stable_hash(stem).ok())
        {
            Some(identity) => {
                issue_identities.insert(identity);
            }
            None => {
                had_directory_or_limit_error = true;
            }
        }
    }

    let roots = match std::fs::read_dir(layout.partials_root()) {
        Ok(entries) => entries,
        Err(error) if error.kind() == ErrorKind::NotFound => return report,
        Err(_) => {
            report.issues.push(StorageRecoveryIssue {
                path: layout.partials_root(),
                kind: RecoveryIssueKind::Io,
            });
            return report;
        }
    };

    let mut target_dirs = Vec::new();
    for entry in roots {
        let Ok(entry) = entry else {
            report.issues.push(StorageRecoveryIssue {
                path: layout.partials_root(),
                kind: RecoveryIssueKind::Io,
            });
            continue;
        };
        let path = entry.path();
        let Ok(metadata) = std::fs::symlink_metadata(&path) else {
            report.issues.push(StorageRecoveryIssue {
                path,
                kind: RecoveryIssueKind::Io,
            });
            continue;
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            report.issues.push(StorageRecoveryIssue {
                path,
                kind: RecoveryIssueKind::UnsafeFilesystemObject,
            });
            continue;
        }
        target_dirs.push(path);
    }
    target_dirs.sort();

    let mut processed = 0;
    for target_dir in target_dirs {
        let Some(identity) = target_dir
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix("target-"))
            .and_then(|hash| TargetIdentity::from_stable_hash(hash).ok())
        else {
            report.issues.push(StorageRecoveryIssue {
                path: target_dir,
                kind: RecoveryIssueKind::UnsafeFilesystemObject,
            });
            continue;
        };
        let Ok(validated_dir) = layout.validate_private_path(AutomaticStorageArea::Partials, &target_dir) else {
            report.issues.push(StorageRecoveryIssue {
                path: target_dir,
                kind: RecoveryIssueKind::UnsafeFilesystemObject,
            });
            continue;
        };

        let opening_absent = store
            .initial_open_path(&identity)
            .is_ok_and(|path| matches!(std::fs::symlink_metadata(&path), Err(error) if error.kind() == ErrorKind::NotFound));
        let journal_clean = layout
            .target_journal_path(&identity)
            .is_ok_and(|path| match std::fs::symlink_metadata(&path) {
                Err(error) if error.kind() == ErrorKind::NotFound => true,
                Ok(meta) if meta.is_file() && !meta.file_type().is_symlink() => sessions.contains_key(&identity),
                _ => false,
            });
        let target_eligible_for_partial_cleanup = !had_directory_or_limit_error
            && !issue_identities.contains(&identity)
            && opening_absent
            && journal_clean
            && !sessions.get(&identity).is_some_and(|session| session.pending_capture.is_some());

        let entries = match std::fs::read_dir(&validated_dir) {
            Ok(entries) => entries,
            Err(_) => {
                report.issues.push(StorageRecoveryIssue {
                    path: validated_dir,
                    kind: RecoveryIssueKind::Io,
                });
                continue;
            }
        };
        let mut paths = entries.flatten().map(|entry| entry.path()).collect::<Vec<_>>();
        paths.sort();
        for file_path in paths {
            if processed >= max_files {
                report.issues.push(StorageRecoveryIssue {
                    path: validated_dir,
                    kind: RecoveryIssueKind::ScanLimitReached,
                });
                return report;
            }
            processed += 1;
            let metadata = match std::fs::symlink_metadata(&file_path) {
                Ok(metadata) => metadata,
                Err(_) => {
                    report.issues.push(StorageRecoveryIssue {
                        path: file_path,
                        kind: RecoveryIssueKind::Io,
                    });
                    continue;
                }
            };
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                report.issues.push(StorageRecoveryIssue {
                    path: file_path,
                    kind: RecoveryIssueKind::UnsafeFilesystemObject,
                });
                continue;
            }
            let Some(name) = file_path.file_name().and_then(|value| value.to_str()) else {
                continue;
            };
            if name.ends_with(".unverified") {
                report.unverified_files += 1;
                continue;
            }
            if name.ends_with(".partial") && !is_file_read_only(&metadata) && target_eligible_for_partial_cleanup {
                let Ok(validated_file) = layout.validate_private_path(AutomaticStorageArea::Partials, &file_path) else {
                    report.issues.push(StorageRecoveryIssue {
                        path: file_path,
                        kind: RecoveryIssueKind::UnsafeFilesystemObject,
                    });
                    continue;
                };
                match crate::native_edit_safety::protected_capture::remove_immutable_file(&validated_file) {
                    Ok(()) => report.deleted_partials += 1,
                    Err(_) => report.issues.push(StorageRecoveryIssue {
                        path: file_path,
                        kind: RecoveryIssueKind::Io,
                    }),
                }
            }
        }
    }
    report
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
    use crate::sync::native_edit_client::{NativeEditGrantExchangeRequest, NativeEditPublicationCertainty, NativeEditSaveState};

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
        let capture_recovery::PendingCaptureRecovery::Recovered(recovered) =
            capture_recovery::recover_pending_snapshot(store.layout(), &state.sessions[&identity]).unwrap()
        else {
            panic!("expected promoted snapshot recovery");
        };
        state.commit_captured_snapshot(&store, &identity, recovered).unwrap();
        assert_eq!(state.accounting.usage().outstanding_reservations, 0);
        assert_eq!(state.accounting.usage().snapshots, size);
        let saved = store.load(&identity).unwrap();
        assert!(saved.pending_capture.is_none());
        assert_eq!(saved.queue.entries()[0].snapshot, snapshot);
        crate::native_edit_safety::protected_capture::remove_immutable_file(&working_snapshot).unwrap();
    }

    #[test]
    fn restart_promotes_sealed_partial_and_adopts_without_extra_space_reserved() {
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

        // Removing the working file still promotes the sealed read-only partial.
        std::fs::remove_file(&working).unwrap();
        let snapshot = SnapshotRecord::from_protected_capture(&pending, ContentDigest::from_bytes(bytes), size).unwrap();
        let promoted = store.layout().snapshot_path(&identity, &snapshot).unwrap();
        let capture_recovery::PendingCaptureRecovery::Recovered(promoted_record) =
            capture_recovery::recover_pending_snapshot(store.layout(), &session).unwrap()
        else {
            panic!("expected read-only full-size partial to promote into snapshots/");
        };
        assert_eq!(promoted_record, snapshot);
        assert!(!stage.exists());
        assert!(promoted.exists());

        // Ambiguous duplicate promoted snapshot fails closed without deleting anything.
        let unrelated = SnapshotRecord::from_protected_capture(&pending, ContentDigest::from_bytes(b"other edit"), size).unwrap();
        let ambiguous = store.layout().snapshot_path(&identity, &unrelated).unwrap();
        std::fs::write(&ambiguous, b"other edit").unwrap();
        assert!(capture_recovery::recover_pending_snapshot(store.layout(), &session).is_err());
        assert_eq!(std::fs::read(&ambiguous).unwrap(), b"other edit");
        std::fs::remove_file(ambiguous).unwrap();

        std::fs::write(&working, b"later edit").unwrap();
        let mut restarted = store.load(&identity).unwrap();
        let report = restarted.reconcile_after_restart(true, &BTreeSet::new(), 2);
        assert!(report.interrupted_capture_rescan_required);
        assert_eq!(restarted.pending_capture.as_ref(), Some(&pending));
        let mut state = RuntimeState::new();
        state.sessions.insert(identity.clone(), restarted);
        state.accounting = rebuild_storage_accounting_for_layout(store.layout(), &state.sessions, &[], 2 * size);
        assert_eq!(state.accounting.usage().total_charged, 2 * size);
        assert_eq!(state.accounting.usage().outstanding_reservations, 0);
        let capture_recovery::PendingCaptureRecovery::Recovered(recovered) =
            capture_recovery::recover_pending_snapshot(store.layout(), &state.sessions[&identity]).unwrap()
        else {
            panic!("expected promoted snapshot recovery after restart");
        };
        state.commit_captured_snapshot(&store, &identity, recovered).unwrap();
        assert_eq!(state.accounting.usage().total_charged, 2 * size);
        let stored = store.load(&identity).unwrap();
        assert!(stored.pending_capture.is_none());
        assert_eq!(stored.queue.entries()[0].snapshot, snapshot);
        assert_eq!(std::fs::read(working).unwrap(), b"later edit");
        crate::native_edit_safety::protected_capture::remove_immutable_file(&promoted).unwrap();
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

        let open_report = open::recover_initial_opens(&store).await;
        assert!(open_report.issues.is_empty());
        assert!(open_report.failed_identities.is_empty());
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
        accounting.set_reservation_partial_filename("res-1", active_partial).unwrap();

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
    fn reconcile_migration_journal_discards_missing_and_unmodified_records_but_keeps_modified() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().join("sambee-companion");

        let make_record = |id: &str, create_file: bool, write_sidecar: bool, same_mtime: bool| {
            let op_dir = root.join(id);
            std::fs::create_dir_all(&op_dir).unwrap();
            let working = op_dir.join(format!("{id}-copy.docx"));
            if create_file {
                std::fs::write(&working, b"content").unwrap();
            }
            let sidecar_path = op_dir.join("operation.json");
            if write_sidecar {
                let file_mtime = std::fs::metadata(&working)
                    .and_then(|m| m.modified())
                    .unwrap_or_else(|_| SystemTime::now());
                let original_mtime = if same_mtime {
                    file_mtime
                } else {
                    file_mtime - std::time::Duration::from_secs(60)
                };
                let sidecar = serde_json::json!({
                    "id": id,
                    "server_url": "https://sambee.example.com",
                    "connection_id": "conn-1",
                    "remote_path": format!("/docs/{id}.docx"),
                    "local_path": working,
                    "original_mtime": original_mtime,
                    "status": { "kind": "Editing" },
                });
                std::fs::write(&sidecar_path, serde_json::to_vec(&sidecar).unwrap()).unwrap();
            }
            migration::MigrationRecord {
                migration_id: id.to_string(),
                source_sidecar: sidecar_path,
                local_working_path: working,
                original_name: format!("{id}.docx"),
                state: MigrationState::NeedsRecovery,
                reason: "legacy".to_string(),
            }
        };

        let mut journal = migration::MigrationJournal {
            format_version: RUNTIME_FORMAT_VERSION,
            scan_complete: true,
            records: vec![
                make_record("missing", false, true, false),
                make_record("unmodified", true, true, true),
                make_record("no-sidecar", true, false, false),
                make_record("modified", true, true, false),
            ],
        };

        assert!(migration::reconcile_migration_journal(&mut journal));
        assert_eq!(journal.records[0].state, MigrationState::Discarded);
        assert_eq!(journal.records[1].state, MigrationState::Discarded);
        assert_eq!(journal.records[2].state, MigrationState::NeedsRecovery);
        assert_eq!(journal.records[3].state, MigrationState::NeedsRecovery);
        assert!(!migration::reconcile_migration_journal(&mut journal));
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
        assert_eq!(
            dirty.len(),
            4,
            "the 4 unprocessed dirty targets must remain dirty for the next cycle"
        );

        let (second_batch, _) = select_worker_batch_identities(&all, &mut cursor, &mut dirty, false, 16);
        assert_eq!(
            dirty.len(),
            0,
            "remaining 4 dirty targets must be scheduled and cleared in the next batch"
        );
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
            assert!(
                batch2_ids.contains(tail),
                "tail dirty target must not be starved by repeated front events"
            );
        }
    }

    #[test]
    fn observer_path_matcher_extracts_identity_from_target_prefixed_working_directories() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let session = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        let working_file = layout.managed_working_file_path(&session.identity, &session.local_name).unwrap();
        let sibling_file = layout.target_working_directory(&session.identity).unwrap().join("~$report.docx");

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
        assert!(session
            .try_begin_verified_publication(&snapshot, PublicationAttempt::new("save", "1", 2).unwrap())
            .unwrap());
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
        session
            .mark_removed(&check, super::super::automatic::RemovalReason::UserRequested, 2)
            .unwrap();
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

    #[test]
    fn capture_stat_caching_skips_clean_and_queued_but_catches_replacements_missing_and_safety_net() {
        let temp = tempfile::tempdir().unwrap();
        let file_a = temp.path().join("doc.docx");
        std::fs::write(&file_a, b"baseline").unwrap();
        let version_a = working_file_version(&file_a).unwrap();

        let mut session = test_retained_session("account", "https://sambee.example.com", 1);
        let baseline = session.baseline_digest.clone().unwrap();
        let now = Instant::now();
        let cached_clean = (version_a, baseline.clone(), now);

        // Clean watching session skips re-hash on periodic tick.
        assert!(can_skip_capture_hash(&session, false, Some(version_a), Some(&cached_clean), now));
        // Watcher event / explicit rescan (force_hash = true) always hashes.
        assert!(!can_skip_capture_hash(&session, true, Some(version_a), Some(&cached_clean), now));
        // Missing metadata (None) never matches.
        assert!(!can_skip_capture_hash(&session, false, None, Some(&cached_clean), now));
        // Safety-net periodic re-hash triggers after 60s.
        assert!(!can_skip_capture_hash(
            &session,
            false,
            Some(version_a),
            Some(&cached_clean),
            now + CAPTURE_STAT_SAFETY_REHASH_INTERVAL
        ));

        // Queued watching session skips re-hash when cached digest matches newest queued snapshot.
        let edited_bytes = b"edited!!";
        let edited_digest = ContentDigest::from_bytes(edited_bytes);
        session.begin_capture("res-1", 1).unwrap();
        let snap = SnapshotRecord::new(1, edited_digest.clone(), edited_bytes.len() as u64, 1).unwrap();
        session.complete_capture(snap, 1).unwrap();
        let cached_queued = (version_a, edited_digest.clone(), now);
        assert!(can_skip_capture_hash(
            &session,
            false,
            Some(version_a),
            Some(&cached_queued),
            now + Duration::from_secs(10)
        ));
        // Stale baseline digest must NOT match when queue is non-empty.
        assert!(!can_skip_capture_hash(&session, false, Some(version_a), Some(&cached_clean), now));

        // Same-length atomic replacement changes file identity (inode/FileId) -> must re-hash.
        let replacement = temp.path().join("doc.tmp");
        std::fs::write(&replacement, b"REPLACED").unwrap();
        std::fs::rename(&replacement, &file_a).unwrap();
        let version_b = working_file_version(&file_a).unwrap();
        assert_ne!(version_a, version_b);
        assert!(!can_skip_capture_hash(&session, false, Some(version_b), Some(&cached_queued), now));
    }

    #[tokio::test]
    async fn unrevoked_removed_journals_stay_in_targets_survive_archive_cap_and_allow_reopen_recovery() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let store = AutomaticTargetStore::new(layout.clone());

        // Populate 260 archived sessions (> MAX_ARCHIVED_SESSIONS = 256).
        for index in 0..260 {
            let scope = VerifiedTargetScope::new(
                "00000000-0000-0000-0000-000000000001",
                "https://sambee.example.com",
                "1",
                "00000000-0000-0000-0000-000000000003",
                format!("docs/old-{index:03}.docx"),
            )
            .unwrap();
            let mut old = TargetSession::new(
                scope,
                format!("old-{index:03}.docx"),
                format!("old-{index:03}.docx"),
                ContentDigest::from_bytes(b"baseline"),
                test_grant(&format!("old-{index}")),
            )
            .unwrap();
            old.stop_watching().unwrap();
            let check = RemovalCheck {
                working_file: Some(WorkingFileObservation {
                    content_digest: old.baseline_digest.clone().unwrap(),
                    byte_length: 8,
                    observed_at_epoch_seconds: 1,
                }),
                file_identity_verified: true,
                app_in_use: Some(false),
            };
            old.mark_removed_with_revocation(&check, super::super::automatic::RemovalReason::UserRequested, true, 10)
                .unwrap();
            store.save(&old).unwrap();
        }

        // Create a Removed session with pending_grant_revocation = true.
        let mut pending_revocation = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        let id = pending_revocation.identity.clone();
        pending_revocation.stop_watching().unwrap();
        let check = RemovalCheck {
            working_file: Some(WorkingFileObservation {
                content_digest: pending_revocation.baseline_digest.clone().unwrap(),
                byte_length: 8,
                observed_at_epoch_seconds: 1,
            }),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        pending_revocation
            .mark_removed_with_revocation(&check, super::super::automatic::RemovalReason::UserRequested, false, 10)
            .unwrap();
        assert!(pending_revocation.pending_grant_revocation);
        store.save(&pending_revocation).unwrap();

        // Must remain in targets/ (not archived/) and survive load_inventory(MAX_ARCHIVED_SESSIONS).
        assert!(layout.target_journal_path(&id).unwrap().exists());
        assert!(!layout.archived_journal_path(&id).unwrap().exists());
        let inventory = store.load_inventory(MAX_ARCHIVED_SESSIONS);
        assert!(inventory
            .sessions
            .iter()
            .any(|session| session.identity == id && session.pending_grant_revocation));
        // load_directory_into must NOT have archived it while pending_grant_revocation is true.
        assert!(layout.target_journal_path(&id).unwrap().exists());

        // Reopen-after-remove crash recovery: targets/<hash>.json is Removed { pending_grant_revocation: true },
        // targets/<hash>.opening is Active, and renamed working file is on disk -> commits new Active session!
        let reopened = test_retained_session("00000000-0000-0000-0000-000000000001", "https://sambee.example.com", 1);
        layout.ensure_target_directories(&id).unwrap();
        let working_path = layout.managed_working_file_path(&id, &reopened.local_name).unwrap();
        std::fs::write(&working_path, b"baseline").unwrap();
        store.save_initial_open(&reopened).unwrap();
        let report = open::recover_initial_opens(&store).await;
        assert!(report.issues.is_empty());
        assert!(report.failed_identities.is_empty());
        let recovered = store.load(&id).unwrap();
        assert_eq!(recovered.lifecycle, TargetLifecycle::Active);
        assert!(!store.initial_open_path(&id).unwrap().exists());

        // Completing pending grant revocation archives the Removed journal out of targets/.
        pending_revocation.complete_pending_grant_revocation(20);
        store.save(&pending_revocation).unwrap();
        assert!(!layout.target_journal_path(&id).unwrap().exists());
        assert!(layout.archived_journal_path(&id).unwrap().exists());
    }

    #[test]
    fn publication_backoff_doubles_honors_clamped_retry_after_and_preserves_unresolved_receipt() {
        assert_eq!(compute_publication_backoff(0, None), Duration::from_secs(5));
        assert_eq!(compute_publication_backoff(1, None), Duration::from_secs(10));
        assert_eq!(compute_publication_backoff(2, None), Duration::from_secs(20));
        assert_eq!(compute_publication_backoff(3, None), Duration::from_secs(40));
        assert_eq!(compute_publication_backoff(4, None), Duration::from_secs(80));
        assert_eq!(compute_publication_backoff(5, None), Duration::from_secs(160));
        assert_eq!(compute_publication_backoff(6, None), Duration::from_secs(300));
        assert_eq!(compute_publication_backoff(20, None), Duration::from_secs(300));
        // Server retry_after_ms overrides smaller backoff and is clamped to 300s.
        assert_eq!(compute_publication_backoff(0, Some(45_000)), Duration::from_secs(45));
        assert_eq!(compute_publication_backoff(0, Some(900_000)), Duration::from_secs(300));
        assert_eq!(compute_publication_backoff(3, Some(10_000)), Duration::from_secs(40));

        // commit_captured_snapshot keeps backoff intact when an unresolved receipt exists,
        // and resets it when no unresolved receipt exists.
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let store = AutomaticTargetStore::new(layout.clone());
        let mut state = RuntimeState::new();
        let mut session = test_retained_session("account", "https://sambee.example.com", 1);
        let id = session.identity.clone();
        layout.ensure_target_directories(&id).unwrap();

        // Enqueue snap1 and mark it uncertain.
        session.begin_capture("r1", 1).unwrap();
        let snap1 = SnapshotRecord::new(1, ContentDigest::from_bytes(b"v1"), 2, 1).unwrap();
        session.complete_capture(snap1.clone(), 1).unwrap();
        session
            .try_begin_verified_publication(&snap1, PublicationAttempt::new("save-1", "1", 2).unwrap())
            .unwrap();
        session.mark_publication_uncertain("save-1", 3).unwrap();

        // Start a second capture while snap1 is still uncertain and backoff is elevated.
        let pending2 = session.begin_protected_capture(Uuid::new_v4(), 2, 4).unwrap();
        let snap2 = SnapshotRecord::from_protected_capture(&pending2, ContentDigest::from_bytes(b"v2"), 2).unwrap();
        state.sessions.insert(id.clone(), session);
        let now = Instant::now();
        state.retries.entry(id.clone()).or_default().defer_publication_backoff(None, now);
        state.retries.entry(id.clone()).or_default().defer_publication_backoff(None, now);
        assert_eq!(state.retries[&id].publication_attempt, 2);

        state.commit_captured_snapshot(&store, &id, snap2).unwrap();
        assert_eq!(
            state.retries[&id].publication_attempt, 2,
            "unresolved receipt backoff must stay intact when a new capture commits"
        );

        // Once the uncertain receipt resolves (no unresolved receipt left), a new capture commit resets backoff.
        let mut clean_session = test_retained_session("account", "https://sambee.example.com", 2);
        let clean_id = clean_session.identity.clone();
        layout.ensure_target_directories(&clean_id).unwrap();
        let pending_clean = clean_session.begin_protected_capture(Uuid::new_v4(), 2, 1).unwrap();
        let snap_clean = SnapshotRecord::from_protected_capture(&pending_clean, ContentDigest::from_bytes(b"v3"), 2).unwrap();
        state.sessions.insert(clean_id.clone(), clean_session);
        state
            .retries
            .entry(clean_id.clone())
            .or_default()
            .defer_publication_backoff(None, now);
        assert_eq!(state.retries[&clean_id].publication_attempt, 1);
        state.commit_captured_snapshot(&store, &clean_id, snap_clean).unwrap();
        assert_eq!(state.retries[&clean_id].publication_attempt, 0);
        assert!(state.retries[&clean_id].publication_not_before.is_none());
    }

    #[test]
    fn writable_partial_recovery_and_startup_sweep_handle_incomplete_unverified_and_corrupt_journals() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let store = AutomaticTargetStore::new(layout.clone());

        // 1. Writable incomplete partial is safely deleted.
        let mut incomplete_session = test_retained_session("account", "https://sambee.example.com", 1);
        let inc_id = incomplete_session.identity.clone();
        layout.ensure_target_directories(&inc_id).unwrap();
        let inc_pending = incomplete_session.begin_protected_capture(Uuid::new_v4(), 10, 1).unwrap();
        let inc_partial = layout.partial_path(&inc_id, &inc_pending.staging_basename().unwrap()).unwrap();
        std::fs::write(&inc_partial, b"short").unwrap();
        assert_eq!(
            capture_recovery::recover_pending_snapshot(&layout, &incomplete_session).unwrap(),
            capture_recovery::PendingCaptureRecovery::Aborted {
                retained_unverified: false
            }
        );
        assert!(!inc_partial.exists());

        // 2. Writable full-size partial is renamed to *.unverified before clearing pending_capture,
        // survives a stop right after rename (before clearing pending_capture) and two restarts after clearing.
        let mut full_session = test_retained_session("account", "https://sambee.example.com", 2);
        let full_id = full_session.identity.clone();
        layout.ensure_target_directories(&full_id).unwrap();
        let full_pending = full_session.begin_protected_capture(Uuid::new_v4(), 10, 1).unwrap();
        let full_basename = full_pending.staging_basename().unwrap();
        let full_partial = layout.partial_path(&full_id, &full_basename).unwrap();
        let full_unverified = layout
            .partial_path(&full_id, &format!("{}.unverified", full_basename.strip_suffix(".partial").unwrap()))
            .unwrap();
        std::fs::write(&full_partial, b"0123456789").unwrap();
        store.save(&full_session).unwrap();

        assert_eq!(
            capture_recovery::recover_pending_snapshot(&layout, &full_session).unwrap(),
            capture_recovery::PendingCaptureRecovery::Aborted { retained_unverified: true }
        );
        assert!(!full_partial.exists());
        assert_eq!(std::fs::read(&full_unverified).unwrap(), b"0123456789");

        // (a) Simulated crash immediately after rename, before pending_capture is cleared:
        let sessions_before_clear = BTreeMap::from([(full_id.clone(), full_session.clone())]);
        let sweep_a = sweep_startup_partials(&store, &sessions_before_clear, &BTreeSet::new(), &[], &BTreeSet::new(), &[], 1024);
        assert_eq!(sweep_a.unverified_files, 1);
        assert!(full_unverified.exists());
        // Next recovery pass clears pending_capture without queuing an upload.
        assert_eq!(
            capture_recovery::recover_pending_snapshot(&layout, &full_session).unwrap(),
            capture_recovery::PendingCaptureRecovery::Aborted {
                retained_unverified: false
            }
        );
        full_session.abort_capture();
        store.save(&full_session).unwrap();
        assert!(full_session.queue.is_empty());

        // (b) Two consecutive restarts after pending_capture is cleared keep *.unverified and recovery_issues > 0.
        let sessions_after_clear = BTreeMap::from([(full_id.clone(), full_session.clone())]);
        for _ in 0..2 {
            let sweep = sweep_startup_partials(&store, &sessions_after_clear, &BTreeSet::new(), &[], &BTreeSet::new(), &[], 1024);
            assert_eq!(sweep.unverified_files, 1);
            assert!(full_unverified.exists());
        }

        // 3. Corrupt targets/<hash>.json next to a sealed .partial AND a writable .partial keeps both intact,
        // while a confirmed-orphan writable .partial under a clean target is deleted.
        let corrupt_session = test_retained_session("account", "https://sambee.example.com", 3);
        let corrupt_id = corrupt_session.identity.clone();
        layout.ensure_target_directories(&corrupt_id).unwrap();
        let corrupt_journal = layout.target_journal_path(&corrupt_id).unwrap();
        std::fs::write(&corrupt_journal, b"{corrupt-json").unwrap();
        let sealed_under_corrupt = layout.partial_path(&corrupt_id, "capture-1.partial").unwrap();
        std::fs::write(&sealed_under_corrupt, b"sealed").unwrap();
        let mut perms = std::fs::metadata(&sealed_under_corrupt).unwrap().permissions();
        perms.set_readonly(true);
        std::fs::set_permissions(&sealed_under_corrupt, perms).unwrap();
        let writable_under_corrupt = layout.partial_path(&corrupt_id, "capture-2.partial").unwrap();
        std::fs::write(&writable_under_corrupt, b"writable").unwrap();

        // Also place an orphan snapshot under the corrupt journal and verify accounting charges it.
        let orphan_snap = layout.target_snapshot_directory(&corrupt_id).unwrap().join("orphan.snapshot");
        std::fs::write(&orphan_snap, vec![1_u8; 321]).unwrap();

        // Place an orphan writable .partial under a healthy target with no pending_capture.
        let orphan_writable = layout.partial_path(&full_id, "stale-orphan.partial").unwrap();
        std::fs::write(&orphan_writable, b"stale").unwrap();

        let inventory = store.load_inventory(MAX_ARCHIVED_SESSIONS);
        assert_eq!(inventory.issues.len(), 1);
        let loaded_map: BTreeMap<TargetIdentity, TargetSession> = inventory
            .sessions
            .into_iter()
            .map(|session| (session.identity.clone(), session))
            .collect();
        let sweep = sweep_startup_partials(
            &store,
            &loaded_map,
            &BTreeSet::new(),
            &[],
            &BTreeSet::new(),
            &inventory.issues,
            1024,
        );
        assert_eq!(sweep.unverified_files, 1);
        assert_eq!(sweep.deleted_partials, 1);
        assert!(!orphan_writable.exists(), "confirmed-orphan writable partial must be deleted");
        assert!(
            sealed_under_corrupt.exists(),
            "sealed partial next to corrupt journal must stay intact"
        );
        assert!(
            writable_under_corrupt.exists(),
            "writable partial next to corrupt journal must stay intact"
        );
        assert!(full_unverified.exists());

        let accounted = rebuild_storage_accounting_for_layout(&layout, &loaded_map, &[], 10_000);
        assert_eq!(
            accounted.usage().snapshots,
            321,
            "orphan snapshots under corrupt journals must be charged to storage usage"
        );

        crate::native_edit_safety::protected_capture::remove_immutable_file(&sealed_under_corrupt).unwrap();
    }

    #[test]
    fn async_accounting_generation_invalidates_stale_scans_and_idle_refresh_checks_60s() {
        let temp = tempfile::tempdir().unwrap();
        let layout = AutomaticStorageLayout::from_app_data_directory(temp.path().canonicalize().unwrap()).unwrap();
        let session = test_retained_session("account", "https://sambee.example.com", 1);
        let id = session.identity.clone();
        layout.ensure_target_directories(&id).unwrap();

        let mut state = RuntimeState::new();
        state.sessions.insert(id.clone(), session);
        let scan_gen = state.accounting_generation;
        // Simulate an in-flight spawn_blocking scan finishing after a concurrent reservation bumped generation.
        let stale_scan = rebuild_storage_accounting_for_layout(&layout, &state.sessions, &[], 10_000);
        state
            .accounting
            .reserve_snapshot_capture("res-concurrent", id.clone(), 500, 10_000)
            .unwrap();
        state.bump_accounting_generation();
        let now = Instant::now();
        let discarded = state.commit_accounting_refresh(scan_gen, stale_scan, now);
        assert!(
            !discarded.committed && !discarded.changed,
            "stale scan must be discarded when accounting_generation changed"
        );
        assert!(state.last_accounting_refresh.is_none());
        assert_eq!(state.last_committed_accounting_generation, None);
        assert_eq!(state.accounting.usage().outstanding_reservations, 500);
        // Even with zero active sessions and zero charged bytes, a discarded scan
        // must NOT mark the new generation as scanned.
        assert!(worker::should_refresh_worker_accounting(
            state.accounting_generation,
            state.last_committed_accounting_generation,
            false,
            false,
            0,
            state.last_accounting_refresh,
            now
        ));

        // Fresh scan at current generation commits cleanly and records the committed generation.
        let fresh_gen = state.accounting_generation;
        let active_reservations = state.accounting.reservations().cloned().collect::<Vec<_>>();
        let fresh_scan = rebuild_storage_accounting_for_layout(&layout, &state.sessions, &active_reservations, 10_000);
        let committed = state.commit_accounting_refresh(fresh_gen, fresh_scan, now);
        assert!(committed.committed);
        assert_eq!(state.last_committed_accounting_generation, Some(fresh_gen));
        assert_eq!(state.last_accounting_refresh, Some(now));

        // Idle refresh triggers after 60s when total_charged > 0, or on working_root event.
        assert!(!worker::should_refresh_worker_accounting(
            fresh_gen,
            Some(fresh_gen),
            false,
            false,
            500,
            Some(now),
            now + Duration::from_secs(30)
        ));
        assert!(worker::should_refresh_worker_accounting(
            fresh_gen,
            Some(fresh_gen),
            false,
            false,
            500,
            Some(now),
            now + Duration::from_secs(60)
        ));
        assert!(worker::should_refresh_worker_accounting(
            fresh_gen,
            Some(fresh_gen),
            false,
            true,
            0,
            Some(now),
            now + Duration::from_secs(5)
        ));
    }

    #[tokio::test]
    async fn receipt_fence_errors_route_to_backoff_instead_of_bypassing_delay() {
        use crate::sync::automatic::NativeEditPublicationMode;
        use crate::sync::native_edit_client::{
            NativeEditBackendProblem, NativeEditDestination, NativeEditId, NativeEditPublicationResponse, NativeEditSha256,
        };

        let ready_receipt = NativeEditPublicationResponse {
            contract_version: "v1".to_string(),
            save_id: NativeEditId::new(Uuid::new_v4()),
            state: NativeEditSaveState::Ready,
            publication_certainty: NativeEditPublicationCertainty::NotDispatched,
            destination: NativeEditDestination {
                connection_id: NativeEditId::new(Uuid::new_v4()),
                destination_revision: 1,
                server_scope: "scope".to_string(),
                host: "files.local".to_string(),
                port: 445,
                share: "share".to_string(),
                path_prefix: String::new(),
                canonical_target: "docs/report.docx".to_string(),
                publication_path: "docs/report.docx".to_string(),
            },
            content_sha256: NativeEditSha256::parse(&"a".repeat(64)).unwrap(),
            content_size: 4,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            reused: false,
            completed_at: None,
            failure_code: None,
            failure_message: None,
            failure_retryable: false,
            receipt_available: false,
        };

        // 1. Ready lookup -> transient fence failure returns Failed with retry_after_ms intact.
        let ready_fence_outcome = worker::resolve_receipt_fetch(
            Ok(ready_receipt),
            None,
            |_| Ok(()),
            |mode| async move {
                assert!(mode.is_none());
                Err(NativeEditClientError::RetryablePreDispatch {
                    operation: "publication cancel",
                    message: "busy".to_string(),
                    retry_after_ms: Some(45_000),
                    source: None,
                })
            },
        )
        .await
        .unwrap();
        match ready_fence_outcome {
            worker::ReceiptFetchAction::Failed(error) => {
                assert_eq!(error.retry_after_ms(), Some(45_000));
                assert_eq!(compute_publication_backoff(0, error.retry_after_ms()), Duration::from_secs(45));
            }
            _ => panic!("expected transient ready-fence error to route through handle_network_attention/backoff"),
        }

        // 2. receipt_not_found lookup with unstarted_mode -> transient fence failure returns Failed with retry_after_ms intact.
        let not_found_error = || NativeEditClientError::BackendRejected {
            operation: "receipt lookup",
            problem: NativeEditBackendProblem {
                status: 404,
                code: Some("receipt_not_found".to_string()),
                message: "not found".to_string(),
                recoverable: false,
                mutation_uncertain: false,
                retry_after_ms: None,
            },
        };
        let absent_fence_outcome = worker::resolve_receipt_fetch(
            Err(not_found_error()),
            Some(NativeEditPublicationMode::Replace),
            |_| Ok(()),
            |mode| async move {
                assert_eq!(mode, Some(NativeEditPublicationMode::Replace));
                Err(NativeEditClientError::RetryablePreDispatch {
                    operation: "publication cancel",
                    message: "rate limited".to_string(),
                    retry_after_ms: Some(90_000),
                    source: None,
                })
            },
        )
        .await
        .unwrap();
        match absent_fence_outcome {
            worker::ReceiptFetchAction::Failed(error) => {
                assert_eq!(error.retry_after_ms(), Some(90_000));
                assert_eq!(compute_publication_backoff(0, error.retry_after_ms()), Duration::from_secs(90));
            }
            _ => panic!("expected transient absent-fence error to route through handle_network_attention/backoff"),
        }

        // 3. receipt_not_found on fence (older server) defers via backoff.
        let older_server_outcome = worker::resolve_receipt_fetch(
            Err(not_found_error()),
            Some(NativeEditPublicationMode::Replace),
            |_| Ok(()),
            |_| async move { Err(not_found_error()) },
        )
        .await
        .unwrap();
        assert!(matches!(
            older_server_outcome,
            worker::ReceiptFetchAction::Deferred { retry_after_ms: None }
        ));
    }

    #[test]
    fn snapshot_export_allows_only_active_queued_snapshots_and_rejects_cleanup_and_removed() {
        let mut session = test_retained_session("account", "https://sambee.example.com", 1);
        session.begin_capture("r1", 1).unwrap();
        let snap1 = SnapshotRecord::new(1, ContentDigest::from_bytes(b"v1"), 2, 1).unwrap();
        session.complete_capture(snap1.clone(), 1).unwrap();
        // Second capture supersedes snap1 into pending_snapshot_cleanup.
        session.begin_capture("r2", 2).unwrap();
        let snap2 = SnapshotRecord::new(2, ContentDigest::from_bytes(b"v2"), 2, 2).unwrap();
        session.complete_capture(snap2.clone(), 2).unwrap();

        assert_eq!(recovery::exportable_snapshot(&session, &snap2.snapshot_id).unwrap(), &snap2);
        assert!(
            recovery::exportable_snapshot(&session, &snap1.snapshot_id).is_err(),
            "snapshots moved to pending_snapshot_cleanup must not be exportable"
        );

        session.lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: 3,
            reason: super::super::automatic::RemovalReason::UserRequested,
        };
        assert!(
            recovery::exportable_snapshot(&session, &snap2.snapshot_id).is_err(),
            "removed sessions must never export snapshots"
        );
    }

    #[test]
    fn fenced_rejection_attention_pauses_on_result_uncertain_and_keeps_retryable_errors_retryable() {
        use crate::sync::native_edit_client::NativeEditBackendProblem;

        let prior_uncertain = NativeEditClientError::ResultUncertain {
            operation: "publication intent",
            save_id: None,
            message: "A prior save for this target has unresolved publication state.".to_string(),
        };
        assert_eq!(
            worker::fenced_rejection_attention(Some("cancelled_before_upload"), Some(&prior_uncertain)),
            Some(AttentionReason::RemoteStateUnverified)
        );
        // Only a cancelled_before_upload fence triggers this classification.
        assert_eq!(
            worker::fenced_rejection_attention(Some("staging_timeout"), Some(&prior_uncertain)),
            None
        );

        let retryable = NativeEditClientError::RetryablePreDispatch {
            operation: "publication intent",
            message: "temporary".to_string(),
            retry_after_ms: None,
            source: None,
        };
        assert_eq!(
            worker::fenced_rejection_attention(Some("cancelled_before_upload"), Some(&retryable)),
            None
        );

        let lock_conflict = NativeEditClientError::LockConflictOrLost {
            problem: NativeEditBackendProblem {
                status: 409,
                code: Some("lock_conflict".to_string()),
                message: "locked".to_string(),
                recoverable: true,
                mutation_uncertain: false,
                retry_after_ms: None,
            },
        };
        assert_eq!(
            worker::fenced_rejection_attention(Some("cancelled_before_upload"), Some(&lock_conflict)),
            None
        );
    }

    #[test]
    fn network_error_attention_surfaces_permanent_4xx_426_501_and_keeps_5xx_in_backoff() {
        use crate::sync::native_edit_client::NativeEditBackendProblem;

        let problem = |status: u16, code: Option<&str>, recoverable: bool| NativeEditBackendProblem {
            status,
            code: code.map(str::to_string),
            message: "error".to_string(),
            recoverable,
            mutation_uncertain: false,
            retry_after_ms: None,
        };

        assert_eq!(
            worker::network_error_attention(&NativeEditClientError::UnsupportedOrUpgrade {
                problem: problem(426, Some("companion_version_unsupported"), false),
            }),
            Some(AttentionReason::RemoteStateUnverified)
        );
        assert_eq!(
            worker::network_error_attention(&NativeEditClientError::UnsupportedSmbPublication {
                problem: problem(501, Some("protected_publication_unsupported"), false),
            }),
            Some(AttentionReason::RemoteStateUnverified)
        );
        assert_eq!(
            worker::network_error_attention(&NativeEditClientError::BackendRejected {
                operation: "lock acquire",
                problem: problem(404, None, false),
            }),
            Some(AttentionReason::RemoteStateUnverified)
        );
        assert_eq!(
            worker::network_error_attention(&NativeEditClientError::BackendRejected {
                operation: "lock acquire",
                problem: problem(409, Some("smb_target_unverified"), false),
            }),
            Some(AttentionReason::RemoteStateUnverified)
        );
        // Transient 5xx proxy/backend responses must remain in exponential backoff.
        assert_eq!(
            worker::network_error_attention(&NativeEditClientError::BackendRejected {
                operation: "lock acquire",
                problem: problem(502, None, false),
            }),
            None
        );
        assert_eq!(
            worker::network_error_attention(&NativeEditClientError::RetryablePreDispatch {
                operation: "lock acquire",
                message: "temporary".to_string(),
                retry_after_ms: Some(1000),
                source: None,
            }),
            None
        );
    }

    fn write_clean_session_on_disk(
        runtime: &AutomaticNativeEditRuntime,
        index: u64,
        bytes: &[u8],
        age_seconds: u64,
        observation: ObservationState,
    ) -> (TargetSession, PathBuf) {
        let scope = VerifiedTargetScope::new(
            "account",
            "https://sambee.example.com",
            "1",
            "00000000-0000-0000-0000-000000000003",
            format!("docs/report-{index}.docx"),
        )
        .unwrap();
        let digest = ContentDigest::from_bytes(bytes);
        let local_name = format!("report-{index}.docx");
        let mut session = TargetSession::new(scope, local_name.clone(), local_name, digest, test_grant(&index.to_string())).unwrap();
        session.server_url = Some("https://sambee.example.com".to_string());
        session.backend_server_scope = Some("backend-scope".to_string());
        session.observation = observation;
        session.state_changed_at_epoch_seconds = epoch_seconds().saturating_sub(age_seconds);
        let working_dir = runtime.inner.store.layout().target_working_directory(&session.identity).unwrap();
        std::fs::create_dir_all(&working_dir).unwrap();
        let working_file = runtime.working_path(&session).unwrap();
        std::fs::write(&working_file, bytes).unwrap();
        runtime.inner.store.save(&session).unwrap();
        (session, working_file)
    }

    #[tokio::test]
    async fn local_storage_budget_is_preserved_as_fallback_and_restored_when_authority_changes() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().canonicalize().unwrap();
        let pairing = Arc::new(crate::server::pairing::PairingState::new());
        pairing.set_test_authority(Some("https://sambee.example.com"));
        let authority_gen = pairing.settings_authority().unwrap().generation;

        let runtime = AutomaticNativeEditRuntime::new_for_test(&data_dir, Some(Arc::clone(&pairing))).unwrap();
        let custom_budget = 64_u64 * 1024 * 1024 * 1024;
        std::fs::write(
            runtime.inner.store.layout().journals_root().join(STORAGE_LEDGER_JOURNAL),
            format!(r#"{{"budget_bytes":{custom_budget}}}"#),
        )
        .unwrap();
        // Legacy session with stale StorageBudgetInvalid attention should clear on startup.
        let (mut stale, _) = write_clean_session_on_disk(&runtime, 1, b"hello", 10, ObservationState::Watching);
        stale.record_attention(AttentionReason::StorageBudgetInvalid, None, epoch_seconds());
        runtime.inner.store.save(&stale).unwrap();

        runtime.start().await.unwrap();
        let initial = runtime.storage_summary().await;
        assert_eq!(initial.budget_bytes, Some(custom_budget));
        assert!(!initial.policy_synced);
        assert_eq!(initial.auto_cleanup_enabled, None);
        assert_eq!(initial.cleanup_retention_hours, None);
        let restored_session = runtime.load_session(&stale.identity).await.unwrap();
        assert_eq!(restored_session.attention, None);
        assert_eq!(restored_session.sync_phase, SyncPhase::Idle);

        // Applying managed policy overrides budget and sets synced metadata.
        runtime
            .apply_managed_policy(ActiveNativeEditPolicy {
                policy: NativeEditPolicy {
                    storage_budget_gib: 16,
                    auto_cleanup_enabled: true,
                    cleanup_retention_hours: 8,
                },
                origin: "https://sambee.example.com".to_string(),
                authority_generation: authority_gen,
            })
            .await;
        let managed = runtime.storage_summary().await;
        assert_eq!(managed.budget_bytes, Some(16 * 1024 * 1024 * 1024));
        assert!(managed.policy_synced);
        assert_eq!(managed.auto_cleanup_enabled, Some(true));
        assert_eq!(managed.cleanup_retention_hours, Some(8));

        // Switching authority clears managed policy and reverts to custom local fallback.
        pairing.set_test_authority(Some("https://other.example.com"));
        runtime.reconcile_policy_authority(&pairing).await;
        let reverted = runtime.storage_summary().await;
        assert_eq!(reverted.budget_bytes, Some(custom_budget));
        assert!(!reverted.policy_synced);
        assert_eq!(reverted.auto_cleanup_enabled, None);

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn invalid_local_budget_falls_back_to_default_never_zero() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().canonicalize().unwrap();
        let runtime = AutomaticNativeEditRuntime::new_for_test(&data_dir, None).unwrap();
        std::fs::write(
            runtime.inner.store.layout().journals_root().join(STORAGE_LEDGER_JOURNAL),
            br#"{"budget_bytes":0}"#,
        )
        .unwrap();
        runtime.start().await.unwrap();
        assert_eq!(runtime.storage_summary().await.budget_bytes, Some(DEFAULT_STORAGE_BUDGET_BYTES));
        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn auto_cleanup_is_disabled_until_policy_synced_and_removes_old_clean_copies_and_empty_dir() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().canonicalize().unwrap();
        let pairing = Arc::new(crate::server::pairing::PairingState::new());
        pairing.set_test_authority(Some("https://sambee.example.com"));
        let authority_gen = pairing.settings_authority().unwrap().generation;

        let runtime = AutomaticNativeEditRuntime::new_for_test(&data_dir, Some(Arc::clone(&pairing))).unwrap();
        let ten_hours = 10 * 3600;
        let (watching_old, watching_path) =
            write_clean_session_on_disk(&runtime, 1, b"clean watching", ten_hours, ObservationState::Watching);
        let (stopped_old, stopped_path) =
            write_clean_session_on_disk(&runtime, 2, b"clean stopped", ten_hours, ObservationState::NotWatching);
        // Add a sibling file inside stopped_old's working directory to verify sibling preservation.
        let sibling_path = stopped_path.parent().unwrap().join("~$temp.docx");
        std::fs::write(&sibling_path, b"office lock").unwrap();
        // Ensure private snapshots/partials directories remain untouched.
        let snapshots_dir = runtime
            .inner
            .store
            .layout()
            .target_snapshot_directory(&watching_old.identity)
            .unwrap();
        let partials_dir = runtime
            .inner
            .store
            .layout()
            .target_partial_directory(&watching_old.identity)
            .unwrap();
        std::fs::create_dir_all(&snapshots_dir).unwrap();
        std::fs::create_dir_all(&partials_dir).unwrap();
        // Recently reopened session (2 hours old) must NOT be removed under 8h retention.
        let (recent, recent_path) = write_clean_session_on_disk(&runtime, 3, b"recent copy", 2 * 3600, ObservationState::Watching);

        runtime.start().await.unwrap();
        runtime.inner.dirty_targets.lock().unwrap().clear();

        // 1. Before policy sync, sweep does nothing even for 10h-old clean sessions.
        let before_sync = runtime.run_automatic_cleanup_sweep().await;
        assert_eq!(before_sync.inspected, 0);
        assert_eq!(before_sync.removed, 0);
        assert!(watching_path.exists());
        assert!(stopped_path.exists());

        // 2. Policy synced with auto_cleanup_enabled = false also does nothing.
        runtime
            .apply_managed_policy(ActiveNativeEditPolicy {
                policy: NativeEditPolicy {
                    storage_budget_gib: 32,
                    auto_cleanup_enabled: false,
                    cleanup_retention_hours: 8,
                },
                origin: "https://sambee.example.com".to_string(),
                authority_generation: authority_gen,
            })
            .await;
        assert_eq!(runtime.run_automatic_cleanup_sweep().await.removed, 0);

        // 3. Policy synced with auto_cleanup_enabled = true removes both old clean sessions.
        runtime
            .apply_managed_policy(ActiveNativeEditPolicy {
                policy: NativeEditPolicy {
                    storage_budget_gib: 32,
                    auto_cleanup_enabled: true,
                    cleanup_retention_hours: 8,
                },
                origin: "https://sambee.example.com".to_string(),
                authority_generation: authority_gen,
            })
            .await;
        let report = runtime.run_automatic_cleanup_sweep().await;
        assert_eq!(report.removed, 2);
        assert_eq!(report.inspected, 2);

        // Watching old session: file + empty working directory removed; journal persisted Removed;
        // pending_grant_revocation queued; snapshots/partials untouched.
        assert!(!watching_path.exists());
        assert!(!watching_path.parent().unwrap().exists());
        assert!(snapshots_dir.exists());
        assert!(partials_dir.exists());
        let saved_watching = runtime.inner.store.load(&watching_old.identity).unwrap();
        assert!(matches!(
            saved_watching.lifecycle,
            TargetLifecycle::Removed {
                reason: super::super::automatic::RemovalReason::AutomaticCleanup,
                ..
            }
        ));
        assert!(saved_watching.pending_grant_revocation);

        // Stopped old session with sibling: working file removed, journal Removed, sibling kept.
        assert!(!stopped_path.exists());
        assert!(sibling_path.exists());
        let saved_stopped = runtime.inner.store.load(&stopped_old.identity).unwrap();
        assert!(matches!(
            saved_stopped.lifecycle,
            TargetLifecycle::Removed {
                reason: super::super::automatic::RemovalReason::AutomaticCleanup,
                ..
            }
        ));

        // Recent session stays intact.
        assert!(recent_path.exists());
        assert_eq!(
            runtime.load_session(&recent.identity).await.unwrap().lifecycle,
            TargetLifecycle::Active
        );

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn auto_cleanup_aborts_when_authority_changes_mid_sweep_or_file_is_dirty_or_in_use() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().canonicalize().unwrap();
        let pairing = Arc::new(crate::server::pairing::PairingState::new());
        pairing.set_test_authority(Some("https://sambee.example.com"));
        let authority_gen = pairing.settings_authority().unwrap().generation;

        let runtime = AutomaticNativeEditRuntime::new_for_test(&data_dir, Some(Arc::clone(&pairing))).unwrap();
        let ten_hours = 10 * 3600;
        let (modified, modified_path) = write_clean_session_on_disk(&runtime, 1, b"baseline", ten_hours, ObservationState::Watching);
        // Modify bytes on disk after baseline was recorded.
        std::fs::write(&modified_path, b"edited locally").unwrap();

        let (in_use, in_use_path) = write_clean_session_on_disk(&runtime, 2, b"open in word", ten_hours, ObservationState::Watching);
        let (rm_error, rm_error_path) = write_clean_session_on_disk(&runtime, 3, b"rm fails", ten_hours, ObservationState::Watching);
        let (authority_race, authority_race_path) =
            write_clean_session_on_disk(&runtime, 4, b"race target", ten_hours, ObservationState::Watching);

        // Session with queued snapshot, uncertain save, local_only_pause, or WorkingFileMissing.
        let (mut queued, queued_path) = write_clean_session_on_disk(&runtime, 5, b"queued", ten_hours, ObservationState::Watching);
        queued.begin_capture("res-q", 1).unwrap();
        queued
            .complete_capture(SnapshotRecord::new(1, ContentDigest::from_bytes(b"queued"), 6, 1).unwrap(), 1)
            .unwrap();
        queued.state_changed_at_epoch_seconds = epoch_seconds().saturating_sub(ten_hours);
        runtime.inner.store.save(&queued).unwrap();

        let (mut missing, missing_path) = write_clean_session_on_disk(&runtime, 6, b"missing", ten_hours, ObservationState::NotWatching);
        missing.record_attention(AttentionReason::WorkingFileMissing, None, epoch_seconds().saturating_sub(ten_hours));
        runtime.inner.store.save(&missing).unwrap();

        runtime.start().await.unwrap();
        runtime.inner.dirty_targets.lock().unwrap().clear();
        runtime
            .apply_managed_policy(ActiveNativeEditPolicy {
                policy: NativeEditPolicy {
                    storage_budget_gib: 32,
                    auto_cleanup_enabled: true,
                    cleanup_retention_hours: 8,
                },
                origin: "https://sambee.example.com".to_string(),
                authority_generation: authority_gen,
            })
            .await;

        let in_use_target = in_use_path.clone();
        let rm_error_target = rm_error_path.clone();
        let race_target = authority_race_path.clone();
        let pairing_for_hook = Arc::clone(&pairing);
        *runtime.inner.test_app_in_use_hook.lock().unwrap() = Some(Arc::new(move |path: &Path| {
            if path == in_use_target {
                Ok(vec!["WINWORD.EXE".to_string()])
            } else if path == rm_error_target {
                Err("Restart Manager session cap reached".to_string())
            } else if path == race_target {
                // Simulate authority switching while Restart Manager runs.
                pairing_for_hook.set_test_authority(Some("https://new-authority.example.com"));
                Ok(Vec::new())
            } else {
                Ok(Vec::new())
            }
        }));

        let report = runtime.run_automatic_cleanup_sweep().await;
        assert_eq!(report.removed, 0);
        assert!(report.inspected >= 1, "at least one eligible candidate must have been inspected");
        // None of the protected targets were deleted.
        for path in [
            &modified_path,
            &in_use_path,
            &rm_error_path,
            &authority_race_path,
            &queued_path,
            &missing_path,
        ] {
            assert!(path.exists(), "protected file must not be removed: {}", path.display());
        }
        // Modified file was marked dirty so capture worker picks it up.
        assert!(runtime.inner.dirty_targets.lock().unwrap().contains(&modified.identity));
        assert_eq!(
            runtime.load_session(&in_use.identity).await.unwrap().lifecycle,
            TargetLifecycle::Active
        );
        assert_eq!(
            runtime.load_session(&rm_error.identity).await.unwrap().lifecycle,
            TargetLifecycle::Active
        );
        assert_eq!(
            runtime.load_session(&authority_race.identity).await.unwrap().lifecycle,
            TargetLifecycle::Active
        );

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn auto_cleanup_rotates_cursor_past_blocked_and_dirty_targets_and_enforces_sweep_bound() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().canonicalize().unwrap();
        let pairing = Arc::new(crate::server::pairing::PairingState::new());
        pairing.set_test_authority(Some("https://sambee.example.com"));
        let authority_gen = pairing.settings_authority().unwrap().generation;

        let runtime = AutomaticNativeEditRuntime::new_for_test(&data_dir, Some(Arc::clone(&pairing))).unwrap();
        let ten_hours = 10 * 3600;
        let mut sessions = Vec::new();
        for rev in 1..=12_u64 {
            sessions.push(write_clean_session_on_disk(
                &runtime,
                rev,
                format!("payload-{rev}").as_bytes(),
                ten_hours,
                ObservationState::Watching,
            ));
        }
        runtime.start().await.unwrap();
        runtime.inner.dirty_targets.lock().unwrap().clear();
        runtime
            .apply_managed_policy(ActiveNativeEditPolicy {
                policy: NativeEditPolicy {
                    storage_budget_gib: 32,
                    auto_cleanup_enabled: true,
                    cleanup_retention_hours: 8,
                },
                origin: "https://sambee.example.com".to_string(),
                authority_generation: authority_gen,
            })
            .await;

        // Sort sessions by BTreeMap identity order to match sweep order.
        sessions.sort_by(|a, b| a.0.identity.cmp(&b.0.identity));
        // Mark first target dirty (must not starve others) and second target in-use (must rotate past).
        let dirty_id = sessions[0].0.identity.clone();
        let blocked_path = sessions[1].1.clone();
        runtime.inner.dirty_targets.lock().unwrap().insert(dirty_id.clone());
        *runtime.inner.test_app_in_use_hook.lock().unwrap() = Some(Arc::new(move |path: &Path| {
            if path == blocked_path {
                Ok(vec!["notepad.exe".to_string()])
            } else {
                Ok(Vec::new())
            }
        }));

        // First sweep inspects at most AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP (8):
        // skips dirty[0], inspects blocked[1] (skipped), removes [2..9] (7 removed).
        let first = runtime.run_automatic_cleanup_sweep().await;
        assert_eq!(first.inspected, AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP);
        assert_eq!(first.removed, AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP - 1);
        assert!(sessions[0].1.exists(), "dirty target must be skipped");
        assert!(sessions[1].1.exists(), "in-use target must be skipped");

        // Second sweep continues from rotated cursor and removes remaining [9..12] (3 removed).
        {
            let mut dirty = runtime.inner.dirty_targets.lock().unwrap();
            dirty.clear();
            dirty.insert(dirty_id.clone());
        }
        let second = runtime.run_automatic_cleanup_sweep().await;
        assert_eq!(second.removed, 3);
        assert!(sessions[0].1.exists());
        assert!(sessions[1].1.exists());
        for (_, path) in &sessions[2..] {
            assert!(!path.exists(), "eligible target should have been removed across two bounded sweeps");
        }

        runtime.shutdown().await;
    }

    #[tokio::test]
    async fn auto_cleanup_aborts_after_hashing_if_policy_revoked_and_counts_hashed_bytes() {
        let temp = tempfile::tempdir().unwrap();
        let data_dir = temp.path().canonicalize().unwrap();
        let pairing = Arc::new(crate::server::pairing::PairingState::new());
        pairing.set_test_authority(Some("https://sambee.example.com"));
        let authority_gen = pairing.settings_authority().unwrap().generation;

        let runtime = AutomaticNativeEditRuntime::new_for_test(&data_dir, Some(Arc::clone(&pairing))).unwrap();
        let payload = vec![b'x'; 4096];
        let (target, target_path) = write_clean_session_on_disk(&runtime, 1, &payload, 10 * 3600, ObservationState::Watching);
        runtime.start().await.unwrap();
        runtime.inner.dirty_targets.lock().unwrap().clear();
        runtime
            .apply_managed_policy(ActiveNativeEditPolicy {
                policy: NativeEditPolicy {
                    storage_budget_gib: 32,
                    auto_cleanup_enabled: true,
                    cleanup_retention_hours: 8,
                },
                origin: "https://sambee.example.com".to_string(),
                authority_generation: authority_gen,
            })
            .await;

        // Simulate an administrator disabling auto-cleanup (or authority changing)
        // after hashing has already finished and right before file deletion.
        let runtime_for_hook = runtime.clone();
        *runtime.inner.test_before_delete_hook.lock().unwrap() = Some(Arc::new(move || {
            let mut guard = runtime_for_hook.inner.managed_policy.lock().unwrap();
            if let Some(active) = guard.as_mut() {
                active.policy.auto_cleanup_enabled = false;
            }
        }));

        let report = runtime.run_automatic_cleanup_sweep().await;
        assert_eq!(report.inspected, 1);
        assert_eq!(report.removed, 0);
        // Exact hashed bytes must still be counted against the sweep byte cap.
        assert_eq!(report.bytes_checked, payload.len() as u64);
        assert!(
            target_path.exists(),
            "file must not be deleted after policy is disabled during hashing"
        );
        assert_eq!(
            runtime.load_session(&target.identity).await.unwrap().lifecycle,
            TargetLifecycle::Active
        );

        runtime.shutdown().await;
    }
}
