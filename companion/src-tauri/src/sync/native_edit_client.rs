//! Version 1 HTTP client for automatic SMB native editing.
//!
//! This module only owns the versioned wire contract and HTTP transfer
//! behavior. It does not own worker state, watches, or UI behavior.

use std::fmt;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::time::Duration;

use reqwest::header::{ACCEPT, CONTENT_LENGTH, CONTENT_TYPE, PROXY_AUTHENTICATE, WWW_AUTHENTICATE};
use reqwest::{Body, Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use sha2::{Digest, Sha256};
use thiserror::Error;
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio_util::io::ReaderStream;

use crate::http_client::{classify_proxy_auth_intercept, format_proxy_auth_required_message, SambeeHttpClientStore};
use crate::sync::automatic::NativeEditPublicationMode;

/// Wire protocol version returned by the backend.
pub const NATIVE_EDIT_CONTRACT_VERSION: &str = "v1";

/// Numeric contract value sent in the grant exchange body.
pub const NATIVE_EDIT_CONTRACT_NUMBER: u8 = 1;

/// Header name for the Companion device identifier.
pub const NATIVE_EDIT_DEVICE_HEADER: &str = "X-Sambee-Companion-Device-ID";

/// Header name for the Companion protocol marker.
pub const NATIVE_EDIT_PROTOCOL_HEADER: &str = "X-Sambee-Companion-Protocol";

/// Header name for a short-lived lock capability.
pub const NATIVE_EDIT_LOCK_CAPABILITY_HEADER: &str = "X-Sambee-Native-Edit-Lock-Capability";

/// Header name for the hexadecimal SHA-256 of a raw publication body.
pub const NATIVE_EDIT_CONTENT_SHA256_HEADER: &str = "X-Sambee-Native-Edit-Content-SHA256";

/// Header name returned by the download endpoint.
pub const NATIVE_EDIT_DESTINATION_REVISION_HEADER: &str = "X-Sambee-Native-Edit-Destination-Revision";

/// Header value that prevents a V1 publication from using the legacy manual protocol.
pub const NATIVE_EDIT_PROTOCOL_VALUE: &str = "native-edit-v1";

const JSON_CONTENT_TYPE: &str = "application/json";
const BINARY_CONTENT_TYPE: &str = "application/octet-stream";
const SHORT_REQUEST_TIMEOUT_SECS: u64 = 30;
const TRANSFER_TIMEOUT_SECS: u64 = 600;
const MAX_JSON_RESPONSE_BYTES: usize = 1024 * 1024;
const MAX_PROXY_PREVIEW_BYTES: usize = 64 * 1024;
const TRANSFER_CHUNK_BYTES: usize = 256 * 1024;
const MAX_SAFE_ERROR_MESSAGE_BYTES: usize = 512;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RequestSemantics {
    Read,
    Mutating,
    Publication,
}

/// A UUID-like identifier used by the V1 native-edit contract.
///
/// The type keeps identifiers safe for URL path use and serializes them in the
/// canonical hyphenated form expected by the backend.
#[derive(Clone, Copy, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct NativeEditId(uuid::Uuid);

impl NativeEditId {
    pub fn parse(value: &str) -> Result<Self, NativeEditClientError> {
        let parsed =
            uuid::Uuid::parse_str(value).map_err(|_| NativeEditClientError::invalid_input("identifier", "must be a valid UUID"))?;
        Ok(Self(parsed))
    }

    pub fn new(value: uuid::Uuid) -> Self {
        Self(value)
    }
}

impl fmt::Debug for NativeEditId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_tuple("NativeEditId").field(&self.0).finish()
    }
}

impl fmt::Display for NativeEditId {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}", self.0.hyphenated())
    }
}

impl FromStr for NativeEditId {
    type Err = NativeEditClientError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::parse(value)
    }
}

impl Serialize for NativeEditId {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}

impl<'de> Deserialize<'de> for NativeEditId {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        uuid::Uuid::parse_str(&raw)
            .map(Self)
            .map_err(|_| D::Error::custom("expected a UUID string"))
    }
}

/// A validated lowercase hexadecimal SHA-256 digest.
#[derive(Clone, Eq, Hash, Ord, PartialEq, PartialOrd)]
pub struct NativeEditSha256(String);

impl NativeEditSha256 {
    pub fn parse(value: &str) -> Result<Self, NativeEditClientError> {
        if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)) {
            return Err(NativeEditClientError::invalid_input(
                "sha256",
                "must contain 64 lowercase hexadecimal characters",
            ));
        }
        Ok(Self(value.to_string()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for NativeEditSha256 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.debug_tuple("NativeEditSha256").field(&self.0).finish()
    }
}

impl fmt::Display for NativeEditSha256 {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl FromStr for NativeEditSha256 {
    type Err = NativeEditClientError;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        Self::parse(value)
    }
}

impl Serialize for NativeEditSha256 {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&self.0)
    }
}

impl<'de> Deserialize<'de> for NativeEditSha256 {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: Deserializer<'de>,
    {
        let raw = String::deserialize(deserializer)?;
        Self::parse(&raw).map_err(D::Error::custom)
    }
}

/// Plaintext bearer or capability material.
///
/// The normal formatting operations always redact this value. Use `as_str`
/// only at the point where the HTTP header or protected persistence layer
/// needs the secret.
#[derive(Clone, Eq, Hash, PartialEq)]
pub struct NativeEditSecret(String);

impl NativeEditSecret {
    pub fn new(value: impl Into<String>) -> Result<Self, NativeEditClientError> {
        let value = value.into();
        validate_secret("secret", &value)?;
        Ok(Self(value))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for NativeEditSecret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("NativeEditSecret([REDACTED])")
    }
}

impl fmt::Display for NativeEditSecret {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("[REDACTED]")
    }
}

/// Input for the single-use grant exchange endpoint.
#[derive(Clone, Eq, PartialEq)]
pub struct NativeEditGrantExchangeRequest {
    uri_token: NativeEditSecret,
    device_id: String,
    companion_version: String,
    platform: String,
    replace_unavailable_grant: bool,
    attach_only: bool,
    expected_grant_id: Option<NativeEditId>,
}

impl NativeEditGrantExchangeRequest {
    /// Create a V1 request for the current Companion build on Windows.
    pub fn for_current_companion(uri_token: impl Into<String>, device_id: impl Into<String>) -> Result<Self, NativeEditClientError> {
        Self::new(uri_token, device_id, env!("CARGO_PKG_VERSION"), "windows")
    }

    pub fn new(
        uri_token: impl Into<String>,
        device_id: impl Into<String>,
        companion_version: impl Into<String>,
        platform: impl Into<String>,
    ) -> Result<Self, NativeEditClientError> {
        let device_id = device_id.into();
        validate_device_id(&device_id)?;
        let companion_version = companion_version.into();
        if companion_version.trim().is_empty() || companion_version.chars().any(char::is_control) {
            return Err(NativeEditClientError::invalid_input(
                "companion_version",
                "must be a non-empty printable value",
            ));
        }
        let platform = platform.into();
        if platform.trim().is_empty() || platform.chars().any(char::is_control) {
            return Err(NativeEditClientError::invalid_input(
                "platform",
                "must be a non-empty printable value",
            ));
        }
        Ok(Self {
            uri_token: NativeEditSecret::new(uri_token)?,
            device_id,
            companion_version,
            platform,
            replace_unavailable_grant: false,
            attach_only: false,
            expected_grant_id: None,
        })
    }

    /// Allow the backend to replace an exact stored grant whose protected
    /// plaintext token is unavailable to Companion.
    pub fn set_replace_unavailable_grant(&mut self, replace_unavailable_grant: bool) {
        self.replace_unavailable_grant = replace_unavailable_grant;
        if replace_unavailable_grant {
            self.attach_only = false;
            self.expected_grant_id = None;
        }
    }

    /// Require exact-grant attachment without mutating or revoking grants on the server.
    #[cfg(any(windows, test))]
    pub fn set_attach_only(&mut self, expected_grant_id: NativeEditId) {
        self.attach_only = true;
        self.expected_grant_id = Some(expected_grant_id);
        self.replace_unavailable_grant = false;
    }

    #[cfg(test)]
    pub fn replace_unavailable_grant(&self) -> bool {
        self.replace_unavailable_grant
    }

    fn wire_body(&self) -> GrantExchangeBody<'_> {
        GrantExchangeBody {
            uri_token: self.uri_token.as_str(),
            device_id: &self.device_id,
            contract_version: Some(NATIVE_EDIT_CONTRACT_NUMBER),
            companion_version: Some(&self.companion_version),
            platform: Some(&self.platform),
            replace_unavailable_grant: self.replace_unavailable_grant,
            attach_only: self.attach_only,
            expected_grant_id: self.expected_grant_id,
        }
    }
}

impl fmt::Debug for NativeEditGrantExchangeRequest {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeEditGrantExchangeRequest")
            .field("uri_token", &"[REDACTED]")
            .field("device_id", &self.device_id)
            .field("companion_version", &self.companion_version)
            .field("platform", &self.platform)
            .field("replace_unavailable_grant", &self.replace_unavailable_grant)
            .field("attach_only", &self.attach_only)
            .field("expected_grant_id", &self.expected_grant_id)
            .finish()
    }
}

/// Durable grant returned by the grant exchange endpoint.
#[derive(Clone, Eq, PartialEq)]
pub struct NativeEditGrantContext {
    pub account_id: NativeEditId,
    pub grant_id: NativeEditId,
    /// Whether the exchange attached to a pre-existing active grant.
    pub attached: bool,
    pub device_id: String,
    pub server_scope: String,
    pub connection_id: NativeEditId,
    pub destination_revision: u64,
    pub canonical_target: String,
    pub expires_in: Option<u64>,
    pub max_companion_concurrent_publications: u32,
    grant_token: NativeEditSecret,
}

impl NativeEditGrantContext {
    /// Reconstruct a grant after its protected local credential is decrypted.
    #[allow(clippy::too_many_arguments)]
    pub fn from_stored(
        account_id: NativeEditId,
        grant_id: NativeEditId,
        grant_token: NativeEditSecret,
        device_id: impl Into<String>,
        server_scope: impl Into<String>,
        connection_id: NativeEditId,
        destination_revision: u64,
        canonical_target: impl Into<String>,
        max_companion_concurrent_publications: u32,
    ) -> Result<Self, NativeEditClientError> {
        let device_id = device_id.into();
        validate_device_id(&device_id)?;
        let server_scope = server_scope.into();
        validate_nonempty_label("server_scope", &server_scope)?;
        let canonical_target = canonical_target.into();
        validate_canonical_target(&canonical_target)?;
        Ok(Self {
            account_id,
            grant_id,
            attached: false,
            grant_token,
            device_id,
            server_scope,
            connection_id,
            destination_revision,
            canonical_target,
            expires_in: None,
            max_companion_concurrent_publications,
        })
    }

    pub fn grant_token(&self) -> &NativeEditSecret {
        &self.grant_token
    }
}

impl fmt::Debug for NativeEditGrantContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeEditGrantContext")
            .field("account_id", &self.account_id)
            .field("grant_id", &self.grant_id)
            .field("grant_token", &"[REDACTED]")
            .field("attached", &self.attached)
            .field("device_id", &self.device_id)
            .field("server_scope", &self.server_scope)
            .field("connection_id", &self.connection_id)
            .field("destination_revision", &self.destination_revision)
            .field("canonical_target", &self.canonical_target)
            .field("expires_in", &self.expires_in)
            .field("max_companion_concurrent_publications", &self.max_companion_concurrent_publications)
            .finish()
    }
}

