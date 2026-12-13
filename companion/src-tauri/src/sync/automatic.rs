//! Persistent domain state for automatic SMB native editing.
//!
//! This module intentionally contains no worker, watcher, server, or UI
//! integration. It defines the durable model and pure transitions that those
//! runtime components share.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Component, Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use thiserror::Error;
use unicode_casefold::UnicodeCaseFold;
use unicode_normalization::UnicodeNormalization;
use url::Url;

const AUTOMATIC_FORMAT_VERSION: u16 = 1;
const AUTOMATIC_ROOT_DIRECTORY: &str = "automatic-native-edit";
const JOURNALS_DIRECTORY: &str = "journals";
const TARGET_JOURNALS_DIRECTORY: &str = "targets";
const ARCHIVED_JOURNALS_DIRECTORY: &str = "archived";
const WORKING_COPIES_DIRECTORY: &str = "working";
const SNAPSHOTS_DIRECTORY: &str = "snapshots";
const PARTIALS_DIRECTORY: &str = "partials";
const LEGACY_SIDECAR_FILENAME: &str = "operation.json";
const LEGACY_STATUS_COMPLETED: &str = "Completed";
const LEGACY_STATUS_DISCARDED: &str = "Discarded";
const LEGACY_STATUS_DOWNLOADING: &str = "Downloading";
const MAX_JOURNAL_BYTES: u64 = 2 * 1024 * 1024;
const MAX_GRANT_REFERENCE_BYTES: usize = 512;
const MAX_PROTECTED_SECRET_BYTES: usize = 64 * 1024;
const MAX_SNAPSHOT_RESERVATION_BYTES: u64 = 16 * 1024 * 1024 * 1024 * 1024;

/// An error in the automatic native-edit domain or its persistent storage.
#[derive(Debug, Error)]
pub enum AutomaticSyncError {
    /// A required identity component is empty or otherwise invalid.
    #[error("The automatic native-edit target identity is invalid: {0}")]
    InvalidIdentity(&'static str),
    /// The server URL is not suitable for a durable server scope.
    #[error("The automatic native-edit server scope is invalid")]
    InvalidServerScope,
    /// The original name cannot be mapped to a safe local basename.
    #[error("The original file name cannot be represented safely: {0}")]
    FilenameMapping(&'static str),
    /// A path escapes an explicit automatic-native-edit filesystem boundary.
    #[error("The path does not stay inside the automatic native-edit {area} boundary")]
    PathBoundary { area: &'static str },
    /// Filesystem access failed without exposing file contents.
    #[error("Could not {operation} automatic native-edit path {path}")]
    Io {
        operation: &'static str,
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    /// A requested lifecycle transition is not valid.
    #[error("The automatic native-edit state transition is invalid: {0}")]
    InvalidTransition(&'static str),
    /// The requested queue or reservation resource was not found.
    #[error("The automatic native-edit {0} does not exist")]
    MissingRecord(&'static str),
    /// The journal uses a newer or unknown schema.
    #[error("The automatic native-edit journal version is not supported")]
    UnsupportedVersion,
    /// A journal is structurally invalid but was not overwritten.
    #[error("The automatic native-edit journal is corrupt at {path}")]
    CorruptJournal { path: PathBuf },
    /// The in-memory state violates a confirmed-clean or queue invariant.
    #[error("The automatic native-edit state is inconsistent: {0}")]
    Invariant(&'static str),
    /// Storage capacity cannot satisfy the requested reservation.
    #[error("The automatic native-edit storage reservation cannot be admitted because of the {0}")]
    StorageLimit(&'static str),
    #[error("Companion cannot use its saved storage budget. Set a valid budget in Companion Preferences and retry.")]
    InvalidStorageBudget,
    /// The caller tried to delete an unresolved snapshot without authority.
    #[error("The snapshot is unresolved and cannot be deleted")]
    UnresolvedSnapshot,
}

/// A verified, normalized account/server/destination/connection/target scope.
///
/// Runtime callers must populate these values from verified inputs, not from
/// raw deep-link text or operation state.
#[derive(Clone, Debug, Eq, PartialEq, Hash, Serialize, Deserialize)]
pub struct VerifiedTargetScope {
    pub account_scope: String,
    pub server_scope: String,
    pub destination_revision: String,
    pub connection_id: String,
    pub canonical_target: String,
}

impl VerifiedTargetScope {
    /// Construct and validate the inputs that form stable target identity.
    pub fn new(
        account_scope: impl Into<String>,
        server_scope: impl AsRef<str>,
        destination_revision: impl Into<String>,
        connection_id: impl Into<String>,
        canonical_target: impl Into<String>,
    ) -> Result<Self, AutomaticSyncError> {
        let account_scope = account_scope.into();
        let destination_revision = destination_revision.into();
        let connection_id = connection_id.into();
        let canonical_target = canonical_target.into();

        require_identity_value("account scope", &account_scope)?;
        require_identity_value("destination revision", &destination_revision)?;
        require_identity_value("connection ID", &connection_id)?;
        require_identity_value("canonical target", &canonical_target)?;

        Ok(Self {
            account_scope,
            server_scope: normalize_server_scope(server_scope.as_ref())?,
            destination_revision,
            connection_id,
            canonical_target,
        })
    }

    /// Derive the stable target identity represented by this scope.
    pub fn identity(&self) -> Result<TargetIdentity, AutomaticSyncError> {
        TargetIdentity::from_scope(self)
    }
}

/// Stable versioned identity for one automatic native-edit target.
///
/// The identity intentionally excludes browser operation, lock, token,
/// publication, save, and local-path identifiers.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct TargetIdentity {
    stable_hash: String,
}

impl TargetIdentity {
    /// Reconstruct a validated stable identity from a durable journal name.
    pub fn from_stable_hash(value: impl Into<String>) -> Result<Self, AutomaticSyncError> {
        let identity = Self { stable_hash: value.into() };
        identity.validate()?;
        Ok(identity)
    }

    /// Derive a deterministic identity from a verified target scope.
    pub fn from_scope(scope: &VerifiedTargetScope) -> Result<Self, AutomaticSyncError> {
        require_identity_value("account scope", &scope.account_scope)?;
        require_identity_value("server scope", &scope.server_scope)?;
        require_identity_value("destination revision", &scope.destination_revision)?;
        require_identity_value("connection ID", &scope.connection_id)?;
        require_identity_value("canonical target", &scope.canonical_target)?;

        let normalized_server = normalize_server_scope(&scope.server_scope)?;
        let mut hash = Sha256::new();
        hash.update(b"sambee-automatic-native-edit-target-v1");
        hash_field(&mut hash, &scope.account_scope);
        hash_field(&mut hash, &normalized_server);
        hash_field(&mut hash, &scope.destination_revision);
        hash_field(&mut hash, &scope.connection_id);
        hash_field(&mut hash, &scope.canonical_target);
        Ok(Self {
            stable_hash: hex::encode(hash.finalize()),
        })
    }

    /// Full stable hash used for private directory and journal names.
    pub fn stable_hash(&self) -> &str {
        &self.stable_hash
    }

    /// A private target-directory component independent of operation IDs.
    pub fn directory_component(&self) -> String {
        format!("target-{}", self.stable_hash)
    }

    /// Return a stable filename suffix without exposing target scope values.
    pub fn collision_suffix(&self, minimum_hex_digits: usize) -> String {
        let digits = minimum_hex_digits.clamp(12, 64);
        format!("-{}", &self.stable_hash[..digits])
    }

    fn validate(&self) -> Result<(), AutomaticSyncError> {
        if self.stable_hash.len() != 64
            || !self
                .stable_hash
                .bytes()
                .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        {
            return Err(AutomaticSyncError::Invariant("invalid stable target hash"));
        }
        Ok(())
    }
}

fn default_max_companion_concurrent_publications() -> u32 {
    1
}

fn current_epoch_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

fn normalize_server_scope(value: &str) -> Result<String, AutomaticSyncError> {
    let Ok(mut parsed) = Url::parse(value) else {
        let opaque = value.trim();
        if opaque.is_empty()
            || opaque.chars().any(char::is_control)
            || opaque.chars().any(char::is_whitespace)
            || opaque.contains(['/', '\\', '@'])
        {
            return Err(AutomaticSyncError::InvalidServerScope);
        }
        return Ok(opaque.to_ascii_lowercase());
    };
    if !matches!(parsed.scheme(), "http" | "https")
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err(AutomaticSyncError::InvalidServerScope);
    }

    let path = parsed.path().trim_end_matches('/').to_string();
    let normalized_path = if path.is_empty() { "/" } else { &path };
    parsed.set_path(normalized_path);
    let mut normalized = parsed.to_string();
    if normalized.ends_with('/') && parsed.path() == "/" {
        normalized.pop();
    }
    Ok(normalized)
}

fn require_identity_value(label: &'static str, value: &str) -> Result<(), AutomaticSyncError> {
    if value.is_empty() {
        return Err(AutomaticSyncError::InvalidIdentity(label));
    }
    if value.chars().any(char::is_control) {
        return Err(AutomaticSyncError::InvalidIdentity(label));
    }
    Ok(())
}

fn hash_field(hash: &mut Sha256, value: &str) {
    hash.update((value.len() as u64).to_le_bytes());
    hash.update(value.as_bytes());
}

/// Windows filename limits expressed in UTF-16 code units.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct WindowsPathLimits {
    pub max_component_utf16_units: usize,
    pub max_path_utf16_units: Option<usize>,
}

impl Default for WindowsPathLimits {
    fn default() -> Self {
        Self {
            max_component_utf16_units: 255,
            max_path_utf16_units: Some(260),
        }
    }
}

/// Result of deterministic Windows working-name resolution.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResolvedLocalName {
    pub basename: String,
    pub changed: bool,
    pub collision_avoided: bool,
    pub hash_suffix: Option<String>,
}

/// Map an SMB basename to an exact or deterministic Windows-safe basename.
///
/// `occupied_siblings` is case-insensitively compared using Unicode
/// normalization. A stable hash of the target identity is the only collision
/// disambiguator.
pub fn resolve_windows_local_name<I, S>(
    original_basename: &str,
    identity: &TargetIdentity,
    target_directory: &Path,
    occupied_siblings: I,
    limits: WindowsPathLimits,
) -> Result<ResolvedLocalName, AutomaticSyncError>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    if original_basename.is_empty() {
        return Err(AutomaticSyncError::FilenameMapping("the original basename is empty"));
    }
    if limits.max_component_utf16_units == 0 || limits.max_path_utf16_units == Some(0) {
        return Err(AutomaticSyncError::FilenameMapping("the configured Windows path limit is empty"));
    }

    identity.validate()?;
    let sanitized = sanitize_windows_basename(original_basename);
    let occupied = occupied_siblings
        .into_iter()
        .map(|name| windows_collision_key(name.as_ref()))
        .collect::<BTreeSet<_>>();
    let component_budget = available_component_budget(target_directory, limits)?;

    if utf16_len(&sanitized) <= component_budget && !occupied.contains(&windows_collision_key(&sanitized)) {
        return Ok(ResolvedLocalName {
            basename: sanitized.clone(),
            changed: sanitized != original_basename,
            collision_avoided: false,
            hash_suffix: None,
        });
    }

    for suffix_digits in hash_suffix_lengths() {
        let suffix = identity.collision_suffix(suffix_digits);
        if let Some(candidate) = fit_windows_basename(&sanitized, &suffix, component_budget) {
            if !occupied.contains(&windows_collision_key(&candidate)) {
                return Ok(ResolvedLocalName {
                    basename: candidate,
                    changed: true,
                    collision_avoided: occupied.contains(&windows_collision_key(&sanitized)),
                    hash_suffix: Some(suffix),
                });
            }
        }
    }

    Err(AutomaticSyncError::FilenameMapping(
        "a stable target hash cannot fit without colliding with a sibling",
    ))
}

fn hash_suffix_lengths() -> impl Iterator<Item = usize> {
    [12, 16, 20, 24, 32, 40, 48, 56, 64].into_iter()
}

fn available_component_budget(path: &Path, limits: WindowsPathLimits) -> Result<usize, AutomaticSyncError> {
    let mut component_budget = limits.max_component_utf16_units;
    if let Some(max_path) = limits.max_path_utf16_units {
        let parent_units = path.as_os_str().to_string_lossy().encode_utf16().count();
        component_budget = component_budget.min(
            max_path
                .checked_sub(parent_units)
                .and_then(|remaining| remaining.checked_sub(1))
                .ok_or(AutomaticSyncError::FilenameMapping(
                    "the private target directory already reaches the Windows path limit",
                ))?,
        );
    }
    if component_budget == 0 {
        return Err(AutomaticSyncError::FilenameMapping(
            "no Windows filename component fits in the private target path",
        ));
    }
    Ok(component_budget)
}

fn fit_windows_basename(base: &str, suffix: &str, max_units: usize) -> Option<String> {
    let (stem, extension) = split_filename(base);
    let suffix_units = utf16_len(suffix);
    if suffix_units >= max_units {
        return None;
    }

    let mut extension = extension;
    let mut stem = stem;
    if stem.is_empty() {
        stem = "Untitled".to_string();
    }

    let extension_minimum = if extension.is_empty() { 0 } else { 1 };
    let extension_budget = max_units
        .saturating_sub(suffix_units + extension_minimum + 1)
        .max(extension_minimum);

    if !extension.is_empty() && utf16_len(&extension) > extension_budget {
        let body_budget = extension_budget.saturating_sub(1);
        let trimmed_body = truncate_utf16_at_grapheme_boundary(extension.trim_start_matches('.'), body_budget);
        extension = if trimmed_body.is_empty() {
            String::new()
        } else {
            format!(".{trimmed_body}")
        };
    }

    let stem_budget = max_units.saturating_sub(suffix_units + utf16_len(&extension));
    let mut shortened_stem = truncate_utf16_at_grapheme_boundary(&stem, stem_budget);
    if shortened_stem.is_empty() {
        shortened_stem = truncate_utf16_at_grapheme_boundary("Untitled", stem_budget);
    }
    if shortened_stem.is_empty() {
        return None;
    }

    Some(format!("{shortened_stem}{suffix}{extension}"))
}

fn sanitize_windows_basename(original: &str) -> String {
    let mut sanitized = String::with_capacity(original.len());
    let mut replacing = false;
    for ch in original.chars() {
        let unsupported = matches!(ch, '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*') || ch <= '\u{001f}';
        if unsupported {
            if !replacing {
                sanitized.push('_');
            }
            replacing = true;
        } else {
            sanitized.push(ch);
            replacing = false;
        }
    }

    while sanitized.ends_with([' ', '.']) {
        sanitized.pop();
    }
    if sanitized.is_empty() || sanitized == "." || sanitized == ".." {
        return "Untitled".to_string();
    }

    let reserved_check = sanitized.split('.').next().unwrap_or_default().trim_end_matches([' ', '.']);
    if is_windows_reserved_name(reserved_check) {
        sanitized.insert(0, '_');
    }
    sanitized
}

fn split_filename(value: &str) -> (String, String) {
    match value.rfind('.') {
        Some(position) if position > 0 && position + 1 < value.len() => (value[..position].to_string(), value[position..].to_string()),
        _ => (value.to_string(), String::new()),
    }
}

fn is_windows_reserved_name(value: &str) -> bool {
    let normalized = value.to_uppercase();
    matches!(normalized.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CLOCK$" | "CONIN$" | "CONOUT$")
        || normalized
            .strip_prefix("COM")
            .or_else(|| normalized.strip_prefix("LPT"))
            .is_some_and(is_windows_reserved_device_digit)
}

fn is_windows_reserved_device_digit(value: &str) -> bool {
    matches!(value, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
}

fn windows_collision_key(value: &str) -> String {
    value.trim_end_matches([' ', '.']).nfc().case_fold().collect()
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

/// Truncate at Unicode extended grapheme cluster boundaries without exceeding `max_units` UTF-16 code units.
fn truncate_utf16_at_grapheme_boundary(value: &str, max_units: usize) -> String {
    if max_units == 0 {
        return String::new();
    }

    let mut used_units = 0_usize;
    let mut end = 0_usize;
    for grapheme in unicode_segmentation::UnicodeSegmentation::graphemes(value, true) {
        let cluster_units = utf16_len(grapheme);
        if used_units.saturating_add(cluster_units) > max_units {
            break;
        }
        used_units += cluster_units;
        end += grapheme.len();
    }
    value[..end].to_string()
}

/// SHA-256 content digest persisted with a target baseline or snapshot.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ContentDigest(String);

impl ContentDigest {
    /// Construct a digest from verified bytes.
    pub fn from_bytes(bytes: &[u8]) -> Self {
        Self(format!("sha256:{}", hex::encode(Sha256::digest(bytes))))
    }

    /// Parse an existing SHA-256 digest.
    pub fn parse(value: impl Into<String>) -> Result<Self, AutomaticSyncError> {
        let value = value.into();
        let digest = Self(value);
        digest.validate().map(|_| digest)
    }

    /// Canonical textual representation.
    pub fn as_str(&self) -> &str {
        &self.0
    }

    fn validate(&self) -> Result<(), AutomaticSyncError> {
        let Some(hex_value) = self.0.strip_prefix("sha256:") else {
            return Err(AutomaticSyncError::Invariant("invalid content digest algorithm"));
        };
        if hex_value.len() != 64 || !hex_value.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase()) {
            return Err(AutomaticSyncError::Invariant("invalid content digest value"));
        }
        Ok(())
    }
}

/// A protected secret envelope reference or ciphertext.
///
/// Automatic journals never accept plaintext credential fields. Runtime
/// callers must protect material before constructing this value.
#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
pub struct ProtectedSecretEnvelope {
    envelope_id: String,
    protected_bytes: Vec<u8>,
}

impl ProtectedSecretEnvelope {
    /// Construct an opaque envelope from a bounded non-secret identifier and
    /// already protected bytes.
    pub fn new(envelope_id: impl Into<String>, protected_bytes: Vec<u8>) -> Result<Self, AutomaticSyncError> {
        let envelope_id = envelope_id.into();
        if envelope_id.is_empty()
            || envelope_id.len() > MAX_GRANT_REFERENCE_BYTES
            || envelope_id.chars().any(char::is_control)
            || protected_bytes.is_empty()
            || protected_bytes.len() > MAX_PROTECTED_SECRET_BYTES
        {
            return Err(AutomaticSyncError::InvalidIdentity("invalid protected secret envelope"));
        }
        Ok(Self {
            envelope_id,
            protected_bytes,
        })
    }

    /// Protected bytes only. The automatic domain never interprets them.
    pub fn protected_bytes(&self) -> &[u8] {
        &self.protected_bytes
    }

    /// Zero and clear the stored protected bytes after the grant is revoked.
    fn wipe(&mut self) {
        self.protected_bytes.fill(0);
        self.protected_bytes.clear();
        self.envelope_id = "revoked".to_string();
    }

    fn validate(&self, allow_wiped: bool) -> Result<(), AutomaticSyncError> {
        if self.envelope_id.is_empty()
            || self.envelope_id.len() > MAX_GRANT_REFERENCE_BYTES
            || self.envelope_id.chars().any(char::is_control)
            || (!allow_wiped && self.protected_bytes.is_empty())
            || self.protected_bytes.len() > MAX_PROTECTED_SECRET_BYTES
        {
            return Err(AutomaticSyncError::Invariant("invalid protected secret envelope"));
        }
        Ok(())
    }
}

impl fmt::Debug for ProtectedSecretEnvelope {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("ProtectedSecretEnvelope")
            .field("envelope_id", &"<redacted>")
            .field("protected_bytes", &"<redacted>")
            .finish()
    }
}

/// References required to renew a target-scoped background grant.
#[derive(Clone, Eq, PartialEq, Serialize, Deserialize)]
pub struct GrantMetadataReference {
    grant_id: String,
    envelope: ProtectedSecretEnvelope,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    revoked: bool,
}

impl GrantMetadataReference {
    /// Construct grant metadata without storing any plaintext token or capability.
    pub fn new(grant_id: impl Into<String>, envelope: ProtectedSecretEnvelope) -> Result<Self, AutomaticSyncError> {
        let grant_id = grant_id.into();
        if grant_id.is_empty() || grant_id.len() > MAX_GRANT_REFERENCE_BYTES || grant_id.chars().any(char::is_control) {
            return Err(AutomaticSyncError::InvalidIdentity("invalid background grant reference"));
        }
        Ok(Self {
            grant_id,
            envelope,
            revoked: false,
        })
    }

    /// Opaque server grant identifier.
    pub fn grant_id(&self) -> &str {
        &self.grant_id
    }

    /// Credential protector envelope.
    pub fn envelope(&self) -> &ProtectedSecretEnvelope {
        &self.envelope
    }

    /// Whether the local protected grant blob has been wiped after revocation.
    pub fn is_revoked(&self) -> bool {
        self.revoked
    }

    /// Wipe the local protected grant blob once the session enters terminal removed state.
    pub fn wipe_secret(&mut self) {
        self.envelope.wipe();
        self.revoked = true;
    }

    fn validate(&self, allow_revoked: bool) -> Result<(), AutomaticSyncError> {
        if self.grant_id.is_empty() || self.grant_id.len() > MAX_GRANT_REFERENCE_BYTES || self.grant_id.chars().any(char::is_control) {
            return Err(AutomaticSyncError::Invariant("invalid background grant reference"));
        }
        if self.revoked && !allow_revoked {
            return Err(AutomaticSyncError::Invariant("active session has a wiped grant"));
        }
        self.envelope.validate(allow_revoked && self.revoked)
    }
}

impl fmt::Debug for GrantMetadataReference {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter
            .debug_struct("GrantMetadataReference")
            .field("grant_id", &"<redacted>")
            .field("envelope", &self.envelope)
            .finish()
    }
}

/// Whether Companion observes later saves for the retained target.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ObservationState {
    Watching,
    NotWatching,
}

/// Current automatic sync phase, independent of observation state.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncPhase {
    Idle,
    Capturing,
    Publishing,
    NeedsAttention,
}

/// Active or terminal target-session lifetime.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum TargetLifecycle {
    Active,
    Removed {
        removed_at_epoch_seconds: u64,
        reason: RemovalReason,
    },
}

/// Why the terminal working copy was removed.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RemovalReason {
    UserRequested,
    ConflictDiscarded,
    AutomaticCleanup,
}

/// An immutable local snapshot of a successfully protected capture.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SnapshotRecord {
    pub snapshot_id: String,
    pub capture_generation: u64,
    pub content_digest: ContentDigest,
    pub byte_length: u64,
    pub relative_filename: String,
    pub captured_at_epoch_seconds: u64,
}

impl SnapshotRecord {
    /// Build an immutable record. The filename contains no operation/save ID.
    #[cfg(test)]
    pub fn new(
        capture_generation: u64,
        content_digest: ContentDigest,
        byte_length: u64,
        captured_at_epoch_seconds: u64,
    ) -> Result<Self, AutomaticSyncError> {
        content_digest.validate()?;
        if capture_generation == 0 {
            return Err(AutomaticSyncError::InvalidTransition("capture generations start at one"));
        }
        let digest_prefix = content_digest.as_str().strip_prefix("sha256:").unwrap_or_default().to_string();
        Ok(Self {
            snapshot_id: format!("capture-{capture_generation:020}-{}", &digest_prefix[..16]),
            capture_generation,
            content_digest,
            byte_length,
            relative_filename: format!("capture-{capture_generation:020}-{}.snapshot", &digest_prefix[..16]),
            captured_at_epoch_seconds,
        })
    }

