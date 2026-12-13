//! Background filesystem observer, capture pipeline, publication worker, and receipt reconciliation.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::Arc;
#[cfg(any(windows, test))]
use std::time::Instant;
#[cfg(windows)]
use std::time::Duration;

use log::{error, warn};
use notify::{Event, RecursiveMode, Watcher};
use tokio::sync::Semaphore;
#[cfg(windows)]
use uuid::Uuid;

#[cfg(windows)]
use super::accounting::available_volume_space;
#[cfg(windows)]
use super::capture_recovery::PendingCaptureRecovery;
#[cfg(any(windows, test))]
use super::recovery::AutoCleanupTargetOutcome;
#[cfg(any(windows, test))]
use super::{AUTO_CLEANUP_MAX_BYTES_PER_SWEEP, AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP, AUTO_CLEANUP_SWEEP_INTERVAL};
#[cfg(windows)]
use super::{
    can_skip_capture_hash, capture_paths_for_working_copy, working_file_version, WorkingFileVersion, CAPTURE_RETRY_INITIAL,
    CAPTURE_RETRY_MAX, MAX_CAPTURE_BYTES, STORAGE_RETRY_INITIAL, STORAGE_RETRY_MAX,
};
use super::{
    epoch_seconds, safe_runtime_error_message, AutomaticNativeEditRuntime, AutomaticRuntimeError, ACCOUNTING_IDLE_REFRESH_INTERVAL,
    MAX_CONCURRENT_PUBLICATIONS, MAX_WORK_TARGETS_PER_CYCLE, OBSERVER_DEBOUNCE, PERIODIC_RECONCILE_INTERVAL,
};
#[cfg(windows)]
use crate::native_edit_safety::protected_capture::{
    capture_protected_file, remove_immutable_file, rename_snapshot_write_through, CaptureError, CaptureLimits, CaptureRequest,
};
#[cfg(any(windows, test))]
use crate::sync::automatic::SyncPhase;
use crate::sync::automatic::{
    delete_authorized_snapshot, AttentionReason, AutomaticSyncError, ObservationState, SnapshotCleanupRecord, SnapshotDeliveryState,
    StateTransitionResult, TargetIdentity, TargetLifecycle,
};
#[cfg(windows)]
use crate::sync::automatic::{
    digest_file_bounded, ContentDigest, PublicationAttempt, PublicationAttemptKind, SnapshotRecord, TargetSession,
};
#[cfg(any(windows, test))]
use crate::sync::automatic::{LocalOnlyReceiptOutcome, NativeEditPublicationMode};
#[cfg(windows)]
use crate::sync::native_edit_client::{
    NativeEditClient, NativeEditGrantContext, NativeEditId, NativeEditOperationContext, NativeEditRemoteState, NativeEditSaveIntentRequest,
    NativeEditSha256, UnstartedPublication,
};
#[cfg(any(windows, test))]
use crate::sync::native_edit_client::{
    NativeEditClientError, NativeEditPublicationCertainty, NativeEditPublicationResponse, NativeEditSaveState,
};

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(super) struct AutoCleanupSweepReport {
    pub inspected: usize,
    pub removed: usize,
    pub bytes_checked: u64,
}