/// Short-lived operation authorization and lock capability.
#[derive(Clone, Eq, PartialEq)]
pub struct NativeEditOperationContext {
    pub lock_id: NativeEditId,
    pub operation_id: String,
    pub device_id: String,
    pub destination_revision: u64,
    lock_capability: NativeEditSecret,
    operation_token: NativeEditSecret,
}

impl fmt::Debug for NativeEditOperationContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeEditOperationContext")
            .field("lock_id", &self.lock_id)
            .field("operation_id", &self.operation_id)
            .field("device_id", &self.device_id)
            .field("destination_revision", &self.destination_revision)
            .field("lock_capability", &"[REDACTED]")
            .field("operation_token", &"[REDACTED]")
            .finish()
    }
}

/// Exact remote state reconciled while a lock is acquired or renewed.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case", deny_unknown_fields)]
pub enum NativeEditRemoteState {
    Present,
    Missing,
    MissingParent,
}

/// Exact remote content result reconciled by the backend.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditRemoteContent {
    pub state: NativeEditRemoteState,
    pub sha256: Option<NativeEditSha256>,
    pub size: Option<u64>,
    pub parent_exists: bool,
}

/// Complete lock context returned by acquire and renew.
#[derive(Clone, Eq, PartialEq)]
pub struct NativeEditLockContext {
    pub lock_id: NativeEditId,
    pub operation_expires_in: u64,
    pub renew_after_seconds: u64,
    pub destination_revision: u64,
    pub canonical_target: String,
    pub remote_content: NativeEditRemoteContent,
    pub created_at: String,
    operation: NativeEditOperationContext,
}

impl NativeEditLockContext {
    pub fn operation(&self) -> &NativeEditOperationContext {
        &self.operation
    }
}

impl fmt::Debug for NativeEditLockContext {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeEditLockContext")
            .field("lock_id", &self.lock_id)
            .field("operation_expires_in", &self.operation_expires_in)
            .field("renew_after_seconds", &self.renew_after_seconds)
            .field("destination_revision", &self.destination_revision)
            .field("canonical_target", &self.canonical_target)
            .field("remote_content", &self.remote_content)
            .field("created_at", &self.created_at)
            .field("operation", &self.operation)
            .finish()
    }
}

/// Durable publication state.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditSaveState {
    Ready,
    Streaming,
    Dispatching,
    Published,
    Failed,
    Uncertain,
}

/// Backend knowledge about whether SMB publication happened.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditPublicationCertainty {
    #[serde(rename = "not_dispatched")]
    NotDispatched,
    #[serde(rename = "confirmed_published")]
    Published,
    #[serde(rename = "confirmed_failed")]
    Failed,
    Unknown,
}

/// Exact request for one durable save ID.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditSaveIntentRequest {
    pub save_id: NativeEditId,
    pub destination_revision: u64,
    pub content_sha256: NativeEditSha256,
    pub content_size: u64,
    pub publication_mode: NativeEditPublicationMode,
    pub baseline_sha256: Option<NativeEditSha256>,
    pub remote_sha256: Option<NativeEditSha256>,
}

/// Snapshot facts needed to fence a save ID before its intent exists.
#[derive(Serialize)]
pub struct UnstartedPublication {
    pub publication_mode: NativeEditPublicationMode,
    pub content_sha256: NativeEditSha256,
    pub content_size: u64,
}

/// Exact destination fence recorded by the backend.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditDestination {
    pub connection_id: NativeEditId,
    pub destination_revision: u64,
    pub server_scope: String,
    pub host: String,
    pub port: u16,
    pub share: String,
    pub path_prefix: String,
    pub canonical_target: String,
    pub publication_path: String,
}

/// Exact response from intent creation, upload, and receipt lookup.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditPublicationResponse {
    pub contract_version: String,
    pub save_id: NativeEditId,
    pub state: NativeEditSaveState,
    pub publication_certainty: NativeEditPublicationCertainty,
    pub destination: NativeEditDestination,
    pub content_sha256: NativeEditSha256,
    pub content_size: u64,
    pub created_at: String,
    pub updated_at: String,
    pub reused: bool,
    pub completed_at: Option<String>,
    pub failure_code: Option<String>,
    pub failure_message: Option<String>,
    pub failure_retryable: bool,
    pub receipt_available: bool,
}

/// Result from a lock heartbeat.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditHeartbeatResponse {
    pub ok: bool,
    pub lock_expires_in: u64,
    pub operation_expires_in: u64,
}

/// Result from a lock release.
#[derive(Clone, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct NativeEditReleaseResponse {
    pub released: bool,
}

/// Verified download result.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NativeEditDownloadResult {
    pub bytes_written: u64,
    pub sha256: NativeEditSha256,
}

/// Sanitized backend problem details.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct NativeEditBackendProblem {
    pub status: u16,
    pub code: Option<String>,
    pub message: String,
    pub recoverable: bool,
    pub mutation_uncertain: bool,
    pub retry_after_ms: Option<u64>,
}

/// Stable retry direction for the worker.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NativeEditRetryPolicy {
    /// The client proved that no mutation can have happened.
    SafeToRetry,
    /// The caller must use receipt lookup and must not upload again.
    ReceiptLookupRequired,
    /// The client has no conclusive outcome and no receipt target is available.
    DoNotReplay,
    /// The caller must inspect the backend problem or repair local state.
    ManualRecovery,
}

/// Error returned by the V1 client.
#[derive(Debug, Error)]
pub enum NativeEditClientError {
    #[error("{message}")]
    ProxyAuthenticationRequired { message: String },

    #[error("The Sambee native-edit client configuration is invalid: {message}")]
    ClientConfiguration { message: String },

    #[error("The {field} is invalid: {message}")]
    InvalidInput { field: &'static str, message: &'static str },

    #[error("The Sambee server requires a Companion or contract upgrade: {problem:?}")]
    UnsupportedOrUpgrade { problem: NativeEditBackendProblem },

    #[error("The native-edit authorization expired or was revoked: {problem:?}")]
    AuthorizationExpiredOrRevoked { problem: NativeEditBackendProblem },

    #[error("The native-edit lock cannot be used: {problem:?}")]
    LockConflictOrLost { problem: NativeEditBackendProblem },

    #[error("The native-edit destination changed: {problem:?}")]
    DestinationChanged { problem: NativeEditBackendProblem },

    #[error("Access to the native-edit target was revoked: {problem:?}")]
    AccessRevoked { problem: NativeEditBackendProblem },

    #[error("The native-edit content or destination conflicts: {problem:?}")]
    ContentConflict { problem: NativeEditBackendProblem },

    #[error("The native-edit request failed before dispatch and may be retried: {message}")]
    RetryablePreDispatch {
        operation: &'static str,
        message: String,
        retry_after_ms: Option<u64>,
        #[source]
        source: Option<reqwest::Error>,
    },

    #[error("The SMB backend cannot perform protected native-edit publication: {problem:?}")]
    UnsupportedSmbPublication { problem: NativeEditBackendProblem },

    #[error("The native-edit result is uncertain; do not replay the request: {message}")]
    ResultUncertain {
        operation: &'static str,
        save_id: Option<NativeEditId>,
        message: String,
    },

    #[error("The native-edit body failed verification: {message}")]
    BodyVerificationFailure {
        operation: &'static str,
        message: String,
        expected_size: Option<u64>,
        actual_size: Option<u64>,
        expected_sha256: Option<NativeEditSha256>,
        actual_sha256: Option<NativeEditSha256>,
    },

    #[error("The native-edit HTTP transport failed during {operation}")]
    HttpTransport {
        operation: &'static str,
        #[source]
        source: reqwest::Error,
    },

    #[error("The local native-edit file operation failed during {operation} for {path}")]
    LocalIo {
        operation: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },

    #[error("The Sambee native-edit server returned an invalid {operation} response: {message}")]
    InvalidResponse { operation: &'static str, message: String },

    #[error("The Sambee native-edit server rejected {operation}: HTTP {problem:?}")]
    BackendRejected {
        operation: &'static str,
        problem: NativeEditBackendProblem,
    },
}

impl NativeEditClientError {
    fn invalid_input(field: &'static str, message: &'static str) -> Self {
        Self::InvalidInput { field, message }
    }

    pub fn is_proxy_auth_required(&self) -> bool {
        matches!(self, Self::ProxyAuthenticationRequired { .. })
    }

    #[cfg(any(windows, test))]
    pub fn is_grant_replacement_required(&self) -> bool {
        matches!(
            self,
            Self::BackendRejected { problem, .. }
                if problem.status == StatusCode::CONFLICT.as_u16()
                    && problem.code.as_deref() == Some("grant_replacement_required")
        )
    }

    #[cfg(any(windows, test))]
    pub fn retry_after_ms(&self) -> Option<u64> {
        match self {
            Self::RetryablePreDispatch { retry_after_ms, .. } => *retry_after_ms,
            Self::LockConflictOrLost { problem }
            | Self::BackendRejected { problem, .. }
            | Self::ContentConflict { problem }
            | Self::AuthorizationExpiredOrRevoked { problem }
            | Self::DestinationChanged { problem }
            | Self::AccessRevoked { problem }
            | Self::UnsupportedOrUpgrade { problem }
            | Self::UnsupportedSmbPublication { problem } => problem.retry_after_ms,
            _ => None,
        }
    }

    pub fn retry_policy(&self) -> NativeEditRetryPolicy {
        match self {
            Self::ProxyAuthenticationRequired { .. } | Self::RetryablePreDispatch { .. } => NativeEditRetryPolicy::SafeToRetry,
            Self::HttpTransport { .. } => NativeEditRetryPolicy::SafeToRetry,
            Self::ResultUncertain { save_id: Some(_), .. } => NativeEditRetryPolicy::ReceiptLookupRequired,
            Self::ResultUncertain { save_id: None, .. } => NativeEditRetryPolicy::DoNotReplay,
            Self::BodyVerificationFailure { .. } => NativeEditRetryPolicy::ManualRecovery,
            _ => NativeEditRetryPolicy::ManualRecovery,
        }
    }

    pub fn is_request_replay_safe(&self) -> bool {
        self.retry_policy() == NativeEditRetryPolicy::SafeToRetry
    }

    #[cfg(test)]
    pub fn requires_receipt_lookup(&self) -> bool {
        self.retry_policy() == NativeEditRetryPolicy::ReceiptLookupRequired
    }
}

/// Reverse-proxy-aware typed HTTP client for native-edit V1.
#[derive(Clone)]
pub struct NativeEditClient {
    server_url: Url,
    http: Client,
}

impl NativeEditClient {
    pub fn new(server_url: &str, http_clients: &SambeeHttpClientStore) -> Result<Self, NativeEditClientError> {
        let server_url = normalize_server_url(server_url)?;
        let normalized = normalized_server_string(&server_url);
        let http = http_clients
            .client_for_server_no_redirects(&normalized)
            .map_err(|message| NativeEditClientError::ClientConfiguration { message })?;
        Ok(Self { server_url, http })
    }

    pub fn server_url(&self) -> String {
        normalized_server_string(&self.server_url)
    }