    #[cfg(any(windows, test))]
    pub(super) fn from_protected_capture(
        pending: &PendingCapture,
        digest: ContentDigest,
        byte_length: u64,
    ) -> Result<Self, AutomaticSyncError> {
        if pending.expected_bytes != Some(byte_length) {
            return Err(AutomaticSyncError::InvalidTransition(
                "protected capture length does not match the journal",
            ));
        }
        digest.validate()?;
        let snapshot_id = format!("{}{}", pending.sealed_prefix()?, digest.as_str().trim_start_matches("sha256:"));
        let snapshot = Self {
            relative_filename: format!("{snapshot_id}.snapshot"),
            snapshot_id,
            capture_generation: pending.capture_generation,
            content_digest: digest,
            byte_length,
            captured_at_epoch_seconds: pending.started_at_epoch_seconds,
        };
        snapshot.validate()?;
        Ok(snapshot)
    }

    fn validate(&self) -> Result<(), AutomaticSyncError> {
        self.content_digest.validate()?;
        if self.capture_generation == 0
            || self.snapshot_id.is_empty()
            || self.snapshot_id.len() > 128
            || self.snapshot_id.chars().any(char::is_control)
        {
            return Err(AutomaticSyncError::Invariant("invalid snapshot record"));
        }
        validate_relative_filename(&self.relative_filename)
    }
}

/// Whether a publication attempt targets the original SMB file or a conflict sibling.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PublicationAttemptKind {
    #[default]
    Target,
    SaveAsCopy,
}

/// Atomic publication behavior requested for a snapshot.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NativeEditPublicationMode {
    Replace,
    CreateIfMissing,
    SaveAsCopy,
}

/// Durable identity and destination bound to one publication attempt.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PublicationAttempt {
    pub save_id: String,
    pub destination_revision: String,
    pub started_at_epoch_seconds: u64,
    #[serde(default)]
    pub kind: PublicationAttemptKind,
    /// Present only before Companion durably authorizes its first content PUT.
    /// Older journals without this proof are treated as possibly having sent it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unstarted_mode: Option<NativeEditPublicationMode>,
}

impl PublicationAttempt {
    /// Construct a bounded opaque save attempt reference.
    pub fn new(
        save_id: impl Into<String>,
        destination_revision: impl Into<String>,
        started_at_epoch_seconds: u64,
    ) -> Result<Self, AutomaticSyncError> {
        Self::new_with_kind(
            save_id,
            destination_revision,
            started_at_epoch_seconds,
            PublicationAttemptKind::Target,
        )
    }

    /// Construct a bounded opaque Save as copy attempt reference.
    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn new_save_as_copy(
        save_id: impl Into<String>,
        destination_revision: impl Into<String>,
        started_at_epoch_seconds: u64,
    ) -> Result<Self, AutomaticSyncError> {
        Self::new_with_kind(
            save_id,
            destination_revision,
            started_at_epoch_seconds,
            PublicationAttemptKind::SaveAsCopy,
        )
    }

    fn new_with_kind(
        save_id: impl Into<String>,
        destination_revision: impl Into<String>,
        started_at_epoch_seconds: u64,
        kind: PublicationAttemptKind,
    ) -> Result<Self, AutomaticSyncError> {
        let save_id = save_id.into();
        let destination_revision = destination_revision.into();
        if save_id.is_empty() || save_id.len() > MAX_GRANT_REFERENCE_BYTES || save_id.chars().any(char::is_control) {
            return Err(AutomaticSyncError::InvalidTransition("invalid save reference"));
        }
        require_identity_value("destination revision", &destination_revision)?;
        Ok(Self {
            save_id,
            destination_revision,
            started_at_epoch_seconds,
            kind,
            unstarted_mode: None,
        })
    }

    #[cfg(any(windows, test))]
    pub fn before_upload(mut self, mode: NativeEditPublicationMode) -> Self {
        self.unstarted_mode = Some(mode);
        self
    }

    fn validate(&self) -> Result<(), AutomaticSyncError> {
        if self.save_id.is_empty() || self.save_id.len() > MAX_GRANT_REFERENCE_BYTES || self.save_id.chars().any(char::is_control) {
            return Err(AutomaticSyncError::Invariant("invalid save reference"));
        }
        if self
            .unstarted_mode
            .is_some_and(|mode| (mode == NativeEditPublicationMode::SaveAsCopy) != (self.kind == PublicationAttemptKind::SaveAsCopy))
        {
            return Err(AutomaticSyncError::Invariant("publication mode does not match the saved attempt"));
        }
        require_identity_value("destination revision", &self.destination_revision)
            .map_err(|_| AutomaticSyncError::Invariant("invalid publication destination revision"))
    }
}

/// Delivery state for one immutable snapshot in the per-target queue.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum SnapshotDeliveryState {
    /// Durable capture that has never been sent.
    NeverSent,
    /// Sent attempt; it can no longer be superseded by a newer capture.
    InFlight { attempt: PublicationAttempt },
    /// Reply/result was not conclusive; receipt-first recovery is required.
    Uncertain {
        attempt: PublicationAttempt,
        became_uncertain_at_epoch_seconds: u64,
    },
    /// The user kept this still-unresolved publication local-only. It remains
    /// available for export but is not eligible for upload or deletion.
    RetainedLocalOnly {
        attempt: PublicationAttempt,
        retired_at_epoch_seconds: u64,
    },
}

/// One queue entry. The snapshot itself is immutable; only delivery metadata
/// changes.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SaveQueueEntry {
    pub snapshot: SnapshotRecord,
    pub delivery: SnapshotDeliveryState,
}

/// Why an automatically retained snapshot is now safe to remove.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SnapshotCleanupReason {
    ConfirmedOnSmb,
    SupersededNeverSent,
    BaselineAlreadyConfirmed,
    DuplicateCapturedContent,
    SavedAsCopy,
    DiscardedLocalConflict,
    RetiredLocalOnlyResolved,
}

/// Journaled authority for safe post-commit snapshot cleanup.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct SnapshotCleanupRecord {
    pub snapshot: SnapshotRecord,
    pub reason: SnapshotCleanupReason,
    pub authorized_at_epoch_seconds: u64,
}

/// Why a capture was added or did not need to enter the queue.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum CaptureEnqueueOutcome {
    Queued,
    SkippedBaselineMatch(SnapshotRecord),
    SkippedDuplicateCapture(SnapshotRecord),
    SupersededNeverSent(SnapshotRecord),
}

/// Persistent capture currently in progress.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct PendingCapture {
    pub capture_generation: u64,
    pub reservation_id: String,
    pub started_at_epoch_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_bytes: Option<u64>,
}

#[cfg(any(windows, test))]
impl PendingCapture {
    pub(super) fn attempt_id(&self) -> Result<uuid::Uuid, AutomaticSyncError> {
        self.reservation_id
            .strip_prefix("capture-")
            .and_then(|value| uuid::Uuid::parse_str(value).ok())
            .ok_or(AutomaticSyncError::Invariant("invalid protected capture attempt"))
    }

    pub(super) fn staging_basename(&self) -> Result<String, AutomaticSyncError> {
        Ok(format!("capture-{}.partial", self.attempt_id()?.simple()))
    }

    pub(super) fn sealed_prefix(&self) -> Result<String, AutomaticSyncError> {
        Ok(format!("capture-{:020}-{}-", self.capture_generation, self.attempt_id()?.simple()))
    }
}

/// Persistent reference to an uncertain publication.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct UncertainSaveState {
    pub snapshot_id: String,
    pub attempt: PublicationAttempt,
    pub became_uncertain_at_epoch_seconds: u64,
}

/// User-selected pause that retires an uncertain attempt without calling it a
/// failure or success.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct LocalOnlyPause {
    pub snapshot_id: String,
    pub attempt: PublicationAttempt,
    pub paused_at_epoch_seconds: u64,
    #[serde(default)]
    pub resume_verified_at_epoch_seconds: Option<u64>,
    #[serde(default)]
    pub receipt_outcome: Option<LocalOnlyReceiptOutcome>,
}

/// Conclusive receipt outcomes that prove a retained publication can no
/// longer mutate SMB after its local-only retirement.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LocalOnlyReceiptOutcome {
    Published,
    Failed,
    Unknown,
}

/// Durable non-network attention category.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionReason {
    WorkingFileMissing,
    WorkingFileUnreadable,
    SnapshotMissing,
    LocalJournalRecoveryRequired,
    AuthorizationRecoveryRequired,
    WriteAccessRevoked,
    DestinationRevisionChanged,
    ContentConflict,
    RemoteStateUnverified,
    StorageBudgetUnavailable,
    StorageBudgetInvalid,
    StorageFreeSpaceUnavailable,
}

impl AttentionReason {
    /// Whether this attention state must pause background publication of
    /// already-captured immutable snapshots.
    pub fn blocks_publication(&self) -> bool {
        !matches!(
            self,
            Self::StorageBudgetUnavailable
                | Self::StorageBudgetInvalid
                | Self::StorageFreeSpaceUnavailable
                | Self::WorkingFileMissing
                | Self::WorkingFileUnreadable
        )
    }

    /// Whether a stopped session with no unsynced local changes or queued
    /// snapshots can be cleanly removed despite this terminal attention state.
    pub fn allows_clean_removal(&self) -> bool {
        matches!(self, Self::DestinationRevisionChanged | Self::WriteAccessRevoked)
    }

    /// Whether a stopped session with unsynced local edits or blocked
    /// snapshots can be retired via confirmed `Discard local edits`.
    pub fn allows_confirmed_discard(&self) -> bool {
        matches!(
            self,
            Self::ContentConflict | Self::DestinationRevisionChanged | Self::WriteAccessRevoked | Self::SnapshotMissing
        )
    }
}

/// Durable attention marker without server response bodies or credentials.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct AttentionState {
    pub reason: AttentionReason,
    pub snapshot_id: Option<String>,
    pub detected_at_epoch_seconds: u64,
}

/// Save queue with one in-flight publication at most.
#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct SaveGenerationQueue {
    entries: Vec<SaveQueueEntry>,
    last_enqueued_generation: u64,
}

impl SaveGenerationQueue {
    /// Create an empty queue.
    pub fn new() -> Self {
        Self::default()
    }

    /// Read immutable queue entries in generation order.
    pub fn entries(&self) -> &[SaveQueueEntry] {
        &self.entries
    }

    /// True when no snapshot or unresolved publication remains.
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// True when the queue contains uploadable work. Retained local-only
    /// snapshots are never replayed.
    pub fn has_uploadable_work(&self) -> bool {
        self.entries
            .iter()
            .any(|entry| !matches!(entry.delivery, SnapshotDeliveryState::RetainedLocalOnly { .. }))
    }

    /// Return the one in-flight save, if any.
    pub fn in_flight_save(&self) -> Option<&PublicationAttempt> {
        self.entries.iter().find_map(|entry| match &entry.delivery {
            SnapshotDeliveryState::InFlight { attempt } => Some(attempt),
            _ => None,
        })
    }

    /// Add a verified capture. Only a never-sent tail may be replaced.
    pub fn enqueue(
        &mut self,
        snapshot: SnapshotRecord,
        baseline_digest: Option<&ContentDigest>,
    ) -> Result<CaptureEnqueueOutcome, AutomaticSyncError> {
        if self.last_enqueued_generation >= snapshot.capture_generation {
            return Err(AutomaticSyncError::InvalidTransition(
                "capture generation must be strictly increasing",
            ));
        }
        self.last_enqueued_generation = snapshot.capture_generation;
        if baseline_digest == Some(&snapshot.content_digest) && !self.has_uploadable_work() {
            return Ok(CaptureEnqueueOutcome::SkippedBaselineMatch(snapshot));
        }

        if let Some(last) = self.entries.last() {
            if last.snapshot.content_digest == snapshot.content_digest && matches!(last.delivery, SnapshotDeliveryState::NeverSent) {
                return Ok(CaptureEnqueueOutcome::SkippedDuplicateCapture(snapshot));
            }
        }

        let never_sent_index = self
            .entries
            .iter()
            .rposition(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent));
        if let Some(index) = never_sent_index {
            let replaced = self.entries.remove(index);
            self.entries.push(SaveQueueEntry {
                snapshot,
                delivery: SnapshotDeliveryState::NeverSent,
            });
            return Ok(CaptureEnqueueOutcome::SupersededNeverSent(replaced.snapshot));
        }

        self.entries.push(SaveQueueEntry {
            snapshot,
            delivery: SnapshotDeliveryState::NeverSent,
        });
        Ok(CaptureEnqueueOutcome::Queued)
    }

    fn publication_index(&self, kind: PublicationAttemptKind) -> Option<usize> {
        let never_sent = |entry: &SaveQueueEntry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent);
        match kind {
            PublicationAttemptKind::Target => self.entries.iter().position(never_sent),
            PublicationAttemptKind::SaveAsCopy => self.entries.iter().rposition(never_sent),
        }
    }

    pub fn next_publication_snapshot(&self, kind: PublicationAttemptKind) -> Option<&SnapshotRecord> {
        self.publication_index(kind).map(|index| &self.entries[index].snapshot)
    }

    /// Begin publication of the next eligible snapshot. An explicit conflict
    /// copy uses the most recent protected edit, not an earlier copied version.
    pub fn begin_publication(&mut self, attempt: PublicationAttempt) -> Result<&SnapshotRecord, AutomaticSyncError> {
        if self.entries.iter().any(|entry| {
            matches!(
                entry.delivery,
                SnapshotDeliveryState::InFlight { .. } | SnapshotDeliveryState::Uncertain { .. }
            )
        }) {
            return Err(AutomaticSyncError::InvalidTransition(
                "the target already has an in-flight or unresolved publication",
            ));
        }
        let index = self
            .publication_index(attempt.kind)
            .ok_or(AutomaticSyncError::MissingRecord("never-sent snapshot"))?;
        let entry = &mut self.entries[index];
        entry.delivery = SnapshotDeliveryState::InFlight { attempt };
        Ok(&entry.snapshot)
    }

    /// Return an in-flight save to the never-sent state after a conclusively
    /// retryable failure.
    pub fn mark_retryable_failure(&mut self, save_id: &str) -> Result<(), AutomaticSyncError> {
        let entry = self.entry_for_in_flight_save(save_id)?;
        entry.delivery = SnapshotDeliveryState::NeverSent;
        Ok(())
    }

    /// Preserve a sent snapshot and require receipt-first recovery.
    pub fn mark_uncertain(&mut self, save_id: &str, now: u64) -> Result<UncertainSaveState, AutomaticSyncError> {
        let entry = self.entry_for_in_flight_save(save_id)?;
        let SnapshotDeliveryState::InFlight { attempt } = entry.delivery.clone() else {
            unreachable!("entry_for_in_flight_save selected an in-flight entry")
        };
        let uncertain = UncertainSaveState {
            snapshot_id: entry.snapshot.snapshot_id.clone(),
            attempt: attempt.clone(),
            became_uncertain_at_epoch_seconds: now,
        };
        entry.delivery = SnapshotDeliveryState::Uncertain {
            attempt,
            became_uncertain_at_epoch_seconds: now,
        };
        Ok(uncertain)
    }

    /// Convert a conclusively retryable uncertain publication back to a
    /// never-sent snapshot. The old save ID is deliberately discarded.
    pub fn confirm_retryable_failure(&mut self, save_id: &str) -> Result<&SnapshotRecord, AutomaticSyncError> {
        let index = self
            .entries
            .iter()
            .position(|entry| match &entry.delivery {
                SnapshotDeliveryState::InFlight { attempt }
                | SnapshotDeliveryState::Uncertain { attempt, .. }
                | SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } => attempt.save_id == save_id,
                SnapshotDeliveryState::NeverSent => false,
            })
            .ok_or(AutomaticSyncError::MissingRecord("uncertain publication"))?;
        let entry = &mut self.entries[index];
        if !matches!(entry.delivery, SnapshotDeliveryState::Uncertain { .. }) {
            return Err(AutomaticSyncError::InvalidTransition(
                "only an uncertain publication can be returned for a new save ID",
            ));
        }
        entry.delivery = SnapshotDeliveryState::NeverSent;
        Ok(&entry.snapshot)
    }

    /// Return an in-flight or uncertain save to never-sent after a conclusive
    /// non-retryable rejection so the snapshot stays exportable and no longer uncertain.
    pub fn confirm_terminal_failure(&mut self, save_id: &str) -> Result<&SnapshotRecord, AutomaticSyncError> {
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| match &entry.delivery {
                SnapshotDeliveryState::InFlight { attempt } | SnapshotDeliveryState::Uncertain { attempt, .. } => {
                    attempt.save_id == save_id
                }
                SnapshotDeliveryState::NeverSent | SnapshotDeliveryState::RetainedLocalOnly { .. } => false,
            })
            .ok_or(AutomaticSyncError::MissingRecord("publication to mark failed"))?;
        entry.delivery = SnapshotDeliveryState::NeverSent;
        Ok(&entry.snapshot)
    }

    /// Retire an uncertain attempt while retaining its snapshot for export.
    pub fn retain_local_only(&mut self, save_id: &str, now: u64) -> Result<LocalOnlyPause, AutomaticSyncError> {
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| matches!(&entry.delivery, SnapshotDeliveryState::Uncertain { attempt, .. } if attempt.save_id == save_id))
            .ok_or(AutomaticSyncError::MissingRecord("uncertain snapshot"))?;
        let SnapshotDeliveryState::Uncertain { attempt, .. } = entry.delivery.clone() else {
            unreachable!("selected an uncertain entry")
        };
        let pause = LocalOnlyPause {
            snapshot_id: entry.snapshot.snapshot_id.clone(),
            attempt: attempt.clone(),
            paused_at_epoch_seconds: now,
            resume_verified_at_epoch_seconds: None,
            receipt_outcome: None,
        };
        entry.delivery = SnapshotDeliveryState::RetainedLocalOnly {
            attempt,
            retired_at_epoch_seconds: now,
        };
        Ok(pause)
    }

    /// Remove a retired local-only snapshot once a conclusive receipt allows resume.
    pub fn remove_retained_local_only(&mut self, save_id: &str) -> Result<SnapshotRecord, AutomaticSyncError> {
        let index = self
            .entries
            .iter()
            .position(
                |entry| matches!(&entry.delivery, SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } if attempt.save_id == save_id),
            )
            .ok_or(AutomaticSyncError::MissingRecord("retired local-only snapshot"))?;
        Ok(self.entries.remove(index).snapshot)
    }

    /// Complete a Save as copy attempt while keeping the conflicted snapshot
    /// queued as `NeverSent` so Download edited copy and Discard local edits
    /// remain available and the worker does not re-capture the unchanged file.
    pub fn complete_save_as_copy(&mut self, save_id: &str) -> Result<SnapshotRecord, AutomaticSyncError> {
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| match &entry.delivery {
                SnapshotDeliveryState::InFlight { attempt } | SnapshotDeliveryState::Uncertain { attempt, .. } => {
                    attempt.save_id == save_id
                }
                SnapshotDeliveryState::NeverSent | SnapshotDeliveryState::RetainedLocalOnly { .. } => false,
            })
            .ok_or(AutomaticSyncError::MissingRecord("save-as-copy publication to confirm"))?;
        entry.delivery = SnapshotDeliveryState::NeverSent;
        Ok(entry.snapshot.clone())
    }

    /// Confirm an in-flight or uncertain save and remove its snapshot from the
    /// upload queue. The caller must journal the returned cleanup intent with
    /// the baseline update before deleting the file.
    pub fn confirm(&mut self, save_id: &str) -> Result<SnapshotRecord, AutomaticSyncError> {
        let index = self
            .entries
            .iter()
            .position(|entry| match &entry.delivery {
                SnapshotDeliveryState::InFlight { attempt } | SnapshotDeliveryState::Uncertain { attempt, .. } => {
                    attempt.save_id == save_id
                }
                SnapshotDeliveryState::NeverSent | SnapshotDeliveryState::RetainedLocalOnly { .. } => false,
            })
            .ok_or(AutomaticSyncError::MissingRecord("publication to confirm"))?;
        Ok(self.entries.remove(index).snapshot)
    }

    /// Confirm that current SMB content already equals an exact never-sent
    /// snapshot. No in-flight, uncertain, or retained-local-only entry can be
    /// removed through this path.
    pub fn confirm_never_sent_content(&mut self, snapshot_id: &str) -> Result<SnapshotRecord, AutomaticSyncError> {
        let index = self
            .entries
            .iter()
            .position(|entry| entry.snapshot.snapshot_id == snapshot_id)
            .ok_or(AutomaticSyncError::MissingRecord("never-sent snapshot"))?;
        if !matches!(self.entries[index].delivery, SnapshotDeliveryState::NeverSent) {
            return Err(AutomaticSyncError::InvalidTransition(
                "only a never-sent snapshot can be confirmed without publication",
            ));
        }
        Ok(self.entries.remove(index).snapshot)
    }

    fn entry_for_in_flight_save(&mut self, save_id: &str) -> Result<&mut SaveQueueEntry, AutomaticSyncError> {
        self.entries
            .iter_mut()
            .find(|entry| matches!(&entry.delivery, SnapshotDeliveryState::InFlight { attempt } if attempt.save_id == save_id))
            .ok_or(AutomaticSyncError::MissingRecord("in-flight snapshot"))
    }

    fn validate(&self) -> Result<(), AutomaticSyncError> {
        let mut generations = BTreeSet::new();
        let mut ids = BTreeSet::new();
        let mut paths = BTreeSet::new();
        let mut active = 0_u8;
        for entry in &self.entries {
            if !generations.insert(entry.snapshot.capture_generation)
                || !ids.insert(entry.snapshot.snapshot_id.as_str())
                || !paths.insert(entry.snapshot.relative_filename.as_str())
            {
                return Err(AutomaticSyncError::Invariant("duplicate snapshot queue identity"));
            }
            if matches!(
                entry.delivery,
                SnapshotDeliveryState::InFlight { .. } | SnapshotDeliveryState::Uncertain { .. }
            ) {
                active += 1;
            }
            entry.snapshot.validate()?;
            match &entry.delivery {
                SnapshotDeliveryState::NeverSent => {}
                SnapshotDeliveryState::InFlight { attempt }
                | SnapshotDeliveryState::Uncertain { attempt, .. }
                | SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } => attempt.validate()?,
            }
        }
        if active > 1 {
            return Err(AutomaticSyncError::Invariant(
                "more than one target publication is in flight or uncertain",
            ));
        }
        if self
            .entries
            .iter()
            .any(|entry| entry.snapshot.capture_generation > self.last_enqueued_generation)
        {
            return Err(AutomaticSyncError::Invariant("queue generation counter is behind a snapshot"));
        }
        Ok(())
    }
}

/// Result of a pure stop or resume transition.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StateTransitionResult {
    Changed,
    Unchanged,
}

/// Requirements for one explicit resume-watching request.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ResumeWatchingRequest {
    pub local_observation: WorkingFileObservation,
    pub proof: ResumeWatchingProof,
}

/// Additional safety proof needed after a local-only pause.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum ResumeWatchingProof {
    /// An ordinary stopped copy only needs a successful local rescan.
    LocalRescan,
    /// The retained old publication is conclusively unable to affect SMB later.
    OldPublicationCanNoLongerTakeEffect,
}

/// One bounded working-file observation used by state transitions.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct WorkingFileObservation {
    pub content_digest: ContentDigest,
    pub byte_length: u64,
    pub observed_at_epoch_seconds: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct DiscardReview {
    pub version: String,
    pub conflict_copy_confirmed: bool,
}

/// Removal blockers determined without touching the filesystem.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum RemovalBlocker {
    Watching,
    WorkingFileMissing,
    DigestMismatch,
    AppInUse,
    CheckInconclusive,
    PendingCapture,
    PendingSnapshot,
    UncertainPublication,
    LocalOnlyPause,
    NeedsAttention,
    NoConfirmedBaseline,
    AlreadyRemoved,
}

