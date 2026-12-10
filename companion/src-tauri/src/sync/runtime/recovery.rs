//! Recovery, conflict resolution, safe local removal, and confirmed conflict discard.

use std::path::{Path, PathBuf};

#[cfg(windows)]
use log::warn;
#[cfg(windows)]
use uuid::Uuid;

#[cfg(windows)]
use super::worker::{classify_post_intent_cancel_outcome, is_confirmed_non_uncertain_error, PostIntentCancelOutcome};
#[cfg(windows)]
use super::{capture_paths_for_working_copy, ActiveWorkGuard, MAX_CAPTURE_BYTES};
use super::{
    epoch_seconds, observe_working_file, safe_existing_legacy_path, AutomaticLocalSafety, AutomaticNativeEditRuntime,
    AutomaticRuntimeError, AutomaticRuntimeScope, SafeRemovalPreparation,
};
#[cfg(windows)]
use super::AutomaticPublicationOutcome;
use crate::sync::automatic::{
    RemovalBlocker, RemovalCheck, RemovalEligibility, ResumeWatchingProof, ResumeWatchingRequest, StateTransitionResult, TargetIdentity,
};
#[cfg(windows)]
use crate::sync::automatic::{
    AttentionReason, AttentionState, AutomaticSyncError, ObservationState, PublicationAttempt, RemovalReason, SnapshotDeliveryState,
    TargetLifecycle, TargetSession, WorkingFileObservation,
};
#[cfg(windows)]
use crate::sync::native_edit_client::{
    NativeEditClient, NativeEditClientError, NativeEditGrantExchangeRequest, NativeEditId, NativeEditPublicationCertainty,
    NativeEditPublicationMode, NativeEditSaveIntentRequest, NativeEditSaveState, NativeEditSha256,
};
use crate::native_edit_safety::restart_manager;
#[cfg(windows)]
use crate::native_edit_safety::safe_removal::{remove_confirmed_file, RemovalExpectation, SafeRemovalError};

impl AutomaticNativeEditRuntime {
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
        self.enable_autostart_if_needed(1);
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

