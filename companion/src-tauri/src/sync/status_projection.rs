//! Single shared status, action, and tray projection for automatic native editing.
//!
//! Used by the localhost browser API (`server/native_edit.rs`), trusted Tauri
//! commands (`commands/native_edit.rs`), and the system tray (`lib.rs`) so all
//! three surfaces agree on session state, overall status, tray items, and safe
//! recovery actions.

use serde::{Deserialize, Serialize};

use crate::sync::automatic::{AttentionReason, DiscardReview, ObservationState, SyncPhase, TargetLifecycle};
use crate::sync::runtime::{
    AutomaticApplicationUse, AutomaticLocalSafety, AutomaticSessionControl, AutomaticSessionView,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectedOverallStatus {
    NeedsAttention,
    Syncing,
    Waiting,
    Watching,
    Ready,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectedSessionState {
    Watching,
    SyncComplete,
    WaitingToSync,
    Syncing,
    NeedsAttention,
    NotWatching,
    Removed,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProjectedActionId {
    StopWatching,
    ResumeWatching,
    RetrySync,
    CheckPublicationStatus,
    DownloadEditedCopy,
    SaveAsCopy,
    DiscardLocalEdits,
    KeepLocalCopyOnly,
    ResumeEditingSession,
    RemoveLocalCopy,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectedAction {
    pub id: ProjectedActionId,
    pub safe: bool,
    pub confirmation_required: bool,
    pub confirmation_message: Option<String>,
    pub requires_explicit_discard_confirmation: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectedSessionHealth {
    pub local_safety: AutomaticLocalSafety,
    pub app_use: AutomaticApplicationUse,
    pub checking: bool,
    pub discard_review: Option<DiscardReview>,
}

impl ProjectedSessionHealth {
    pub fn unavailable() -> Self {
        Self {
            local_safety: AutomaticLocalSafety::Unavailable,
            app_use: AutomaticApplicationUse::Unavailable,
            checking: false,
            discard_review: None,
        }
    }

    pub fn from_runtime(
        local_safety: AutomaticLocalSafety,
        app_use: AutomaticApplicationUse,
        discard_review: Option<DiscardReview>,
    ) -> Self {
        Self {
            local_safety,
            app_use,
            checking: false,
            discard_review,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectedSessionInfo {
    pub state: ProjectedSessionState,
    pub reason_code: &'static str,
    pub reason: &'static str,
    pub reclaimable_bytes: Option<u64>,
    pub discard_reclaimable_bytes: Option<u64>,
    pub discard_review: Option<DiscardReview>,
    pub actions: Vec<ProjectedAction>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectedTraySession {
    pub original_name: String,
    pub state_key: &'static str,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectedTraySnapshot {
    pub overall: ProjectedOverallStatus,
    pub sessions: Vec<ProjectedTraySession>,
    pub extra_count: usize,
    pub migration_count: usize,
}

/// Compute aggregate status across ALL active sessions (never truncated) so
/// older attention items are never hidden by recent-activity list bounds.
pub fn project_overall_status(sessions: &[AutomaticSessionView], migration_count: usize) -> ProjectedOverallStatus {
    let active = || {
        sessions
            .iter()
            .filter(|session| !matches!(session.lifecycle, TargetLifecycle::Removed { .. }))
    };

    if migration_count > 0
        || active().any(|session| {
            session.needs_attention.is_some()
                || session.has_uncertain_publication
                || session.has_local_only_pause
                || session.sync_phase == SyncPhase::NeedsAttention
        })
    {
        ProjectedOverallStatus::NeedsAttention
    } else if active().any(|session| session.sync_phase == SyncPhase::Publishing) {
        ProjectedOverallStatus::Syncing
    } else if active().any(|session| {
        session.waiting_for_writer
            || session.sync_phase == SyncPhase::Capturing
            || session.has_pending_capture
            || session.pending_snapshots > 0
    }) {
        ProjectedOverallStatus::Waiting
    } else if active().any(|session| session.observation == ObservationState::Watching) {
        ProjectedOverallStatus::Watching
    } else {
        ProjectedOverallStatus::Ready
    }
}

/// Project the tray menu snapshot from all sessions, excluding terminal `Removed` sessions.
pub fn project_tray_snapshot(sessions: &[AutomaticSessionView], migration_count: usize) -> ProjectedTraySnapshot {
    let overall = project_overall_status(sessions, migration_count);
    let mut active = sessions
        .iter()
        .filter(|session| !matches!(session.lifecycle, TargetLifecycle::Removed { .. }))
        .collect::<Vec<_>>();
    active.sort_by(|left, right| {
        right
            .state_changed_at_epoch_seconds
            .cmp(&left.state_changed_at_epoch_seconds)
            .then_with(|| left.session_id.cmp(&right.session_id))
    });
    let extra_count = active.len().saturating_sub(3);
    let items = active
        .into_iter()
        .take(3)
        .map(|session| {
            let state = project_session_state_only(session);
            ProjectedTraySession {
                original_name: session.original_name.clone(),
                state_key: tray_session_key(state),
            }
        })
        .collect();
    ProjectedTraySnapshot {
        overall,
        sessions: items,
        extra_count,
        migration_count,
    }
}

pub fn tray_status_key(status: ProjectedOverallStatus) -> &'static str {
    match status {
        ProjectedOverallStatus::NeedsAttention => "trayStatusAttention",
        ProjectedOverallStatus::Syncing => "trayStatusSyncing",
        ProjectedOverallStatus::Waiting => "trayStatusWaiting",
        ProjectedOverallStatus::Watching => "trayStatusWatching",
        ProjectedOverallStatus::Ready => "trayStatusReady",
    }
}

pub fn tray_session_key(state: ProjectedSessionState) -> &'static str {
    match state {
        ProjectedSessionState::NeedsAttention => "traySessionAttention",
        ProjectedSessionState::Syncing => "traySessionSyncing",
        ProjectedSessionState::WaitingToSync => "traySessionWaiting",
        ProjectedSessionState::Watching | ProjectedSessionState::SyncComplete => "traySessionWatching",
        ProjectedSessionState::NotWatching | ProjectedSessionState::Removed => "traySessionStopped",
    }
}

pub fn project_session_state_only(view: &AutomaticSessionView) -> ProjectedSessionState {
    if matches!(view.lifecycle, TargetLifecycle::Removed { .. }) {
        return ProjectedSessionState::Removed;
    }
    if view.needs_attention.is_some()
        || view.sync_phase == SyncPhase::NeedsAttention
        || view.has_uncertain_publication
        || view.has_local_only_pause
    {
        return ProjectedSessionState::NeedsAttention;
    }
    if view.sync_phase == SyncPhase::Publishing {
        return ProjectedSessionState::Syncing;
    }
    if view.waiting_for_writer
        || view.sync_phase == SyncPhase::Capturing
        || view.has_pending_capture
        || view.pending_snapshots > 0
    {
        return ProjectedSessionState::WaitingToSync;
    }
    if view.observation == ObservationState::NotWatching {
        return ProjectedSessionState::NotWatching;
    }
    ProjectedSessionState::Watching
}

/// Project full display state, reason, reclaimable bytes, and safe actions for one session.
pub fn project_session_info(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    health: &ProjectedSessionHealth,
    automatic_smb_supported: bool,
) -> ProjectedSessionInfo {
    let (state, reason_code, reason) = project_session_state_and_reason(view, control, health);
    if view.needs_attention == Some(AttentionReason::LocalJournalRecoveryRequired) {
        return ProjectedSessionInfo {
            state,
            reason_code,
            reason,
            reclaimable_bytes: None,
            discard_reclaimable_bytes: None,
            discard_review: None,
            actions: control.download_snapshot_id.as_ref().map_or_else(Vec::new, |_| {
                vec![projected_action(ProjectedActionId::DownloadEditedCopy, false, None)]
            }),
        };
    }
    let removable = is_clean_removal_safe(view, control, health);
    let missing_removable = !removable && is_missing_file_removal_safe(view, control, health);
    let reclaimable_bytes = if removable { view.size_bytes } else { None };
    let discard_review = health
        .discard_review
        .as_ref()
        .filter(|_| !removable && is_conflict_discard_safe(view, control, health, automatic_smb_supported));
    let discard_reclaimable_bytes = if discard_review.is_some() {
        Some(view.size_bytes.unwrap_or(0).saturating_add(view.conflict_snapshot_bytes))
    } else {
        None
    };
    let actions = build_projected_actions(
        view,
        control,
        automatic_smb_supported,
        removable,
        missing_removable,
        discard_review,
        discard_reclaimable_bytes,
    );
    ProjectedSessionInfo {
        state,
        reason_code,
        reason,
        reclaimable_bytes,
        discard_reclaimable_bytes,
        discard_review: discard_review.cloned(),
        actions,
    }
}

fn project_session_state_and_reason(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    health: &ProjectedSessionHealth,
) -> (ProjectedSessionState, &'static str, &'static str) {
    if matches!(view.lifecycle, TargetLifecycle::Removed { .. }) {
        return (
            ProjectedSessionState::Removed,
            "local_copy_removed",
            "The retained local copy was removed.",
        );
    }
    if let Some(reason) = &view.needs_attention {
        let (code, message) = attention_reason(reason);
        return (ProjectedSessionState::NeedsAttention, code, message);
    }
    if view.sync_phase == SyncPhase::NeedsAttention
        || view.has_uncertain_publication
        || view.has_local_only_pause
        || control.has_local_only_pause
    {
        let (code, message) = if view.has_local_only_pause || control.has_local_only_pause {
            (
                "publication_kept_local_only",
                "The uncertain publication was kept local-only. Export or resume it only after confirming the old save cannot take effect.",
            )
        } else {
            (
                "publication_receipt_uncertain",
                "Sambee has not confirmed the save result. Check its publication status before retrying.",
            )
        };
        return (ProjectedSessionState::NeedsAttention, code, message);
    }
    if view.sync_phase == SyncPhase::Publishing {
        return (
            ProjectedSessionState::Syncing,
            "syncing",
            "Companion is publishing the latest protected snapshot.",
        );
    }
    if view.sync_phase == SyncPhase::Capturing {
        return (
            ProjectedSessionState::WaitingToSync,
            "capturing_local_changes",
            "Companion is capturing the latest local changes.",
        );
    }
    if view.waiting_for_writer {
        return (
            ProjectedSessionState::WaitingToSync,
            "waiting_for_application",
            "Companion is waiting for the application to finish its file update.",
        );
    }
    if view.pending_snapshots > 0 || view.has_pending_capture || control.has_pending_capture {
        return (
            ProjectedSessionState::WaitingToSync,
            "waiting_to_sync",
            "A protected edit snapshot is waiting for its next safe sync step.",
        );
    }
    if view.observation == ObservationState::NotWatching {
        return (
            ProjectedSessionState::NotWatching,
            "watching_stopped",
            "Companion is retaining the local copy without watching later saves.",
        );
    }
    if view.has_confirmed_save && health.local_safety == AutomaticLocalSafety::VerifiedSafe {
        return (
            ProjectedSessionState::SyncComplete,
            "sync_complete",
            "Companion confirmed the latest saved version on SMB and continues watching for later saves.",
        );
    }
    (
        ProjectedSessionState::Watching,
        "watching",
        "Companion is watching the retained local copy for saved changes.",
    )
}

pub fn attention_reason(reason: &AttentionReason) -> (&'static str, &'static str) {
    match reason {
        AttentionReason::WorkingFileMissing => (
            "working_file_missing",
            "The retained working copy is missing. Restore it or remove the stopped local session.",
        ),
        AttentionReason::WorkingFileUnreadable => (
            "working_file_unreadable",
            "Companion cannot read the retained working copy. Correct access and retry.",
        ),
        AttentionReason::SnapshotMissing => (
            "snapshot_missing",
            "A protected edit snapshot is missing. Export any needed local data, or stop watching and discard local edits.",
        ),
        AttentionReason::LocalJournalRecoveryRequired => (
            "local_journal_recovery_required",
            "Sync is paused because Companion could not recover this local edit. Check local storage access and restart Companion.",
        ),
        AttentionReason::AuthorizationRecoveryRequired => (
            "authorization_recovery_required",
            "Sambee authorization is no longer usable. Resume the editing session or reopen the file in Sambee to recover it.",
        ),
        AttentionReason::WriteAccessRevoked => (
            "write_access_revoked",
            "Write access to the SMB file was revoked. Contact your administrator, download the edited copy if needed, or stop watching to remove or discard this local copy.",
        ),
        AttentionReason::DestinationRevisionChanged => (
            "destination_revision_changed",
            "The SMB connection or destination changed. Download the edited copy if needed, stop watching to remove or discard this local copy, and reopen the new destination in Sambee.",
        ),
        AttentionReason::ContentConflict => (
            "content_conflict",
            "The SMB original changed. Save as copy, download the edited copy, or stop watching and discard local edits.",
        ),
        AttentionReason::RemoteStateUnverified => (
            "remote_state_unverified",
            "Companion cannot verify the SMB original. Check the connection and retry sync.",
        ),
        AttentionReason::StorageBudgetUnavailable => (
            "storage_budget_unavailable",
            "The Companion native-edit storage budget is exhausted. Reclaim stopped local copies and retry.",
        ),
        AttentionReason::StorageBudgetInvalid => (
            "storage_budget_invalid",
            "Set a valid storage budget in Companion Preferences to resume capture.",
        ),
        AttentionReason::StorageFreeSpaceUnavailable => (
            "storage_free_space_unavailable",
            "The Companion data volume has insufficient free space. Free space and retry.",
        ),
    }
}

fn is_clean_removal_safe(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    health: &ProjectedSessionHealth,
) -> bool {
    !matches!(view.lifecycle, TargetLifecycle::Removed { .. })
        && view.observation == ObservationState::NotWatching
        && health.local_safety == AutomaticLocalSafety::VerifiedSafe
        && !matches!(health.app_use, AutomaticApplicationUse::InUse(_))
        && !view.has_uncertain_publication
        && control.uncertain_save_id.is_none()
        && !view.has_local_only_pause
        && !control.has_local_only_pause
        && !view.has_pending_capture
        && !control.has_pending_capture
        && view.pending_snapshots == 0
        && view
            .needs_attention
            .as_ref()
            .is_none_or(AttentionReason::allows_clean_removal)
}

fn is_missing_file_removal_safe(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    health: &ProjectedSessionHealth,
) -> bool {
    !matches!(view.lifecycle, TargetLifecycle::Removed { .. })
        && view.observation == ObservationState::NotWatching
        && view.needs_attention == Some(AttentionReason::WorkingFileMissing)
        && view.size_bytes.is_none()
        && health.local_safety == AutomaticLocalSafety::Unavailable
        && !view.has_uncertain_publication
        && control.uncertain_save_id.is_none()
        && !view.has_local_only_pause
        && !control.has_local_only_pause
        && !view.has_pending_capture
        && !control.has_pending_capture
        && view.pending_snapshots == 0
}

fn is_conflict_discard_safe(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    health: &ProjectedSessionHealth,
    automatic_smb_supported: bool,
) -> bool {
    automatic_smb_supported
        && !matches!(view.lifecycle, TargetLifecycle::Removed { .. })
        && view.observation == ObservationState::NotWatching
        && view
            .needs_attention
            .as_ref()
            .is_some_and(AttentionReason::allows_confirmed_discard)
        && !matches!(health.app_use, AutomaticApplicationUse::InUse(_))
        && !view.has_uncertain_publication
        && control.uncertain_save_id.is_none()
        && !view.has_pending_capture
        && !control.has_pending_capture
        && !view.has_local_only_pause
        && !control.has_local_only_pause
}

fn retry_sync_is_safe(view: &AutomaticSessionView, control: &AutomaticSessionControl) -> bool {
    // Never offer retry_sync while waiting_for_writer is true or while a
    // non-recoverable conflict/auth/access/destination error blocks sync.
    if view.observation != ObservationState::Watching
        || view.waiting_for_writer
        || view.sync_phase == SyncPhase::Publishing
        || view.sync_phase == SyncPhase::Capturing
        || view.has_pending_capture
        || control.has_pending_capture
        || view.has_uncertain_publication
        || control.uncertain_save_id.is_some()
        || view.has_local_only_pause
        || control.has_local_only_pause
        || matches!(
            view.needs_attention,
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

    control.never_sent_snapshot_id.is_some() || view.needs_attention == Some(AttentionReason::RemoteStateUnverified)
}

#[allow(clippy::too_many_arguments)]
fn build_projected_actions(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    automatic_smb_supported: bool,
    removable: bool,
    missing_removable: bool,
    discard_review: Option<&DiscardReview>,
    discard_reclaimable_bytes: Option<u64>,
) -> Vec<ProjectedAction> {
    if matches!(view.lifecycle, TargetLifecycle::Removed { .. }) {
        return Vec::new();
    }
    let mut actions = Vec::new();
    let needs_authorization = view.needs_attention == Some(AttentionReason::AuthorizationRecoveryRequired);
    let uncertain = view.has_uncertain_publication || control.uncertain_save_id.is_some();
    let local_only = view.has_local_only_pause || control.has_local_only_pause;

    if needs_authorization {
        actions.push(projected_action(ProjectedActionId::ResumeEditingSession, false, None));
    }

    if view.observation == ObservationState::Watching {
        actions.push(projected_action(ProjectedActionId::StopWatching, false, None));
    } else if !needs_authorization && local_only && control.can_resume_local_only {
        actions.push(projected_action(
            ProjectedActionId::ResumeEditingSession,
            true,
            Some("Resume editing only after confirming that the older uncertain SMB save can no longer take effect.".to_string()),
        ));
    } else if !needs_authorization && !uncertain && !local_only {
        actions.push(projected_action(ProjectedActionId::ResumeWatching, false, None));
    }

    if uncertain || (control.local_only_save_id.is_some() && !control.can_resume_local_only) {
        actions.push(projected_action(ProjectedActionId::CheckPublicationStatus, false, None));
    } else if retry_sync_is_safe(view, control) {
        actions.push(projected_action(ProjectedActionId::RetrySync, false, None));
    }

    if control.download_snapshot_id.is_some() {
        actions.push(projected_action(ProjectedActionId::DownloadEditedCopy, false, None));
    }

    // Allow Save as copy on both watching and stopped (`NotWatching`) conflicted sessions.
    if automatic_smb_supported
        && control.never_sent_snapshot_id.is_some()
        && view.needs_attention == Some(AttentionReason::ContentConflict)
        && !local_only
        && !view.has_pending_capture
        && !control.has_pending_capture
        && !uncertain
    {
        actions.push(projected_action(ProjectedActionId::SaveAsCopy, false, None));
    }

    if let Some(review) = discard_review {
        let reclaimed = format_bytes_human(discard_reclaimable_bytes.unwrap_or(0));
        let message = if review.conflict_copy_confirmed {
            format!(
                "Close {} before continuing. Companion will discard the retained local version ({}) and reclaim about {}. An SMB conflict copy of this exact local version was already confirmed.",
                view.original_name, view.local_name, reclaimed
            )
        } else {
            format!(
                "Close {} before continuing. Companion will discard the retained local version ({}) and reclaim about {}. Confirm that you saved your local edit elsewhere or agree to discard it.",
                view.original_name, view.local_name, reclaimed
            )
        };
        actions.push(ProjectedAction {
            id: ProjectedActionId::DiscardLocalEdits,
            safe: true,
            confirmation_required: true,
            confirmation_message: Some(message),
            requires_explicit_discard_confirmation: !review.conflict_copy_confirmed,
        });
    }

    if view.observation == ObservationState::NotWatching && uncertain {
        actions.push(projected_action(
            ProjectedActionId::KeepLocalCopyOnly,
            true,
            Some("Stop automatic upload for the uncertain save and retain its protected snapshot for local export.".to_string()),
        ));
    }

    if removable {
        let reclaimed = format_bytes_human(view.size_bytes.unwrap_or(0));
        actions.push(projected_action(
            ProjectedActionId::RemoveLocalCopy,
            true,
            Some(format!(
                "Close {} before continuing. Companion will remove only this stopped, confirmed-clean local copy and reclaim about {}. Sibling files are not affected.",
                view.original_name, reclaimed
            )),
        ));
    } else if missing_removable {
        actions.push(projected_action(
            ProjectedActionId::RemoveLocalCopy,
            true,
            Some(format!(
                "The retained local working copy for {} is already missing. Companion will retire this stopped session and revoke its background grant. Sibling files and the SMB file are not affected.",
                view.original_name
            )),
        ));
    }

    actions
}

fn projected_action(id: ProjectedActionId, confirmation_required: bool, confirmation_message: Option<String>) -> ProjectedAction {
    ProjectedAction {
        id,
        safe: true,
        confirmation_required,
        confirmation_message,
        requires_explicit_discard_confirmation: false,
    }
}

pub fn format_bytes_human(bytes: u64) -> String {
    const KIB: f64 = 1024.0;
    const MIB: f64 = 1024.0 * 1024.0;
    const GIB: f64 = 1024.0 * 1024.0 * 1024.0;
    let value = bytes as f64;
    if value >= GIB {
        format!("{:.1} GiB", value / GIB)
    } else if value >= MIB {
        format!("{:.1} MiB", value / MIB)
    } else if value >= KIB {
        format!("{:.1} KiB", value / KIB)
    } else {
        format!("{bytes} B")
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::automatic::RemovalReason;

    fn sample_view(id: &str) -> AutomaticSessionView {
        AutomaticSessionView {
            session_id: id.to_string(),
            account_id: "account-1".to_string(),
            server_scope: "https://sambee.example.com".to_string(),
            server_url: "https://sambee.example.com".to_string(),
            connection_id: "conn-1".to_string(),
            original_name: "report.docx".to_string(),
            local_name: "report.docx".to_string(),
            local_name_adjusted: false,
            observation: ObservationState::Watching,
            sync_phase: SyncPhase::Idle,
            lifecycle: TargetLifecycle::Active,
            state_changed_at_epoch_seconds: 100,
            pending_snapshots: 0,
            has_pending_capture: false,
            has_uncertain_publication: false,
            has_local_only_pause: false,
            needs_attention: None,
            waiting_for_writer: false,
            has_confirmed_save: false,
            size_bytes: Some(2048),
            conflict_snapshot_bytes: 0,
            confirmed_conflict_copy_digest: None,
            confirmed_conflict_copy_path: None,
        }
    }

    #[test]
    fn never_offers_retry_sync_while_waiting_for_writer() {
        let mut view = sample_view("s1");
        view.waiting_for_writer = true;
        view.pending_snapshots = 1;
        let control = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snap-1".to_string()),
            ..AutomaticSessionControl::default()
        };
        let projected = project_session_info(&view, &control, &ProjectedSessionHealth::unavailable(), true);
        assert!(!projected.actions.iter().any(|action| action.id == ProjectedActionId::RetrySync));
    }

    #[test]
    fn stopped_conflicted_session_offers_save_as_copy_and_discard_local_edits() {
        let mut view = sample_view("s1");
        view.observation = ObservationState::NotWatching;
        view.needs_attention = Some(AttentionReason::ContentConflict);
        view.pending_snapshots = 1;
        view.conflict_snapshot_bytes = 1024;
        let control = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snap-1".to_string()),
            download_snapshot_id: Some("snap-1".to_string()),
            conflict_copy_confirmed: false,
            ..AutomaticSessionControl::default()
        };
        let unchecked = project_session_info(&view, &control, &ProjectedSessionHealth::unavailable(), true);
        assert!(unchecked.actions.iter().any(|action| action.id == ProjectedActionId::SaveAsCopy));
        assert!(!unchecked
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::DiscardLocalEdits));
        let health = ProjectedSessionHealth::from_runtime(
            AutomaticLocalSafety::Unverified,
            AutomaticApplicationUse::None,
            Some(DiscardReview {
                version: "reviewed".to_string(),
                conflict_copy_confirmed: false,
            }),
        );
        let projected = project_session_info(&view, &control, &health, true);
        let discard = projected
            .actions
            .iter()
            .find(|action| action.id == ProjectedActionId::DiscardLocalEdits)
            .expect("DiscardLocalEdits action must be offered");
        assert!(discard.confirmation_required);
        assert!(discard.requires_explicit_discard_confirmation);
        assert_eq!(projected.discard_reclaimable_bytes, Some(3072));
    }

    #[test]
    fn aggregate_status_detects_attention_past_session_64_and_tray_excludes_removed() {
        let mut sessions = (0..70)
            .map(|index| {
                let mut v = sample_view(&format!("s-{index:02}"));
                v.state_changed_at_epoch_seconds = 1000 - index as u64;
                v
            })
            .collect::<Vec<_>>();
        sessions[68].needs_attention = Some(AttentionReason::ContentConflict);
        sessions[0].lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: 1001,
            reason: RemovalReason::UserRequested,
        };
        sessions[0].observation = ObservationState::NotWatching;

        assert_eq!(project_overall_status(&sessions, 0), ProjectedOverallStatus::NeedsAttention);
        let tray = project_tray_snapshot(&sessions, 0);
        assert_eq!(tray.overall, ProjectedOverallStatus::NeedsAttention);
        assert_eq!(tray.sessions.len(), 3);
        assert_eq!(tray.extra_count, 66); // 69 active sessions - 3 shown = 66
    }

    #[test]
    fn stopped_working_file_missing_without_pending_work_offers_remove_local_copy() {
        let mut view = sample_view("s-missing");
        view.observation = ObservationState::NotWatching;
        view.needs_attention = Some(AttentionReason::WorkingFileMissing);
        view.size_bytes = None;
        let control = AutomaticSessionControl::default();
        let projected = project_session_info(&view, &control, &ProjectedSessionHealth::unavailable(), true);
        assert!(projected.actions.iter().any(|action| action.id == ProjectedActionId::RemoveLocalCopy));
        assert_eq!(projected.reclaimable_bytes, None);

        // If an unresolved snapshot exists, missing-file retirement must NOT be offered.
        view.pending_snapshots = 1;
        let blocked = project_session_info(&view, &control, &ProjectedSessionHealth::unavailable(), true);
        assert!(!blocked.actions.iter().any(|action| action.id == ProjectedActionId::RemoveLocalCopy));
    }

    #[test]
    fn stopped_terminal_attention_states_offer_clean_removal_or_confirmed_discard() {
        // Clean stopped DestinationRevisionChanged offers RemoveLocalCopy (not DiscardLocalEdits or SaveAsCopy).
        let mut moved_clean = sample_view("s-moved-clean");
        moved_clean.observation = ObservationState::NotWatching;
        moved_clean.needs_attention = Some(AttentionReason::DestinationRevisionChanged);
        let clean_health = ProjectedSessionHealth::from_runtime(
            AutomaticLocalSafety::VerifiedSafe,
            AutomaticApplicationUse::None,
            Some(DiscardReview {
                version: "reviewed".to_string(),
                conflict_copy_confirmed: false,
            }),
        );
        let clean_projected = project_session_info(&moved_clean, &AutomaticSessionControl::default(), &clean_health, true);
        assert!(clean_projected
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::RemoveLocalCopy));
        assert!(!clean_projected
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::DiscardLocalEdits));
        assert!(!clean_projected
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::SaveAsCopy));

        // Edited stopped WriteAccessRevoked offers DiscardLocalEdits with mandatory explicit confirmation.
        let mut revoked_edited = sample_view("s-revoked-edited");
        revoked_edited.observation = ObservationState::NotWatching;
        revoked_edited.needs_attention = Some(AttentionReason::WriteAccessRevoked);
        revoked_edited.pending_snapshots = 1;
        let control = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snap-1".to_string()),
            download_snapshot_id: Some("snap-1".to_string()),
            ..AutomaticSessionControl::default()
        };
        let edited_health = ProjectedSessionHealth::from_runtime(
            AutomaticLocalSafety::Unverified,
            AutomaticApplicationUse::None,
            Some(DiscardReview {
                version: "reviewed-edit".to_string(),
                conflict_copy_confirmed: false,
            }),
        );
        let edited_projected = project_session_info(&revoked_edited, &control, &edited_health, true);
        let discard = edited_projected
            .actions
            .iter()
            .find(|action| action.id == ProjectedActionId::DiscardLocalEdits)
            .expect("DiscardLocalEdits must be offered");
        assert!(discard.requires_explicit_discard_confirmation);
        assert!(!edited_projected
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::SaveAsCopy));
    }
}