/// Pure result for one working-copy removal check.
#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RemovalEligibility {
    Eligible,
    Blocked(Vec<RemovalBlocker>),
}

/// Inputs supplied by the serialized session worker at removal time.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RemovalCheck {
    pub working_file: Option<WorkingFileObservation>,
    pub file_identity_verified: bool,
    pub app_in_use: Option<bool>,
}

/// Durable state for one verified account and canonical target.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct TargetSession {
    pub format_version: u16,
    pub scope: VerifiedTargetScope,
    pub identity: TargetIdentity,
    #[serde(default)]
    pub server_url: Option<String>,
    #[serde(default)]
    pub backend_server_scope: Option<String>,
    #[serde(default = "default_max_companion_concurrent_publications")]
    pub max_companion_concurrent_publications: u32,
    pub original_name: String,
    pub local_name: String,
    pub local_name_changed: bool,
    pub observation: ObservationState,
    pub sync_phase: SyncPhase,
    pub lifecycle: TargetLifecycle,
    pub baseline_digest: Option<ContentDigest>,
    pub grant: GrantMetadataReference,
    pub queue: SaveGenerationQueue,
    pub pending_capture: Option<PendingCapture>,
    pub uncertain_save: Option<UncertainSaveState>,
    pub local_only_pause: Option<LocalOnlyPause>,
    pub attention: Option<AttentionState>,
    pub pending_snapshot_cleanup: Vec<SnapshotCleanupRecord>,
    pub last_capture_generation: u64,
    #[serde(default)]
    pub state_changed_at_epoch_seconds: u64,
    #[serde(default)]
    pub last_confirmed_save_at_epoch_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_conflict_copy_digest: Option<ContentDigest>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub confirmed_conflict_copy_path: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub pending_grant_revocation: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

