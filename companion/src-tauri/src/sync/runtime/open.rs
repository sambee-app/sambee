//! Deep-link URI admission, target-session open/reopen, and initial download.

use std::collections::BTreeSet;
use std::io::ErrorKind;
#[cfg(windows)]
use std::path::{Path, PathBuf};

#[cfg(any(windows, test))]
use base64::Engine;
use log::warn;
#[cfg(any(windows, test))]
use uuid::Uuid;

#[cfg(windows)]
use super::accounting::{available_volume_space, storage_reservation_error, working_storage_entry_id};
use super::{
    epoch_seconds, observe_working_file, safe_runtime_error_message, AutomaticNativeEditRuntime, AutomaticRuntimeError, OpenUriOutcome,
};
#[cfg(windows)]
use super::{ActiveWorkGuard, MAX_CAPTURE_BYTES};
#[cfg(windows)]
use crate::native_edit_safety::dpapi;
#[cfg(windows)]
use crate::sync::automatic::{
    resolve_windows_local_name, ContentDigest, GrantMetadataReference, ObservationState, ProtectedSecretEnvelope, ResumeWatchingProof,
    ResumeWatchingRequest, StateTransitionResult, StorageEntryKind, VerifiedTargetScope, WindowsPathLimits,
};
use crate::sync::automatic::{AttentionReason, AutomaticTargetStore, StorageRecoveryIssue, TargetIdentity, TargetLifecycle, TargetSession};
#[cfg(windows)]
use crate::sync::native_edit_client::{
    NativeEditClient, NativeEditDownloadResult, NativeEditGrantContext, NativeEditGrantExchangeRequest, NativeEditId,
    NativeEditLockContext, NativeEditRemoteState,
};
use crate::uri::SambeeUri;

pub(super) const INITIAL_DOWNLOAD_PARTIAL: &str = ".initial-download.partial";

#[derive(Default)]
pub(super) struct InitialOpenRecoveryReport {
    pub issues: Vec<StorageRecoveryIssue>,
    pub failed_identities: BTreeSet<TargetIdentity>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(super) struct NativeEditRoutingHints {
    pub account_id: String,
    pub destination_revision: String,
}

#[cfg(windows)]
enum ExistingSessionGrantUpdate {
    None,
    RefreshAttached { server_scope: String, max_concurrency: u32 },
}

impl AutomaticNativeEditRuntime {
    /// Open one V1 SMB deep link or attach to its exact retained local copy.
    ///
    /// Uses `target_open_lock` -> `target_network_lock` -> `target_lock`.
    /// Ordinary reopen of an active session with a readable local DPAPI grant
    /// holds only `target_open_lock` and calls `attach_only = true` so it never
    /// waits behind a long upload and never mutates grants outside
    /// `target_network_lock`.
    pub async fn open_uri(&self, uri: SambeeUri) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        self.require_accepting()?;
        self.require_automatic_uri_contract(&uri)?;
        #[cfg(not(windows))]
        {
            let _ = uri;
            Err(AutomaticRuntimeError::UnsupportedPlatform)
        }

