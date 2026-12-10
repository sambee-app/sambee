//! Trusted Companion commands for durable automatic native-edit recovery.

use std::path::PathBuf;

use serde::Serialize;
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;

use crate::sync::automatic::{
    AttentionReason, ObservationState, RemovalBlocker, RemovalEligibility, ResumeWatchingProof, SnapshotDeliveryState, SyncPhase,
    TargetLifecycle,
};
use crate::sync::automatic_runtime::{
    AutomaticNativeEditRuntime, AutomaticRuntimeError, AutomaticRuntimeScope, AutomaticSessionView, AutomaticSnapshotView,
    AutomaticStorageSummary,
};

const MAX_UI_SESSIONS: usize = 32;
const MIN_STORAGE_BUDGET_BYTES: u64 = 1024 * 1024 * 1024;
const MAX_STORAGE_BUDGET_BYTES: u64 = 4 * 1024 * 1024 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalNativeEditOverallStatus {
    NeedsAttention,
    Syncing,
    Waiting,
    Watching,
    Ready,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalNativeEditSessionState {
    Watching,
    Waiting,
    Syncing,
    NeedsAttention,
    NotWatching,
    Removed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalNativeEditAction {
    StopWatching,
    ResumeWatching,
    RetrySync,
    CheckPublicationStatus,
    DownloadEditedCopy,
    SaveAsCopy,
    UseSmbVersion,
    KeepLocalCopyOnly,
    RemoveLocalCopy,
}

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
    pub local_safety: String,
    pub app_names: Vec<String>,
    pub app_use_available: bool,
    pub reclaimable_bytes: Option<u64>,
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
    pub sessions: Vec<LocalNativeEditSessionStatus>,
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

#[derive(Clone, Debug)]
pub(crate) struct TrayRuntimeSnapshot {
    pub overall: LocalNativeEditOverallStatus,
    pub sessions: Vec<AutomaticSessionView>,
    pub migration_count: usize,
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

fn session_state(session: &AutomaticSessionView) -> LocalNativeEditSessionState {
    if matches!(session.lifecycle, TargetLifecycle::Removed { .. }) {
        return LocalNativeEditSessionState::Removed;
    }
    if session.needs_attention.is_some() || session.has_uncertain_publication || session.has_local_only_pause {
        return LocalNativeEditSessionState::NeedsAttention;
    }
    if session.sync_phase == SyncPhase::Publishing {
        return LocalNativeEditSessionState::Syncing;
    }
    if session.observation == ObservationState::NotWatching {
        return LocalNativeEditSessionState::NotWatching;
    }
    if session.waiting_for_writer
        || session.sync_phase == SyncPhase::Capturing
        || session.has_pending_capture
        || session.pending_snapshots > 0
    {
        return LocalNativeEditSessionState::Waiting;
    }
    LocalNativeEditSessionState::Watching
}

pub(crate) fn overall_status(sessions: &[AutomaticSessionView], migration_count: usize) -> LocalNativeEditOverallStatus {
    if migration_count > 0
        || sessions.iter().any(|session| {
            session.needs_attention.is_some()
                || session.has_uncertain_publication
                || session.has_local_only_pause
                || session.sync_phase == SyncPhase::NeedsAttention
        })
    {
        LocalNativeEditOverallStatus::NeedsAttention
    } else if sessions.iter().any(|session| session.sync_phase == SyncPhase::Publishing) {
        LocalNativeEditOverallStatus::Syncing
    } else if sessions.iter().any(|session| {
        session.waiting_for_writer
            || session.sync_phase == SyncPhase::Capturing
            || session.has_pending_capture
            || session.pending_snapshots > 0
    }) {
        LocalNativeEditOverallStatus::Waiting
    } else if sessions
        .iter()
        .any(|session| session.observation == ObservationState::Watching && session.lifecycle == TargetLifecycle::Active)
    {
        LocalNativeEditOverallStatus::Watching
    } else {
        LocalNativeEditOverallStatus::Ready
    }
}

pub(crate) async fn tray_runtime_snapshot(app: &AppHandle) -> Option<TrayRuntimeSnapshot> {
    let runtime = app.try_state::<AutomaticNativeEditRuntime>()?.inner().clone();
    let sessions = runtime.local_session_inventory().await;
    let migrations = runtime.unresolved_migrations().await;
    Some(TrayRuntimeSnapshot {
        overall: overall_status(&sessions, migrations.len()),
        sessions,
        migration_count: migrations.len(),
    })
}

fn actions_for(session: &AutomaticSessionView, snapshots: &[AutomaticSnapshotView], removable: bool) -> Vec<LocalNativeEditAction> {
    if matches!(session.lifecycle, TargetLifecycle::Removed { .. }) {
        return Vec::new();
    }
    let uncertain = session.has_uncertain_publication
        || snapshots
            .iter()
            .any(|snapshot| matches!(snapshot.state, SnapshotDeliveryState::Uncertain { .. }));
    let local_only = session.has_local_only_pause
        || snapshots
            .iter()
            .any(|snapshot| matches!(snapshot.state, SnapshotDeliveryState::RetainedLocalOnly { .. }));
    let mut actions = Vec::new();
    match session.observation {
        ObservationState::Watching => actions.push(LocalNativeEditAction::StopWatching),
        ObservationState::NotWatching if !uncertain && !local_only => actions.push(LocalNativeEditAction::ResumeWatching),
        ObservationState::NotWatching => {}
    }
    if uncertain {
        actions.push(LocalNativeEditAction::CheckPublicationStatus);
        if session.observation == ObservationState::NotWatching {
            actions.push(LocalNativeEditAction::KeepLocalCopyOnly);
        }
    } else if retry_sync_is_safe(session, snapshots) {
        actions.push(LocalNativeEditAction::RetrySync);
    }
    if !snapshots.is_empty() {
        actions.push(LocalNativeEditAction::DownloadEditedCopy);
    }
    if session.needs_attention == Some(AttentionReason::ContentConflict) && session.pending_snapshots > 0 {
        actions.push(LocalNativeEditAction::SaveAsCopy);
        if crate::native_edit_safety::safe_removal::supports_protected_replacement() {
            actions.push(LocalNativeEditAction::UseSmbVersion);
        }
    }
    if removable {
        actions.push(LocalNativeEditAction::RemoveLocalCopy);
    }
    actions
}

fn retry_sync_is_safe(session: &AutomaticSessionView, snapshots: &[AutomaticSnapshotView]) -> bool {
    if session.observation != ObservationState::Watching
        || session.sync_phase == SyncPhase::Publishing
        || session.has_uncertain_publication
        || session.has_local_only_pause
        || snapshots.iter().any(|snapshot| {
            matches!(
                snapshot.state,
                SnapshotDeliveryState::Uncertain { .. } | SnapshotDeliveryState::RetainedLocalOnly { .. }
            )
        })
        || matches!(
            session.needs_attention,
            Some(
                AttentionReason::ContentConflict
                    | AttentionReason::DestinationRevisionChanged
                    | AttentionReason::AuthorizationRecoveryRequired
                    | AttentionReason::WriteAccessRevoked
            )
        )
    {
        return false;
    }

    let has_never_sent_snapshot = snapshots
        .iter()
        .any(|snapshot| matches!(snapshot.state, SnapshotDeliveryState::NeverSent));
    let is_waiting = session.waiting_for_writer || session.has_pending_capture || session.sync_phase == SyncPhase::Capturing;
    has_never_sent_snapshot || is_waiting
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
    latest_snapshot(snapshots, |state| {
        matches!(
            state,
            SnapshotDeliveryState::Uncertain { .. } | SnapshotDeliveryState::RetainedLocalOnly { .. }
        )
    })
    .or_else(|| latest_snapshot(snapshots, |_| true))
}

fn removal_reason_code(blocker: RemovalBlocker) -> &'static str {
    match blocker {
        RemovalBlocker::Watching => "watching",
        RemovalBlocker::WorkingFileMissing => "working_file_missing",
        RemovalBlocker::DigestMismatch => "digest_mismatch",
        RemovalBlocker::AppInUse => "app_in_use",
        RemovalBlocker::CheckInconclusive => "check_inconclusive",
        RemovalBlocker::PendingCapture => "pending_capture",
        RemovalBlocker::PendingSnapshot => "pending_snapshot",
        RemovalBlocker::UncertainPublication => "uncertain_publication",
        RemovalBlocker::LocalOnlyPause => "local_only_pause",
        RemovalBlocker::NeedsAttention => "needs_attention",
        RemovalBlocker::NoConfirmedBaseline => "no_confirmed_baseline",
        RemovalBlocker::AlreadyRemoved => "already_removed",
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
    let snapshots = runtime.snapshot_status(&scope, &session.session_id).await.unwrap_or_default();
    let preparation = match status_window.filter(|window| session.lifecycle == TargetLifecycle::Active && status_window_visible(window)) {
        Some(window) => runtime
            .prepare_safe_removal_while(&scope, &session.session_id, || status_window_visible(window))
            .await
            .ok(),
        None => None,
    };
    let removable = preparation
        .as_ref()
        .is_some_and(|preparation| preparation.eligibility == RemovalEligibility::Eligible);
    let app_names = preparation
        .as_ref()
        .map(|preparation| preparation.applications.clone())
        .unwrap_or_default();
    let app_use_available = preparation
        .as_ref()
        .is_some_and(|preparation| preparation.check.app_in_use.is_some());
    let local_safety = if removable {
        "verified_safe"
    } else if preparation
        .as_ref()
        .and_then(|preparation| preparation.check.working_file.as_ref())
        .is_none()
    {
        "unavailable"
    } else {
        "unverified"
    };
    let reclaimable_bytes = removable.then_some(session.size_bytes).flatten();

    LocalNativeEditSessionStatus {
        session_id: session.session_id.clone(),
        original_name: session.original_name.clone(),
        local_name: session.local_name.clone(),
        local_name_adjusted: session.local_name_adjusted,
        state: session_state(&session),
        observation: session.observation,
        sync_phase: session.sync_phase,
        state_changed_at_epoch_seconds: session.state_changed_at_epoch_seconds,
        pending_snapshots: session.pending_snapshots,
        needs_attention: session.needs_attention.clone(),
        waiting_for_writer: session.waiting_for_writer,
        has_uncertain_publication: session.has_uncertain_publication,
        has_local_only_pause: session.has_local_only_pause,
        size_bytes: session.size_bytes,
        local_safety: local_safety.to_string(),
        app_names,
        app_use_available,
        reclaimable_bytes,
        actions: actions_for(&session, &snapshots, removable),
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
            sessions: Vec::new(),
            migrations: Vec::new(),
            storage: None,
        });
    };
    let runtime = runtime_state.inner().clone();
    let mut inventory = runtime.local_session_inventory().await;
    let migrations = runtime.unresolved_migrations().await;
    let overall = overall_status(&inventory, migrations.len());
    let status_window = include_dialog_details.unwrap_or(false).then_some(window);
    inventory.sort_by_key(|session| std::cmp::Reverse(session.state_changed_at_epoch_seconds));
    inventory.truncate(MAX_UI_SESSIONS);
    const MAX_DIALOG_DETAIL_CONCURRENCY: usize = 4;
    let concurrency = std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_DIALOG_DETAIL_CONCURRENCY));
    let mut join_set = tokio::task::JoinSet::new();
    for (index, session) in inventory.into_iter().enumerate() {
        let runtime = runtime.clone();
        let status_window = status_window.clone();
        let concurrency = std::sync::Arc::clone(&concurrency);
        join_set.spawn(async move {
            let _permit = concurrency.acquire_owned().await.ok();
            let projected = build_session_status(&runtime, session, status_window.as_ref()).await;
            (index, projected)
        });
    }
    let mut indexed = Vec::new();
    while let Some(joined) = join_set.join_next().await {
        if let Ok(entry) = joined {
            indexed.push(entry);
        }
    }
    indexed.sort_by_key(|(index, _)| *index);
    let sessions = indexed.into_iter().map(|(_, session)| session).collect();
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
        sessions,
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