impl TargetSession {
    /// Create a new automatic target session. No legacy operation or save ID
    /// participates in its identity or directory.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        scope: VerifiedTargetScope,
        original_name: impl Into<String>,
        local_name: impl Into<String>,
        baseline_digest: ContentDigest,
        grant: GrantMetadataReference,
    ) -> Result<Self, AutomaticSyncError> {
        let original_name = original_name.into();
        let local_name = local_name.into();
        validate_local_component(&local_name)?;
        if original_name.is_empty() {
            return Err(AutomaticSyncError::FilenameMapping("the original basename is empty"));
        }
        let identity = scope.identity()?;
        Ok(Self {
            format_version: AUTOMATIC_FORMAT_VERSION,
            scope,
            identity,
            server_url: None,
            backend_server_scope: None,
            max_companion_concurrent_publications: 1,
            local_name_changed: original_name != local_name,
            original_name,
            local_name,
            observation: ObservationState::Watching,
            sync_phase: SyncPhase::Idle,
            lifecycle: TargetLifecycle::Active,
            baseline_digest: Some(baseline_digest),
            grant,
            queue: SaveGenerationQueue::new(),
            pending_capture: None,
            uncertain_save: None,
            local_only_pause: None,
            attention: None,
            pending_snapshot_cleanup: Vec::new(),
            last_capture_generation: 0,
            state_changed_at_epoch_seconds: current_epoch_seconds(),
            last_confirmed_save_at_epoch_seconds: None,
            confirmed_conflict_copy_digest: None,
            confirmed_conflict_copy_path: None,
            pending_grant_revocation: false,
        })
    }

    /// Exact save ID retired into local-only state, when one exists.
    pub fn local_only_save_id(&self) -> Option<&str> {
        self.local_only_pause.as_ref().map(|pause| pause.attempt.save_id.as_str())
    }

    /// Whether a matching conclusive receipt authorizes a later explicit
    /// local-only resume.
    pub fn can_resume_local_only(&self) -> bool {
        let Some(pause) = &self.local_only_pause else {
            return false;
        };
        pause.resume_verified_at_epoch_seconds.is_some()
            && pause
                .resume_verified_at_epoch_seconds
                .is_some_and(|verified_at| verified_at >= pause.paused_at_epoch_seconds)
            && self.queue.entries.iter().any(|entry| {
                entry.snapshot.snapshot_id == pause.snapshot_id
                    && matches!(
                        &entry.delivery,
                        SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } if attempt == &pause.attempt
                    )
            })
    }

    /// Replace an unavailable protected grant without changing target,
    /// baseline, queue, observation, capture, or publication state.
    pub fn replace_unavailable_protected_grant(
        &mut self,
        grant: GrantMetadataReference,
        backend_server_scope: impl Into<String>,
        max_companion_concurrent_publications: u32,
        now: u64,
    ) -> Result<StateTransitionResult, AutomaticSyncError> {
        self.require_active()?;
        grant.validate(false)?;
        let backend_server_scope = backend_server_scope.into();
        require_identity_value("backend server scope", &backend_server_scope)
            .map_err(|_| AutomaticSyncError::InvalidIdentity("backend server scope"))?;
        if max_companion_concurrent_publications == 0 {
            return Err(AutomaticSyncError::InvalidTransition(
                "automatic publication concurrency must be positive",
            ));
        }

        let changed = self.grant != grant
            || self.backend_server_scope.as_deref() != Some(backend_server_scope.as_str())
            || self.max_companion_concurrent_publications != max_companion_concurrent_publications;
        self.grant = grant;
        self.backend_server_scope = Some(backend_server_scope);
        self.max_companion_concurrent_publications = max_companion_concurrent_publications;
        let cleared_attention = self
            .attention
            .as_ref()
            .is_some_and(|attention| attention.reason == AttentionReason::AuthorizationRecoveryRequired);
        if cleared_attention {
            self.attention = None;
        }
        self.recalculate_phase();
        if changed || cleared_attention {
            self.state_changed_at_epoch_seconds = now;
        }
        Ok(if changed || cleared_attention {
            StateTransitionResult::Changed
        } else {
            StateTransitionResult::Unchanged
        })
    }

    /// Record that a verified server grant attachment refreshed authorization
    /// for the existing local protected grant, clearing only
    /// `AuthorizationRecoveryRequired` attention.
    pub fn confirm_attached_grant_authorization(
        &mut self,
        backend_server_scope: impl Into<String>,
        max_companion_concurrent_publications: u32,
        now: u64,
    ) -> Result<StateTransitionResult, AutomaticSyncError> {
        self.require_active()?;
        let backend_server_scope = backend_server_scope.into();
        require_identity_value("backend server scope", &backend_server_scope)
            .map_err(|_| AutomaticSyncError::InvalidIdentity("backend server scope"))?;
        if max_companion_concurrent_publications == 0 {
            return Err(AutomaticSyncError::InvalidTransition(
                "automatic publication concurrency must be positive",
            ));
        }

        let changed = self.backend_server_scope.as_deref() != Some(backend_server_scope.as_str())
            || self.max_companion_concurrent_publications != max_companion_concurrent_publications;
        self.backend_server_scope = Some(backend_server_scope);
        self.max_companion_concurrent_publications = max_companion_concurrent_publications;
        let cleared_attention = self
            .attention
            .as_ref()
            .is_some_and(|attention| attention.reason == AttentionReason::AuthorizationRecoveryRequired);
        if cleared_attention {
            self.attention = None;
        }
        self.recalculate_phase();
        if changed || cleared_attention {
            self.state_changed_at_epoch_seconds = now;
        }
        Ok(if changed || cleared_attention {
            StateTransitionResult::Changed
        } else {
            StateTransitionResult::Unchanged
        })
    }

    /// Persist an explicit stop without discarding in-flight or uncertain
    /// state.
    pub fn stop_watching(&mut self) -> Result<StateTransitionResult, AutomaticSyncError> {
        self.require_active()?;
        if self.observation == ObservationState::NotWatching {
            return Ok(StateTransitionResult::Unchanged);
        }
        self.observation = ObservationState::NotWatching;
        self.state_changed_at_epoch_seconds = current_epoch_seconds();
        Ok(StateTransitionResult::Changed)
    }

    /// Resume after a successful local rescan. A local-only pause requires an
    /// explicit proof that its old publication can no longer take effect.
    pub fn resume_watching(&mut self, request: ResumeWatchingRequest) -> Result<StateTransitionResult, AutomaticSyncError> {
        self.require_active()?;
        let retired_pause = if let Some(pause) = &self.local_only_pause {
            if request.proof != ResumeWatchingProof::OldPublicationCanNoLongerTakeEffect {
                return Err(AutomaticSyncError::InvalidTransition(
                    "the local-only pause requires conclusive publication safety proof",
                ));
            }
            if !self.can_resume_local_only() {
                return Err(AutomaticSyncError::InvalidTransition(
                    "the local-only save receipt has not proved that publication can no longer occur",
                ));
            }
            Some(pause.clone())
        } else {
            None
        };
        let now = current_epoch_seconds();
        let changed = self.observation == ObservationState::NotWatching || retired_pause.is_some();
        if let Some(pause) = retired_pause {
            let retired_snapshot = self.queue.remove_retained_local_only(&pause.attempt.save_id)?;
            let cleanup_reason = if pause.receipt_outcome == Some(LocalOnlyReceiptOutcome::Published)
                && pause.attempt.kind == PublicationAttemptKind::Target
            {
                self.baseline_digest = Some(retired_snapshot.content_digest.clone());
                self.last_confirmed_save_at_epoch_seconds = Some(now);
                SnapshotCleanupReason::ConfirmedOnSmb
            } else {
                SnapshotCleanupReason::RetiredLocalOnlyResolved
            };
            self.pending_snapshot_cleanup.push(SnapshotCleanupRecord {
                snapshot: retired_snapshot,
                reason: cleanup_reason,
                authorized_at_epoch_seconds: now,
            });
            self.local_only_pause = None;
        }
        self.observation = ObservationState::Watching;
        if self.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::WorkingFileMissing | AttentionReason::WorkingFileUnreadable
            )
        }) {
            self.attention = None;
        }
        let _ = request.local_observation;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        Ok(if changed {
            StateTransitionResult::Changed
        } else {
            StateTransitionResult::Unchanged
        })
    }

    /// Record a conclusive receipt for the exact publication retired by Keep
    /// local only. This never changes the queue, baseline, or observation.
    pub fn record_local_only_receipt(
        &mut self,
        save_id: &str,
        outcome: LocalOnlyReceiptOutcome,
        now: u64,
    ) -> Result<StateTransitionResult, AutomaticSyncError> {
        self.require_active()?;
        let pause = self.local_only_pause.clone().ok_or(AutomaticSyncError::InvalidTransition(
            "a local-only pause is required before receipt proof can be stored",
        ))?;
        if pause.attempt.save_id != save_id {
            return Err(AutomaticSyncError::InvalidTransition(
                "receipt save ID does not match the retired local-only publication",
            ));
        }
        if outcome == LocalOnlyReceiptOutcome::Unknown {
            return Ok(StateTransitionResult::Unchanged);
        }
        if pause.resume_verified_at_epoch_seconds.is_some() {
            return Ok(StateTransitionResult::Unchanged);
        }
        if now < pause.paused_at_epoch_seconds {
            return Err(AutomaticSyncError::InvalidTransition(
                "local-only receipt proof cannot predate the retirement",
            ));
        }
        let exact_retained_entry = self.queue.entries.iter().any(|entry| {
            entry.snapshot.snapshot_id == pause.snapshot_id
                && matches!(
                    &entry.delivery,
                    SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } if attempt == &pause.attempt
                )
        });
        if !exact_retained_entry {
            return Err(AutomaticSyncError::Invariant(
                "local-only receipt proof and retained queue entry disagree",
            ));
        }
        let pause = self.local_only_pause.as_mut().expect("local-only pause was verified above");
        pause.resume_verified_at_epoch_seconds = Some(now);
        pause.receipt_outcome = Some(outcome);
        self.state_changed_at_epoch_seconds = now;
        Ok(StateTransitionResult::Changed)
    }

    /// Reserve the next capture generation before protected capture writes a
    /// partial file.
    pub fn begin_capture(&mut self, reservation_id: impl Into<String>, now: u64) -> Result<u64, AutomaticSyncError> {
        self.require_active()?;
        if self.observation != ObservationState::Watching {
            return Err(AutomaticSyncError::InvalidTransition("a stopped target cannot begin capture"));
        }
        if self.local_only_pause.is_some() {
            return Err(AutomaticSyncError::InvalidTransition(
                "a local-only target cannot capture for automatic upload",
            ));
        }
        if self.pending_capture.is_some() {
            return Err(AutomaticSyncError::InvalidTransition("a capture is already pending"));
        }
        let generation = self
            .last_capture_generation
            .checked_add(1)
            .ok_or(AutomaticSyncError::InvalidTransition("capture generation overflow"))?;
        self.pending_capture = Some(PendingCapture {
            capture_generation: generation,
            reservation_id: reservation_id.into(),
            started_at_epoch_seconds: now,
            expected_bytes: None,
        });
        self.sync_phase = SyncPhase::Capturing;
        self.state_changed_at_epoch_seconds = now;
        Ok(generation)
    }

    #[cfg(any(windows, test))]
    pub(super) fn begin_protected_capture(
        &mut self,
        attempt_id: uuid::Uuid,
        size: u64,
        now: u64,
    ) -> Result<PendingCapture, AutomaticSyncError> {
        self.begin_capture(format!("capture-{attempt_id}"), now)?;
        let pending = self.pending_capture.as_mut().expect("begin_capture recorded the pending capture");
        pending.expected_bytes = Some(size);
        Ok(pending.clone())
    }

    /// Complete a protected capture and apply queue replacement rules.
    pub fn complete_capture(&mut self, snapshot: SnapshotRecord, now: u64) -> Result<CaptureEnqueueOutcome, AutomaticSyncError> {
        let pending = self
            .pending_capture
            .as_ref()
            .ok_or(AutomaticSyncError::MissingRecord("pending capture"))?;
        if pending.capture_generation != snapshot.capture_generation {
            return Err(AutomaticSyncError::InvalidTransition(
                "the completed capture generation does not match the reservation",
            ));
        }
        let outcome = self.queue.enqueue(snapshot, self.baseline_digest.as_ref())?;
        self.last_capture_generation = pending.capture_generation;
        self.pending_capture = None;
        let cleanup = match &outcome {
            CaptureEnqueueOutcome::SupersededNeverSent(snapshot) => Some((snapshot, SnapshotCleanupReason::SupersededNeverSent)),
            CaptureEnqueueOutcome::SkippedBaselineMatch(snapshot) => Some((snapshot, SnapshotCleanupReason::BaselineAlreadyConfirmed)),
            CaptureEnqueueOutcome::SkippedDuplicateCapture(snapshot) => Some((snapshot, SnapshotCleanupReason::DuplicateCapturedContent)),
            CaptureEnqueueOutcome::Queued => None,
        };
        if let Some((snapshot, reason)) = cleanup {
            self.pending_snapshot_cleanup.push(SnapshotCleanupRecord {
                snapshot: snapshot.clone(),
                reason,
                authorized_at_epoch_seconds: now,
            });
        }
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        Ok(outcome)
    }

    /// Abort an interrupted or failed protected capture without deleting any
    /// known immutable snapshot.
    pub fn abort_capture(&mut self) {
        self.pending_capture = None;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = current_epoch_seconds();
    }

    pub fn record_attention(&mut self, reason: AttentionReason, snapshot_id: Option<&str>, now: u64) -> StateTransitionResult {
        if self.attention.as_ref().is_some_and(|existing| {
            (existing.reason == reason && existing.snapshot_id.as_deref() == snapshot_id)
                || (existing.reason.blocks_publication() && !reason.blocks_publication())
        }) {
            return StateTransitionResult::Unchanged;
        }
        self.attention = Some(AttentionState {
            reason,
            snapshot_id: snapshot_id.map(str::to_owned),
            detected_at_epoch_seconds: now,
        });
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        StateTransitionResult::Changed
    }

    /// Clear only local/file/storage attention that a fresh observation has
    /// proved recoverable, without clearing conflicts or authorization issues.
    pub fn clear_recoverable_local_attention(&mut self, now: u64) -> StateTransitionResult {
        let recoverable = self.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::WorkingFileMissing
                    | AttentionReason::WorkingFileUnreadable
                    | AttentionReason::StorageBudgetUnavailable
                    | AttentionReason::StorageBudgetInvalid
                    | AttentionReason::StorageFreeSpaceUnavailable
            )
        });
        if !recoverable {
            return StateTransitionResult::Unchanged;
        }
        self.attention = None;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        StateTransitionResult::Changed
    }

    /// Clear only recoverable transient attention before an explicit retry.
    ///
    /// Never clears `ContentConflict`, `WriteAccessRevoked`,
    /// `DestinationRevisionChanged`, or `AuthorizationRecoveryRequired`.
    pub fn clear_recoverable_attention_for_retry(&mut self, now: u64) -> StateTransitionResult {
        let recoverable = self.attention.as_ref().is_some_and(|attention| {
            matches!(
                attention.reason,
                AttentionReason::RemoteStateUnverified
                    | AttentionReason::WorkingFileMissing
                    | AttentionReason::WorkingFileUnreadable
                    | AttentionReason::StorageBudgetUnavailable
                    | AttentionReason::StorageBudgetInvalid
                    | AttentionReason::StorageFreeSpaceUnavailable
            )
        });
        if !recoverable {
            return StateTransitionResult::Unchanged;
        }
        self.attention = None;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        StateTransitionResult::Changed
    }

    /// Admit only the exact snapshot that was checked before acquiring the target lock.
    #[cfg(any(windows, test))]
    pub fn try_begin_verified_publication(
        &mut self,
        expected: &SnapshotRecord,
        attempt: PublicationAttempt,
    ) -> Result<bool, AutomaticSyncError> {
        let is_copy = attempt.kind == PublicationAttemptKind::SaveAsCopy;
        let eligible = self.lifecycle == TargetLifecycle::Active
            && self.pending_capture.is_none()
            && self.local_only_pause.is_none()
            && self.uncertain_save.is_none()
            && if is_copy {
                self.attention
                    .as_ref()
                    .is_some_and(|attention| attention.reason == AttentionReason::ContentConflict)
            } else {
                self.observation == ObservationState::Watching
                    && !self
                        .attention
                        .as_ref()
                        .is_some_and(|attention| attention.reason.blocks_publication())
            };
        if !eligible || self.queue.next_publication_snapshot(attempt.kind) != Some(expected) {
            return Ok(false);
        }
        self.begin_publication(attempt)?;
        Ok(true)
    }

    #[cfg(any(windows, test))]
    fn begin_publication(&mut self, attempt: PublicationAttempt) -> Result<SnapshotRecord, AutomaticSyncError> {
        self.require_active()?;
        if attempt.kind != PublicationAttemptKind::SaveAsCopy && self.observation != ObservationState::Watching {
            return Err(AutomaticSyncError::InvalidTransition("a stopped target cannot begin a publication"));
        }
        if self.local_only_pause.is_some() {
            return Err(AutomaticSyncError::InvalidTransition("local-only targets cannot begin publication"));
        }
        if attempt.destination_revision != self.scope.destination_revision {
            return Err(AutomaticSyncError::InvalidTransition(
                "publication destination revision does not match the target",
            ));
        }
        let started_at_epoch_seconds = attempt.started_at_epoch_seconds;
        let snapshot = self.queue.begin_publication(attempt)?.clone();
        self.sync_phase = SyncPhase::Publishing;
        self.state_changed_at_epoch_seconds = started_at_epoch_seconds;
        Ok(snapshot)
    }

    #[cfg(any(windows, test))]
    pub fn record_content_upload_possible(&mut self, save_id: &str) -> Result<(), AutomaticSyncError> {
        let attempt = self
            .queue
            .entries
            .iter_mut()
            .find_map(|entry| match &mut entry.delivery {
                SnapshotDeliveryState::InFlight { attempt } if attempt.save_id == save_id => Some(attempt),
                _ => None,
            })
            .ok_or(AutomaticSyncError::MissingRecord("in-flight publication"))?;
        attempt.unstarted_mode = None;
        Ok(())
    }

    /// Mark a sent publication uncertain. No replacement capture may overtake
    /// it.
    pub fn mark_publication_uncertain(&mut self, save_id: &str, now: u64) -> Result<(), AutomaticSyncError> {
        let uncertain = self.queue.mark_uncertain(save_id, now)?;
        self.uncertain_save = Some(uncertain);
        self.sync_phase = SyncPhase::NeedsAttention;
        self.state_changed_at_epoch_seconds = now;
        Ok(())
    }

    /// Resolve an uncertain publication as conclusively retryable.
    ///
    /// The immutable snapshot stays queued, but the old save ID is discarded
    /// so the worker creates a new publication intent for its next attempt.
    pub fn confirm_retryable_failure(&mut self, save_id: &str) -> Result<(), AutomaticSyncError> {
        self.require_active()?;
        let expected = self.uncertain_save.clone().ok_or(AutomaticSyncError::InvalidTransition(
            "only an uncertain publication can be confirmed retryable",
        ))?;
        if expected.attempt.save_id != save_id
            || !self.queue.entries.iter().any(|entry| {
                entry.snapshot.snapshot_id == expected.snapshot_id
                    && matches!(
                        &entry.delivery,
                        SnapshotDeliveryState::Uncertain { attempt, .. } if attempt == &expected.attempt
                    )
            })
        {
            return Err(AutomaticSyncError::InvalidTransition(
                "uncertain publication state does not match the save ID",
            ));
        }
        self.queue.confirm_retryable_failure(save_id)?;
        self.uncertain_save = None;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = current_epoch_seconds();
        Ok(())
    }

    /// Keep the working data and uncertain snapshot after a failed publication
    /// that is conclusively retryable.
    pub fn mark_publication_retryable_failure(&mut self, save_id: &str) -> Result<(), AutomaticSyncError> {
        self.queue.mark_retryable_failure(save_id)?;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = current_epoch_seconds();
        Ok(())
    }

    /// Resolve a conclusively non-retryable in-flight or uncertain save,
    /// returning its snapshot to never-sent so it remains exportable and
    /// recording the specific attention reason without leaving uncertainty stuck.
    pub fn confirm_terminal_failure(&mut self, save_id: &str, reason: AttentionReason, now: u64) -> Result<(), AutomaticSyncError> {
        self.require_active()?;
        let snapshot_id = self.queue.confirm_terminal_failure(save_id)?.snapshot_id.clone();
        if self
            .uncertain_save
            .as_ref()
            .is_some_and(|uncertain| uncertain.attempt.save_id == save_id)
        {
            self.uncertain_save = None;
        }
        self.attention = Some(AttentionState {
            reason,
            snapshot_id: Some(snapshot_id),
            detected_at_epoch_seconds: now,
        });
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        Ok(())
    }

    /// Confirm a specific save and update the baseline durably before the
    /// snapshot can be cleaned up.
    pub fn confirm_publication(&mut self, save_id: &str, now: u64) -> Result<SnapshotCleanupRecord, AutomaticSyncError> {
        let snapshot = self.queue.confirm(save_id)?;
        self.baseline_digest = Some(snapshot.content_digest.clone());
        self.last_confirmed_save_at_epoch_seconds = Some(now);
        self.confirmed_conflict_copy_digest = None;
        self.confirmed_conflict_copy_path = None;
        if self
            .uncertain_save
            .as_ref()
            .is_some_and(|uncertain| uncertain.attempt.save_id == save_id)
        {
            self.uncertain_save = None;
        }
        let cleanup = SnapshotCleanupRecord {
            snapshot,
            reason: SnapshotCleanupReason::ConfirmedOnSmb,
            authorized_at_epoch_seconds: now,
        };
        self.pending_snapshot_cleanup.push(cleanup.clone());
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        Ok(cleanup)
    }

    /// Confirm a save-as-copy publication and durably persist proof that this
    /// local digest was confirmed in an SMB conflict sibling. The conflicted
    /// snapshot stays queued (`NeverSent`) so Download edited copy and Discard
    /// local edits remain available and the worker does not re-capture the
    /// unchanged local file.
    pub fn confirm_save_as_copy_at(
        &mut self,
        save_id: &str,
        destination_path: Option<String>,
        now: u64,
    ) -> Result<SnapshotRecord, AutomaticSyncError> {
        let snapshot = self.queue.complete_save_as_copy(save_id)?;
        if self
            .uncertain_save
            .as_ref()
            .is_some_and(|uncertain| uncertain.attempt.save_id == save_id)
        {
            self.uncertain_save = None;
        }
        self.confirmed_conflict_copy_digest = Some(snapshot.content_digest.clone());
        self.confirmed_conflict_copy_path = destination_path;
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        Ok(snapshot)
    }

    /// Evaluate whether a stopped conflicted session qualifies for confirmed
    /// Discard local edits.
    pub fn discard_eligibility(&self, check: &RemovalCheck) -> RemovalEligibility {
        let mut blockers = BTreeSet::new();
        if matches!(self.lifecycle, TargetLifecycle::Removed { .. }) {
            blockers.insert(RemovalBlocker::AlreadyRemoved);
        }
        if self.observation != ObservationState::NotWatching {
            blockers.insert(RemovalBlocker::Watching);
        }
        if self.pending_capture.is_some() {
            blockers.insert(RemovalBlocker::PendingCapture);
        }
        if self.uncertain_save.is_some()
            || self
                .queue
                .entries
                .iter()
                .any(|entry| !matches!(entry.delivery, SnapshotDeliveryState::NeverSent))
        {
            blockers.insert(RemovalBlocker::UncertainPublication);
        }
        if self.local_only_pause.is_some() {
            blockers.insert(RemovalBlocker::LocalOnlyPause);
        }
        if !self
            .attention
            .as_ref()
            .is_some_and(|attention| attention.reason.allows_confirmed_discard())
        {
            blockers.insert(RemovalBlocker::NeedsAttention);
        }
        if !check.file_identity_verified {
            blockers.insert(RemovalBlocker::CheckInconclusive);
        }
        match check.app_in_use {
            Some(true) => {
                blockers.insert(RemovalBlocker::AppInUse);
            }
            None => {
                blockers.insert(RemovalBlocker::CheckInconclusive);
            }
            Some(false) => {}
        }
        if check.working_file.is_none() {
            blockers.insert(RemovalBlocker::WorkingFileMissing);
        }
        if blockers.is_empty() {
            RemovalEligibility::Eligible
        } else {
            RemovalEligibility::Blocked(blockers.into_iter().collect())
        }
    }

    /// True when the exact digest of `working_digest` was already confirmed in
    /// an SMB conflict copy for this session.
    pub fn has_confirmed_conflict_copy_for(&self, working_digest: &ContentDigest) -> bool {
        self.confirmed_conflict_copy_digest.as_ref() == Some(working_digest)
    }

    pub fn discard_review(&self, check: &RemovalCheck) -> Option<DiscardReview> {
        if self.discard_eligibility(check) != RemovalEligibility::Eligible {
            return None;
        }
        let working = check.working_file.as_ref()?;
        let mut hash = Sha256::new();
        hash.update(self.identity.stable_hash().as_bytes());
        hash.update(working.content_digest.as_str().as_bytes());
        hash.update(working.byte_length.to_le_bytes());
        for entry in self.queue.entries() {
            hash.update([0]);
            hash.update(entry.snapshot.snapshot_id.as_bytes());
        }
        Some(DiscardReview {
            version: hex::encode(hash.finalize()),
            conflict_copy_confirmed: self.has_confirmed_conflict_copy_for(&working.content_digest)
                && self
                    .queue
                    .entries()
                    .iter()
                    .all(|entry| entry.snapshot.content_digest == working.content_digest),
        })
    }

    /// Enter terminal removed state after the verified conflicted working file
    /// has been deleted via `remove_confirmed_file`, scheduling conflicted
    /// snapshot cleanup and wiping the local protected grant secret.
    #[cfg(test)]
    pub fn mark_discarded(
        &mut self,
        check: &RemovalCheck,
        confirmed_discard_without_copy: bool,
        now: u64,
    ) -> Result<Vec<SnapshotCleanupRecord>, AutomaticSyncError> {
        self.mark_discarded_with_revocation(check, confirmed_discard_without_copy, true, now)
    }

    /// Enter terminal removed state after verified conflict discard, keeping
    /// the DPAPI grant blob only while server revocation retry is pending.
    pub fn mark_discarded_with_revocation(
        &mut self,
        check: &RemovalCheck,
        confirmed_discard_without_copy: bool,
        grant_revoked: bool,
        now: u64,
    ) -> Result<Vec<SnapshotCleanupRecord>, AutomaticSyncError> {
        self.require_active()?;
        let review = self.discard_review(check).ok_or(AutomaticSyncError::InvalidTransition(
            "only a stopped conflicted target with no uncertain publication or pending capture can be discarded",
        ))?;
        if !review.conflict_copy_confirmed && !confirmed_discard_without_copy {
            return Err(AutomaticSyncError::InvalidTransition(
                "explicit confirmation is required before discarding uncopied local edits",
            ));
        }
        let cleanup = self
            .queue
            .entries
            .drain(..)
            .map(|entry| SnapshotCleanupRecord {
                snapshot: entry.snapshot,
                reason: SnapshotCleanupReason::DiscardedLocalConflict,
                authorized_at_epoch_seconds: now,
            })
            .collect::<Vec<_>>();
        self.pending_snapshot_cleanup.extend(cleanup.clone());
        self.attention = None;
        self.confirmed_conflict_copy_digest = None;
        self.confirmed_conflict_copy_path = None;
        if grant_revoked {
            self.grant.wipe_secret();
            self.pending_grant_revocation = false;
        } else {
            self.pending_grant_revocation = !self.grant.is_revoked();
        }
        self.sync_phase = SyncPhase::Idle;
        self.lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: now,
            reason: RemovalReason::ConflictDiscarded,
        };
        self.state_changed_at_epoch_seconds = now;
        Ok(cleanup)
    }

    /// Confirm that a pending never-sent snapshot already exists at the live
    /// SMB target after lock recovery, without creating a publication intent.
    pub fn confirm_never_sent_content(&mut self, snapshot_id: &str, now: u64) -> Result<SnapshotCleanupRecord, AutomaticSyncError> {
        self.require_active()?;
        let snapshot = self.queue.confirm_never_sent_content(snapshot_id)?;
        self.baseline_digest = Some(snapshot.content_digest.clone());
        self.last_confirmed_save_at_epoch_seconds = Some(now);
        self.confirmed_conflict_copy_digest = None;
        self.confirmed_conflict_copy_path = None;
        let cleanup = SnapshotCleanupRecord {
            snapshot,
            reason: SnapshotCleanupReason::ConfirmedOnSmb,
            authorized_at_epoch_seconds: now,
        };
        self.pending_snapshot_cleanup.push(cleanup.clone());
        self.recalculate_phase();
        self.state_changed_at_epoch_seconds = now;
        Ok(cleanup)
    }

    /// Retire an uncertain save into a local-only state after the explicit
    /// user decision. The snapshot remains protected and unresolved.
    pub fn keep_uncertain_copy_local_only(&mut self, save_id: &str, now: u64) -> Result<(), AutomaticSyncError> {
        self.require_active()?;
        if self.observation != ObservationState::NotWatching {
            return Err(AutomaticSyncError::InvalidTransition(
                "the target must be stopped before it is kept local-only",
            ));
        }
        let pause = self.queue.retain_local_only(save_id, now)?;
        self.local_only_pause = Some(pause);
        self.uncertain_save = None;
        self.sync_phase = SyncPhase::NeedsAttention;
        self.state_changed_at_epoch_seconds = now;
        Ok(())
    }

    /// Evaluate working-copy removal without touching files or app handles.
    pub fn removal_eligibility(&self, check: &RemovalCheck) -> RemovalEligibility {
        self.removal_eligibility_with_mode(check, true)
    }

    /// Evaluate whether an active session (watching or stopped) is clean and
    /// eligible for inactivity-based automatic cleanup.
    pub fn automatic_cleanup_eligibility(&self, check: &RemovalCheck) -> RemovalEligibility {
        self.removal_eligibility_with_mode(check, false)
    }

    fn removal_eligibility_with_mode(&self, check: &RemovalCheck, require_stopped: bool) -> RemovalEligibility {
        let mut blockers = BTreeSet::new();
        if matches!(self.lifecycle, TargetLifecycle::Removed { .. }) {
            blockers.insert(RemovalBlocker::AlreadyRemoved);
        }
        if require_stopped && self.observation != ObservationState::NotWatching {
            blockers.insert(RemovalBlocker::Watching);
        }
        if !require_stopped && self.sync_phase != SyncPhase::Idle {
            blockers.insert(RemovalBlocker::NeedsAttention);
        }
        if self.pending_capture.is_some() {
            blockers.insert(RemovalBlocker::PendingCapture);
        }
        if !self.queue.is_empty() {
            blockers.insert(RemovalBlocker::PendingSnapshot);
        }
        if self.uncertain_save.is_some() {
            blockers.insert(RemovalBlocker::UncertainPublication);
        }
        if self.local_only_pause.is_some() {
            blockers.insert(RemovalBlocker::LocalOnlyPause);
        }
        let attention_blocks_clean_removal = self
            .attention
            .as_ref()
            .is_some_and(|attention| !attention.reason.allows_clean_removal());
        if attention_blocks_clean_removal || (self.sync_phase == SyncPhase::NeedsAttention && self.attention.is_none()) {
            blockers.insert(RemovalBlocker::NeedsAttention);
        }
        if !check.file_identity_verified {
            blockers.insert(RemovalBlocker::CheckInconclusive);
        }
        match check.app_in_use {
            Some(true) => {
                blockers.insert(RemovalBlocker::AppInUse);
            }
            None => {
                blockers.insert(RemovalBlocker::CheckInconclusive);
            }
            Some(false) => {}
        }
        let Some(working_file) = &check.working_file else {
            blockers.insert(RemovalBlocker::WorkingFileMissing);
            return RemovalEligibility::Blocked(blockers.into_iter().collect());
        };
        match &self.baseline_digest {
            Some(baseline) if baseline == &working_file.content_digest => {}
            Some(_) => {
                blockers.insert(RemovalBlocker::DigestMismatch);
            }
            None => {
                blockers.insert(RemovalBlocker::NoConfirmedBaseline);
            }
        }
        if blockers.is_empty() {
            RemovalEligibility::Eligible
        } else {
            RemovalEligibility::Blocked(blockers.into_iter().collect())
        }
    }

    /// Enter terminal removed state after the file-removal caller has
    /// successfully completed the checked non-recursive removal.
    #[cfg(test)]
    pub fn mark_removed(&mut self, check: &RemovalCheck, reason: RemovalReason, now: u64) -> Result<(), AutomaticSyncError> {
        self.mark_removed_with_revocation(check, reason, true, now)
    }

    /// Enter terminal removed state after checked removal, keeping the DPAPI
    /// grant blob only while server revocation retry is pending.
    pub fn mark_removed_with_revocation(
        &mut self,
        check: &RemovalCheck,
        reason: RemovalReason,
        grant_revoked: bool,
        now: u64,
    ) -> Result<(), AutomaticSyncError> {
        self.require_active()?;
        let eligibility = match reason {
            RemovalReason::AutomaticCleanup => self.automatic_cleanup_eligibility(check),
            RemovalReason::UserRequested | RemovalReason::ConflictDiscarded => self.removal_eligibility(check),
        };
        if eligibility != RemovalEligibility::Eligible || !self.is_free_of_unresolved_work() {
            return Err(AutomaticSyncError::InvalidTransition(
                "only a confirmed-clean target can be removed",
            ));
        }
        self.attention = None;
        self.observation = ObservationState::NotWatching;
        self.sync_phase = SyncPhase::Idle;
        if grant_revoked {
            self.grant.wipe_secret();
            self.pending_grant_revocation = false;
        } else {
            self.pending_grant_revocation = !self.grant.is_revoked();
        }
        self.lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: now,
            reason,
        };
        self.state_changed_at_epoch_seconds = now;
        Ok(())
    }

    /// Evaluate whether a stopped `WorkingFileMissing` session with no
    /// unresolved snapshots or publications can be explicitly retired.
    pub fn missing_working_file_removal_eligibility(&self, working_file_missing: bool) -> RemovalEligibility {
        let mut blockers = BTreeSet::new();
        if matches!(self.lifecycle, TargetLifecycle::Removed { .. }) {
            blockers.insert(RemovalBlocker::AlreadyRemoved);
        }
        if self.observation != ObservationState::NotWatching {
            blockers.insert(RemovalBlocker::Watching);
        }
        if self.pending_capture.is_some() {
            blockers.insert(RemovalBlocker::PendingCapture);
        }
        if !self.queue.is_empty() {
            blockers.insert(RemovalBlocker::PendingSnapshot);
        }
        if self.uncertain_save.is_some() {
            blockers.insert(RemovalBlocker::UncertainPublication);
        }
        if self.local_only_pause.is_some() {
            blockers.insert(RemovalBlocker::LocalOnlyPause);
        }
        if !self
            .attention
            .as_ref()
            .is_some_and(|attention| attention.reason == AttentionReason::WorkingFileMissing)
        {
            blockers.insert(RemovalBlocker::NeedsAttention);
        }
        if !working_file_missing {
            blockers.insert(RemovalBlocker::CheckInconclusive);
        }
        if blockers.is_empty() {
            RemovalEligibility::Eligible
        } else {
            RemovalEligibility::Blocked(blockers.into_iter().collect())
        }
    }

    /// Retire a stopped `WorkingFileMissing` session after confirming the
    /// working file is absent on disk and no unresolved work exists.
    pub fn mark_removed_missing_working_file(
        &mut self,
        working_file_missing: bool,
        grant_revoked: bool,
        now: u64,
    ) -> Result<(), AutomaticSyncError> {
        self.require_active()?;
        if self.missing_working_file_removal_eligibility(working_file_missing) != RemovalEligibility::Eligible {
            return Err(AutomaticSyncError::InvalidTransition(
                "only a stopped missing-file target with no unresolved work can be retired",
            ));
        }
        self.attention = None;
        self.sync_phase = SyncPhase::Idle;
        if grant_revoked {
            self.grant.wipe_secret();
            self.pending_grant_revocation = false;
        } else {
            self.pending_grant_revocation = !self.grant.is_revoked();
        }
        self.lifecycle = TargetLifecycle::Removed {
            removed_at_epoch_seconds: now,
            reason: RemovalReason::UserRequested,
        };
        self.state_changed_at_epoch_seconds = now;
        Ok(())
    }

    /// Wipe the local DPAPI grant blob once deferred server revocation finishes.
    pub fn complete_pending_grant_revocation(&mut self, now: u64) {
        self.grant.wipe_secret();
        self.pending_grant_revocation = false;
        self.state_changed_at_epoch_seconds = now;
    }

    /// Reconcile durable state after an application restart.
    pub fn reconcile_after_restart(
        &mut self,
        working_file_present: bool,
        present_snapshot_ids: &BTreeSet<String>,
        now: u64,
    ) -> RestartReconciliation {
        let mut report = RestartReconciliation::default();
        let mut changed = false;
        if matches!(self.lifecycle, TargetLifecycle::Removed { .. }) {
            return report;
        }

        if let Some(interrupted) = &self.pending_capture {
            report.interrupted_capture_rescan_required = true;
            if interrupted.expected_bytes.is_none() {
                // Older journals cannot bind a promoted snapshot to this attempt.
                self.last_capture_generation = interrupted.capture_generation;
                self.queue.last_enqueued_generation = interrupted.capture_generation;
                self.pending_capture = None;
                changed = true;
            }
        }
        if !working_file_present && self.observation == ObservationState::Watching {
            changed |= self.record_attention(AttentionReason::WorkingFileMissing, None, now) == StateTransitionResult::Changed;
        }

        for entry in &mut self.queue.entries {
            if !present_snapshot_ids.contains(&entry.snapshot.snapshot_id) {
                report.missing_unresolved_snapshots.push(entry.snapshot.snapshot_id.clone());
                self.attention = Some(AttentionState {
                    reason: AttentionReason::SnapshotMissing,
                    snapshot_id: Some(entry.snapshot.snapshot_id.clone()),
                    detected_at_epoch_seconds: now,
                });
                changed = true;
            }
            if let SnapshotDeliveryState::InFlight { attempt } = &entry.delivery {
                let attempt = attempt.clone();
                let snapshot_id = entry.snapshot.snapshot_id.clone();
                entry.delivery = SnapshotDeliveryState::Uncertain {
                    attempt: attempt.clone(),
                    became_uncertain_at_epoch_seconds: now,
                };
                self.uncertain_save = Some(UncertainSaveState {
                    snapshot_id,
                    attempt,
                    became_uncertain_at_epoch_seconds: now,
                });
                report.publications_marked_uncertain += 1;
                changed = true;
            }
        }

        let previous_cleanup_len = self.pending_snapshot_cleanup.len();
        self.pending_snapshot_cleanup
            .retain(|record| present_snapshot_ids.contains(&record.snapshot.snapshot_id));
        report.completed_orphan_cleanups = previous_cleanup_len - self.pending_snapshot_cleanup.len();
        self.recalculate_phase();
        if report.completed_orphan_cleanups > 0 || changed {
            self.state_changed_at_epoch_seconds = now;
        }
        report
    }

    /// Acknowledge one safely removed journaled cleanup snapshot.
    pub fn acknowledge_snapshot_cleanup(&mut self, snapshot_id: &str) -> Result<(), AutomaticSyncError> {
        let index = self
            .pending_snapshot_cleanup
            .iter()
            .position(|record| record.snapshot.snapshot_id == snapshot_id)
            .ok_or(AutomaticSyncError::MissingRecord("snapshot cleanup record"))?;
        self.pending_snapshot_cleanup.remove(index);
        self.state_changed_at_epoch_seconds = current_epoch_seconds();
        Ok(())
    }

    /// Validate durable invariants when loading from disk.
    pub fn validate(&self) -> Result<(), AutomaticSyncError> {
        if self.format_version != AUTOMATIC_FORMAT_VERSION {
            return Err(AutomaticSyncError::UnsupportedVersion);
        }
        if self.identity != self.scope.identity()? {
            return Err(AutomaticSyncError::Invariant("target identity does not match target scope"));
        }
        self.identity.validate()?;
        if self.max_companion_concurrent_publications == 0 {
            return Err(AutomaticSyncError::Invariant("automatic publication concurrency must be positive"));
        }
        for value in [&self.server_url, &self.backend_server_scope].into_iter().flatten() {
            if value.trim().is_empty() || value.chars().any(char::is_control) {
                return Err(AutomaticSyncError::Invariant("verified server scope is invalid"));
            }
        }
        validate_local_component(&self.local_name)?;
        if self.original_name.is_empty() {
            return Err(AutomaticSyncError::Invariant("original filename is empty"));
        }
        if self.local_name_changed != (self.original_name != self.local_name) {
            return Err(AutomaticSyncError::Invariant("local filename change flag is inconsistent"));
        }
        if let Some(digest) = &self.baseline_digest {
            digest.validate()?;
        }
        if let Some(digest) = &self.confirmed_conflict_copy_digest {
            digest.validate()?;
        }
        let is_removed = matches!(self.lifecycle, TargetLifecycle::Removed { .. });
        self.grant.validate(is_removed)?;
        self.queue.validate()?;
        if let Some(pending) = &self.pending_capture {
            if pending.capture_generation != self.last_capture_generation.saturating_add(1) {
                return Err(AutomaticSyncError::Invariant(
                    "pending capture generation does not follow the last durable generation",
                ));
            }
        }
        if self.last_capture_generation != self.queue.last_enqueued_generation {
            return Err(AutomaticSyncError::Invariant(
                "session and queue capture generation counters disagree",
            ));
        }

        let uncertain = self
            .queue
            .entries
            .iter()
            .find(|entry| matches!(entry.delivery, SnapshotDeliveryState::Uncertain { .. }));
        match (&self.uncertain_save, uncertain) {
            (Some(state), Some(entry)) => {
                let SnapshotDeliveryState::Uncertain { attempt, .. } = &entry.delivery else {
                    unreachable!("selected uncertain entry")
                };
                if state.snapshot_id != entry.snapshot.snapshot_id || state.attempt != *attempt {
                    return Err(AutomaticSyncError::Invariant(
                        "uncertain publication state does not match the save queue",
                    ));
                }
                state.attempt.validate()?;
            }
            (None, None) => {}
            _ => {
                return Err(AutomaticSyncError::Invariant("uncertain publication state and save queue disagree"));
            }
        }

        let local_only_entries = self
            .queue
            .entries
            .iter()
            .filter(|entry| matches!(entry.delivery, SnapshotDeliveryState::RetainedLocalOnly { .. }))
            .collect::<Vec<_>>();
        if local_only_entries.len() > 1 {
            return Err(AutomaticSyncError::Invariant("more than one local-only publication"));
        }
        match (&self.local_only_pause, local_only_entries.first()) {
            (Some(pause), Some(entry)) => {
                let SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } = &entry.delivery else {
                    unreachable!("selected local-only entry")
                };
                if pause.snapshot_id != entry.snapshot.snapshot_id || pause.attempt != *attempt {
                    return Err(AutomaticSyncError::Invariant("local-only pause and save queue disagree"));
                }
                if self.observation != ObservationState::NotWatching {
                    return Err(AutomaticSyncError::Invariant("a local-only target is watching"));
                }
                pause.attempt.validate()?;
                if pause
                    .resume_verified_at_epoch_seconds
                    .is_some_and(|verified_at| verified_at < pause.paused_at_epoch_seconds)
                {
                    return Err(AutomaticSyncError::Invariant(
                        "local-only receipt proof predates the publication retirement",
                    ));
                }
            }
            (None, None) => {}
            (None, Some(entry)) => {
                let SnapshotDeliveryState::RetainedLocalOnly { attempt, .. } = &entry.delivery else {
                    unreachable!("selected local-only entry")
                };
                if self.observation != ObservationState::Watching {
                    return Err(AutomaticSyncError::Invariant(
                        "a resumed local-only snapshot must belong to a watching target",
                    ));
                }
                attempt.validate()?;
            }
            _ => {
                return Err(AutomaticSyncError::Invariant("local-only pause and save queue disagree"));
            }
        }

        let queue_ids = self
            .queue
            .entries
            .iter()
            .map(|entry| entry.snapshot.snapshot_id.as_str())
            .collect::<BTreeSet<_>>();
        for cleanup in &self.pending_snapshot_cleanup {
            if queue_ids.contains(cleanup.snapshot.snapshot_id.as_str()) {
                return Err(AutomaticSyncError::Invariant("a snapshot cannot be active and cleanup-authorized"));
            }
            cleanup.snapshot.validate()?;
        }
        if is_removed
            && (self.observation != ObservationState::NotWatching
                || !self.queue.is_empty()
                || self.pending_capture.is_some()
                || self.uncertain_save.is_some()
                || self.local_only_pause.is_some()
                || self.attention.is_some())
        {
            return Err(AutomaticSyncError::Invariant("removed target retains unresolved work"));
        }
        if self.pending_grant_revocation && (!is_removed || self.grant.is_revoked()) {
            return Err(AutomaticSyncError::Invariant(
                "pending grant revocation requires a removed session with an unwiped grant",
            ));
        }
        Ok(())
    }

    fn recalculate_phase(&mut self) {
        if self.pending_capture.is_some() {
            self.sync_phase = SyncPhase::Capturing;
        } else if self.queue.in_flight_save().is_some() {
            self.sync_phase = SyncPhase::Publishing;
        } else if self.uncertain_save.is_some() || self.local_only_pause.is_some() || self.attention.is_some() {
            self.sync_phase = SyncPhase::NeedsAttention;
        } else {
            self.sync_phase = SyncPhase::Idle;
        }
    }

    fn require_active(&self) -> Result<(), AutomaticSyncError> {
        if matches!(self.lifecycle, TargetLifecycle::Removed { .. }) {
            Err(AutomaticSyncError::InvalidTransition("the target is terminally removed"))
        } else {
            Ok(())
        }
    }

    fn is_free_of_unresolved_work(&self) -> bool {
        self.queue.is_empty()
            && self.pending_capture.is_none()
            && self.uncertain_save.is_none()
            && self.local_only_pause.is_none()
            && self
                .attention
                .as_ref()
                .is_none_or(|attention| attention.reason.allows_clean_removal())
            && self.baseline_digest.is_some()
    }
}