    #[cfg(windows)]
    pub(crate) async fn request_recovery_token(
        &self,
        bearer: &str,
        connection_id: NativeEditId,
        canonical_target: &str,
        destination_revision: &str,
    ) -> Result<String, NativeEditClientError> {
        const OPERATION: &str = "native-edit authorization recovery";
        #[derive(Deserialize)]
        struct Bootstrap {
            contract_version: String,
            uri_token: String,
            destination_revision: u64,
            canonical_target: String,
        }

        let request = self
            .request_builder(Method::POST, &["bootstrap"], None, SHORT_REQUEST_TIMEOUT_SECS)
            .bearer_auth(bearer)
            .json(&serde_json::json!({
                "contract_version": NATIVE_EDIT_CONTRACT_VERSION,
                "companion_version": env!("CARGO_PKG_VERSION"),
                "platform": "windows",
                "connection_id": connection_id,
                "path": canonical_target,
            }));
        let response: Bootstrap = self
            .send_json(request, OPERATION, RequestSemantics::Mutating, None, &[bearer])
            .await?;
        if response.contract_version != NATIVE_EDIT_CONTRACT_VERSION
            || response.destination_revision.to_string() != destination_revision
            || response.canonical_target != canonical_target
        {
            return Err(uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The Sambee authorization response does not match the retained editing target",
            ));
        }
        Ok(response.uri_token)
    }