#[tauri::command]
pub async fn retry_native_edit_sync(app: AppHandle, session_id: String) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let snapshots = runtime
        .snapshot_status(&scope_for(&session), &session_id)
        .await
        .map_err(|error| error.to_string())?;
    if !retry_sync_is_safe(&session, &snapshots) {
        return Err(
            "Retry is unavailable for this state. Check the publication receipt or resolve the reported conflict first.".to_string(),
        );
    }
    runtime
        .retry_sync(&scope_for(&session), &session_id)
        .await
        .map_err(|error| error.to_string())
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

fn choose_export_path(app: &AppHandle, original_name: &str) -> Result<Option<PathBuf>, String> {
    if std::path::Path::new(original_name).file_name().and_then(|name| name.to_str()) != Some(original_name) {
        return Err("The retained original file name cannot be used safely for export.".to_string());
    }
    let locale = crate::native_i18n::NativeLocale::from_app(app);
    let selection = app
        .dialog()
        .file()
        .set_title(locale.text("nativeExportDialogTitle"))
        .set_file_name(original_name)
        .blocking_save_file();
    selection
        .map(|path| path.into_path().map_err(|error| error.to_string()))
        .transpose()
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
    let Some(destination) = choose_export_path(&app, &session.original_name)? else {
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

#[cfg(windows)]
#[tauri::command]
pub async fn use_smb_version_for_native_edit(app: AppHandle, session_id: String, confirmed_preserved: bool) -> Result<(), String> {
    let runtime = runtime(&app)?;
    let session = scoped_session(&runtime, &session_id).await.map_err(|error| error.to_string())?;
    let scope = scope_for(&session);
    let snapshots = runtime
        .snapshot_status(&scope, &session_id)
        .await
        .map_err(|error| error.to_string())?;
    let snapshot = latest_snapshot(&snapshots, |state| matches!(state, SnapshotDeliveryState::NeverSent))
        .ok_or_else(|| "The reviewed conflict snapshot is no longer available.".to_string())?;
    runtime
        .use_smb_version(&scope, &session_id, &snapshot.snapshot_id, confirmed_preserved)
        .await
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
#[tauri::command]
pub async fn use_smb_version_for_native_edit(_app: AppHandle, _session_id: String, _confirmed_preserved: bool) -> Result<(), String> {
    Err("Automatic SMB native editing is available only on Windows.".to_string())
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
    let inventory = runtime.local_session_inventory().await;
    let mut outcomes = Vec::new();
    for session in inventory {
        if session.observation != ObservationState::NotWatching {
            continue;
        }
        let scope = scope_for(&session);
        let preparation = match runtime.prepare_safe_removal(&scope, &session.session_id).await {
            Ok(preparation) => preparation,
            Err(_) => {
                outcomes.push(LocalStorageRemovalOutcome {
                    session_id: session.session_id,
                    original_name: session.original_name,
                    result: "kept".to_string(),
                    reason_code: Some("check_inconclusive".to_string()),
                });
                continue;
            }
        };
        match preparation.eligibility {
            RemovalEligibility::Eligible => match runtime.remove_local_copy(&scope, &session.session_id, true).await {
                Ok(()) => outcomes.push(LocalStorageRemovalOutcome {
                    session_id: session.session_id,
                    original_name: session.original_name,
                    result: "removed".to_string(),
                    reason_code: None,
                }),
                Err(_) => outcomes.push(LocalStorageRemovalOutcome {
                    session_id: session.session_id,
                    original_name: session.original_name,
                    result: "kept".to_string(),
                    reason_code: Some("check_inconclusive".to_string()),
                }),
            },
            RemovalEligibility::Blocked(blockers) => outcomes.push(LocalStorageRemovalOutcome {
                session_id: session.session_id,
                original_name: session.original_name,
                result: "kept".to_string(),
                reason_code: blockers.first().copied().map(removal_reason_code).map(str::to_string),
            }),
        }
    }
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
    let Some(destination) = choose_export_path(&app, &migration.original_name)? else {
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
        }
    }

    fn test_snapshot(state: SnapshotDeliveryState) -> AutomaticSnapshotView {
        AutomaticSnapshotView {
            snapshot_id: "snapshot".to_string(),
            capture_generation: 1,
            content_sha256: "sha256:test".to_string(),
            byte_length: 1,
            state,
        }
    }

    #[test]
    fn action_safety_requires_never_sent_or_waiting_before_retry() {
        let session = test_session();
        let never_sent = test_snapshot(SnapshotDeliveryState::NeverSent);
        assert!(actions_for(&session, std::slice::from_ref(&never_sent), false).contains(&LocalNativeEditAction::RetrySync));

        let mut waiting = session;
        waiting.waiting_for_writer = true;
        assert!(actions_for(&waiting, &[], false).contains(&LocalNativeEditAction::RetrySync));

        let stopped = AutomaticSessionView {
            observation: ObservationState::NotWatching,
            ..waiting
        };
        assert!(!actions_for(&stopped, std::slice::from_ref(&never_sent), false).contains(&LocalNativeEditAction::RetrySync));
    }

    #[test]
    fn action_safety_blocks_retry_during_uncertain_publication() {
        let mut session = test_session();
        session.pending_snapshots = 1;
        session.has_uncertain_publication = true;
        session.sync_phase = SyncPhase::NeedsAttention;
        let attempt = crate::sync::automatic::PublicationAttempt::new("save", "revision", 1).unwrap();
        let uncertain = test_snapshot(SnapshotDeliveryState::Uncertain {
            attempt,
            became_uncertain_at_epoch_seconds: 1,
        });

        let watching_actions = actions_for(&session, std::slice::from_ref(&uncertain), false);
        assert!(watching_actions.contains(&LocalNativeEditAction::StopWatching));
        assert!(watching_actions.contains(&LocalNativeEditAction::CheckPublicationStatus));
        assert!(watching_actions.contains(&LocalNativeEditAction::DownloadEditedCopy));
        assert!(!watching_actions.contains(&LocalNativeEditAction::RetrySync));
        assert!(!watching_actions.contains(&LocalNativeEditAction::KeepLocalCopyOnly));

        session.observation = ObservationState::NotWatching;
        let stopped_actions = actions_for(&session, std::slice::from_ref(&uncertain), false);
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
        ] {
            let mut session = test_session();
            session.pending_snapshots = 1;
            session.needs_attention = Some(reason);
            session.sync_phase = SyncPhase::NeedsAttention;
            let never_sent = test_snapshot(SnapshotDeliveryState::NeverSent);

            assert!(!actions_for(&session, std::slice::from_ref(&never_sent), false).contains(&LocalNativeEditAction::RetrySync));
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
        assert_eq!(overall_status(&[session], 0), LocalNativeEditOverallStatus::NeedsAttention);
    }

    #[test]
    fn stopped_copies_are_ready_but_remain_in_inventory() {
        let session = AutomaticSessionView {
            observation: ObservationState::NotWatching,
            ..test_session()
        };
        assert_eq!(
            overall_status(std::slice::from_ref(&session), 0),
            LocalNativeEditOverallStatus::Ready
        );
        assert_eq!(session_state(&session), LocalNativeEditSessionState::NotWatching);
    }

    #[test]
    fn legacy_commands_are_not_registered_in_the_tauri_handler() {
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
        ] {
            assert!(!source.contains(command), "legacy command remains registered: {command}");
        }
    }
}
