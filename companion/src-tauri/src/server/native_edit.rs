//! Companion localhost V1 native-edit status and recovery API.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{FromRef, Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use tauri::{AppHandle, Manager};
use time::format_description::well_known::Rfc3339;
use time::OffsetDateTime;
use tokio::fs::File;
use tokio_util::io::ReaderStream;
use url::Url;
use uuid::Uuid;

use super::pairing::PairingState;
use super::{auth, AppState, DownloadIntent, DownloadIntentTarget};
use crate::http_client::SambeeHttpClientStore;
use crate::sync::automatic::{AttentionReason, ObservationState, SyncPhase, TargetLifecycle};
use crate::sync::runtime::{
    AutomaticApplicationUse, AutomaticLocalSafety, AutomaticNativeEditRuntime, AutomaticRuntimeError, AutomaticRuntimeScope,
    AutomaticSessionControl, AutomaticSessionHealth, AutomaticSessionView, AutomaticStorageSummary, BulkRemovalOutcome,
    BulkRemovalOutcomeStatus, BulkRemovalScope,
};
use crate::sync::status_projection::{
    project_overall_status, project_session_info, session_requires_sync, ProjectedActionId, ProjectedOverallStatus, ProjectedSessionHealth,
    ProjectedSessionState,
};

const CONTRACT_VERSION: u32 = 1;
const AUTH_ME_PATH: &str = "/api/auth/me";
const CONTRACT_PATH: &str = "/api/companion/native-edit/v1/contract";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
const STATUS_FRESHNESS: Duration = Duration::from_secs(30);
const HEALTH_FRESHNESS: Duration = Duration::from_secs(15);
const PASSIVE_HEALTH_REFRESH_AFTER: Duration = Duration::from_secs(8);
const STATUS_ACCOUNTING_REFRESH_MAX_AGE: Duration = Duration::from_secs(5);
const NATIVE_EDIT_DOWNLOAD_INTENT_TTL: Duration = Duration::from_secs(30);
const MAX_DOWNLOAD_INTENTS: usize = 1024;
const MAX_CURRENT_SESSIONS: usize = 64;
const MAX_RECENT_SESSIONS: usize = 32;
const MAX_JSON_BYTES: usize = 64 * 1024;

type RuntimeFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
pub enum NativeEditPlatform {
    Windows,
    Macos,
    Linux,
    Unsupported,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditConnectionState {
    Connected,
    UpdateRequired,
    Unavailable,
}

pub type NativeEditSessionState = ProjectedSessionState;
pub type NativeEditOverallStatus = ProjectedOverallStatus;
pub type NativeEditActionId = ProjectedActionId;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditObservationState {
    Watching,
    NotWatching,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditSyncPhase {
    Idle,
    Capturing,
    Publishing,
    Waiting,
    NeedsAttention,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditLocalSafety {
    VerifiedSafe,
    Unverified,
    Unavailable,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case", tag = "state")]
pub enum NativeEditAppUse {
    Checking,
    InUse { names: Vec<String> },
    None,
    Unavailable,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditStorageActionId {
    RemoveStoppedLocalCopies,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditAction {
    pub id: NativeEditActionId,
    pub safe: bool,
    pub confirmation_required: bool,
    pub requires_explicit_discard_confirmation: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditStorageAction {
    pub id: NativeEditStorageActionId,
    pub safe: bool,
    pub confirmation_required: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditSession {
    pub session_id: String,
    pub connection_id: String,
    pub original_name: String,
    pub local_name: String,
    pub local_name_adjusted: bool,
    pub local_name_reason: Option<String>,
    pub state: NativeEditSessionState,
    pub observation_state: NativeEditObservationState,
    pub sync_phase: NativeEditSyncPhase,
    pub reason_code: String,
    pub reason: String,
    pub state_changed_at: String,
    pub local_safety: NativeEditLocalSafety,
    pub app_use: String,
    pub app_names: Vec<String>,
    pub size_bytes: Option<u64>,
    pub reclaimable_bytes: Option<u64>,
    pub discard_reclaimable_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub discard_version: Option<String>,
    pub conflict_copy_confirmed: bool,
    pub confirmed_conflict_copy_path: Option<String>,
    pub actions: Vec<NativeEditAction>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditConnectionStatus {
    pub state: NativeEditConnectionState,
    pub reason_code: String,
    pub reason: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditCapabilityStatus {
    pub automatic_sync: bool,
    pub platform: NativeEditPlatform,
    pub server_contract_version: Option<u32>,
    pub companion_contract_version: Option<u32>,
    pub reason_code: String,
    pub reason: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditStorageStatus {
    pub used_bytes: Option<u64>,
    pub budget_bytes: Option<u64>,
    pub siblings_bytes: u64,
    pub reclaimable_bytes: u64,
    pub retained_copies: Vec<NativeEditSession>,
    pub actions: Vec<NativeEditStorageAction>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditStatus {
    pub contract_version: u32,
    pub account_id: String,
    pub server_url: String,
    pub generated_at: String,
    pub fresh_until: String,
    pub overall_status: NativeEditOverallStatus,
    pub pending_sync_count: usize,
    pub connection: NativeEditConnectionStatus,
    pub capability: NativeEditCapabilityStatus,
    pub sessions: Vec<NativeEditSession>,
    pub recent_sessions: Vec<NativeEditSession>,
    pub storage: Option<NativeEditStorageStatus>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditActionResult {
    pub accepted: bool,
    pub message: Option<String>,
    pub smb_result_path: Option<String>,
    pub status: Option<NativeEditStatus>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditStorageOutcomeResult {
    Removed,
    Kept,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditStorageOutcome {
    pub session_id: String,
    pub original_name: String,
    pub result: NativeEditStorageOutcomeResult,
    pub reason_code: Option<String>,
    pub reason: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditStorageActionResult {
    pub accepted: bool,
    pub message: Option<String>,
    pub outcomes: Vec<NativeEditStorageOutcome>,
    pub status: Option<NativeEditStatus>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct NativeEditDownloadIntentResponse {
    pub url: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct VerifiedNativeEditScope {
    account_id: String,
    server_url: String,
    browser_origin: String,
}

impl VerifiedNativeEditScope {
    fn runtime_scope(&self) -> AutomaticRuntimeScope {
        AutomaticRuntimeScope {
            account_id: self.account_id.clone(),
            server_scope: self.server_url.clone(),
        }
    }
}

pub(crate) struct SensitiveBearer(String);

#[derive(Clone)]
struct MutationOutcome {
    smb_result_path: Option<String>,
}

enum RuntimeMutation<'a> {
    StopWatching,
    ResumeWatching,
    ResumeEditingSession,
    RecoverEditingAuthorization(&'a SensitiveBearer),
    RetrySync,
    CheckPublicationStatus,
    KeepLocalCopyOnly(String),
    SaveAsCopy,
    DiscardLocalEdits { version: &'a str, confirmed_without_copy: bool },
    RemoveLocalCopy,
}

trait NativeEditRuntimePort: Send + Sync {
    fn inventory<'a>(&'a self, scope: &'a AutomaticRuntimeScope) -> RuntimeFuture<'a, Vec<AutomaticSessionView>>;
    fn control<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_id: &'a str,
    ) -> RuntimeFuture<'a, Result<AutomaticSessionControl, String>>;
    fn health<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_ids: &'a [String],
        check_application_use: bool,
    ) -> RuntimeFuture<'a, BTreeMap<String, AutomaticSessionHealth>>;
    fn snapshot_path<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_id: &'a str,
        snapshot_id: &'a str,
    ) -> RuntimeFuture<'a, Result<PathBuf, String>>;
    fn storage_summary<'a>(&'a self) -> RuntimeFuture<'a, AutomaticStorageSummary>;
    fn refresh_working_accounting_if_stale<'a>(&'a self, max_age: Duration) -> RuntimeFuture<'a, ()>;
    fn remove_stopped_local_copies<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
    ) -> RuntimeFuture<'a, Result<Vec<BulkRemovalOutcome>, String>>;
    fn mutate<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_id: &'a str,
        mutation: RuntimeMutation<'a>,
    ) -> RuntimeFuture<'a, Result<MutationOutcome, String>>;
}

struct AutomaticRuntimePort {
    runtime: AutomaticNativeEditRuntime,
}

impl NativeEditRuntimePort for AutomaticRuntimePort {
    fn inventory<'a>(&'a self, scope: &'a AutomaticRuntimeScope) -> RuntimeFuture<'a, Vec<AutomaticSessionView>> {
        Box::pin(self.runtime.session_inventory(scope))
    }

    fn control<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_id: &'a str,
    ) -> RuntimeFuture<'a, Result<AutomaticSessionControl, String>> {
        Box::pin(async move { self.runtime.session_control(scope, session_id).await.map_err(safe_runtime_error) })
    }

    fn health<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_ids: &'a [String],
        check_application_use: bool,
    ) -> RuntimeFuture<'a, BTreeMap<String, AutomaticSessionHealth>> {
        Box::pin(self.runtime.session_health(scope, session_ids, check_application_use))
    }

    fn snapshot_path<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_id: &'a str,
        snapshot_id: &'a str,
    ) -> RuntimeFuture<'a, Result<PathBuf, String>> {
        Box::pin(async move {
            self.runtime
                .snapshot_path(scope, session_id, snapshot_id)
                .await
                .map_err(safe_runtime_error)
        })
    }

    fn storage_summary<'a>(&'a self) -> RuntimeFuture<'a, AutomaticStorageSummary> {
        Box::pin(self.runtime.storage_summary())
    }

    fn refresh_working_accounting_if_stale<'a>(&'a self, max_age: Duration) -> RuntimeFuture<'a, ()> {
        Box::pin(self.runtime.refresh_working_accounting_if_stale(max_age))
    }

    fn remove_stopped_local_copies<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
    ) -> RuntimeFuture<'a, Result<Vec<BulkRemovalOutcome>, String>> {
        Box::pin(async move {
            self.runtime
                .remove_stopped_local_copies(BulkRemovalScope::AccountServer(scope))
                .await
                .map_err(safe_runtime_error)
        })
    }

    fn mutate<'a>(
        &'a self,
        scope: &'a AutomaticRuntimeScope,
        session_id: &'a str,
        mutation: RuntimeMutation<'a>,
    ) -> RuntimeFuture<'a, Result<MutationOutcome, String>> {
        Box::pin(async move {
            use crate::sync::automatic::ResumeWatchingProof;

            let result: Result<MutationOutcome, AutomaticRuntimeError> = async {
                match mutation {
                    RuntimeMutation::StopWatching => self.runtime.stop_watching(scope, session_id).await?,
                    RuntimeMutation::ResumeWatching => {
                        self.runtime
                            .resume_watching(scope, session_id, ResumeWatchingProof::LocalRescan)
                            .await?
                    }
                    RuntimeMutation::ResumeEditingSession => self.runtime.resume_editing_session(scope, session_id).await?,
                    RuntimeMutation::RecoverEditingAuthorization(bearer) => {
                        self.runtime.recover_editing_authorization(scope, session_id, &bearer.0).await?
                    }
                    RuntimeMutation::RetrySync => self.runtime.retry_sync(scope, session_id).await?,
                    RuntimeMutation::CheckPublicationStatus => self.runtime.check_receipt(scope, session_id).await?,
                    RuntimeMutation::KeepLocalCopyOnly(save_id) => self.runtime.keep_local_only(scope, session_id, &save_id).await?,
                    RuntimeMutation::SaveAsCopy => {
                        #[cfg(windows)]
                        {
                            let result = self.runtime.save_as_copy(scope, session_id).await?;
                            return Ok(MutationOutcome {
                                smb_result_path: Some(result.destination_path),
                            });
                        }
                        #[cfg(not(windows))]
                        {
                            return Err(AutomaticRuntimeError::UnsupportedPlatform);
                        }
                    }
                    RuntimeMutation::DiscardLocalEdits {
                        version,
                        confirmed_without_copy,
                    } => {
                        self.runtime
                            .discard_local_edits(scope, session_id, version, confirmed_without_copy)
                            .await?;
                    }
                    RuntimeMutation::RemoveLocalCopy => self.runtime.remove_local_copy(scope, session_id, true).await?,
                }
                Ok(MutationOutcome { smb_result_path: None })
            }
            .await;
            result.map_err(safe_runtime_error)
        })
    }
}

fn safe_runtime_error(error: AutomaticRuntimeError) -> String {
    match error {
        AutomaticRuntimeError::Rejected(message) => message,
        AutomaticRuntimeError::UnsupportedPlatform => "This native-edit action is available only on Windows.".to_string(),
        AutomaticRuntimeError::ShuttingDown => "Companion is shutting down. Retry after it restarts.".to_string(),
        AutomaticRuntimeError::ContractMismatch(_) => "The automatic native-edit contract is incompatible.".to_string(),
        AutomaticRuntimeError::Domain(_) => "The local edit session cannot safely perform this action.".to_string(),
        AutomaticRuntimeError::Client(_) => "Sambee could not complete the native-edit request. Retry the action.".to_string(),
        AutomaticRuntimeError::Credential(_) => "Companion could not recover the protected edit authorization.".to_string(),
        AutomaticRuntimeError::Capture(_) => "Companion could not verify the protected local snapshot.".to_string(),
        #[cfg(any(windows, test))]
        AutomaticRuntimeError::SafeRemoval(_) => "Companion could not safely remove the retained local copy.".to_string(),
        AutomaticRuntimeError::Io(_) => "Companion could not safely access private local storage.".to_string(),
        AutomaticRuntimeError::InvalidJournal => "Companion found invalid native-edit local state.".to_string(),
    }
}

#[derive(Clone, Debug)]
struct CachedHealth {
    checked_at: Instant,
    app_use_checked_at: Option<Instant>,
    health: AutomaticSessionHealth,
}

#[derive(Default)]
struct HealthCache {
    entries: BTreeMap<String, CachedHealth>,
    pending: BTreeSet<String>,
    pending_app_use: BTreeSet<String>,
}

#[derive(Clone)]
struct StatusHealth {
    local_safety: NativeEditLocalSafety,
    app_use: NativeEditAppUse,
    discard_review: Option<crate::sync::automatic::DiscardReview>,
}

/// Reusable native-edit status and recovery service used by the localhost API.
#[derive(Clone)]
pub struct NativeEditStatusService {
    http_clients: SambeeHttpClientStore,
    runtime: Option<Arc<dyn NativeEditRuntimePort>>,
    health_cache: Arc<Mutex<HealthCache>>,
}

impl std::fmt::Debug for NativeEditStatusService {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("NativeEditStatusService")
            .field("runtime_available", &self.runtime.is_some())
            .finish_non_exhaustive()
    }
}

impl NativeEditStatusService {
    pub fn from_app(app: &AppHandle) -> Self {
        let http_clients = app
            .try_state::<SambeeHttpClientStore>()
            .map(|state| state.inner().clone())
            .unwrap_or_default();
        let runtime = app.try_state::<AutomaticNativeEditRuntime>().map(|state| {
            Arc::new(AutomaticRuntimePort {
                runtime: state.inner().clone(),
            }) as Arc<dyn NativeEditRuntimePort>
        });
        Self {
            http_clients,
            runtime,
            health_cache: Arc::new(Mutex::new(HealthCache::default())),
        }
    }

