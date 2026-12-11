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
    delete_reconciled_snapshot, AttentionReason, AutomaticSyncError, ObservationState, OrphanSnapshotDisposition, ReconciledSnapshot,
    SnapshotCleanupRecord, SnapshotDeliveryState, StateTransitionResult, TargetIdentity, TargetLifecycle,
};
#[cfg(windows)]
use crate::sync::automatic::{
    digest_file_bounded, CaptureEnqueueOutcome, ContentDigest, NativeEditPublicationMode, PublicationAttempt, PublicationAttemptKind,
    SnapshotAccountingRetention, SnapshotRecord, StorageEntryKind, TargetSession, WorkingCopyLocation,
};
#[cfg(windows)]
use crate::sync::native_edit_client::{
    NativeEditClient, NativeEditClientError, NativeEditGrantContext, NativeEditId, NativeEditOperationContext,
    NativeEditPublicationResponse, NativeEditRemoteState, NativeEditSaveIntentRequest, NativeEditSha256, UnstartedPublication,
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
                if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                    return;
                }
                // Run fast local capture and snapshot cleanup under target_lock
                // without waiting on network I/O.
                let needs_network = {
                    let target_lock = runtime.target_lock(&identity).await;
                    let _target_guard = target_lock.lock().await;
                    if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                        return;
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
                    runtime.session_has_network_work(&identity).await
                };
                if needs_network {
                    runtime.spawn_network_task_for_target(identity);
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

    async fn session_has_network_work(&self, identity: &TargetIdentity) -> bool {
        let Some(session) = self.load_session(identity).await else {
            return false;
        };
        if matches!(session.lifecycle, TargetLifecycle::Removed { .. }) {
            return session.pending_grant_revocation;
        }
        if session
            .attention
            .as_ref()
            .is_some_and(|attention| attention.reason == AttentionReason::AuthorizationRecoveryRequired)
        {
            return false;
        }
        let has_receipt_work = session.queue.entries().iter().any(|entry| {
            matches!(
                entry.delivery,
                SnapshotDeliveryState::InFlight { .. }
                    | SnapshotDeliveryState::Uncertain { .. }
                    | SnapshotDeliveryState::RetainedLocalOnly { .. }
            )
        }) && !session
            .local_only_pause
            .as_ref()
            .is_some_and(|pause| pause.resume_verified_at_epoch_seconds.is_some());
        let has_publication_work = session.observation == ObservationState::Watching
            && session.local_only_pause.is_none()
            && session.uncertain_save.is_none()
            && !session
                .attention
                .as_ref()
                .is_some_and(|attention| attention.reason.blocks_publication())
            && session.queue.has_uploadable_work();
        has_receipt_work || has_publication_work
    }

    fn spawn_network_task_for_target(&self, identity: TargetIdentity) {
        if !self.inner.accepting_work.load(Ordering::Acquire) {
            return;
        }
        let mut tasks = self
            .inner
            .network_tasks
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if tasks.contains_key(&identity) {
            return;
        }
        let runtime = self.clone();
        let task_identity = identity.clone();
        self.inner.active_work.fetch_add(1, Ordering::AcqRel);
        let handle = tokio::spawn(async move {
            struct NetworkTaskCleanup {
                inner: Arc<super::RuntimeInner>,
                identity: TargetIdentity,
            }
            impl Drop for NetworkTaskCleanup {
                fn drop(&mut self) {
                    if let Ok(mut tasks) = self.inner.network_tasks.lock() {
                        tasks.remove(&self.identity);
                    }
                    self.inner.active_work.fetch_sub(1, Ordering::AcqRel);
                }
            }
            let _cleanup = NetworkTaskCleanup {
                inner: Arc::clone(&runtime.inner),
                identity: task_identity.clone(),
            };
            if !runtime.inner.accepting_work.load(Ordering::Acquire) {
                return;
            }
            if let Err(error) = runtime.process_pending_grant_revocation(&task_identity).await {
                warn!(
                    "Automatic pending grant revocation failed for target {}: {}",
                    task_identity.stable_hash(),
                    safe_runtime_error_message(&error)
                );
            }
            if let Err(error) = runtime.process_session_receipt(&task_identity, false).await {
                warn!(
                    "Automatic receipt reconciliation failed for target {}: {}",
                    task_identity.stable_hash(),
                    safe_runtime_error_message(&error)
                );
            }
            if let Err(error) = runtime.process_session_publication(&task_identity).await {
                warn!(
                    "Automatic publication reconciliation failed for target {}: {}",
                    task_identity.stable_hash(),
                    safe_runtime_error_message(&error)
                );
            }
            let target_lock = runtime.target_lock(&task_identity).await;
            let _target_guard = target_lock.lock().await;
            if let Err(error) = runtime.cleanup_session_snapshots(&task_identity).await {
                warn!(
                    "Automatic snapshot cleanup failed for target {}: {}",
                    task_identity.stable_hash(),
                    safe_runtime_error_message(&error)
                );
            }
        });
        tasks.insert(identity, handle.abort_handle());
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
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                self.defer_capture_storage(identity).await;
                return Ok(());
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileMissing, None).await?;
                return Ok(());
            }
            Err(error) => {
                warn!(
                    "Working file metadata check failed for target {}: {error}",
                    identity.stable_hash()
                );
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                self.defer_capture_storage(identity).await;
                return Ok(());
            }
        };

        let current_modified = metadata.modified().ok();
        let current_len = metadata.len();
        if !force_hash
            && session.queue.is_empty()
            && !session.attention.as_ref().is_some_and(|attention| {
                matches!(
                    attention.reason,
                    AttentionReason::WorkingFileMissing
                        | AttentionReason::WorkingFileUnreadable
                        | AttentionReason::StorageBudgetUnavailable
                        | AttentionReason::StorageFreeSpaceUnavailable
                )
            })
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
            Err(error) => {
                warn!(
                    "Working file digest check failed for target {}: {}",
                    identity.stable_hash(),
                    safe_runtime_error_message(&error.into())
                );
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                self.defer_capture_storage(identity).await;
                return Ok(());
            }
        };

        // Clear working-file-missing/unreadable attention only after the file
        // has been successfully read and hashed, and update `session` directly
        // so stale attention is never re-persisted during `begin_capture`.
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

        let newest_digest = session.queue.entries().last().map(|entry| entry.snapshot.content_digest.clone());
        if (session.baseline_digest.as_ref() == Some(&observed) && session.queue.is_empty())
            || newest_digest.as_ref() == Some(&observed)
        {
            if session.attention.as_ref().is_some_and(|attention| {
                matches!(
                    attention.reason,
                    AttentionReason::StorageBudgetUnavailable | AttentionReason::StorageFreeSpaceUnavailable
                )
            }) && matches!(
                session.clear_recoverable_local_attention(epoch_seconds()),
                StateTransitionResult::Changed
            ) {
                self.persist_session(&session).await?;
            }
            if session.baseline_digest.as_ref() == Some(&observed) && session.queue.is_empty() {
                self.record_clean_stat(identity, current_len, current_modified, observed).await;
            }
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
            Err(error) => {
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                self.defer_capture_storage(identity).await;
                return Err(error);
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
                    max_bytes: size,
                    ..CaptureLimits::default()
                },
            })
        })
        .await
        .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected capture task stopped unexpectedly: {error}")))?;

        let captured = match capture {
            Ok(captured) => captured,
            Err(CaptureError::FileTooLarge { .. }) => {
                self.abort_capture_after_error(identity, &reservation_id).await?;
                self.defer_capture(identity, &CaptureError::ConcurrentWrite).await;
                return Ok(());
            }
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
        Ok(())
    }

    #[cfg(not(windows))]
    async fn process_session_capture(&self, _identity: &TargetIdentity, _force_hash: bool) -> Result<(), AutomaticRuntimeError> {
        Ok(())
    }

    /// Reconcile and publish the oldest queued snapshot for one target without
    /// holding `target_lock` across network I/O.
    async fn process_session_publication(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let network_lock = self.target_network_lock(identity).await;
            let _network_guard = network_lock.lock().await;
            if !self.inner.accepting_work.load(Ordering::Acquire) {
                return Ok(());
            }

            // Step 1: check preconditions, verify snapshot, and decrypt grant under target_lock.
            let (grant, server_url, snapshot) = {
                let target_lock = self.target_lock(identity).await;
                let _target_guard = target_lock.lock().await;
                let session = match self.load_session(identity).await {
                    Some(session) => session,
                    None => return Ok(()),
                };
                if session.observation != ObservationState::Watching
                    || session.local_only_pause.is_some()
                    || session.uncertain_save.is_some()
                    || session
                        .attention
                        .as_ref()
                        .is_some_and(|attention| attention.reason.blocks_publication())
                    || !session.queue.has_uploadable_work()
                {
                    return Ok(());
                }
                if let Some(not_before) = self.retry_state(identity).await.publication_not_before {
                    if std::time::Instant::now() < not_before {
                        return Ok(());
                    }
                }
                let oldest = session
                    .queue
                    .entries()
                    .iter()
                    .find(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent))
                    .map(|entry| entry.snapshot.clone());
                let Some(snapshot) = oldest else {
                    return Ok(());
                };
                if let Err(error) = self.verify_snapshot_file(&session, &snapshot) {
                    self.set_attention(identity, AttentionReason::SnapshotMissing, Some(&snapshot.snapshot_id))
                        .await?;
                    return Err(error);
                }
                let Some(grant) = self.decrypt_grant_for_background(&session).await? else {
                    return Ok(());
                };
                let server_url = self.server_url_for_session(&session)?.to_string();
                (grant, server_url, snapshot)
            };

            let Ok(permit) = self.inner.publication_slots.clone().acquire_owned().await else {
                return Ok(());
            };
            if !self.inner.accepting_work.load(Ordering::Acquire) {
                return Ok(());
            }
            let client = NativeEditClient::new(&server_url, &self.inner.http_clients)?;

            // Step 2: acquire the SMB lock without holding target_lock.
            let lock = match client.acquire_lock(&grant).await {
                Ok(lock) => lock,
                Err(error) => {
                    let target_lock = self.target_lock(identity).await;
                    let _target_guard = target_lock.lock().await;
                    self.handle_network_attention(identity, &error).await?;
                    return Ok(());
                }
            };

            // Step 3: reload latest durable state under target_lock to honor stop-watching
            // and reconcile the remote digest before dispatching any publication intent.
            enum ReconcileDecision {
                Abort,
                AlreadyPresent(SnapshotCleanupRecord),
                Publish(NativeEditSaveIntentRequest),
            }
            let decision = {
                let target_lock = self.target_lock(identity).await;
                let _target_guard = target_lock.lock().await;
                match self.load_session(identity).await {
                    None => ReconcileDecision::Abort,
                    Some(current)
                        if !self.inner.accepting_work.load(Ordering::Acquire)
                            || !matches!(current.lifecycle, TargetLifecycle::Active)
                            || current.observation != ObservationState::Watching
                            || current.local_only_pause.is_some()
                            || current.uncertain_save.is_some()
                            || current
                                .attention
                                .as_ref()
                                .is_some_and(|attention| attention.reason.blocks_publication())
                            || !current.queue.entries().iter().any(|entry| {
                                entry.snapshot.snapshot_id == snapshot.snapshot_id
                                    && matches!(entry.delivery, SnapshotDeliveryState::NeverSent)
                            }) =>
                    {
                        ReconcileDecision::Abort
                    }
                    Some(mut current) => {
                        let remote_digest = lock.remote_content.sha256.as_ref().map(|value| format!("sha256:{value}"));
                        let snapshot_digest = snapshot.content_digest.as_str();
                        let baseline_digest = current.baseline_digest.as_ref().map(ContentDigest::as_str);
                        match lock.remote_content.state {
                            NativeEditRemoteState::Present if remote_digest.as_deref() == Some(snapshot_digest) => {
                                let cleanup = current.confirm_never_sent_content(&snapshot.snapshot_id, epoch_seconds())?;
                                self.persist_session(&current).await?;
                                ReconcileDecision::AlreadyPresent(cleanup)
                            }
                            NativeEditRemoteState::Present if remote_digest.as_deref() == baseline_digest => {
                                ReconcileDecision::Publish(NativeEditSaveIntentRequest {
                                    save_id: NativeEditId::new(Uuid::new_v4()),
                                    destination_revision: grant.destination_revision,
                                    content_sha256: NativeEditSha256::parse(
                                        snapshot.content_digest.as_str().trim_start_matches("sha256:"),
                                    )?,
                                    content_size: snapshot.byte_length,
                                    publication_mode: NativeEditPublicationMode::Replace,
                                    baseline_sha256: current
                                        .baseline_digest
                                        .as_ref()
                                        .and_then(|digest| NativeEditSha256::parse(digest.as_str().trim_start_matches("sha256:")).ok()),
                                    remote_sha256: lock.remote_content.sha256.clone(),
                                })
                            }
                            NativeEditRemoteState::Missing if lock.remote_content.parent_exists => {
                                ReconcileDecision::Publish(NativeEditSaveIntentRequest {
                                    save_id: NativeEditId::new(Uuid::new_v4()),
                                    destination_revision: grant.destination_revision,
                                    content_sha256: NativeEditSha256::parse(
                                        snapshot.content_digest.as_str().trim_start_matches("sha256:"),
                                    )?,
                                    content_size: snapshot.byte_length,
                                    publication_mode: NativeEditPublicationMode::CreateIfMissing,
                                    baseline_sha256: current
                                        .baseline_digest
                                        .as_ref()
                                        .and_then(|digest| NativeEditSha256::parse(digest.as_str().trim_start_matches("sha256:")).ok()),
                                    remote_sha256: lock.remote_content.sha256.clone(),
                                })
                            }
                            NativeEditRemoteState::Present => {
                                self.set_attention(identity, AttentionReason::ContentConflict, Some(&snapshot.snapshot_id))
                                    .await?;
                                ReconcileDecision::Abort
                            }
                            NativeEditRemoteState::Missing | NativeEditRemoteState::MissingParent => {
                                self.set_attention(identity, AttentionReason::RemoteStateUnverified, Some(&snapshot.snapshot_id))
                                    .await?;
                                ReconcileDecision::Abort
                            }
                        }
                    }
                }
            };

            let result = match decision {
                ReconcileDecision::Abort => Ok(()),
                ReconcileDecision::AlreadyPresent(cleanup) => {
                    {
                        let target_lock = self.target_lock(identity).await;
                        let _target_guard = target_lock.lock().await;
                        self.cleanup_authorized_snapshot(identity, &cleanup).await?;
                    }
                    self.reset_storage_backoff_for_all().await;
                    self.wake_worker();
                    Ok(())
                }
                ReconcileDecision::Publish(intent) => self
                    .with_lock_heartbeat(
                        client.clone(),
                        &lock,
                        self.publish_snapshot(identity, &client, &grant, Some(lock.operation()), &intent, &snapshot),
                    )
                    .await
                    .map(|_| ()),
            };
            if let Err(error) = client.release_lock(lock.operation()).await {
                warn!("Could not release the publication lock after result handling; it will expire: {error}");
            }
            drop(permit);
            result
        }
    }

    /// Execute one publication attempt without holding `target_lock` across
    /// HTTP requests. Caller must hold `target_network_lock(identity)` and must
    /// NOT hold `target_lock(identity)`.
    #[cfg(windows)]
    pub(super) async fn publish_snapshot(
        &self,
        identity: &TargetIdentity,
        client: &NativeEditClient,
        grant: &NativeEditGrantContext,
        operation: Option<&NativeEditOperationContext>,
        request: &NativeEditSaveIntentRequest,
        snapshot: &SnapshotRecord,
    ) -> Result<Option<NativeEditPublicationResponse>, AutomaticRuntimeError> {
        let save_id = request.save_id;
        let save_ref = save_id.to_string();
        let is_copy = request.publication_mode == NativeEditPublicationMode::SaveAsCopy;
        debug_assert_eq!(is_copy, operation.is_none());
        let attempt = if is_copy {
            PublicationAttempt::new_save_as_copy(&save_ref, grant.destination_revision.to_string(), epoch_seconds())?
        } else {
            PublicationAttempt::new(&save_ref, grant.destination_revision.to_string(), epoch_seconds())?
        };
        let snapshot_path = {
            let target_lock = self.target_lock(identity).await;
            let _target_guard = target_lock.lock().await;
            let mut session = self
                .load_session(identity)
                .await
                .ok_or(AutomaticSyncError::MissingRecord("target journal"))?;
            if !self.inner.accepting_work.load(Ordering::Acquire)
                || !session.try_begin_verified_publication(snapshot, attempt.before_upload(request.publication_mode))?
            {
                return Ok(None);
            }
            let snapshot_path = self.inner.store.layout().snapshot_path(identity, snapshot)?;
            self.persist_session(&session).await?;
            snapshot_path
        };

        let created = match operation {
            Some(operation) => client.create_publication_intent(operation, request).await,
            None => client.create_save_as_copy_intent(grant, request).await,
        };
        let mut unstarted_mode = Some(request.publication_mode);
        let result = match created {
            Ok(response) if publication_is_ready(&response) => {
                verify_publication_scope(&response, grant, snapshot, is_copy)?;
                let can_upload = {
                    let target_lock = self.target_lock(identity).await;
                    let _target_guard = target_lock.lock().await;
                    if self.inner.accepting_work.load(Ordering::Acquire) {
                        let mut session = self
                            .load_session(identity)
                            .await
                            .ok_or(AutomaticSyncError::MissingRecord("target journal"))?;
                        session.record_content_upload_possible(&save_ref)?;
                        self.persist_session(&session).await?;
                        true
                    } else {
                        false
                    }
                };
                if can_upload && self.inner.accepting_work.load(Ordering::Acquire) {
                    unstarted_mode = None;
                    match operation {
                        Some(operation) => client.publish_content_from_path(operation, &response, &snapshot_path).await,
                        None => {
                            client
                                .publish_save_as_copy_content_from_path(grant, &response, &snapshot_path)
                                .await
                        }
                    }
                } else {
                    fence_publication(client, grant, save_id, None, snapshot).await
                }
            }
            result => result,
        };
        let (receipt, original_error) = match result {
            Ok(response) => (Some(response), None),
            Err(error) => {
                let receipt = if unstarted_mode.is_some() || is_confirmed_non_uncertain_error(&error) {
                    match fence_publication(client, grant, save_id, unstarted_mode, snapshot).await {
                        Ok(response) => Some(response),
                        Err(error) => {
                            warn!("Could not fence native-edit save {save_id}; will reconcile its receipt: {error}");
                            None
                        }
                    }
                } else {
                    None
                };
                (receipt, Some(error))
            }
        };

        let mut woke_for_freed_space = false;
        let final_result = {
            let target_lock = self.target_lock(identity).await;
            let _target_guard = target_lock.lock().await;
            let mut session = self
                .load_session(identity)
                .await
                .ok_or(AutomaticSyncError::MissingRecord("target journal"))?;
            if let Some(response) = receipt {
                verify_publication_scope(&response, grant, snapshot, is_copy)?;
                let outcome = self
                    .record_publication_receipt(&mut session, &response, is_copy, original_error.as_ref())
                    .await?;
                if outcome == LocalOnlyReceiptOutcome::Published {
                    woke_for_freed_space = !is_copy;
                    Ok(response)
                } else if outcome == LocalOnlyReceiptOutcome::Failed {
                    original_error.map_or(Ok(response), |error| Err(error.into()))
                } else {
                    session.mark_publication_uncertain(&save_ref, epoch_seconds())?;
                    self.persist_session(&session).await?;
                    self.defer_publication(identity, Duration::from_secs(5)).await;
                    Err(original_error.map_or_else(
                        || {
                            AutomaticRuntimeError::Rejected(
                                "Sambee did not confirm the save. Check publication status before retrying.".to_string(),
                            )
                        },
                        AutomaticRuntimeError::Client,
                    ))
                }
            } else {
                session.mark_publication_uncertain(&save_ref, epoch_seconds())?;
                self.persist_session(&session).await?;
                self.defer_publication(identity, Duration::from_secs(5)).await;
                Err(original_error.map_or_else(
                    || {
                        AutomaticRuntimeError::Rejected(
                            "Sambee did not confirm the save. Check publication status before retrying.".to_string(),
                        )
                    },
                    AutomaticRuntimeError::Client,
                ))
            }
        };
        if woke_for_freed_space {
            self.reset_storage_backoff_for_all().await;
            self.wake_worker();
        }
        final_result.map(Some)
    }

    async fn process_pending_grant_revocation(&self, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = identity;
            Ok(())
        }
        #[cfg(windows)]
        {
            let network_lock = self.target_network_lock(identity).await;
            let _network_guard = network_lock.lock().await;
            let session = {
                let target_lock = self.target_lock(identity).await;
                let _target_guard = target_lock.lock().await;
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
                session
            };
            if self.revoke_grant_best_effort(&session).await {
                let target_lock = self.target_lock(identity).await;
                let _target_guard = target_lock.lock().await;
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

    /// Reconcile an uncertain or retained local-only receipt without holding
    /// `target_lock` across network I/O. Caller must NOT hold `target_lock`.
    pub(super) async fn process_session_receipt(&self, identity: &TargetIdentity, force: bool) -> Result<(), AutomaticRuntimeError> {
        #[cfg(not(windows))]
        {
            let _ = (identity, force);
            Ok(())
        }
        #[cfg(windows)]
        {
            let network_lock = self.target_network_lock(identity).await;
            let _network_guard = network_lock.lock().await;

            let (snapshot, attempt, grant, server_url) = {
                let target_lock = self.target_lock(identity).await;
                let _target_guard = target_lock.lock().await;
                if !force
                    && self
                        .retry_state(identity)
                        .await
                        .publication_not_before
                        .is_some_and(|time| time > std::time::Instant::now())
                {
                    return Ok(());
                }
                let mut session = match self.load_session(identity).await {
                    Some(session) => session,
                    None => return Ok(()),
                };
                if session
                    .attention
                    .as_ref()
                    .is_some_and(|attention| attention.reason == AttentionReason::AuthorizationRecoveryRequired)
                {
                    return Ok(());
                }

                // Holding `target_network_lock` proves no publication HTTP
                // request is still running for this target in this process.
                if let Some(save_id) = session.queue.entries().iter().find_map(|entry| match &entry.delivery {
                    SnapshotDeliveryState::InFlight { attempt } => Some(attempt.save_id.clone()),
                    _ => None,
                }) {
                    session.mark_publication_uncertain(&save_id, epoch_seconds())?;
                    self.persist_session(&session).await?;
                }
                if session
                    .local_only_pause
                    .as_ref()
                    .is_some_and(|pause| pause.resume_verified_at_epoch_seconds.is_some())
                {
                    return Ok(());
                }
                let Some((snapshot, attempt)) = session.queue.entries().iter().find_map(|entry| match &entry.delivery {
                    SnapshotDeliveryState::Uncertain { attempt, .. } | SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } => {
                        Some((entry.snapshot.clone(), attempt.clone()))
                    }
                    _ => None,
                }) else {
                    return Ok(());
                };
                let Some(grant) = self.decrypt_grant_for_background(&session).await? else {
                    return Ok(());
                };
                let server_url = self.server_url_for_session(&session)?.to_string();
                (snapshot, attempt, grant, server_url)
            };

            let save_id = NativeEditId::parse(&attempt.save_id)?;
            let is_copy = attempt.kind == PublicationAttemptKind::SaveAsCopy;
            let client = NativeEditClient::new(&server_url, &self.inner.http_clients)?;
            let receipt = match client.lookup_publication(&grant, save_id).await {
                Ok(receipt) if publication_is_ready(&receipt) => {
                    verify_publication_scope(&receipt, &grant, &snapshot, is_copy)?;
                    fence_publication(&client, &grant, save_id, None, &snapshot).await?
                }
                Ok(receipt) => receipt,
                Err(error) if receipt_not_found(&error) => {
                    let Some(mode) = attempt.unstarted_mode else {
                        self.defer_publication(identity, Duration::from_secs(15)).await;
                        return Ok(());
                    };
                    match fence_publication(&client, &grant, save_id, Some(mode), &snapshot).await {
                        Ok(receipt) => receipt,
                        Err(error) if receipt_not_found(&error) => {
                            // Older servers cannot fence an absent intent.
                            self.defer_publication(identity, Duration::from_secs(15)).await;
                            return Ok(());
                        }
                        Err(error) => return Err(error.into()),
                    }
                }
                Err(error) => {
                    let target_lock = self.target_lock(identity).await;
                    let _target_guard = target_lock.lock().await;
                    self.handle_network_attention(identity, &error).await?;
                    return Ok(());
                }
            };
            verify_publication_scope(&receipt, &grant, &snapshot, is_copy)?;

            let mut freed_space = false;
            {
                let target_lock = self.target_lock(identity).await;
                let _target_guard = target_lock.lock().await;
                let Some(mut session) = self.load_session(identity).await else {
                    return Ok(());
                };
                let save_ref = save_id.to_string();
                let current_delivery = session.queue.entries().iter().find_map(|entry| match &entry.delivery {
                    SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } if attempt.save_id == save_ref => Some(true),
                    SnapshotDeliveryState::Uncertain { attempt, .. } if attempt.save_id == save_ref => Some(false),
                    _ => None,
                });
                let Some(local_only) = current_delivery else {
                    return Ok(());
                };
                let outcome = if local_only {
                    let outcome = publication_receipt_outcome(&receipt);
                    if session.record_local_only_receipt(&save_ref, outcome, epoch_seconds())? == StateTransitionResult::Changed {
                        self.persist_session(&session).await?;
                    }
                    outcome
                } else {
                    let outcome = self.record_publication_receipt(&mut session, &receipt, is_copy, None).await?;
                    if outcome == LocalOnlyReceiptOutcome::Published && !is_copy {
                        freed_space = true;
                    }
                    outcome
                };
                if outcome == LocalOnlyReceiptOutcome::Unknown {
                    self.defer_publication(identity, Duration::from_secs(5)).await;
                }
            }
            if freed_space {
                self.reset_storage_backoff_for_all().await;
                self.wake_worker();
            }
            Ok(())
        }
    }

    #[cfg(windows)]
    async fn record_publication_receipt(
        &self,
        session: &mut TargetSession,
        receipt: &NativeEditPublicationResponse,
        is_copy: bool,
        original_error: Option<&NativeEditClientError>,
    ) -> Result<LocalOnlyReceiptOutcome, AutomaticRuntimeError> {
        let save_id = receipt.save_id.to_string();
        let now = epoch_seconds();
        let outcome = publication_receipt_outcome(receipt);
        match outcome {
            LocalOnlyReceiptOutcome::Published if is_copy => {
                session.confirm_save_as_copy_at(&save_id, Some(receipt.destination.publication_path.clone()), now)?;
                self.persist_session(session).await?;
            }
            LocalOnlyReceiptOutcome::Published => {
                let cleanup = session.confirm_publication(&save_id, now)?;
                self.persist_session(session).await?;
                self.cleanup_authorized_snapshot(&session.identity, &cleanup).await?;
            }
            LocalOnlyReceiptOutcome::Failed => {
                let failure = receipt.failure_code.as_deref();
                let fenced_rejection = original_error
                    .filter(|_| failure == Some("cancelled_before_upload"))
                    .filter(|error| is_confirmed_non_uncertain_error(error) && !retry_publication_error(error));
                if !is_copy && (!receipt.failure_retryable && failure != Some("destination_conflict") || fenced_rejection.is_some()) {
                    let reason = fenced_rejection.map_or_else(|| attention_for_failure_code(failure), attention_for_client_error);
                    session.confirm_terminal_failure(&save_id, reason, now)?;
                    self.persist_session(session).await?;
                } else {
                    if session.uncertain_save.is_some() {
                        session.confirm_retryable_failure(&save_id)?;
                    } else {
                        session.mark_publication_retryable_failure(&save_id)?;
                    }
                    self.persist_session(session).await?;
                    if !is_copy {
                        self.defer_publication(&session.identity, Duration::from_secs(2)).await;
                    }
                }
            }
            LocalOnlyReceiptOutcome::Unknown => {}
        }
        Ok(outcome)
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
        if session.record_attention(reason, snapshot_id, epoch_seconds()) == StateTransitionResult::Changed {
            self.persist_session(&session).await?;
        }
        Ok(())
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
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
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
///
/// Working directories are named `target-<64-hex-hash>`, so strip the `"target-"`
/// prefix before validating the stable hash.
pub(super) fn target_identity_from_working_path(working_root: &Path, event_path: &Path) -> Option<TargetIdentity> {
    let relative = event_path.strip_prefix(working_root).ok()?;
    let first = relative.components().next()?.as_os_str().to_str()?;
    let hash = first.strip_prefix("target-")?;
    TargetIdentity::from_stable_hash(hash).ok()
}

/// Select up to `max_targets` identities to process in this worker cycle,
/// prioritizing dirty targets starting from `scan_cursor` so repeated events on
/// one subset cannot starve other dirty targets, and removing each target from
/// `dirty_targets` only when it is actually included in the returned batch.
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

    let start = *scan_cursor % all_identities.len();
    for offset in 0..all_identities.len() {
        if batch.len() >= max_targets {
            break;
        }
        let candidate = &all_identities[(start + offset) % all_identities.len()];
        if dirty_targets.remove(candidate) {
            selected.insert(candidate.clone());
            batch.push((candidate.clone(), true));
        }
    }

    if batch.len() < max_targets {
        for offset in 0..all_identities.len() {
            if batch.len() >= max_targets {
                break;
            }
            let candidate = &all_identities[(start + offset) % all_identities.len()];
            if selected.insert(candidate.clone()) {
                batch.push((candidate.clone(), false));
            }
        }
    }

    *scan_cursor = (start + batch.len()) % all_identities.len();
    (batch, false)
}