    pub async fn exchange_grant(
        &self,
        input: &NativeEditGrantExchangeRequest,
        existing_local_grant: Option<&NativeEditGrantContext>,
    ) -> Result<NativeEditGrantContext, NativeEditClientError> {
        const OPERATION: &str = "grant exchange";
        let body = input.wire_body();
        let request = self
            .request_builder(Method::POST, &["grants", "exchange"], None, SHORT_REQUEST_TIMEOUT_SECS)
            .json(&body);
        let wire: GrantExchangeResponse = self
            .send_json(request, OPERATION, RequestSemantics::Mutating, None, &[input.uri_token.as_str()])
            .await?;
        if wire.contract_version != NATIVE_EDIT_CONTRACT_VERSION {
            return Err(uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The grant response uses an unsupported contract version",
            ));
        }
        if wire.device_id != input.device_id {
            return Err(uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The grant response device does not match the request",
            ));
        }
        validate_nonempty_label("server_scope", &wire.server_scope).map_err(|_| {
            uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The grant response contains an invalid server scope",
            )
        })?;
        validate_canonical_target(&wire.canonical_target).map_err(|_| {
            uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The grant response contains an invalid canonical target",
            )
        })?;
        Self::grant_context_from_wire(wire, existing_local_grant, OPERATION)
    }

    pub async fn acquire_lock(&self, grant: &NativeEditGrantContext) -> Result<NativeEditLockContext, NativeEditClientError> {
        const OPERATION: &str = "lock acquire";
        let body = LockRequest {
            destination_revision: grant.destination_revision,
        };
        let request = self
            .grant_request_with_timeout(Method::POST, &["locks"], grant, TRANSFER_TIMEOUT_SECS)
            .json(&body);
        let wire: LockResponse = self
            .send_json(request, OPERATION, RequestSemantics::Mutating, None, &[grant.grant_token.as_str()])
            .await?;
        Self::lock_context_from_wire(wire, grant, OPERATION)
    }

    /// Revoke the target's own background grant on the Sambee server.
    pub async fn revoke_grant(&self, grant: &NativeEditGrantContext) -> Result<(), NativeEditClientError> {
        const OPERATION: &str = "grant revoke";
        #[derive(Deserialize)]
        struct RevokeResponse {
            status: String,
        }
        let request = self.grant_request(Method::POST, &["grants", "revoke"], grant);
        let response: RevokeResponse = self
            .send_json(request, OPERATION, RequestSemantics::Mutating, None, &[grant.grant_token.as_str()])
            .await?;
        if response.status != "revoked" {
            return Err(uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The grant revocation response did not confirm revocation",
            ));
        }
        Ok(())
    }

    pub async fn heartbeat(&self, operation: &NativeEditOperationContext) -> Result<NativeEditHeartbeatResponse, NativeEditClientError> {
        const OPERATION: &str = "lock heartbeat";
        let lock_id = operation.lock_id.to_string();
        let body = LockControlBody {
            lock_capability: operation.lock_capability.as_str(),
        };
        let request = self
            .operation_request(
                Method::POST,
                &["locks", &lock_id, "heartbeat"],
                operation,
                false,
                SHORT_REQUEST_TIMEOUT_SECS,
            )
            .json(&body);
        let response: NativeEditHeartbeatResponse = self
            .send_json(request, OPERATION, RequestSemantics::Mutating, None, &operation.secrets())
            .await?;
        if !response.ok {
            return Err(uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The heartbeat response did not confirm the lock",
            ));
        }
        Ok(response)
    }

    pub async fn release_lock(&self, operation: &NativeEditOperationContext) -> Result<NativeEditReleaseResponse, NativeEditClientError> {
        const OPERATION: &str = "lock release";
        let lock_id = operation.lock_id.to_string();
        let body = LockControlBody {
            lock_capability: operation.lock_capability.as_str(),
        };
        let request = self
            .operation_request(Method::DELETE, &["locks", &lock_id], operation, false, SHORT_REQUEST_TIMEOUT_SECS)
            .json(&body);
        let response: NativeEditReleaseResponse = self
            .send_json(request, OPERATION, RequestSemantics::Mutating, None, &operation.secrets())
            .await?;
        if !response.released {
            return Err(uncertain_or_invalid(
                OPERATION,
                RequestSemantics::Mutating,
                None,
                "The release response did not confirm the lock release",
            ));
        }
        Ok(response)
    }

    /// Stream the initial or renewed SMB original into a caller-owned file.
    async fn download_to_file(
        &self,
        lock: &NativeEditLockContext,
        destination: &mut tokio::fs::File,
    ) -> Result<NativeEditDownloadResult, NativeEditClientError> {
        const OPERATION: &str = "initial download";
        let (expected_size, expected_sha256) = download_expectation(lock)?;
        destination.set_len(0).await.map_err(|source| NativeEditClientError::LocalIo {
            operation: OPERATION,
            path: PathBuf::from("<caller-supplied-file-handle>"),
            source,
        })?;
        tokio::io::AsyncSeekExt::rewind(destination)
            .await
            .map_err(|source| NativeEditClientError::LocalIo {
                operation: OPERATION,
                path: PathBuf::from("<caller-supplied-file-handle>"),
                source,
            })?;

        let lock_id = lock.lock_id.to_string();
        let request = self.operation_request(
            Method::GET,
            &["locks", &lock_id, "download"],
            lock.operation(),
            true,
            TRANSFER_TIMEOUT_SECS,
        );
        let response = self.send_request(request, OPERATION, RequestSemantics::Read, None).await?;
        let downloaded = self
            .download_response(response, lock, destination, expected_size, expected_sha256)
            .await?;
        destination
            .sync_all()
            .await
            .map_err(|source| NativeEditClientError::LocalIo {
                operation: OPERATION,
                path: PathBuf::from("<caller-supplied-file-handle>"),
                source,
            })?;
        Ok(downloaded)
    }

    /// Safely create a caller-selected file and stream the download into it.
    ///
    /// An existing file is not replaced. A file created by this method is
    /// removed again if the download or verification fails.
    pub async fn download_to_path(
        &self,
        lock: &NativeEditLockContext,
        path: &Path,
    ) -> Result<NativeEditDownloadResult, NativeEditClientError> {
        const OPERATION: &str = "initial download";
        let mut file = tokio::fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .read(true)
            .open(path)
            .await
            .map_err(|source| NativeEditClientError::LocalIo {
                operation: OPERATION,
                path: path.to_path_buf(),
                source,
            })?;
        match self.download_to_file(lock, &mut file).await {
            Ok(result) => Ok(result),
            Err(error) => {
                drop(file);
                let _ = tokio::fs::remove_file(path).await;
                Err(error)
            }
        }
    }

    pub async fn create_publication_intent(
        &self,
        operation: &NativeEditOperationContext,
        input: &NativeEditSaveIntentRequest,
    ) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
        const OPERATION: &str = "publication intent";
        if input.destination_revision != operation.destination_revision {
            return Err(NativeEditClientError::invalid_input(
                "destination_revision",
                "does not match the active operation",
            ));
        }
        let request = self
            .operation_request(
                Method::POST,
                &["publications", "intents"],
                operation,
                true,
                SHORT_REQUEST_TIMEOUT_SECS,
            )
            .json(input);
        let response = self
            .send_json(
                request,
                OPERATION,
                RequestSemantics::Mutating,
                Some(input.save_id),
                &operation.secrets(),
            )
            .await?;
        validate_publication_response(response, input.save_id, OPERATION, RequestSemantics::Mutating)
    }

    /// Reserve a lockless Save as copy intent authenticated by the background grant.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub async fn create_save_as_copy_intent(
        &self,
        grant: &NativeEditGrantContext,
        input: &NativeEditSaveIntentRequest,
    ) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
        const OPERATION: &str = "save-as-copy intent";
        if input.publication_mode != NativeEditPublicationMode::SaveAsCopy {
            return Err(NativeEditClientError::invalid_input(
                "publication_mode",
                "must be save_as_copy",
            ));
        }
        if input.destination_revision != grant.destination_revision {
            return Err(NativeEditClientError::invalid_input(
                "destination_revision",
                "does not match the active grant",
            ));
        }
        let request = self
            .grant_request(Method::POST, &["publications", "save-as-copy", "intents"], grant)
            .json(input);
        let response = self
            .send_json(
                request,
                OPERATION,
                RequestSemantics::Mutating,
                Some(input.save_id),
                &[grant.grant_token.as_str()],
            )
            .await?;
        validate_publication_response(response, input.save_id, OPERATION, RequestSemantics::Mutating)
    }

    async fn open_verified_publication_body(
        intent: &NativeEditPublicationResponse,
        immutable_path: &Path,
        operation: &'static str,
    ) -> Result<Body, NativeEditClientError> {
        validate_publication_basics(intent).map_err(|message| NativeEditClientError::InvalidResponse { operation, message })?;
        if intent.state != NativeEditSaveState::Ready || intent.publication_certainty != NativeEditPublicationCertainty::NotDispatched {
            return Err(NativeEditClientError::invalid_input(
                "publication_intent",
                "must be ready and not previously dispatched",
            ));
        }

        let file = tokio::fs::File::open(immutable_path)
            .await
            .map_err(|_source| NativeEditClientError::RetryablePreDispatch {
                operation,
                message: "The immutable publication file could not be opened before dispatch".to_string(),
                retry_after_ms: None,
                source: None,
            })?;
        let metadata = file
            .metadata()
            .await
            .map_err(|_source| NativeEditClientError::RetryablePreDispatch {
                operation,
                message: "The immutable publication file metadata could not be read before dispatch".to_string(),
                retry_after_ms: None,
                source: None,
            })?;
        if !metadata.is_file() {
            return Err(NativeEditClientError::BodyVerificationFailure {
                operation,
                message: "The publication source is not a regular file".to_string(),
                expected_size: Some(intent.content_size),
                actual_size: None,
                expected_sha256: Some(intent.content_sha256.clone()),
                actual_sha256: None,
            });
        }
        if metadata.len() != intent.content_size {
            return Err(NativeEditClientError::BodyVerificationFailure {
                operation,
                message: "The publication source length does not match the durable save intent".to_string(),
                expected_size: Some(intent.content_size),
                actual_size: Some(metadata.len()),
                expected_sha256: Some(intent.content_sha256.clone()),
                actual_sha256: None,
            });
        }

        Ok(Body::wrap_stream(ReaderStream::with_capacity(file, TRANSFER_CHUNK_BYTES)))
    }

    /// Stream an immutable local file as a raw publication body.
    ///
    /// The save intent supplies the one allowed size and digest. This method
    /// never retries the PUT. After an uncertain result, call
    /// [`Self::lookup_publication`] instead.
    pub async fn publish_content_from_path(
        &self,
        operation: &NativeEditOperationContext,
        intent: &NativeEditPublicationResponse,
        immutable_path: &Path,
    ) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
        const OPERATION: &str = "publication content upload";
        let body = Self::open_verified_publication_body(intent, immutable_path, OPERATION).await?;
        let request = self.publication_request(operation, intent, body);
        let response: NativeEditPublicationResponse = self
            .send_json(
                request,
                OPERATION,
                RequestSemantics::Publication,
                Some(intent.save_id),
                &operation.secrets(),
            )
            .await?;
        validate_publication_response(response, intent.save_id, OPERATION, RequestSemantics::Publication)
    }

    /// Stream a Save as copy snapshot without holding an edit lock on the original.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub async fn publish_save_as_copy_content_from_path(
        &self,
        grant: &NativeEditGrantContext,
        intent: &NativeEditPublicationResponse,
        immutable_path: &Path,
    ) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
        const OPERATION: &str = "save-as-copy content upload";
        let body = Self::open_verified_publication_body(intent, immutable_path, OPERATION).await?;
        let save_id = intent.save_id.to_string();
        let request = self
            .grant_request_with_timeout(
                Method::PUT,
                &["publications", "save-as-copy", &save_id, "content"],
                grant,
                TRANSFER_TIMEOUT_SECS,
            )
            .header(CONTENT_TYPE, BINARY_CONTENT_TYPE)
            .header(CONTENT_LENGTH, intent.content_size.to_string())
            .header(NATIVE_EDIT_CONTENT_SHA256_HEADER, intent.content_sha256.as_str())
            .body(body);
        let response: NativeEditPublicationResponse = self
            .send_json(
                request,
                OPERATION,
                RequestSemantics::Publication,
                Some(intent.save_id),
                &[grant.grant_token.as_str()],
            )
            .await?;
        validate_publication_response(response, intent.save_id, OPERATION, RequestSemantics::Publication)
    }

    /// Atomically fence a READY intent or, with pre-upload proof, an absent intent.
    pub async fn cancel_publication(
        &self,
        grant: &NativeEditGrantContext,
        save_id: NativeEditId,
        unstarted: Option<&UnstartedPublication>,
    ) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
        const OPERATION: &str = "publication cancel";
        let save_id_segment = save_id.to_string();
        let request = self.grant_request(Method::POST, &["publications", &save_id_segment, "cancel"], grant);
        let request = match unstarted {
            Some(content) => request.json(content),
            None => request,
        };
        let response = self
            .send_json(
                request,
                OPERATION,
                RequestSemantics::Mutating,
                Some(save_id),
                &[grant.grant_token.as_str()],
            )
            .await?;
        validate_publication_response(response, save_id, OPERATION, RequestSemantics::Mutating)
    }

    /// Read a durable publication receipt with the grant.
    ///
    /// This request is always GET-only and never sends file content.
    pub async fn lookup_publication(
        &self,
        grant: &NativeEditGrantContext,
        save_id: NativeEditId,
    ) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
        const OPERATION: &str = "publication receipt lookup";
        let save_id_segment = save_id.to_string();
        let request = self.grant_request(Method::GET, &["publications", &save_id_segment], grant);
        let response = self
            .send_json(
                request,
                OPERATION,
                RequestSemantics::Read,
                Some(save_id),
                &[grant.grant_token.as_str()],
            )
            .await?;
        validate_publication_response(response, save_id, OPERATION, RequestSemantics::Read)
    }

    fn lock_context_from_wire(
        wire: LockResponse,
        grant: &NativeEditGrantContext,
        operation_name: &'static str,
    ) -> Result<NativeEditLockContext, NativeEditClientError> {
        let semantics = RequestSemantics::Mutating;
        if wire.contract_version != NATIVE_EDIT_CONTRACT_VERSION {
            return Err(uncertain_or_invalid(
                operation_name,
                semantics,
                None,
                "The lock response uses an unsupported contract version",
            ));
        }

        if wire.destination_revision != grant.destination_revision || wire.canonical_target != grant.canonical_target {
            return Err(NativeEditClientError::DestinationChanged {
                problem: NativeEditBackendProblem {
                    status: StatusCode::CONFLICT.as_u16(),
                    code: Some("destination_revision_mismatch".to_string()),
                    message: "The lock response does not match the grant destination fence".to_string(),
                    recoverable: false,
                    mutation_uncertain: false,
                    retry_after_ms: None,
                },
            });
        }
        validate_operation_id(&wire.operation_id)?;
        validate_remote_content(&wire.remote_content).map_err(|message| uncertain_or_invalid(operation_name, semantics, None, message))?;
        let lock_capability = NativeEditSecret::new(wire.lock_capability)
            .map_err(|_| uncertain_or_invalid(operation_name, semantics, None, "The lock response contains an invalid capability"))?;
        let operation_token = NativeEditSecret::new(wire.operation_token).map_err(|_| {
            uncertain_or_invalid(
                operation_name,
                semantics,
                None,
                "The lock response contains an invalid operation token",
            )
        })?;
        let operation = NativeEditOperationContext {
            lock_id: wire.lock_id,
            operation_id: wire.operation_id,
            device_id: grant.device_id.clone(),
            destination_revision: wire.destination_revision,
            lock_capability,
            operation_token,
        };
        Ok(NativeEditLockContext {
            lock_id: wire.lock_id,
            operation_expires_in: wire.operation_expires_in,
            renew_after_seconds: wire.renew_after_seconds,
            destination_revision: wire.destination_revision,
            canonical_target: wire.canonical_target,
            remote_content: wire.remote_content,
            created_at: wire.created_at,
            operation,
        })
    }

    fn grant_context_from_wire(
        wire: GrantExchangeResponse,
        existing_local_grant: Option<&NativeEditGrantContext>,
        operation: &'static str,
    ) -> Result<NativeEditGrantContext, NativeEditClientError> {
        if wire.contract_version != NATIVE_EDIT_CONTRACT_VERSION {
            return Err(uncertain_or_invalid(
                operation,
                RequestSemantics::Mutating,
                None,
                "The grant response uses an unsupported contract version",
            ));
        }
        validate_nonempty_label("server_scope", &wire.server_scope).map_err(|_| {
            uncertain_or_invalid(
                operation,
                RequestSemantics::Mutating,
                None,
                "The grant response contains an invalid server scope",
            )
        })?;
        validate_canonical_target(&wire.canonical_target).map_err(|_| {
            uncertain_or_invalid(
                operation,
                RequestSemantics::Mutating,
                None,
                "The grant response contains an invalid canonical target",
            )
        })?;

        let grant_token = if wire.attached {
            if wire.grant_token.is_some() {
                return Err(uncertain_or_invalid(
                    operation,
                    RequestSemantics::Mutating,
                    None,
                    "An attached grant response must not contain a new grant token",
                ));
            }
            let existing = existing_local_grant.ok_or_else(|| NativeEditClientError::AuthorizationExpiredOrRevoked {
                problem: NativeEditBackendProblem {
                    status: StatusCode::UNAUTHORIZED.as_u16(),
                    code: Some("attached_grant_not_found".to_string()),
                    message: "The server attached to an existing grant, but no matching protected local grant is available".to_string(),
                    recoverable: false,
                    mutation_uncertain: false,
                    retry_after_ms: None,
                },
            })?;
            if existing.grant_id != wire.grant_id
                || existing.account_id != wire.account_id
                || existing.device_id != wire.device_id
                || existing.server_scope != wire.server_scope
                || existing.connection_id != wire.connection_id
                || existing.destination_revision != wire.destination_revision
                || existing.canonical_target != wire.canonical_target
            {
                return Err(NativeEditClientError::AuthorizationExpiredOrRevoked {
                    problem: NativeEditBackendProblem {
                        status: StatusCode::UNAUTHORIZED.as_u16(),
                        code: Some("attached_grant_mismatch".to_string()),
                        message: "The server-attached grant does not match the protected local grant".to_string(),
                        recoverable: false,
                        mutation_uncertain: false,
                        retry_after_ms: None,
                    },
                });
            }
            existing.grant_token.clone()
        } else {
            let token = wire.grant_token.ok_or_else(|| {
                uncertain_or_invalid(
                    operation,
                    RequestSemantics::Mutating,
                    None,
                    "A newly issued grant response is missing its grant token",
                )
            })?;
            NativeEditSecret::new(token).map_err(|_| {
                uncertain_or_invalid(
                    operation,
                    RequestSemantics::Mutating,
                    None,
                    "The grant response contains invalid bearer material",
                )
            })?
        };

        Ok(NativeEditGrantContext {
            account_id: wire.account_id,
            grant_id: wire.grant_id,
            attached: wire.attached,
            grant_token,
            device_id: wire.device_id,
            server_scope: wire.server_scope,
            connection_id: wire.connection_id,
            destination_revision: wire.destination_revision,
            canonical_target: wire.canonical_target,
            expires_in: wire.expires_in,
            max_companion_concurrent_publications: wire.max_companion_concurrent_publications,
        })
    }

    fn request_builder(&self, method: Method, segments: &[&str], device_id: Option<&str>, timeout_secs: u64) -> RequestBuilder {
        let mut request = self
            .http
            .request(method, self.endpoint_url(segments))
            .timeout(Duration::from_secs(timeout_secs))
            .header(ACCEPT, JSON_CONTENT_TYPE)
            .header(NATIVE_EDIT_PROTOCOL_HEADER, NATIVE_EDIT_PROTOCOL_VALUE);
        if let Some(device_id) = device_id {
            request = request.header(NATIVE_EDIT_DEVICE_HEADER, device_id);
        }
        request
    }

    fn grant_request(&self, method: Method, segments: &[&str], grant: &NativeEditGrantContext) -> RequestBuilder {
        self.grant_request_with_timeout(method, segments, grant, SHORT_REQUEST_TIMEOUT_SECS)
    }

    fn grant_request_with_timeout(
        &self,
        method: Method,
        segments: &[&str],
        grant: &NativeEditGrantContext,
        timeout_secs: u64,
    ) -> RequestBuilder {
        self.request_builder(method, segments, Some(&grant.device_id), timeout_secs)
            .bearer_auth(grant.grant_token.as_str())
    }

    fn operation_request(
        &self,
        method: Method,
        segments: &[&str],
        operation: &NativeEditOperationContext,
        with_lock_capability: bool,
        timeout_secs: u64,
    ) -> RequestBuilder {
        let mut request = self
            .request_builder(method, segments, Some(&operation.device_id), timeout_secs)
            .bearer_auth(operation.operation_token.as_str());
        if with_lock_capability {
            request = request.header(NATIVE_EDIT_LOCK_CAPABILITY_HEADER, operation.lock_capability.as_str());
        }
        request
    }

    fn publication_request(
        &self,
        operation: &NativeEditOperationContext,
        intent: &NativeEditPublicationResponse,
        body: Body,
    ) -> RequestBuilder {
        let save_id = intent.save_id.to_string();
        self.operation_request(
            Method::PUT,
            &["publications", &save_id, "content"],
            operation,
            true,
            TRANSFER_TIMEOUT_SECS,
        )
        .header(CONTENT_TYPE, BINARY_CONTENT_TYPE)
        .header(CONTENT_LENGTH, intent.content_size.to_string())
        .header(NATIVE_EDIT_CONTENT_SHA256_HEADER, intent.content_sha256.as_str())
        .body(body)
    }

    fn endpoint_url(&self, segments: &[&str]) -> Url {
        let mut url = self.server_url.clone();
        {
            let mut path = url.path_segments_mut().expect("normalized HTTP URL is always hierarchical");
            path.pop_if_empty();
            path.extend(["api", "companion", "native-edit", "v1"].iter().copied());
            path.extend(segments.iter().copied());
        }
        url
    }

    async fn send_json<T>(
        &self,
        request: RequestBuilder,
        operation: &'static str,
        semantics: RequestSemantics,
        save_id: Option<NativeEditId>,
        secrets: &[&str],
    ) -> Result<T, NativeEditClientError>
    where
        T: serde::de::DeserializeOwned,
    {
        let response = self.send_request(request, operation, semantics, save_id).await?;
        let status = response.status();
        let headers = response.headers().clone();
        let body = read_bounded_json_body(response, operation, semantics, save_id).await?;
        let body_text = String::from_utf8_lossy(&body);

        if let Some(error) = proxy_intercept_error(operation, status, &headers, &body_text) {
            return Err(error);
        }

        if !status.is_success() {
            let problem = parse_backend_problem(status, &headers, &body, secrets);
            return Err(classify_backend_problem(operation, semantics, save_id, problem));
        }

        let content_type = headers.get(CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default();
        if !content_type.to_ascii_lowercase().contains(JSON_CONTENT_TYPE) {
            return Err(uncertain_or_invalid(
                operation,
                semantics,
                save_id,
                "The response did not contain an application/json content type",
            ));
        }

        serde_json::from_slice(&body).map_err(|error| {
            uncertain_or_invalid(
                operation,
                semantics,
                save_id,
                &format!("The JSON response does not match V1 ({})", error),
            )
        })
    }

    async fn send_request(
        &self,
        request: RequestBuilder,
        operation: &'static str,
        semantics: RequestSemantics,
        save_id: Option<NativeEditId>,
    ) -> Result<Response, NativeEditClientError> {
        match request.send().await {
            Ok(response) => Ok(response),
            Err(source) if source.is_connect() || source.is_builder() => {
                let message = if source.is_builder() {
                    "The request could not be constructed before dispatch"
                } else {
                    "The HTTP connection failed before the request could be dispatched"
                };
                Err(NativeEditClientError::RetryablePreDispatch {
                    operation,
                    message: message.to_string(),
                    retry_after_ms: None,
                    source: Some(source),
                })
            }
            Err(source) if semantics == RequestSemantics::Read => Err(NativeEditClientError::HttpTransport { operation, source }),
            Err(_) => Err(NativeEditClientError::ResultUncertain {
                operation,
                save_id,
                message: "The HTTP outcome is unknown and the client did not replay the request".to_string(),
            }),
        }
    }

    async fn download_response(
        &self,
        mut response: Response,
        lock: &NativeEditLockContext,
        destination: &mut (impl AsyncWrite + Unpin),
        expected_size: u64,
        expected_sha256: NativeEditSha256,
    ) -> Result<NativeEditDownloadResult, NativeEditClientError> {
        const OPERATION: &str = "initial download";
        let status = response.status();
        if !status.is_success() {
            let headers = response.headers().clone();
            let body = read_bounded_json_body(response, OPERATION, RequestSemantics::Read, None).await?;
            let body_text = String::from_utf8_lossy(&body);
            if let Some(error) = proxy_intercept_error(OPERATION, status, &headers, &body_text) {
                return Err(error);
            }
            let problem = parse_backend_problem(status, &headers, &body, &lock.operation().secrets());
            return Err(classify_backend_problem(OPERATION, RequestSemantics::Read, None, problem));
        }

        let destination_revision = response
            .headers()
            .get(NATIVE_EDIT_DESTINATION_REVISION_HEADER)
            .and_then(|value| value.to_str().ok())
            .and_then(|value| value.parse::<u64>().ok());
        if destination_revision != Some(lock.destination_revision) {
            let content_type = response
                .headers()
                .get(CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .unwrap_or_default();
            if looks_like_proxy_content_type(content_type) {
                let preview = read_proxy_preview(&mut response).await?;
                if let Some(error) = proxy_intercept_error(OPERATION, status, response.headers(), &String::from_utf8_lossy(&preview)) {
                    return Err(error);
                }
            }
            return Err(NativeEditClientError::InvalidResponse {
                operation: OPERATION,
                message: "The download destination revision header is missing or stale".to_string(),
            });
        }

        if let Some(raw_length) = response.headers().get(CONTENT_LENGTH) {
            let declared_size = raw_length
                .to_str()
                .ok()
                .and_then(|value| value.parse::<u64>().ok())
                .ok_or_else(|| NativeEditClientError::BodyVerificationFailure {
                    operation: OPERATION,
                    message: "The download provided an invalid Content-Length".to_string(),
                    expected_size: Some(expected_size),
                    actual_size: None,
                    expected_sha256: Some(expected_sha256.clone()),
                    actual_sha256: None,
                })?;
            if declared_size != expected_size {
                return Err(NativeEditClientError::BodyVerificationFailure {
                    operation: OPERATION,
                    message: "The download declared a size different from the reconciled remote file".to_string(),
                    expected_size: Some(expected_size),
                    actual_size: Some(declared_size),
                    expected_sha256: Some(expected_sha256.clone()),
                    actual_sha256: None,
                });
            }
        }

        let mut verifier = DownloadVerifier::new(expected_size, expected_sha256.clone());
        while let Some(chunk) = response.chunk().await.map_err(|source| NativeEditClientError::HttpTransport {
            operation: OPERATION,
            source,
        })? {
            for bounded_chunk in chunk.chunks(TRANSFER_CHUNK_BYTES) {
                verifier.accept(bounded_chunk)?;
                destination
                    .write_all(bounded_chunk)
                    .await
                    .map_err(|source| NativeEditClientError::LocalIo {
                        operation: OPERATION,
                        path: PathBuf::from("<caller-supplied-file-handle>"),
                        source,
                    })?;
            }
        }
        destination.flush().await.map_err(|source| NativeEditClientError::LocalIo {
            operation: OPERATION,
            path: PathBuf::from("<caller-supplied-file-handle>"),
            source,
        })?;
        verifier.finish()
    }
}

impl fmt::Debug for NativeEditClient {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("NativeEditClient")
            .field("server_url", &normalized_server_string(&self.server_url))
            .field("redirects", &"disabled")
            .finish()
    }
}