/// Summary of restart-only reconciliation.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct RestartReconciliation {
    pub interrupted_capture_rescan_required: bool,
    pub publications_marked_uncertain: usize,
    pub missing_unresolved_snapshots: Vec<String>,
    pub completed_orphan_cleanups: usize,
}

fn validate_local_component(value: &str) -> Result<(), AutomaticSyncError> {
    if value.is_empty() || value == "." || value == ".." || value.contains(['/', '\\']) || value.chars().any(char::is_control) {
        return Err(AutomaticSyncError::FilenameMapping(
            "the local working basename is not one safe component",
        ));
    }
    Ok(())
}

fn validate_relative_filename(value: &str) -> Result<(), AutomaticSyncError> {
    validate_local_component(value)
}

/// Explicit boundaries beneath the private per-user automatic root.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum AutomaticStorageArea {
    Journals,
    WorkingCopies,
    Snapshots,
    Partials,
}

impl AutomaticStorageArea {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Journals => "journals",
            Self::WorkingCopies => "working copies",
            Self::Snapshots => "snapshots",
            Self::Partials => "partial transfers",
        }
    }
}

/// Private persistent layout for automatic native edit state.
///
/// The caller must pass the Companion's per-user application-data directory,
/// never `std::env::temp_dir()`. Journals and snapshots are separate from the
/// editor-visible working directory.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AutomaticStorageLayout {
    app_data_directory: PathBuf,
    private_root: PathBuf,
}

impl AutomaticStorageLayout {
    /// Derive the private root from a per-user application-data directory.
    pub fn from_app_data_directory(app_data_directory: impl Into<PathBuf>) -> Result<Self, AutomaticSyncError> {
        let app_data_directory = app_data_directory.into();
        if !app_data_directory.is_absolute() {
            return Err(AutomaticSyncError::PathBoundary { area: "root" });
        }
        let private_root = app_data_directory.join(AUTOMATIC_ROOT_DIRECTORY);
        Ok(Self {
            app_data_directory,
            private_root,
        })
    }

    /// Private per-user root. This is never derived from an OS temp directory.
    pub fn root(&self) -> &Path {
        &self.private_root
    }

    /// Parent application-data directory supplied by the runtime.
    pub fn app_data_directory(&self) -> &Path {
        &self.app_data_directory
    }

    /// Create all private areas with restrictive permissions where supported.
    pub fn ensure_private_directories(&self) -> Result<(), AutomaticSyncError> {
        create_private_directory(&self.app_data_directory, true)?;
        for path in [
            self.private_root.clone(),
            self.journals_root(),
            self.target_journals_directory(),
            self.archived_journals_directory(),
            self.working_root(),
            self.snapshots_root(),
            self.partials_root(),
        ] {
            create_private_directory(&path, true)?;
            restrict_private_directory_permissions(&path)?;
        }
        Ok(())
    }

    /// Create the stable editor-visible and private areas for one target.
    pub fn ensure_target_directories(&self, identity: &TargetIdentity) -> Result<(), AutomaticSyncError> {
        self.ensure_private_directories()?;
        for path in [
            self.target_working_directory(identity)?,
            self.target_snapshot_directory(identity)?,
            self.target_partial_directory(identity)?,
        ] {
            create_private_directory(&path, false)?;
            restrict_private_directory_permissions(&path)?;
        }
        Ok(())
    }

    /// Root containing only automatic journal files.
    pub fn journals_root(&self) -> PathBuf {
        self.private_root.join(JOURNALS_DIRECTORY)
    }

    /// Stable per-target journal directory for active sessions.
    pub fn target_journals_directory(&self) -> PathBuf {
        self.journals_root().join(TARGET_JOURNALS_DIRECTORY)
    }

    /// Separate journal directory for terminal `Removed` sessions so archived
    /// history never crowds out active watched sessions at startup.
    pub fn archived_journals_directory(&self) -> PathBuf {
        self.journals_root().join(ARCHIVED_JOURNALS_DIRECTORY)
    }

    /// Root of editor-visible stable target directories.
    pub fn working_root(&self) -> PathBuf {
        self.private_root.join(WORKING_COPIES_DIRECTORY)
    }

    /// Root of immutable private snapshots.
    pub fn snapshots_root(&self) -> PathBuf {
        self.private_root.join(SNAPSHOTS_DIRECTORY)
    }

    /// Root of private download/capture partial files.
    pub fn partials_root(&self) -> PathBuf {
        self.private_root.join(PARTIALS_DIRECTORY)
    }

    /// One stable editor-visible directory per target.
    pub fn target_working_directory(&self, identity: &TargetIdentity) -> Result<PathBuf, AutomaticSyncError> {
        identity.validate()?;
        Ok(self.working_root().join(identity.directory_component()))
    }

    /// One private snapshot directory per target.
    pub fn target_snapshot_directory(&self, identity: &TargetIdentity) -> Result<PathBuf, AutomaticSyncError> {
        identity.validate()?;
        Ok(self.snapshots_root().join(identity.directory_component()))
    }

    /// One private partial-transfer directory per target.
    pub fn target_partial_directory(&self, identity: &TargetIdentity) -> Result<PathBuf, AutomaticSyncError> {
        identity.validate()?;
        Ok(self.partials_root().join(identity.directory_component()))
    }

    /// Stable journal path for an active target.
    pub fn target_journal_path(&self, identity: &TargetIdentity) -> Result<PathBuf, AutomaticSyncError> {
        identity.validate()?;
        Ok(self.target_journals_directory().join(format!("{}.json", identity.stable_hash())))
    }

    /// Stable journal path for a terminal `Removed` target.
    pub fn archived_journal_path(&self, identity: &TargetIdentity) -> Result<PathBuf, AutomaticSyncError> {
        identity.validate()?;
        Ok(self.archived_journals_directory().join(format!("{}.json", identity.stable_hash())))
    }

    /// Resolve the editor-visible working file from a single validated
    /// basename.
    pub fn managed_working_file_path(&self, identity: &TargetIdentity, local_basename: &str) -> Result<PathBuf, AutomaticSyncError> {
        validate_local_component(local_basename)?;
        self.validate_private_path(
            AutomaticStorageArea::WorkingCopies,
            &self.target_working_directory(identity)?.join(local_basename),
        )
    }

    /// Resolve an immutable snapshot path without permitting separators.
    pub fn snapshot_path(&self, identity: &TargetIdentity, snapshot: &SnapshotRecord) -> Result<PathBuf, AutomaticSyncError> {
        validate_relative_filename(&snapshot.relative_filename)?;
        self.validate_private_path(
            AutomaticStorageArea::Snapshots,
            &self.target_snapshot_directory(identity)?.join(&snapshot.relative_filename),
        )
    }

    /// Resolve a private partial path without permitting separators.
    pub fn partial_path(&self, identity: &TargetIdentity, relative_filename: &str) -> Result<PathBuf, AutomaticSyncError> {
        validate_relative_filename(relative_filename)?;
        self.validate_private_path(
            AutomaticStorageArea::Partials,
            &self.target_partial_directory(identity)?.join(relative_filename),
        )
    }

    /// Ensure a path is lexically and physically below the named private area.
    pub fn validate_private_path(&self, area: AutomaticStorageArea, candidate: &Path) -> Result<PathBuf, AutomaticSyncError> {
        let area_root = match area {
            AutomaticStorageArea::Journals => self.journals_root(),
            AutomaticStorageArea::WorkingCopies => self.working_root(),
            AutomaticStorageArea::Snapshots => self.snapshots_root(),
            AutomaticStorageArea::Partials => self.partials_root(),
        };
        if !candidate.is_absolute()
            || candidate.components().any(|component| matches!(component, Component::ParentDir))
            || !candidate.starts_with(&area_root)
        {
            return Err(AutomaticSyncError::PathBoundary { area: area.as_str() });
        }
        reject_existing_symlink_components(&area_root, candidate, area.as_str())?;
        Ok(candidate.to_path_buf())
    }

    /// Whether a path is under the one editor-visible automatic area.
    #[cfg(test)]
    pub fn is_editor_visible_path(&self, path: &Path) -> bool {
        path.starts_with(self.working_root())
    }
}

fn create_private_directory(path: &Path, recursive: bool) -> Result<(), AutomaticSyncError> {
    if path.exists() {
        let metadata = fs::symlink_metadata(path).map_err(|source| AutomaticSyncError::Io {
            operation: "inspect",
            path: path.to_path_buf(),
            source,
        })?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            return Err(AutomaticSyncError::PathBoundary { area: "directory" });
        }
        return Ok(());
    }
    if recursive {
        fs::create_dir_all(path).map_err(|source| AutomaticSyncError::Io {
            operation: "create",
            path: path.to_path_buf(),
            source,
        })?;
    } else {
        fs::create_dir(path).map_err(|source| AutomaticSyncError::Io {
            operation: "create",
            path: path.to_path_buf(),
            source,
        })?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|source| AutomaticSyncError::Io {
            operation: "protect",
            path: path.to_path_buf(),
            source,
        })?;
    }
    Ok(())
}

fn reject_existing_symlink_components(area_root: &Path, candidate: &Path, area: &'static str) -> Result<(), AutomaticSyncError> {
    let relative = candidate
        .strip_prefix(area_root)
        .map_err(|_| AutomaticSyncError::PathBoundary { area })?;
    let mut current = area_root.to_path_buf();
    let mut components = vec![];
    for component in relative.components() {
        match component {
            Component::Normal(value) => {
                current.push(value);
                components.push(current.clone());
            }
            _ => return Err(AutomaticSyncError::PathBoundary { area }),
        }
    }
    for component in components {
        match fs::symlink_metadata(&component) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(AutomaticSyncError::PathBoundary { area });
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(source) => {
                return Err(AutomaticSyncError::Io {
                    operation: "inspect",
                    path: component,
                    source,
                });
            }
        }
    }
    Ok(())
}

#[cfg(unix)]
fn restrict_private_directory_permissions(path: &Path) -> Result<(), AutomaticSyncError> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|source| AutomaticSyncError::Io {
        operation: "protect",
        path: path.to_path_buf(),
        source,
    })
}

#[cfg(not(unix))]
fn restrict_private_directory_permissions(_path: &Path) -> Result<(), AutomaticSyncError> {
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
struct TargetJournalEnvelope {
    format_version: u16,
    payload_checksum: ContentDigest,
    session: TargetSession,
}

/// One issue encountered while loading a bounded journal or migration set.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StorageRecoveryIssue {
    pub path: PathBuf,
    pub kind: RecoveryIssueKind,
}

/// Safe issue categories. Raw JSON and secret material are never included.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RecoveryIssueKind {
    Io,
    CorruptJournal,
    UnsupportedVersion,
    InconsistentState,
    UnsafeFilesystemObject,
    Oversized,
    ScanLimitReached,
}

/// Bounded journal inventory plus non-fatal recovery issues.
#[derive(Clone, Debug, Default)]
pub struct TargetInventory {
    pub sessions: Vec<TargetSession>,
    pub issues: Vec<StorageRecoveryIssue>,
}

/// Atomic per-target journal store.
#[derive(Clone, Debug)]
pub struct AutomaticTargetStore {
    layout: AutomaticStorageLayout,
}

impl AutomaticTargetStore {
    /// Open a store at the private automatic-native-edit layout.
    pub fn new(layout: AutomaticStorageLayout) -> Self {
        Self { layout }
    }

    /// Explicit storage layout for target and worker integration.
    pub fn layout(&self) -> &AutomaticStorageLayout {
        &self.layout
    }

    /// Load one target journal from an explicit path and validate all domain invariants.
    pub(super) fn load_from_path(&self, path: &Path, identity: &TargetIdentity) -> Result<TargetSession, AutomaticSyncError> {
        let bytes = read_bounded_file(path, MAX_JOURNAL_BYTES).map_err(|error| match error {
            BoundedReadError::Io(source) => AutomaticSyncError::Io {
                operation: "read",
                path: path.to_path_buf(),
                source,
            },
            BoundedReadError::TooLarge | BoundedReadError::Unsafe => AutomaticSyncError::CorruptJournal { path: path.to_path_buf() },
        })?;
        let envelope: TargetJournalEnvelope =
            serde_json::from_slice(&bytes).map_err(|_| AutomaticSyncError::CorruptJournal { path: path.to_path_buf() })?;
        if envelope.format_version != AUTOMATIC_FORMAT_VERSION {
            return Err(AutomaticSyncError::UnsupportedVersion);
        }
        let payload = serde_json::to_vec(&envelope.session).map_err(|_| AutomaticSyncError::CorruptJournal { path: path.to_path_buf() })?;
        if ContentDigest::from_bytes(&payload) != envelope.payload_checksum || envelope.session.identity != *identity {
            return Err(AutomaticSyncError::CorruptJournal { path: path.to_path_buf() });
        }
        envelope.session.validate()?;
        Ok(envelope.session)
    }

    /// Load one target journal (checking active targets first, then archived) and validate all domain invariants.
    #[cfg(test)]
    pub fn load(&self, identity: &TargetIdentity) -> Result<TargetSession, AutomaticSyncError> {
        let active_path = self.layout.target_journal_path(identity)?;
        if active_path.exists() {
            return self.load_from_path(&active_path, identity);
        }
        let archived_path = self.layout.archived_journal_path(identity)?;
        if archived_path.exists() {
            return self.load_from_path(&archived_path, identity);
        }
        self.load_from_path(&active_path, identity)
    }

    /// Atomically write a validated journal. Terminal `Removed` journals are
    /// archived into `journals/archived/` only after grant revocation completes
    /// (`pending_grant_revocation == false`), so pending revocations stay in
    /// `targets/` and are never truncated by `MAX_ARCHIVED_SESSIONS`.
    pub fn save(&self, session: &TargetSession) -> Result<(), AutomaticSyncError> {
        let should_archive = matches!(session.lifecycle, TargetLifecycle::Removed { .. }) && !session.pending_grant_revocation;
        let journal_path = if should_archive {
            self.layout.archived_journal_path(&session.identity)?
        } else {
            self.layout.target_journal_path(&session.identity)?
        };
        self.save_journal(session, &journal_path)?;
        let stale_path = if should_archive {
            self.layout.target_journal_path(&session.identity)?
        } else {
            self.layout.archived_journal_path(&session.identity)?
        };
        if stale_path.exists() {
            let _ = fs::remove_file(&stale_path);
        }
        Ok(())
    }

    fn save_journal(&self, session: &TargetSession, path: &Path) -> Result<(), AutomaticSyncError> {
        session.validate()?;
        self.layout.ensure_private_directories()?;
        self.layout.validate_private_path(AutomaticStorageArea::Journals, path)?;
        let payload = serde_json::to_vec(session).map_err(|_| AutomaticSyncError::Invariant("journal serialization failed"))?;
        let envelope = TargetJournalEnvelope {
            format_version: AUTOMATIC_FORMAT_VERSION,
            payload_checksum: ContentDigest::from_bytes(&payload),
            session: session.clone(),
        };
        atomic_write_json(path, &envelope)
    }

    pub fn initial_open_path(&self, identity: &TargetIdentity) -> Result<PathBuf, AutomaticSyncError> {
        let path = self.layout.target_journal_path(identity)?.with_extension("opening");
        self.layout.validate_private_path(AutomaticStorageArea::Journals, &path)
    }

    #[cfg(any(windows, test))]
    pub fn save_initial_open(&self, session: &TargetSession) -> Result<(), AutomaticSyncError> {
        let path = self.initial_open_path(&session.identity)?;
        self.save_journal(session, &path)
    }

    pub fn load_initial_opens(&self) -> TargetInventory {
        let mut inventory = TargetInventory::default();
        self.load_directory_into(
            &self.layout.target_journals_directory(),
            "opening",
            None,
            &mut BTreeSet::new(),
            &mut inventory,
            false,
        );
        inventory
    }

    /// Load all active journals without dropping watched sessions, plus up to
    /// `max_archived_sessions` terminal `Removed` journals from the archive.
    pub fn load_inventory(&self, max_archived_sessions: usize) -> TargetInventory {
        let mut inventory = TargetInventory::default();
        let mut loaded_identities = BTreeSet::new();

        // Load EVERY journal in the active targets directory (never truncate active sessions).
        let active_directory = self.layout.target_journals_directory();
        self.load_directory_into(&active_directory, "json", None, &mut loaded_identities, &mut inventory, true);

        // Load bounded historical Removed journals from the archive directory.
        if max_archived_sessions > 0 {
            let archived_directory = self.layout.archived_journals_directory();
            self.load_directory_into(
                &archived_directory,
                "json",
                Some(max_archived_sessions),
                &mut loaded_identities,
                &mut inventory,
                false,
            );
        }
        inventory
    }

    fn load_directory_into(
        &self,
        directory: &Path,
        extension: &str,
        limit: Option<usize>,
        loaded_identities: &mut BTreeSet<TargetIdentity>,
        inventory: &mut TargetInventory,
        migrate_removed_to_archive: bool,
    ) {
        let entries = match fs::read_dir(directory) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => {
                inventory.issues.push(StorageRecoveryIssue {
                    path: directory.to_path_buf(),
                    kind: RecoveryIssueKind::Io,
                });
                return;
            }
        };
        let mut paths = entries
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|value| value == extension))
            .collect::<Vec<_>>();
        paths.sort();
        if let Some(max_entries) = limit {
            if paths.len() > max_entries {
                paths.sort_by_key(|path| {
                    std::cmp::Reverse(
                        fs::metadata(path)
                            .and_then(|meta| meta.modified())
                            .unwrap_or(std::time::SystemTime::UNIX_EPOCH),
                    )
                });
                paths.truncate(max_entries);
            }
        }
        for path in paths {
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => {
                    inventory.issues.push(StorageRecoveryIssue {
                        path,
                        kind: RecoveryIssueKind::Io,
                    });
                    continue;
                }
            };
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                inventory.issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::UnsafeFilesystemObject,
                });
                continue;
            }
            let file_stem = path.file_stem().and_then(|value| value.to_str());
            let Some(file_stem) = file_stem else {
                inventory.issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::CorruptJournal,
                });
                continue;
            };
            let identity = TargetIdentity {
                stable_hash: file_stem.to_string(),
            };
            if loaded_identities.contains(&identity) {
                continue;
            }
            match self.load_from_path(&path, &identity) {
                Ok(session) => {
                    if migrate_removed_to_archive
                        && matches!(session.lifecycle, TargetLifecycle::Removed { .. })
                        && !session.pending_grant_revocation
                    {
                        let _ = self.save(&session);
                    }
                    loaded_identities.insert(session.identity.clone());
                    inventory.sessions.push(session);
                }
                Err(AutomaticSyncError::UnsupportedVersion) => inventory.issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::UnsupportedVersion,
                }),
                Err(AutomaticSyncError::CorruptJournal { .. }) => inventory.issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::CorruptJournal,
                }),
                Err(AutomaticSyncError::Invariant(_)) => inventory.issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::InconsistentState,
                }),
                Err(_) => inventory.issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::Io,
                }),
            }
        }
    }
}

/// Atomically serialize JSON into the target's existing directory.
pub fn atomic_write_json<T: Serialize>(path: &Path, value: &T) -> Result<(), AutomaticSyncError> {
    let parent = path.parent().ok_or(AutomaticSyncError::PathBoundary { area: "atomic file" })?;
    create_private_directory(parent, true)?;
    let bytes = serde_json::to_vec_pretty(value).map_err(|_| AutomaticSyncError::Invariant("JSON serialization failed"))?;
    let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|source| AutomaticSyncError::Io {
        operation: "stage",
        path: path.to_path_buf(),
        source,
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(staged.path(), fs::Permissions::from_mode(0o600)).map_err(|source| AutomaticSyncError::Io {
            operation: "protect",
            path: staged.path().to_path_buf(),
            source,
        })?;
    }
    staged.write_all(&bytes).map_err(|source| AutomaticSyncError::Io {
        operation: "write",
        path: path.to_path_buf(),
        source,
    })?;
    staged.as_file_mut().sync_all().map_err(|source| AutomaticSyncError::Io {
        operation: "flush",
        path: path.to_path_buf(),
        source,
    })?;
    #[cfg(windows)]
    {
        let staged_path = staged.into_temp_path();
        crate::native_edit_safety::file_identity::windows::replace_file_write_through(&staged_path, path).map_err(|source| {
            AutomaticSyncError::Io {
                operation: "replace",
                path: path.to_path_buf(),
                source,
            }
        })?;
    }
    #[cfg(not(windows))]
    staged.persist(path).map_err(|error| AutomaticSyncError::Io {
        operation: "replace",
        path: path.to_path_buf(),
        source: error.error,
    })?;
    #[cfg(unix)]
    {
        File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|source| AutomaticSyncError::Io {
                operation: "flush directory",
                path: parent.to_path_buf(),
                source,
            })?;
    }
    Ok(())
}

enum BoundedReadError {
    Io(std::io::Error),
    TooLarge,
    Unsafe,
}

fn read_bounded_file(path: &Path, limit: u64) -> Result<Vec<u8>, BoundedReadError> {
    let metadata = fs::symlink_metadata(path).map_err(BoundedReadError::Io)?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(BoundedReadError::Unsafe);
    }
    if metadata.len() > limit {
        return Err(BoundedReadError::TooLarge);
    }
    let mut file = File::open(path).map_err(BoundedReadError::Io)?;
    let mut bytes = Vec::with_capacity(metadata.len().min(limit) as usize);
    Read::by_ref(&mut file)
        .take(limit.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(BoundedReadError::Io)?;
    if bytes.len() as u64 > limit {
        return Err(BoundedReadError::TooLarge);
    }
    Ok(bytes)
}

/// Default bounded migration scan policy.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct LegacyImportLimits {
    pub max_operation_directories: usize,
    pub max_sidecar_bytes: u64,
    pub max_working_file_bytes: u64,
}

impl Default for LegacyImportLimits {
    fn default() -> Self {
        Self {
            max_operation_directories: 128,
            max_sidecar_bytes: 256 * 1024,
            max_working_file_bytes: 16 * 1024 * 1024 * 1024,
        }
    }
}

/// Safe migration-only projection of an old `operation.json`.
///
/// Legacy token, lock-capability, and credential fields are ignored at
/// deserialization and never retained by this type. Legacy sidecars lack
/// verifiable account ownership and remain local-only export/discard items.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LegacyOperationImport {
    pub source_sidecar: PathBuf,
    pub legacy_operation_reference: Option<String>,
    pub server_scope: String,
    pub connection_id: String,
    pub canonical_target: String,
    pub local_working_path: PathBuf,
    pub original_name: String,
    pub local_name: String,
    pub had_legacy_lock_context: bool,
    pub local_digest: Option<ContentDigest>,
    pub local_byte_length: Option<u64>,
}