        #[cfg(windows)]
        {
            self.require_accepting()?;
            let _work = ActiveWorkGuard::new(&self.inner);

            let client = NativeEditClient::new(&uri.server, &self.inner.http_clients)?;
            let routing_hints = decode_native_edit_routing_hints(&uri.token);

            // Serialize concurrent opens and authorization recovery for the same
            // target with `target_open_lock` without blocking on active uploads.
            let pre_identity = match routing_hints.as_ref() {
                Some(hints) => {
                    let connection = NativeEditId::parse(&uri.conn_id)?;
                    let canonical = canonical_target_from_uri(&uri.path)?;
                    VerifiedTargetScope::new(
                        hints.account_id.clone(),
                        client.server_url(),
                        hints.destination_revision.clone(),
                        connection.to_string(),
                        canonical,
                    )
                    .and_then(|scope| scope.identity())
                    .ok()
                }
                None => None,
            };
            let mut open_guard = match pre_identity.as_ref() {
                Some(id) => Some((id.clone(), self.target_open_lock(id).await.lock_owned().await)),
                None => None,
            };

            // Narrow open_gate: hold only during initial routing lookup.
            let exact_session = {
                let _open_gate = self.inner.open_gate.lock().await;
                self.existing_session_for_uri(&uri, &client, routing_hints.as_ref()).await?
            };
            if let Some(session) = &exact_session {
                if !open_guard.as_ref().is_some_and(|(held_id, _)| held_id == &session.identity) {
                    drop(open_guard);
                    open_guard = Some((
                        session.identity.clone(),
                        self.target_open_lock(&session.identity).await.lock_owned().await,
                    ));
                }
                self.require_reconciled_target(&session.identity).await?;

                match self.decrypt_grant(session) {
                    Ok(local_grant) => {
                        let mut attach_request = NativeEditGrantExchangeRequest::for_current_companion(&uri.token, &self.inner.device_id)?;
                        attach_request.set_attach_only(local_grant.grant_id);
                        match self
                            .exchange_grant_with_proxy_auth(&client, &uri.server, &attach_request, Some(&local_grant))
                            .await
                        {
                            Ok(grant) => {
                                self.verify_grant_matches_uri(&uri, &grant)?;
                                let scope = VerifiedTargetScope::new(
                                    grant.account_id.to_string(),
                                    client.server_url(),
                                    grant.destination_revision.to_string(),
                                    grant.connection_id.to_string(),
                                    &grant.canonical_target,
                                )?;
                                let identity = scope.identity()?;
                                self.require_reconciled_target(&identity).await?;
                                if retained_session_disposition(session, &identity, grant.attached)?
                                    == RetainedSessionDisposition::ReuseExisting
                                {
                                    let grant_update = ExistingSessionGrantUpdate::RefreshAttached {
                                        server_scope: grant.server_scope.clone(),
                                        max_concurrency: grant.max_companion_concurrent_publications.max(1),
                                    };
                                    return self
                                        .open_existing_session(&identity, grant_update, uri.force_picker, open_guard)
                                        .await;
                                }
                            }
                            Err(AutomaticRuntimeError::Client(ref error)) if error.is_grant_replacement_required() => {
                                // Backend did not consume `jti` or modify grants; fall through to
                                // locked replacement under `target_network_lock`.
                            }
                            Err(error) => return Err(error),
                        }
                    }
                    Err(error) if protected_grant_recovery_is_required(&error) => {
                        let target_lock = self.target_lock(&session.identity).await;
                        let _target_guard = target_lock.lock().await;
                        self.set_attention(&session.identity, AttentionReason::AuthorizationRecoveryRequired, None)
                            .await?;
                    }
                    Err(error) => return Err(error),
                }
            }

            // First open, unreadable DPAPI grant, or 409 grant_replacement_required:
            // acquire `target_network_lock` (strictly after `target_open_lock`)
            // before issuing a replacing grant exchange.
            let locked_identity = exact_session.as_ref().map(|session| session.identity.clone()).or(pre_identity);
            let mut network_guard = match locked_identity.as_ref() {
                Some(id) => Some((id.clone(), self.target_network_lock(id).await.lock_owned().await)),
                None => None,
            };

            let mut request = NativeEditGrantExchangeRequest::for_current_companion(&uri.token, &self.inner.device_id)?;
            request.set_replace_unavailable_grant(true);
            let grant = self.exchange_grant_with_proxy_auth(&client, &uri.server, &request, None).await?;
            self.verify_grant_matches_uri(&uri, &grant)?;
            let scope = VerifiedTargetScope::new(
                grant.account_id.to_string(),
                client.server_url(),
                grant.destination_revision.to_string(),
                grant.connection_id.to_string(),
                &grant.canonical_target,
            )?;
            let identity = scope.identity()?;
            if !open_guard.as_ref().is_some_and(|(held_id, _)| held_id == &identity) {
                drop(network_guard);
                drop(open_guard);
                open_guard = Some((identity.clone(), self.target_open_lock(&identity).await.lock_owned().await));
                network_guard = Some((identity.clone(), self.target_network_lock(&identity).await.lock_owned().await));
            } else if !network_guard.as_ref().is_some_and(|(held_id, _)| held_id == &identity) {
                drop(network_guard);
                network_guard = Some((identity.clone(), self.target_network_lock(&identity).await.lock_owned().await));
            }
            let owned_network_guard = network_guard.expect("network guard acquired for verified target").1;
            self.require_reconciled_target(&identity).await?;

            if grant.attached {
                return Err(AutomaticRuntimeError::Rejected(
                    "The server attached a grant without issuing a replacement token. No download was started.".to_string(),
                ));
            }

            let grant_reference = match self.protect_new_grant(&grant) {
                Ok(reference) => reference,
                Err(error) => {
                    if exact_session.as_ref().is_some_and(|session| session.identity == identity) {
                        let target_lock = self.target_lock(&identity).await;
                        let _target_guard = target_lock.lock().await;
                        self.set_attention(&identity, AttentionReason::AuthorizationRecoveryRequired, None)
                            .await?;
                    }
                    return Err(error);
                }
            };

            // Re-verify inside `target_lock` before persisting whether an active
            // session exists for this exact verified target.
            let mut allow_existing_siblings = false;
            {
                let target_lock = self.target_lock(&identity).await;
                let _target_guard = target_lock.lock().await;
                if let Some(mut same_destination) = self.load_session(&identity).await {
                    if matches!(same_destination.lifecycle, TargetLifecycle::Active) {
                        same_destination.replace_unavailable_protected_grant(
                            grant_reference,
                            &grant.server_scope,
                            grant.max_companion_concurrent_publications.max(1),
                            epoch_seconds(),
                        )?;
                        self.persist_session(&same_destination).await?;
                        drop(_target_guard);
                        drop(owned_network_guard);
                        return self
                            .open_existing_session(&identity, ExistingSessionGrantUpdate::None, uri.force_picker, open_guard)
                            .await;
                    }
                    allow_existing_siblings = true;
                }
            }

            self.open_new_session_locked(
                open_guard,
                owned_network_guard,
                &client,
                &grant,
                grant_reference,
                scope,
                identity,
                client.server_url(),
                uri.force_picker,
                allow_existing_siblings,
            )
            .await
        }
    }

