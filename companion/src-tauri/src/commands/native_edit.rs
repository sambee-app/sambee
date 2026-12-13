//! Trusted Companion commands for durable automatic native-edit recovery.

use std::path::PathBuf;
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::sync::automatic::{AttentionReason, ObservationState, ResumeWatchingProof, SnapshotDeliveryState, SyncPhase, TargetLifecycle};
use crate::sync::runtime::{
    AutomaticApplicationUse, AutomaticLocalSafety, AutomaticNativeEditRuntime, AutomaticRuntimeError, AutomaticRuntimeScope,
    AutomaticSessionControl, AutomaticSessionView, AutomaticSnapshotView, AutomaticStorageSummary, BulkRemovalOutcomeStatus,
    BulkRemovalScope,
};
use crate::sync::status_projection::{
    project_overall_status, project_session_info, project_tray_snapshot, ProjectedActionId, ProjectedOverallStatus, ProjectedSessionHealth,
    ProjectedSessionState, ProjectedTraySnapshot,
};

const MAX_UI_SESSIONS: usize = 32;
const STATUS_ACCOUNTING_REFRESH_MAX_AGE: Duration = Duration::from_secs(5);
const MIN_STORAGE_BUDGET_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_STORAGE_BUDGET_BYTES: u64 = 4 * 1024 * 1024 * 1024 * 1024;