impl NativeEditOperationContext {
    fn secrets(&self) -> [&str; 2] {
        [self.operation_token.as_str(), self.lock_capability.as_str()]
    }
}

#[derive(Serialize)]
struct GrantExchangeBody<'a> {
    uri_token: &'a str,
    device_id: &'a str,
    contract_version: Option<u8>,
    companion_version: Option<&'a str>,
    platform: Option<&'a str>,
    replace_unavailable_grant: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    attach_only: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    expected_grant_id: Option<NativeEditId>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrantExchangeResponse {
    contract_version: String,
    account_id: NativeEditId,
    grant_id: NativeEditId,
    grant_token: Option<String>,
    attached: bool,
    device_id: String,
    server_scope: String,
    connection_id: NativeEditId,
    destination_revision: u64,
    canonical_target: String,
    expires_in: Option<u64>,
    max_companion_concurrent_publications: u32,
}

#[derive(Serialize)]
struct LockRequest {
    destination_revision: u64,
}

#[derive(Serialize)]
struct LockControlBody<'a> {
    lock_capability: &'a str,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LockResponse {
    contract_version: String,
    lock_id: NativeEditId,
    lock_capability: String,
    operation_id: String,
    operation_token: String,
    operation_expires_in: u64,
    renew_after_seconds: u64,
    destination_revision: u64,
    canonical_target: String,
    remote_content: NativeEditRemoteContent,
    created_at: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ErrorEnvelope {
    detail: ErrorDetailWire,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum ErrorDetailWire {
    Structured(StructuredErrorDetail),
    Message(String),
    Other(#[allow(dead_code)] serde_json::Value),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct StructuredErrorDetail {
    code: String,
    message: String,
    #[serde(default)]
    recoverable: bool,
    #[serde(default)]
    mutation_uncertain: bool,
    #[serde(default)]
    retry_after_ms: Option<u64>,
}

struct DownloadVerifier {
    expected_size: u64,
    actual_size: u64,
    expected_sha256: NativeEditSha256,
    digest: Sha256,
}

impl DownloadVerifier {
    fn new(expected_size: u64, expected_sha256: NativeEditSha256) -> Self {
        Self {
            expected_size,
            actual_size: 0,
            expected_sha256,
            digest: Sha256::new(),
        }
    }

    fn accept(&mut self, chunk: &[u8]) -> Result<(), NativeEditClientError> {
        let next_size = self.actual_size.saturating_add(chunk.len() as u64);
        if next_size > self.expected_size {
            return Err(NativeEditClientError::BodyVerificationFailure {
                operation: "initial download",
                message: "The download body exceeds the declared Content-Length".to_string(),
                expected_size: Some(self.expected_size),
                actual_size: Some(next_size),
                expected_sha256: Some(self.expected_sha256.clone()),
                actual_sha256: None,
            });
        }
        self.digest.update(chunk);
        self.actual_size = next_size;
        Ok(())
    }

    fn finish(self) -> Result<NativeEditDownloadResult, NativeEditClientError> {
        if self.actual_size != self.expected_size {
            return Err(NativeEditClientError::BodyVerificationFailure {
                operation: "initial download",
                message: "The downloaded body length does not match the declared Content-Length".to_string(),
                expected_size: Some(self.expected_size),
                actual_size: Some(self.actual_size),
                expected_sha256: Some(self.expected_sha256),
                actual_sha256: None,
            });
        }
        let actual_sha256 =
            NativeEditSha256::parse(&hex::encode(self.digest.finalize())).expect("SHA-256 output is always valid lowercase hexadecimal");
        if actual_sha256 != self.expected_sha256 {
            return Err(NativeEditClientError::BodyVerificationFailure {
                operation: "initial download",
                message: "The downloaded body SHA-256 does not match the reconciled remote file".to_string(),
                expected_size: Some(self.expected_size),
                actual_size: Some(self.actual_size),
                expected_sha256: Some(self.expected_sha256),
                actual_sha256: Some(actual_sha256),
            });
        }
        Ok(NativeEditDownloadResult {
            bytes_written: self.actual_size,
            sha256: actual_sha256,
        })
    }
}

fn normalize_server_url(raw: &str) -> Result<Url, NativeEditClientError> {
    let trimmed = raw.trim();
    let mut url =
        Url::parse(trimmed).map_err(|_| NativeEditClientError::invalid_input("server_url", "must be an absolute HTTP or HTTPS URL"))?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || url.cannot_be_a_base()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(NativeEditClientError::invalid_input(
            "server_url",
            "must be an HTTP or HTTPS URL without credentials",
        ));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(NativeEditClientError::invalid_input(
            "server_url",
            "must not contain a query or fragment",
        ));
    }
    let normalized_path = url.path().trim_end_matches('/').to_string();
    url.set_path(&normalized_path);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

fn normalized_server_string(url: &Url) -> String {
    url.as_str().trim_end_matches('/').to_string()
}

fn validate_device_id(device_id: &str) -> Result<(), NativeEditClientError> {
    if !(8..=128).contains(&device_id.len()) || device_id.chars().any(char::is_control) || device_id.trim() != device_id {
        return Err(NativeEditClientError::invalid_input(
            "device_id",
            "must contain 8 to 128 printable characters",
        ));
    }
    Ok(())
}

fn validate_secret(label: &'static str, value: &str) -> Result<(), NativeEditClientError> {
    if value.trim().is_empty() || value.chars().any(char::is_control) {
        return Err(NativeEditClientError::invalid_input(label, "must be a non-empty printable value"));
    }
    Ok(())
}

fn validate_nonempty_label(label: &'static str, value: &str) -> Result<(), NativeEditClientError> {
    if value.is_empty() || value.chars().any(char::is_control) {
        return Err(NativeEditClientError::invalid_input(label, "must be a non-empty printable value"));
    }
    Ok(())
}

fn validate_operation_id(value: &str) -> Result<(), NativeEditClientError> {
    if value.is_empty() || value.len() > 128 || value.chars().any(char::is_control) {
        return Err(NativeEditClientError::invalid_input(
            "operation_id",
            "must contain 1 to 128 printable characters",
        ));
    }
    Ok(())
}

fn validate_canonical_target(value: &str) -> Result<(), NativeEditClientError> {
    if value.is_empty()
        || value.starts_with('/')
        || value.starts_with('\\')
        || value.contains('\\')
        || value.chars().any(char::is_control)
        || value.split('/').any(|segment| segment.is_empty() || matches!(segment, "." | ".."))
    {
        return Err(NativeEditClientError::invalid_input(
            "canonical_target",
            "must be a safe share-relative path",
        ));
    }
    Ok(())
}

fn validate_remote_content(content: &NativeEditRemoteContent) -> Result<(), &'static str> {
    match content.state {
        NativeEditRemoteState::Present => {
            if content.sha256.is_none() || content.size.is_none() || !content.parent_exists {
                return Err("The present remote content is missing its digest, size, or parent state");
            }
        }
        NativeEditRemoteState::Missing => {
            if content.sha256.is_some() || content.size.is_some() || !content.parent_exists {
                return Err("The missing remote content contains inconsistent reconciliation fields");
            }
        }
        NativeEditRemoteState::MissingParent => {
            if content.sha256.is_some() || content.size.is_some() || content.parent_exists {
                return Err("The missing-parent remote content contains inconsistent reconciliation fields");
            }
        }
    }
    Ok(())
}

fn download_expectation(lock: &NativeEditLockContext) -> Result<(u64, NativeEditSha256), NativeEditClientError> {
    if lock.remote_content.state != NativeEditRemoteState::Present {
        return Err(NativeEditClientError::ContentConflict {
            problem: NativeEditBackendProblem {
                status: StatusCode::CONFLICT.as_u16(),
                code: Some("remote_content_unavailable".to_string()),
                message: "The locked remote target is not a present file".to_string(),
                recoverable: false,
                mutation_uncertain: false,
                retry_after_ms: None,
            },
        });
    }
    let size = lock.remote_content.size.ok_or_else(|| NativeEditClientError::InvalidResponse {
        operation: "initial download",
        message: "The reconciled present file has no size".to_string(),
    })?;
    let sha256 = lock
        .remote_content
        .sha256
        .clone()
        .ok_or_else(|| NativeEditClientError::InvalidResponse {
            operation: "initial download",
            message: "The reconciled present file has no SHA-256 digest".to_string(),
        })?;
    Ok((size, sha256))
}

fn validate_publication_basics(response: &NativeEditPublicationResponse) -> Result<(), String> {
    if response.contract_version != NATIVE_EDIT_CONTRACT_VERSION {
        return Err("The publication response uses an unsupported contract version".to_string());
    }
    if response.destination.destination_revision == 0 {
        return Err("The publication destination revision is invalid".to_string());
    }
    validate_canonical_target(&response.destination.canonical_target)
        .map_err(|_| "The publication canonical target is invalid".to_string())?;
    validate_canonical_target(&response.destination.publication_path)
        .map_err(|_| "The publication destination path is invalid".to_string())?;
    Ok(())
}

fn validate_publication_response(
    response: NativeEditPublicationResponse,
    expected_save_id: NativeEditId,
    operation: &'static str,
    semantics: RequestSemantics,
) -> Result<NativeEditPublicationResponse, NativeEditClientError> {
    if response.save_id != expected_save_id {
        return Err(uncertain_or_invalid(
            operation,
            semantics,
            Some(expected_save_id),
            "The publication response save ID does not match the request",
        ));
    }
    if let Err(message) = validate_publication_basics(&response) {
        return Err(uncertain_or_invalid(operation, semantics, Some(expected_save_id), &message));
    }
    Ok(response)
}

fn classify_backend_problem(
    operation: &'static str,
    semantics: RequestSemantics,
    save_id: Option<NativeEditId>,
    problem: NativeEditBackendProblem,
) -> NativeEditClientError {
    let code = problem.code.as_deref().unwrap_or_default();
    if problem.status == StatusCode::UPGRADE_REQUIRED.as_u16()
        || matches!(
            code,
            "contract_version_unsupported" | "companion_version_unsupported" | "platform_unsupported" | "connection_unsupported"
        )
    {
        return NativeEditClientError::UnsupportedOrUpgrade { problem };
    }
    if code == "protected_publication_unsupported" || problem.status == StatusCode::NOT_IMPLEMENTED.as_u16() {
        return NativeEditClientError::UnsupportedSmbPublication { problem };
    }
    if problem.mutation_uncertain || matches!(code, "publication_result_unknown" | "smb_mutation_uncertain") {
        return NativeEditClientError::ResultUncertain {
            operation,
            save_id,
            message: problem.message,
        };
    }
    if matches!(
        code,
        "bootstrap_invalid"
            | "grant_invalid"
            | "grant_revoked"
            | "server_scope_mismatch"
            | "operation_authorization_expired"
            | "operation_authorization_invalid"
            | "operation_scope_mismatch"
            | "device_mismatch"
    ) {
        return NativeEditClientError::AuthorizationExpiredOrRevoked { problem };
    }
    if matches!(
        code,
        "lock_lost" | "lock_conflict" | "lock_scope_mismatch" | "capability_mismatch" | "publication_in_progress"
    ) {
        return NativeEditClientError::LockConflictOrLost { problem };
    }
    if matches!(code, "destination_revision_mismatch" | "target_identity_changed") {
        return NativeEditClientError::DestinationChanged { problem };
    }
    if matches!(code, "file_access_denied" | "smb_access_failure" | "save_scope_mismatch")
        || (problem.status == StatusCode::FORBIDDEN.as_u16())
    {
        return NativeEditClientError::AccessRevoked { problem };
    }
    if matches!(
        code,
        "content_conflict"
            | "content_already_present"
            | "reconciliation_mismatch"
            | "reconciliation_stale"
            | "missing_file_state_changed"
            | "remote_content_unavailable"
            | "destination_conflict"
    ) {
        return NativeEditClientError::ContentConflict { problem };
    }
    if problem.recoverable
        || matches!(
            code,
            "new_publications_disabled"
                | "staging_timeout"
                | "publication_setup_failed"
                | "smb_recovery_busy"
                | "smb_temporarily_busy"
                | "file_timeout"
                | "file_unavailable"
        )
        || problem.status == StatusCode::REQUEST_TIMEOUT.as_u16()
        || problem.status == StatusCode::TOO_MANY_REQUESTS.as_u16()
    {
        return NativeEditClientError::RetryablePreDispatch {
            operation,
            message: problem.message,
            retry_after_ms: problem.retry_after_ms,
            source: None,
        };
    }
    if semantics == RequestSemantics::Publication && problem.status >= 500 {
        return NativeEditClientError::ResultUncertain {
            operation,
            save_id,
            message: problem.message,
        };
    }
    NativeEditClientError::BackendRejected { operation, problem }
}

fn parse_backend_problem(
    status: StatusCode,
    headers: &reqwest::header::HeaderMap,
    body: &[u8],
    secrets: &[&str],
) -> NativeEditBackendProblem {
    let retry_after_ms = headers
        .get("retry-after")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<u64>().ok())
        .map(|seconds| seconds.saturating_mul(1000));
    let parsed = serde_json::from_slice::<ErrorEnvelope>(body).ok();
    match parsed.map(|envelope| envelope.detail) {
        Some(ErrorDetailWire::Structured(detail)) => NativeEditBackendProblem {
            status: status.as_u16(),
            code: Some(detail.code),
            message: safe_error_message(&detail.message, secrets),
            recoverable: detail.recoverable,
            mutation_uncertain: detail.mutation_uncertain,
            retry_after_ms: detail.retry_after_ms.or(retry_after_ms),
        },
        Some(ErrorDetailWire::Message(message)) => NativeEditBackendProblem {
            status: status.as_u16(),
            code: None,
            message: safe_error_message(&message, secrets),
            recoverable: false,
            mutation_uncertain: false,
            retry_after_ms,
        },
        _ => NativeEditBackendProblem {
            status: status.as_u16(),
            code: None,
            message: format!("The backend returned HTTP {status} without a supported V1 error body"),
            recoverable: false,
            mutation_uncertain: false,
            retry_after_ms,
        },
    }
}