    #[cfg(windows)]
    async fn exchange_grant_with_proxy_auth(
        &self,
        client: &NativeEditClient,
        server: &str,
        request: &NativeEditGrantExchangeRequest,
        existing_grant: Option<&NativeEditGrantContext>,
    ) -> Result<NativeEditGrantContext, AutomaticRuntimeError> {
        match client.exchange_grant(request, existing_grant).await {
            Ok(grant) => Ok(grant),
            Err(error) if error.is_proxy_auth_required() => {
                let app = self
                    .inner
                    .app
                    .as_ref()
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("Companion app handle is unavailable.".to_string()))?;
                crate::proxy_auth::authenticate_reverse_proxy(app, server, &self.inner.http_clients)
                    .await
                    .map_err(AutomaticRuntimeError::Rejected)?;
                client
                    .exchange_grant(request, existing_grant)
                    .await
                    .map_err(|retry_error| {
                        if retry_error.is_proxy_auth_required() {
                            AutomaticRuntimeError::Rejected(
                                "Authentication completed, but the Sambee V1 grant exchange is still blocked. Check the reverse-proxy cookie domain and retry."
                                    .to_string(),
                            )
                        } else {
                            AutomaticRuntimeError::Client(retry_error)
                        }
                    })
            }
            Err(error) => Err(error.into()),
        }
    }

    fn require_automatic_uri_contract(&self, uri: &SambeeUri) -> Result<(), AutomaticRuntimeError> {
        if uri.native_edit_contract != Some(crate::sync::native_edit_client::NATIVE_EDIT_CONTRACT_NUMBER) {
            return Err(AutomaticRuntimeError::ContractMismatch("nativeEditContract must be 1"));
        }
        if uri.mode.as_deref() != Some("automatic-sync") {
            return Err(AutomaticRuntimeError::ContractMismatch("mode must be automatic-sync"));
        }
        Ok(())
    }

    #[cfg(windows)]
    async fn existing_session_for_uri(
        &self,
        uri: &SambeeUri,
        client: &NativeEditClient,
        routing_hints: Option<&NativeEditRoutingHints>,
    ) -> Result<Option<TargetSession>, AutomaticRuntimeError> {
        let canonical = canonical_target_from_uri(&uri.path)?;
        let connection = NativeEditId::parse(&uri.conn_id)?;
        let normalized_server = client.server_url();
        let Some(routing_hints) = routing_hints else {
            return Ok(None);
        };
        let sessions = {
            let state = self.inner.state.lock().await;
            state.sessions.values().cloned().collect::<Vec<_>>()
        };
        select_existing_session_for_route(&sessions, &normalized_server, &connection.to_string(), &canonical, routing_hints)
    }

    #[cfg(windows)]
    fn verify_grant_matches_uri(&self, uri: &SambeeUri, grant: &NativeEditGrantContext) -> Result<(), AutomaticRuntimeError> {
        let expected_connection = NativeEditId::parse(&uri.conn_id)?;
        if grant.connection_id != expected_connection {
            return Err(AutomaticRuntimeError::ContractMismatch("grant connection does not match the URI"));
        }
        if grant.canonical_target != canonical_target_from_uri(&uri.path)? {
            return Err(AutomaticRuntimeError::ContractMismatch("grant target does not match the URI"));
        }
        if grant.device_id != self.inner.device_id {
            return Err(AutomaticRuntimeError::ContractMismatch(
                "grant device does not match the stable Companion device ID",
            ));
        }
        Ok(())
    }

    #[cfg(windows)]
    pub(super) fn protect_new_grant(&self, grant: &NativeEditGrantContext) -> Result<GrantMetadataReference, AutomaticRuntimeError> {
        let protected = dpapi::protect_current_user(grant.grant_token().as_str().as_bytes())?;
        let envelope = ProtectedSecretEnvelope::new(format!("dpapi:{}", grant.grant_id), protected.into_inner())?;
        Ok(GrantMetadataReference::new(grant.grant_id.to_string(), envelope)?)
    }

    /// Serialize reopen state mutations inside `target_lock` and reload the
    /// latest `TargetSession` before persisting so concurrent worker state
    /// (such as in-flight save IDs or uncertain state) is never overwritten.
    #[cfg(windows)]
    async fn open_existing_session(
        &self,
        identity: &TargetIdentity,
        grant_update: ExistingSessionGrantUpdate,
        force_picker: bool,
        open_guard: Option<(TargetIdentity, tokio::sync::OwnedMutexGuard<()>)>,
    ) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        let (session, path, resumed_watching) = {
            let target_lock = self.target_lock(identity).await;
            let _target_guard = target_lock.lock().await;
            let mut session = self
                .load_session(identity)
                .await
                .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained target session is no longer available.".to_string()))?;
            let mut mutated = false;
            match grant_update {
                ExistingSessionGrantUpdate::None => {}
                ExistingSessionGrantUpdate::RefreshAttached {
                    server_scope,
                    max_concurrency,
                } => {
                    if matches!(
                        session.confirm_attached_grant_authorization(&server_scope, max_concurrency, epoch_seconds())?,
                        StateTransitionResult::Changed
                    ) {
                        mutated = true;
                    }
                }
            }
            let path = self.working_path(&session).ok_or_else(|| {
                AutomaticRuntimeError::Rejected("The retained local working path is outside the automatic storage boundary".to_string())
            })?;
            match tokio::fs::symlink_metadata(&path).await {
                Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {}
                Ok(_) => {
                    session.record_attention(AttentionReason::WorkingFileUnreadable, None, epoch_seconds());
                    self.persist_session(&session).await?;
                    return Err(AutomaticRuntimeError::Rejected(
                        "The retained working copy is not one safe regular file. It was not reopened or redownloaded.".to_string(),
                    ));
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    session.record_attention(AttentionReason::WorkingFileMissing, None, epoch_seconds());
                    self.persist_session(&session).await?;
                    return Err(AutomaticRuntimeError::Rejected(
                        "The retained working copy is missing. It was not redownloaded; use recovery actions to continue.".to_string(),
                    ));
                }
                Err(error) => {
                    session.record_attention(AttentionReason::WorkingFileUnreadable, None, epoch_seconds());
                    self.persist_session(&session).await?;
                    return Err(error.into());
                }
            }

            let mut resumed_watching = false;
            if session.observation == ObservationState::NotWatching && session.local_only_pause.is_none() {
                let observation = observe_working_file(Some(&path))
                    .await?
                    .ok_or_else(|| AutomaticRuntimeError::Rejected("The retained copy could not be rescanned".to_string()))?;
                session.resume_watching(ResumeWatchingRequest {
                    local_observation: observation,
                    proof: ResumeWatchingProof::LocalRescan,
                })?;
                resumed_watching = true;
            }
            // Reopening an existing session resets the inactivity timer and
            // bubbles the file to the top of status and tray lists.
            session.state_changed_at_epoch_seconds = epoch_seconds();
            let _ = mutated;
            self.persist_session(&session).await?;
            (session, path, resumed_watching)
        };

        drop(open_guard);
        if resumed_watching {
            self.enable_autostart_if_needed(1);
        }
        let outcome = self.launch_retained_path(&session, path, force_picker, true).await?;
        self.wake_worker();
        Ok(outcome)
    }

    #[cfg(windows)]
    #[allow(clippy::too_many_arguments)]
    async fn open_new_session_locked(
        &self,
        open_guard: Option<(TargetIdentity, tokio::sync::OwnedMutexGuard<()>)>,
        network_guard: tokio::sync::OwnedMutexGuard<()>,
        client: &NativeEditClient,
        grant: &NativeEditGrantContext,
        grant_reference: GrantMetadataReference,
        scope: VerifiedTargetScope,
        identity: TargetIdentity,
        server_url: String,
        force_picker: bool,
        allow_existing_siblings: bool,
    ) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        let (original_name, local_name, working_path) = {
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
            let target_working = self.inner.store.layout().target_working_directory(&identity)?;
            self.inner.store.layout().ensure_target_directories(&identity)?;
            if !allow_existing_siblings && directory_has_files(&target_working)? {
                return Err(AutomaticRuntimeError::Rejected(
                    "Automatic target storage exists without a valid journal. Refusing to overwrite or redownload it.".to_string(),
                ));
            }
            let original_name = scope
                .canonical_target
                .rsplit('/')
                .next()
                .filter(|name| !name.is_empty())
                .ok_or_else(|| AutomaticRuntimeError::ContractMismatch("grant target has no basename"))?
                .to_string();
            let siblings = bounded_file_names(&target_working, 1024)?;
            let local_name =
                resolve_windows_local_name(&original_name, &identity, &target_working, siblings, WindowsPathLimits::default())?.basename;
            let working_path = self.inner.store.layout().managed_working_file_path(&identity, &local_name)?;
            if working_path.exists() {
                return Err(AutomaticRuntimeError::Rejected(
                    "The target working filename already exists in private storage. Refusing to overwrite it.".to_string(),
                ));
            }
            (original_name, local_name, working_path)
        };

        let lock = client.acquire_lock(grant).await?;
        let locked_result = async {
            self.require_accepting()?;
            if lock.remote_content.state != NativeEditRemoteState::Present {
                return Err(AutomaticRuntimeError::Rejected(
                    "The locked SMB target is missing. A new retained copy was not created.".to_string(),
                ));
            }
            let sha256 = lock.remote_content.sha256.as_ref().ok_or(AutomaticRuntimeError::ContractMismatch(
                "the locked SMB file has no reconciled digest",
            ))?;
            let baseline = ContentDigest::parse(format!("sha256:{sha256}"))?;
            let mut session = TargetSession::new(scope, original_name, local_name, baseline, grant_reference)?;
            session.server_url = Some(server_url);
            session.backend_server_scope = Some(grant.server_scope.clone());
            session.max_companion_concurrent_publications = grant.max_companion_concurrent_publications.max(1);
            let (reservation_id, partial_path, download) = self.download_initial_file(client, &lock, &session).await?;
            Ok((session, reservation_id, partial_path, download))
        }
        .await;
        let (session, reservation_id, partial_path, download) = match locked_result {
            Ok(result) => result,
            Err(error) => {
                if let Err(release_error) = client.release_lock(lock.operation()).await {
                    warn!("Could not release the initial native-edit lock; it will expire: {release_error}");
                }
                return Err(error);
            }
        };

        let mut renamed = false;
        let setup_result: Result<(), AutomaticRuntimeError> = {
            let target_lock = self.target_lock(&identity).await;
            let _target_guard = target_lock.lock().await;
            async {
                crate::native_edit_safety::file_identity::windows::rename_file_write_through(&partial_path, &working_path)?;
                renamed = true;
                self.persist_session_and_commit_reservation(
                    &session,
                    &reservation_id,
                    working_storage_entry_id(&session.identity),
                    download.bytes_written,
                    StorageEntryKind::RetainedWorkingFile { watched: true },
                )
                .await
            }
            .await
        };

        if let Err(error) = client.release_lock(lock.operation()).await {
            warn!("Could not release the initial native-edit lock after download; it will expire: {error}");
        }
        if let Err(error) = setup_result {
            self.release_initial_reservation(&reservation_id).await;
            if renamed {
                warn!(
                    "Could not commit the initial native-edit journal: {}",
                    safe_runtime_error_message(&error)
                );
                return Err(AutomaticRuntimeError::Rejected(
                    "Companion kept the downloaded copy. Restart Companion to recover it before reopening the file.".to_string(),
                ));
            }
            self.clean_up_initial_open(&identity).await;
            return Err(error);
        }

        self.clean_up_initial_open(&identity).await;
        // A picker does not need the SMB edit lock, target network lock, or target open lock.
        self.enable_autostart_if_needed(1);
        drop(network_guard);
        drop(open_guard);
        self.wake_worker();
        self.launch_retained_path(&session, working_path, force_picker, false).await
    }

    #[cfg(windows)]
    async fn download_initial_file(
        &self,
        client: &NativeEditClient,
        lock: &NativeEditLockContext,
        session: &TargetSession,
    ) -> Result<(String, PathBuf, NativeEditDownloadResult), AutomaticRuntimeError> {
        let identity = &session.identity;
        let expected_size = lock
            .remote_content
            .size
            .ok_or_else(|| AutomaticRuntimeError::Rejected("The V1 lock omitted the required remote file size".to_string()))?;
        if expected_size > MAX_CAPTURE_BYTES {
            return Err(AutomaticRuntimeError::Rejected(format!(
                "The SMB file is {expected_size} bytes, which exceeds the automatic capture limit"
            )));
        }
        let free_bytes = available_volume_space(self.inner.store.layout().app_data_directory())?;
        let reservation_id = format!("download-{}", Uuid::new_v4());
        let partial_path = self.inner.store.layout().partial_path(identity, INITIAL_DOWNLOAD_PARTIAL)?;
        if self.inner.store.initial_open_path(identity)?.try_exists()? || partial_path.try_exists()? {
            return Err(AutomaticRuntimeError::Rejected(
                "A previous download still needs recovery. Restart Companion before reopening this file.".to_string(),
            ));
        }
        {
            let mut state = self.inner.state.lock().await;
            state
                .accounting
                .reserve_new_working_copy(&reservation_id, identity.clone(), expected_size, expected_size, free_bytes)
                .map_err(storage_reservation_error)?;
            state.bump_accounting_generation();
            if let Err(error) = state
                .accounting
                .set_reservation_partial_filename(&reservation_id, INITIAL_DOWNLOAD_PARTIAL)
            {
                let _ = state.accounting.release_reservation(&reservation_id);
                state.bump_accounting_generation();
                return Err(error.into());
            }
            state.bump_accounting_generation();
        }
        if let Err(error) = self.inner.store.save_initial_open(session) {
            self.release_initial_reservation(&reservation_id).await;
            return Err(error.into());
        }
        let download_result = self
            .with_lock_heartbeat(client.clone(), lock, async { client.download_to_path(lock, &partial_path).await })
            .await;
        match download_result {
            Ok(result) => Ok((reservation_id, partial_path, result)),
            Err(error) => {
                self.clean_up_initial_open(identity).await;
                self.release_initial_reservation(&reservation_id).await;
                Err(error.into())
            }
        }
    }

    #[cfg(windows)]
    async fn clean_up_initial_open(&self, identity: &TargetIdentity) {
        if let Err(error) = remove_initial_open_files(&self.inner.store, identity).await {
            warn!(
                "Could not clean up the initial native-edit download; startup will check it: {}",
                safe_runtime_error_message(&error)
            );
        }
    }

    #[cfg(windows)]
    async fn release_initial_reservation(&self, reservation_id: &str) {
        let mut state = self.inner.state.lock().await;
        if let Err(error) = state.accounting.release_reservation(reservation_id) {
            warn!("Could not release the initial native-edit download reservation: {error}");
        } else {
            state.bump_accounting_generation();
        }
    }

    #[cfg(windows)]
    async fn launch_retained_path(
        &self,
        session: &TargetSession,
        path: PathBuf,
        force_picker: bool,
        attached: bool,
    ) -> Result<OpenUriOutcome, AutomaticRuntimeError> {
        let extension = Path::new(&session.scope.canonical_target)
            .extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("");
        let app = self
            .inner
            .app
            .as_ref()
            .ok_or_else(|| AutomaticRuntimeError::Rejected("Companion app handle is unavailable.".to_string()))?;
        let selection = crate::commands::open_file::prompt_for_app_selection(app, extension, force_picker)
            .await
            .map_err(AutomaticRuntimeError::Rejected)?;
        let Some(selection) = selection else {
            return Ok(OpenUriOutcome {
                session_id: session.identity.stable_hash().to_string(),
                attached,
                opened: false,
                watching: session.observation == ObservationState::Watching,
                message: "The retained copy is ready, but the application picker was cancelled.".to_string(),
            });
        };
        let target_lock = self.target_lock(&session.identity).await;
        let _target_guard = target_lock.lock().await;
        self.require_accepting()?;
        let current = self
            .load_session(&session.identity)
            .await
            .filter(|current| current.lifecycle == TargetLifecycle::Active && self.working_path(current).as_deref() == Some(path.as_path()))
            .ok_or_else(|| {
                AutomaticRuntimeError::Rejected(
                    "The retained working copy changed while the app picker was open. Reopen the file from Sambee.".to_string(),
                )
            })?;
        crate::commands::open_file::open_in_native_app(app, &path, &selection.executable, selection.handler_id.as_deref())
            .await
            .map_err(|error| {
                AutomaticRuntimeError::Rejected(format!("The native application did not accept the retained copy: {error}"))
            })?;
        Ok(OpenUriOutcome {
            session_id: session.identity.stable_hash().to_string(),
            attached,
            opened: true,
            watching: current.observation == ObservationState::Watching,
            message: if attached {
                "Opened the existing retained working copy without refreshing its bytes.".to_string()
            } else {
                "Opened the V1 automatic working copy. Companion is now watching that exact path.".to_string()
            },
        })
    }
}