    #[cfg(test)]
    fn for_test(http_clients: SambeeHttpClientStore, runtime: Option<Arc<dyn NativeEditRuntimePort>>) -> Self {
        Self {
            http_clients,
            runtime,
            health_cache: Arc::new(Mutex::new(HealthCache::default())),
        }
    }

    pub(crate) async fn authorize_scope(
        &self,
        headers: &HeaderMap,
        account_id: &str,
        server_url: &str,
    ) -> Result<(VerifiedNativeEditScope, SensitiveBearer), NativeEditApiError> {
        let browser_origin = headers
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
            .and_then(auth::normalize_browser_origin)
            .ok_or_else(NativeEditApiError::invalid_origin)?;
        let raw_origin = headers
            .get(header::ORIGIN)
            .and_then(|value| value.to_str().ok())
            .unwrap_or_default();
        if raw_origin != browser_origin {
            return Err(NativeEditApiError::invalid_origin());
        }

        let server_url = normalize_server_url(server_url)?;
        let server_origin = Url::parse(&server_url)
            .map_err(|_| NativeEditApiError::invalid_server_scope())?
            .origin()
            .ascii_serialization();
        if server_origin != browser_origin {
            return Err(NativeEditApiError::scope_origin_mismatch());
        }
        Uuid::parse_str(account_id).map_err(|_| NativeEditApiError::invalid_account())?;

        let token = bearer_token(headers)?;
        let bearer = SensitiveBearer(token.to_string());

        let scope = VerifiedNativeEditScope {
            account_id: account_id.to_string(),
            server_url: server_url.clone(),
            browser_origin,
        };
        self.verify_account(&scope, &bearer).await?;
        Ok((scope, bearer))
    }

    async fn verify_account(&self, scope: &VerifiedNativeEditScope, bearer: &SensitiveBearer) -> Result<(), NativeEditApiError> {
        let url = scoped_endpoint(&scope.server_url, AUTH_ME_PATH)?;
        let response = self
            .sambee_get(&scope.server_url, url, bearer)
            .await
            .map_err(|_| NativeEditApiError::bearer_unverified())?;
        if response.status().is_redirection() || !response.status().is_success() {
            return Err(NativeEditApiError::bearer_unverified());
        }
        let account: AuthMeResponse = read_bounded_json(response)
            .await
            .map_err(|_| NativeEditApiError::bearer_unverified())?;
        if account.id != scope.account_id {
            return Err(NativeEditApiError::account_mismatch());
        }
        Ok(())
    }

    async fn sambee_get(&self, normalized_server: &str, url: Url, bearer: &SensitiveBearer) -> Result<reqwest::Response, String> {
        let client = self
            .http_clients
            .client_for_server_no_redirects(normalized_server)
            .map_err(|_| "The scoped Sambee HTTP client is unavailable.".to_string())?;
        client
            .get(url)
            .bearer_auth(&bearer.0)
            .header(header::ACCEPT, "application/json")
            .timeout(REQUEST_TIMEOUT)
            .send()
            .await
            .map_err(|_| "The scoped Sambee request failed.".to_string())
    }

    pub async fn status(&self, scope: &VerifiedNativeEditScope, bearer: &SensitiveBearer) -> Result<NativeEditStatus, NativeEditApiError> {
        self.status_with_options(scope, bearer, false).await
    }

    pub async fn status_with_options(
        &self,
        scope: &VerifiedNativeEditScope,
        bearer: &SensitiveBearer,
        include_app_use: bool,
    ) -> Result<NativeEditStatus, NativeEditApiError> {
        let contract = self.probe_contract(scope, bearer).await;
        if let Some(runtime) = &self.runtime {
            runtime.refresh_working_accounting_if_stale(STATUS_ACCOUNTING_REFRESH_MAX_AGE).await;
        }
        let inventory = if let Some(runtime) = &self.runtime {
            runtime.inventory(&scope.runtime_scope()).await
        } else {
            Vec::new()
        };
        let mut inventory = inventory
            .into_iter()
            .filter(|session| valid_basename(&session.original_name) && valid_basename(&session.local_name))
            .filter(|session| normalize_server_url(&session.server_url).is_ok_and(|stored| stored == scope.server_url))
            .collect::<Vec<_>>();
        inventory.sort_by(|left, right| {
            right
                .state_changed_at_epoch_seconds
                .cmp(&left.state_changed_at_epoch_seconds)
                .then_with(|| left.session_id.cmp(&right.session_id))
        });

        let (all_active, removed): (Vec<_>, Vec<_>) = inventory
            .into_iter()
            .partition(|session| !matches!(session.lifecycle, TargetLifecycle::Removed { .. }));
        // Compute aggregate toolbar status across ALL active sessions before list truncation
        // so older attention items past session #64 are never hidden. Never leak device-global
        // recovery or migration counts into one account's scoped browser status.
        let overall_status = project_overall_status(&all_active, 0, 0);

        let mut recent = removed;
        recent.truncate(MAX_RECENT_SESSIONS);

        let mut health = BTreeMap::new();
        for chunk in all_active.chunks(MAX_CURRENT_SESSIONS) {
            health.extend(
                self.schedule_health(scope, chunk.iter().map(|session| &session.session_id), include_app_use)
                    .await,
            );
        }
        let mut controls = BTreeMap::new();
        if let Some(runtime) = &self.runtime {
            for session in &all_active {
                if let Ok(control) = runtime.control(&scope.runtime_scope(), &session.session_id).await {
                    controls.insert(session.session_id.clone(), control);
                }
            }
        }

        let default_control = AutomaticSessionControl::default();
        let pending_sync_count = all_active
            .iter()
            .filter(|session| {
                let control = controls.get(&session.session_id).unwrap_or(&default_control);
                session_requires_sync(session, control)
            })
            .count();

        let all_projected_active = all_active
            .iter()
            .filter_map(|session| {
                let control = controls.get(&session.session_id).cloned().unwrap_or_default();
                let health = health.get(&session.session_id).cloned().unwrap_or_else(StatusHealth::checking);
                project_session(session, &control, &health).ok()
            })
            .collect::<Vec<_>>();
        let sessions = all_projected_active.iter().take(MAX_CURRENT_SESSIONS).cloned().collect::<Vec<_>>();
        let recent_sessions = recent
            .iter()
            .filter_map(|session| {
                let control = AutomaticSessionControl::default();
                project_session(session, &control, &StatusHealth::unavailable()).ok()
            })
            .collect::<Vec<_>>();

        let platform = current_platform();
        let runtime_available = self.runtime.is_some();
        let capability_reason = capability_reason(&contract, platform, runtime_available);
        let automatic_sync = contract.supported
            && contract.receipt_lookup_enabled
            && contract.new_publications_enabled
            && contract.companion_version_supported == Some(true)
            && platform == NativeEditPlatform::Windows
            && runtime_available
            && contract.server_contract_version == Some(CONTRACT_VERSION);

        let reclaimable_bytes: u64 = all_projected_active.iter().filter_map(|session| session.reclaimable_bytes).sum();

        let storage = if let Some(runtime) = &self.runtime {
            let summary = runtime.storage_summary().await;
            Some(NativeEditStorageStatus {
                used_bytes: Some(summary.total_charged),
                budget_bytes: summary.budget_bytes,
                siblings_bytes: summary.siblings,
                reclaimable_bytes,
                retained_copies: all_projected_active,
                actions: vec![NativeEditStorageAction {
                    id: NativeEditStorageActionId::RemoveStoppedLocalCopies,
                    safe: true,
                    confirmation_required: true,
                }],
            })
        } else {
            None
        };

        let now = OffsetDateTime::now_utc();
        Ok(NativeEditStatus {
            contract_version: CONTRACT_VERSION,
            account_id: scope.account_id.clone(),
            server_url: scope.server_url.clone(),
            generated_at: format_time(now),
            fresh_until: format_time(now + time::Duration::try_from(STATUS_FRESHNESS).unwrap_or(time::Duration::seconds(30))),
            overall_status,
            pending_sync_count,
            connection: contract.connection_status(),
            capability: NativeEditCapabilityStatus {
                automatic_sync,
                platform,
                server_contract_version: contract.server_contract_version,
                companion_contract_version: Some(CONTRACT_VERSION),
                reason_code: capability_reason.0.to_string(),
                reason: capability_reason.1,
            },
            sessions,
            recent_sessions,
            storage,
        })
    }

    async fn probe_contract(&self, scope: &VerifiedNativeEditScope, bearer: &SensitiveBearer) -> ContractAssessment {
        let Ok(url) = scoped_endpoint(&scope.server_url, CONTRACT_PATH) else {
            return ContractAssessment::invalid("server_contract_invalid", "The native-edit contract URL is invalid.");
        };
        let Ok(response) = self.sambee_get(&scope.server_url, url, bearer).await else {
            return ContractAssessment::invalid(
                "server_contract_unavailable",
                "The Sambee native-edit contract could not be verified. Recovery remains available.",
            );
        };
        if response.status().is_redirection() {
            return ContractAssessment::invalid(
                "server_contract_redirected",
                "The Sambee native-edit contract rejected a redirect. Recovery remains available.",
            );
        }
        if !response.status().is_success() {
            let (code, message) = if response.status() == StatusCode::NOT_FOUND || response.status() == StatusCode::METHOD_NOT_ALLOWED {
                (
                    "companion_server_update_required",
                    "This Sambee server does not provide the V1 native-edit status contract. Update Sambee to enable automatic editing.",
                )
            } else {
                (
                    "server_contract_unavailable",
                    "The Sambee native-edit contract is unavailable. Recovery remains available.",
                )
            };
            return ContractAssessment::invalid(code, message);
        }
        let Ok(contract) = read_bounded_json::<ContractResponse>(response).await else {
            return ContractAssessment::invalid(
                "server_contract_invalid",
                "The Sambee native-edit contract response is malformed. Automatic editing is disabled.",
            );
        };
        if contract.contract_version != "v1" {
            return ContractAssessment::invalid(
                "server_contract_unsupported",
                "This Sambee server requires another native-edit contract. Update Companion or Sambee.",
            );
        }
        ContractAssessment {
            server_contract_version: Some(CONTRACT_VERSION),
            supported: contract.supported,
            new_publications_enabled: contract.new_publications_enabled,
            receipt_lookup_enabled: contract.receipt_lookup_enabled,
            companion_version_supported: Some(version_at_least(env!("CARGO_PKG_VERSION"), &contract._minimum_companion_version)),
            code: if contract.supported {
                "supported"
            } else {
                "server_contract_unsupported"
            },
            message: if contract.supported {
                "The Sambee V1 native-edit contract is available."
            } else {
                "Sambee does not support automatic native editing on this server."
            },
        }
    }

