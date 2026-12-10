//! Background filesystem observer, capture pipeline, publication worker, and receipt reconciliation.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
#[cfg(windows)]
use std::time::{Duration, SystemTime};

use log::{error, warn};
use notify::{Event, RecursiveMode, Watcher};
use tokio::sync::Semaphore;
#[cfg(windows)]
use uuid::Uuid;

#[cfg(windows)]
use super::accounting::{available_volume_space, snapshot_storage_entry_id};
#[cfg(windows)]
use super::{capture_paths_for_working_copy, CAPTURE_RETRY_INITIAL, CAPTURE_RETRY_MAX, MAX_CAPTURE_BYTES, STORAGE_RETRY_INITIAL, STORAGE_RETRY_MAX};
use super::{
    epoch_seconds, safe_runtime_error_message, AutomaticNativeEditRuntime, AutomaticRuntimeError, MAX_CONCURRENT_PUBLICATIONS,
    MAX_WORK_TARGETS_PER_CYCLE, OBSERVER_DEBOUNCE, PERIODIC_RECONCILE_INTERVAL,
};
#[cfg(any(windows, test))]
use crate::sync::automatic::LocalOnlyReceiptOutcome;
use crate::sync::automatic::{
    delete_reconciled_snapshot, AttentionReason, AttentionState, AutomaticSyncError, OrphanSnapshotDisposition, ReconciledSnapshot,
    SnapshotCleanupRecord, SnapshotDeliveryState, SyncPhase, TargetIdentity,
};
#[cfg(windows)]
use crate::sync::automatic::{
    digest_file_bounded, CaptureEnqueueOutcome, ContentDigest, ObservationState, PublicationAttempt, PublicationAttemptKind,
    SnapshotAccountingRetention, SnapshotRecord, StateTransitionResult, StorageEntryKind, TargetLifecycle, WorkingCopyLocation,
};
#[cfg(windows)]
use crate::sync::native_edit_client::{
    NativeEditClient, NativeEditClientError, NativeEditId, NativeEditPublicationMode, NativeEditPublicationResponse,
    NativeEditRemoteState, NativeEditSaveIntentRequest, NativeEditSha256,
};
#[cfg(any(windows, test))]
use crate::sync::native_edit_client::{NativeEditPublicationCertainty, NativeEditSaveState};
#[cfg(windows)]
use crate::native_edit_safety::protected_capture::{
    capture_protected_file, remove_immutable_file, rename_snapshot_write_through, CaptureError, CaptureLimits, CaptureRequest,
};

impl AutomaticNativeEditRuntime {
    pub(super) async fn start_observer(&self) -> Result<(), AutomaticRuntimeError> {
        let wake = self.inner.wake.clone();
        let inner = Arc::clone(&self.inner);
        let working_root = self.inner.store.layout().working_root();
        let mut watcher = notify::recommended_watcher(move |result: Result<Event, notify::Error>| match result {
            Ok(event) => {
                let mut matched_any = false;
                if let Ok(mut dirty) = inner.dirty_targets.lock() {
                    for path in &event.paths {
                        if let Some(identity) = target_identity_from_working_path(&working_root, path) {
                            dirty.insert(identity);
                            matched_any = true;
                        }
                    }
                }
                if !matched_any {
                    inner.dirty_all.store(true, Ordering::Release);
                }
                let _ = wake.try_send(());
            }
            Err(_) => {
                inner.dirty_all.store(true, Ordering::Release);
                let _ = wake.try_send(());
            }
        })
        .map_err(std::io::Error::other)?;
        watcher
            .watch(&self.inner.store.layout().working_root(), RecursiveMode::Recursive)
            .map_err(std::io::Error::other)?;
        *self.inner.observer.lock().await = Some(watcher);
        Ok(())
    }