pub(super) async fn recover_initial_opens(store: &AutomaticTargetStore) -> InitialOpenRecoveryReport {
    let inventory = store.load_initial_opens();
    let mut report = InitialOpenRecoveryReport {
        issues: inventory.issues,
        failed_identities: BTreeSet::new(),
    };
    for mut session in inventory.sessions {
        if let Err(error) = recover_initial_open(store, &mut session).await {
            report.failed_identities.insert(session.identity.clone());
            warn!(
                "Could not recover an interrupted native-edit download for {}: {}",
                session.identity.stable_hash(),
                safe_runtime_error_message(&error)
            );
        }
    }
    report
}

async fn recover_initial_open(store: &AutomaticTargetStore, session: &mut TargetSession) -> Result<(), AutomaticRuntimeError> {
    let layout = store.layout();
    let journal = layout.target_journal_path(&session.identity)?;
    let path = layout.managed_working_file_path(&session.identity, &session.local_name)?;
    let already_committed_active = if journal.try_exists()? {
        let existing = store.load_from_path(&journal, &session.identity)?;
        existing.lifecycle == TargetLifecycle::Active
    } else {
        false
    };
    if !already_committed_active && path.try_exists()? {
        // The rename follows a verified download, but nothing proves that an
        // uncommitted path still contains those bytes after a restart.
        match observe_working_file(Some(&path)).await {
            Ok(Some(observation)) if session.baseline_digest.as_ref() == Some(&observation.content_digest) => {}
            Ok(Some(_)) => {
                session.stop_watching()?;
                session.record_attention(AttentionReason::RemoteStateUnverified, None, epoch_seconds());
            }
            result => {
                if let Err(error) = result {
                    warn!(
                        "Could not verify an interrupted native-edit working file: {}",
                        safe_runtime_error_message(&error)
                    );
                }
                session.stop_watching()?;
                session.record_attention(AttentionReason::WorkingFileUnreadable, None, epoch_seconds());
            }
        }
        store.save(session)?;
    }
    remove_initial_open_files(store, &session.identity).await
}