#[derive(Deserialize)]
struct LegacyOperationStatus {
    kind: String,
}

#[derive(Deserialize)]
struct LegacyOperationSidecar {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    server_url: Option<String>,
    #[serde(default)]
    connection_id: Option<String>,
    #[serde(default)]
    remote_path: Option<String>,
    #[serde(default)]
    local_path: Option<PathBuf>,
    #[serde(default)]
    original_mtime: Option<SystemTime>,
    #[serde(default)]
    status: Option<LegacyOperationStatus>,
    #[serde(default)]
    lock_context: Option<serde::de::IgnoredAny>,
}

/// A bounded migration scan and its safe issue report.
#[derive(Clone, Debug, Default)]
pub struct LegacyImportBatch {
    pub operations: Vec<LegacyOperationImport>,
    pub issues: Vec<StorageRecoveryIssue>,
    pub truncated: bool,
}

/// Old Companion manual-operation roots. This only discovers paths and does
/// not create, mutate, or remove them.
pub fn legacy_operation_roots() -> Vec<PathBuf> {
    vec![std::env::temp_dir().join("sambee-companion")]
}

/// Read-only bounded import of old operation sidecars from one old temp root.
///
/// At no point does this deserialize or persist legacy token/capability fields.
pub fn import_legacy_operation_sidecars(root: &Path, limits: LegacyImportLimits) -> LegacyImportBatch {
    let mut batch = LegacyImportBatch::default();
    let entries = match fs::read_dir(root) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return batch,
        Err(_) => {
            batch.issues.push(StorageRecoveryIssue {
                path: root.to_path_buf(),
                kind: RecoveryIssueKind::Io,
            });
            return batch;
        }
    };

    let mut paths = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_dir() && !file_type.is_symlink() {
            paths.push(entry.path());
            if paths.len() > limits.max_operation_directories {
                batch.truncated = true;
                break;
            }
        }
    }
    paths.sort();
    if batch.truncated {
        batch.issues.push(StorageRecoveryIssue {
            path: root.to_path_buf(),
            kind: RecoveryIssueKind::ScanLimitReached,
        });
        paths.truncate(limits.max_operation_directories);
    }

    for operation_directory in paths {
        if operation_directory.file_name().is_some_and(|name| name == "recycle") {
            continue;
        }
        let sidecar = operation_directory.join(LEGACY_SIDECAR_FILENAME);
        match read_legacy_sidecar(&sidecar, limits) {
            Ok(Some(operation)) => batch.operations.push(operation),
            Ok(None) => {}
            Err(issue) => batch.issues.push(issue),
        }
    }
    batch
}

/// Inspect one legacy `operation.json` sidecar and return an import only if a
/// recoverable local working copy still exists and was not already finished,
/// discarded, or left unmodified.
pub fn read_legacy_sidecar(path: &Path, limits: LegacyImportLimits) -> Result<Option<LegacyOperationImport>, StorageRecoveryIssue> {
    let bytes = match read_bounded_file(path, limits.max_sidecar_bytes) {
        Ok(bytes) => bytes,
        Err(BoundedReadError::Io(source)) if source.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(BoundedReadError::Io(_)) => {
            return Err(StorageRecoveryIssue {
                path: path.to_path_buf(),
                kind: RecoveryIssueKind::Io,
            });
        }
        Err(BoundedReadError::TooLarge) => {
            return Err(StorageRecoveryIssue {
                path: path.to_path_buf(),
                kind: RecoveryIssueKind::Oversized,
            });
        }
        Err(BoundedReadError::Unsafe) => {
            return Err(StorageRecoveryIssue {
                path: path.to_path_buf(),
                kind: RecoveryIssueKind::UnsafeFilesystemObject,
            });
        }
    };
    let sidecar: LegacyOperationSidecar = serde_json::from_slice(&bytes).map_err(|_| StorageRecoveryIssue {
        path: path.to_path_buf(),
        kind: RecoveryIssueKind::CorruptJournal,
    })?;
    if sidecar.status.as_ref().is_some_and(|status| {
        matches!(
            status.kind.as_str(),
            LEGACY_STATUS_COMPLETED | LEGACY_STATUS_DISCARDED | LEGACY_STATUS_DOWNLOADING
        )
    }) {
        return Ok(None);
    }
    let (Some(server_scope), Some(connection_id), Some(canonical_target), Some(local_working_path)) =
        (sidecar.server_url, sidecar.connection_id, sidecar.remote_path, sidecar.local_path)
    else {
        return Err(StorageRecoveryIssue {
            path: path.to_path_buf(),
            kind: RecoveryIssueKind::InconsistentState,
        });
    };
    let working_metadata = match fs::symlink_metadata(&local_working_path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => {
            return Err(StorageRecoveryIssue {
                path: local_working_path,
                kind: RecoveryIssueKind::Io,
            });
        }
    };
    if working_metadata.file_type().is_symlink() || !working_metadata.is_file() {
        return Err(StorageRecoveryIssue {
            path: local_working_path,
            kind: RecoveryIssueKind::UnsafeFilesystemObject,
        });
    }
    if let (Some(original_mtime), Ok(current_mtime)) = (sidecar.original_mtime, working_metadata.modified()) {
        if current_mtime == original_mtime {
            return Ok(None);
        }
    }
    let local_name = local_working_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_else(|| canonical_target.rsplit('/').next().unwrap_or(&canonical_target))
        .to_string();
    let original_name = canonical_target.rsplit('/').next().unwrap_or(&canonical_target).to_string();
    let local = digest_file_bounded(&local_working_path, limits.max_working_file_bytes).ok();
    Ok(Some(LegacyOperationImport {
        source_sidecar: path.to_path_buf(),
        legacy_operation_reference: sidecar.id,
        server_scope,
        connection_id,
        canonical_target,
        local_working_path,
        original_name,
        local_name,
        had_legacy_lock_context: sidecar.lock_context.is_some(),
        local_digest: local.as_ref().map(|(digest, _)| digest.clone()),
        local_byte_length: local.map(|(_, length)| length),
    }))
}

/// Calculate a regular-file digest with bounded I/O and no symlink traversal.
pub fn digest_file_bounded(path: &Path, limit: u64) -> Result<(ContentDigest, u64), AutomaticSyncError> {
    let metadata = fs::symlink_metadata(path).map_err(|source| AutomaticSyncError::Io {
        operation: "inspect",
        path: path.to_path_buf(),
        source,
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(AutomaticSyncError::PathBoundary {
            area: "legacy working file",
        });
    }
    if metadata.len() > limit {
        return Err(AutomaticSyncError::StorageLimit("legacy import size limit"));
    }
    let mut file = File::open(path).map_err(|source| AutomaticSyncError::Io {
        operation: "read",
        path: path.to_path_buf(),
        source,
    })?;
    digest_open_file_bounded(&mut file, path, limit)
}

pub(super) fn digest_open_file_bounded(file: &mut impl Read, path: &Path, limit: u64) -> Result<(ContentDigest, u64), AutomaticSyncError> {
    let mut hash = Sha256::new();
    let mut bytes = [0_u8; 64 * 1024];
    let mut length = 0_u64;
    loop {
        let count = file.read(&mut bytes).map_err(|source| AutomaticSyncError::Io {
            operation: "read",
            path: path.to_path_buf(),
            source,
        })?;
        if count == 0 {
            break;
        }
        length = length
            .checked_add(count as u64)
            .ok_or(AutomaticSyncError::StorageLimit("legacy import size limit"))?;
        if length > limit {
            return Err(AutomaticSyncError::StorageLimit("legacy import size limit"));
        }
        hash.update(&bytes[..count]);
    }
    Ok((ContentDigest(format!("sha256:{}", hex::encode(hash.finalize()))), length))
}

/// Startup health check for private snapshot directories.
///
/// Reports unreadable directories, unexpected target folders, unsafe
/// filesystem objects (such as symlinks), and scan-limit truncation without
/// deleting any files.
pub fn reconcile_snapshot_files(layout: &AutomaticStorageLayout, max_files: usize) -> Vec<StorageRecoveryIssue> {
    let mut issues = Vec::new();
    let roots = match fs::read_dir(layout.snapshots_root()) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return issues,
        Err(_) => {
            issues.push(StorageRecoveryIssue {
                path: layout.snapshots_root(),
                kind: RecoveryIssueKind::Io,
            });
            return issues;
        }
    };
    let mut target_directories = Vec::new();
    for entry in roots {
        let Ok(entry) = entry else {
            issues.push(StorageRecoveryIssue {
                path: layout.snapshots_root(),
                kind: RecoveryIssueKind::Io,
            });
            continue;
        };
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            issues.push(StorageRecoveryIssue {
                path,
                kind: RecoveryIssueKind::Io,
            });
            continue;
        };
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            issues.push(StorageRecoveryIssue {
                path,
                kind: RecoveryIssueKind::UnsafeFilesystemObject,
            });
            continue;
        }
        target_directories.push(path);
    }
    target_directories.sort();
    let mut processed = 0;
    for target_directory in target_directories {
        let Some(stable_hash) = target_directory
            .strip_prefix(layout.snapshots_root())
            .ok()
            .and_then(|relative| relative.as_os_str().to_str())
            .and_then(|name| name.strip_prefix("target-"))
        else {
            issues.push(StorageRecoveryIssue {
                path: target_directory,
                kind: RecoveryIssueKind::UnsafeFilesystemObject,
            });
            continue;
        };
        let identity = TargetIdentity {
            stable_hash: stable_hash.to_string(),
        };
        if identity.validate().is_err() {
            issues.push(StorageRecoveryIssue {
                path: target_directory,
                kind: RecoveryIssueKind::InconsistentState,
            });
            continue;
        }
        let files = match fs::read_dir(&target_directory) {
            Ok(files) => files,
            Err(_) => {
                issues.push(StorageRecoveryIssue {
                    path: target_directory,
                    kind: RecoveryIssueKind::Io,
                });
                continue;
            }
        };
        let mut paths = files.flatten().map(|entry| entry.path()).collect::<Vec<_>>();
        paths.sort();
        for path in paths {
            if processed >= max_files {
                issues.push(StorageRecoveryIssue {
                    path: target_directory,
                    kind: RecoveryIssueKind::ScanLimitReached,
                });
                return issues;
            }
            processed += 1;
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => {
                    issues.push(StorageRecoveryIssue {
                        path,
                        kind: RecoveryIssueKind::Io,
                    });
                    continue;
                }
            };
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                issues.push(StorageRecoveryIssue {
                    path,
                    kind: RecoveryIssueKind::UnsafeFilesystemObject,
                });
            }
        }
    }
    issues
}

/// Delete only a snapshot specifically authorized in `session.pending_snapshot_cleanup`.
/// Unknown and unresolved files are never accepted.
pub fn delete_authorized_snapshot(
    layout: &AutomaticStorageLayout,
    session: &TargetSession,
    snapshot: &SnapshotRecord,
) -> Result<(), AutomaticSyncError> {
    if !session.pending_snapshot_cleanup.iter().any(|record| {
        record.snapshot.snapshot_id == snapshot.snapshot_id && record.snapshot.relative_filename == snapshot.relative_filename
    }) {
        return Err(AutomaticSyncError::UnresolvedSnapshot);
    }
    let path = layout.snapshot_path(&session.identity, snapshot)?;
    let metadata = fs::symlink_metadata(&path).map_err(|source| AutomaticSyncError::Io {
        operation: "inspect",
        path: path.clone(),
        source,
    })?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(AutomaticSyncError::UnresolvedSnapshot);
    }
    crate::native_edit_safety::protected_capture::remove_immutable_file(&path).map_err(|source| AutomaticSyncError::Io {
        operation: "remove",
        path,
        source,
    })
}

/// Categories charged by the shared automatic-native-edit storage budget.
#[derive(Clone, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum StorageEntryKind {
    RetainedWorkingFile { watched: bool },
    Sibling,
    Snapshot,
    PartialTransfer,
}

/// One counted file or partial retained on disk.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RetainedStorageEntry {
    pub entry_id: String,
    pub target: TargetIdentity,
    pub kind: StorageEntryKind,
    pub byte_length: u64,
}

/// Purpose for one outstanding pre-write reservation.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Ord, PartialOrd)]
pub enum StorageReservationPurpose {
    NewWorkingCopy,
    SnapshotCapture,
}

/// Outstanding capacity protected before a download or capture starts.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StorageReservation {
    pub reservation_id: String,
    pub target: TargetIdentity,
    pub purpose: StorageReservationPurpose,
    pub reserved_bytes: u64,
    pub largest_admitted_working_bytes: u64,
    pub partial_filename: Option<String>,
}

/// Current accounting, not a hard promise about editor-created growth.
#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct StorageUsage {
    pub retained_working_files: u64,
    pub siblings: u64,
    pub snapshots: u64,
    pub partial_transfers: u64,
    pub outstanding_reservations: u64,
    pub total_charged: u64,
    pub shared_capture_allowance: u64,
}

/// In-memory accounting for shared storage and active reservations.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct StorageAccounting {
    budget_bytes: u64,
    retained: BTreeMap<String, RetainedStorageEntry>,
    reservations: BTreeMap<String, StorageReservation>,
}

impl StorageAccounting {
    /// Create one storage ledger shared by all target workers.
    pub fn new(budget_bytes: u64) -> Self {
        Self {
            budget_bytes,
            retained: BTreeMap::new(),
            reservations: BTreeMap::new(),
        }
    }

    /// Current configured capacity.
    pub fn budget_bytes(&self) -> u64 {
        self.budget_bytes
    }

    /// Update the budget without evicting existing copies.
    pub fn set_budget_bytes(&mut self, budget_bytes: u64) {
        self.budget_bytes = budget_bytes;
    }

    /// Register a retained working file, sibling, snapshot, or partial.
    pub fn register_retained(&mut self, entry: RetainedStorageEntry) -> Result<(), AutomaticSyncError> {
        entry.target.validate()?;
        if entry.entry_id.is_empty() {
            return Err(AutomaticSyncError::InvalidTransition("storage entry ID is empty"));
        }
        if entry.byte_length > MAX_SNAPSHOT_RESERVATION_BYTES {
            return Err(AutomaticSyncError::StorageLimit("per-entry size limit"));
        }
        if self.retained.contains_key(&entry.entry_id) {
            return Err(AutomaticSyncError::InvalidTransition("storage entry ID already exists"));
        }
        self.retained.insert(entry.entry_id.clone(), entry);
        Ok(())
    }

    /// Record the transfer or promoted snapshot filename still charged to an active reservation.
    pub fn set_reservation_partial_filename(
        &mut self,
        reservation_id: &str,
        filename: impl Into<String>,
    ) -> Result<(), AutomaticSyncError> {
        let reservation = self
            .reservations
            .get_mut(reservation_id)
            .ok_or(AutomaticSyncError::MissingRecord("storage reservation"))?;
        reservation.partial_filename = Some(filename.into());
        Ok(())
    }

    /// Reserve capacity for a new working copy before the first write.
    ///
    /// Both budget and actual-volume checks include one shared allowance for a
    /// same-size capture of the largest watched/new copy.
    pub fn reserve_new_working_copy(
        &mut self,
        reservation_id: impl Into<String>,
        target: TargetIdentity,
        expected_bytes: u64,
        declared_or_observed_working_bytes: u64,
        actual_free_bytes: u64,
    ) -> Result<StorageReservation, AutomaticSyncError> {
        self.reserve(
            reservation_id.into(),
            target,
            StorageReservationPurpose::NewWorkingCopy,
            expected_bytes,
            declared_or_observed_working_bytes,
            actual_free_bytes,
            true,
        )
    }

    /// Reserve capacity before snapshot capture writes its staging file.
    pub fn reserve_snapshot_capture(
        &mut self,
        reservation_id: impl Into<String>,
        target: TargetIdentity,
        expected_bytes: u64,
        actual_free_bytes: u64,
    ) -> Result<StorageReservation, AutomaticSyncError> {
        self.reserve(
            reservation_id.into(),
            target,
            StorageReservationPurpose::SnapshotCapture,
            expected_bytes,
            expected_bytes,
            actual_free_bytes,
            false,
        )
    }

    /// Safely release all or unused reserved capacity after a failed/partial
    /// operation.
    pub fn release_reservation(&mut self, reservation_id: &str) -> Result<StorageReservation, AutomaticSyncError> {
        self.reservations
            .remove(reservation_id)
            .ok_or(AutomaticSyncError::MissingRecord("storage reservation"))
    }

    /// Commit a reservation to retained bytes. Unused capacity is released in
    /// the same operation.
    pub fn commit_reservation(
        &mut self,
        reservation_id: &str,
        entry_id: impl Into<String>,
        committed_bytes: u64,
        kind: StorageEntryKind,
    ) -> Result<RetainedStorageEntry, AutomaticSyncError> {
        let entry_id = entry_id.into();
        let reservation = self
            .reservations
            .get(reservation_id)
            .cloned()
            .ok_or(AutomaticSyncError::MissingRecord("storage reservation"))?;
        if committed_bytes > reservation.reserved_bytes {
            return Err(AutomaticSyncError::StorageLimit("reservation boundary"));
        }
        if self.retained.contains_key(&entry_id) {
            return Err(AutomaticSyncError::InvalidTransition("storage entry ID already exists"));
        }
        let purpose_matches = matches!(
            (reservation.purpose, &kind),
            (
                StorageReservationPurpose::NewWorkingCopy,
                StorageEntryKind::RetainedWorkingFile { watched: _ }
            ) | (StorageReservationPurpose::SnapshotCapture, StorageEntryKind::Snapshot)
        );
        if !purpose_matches {
            return Err(AutomaticSyncError::InvalidTransition(
                "storage reservation purpose does not match the retained entry",
            ));
        }
        let entry = RetainedStorageEntry {
            entry_id: entry_id.clone(),
            target: reservation.target,
            kind,
            byte_length: committed_bytes,
        };
        self.reservations.remove(reservation_id);
        self.retained.insert(entry_id, entry.clone());
        Ok(entry)
    }

    /// Immutable outstanding reservations.
    pub fn reservations(&self) -> impl Iterator<Item = &StorageReservation> {
        self.reservations.values()
    }

    /// Current deduplicated storage usage and shared capture allowance.
    pub fn usage(&self) -> StorageUsage {
        let mut usage = StorageUsage {
            shared_capture_allowance: self.largest_watched_bytes(),
            ..StorageUsage::default()
        };
        for entry in self.retained.values() {
            match entry.kind {
                StorageEntryKind::RetainedWorkingFile { .. } => usage.retained_working_files += entry.byte_length,
                StorageEntryKind::Sibling => usage.siblings += entry.byte_length,
                StorageEntryKind::Snapshot => usage.snapshots += entry.byte_length,
                StorageEntryKind::PartialTransfer => usage.partial_transfers += entry.byte_length,
            }
        }
        usage.outstanding_reservations = self.reservations.values().map(|reservation| reservation.reserved_bytes).sum();
        usage.total_charged = usage
            .retained_working_files
            .saturating_add(usage.siblings)
            .saturating_add(usage.snapshots)
            .saturating_add(usage.partial_transfers)
            .saturating_add(usage.outstanding_reservations);
        usage
    }

    /// Refresh file accounting from a bounded disk scan while preserving any
    /// atomically journaled outstanding reservation.
    pub fn replace_retained_from(&mut self, rebuilt: Self) -> bool {
        if self.retained == rebuilt.retained {
            return false;
        }
        self.retained = rebuilt.retained;
        true
    }

    fn largest_watched_bytes(&self) -> u64 {
        self.retained
            .values()
            .filter(|entry| matches!(entry.kind, StorageEntryKind::RetainedWorkingFile { watched: true }))
            .map(|entry| entry.byte_length)
            .chain(
                self.reservations
                    .values()
                    .filter(|reservation| reservation.purpose == StorageReservationPurpose::NewWorkingCopy)
                    .map(|reservation| reservation.largest_admitted_working_bytes),
            )
            .max()
            .unwrap_or(0)
    }

