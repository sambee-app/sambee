//! Storage accounting, budget enforcement, and disk-scan reconciliation.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use log::warn;
use serde::{Deserialize, Serialize};

use super::{
    ActiveNativeEditPolicy, AutomaticNativeEditRuntime, AutomaticRuntimeError, AutomaticStorageSummary, DEFAULT_STORAGE_BUDGET_BYTES,
    STORAGE_LEDGER_JOURNAL,
};
use crate::server::pairing::PairingState;
use crate::sync::automatic::{
    AttentionReason, AutomaticStorageArea, AutomaticStorageLayout, AutomaticSyncError, ObservationState, RetainedStorageEntry,
    StorageAccounting, StorageEntryKind, StorageReservation, StorageReservationPurpose, StorageUsage, SyncPhase, TargetIdentity,
    TargetLifecycle, TargetSession,
};

#[derive(Clone)]
pub(super) struct AccountingScanSession {
    pub identity: TargetIdentity,
    pub local_name: String,
    pub lifecycle: TargetLifecycle,
    pub observation: ObservationState,
}

impl AccountingScanSession {
    pub(super) fn from_session(session: &TargetSession) -> Self {
        Self {
            identity: session.identity.clone(),
            local_name: session.local_name.clone(),
            lifecycle: session.lifecycle.clone(),
            observation: session.observation,
        }
    }
}

// Older versions wrote additional derived fields to the same file.
#[derive(Deserialize, Serialize)]
struct StorageBudget {
    budget_bytes: u64,
}