    pub(super) async fn start_worker(&self) -> Result<(), AutomaticRuntimeError> {
        let runtime = self.clone();
        let mut wake_rx = self
            .inner
            .wake_rx
            .lock()
            .await
            .take()
            .ok_or_else(|| AutomaticRuntimeError::Rejected("Automatic observer wake channel is unavailable".to_string()))?;
        let worker = tokio::spawn(async move {
            loop {
                tokio::select! {
                    _ = runtime.inner.shutdown.notified() => break,
                    _ = wake_rx.recv() => {
                        tokio::time::sleep(OBSERVER_DEBOUNCE).await;
                        while wake_rx.try_recv().is_ok() {}
                    }
                    _ = tokio::time::sleep(PERIODIC_RECONCILE_INTERVAL) => {}
                }
                if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                    break;
                }
                if let Err(error) = runtime.reconcile_worker_batch().await {
                    error!("Automatic native-edit reconciliation failed: {error}");
                }
            }
        });
        *self.inner.worker.lock().await = Some(worker);
        Ok(())
    }

    async fn reconcile_worker_batch(&self) -> Result<(), AutomaticRuntimeError> {
        let dirty_all = self.inner.dirty_all.swap(false, Ordering::AcqRel);
        let (batch, remaining_dirty) = {
            let mut state = self.inner.state.lock().await;
            let all_identities = state.sessions.keys().cloned().collect::<Vec<_>>();
            if all_identities.is_empty() {
                return Ok(());
            }
            let mut dirty_guard = self
                .inner
                .dirty_targets
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            let (selected, still_dirty_all) = select_worker_batch_identities(
                &all_identities,
                &mut state.scan_cursor,
                &mut dirty_guard,
                dirty_all,
                MAX_WORK_TARGETS_PER_CYCLE,
            );
            if still_dirty_all {
                self.inner.dirty_all.store(true, Ordering::Release);
            }
            let remaining = !dirty_guard.is_empty() || still_dirty_all;
            (selected, remaining)
        };

        let concurrency = Arc::new(Semaphore::new(MAX_CONCURRENT_PUBLICATIONS));
        let mut join_set = tokio::task::JoinSet::new();
        for (identity, force_hash) in batch {
            if !self.inner.accepting_work.load(Ordering::Acquire) {
                break;
            }
            let Ok(slot) = concurrency.clone().acquire_owned().await else {
                break;
            };
            let runtime = self.clone();
            join_set.spawn(async move {
                let _slot = slot;
                let target_lock = runtime.target_lock(&identity).await;
                let _target_guard = target_lock.lock().await;
                if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                    return;
                }
                if let Err(error) = runtime.process_pending_grant_revocation(&identity).await {
                    warn!(
                        "Automatic pending grant revocation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.process_session_receipt(&identity).await {
                    warn!(
                        "Automatic receipt reconciliation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.process_session_publication(&identity).await {
                    warn!(
                        "Automatic publication reconciliation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.process_session_capture(&identity, force_hash).await {
                    warn!(
                        "Automatic capture reconciliation failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
                if let Err(error) = runtime.cleanup_session_snapshots(&identity).await {
                    warn!(
                        "Automatic snapshot cleanup failed for target {}: {}",
                        identity.stable_hash(),
                        safe_runtime_error_message(&error)
                    );
                }
            });
        }
        while join_set.join_next().await.is_some() {}
        self.refresh_working_accounting().await?;
        if remaining_dirty && self.inner.accepting_work.load(Ordering::Acquire) {
            self.wake_worker();
        }
        Ok(())
    }

    #[cfg(windows)]
    async fn process_session_capture(&self, identity: &TargetIdentity, force_hash: bool) -> Result<(), AutomaticRuntimeError> {
        let mut session = match self.load_session(identity).await {
            Some(session)
                if session.observation == ObservationState::Watching
                    && session.local_only_pause.is_none()
                    && matches!(session.lifecycle, TargetLifecycle::Active)
                    && session.pending_capture.is_none() =>
            {
                session
            }
            _ => return Ok(()),
        };
        let retry = self.retry_state(identity).await;
        if let Some(not_before) = retry.capture_not_before {
            if std::time::Instant::now() < not_before {
                return Ok(());
            }
        }
        let Some(path) = self.working_path(&session) else {
            return Ok(());
        };
        let metadata = match tokio::fs::symlink_metadata(&path).await {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => {
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileMissing, None).await?;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };

        // Clear only working-file-missing/unreadable attention here and keep
        // updating the local `session` binding directly so stale attention is
        // never re-persisted during `begin_capture`. Storage-limit attention is
        // cleared only after a fresh storage reservation actually succeeds.
        if session.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::WorkingFileMissing | AttentionReason::WorkingFileUnreadable
            )
        }) && matches!(
            session.clear_recoverable_local_attention(epoch_seconds()),
            StateTransitionResult::Changed
        ) {
            self.persist_session(&session).await?;
        }

        let current_modified = metadata.modified().ok();
        let current_len = metadata.len();
        if !force_hash
            && session.queue.is_empty()
            && matches!(session.working_copy_location, WorkingCopyLocation::Managed)
            && session.baseline_digest.as_ref().is_some_and(|baseline| {
                retry
                    .last_clean_stat
                    .as_ref()
                    .is_some_and(|(len, modified, digest)| *len == current_len && *modified == current_modified && digest == baseline)
            })
        {
            return Ok(());
        }

        let hash_path = path.clone();
        let hash_result = tokio::task::spawn_blocking(move || digest_file_bounded(&hash_path, MAX_CAPTURE_BYTES))
            .await
            .map_err(|error| AutomaticRuntimeError::Rejected(format!("Working-file digest check stopped unexpectedly: {error}")))?;
        let (observed, size) = match hash_result {
            Ok(result) => result,
            Err(AutomaticSyncError::Io { ref source, .. }) if source.raw_os_error() == Some(32) => {
                self.defer_capture(identity, &CaptureError::WaitingForWriter).await;
                return Ok(());
            }
            Err(error) => return Err(error.into()),
        };
        let newest_digest = session.queue.entries().last().map(|entry| entry.snapshot.content_digest.clone());
        if session.baseline_digest.as_ref() == Some(&observed) && session.queue.is_empty() {
            self.record_clean_stat(identity, current_len, current_modified, observed).await;
            self.clear_capture_retry(identity).await;
            return Ok(());
        }
        if newest_digest.as_ref() == Some(&observed) {
            self.clear_capture_retry(identity).await;
            return Ok(());
        }
        if current_len != size {
            self.defer_capture(identity, &CaptureError::ConcurrentWrite).await;
            return Ok(());
        }

        let staging_absolute_path = self.inner.store.layout().target_partial_directory(identity)?;
        let capture_paths = match capture_paths_for_working_copy(
            self.inner.store.layout(),
            &session.working_copy_location,
            &path,
            &staging_absolute_path,
        ) {
            Ok(paths) => paths,
            Err(_) => {
                self.set_attention(identity, AttentionReason::RemoteStateUnverified, None).await?;
                return Ok(());
            }
        };

        let reservation_id = format!("capture-{}", Uuid::new_v4());
        let free_bytes = available_volume_space(self.inner.store.layout().app_data_directory())?;
        {
            let mut state = self.inner.state.lock().await;
            if let Err(error) = state
                .accounting
                .reserve_snapshot_capture(&reservation_id, identity.clone(), size, free_bytes)
            {
                drop(state);
                self.set_storage_attention(identity, &error).await?;
                self.defer_capture_storage(identity).await;
                return Ok(());
            }
        }
        self.persist_storage_accounting().await?;

        // Reservation succeeded: clear any prior storage attention on `session`
        // before calling `begin_capture`.
        if session.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::StorageBudgetUnavailable | AttentionReason::StorageFreeSpaceUnavailable
            )
        }) {
            session.clear_recoverable_local_attention(epoch_seconds());
        }

        let generation = {
            session.begin_capture(&reservation_id, epoch_seconds())?;
            let generation = session
                .pending_capture
                .as_ref()
                .expect("pending capture was set")
                .capture_generation;
            self.persist_session(&session).await?;
            generation
        };

        let root = capture_paths.workspace;
        let selected = capture_paths.selected;
        let staging = capture_paths.staging;
        let capture = tokio::task::spawn_blocking(move || {
            capture_protected_file(CaptureRequest {
                private_workspace: &root,
                selected_relative_path: &selected,
                staging_directory_relative_path: &staging,
                limits: CaptureLimits {
                    max_bytes: MAX_CAPTURE_BYTES,
                    ..CaptureLimits::default()
                },
            })
        })
        .await
        .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected capture task stopped unexpectedly: {error}")))?;

        let captured = match capture {
            Ok(captured) => captured,
            Err(
                error @ (CaptureError::WaitingForWriter
                | CaptureError::SharingViolation
                | CaptureError::ConcurrentWrite
                | CaptureError::ConcurrentReplacement
                | CaptureError::ProtectionBroken { .. }
                | CaptureError::MappedWriteDetected
                | CaptureError::TimedOut),
            ) => {
                self.abort_capture_after_error(identity, &reservation_id).await?;
                self.defer_capture(identity, &error).await;
                return Ok(());
            }
            Err(error) => {
                self.abort_capture_after_error(identity, &reservation_id).await?;
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                return Err(error.into());
            }
        };
        if captured.byte_len != size {
            remove_capture_partial(&captured.staging_path);
            self.abort_capture_after_error(identity, &reservation_id).await?;
            return Err(AutomaticRuntimeError::Rejected(
                "The working file changed after capture admission; the candidate was discarded".to_string(),
            ));
        }
        let snapshot = SnapshotRecord::new(
            generation,
            ContentDigest::parse(format!("sha256:{}", hex::encode(captured.sha256)))?,
            captured.byte_len,
            epoch_seconds(),
        )?;
        let destination = self.inner.store.layout().snapshot_path(identity, &snapshot)?;
        match rename_snapshot_write_through(&captured.staging_path, &destination) {
            Ok(()) => {}
            Err(error) => {
                remove_capture_partial(&captured.staging_path);
                self.abort_capture_after_error(identity, &reservation_id).await?;
                return Err(error.into());
            }
        }
        let outcome = {
            let mut current = self
                .load_session(identity)
                .await
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The target journal disappeared during capture".to_string()))?;
            let outcome = current.complete_capture(snapshot.clone(), epoch_seconds())?;
            let retention = match &outcome {
                CaptureEnqueueOutcome::Queued | CaptureEnqueueOutcome::SupersededNeverSent(_) => SnapshotAccountingRetention::Unresolved,
                CaptureEnqueueOutcome::SkippedBaselineMatch(skipped) | CaptureEnqueueOutcome::SkippedDuplicateCapture(skipped) => {
                    SnapshotAccountingRetention::CleanupAuthorized {
                        snapshot_id: skipped.snapshot_id.clone(),
                    }
                }
            };
            self.persist_session_and_commit_reservation(
                &current,
                &reservation_id,
                snapshot_storage_entry_id(identity, &snapshot.snapshot_id),
                snapshot.byte_length,
                StorageEntryKind::Snapshot { retention },
            )
            .await?;
            outcome
        };
        if matches!(outcome, CaptureEnqueueOutcome::SupersededNeverSent(_)) {
            self.refresh_working_accounting().await?;
        }
        self.clear_capture_retry(identity).await;
        self.cleanup_session_snapshots(identity).await?;
        self.process_session_publication(identity).await?;
        Ok(())
    }

    #[cfg(not(windows))]
    async fn process_session_capture(&self, _identity: &TargetIdentity, _force_hash: bool) -> Result<(), AutomaticRuntimeError> {
        Ok(())
    }

    async fn process_session_publication(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let session = match self.load_session(identity).await {
                Some(session) => session,
                None => return Ok(()),
            };
            if session.observation != ObservationState::Watching
                || session.local_only_pause.is_some()
                || session.uncertain_save.is_some()
                || session.attention.is_some()
                || !session.queue.has_uploadable_work()
            {
                return Ok(());
            }
            if let Some(not_before) = self.retry_state(identity).await.publication_not_before {
                if std::time::Instant::now() < not_before {
                    return Ok(());
                }
            }

            let permit = self
                .inner
                .publication_slots
                .clone()
                .acquire_owned()
                .await
                .map_err(|_| AutomaticRuntimeError::ShuttingDown)?;
            let Some(grant) = self.decrypt_grant_for_background(&session).await? else {
                drop(permit);
                return Ok(());
            };
            let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
            let lock = match client.acquire_lock(&grant).await {
                Ok(lock) => lock,
                Err(error) => {
                    self.handle_network_attention(identity, &error).await?;
                    return Ok(());
                }
            };
            let oldest = session
                .queue
                .entries()
                .iter()
                .find(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent))
                .map(|entry| entry.snapshot.clone());
            let Some(snapshot) = oldest else {
                if let Err(error) = client.release_lock(lock.operation()).await {
                    warn!("Could not release an unused automatic edit lock; it will expire: {error}");
                }
                return Ok(());
            };
            if let Err(error) = self.verify_snapshot_file(&session, &snapshot) {
                self.set_attention(identity, AttentionReason::SnapshotMissing, Some(&snapshot.snapshot_id))
                    .await?;
                if let Err(release_error) = client.release_lock(lock.operation()).await {
                    warn!("Could not release the lock after snapshot verification failed; it will expire: {release_error}");
                }
                return Err(error);
            }

            let remote_digest = lock.remote_content.sha256.as_ref().map(|value| format!("sha256:{value}"));
            let snapshot_digest = snapshot.content_digest.as_str();
            let baseline_digest = session.baseline_digest.as_ref().map(ContentDigest::as_str);
            let mode = match lock.remote_content.state {
                NativeEditRemoteState::Present if remote_digest.as_deref() == Some(snapshot_digest) => {
                    let cleanup = {
                        let mut current = self.load_session(identity).await.ok_or_else(|| {
                            AutomaticRuntimeError::Rejected("Target journal disappeared during lock recovery".to_string())
                        })?;
                        let cleanup = current.confirm_never_sent_content(&snapshot.snapshot_id, epoch_seconds())?;
                        self.persist_session(&current).await?;
                        cleanup
                    };
                    self.cleanup_authorized_snapshot(identity, &cleanup).await?;
                    if let Err(error) = client.release_lock(lock.operation()).await {
                        warn!("Could not release the confirmed-clean lock; it will expire: {error}");
                    }
                    drop(permit);
                    return Ok(());
                }
                NativeEditRemoteState::Present if remote_digest.as_deref() == baseline_digest => NativeEditPublicationMode::Replace,
                NativeEditRemoteState::Missing if lock.remote_content.parent_exists => NativeEditPublicationMode::CreateIfMissing,
                NativeEditRemoteState::Present => {
                    self.set_attention(identity, AttentionReason::ContentConflict, Some(&snapshot.snapshot_id))
                        .await?;
                    if let Err(error) = client.release_lock(lock.operation()).await {
                        warn!("Could not release the conflicted edit lock; it will expire: {error}");
                    }
                    return Ok(());
                }
                NativeEditRemoteState::Missing | NativeEditRemoteState::MissingParent => {
                    self.set_attention(identity, AttentionReason::RemoteStateUnverified, Some(&snapshot.snapshot_id))
                        .await?;
                    if let Err(error) = client.release_lock(lock.operation()).await {
                        warn!("Could not release the unverified edit lock; it will expire: {error}");
                    }
                    return Ok(());
                }
            };

            let save_id = NativeEditId::new(Uuid::new_v4());
            let attempt = PublicationAttempt::new(save_id.to_string(), grant.destination_revision.to_string(), epoch_seconds())?;
            let snapshot = {
                let mut current = self
                    .load_session(identity)
                    .await
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared before publication".to_string()))?;
                let durable = current.begin_publication(attempt)?;
                self.persist_session(&current).await?;
                durable
            };
            let intent = NativeEditSaveIntentRequest {
                save_id,
                destination_revision: grant.destination_revision,
                content_sha256: NativeEditSha256::parse(snapshot.content_digest.as_str().trim_start_matches("sha256:"))?,
                content_size: snapshot.byte_length,
                publication_mode: mode,
                baseline_sha256: session
                    .baseline_digest
                    .as_ref()
                    .and_then(|digest| NativeEditSha256::parse(digest.as_str().trim_start_matches("sha256:")).ok()),
                remote_sha256: lock.remote_content.sha256.clone(),
            };
            let snapshot_path = self.inner.store.layout().snapshot_path(identity, &snapshot)?;
            let exchange = self
                .with_lock_heartbeat(client.clone(), &lock, async {
                    match client.create_publication_intent(lock.operation(), &intent).await {
                        Ok(created_intent) => PublicationExchangeResult::UploadCompleted {
                            result: client
                                .publish_content_from_path(lock.operation(), &created_intent, &snapshot_path)
                                .await,
                        },
                        Err(error) => PublicationExchangeResult::IntentFailed(error),
                    }
                })
                .await;
            let publication_result = self
                .finish_publication_result(identity, save_id, &client, &grant, exchange)
                .await;
            if let Err(error) = client.release_lock(lock.operation()).await {
                warn!("Could not release the publication lock after result handling; it will expire: {error}");
            }
            drop(permit);
            publication_result
        }
    }

    #[cfg(windows)]
    async fn finish_publication_result(
        &self,
        identity: &TargetIdentity,
        save_id: NativeEditId,
        client: &NativeEditClient,
        grant: &crate::sync::native_edit_client::NativeEditGrantContext,
        exchange: PublicationExchangeResult,
    ) -> Result<(), AutomaticRuntimeError> {
        let (intent_was_created, result) = match exchange {
            PublicationExchangeResult::IntentFailed(error) => (false, Err(error)),
            PublicationExchangeResult::UploadCompleted { result } => (true, result),
        };
        match result {
            Ok(response)
                if response.state == NativeEditSaveState::Published
                    && response.publication_certainty == NativeEditPublicationCertainty::Published =>
            {
                let cleanup = {
                    let mut session = self
                        .load_session(identity)
                        .await
                        .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared after publication".to_string()))?;
                    let cleanup = session.confirm_publication(&save_id.to_string(), epoch_seconds())?;
                    self.persist_session(&session).await?;
                    cleanup
                };
                self.cleanup_authorized_snapshot(identity, &cleanup).await?;
            }
            Ok(response)
                if response.state == NativeEditSaveState::Failed
                    && response.publication_certainty == NativeEditPublicationCertainty::Failed
                    && response.failure_retryable =>
            {
                let mut session = self
                    .load_session(identity)
                    .await
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared after confirmed failure".to_string()))?;
                session.mark_publication_retryable_failure(&save_id.to_string())?;
                self.persist_session(&session).await?;
                self.defer_publication(identity, Duration::from_secs(2)).await;
            }
            Ok(response)
                if response.state == NativeEditSaveState::Failed
                    && response.publication_certainty == NativeEditPublicationCertainty::Failed =>
            {
                let mut session = self
                    .load_session(identity)
                    .await
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared after confirmed rejection".to_string()))?;
                if response.failure_code.as_deref() == Some("destination_conflict") {
                    session.mark_publication_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&session).await?;
                    self.schedule_publication_now(identity).await;
                } else {
                    session.confirm_terminal_failure(
                        &save_id.to_string(),
                        attention_for_failure_code(response.failure_code.as_deref()),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&session).await?;
                }
            }
            Ok(_) => {
                let mut session = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared after an inconclusive publication".to_string())
                })?;
                session.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                self.persist_session(&session).await?;
            }
            Err(error) => {
                let can_retry_without_fencing = error.is_request_replay_safe()
                    || matches!(error, NativeEditClientError::LockConflictOrLost { .. })
                    || matches!(
                        &error,
                        NativeEditClientError::AuthorizationExpiredOrRevoked { problem }
                            if problem.code.as_deref() == Some("operation_authorization_expired")
                    );
                let is_destination_conflict = matches!(
                    &error,
                    NativeEditClientError::ContentConflict { problem } if problem.code.as_deref() == Some("destination_conflict")
                );
                let confirmed_non_uncertain = can_retry_without_fencing
                    || is_destination_conflict
                    || is_confirmed_non_uncertain_error(&error);

                if !confirmed_non_uncertain {
                    let mut session = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared after publication uncertainty".to_string())
                    })?;
                    session.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                    self.persist_session(&session).await?;
                    return Err(error.into());
                }

                // If POST /intents already persisted a READY save intent on the
                // server, fence it before discarding save_id so a subsequent
                // attempt cannot deadlock on 409 prior_save_intent_active.
                if intent_was_created {
                    match client.cancel_publication(grant, save_id).await {
                        Ok(cancel_response) => match classify_post_intent_cancel_outcome(
                            cancel_response.state,
                            cancel_response.publication_certainty,
                        ) {
                            PostIntentCancelOutcome::FencedFailed => {}
                            PostIntentCancelOutcome::AlreadyPublished => {
                                let cleanup = {
                                    let mut session = self.load_session(identity).await.ok_or_else(|| {
                                        AutomaticRuntimeError::Rejected(
                                            "Target journal disappeared after publication confirmation".to_string(),
                                        )
                                    })?;
                                    let cleanup = session.confirm_publication(&save_id.to_string(), epoch_seconds())?;
                                    self.persist_session(&session).await?;
                                    cleanup
                                };
                                self.cleanup_authorized_snapshot(identity, &cleanup).await?;
                                return Ok(());
                            }
                            PostIntentCancelOutcome::StillUncertain => {
                                let mut session = self.load_session(identity).await.ok_or_else(|| {
                                    AutomaticRuntimeError::Rejected(
                                        "Target journal disappeared after unfenced publication intent".to_string(),
                                    )
                                })?;
                                session.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                                self.persist_session(&session).await?;
                                self.defer_publication(identity, Duration::from_secs(5)).await;
                                return Ok(());
                            }
                        },
                        Err(_) => {
                            let mut session = self.load_session(identity).await.ok_or_else(|| {
                                AutomaticRuntimeError::Rejected(
                                    "Target journal disappeared after cancel failure".to_string(),
                                )
                            })?;
                            session.mark_publication_uncertain(&save_id.to_string(), epoch_seconds())?;
                            self.persist_session(&session).await?;
                            self.defer_publication(identity, Duration::from_secs(5)).await;
                            return Ok(());
                        }
                    }
                }

                if can_retry_without_fencing {
                    let mut session = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared after a pre-dispatch failure".to_string())
                    })?;
                    session.mark_publication_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&session).await?;
                    self.defer_publication(identity, Duration::from_secs(2)).await;
                } else if is_destination_conflict {
                    let mut session = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared after destination conflict".to_string())
                    })?;
                    session.mark_publication_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&session).await?;
                    self.schedule_publication_now(identity).await;
                } else {
                    let mut session = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared after confirmed publication rejection".to_string())
                    })?;
                    session.confirm_terminal_failure(&save_id.to_string(), attention_for_client_error(&error), epoch_seconds())?;
                    self.persist_session(&session).await?;
                }
            }
        }
        Ok(())
    }

    async fn process_pending_grant_revocation(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let session = match self.load_session(identity).await {
                Some(session)
                    if matches!(session.lifecycle, TargetLifecycle::Removed { .. }) && session.pending_grant_revocation =>
                {
                    session
                }
                _ => return Ok(()),
            };
            if let Some(not_before) = self.retry_state(identity).await.publication_not_before {
                if std::time::Instant::now() < not_before {
                    return Ok(());
                }
            }
            if self.revoke_grant_best_effort(&session).await {
                if let Some(mut current) = self.load_session(identity).await {
                    if matches!(current.lifecycle, TargetLifecycle::Removed { .. }) && current.pending_grant_revocation {
                        current.complete_pending_grant_revocation(epoch_seconds());
                        self.persist_session(&current).await?;
                    }
                }
            } else {
                self.defer_publication(identity, Duration::from_secs(30)).await;
            }
            Ok(())
        }
    }

    pub(super) async fn process_session_receipt(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let session = match self.load_session(identity).await {
                Some(session) => session,
                None => return Ok(()),
            };
            if let Some(pause) = session.local_only_pause.clone() {
                if pause.resume_verified_at_epoch_seconds.is_some() {
                    return Ok(());
                }
                if session.attention.as_ref().is_some_and(|attention| {
                    attention.reason == AttentionReason::AuthorizationRecoveryRequired
                }) {
                    return Ok(());
                }
                let save_id = NativeEditId::parse(&pause.attempt.save_id)?;
                let Some(grant) = self.decrypt_grant_for_background(&session).await? else {
                    return Ok(());
                };
                let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
                let mut receipt = match client.lookup_publication(&grant, save_id).await {
                    Ok(receipt) => receipt,
                    Err(error) if error.is_request_replay_safe() => {
                        self.defer_publication(identity, Duration::from_secs(5)).await;
                        return Ok(());
                    }
                    Err(error) => return Err(error.into()),
                };
                // Fence unstarted READY intents on the server before marking safe to resume.
                if receipt.state == NativeEditSaveState::Ready
                    && receipt.publication_certainty == NativeEditPublicationCertainty::NotDispatched
                {
                    receipt = match client.cancel_publication(&grant, save_id).await {
                        Ok(cancelled) => cancelled,
                        Err(error) if error.is_request_replay_safe() => {
                            self.defer_publication(identity, Duration::from_secs(5)).await;
                            return Ok(());
                        }
                        Err(error) => return Err(error.into()),
                    };
                }
                let outcome = classify_local_only_receipt(receipt.state, receipt.publication_certainty);
                if outcome == LocalOnlyReceiptOutcome::Unknown {
                    self.defer_publication(identity, Duration::from_secs(5)).await;
                    return Ok(());
                }
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during local-only receipt verification".to_string())
                })?;
                if matches!(
                    current.record_local_only_receipt(&pause.attempt.save_id, outcome, epoch_seconds())?,
                    StateTransitionResult::Changed
                ) {
                    self.persist_session(&current).await?;
                }
                return Ok(());
            }
            let Some(uncertain) = session.uncertain_save.clone() else {
                return Ok(());
            };
            let is_save_as_copy = uncertain.attempt.kind == PublicationAttemptKind::SaveAsCopy;
            if session.attention.as_ref().is_some_and(|attention| {
                matches!(
                    attention.reason,
                    AttentionReason::AuthorizationRecoveryRequired
                        | AttentionReason::WriteAccessRevoked
                        | AttentionReason::DestinationRevisionChanged
                        | AttentionReason::RemoteStateUnverified
                        | AttentionReason::SnapshotMissing
                ) || (!is_save_as_copy && attention.reason == AttentionReason::ContentConflict)
            }) {
                return Ok(());
            }
            let save_id = NativeEditId::parse(&uncertain.attempt.save_id)?;
            let Some(grant) = self.decrypt_grant_for_background(&session).await? else {
                return Ok(());
            };
            let client = NativeEditClient::new(self.server_url_for_session(&session)?, &self.inner.http_clients)?;
            let mut receipt = match client.lookup_publication(&grant, save_id).await {
                Ok(receipt) => receipt,
                Err(error) if error.is_request_replay_safe() => {
                    self.defer_publication(identity, Duration::from_secs(5)).await;
                    return Ok(());
                }
                // Never treat 404 receipt_not_found after an upload attempt as
                // conclusive proof that the save did not publish. Leave it
                // uncertain unless the server returns a conclusive FAILED receipt.
                Err(NativeEditClientError::BackendRejected { ref problem, .. })
                    if problem.code.as_deref() == Some("receipt_not_found") =>
                {
                    self.defer_publication(identity, Duration::from_secs(15)).await;
                    return Ok(());
                }
                Err(error) => {
                    self.handle_network_attention(identity, &error).await?;
                    return Ok(());
                }
            };

            // Before discarding a READY save ID, atomically fence it on the
            // server (`READY -> FAILED` with a conclusive receipt) so a delayed
            // PUT can never claim the abandoned intent.
            if receipt.state == NativeEditSaveState::Ready
                && receipt.publication_certainty == NativeEditPublicationCertainty::NotDispatched
            {
                receipt = match client.cancel_publication(&grant, save_id).await {
                    Ok(cancelled) => cancelled,
                    Err(error) if error.is_request_replay_safe() => {
                        self.defer_publication(identity, Duration::from_secs(5)).await;
                        return Ok(());
                    }
                    Err(error) => {
                        self.handle_network_attention(identity, &error).await?;
                        return Ok(());
                    }
                };
            }

            if receipt.publication_certainty == NativeEditPublicationCertainty::Published && receipt.state == NativeEditSaveState::Published
            {
                let sibling_publication = is_save_as_copy || receipt.destination.publication_path != grant.canonical_target;
                if sibling_publication {
                    let mut current = self.load_session(identity).await.ok_or_else(|| {
                        AutomaticRuntimeError::Rejected("Target journal disappeared during receipt confirmation".to_string())
                    })?;
                    current.confirm_save_as_copy_at(
                        &save_id.to_string(),
                        Some(receipt.destination.publication_path.clone()),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&current).await?;
                } else {
                    let cleanup = {
                        let mut current = self.load_session(identity).await.ok_or_else(|| {
                            AutomaticRuntimeError::Rejected("Target journal disappeared during receipt confirmation".to_string())
                        })?;
                        let cleanup = current.confirm_publication(&save_id.to_string(), epoch_seconds())?;
                        self.persist_session(&current).await?;
                        cleanup
                    };
                    self.cleanup_authorized_snapshot(identity, &cleanup).await?;
                }
            } else if receipt.publication_certainty == NativeEditPublicationCertainty::Failed
                && receipt.state == NativeEditSaveState::Failed
                && receipt.failure_retryable
            {
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during retryable receipt confirmation".to_string())
                })?;
                current.confirm_retryable_failure(&save_id.to_string())?;
                self.persist_session(&current).await?;
                self.schedule_publication_now(identity).await;
            } else if receipt.publication_certainty == NativeEditPublicationCertainty::Failed
                && receipt.state == NativeEditSaveState::Failed
            {
                let mut current = self.load_session(identity).await.ok_or_else(|| {
                    AutomaticRuntimeError::Rejected("Target journal disappeared during terminal receipt confirmation".to_string())
                })?;
                if receipt.failure_code.as_deref() == Some("destination_conflict") || is_save_as_copy {
                    current.confirm_retryable_failure(&save_id.to_string())?;
                    self.persist_session(&current).await?;
                    if !is_save_as_copy {
                        self.schedule_publication_now(identity).await;
                    }
                } else {
                    current.confirm_terminal_failure(
                        &save_id.to_string(),
                        attention_for_failure_code(receipt.failure_code.as_deref()),
                        epoch_seconds(),
                    )?;
                    self.persist_session(&current).await?;
                }
            } else {
                // STREAMING, DISPATCHING, or UNCERTAIN: defer and poll again.
                self.defer_publication(identity, Duration::from_secs(5)).await;
            }
            Ok(())
        }
    }

    pub(super) async fn cleanup_session_snapshots(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        loop {
            let next = {
                let state = self.inner.state.lock().await;
                state
                    .sessions
                    .get(identity)
                    .and_then(|session| session.pending_snapshot_cleanup.first().cloned())
            };
            let Some(cleanup) = next else {
                break;
            };
            self.cleanup_authorized_snapshot(identity, &cleanup).await?;
        }
        Ok(())
    }

    pub(super) async fn cleanup_authorized_snapshot(
        &self,
        identity: &TargetIdentity,
        cleanup: &SnapshotCleanupRecord,
    ) -> Result<(), AutomaticRuntimeError> {
        let path = self.inner.store.layout().snapshot_path(identity, &cleanup.snapshot)?;
        let reconciled = ReconciledSnapshot {
            path,
            target_identity: identity.clone(),
            snapshot_id: Some(cleanup.snapshot.snapshot_id.clone()),
            byte_length: cleanup.snapshot.byte_length,
            disposition: OrphanSnapshotDisposition::CleanupAuthorized,
        };
        let mut session = self
            .load_session(identity)
            .await
            .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared during snapshot cleanup".to_string()))?;
        match delete_reconciled_snapshot(self.inner.store.layout(), &session, &reconciled) {
            Ok(()) => {}
            Err(AutomaticSyncError::Io { source, .. }) if source.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        session.acknowledge_snapshot_cleanup(&cleanup.snapshot.snapshot_id)?;
        self.persist_session(&session).await?;
        self.refresh_working_accounting().await
    }

    pub(super) async fn set_attention(
        &self,
        identity: &TargetIdentity,
        reason: AttentionReason,
        snapshot_id: Option<&str>,
    ) -> Result<(), AutomaticRuntimeError> {
        let mut session = match self.load_session(identity).await {
            Some(session) => session,
            None => return Ok(()),
        };
        let desired_snapshot_id = snapshot_id.map(str::to_owned);
        if session
            .attention
            .as_ref()
            .is_some_and(|existing| existing.reason == reason && existing.snapshot_id == desired_snapshot_id)
        {
            return Ok(());
        }
        session.attention = Some(AttentionState {
            reason,
            snapshot_id: desired_snapshot_id,
            detected_at_epoch_seconds: epoch_seconds(),
        });
        session.state_changed_at_epoch_seconds = epoch_seconds();
        if session.sync_phase != SyncPhase::Capturing && session.sync_phase != SyncPhase::Publishing {
            session.sync_phase = SyncPhase::NeedsAttention;
        }
        self.persist_session(&session).await
    }

    #[cfg(windows)]
    async fn set_storage_attention(&self, identity: &TargetIdentity, error: &AutomaticSyncError) -> Result<(), AutomaticRuntimeError> {
        let reason = match error {
            AutomaticSyncError::StorageLimit("configured budget") => AttentionReason::StorageBudgetUnavailable,
            AutomaticSyncError::StorageLimit("actual free space") => AttentionReason::StorageFreeSpaceUnavailable,
            _ => AttentionReason::StorageBudgetUnavailable,
        };
        self.set_attention(identity, reason, None).await
    }

    #[cfg(windows)]
    async fn handle_network_attention(
        &self,
        identity: &TargetIdentity,
        error: &NativeEditClientError,
    ) -> Result<(), AutomaticRuntimeError> {
        if matches!(error, NativeEditClientError::DestinationChanged { .. }) {
            self.set_attention(identity, AttentionReason::DestinationRevisionChanged, None)
                .await
        } else if matches!(error, NativeEditClientError::AccessRevoked { .. }) {
            self.set_attention(identity, AttentionReason::WriteAccessRevoked, None).await
        } else if matches!(
            error,
            NativeEditClientError::AuthorizationExpiredOrRevoked { .. } | NativeEditClientError::ProxyAuthenticationRequired { .. }
        ) {
            self.set_attention(identity, AttentionReason::AuthorizationRecoveryRequired, None)
                .await
        } else if matches!(error, NativeEditClientError::ContentConflict { .. }) {
            self.set_attention(identity, AttentionReason::ContentConflict, None).await
        } else {
            self.defer_publication(identity, Duration::from_secs(5)).await;
            Ok(())
        }
    }

    pub(super) async fn schedule_publication_now(&self, identity: &TargetIdentity) {
        let mut state = self.inner.state.lock().await;
        if let Some(retry) = state.retries.get_mut(identity) {
            retry.publication_not_before = None;
            retry.capture_not_before = None;
            retry.storage_backoff_attempt = 0;
        }
    }

    #[cfg(windows)]
    async fn retry_state(&self, identity: &TargetIdentity) -> super::RetryState {
        let state = self.inner.state.lock().await;
        state.retries.get(identity).cloned().unwrap_or_default()
    }

    #[cfg(windows)]
    async fn record_clean_stat(&self, identity: &TargetIdentity, byte_len: u64, modified: Option<SystemTime>, digest: ContentDigest) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .last_clean_stat = Some((byte_len, modified, digest));
    }

    pub(super) async fn invalidate_clean_stat(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.last_clean_stat = None;
        });
    }

    #[cfg(windows)]
    async fn clear_capture_retry(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.capture_attempt = 0;
            retry.storage_backoff_attempt = 0;
            retry.capture_not_before = None;
            retry.waiting_for_writer = false;
        });
    }

    pub(super) async fn clear_capture_wait(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.waiting_for_writer = false;
        });
    }

    #[cfg(windows)]
    async fn defer_capture(&self, identity: &TargetIdentity, error: &CaptureError) {
        let mut state = self.inner.state.lock().await;
        let retry = state.retries.entry(identity.clone()).or_default();
        retry.capture_attempt = retry.capture_attempt.saturating_add(1);
        retry.waiting_for_writer = true;
        let factor = 1_u32 << retry.capture_attempt.min(5) as u32;
        let delay = (CAPTURE_RETRY_INITIAL * factor).min(CAPTURE_RETRY_MAX);
        retry.capture_not_before = Some(std::time::Instant::now() + delay);
        warn!(
            "Protected capture is waiting to retry for target {}: {error}",
            identity.stable_hash()
        );
    }

    /// Exponentially back off capture retries when storage budget or volume free
    /// space is exhausted, without setting `waiting_for_writer = true`.
    #[cfg(windows)]
    async fn defer_capture_storage(&self, identity: &TargetIdentity) {
        let mut state = self.inner.state.lock().await;
        let retry = state.retries.entry(identity.clone()).or_default();
        retry.storage_backoff_attempt = retry.storage_backoff_attempt.saturating_add(1);
        retry.waiting_for_writer = false;
        let factor = 1_u32 << retry.storage_backoff_attempt.min(4) as u32;
        let delay = (STORAGE_RETRY_INITIAL * factor).min(STORAGE_RETRY_MAX);
        retry.capture_not_before = Some(std::time::Instant::now() + delay);
    }

    #[cfg(windows)]
    async fn defer_publication(&self, identity: &TargetIdentity, delay: Duration) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .publication_not_before = Some(std::time::Instant::now() + delay);
    }

    #[cfg(windows)]
    async fn abort_capture_after_error(&self, identity: &TargetIdentity, reservation_id: &str) -> Result<(), AutomaticRuntimeError> {
        if let Some(mut session) = self.load_session(identity).await {
            session.abort_capture();
            self.persist_session(&session).await?;
        }
        {
            let mut state = self.inner.state.lock().await;
            if state.accounting.reservations().any(|item| item.reservation_id == reservation_id) {
                state.accounting.release_reservation(reservation_id)?;
            }
        }
        self.persist_storage_accounting().await
    }

    pub(super) async fn mark_inflight_uncertain_after_shutdown(&self) -> Result<(), AutomaticRuntimeError> {
        let identities = self.inner.state.lock().await.sessions.keys().cloned().collect::<Vec<_>>();
        for identity in identities {
            let mut session = match self.load_session(&identity).await {
                Some(session) => session,
                None => continue,
            };
            let save_ids = session
                .queue
                .entries()
                .iter()
                .filter_map(|entry| match &entry.delivery {
                    SnapshotDeliveryState::InFlight { attempt } => Some(attempt.save_id.clone()),
                    _ => None,
                })
                .collect::<Vec<_>>();
            if save_ids.is_empty() {
                continue;
            }
            for save_id in save_ids {
                session.mark_publication_uncertain(&save_id, epoch_seconds())?;
            }
            self.persist_session(&session).await?;
        }
        Ok(())
    }
}