#[cfg(windows)]
async fn fence_publication(
    client: &NativeEditClient,
    grant: &NativeEditGrantContext,
    save_id: NativeEditId,
    unstarted_mode: Option<NativeEditPublicationMode>,
    snapshot: &SnapshotRecord,
) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
    let unstarted = match unstarted_mode {
        Some(publication_mode) => Some(UnstartedPublication {
            publication_mode,
            content_sha256: NativeEditSha256::parse(snapshot.content_digest.as_str().trim_start_matches("sha256:"))?,
            content_size: snapshot.byte_length,
        }),
        None => None,
    };
    client.cancel_publication(grant, save_id, unstarted.as_ref()).await
}

#[cfg(windows)]
fn verify_publication_scope(
    response: &NativeEditPublicationResponse,
    grant: &NativeEditGrantContext,
    snapshot: &SnapshotRecord,
    is_copy: bool,
) -> Result<(), AutomaticRuntimeError> {
    let destination = &response.destination;
    if destination.connection_id != grant.connection_id
        || destination.destination_revision != grant.destination_revision
        || destination.server_scope != grant.server_scope
        || destination.canonical_target != grant.canonical_target
        || response.content_size != snapshot.byte_length
        || response.content_sha256.as_str() != snapshot.content_digest.as_str().trim_start_matches("sha256:")
        || ((publication_is_ready(response) || response.state == NativeEditSaveState::Published)
            && (destination.publication_path != grant.canonical_target) != is_copy)
    {
        return Err(AutomaticRuntimeError::Rejected(
            "The Sambee publication response did not match this saved version. Companion kept the snapshot for receipt recovery."
                .to_string(),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn publication_is_ready(response: &NativeEditPublicationResponse) -> bool {
    response.state == NativeEditSaveState::Ready && response.publication_certainty == NativeEditPublicationCertainty::NotDispatched
}

#[cfg(windows)]
fn publication_receipt_outcome(response: &NativeEditPublicationResponse) -> LocalOnlyReceiptOutcome {
    if response.receipt_available {
        classify_local_only_receipt(response.state, response.publication_certainty)
    } else {
        LocalOnlyReceiptOutcome::Unknown
    }
}

#[cfg(windows)]
fn receipt_not_found(error: &NativeEditClientError) -> bool {
    matches!(error, NativeEditClientError::BackendRejected { problem, .. } if problem.code.as_deref() == Some("receipt_not_found"))
}

#[cfg(windows)]
fn retry_publication_error(error: &NativeEditClientError) -> bool {
    error.is_request_replay_safe()
        || matches!(error, NativeEditClientError::LockConflictOrLost { .. })
        || matches!(
            error,
            NativeEditClientError::AuthorizationExpiredOrRevoked { problem }
                if problem.code.as_deref() == Some("operation_authorization_expired")
        )
        || matches!(
            error,
            NativeEditClientError::ContentConflict { problem } if problem.code.as_deref() == Some("destination_conflict")
        )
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
fn is_confirmed_non_uncertain_error(error: &NativeEditClientError) -> bool {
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
        Some("destination_revision_mismatch" | "target_identity_changed") => AttentionReason::DestinationRevisionChanged,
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
