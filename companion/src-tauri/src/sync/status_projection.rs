//! Single shared status, action, and tray projection for automatic native editing.
//!
//! Used by the localhost browser API (`server/native_edit.rs`), trusted Tauri
//! commands (`commands/native_edit.rs`), and the system tray (`lib.rs`) so all
//! three surfaces agree on session state, overall status, tray items, and safe
//! recovery actions.

use serde::{Deserialize, Serialize};

use crate::sync::automatic::{AttentionReason, DiscardReview, ObservationState, RemovalReason, SyncPhase, TargetLifecycle};
use crate::sync::runtime::{AutomaticApplicationUse, AutomaticLocalSafety, AutomaticSessionControl, AutomaticSessionView};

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
pub struct ProjectedTraySnapshot {
    pub overall: ProjectedOverallStatus,
    pub status_count: usize,
    pub migration_count: usize,
    pub recovery_issue_count: usize,
}

/// Return whether an active session has direct evidence of unsynced local changes
/// (in-flight capture/publish, waiting for writer, queued snapshots, uncertain
/// publication, local-only pause, or capture-blocked storage attention). Clean
/// sessions with non-edit warnings (such as `AuthorizationRecoveryRequired` on
/// clean reopen or `WorkingFileMissing`) are excluded.
pub fn session_requires_sync(view: &AutomaticSessionView, control: &AutomaticSessionControl) -> bool {
    if matches!(view.lifecycle, TargetLifecycle::Removed { .. }) {
        return false;
    }
    matches!(view.sync_phase, SyncPhase::Capturing | SyncPhase::Publishing)
        || view.waiting_for_writer
        || view.has_pending_capture
        || control.has_pending_capture
        || view.pending_snapshots > 0
        || view.has_uncertain_publication
        || view.has_local_only_pause
        || control.has_local_only_pause
        || matches!(
            view.needs_attention,
            Some(
                AttentionReason::StorageBudgetUnavailable
                    | AttentionReason::StorageBudgetInvalid
                    | AttentionReason::StorageFreeSpaceUnavailable
            )
        )
}