async fn remove_initial_open_files(store: &AutomaticTargetStore, identity: &TargetIdentity) -> Result<(), AutomaticRuntimeError> {
    let partial = store.layout().partial_path(identity, INITIAL_DOWNLOAD_PARTIAL)?;
    let journal = store.initial_open_path(identity)?;
    for path in [partial, journal] {
        match tokio::fs::remove_file(path).await {
            Ok(()) => {}
            Err(error) if error.kind() == ErrorKind::NotFound => {}
            Err(error) => return Err(error.into()),
        }
    }
    Ok(())
}

#[cfg(any(windows, test))]
pub(super) fn protected_grant_recovery_is_required(error: &AutomaticRuntimeError) -> bool {
    matches!(error, AutomaticRuntimeError::Credential(_))
}

#[cfg(any(windows, test))]
pub(super) fn decode_native_edit_routing_hints(uri_token: &str) -> Option<NativeEditRoutingHints> {
    const MAX_JWT_PAYLOAD_BYTES: usize = 64 * 1024;
    let mut segments = uri_token.split('.');
    let header = segments.next()?;
    let payload = segments.next()?;
    let signature = segments.next()?;
    if header.is_empty() || payload.is_empty() || signature.is_empty() || segments.next().is_some() || payload.len() > MAX_JWT_PAYLOAD_BYTES
    {
        return None;
    }
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload).ok()?;
    let value: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    if value.get("native_edit") != Some(&serde_json::Value::Bool(true))
        || value.get("contract").and_then(serde_json::Value::as_str) != Some("v1")
    {
        return None;
    }
    let account_id = value.get("uid").and_then(serde_json::Value::as_str)?;
    Uuid::parse_str(account_id).ok()?;
    let destination_revision = value
        .get("destination_revision")
        .and_then(serde_json::Value::as_u64)
        .filter(|revision| *revision > 0)?;
    Some(NativeEditRoutingHints {
        account_id: account_id.to_string(),
        destination_revision: destination_revision.to_string(),
    })
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum RetainedGrantExchangeAction {
    ReuseAttachedGrant,
    ReplaceProtectedGrant,
}