    async fn schedule_health<'a, I>(
        &self,
        scope: &VerifiedNativeEditScope,
        session_ids: I,
        include_app_use: bool,
    ) -> BTreeMap<String, StatusHealth>
    where
        I: IntoIterator<Item = &'a String>,
    {
        let session_ids = session_ids.into_iter().take(MAX_CURRENT_SESSIONS).cloned().collect::<Vec<_>>();
        let Some(runtime) = &self.runtime else {
            return session_ids
                .into_iter()
                .map(|session_id| (session_id, StatusHealth::unavailable()))
                .collect();
        };

        let mut result = BTreeMap::new();
        let mut passive_query_ids = Vec::new();
        let mut app_use_query_ids = Vec::new();
        {
            let mut cache = self.health_cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            for session_id in session_ids {
                let key = health_key(scope, &session_id);
                let cached = cache.entries.get(&key).cloned();
                let fresh_safety = cached.as_ref().filter(|entry| entry.checked_at.elapsed() < HEALTH_FRESHNESS);
                let fresh_app_use = cached.as_ref().filter(|entry| {
                    entry
                        .app_use_checked_at
                        .is_some_and(|checked_at| checked_at.elapsed() < HEALTH_FRESHNESS)
                });
                let app_use_pending = cache.pending_app_use.contains(&key);

                // Start the passive check while the cached safety result is still valid.
                if !include_app_use
                    && !app_use_pending
                    && cached
                        .as_ref()
                        .is_none_or(|entry| entry.checked_at.elapsed() >= PASSIVE_HEALTH_REFRESH_AFTER)
                    && cache.pending.insert(key.clone())
                {
                    passive_query_ids.push(session_id.clone());
                }
                let local_safety =
                    fresh_safety.map_or(NativeEditLocalSafety::Unverified, |entry| status_health(&entry.health).local_safety);

                let app_use = if include_app_use {
                    if let Some(entry) = fresh_app_use {
                        status_health(&entry.health).app_use
                    } else {
                        if cache.pending_app_use.insert(key.clone()) {
                            app_use_query_ids.push(session_id.clone());
                        }
                        NativeEditAppUse::Checking
                    }
                } else if app_use_pending {
                    NativeEditAppUse::Checking
                } else if let Some(entry) = fresh_app_use {
                    status_health(&entry.health).app_use
                } else {
                    NativeEditAppUse::Unavailable
                };

                let discard_review = fresh_safety.and_then(|entry| entry.health.discard_review.clone());
                result.insert(
                    session_id,
                    StatusHealth {
                        local_safety,
                        app_use,
                        discard_review,
                    },
                );
            }
        }

        if !passive_query_ids.is_empty() {
            let runtime = Arc::clone(runtime);
            let cache = Arc::clone(&self.health_cache);
            let scope = scope.clone();
            tokio::spawn(async move {
                let runtime_scope = scope.runtime_scope();
                let health = runtime.health(&runtime_scope, &passive_query_ids, false).await;
                let mut cache = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let now = Instant::now();
                for session_id in passive_query_ids {
                    let key = health_key(&scope, &session_id);
                    if !cache.pending.remove(&key) || cache.pending_app_use.contains(&key) {
                        continue;
                    }
                    let existing = cache.entries.get(&key).cloned();
                    let mut value = health.get(&session_id).cloned().unwrap_or(AutomaticSessionHealth {
                        local_safety: AutomaticLocalSafety::Unavailable,
                        app_use: AutomaticApplicationUse::Unavailable,
                        discard_review: None,
                    });
                    // Passive polling never invokes Restart Manager, but keeps a
                    // still-fresh dialog-open app-use result intact.
                    let existing_app_use = existing.as_ref().filter(|entry| {
                        entry
                            .app_use_checked_at
                            .is_some_and(|checked_at| checked_at.elapsed() < HEALTH_FRESHNESS)
                    });
                    let app_use_checked_at = if let Some(previous) = existing_app_use {
                        value.app_use = previous.health.app_use.clone();
                        previous.app_use_checked_at
                    } else {
                        value.app_use = AutomaticApplicationUse::Unavailable;
                        None
                    };
                    cache.entries.insert(
                        key,
                        CachedHealth {
                            checked_at: now,
                            app_use_checked_at,
                            health: value,
                        },
                    );
                }
            });
        }

        if !app_use_query_ids.is_empty() {
            let runtime = Arc::clone(runtime);
            let cache = Arc::clone(&self.health_cache);
            let scope = scope.clone();
            tokio::spawn(async move {
                let runtime_scope = scope.runtime_scope();
                let health = runtime.health(&runtime_scope, &app_use_query_ids, true).await;
                let mut cache = cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let now = Instant::now();
                for session_id in app_use_query_ids {
                    let key = health_key(&scope, &session_id);
                    cache.pending_app_use.remove(&key);
                    cache.pending.remove(&key);
                    let value = sanitize_runtime_health(health.get(&session_id).cloned().unwrap_or(AutomaticSessionHealth {
                        local_safety: AutomaticLocalSafety::Unavailable,
                        app_use: AutomaticApplicationUse::Unavailable,
                        discard_review: None,
                    }));
                    cache.entries.insert(
                        key,
                        CachedHealth {
                            checked_at: now,
                            app_use_checked_at: Some(now),
                            health: value,
                        },
                    );
                }
            });
        }
        result
    }

    fn invalidate_health_cache(&self, scope: &VerifiedNativeEditScope, session_id: &str) {
        let key = health_key(scope, session_id);
        let mut cache = self.health_cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        cache.entries.remove(&key);
        cache.pending.remove(&key);
        cache.pending_app_use.remove(&key);
    }

    pub async fn perform_action(
        &self,
        scope: &VerifiedNativeEditScope,
        bearer: &SensitiveBearer,
        session_id: &str,
        action: NativeEditActionId,
        discard_confirmation: Option<(&str, bool)>,
    ) -> Result<NativeEditActionResult, NativeEditApiError> {
        if !valid_session_id(session_id) {
            return Err(NativeEditApiError::invalid_session());
        }
        let runtime = self.runtime.as_ref().ok_or_else(NativeEditApiError::runtime_unavailable)?;
        let runtime_scope = scope.runtime_scope();
        let view = runtime
            .inventory(&runtime_scope)
            .await
            .into_iter()
            .find(|session| session.session_id == session_id)
            .ok_or_else(NativeEditApiError::session_not_found)?;
        require_session_server(scope, &view)?;
        let control = runtime
            .control(&runtime_scope, session_id)
            .await
            .map_err(|_| NativeEditApiError::action_rejected("The session state could not be safely inspected."))?;
        let cached_health = {
            let key = health_key(scope, session_id);
            self.health_cache
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .entries
                .get(&key)
                .filter(|entry| entry.checked_at.elapsed() < HEALTH_FRESHNESS)
                .map(|entry| status_health(&entry.health))
        };
        let health = match cached_health {
            Some(health) => health,
            None if matches!(action, NativeEditActionId::RemoveLocalCopy | NativeEditActionId::DiscardLocalEdits) => {
                let fresh = runtime.health(&runtime_scope, &[session_id.to_string()], false).await;
                let value = sanitize_runtime_health(fresh.get(session_id).cloned().unwrap_or(AutomaticSessionHealth {
                    local_safety: AutomaticLocalSafety::Unavailable,
                    app_use: AutomaticApplicationUse::Unavailable,
                    discard_review: None,
                }));
                let status_value = status_health(&value);
                let mut cache = self.health_cache.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                let key = health_key(scope, session_id);
                cache.entries.insert(
                    key,
                    CachedHealth {
                        checked_at: Instant::now(),
                        app_use_checked_at: None,
                        health: value,
                    },
                );
                status_value
            }
            None => StatusHealth::checking(),
        };
        let offered = build_session_actions(&view, &control, &health);
        if !offered.iter().any(|candidate| candidate.id == action) {
            return Err(NativeEditApiError::action_rejected(
                "This action is not safe for the current native-edit session state.",
            ));
        }

        let mutation = match action {
            NativeEditActionId::StopWatching => RuntimeMutation::StopWatching,
            NativeEditActionId::ResumeWatching => RuntimeMutation::ResumeWatching,
            NativeEditActionId::RetrySync => RuntimeMutation::RetrySync,
            NativeEditActionId::CheckPublicationStatus => RuntimeMutation::CheckPublicationStatus,
            NativeEditActionId::KeepLocalCopyOnly => {
                let Some(save_id) = control.uncertain_save_id.clone() else {
                    return Err(NativeEditApiError::action_rejected(
                        "There is no uncertain publication to keep local-only.",
                    ));
                };
                RuntimeMutation::KeepLocalCopyOnly(save_id)
            }
            NativeEditActionId::SaveAsCopy => RuntimeMutation::SaveAsCopy,
            NativeEditActionId::DiscardLocalEdits => {
                let (version, confirmed_without_copy) = discard_confirmation.ok_or_else(|| {
                    NativeEditApiError::action_rejected(
                        "Refresh the status in Background Sync and confirm the local version before discarding it.",
                    )
                })?;
                RuntimeMutation::DiscardLocalEdits {
                    version,
                    confirmed_without_copy,
                }
            }
            NativeEditActionId::ResumeEditingSession if view.needs_attention == Some(AttentionReason::AuthorizationRecoveryRequired) => {
                RuntimeMutation::RecoverEditingAuthorization(bearer)
            }
            NativeEditActionId::ResumeEditingSession => RuntimeMutation::ResumeEditingSession,
            NativeEditActionId::RemoveLocalCopy => RuntimeMutation::RemoveLocalCopy,
            NativeEditActionId::DownloadEditedCopy => {
                return Err(NativeEditApiError::action_rejected(
                    "Use the native-edit download endpoint to export the protected copy.",
                ));
            }
        };
        let outcome = runtime.mutate(&runtime_scope, session_id, mutation).await;
        self.invalidate_health_cache(scope, session_id);
        let outcome = outcome.map_err(NativeEditApiError::action_rejected)?;
        let status = self.status(scope, bearer).await.ok();
        Ok(NativeEditActionResult {
            accepted: true,
            message: Some(action_message(action).to_string()),
            smb_result_path: outcome.smb_result_path,
            status,
        })
    }

    pub async fn create_download_intent(
        &self,
        pairing: &PairingState,
        scope: &VerifiedNativeEditScope,
        session_id: &str,
    ) -> Result<NativeEditDownloadIntentResponse, NativeEditApiError> {
        if !valid_session_id(session_id) {
            return Err(NativeEditApiError::invalid_session());
        }
        let runtime = self.runtime.as_ref().ok_or_else(NativeEditApiError::runtime_unavailable)?;
        let runtime_scope = scope.runtime_scope();
        let view = runtime
            .inventory(&runtime_scope)
            .await
            .into_iter()
            .find(|session| session.session_id == session_id)
            .ok_or_else(NativeEditApiError::session_not_found)?;
        require_session_server(scope, &view)?;
        if view.lifecycle != TargetLifecycle::Active {
            return Err(NativeEditApiError::snapshot_unavailable());
        }
        if !valid_basename(&view.original_name) {
            return Err(NativeEditApiError::invalid_session());
        }
        let control = runtime
            .control(&runtime_scope, session_id)
            .await
            .map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        let snapshot_id = control.download_snapshot_id.ok_or_else(NativeEditApiError::snapshot_unavailable)?;
        let path = runtime
            .snapshot_path(&runtime_scope, session_id, &snapshot_id)
            .await
            .map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        let metadata = tokio::fs::metadata(&path)
            .await
            .map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        if !metadata.is_file() {
            return Err(NativeEditApiError::snapshot_unavailable());
        }

        let token = Uuid::new_v4().to_string();
        let mut intents = pairing
            .download_intents
            .lock()
            .map_err(|_| NativeEditApiError::runtime_unavailable())?;
        intents.retain(|_, intent| intent.expires_at > Instant::now());
        if intents.len() >= MAX_DOWNLOAD_INTENTS {
            return Err(NativeEditApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "native_edit_too_many_download_intents",
                "Too many active download intents.",
            ));
        }
        intents.insert(
            token.clone(),
            DownloadIntent {
                origin: scope.browser_origin.clone(),
                target: DownloadIntentTarget::NativeEditSnapshot {
                    account_id: scope.account_id.clone(),
                    server_url: scope.server_url.clone(),
                    session_id: session_id.to_string(),
                    snapshot_id,
                    original_name: view.original_name,
                },
                expires_at: Instant::now() + NATIVE_EDIT_DOWNLOAD_INTENT_TTL,
            },
        );
        Ok(NativeEditDownloadIntentResponse {
            url: format!("/api/download-intents/{token}"),
        })
    }

    /// Stream one exact `(scope, session_id, snapshot_id)` snapshot during
    /// single-use `DownloadIntent` redemption. Never substitutes a newer
    /// snapshot and fails closed with `404` if discarded, superseded, or removed.
    pub async fn stream_snapshot_download(
        &self,
        account_id: &str,
        server_url: &str,
        session_id: &str,
        snapshot_id: &str,
        original_name: &str,
    ) -> Result<Response, NativeEditApiError> {
        if !valid_session_id(session_id) || !valid_basename(original_name) || snapshot_id.is_empty() {
            return Err(NativeEditApiError::snapshot_unavailable());
        }
        let runtime = self.runtime.as_ref().ok_or_else(NativeEditApiError::snapshot_unavailable)?;
        let normalized_server = normalize_server_url(server_url).map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        let runtime_scope = AutomaticRuntimeScope {
            account_id: account_id.to_string(),
            server_scope: normalized_server.clone(),
        };
        let view = runtime
            .inventory(&runtime_scope)
            .await
            .into_iter()
            .find(|session| session.session_id == session_id)
            .ok_or_else(NativeEditApiError::snapshot_unavailable)?;
        if view.lifecycle != TargetLifecycle::Active
            || normalize_server_url(&view.server_url).ok().as_deref() != Some(normalized_server.as_str())
        {
            return Err(NativeEditApiError::snapshot_unavailable());
        }
        let path = runtime
            .snapshot_path(&runtime_scope, session_id, snapshot_id)
            .await
            .map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        let file = File::open(&path).await.map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        let metadata = file.metadata().await.map_err(|_| NativeEditApiError::snapshot_unavailable())?;
        if !metadata.is_file() {
            return Err(NativeEditApiError::snapshot_unavailable());
        }
        let disposition = content_disposition(original_name);
        let mut response = Response::new(Body::from_stream(ReaderStream::new(file)));
        response
            .headers_mut()
            .insert(header::CONTENT_TYPE, HeaderValue::from_static("application/octet-stream"));
        response.headers_mut().insert(
            header::CONTENT_DISPOSITION,
            HeaderValue::from_str(&disposition).map_err(|_| NativeEditApiError::snapshot_unavailable())?,
        );
        response.headers_mut().insert(
            header::CONTENT_LENGTH,
            HeaderValue::from_str(&metadata.len().to_string()).map_err(|_| NativeEditApiError::snapshot_unavailable())?,
        );
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
        response
            .headers_mut()
            .insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
        response
            .headers_mut()
            .insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
        Ok(response)
    }

    pub async fn perform_storage_action(
        &self,
        scope: &VerifiedNativeEditScope,
        bearer: &SensitiveBearer,
        action: NativeEditStorageActionId,
    ) -> Result<NativeEditStorageActionResult, NativeEditApiError> {
        if action != NativeEditStorageActionId::RemoveStoppedLocalCopies {
            return Err(NativeEditApiError::action_rejected(
                "This native-edit storage action is not supported.",
            ));
        }
        let runtime = self.runtime.as_ref().ok_or_else(NativeEditApiError::runtime_unavailable)?;
        let runtime_scope = scope.runtime_scope();
        let raw_outcomes = runtime
            .remove_stopped_local_copies(&runtime_scope)
            .await
            .map_err(NativeEditApiError::action_rejected)?;
        let mut outcomes = Vec::with_capacity(raw_outcomes.len());
        for outcome in raw_outcomes {
            let safe_name = if valid_basename(&outcome.original_name) {
                outcome.original_name
            } else {
                "Unavailable".to_string()
            };
            let (result, reason_code, reason) = match outcome.status {
                BulkRemovalOutcomeStatus::Removed => {
                    self.invalidate_health_cache(scope, &outcome.session_id);
                    (
                        NativeEditStorageOutcomeResult::Removed,
                        None,
                        "The stopped local copy was confirmed clean and removed.".to_string(),
                    )
                }
                BulkRemovalOutcomeStatus::Kept => {
                    let code = outcome.reason_code.unwrap_or("check_inconclusive");
                    (
                        NativeEditStorageOutcomeResult::Kept,
                        Some(code.to_string()),
                        storage_outcome_fallback_reason(code).to_string(),
                    )
                }
            };
            outcomes.push(NativeEditStorageOutcome {
                session_id: outcome.session_id,
                original_name: safe_name,
                result,
                reason_code,
                reason,
            });
        }

        let removed = outcomes
            .iter()
            .filter(|outcome| outcome.result == NativeEditStorageOutcomeResult::Removed)
            .count();
        let kept = outcomes.len().saturating_sub(removed);
        let status = self.status(scope, bearer).await.ok();
        Ok(NativeEditStorageActionResult {
            accepted: true,
            message: Some(format!("Removed {removed} stopped local copy/copies and kept {kept}.")),
            outcomes,
            status,
        })
    }
}

#[derive(Clone)]
pub struct NativeEditPairingState(pub Arc<PairingState>);

impl FromRef<Arc<AppState>> for NativeEditStatusService {
    fn from_ref(state: &Arc<AppState>) -> Self {
        state.native_edit_status.clone()
    }
}

impl FromRef<Arc<AppState>> for NativeEditPairingState {
    fn from_ref(state: &Arc<AppState>) -> Self {
        Self(Arc::clone(&state.pairing))
    }
}

impl StatusHealth {
    fn checking() -> Self {
        Self {
            local_safety: NativeEditLocalSafety::Unverified,
            app_use: NativeEditAppUse::Unavailable,
            discard_review: None,
        }
    }

    fn unavailable() -> Self {
        Self {
            local_safety: NativeEditLocalSafety::Unavailable,
            app_use: NativeEditAppUse::Unavailable,
            discard_review: None,
        }
    }
}

#[derive(Deserialize)]
struct AuthMeResponse {
    id: String,
}

#[derive(Deserialize)]
struct ContractResponse {
    contract_version: String,
    supported: bool,
    new_publications_enabled: bool,
    #[serde(rename = "minimum_companion_version")]
    _minimum_companion_version: String,
    receipt_lookup_enabled: bool,
}

#[derive(Clone, Debug)]
struct ContractAssessment {
    server_contract_version: Option<u32>,
    supported: bool,
    new_publications_enabled: bool,
    receipt_lookup_enabled: bool,
    companion_version_supported: Option<bool>,
    code: &'static str,
    message: &'static str,
}

impl ContractAssessment {
    fn invalid(code: &'static str, message: &'static str) -> Self {
        Self {
            server_contract_version: None,
            supported: false,
            new_publications_enabled: false,
            receipt_lookup_enabled: false,
            companion_version_supported: None,
            code,
            message,
        }
    }

    fn connection_status(&self) -> NativeEditConnectionStatus {
        let state = if self.companion_version_supported == Some(false)
            || (!self.supported
                && matches!(
                    self.code,
                    "companion_server_update_required" | "server_contract_unsupported" | "server_contract_invalid"
                )) {
            NativeEditConnectionState::UpdateRequired
        } else if self.supported {
            NativeEditConnectionState::Connected
        } else {
            NativeEditConnectionState::Unavailable
        };
        let reason_code = match state {
            NativeEditConnectionState::Connected => "connected",
            NativeEditConnectionState::UpdateRequired => "update_required",
            _ => "contract_unavailable",
        };
        let reason = if self.companion_version_supported == Some(false) && self.supported {
            "This Sambee server requires a newer compatible Companion release for automatic native editing.".to_string()
        } else {
            self.message.to_string()
        };
        NativeEditConnectionStatus {
            state,
            reason_code: reason_code.to_string(),
            reason,
        }
    }
}