fn proxy_intercept_error(
    operation: &str,
    status: StatusCode,
    headers: &reqwest::header::HeaderMap,
    body: &str,
) -> Option<NativeEditClientError> {
    let content_type = headers.get(CONTENT_TYPE).and_then(|value| value.to_str().ok());
    if status.is_redirection() {
        return Some(NativeEditClientError::ProxyAuthenticationRequired {
            message: format_proxy_auth_required_message(
                operation,
                &format!("The server returned HTTP {status} instead of the V1 endpoint"),
            ),
        });
    }
    if status == StatusCode::PROXY_AUTHENTICATION_REQUIRED
        || headers.get(PROXY_AUTHENTICATE).is_some()
        || (status == StatusCode::FORBIDDEN && headers.get(WWW_AUTHENTICATE).is_some())
    {
        return Some(NativeEditClientError::ProxyAuthenticationRequired {
            message: format_proxy_auth_required_message(operation, "The reverse proxy requires fresh authentication"),
        });
    }
    classify_proxy_auth_intercept(operation, Some(status), content_type, body)?;
    Some(NativeEditClientError::ProxyAuthenticationRequired {
        message: format_proxy_auth_required_message(
            operation,
            "The response is an HTML sign-in or SSO interstitial instead of backend data",
        ),
    })
}