#[cfg(test)]
pub(super) fn retained_grant_exchange_action(attached: bool) -> RetainedGrantExchangeAction {
    if attached {
        RetainedGrantExchangeAction::ReuseAttachedGrant
    } else {
        RetainedGrantExchangeAction::ReplaceProtectedGrant
    }
}

#[cfg(test)]
pub(super) fn orphan_grant_replacement_required(has_exact_session: bool) -> bool {
    !has_exact_session
}

#[cfg(any(windows, test))]
pub(super) fn select_existing_session_for_route(
    sessions: &[TargetSession],
    normalized_server: &str,
    connection_id: &str,
    canonical_target: &str,
    routing_hints: &NativeEditRoutingHints,
) -> Result<Option<TargetSession>, AutomaticRuntimeError> {
    let candidates = sessions
        .iter()
        .filter(|session| {
            session_matches_normalized_server(session, normalized_server)
                && session.scope.connection_id == connection_id
                && session.scope.canonical_target == canonical_target
                && session.scope.account_scope == routing_hints.account_id
                && session.scope.destination_revision == routing_hints.destination_revision
                && matches!(session.lifecycle, TargetLifecycle::Active)
        })
        .cloned()
        .collect::<Vec<_>>();
    if candidates.len() > 1 {
        return Err(AutomaticRuntimeError::Rejected(
            "More than one retained destination revision matches this request. Refusing an ambiguous attached-grant lookup.".to_string(),
        ));
    }
    Ok(candidates.into_iter().next())
}