pub type LocalNativeEditOverallStatus = ProjectedOverallStatus;
pub type LocalNativeEditSessionState = ProjectedSessionState;
pub type LocalNativeEditAction = ProjectedActionId;

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNativeEditSessionStatus {
    pub session_id: String,
    pub original_name: String,
    pub local_name: String,
    pub local_name_adjusted: bool,
    pub state: LocalNativeEditSessionState,
    pub observation: ObservationState,
    pub sync_phase: SyncPhase,
    pub state_changed_at_epoch_seconds: u64,
    pub pending_snapshots: usize,
    pub needs_attention: Option<AttentionReason>,
    pub waiting_for_writer: bool,
    pub has_uncertain_publication: bool,
    pub has_local_only_pause: bool,
    pub size_bytes: Option<u64>,
    pub file_version: Option<String>,
    pub local_safety: String,
    pub app_names: Vec<String>,
    pub app_use_available: bool,
    pub reclaimable_bytes: Option<u64>,
    pub discard_reclaimable_bytes: Option<u64>,
    pub discard_version: Option<String>,
    pub conflict_copy_confirmed: bool,
    pub confirmed_conflict_copy_path: Option<String>,
    pub actions: Vec<LocalNativeEditAction>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNativeEditMigrationStatus {
    pub migration_id: String,
    pub original_name: String,
    pub recoverable: bool,
    pub reason: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNativeEditStatus {
    pub runtime_available: bool,
    pub automatic_smb_supported: bool,
    pub overall: LocalNativeEditOverallStatus,
    pub startup_recovery_issue_count: usize,
    pub sessions: Vec<LocalNativeEditSessionStatus>,
    pub retained_copies: Vec<LocalNativeEditSessionStatus>,
    pub reclaimable_bytes: u64,
    pub migrations: Vec<LocalNativeEditMigrationStatus>,
    pub storage: Option<AutomaticStorageSummary>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStorageRemovalOutcome {
    pub session_id: String,
    pub original_name: String,
    pub result: String,
    pub reason_code: Option<String>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalStorageRemovalResult {
    pub outcomes: Vec<LocalStorageRemovalOutcome>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalNativeEditCommandResult {
    pub destination_path: Option<String>,
}

fn runtime(app: &AppHandle) -> Result<AutomaticNativeEditRuntime, String> {
    app.try_state::<AutomaticNativeEditRuntime>()
        .map(|state| state.inner().clone())
        .ok_or_else(|| {
            "Automatic native-edit status is unavailable. Local Drives remain available; restart Companion to retry.".to_string()
        })
}

fn scope_for(view: &AutomaticSessionView) -> AutomaticRuntimeScope {
    AutomaticRuntimeScope {
        account_id: view.account_id.clone(),
        server_scope: view.server_scope.clone(),
    }
}

async fn scoped_session(runtime: &AutomaticNativeEditRuntime, session_id: &str) -> Result<AutomaticSessionView, AutomaticRuntimeError> {
    let mut matches = runtime
        .local_session_inventory()
        .await
        .into_iter()
        .filter(|session| session.session_id == session_id)
        .collect::<Vec<_>>();
    if matches.len() != 1 {
        return Err(AutomaticRuntimeError::Rejected(
            "The requested retained copy is unavailable. Refresh Companion status and try again.".to_string(),
        ));
    }
    Ok(matches.remove(0))
}

pub(crate) async fn tray_runtime_snapshot(app: &AppHandle) -> Option<ProjectedTraySnapshot> {
    let runtime = app.try_state::<AutomaticNativeEditRuntime>()?.inner().clone();
    let sessions = runtime.local_session_inventory().await;
    let migrations = runtime.unresolved_migrations().await;
    let recovery_issue_count = runtime.recovery_issue_count().await;
    Some(project_tray_snapshot(&sessions, migrations.len(), recovery_issue_count))
}

fn latest_snapshot(
    snapshots: &[AutomaticSnapshotView],
    predicate: impl Fn(&SnapshotDeliveryState) -> bool,
) -> Option<&AutomaticSnapshotView> {
    snapshots
        .iter()
        .filter(|snapshot| predicate(&snapshot.state))
        .max_by_key(|snapshot| snapshot.capture_generation)
}

fn choose_export_snapshot(snapshots: &[AutomaticSnapshotView]) -> Option<&AutomaticSnapshotView> {
    snapshots.iter().max_by_key(|snapshot| snapshot.capture_generation)
}

fn suggested_export_filename(session: &AutomaticSessionView) -> &str {
    if session.local_name_adjusted {
        &session.local_name
    } else {
        &session.original_name
    }
}

fn status_window_visible(window: &WebviewWindow) -> bool {
    cfg!(windows)
        && window.label() == crate::MAIN_WINDOW_LABEL
        && window.is_visible().unwrap_or(false)
        && !window.is_minimized().unwrap_or(true)
}

async fn build_session_status(
    runtime: &AutomaticNativeEditRuntime,
    session: AutomaticSessionView,
    status_window: Option<&WebviewWindow>,
) -> LocalNativeEditSessionStatus {
    let scope = scope_for(&session);
    let control = runtime
        .session_control(&scope, &session.session_id)
        .await
        .unwrap_or_else(|_| AutomaticSessionControl::default());
    let preparation = match status_window.filter(|window| session.lifecycle == TargetLifecycle::Active && status_window_visible(window)) {
        Some(window) => runtime
            .prepare_safe_removal_while(&scope, &session.session_id, || status_window_visible(window))
            .await
            .ok(),
        None => None,
    };
    let file_version = match &preparation {
        Some(preparation) => preparation.file_version.clone(),
        None if session.lifecycle == TargetLifecycle::Active => runtime.session_file_version(&scope, &session.session_id).await,
        None => None,
    };
    let (health, app_names, app_use_available, local_safety_label) = match preparation {
        Some(preparation) => {
            let app_use_available = preparation.check.app_in_use.is_some();
            let app_use = match preparation.check.app_in_use {
                Some(true) => AutomaticApplicationUse::InUse(preparation.applications.clone()),
                Some(false) => AutomaticApplicationUse::None,
                None => AutomaticApplicationUse::Unavailable,
            };
            let local_safety_label = match preparation.local_safety {
                AutomaticLocalSafety::VerifiedSafe => "verified_safe",
                AutomaticLocalSafety::Unverified => "unverified",
                AutomaticLocalSafety::Unavailable => "unavailable",
            };
            (
                ProjectedSessionHealth::from_runtime(preparation.local_safety, app_use, preparation.discard_review),
                preparation.applications,
                app_use_available,
                local_safety_label,
            )
        }
        None => (ProjectedSessionHealth::unavailable(), Vec::new(), false, "unavailable"),
    };

    let projected = project_session_info(&session, &control, &health, cfg!(windows));

    LocalNativeEditSessionStatus {
        session_id: session.session_id,
        original_name: session.original_name,
        local_name: session.local_name,
        local_name_adjusted: session.local_name_adjusted,
        state: projected.state,
        observation: session.observation,
        sync_phase: session.sync_phase,
        state_changed_at_epoch_seconds: session.state_changed_at_epoch_seconds,
        pending_snapshots: session.pending_snapshots,
        needs_attention: session.needs_attention,
        waiting_for_writer: session.waiting_for_writer,
        has_uncertain_publication: session.has_uncertain_publication,
        has_local_only_pause: session.has_local_only_pause,
        size_bytes: session.size_bytes,
        file_version,
        local_safety: local_safety_label.to_string(),
        app_names,
        app_use_available,
        reclaimable_bytes: projected.reclaimable_bytes,
        discard_reclaimable_bytes: projected.discard_reclaimable_bytes,
        conflict_copy_confirmed: projected
            .discard_review
            .as_ref()
            .map_or(control.conflict_copy_confirmed, |review| review.conflict_copy_confirmed),
        discard_version: projected.discard_review.map(|review| review.version),
        confirmed_conflict_copy_path: control.confirmed_conflict_copy_path,
        actions: projected.actions.into_iter().map(|action| action.id).collect(),
    }
}

#[tauri::command]
pub async fn get_native_edit_status(
    app: AppHandle,
    window: WebviewWindow,
    include_dialog_details: Option<bool>,
) -> Result<LocalNativeEditStatus, String> {
    let Some(runtime_state) = app.try_state::<AutomaticNativeEditRuntime>() else {
        return Ok(LocalNativeEditStatus {
            runtime_available: false,
            automatic_smb_supported: cfg!(windows),
            overall: LocalNativeEditOverallStatus::Ready,
            startup_recovery_issue_count: 0,
            sessions: Vec::new(),
            retained_copies: Vec::new(),
            reclaimable_bytes: 0,
            migrations: Vec::new(),
            storage: None,
        });
    };
    let runtime = runtime_state.inner().clone();
    runtime.refresh_working_accounting_if_stale(STATUS_ACCOUNTING_REFRESH_MAX_AGE).await;
    let mut inventory = runtime.local_session_inventory().await;
    let migrations = runtime.unresolved_migrations().await;
    let startup_recovery_issue_count = runtime.recovery_issue_count().await;
    // Compute aggregate status across ALL sessions before truncating the recent-activity list.
    let overall = project_overall_status(&inventory, migrations.len(), startup_recovery_issue_count);
    let status_window = include_dialog_details.unwrap_or(false).then_some(window);
    inventory.sort_by_key(|session| std::cmp::Reverse(session.state_changed_at_epoch_seconds));

    const MAX_DIALOG_DETAIL_CONCURRENCY: usize = 4;
    let concurrency = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_DIALOG_DETAIL_CONCURRENCY));
    let mut join_set = tokio::task::JoinSet::new();
    for (index, session) in inventory.into_iter().enumerate() {
        let runtime = runtime.clone();
        let status_window = status_window.clone();
        let concurrency = std::sync::Arc::clone(&concurrency);
        let is_active = matches!(session.lifecycle, TargetLifecycle::Active);
        if index >= MAX_UI_SESSIONS && !is_active {
            continue;
        }
        join_set.spawn(async move {
            let _permit = concurrency.acquire_owned().await.ok();
            let projected = build_session_status(&runtime, session, status_window.as_ref()).await;
            (index, is_active, projected)
        });
    }
    let mut indexed = Vec::new();
    while let Some(joined) = join_set.join_next().await {
        if let Ok(entry) = joined {
            indexed.push(entry);
        }
    }
    indexed.sort_by_key(|(index, _, _)| *index);

    let retained_copies: Vec<LocalNativeEditSessionStatus> = indexed
        .iter()
        .filter(|(_, is_active, _)| *is_active)
        .map(|(_, _, status)| status.clone())
        .collect();
    let reclaimable_bytes = retained_copies.iter().filter_map(|item| item.reclaimable_bytes).sum();
    let sessions = indexed.into_iter().take(MAX_UI_SESSIONS).map(|(_, _, status)| status).collect();

    let migrations = migrations
        .into_iter()
        .map(|migration| LocalNativeEditMigrationStatus {
            migration_id: migration.migration_id,
            original_name: migration.original_name,
            recoverable: migration.recoverable,
            reason: migration.reason,
        })
        .collect();
    let storage = Some(runtime.storage_summary().await);
    Ok(LocalNativeEditStatus {
        runtime_available: true,
        automatic_smb_supported: cfg!(windows),
        overall,
        startup_recovery_issue_count,
        sessions,
        retained_copies,
        reclaimable_bytes,
        migrations,
        storage,
    })
}

#[tauri::command]
pub async fn stop_native_edit_watching(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    runtime
        .stop_watching(&scope_for(&session), &session_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn resume_native_edit_watching(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    if session.has_local_only_pause {
        return Err("This retained copy is local-only because an earlier SMB publication is not conclusive. Companion will not resume it without verified receipt safety.".to_string());
    }
    runtime
        .resume_watching(&scope_for(&session), &session_id, ResumeWatchingProof::LocalRescan)
        .await
        .map_err(|error| error.to_string())
}

/// Resume a verified local-only session or launch the verified Sambee server
/// URL to complete browser-backed authorization recovery.
#[tauri::command]
pub async fn resume_native_edit_editing_session(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let scope = scope_for(&session);
    if session.needs_attention == Some(AttentionReason::AuthorizationRecoveryRequired) {
        if !session.server_url.is_empty() {
            use tauri_plugin_shell::ShellExt;
            #[allow(deprecated)]
            let _ = app.shell().open(&session.server_url, None);
        }
        return Err(
            "Sign in to Sambee in your browser and open Companion status or reopen this file to refresh background authorization."
                .to_string(),
        );
    }
    runtime
        .resume_editing_session(&scope, &session_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn retry_native_edit_sync(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let scope = scope_for(&session);
    let control = runtime
        .session_control(&scope, &session_id)
        .await
        .map_err(|error| error.to_string())?;
    let projected = project_session_info(&session, &control, &ProjectedSessionHealth::unavailable(), cfg!(windows));
    if !projected.actions.iter().any(|action| action.id == ProjectedActionId::RetrySync) {
        return Err(
            "Retry is unavailable for this state. Check the publication receipt or resolve the reported conflict first.".to_string(),
        );
    }
    runtime.retry_sync(&scope, &session_id).await.map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn check_native_edit_receipt(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    runtime
        .check_receipt(&scope_for(&session), &session_id)
        .await
        .map_err(|error| error.to_string())
}

fn default_export_directory(app: &AppHandle) -> Option<PathBuf> {
    let resolver = app.path();
    resolver
        .download_dir()
        .ok()
        .filter(|path| path.is_dir())
        .or_else(|| resolver.document_dir().ok().filter(|path| path.is_dir()))
        .or_else(|| resolver.home_dir().ok().filter(|path| path.is_dir()))
}

async fn choose_export_path(app: &AppHandle, original_name: &str) -> Result<Option<PathBuf>, String> {
    if std::path::Path::new(original_name).file_name().and_then(|name| name.to_str()) != Some(original_name) {
        return Err("The retained original file name cannot be used safely for export.".to_string());
    }
    let app = app.clone();
    let original_name = original_name.to_string();
    let default_dir = default_export_directory(&app);
    let title = crate::native_i18n::NativeLocale::from_app(&app)
        .text("nativeExportDialogTitle")
        .to_string();
    tokio::task::spawn_blocking(move || {
        let mut dialog = app.dialog().file().set_title(title).set_file_name(original_name);
        if let Some(dir) = default_dir {
            dialog = dialog.set_directory(dir);
        }
        let selection = dialog.blocking_save_file();
        selection
            .map(|path| path.into_path().map_err(|error| error.to_string()))
            .transpose()
    })
    .await
    .map_err(|error| format!("The export file dialog stopped unexpectedly: {error}"))?
}

#[tauri::command]
pub async fn export_native_edit_copy(app: AppHandle, session_id: String) -> Result<bool, String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let scope = scope_for(&session);
    let snapshots = runtime
        .snapshot_status(&scope, &session_id)
        .await
        .map_err(|error| error.to_string())?;
    let snapshot =
        choose_export_snapshot(&snapshots).ok_or_else(|| "No immutable edited copy is currently available for export.".to_string())?;
    let Some(destination) = choose_export_path(&app, suggested_export_filename(&session)).await? else {
        return Ok(false);
    };
    runtime
        .download_snapshot(&scope, &session_id, &snapshot.snapshot_id, &destination)
        .await
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[cfg(windows)]
#[tauri::command]
pub async fn save_native_edit_as_copy(app: AppHandle, session_id: String) -> Result<LocalNativeEditCommandResult, String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let outcome = runtime
        .save_as_copy(&scope_for(&session), &session_id)
        .await
        .map_err(|error| error.to_string())?;
    Ok(LocalNativeEditCommandResult {
        destination_path: Some(outcome.destination_path),
    })
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn save_native_edit_as_copy(_app: AppHandle, _session_id: String) -> Result<LocalNativeEditCommandResult, String> {
    Err("Automatic SMB native editing is available only on Windows.".to_string())
}

#[tauri::command]
pub async fn discard_native_edit_local_edits(
    app: AppHandle,
    session_id: String,
    discard_version: String,
    confirmed_discard_without_copy: bool,
) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    runtime
        .discard_local_edits(&scope_for(&session), &session_id, &discard_version, confirmed_discard_without_copy)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn keep_native_edit_local_only(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let scope = scope_for(&session);
    if session.observation != ObservationState::NotWatching {
        return Err("Stop watching this copy before keeping the uncertain publication local-only.".to_string());
    }
    if !session.has_uncertain_publication {
        return Err("There is no uncertain publication to keep local-only.".to_string());
    }
    let snapshots = runtime
        .snapshot_status(&scope, &session_id)
        .await
        .map_err(|error| error.to_string())?;
    let snapshot = latest_snapshot(&snapshots, |state| matches!(state, SnapshotDeliveryState::Uncertain { .. }))
        .ok_or_else(|| "The uncertain publication is no longer available. Refresh Companion status.".to_string())?;
    let SnapshotDeliveryState::Uncertain { attempt, .. } = &snapshot.state else {
        return Err("The publication result is not uncertain.".to_string());
    };
    runtime
        .keep_local_only(&scope, &session_id, &attempt.save_id)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn remove_native_edit_local_copy(app: AppHandle, session_id: String, confirmed: bool) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    runtime
        .remove_local_copy(&scope_for(&session), &session_id, confirmed)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn remove_stopped_native_edit_copies(app: AppHandle, confirmed: bool) -> Result<LocalStorageRemovalResult, String> {
    let runtime = runtime(&app)?;
    if !confirmed {
        return Err("Confirm removal before Companion removes stopped local copies.".to_string());
    }
    let outcomes = runtime
        .remove_stopped_local_copies(BulkRemovalScope::AllLocal)
        .await
        .map_err(|error| error.to_string())?
        .into_iter()
        .map(|outcome| LocalStorageRemovalOutcome {
            session_id: outcome.session_id,
            original_name: outcome.original_name,
            result: match outcome.status {
                BulkRemovalOutcomeStatus::Removed => "removed".to_string(),
                BulkRemovalOutcomeStatus::Kept => "kept".to_string(),
            },
            reason_code: outcome.reason_code.map(str::to_string),
        })
        .collect();
    Ok(LocalStorageRemovalResult { outcomes })
}

#[tauri::command]
pub async fn get_native_edit_storage_summary(app: AppHandle) -> Result<Option<AutomaticStorageSummary>, String> {
    let Some(runtime) = app.try_state::<AutomaticNativeEditRuntime>().map(|runtime| runtime.inner().clone()) else {
        return Ok(None);
    };
    Ok(Some(runtime.storage_summary().await))
}

#[tauri::command]
pub async fn set_native_edit_storage_budget(app: AppHandle, budget_bytes: u64) -> Result<AutomaticStorageSummary, String> {
    if !(MIN_STORAGE_BUDGET_BYTES..=MAX_STORAGE_BUDGET_BYTES).contains(&budget_bytes) {
        return Err("The automatic SMB storage budget must be between 1 GiB and 4096 GiB.".to_string());
    }
    runtime(&app)?
        .set_storage_budget(budget_bytes)
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn export_native_edit_migration(app: AppHandle, migration_id: String) -> Result<bool, String> {
    let runtime = runtime(&app)?;
    let migration = runtime
        .unresolved_migrations()
        .await
        .into_iter()
        .find(|migration| migration.migration_id == migration_id && migration.recoverable)
        .ok_or_else(|| "The legacy recovery item is no longer available.".to_string())?;
    let Some(destination) = choose_export_path(&app, &migration.original_name).await? else {
        return Ok(false);
    };
    runtime
        .export_migration(&migration_id, &destination)
        .await
        .map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
pub async fn discard_native_edit_migration(app: AppHandle, migration_id: String, confirmed: bool) -> Result<(), String> {
    runtime(&app)?
        .discard_migration(&migration_id, confirmed)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::status_projection::{project_overall_status, project_session_info, project_session_state_only};

    fn test_session() -> AutomaticSessionView {
        AutomaticSessionView {
            session_id: "session".to_string(),
            account_id: "account".to_string(),
            server_scope: "server".to_string(),
            server_url: String::new(),
            connection_id: "connection".to_string(),
            original_name: "draft.docx".to_string(),
            local_name: "draft.docx".to_string(),
            local_name_adjusted: false,
            observation: ObservationState::Watching,
            sync_phase: SyncPhase::Idle,
            lifecycle: TargetLifecycle::Active,
            state_changed_at_epoch_seconds: 1,
            pending_snapshots: 0,
            has_pending_capture: false,
            has_uncertain_publication: false,
            has_local_only_pause: false,
            needs_attention: None,
            waiting_for_writer: false,
            has_confirmed_save: false,
            size_bytes: Some(1),
            conflict_snapshot_bytes: 0,
            confirmed_conflict_copy_digest: None,
            confirmed_conflict_copy_path: None,
        }
    }

    fn actions_for(session: &AutomaticSessionView, control: &AutomaticSessionControl) -> Vec<LocalNativeEditAction> {
        project_session_info(session, control, &ProjectedSessionHealth::unavailable(), true)
            .actions
            .into_iter()
            .map(|action| action.id)
            .collect()
    }

    #[test]
    fn action_safety_requires_never_sent_and_blocks_retry_while_waiting_for_writer() {
        let session = test_session();
        let with_never_sent = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snapshot".to_string()),
            download_snapshot_id: Some("snapshot".to_string()),
            ..AutomaticSessionControl::default()
        };
        assert!(actions_for(&session, &with_never_sent).contains(&LocalNativeEditAction::RetrySync));

        let mut waiting = session;
        waiting.waiting_for_writer = true;
        assert!(!actions_for(&waiting, &with_never_sent).contains(&LocalNativeEditAction::RetrySync));

        let stopped = AutomaticSessionView {
            observation: ObservationState::NotWatching,
            waiting_for_writer: false,
            ..waiting
        };
        assert!(!actions_for(&stopped, &with_never_sent).contains(&LocalNativeEditAction::RetrySync));
    }

    #[test]
    fn action_safety_blocks_retry_during_uncertain_publication() {
        let mut session = test_session();
        session.pending_snapshots = 1;
        session.has_uncertain_publication = true;
        session.sync_phase = SyncPhase::NeedsAttention;
        let control = AutomaticSessionControl {
            uncertain_save_id: Some("save".to_string()),
            download_snapshot_id: Some("snapshot".to_string()),
            ..AutomaticSessionControl::default()
        };

        let watching_actions = actions_for(&session, &control);
        assert!(watching_actions.contains(&LocalNativeEditAction::StopWatching));
        assert!(watching_actions.contains(&LocalNativeEditAction::CheckPublicationStatus));
        assert!(watching_actions.contains(&LocalNativeEditAction::DownloadEditedCopy));
        assert!(!watching_actions.contains(&LocalNativeEditAction::RetrySync));
        assert!(!watching_actions.contains(&LocalNativeEditAction::KeepLocalCopyOnly));

        session.observation = ObservationState::NotWatching;
        let stopped_actions = actions_for(&session, &control);
        assert!(stopped_actions.contains(&LocalNativeEditAction::KeepLocalCopyOnly));
        assert!(!stopped_actions.contains(&LocalNativeEditAction::ResumeWatching));
        assert!(!stopped_actions.contains(&LocalNativeEditAction::RetrySync));
    }

    #[test]
    fn action_safety_blocks_retry_for_user_decision_conflicts() {
        for reason in [
            AttentionReason::ContentConflict,
            AttentionReason::DestinationRevisionChanged,
            AttentionReason::AuthorizationRecoveryRequired,
            AttentionReason::WriteAccessRevoked,
        ] {
            let mut session = test_session();
            session.pending_snapshots = 1;
            session.needs_attention = Some(reason);
            session.sync_phase = SyncPhase::NeedsAttention;
            let control = AutomaticSessionControl {
                never_sent_snapshot_id: Some("snapshot".to_string()),
                ..AutomaticSessionControl::default()
            };

            assert!(!actions_for(&session, &control).contains(&LocalNativeEditAction::RetrySync));
        }
    }

    #[test]
    fn tray_priority_prefers_attention_over_sync_and_waiting() {
        let session = AutomaticSessionView {
            sync_phase: SyncPhase::Publishing,
            pending_snapshots: 1,
            has_pending_capture: true,
            has_uncertain_publication: true,
            waiting_for_writer: true,
            ..test_session()
        };
        assert_eq!(
            project_overall_status(&[session], 0, 0),
            LocalNativeEditOverallStatus::NeedsAttention
        );
    }

    #[test]
    fn stopped_copies_are_ready_but_remain_in_inventory() {
        let session = AutomaticSessionView {
            observation: ObservationState::NotWatching,
            ..test_session()
        };
        assert_eq!(
            project_overall_status(std::slice::from_ref(&session), 0, 0),
            LocalNativeEditOverallStatus::Ready
        );
        assert_eq!(project_session_state_only(&session), LocalNativeEditSessionState::NotWatching);
    }

    #[test]
    fn legacy_and_removed_commands_are_not_registered_in_the_tauri_handler() {
        let source = include_str!("../lib.rs");
        for command in [
            concat!("commands::open_file::finish_", "editing"),
            concat!("commands::open_file::discard_", "editing"),
            concat!("commands::open_file::get_done_", "editing_context"),
            concat!("commands::open_file::resolve_conflict_", "overwrite"),
            concat!("commands::open_file::resolve_conflict_", "save_copy"),
            concat!("commands::open_file::recovery_", "upload"),
            concat!("commands::open_file::recovery_", "discard"),
            concat!("commands::open_file::recovery_", "dismiss"),
            "use_smb_version_for_native_edit",
        ] {
            assert!(!source.contains(command), "legacy/removed command remains registered: {command}");
        }
    }

    #[test]
    fn choose_export_snapshot_selects_newest_generation_over_older_uncertain_snapshot() {
        use crate::sync::automatic::PublicationAttempt;

        let uncertain_attempt = PublicationAttempt::new("save-1", "1", 10).unwrap();
        let snapshots = vec![
            AutomaticSnapshotView {
                snapshot_id: "snap-1".to_string(),
                capture_generation: 1,
                content_sha256: "sha256:1111".to_string(),
                byte_length: 10,
                state: SnapshotDeliveryState::Uncertain {
                    attempt: uncertain_attempt,
                    became_uncertain_at_epoch_seconds: 11,
                },
            },
            AutomaticSnapshotView {
                snapshot_id: "snap-2".to_string(),
                capture_generation: 2,
                content_sha256: "sha256:2222".to_string(),
                byte_length: 20,
                state: SnapshotDeliveryState::NeverSent,
            },
        ];

        assert_eq!(
            choose_export_snapshot(&snapshots).map(|snap| snap.snapshot_id.as_str()),
            Some("snap-2")
        );
    }

    #[test]
    fn suggested_export_filename_uses_adjusted_local_name_when_present() {
        let mut session = test_session();
        session.original_name = "C:report?.docx".to_string();
        session.local_name = "C_report_.docx".to_string();
        session.local_name_adjusted = false;
        assert_eq!(suggested_export_filename(&session), "C:report?.docx");

        session.local_name_adjusted = true;
        assert_eq!(suggested_export_filename(&session), "C_report_.docx");
    }
}