impl AutomaticNativeEditRuntime {
    pub(super) async fn start_observer(&self) -> Result<(), AutomaticRuntimeError> {
        let wake = self.inner.wake.clone();
        let inner = Arc::downgrade(&self.inner);
        let working_root = self.inner.store.layout().working_root();
        let mut watcher = notify::recommended_watcher(move |result: Result<Event, notify::Error>| {
            let Some(inner) = inner.upgrade().filter(|inner| inner.accepting_work.load(Ordering::Acquire)) else {
                return;
            };
            inner.working_root_dirty.store(true, Ordering::Release);
            match result {
                Ok(event) => {
                    if matches!(
                        event.kind,
                        notify::EventKind::Access(
                            notify::event::AccessKind::Open(_)
                                | notify::event::AccessKind::Read
                                | notify::event::AccessKind::Close(notify::event::AccessMode::Read)
                        )
                    ) {
                        return;
                    }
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
        let working_root_event = self.inner.working_root_dirty.swap(false, Ordering::AcqRel);
        let (batch, remaining_dirty) = {
            let mut state = self.inner.state.lock().await;
            let all_identities = state.sessions.keys().cloned().collect::<Vec<_>>();
            if all_identities.is_empty() {
                (Vec::new(), false)
            } else {
                let mut dirty_guard = self.inner.dirty_targets.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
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
            }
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
                    if !runtime.inner.accepting_work.load(Ordering::Acquire) || runtime.require_reconciled_target(&identity).await.is_err()
                    {
                        return;
                    }
                    if let Err(error) = runtime.process_session_capture(&identity, force_hash).await {
                        warn!(
                            "Automatic capture reconciliation failed for target {}: {}",
                            identity.stable_hash(),
                            safe_runtime_error_message(&error)
                        );
                    }
                    if runtime.require_reconciled_target(&identity).await.is_err() {
                        return;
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
        let should_refresh_accounting = {
            let state = self.inner.state.lock().await;
            should_refresh_worker_accounting(
                state.accounting_generation,
                state.last_committed_accounting_generation,
                state
                    .sessions
                    .values()
                    .any(|session| matches!(session.lifecycle, TargetLifecycle::Active)),
                working_root_event,
                state.accounting.usage().total_charged,
                state.last_accounting_refresh,
                std::time::Instant::now(),
            )
        };
        let mut retry_discarded_accounting = false;
        if should_refresh_accounting && !self.refresh_working_accounting().await {
            if working_root_event {
                self.inner.working_root_dirty.store(true, Ordering::Release);
            }
            retry_discarded_accounting = true;
        }
        #[cfg(any(windows, test))]
        self.maybe_run_automatic_cleanup_sweep().await;
        if (remaining_dirty || retry_discarded_accounting) && self.inner.accepting_work.load(Ordering::Acquire) {
            self.wake_worker();
        }
        Ok(())
    }

    #[cfg(any(windows, test))]
    async fn maybe_run_automatic_cleanup_sweep(&self) {
        if !self.inner.accepting_work.load(Ordering::Acquire) {
            return;
        }
        if self.active_auto_cleanup_policy().is_none() {
            return;
        }
        let due = {
            let mut state = self.inner.state.lock().await;
            if state.last_cleanup_sweep.elapsed() >= AUTO_CLEANUP_SWEEP_INTERVAL {
                state.last_cleanup_sweep = Instant::now();
                true
            } else {
                false
            }
        };
        if due {
            let _ = self.run_automatic_cleanup_sweep().await;
        }
    }

    /// Run one bounded, rotating inactivity auto-cleanup sweep.
    /// Skips targets currently in `dirty_targets` without waiting for the global
    /// dirty queue to drain, advances `cleanup_cursor` past every inspected
    /// candidate, and bounds work by both candidate count and hashed bytes.
    #[cfg(any(windows, test))]
    pub(super) async fn run_automatic_cleanup_sweep(&self) -> AutoCleanupSweepReport {
        let mut report = AutoCleanupSweepReport::default();
        let Some(active_policy) = self.active_auto_cleanup_policy() else {
            return report;
        };
        let retention_seconds = active_policy.policy.cleanup_retention_seconds();
        let (all_active, start_cursor) = {
            let state = self.inner.state.lock().await;
            let active = state
                .sessions
                .iter()
                .filter(|(_, session)| session.lifecycle == TargetLifecycle::Active)
                .map(|(identity, _)| identity.clone())
                .collect::<Vec<_>>();
            (active, state.cleanup_cursor)
        };
        let total = all_active.len();
        if total == 0 {
            return report;
        }

        let start = start_cursor % total;
        let mut next_cursor = start;
        for offset in 0..total {
            if !self.inner.accepting_work.load(Ordering::Acquire) {
                break;
            }
            let Some(current_policy) = self.active_auto_cleanup_policy() else {
                break;
            };
            if current_policy.origin != active_policy.origin
                || current_policy.authority_generation != active_policy.authority_generation
            {
                break;
            }
            let index = (start + offset) % total;
            let identity = &all_active[index];
            let is_dirty = self
                .inner
                .dirty_targets
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .contains(identity);
            if is_dirty {
                next_cursor = (index + 1) % total;
                continue;
            }
            let candidate_eligible = {
                let state = self.inner.state.lock().await;
                state.sessions.get(identity).is_some_and(|session| {
                    session.lifecycle == TargetLifecycle::Active
                        && session.sync_phase == SyncPhase::Idle
                        && session.queue.is_empty()
                        && session.pending_capture.is_none()
                        && session.uncertain_save.is_none()
                        && session.local_only_pause.is_none()
                        && session.baseline_digest.is_some()
                        && session
                            .attention
                            .as_ref()
                            .is_none_or(|attention| attention.reason.allows_clean_removal())
                        && epoch_seconds().saturating_sub(session.state_changed_at_epoch_seconds) >= retention_seconds
                })
            };
            if !candidate_eligible {
                next_cursor = (index + 1) % total;
                continue;
            }
            if report.inspected >= AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP
                || (report.inspected >= 1 && report.bytes_checked >= AUTO_CLEANUP_MAX_BYTES_PER_SWEEP)
            {
                // Leave next_cursor at this uninspected candidate for the next sweep.
                break;
            }
            next_cursor = (index + 1) % total;
            report.inspected += 1;
            match self.automatic_cleanup_target(identity, &active_policy).await {
                AutoCleanupTargetOutcome::Removed { bytes_checked } => {
                    report.removed += 1;
                    report.bytes_checked = report.bytes_checked.saturating_add(bytes_checked);
                }
                AutoCleanupTargetOutcome::Skipped { bytes_checked } => {
                    report.bytes_checked = report.bytes_checked.saturating_add(bytes_checked);
                }
            }
        }
        {
            let mut state = self.inner.state.lock().await;
            state.cleanup_cursor = next_cursor;
        }
        if report.removed > 0 {
            self.refresh_working_accounting().await;
            self.emit_status_changed();
            self.wake_worker();
        }
        report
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
            && session.pending_capture.is_none()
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
        let mut tasks = self.inner.network_tasks.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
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
        let Some(mut session) = self.load_session(identity).await else {
            return Ok(());
        };
        if session.lifecycle != TargetLifecycle::Active {
            return Ok(());
        }
        if force_hash {
            self.invalidate_observed_version(identity).await;
        }
        let retry = self.retry_state(identity).await;
        if retry
            .capture_not_before
            .is_some_and(|not_before| std::time::Instant::now() < not_before)
        {
            return Ok(());
        }
        if let Some(pending) = &session.pending_capture {
            let reservation_id = pending.reservation_id.clone();
            let layout = self.inner.store.layout().clone();
            let recovered = tokio::task::spawn_blocking(move || super::capture_recovery::recover_pending_snapshot(&layout, &session))
                .await
                .map_err(|error| AutomaticRuntimeError::Rejected(format!("Capture recovery stopped unexpectedly: {error}")))?;
            let result = match recovered {
                Ok(PendingCaptureRecovery::Recovered(snapshot)) => self.commit_captured_snapshot(identity, snapshot).await,
                Ok(PendingCaptureRecovery::Aborted { retained_unverified }) => {
                    if retained_unverified {
                        {
                            let mut state = self.inner.state.lock().await;
                            state.recovery_issues = state.recovery_issues.saturating_add(1);
                        }
                        warn!(
                            "Retained an unverified full-size partial capture for target {} for manual recovery; it was not queued for upload",
                            identity.stable_hash()
                        );
                        self.emit_status_changed();
                    }
                    self.abort_capture_after_error(identity, &reservation_id).await
                }
                Err(error) => {
                    self.inner.state.lock().await.blocked_journals.insert(identity.clone());
                    self.emit_status_changed();
                    return Err(error);
                }
            };
            if result.is_err() {
                self.defer_capture_storage(identity).await;
            }
            return result;
        }
        if session.observation != ObservationState::Watching || session.local_only_pause.is_some() {
            return Ok(());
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
                warn!("Working file metadata check failed for target {}: {error}", identity.stable_hash());
                self.clear_capture_wait(identity).await;
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                self.defer_capture_storage(identity).await;
                return Ok(());
            }
        };

        let current_len = metadata.len();
        let version_path = path.clone();
        let current_version = tokio::task::spawn_blocking(move || working_file_version(&version_path))
            .await
            .ok()
            .flatten();
        if can_skip_capture_hash(
            &session,
            force_hash,
            current_version,
            retry.last_observed_version.as_ref(),
            Instant::now(),
        ) {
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
        if (session.baseline_digest.as_ref() == Some(&observed) && session.queue.is_empty()) || newest_digest.as_ref() == Some(&observed) {
            if session.attention.as_ref().is_some_and(|attention| {
                matches!(
                    attention.reason,
                    AttentionReason::StorageBudgetUnavailable
                        | AttentionReason::StorageBudgetInvalid
                        | AttentionReason::StorageFreeSpaceUnavailable
                )
            }) && matches!(
                session.clear_recoverable_local_attention(epoch_seconds()),
                StateTransitionResult::Changed
            ) {
                self.persist_session(&session).await?;
            }
            if let Some(version) = current_version.filter(|version| version.byte_len == size) {
                self.record_observed_version(identity, version, observed).await;
            }
            self.clear_capture_retry(identity).await;
            return Ok(());
        }
        if current_len != size {
            self.defer_capture(identity, &CaptureError::ConcurrentWrite).await;
            return Ok(());
        }

        let staging_absolute_path = self.inner.store.layout().target_partial_directory(identity)?;
        let capture_paths = match capture_paths_for_working_copy(self.inner.store.layout(), &path, &staging_absolute_path) {
            Ok(paths) => paths,
            Err(error) => {
                self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                self.defer_capture_storage(identity).await;
                return Err(error);
            }
        };

        let pending = session.begin_protected_capture(Uuid::new_v4(), size, epoch_seconds())?;
        let reservation_id = &pending.reservation_id;
        let staging_basename = pending.staging_basename()?;
        let free_bytes = available_volume_space(self.inner.store.layout().app_data_directory())?;
        {
            let mut state = self.inner.state.lock().await;
            if let Err(error) = state
                .accounting
                .reserve_snapshot_capture(reservation_id, identity.clone(), size, free_bytes)
            {
                drop(state);
                self.set_storage_attention(identity, &error).await?;
                self.defer_capture_storage(identity).await;
                return Ok(());
            }
            state.bump_accounting_generation();
            if let Err(error) = state.accounting.set_reservation_partial_filename(reservation_id, &staging_basename) {
                let _ = state.accounting.release_reservation(reservation_id);
                state.bump_accounting_generation();
                return Err(error.into());
            }
            state.bump_accounting_generation();
        }
        // Reservation succeeded: clear any prior storage attention on `session`
        // before calling `begin_capture`.
        if session.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::StorageBudgetUnavailable
                    | AttentionReason::StorageBudgetInvalid
                    | AttentionReason::StorageFreeSpaceUnavailable
            )
        }) {
            session.clear_recoverable_local_attention(epoch_seconds());
        }

        let capture = async {
            self.persist_session(&session).await?;
            let captured = tokio::task::spawn_blocking(move || {
                capture_protected_file(CaptureRequest {
                    private_workspace: &capture_paths.workspace,
                    selected_relative_path: &capture_paths.selected,
                    staging_directory_relative_path: &capture_paths.staging,
                    staging_basename: Some(&staging_basename),
                    limits: CaptureLimits {
                        max_bytes: size,
                        ..CaptureLimits::default()
                    },
                })
            })
            .await
            .map_err(|error| AutomaticRuntimeError::Rejected(format!("Protected capture task stopped unexpectedly: {error}")))??;
            let result = async {
                if captured.byte_len != size {
                    return Err(CaptureError::ConcurrentWrite.into());
                }
                let snapshot = SnapshotRecord::from_protected_capture(
                    &pending,
                    ContentDigest::parse(format!("sha256:{}", hex::encode(captured.sha256)))?,
                    captured.byte_len,
                )?;
                let destination = self.inner.store.layout().snapshot_path(identity, &snapshot)?;
                let mut state = self.inner.state.lock().await;
                state
                    .accounting
                    .set_reservation_partial_filename(reservation_id, &snapshot.relative_filename)?;
                state.bump_accounting_generation();
                rename_snapshot_write_through(&captured.staging_path, &destination)?;
                Ok(snapshot)
            }
            .await;
            if result.is_err() {
                remove_capture_partial(&captured.staging_path);
            }
            result
        }
        .await;

        match capture {
            Ok(snapshot) => {
                let result = self.commit_captured_snapshot(identity, snapshot).await;
                if result.is_err() {
                    self.defer_capture_storage(identity).await;
                }
                result
            }
            Err(error) => {
                if let Err(abort_error) = self.abort_capture_after_error(identity, reservation_id).await {
                    self.defer_capture_storage(identity).await;
                    warn!("Could not record the aborted native-edit capture: {abort_error}");
                    return Err(error);
                }
                match error {
                    AutomaticRuntimeError::Capture(CaptureError::FileTooLarge { .. }) => {
                        self.defer_capture(identity, &CaptureError::ConcurrentWrite).await;
                        Ok(())
                    }
                    AutomaticRuntimeError::Capture(
                        error @ (CaptureError::WaitingForWriter
                        | CaptureError::SharingViolation
                        | CaptureError::ConcurrentWrite
                        | CaptureError::ConcurrentReplacement
                        | CaptureError::ProtectionBroken { .. }
                        | CaptureError::MappedWriteDetected
                        | CaptureError::TimedOut),
                    ) => {
                        self.defer_capture(identity, &error).await;
                        Ok(())
                    }
                    error => {
                        self.defer_capture_storage(identity).await;
                        if matches!(error, AutomaticRuntimeError::Capture(_)) {
                            self.set_attention(identity, AttentionReason::WorkingFileUnreadable, None).await?;
                        }
                        Err(error)
                    }
                }
            }
        }
    }

    #[cfg(windows)]
    async fn commit_captured_snapshot(&self, identity: &TargetIdentity, snapshot: SnapshotRecord) -> Result<(), AutomaticRuntimeError> {
        self.inner
            .state
            .lock()
            .await
            .commit_captured_snapshot(&self.inner.store, identity, snapshot)?;
        self.emit_status_changed();
        self.clear_capture_retry(identity).await;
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
                self.require_reconciled_target(identity).await?;
                let session = match self.load_session(identity).await {
                    Some(session) => session,
                    None => return Ok(()),
                };
                if session.observation != ObservationState::Watching
                    || session.pending_capture.is_some()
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
                let oldest = session.queue.next_publication_snapshot(PublicationAttemptKind::Target).cloned();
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
                    self.reset_publication_backoff(identity).await;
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
                    self.defer_publication_backoff(identity, original_error.as_ref().and_then(NativeEditClientError::retry_after_ms))
                        .await;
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
                self.defer_publication_backoff(identity, original_error.as_ref().and_then(NativeEditClientError::retry_after_ms))
                    .await;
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
                    Some(session) if matches!(session.lifecycle, TargetLifecycle::Removed { .. }) && session.pending_grant_revocation => {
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
                self.reset_publication_backoff(identity).await;
            } else {
                self.defer_publication_fixed(identity, Duration::from_secs(30)).await;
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
                self.require_reconciled_target(identity).await?;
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
            let lookup = client.lookup_publication(&grant, save_id).await;
            let fetched = resolve_receipt_fetch(
                lookup,
                attempt.unstarted_mode,
                |ready_receipt| verify_publication_scope(ready_receipt, &grant, &snapshot, is_copy),
                |mode| fence_publication(&client, &grant, save_id, mode, &snapshot),
            )
            .await?;
            let receipt = match fetched {
                ReceiptFetchAction::Received(receipt) => *receipt,
                ReceiptFetchAction::Deferred { retry_after_ms } => {
                    self.defer_publication_backoff(identity, retry_after_ms).await;
                    return Ok(());
                }
                ReceiptFetchAction::Failed(error) => {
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
                    if outcome != LocalOnlyReceiptOutcome::Unknown {
                        self.reset_publication_backoff(identity).await;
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
                    self.defer_publication_backoff(identity, None).await;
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
                self.reset_publication_backoff(&session.identity).await;
            }
            LocalOnlyReceiptOutcome::Published => {
                let cleanup = session.confirm_publication(&save_id, now)?;
                self.persist_session(session).await?;
                self.cleanup_authorized_snapshot(&session.identity, &cleanup).await?;
                self.reset_publication_backoff(&session.identity).await;
            }
            LocalOnlyReceiptOutcome::Failed => {
                let failure = receipt.failure_code.as_deref();
                let fenced_attention = fenced_rejection_attention(failure, original_error);
                if !is_copy && (!receipt.failure_retryable && failure != Some("destination_conflict") || fenced_attention.is_some()) {
                    let reason = fenced_attention.unwrap_or_else(|| attention_for_failure_code(failure));
                    session.confirm_terminal_failure(&save_id, reason, now)?;
                    self.persist_session(session).await?;
                    self.reset_publication_backoff(&session.identity).await;
                } else {
                    let resolved_uncertain = session.uncertain_save.is_some();
                    if resolved_uncertain {
                        session.confirm_retryable_failure(&save_id)?;
                    } else {
                        session.mark_publication_retryable_failure(&save_id)?;
                    }
                    self.persist_session(session).await?;
                    if resolved_uncertain {
                        // Receipt resolution made progress; start the next retry at initial delay.
                        self.reset_publication_backoff(&session.identity).await;
                    }
                    if !is_copy {
                        self.defer_publication_backoff(&session.identity, original_error.and_then(NativeEditClientError::retry_after_ms))
                            .await;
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
        let mut session = self
            .load_session(identity)
            .await
            .ok_or_else(|| AutomaticRuntimeError::Rejected("Target journal disappeared during snapshot cleanup".to_string()))?;
        match delete_authorized_snapshot(self.inner.store.layout(), &session, &cleanup.snapshot) {
            Ok(()) => {}
            Err(AutomaticSyncError::Io { source, .. }) if source.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
        session.acknowledge_snapshot_cleanup(&cleanup.snapshot.snapshot_id)?;
        self.persist_session(&session).await?;
        self.refresh_working_accounting().await;
        Ok(())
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
            AutomaticSyncError::InvalidStorageBudget => AttentionReason::StorageBudgetInvalid,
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
        if let Some(reason) = network_error_attention(error) {
            self.set_attention(identity, reason, None).await
        } else {
            self.defer_publication_backoff(identity, error.retry_after_ms()).await;
            Ok(())
        }
    }

    pub(super) async fn schedule_publication_now(&self, identity: &TargetIdentity) {
        let mut state = self.inner.state.lock().await;
        if let Some(retry) = state.retries.get_mut(identity) {
            retry.reset_publication_backoff();
            retry.capture_not_before = None;
            retry.storage_backoff_attempt = 0;
        }
    }

    pub(super) async fn reset_publication_backoff(&self, identity: &TargetIdentity) {
        let mut state = self.inner.state.lock().await;
        if let Some(retry) = state.retries.get_mut(identity) {
            retry.reset_publication_backoff();
        }
    }

    #[cfg(windows)]
    async fn retry_state(&self, identity: &TargetIdentity) -> super::RetryState {
        let state = self.inner.state.lock().await;
        state.retries.get(identity).cloned().unwrap_or_default()
    }

    #[cfg(windows)]
    async fn record_observed_version(&self, identity: &TargetIdentity, version: WorkingFileVersion, digest: ContentDigest) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .last_observed_version = Some((version, digest, Instant::now()));
    }

    pub(super) async fn invalidate_observed_version(&self, identity: &TargetIdentity) {
        self.inner.state.lock().await.retries.entry(identity.clone()).and_modify(|retry| {
            retry.last_observed_version = None;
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
    async fn defer_publication_backoff(&self, identity: &TargetIdentity, server_retry_after_ms: Option<u64>) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .defer_publication_backoff(server_retry_after_ms, Instant::now());
    }

    #[cfg(windows)]
    async fn defer_publication_fixed(&self, identity: &TargetIdentity, delay: Duration) {
        self.inner
            .state
            .lock()
            .await
            .retries
            .entry(identity.clone())
            .or_default()
            .publication_not_before = Some(Instant::now() + delay);
    }

    #[cfg(windows)]
    async fn abort_capture_after_error(&self, identity: &TargetIdentity, reservation_id: &str) -> Result<(), AutomaticRuntimeError> {
        {
            let mut state = self.inner.state.lock().await;
            if state.accounting.reservations().any(|item| item.reservation_id == reservation_id) {
                state.accounting.release_reservation(reservation_id)?;
                state.bump_accounting_generation();
            }
        }
        if let Some(mut session) = self.load_session(identity).await {
            if session
                .pending_capture
                .as_ref()
                .is_some_and(|pending| pending.reservation_id == reservation_id)
            {
                session.abort_capture();
                self.persist_session(&session).await?;
            }
        }
        Ok(())
    }
}

pub(super) fn should_refresh_worker_accounting(
    current_generation: u64,
    last_committed_generation: Option<u64>,
    has_active_sessions: bool,
    working_root_event: bool,
    total_charged: u64,
    last_refresh: Option<std::time::Instant>,
    now: std::time::Instant,
) -> bool {
    last_committed_generation != Some(current_generation)
        || has_active_sessions
        || working_root_event
        || (total_charged > 0 && last_refresh.is_none_or(|last| now.saturating_duration_since(last) >= ACCOUNTING_IDLE_REFRESH_INTERVAL))
}

#[cfg(any(windows, test))]
pub(super) enum ReceiptFetchAction {
    Received(Box<NativeEditPublicationResponse>),
    Deferred { retry_after_ms: Option<u64> },
    Failed(NativeEditClientError),
}

/// Resolve a receipt lookup and any required cancellation fence, ensuring
/// every network or server error from either step routes through the unified
/// attention/backoff handler.
#[cfg(any(windows, test))]
pub(super) async fn resolve_receipt_fetch<Verify, Fence, FenceFut>(
    lookup: Result<NativeEditPublicationResponse, NativeEditClientError>,
    unstarted_mode: Option<NativeEditPublicationMode>,
    verify_ready: Verify,
    fence: Fence,
) -> Result<ReceiptFetchAction, AutomaticRuntimeError>
where
    Verify: FnOnce(&NativeEditPublicationResponse) -> Result<(), AutomaticRuntimeError>,
    Fence: FnOnce(Option<NativeEditPublicationMode>) -> FenceFut,
    FenceFut: std::future::Future<Output = Result<NativeEditPublicationResponse, NativeEditClientError>>,
{
    match lookup {
        Ok(receipt) if publication_is_ready(&receipt) => {
            verify_ready(&receipt)?;
            match fence(None).await {
                Ok(fenced) => Ok(ReceiptFetchAction::Received(Box::new(fenced))),
                Err(error) => Ok(ReceiptFetchAction::Failed(error)),
            }
        }
        Ok(receipt) => Ok(ReceiptFetchAction::Received(Box::new(receipt))),
        Err(error) if receipt_not_found(&error) => match unstarted_mode {
            Some(mode) => match fence(Some(mode)).await {
                Ok(fenced) => Ok(ReceiptFetchAction::Received(Box::new(fenced))),
                Err(fence_error) if receipt_not_found(&fence_error) => Ok(ReceiptFetchAction::Deferred {
                    retry_after_ms: fence_error.retry_after_ms(),
                }),
                Err(fence_error) => Ok(ReceiptFetchAction::Failed(fence_error)),
            },
            None => Ok(ReceiptFetchAction::Deferred {
                retry_after_ms: error.retry_after_ms(),
            }),
        },
        Err(error) => Ok(ReceiptFetchAction::Failed(error)),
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

#[cfg(any(windows, test))]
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

#[cfg(any(windows, test))]
fn receipt_not_found(error: &NativeEditClientError) -> bool {
    matches!(error, NativeEditClientError::BackendRejected { problem, .. } if problem.code.as_deref() == Some("receipt_not_found"))
}

#[cfg(any(windows, test))]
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

#[cfg(any(windows, test))]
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

/// Classify a fenced `cancelled_before_upload` receipt whose triggering error
/// should pause publication with attention rather than retry indefinitely.
#[cfg(any(windows, test))]
pub(super) fn fenced_rejection_attention(
    failure_code: Option<&str>,
    original_error: Option<&NativeEditClientError>,
) -> Option<AttentionReason> {
    if failure_code != Some("cancelled_before_upload") {
        return None;
    }
    let error = original_error?;
    if (is_confirmed_non_uncertain_error(error) && !retry_publication_error(error))
        || matches!(error, NativeEditClientError::ResultUncertain { .. })
    {
        Some(attention_for_client_error(error))
    } else {
        None
    }
}

/// Classify non-retryable lock or receipt errors into a durable attention
/// state, leaving transient and 5xx errors in exponential backoff.
#[cfg(any(windows, test))]
pub(super) fn network_error_attention(error: &NativeEditClientError) -> Option<AttentionReason> {
    match error {
        NativeEditClientError::DestinationChanged { .. } => Some(AttentionReason::DestinationRevisionChanged),
        NativeEditClientError::AccessRevoked { .. } => Some(AttentionReason::WriteAccessRevoked),
        NativeEditClientError::AuthorizationExpiredOrRevoked { .. } | NativeEditClientError::ProxyAuthenticationRequired { .. } => {
            Some(AttentionReason::AuthorizationRecoveryRequired)
        }
        NativeEditClientError::ContentConflict { .. } => Some(AttentionReason::ContentConflict),
        NativeEditClientError::UnsupportedOrUpgrade { .. } | NativeEditClientError::UnsupportedSmbPublication { .. } => {
            Some(AttentionReason::RemoteStateUnverified)
        }
        NativeEditClientError::BackendRejected { problem, .. } if problem.status < 500 && !problem.recoverable => {
            Some(AttentionReason::RemoteStateUnverified)
        }
        _ => None,
    }
}

#[cfg(any(windows, test))]
fn attention_for_client_error(error: &NativeEditClientError) -> AttentionReason {
    match error {
        NativeEditClientError::AccessRevoked { .. } => AttentionReason::WriteAccessRevoked,
        NativeEditClientError::AuthorizationExpiredOrRevoked { .. } | NativeEditClientError::ProxyAuthenticationRequired { .. } => {
            AttentionReason::AuthorizationRecoveryRequired
        }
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
