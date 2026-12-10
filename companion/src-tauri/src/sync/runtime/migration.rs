//! Bounded legacy migration recovery.
//!
//! Legacy `operation.json` sidecars lack verifiable Sambee account ownership, so
//! they are never auto-adopted into an automatic account session. Users can
//! explicitly export or discard them from Companion status.

use std::path::{Path, PathBuf};

use log::warn;
use serde::{Deserialize, Serialize};
use tauri::Emitter;
use uuid::Uuid;

use super::{
    safe_existing_legacy_path, AutomaticNativeEditRuntime, AutomaticRuntimeError, MigrationState, UnresolvedMigrationView,
    MAX_CAPTURE_BYTES, MAX_MIGRATIONS_PER_SCAN, MIGRATION_JOURNAL, RUNTIME_FORMAT_VERSION,
};
use crate::sync::automatic::{
    atomic_write_json, digest_file_bounded, import_legacy_operation_sidecars, legacy_operation_roots, LegacyImportLimits,
    LegacyOperationImport,
};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct MigrationRecord {
    pub migration_id: String,
    pub source_sidecar: PathBuf,
    pub legacy_operation_reference: Option<String>,
    pub server_scope: String,
    pub connection_id: String,
    pub canonical_target: String,
    pub local_working_path: PathBuf,
    pub original_name: String,
    pub local_name: String,
    pub had_legacy_lock_context: bool,
    pub state: MigrationState,
    pub reason: String,
    pub adopted_session_id: Option<String>,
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
            reason: "Legacy edits cannot be auto-attached to an account without verifiable ownership. Export or discard the retained file to resolve this item."
                .to_string(),
            adopted_session_id: None,
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(super) struct MigrationJournal {
    pub format_version: u16,
    pub scan_complete: bool,
    pub records: Vec<MigrationRecord>,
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

impl AutomaticNativeEditRuntime {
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

    pub(super) fn restore_or_scan_migration(&self) -> (MigrationJournal, Option<String>) {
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
            if journal.format_version != RUNTIME_FORMAT_VERSION {
                return (
                    MigrationJournal::default(),
                    Some(
                        "The legacy migration journal version is unsupported. Legacy files remain unchanged and the migration scan is paused."
                            .to_string(),
                    ),
                );
            }
            if !journal.scan_complete {
                return (
                    journal,
                    Some(
                        "The legacy migration scan was incomplete (truncated or encountered I/O errors). Export or discard visible items and inspect the legacy temp folder."
                            .to_string(),
                    ),
                );
            }
            return (journal, None);
        }

        let roots = legacy_operation_roots();
        let (journal, scan_issue) = scan_legacy_roots(&roots, MAX_MIGRATIONS_PER_SCAN);
        if let Err(error) = atomic_write_json(&path, &journal) {
            warn!("Could not persist the one-time legacy migration scan: {error}");
            return (
                journal,
                Some(
                    "The legacy migration scan could not be persisted. Legacy files remain unchanged and the scan is paused; check Companion logs and retry from a writable app-data directory."
                        .to_string(),
                ),
            );
        }
        (journal, scan_issue)
    }

    fn migration_journal_path(&self) -> PathBuf {
        self.inner.store.layout().journals_root().join(MIGRATION_JOURNAL)
    }
}

/// Scan legacy operation roots without marking `scan_complete = true` if any
/// root hit truncation or I/O issues.
pub(super) fn scan_legacy_roots(roots: &[PathBuf], max_operation_directories: usize) -> (MigrationJournal, Option<String>) {
    let mut journal = MigrationJournal::default();
    let mut had_truncation = false;
    let mut had_issues = false;
    for root in roots {
        let batch = import_legacy_operation_sidecars(
            root,
            LegacyImportLimits {
                max_operation_directories,
                ..LegacyImportLimits::default()
            },
        );
        if batch.truncated {
            had_truncation = true;
        }
        if !batch.issues.is_empty() {
            had_issues = true;
        }
        journal
            .records
            .extend(batch.operations.into_iter().map(MigrationRecord::from_import));
    }

    if had_truncation || had_issues {
        journal.scan_complete = false;
        let reason = if had_truncation {
            "The legacy migration scan reached its directory limit before inspecting every legacy folder. Legacy files remain unchanged; inspect or clear the legacy temp folder."
        } else {
            "The legacy migration scan encountered unreadable or invalid legacy files. Legacy files remain unchanged; export or discard visible items and inspect Companion logs."
        };
        (journal, Some(reason.to_string()))
    } else {
        journal.scan_complete = true;
        (journal, None)
    }
}