async fn read_bounded_json_body(
    mut response: Response,
    operation: &'static str,
    semantics: RequestSemantics,
    save_id: Option<NativeEditId>,
) -> Result<Vec<u8>, NativeEditClientError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| {
        if semantics == RequestSemantics::Read {
            NativeEditClientError::HttpTransport { operation, source: error }
        } else {
            NativeEditClientError::ResultUncertain {
                operation,
                save_id,
                message: "The response body failed after the request was sent; do not replay it".to_string(),
            }
        }
    })? {
        if bytes.len().saturating_add(chunk.len()) > MAX_JSON_RESPONSE_BYTES {
            return Err(uncertain_or_invalid(
                operation,
                semantics,
                save_id,
                "The JSON response exceeds the V1 response size limit",
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn read_proxy_preview(response: &mut Response) -> Result<Vec<u8>, NativeEditClientError> {
    let mut bytes = Vec::new();
    while bytes.len() < MAX_PROXY_PREVIEW_BYTES {
        let Some(chunk) = response.chunk().await.map_err(|source| NativeEditClientError::HttpTransport {
            operation: "proxy response inspection",
            source,
        })?
        else {
            break;
        };
        let remaining = MAX_PROXY_PREVIEW_BYTES - bytes.len();
        bytes.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if chunk.len() > remaining {
            break;
        }
    }
    Ok(bytes)
}

fn looks_like_proxy_content_type(content_type: &str) -> bool {
    let content_type = content_type.to_ascii_lowercase();
    content_type.contains("text/html") || content_type.contains("application/xhtml")
}

fn uncertain_or_invalid(
    operation: &'static str,
    semantics: RequestSemantics,
    save_id: Option<NativeEditId>,
    message: &str,
) -> NativeEditClientError {
    if semantics == RequestSemantics::Read {
        NativeEditClientError::InvalidResponse {
            operation,
            message: message.to_string(),
        }
    } else {
        NativeEditClientError::ResultUncertain {
            operation,
            save_id,
            message: format!("{message}; the request was not replayed"),
        }
    }
}

fn safe_error_message(message: &str, secrets: &[&str]) -> String {
    let mut redacted = message.to_string();
    for secret in secrets {
        if !secret.is_empty() {
            redacted = redacted.replace(secret, "[REDACTED]");
        }
    }
    let collapsed = redacted.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.len() <= MAX_SAFE_ERROR_MESSAGE_BYTES {
        return collapsed;
    }
    let mut boundary = MAX_SAFE_ERROR_MESSAGE_BYTES;
    while !collapsed.is_char_boundary(boundary) {
        boundary -= 1;
    }
    let mut value = collapsed[..boundary].to_string();
    value.push('…');
    value
}

#[cfg(test)]
mod tests {
    use super::*;
    use reqwest::header::{HeaderValue, AUTHORIZATION, LOCATION};

    fn id(value: u128) -> NativeEditId {
        NativeEditId::new(uuid::Uuid::from_u128(value))
    }

    fn secret(value: &str) -> NativeEditSecret {
        NativeEditSecret::new(value).unwrap()
    }

    fn digest(value: &str) -> NativeEditSha256 {
        NativeEditSha256::parse(&format!("{:x}", Sha256::digest(value.as_bytes()))).unwrap()
    }

    fn test_client(server_url: &str) -> NativeEditClient {
        let http = Client::builder().redirect(reqwest::redirect::Policy::none()).build().unwrap();
        NativeEditClient {
            server_url: normalize_server_url(server_url).unwrap(),
            http,
        }
    }

    fn operation_context() -> NativeEditOperationContext {
        NativeEditOperationContext {
            lock_id: id(4),
            operation_id: "operation-123".to_string(),
            device_id: "windows-device-01".to_string(),
            destination_revision: 7,
            lock_capability: secret("lock-capability-secret"),
            operation_token: secret("operation-token-secret"),
        }
    }

    fn grant_context() -> NativeEditGrantContext {
        NativeEditGrantContext {
            account_id: id(1),
            grant_id: id(2),
            attached: false,
            device_id: "windows-device-01".to_string(),
            server_scope: "server-scope".to_string(),
            connection_id: id(3),
            destination_revision: 7,
            canonical_target: "docs/report.docx".to_string(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
            grant_token: secret("grant-token-secret"),
        }
    }

    fn publication_response() -> NativeEditPublicationResponse {
        NativeEditPublicationResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            save_id: id(5),
            state: NativeEditSaveState::Ready,
            publication_certainty: NativeEditPublicationCertainty::NotDispatched,
            destination: NativeEditDestination {
                connection_id: id(3),
                destination_revision: 7,
                server_scope: "server-scope".to_string(),
                host: "smb.example.test".to_string(),
                port: 445,
                share: "share".to_string(),
                path_prefix: "root".to_string(),
                canonical_target: "docs/report.docx".to_string(),
                publication_path: "docs/report.docx".to_string(),
            },
            content_sha256: digest("new-content"),
            content_size: 11,
            created_at: "2026-01-01T00:00:00Z".to_string(),
            updated_at: "2026-01-01T00:00:00Z".to_string(),
            reused: false,
            completed_at: None,
            failure_code: None,
            failure_message: None,
            failure_retryable: false,
            receipt_available: false,
        }
    }

    #[test]
    fn normalizes_safe_server_urls_and_preserves_base_paths() {
        let client = test_client(" https://sambee.example.test/sambee/ ");
        assert_eq!(client.server_url(), "https://sambee.example.test/sambee");
        assert_eq!(
            client.endpoint_url(&["publications", "receipt"]).as_str(),
            "https://sambee.example.test/sambee/api/companion/native-edit/v1/publications/receipt"
        );
        assert!(normalize_server_url("https://user:pass@example.test").is_err());
        assert!(normalize_server_url("https://example.test/path?token=secret").is_err());
        assert!(normalize_server_url("file:///share/path").is_err());
    }

    #[test]
    fn serializes_strict_grant_exchange_request_and_redacts_debug_output() {
        let uri_token = "uri-token-that-must-not-appear-in-debug";
        let mut request = NativeEditGrantExchangeRequest::new(uri_token, "windows-device-01", "4.0.0", "windows").unwrap();
        assert!(!request.replace_unavailable_grant());
        assert_eq!(
            serde_json::to_value(request.wire_body()).unwrap(),
            serde_json::json!({
                "uri_token": uri_token,
                "device_id": "windows-device-01",
                "contract_version": 1,
                "companion_version": "4.0.0",
                "platform": "windows",
                "replace_unavailable_grant": false
            })
        );

        request.set_attach_only(id(2));
        assert_eq!(
            serde_json::to_value(request.wire_body()).unwrap(),
            serde_json::json!({
                "uri_token": uri_token,
                "device_id": "windows-device-01",
                "contract_version": 1,
                "companion_version": "4.0.0",
                "platform": "windows",
                "replace_unavailable_grant": false,
                "attach_only": true,
                "expected_grant_id": "00000000-0000-0000-0000-000000000002"
            })
        );

        request.set_replace_unavailable_grant(true);
        assert!(request.replace_unavailable_grant());
        assert_eq!(
            serde_json::to_value(request.wire_body()).unwrap(),
            serde_json::json!({
                "uri_token": uri_token,
                "device_id": "windows-device-01",
                "contract_version": 1,
                "companion_version": "4.0.0",
                "platform": "windows",
                "replace_unavailable_grant": true
            })
        );

        let debug = format!("{request:?}");
        assert!(debug.contains("replace_unavailable_grant: true"));
        assert!(debug.contains("[REDACTED]"));
        assert!(!debug.contains(uri_token));
    }

    #[test]
    fn parses_exact_grant_and_publication_models() {
        let grant_json = r#"{
            "contract_version":"v1",
            "account_id":"00000000-0000-0000-0000-000000000001",
            "grant_id":"00000000-0000-0000-0000-000000000002",
            "grant_token":"grant",
            "attached":false,
            "device_id":"windows-device-01",
            "server_scope":"scope",
            "connection_id":"00000000-0000-0000-0000-000000000003",
            "destination_revision":7,
            "canonical_target":"docs/report.docx",
            "expires_in":null,
            "max_companion_concurrent_publications":1
        }"#;
        let grant: GrantExchangeResponse = serde_json::from_str(grant_json).unwrap();
        assert_eq!(grant.account_id, id(1));
        let attached_json = grant_json.replacen(
            r#""grant_token":"grant",
            "attached":false"#,
            r#""grant_token":null,
            "attached":true"#,
            1,
        );
        let attached: GrantExchangeResponse = serde_json::from_str(&attached_json).unwrap();
        assert!(attached.attached);
        assert!(attached.grant_token.is_none());
        let with_unknown = grant_json.replacen("{", r#"{"critical_extra":true,"#, 1);
        assert!(serde_json::from_str::<GrantExchangeResponse>(&with_unknown).is_err());

        let publication_json = serde_json::to_value(publication_response()).unwrap();
        let publication: NativeEditPublicationResponse = serde_json::from_value(publication_json).unwrap();
        assert_eq!(publication.publication_certainty, NativeEditPublicationCertainty::NotDispatched);
    }

    #[test]
    fn attached_exchange_reuses_only_the_matching_protected_grant() {
        let existing = grant_context();
        let wire = GrantExchangeResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            account_id: existing.account_id,
            grant_id: existing.grant_id,
            grant_token: None,
            attached: true,
            device_id: existing.device_id.clone(),
            server_scope: existing.server_scope.clone(),
            connection_id: existing.connection_id,
            destination_revision: existing.destination_revision,
            canonical_target: existing.canonical_target.clone(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
        };
        let attached = NativeEditClient::grant_context_from_wire(wire, Some(&existing), "grant exchange").unwrap();
        assert!(attached.attached);
        assert_eq!(attached.grant_token, existing.grant_token);

        let missing = GrantExchangeResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            account_id: existing.account_id,
            grant_id: existing.grant_id,
            grant_token: None,
            attached: true,
            device_id: existing.device_id.clone(),
            server_scope: existing.server_scope.clone(),
            connection_id: existing.connection_id,
            destination_revision: existing.destination_revision,
            canonical_target: existing.canonical_target.clone(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
        };
        assert!(matches!(
            NativeEditClient::grant_context_from_wire(missing, None, "grant exchange"),
            Err(NativeEditClientError::AuthorizationExpiredOrRevoked { .. })
        ));

        let mismatched = GrantExchangeResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            account_id: existing.account_id,
            grant_id: id(99),
            grant_token: None,
            attached: true,
            device_id: existing.device_id.clone(),
            server_scope: existing.server_scope.clone(),
            connection_id: existing.connection_id,
            destination_revision: existing.destination_revision,
            canonical_target: existing.canonical_target.clone(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
        };
        assert!(matches!(
            NativeEditClient::grant_context_from_wire(mismatched, Some(&existing), "grant exchange"),
            Err(NativeEditClientError::AuthorizationExpiredOrRevoked { .. })
        ));
    }

    #[test]
    fn exchange_requires_the_shape_promised_by_attached_flag() {
        let existing = grant_context();
        let mut wire = GrantExchangeResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            account_id: existing.account_id,
            grant_id: existing.grant_id,
            grant_token: Some("new-grant-token".to_string()),
            attached: false,
            device_id: existing.device_id.clone(),
            server_scope: existing.server_scope.clone(),
            connection_id: existing.connection_id,
            destination_revision: existing.destination_revision,
            canonical_target: existing.canonical_target.clone(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
        };
        let issued = NativeEditClient::grant_context_from_wire(wire, None, "grant exchange").unwrap();
        assert!(!issued.attached);
        assert_eq!(issued.grant_token.as_str(), "new-grant-token");

        wire = GrantExchangeResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            account_id: existing.account_id,
            grant_id: existing.grant_id,
            grant_token: None,
            attached: false,
            device_id: existing.device_id.clone(),
            server_scope: existing.server_scope.clone(),
            connection_id: existing.connection_id,
            destination_revision: existing.destination_revision,
            canonical_target: existing.canonical_target.clone(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
        };
        assert!(matches!(
            NativeEditClient::grant_context_from_wire(wire, None, "grant exchange"),
            Err(NativeEditClientError::ResultUncertain { .. })
        ));

        wire = GrantExchangeResponse {
            contract_version: NATIVE_EDIT_CONTRACT_VERSION.to_string(),
            account_id: existing.account_id,
            grant_id: existing.grant_id,
            grant_token: Some("must-not-be-present".to_string()),
            attached: true,
            device_id: existing.device_id.clone(),
            server_scope: existing.server_scope.clone(),
            connection_id: existing.connection_id,
            destination_revision: existing.destination_revision,
            canonical_target: existing.canonical_target.clone(),
            expires_in: None,
            max_companion_concurrent_publications: 1,
        };
        assert!(matches!(
            NativeEditClient::grant_context_from_wire(wire, Some(&existing), "grant exchange"),
            Err(NativeEditClientError::ResultUncertain { .. })
        ));
    }

    #[test]
    fn parses_and_classifies_structured_errors() {
        let cases = [
            (
                StatusCode::UNAUTHORIZED,
                "operation_authorization_expired",
                NativeEditRetryPolicy::ManualRecovery,
            ),
            (
                StatusCode::CONFLICT,
                "destination_revision_mismatch",
                NativeEditRetryPolicy::ManualRecovery,
            ),
            (StatusCode::CONFLICT, "content_conflict", NativeEditRetryPolicy::ManualRecovery),
            (
                StatusCode::NOT_IMPLEMENTED,
                "protected_publication_unsupported",
                NativeEditRetryPolicy::ManualRecovery,
            ),
        ];
        for (status, code, policy) in cases {
            let body = serde_json::to_vec(&serde_json::json!({
                "detail": {
                    "code": code,
                    "message": "safe message",
                    "recoverable": false,
                    "mutation_uncertain": false
                }
            }))
            .unwrap();
            let problem = parse_backend_problem(status, &Default::default(), &body, &[]);
            let error = classify_backend_problem("test operation", RequestSemantics::Publication, Some(id(5)), problem);
            assert_eq!(error.retry_policy(), policy);
        }
    }

    #[test]
    fn verifies_stream_digest_and_declared_size_incrementally() {
        let body = b"several bounded chunks";
        let expected = NativeEditSha256::parse(&hex::encode(Sha256::digest(body))).unwrap();
        let mut verifier = DownloadVerifier::new(body.len() as u64, expected.clone());
        for chunk in body.chunks(7) {
            verifier.accept(chunk).unwrap();
        }
        assert_eq!(verifier.finish().unwrap().sha256, expected);

        let mut wrong_size = DownloadVerifier::new(4, digest("nope"));
        wrong_size.accept(b"123").unwrap();
        assert!(matches!(
            wrong_size.finish(),
            Err(NativeEditClientError::BodyVerificationFailure {
                expected_size: Some(4),
                actual_size: Some(3),
                ..
            })
        ));

        let mut wrong_digest = DownloadVerifier::new(4, digest("nope"));
        wrong_digest.accept(b"good").unwrap();
        assert!(matches!(
            wrong_digest.finish(),
            Err(NativeEditClientError::BodyVerificationFailure {
                actual_sha256: Some(_),
                ..
            })
        ));
    }

    #[test]
    fn constructs_short_token_headers_and_raw_publication_request() {
        let client = test_client("https://sambee.example.test/root/");
        let operation = operation_context();
        let intent = publication_response();
        let request = client
            .publication_request(&operation, &intent, Body::from("new-content"))
            .build()
            .unwrap();
        assert_eq!(request.method(), Method::PUT);
        assert_eq!(
            request.url().as_str(),
            format!(
                "https://sambee.example.test/root/api/companion/native-edit/v1/publications/{}/content",
                intent.save_id
            )
        );
        assert_eq!(
            request.headers()[NATIVE_EDIT_DEVICE_HEADER],
            HeaderValue::from_static("windows-device-01")
        );
        assert_eq!(
            request.headers()[NATIVE_EDIT_PROTOCOL_HEADER],
            HeaderValue::from_static(NATIVE_EDIT_PROTOCOL_VALUE)
        );
        assert_eq!(request.headers()[NATIVE_EDIT_LOCK_CAPABILITY_HEADER], "lock-capability-secret");
        assert_eq!(request.headers()[NATIVE_EDIT_CONTENT_SHA256_HEADER], intent.content_sha256.as_str());
        assert_eq!(request.headers()[CONTENT_LENGTH], intent.content_size.to_string());
        assert_eq!(request.headers()[AUTHORIZATION], "Bearer operation-token-secret");
    }

    #[test]
    fn receipt_lookup_request_is_get_without_upload_headers() {
        let client = test_client("https://sambee.example.test");
        let grant = grant_context();
        let save_id = id(9);
        let save = save_id.to_string();
        let request = client.grant_request(Method::GET, &["publications", &save], &grant).build().unwrap();
        assert_eq!(request.method(), Method::GET);
        assert!(!request.headers().contains_key(NATIVE_EDIT_LOCK_CAPABILITY_HEADER));
        assert!(!request.headers().contains_key(NATIVE_EDIT_CONTENT_SHA256_HEADER));
        assert!(!request.headers().contains_key(CONTENT_LENGTH));
        assert!(request.body().is_none());
    }

    #[test]
    fn unknown_results_are_never_classified_as_replay_safe() {
        let uncertain = NativeEditClientError::ResultUncertain {
            operation: "publication content upload",
            save_id: Some(id(5)),
            message: "unknown".to_string(),
        };
        assert_eq!(uncertain.retry_policy(), NativeEditRetryPolicy::ReceiptLookupRequired);
        assert!(!uncertain.is_request_replay_safe());
        assert!(uncertain.requires_receipt_lookup());

        let pre_dispatch = NativeEditClientError::RetryablePreDispatch {
            operation: "publication content upload",
            message: "connect failed".to_string(),
            retry_after_ms: None,
            source: None,
        };
        assert!(pre_dispatch.is_request_replay_safe());
    }

    #[test]
    fn debug_and_error_strings_redact_every_secret() {
        let uri_token = "uri-token-plaintext-secret";
        let request = NativeEditGrantExchangeRequest::for_current_companion(uri_token, "windows-device-01").unwrap();
        let grant = grant_context();
        let operation = operation_context();
        for rendered in [
            format!("{request:?}"),
            format!("{grant:?}"),
            format!("{operation:?}"),
            format!("{}", secret(uri_token)),
        ] {
            assert!(!rendered.contains(uri_token));
            assert!(!rendered.contains("grant-token-secret"));
            assert!(!rendered.contains("lock-capability-secret"));
            assert!(!rendered.contains("operation-token-secret"));
        }

        let body = format!(
            r#"{{"detail":{{"code":"grant_invalid","message":"bad {} / {} / {}","recoverable":false,"mutation_uncertain":false}}}}"#,
            grant.grant_token.as_str(),
            operation.operation_token.as_str(),
            operation.lock_capability.as_str()
        );
        let problem = parse_backend_problem(
            StatusCode::UNAUTHORIZED,
            &Default::default(),
            body.as_bytes(),
            &[
                grant.grant_token.as_str(),
                operation.operation_token.as_str(),
                operation.lock_capability.as_str(),
            ],
        );
        let error = classify_backend_problem("grant exchange", RequestSemantics::Mutating, None, problem);
        let rendered = format!("{error:?} {error}");
        assert!(!rendered.contains("grant-token-secret"));
        assert!(!rendered.contains("operation-token-secret"));
        assert!(!rendered.contains("lock-capability-secret"));
    }

    #[test]
    fn proxy_redirect_error_uses_existing_retry_marker() {
        let mut headers = reqwest::header::HeaderMap::new();
        headers.insert(LOCATION, HeaderValue::from_static("https://login.example.test"));
        let error = proxy_intercept_error("lock acquire", StatusCode::TEMPORARY_REDIRECT, &headers, "").unwrap();
        assert!(error.to_string().starts_with(crate::http_client::PROXY_AUTH_REQUIRED_PREFIX));
        assert!(!error.to_string().contains("login-token"));
    }

    #[test]
    fn client_error_codes_stay_distinct_from_access_revoked_and_conflict() {
        for (status, code) in [
            (StatusCode::NOT_FOUND, "save_not_found"),
            (StatusCode::UNPROCESSABLE_ENTITY, "content_length_mismatch"),
            (StatusCode::UNPROCESSABLE_ENTITY, "content_digest_mismatch"),
            (StatusCode::CONFLICT, "save_id_reused"),
            (StatusCode::CONFLICT, "save_state_changed"),
            (StatusCode::NOT_FOUND, "remote_path_not_found"),
            (StatusCode::CONFLICT, "remote_target_is_directory"),
            (StatusCode::CONFLICT, "remote_parent_not_directory"),
        ] {
            let problem = NativeEditBackendProblem {
                status: status.as_u16(),
                code: Some(code.to_string()),
                message: format!("error {code}"),
                recoverable: false,
                mutation_uncertain: false,
                retry_after_ms: None,
            };
            let classified = classify_backend_problem("publication", RequestSemantics::Publication, None, problem);
            assert!(
                matches!(classified, NativeEditClientError::BackendRejected { .. }),
                "code {code} should remain BackendRejected, got {classified:?}"
            );
        }
    }

    #[tokio::test]
    async fn chunked_download_without_content_length_still_enforces_size_and_digest() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};

        let payload = b"chunked native-edit body";
        let expected_sha256 = NativeEditSha256::parse(&hex::encode(Sha256::digest(payload))).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            for response_body in [payload.as_slice(), b"wrong bytes".as_slice()] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut req_buf = [0u8; 2048];
                let _ = socket.read(&mut req_buf).await;
                let chunk_len = format!("{:x}", response_body.len());
                let header = format!(
                    "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nX-Sambee-Native-Edit-Destination-Revision: 3\r\nConnection: close\r\n\r\n{chunk_len}\r\n"
                );
                socket.write_all(header.as_bytes()).await.unwrap();
                socket.write_all(response_body).await.unwrap();
                socket.write_all(b"\r\n0\r\n\r\n").await.unwrap();
            }
        });

        let store = SambeeHttpClientStore::default();
        let client = NativeEditClient::new(&format!("http://{addr}"), &store).unwrap();
        let lock = NativeEditLockContext {
            lock_id: NativeEditId::new(uuid::Uuid::new_v4()),
            operation: operation_context(),
            destination_revision: 3,
            canonical_target: "docs/report.docx".to_string(),
            operation_expires_in: 900,
            renew_after_seconds: 600,
            remote_content: NativeEditRemoteContent {
                state: NativeEditRemoteState::Present,
                sha256: Some(expected_sha256.clone()),
                size: Some(payload.len() as u64),
                parent_exists: true,
            },
            created_at: "2026-01-01T00:00:00Z".to_string(),
        };

        let temp = tempfile::tempdir().unwrap();
        let good_path = temp.path().join("good.bin");
        let downloaded = client.download_to_path(&lock, &good_path).await.unwrap();
        assert_eq!(downloaded.bytes_written, payload.len() as u64);
        assert_eq!(downloaded.sha256, expected_sha256);
        assert_eq!(std::fs::read(&good_path).unwrap(), payload);

        let bad_path = temp.path().join("bad.bin");
        let err = client.download_to_path(&lock, &bad_path).await.unwrap_err();
        assert!(matches!(err, NativeEditClientError::BodyVerificationFailure { .. }));
        assert!(!bad_path.exists());

        server.await.unwrap();
    }
}