    #[allow(clippy::too_many_arguments)]
    fn reserve(
        &mut self,
        reservation_id: String,
        target: TargetIdentity,
        purpose: StorageReservationPurpose,
        reserved_bytes: u64,
        largest_admitted_working_bytes: u64,
        actual_free_bytes: u64,
        include_shared_capture_allowance: bool,
    ) -> Result<StorageReservation, AutomaticSyncError> {
        if self.budget_bytes == 0 {
            return Err(AutomaticSyncError::InvalidStorageBudget);
        }
        target.validate()?;
        if reservation_id.is_empty() {
            return Err(AutomaticSyncError::InvalidTransition("storage reservation ID is empty"));
        }
        if self.reservations.contains_key(&reservation_id) {
            return Err(AutomaticSyncError::InvalidTransition("storage reservation ID already exists"));
        }
        if reserved_bytes > MAX_SNAPSHOT_RESERVATION_BYTES {
            return Err(AutomaticSyncError::StorageLimit("per-reservation size limit"));
        }
        let allowance = if include_shared_capture_allowance {
            self.largest_watched_bytes().max(largest_admitted_working_bytes)
        } else {
            0
        };
        let usage = self.usage();
        if usage.total_charged.saturating_add(reserved_bytes).saturating_add(allowance) > self.budget_bytes {
            return Err(AutomaticSyncError::StorageLimit("configured budget"));
        }
        if usage
            .outstanding_reservations
            .saturating_add(reserved_bytes)
            .saturating_add(allowance)
            > actual_free_bytes
        {
            return Err(AutomaticSyncError::StorageLimit("actual free space"));
        }
        let reservation = StorageReservation {
            reservation_id: reservation_id.clone(),
            target,
            purpose,
            reserved_bytes,
            largest_admitted_working_bytes,
            partial_filename: None,
        };
        self.reservations.insert(reservation_id, reservation.clone());
        Ok(reservation)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn test_directory(label: &str) -> tempfile::TempDir {
        let base = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("automatic-native-edit-tests");
        fs::create_dir_all(&base).unwrap();
        tempfile::Builder::new().prefix(&format!("{label}-")).tempdir_in(base).unwrap()
    }

    fn scope(target: &str) -> VerifiedTargetScope {
        VerifiedTargetScope::new(
            "account-1",
            "https://SAMBEE.example.com:443/api/",
            "destination-revision-1",
            "connection-1",
            target,
        )
        .unwrap()
    }

    fn grant() -> GrantMetadataReference {
        GrantMetadataReference::new(
            "grant-reference",
            ProtectedSecretEnvelope::new("dpapi-envelope-reference", vec![1, 2, 3]).unwrap(),
        )
        .unwrap()
    }

    fn session(target: &str) -> TargetSession {
        TargetSession::new(
            scope(target),
            target.rsplit('/').next().unwrap(),
            target.rsplit('/').next().unwrap(),
            ContentDigest::from_bytes(b"baseline"),
            grant(),
        )
        .unwrap()
    }

    fn snapshot(generation: u64, bytes: &[u8]) -> SnapshotRecord {
        SnapshotRecord::new(generation, ContentDigest::from_bytes(bytes), bytes.len() as u64, generation).unwrap()
    }

    fn observation(session: &TargetSession) -> WorkingFileObservation {
        WorkingFileObservation {
            content_digest: session.baseline_digest.clone().unwrap(),
            byte_length: 8,
            observed_at_epoch_seconds: 1,
        }
    }

    #[test]
    fn identity_is_stable_across_operation_state_but_scoped_by_verified_dimensions() {
        let identity = scope("/docs/report.docx").identity().unwrap();
        assert_eq!(
            identity,
            VerifiedTargetScope::new(
                "account-1",
                "https://sambee.example.com/api",
                "destination-revision-1",
                "connection-1",
                "/docs/report.docx",
            )
            .unwrap()
            .identity()
            .unwrap()
        );

        let changed_dimensions = [
            (
                "account-2",
                "https://sambee.example.com/api",
                "destination-revision-1",
                "connection-1",
                "/docs/report.docx",
            ),
            (
                "account-1",
                "https://other.example.com/api",
                "destination-revision-1",
                "connection-1",
                "/docs/report.docx",
            ),
            (
                "account-1",
                "https://sambee.example.com/api",
                "destination-revision-2",
                "connection-1",
                "/docs/report.docx",
            ),
            (
                "account-1",
                "https://sambee.example.com/api",
                "destination-revision-1",
                "connection-2",
                "/docs/report.docx",
            ),
            (
                "account-1",
                "https://sambee.example.com/api",
                "destination-revision-1",
                "connection-1",
                "/docs/other.docx",
            ),
        ];
        for (account, server, revision, connection, target) in changed_dimensions {
            assert_ne!(
                identity,
                VerifiedTargetScope::new(account, server, revision, connection, target)
                    .unwrap()
                    .identity()
                    .unwrap()
            );
        }

        let mut current = session("/docs/report.docx");
        current.begin_capture("reservation", 1).unwrap();
        current.complete_capture(snapshot(1, b"save"), 1).unwrap();
        current
            .begin_publication(PublicationAttempt::new("save-id", "destination-revision-1", 2).unwrap())
            .unwrap();
        assert_eq!(current.identity, identity);
    }

    #[test]
    fn windows_mapping_is_exact_safe_grapheme_bounded_and_stably_hashed() {
        let identity = scope("/docs/name.docx").identity().unwrap();
        let exact = resolve_windows_local_name(
            "Résumé 版本.archive.tar.gz",
            &identity,
            Path::new("/private/target"),
            Vec::<String>::new(),
            WindowsPathLimits::default(),
        )
        .unwrap();
        assert_eq!(exact.basename, "Résumé 版本.archive.tar.gz");
        assert!(!exact.changed);

        let adjusted = resolve_windows_local_name(
            "CON<>:\"/\\|?*. ",
            &identity,
            Path::new("/private/target"),
            Vec::<String>::new(),
            WindowsPathLimits::default(),
        )
        .unwrap();
        assert_eq!(adjusted.basename, "CON_");
        assert!(adjusted.changed);
        assert_eq!(
            adjusted,
            resolve_windows_local_name(
                "CON<>:\"/\\|?*. ",
                &identity,
                Path::new("/private/target"),
                Vec::<String>::new(),
                WindowsPathLimits::default(),
            )
            .unwrap()
        );

        let limits = WindowsPathLimits {
            max_component_utf16_units: 36,
            max_path_utf16_units: None,
        };
        let truncated = resolve_windows_local_name(
            "👩‍👩‍👧‍👦-very-very-very-very-long-name.docx",
            &identity,
            Path::new("/private/target"),
            Vec::<String>::new(),
            limits,
        )
        .unwrap();
        assert!(utf16_len(&truncated.basename) <= 36);
        assert!(truncated.basename.ends_with(".docx"));
        assert!(truncated.basename.is_char_boundary(truncated.basename.len()));
        assert!(!truncated.basename.contains('�'));

        let collision =
            resolve_windows_local_name("report.docx", &identity, Path::new("/private/target"), ["REPORT.DOCX"], limits).unwrap();
        assert!(collision.collision_avoided);
        assert!(collision.hash_suffix.is_some());
        let second_collision = resolve_windows_local_name(
            "report.docx",
            &identity,
            Path::new("/private/target"),
            ["REPORT.DOCX", &collision.basename],
            limits,
        )
        .unwrap();
        assert_ne!(second_collision.basename, collision.basename);
    }

    #[test]
    fn grapheme_and_full_path_limits_are_conservative() {
        assert_eq!(truncate_utf16_at_grapheme_boundary("a\u{0301}b", 1), "");
        assert_eq!(truncate_utf16_at_grapheme_boundary("👩‍👩‍👧‍👦x", 4), "");
        assert_eq!(truncate_utf16_at_grapheme_boundary("👩‍👩‍👧‍👦x", 11), "👩‍👩‍👧‍👦");
        assert_eq!(truncate_utf16_at_grapheme_boundary("🇨🇦x", 2), "");
        assert_eq!(truncate_utf16_at_grapheme_boundary("🇨🇦x", 4), "🇨🇦");

        let mapped = resolve_windows_local_name(
            "report.docx",
            &scope("/docs/path.docx").identity().unwrap(),
            Path::new("/1234567890"),
            Vec::<String>::new(),
            WindowsPathLimits {
                max_component_utf16_units: 255,
                max_path_utf16_units: Some(23),
            },
        )
        .unwrap();
        assert_eq!(mapped.basename, "report.docx");
    }

    #[test]
    fn journal_is_atomic_private_and_corruption_is_reported_without_rewrite() {
        let directory = test_directory("journal");
        let layout = AutomaticStorageLayout::from_app_data_directory(directory.path().canonicalize().unwrap()).unwrap();
        let identity = scope("/docs/journal.docx").identity().unwrap();
        layout.ensure_target_directories(&identity).unwrap();
        assert!(!layout.is_editor_visible_path(&layout.target_journal_path(&identity).unwrap()));
        assert!(!layout.is_editor_visible_path(&layout.target_snapshot_directory(&identity).unwrap()));

        let store = AutomaticTargetStore::new(layout.clone());
        let session = session("/docs/journal.docx");
        store.save(&session).unwrap();
        assert_eq!(store.load(&session.identity).unwrap(), session);
        let path = layout.target_journal_path(&session.identity).unwrap();
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        let mut value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        value["session"]["local_name"] = Value::String("tampered.docx".to_string());
        fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
        assert!(matches!(
            store.load(&session.identity),
            Err(AutomaticSyncError::CorruptJournal { .. })
        ));
        assert!(path.exists());
        assert_eq!(store.load_inventory(10).issues[0].kind, RecoveryIssueKind::CorruptJournal);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(layout.root()).unwrap().permissions().mode() & 0o777, 0o700);
            assert_eq!(fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
        }
    }

    #[test]
    fn protected_envelopes_never_debug_or_serialize_plaintext_secret_fields() {
        let session = session("/docs/secret.docx");
        let debug = format!("{session:?}");
        let json = serde_json::to_string(&session).unwrap();
        assert!(debug.contains("<redacted>"));
        assert!(!debug.contains("grant-reference"));
        assert!(!json.contains("lock_capability"));
        assert!(!json.contains("operation_token"));
        assert!(json.contains("protected_bytes"));
        session.validate().unwrap();
    }

    #[test]
    fn queue_replaces_only_never_sent_and_restart_makes_in_flight_uncertain() {
        let mut session = session("/docs/queue.docx");
        session.begin_capture("capture-1", 1).unwrap();
        assert!(matches!(
            session.complete_capture(snapshot(1, b"baseline"), 1).unwrap(),
            CaptureEnqueueOutcome::SkippedBaselineMatch(_)
        ));
        assert!(session.queue.is_empty());

        session.begin_capture("capture-2", 2).unwrap();
        let first = snapshot(2, b"first");
        session.complete_capture(first.clone(), 2).unwrap();
        session.begin_capture("capture-3", 3).unwrap();
        let second = snapshot(3, b"second");
        assert_eq!(
            session.complete_capture(second.clone(), 3).unwrap(),
            CaptureEnqueueOutcome::SupersededNeverSent(first)
        );

        session
            .begin_publication(PublicationAttempt::new("save-1", "destination-revision-1", 4).unwrap())
            .unwrap();
        session.begin_capture("capture-4", 4).unwrap();
        let newer = snapshot(4, b"newer");
        session.complete_capture(newer.clone(), 4).unwrap();
        assert_eq!(session.queue.entries()[0].snapshot, second);
        assert_eq!(session.queue.entries()[1].snapshot, newer);
        assert!(session
            .begin_publication(PublicationAttempt::new("save-2", "destination-revision-1", 5).unwrap())
            .is_err());

        let present = session
            .queue
            .entries()
            .iter()
            .map(|entry| entry.snapshot.snapshot_id.clone())
            .collect();
        let report = session.reconcile_after_restart(true, &present, 10);
        assert_eq!(report.publications_marked_uncertain, 1);
        assert!(matches!(
            session.queue.entries()[0].delivery,
            SnapshotDeliveryState::Uncertain { .. }
        ));
        assert!(matches!(session.queue.entries()[1].delivery, SnapshotDeliveryState::NeverSent));
        session.validate().unwrap();
    }

    #[test]
    fn publication_does_not_rebind_an_intent_after_its_snapshot_is_superseded() {
        for is_copy in [false, true] {
            let mut session = session("/docs/report.docx");
            let first = snapshot(1, b"first");
            session.begin_capture("capture-1", 1).unwrap();
            session.complete_capture(first.clone(), 1).unwrap();
            if is_copy {
                session.record_attention(AttentionReason::ContentConflict, Some(&first.snapshot_id), 2);
            }
            let attempt = if is_copy {
                PublicationAttempt::new_save_as_copy("save-1", "destination-revision-1", 2)
            } else {
                PublicationAttempt::new("save-1", "destination-revision-1", 2)
            }
            .unwrap();

            session.begin_capture("capture-2", 3).unwrap();
            let newer = snapshot(2, b"newer");
            session.complete_capture(newer.clone(), 3).unwrap();

            assert!(!session.try_begin_verified_publication(&first, attempt.clone()).unwrap());
            assert!(session.queue.in_flight_save().is_none());
            assert!(session.try_begin_verified_publication(&newer, attempt).unwrap());
            assert_eq!(session.queue.entries()[0].snapshot, newer);
        }
    }

    #[test]
    fn save_as_copy_selects_the_latest_edit_captured_during_the_previous_copy() {
        let mut session = session("/docs/report.docx");
        let first = snapshot(1, b"first");
        session.begin_capture("capture-1", 1).unwrap();
        session.complete_capture(first.clone(), 1).unwrap();
        session.record_attention(AttentionReason::ContentConflict, Some(&first.snapshot_id), 2);
        let first_copy = PublicationAttempt::new_save_as_copy("copy-1", "destination-revision-1", 2).unwrap();
        assert!(session.try_begin_verified_publication(&first, first_copy).unwrap());

        let latest = snapshot(2, b"latest");
        session.begin_capture("capture-2", 3).unwrap();
        session.complete_capture(latest.clone(), 3).unwrap();
        session
            .confirm_save_as_copy_at("copy-1", Some("docs/report (conflict copy).docx".into()), 4)
            .unwrap();

        let next_copy = PublicationAttempt::new_save_as_copy("copy-2", "destination-revision-1", 5).unwrap();
        assert!(!session.try_begin_verified_publication(&first, next_copy.clone()).unwrap());
        assert!(session.try_begin_verified_publication(&latest, next_copy).unwrap());
        let copied = session
            .confirm_save_as_copy_at("copy-2", Some("docs/report (conflict copy 2).docx".into()), 6)
            .unwrap();
        assert_eq!(copied, latest);
    }

    #[test]
    fn local_capture_warnings_and_restart_do_not_clear_a_conflict() {
        let mut session = session("/docs/report.docx");
        let edit = snapshot(1, b"edit");
        session.begin_capture("capture", 1).unwrap();
        session.complete_capture(edit.clone(), 1).unwrap();
        session.record_attention(AttentionReason::ContentConflict, Some(&edit.snapshot_id), 2);
        let conflict = session.attention.clone();

        for warning in [AttentionReason::WorkingFileMissing, AttentionReason::StorageBudgetUnavailable] {
            assert_eq!(session.record_attention(warning, None, 3), StateTransitionResult::Unchanged);
        }
        session.reconcile_after_restart(false, &BTreeSet::from([edit.snapshot_id.clone()]), 4);
        session.clear_recoverable_local_attention(5);

        assert_eq!(session.attention, conflict);
        let attempt = PublicationAttempt::new("save-1", "destination-revision-1", 6).unwrap();
        assert!(!session.try_begin_verified_publication(&edit, attempt).unwrap());
    }

    #[test]
    fn never_sent_and_retryable_failure_do_not_report_publishing() {
        let mut session = session("/docs/retry.docx");
        session.begin_capture("capture-1", 1).unwrap();
        session.complete_capture(snapshot(1, b"save"), 1).unwrap();
        assert_eq!(session.sync_phase, SyncPhase::Idle);
        assert!(session.queue.has_uploadable_work());
        assert!(session.queue.in_flight_save().is_none());

        session
            .begin_publication(PublicationAttempt::new("save-1", "destination-revision-1", 2).unwrap())
            .unwrap();
        assert_eq!(session.sync_phase, SyncPhase::Publishing);
        session.mark_publication_retryable_failure("save-1").unwrap();
        assert_eq!(session.sync_phase, SyncPhase::Idle);
        assert!(session.queue.has_uploadable_work());
        assert!(session.queue.in_flight_save().is_none());
    }

    #[test]
    fn restart_preserves_pre_upload_proof_but_never_infers_it_for_older_journals() {
        let mut target = session("/docs/restart.docx");
        target.begin_capture("capture-1", 1).unwrap();
        let edit = snapshot(1, b"saved edit");
        target.complete_capture(edit.clone(), 2).unwrap();
        let attempt = PublicationAttempt::new("save-1", &target.scope.destination_revision, 3).unwrap();
        let mut older_target = target.clone();
        older_target.begin_publication(attempt.clone()).unwrap();

        target
            .begin_publication(attempt.before_upload(NativeEditPublicationMode::Replace))
            .unwrap();
        let mut uploaded_target = target.clone();
        uploaded_target.record_content_upload_possible("save-1").unwrap();

        for (target, expected) in [
            (target, Some(NativeEditPublicationMode::Replace)),
            (uploaded_target, None),
            (older_target, None),
        ] {
            let mut restored: TargetSession = serde_json::from_slice(&serde_json::to_vec(&target).unwrap()).unwrap();
            restored.reconcile_after_restart(true, &BTreeSet::from([edit.snapshot_id.clone()]), 4);
            assert_eq!(restored.uncertain_save.as_ref().unwrap().attempt.unstarted_mode, expected);
            assert_eq!(restored.queue.entries()[0].snapshot, edit);
            restored.validate().unwrap();
        }
    }

    #[test]
    fn lock_recovery_confirms_only_exact_never_sent_content() {
        let mut session = session("/docs/already-present.docx");
        session.begin_capture("capture-1", 1).unwrap();
        let first = snapshot(1, b"first");
        session.complete_capture(first.clone(), 1).unwrap();
        session
            .begin_publication(PublicationAttempt::new("old-save", "destination-revision-1", 2).unwrap())
            .unwrap();
        session.begin_capture("capture-2", 2).unwrap();
        let newer = snapshot(2, b"newer");
        session.complete_capture(newer.clone(), 2).unwrap();
        session.mark_publication_retryable_failure("old-save").unwrap();

        let cleanup = session.confirm_never_sent_content(&first.snapshot_id, 3).unwrap();
        assert_eq!(cleanup.snapshot, first);
        assert_eq!(cleanup.reason, SnapshotCleanupReason::ConfirmedOnSmb);
        assert_eq!(session.baseline_digest, Some(ContentDigest::from_bytes(b"first")));
        assert_eq!(session.queue.entries().len(), 1);
        assert_eq!(session.queue.entries()[0].snapshot, newer);
        assert!(session.pending_snapshot_cleanup.contains(&cleanup));
        assert_eq!(session.sync_phase, SyncPhase::Idle);

        session
            .begin_publication(PublicationAttempt::new("new-save", "destination-revision-1", 4).unwrap())
            .unwrap();
        assert!(session.confirm_never_sent_content(&newer.snapshot_id, 5).is_err());
        session.mark_publication_uncertain("new-save", 6).unwrap();
        assert!(session.confirm_never_sent_content(&newer.snapshot_id, 7).is_err());
        session.stop_watching().unwrap();
        session.keep_uncertain_copy_local_only("new-save", 8).unwrap();
        assert!(session.confirm_never_sent_content(&newer.snapshot_id, 9).is_err());
        session.validate().unwrap();
    }

    #[test]
    fn receipt_retryable_failure_discards_only_the_old_save_id() {
        let mut receipt_session = session("/docs/receipt-retry.docx");
        let original_baseline = receipt_session.baseline_digest.clone();
        receipt_session.begin_capture("capture-1", 1).unwrap();
        let first = snapshot(1, b"first");
        receipt_session.complete_capture(first.clone(), 1).unwrap();
        receipt_session
            .begin_publication(PublicationAttempt::new("old-save-id", "destination-revision-1", 2).unwrap())
            .unwrap();
        assert!(receipt_session.confirm_retryable_failure("old-save-id").is_err());

        receipt_session.mark_publication_uncertain("old-save-id", 3).unwrap();
        receipt_session.begin_capture("capture-2", 3).unwrap();
        let newer = snapshot(2, b"newer");
        receipt_session.complete_capture(newer.clone(), 3).unwrap();
        receipt_session.confirm_retryable_failure("old-save-id").unwrap();
        assert!(receipt_session.uncertain_save.is_none());
        assert_eq!(receipt_session.baseline_digest, original_baseline);
        assert_eq!(receipt_session.last_capture_generation, 2);
        assert_eq!(receipt_session.queue.entries()[0].snapshot, first);
        assert_eq!(receipt_session.queue.entries()[1].snapshot, newer);
        assert!(receipt_session
            .queue
            .entries()
            .iter()
            .all(|entry| matches!(entry.delivery, SnapshotDeliveryState::NeverSent)));
        assert_eq!(receipt_session.sync_phase, SyncPhase::Idle);

        let retried = receipt_session
            .begin_publication(PublicationAttempt::new("new-save-id", "destination-revision-1", 4).unwrap())
            .unwrap();
        assert_eq!(retried, first);
        assert_eq!(
            receipt_session.queue.in_flight_save().map(|attempt| attempt.save_id.as_str()),
            Some("new-save-id")
        );
        receipt_session.confirm_publication("new-save-id", 5).unwrap();
        assert!(receipt_session.confirm_retryable_failure("new-save-id").is_err());

        let mut local_only = session("/docs/receipt-local-only.docx");
        local_only.begin_capture("capture", 1).unwrap();
        local_only.complete_capture(snapshot(1, b"local"), 1).unwrap();
        local_only
            .begin_publication(PublicationAttempt::new("local-save-id", "destination-revision-1", 2).unwrap())
            .unwrap();
        local_only.mark_publication_uncertain("local-save-id", 3).unwrap();
        local_only.stop_watching().unwrap();
        local_only.keep_uncertain_copy_local_only("local-save-id", 4).unwrap();
        assert!(local_only.confirm_retryable_failure("local-save-id").is_err());
        assert!(matches!(
            local_only.queue.entries()[0].delivery,
            SnapshotDeliveryState::RetainedLocalOnly { .. }
        ));
        local_only.validate().unwrap();
    }