/// Extract a target identity from a filesystem event path inside `working_root`.
fn target_identity_from_working_path(working_root: &Path, event_path: &Path) -> Option<TargetIdentity> {
    let relative = event_path.strip_prefix(working_root).ok()?;
    let first = relative.components().next()?.as_os_str().to_str()?;
    TargetIdentity::from_stable_hash(first).ok()
}

/// Select up to `max_targets` identities to process in this worker cycle,
/// prioritizing dirty targets and removing each target from `dirty_targets`
/// only when it is actually included in the returned batch.
pub(super) fn select_worker_batch_identities(
    all_identities: &[TargetIdentity],
    scan_cursor: &mut usize,
    dirty_targets: &mut BTreeSet<TargetIdentity>,
    dirty_all: bool,
    max_targets: usize,
) -> (Vec<(TargetIdentity, bool)>, bool) {
    if all_identities.is_empty() || max_targets == 0 {
        return (Vec::new(), dirty_all);
    }
    let known: BTreeSet<&TargetIdentity> = all_identities.iter().collect();
    // Prune dirty entries for sessions that no longer exist.
    dirty_targets.retain(|id| known.contains(id));

    let mut batch = Vec::with_capacity(all_identities.len().min(max_targets));
    let mut selected = BTreeSet::new();

    if dirty_all {
        for identity in all_identities {
            dirty_targets.insert(identity.clone());
        }
    }

    let prioritized = dirty_targets.iter().take(max_targets).cloned().collect::<Vec<_>>();
    for identity in prioritized {
        dirty_targets.remove(&identity);
        selected.insert(identity.clone());
        batch.push((identity, true));
    }

    if batch.len() < max_targets {
        let start = *scan_cursor % all_identities.len();
        let remaining_slots = (max_targets - batch.len()).min(all_identities.len());
        for offset in 0..all_identities.len() {
            if batch.len() >= max_targets {
                break;
            }
            let candidate = &all_identities[(start + offset) % all_identities.len()];
            if selected.insert(candidate.clone()) {
                batch.push((candidate.clone(), false));
            }
        }
        *scan_cursor = (start + remaining_slots) % all_identities.len();
    }

    (batch, false)
}