fn capability_reason(contract: &ContractAssessment, platform: NativeEditPlatform, runtime_available: bool) -> (&'static str, String) {
    if platform != NativeEditPlatform::Windows {
        return (
            "platform_unsupported",
            "Automatic SMB native editing is available only on Windows.".to_string(),
        );
    }
    if !runtime_available {
        return (
            "runtime_unavailable",
            "Companion's automatic native-edit runtime is unavailable. Restart Companion and retry.".to_string(),
        );
    }
    if contract.server_contract_version != Some(CONTRACT_VERSION) || !contract.supported {
        return (contract.code, contract.message.to_string());
    }
    if contract.companion_version_supported == Some(false) {
        return (
            "companion_update_required",
            "This Sambee server requires a newer compatible Companion release for automatic native editing.".to_string(),
        );
    }
    if !contract.new_publications_enabled {
        return (
            "new_publications_disabled",
            "New automatic saves are temporarily disabled on the Sambee server. Existing recovery actions remain available.".to_string(),
        );
    }
    if !contract.receipt_lookup_enabled {
        return (
            "receipt_lookup_unavailable",
            "The Sambee server cannot verify uncertain saves. Automatic editing is disabled until receipt lookup is available.".to_string(),
        );
    }
    (
        "supported",
        "Automatic SMB native editing is supported for this Sambee account and server.".to_string(),
    )
}

fn projected_health_from_status(health: &StatusHealth) -> ProjectedSessionHealth {
    let local_safety = match health.local_safety {
        NativeEditLocalSafety::VerifiedSafe => AutomaticLocalSafety::VerifiedSafe,
        NativeEditLocalSafety::Unverified => AutomaticLocalSafety::Unverified,
        NativeEditLocalSafety::Unavailable => AutomaticLocalSafety::Unavailable,
    };
    let (app_use, checking) = match &health.app_use {
        NativeEditAppUse::Checking => (AutomaticApplicationUse::Unavailable, true),
        NativeEditAppUse::InUse { names } => (AutomaticApplicationUse::InUse(names.clone()), false),
        NativeEditAppUse::None => (AutomaticApplicationUse::None, false),
        NativeEditAppUse::Unavailable => (AutomaticApplicationUse::Unavailable, false),
    };
    ProjectedSessionHealth {
        local_safety,
        app_use,
        checking,
        discard_review: health.discard_review.clone(),
    }
}

fn project_session(
    view: &AutomaticSessionView,
    control: &AutomaticSessionControl,
    health: &StatusHealth,
) -> Result<NativeEditSession, NativeEditApiError> {
    if !valid_basename(&view.original_name) || !valid_basename(&view.local_name) {
        return Err(NativeEditApiError::invalid_session());
    }
    let projected = project_session_info(
        view,
        control,
        &projected_health_from_status(health),
        current_platform() == NativeEditPlatform::Windows,
    );
    let observation_state = match view.observation {
        ObservationState::Watching if !matches!(view.lifecycle, TargetLifecycle::Removed { .. }) => NativeEditObservationState::Watching,
        _ => NativeEditObservationState::NotWatching,
    };
    let sync_phase = match projected.state {
        ProjectedSessionState::NeedsAttention => NativeEditSyncPhase::NeedsAttention,
        ProjectedSessionState::Syncing => NativeEditSyncPhase::Publishing,
        ProjectedSessionState::WaitingToSync if view.sync_phase == SyncPhase::Capturing => NativeEditSyncPhase::Capturing,
        ProjectedSessionState::WaitingToSync => NativeEditSyncPhase::Waiting,
        _ => NativeEditSyncPhase::Idle,
    };
    let (app_use, app_names) = match &health.app_use {
        NativeEditAppUse::Checking => ("checking".to_string(), Vec::new()),
        NativeEditAppUse::InUse { names } => ("in_use".to_string(), names.clone()),
        NativeEditAppUse::None => ("none".to_string(), Vec::new()),
        NativeEditAppUse::Unavailable => ("unavailable".to_string(), Vec::new()),
    };
    let actions = projected
        .actions
        .into_iter()
        .map(|item| NativeEditAction {
            id: item.id,
            safe: item.safe,
            confirmation_required: item.confirmation_required,
            requires_explicit_discard_confirmation: item.requires_explicit_discard_confirmation,
        })
        .collect();
    Ok(NativeEditSession {
        session_id: view.session_id.clone(),
        connection_id: view.connection_id.clone(),
        original_name: view.original_name.clone(),
        local_name: view.local_name.clone(),
        local_name_adjusted: view.local_name_adjusted,
        local_name_reason: view
            .local_name_adjusted
            .then(|| "Companion adjusted the local name to avoid unsafe or colliding Windows filename characters.".to_string()),
        state: projected.state,
        observation_state,
        sync_phase,
        reason_code: projected.reason_code.to_string(),
        reason: projected.reason.to_string(),
        state_changed_at: format_epoch(view.state_changed_at_epoch_seconds),
        local_safety: health.local_safety,
        app_use,
        app_names,
        size_bytes: view.size_bytes,
        reclaimable_bytes: projected.reclaimable_bytes,
        discard_reclaimable_bytes: projected.discard_reclaimable_bytes,
        conflict_copy_confirmed: projected
            .discard_review
            .as_ref()
            .map_or(control.conflict_copy_confirmed, |review| review.conflict_copy_confirmed),
        discard_version: projected.discard_review.map(|review| review.version),
        confirmed_conflict_copy_path: control.confirmed_conflict_copy_path.clone(),
        actions,
    })
}

fn build_session_actions(view: &AutomaticSessionView, control: &AutomaticSessionControl, health: &StatusHealth) -> Vec<NativeEditAction> {
    project_session_info(
        view,
        control,
        &projected_health_from_status(health),
        current_platform() == NativeEditPlatform::Windows,
    )
    .actions
    .into_iter()
    .map(|item| NativeEditAction {
        id: item.id,
        safe: item.safe,
        confirmation_required: item.confirmation_required,
        requires_explicit_discard_confirmation: item.requires_explicit_discard_confirmation,
    })
    .collect()
}

fn action_message(action: NativeEditActionId) -> &'static str {
    match action {
        NativeEditActionId::StopWatching => "Automatic watching stopped.",
        NativeEditActionId::ResumeWatching => "Automatic watching resumed.",
        NativeEditActionId::RetrySync => "The safe retry was accepted.",
        NativeEditActionId::CheckPublicationStatus => "The publication receipt check completed.",
        NativeEditActionId::DownloadEditedCopy => "The protected snapshot is ready for download.",
        NativeEditActionId::SaveAsCopy => "The protected snapshot was published as an SMB sibling copy.",
        NativeEditActionId::DiscardLocalEdits => "The conflicted local edits were discarded and the session was removed.",
        NativeEditActionId::KeepLocalCopyOnly => "The uncertain publication is retained local-only.",
        NativeEditActionId::ResumeEditingSession => "Companion recovered the retained editing session.",
        NativeEditActionId::RemoveLocalCopy => "The stopped local copy was removed.",
    }
}

fn status_health(value: &AutomaticSessionHealth) -> StatusHealth {
    let local_safety = match value.local_safety {
        AutomaticLocalSafety::VerifiedSafe => NativeEditLocalSafety::VerifiedSafe,
        AutomaticLocalSafety::Unverified => NativeEditLocalSafety::Unverified,
        AutomaticLocalSafety::Unavailable => NativeEditLocalSafety::Unavailable,
    };
    let app_use = match &value.app_use {
        AutomaticApplicationUse::InUse(names) => NativeEditAppUse::InUse { names: names.clone() },
        AutomaticApplicationUse::None => NativeEditAppUse::None,
        AutomaticApplicationUse::Unavailable => NativeEditAppUse::Unavailable,
    };
    StatusHealth {
        local_safety,
        app_use,
        discard_review: value.discard_review.clone(),
    }
}

fn sanitize_runtime_health(mut value: AutomaticSessionHealth) -> AutomaticSessionHealth {
    if let AutomaticApplicationUse::InUse(names) = &mut value.app_use {
        let valid = names
            .iter()
            .filter(|name| valid_app_name(name))
            .cloned()
            .collect::<BTreeSet<_>>()
            .into_iter()
            .take(16)
            .collect::<Vec<_>>();
        if valid.is_empty() || valid.len() != names.len() {
            value.app_use = AutomaticApplicationUse::Unavailable;
        } else {
            *names = valid;
        }
    }
    value
}

fn valid_app_name(value: &str) -> bool {
    !value.is_empty() && value == value.trim() && value.len() <= 256 && !value.contains(['/', '\\']) && !value.chars().any(char::is_control)
}

fn valid_basename(value: &str) -> bool {
    !value.is_empty() && value != "." && value != ".." && !value.contains(['/', '\\']) && !value.chars().any(char::is_control)
}

fn valid_session_id(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'))
}

fn require_session_server(scope: &VerifiedNativeEditScope, view: &AutomaticSessionView) -> Result<(), NativeEditApiError> {
    let stored = normalize_server_url(&view.server_url).map_err(|_| NativeEditApiError::session_scope_mismatch())?;
    if stored != scope.server_url {
        return Err(NativeEditApiError::session_scope_mismatch());
    }
    Ok(())
}

fn storage_outcome_fallback_reason(reason_code: &str) -> &'static str {
    match reason_code {
        "watching" => "The local copy is still watching for edits.",
        "working_file_missing" => "The retained working copy is missing.",
        "digest_mismatch" => "The local copy has unconfirmed changes.",
        "app_in_use" => "A native application is still using the local copy.",
        "pending_capture" => "A protected local capture is still in progress.",
        "pending_snapshot" => "A captured edit snapshot is still waiting to sync.",
        "uncertain_publication" => "A previous save result is still uncertain.",
        "local_only_pause" => "The local copy is paused local-only.",
        "needs_attention" => "This local copy requires attention before removal.",
        "no_confirmed_baseline" => "Companion has no confirmed SMB baseline for this copy.",
        "already_removed" => "The local copy was already removed.",
        _ => "The local copy could not be verified for safe removal.",
    }
}

fn health_key(scope: &VerifiedNativeEditScope, session_id: &str) -> String {
    format!("{}\n{}\n{session_id}", scope.account_id, scope.server_url)
}

fn current_platform() -> NativeEditPlatform {
    #[cfg(target_os = "windows")]
    {
        NativeEditPlatform::Windows
    }
    #[cfg(target_os = "macos")]
    {
        NativeEditPlatform::Macos
    }
    #[cfg(target_os = "linux")]
    {
        NativeEditPlatform::Linux
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        NativeEditPlatform::Unsupported
    }
}

fn normalize_server_url(value: &str) -> Result<String, NativeEditApiError> {
    if value.is_empty() || value != value.trim() || value.chars().any(char::is_control) {
        return Err(NativeEditApiError::invalid_server_scope());
    }
    let mut url = Url::parse(value).map_err(|_| NativeEditApiError::invalid_server_scope())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(NativeEditApiError::invalid_server_scope());
    }
    let mut path = url.path().trim_end_matches('/').to_string();
    if path == "/api" {
        path.clear();
    } else if let Some(base) = path.strip_suffix("/api") {
        path = base.trim_end_matches('/').to_string();
    }
    url.set_path(if path.is_empty() { "/" } else { &path });
    let mut normalized = url.to_string();
    if normalized.ends_with('/') && url.path() == "/" {
        normalized.pop();
    }
    Ok(normalized)
}

fn version_at_least(current: &str, minimum: &str) -> bool {
    fn parse(value: &str) -> Option<((u32, u32, u32), bool)> {
        let trimmed = value.trim().trim_start_matches(['v', 'V']);
        let (without_build, _) = trimmed.split_once('+').unwrap_or((trimmed, ""));
        let (core, is_prerelease) = match without_build.split_once('-') {
            Some((core, _)) => (core, true),
            None => (without_build, false),
        };
        let mut parts = core.split('.');
        let major = parts.next()?.parse().ok()?;
        let minor = parts.next()?.parse().ok()?;
        let patch = parts.next()?.parse().ok()?;
        if parts.next().is_some() {
            return None;
        }
        Some(((major, minor, patch), is_prerelease))
    }
    let Some((current_core, current_prerelease)) = parse(current) else {
        return false;
    };
    let Some((minimum_core, minimum_prerelease)) = parse(minimum) else {
        return false;
    };
    if current_core > minimum_core {
        return true;
    }
    if current_core < minimum_core {
        return false;
    }
    !current_prerelease || minimum_prerelease
}

fn scoped_endpoint(server_url: &str, endpoint_path: &str) -> Result<Url, NativeEditApiError> {
    let mut url = Url::parse(server_url).map_err(|_| NativeEditApiError::invalid_server_scope())?;
    let base = url.path().trim_end_matches('/');
    let endpoint = endpoint_path.trim_start_matches('/');
    let path = if base.is_empty() || base == "/" {
        format!("/{endpoint}")
    } else {
        format!("{base}/{endpoint}")
    };
    url.set_path(&path);
    url.set_query(None);
    url.set_fragment(None);
    if url.origin().ascii_serialization()
        != Url::parse(server_url)
            .map_err(|_| NativeEditApiError::invalid_server_scope())?
            .origin()
            .ascii_serialization()
    {
        return Err(NativeEditApiError::scope_origin_mismatch());
    }
    Ok(url)
}

async fn read_bounded_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, String> {
    if response.content_length().is_some_and(|length| length > MAX_JSON_BYTES as u64) {
        return Err("response too large".to_string());
    }
    let bytes = response.bytes().await.map_err(|_| "response body failed".to_string())?;
    if bytes.len() > MAX_JSON_BYTES {
        return Err("response too large".to_string());
    }
    serde_json::from_slice(&bytes).map_err(|_| "response is not valid JSON".to_string())
}

fn format_epoch(epoch_seconds: u64) -> String {
    let seconds = i64::try_from(epoch_seconds).unwrap_or(0);
    OffsetDateTime::from_unix_timestamp(seconds)
        .ok()
        .map(format_time)
        .unwrap_or_else(|| "1970-01-01T00:00:00Z".to_string())
}

fn format_time(value: OffsetDateTime) -> String {
    value.format(&Rfc3339).unwrap_or_else(|_| "1970-01-01T00:00:00Z".to_string())
}

#[derive(Debug)]
pub struct NativeEditApiError {
    status: StatusCode,
    code: &'static str,
    detail: String,
}

impl NativeEditApiError {
    fn invalid_origin() -> Self {
        Self::forbidden("native_edit_origin_invalid", "A valid authenticated browser Origin is required.")
    }

    fn invalid_server_scope() -> Self {
        Self::bad_request(
            "native_edit_server_scope_invalid",
            "The Sambee server URL is invalid for this native-edit scope.",
        )
    }