    #[test]
    fn stop_local_only_resume_and_remove_keep_unresolved_data() {
        let mut clean = session("/docs/clean.docx");
        clean.stop_watching().unwrap();
        let clean_check = RemovalCheck {
            working_file: Some(observation(&clean)),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        assert_eq!(clean.removal_eligibility(&clean_check), RemovalEligibility::Eligible);
        clean.mark_removed(&clean_check, RemovalReason::UserRequested, 10).unwrap();
        assert!(matches!(clean.lifecycle, TargetLifecycle::Removed { .. }));
        clean.validate().unwrap();

        let mut uncertain = session("/docs/uncertain.docx");
        uncertain.begin_capture("capture", 1).unwrap();
        uncertain.complete_capture(snapshot(1, b"save"), 1).unwrap();
        uncertain
            .begin_publication(PublicationAttempt::new("save", "destination-revision-1", 2).unwrap())
            .unwrap();
        uncertain.mark_publication_uncertain("save", 3).unwrap();
        uncertain.stop_watching().unwrap();
        uncertain.keep_uncertain_copy_local_only("save", 4).unwrap();
        assert!(uncertain
            .resume_watching(ResumeWatchingRequest {
                local_observation: observation(&uncertain),
                proof: ResumeWatchingProof::LocalRescan,
            })
            .is_err());
        assert!(uncertain
            .resume_watching(ResumeWatchingRequest {
                local_observation: observation(&uncertain),
                proof: ResumeWatchingProof::OldPublicationCanNoLongerTakeEffect,
            })
            .is_err());
        let published_digest = uncertain.queue.entries()[0].snapshot.content_digest.clone();
        uncertain
            .record_local_only_receipt("save", LocalOnlyReceiptOutcome::Published, 5)
            .unwrap();
        uncertain
            .resume_watching(ResumeWatchingRequest {
                local_observation: observation(&uncertain),
                proof: ResumeWatchingProof::OldPublicationCanNoLongerTakeEffect,
            })
            .unwrap();
        assert!(uncertain.local_only_pause.is_none());
        assert!(uncertain.queue.is_empty());
        assert_eq!(uncertain.baseline_digest.as_ref(), Some(&published_digest));
        assert_eq!(uncertain.pending_snapshot_cleanup.len(), 1);
        uncertain.validate().unwrap();
        // Stopping again after resuming from a verified local-only pause must remain valid.
        uncertain.stop_watching().unwrap();
        uncertain.validate().unwrap();
    }

    #[test]
    fn local_only_receipts_require_exact_conclusive_proof_and_preserve_retained_state() {
        for outcome in [LocalOnlyReceiptOutcome::Published, LocalOnlyReceiptOutcome::Failed] {
            let target = match outcome {
                LocalOnlyReceiptOutcome::Published => "/docs/local-only-published.docx",
                LocalOnlyReceiptOutcome::Failed => "/docs/local-only-failed.docx",
                LocalOnlyReceiptOutcome::Unknown => unreachable!("test cases are conclusive"),
            };
            let mut retained = session(target);
            let baseline = retained.baseline_digest.clone();
            retained.begin_capture("capture", 1).unwrap();
            let snapshot = snapshot(1, b"local conflict");
            retained.complete_capture(snapshot.clone(), 2).unwrap();
            retained
                .begin_publication(PublicationAttempt::new("retired-save", "destination-revision-1", 3).unwrap())
                .unwrap();
            retained.mark_publication_uncertain("retired-save", 4).unwrap();
            retained.stop_watching().unwrap();
            retained.keep_uncertain_copy_local_only("retired-save", 5).unwrap();

            let original_observation = retained.observation;
            let original_queue = retained.queue.clone();
            let original_cleanup = retained.pending_snapshot_cleanup.clone();
            let mut legacy_pause = serde_json::to_value(retained.local_only_pause.as_ref().unwrap()).unwrap();
            legacy_pause.as_object_mut().unwrap().remove("resume_verified_at_epoch_seconds");
            let legacy_pause: LocalOnlyPause = serde_json::from_value(legacy_pause).unwrap();
            assert!(legacy_pause.resume_verified_at_epoch_seconds.is_none());
            assert!(!retained.can_resume_local_only());
            assert_eq!(retained.local_only_save_id(), Some("retired-save"));
            assert!(retained
                .resume_watching(ResumeWatchingRequest {
                    local_observation: observation(&retained),
                    proof: ResumeWatchingProof::OldPublicationCanNoLongerTakeEffect,
                })
                .is_err());
            assert!(retained.record_local_only_receipt("different-save", outcome, 6).is_err());
            assert_eq!(
                retained
                    .record_local_only_receipt("retired-save", LocalOnlyReceiptOutcome::Unknown, 6)
                    .unwrap(),
                StateTransitionResult::Unchanged
            );
            assert!(!retained.can_resume_local_only());

            assert_eq!(
                retained.record_local_only_receipt("retired-save", outcome, 7).unwrap(),
                StateTransitionResult::Changed
            );
            assert!(retained.can_resume_local_only());
            assert_eq!(
                retained
                    .local_only_pause
                    .as_ref()
                    .and_then(|pause| pause.resume_verified_at_epoch_seconds),
                Some(7)
            );
            assert_eq!(retained.baseline_digest, baseline);
            assert_eq!(retained.observation, original_observation);
            assert_eq!(retained.queue, original_queue);
            assert_eq!(retained.pending_snapshot_cleanup, original_cleanup);
            assert!(matches!(
                retained.queue.entries()[0].delivery,
                SnapshotDeliveryState::RetainedLocalOnly { .. }
            ));
            retained.validate().unwrap();
        }
    }

    #[test]
    fn recovered_server_grant_preserves_retained_target_and_unresolved_work() {
        let mut retained = session("/docs/recovered-grant.docx");
        retained.begin_capture("capture", 1).unwrap();
        let snapshot = snapshot(1, b"unpublished local bytes");
        retained.complete_capture(snapshot.clone(), 2).unwrap();
        retained.attention = Some(AttentionState {
            reason: AttentionReason::AuthorizationRecoveryRequired,
            snapshot_id: Some(snapshot.snapshot_id.clone()),
            detected_at_epoch_seconds: 3,
        });
        retained.sync_phase = SyncPhase::NeedsAttention;
        retained.state_changed_at_epoch_seconds = 3;
        let identity = retained.identity.clone();
        let scope = retained.scope.clone();
        let baseline = retained.baseline_digest.clone();
        let observation = retained.observation;
        let queue = retained.queue.clone();
        let pending_capture = retained.pending_capture.clone();
        let uncertain = retained.uncertain_save.clone();
        let local_only = retained.local_only_pause.clone();
        let lifecycle = retained.lifecycle.clone();

        let replacement = GrantMetadataReference::new(
            "replacement-grant",
            ProtectedSecretEnvelope::new("dpapi-replacement-envelope", vec![7, 8, 9]).unwrap(),
        )
        .unwrap();
        assert_eq!(
            retained
                .replace_unavailable_protected_grant(replacement.clone(), "rotated-backend-scope", 2, 4)
                .unwrap(),
            StateTransitionResult::Changed
        );

        assert_eq!(retained.identity, identity);
        assert_eq!(retained.scope, scope);
        assert_eq!(retained.grant, replacement);
        assert_eq!(retained.backend_server_scope.as_deref(), Some("rotated-backend-scope"));
        assert_eq!(retained.max_companion_concurrent_publications, 2);
        assert_eq!(retained.baseline_digest, baseline);
        assert_eq!(retained.observation, observation);
        assert_eq!(retained.queue, queue);
        assert_eq!(retained.pending_capture, pending_capture);
        assert_eq!(retained.uncertain_save, uncertain);
        assert_eq!(retained.local_only_pause, local_only);
        assert_eq!(retained.lifecycle, lifecycle);
        assert!(retained.attention.is_none());
        retained.validate().unwrap();
    }

    #[test]
    fn conflict_discard_requires_stopped_session_confirmation_and_wipes_grant() {
        let mut target = session("/docs/discard-conflict.docx");
        target.begin_capture("capture-1", 1).unwrap();
        let conflict_snap = snapshot(1, b"local conflict edit");
        target.complete_capture(conflict_snap.clone(), 2).unwrap();
        target.attention = Some(AttentionState {
            reason: AttentionReason::ContentConflict,
            snapshot_id: Some(conflict_snap.snapshot_id.clone()),
            detected_at_epoch_seconds: 2,
        });

        let check = RemovalCheck {
            working_file: Some(WorkingFileObservation {
                content_digest: conflict_snap.content_digest.clone(),
                byte_length: conflict_snap.byte_length,
                observed_at_epoch_seconds: 3,
            }),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        // Blocked while still watching.
        assert_eq!(
            target.discard_eligibility(&check),
            RemovalEligibility::Blocked(vec![RemovalBlocker::Watching])
        );
        target.stop_watching().unwrap();
        assert_eq!(target.discard_eligibility(&check), RemovalEligibility::Eligible);
        let reviewed = target.discard_review(&check).unwrap();
        let mut unevaluated_save = check.clone();
        let working = unevaluated_save.working_file.as_mut().unwrap();
        working.content_digest = ContentDigest::from_bytes(b"new local changes");
        assert_ne!(target.discard_review(&unevaluated_save).unwrap().version, reviewed.version);

        // Without confirmed conflict copy, unconfirmed discard is rejected.
        assert!(target.mark_discarded(&check, false, 4).is_err());

        // With explicit confirmation, discard cleans up conflicted snapshots,
        // wipes the local DPAPI secret blob, and transitions to Removed.
        let cleanup = target.mark_discarded(&check, true, 5).unwrap();
        assert_eq!(cleanup.len(), 1);
        assert_eq!(cleanup[0].snapshot, conflict_snap);
        assert_eq!(cleanup[0].reason, SnapshotCleanupReason::DiscardedLocalConflict);
        assert!(target.queue.is_empty());
        assert!(target.attention.is_none());
        assert!(target.grant.is_revoked());
        assert!(target.grant.envelope().protected_bytes().is_empty());
        assert!(matches!(
            target.lifecycle,
            TargetLifecycle::Removed {
                reason: RemovalReason::ConflictDiscarded,
                ..
            }
        ));
        target.validate().unwrap();
    }

    #[test]
    fn load_inventory_never_drops_active_sessions_and_archives_removed_journals() {
        let directory = test_directory("inventory-archive");
        let layout = AutomaticStorageLayout::from_app_data_directory(directory.path().canonicalize().unwrap()).unwrap();
        let store = AutomaticTargetStore::new(layout.clone());

        // Save 5 removed sessions (archived) and 3 active sessions.
        for index in 0..5 {
            let mut removed = session(&format!("/docs/removed-{index}.docx"));
            removed.stop_watching().unwrap();
            let check = RemovalCheck {
                working_file: Some(observation(&removed)),
                file_identity_verified: true,
                app_in_use: Some(false),
            };
            removed
                .mark_removed(&check, RemovalReason::UserRequested, 10 + index as u64)
                .unwrap();
            assert!(removed.grant.is_revoked());
            assert!(removed.grant.envelope().protected_bytes().is_empty());
            store.save(&removed).unwrap();
            assert!(layout.archived_journal_path(&removed.identity).unwrap().exists());
            assert!(!layout.target_journal_path(&removed.identity).unwrap().exists());
        }
        for index in 0..3 {
            let active = session(&format!("/docs/active-{index}.docx"));
            store.save(&active).unwrap();
            assert!(layout.target_journal_path(&active.identity).unwrap().exists());
        }

        // Even with max_archived_sessions = 1, ALL 3 active sessions are loaded.
        let inventory = store.load_inventory(1);
        assert!(inventory.issues.is_empty());
        let active_count = inventory
            .sessions
            .iter()
            .filter(|s| matches!(s.lifecycle, TargetLifecycle::Active))
            .count();
        let removed_count = inventory
            .sessions
            .iter()
            .filter(|s| matches!(s.lifecycle, TargetLifecycle::Removed { .. }))
            .count();
        assert_eq!(active_count, 3);
        assert_eq!(removed_count, 1);
    }

    #[test]
    fn migration_is_bounded_read_only_and_preserves_legacy_working_path() {
        let directory = test_directory("legacy");
        let root = directory.path().join("sambee-companion");
        let operation = root.join("operation");
        fs::create_dir_all(&operation).unwrap();
        let working = operation.join("report-copy.docx");
        fs::write(&working, b"legacy edit").unwrap();
        let sidecar = operation.join(LEGACY_SIDECAR_FILENAME);
        let original = serde_json::to_vec_pretty(&serde_json::json!({
            "id": "operation-id",
            "server_url": "https://sambee.example.com",
            "connection_id": "legacy-connection",
            "remote_path": "/docs/report.docx",
            "local_path": working,
            "lock_context": {
                "operation_token": "never-copy-this-plaintext"
            }
        }))
        .unwrap();
        fs::write(&sidecar, &original).unwrap();

        let batch = import_legacy_operation_sidecars(
            &root,
            LegacyImportLimits {
                max_operation_directories: 4,
                max_sidecar_bytes: original.len() as u64,
                max_working_file_bytes: 1024,
            },
        );
        assert_eq!(batch.operations.len(), 1);
        assert_eq!(batch.operations[0].original_name, "report.docx");
        assert_eq!(batch.operations[0].local_name, "report-copy.docx");
        assert!(!format!("{:?}", batch.operations[0]).contains("never-copy-this"));
        assert_eq!(fs::read(&sidecar).unwrap(), original);
    }

    #[test]
    fn legacy_import_skips_terminal_missing_and_unmodified_operations() {
        let directory = test_directory("legacy-filter");
        let root = directory.path().join("sambee-companion");
        let write_case = |folder: &str, name: &str, create_file: bool, status: &str, same_mtime: bool| {
            let op_dir = root.join(folder);
            fs::create_dir_all(&op_dir).unwrap();
            let working = op_dir.join(format!("{name}-copy.pdf"));
            if create_file {
                fs::write(&working, b"pdf bytes").unwrap();
            }
            let file_mtime = fs::metadata(&working)
                .and_then(|m| m.modified())
                .unwrap_or_else(|_| SystemTime::now());
            let original_mtime = if same_mtime {
                file_mtime
            } else {
                file_mtime - std::time::Duration::from_secs(60)
            };
            let sidecar = serde_json::json!({
                "id": folder,
                "server_url": "https://sambee.example.com",
                "connection_id": "conn-1",
                "remote_path": format!("/docs/{name}.pdf"),
                "local_path": working,
                "original_mtime": original_mtime,
                "status": { "kind": status },
            });
            fs::write(op_dir.join(LEGACY_SIDECAR_FILENAME), serde_json::to_vec(&sidecar).unwrap()).unwrap();
        };

        write_case("op-completed", "done", true, LEGACY_STATUS_COMPLETED, false);
        write_case("op-discarded", "dropped", true, LEGACY_STATUS_DISCARDED, false);
        write_case("op-downloading", "partial", true, LEGACY_STATUS_DOWNLOADING, false);
        write_case("op-missing", "gone", false, "Editing", false);
        write_case("op-unmodified", "viewed", true, "Editing", true);
        write_case("op-edited", "changed", true, "Editing", false);

        let batch = import_legacy_operation_sidecars(&root, LegacyImportLimits::default());
        assert!(batch.issues.is_empty(), "unexpected issues: {:?}", batch.issues);
        assert_eq!(batch.operations.len(), 1);
        assert_eq!(batch.operations[0].original_name, "changed.pdf");
    }

    #[test]
    fn orphan_reconciliation_and_accounting_never_delete_unresolved_snapshots() {
        let directory = test_directory("orphan");
        let layout = AutomaticStorageLayout::from_app_data_directory(directory.path().canonicalize().unwrap()).unwrap();
        let mut session = session("/docs/orphan.docx");
        layout.ensure_target_directories(&session.identity).unwrap();
        session.begin_capture("capture-1", 1).unwrap();
        let old = snapshot(1, b"old");
        session.complete_capture(old.clone(), 1).unwrap();
        session.begin_capture("capture-2", 2).unwrap();
        let current = snapshot(2, b"current");
        session.complete_capture(current.clone(), 2).unwrap();
        let old_path = layout.snapshot_path(&session.identity, &old).unwrap();
        let current_path = layout.snapshot_path(&session.identity, &current).unwrap();
        fs::write(&old_path, b"old").unwrap();
        fs::write(&current_path, b"current").unwrap();
        #[cfg(windows)]
        {
            let mut permissions = fs::metadata(&old_path).unwrap().permissions();
            permissions.set_readonly(true);
            fs::set_permissions(&old_path, permissions).unwrap();
        }

        let issues = reconcile_snapshot_files(&layout, 10);
        assert!(issues.is_empty());
        assert!(delete_authorized_snapshot(&layout, &session, &current).is_err());
        delete_authorized_snapshot(&layout, &session, &old).unwrap();
        assert!(!old_path.exists());
        assert_eq!(fs::read(current_path).unwrap(), b"current");
    }

    #[test]
    fn storage_reservations_share_one_capture_allowance_and_release_safely() {
        let identity = scope("/docs/storage.docx").identity().unwrap();
        let mut accounting = StorageAccounting::new(180);
        accounting
            .reserve_new_working_copy("download", identity.clone(), 90, 90, 1_000)
            .unwrap();
        assert_eq!(accounting.usage().total_charged, 90);
        assert_eq!(accounting.usage().shared_capture_allowance, 90);
        accounting.release_reservation("download").unwrap();
        assert_eq!(accounting.usage().total_charged, 0);

        let mut too_small = StorageAccounting::new(179);
        assert!(matches!(
            too_small.reserve_new_working_copy("download", identity.clone(), 90, 90, 1_000),
            Err(AutomaticSyncError::StorageLimit(_))
        ));

        accounting.reserve_snapshot_capture("snapshot", identity, 10, 100).unwrap();
        assert!(accounting
            .commit_reservation("snapshot", "wrong-kind", 1, StorageEntryKind::RetainedWorkingFile { watched: true },)
            .is_err());
        assert_eq!(accounting.usage().outstanding_reservations, 10);
        accounting.release_reservation("snapshot").unwrap();
    }

    #[test]
    fn confirm_terminal_failure_clears_uncertainty_and_keeps_snapshot_exportable() {
        let mut target = session("/docs/revoked.docx");
        target.begin_capture("capture-1", 1).unwrap();
        let snap = snapshot(1, b"edited");
        target.complete_capture(snap.clone(), 1).unwrap();
        target
            .begin_publication(PublicationAttempt::new("save-1", "destination-revision-1", 2).unwrap())
            .unwrap();
        target.mark_publication_uncertain("save-1", 3).unwrap();

        target
            .confirm_terminal_failure("save-1", AttentionReason::WriteAccessRevoked, 4)
            .unwrap();
        assert!(target.uncertain_save.is_none());
        assert_eq!(
            target.attention.as_ref().map(|attention| &attention.reason),
            Some(&AttentionReason::WriteAccessRevoked)
        );
        assert!(matches!(target.queue.entries()[0].delivery, SnapshotDeliveryState::NeverSent));
        target.validate().unwrap();
    }

    #[test]
    fn confirm_attached_grant_authorization_clears_only_auth_recovery_attention() {
        let mut auth_blocked = session("/docs/auth.docx");
        auth_blocked.attention = Some(AttentionState {
            reason: AttentionReason::AuthorizationRecoveryRequired,
            snapshot_id: None,
            detected_at_epoch_seconds: 1,
        });
        auth_blocked.sync_phase = SyncPhase::NeedsAttention;

        assert_eq!(
            auth_blocked.confirm_attached_grant_authorization("server-scope-1", 2, 10).unwrap(),
            StateTransitionResult::Changed
        );
        assert!(auth_blocked.attention.is_none());
        assert_eq!(auth_blocked.sync_phase, SyncPhase::Idle);
        auth_blocked.validate().unwrap();

        let mut conflict = session("/docs/conflict.docx");
        conflict.attention = Some(AttentionState {
            reason: AttentionReason::ContentConflict,
            snapshot_id: None,
            detected_at_epoch_seconds: 1,
        });
        conflict.sync_phase = SyncPhase::NeedsAttention;
        conflict.confirm_attached_grant_authorization("server-scope-1", 1, 10).unwrap();
        assert_eq!(
            conflict.attention.as_ref().map(|attention| &attention.reason),
            Some(&AttentionReason::ContentConflict)
        );
    }

    #[test]
    fn missing_working_file_removal_and_deferred_grant_revocation_preserve_invariants() {
        let mut target = session("/docs/missing.docx");
        target.attention = Some(AttentionState {
            reason: AttentionReason::WorkingFileMissing,
            snapshot_id: None,
            detected_at_epoch_seconds: 1,
        });
        target.sync_phase = SyncPhase::NeedsAttention;

        // Watching session cannot be retired.
        assert_ne!(target.missing_working_file_removal_eligibility(true), RemovalEligibility::Eligible);

        target.stop_watching().unwrap();
        // Must confirm the working file is still absent.
        assert_ne!(target.missing_working_file_removal_eligibility(false), RemovalEligibility::Eligible);
        assert_eq!(target.missing_working_file_removal_eligibility(true), RemovalEligibility::Eligible);

        // Simulate offline server revocation: grant blob stays protected until retry succeeds.
        target.mark_removed_missing_working_file(true, false, 20).unwrap();
        assert!(matches!(target.lifecycle, TargetLifecycle::Removed { .. }));
        assert!(target.pending_grant_revocation);
        assert!(!target.grant.is_revoked());
        target.validate().unwrap();

        // Once server revocation succeeds later, the DPAPI blob is wiped.
        target.complete_pending_grant_revocation(30);
        assert!(!target.pending_grant_revocation);
        assert!(target.grant.is_revoked());
        assert!(target.grant.envelope().protected_bytes().is_empty());
        target.validate().unwrap();
    }

    #[test]
    fn confirm_save_as_copy_retains_snapshot_works_when_stopped_and_records_proof() {
        let mut target = session("/docs/conflict.docx");
        let original_baseline = target.baseline_digest.clone();
        target.begin_capture("capture-1", 1).unwrap();
        let snap = snapshot(1, b"conflict edit");
        target.complete_capture(snap.clone(), 1).unwrap();
        target.attention = Some(AttentionState {
            reason: AttentionReason::ContentConflict,
            snapshot_id: Some(snap.snapshot_id.clone()),
            detected_at_epoch_seconds: 2,
        });
        target.stop_watching().unwrap();
        target
            .begin_publication(PublicationAttempt::new_save_as_copy("copy-save-1", "destination-revision-1", 3).unwrap())
            .unwrap();
        target.mark_publication_uncertain("copy-save-1", 4).unwrap();

        let confirmed = target
            .confirm_save_as_copy_at("copy-save-1", Some("docs/conflict (conflict copy).docx".to_string()), 5)
            .unwrap();
        assert_eq!(confirmed.snapshot_id, snap.snapshot_id);
        assert!(target.uncertain_save.is_none());
        assert_eq!(target.baseline_digest, original_baseline);
        assert_eq!(target.confirmed_conflict_copy_digest.as_ref(), Some(&snap.content_digest));
        assert_eq!(
            target.confirmed_conflict_copy_path.as_deref(),
            Some("docs/conflict (conflict copy).docx")
        );
        // Snapshot stays queued as NeverSent so Download edited copy and Discard local edits keep working
        // and the worker does not re-capture the unchanged conflicted file.
        assert_eq!(target.queue.entries().len(), 1);
        assert_eq!(target.queue.entries()[0].snapshot.snapshot_id, snap.snapshot_id);
        assert!(matches!(target.queue.entries()[0].delivery, SnapshotDeliveryState::NeverSent));
        assert!(target.pending_snapshot_cleanup.is_empty());

        // Because the exact local digest was confirmed in an SMB conflict copy,
        // Discard local edits succeeds without requiring extra uncopied-edit confirmation.
        let check = RemovalCheck {
            working_file: Some(WorkingFileObservation {
                content_digest: snap.content_digest.clone(),
                byte_length: snap.byte_length,
                observed_at_epoch_seconds: 6,
            }),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        assert!(target.has_confirmed_conflict_copy_for(&snap.content_digest));
        let cleanup = target.mark_discarded(&check, false, 6).unwrap();
        assert_eq!(cleanup.len(), 1);
        assert!(target.grant.is_revoked());
        target.validate().unwrap();
    }

    #[test]
    fn resume_after_failed_local_only_receipt_clears_retired_entry_without_advancing_baseline() {
        let mut target = session("/docs/local-failed.docx");
        let original_baseline = target.baseline_digest.clone();
        target.begin_capture("capture-1", 1).unwrap();
        target.complete_capture(snapshot(1, b"edited"), 1).unwrap();
        target
            .begin_publication(PublicationAttempt::new("save-failed", "destination-revision-1", 2).unwrap())
            .unwrap();
        target.mark_publication_uncertain("save-failed", 3).unwrap();
        target.stop_watching().unwrap();
        target.keep_uncertain_copy_local_only("save-failed", 4).unwrap();
        target
            .record_local_only_receipt("save-failed", LocalOnlyReceiptOutcome::Failed, 5)
            .unwrap();

        target
            .resume_watching(ResumeWatchingRequest {
                local_observation: observation(&target),
                proof: ResumeWatchingProof::OldPublicationCanNoLongerTakeEffect,
            })
            .unwrap();
        assert!(target.local_only_pause.is_none());
        assert!(target.queue.is_empty());
        assert_eq!(target.baseline_digest, original_baseline);
        assert_eq!(target.pending_snapshot_cleanup.len(), 1);
        target.validate().unwrap();
        target.stop_watching().unwrap();
        target.validate().unwrap();
    }

    #[test]
    fn capture_only_attention_does_not_block_publication_and_terminal_attention_supports_retirement() {
        assert!(!AttentionReason::StorageBudgetUnavailable.blocks_publication());
        assert!(!AttentionReason::StorageFreeSpaceUnavailable.blocks_publication());
        assert!(!AttentionReason::WorkingFileMissing.blocks_publication());
        assert!(!AttentionReason::WorkingFileUnreadable.blocks_publication());
        assert!(AttentionReason::ContentConflict.blocks_publication());
        assert!(AttentionReason::WriteAccessRevoked.blocks_publication());
        assert!(AttentionReason::DestinationRevisionChanged.blocks_publication());

        // Stopped DestinationRevisionChanged with clean working copy can be removed cleanly.
        let mut clean = session("/docs/moved-clean.docx");
        clean.attention = Some(AttentionState {
            reason: AttentionReason::DestinationRevisionChanged,
            snapshot_id: None,
            detected_at_epoch_seconds: 2,
        });
        clean.sync_phase = SyncPhase::NeedsAttention;
        clean.stop_watching().unwrap();
        let clean_check = RemovalCheck {
            working_file: Some(observation(&clean)),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        assert_eq!(clean.removal_eligibility(&clean_check), RemovalEligibility::Eligible);
        clean.mark_removed(&clean_check, RemovalReason::UserRequested, 3).unwrap();
        clean.validate().unwrap();

        // Stopped WriteAccessRevoked with a queued edit requires explicit confirmation to discard.
        let mut edited = session("/docs/revoked-edited.docx");
        edited.begin_capture("capture-1", 1).unwrap();
        let snap = snapshot(1, b"unsynced local edit");
        edited.complete_capture(snap.clone(), 1).unwrap();
        edited.attention = Some(AttentionState {
            reason: AttentionReason::WriteAccessRevoked,
            snapshot_id: Some(snap.snapshot_id.clone()),
            detected_at_epoch_seconds: 2,
        });
        edited.sync_phase = SyncPhase::NeedsAttention;
        edited.stop_watching().unwrap();
        let edit_check = RemovalCheck {
            working_file: Some(WorkingFileObservation {
                content_digest: snap.content_digest.clone(),
                byte_length: snap.byte_length,
                observed_at_epoch_seconds: 3,
            }),
            file_identity_verified: true,
            app_in_use: Some(false),
        };
        assert!(matches!(edited.removal_eligibility(&edit_check), RemovalEligibility::Blocked(_)));
        let review = edited.discard_review(&edit_check).expect("discard review available");
        assert!(!review.conflict_copy_confirmed);
        assert!(edited.mark_discarded(&edit_check, false, 4).is_err());
        let cleanup = edited.mark_discarded(&edit_check, true, 4).unwrap();
        assert_eq!(cleanup.len(), 1);
        assert!(edited.grant.is_revoked());
        edited.validate().unwrap();
    }
}