#[cfg(any(windows, test))]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum RetainedSessionDisposition {
    ReuseExisting,
    OpenDistinctTarget,
}

#[cfg(any(windows, test))]
pub(super) fn retained_session_disposition(
    existing: &TargetSession,
    verified_identity: &TargetIdentity,
    attached: bool,
) -> Result<RetainedSessionDisposition, AutomaticRuntimeError> {
    if &existing.identity == verified_identity {
        return Ok(RetainedSessionDisposition::ReuseExisting);
    }
    if attached {
        return Err(AutomaticRuntimeError::ContractMismatch(
            "attached grant identity does not match the exact protected local session",
        ));
    }
    Ok(RetainedSessionDisposition::OpenDistinctTarget)
}

#[cfg(any(windows, test))]
fn session_matches_normalized_server(session: &TargetSession, normalized_server: &str) -> bool {
    [session.server_url.as_deref(), Some(session.scope.server_scope.as_str())]
        .into_iter()
        .flatten()
        .filter_map(normalize_server_url_for_scope_match)
        .any(|server| server == normalized_server)
}

#[cfg(any(windows, test))]
fn normalize_server_url_for_scope_match(value: &str) -> Option<String> {
    let mut url = url::Url::parse(value).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let path = url.path().trim_end_matches('/').to_string();
    url.set_path(&path);
    Some(url.as_str().trim_end_matches('/').to_string())
}