#[cfg(windows)]
enum PublicationExchangeResult {
    IntentFailed(NativeEditClientError),
    UploadCompleted {
        result: Result<NativeEditPublicationResponse, NativeEditClientError>,
    },
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum PostIntentCancelOutcome {
    FencedFailed,
    AlreadyPublished,
    StillUncertain,
}

#[cfg(any(windows, test))]
pub(super) fn classify_post_intent_cancel_outcome(
    state: NativeEditSaveState,
    certainty: NativeEditPublicationCertainty,
) -> PostIntentCancelOutcome {
    match (state, certainty) {
        (NativeEditSaveState::Failed, NativeEditPublicationCertainty::Failed) => PostIntentCancelOutcome::FencedFailed,
        (NativeEditSaveState::Published, NativeEditPublicationCertainty::Published) => PostIntentCancelOutcome::AlreadyPublished,
        _ => PostIntentCancelOutcome::StillUncertain,
    }
}

#[cfg(any(windows, test))]
pub(super) fn classify_local_only_receipt(
    state: NativeEditSaveState,
    certainty: NativeEditPublicationCertainty,
) -> LocalOnlyReceiptOutcome {
    match (state, certainty) {
        (NativeEditSaveState::Published, NativeEditPublicationCertainty::Published) => LocalOnlyReceiptOutcome::Published,
        (NativeEditSaveState::Failed, NativeEditPublicationCertainty::Failed) => LocalOnlyReceiptOutcome::Failed,
        _ => LocalOnlyReceiptOutcome::Unknown,
    }
}

#[cfg(windows)]
pub(super) fn is_confirmed_non_uncertain_error(error: &NativeEditClientError) -> bool {
    matches!(
        error,
        NativeEditClientError::UnsupportedOrUpgrade { .. }
            | NativeEditClientError::AuthorizationExpiredOrRevoked { .. }
            | NativeEditClientError::LockConflictOrLost { .. }
            | NativeEditClientError::DestinationChanged { .. }
            | NativeEditClientError::AccessRevoked { .. }
            | NativeEditClientError::ContentConflict { .. }
            | NativeEditClientError::UnsupportedSmbPublication { .. }
            | NativeEditClientError::BodyVerificationFailure { .. }
            | NativeEditClientError::BackendRejected { .. }
            | NativeEditClientError::RetryablePreDispatch { .. }
            | NativeEditClientError::ProxyAuthenticationRequired { .. }
    )
}

#[cfg(windows)]
fn attention_for_client_error(error: &NativeEditClientError) -> AttentionReason {
    match error {
        NativeEditClientError::AccessRevoked { .. } => AttentionReason::WriteAccessRevoked,
        NativeEditClientError::AuthorizationExpiredOrRevoked { .. }
        | NativeEditClientError::ProxyAuthenticationRequired { .. } => AttentionReason::AuthorizationRecoveryRequired,
        NativeEditClientError::DestinationChanged { .. } => AttentionReason::DestinationRevisionChanged,
        NativeEditClientError::ContentConflict { .. } => AttentionReason::ContentConflict,
        _ => AttentionReason::RemoteStateUnverified,
    }
}

#[cfg(windows)]
fn attention_for_failure_code(code: Option<&str>) -> AttentionReason {
    match code {
        Some("file_access_denied" | "smb_access_failure") => AttentionReason::WriteAccessRevoked,
        Some("destination_revision_mismatch") => AttentionReason::DestinationRevisionChanged,
        Some("grant_invalid" | "grant_revoked" | "server_scope_mismatch") => AttentionReason::AuthorizationRecoveryRequired,
        Some("content_conflict" | "reconciliation_stale" | "reconciliation_mismatch") => AttentionReason::ContentConflict,
        _ => AttentionReason::RemoteStateUnverified,
    }
}

#[cfg(windows)]
fn remove_capture_partial(path: &Path) {
    if let Err(error) = remove_immutable_file(path) {
        warn!("Could not remove a native-edit partial from private storage: {error}");
    }
}