    /// Clear recoverable transient attention, resolve any uncertain receipt,
    /// and schedule the oldest never-sent snapshot inside `target_lock`.
    pub async fn retry_sync(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<(), AutomaticRuntimeError> {
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
        let mut session = self.scoped_session(scope, session_id).await?;
        if matches!(
            session.clear_recoverable_attention_for_retry(epoch_seconds()),
            StateTransitionResult::Changed
        ) {
            self.persist_session(&session).await?;
        }
        self.process_session_receipt(&identity).await?;
        self.schedule_publication_now(&identity).await;
        self.wake_worker();
        Ok(())
    }

    /// Look up one uncertain save without ever replaying its content.
    pub async fn check_receipt(&self, scope: &AutomaticRuntimeScope, session_id: &str) -> Result<(), AutomaticRuntimeError> {
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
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
        let identity = TargetIdentity::from_stable_hash(session_id)?;
        let target_lock = self.target_lock(&identity).await;
        let _target_guard = target_lock.lock().await;
        let mut session = self.scoped_session(scope, session_id).await?;
        session.keep_uncertain_copy_local_only(save_id, epoch_seconds())?;
        self.persist_session(&session).await
    }

    /// Publish one blocked immutable snapshot to a unique sibling on SMB without
    /// requiring an exclusive edit lock on the original file. Allowed on both
    /// watching and stopped (`NotWatching`) conflicted sessions.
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
        if session.lifecycle != TargetLifecycle::Active
            || session.local_only_pause.is_some()
            || session.uncertain_save.is_some()
            || session.pending_capture.is_some()
        {
            return Err(AutomaticRuntimeError::Rejected(
                "Save as copy requires an active session with no pending capture or uncertain publication.".to_string(),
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

        let grant = match self.decrypt_grant(&session) {
            Ok(grant) => grant,
            Err(error @ AutomaticRuntimeError::Credential(_)) => {
                self.set_attention(&session.identity, AttentionReason::AuthorizationRecoveryRequired, None)
                    .await?;
                return Err(error);
            }
            Err(error) => return Err(error),
        };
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
        let (intent_was_created, publication) = match client.create_save_as_copy_intent(&grant, &intent).await {
            Ok(created_intent) => (
                true,
                client
                    .publish_save_as_copy_content_from_path(&grant, &created_intent, &snapshot_path)
                    .await,
            ),
            Err(error) => (false, Err(error)),
        };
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
                    let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("The target journal disappeared after Save as copy".to_string())
                    })?;
                    // Retain the conflicted snapshot in `queue` while recording
                    // confirmed conflict-copy proof so Download edited copy and
                    // Discard local edits stay available and the worker does not
                    // re-capture the unchanged conflicted file.
                    current.confirm_save_as_copy_at(
                        &save_id.to_string(),
                        Some(destination_path.clone()),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&current).await?;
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
                if intent_was_created {
                    match client.cancel_publication(&grant, save_id).await {
                        Ok(cancel_response) => match classify_post_intent_cancel_outcome(
                            cancel_response.state,
                            cancel_response.publication_certainty,
                        ) {
                            PostIntentCancelOutcome::FencedFailed => {}
                            PostIntentCancelOutcome::AlreadyPublished => {
                                if cancel_response.destination.connection_id != grant.connection_id
                                    || cancel_response.destination.destination_revision != grant.destination_revision
                                    || cancel_response.destination.server_scope != grant.server_scope
                                    || cancel_response.destination.canonical_target != grant.canonical_target
                                    || cancel_response.destination.publication_path == grant.canonical_target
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
                                    return Err(AutomaticRuntimeError::Rejected(
                                        "The Save as copy response did not match its protected original destination. Its receipt remains uncertain and was not replayed."
                                            .to_string(),
                                    ));
                                }
                                let destination_path = cancel_response.destination.publication_path;
                                let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                                    AutomaticRuntimeError::Rejected("The target journal disappeared after Save as copy".to_string())
                                })?;
                                current.confirm_save_as_copy_at(
                                    &save_id.to_string(),
                                    Some(destination_path.clone()),
                                    epoch_seconds(),
                                )?;
                                self.persist_session(&current).await?;
                                return Ok(AutomaticPublicationOutcome {
                                    session_id: session.identity.stable_hash().to_string(),
                                    snapshot_id: snapshot.snapshot_id.clone(),
                                    save_id: save_id.to_string(),
                                    destination_path,
                                });
                            }
                            PostIntentCancelOutcome::StillUncertain => {
                                let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                                    AutomaticRuntimeError::Rejected(
                                        "The target journal disappeared after unfenced Save as copy intent".to_string(),
                                    )
                                })?;
                                current.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                                self.persist_session(&current).await?;
                                return Err(AutomaticRuntimeError::Client(error));
                            }
                        },
                        Err(_) => {
                            let mut current = self.load_session(&session.identity).await.ok_or_else(|| {
                                AutomaticRuntimeError::Rejected(
                                    "The target journal disappeared after Save as copy cancel failure".to_string(),
                                )
                            })?;
                            current.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                            self.persist_session(&current).await?;
                            return Err(AutomaticRuntimeError::Client(error));
                        }
                    }
                }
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

    /// Do not start an application-use query if the status view closed during
    /// the file check. Restart Manager runs on `spawn_blocking`, and a Restart
    /// Manager failure marks app detection unavailable without downgrading
    /// verified `local_safety`.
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
        let (applications, app_in_use) = if let Some(path_for_rm) = path.clone() {
            match tokio::task::spawn_blocking(move || restart_manager::query_using_applications(&[path_for_rm])).await {
                Ok(Ok(applications)) => {
                    let names = applications
                        .into_iter()
                        .map(|application| application.display_name().to_string())
                        .collect::<Vec<_>>();
                    let in_use = !names.is_empty();
                    (names, Some(in_use))
                }
                Ok(Err(_)) | Err(_) => (Vec::new(), None),
            }
        } else {
            (Vec::new(), None)
        };
        let file_identity_verified = path
            .as_deref()
            .is_some_and(|path| safe_existing_legacy_path(path).is_ok_and(|safe| safe));

        // Compute `local_safety` independently of Restart Manager failure so
        // app-detection unavailability never downgrades verified file safety.
        let safety_check = RemovalCheck {
            working_file: observation.clone(),
            file_identity_verified,
            app_in_use: Some(false),
        };
        let local_safety = if observation.is_none() {
            AutomaticLocalSafety::Unavailable
        } else {
            match session.removal_eligibility(&safety_check) {
                RemovalEligibility::Eligible => AutomaticLocalSafety::VerifiedSafe,
                RemovalEligibility::Blocked(blockers) if blockers.len() == 1 && blockers.first() == Some(&RemovalBlocker::Watching) => {
                    AutomaticLocalSafety::VerifiedSafe
                }
                RemovalEligibility::Blocked(_) => AutomaticLocalSafety::Unverified,
            }
        };

        let check = RemovalCheck {
            working_file: observation,
            file_identity_verified,
            app_in_use,
        };
        Ok(SafeRemovalPreparation {
            eligibility: session.removal_eligibility(&check),
            check,
            applications,
            local_safety,
        })
    }

    /// Remove one stopped, confirmed-clean retained copy without touching
    /// siblings and without creating any temporary file copy. Also revokes the
    /// target's grant on the server and wipes its local DPAPI grant blob.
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
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
            let _work = ActiveWorkGuard::new(&self.inner);
            self.require_accepting()?;
            let mut session = self.scoped_session(scope, session_id).await?;
            let path = self
                .working_path(&session)
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working path is unavailable".to_string()))?;

            // Allow explicitly retiring a stopped `WorkingFileMissing` session
            // only after confirming the working file is still absent and no
            // unresolved snapshot or publication exists.
            if session
                .attention
                .as_ref()
                .is_some_and(|attention| attention.reason == AttentionReason::WorkingFileMissing)
            {
                match tokio::fs::symlink_metadata(&path).await {
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                        if session.missing_working_file_removal_eligibility(true) != RemovalEligibility::Eligible {
                            return Err(AutomaticRuntimeError::Rejected(
                                "The stopped missing-file session still has unresolved work and cannot be retired yet.".to_string(),
                            ));
                        }
                        let grant_revoked = self.revoke_grant_best_effort(&session).await;
                        session.mark_removed_missing_working_file(true, grant_revoked, epoch_seconds())?;
                        self.persist_session(&session).await?;
                        self.clear_capture_wait(&session.identity).await;
                        self.reset_storage_backoff_for_all().await;
                        self.refresh_working_accounting().await?;
                        self.wake_worker();
                        return Ok(());
                    }
                    Ok(_) => {
                        return Err(AutomaticRuntimeError::Rejected(
                            "The working file reappeared on disk. Refresh Companion status and verify it before removing.".to_string(),
                        ));
                    }
                    Err(error) => return Err(error.into()),
                }
            }

            let rm_path = path.clone();
            let applications = tokio::task::spawn_blocking(move || restart_manager::query_using_applications(&[rm_path]))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Application-use verification stopped unexpectedly: {error}")))?
                .map_err(|error| {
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

            // Verify FileIdentity, byte length, and SHA-256 directly on a
            // protected open handle with zero temporary file copies so space
            // reclamation works even when the disk or storage budget is full.
            let (observed, expectation) = self
                .verify_removal_candidate(&session, &path)
                .await?
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working file is missing.".to_string()))?;

            let check = RemovalCheck {
                working_file: Some(observed),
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
            tokio::task::spawn_blocking(move || remove_confirmed_file(&workspace, &selected_relative, expectation))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected removal task stopped unexpectedly: {error}")))??;

            let grant_revoked = self.revoke_grant_best_effort(&session).await;
            session.mark_removed_with_revocation(&check, RemovalReason::UserRequested, grant_revoked, epoch_seconds())?;
            self.persist_session(&session).await?;
            self.clear_capture_wait(&session.identity).await;
            self.reset_storage_backoff_for_all().await;
            self.refresh_working_accounting().await?;
            self.wake_worker();
            Ok(())
        }
    }

    /// Explicitly discard local edits for a stopped (`Not watching`) conflicted
    /// session when no publication is uncertain and no capture is pending.
    ///
    /// Verifies identity and digest directly on a protected open handle (zero
    /// temporary copies), deletes only the verified working file via
    /// `remove_confirmed_file`, cleans up its conflicted snapshots, revokes its
    /// target grant on the server, wipes its local DPAPI grant blob, and marks
    /// the session `Removed`.
    pub async fn discard_local_edits(
        &self,
        scope: &AutomaticRuntimeScope,
        session_id: &str,
        confirmed_discard_without_copy: bool,
    ) -> Result<(), AutomaticRuntimeError> {
        self.require_accepting()?;
        #[cfg(not(windows))]
        {
            let _ = (scope, session_id, confirmed_discard_without_copy);
            Err(AutomaticRuntimeError::UnsupportedPlatform)
        }
        #[cfg(windows)]
        {
            let identity = TargetIdentity::from_stable_hash(session_id)?;
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
            let _work = ActiveWorkGuard::new(&self.inner);
            self.require_accepting()?;
            let mut session = self.scoped_session(scope, session_id).await?;
            if session.lifecycle != TargetLifecycle::Active
                || session.observation != ObservationState::NotWatching
                || session.uncertain_save.is_some()
                || session.pending_capture.is_some()
                || session.local_only_pause.is_some()
                || !session
                    .attention
                    .as_ref()
                    .is_some_and(|attention| attention.reason == AttentionReason::ContentConflict)
            {
                return Err(AutomaticRuntimeError::Rejected(
                    "Discard local edits requires a stopped conflicted session with no uncertain publication or pending capture."
                        .to_string(),
                ));
            }
            let path = self
                .working_path(&session)
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working path is unavailable.".to_string()))?;

            let rm_path = path.clone();
            let applications = tokio::task::spawn_blocking(move || restart_manager::query_using_applications(&[rm_path]))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Application-use verification stopped unexpectedly: {error}")))?
                .map_err(|error| {
                    AutomaticRuntimeError::Rejected(format!("Application-use verification failed; no file was discarded: {error}"))
                })?;
            if !applications.is_empty() {
                return Err(AutomaticRuntimeError::Rejected(
                    "A native application is still using this working copy. Close the document and retry.".to_string(),
                ));
            }

            let staging_directory = self.inner.store.layout().target_partial_directory(&session.identity)?;
            let capture_paths =
                capture_paths_for_working_copy(self.inner.store.layout(), &session.working_copy_location, &path, &staging_directory)?;

            let (observed, expectation) = self
                .verify_removal_candidate(&session, &path)
                .await?
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained working file is missing.".to_string()))?;

            if !session.has_confirmed_conflict_copy_for(&observed.content_digest) && !confirmed_discard_without_copy {
                return Err(AutomaticRuntimeError::Rejected(
                    "Confirm that you saved your local edit elsewhere or agree to discard it before continuing.".to_string(),
                ));
            }

            let check = RemovalCheck {
                working_file: Some(observed),
                file_identity_verified: true,
                app_in_use: Some(false),
            };
            if session.discard_eligibility(&check) != RemovalEligibility::Eligible {
                return Err(AutomaticRuntimeError::Rejected(
                    "This conflicted copy no longer qualifies for discard. Refresh Companion status and retry.".to_string(),
                ));
            }

            let workspace = capture_paths.workspace;
            let selected_relative = capture_paths.selected;
            tokio::task::spawn_blocking(move || remove_confirmed_file(&workspace, &selected_relative, expectation))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected discard task stopped unexpectedly: {error}")))??;

            let grant_revoked = self.revoke_grant_best_effort(&session).await;
            session.mark_discarded_with_revocation(&check, confirmed_discard_without_copy, grant_revoked, epoch_seconds())?;
            self.persist_session(&session).await?;
            self.cleanup_session_snapshots(&session.identity).await?;
            self.clear_capture_wait(&session.identity).await;
            self.reset_storage_backoff_for_all().await;
            self.refresh_working_accounting().await?;
            self.wake_worker();
            Ok(())
        }
    }

    /// Revoke the session's server grant. Returns `true` when the server
    /// confirmed revocation (or already rejected the grant as invalid/revoked),
    /// or when the local secret is already wiped/unrecoverable. Returns `false`
    /// on transient/offline failures so the worker can retry revocation later.
    #[cfg(windows)]
    pub(super) async fn revoke_grant_best_effort(&self, session: &TargetSession) -> bool {
        if session.grant.is_revoked() {
            return true;
        }
        let grant = match self.decrypt_grant(session) {
            Ok(grant) => grant,
            Err(error) => {
                warn!("Could not decrypt background grant for server revocation; wiping unusable local blob: {error}");
                return true;
            }
        };
        let Ok(server_url) = self.server_url_for_session(session) else {
            return true;
        };
        let Ok(client) = NativeEditClient::new(server_url, &self.inner.http_clients) else {
            return true;
        };
        match client.revoke_grant(&grant).await {
            Ok(()) => true,
            Err(NativeEditClientError::AuthorizationExpiredOrRevoked { ref problem })
                if matches!(
                    problem.code.as_deref(),
                    Some("grant_invalid" | "grant_revoked" | "server_scope_mismatch")
                ) =>
            {
                true
            }
            Err(error) => {
                warn!(
                    "Could not revoke background grant on server yet; Companion will retry automatically in the background: {error}"
                );
                false
            }
        }
    }

    /// Verify `FileIdentity`, byte length, and SHA-256 directly on a protected
    /// open handle without creating any temporary copy on disk.
    #[cfg(windows)]
    async fn verify_removal_candidate(
        &self,
        session: &TargetSession,
        path: &Path,
    ) -> Result<Option<(WorkingFileObservation, RemovalExpectation)>, AutomaticRuntimeError> {
        use crate::native_edit_safety::file_identity::windows::{
            expected_resolved_path, final_path, inspect_regular_file, open_regular_file, path_matches, RegularFileError,
            DELETE_GUARD_SHARE_MODE,
        };
        use windows::Win32::Storage::FileSystem::FILE_GENERIC_READ;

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
                        "The removal candidate is not a regular file.".to_string(),
                    ))
                }
            };
            if !path_matches(&final_path(&file)?, &expected) {
                return Err(SafeRemovalError::RedirectedPath.into());
            }
            let (content_digest, byte_length) = crate::sync::automatic::digest_open_file_bounded(&mut file, &path, MAX_CAPTURE_BYTES)?;
            if !inspect_regular_file(&file).is_ok_and(|state| state == initial)
                || byte_length != initial.byte_len
                || !path_matches(&final_path(&file)?, &expected)
            {
                return Err(SafeRemovalError::ContentChanged.into());
            }
            let mut sha256 = [0; 32];
            hex::decode_to_slice(content_digest.as_str().trim_start_matches("sha256:"), &mut sha256)
                .map_err(|_| AutomaticSyncError::Invariant("invalid verified removal digest"))?;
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
        .map_err(|error| AutomaticRuntimeError::Rejected(format!("The removal verification task stopped unexpectedly: {error}")))?
    }
}