/// Compute aggregate status across ALL active sessions (never truncated) so
/// older attention items are never hidden by recent-activity list bounds.
pub fn project_overall_status(
    sessions: &[AutomaticSessionView],
    migration_count: usize,
    recovery_issue_count: usize,
) -> ProjectedOverallStatus {
    let active = || {
        sessions
            .iter()
            .filter(|session| !matches!(session.lifecycle, TargetLifecycle::Removed { .. }))
    };

    if migration_count > 0
        || recovery_issue_count > 0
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
pub fn project_tray_snapshot(
    sessions: &[AutomaticSessionView],
    migration_count: usize,
    recovery_issue_count: usize,
) -> ProjectedTraySnapshot {
    let overall = project_overall_status(sessions, migration_count, recovery_issue_count);
    let active = || {
        sessions
            .iter()
            .filter(|session| !matches!(session.lifecycle, TargetLifecycle::Removed { .. }))
    };
    let status_count = match overall {
        ProjectedOverallStatus::NeedsAttention => {
            active()
                .filter(|session| {
                    session.needs_attention.is_some()
                        || session.has_uncertain_publication
                        || session.has_local_only_pause
                        || session.sync_phase == SyncPhase::NeedsAttention
                })
                .count()
                + migration_count
                + recovery_issue_count
        }
        ProjectedOverallStatus::Syncing => active().filter(|session| session.sync_phase == SyncPhase::Publishing).count(),
        ProjectedOverallStatus::Waiting => active()
            .filter(|session| {
                session.waiting_for_writer
                    || session.sync_phase == SyncPhase::Capturing
                    || session.has_pending_capture
                    || session.pending_snapshots > 0
            })
            .count(),
        ProjectedOverallStatus::Watching => active()
            .filter(|session| session.observation == ObservationState::Watching)
            .count(),
        ProjectedOverallStatus::Ready => 0,
    };
    ProjectedTraySnapshot {
        overall,
        status_count,
        migration_count,
        recovery_issue_count,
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
    if view.waiting_for_writer || view.sync_phase == SyncPhase::Capturing || view.has_pending_capture || view.pending_snapshots > 0 {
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
            actions: control
                .download_snapshot_id
                .as_ref()
                .map_or_else(Vec::new, |_| vec![projected_action(ProjectedActionId::DownloadEditedCopy, false)]),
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
    let actions = build_projected_actions(view, control, automatic_smb_supported, removable, missing_removable, discard_review);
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
    if let TargetLifecycle::Removed { reason, .. } = &view.lifecycle {
        return match reason {
            RemovalReason::AutomaticCleanup => (
                ProjectedSessionState::Removed,
                "local_copy_auto_removed",
                "The confirmed-clean local copy was automatically removed after inactivity.",
            ),
            RemovalReason::UserRequested | RemovalReason::ConflictDiscarded => (
                ProjectedSessionState::Removed,
                "local_copy_removed",
                "The retained local copy was removed.",
            ),
        };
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
            "The Companion native-edit storage budget is invalid. Sync native editing settings from Sambee or restart Companion.",
        ),
        AttentionReason::StorageFreeSpaceUnavailable => (
            "storage_free_space_unavailable",
            "The Companion data volume has insufficient free space. Free space and retry.",
        ),
    }
}

fn is_clean_removal_safe(view: &AutomaticSessionView, control: &AutomaticSessionControl, health: &ProjectedSessionHealth) -> bool {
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
        && view.needs_attention.as_ref().is_none_or(AttentionReason::allows_clean_removal)
}

fn is_missing_file_removal_safe(view: &AutomaticSessionView, control: &AutomaticSessionControl, health: &ProjectedSessionHealth) -> bool {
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
        && view.needs_attention.as_ref().is_some_and(AttentionReason::allows_confirmed_discard)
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

fn build_projected_actions(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    automatic_smb_supported: bool,
    removable: bool,
    missing_removable: bool,
    discard_review: Option<&DiscardReview>,
) -> Vec<ProjectedAction> {
    if matches!(view.lifecycle, TargetLifecycle::Removed { .. }) {
        return Vec::new();
    }
    let mut actions = Vec::new();
    let needs_authorization = view.needs_attention == Some(AttentionReason::AuthorizationRecoveryRequired);
    let uncertain = view.has_uncertain_publication || control.uncertain_save_id.is_some();
    let local_only = view.has_local_only_pause || control.has_local_only_pause;

    if needs_authorization {
        actions.push(projected_action(ProjectedActionId::ResumeEditingSession, false));
    }

    if view.observation == ObservationState::Watching {
        actions.push(projected_action(ProjectedActionId::StopWatching, false));
    } else if !needs_authorization && local_only && control.can_resume_local_only {
        actions.push(projected_action(ProjectedActionId::ResumeEditingSession, true));
    } else if !needs_authorization && !uncertain && !local_only {
        actions.push(projected_action(ProjectedActionId::ResumeWatching, false));
    }

    if uncertain || (control.local_only_save_id.is_some() && !control.can_resume_local_only) {
        actions.push(projected_action(ProjectedActionId::CheckPublicationStatus, false));
    } else if retry_sync_is_safe(view, control) {
        actions.push(projected_action(ProjectedActionId::RetrySync, false));
    }

    if control.download_snapshot_id.is_some() {
        actions.push(projected_action(ProjectedActionId::DownloadEditedCopy, false));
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
        actions.push(projected_action(ProjectedActionId::SaveAsCopy, false));
    }

    if let Some(review) = discard_review {
        actions.push(ProjectedAction {
            id: ProjectedActionId::DiscardLocalEdits,
            safe: true,
            confirmation_required: true,
            requires_explicit_discard_confirmation: !review.conflict_copy_confirmed,
        });
    }

    if view.observation == ObservationState::NotWatching && uncertain {
        actions.push(projected_action(ProjectedActionId::KeepLocalCopyOnly, true));
    }

    if removable || missing_removable {
        actions.push(projected_action(ProjectedActionId::RemoveLocalCopy, true));
    }

    actions
}

fn projected_action(id: ProjectedActionId, confirmation_required: bool) -> ProjectedAction {
    ProjectedAction {
        id,
        safe: true,
        confirmation_required,
        requires_explicit_discard_confirmation: false,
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
    fn discard_review_is_required_and_only_eligible_attention_states_allow_discard() {
        let mut view = sample_view("s1");
        view.observation = ObservationState::NotWatching;
        view.pending_snapshots = 1;
        let control = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snap-1".to_string()),
            ..AutomaticSessionControl::default()
        };
        let health = ProjectedSessionHealth::from_runtime(
            AutomaticLocalSafety::Unverified,
            AutomaticApplicationUse::None,
            Some(DiscardReview {
                version: "reviewed".to_string(),
                conflict_copy_confirmed: false,
            }),
        );

        for (attention, save_as_copy, discard) in [
            (None, false, false),
            (Some(AttentionReason::AuthorizationRecoveryRequired), false, false),
            (Some(AttentionReason::RemoteStateUnverified), false, false),
            (Some(AttentionReason::StorageBudgetUnavailable), false, false),
            (Some(AttentionReason::ContentConflict), true, true),
            (Some(AttentionReason::DestinationRevisionChanged), false, true),
            (Some(AttentionReason::WriteAccessRevoked), false, true),
            (Some(AttentionReason::SnapshotMissing), false, true),
        ] {
            view.needs_attention = attention.clone();
            let actions = project_session_info(&view, &control, &health, true).actions;
            assert_eq!(
                actions.iter().any(|action| action.id == ProjectedActionId::SaveAsCopy),
                save_as_copy,
                "{attention:?}"
            );
            assert_eq!(
                actions.iter().any(|action| action.id == ProjectedActionId::DiscardLocalEdits),
                discard,
                "{attention:?}"
            );
        }

        view.needs_attention = Some(AttentionReason::ContentConflict);
        assert!(!project_session_info(&view, &control, &ProjectedSessionHealth::unavailable(), true)
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::DiscardLocalEdits));
        assert!(!project_session_info(&view, &control, &health, false)
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::DiscardLocalEdits));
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

        assert_eq!(project_overall_status(&sessions, 0, 0), ProjectedOverallStatus::NeedsAttention);
        let tray = project_tray_snapshot(&sessions, 0, 0);
        assert_eq!(tray.overall, ProjectedOverallStatus::NeedsAttention);
        assert_eq!(tray.status_count, 1);
        assert_eq!(tray.recovery_issue_count, 0);

        let ready_only = vec![sample_view("s-clean")];
        assert_eq!(project_overall_status(&ready_only, 0, 1), ProjectedOverallStatus::NeedsAttention);
        let recovery_tray = project_tray_snapshot(&ready_only, 0, 2);
        assert_eq!(recovery_tray.overall, ProjectedOverallStatus::NeedsAttention);
        assert_eq!(recovery_tray.status_count, 2);
        assert_eq!(recovery_tray.recovery_issue_count, 2);

        let watching_tray = project_tray_snapshot(&ready_only, 0, 0);
        assert_eq!(watching_tray.overall, ProjectedOverallStatus::Watching);
        assert_eq!(watching_tray.status_count, 1);
    }

    #[test]
    fn stopped_working_file_missing_without_pending_work_offers_remove_local_copy() {
        let mut view = sample_view("s-missing");
        view.observation = ObservationState::NotWatching;
        view.needs_attention = Some(AttentionReason::WorkingFileMissing);
        view.size_bytes = None;
        let control = AutomaticSessionControl::default();
        let projected = project_session_info(&view, &control, &ProjectedSessionHealth::unavailable(), true);
        assert!(projected
            .actions
            .iter()
            .any(|action| action.id == ProjectedActionId::RemoveLocalCopy));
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

    #[test]
    fn automatic_cleanup_projects_dedicated_reason_code() {
        let mut view = sample_view("s-auto");
        view.lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: 1_000,
            reason: RemovalReason::AutomaticCleanup,
        };
        let projected = project_session_info(
            &view,
            &AutomaticSessionControl::default(),
            &ProjectedSessionHealth::unavailable(),
            true,
        );
        assert_eq!(projected.state, ProjectedSessionState::Removed);
        assert_eq!(projected.reason_code, "local_copy_auto_removed");
    }

    #[test]
    fn session_requires_sync_counts_only_direct_pending_edit_evidence() {
        let clean = sample_view("s-clean");
        let empty_control = AutomaticSessionControl::default();
        assert!(!session_requires_sync(&clean, &empty_control));

        // Clean sessions with warnings must NOT count as requiring sync.
        for non_edit_attention in [
            AttentionReason::AuthorizationRecoveryRequired,
            AttentionReason::WorkingFileMissing,
            AttentionReason::WriteAccessRevoked,
            AttentionReason::DestinationRevisionChanged,
            AttentionReason::RemoteStateUnverified,
            AttentionReason::ContentConflict,
            AttentionReason::SnapshotMissing,
        ] {
            let mut view = sample_view("s-warn");
            view.needs_attention = Some(non_edit_attention.clone());
            assert!(
                !session_requires_sync(&view, &empty_control),
                "clean session with {non_edit_attention:?} and no queued snapshots must not count"
            );
        }

        // Removed session never counts even if fields were stale.
        let mut removed = sample_view("s-removed");
        removed.lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: 100,
            reason: RemovalReason::AutomaticCleanup,
        };
        removed.pending_snapshots = 2;
        assert!(!session_requires_sync(&removed, &empty_control));

        // Each direct pending-edit evidence source must count.
        let mut publishing = sample_view("s-pub");
        publishing.sync_phase = SyncPhase::Publishing;
        assert!(session_requires_sync(&publishing, &empty_control));

        let mut capturing = sample_view("s-cap");
        capturing.sync_phase = SyncPhase::Capturing;
        assert!(session_requires_sync(&capturing, &empty_control));

        let mut waiting = sample_view("s-wait");
        waiting.waiting_for_writer = true;
        assert!(session_requires_sync(&waiting, &empty_control));

        let mut pending_cap = sample_view("s-pcap");
        pending_cap.has_pending_capture = true;
        assert!(session_requires_sync(&pending_cap, &empty_control));

        let control_pcap = AutomaticSessionControl {
            has_pending_capture: true,
            ..AutomaticSessionControl::default()
        };
        assert!(session_requires_sync(&clean, &control_pcap));

        let mut queued_conflict = sample_view("s-conflict-queued");
        queued_conflict.needs_attention = Some(AttentionReason::ContentConflict);
        queued_conflict.pending_snapshots = 1;
        assert!(session_requires_sync(&queued_conflict, &empty_control));

        let mut uncertain = sample_view("s-uncertain");
        uncertain.has_uncertain_publication = true;
        assert!(session_requires_sync(&uncertain, &empty_control));

        let mut local_only = sample_view("s-local-only");
        local_only.has_local_only_pause = true;
        assert!(session_requires_sync(&local_only, &empty_control));

        let control_local_only = AutomaticSessionControl {
            has_local_only_pause: true,
            ..AutomaticSessionControl::default()
        };
        assert!(session_requires_sync(&clean, &control_local_only));

        for storage_attention in [
            AttentionReason::StorageBudgetUnavailable,
            AttentionReason::StorageBudgetInvalid,
            AttentionReason::StorageFreeSpaceUnavailable,
        ] {
            let mut blocked = sample_view("s-storage");
            blocked.needs_attention = Some(storage_attention.clone());
            assert!(
                session_requires_sync(&blocked, &empty_control),
                "capture-blocked storage attention {storage_attention:?} must count"
            );
        }
    }
}