#[cfg(any(windows, test))]
pub(super) fn canonical_target_from_uri(path: &str) -> Result<String, AutomaticRuntimeError> {
    if path.starts_with("\\\\") || path.chars().any(|character| character.is_control()) {
        return Err(AutomaticRuntimeError::ContractMismatch(
            "URI target is not a safe SMB-relative path",
        ));
    }
    let normalized = path.replace('\\', "/");
    let segments = normalized.trim_matches('/').split('/').collect::<Vec<_>>();
    if segments.is_empty() || segments.iter().any(|segment| segment.is_empty() || matches!(*segment, "." | "..")) {
        return Err(AutomaticRuntimeError::ContractMismatch("URI target is not a canonical SMB path"));
    }
    Ok(segments.join("/"))
}

#[cfg(windows)]
fn bounded_file_names(directory: &Path, limit: usize) -> Result<Vec<String>, AutomaticRuntimeError> {
    let entries = std::fs::read_dir(directory)?;
    let mut names = Vec::new();
    for entry in entries.take(limit + 1) {
        let entry = entry?;
        if names.len() == limit {
            return Err(AutomaticRuntimeError::Rejected(
                "The private target directory contains too many sibling files to resolve a safe basename".to_string(),
            ));
        }
        if let Some(name) = entry.file_name().to_str() {
            names.push(name.to_string());
        }
    }
    Ok(names)
}

#[cfg(windows)]
fn directory_has_files(directory: &Path) -> Result<bool, AutomaticRuntimeError> {
    Ok(std::fs::read_dir(directory)?.flatten().take(1).next().is_some())
}
