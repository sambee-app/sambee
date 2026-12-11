//! Storage accounting, budget enforcement, and disk-scan reconciliation.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use tauri::Emitter;

use super::{
    AutomaticNativeEditRuntime, AutomaticRuntimeError, AutomaticStorageSummary, RuntimeState, DEFAULT_STORAGE_BUDGET_BYTES,
    STORAGE_LEDGER_JOURNAL,
};
use crate::sync::automatic::{
    atomic_write_json, AutomaticStorageArea, AutomaticStorageLayout, AutomaticSyncError, ObservationState, RetainedStorageEntry,
    SnapshotAccountingRetention, StorageAccounting, StorageEntryKind, StorageReservation, StorageReservationPurpose, StorageUsage,
    TargetIdentity, TargetLifecycle, TargetSession, WorkingCopyLocation,
};

impl AutomaticNativeEditRuntime {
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
            // Reset storage backoff so sessions blocked on budget can retry promptly.
            for retry in state.retries.values_mut() {
                if retry.storage_backoff_attempt > 0 {
                    retry.storage_backoff_attempt = 0;
                    retry.capture_not_before = None;
                }
            }
        }
        self.persist_storage_accounting().await?;
        self.wake_worker();
        Ok(self.storage_summary().await)
    }

    pub(super) async fn refresh_working_accounting(&self) -> Result<(), AutomaticRuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            let active_reservations = state.accounting.reservations().cloned().collect::<Vec<_>>();
            let rebuilt = rebuild_storage_accounting_for_layout(
                self.inner.store.layout(),
                &state.sessions,
                &active_reservations,
                state.accounting.budget_bytes(),
            );
            state.accounting.replace_retained_from(&rebuilt);
        }
        self.persist_storage_accounting().await
    }

    /// Persist `storage-accounting.json` only when accounting values actually changed.
    pub(super) async fn persist_storage_accounting(&self) -> Result<(), AutomaticRuntimeError> {
        let changed = {
            let mut state = self.inner.state.lock().await;
            let RuntimeState {
                accounting,
                last_persisted_accounting,
                ..
            } = &mut *state;
            Self::persist_accounting_if_changed(&self.storage_ledger_path(), accounting, last_persisted_accounting)?
        };
        if changed {
            let _ = self.inner.app.emit("automatic-native-edit-status-changed", ());
        }
        Ok(())
    }

    fn persist_accounting_if_changed(
        path: &Path,
        current: &StorageAccounting,
        last_persisted: &mut Option<StorageAccounting>,
    ) -> Result<bool, AutomaticSyncError> {
        if last_persisted.as_ref() == Some(current) {
            return Ok(false);
        }
        atomic_write_json(path, current)?;
        *last_persisted = Some(current.clone());
        Ok(true)
    }

    pub(super) fn restore_storage_accounting(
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
        Ok(rebuild_storage_accounting_for_layout(
            self.inner.store.layout(),
            sessions,
            &[],
            budget_bytes,
        ))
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
    let mut accounting = StorageAccounting::new(budget_bytes);
    let mut active_capture_targets: BTreeSet<&TargetIdentity> = BTreeSet::new();
    let mut active_new_working_copy_targets: BTreeSet<&TargetIdentity> = BTreeSet::new();
    let mut uncommitted_snapshot_names = BTreeMap::new();
    let mut active_partial_filenames: BTreeMap<&TargetIdentity, BTreeSet<&str>> = BTreeMap::new();
    for reservation in active_reservations {
        if reservation.purpose == StorageReservationPurpose::SnapshotCapture {
            active_capture_targets.insert(&reservation.target);
            if let Some(filename) = reservation.partial_filename.as_deref() {
                uncommitted_snapshot_names.insert(&reservation.target, filename);
            }
        }
        if reservation.purpose == StorageReservationPurpose::NewWorkingCopy {
            active_new_working_copy_targets.insert(&reservation.target);
        }
        if let Some(filename) = reservation.partial_filename.as_deref() {
            active_partial_filenames
                .entry(&reservation.target)
                .or_default()
                .insert(filename);
        }
    }

    for session in sessions.values() {
        let working_path = match &session.working_copy_location {
            WorkingCopyLocation::Managed => layout.managed_working_file_path(&session.identity, &session.local_name).ok(),
            WorkingCopyLocation::AdoptedLegacy { absolute_path } => Some(absolute_path.clone()),
        };
        let working_directory = working_path.as_ref().and_then(|path| path.parent().map(Path::to_path_buf));
        let skip_working_file = matches!(session.lifecycle, TargetLifecycle::Removed { .. })
            || active_new_working_copy_targets.contains(&session.identity);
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
        if let Ok(snapshot_directory) = layout.target_snapshot_directory(&session.identity) {
            if let Ok(entries) = std::fs::read_dir(snapshot_directory) {
                for entry in entries.flatten().take(4096) {
                    let Ok(metadata) = entry.metadata() else {
                        continue;
                    };
                    if !metadata.is_file() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().to_string();
                    if uncommitted_snapshot_names.get(&session.identity).copied() == Some(name.as_str()) {
                        continue;
                    }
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
    }

    // An interrupted download can leave a private partial without a target journal.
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
            if active_capture_targets.contains(&identity) {
                continue;
            }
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

pub(super) fn snapshot_storage_entry_id(identity: &TargetIdentity, snapshot_id: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_failed_ledger_write_is_retried_without_another_accounting_change() {
        let directory = tempfile::tempdir().unwrap();
        let ledger = directory.path().join(STORAGE_LEDGER_JOURNAL);
        std::fs::create_dir(&ledger).unwrap();
        let accounting = StorageAccounting::new(1024);
        let mut last_persisted = None;
        let persist = |last: &mut _| AutomaticNativeEditRuntime::persist_accounting_if_changed(&ledger, &accounting, last);

        assert!(persist(&mut last_persisted).is_err());
        std::fs::remove_dir(&ledger).unwrap();
        assert!(persist(&mut last_persisted).unwrap());
        let disk: StorageAccounting = serde_json::from_slice(&std::fs::read(ledger).unwrap()).unwrap();
        assert_eq!(disk, accounting);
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