    fn scope_origin_mismatch() -> Self {
        Self::forbidden(
            "native_edit_scope_mismatch",
            "The requested Sambee server does not match the authenticated browser origin.",
        )
    }

    fn invalid_account() -> Self {
        Self::bad_request("native_edit_account_invalid", "The Sambee account ID is invalid.")
    }

    fn bearer_required() -> Self {
        Self::unauthorized("native_edit_bearer_required", "A valid Sambee access token is required.")
    }

    fn bearer_unverified() -> Self {
        Self::unauthorized(
            "native_edit_bearer_invalid",
            "The Sambee access token could not be verified for this server.",
        )
    }

    fn account_mismatch() -> Self {
        Self::forbidden(
            "native_edit_account_mismatch",
            "The Sambee access token belongs to another account.",
        )
    }

    fn invalid_session() -> Self {
        Self::bad_request("native_edit_session_invalid", "The native-edit session identifier is invalid.")
    }

    fn session_not_found() -> Self {
        Self::not_found(
            "native_edit_session_not_found",
            "The requested native-edit session does not exist in this scope.",
        )
    }

    fn session_scope_mismatch() -> Self {
        Self::forbidden(
            "native_edit_session_scope_mismatch",
            "The requested native-edit session belongs to another verified account or server.",
        )
    }

    fn runtime_unavailable() -> Self {
        Self::unavailable(
            "native_edit_runtime_unavailable",
            "Companion's automatic native-edit runtime is unavailable. Restart Companion and retry.",
        )
    }

    fn snapshot_unavailable() -> Self {
        Self::not_found(
            "native_edit_snapshot_unavailable",
            "No authorized protected snapshot is available for this session.",
        )
    }

    fn action_rejected(detail: impl Into<String>) -> Self {
        Self::conflict("native_edit_action_rejected", detail.into())
    }

    fn bad_request(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, code, detail)
    }

    fn forbidden(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(StatusCode::FORBIDDEN, code, detail)
    }

    fn unauthorized(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(StatusCode::UNAUTHORIZED, code, detail)
    }

    fn not_found(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(StatusCode::NOT_FOUND, code, detail)
    }

    fn conflict(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, code, detail)
    }

    fn unavailable(code: &'static str, detail: impl Into<String>) -> Self {
        Self::new(StatusCode::SERVICE_UNAVAILABLE, code, detail)
    }

    fn new(status: StatusCode, code: &'static str, detail: impl Into<String>) -> Self {
        Self {
            status,
            code,
            detail: detail.into(),
        }
    }
}