fn read_storage_budget(path: &Path) -> Result<u64, AutomaticRuntimeError> {
    match std::fs::read(path) {
        Ok(bytes) => {
            let budget: StorageBudget = serde_json::from_slice(&bytes).map_err(|_| AutomaticSyncError::InvalidStorageBudget)?;
            if budget.budget_bytes == 0 {
                return Err(AutomaticSyncError::InvalidStorageBudget.into());
            }
            Ok(budget.budget_bytes)
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(DEFAULT_STORAGE_BUDGET_BYTES),
        Err(error) => Err(error.into()),
    }
}

impl AutomaticNativeEditRuntime {
    pub(super) fn managed_policy_snapshot(&self) -> Option<ActiveNativeEditPolicy> {
        self.inner
            .managed_policy
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    /// Return the active managed policy only when automatic cleanup is enabled
    /// and its bound origin/generation still matches the live settings authority.
    pub(super) fn active_auto_cleanup_policy(&self) -> Option<ActiveNativeEditPolicy> {
        let active = self.managed_policy_snapshot()?;
        if !active.policy.auto_cleanup_enabled {
            return None;
        }
        if let Some(pairing) = self.pairing_state() {
            let matches = pairing.settings_authority().ok().is_some_and(|authority| {
                authority.origin.as_deref() == Some(active.origin.as_str())
                    && authority.generation == active.authority_generation
                    && pairing.is_origin_paired(&active.origin)
            });
            if !matches {
                return None;
            }
        }
        Some(active)
    }

    /// Apply a validated, authority-bound native editing policy live.
    pub async fn apply_managed_policy(&self, active: ActiveNativeEditPolicy) {
        let budget_bytes = active.policy.budget_bytes();
        let unchanged = {
            let mut guard = self
                .inner
                .managed_policy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.as_ref() == Some(&active) {
                true
            } else {
                *guard = Some(active);
                false
            }
        };
        if unchanged {
            return;
        }
        self.apply_active_budget_bytes(budget_bytes).await;
    }

    /// Clear any managed policy whose origin or authority generation no longer
    /// matches `pairing`, immediately disabling auto-cleanup and reverting the
    /// storage budget to the unmanaged fallback.
    pub async fn reconcile_policy_authority(&self, pairing: &PairingState) {
        let cleared = {
            let mut guard = self
                .inner
                .managed_policy
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let matches = guard.as_ref().is_some_and(|active| {
                pairing.settings_authority().ok().is_some_and(|authority| {
                    authority.origin.as_deref() == Some(active.origin.as_str())
                        && authority.generation == active.authority_generation
                        && pairing.is_origin_paired(&active.origin)
                })
            });
            if guard.is_some() && !matches {
                *guard = None;
                true
            } else {
                false
            }
        };
        if cleared {
            let fallback = self.inner.state.lock().await.fallback_budget_bytes;
            self.apply_active_budget_bytes(fallback).await;
        }
    }

    async fn apply_active_budget_bytes(&self, budget_bytes: u64) {
        {
            let mut state = self.inner.state.lock().await;
            state.accounting.set_budget_bytes(budget_bytes);
            if budget_bytes > 0 {
                let stale_identities = state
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
                    if let Some(session) = state.sessions.get_mut(&identity) {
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
            state.bump_accounting_generation();
            // Reset storage backoff so sessions blocked on budget can retry promptly.
            for retry in state.retries.values_mut() {
                if retry.storage_backoff_attempt > 0 {
                    retry.storage_backoff_attempt = 0;
                    retry.capture_not_before = None;
                }
            }
        }
        self.emit_status_changed();
        self.wake_worker();
    }

    /// Return one shared storage-budget and reservation summary.
    pub async fn storage_summary(&self) -> AutomaticStorageSummary {
        let managed = self.managed_policy_snapshot();
        let state = self.inner.state.lock().await;
        storage_summary(&state.accounting.usage(), state.accounting.budget_bytes(), managed.as_ref())
    }

    /// Run a blocking filesystem accounting scan off the Tokio async runtime
    /// and commit its retained entries only if `accounting_generation` did not
    /// advance while the scan was in flight. Returns `true` only when the scan
    /// was actually committed.
    pub(super) async fn refresh_working_accounting(&self) -> bool {
        let (generation, layout, scan_sessions, active_reservations, budget_bytes) = {
            let state = self.inner.state.lock().await;
            let scan_sessions = state.sessions.values().map(AccountingScanSession::from_session).collect::<Vec<_>>();
            let active_reservations = state.accounting.reservations().cloned().collect::<Vec<_>>();
            (
                state.accounting_generation,
                self.inner.store.layout().clone(),
                scan_sessions,
                active_reservations,
                state.accounting.budget_bytes(),
            )
        };
        let Ok(rebuilt) = tokio::task::spawn_blocking(move || {
            rebuild_storage_accounting_for_scan(&layout, &scan_sessions, &active_reservations, budget_bytes)
        })
        .await
        else {
            return false;
        };
        let outcome = {
            let mut state = self.inner.state.lock().await;
            state.commit_accounting_refresh(generation, rebuilt, Instant::now())
        };
        if outcome.changed {
            self.emit_status_changed();
        }
        outcome.committed
    }

    /// Refresh accounting off-lock when Companion status opens if the last
    /// scan is older than `max_age`.
    pub async fn refresh_working_accounting_if_stale(&self, max_age: Duration) {
        let stale = {
            let state = self.inner.state.lock().await;
            state.last_accounting_refresh.is_none_or(|last| last.elapsed() >= max_age)
        };
        if stale {
            self.refresh_working_accounting().await;
        }
    }

    pub(super) fn restore_storage_accounting(&self, sessions: &BTreeMap<TargetIdentity, TargetSession>) -> (StorageAccounting, u64) {
        let fallback_budget_bytes = match read_storage_budget(&self.storage_ledger_path()) {
            Ok(budget) => budget,
            Err(error) => {
                log::warn!(
                    "Could not restore the Companion local storage budget; using default budget ({DEFAULT_STORAGE_BUDGET_BYTES} bytes): {error}"
                );
                DEFAULT_STORAGE_BUDGET_BYTES
            }
        };
        let effective_budget = self
            .managed_policy_snapshot()
            .map_or(fallback_budget_bytes, |active| active.policy.budget_bytes());

        // A process restart proves that no prior reservation is active. Existing
        // partial files are immediately counted as retained recovery data.
        let accounting = rebuild_storage_accounting_for_layout(self.inner.store.layout(), sessions, &[], effective_budget);
        (accounting, fallback_budget_bytes)
    }

    pub(super) async fn reset_storage_backoff_for_all(&self) {
        let mut state = self.inner.state.lock().await;
        for retry in state.retries.values_mut() {
            if retry.storage_backoff_attempt > 0 {
                retry.storage_backoff_attempt = 0;
                retry.capture_not_before = None;
            }
        }
    }

    fn storage_ledger_path(&self) -> PathBuf {
        self.inner.store.layout().journals_root().join(STORAGE_LEDGER_JOURNAL)
    }
}

/// Scan target storage areas while excluding partial files already owned by
/// active `outstanding_reservations` so in-flight transfers are never double-counted.
pub(super) fn rebuild_storage_accounting_for_layout(
    layout: &AutomaticStorageLayout,
    sessions: &BTreeMap<TargetIdentity, TargetSession>,
    active_reservations: &[StorageReservation],
    budget_bytes: u64,
) -> StorageAccounting {
    let scan_sessions = sessions.values().map(AccountingScanSession::from_session).collect::<Vec<_>>();
    rebuild_storage_accounting_for_scan(layout, &scan_sessions, active_reservations, budget_bytes)
}

pub(super) fn rebuild_storage_accounting_for_scan(
    layout: &AutomaticStorageLayout,
    sessions: &[AccountingScanSession],
    active_reservations: &[StorageReservation],
    budget_bytes: u64,
) -> StorageAccounting {
    let mut accounting = StorageAccounting::new(budget_bytes);
    let mut active_new_working_copy_targets: BTreeSet<&TargetIdentity> = BTreeSet::new();
    let mut uncommitted_snapshot_names: BTreeMap<&TargetIdentity, BTreeSet<&str>> = BTreeMap::new();
    let mut active_partial_filenames: BTreeMap<&TargetIdentity, BTreeSet<&str>> = BTreeMap::new();
    for reservation in active_reservations {
        if reservation.purpose == StorageReservationPurpose::SnapshotCapture {
            if let Some(filename) = reservation.partial_filename.as_deref().filter(|name| name.ends_with(".snapshot")) {
                uncommitted_snapshot_names.entry(&reservation.target).or_default().insert(filename);
            }
        }
        if reservation.purpose == StorageReservationPurpose::NewWorkingCopy {
            active_new_working_copy_targets.insert(&reservation.target);
        }
        if let Some(filename) = reservation.partial_filename.as_deref() {
            active_partial_filenames.entry(&reservation.target).or_default().insert(filename);
        }
    }

    let mut visited_working_targets = BTreeSet::new();
    for session in sessions {
        visited_working_targets.insert(session.identity.clone());
        let working_path = layout.managed_working_file_path(&session.identity, &session.local_name).ok();
        let working_directory = working_path.as_ref().and_then(|path| path.parent().map(Path::to_path_buf));
        let skip_working_file =
            matches!(session.lifecycle, TargetLifecycle::Removed { .. }) || active_new_working_copy_targets.contains(&session.identity);
        if !skip_working_file {
            if let Some(path) = &working_path {
                if let Ok(metadata) = std::fs::symlink_metadata(path) {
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
        }
        if let Some(directory) = working_directory {
            if let Ok(entries) = std::fs::read_dir(directory) {
                for entry in entries.flatten().take(1024) {
                    let Ok(metadata) = entry.metadata() else {
                        continue;
                    };
                    if metadata.is_file() && working_path.as_ref() != Some(&entry.path()) {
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
    }

    // Count siblings or retained files under working/target-* even when the
    // owning journal is corrupt or archived beyond MAX_ARCHIVED_SESSIONS.
    if let Ok(directories) = std::fs::read_dir(layout.working_root()) {
        for directory in directories.flatten() {
            let name = directory.file_name();
            let Some(identity) = name
                .to_str()
                .and_then(|name| name.strip_prefix("target-"))
                .and_then(|hash| TargetIdentity::from_stable_hash(hash).ok())
            else {
                continue;
            };
            if visited_working_targets.contains(&identity) || active_new_working_copy_targets.contains(&identity) {
                continue;
            }
            let Ok(path) = layout.validate_private_path(AutomaticStorageArea::WorkingCopies, &directory.path()) else {
                continue;
            };
            let Ok(entries) = std::fs::read_dir(path) else {
                continue;
            };
            for entry in entries.flatten().take(1024) {
                let Ok(metadata) = entry.metadata() else {
                    continue;
                };
                if metadata.is_file() {
                    let _ = accounting.register_retained(RetainedStorageEntry {
                        entry_id: format!("sibling:{}:{}", identity.stable_hash(), entry.path().to_string_lossy()),
                        target: identity.clone(),
                        kind: StorageEntryKind::Sibling,
                        byte_length: metadata.len(),
                    });
                }
            }
        }
    }

    // Scan snapshots/target-* directly so orphan snapshots belonging to corrupt
    // or missing journals are still charged to storage usage.
    if let Ok(directories) = std::fs::read_dir(layout.snapshots_root()) {
        for directory in directories.flatten() {
            let name = directory.file_name();
            let Some(identity) = name
                .to_str()
                .and_then(|name| name.strip_prefix("target-"))
                .and_then(|hash| TargetIdentity::from_stable_hash(hash).ok())
            else {
                continue;
            };
            let uncommitted = uncommitted_snapshot_names.get(&identity);
            let Ok(path) = layout.validate_private_path(AutomaticStorageArea::Snapshots, &directory.path()) else {
                continue;
            };
            let Ok(entries) = std::fs::read_dir(path) else {
                continue;
            };
            for entry in entries.flatten().take(4096) {
                let Ok(metadata) = entry.metadata() else {
                    continue;
                };
                if !metadata.is_file() {
                    continue;
                }
                let file_name = entry.file_name();
                let file_name = file_name.to_string_lossy();
                if uncommitted.is_some_and(|set| set.contains(file_name.as_ref())) {
                    continue;
                }
                let _ = accounting.register_retained(RetainedStorageEntry {
                    entry_id: snapshot_storage_entry_id(&identity, &file_name),
                    target: identity.clone(),
                    kind: StorageEntryKind::Snapshot,
                    byte_length: metadata.len(),
                });
            }
        }
    }

    // An interrupted download or unverified capture can leave private files without a target journal.
    if let Ok(directories) = std::fs::read_dir(layout.partials_root()) {
        for directory in directories.flatten() {
            let name = directory.file_name();
            let Some(identity) = name
                .to_str()
                .and_then(|name| name.strip_prefix("target-"))
                .and_then(|hash| TargetIdentity::from_stable_hash(hash).ok())
            else {
                continue;
            };
            let reserved_names = active_partial_filenames.get(&identity);
            let Ok(path) = layout.validate_private_path(AutomaticStorageArea::Partials, &directory.path()) else {
                continue;
            };
            let Ok(entries) = std::fs::read_dir(path) else {
                continue;
            };
            for entry in entries.flatten().take(1024) {
                let Ok(metadata) = entry.metadata() else {
                    continue;
                };
                let file_name = entry.file_name();
                let file_name = file_name.to_string_lossy();
                if !metadata.is_file() || reserved_names.is_some_and(|set| set.contains(file_name.as_ref())) {
                    continue;
                }
                let _ = accounting.register_retained(RetainedStorageEntry {
                    entry_id: format!("partial:{}:{file_name}", identity.stable_hash()),
                    target: identity.clone(),
                    kind: StorageEntryKind::PartialTransfer,
                    byte_length: metadata.len(),
                });
            }
        }
    }
    accounting
}

pub(super) fn storage_limit_message(error: &AutomaticSyncError) -> String {
    match error {
        AutomaticSyncError::InvalidStorageBudget => error.to_string(),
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

#[cfg(windows)]
pub(super) fn storage_reservation_error(error: AutomaticSyncError) -> AutomaticRuntimeError {
    AutomaticRuntimeError::Rejected(storage_limit_message(&error))
}

pub(super) fn working_storage_entry_id(identity: &TargetIdentity) -> String {
    format!("working:{}", identity.stable_hash())
}

pub(super) fn snapshot_storage_entry_id(identity: &TargetIdentity, filename: &str) -> String {
    format!("snapshot:{}:{filename}", identity.stable_hash())
}

fn storage_summary(
    usage: &StorageUsage,
    budget_bytes: u64,
    managed: Option<&ActiveNativeEditPolicy>,
) -> AutomaticStorageSummary {
    AutomaticStorageSummary {
        budget_bytes: (budget_bytes != 0).then_some(budget_bytes),
        retained_working_files: usage.retained_working_files,
        siblings: usage.siblings,
        snapshots: usage.snapshots,
        partial_transfers: usage.partial_transfers,
        outstanding_reservations: usage.outstanding_reservations,
        total_charged: usage.total_charged,
        shared_capture_allowance: usage.shared_capture_allowance,
        policy_synced: managed.is_some(),
        auto_cleanup_enabled: managed.map(|active| active.policy.auto_cleanup_enabled),
        cleanup_retention_hours: managed.map(|active| active.policy.cleanup_retention_hours),
    }
}

#[cfg(windows)]
pub(super) fn available_volume_space(path: &Path) -> Result<u64, AutomaticRuntimeError> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    let wide = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect::<Vec<_>>();
    let mut available = 0_u64;
    unsafe { GetDiskFreeSpaceExW(PCWSTR(wide.as_ptr()), Some(&mut available), None, None) }
        .map_err(|error| std::io::Error::other(error.to_string()))?;
    Ok(available)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn storage_budget_reads_old_ledgers_and_rejects_an_invalid_saved_limit() {
        let directory = tempfile::tempdir().unwrap();
        let ledger = directory.path().join(STORAGE_LEDGER_JOURNAL);
        assert_eq!(read_storage_budget(&ledger).unwrap(), DEFAULT_STORAGE_BUDGET_BYTES);
        std::fs::write(&ledger, br#"{"budget_bytes":1024,"retained":{},"reservations":{}}"#).unwrap();
        assert_eq!(read_storage_budget(&ledger).unwrap(), 1024);
        std::fs::write(&ledger, br#"{"budget_bytes":0}"#).unwrap();
        assert!(read_storage_budget(&ledger).is_err());
        let layout = AutomaticStorageLayout::from_app_data_directory(directory.path()).unwrap();
        let identity = crate::sync::automatic::VerifiedTargetScope::new("account", "https://sambee.example.com", "1", "connection", "file")
            .unwrap()
            .identity()
            .unwrap();
        let mut blocked = rebuild_storage_accounting_for_layout(&layout, &BTreeMap::new(), &[], 0);
        assert!(matches!(
            blocked.reserve_snapshot_capture("capture", identity.clone(), 0, 10_000),
            Err(AutomaticSyncError::InvalidStorageBudget)
        ));
        assert!(matches!(
            blocked.reserve_new_working_copy("download", identity, 0, 0, 10_000),
            Err(AutomaticSyncError::InvalidStorageBudget)
        ));
        crate::sync::automatic::atomic_write_json(&ledger, &StorageBudget { budget_bytes: 2048 }).unwrap();
        assert_eq!(read_storage_budget(&ledger).unwrap(), 2048);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&std::fs::read(ledger).unwrap()).unwrap(),
            serde_json::json!({"budget_bytes":2048})
        );
    }
}