impl IntoResponse for NativeEditApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({
                "detail": self.detail,
                "code": self.code,
            })),
        )
            .into_response()
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditScopeQuery {
    account_id: String,
    server_url: String,
    #[serde(default)]
    include_app_use: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditActionRequest {
    account_id: String,
    server_url: String,
    contract_version: u32,
    action: NativeEditActionId,
    #[serde(default)]
    confirmed_discard_without_copy: bool,
    discard_version: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditStorageActionRequest {
    account_id: String,
    server_url: String,
    contract_version: u32,
    action: NativeEditStorageActionId,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditDownloadIntentRequest {
    account_id: String,
    server_url: String,
    contract_version: u32,
}

pub fn routes<S>() -> Router<S>
where
    S: Clone + Send + Sync + 'static,
    NativeEditStatusService: FromRef<S>,
    NativeEditPairingState: FromRef<S>,
{
    Router::new()
        .route("/api/native-edit/v1/status", get(status))
        .route("/api/native-edit/v1/sessions/{session_id}/action", post(session_action))
        .route(
            "/api/native-edit/v1/sessions/{session_id}/download-intent",
            post(create_download_intent),
        )
        .route("/api/native-edit/v1/storage/action", post(storage_action))
        .layer(axum::middleware::from_fn(require_bearer_header))
}

async fn require_bearer_header(request: axum::extract::Request, next: Next) -> Response {
    match bearer_token(request.headers()) {
        Ok(_) => next.run(request).await,
        Err(error) => error.into_response(),
    }
}

fn bearer_token(headers: &HeaderMap) -> Result<&str, NativeEditApiError> {
    headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|authorization| authorization.strip_prefix("Bearer "))
        .filter(|value| !value.is_empty() && !value.contains(|character: char| character.is_ascii_whitespace() || character.is_control()))
        .ok_or_else(NativeEditApiError::bearer_required)
}

async fn status(
    State(service): State<NativeEditStatusService>,
    headers: HeaderMap,
    Query(query): Query<NativeEditScopeQuery>,
) -> Result<Json<NativeEditStatus>, NativeEditApiError> {
    let (scope, bearer) = service.authorize_scope(&headers, &query.account_id, &query.server_url).await?;
    service
        .status_with_options(&scope, &bearer, query.include_app_use.unwrap_or(false))
        .await
        .map(Json)
}

async fn session_action(
    State(service): State<NativeEditStatusService>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(request): Json<NativeEditActionRequest>,
) -> Result<Json<NativeEditActionResult>, NativeEditApiError> {
    let (scope, bearer) = service.authorize_scope(&headers, &request.account_id, &request.server_url).await?;
    require_contract_request(request.contract_version)?;
    service
        .perform_action(
            &scope,
            &bearer,
            &session_id,
            request.action,
            request
                .discard_version
                .as_deref()
                .map(|version| (version, request.confirmed_discard_without_copy)),
        )
        .await
        .map(Json)
}

async fn storage_action(
    State(service): State<NativeEditStatusService>,
    headers: HeaderMap,
    Json(request): Json<NativeEditStorageActionRequest>,
) -> Result<Json<NativeEditStorageActionResult>, NativeEditApiError> {
    let (scope, bearer) = service.authorize_scope(&headers, &request.account_id, &request.server_url).await?;
    require_contract_request(request.contract_version)?;
    service.perform_storage_action(&scope, &bearer, request.action).await.map(Json)
}

async fn create_download_intent(
    State(service): State<NativeEditStatusService>,
    State(NativeEditPairingState(pairing)): State<NativeEditPairingState>,
    headers: HeaderMap,
    Path(session_id): Path<String>,
    Json(request): Json<NativeEditDownloadIntentRequest>,
) -> Result<Json<NativeEditDownloadIntentResponse>, NativeEditApiError> {
    let (scope, _) = service.authorize_scope(&headers, &request.account_id, &request.server_url).await?;
    require_contract_request(request.contract_version)?;
    service.create_download_intent(&pairing, &scope, &session_id).await.map(Json)
}

fn require_contract_request(version: u32) -> Result<(), NativeEditApiError> {
    if version == CONTRACT_VERSION {
        Ok(())
    } else {
        Err(NativeEditApiError::bad_request(
            "native_edit_contract_mismatch",
            "This endpoint accepts native-edit contract version 1 only.",
        ))
    }
}

fn content_disposition(filename: &str) -> String {
    let encoded = filename
        .bytes()
        .map(|byte| {
            if byte.is_ascii_alphanumeric() || b"!#$&+-.^_`|~".contains(&byte) {
                (byte as char).to_string()
            } else {
                format!("%{byte:02X}")
            }
        })
        .collect::<String>();
    format!("attachment; filename*=UTF-8''{encoded}")
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex as StdMutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    use axum::body::to_bytes;
    use axum::http::{header, HeaderMap, Method, Request, StatusCode, Uri};
    use axum::middleware;
    use axum::response::{IntoResponse, Response};
    use axum::routing::get;
    use hmac::{Hmac, KeyInit, Mac};
    use sha2::Sha256;
    use tower::ServiceExt;

    use super::*;
    use crate::server::pairing::PairingState;

    const ACCOUNT_ID: &str = "11111111-1111-4111-8111-111111111111";
    const OTHER_ACCOUNT_ID: &str = "22222222-2222-4222-8222-222222222222";
    const SESSION_ID: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const OTHER_SESSION_ID: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const HMAC_SECRET: &str = "test-pairing-secret";
    const ACCESS_TOKEN: &str = "sambee-access-token";

    #[derive(Clone)]
    struct FakeRuntime {
        sessions: Arc<StdMutex<Vec<AutomaticSessionView>>>,
        controls: Arc<StdMutex<BTreeMap<String, AutomaticSessionControl>>>,
        health: Arc<StdMutex<BTreeMap<String, AutomaticSessionHealth>>>,
        application_use_checks: Arc<AtomicUsize>,
        health_checked: Arc<tokio::sync::Notify>,
        snapshot_paths: Arc<StdMutex<BTreeMap<String, PathBuf>>>,
        mutations: Arc<StdMutex<Vec<String>>>,
        storage: Arc<StdMutex<AutomaticStorageSummary>>,
    }

    impl FakeRuntime {
        fn with_session(session: AutomaticSessionView) -> Self {
            Self {
                sessions: Arc::new(StdMutex::new(vec![session])),
                ..Self::default()
            }
        }
    }

    impl Default for FakeRuntime {
        fn default() -> Self {
            Self {
                sessions: Arc::new(StdMutex::new(Vec::new())),
                controls: Arc::new(StdMutex::new(BTreeMap::new())),
                health: Arc::new(StdMutex::new(BTreeMap::new())),
                application_use_checks: Arc::new(AtomicUsize::new(0)),
                health_checked: Arc::new(tokio::sync::Notify::new()),
                snapshot_paths: Arc::new(StdMutex::new(BTreeMap::new())),
                mutations: Arc::new(StdMutex::new(Vec::new())),
                storage: Arc::new(StdMutex::new(AutomaticStorageSummary {
                    budget_bytes: None,
                    retained_working_files: 0,
                    siblings: 0,
                    snapshots: 0,
                    partial_transfers: 0,
                    outstanding_reservations: 0,
                    total_charged: 0,
                    shared_capture_allowance: 0,
                    policy_synced: false,
                    auto_cleanup_enabled: None,
                    cleanup_retention_hours: None,
                })),
            }
        }
    }

    impl NativeEditRuntimePort for FakeRuntime {
        fn inventory<'a>(&'a self, _scope: &'a AutomaticRuntimeScope) -> RuntimeFuture<'a, Vec<AutomaticSessionView>> {
            let sessions = self.sessions.lock().unwrap().clone();
            Box::pin(async move { sessions })
        }

        fn control<'a>(
            &'a self,
            _scope: &'a AutomaticRuntimeScope,
            session_id: &'a str,
        ) -> RuntimeFuture<'a, Result<AutomaticSessionControl, String>> {
            let control = self.controls.lock().unwrap().get(session_id).cloned().unwrap_or_default();
            Box::pin(async move { Ok(control) })
        }

        fn health<'a>(
            &'a self,
            _scope: &'a AutomaticRuntimeScope,
            session_ids: &'a [String],
            check_application_use: bool,
        ) -> RuntimeFuture<'a, BTreeMap<String, AutomaticSessionHealth>> {
            if check_application_use {
                self.application_use_checks.fetch_add(1, Ordering::Relaxed);
            }
            self.health_checked.notify_one();
            let source = self.health.lock().unwrap();
            let health = session_ids
                .iter()
                .filter_map(|session_id| source.get(session_id).cloned().map(|health| (session_id.clone(), health)))
                .collect();
            Box::pin(async move { health })
        }

        fn snapshot_path<'a>(
            &'a self,
            _scope: &'a AutomaticRuntimeScope,
            _session_id: &'a str,
            snapshot_id: &'a str,
        ) -> RuntimeFuture<'a, Result<PathBuf, String>> {
            let path = self
                .snapshot_paths
                .lock()
                .unwrap()
                .get(snapshot_id)
                .cloned()
                .ok_or_else(|| "missing snapshot".to_string());
            Box::pin(async move { path })
        }

        fn storage_summary<'a>(&'a self) -> RuntimeFuture<'a, AutomaticStorageSummary> {
            let storage = self.storage.lock().unwrap().clone();
            Box::pin(async move { storage })
        }

        fn refresh_working_accounting_if_stale<'a>(&'a self, _max_age: Duration) -> RuntimeFuture<'a, ()> {
            Box::pin(async {})
        }

        fn remove_stopped_local_copies<'a>(
            &'a self,
            scope: &'a AutomaticRuntimeScope,
        ) -> RuntimeFuture<'a, Result<Vec<BulkRemovalOutcome>, String>> {
            let sessions = self
                .sessions
                .lock()
                .unwrap()
                .iter()
                .filter(|session| {
                    session.account_id == scope.account_id
                        && session.server_scope == scope.server_scope
                        && !matches!(session.lifecycle, TargetLifecycle::Removed { .. })
                })
                .cloned()
                .collect::<Vec<_>>();
            let health_map = self.health.lock().unwrap().clone();
            let mut outcomes = Vec::new();
            for session in sessions {
                if session.observation != ObservationState::NotWatching {
                    outcomes.push(BulkRemovalOutcome {
                        session_id: session.session_id,
                        original_name: session.original_name,
                        status: BulkRemovalOutcomeStatus::Kept,
                        reason_code: Some("watching"),
                    });
                    continue;
                }
                match health_map.get(&session.session_id) {
                    Some(health)
                        if health.local_safety == AutomaticLocalSafety::VerifiedSafe
                            && matches!(health.app_use, AutomaticApplicationUse::None) =>
                    {
                        self.mutations
                            .lock()
                            .unwrap()
                            .push(format!("{}:remove_local_copy", session.session_id));
                        outcomes.push(BulkRemovalOutcome {
                            session_id: session.session_id,
                            original_name: session.original_name,
                            status: BulkRemovalOutcomeStatus::Removed,
                            reason_code: None,
                        });
                    }
                    Some(health) if matches!(health.app_use, AutomaticApplicationUse::InUse(_)) => {
                        outcomes.push(BulkRemovalOutcome {
                            session_id: session.session_id,
                            original_name: session.original_name,
                            status: BulkRemovalOutcomeStatus::Kept,
                            reason_code: Some("app_in_use"),
                        });
                    }
                    _ => {
                        outcomes.push(BulkRemovalOutcome {
                            session_id: session.session_id,
                            original_name: session.original_name,
                            status: BulkRemovalOutcomeStatus::Kept,
                            reason_code: Some("check_inconclusive"),
                        });
                    }
                }
            }
            Box::pin(async move { Ok(outcomes) })
        }

        fn mutate<'a>(
            &'a self,
            _scope: &'a AutomaticRuntimeScope,
            session_id: &'a str,
            mutation: RuntimeMutation<'a>,
        ) -> RuntimeFuture<'a, Result<MutationOutcome, String>> {
            let mutation = match mutation {
                RuntimeMutation::StopWatching => "stop_watching",
                RuntimeMutation::ResumeWatching => "resume_watching",
                RuntimeMutation::ResumeEditingSession => "resume_editing_session",
                RuntimeMutation::RecoverEditingAuthorization(_) => "recover_editing_authorization",
                RuntimeMutation::RetrySync => "retry_sync",
                RuntimeMutation::CheckPublicationStatus => "check_publication_status",
                RuntimeMutation::KeepLocalCopyOnly(_) => "keep_local_copy_only",
                RuntimeMutation::SaveAsCopy => "save_as_copy",
                RuntimeMutation::DiscardLocalEdits { .. } => "discard_local_edits",
                RuntimeMutation::RemoveLocalCopy => "remove_local_copy",
            };
            self.mutations.lock().unwrap().push(format!("{session_id}:{mutation}"));
            let result = MutationOutcome {
                smb_result_path: (mutation == "save_as_copy").then(|| "Documents/copy.docx".to_string()),
            };
            Box::pin(async move { Ok(result) })
        }
    }

    #[derive(Clone, Copy, Debug)]
    enum BackendMode {
        Valid,
        AuthRedirect,
        AuthMalformed,
        ContractRedirect,
        ContractMissing,
        AccountMismatch,
    }

    #[derive(Clone)]
    struct BackendState {
        mode: BackendMode,
        expected_account: String,
        expected_token: String,
        auth_requests: Arc<AtomicUsize>,
        contract_requests: Arc<AtomicUsize>,
    }

    async fn backend_auth(State(state): State<BackendState>, headers: HeaderMap) -> Response {
        state.auth_requests.fetch_add(1, Ordering::Relaxed);
        let expected = format!("Bearer {}", state.expected_token);
        if headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()) != Some(expected.as_str()) {
            return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
        }
        match state.mode {
            BackendMode::AuthRedirect => (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, "/sign-in")], "redirect").into_response(),
            BackendMode::AuthMalformed => (StatusCode::OK, "not-json").into_response(),
            BackendMode::AccountMismatch => Json(serde_json::json!({ "id": OTHER_ACCOUNT_ID })).into_response(),
            _ => Json(serde_json::json!({ "id": state.expected_account })).into_response(),
        }
    }

    async fn backend_contract(State(state): State<BackendState>, headers: HeaderMap) -> Response {
        state.contract_requests.fetch_add(1, Ordering::Relaxed);
        let expected = format!("Bearer {}", state.expected_token);
        if headers.get(header::AUTHORIZATION).and_then(|value| value.to_str().ok()) != Some(expected.as_str()) {
            return (StatusCode::UNAUTHORIZED, "invalid token").into_response();
        }
        match state.mode {
            BackendMode::ContractRedirect => (StatusCode::TEMPORARY_REDIRECT, [(header::LOCATION, "/sign-in")], "redirect").into_response(),
            BackendMode::ContractMissing => StatusCode::NOT_FOUND.into_response(),
            _ => Json(serde_json::json!({
                "contract_version": "v1",
                "supported": true,
                "new_publications_enabled": true,
                "minimum_companion_version": "4.0.0",
                "receipt_lookup_enabled": true
            }))
            .into_response(),
        }
    }

    async fn backend(mode: BackendMode) -> (String, BackendState, tokio::task::JoinHandle<()>) {
        let state = BackendState {
            mode,
            expected_account: ACCOUNT_ID.to_string(),
            expected_token: ACCESS_TOKEN.to_string(),
            auth_requests: Arc::new(AtomicUsize::new(0)),
            contract_requests: Arc::new(AtomicUsize::new(0)),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let router = Router::new()
            .route("/api/auth/me", get(backend_auth))
            .route("/api/companion/native-edit/v1/contract", get(backend_contract))
            .with_state(state.clone());
        let handle = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        (origin, state, handle)
    }

    #[derive(Clone)]
    struct RouteState {
        service: NativeEditStatusService,
        pairing: Arc<PairingState>,
    }

    impl FromRef<RouteState> for NativeEditStatusService {
        fn from_ref(state: &RouteState) -> Self {
            state.service.clone()
        }
    }

    impl FromRef<RouteState> for NativeEditPairingState {
        fn from_ref(state: &RouteState) -> Self {
            Self(Arc::clone(&state.pairing))
        }
    }

    fn runtime_session(server_url: &str) -> AutomaticSessionView {
        AutomaticSessionView {
            session_id: SESSION_ID.to_string(),
            account_id: ACCOUNT_ID.to_string(),
            server_scope: server_url.to_string(),
            server_url: server_url.to_string(),
            connection_id: "33333333-3333-4333-8333-333333333333".to_string(),
            original_name: "Original Report.docx".to_string(),
            local_name: "Original Report.docx".to_string(),
            local_name_adjusted: false,
            observation: ObservationState::Watching,
            sync_phase: SyncPhase::Idle,
            lifecycle: TargetLifecycle::Active,
            state_changed_at_epoch_seconds: 1_780_000_000,
            pending_snapshots: 0,
            has_pending_capture: false,
            has_uncertain_publication: false,
            has_local_only_pause: false,
            needs_attention: None,
            waiting_for_writer: false,
            has_confirmed_save: false,
            size_bytes: Some(42),
            conflict_snapshot_bytes: 0,
            confirmed_conflict_copy_digest: None,
            confirmed_conflict_copy_path: None,
        }
    }

    fn sign_request(method: Method, uri: &Uri, origin: &str, secret: &str, bearer: Option<&str>, body: Body) -> Request<Body> {
        let has_body = method == Method::POST;
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_secs().to_string();
        let mut parameters = url::form_urlencoded::parse(uri.query().unwrap_or_default().as_bytes())
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect::<Vec<_>>();
        parameters.sort();
        let query = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(parameters.iter().map(|(key, value)| (key, value)))
            .finish();
        let target = if query.is_empty() {
            uri.path().to_string()
        } else {
            format!("{}?{query}", uri.path())
        };
        let payload = format!("{origin}\n{timestamp}\n{}\n{target}", method.as_str());
        let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(payload.as_bytes());
        let signature = hex::encode(mac.finalize().into_bytes());
        let mut builder = Request::builder()
            .method(method)
            .uri(uri.clone())
            .header(header::ORIGIN, origin)
            .header("x-companion-secret", signature)
            .header("x-companion-timestamp", timestamp);
        if let Some(token) = bearer {
            builder = builder.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        if has_body {
            builder = builder.header(header::CONTENT_TYPE, "application/json");
        }
        builder.body(body).unwrap()
    }

    fn status_uri(origin: &str, account_id: &str) -> Uri {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("account_id", account_id)
            .append_pair("server_url", origin)
            .finish();
        format!("/api/native-edit/v1/status?{query}").parse().unwrap()
    }

    fn test_router_with_pairing(service: NativeEditStatusService, origin: &str) -> (Router, Arc<PairingState>) {
        let pairing = Arc::new(PairingState::new_with_memory_keychain());
        pairing.set_test_secret(origin, HMAC_SECRET);
        let router = Router::new()
            .route(
                "/api/download-intents/{token}",
                get(|State(state): State<RouteState>, Path(token): Path<String>| async move {
                    let intent = state
                        .pairing
                        .download_intents
                        .lock()
                        .unwrap()
                        .remove(&token)
                        .filter(|intent| intent.expires_at > Instant::now());
                    let Some(intent) = intent else {
                        return StatusCode::NOT_FOUND.into_response();
                    };
                    if !state.pairing.is_origin_paired(&intent.origin) {
                        return StatusCode::NOT_FOUND.into_response();
                    }
                    match intent.target {
                        DownloadIntentTarget::NativeEditSnapshot {
                            account_id,
                            server_url,
                            session_id,
                            snapshot_id,
                            original_name,
                        } => state
                            .service
                            .stream_snapshot_download(&account_id, &server_url, &session_id, &snapshot_id, &original_name)
                            .await
                            .map_or_else(|_| StatusCode::NOT_FOUND.into_response(), IntoResponse::into_response),
                        DownloadIntentTarget::LocalDrive { .. } => StatusCode::NOT_FOUND.into_response(),
                    }
                }),
            )
            .merge(routes::<RouteState>().layer(middleware::from_fn_with_state(Arc::clone(&pairing), auth::require_auth)))
            .with_state(RouteState {
                service,
                pairing: Arc::clone(&pairing),
            });
        (router, pairing)
    }

    fn test_router(service: NativeEditStatusService, origin: &str) -> Router {
        test_router_with_pairing(service, origin).0
    }

    #[test]
    fn normalizes_scoped_server_but_rejects_arbitrary_urls() {
        assert_eq!(
            normalize_server_url("https://sambee.example/api/").unwrap(),
            "https://sambee.example"
        );
        assert_eq!(
            normalize_server_url("https://sambee.example/sambee/api").unwrap(),
            "https://sambee.example/sambee"
        );
        for invalid in [
            "file:///private/server",
            "https://user:password@sambee.example",
            "https://sambee.example?token=secret",
            "https://sambee.example#secret",
            " https://sambee.example",
        ] {
            assert_eq!(normalize_server_url(invalid).unwrap_err().status, StatusCode::BAD_REQUEST);
        }
    }

    #[tokio::test]
    async fn exact_routes_require_hmac_then_bearer() {
        let (origin, backend_state, backend_handle) = backend(BackendMode::Valid).await;
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        let service = NativeEditStatusService::for_test(SambeeHttpClientStore::default(), Some(runtime as Arc<dyn NativeEditRuntimePort>));
        let router = test_router(service, &origin);
        let uri = status_uri(&origin, ACCOUNT_ID);

        let response = router
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri.clone())
                    .header(header::ORIGIN, &origin)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);

        let response = router
            .clone()
            .oneshot(sign_request(Method::GET, &uri, &origin, HMAC_SECRET, None, Body::empty()))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(backend_state.auth_requests.load(Ordering::Relaxed), 0);

        let response = router
            .clone()
            .oneshot(sign_request(
                Method::GET,
                &uri,
                &origin,
                HMAC_SECRET,
                Some(ACCESS_TOKEN),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(backend_state.auth_requests.load(Ordering::Relaxed), 1);
        assert_eq!(backend_state.contract_requests.load(Ordering::Relaxed), 1);

        for (uri, method, body) in [
            (
                format!("/api/native-edit/v1/sessions/{SESSION_ID}/action").parse().unwrap(),
                Method::POST,
                Body::from(
                    serde_json::to_vec(&serde_json::json!({
                        "account_id": ACCOUNT_ID,
                        "server_url": origin,
                        "contract_version": 1,
                        "action": "stop_watching"
                    }))
                    .unwrap(),
                ),
            ),
            (
                format!("/api/native-edit/v1/sessions/{SESSION_ID}/download-intent")
                    .parse()
                    .unwrap(),
                Method::POST,
                Body::from(
                    serde_json::to_vec(&serde_json::json!({
                        "account_id": ACCOUNT_ID,
                        "server_url": origin,
                        "contract_version": 1
                    }))
                    .unwrap(),
                ),
            ),
            (
                "/api/native-edit/v1/storage/action".parse().unwrap(),
                Method::POST,
                Body::from(
                    serde_json::to_vec(&serde_json::json!({
                        "account_id": ACCOUNT_ID,
                        "server_url": origin,
                        "contract_version": 1,
                        "action": "remove_stopped_local_copies"
                    }))
                    .unwrap(),
                ),
            ),
        ] {
            let response = router
                .clone()
                .oneshot(sign_request(method, &uri, &origin, HMAC_SECRET, None, body))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
        }
        backend_handle.abort();
    }

    #[tokio::test]
    async fn bearer_redirects_malformed_json_and_account_mismatch_are_rejected() {
        for (mode, expected) in [
            (BackendMode::AuthRedirect, StatusCode::UNAUTHORIZED),
            (BackendMode::AuthMalformed, StatusCode::UNAUTHORIZED),
            (BackendMode::AccountMismatch, StatusCode::FORBIDDEN),
        ] {
            let (origin, _state, handle) = backend(mode).await;
            let service = NativeEditStatusService::for_test(SambeeHttpClientStore::default(), None);
            let router = test_router(service, &origin);
            let response = router
                .oneshot(sign_request(
                    Method::GET,
                    &status_uri(&origin, ACCOUNT_ID),
                    &origin,
                    HMAC_SECRET,
                    Some(ACCESS_TOKEN),
                    Body::empty(),
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), expected);
            handle.abort();
        }
    }

    #[tokio::test]
    async fn origin_and_account_scope_mismatches_are_rejected_before_forwarding() {
        let (origin, backend_state, handle) = backend(BackendMode::Valid).await;
        let service = NativeEditStatusService::for_test(SambeeHttpClientStore::default(), None);
        let router = test_router(service, &origin);
        let mismatched_uri = status_uri("http://127.0.0.1:1", ACCOUNT_ID);
        let response = router
            .clone()
            .oneshot(sign_request(
                Method::GET,
                &mismatched_uri,
                &origin,
                HMAC_SECRET,
                Some(ACCESS_TOKEN),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        assert_eq!(backend_state.auth_requests.load(Ordering::Relaxed), 0);

        let response = router
            .oneshot(sign_request(
                Method::GET,
                &status_uri(&origin, OTHER_ACCOUNT_ID),
                &origin,
                HMAC_SECRET,
                Some(ACCESS_TOKEN),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::FORBIDDEN);
        handle.abort();
    }

    #[tokio::test]
    async fn contract_redirect_or_missing_fails_closed_but_status_stays_usable() {
        for mode in [BackendMode::ContractRedirect, BackendMode::ContractMissing] {
            let (origin, state, handle) = backend(mode).await;
            let service = NativeEditStatusService::for_test(SambeeHttpClientStore::default(), None);
            let router = test_router(service, &origin);
            let response = router
                .oneshot(sign_request(
                    Method::GET,
                    &status_uri(&origin, ACCOUNT_ID),
                    &origin,
                    HMAC_SECRET,
                    Some(ACCESS_TOKEN),
                    Body::empty(),
                ))
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::OK);
            let value: serde_json::Value = serde_json::from_slice(&to_bytes(response.into_body(), usize::MAX).await.unwrap()).unwrap();
            assert_eq!(value["contract_version"], 1);
            assert_eq!(value["capability"]["automatic_sync"], false);
            assert!(value["capability"]["server_contract_version"].is_null());
            assert!(value["connection"]["state"]
                .as_str()
                .is_some_and(|state| matches!(state, "unavailable" | "update_required")));
            assert_eq!(state.contract_requests.load(Ordering::Relaxed), 1);
            handle.abort();
        }
    }

    #[tokio::test]
    async fn status_fixture_has_exact_snake_case_shape_and_no_paths_or_secrets() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        runtime.health.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::VerifiedSafe,
                app_use: AutomaticApplicationUse::None,
                discard_review: None,
            },
        );
        runtime.controls.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionControl {
                download_snapshot_id: Some("snapshot-safe".to_string()),
                ..AutomaticSessionControl::default()
            },
        );
        *runtime.storage.lock().unwrap() = AutomaticStorageSummary {
            budget_bytes: Some(1_000),
            retained_working_files: 42,
            siblings: 0,
            snapshots: 0,
            partial_transfers: 0,
            outstanding_reservations: 0,
            total_charged: 42,
            shared_capture_allowance: 0,
            policy_synced: false,
            auto_cleanup_enabled: None,
            cleanup_retention_hours: None,
        };
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let router = test_router(service, &origin);
        let response = router
            .oneshot(sign_request(
                Method::GET,
                &status_uri(&origin, ACCOUNT_ID),
                &origin,
                HMAC_SECRET,
                Some(ACCESS_TOKEN),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        let body = to_bytes(response.into_body(), usize::MAX).await.unwrap();
        let text = std::str::from_utf8(&body).unwrap();
        assert!(!text.contains(ACCESS_TOKEN));
        assert!(!text.contains(HMAC_SECRET));
        assert!(!text.contains("/private/"));
        assert!(!text.contains("grant_token"));
        let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
        for key in [
            "contract_version",
            "account_id",
            "server_url",
            "generated_at",
            "fresh_until",
            "overall_status",
            "connection",
            "capability",
            "sessions",
            "recent_sessions",
            "storage",
        ] {
            assert!(value.get(key).is_some(), "missing {key}");
        }
        assert!(value.get("connection_capabilities").is_none());
        assert!(value["storage"].get("siblings_bytes").is_some());
        assert!(value["storage"].get("reclaimable_bytes").is_some());
        assert!(value["storage"].get("retained_copies").is_some());
        let session = &value["sessions"][0];
        for key in [
            "session_id",
            "connection_id",
            "original_name",
            "local_name",
            "local_name_adjusted",
            "local_name_reason",
            "state",
            "observation_state",
            "sync_phase",
            "reason_code",
            "reason",
            "state_changed_at",
            "local_safety",
            "app_use",
            "app_names",
            "size_bytes",
            "reclaimable_bytes",
            "actions",
        ] {
            assert!(session.get(key).is_some(), "missing session.{key}");
        }
        assert_eq!(session["original_name"], "Original Report.docx");
        assert_eq!(session["app_use"], "unavailable");
        assert_eq!(session["app_names"], serde_json::json!([]));
        tokio::time::timeout(Duration::from_secs(1), runtime.health_checked.notified())
            .await
            .expect("status should check local safety");
        assert_eq!(runtime.application_use_checks.load(Ordering::Relaxed), 0);
        assert_eq!(value["storage"]["actions"][0]["confirmation_required"], true);
        handle.abort();
    }

    #[test]
    fn action_descriptors_follow_session_safety_and_confirmation_rules() {
        let mut view = runtime_session("https://sambee.example");
        view.observation = ObservationState::NotWatching;
        let control = AutomaticSessionControl {
            uncertain_save_id: Some("private-save-id".to_string()),
            download_snapshot_id: Some("snapshot-private".to_string()),
            ..AutomaticSessionControl::default()
        };
        view.has_uncertain_publication = true;
        let actions = build_session_actions(
            &view,
            &control,
            &StatusHealth {
                local_safety: NativeEditLocalSafety::VerifiedSafe,
                app_use: NativeEditAppUse::None,
                discard_review: None,
            },
        );
        let ids = actions.iter().map(|action| action.id).collect::<Vec<_>>();
        assert!(ids.contains(&NativeEditActionId::KeepLocalCopyOnly));
        assert!(ids.contains(&NativeEditActionId::CheckPublicationStatus));
        assert!(ids.contains(&NativeEditActionId::DownloadEditedCopy));
        assert!(!ids.contains(&NativeEditActionId::RetrySync));
        assert!(!ids.contains(&NativeEditActionId::ResumeWatching));
        assert!(!ids.contains(&NativeEditActionId::RemoveLocalCopy));
        assert!(actions
            .iter()
            .find(|action| action.id == NativeEditActionId::KeepLocalCopyOnly)
            .is_some_and(|action| action.confirmation_required));

        view.has_uncertain_publication = false;
        let clean_actions = build_session_actions(
            &view,
            &AutomaticSessionControl::default(),
            &StatusHealth {
                local_safety: NativeEditLocalSafety::VerifiedSafe,
                app_use: NativeEditAppUse::None,
                discard_review: None,
            },
        );
        assert!(clean_actions
            .iter()
            .any(|candidate| candidate.id == NativeEditActionId::RemoveLocalCopy));

        view.observation = ObservationState::Watching;
        let ids = build_session_actions(&view, &AutomaticSessionControl::default(), &StatusHealth::unavailable())
            .into_iter()
            .map(|action| action.id)
            .collect::<Vec<_>>();
        assert!(!ids.contains(&NativeEditActionId::KeepLocalCopyOnly));
        assert!(!ids.contains(&NativeEditActionId::RemoveLocalCopy));
    }

    #[test]
    fn local_only_resume_requires_runtime_persisted_proof() {
        let mut view = runtime_session("https://sambee.example");
        view.observation = ObservationState::NotWatching;
        view.has_local_only_pause = true;
        let unknown = AutomaticSessionControl {
            has_local_only_pause: true,
            local_only_save_id: Some("private-local-only-save".to_string()),
            ..AutomaticSessionControl::default()
        };
        let unknown_ids = build_session_actions(&view, &unknown, &StatusHealth::unavailable())
            .into_iter()
            .map(|action| action.id)
            .collect::<Vec<_>>();
        assert!(!unknown_ids.contains(&NativeEditActionId::ResumeEditingSession));
        assert!(!unknown_ids.contains(&NativeEditActionId::ResumeWatching));
        assert!(unknown_ids.contains(&NativeEditActionId::CheckPublicationStatus));

        let conclusive = AutomaticSessionControl {
            has_local_only_pause: true,
            can_resume_local_only: true,
            ..AutomaticSessionControl::default()
        };
        let conclusive_ids = build_session_actions(&view, &conclusive, &StatusHealth::unavailable())
            .into_iter()
            .map(|action| action.id)
            .collect::<Vec<_>>();
        assert!(conclusive_ids.contains(&NativeEditActionId::ResumeEditingSession));
    }

    #[test]
    fn retry_sync_requires_never_sent_non_conflicted_work() {
        let mut view = runtime_session("https://sambee.example");
        view.pending_snapshots = 1;
        let control = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snapshot-never-sent".to_string()),
            ..AutomaticSessionControl::default()
        };
        let retry_ids = build_session_actions(&view, &control, &StatusHealth::unavailable())
            .into_iter()
            .map(|action| action.id)
            .collect::<Vec<_>>();
        assert!(retry_ids.contains(&NativeEditActionId::RetrySync));

        for reason in [
            AttentionReason::ContentConflict,
            AttentionReason::DestinationRevisionChanged,
            AttentionReason::AuthorizationRecoveryRequired,
        ] {
            view.needs_attention = Some(reason.clone());
            let actions = build_session_actions(&view, &control, &StatusHealth::unavailable());
            assert!(
                !actions.iter().any(|action| action.id == NativeEditActionId::RetrySync),
                "{reason:?}"
            );
            assert_eq!(
                actions.iter().any(|action| action.id == NativeEditActionId::ResumeEditingSession),
                reason == AttentionReason::AuthorizationRecoveryRequired,
                "{reason:?}"
            );
        }
    }

    #[tokio::test]
    async fn authorization_recovery_does_not_resume_a_local_only_pause_or_retry_sync() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let mut view = runtime_session(&origin);
        view.needs_attention = Some(AttentionReason::AuthorizationRecoveryRequired);
        view.observation = ObservationState::NotWatching;
        view.has_local_only_pause = true;
        let runtime = Arc::new(FakeRuntime::with_session(view));
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        service
            .perform_action(
                &scope,
                &SensitiveBearer(ACCESS_TOKEN.to_string()),
                SESSION_ID,
                NativeEditActionId::ResumeEditingSession,
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            runtime.mutations.lock().unwrap().as_slice(),
            &[format!("{SESSION_ID}:recover_editing_authorization")]
        );
        handle.abort();
    }

    #[cfg(windows)]
    #[test]
    fn recovery_actions_follow_attention_and_discard_review() {
        let mut view = runtime_session("https://sambee.example");
        view.observation = ObservationState::NotWatching;
        view.pending_snapshots = 1;
        let control = AutomaticSessionControl {
            never_sent_snapshot_id: Some("snapshot-conflict".to_string()),
            ..AutomaticSessionControl::default()
        };
        let reviewed = StatusHealth {
            local_safety: NativeEditLocalSafety::Unverified,
            app_use: NativeEditAppUse::None,
            discard_review: Some(crate::sync::automatic::DiscardReview {
                version: "reviewed".to_string(),
                conflict_copy_confirmed: false,
            }),
        };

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
            let ids = build_session_actions(&view, &control, &reviewed)
                .into_iter()
                .map(|action| action.id)
                .collect::<Vec<_>>();
            assert_eq!(ids.contains(&NativeEditActionId::SaveAsCopy), save_as_copy, "{attention:?}");
            assert_eq!(ids.contains(&NativeEditActionId::DiscardLocalEdits), discard, "{attention:?}");
        }

        view.needs_attention = Some(AttentionReason::ContentConflict);
        let ids = build_session_actions(&view, &control, &StatusHealth::unavailable())
            .into_iter()
            .map(|action| action.id)
            .collect::<Vec<_>>();
        assert!(ids.contains(&NativeEditActionId::SaveAsCopy));
        assert!(!ids.contains(&NativeEditActionId::DiscardLocalEdits));
    }

    #[test]
    fn contract_assessment_returns_update_required_when_companion_version_unsupported() {
        let assessment = ContractAssessment {
            server_contract_version: Some(CONTRACT_VERSION),
            supported: true,
            new_publications_enabled: true,
            receipt_lookup_enabled: true,
            companion_version_supported: Some(false),
            code: "supported",
            message: "Supported",
        };
        let status = assessment.connection_status();
        assert_eq!(status.state, NativeEditConnectionState::UpdateRequired);
        assert_eq!(status.reason_code, "update_required");
    }

    #[tokio::test]
    async fn aggregate_status_detects_attention_past_session_64_and_returns_full_storage_inventory() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let mut sessions = (0..70)
            .map(|index| {
                let mut item = runtime_session(&origin);
                item.session_id = format!("{index:064x}");
                item.original_name = format!("report-{index:02}.docx");
                item.local_name = format!("report-{index:02}.docx");
                item.state_changed_at_epoch_seconds = 1_780_000_100 - index as u64;
                item
            })
            .collect::<Vec<_>>();
        // Session 1: clean reopen needing auth recovery (warning only, no pending edits -> NOT counted).
        sessions[1].needs_attention = Some(AttentionReason::AuthorizationRecoveryRequired);
        // Session 67: queued snapshot past MAX_CURRENT_SESSIONS truncation -> counted.
        sessions[67].pending_snapshots = 1;
        // Session 68: conflict with queued snapshot past truncation -> counted.
        sessions[68].needs_attention = Some(AttentionReason::ContentConflict);
        sessions[68].pending_snapshots = 1;
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        *runtime.sessions.lock().unwrap() = sessions;
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        let status = service.status(&scope, &SensitiveBearer(ACCESS_TOKEN.to_string())).await.unwrap();
        assert_eq!(status.overall_status, NativeEditOverallStatus::NeedsAttention);
        assert_eq!(status.pending_sync_count, 2);
        assert_eq!(status.sessions.len(), MAX_CURRENT_SESSIONS);
        assert_eq!(status.storage.as_ref().unwrap().retained_copies.len(), 70);
        handle.abort();
    }

    #[tokio::test]
    async fn local_only_resume_executes_only_after_runtime_reports_persisted_proof() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        let mut view = runtime_session(&origin);
        view.observation = ObservationState::NotWatching;
        view.has_local_only_pause = true;
        *runtime.sessions.lock().unwrap() = vec![view];
        runtime.controls.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionControl {
                has_local_only_pause: true,
                local_only_save_id: Some("private-local-only-save".to_string()),
                ..AutomaticSessionControl::default()
            },
        );
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        let rejected = service
            .perform_action(
                &scope,
                &SensitiveBearer(ACCESS_TOKEN.to_string()),
                SESSION_ID,
                NativeEditActionId::ResumeEditingSession,
                None,
            )
            .await;
        assert!(rejected.is_err());
        assert!(runtime.mutations.lock().unwrap().is_empty());

        runtime.controls.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionControl {
                has_local_only_pause: true,
                can_resume_local_only: true,
                local_only_save_id: Some("private-local-only-save".to_string()),
                ..AutomaticSessionControl::default()
            },
        );
        service
            .perform_action(
                &scope,
                &SensitiveBearer(ACCESS_TOKEN.to_string()),
                SESSION_ID,
                NativeEditActionId::ResumeEditingSession,
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            runtime.mutations.lock().unwrap().as_slice(),
            &[format!("{SESSION_ID}:resume_editing_session")]
        );
        handle.abort();
    }

    #[test]
    fn application_names_are_display_only_and_invalid_values_fail_closed() {
        let invalid = sanitize_runtime_health(AutomaticSessionHealth {
            local_safety: AutomaticLocalSafety::VerifiedSafe,
            app_use: AutomaticApplicationUse::InUse(vec!["C:\\Users\\private\\WINWORD.EXE".to_string()]),
            discard_review: None,
        });
        let status = status_health(&invalid);
        assert_eq!(status.app_use, NativeEditAppUse::Unavailable);

        let valid = sanitize_runtime_health(AutomaticSessionHealth {
            local_safety: AutomaticLocalSafety::VerifiedSafe,
            app_use: AutomaticApplicationUse::InUse(vec!["Microsoft Word".to_string()]),
            discard_review: None,
        });
        assert_eq!(
            status_health(&valid).app_use,
            NativeEditAppUse::InUse {
                names: vec!["Microsoft Word".to_string()]
            }
        );
    }

    #[tokio::test]
    async fn receipt_action_never_becomes_a_retry_or_upload_action() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        let mut view = runtime_session(&origin);
        view.has_uncertain_publication = true;
        *runtime.sessions.lock().unwrap() = vec![view];
        runtime.controls.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionControl {
                uncertain_save_id: Some("save-private".to_string()),
                ..AutomaticSessionControl::default()
            },
        );
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        service
            .perform_action(
                &scope,
                &SensitiveBearer(ACCESS_TOKEN.to_string()),
                SESSION_ID,
                NativeEditActionId::CheckPublicationStatus,
                None,
            )
            .await
            .unwrap();
        assert_eq!(
            runtime.mutations.lock().unwrap().as_slice(),
            &[format!("{SESSION_ID}:check_publication_status")]
        );
        handle.abort();
    }

    #[tokio::test]
    async fn download_intent_streams_exact_snapshot_once_and_rejects_reuse_expiry_unpaired_and_stale() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let temporary = tempfile::tempdir_in(std::env::current_dir().unwrap()).unwrap();
        let snapshot_v1 = temporary.path().join("private-snapshot-v1");
        let snapshot_v2 = temporary.path().join("private-snapshot-v2");
        tokio::fs::write(&snapshot_v1, b"edited-copy").await.unwrap();
        tokio::fs::write(&snapshot_v2, b"newer-copy").await.unwrap();
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        runtime.controls.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionControl {
                download_snapshot_id: Some("snapshot-v1".to_string()),
                ..AutomaticSessionControl::default()
            },
        );
        runtime
            .snapshot_paths
            .lock()
            .unwrap()
            .insert("snapshot-v1".to_string(), snapshot_v1.clone());
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let (router, pairing) = test_router_with_pairing(service, &origin);

        // Old buffered GET /download route no longer exists.
        let legacy_download_uri: Uri = format!(
            "/api/native-edit/v1/sessions/{SESSION_ID}/download?{}",
            status_uri(&origin, ACCOUNT_ID).query().unwrap()
        )
        .parse()
        .unwrap();
        let legacy_resp = router
            .clone()
            .oneshot(sign_request(
                Method::GET,
                &legacy_download_uri,
                &origin,
                HMAC_SECRET,
                Some(ACCESS_TOKEN),
                Body::empty(),
            ))
            .await
            .unwrap();
        assert_eq!(legacy_resp.status(), StatusCode::NOT_FOUND);

        let intent_uri: Uri = format!("/api/native-edit/v1/sessions/{SESSION_ID}/download-intent")
            .parse()
            .unwrap();
        let make_intent_request = || {
            sign_request(
                Method::POST,
                &intent_uri,
                &origin,
                HMAC_SECRET,
                Some(ACCESS_TOKEN),
                Body::from(
                    serde_json::to_vec(&serde_json::json!({
                        "account_id": ACCOUNT_ID,
                        "server_url": origin,
                        "contract_version": 1
                    }))
                    .unwrap(),
                ),
            )
        };

        // 1. Mint intent and redeem once -> streams exact bytes with safe download headers.
        let intent_response = router.clone().oneshot(make_intent_request()).await.unwrap();
        assert_eq!(intent_response.status(), StatusCode::OK);
        let intent_body: serde_json::Value =
            serde_json::from_slice(&to_bytes(intent_response.into_body(), usize::MAX).await.unwrap()).unwrap();
        let download_url = intent_body["url"].as_str().unwrap().to_string();
        assert!(download_url.starts_with("/api/download-intents/"));

        let response = router
            .clone()
            .oneshot(Request::builder().uri(&download_url).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers()[header::CONTENT_DISPOSITION],
            "attachment; filename*=UTF-8''Original%20Report.docx"
        );
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "11");
        assert_eq!(response.headers()[header::X_CONTENT_TYPE_OPTIONS], "nosniff");
        assert_eq!(response.headers()[header::CACHE_CONTROL], "private, no-store");
        assert_eq!(response.headers()[header::REFERRER_POLICY], "no-referrer");
        assert_eq!(to_bytes(response.into_body(), usize::MAX).await.unwrap().as_ref(), b"edited-copy");

        // 2. Single-use: redeeming the same token a second time returns 404.
        let replay = router
            .clone()
            .oneshot(Request::builder().uri(&download_url).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(replay.status(), StatusCode::NOT_FOUND);

        // 3. Exact snapshot binding: if snapshot-v1 is superseded by snapshot-v2, redemption returns 404 (never substitutes v2).
        let intent2_resp = router.clone().oneshot(make_intent_request()).await.unwrap();
        let intent2_url = serde_json::from_slice::<serde_json::Value>(&to_bytes(intent2_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap()["url"]
            .as_str()
            .unwrap()
            .to_string();
        runtime.snapshot_paths.lock().unwrap().remove("snapshot-v1");
        runtime
            .snapshot_paths
            .lock()
            .unwrap()
            .insert("snapshot-v2".to_string(), snapshot_v2);
        runtime.controls.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionControl {
                download_snapshot_id: Some("snapshot-v2".to_string()),
                ..AutomaticSessionControl::default()
            },
        );
        let superseded = router
            .clone()
            .oneshot(Request::builder().uri(&intent2_url).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(superseded.status(), StatusCode::NOT_FOUND);

        // 4. Expired intent returns 404.
        let intent3_resp = router.clone().oneshot(make_intent_request()).await.unwrap();
        let intent3_url = serde_json::from_slice::<serde_json::Value>(&to_bytes(intent3_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap()["url"]
            .as_str()
            .unwrap()
            .to_string();
        let token3 = intent3_url.strip_prefix("/api/download-intents/").unwrap().to_string();
        pairing.download_intents.lock().unwrap().get_mut(&token3).unwrap().expires_at = Instant::now() - Duration::from_secs(1);
        let expired = router
            .clone()
            .oneshot(Request::builder().uri(&intent3_url).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(expired.status(), StatusCode::NOT_FOUND);

        // 5. Removed session returns 404 even if intent was minted while active.
        let intent4_resp = router.clone().oneshot(make_intent_request()).await.unwrap();
        let intent4_url = serde_json::from_slice::<serde_json::Value>(&to_bytes(intent4_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap()["url"]
            .as_str()
            .unwrap()
            .to_string();
        runtime.sessions.lock().unwrap()[0].lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: 1_780_000_001,
            reason: crate::sync::automatic::RemovalReason::UserRequested,
        };
        let removed = router
            .clone()
            .oneshot(Request::builder().uri(&intent4_url).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(removed.status(), StatusCode::NOT_FOUND);

        // 6. Unpaired origin rejects redemption with 404.
        runtime.sessions.lock().unwrap()[0].lifecycle = TargetLifecycle::Active;
        let intent5_resp = router.clone().oneshot(make_intent_request()).await.unwrap();
        let intent5_url = serde_json::from_slice::<serde_json::Value>(&to_bytes(intent5_resp.into_body(), usize::MAX).await.unwrap())
            .unwrap()["url"]
            .as_str()
            .unwrap()
            .to_string();
        pairing.unpair_for_test(&origin).unwrap();
        let unpaired = router
            .oneshot(Request::builder().uri(&intent5_url).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(unpaired.status(), StatusCode::NOT_FOUND);
        handle.abort();
    }

    #[tokio::test]
    async fn storage_action_removes_only_verified_stopped_sessions_and_reports_outcomes() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let stopped = {
            let mut session = runtime_session(&origin);
            session.observation = ObservationState::NotWatching;
            session
        };
        let watching = {
            let mut session = runtime_session(&origin);
            session.session_id = OTHER_SESSION_ID.to_string();
            session.original_name = "Keep Me.docx".to_string();
            session.local_name = "Keep Me.docx".to_string();
            session
        };
        let other_account_stopped = {
            let mut session = runtime_session(&origin);
            session.session_id = "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc".to_string();
            session.account_id = OTHER_ACCOUNT_ID.to_string();
            session.original_name = "Other Account.docx".to_string();
            session.local_name = "Other Account.docx".to_string();
            session.observation = ObservationState::NotWatching;
            session
        };
        let runtime = Arc::new(FakeRuntime::default());
        *runtime.sessions.lock().unwrap() = vec![stopped, watching, other_account_stopped];
        runtime.health.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::VerifiedSafe,
                app_use: AutomaticApplicationUse::None,
                discard_review: None,
            },
        );
        runtime.health.lock().unwrap().insert(
            "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc".to_string(),
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::VerifiedSafe,
                app_use: AutomaticApplicationUse::None,
                discard_review: None,
            },
        );
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        let result = service
            .perform_storage_action(
                &scope,
                &SensitiveBearer(ACCESS_TOKEN.to_string()),
                NativeEditStorageActionId::RemoveStoppedLocalCopies,
            )
            .await
            .unwrap();
        assert_eq!(result.outcomes.len(), 2);
        assert_eq!(result.outcomes[0].result, NativeEditStorageOutcomeResult::Removed);
        assert_eq!(result.outcomes[0].reason_code, None);
        assert_eq!(result.outcomes[1].result, NativeEditStorageOutcomeResult::Kept);
        assert_eq!(result.outcomes[1].reason_code.as_deref(), Some("watching"));
        assert_eq!(
            runtime.mutations.lock().unwrap().as_slice(),
            &[format!("{SESSION_ID}:remove_local_copy")]
        );
        handle.abort();
    }

    #[test]
    fn version_comparison_matches_backend_major_and_prerelease_rules() {
        assert!(version_at_least("4.0.0", "4.0.0"));
        assert!(version_at_least("4.0.1-beta.1", "4.0.0"));
        assert!(version_at_least("5.0.0", "4.0.0"));
        assert!(!version_at_least("4.0.0-rc.1", "4.0.0"));
        assert!(!version_at_least("3.0.22", "4.0.0"));
        assert!(!version_at_least("3.0.21", "4.0.0"));
    }

    #[test]
    fn sync_complete_and_in_use_idle_sessions_project_accurately() {
        let mut confirmed = runtime_session("https://sambee.example");
        confirmed.has_confirmed_save = true;
        let control = AutomaticSessionControl::default();
        let health = StatusHealth {
            local_safety: NativeEditLocalSafety::VerifiedSafe,
            app_use: NativeEditAppUse::InUse {
                names: vec!["Microsoft Word".to_string()],
            },
            discard_review: None,
        };
        let projected = project_session(&confirmed, &control, &health).unwrap();
        assert_eq!(projected.state, NativeEditSessionState::SyncComplete);
        assert_eq!(projected.app_use, "in_use");
        assert_eq!(projected.app_names, vec!["Microsoft Word".to_string()]);

        let mut revoked = runtime_session("https://sambee.example");
        revoked.needs_attention = Some(AttentionReason::WriteAccessRevoked);
        let revoked_control = AutomaticSessionControl {
            download_snapshot_id: Some("snap-1".to_string()),
            never_sent_snapshot_id: Some("snap-1".to_string()),
            ..AutomaticSessionControl::default()
        };
        let revoked_projected = project_session(&revoked, &revoked_control, &StatusHealth::unavailable()).unwrap();
        assert_eq!(revoked_projected.reason_code, "write_access_revoked");
        assert!(revoked_projected
            .actions
            .iter()
            .any(|action| action.id == NativeEditActionId::DownloadEditedCopy));
        assert!(!revoked_projected
            .actions
            .iter()
            .any(|action| matches!(action.id, NativeEditActionId::RetrySync | NativeEditActionId::ResumeEditingSession)));
    }

    #[tokio::test]
    async fn dialog_open_include_app_use_populates_app_names_without_blocking() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(&origin)));
        runtime.health.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::VerifiedSafe,
                app_use: AutomaticApplicationUse::InUse(vec!["Microsoft Word".to_string()]),
                discard_review: None,
            },
        );
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        let initial = service
            .status_with_options(&scope, &SensitiveBearer(ACCESS_TOKEN.to_string()), true)
            .await
            .unwrap();
        assert_eq!(initial.sessions[0].app_use, "checking");

        tokio::time::sleep(Duration::from_millis(50)).await;
        let settled = service
            .status_with_options(&scope, &SensitiveBearer(ACCESS_TOKEN.to_string()), false)
            .await
            .unwrap();
        assert_eq!(settled.sessions[0].app_use, "in_use");
        assert_eq!(settled.sessions[0].app_names, vec!["Microsoft Word".to_string()]);
        handle.abort();
    }

    #[tokio::test]
    async fn passive_poll_refreshes_local_safety_before_expiry_without_checking_app_use() {
        let origin = "https://sambee.example";
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.to_string(),
            browser_origin: origin.to_string(),
        };
        let runtime = Arc::new(FakeRuntime::with_session(runtime_session(origin)));
        runtime.health.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::Unavailable,
                app_use: AutomaticApplicationUse::Unavailable,
                discard_review: None,
            },
        );
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        service.health_cache.lock().unwrap().entries.insert(
            health_key(&scope, SESSION_ID),
            CachedHealth {
                checked_at: Instant::now() - PASSIVE_HEALTH_REFRESH_AFTER,
                app_use_checked_at: Some(Instant::now()),
                health: AutomaticSessionHealth {
                    local_safety: AutomaticLocalSafety::VerifiedSafe,
                    app_use: AutomaticApplicationUse::InUse(vec!["Microsoft Word".to_string()]),
                    discard_review: None,
                },
            },
        );
        let session_id = SESSION_ID.to_string();
        let initial = service.schedule_health(&scope, [&session_id], false).await;
        assert_eq!(initial[SESSION_ID].local_safety, NativeEditLocalSafety::VerifiedSafe);
        tokio::time::timeout(Duration::from_secs(1), runtime.health_checked.notified())
            .await
            .unwrap();
        let refreshed = service.schedule_health(&scope, [&session_id], false).await;
        assert_eq!(refreshed[SESSION_ID].local_safety, NativeEditLocalSafety::Unavailable);
        assert!(matches!(refreshed[SESSION_ID].app_use, NativeEditAppUse::InUse { .. }));
        assert_eq!(runtime.application_use_checks.load(Ordering::Relaxed), 0);
    }

    #[tokio::test]
    async fn perform_action_invalidates_health_cache_and_refreshes_expired_removal_health() {
        let (origin, _state, handle) = backend(BackendMode::Valid).await;
        let mut session = runtime_session(&origin);
        session.observation = ObservationState::NotWatching;
        let runtime = Arc::new(FakeRuntime::with_session(session));
        runtime.health.lock().unwrap().insert(
            SESSION_ID.to_string(),
            AutomaticSessionHealth {
                local_safety: AutomaticLocalSafety::VerifiedSafe,
                app_use: AutomaticApplicationUse::None,
                discard_review: None,
            },
        );
        let service = NativeEditStatusService::for_test(
            SambeeHttpClientStore::default(),
            Some(runtime.clone() as Arc<dyn NativeEditRuntimePort>),
        );
        let scope = VerifiedNativeEditScope {
            account_id: ACCOUNT_ID.to_string(),
            server_url: origin.clone(),
            browser_origin: origin,
        };
        let key = health_key(&scope, SESSION_ID);
        // Seed an expired cache entry showing Unverified; perform_action(RemoveLocalCopy)
        // must ignore the expired entry, refresh health from runtime, succeed, and invalidate cache.
        service.health_cache.lock().unwrap().entries.insert(
            key.clone(),
            CachedHealth {
                checked_at: Instant::now() - HEALTH_FRESHNESS - Duration::from_secs(5),
                app_use_checked_at: None,
                health: AutomaticSessionHealth {
                    local_safety: AutomaticLocalSafety::Unverified,
                    app_use: AutomaticApplicationUse::Unavailable,
                    discard_review: None,
                },
            },
        );

        let result = service
            .perform_action(
                &scope,
                &SensitiveBearer(ACCESS_TOKEN.to_string()),
                SESSION_ID,
                NativeEditActionId::RemoveLocalCopy,
                None,
            )
            .await
            .unwrap();
        assert!(result.accepted);
        assert_eq!(
            runtime.mutations.lock().unwrap().as_slice(),
            &[format!("{SESSION_ID}:remove_local_copy")]
        );
        assert!(!service.health_cache.lock().unwrap().entries.contains_key(&key));
        handle.abort();
    }

    #[test]
    fn transient_contract_failures_report_unavailable_not_update_required() {
        for (code, message) in [
            ("server_contract_unavailable", "Temporary 503"),
            ("server_contract_redirected", "Proxy redirect"),
        ] {
            let status = ContractAssessment::invalid(code, message).connection_status();
            assert_eq!(status.state, NativeEditConnectionState::Unavailable, "code={code}");
            assert_eq!(status.reason_code, "contract_unavailable");
            assert_eq!(status.reason, message);
        }

        for code in [
            "companion_server_update_required",
            "server_contract_unsupported",
            "server_contract_invalid",
        ] {
            let status = ContractAssessment::invalid(code, "Upgrade required").connection_status();
            assert_eq!(status.state, NativeEditConnectionState::UpdateRequired, "code={code}");
            assert_eq!(status.reason_code, "update_required");
        }

        let outdated_companion = ContractAssessment {
            server_contract_version: Some(CONTRACT_VERSION),
            supported: true,
            new_publications_enabled: true,
            receipt_lookup_enabled: true,
            companion_version_supported: Some(false),
            code: "supported",
            message: "Supported",
        };
        assert_eq!(
            outdated_companion.connection_status().state,
            NativeEditConnectionState::UpdateRequired
        );
    }
}
