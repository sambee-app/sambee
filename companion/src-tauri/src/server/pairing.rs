//! Pairing protocol — Bluetooth-style numeric comparison.
//!
//! Establishes a shared secret between the Sambee frontend and the companion
//! via a one-time user-confirmed exchange. The secret is stored in the OS
//! keychain and used to authenticate all subsequent API requests.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use log::{info, warn};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use super::{DownloadIntent, TransferWsTicket};

#[derive(Clone, Copy)]
pub enum VerifiedOriginRecordReason {
    PairingCompleted,
    RecoveredFromAuthenticatedRequest,
}

/// Keyring service name for storing pairing secrets.
const KEYRING_SERVICE: &str = "sambee-companion";

/// Reserved keyring account used to persist the list of paired origins.
const KEYRING_PAIRED_ORIGINS_ACCOUNT: &str = "__paired_origins__";
const KEYRING_SETTINGS_AUTHORITY_ACCOUNT: &str = "__settings_authority__";
pub const SETTINGS_STATUS_CHANGED_EVENT: &str = "settings-status-changed";

/// Select the most recently paired remaining origin, excluding removed.
fn fallback_authority<'a>(paired_origins: &'a [String], removed: Option<&str>) -> Option<&'a str> {
    paired_origins
        .iter()
        .rev()
        .find(|origin| removed.is_none_or(|removed| origin.as_str() != removed))
        .map(String::as_str)
}

#[derive(Default)]
pub struct SettingsAuthority {
    pub origin: Option<String>,
    pub generation: u64,
}

/// Maximum age of a pending pairing before it expires.
const PAIRING_TIMEOUT: Duration = Duration::from_secs(120);

/// Short global cooldown between pairing-window creations.
const PAIRING_WINDOW_COOLDOWN: Duration = Duration::from_secs(5);

/// Allow only one pending pairing at a time so arbitrary sites cannot fan out
/// native approval windows concurrently.
const MAX_PENDING_PAIRINGS: usize = 1;

#[derive(Debug, thiserror::Error)]
pub enum PairingInitiateError {
    #[error("{0}")]
    Validation(String),

    #[error("{0}")]
    RateLimited(String),
}

/// Tracks in-flight pairing attempts and completed pairings.
#[allow(dead_code)]
pub struct PairingState {
    /// Pending pairings awaiting confirmation.
    pending: Mutex<HashMap<String, PendingPairing>>,
    /// Timestamp of the last pairing-window creation.
    last_initiated_at: Mutex<Option<Instant>>,
    /// Serializes paired-origin and settings-authority updates.
    origin_updates: Mutex<()>,
    /// Origins that have completed pairing (cached from keychain).
    paired_origins: Mutex<Vec<String>>,
    authority: Mutex<SettingsAuthority>,
    pub(crate) download_intents: Mutex<HashMap<String, DownloadIntent>>,
    pub(crate) transfer_ws_tickets: Mutex<HashMap<String, TransferWsTicket>>,

    pairing_window_cooldown: Duration,
    max_pending_pairings: usize,
    #[cfg(test)]
    test_keychain: Option<Mutex<HashMap<String, String>>>,
}

/// A pairing attempt in progress.
#[allow(dead_code)]
struct PendingPairing {
    /// The browser's nonce.
    nonce_browser: Vec<u8>,
    /// The companion's nonce.
    nonce_companion: Vec<u8>,
    /// When this pairing was initiated.
    created_at: Instant,
    /// The origin that initiated the pairing (from HTTP Origin header).
    origin: String,
    /// Whether the companion side has been confirmed by the user.
    companion_confirmed: bool,
}

#[allow(dead_code)]
impl PairingState {
    pub fn settings_authority(&self) -> Result<MutexGuard<'_, SettingsAuthority>, String> {
        self.authority
            .lock()
            .map_err(|_| "Settings authority is unavailable. Restart the Companion.".to_owned())
    }

    fn set_settings_authority(&self, origin: Option<&str>) -> Result<(), String> {
        let mut authority = self.settings_authority()?;
        let serialized = serde_json::to_string(&origin).map_err(|error| format!("Settings authority cannot be encoded: {error}"))?;
        self.write_keychain(KEYRING_SETTINGS_AUTHORITY_ACCOUNT, &serialized)
            .map_err(|error| format!("Settings authority cannot be stored. Check the keychain: {error}"))?;
        authority.origin = origin.map(str::to_owned);
        authority.generation = authority.generation.wrapping_add(1);
        Ok(())
    }

    pub fn migrate_settings_authority(&self, legacy_origin: Option<&str>) -> Result<(), String> {
        let _origin_updates = self
            .origin_updates
            .lock()
            .map_err(|_| "Pairing state is unavailable. Restart the Companion.".to_owned())?;
        match self.read_keychain(KEYRING_SETTINGS_AUTHORITY_ACCOUNT) {
            Ok(value) => {
                let origin: Option<String> = serde_json::from_str(&value)
                    .map_err(|error| format!("Settings authority is invalid. Pair the intended server again: {error}"))?;
                let origins = self.get_paired_origins();
                let selected = origin
                    .as_deref()
                    .filter(|origin| origins.iter().any(|paired| paired == origin))
                    .and_then(|origin| origins.iter().find(|paired| paired.as_str() == origin).map(String::as_str))
                    .or_else(|| fallback_authority(&origins, None));
                self.set_settings_authority(selected)
            }
            Err(keyring::Error::NoEntry) => {
                let origins = self.get_paired_origins();
                let selected = legacy_origin
                    .filter(|origin| origins.iter().any(|paired| paired == origin))
                    .or_else(|| fallback_authority(&origins, None));
                self.set_settings_authority(selected)
            }
            Err(error) => Err(format!("Settings authority cannot be read. Unlock the keychain: {error}")),
        }
    }

    pub fn new() -> Self {
        Self {
            pending: Mutex::new(HashMap::new()),
            last_initiated_at: Mutex::new(None),
            origin_updates: Mutex::new(()),
            paired_origins: Mutex::new(Vec::new()),
            authority: Mutex::new(SettingsAuthority::default()),
            download_intents: Mutex::new(HashMap::new()),
            transfer_ws_tickets: Mutex::new(HashMap::new()),
            pairing_window_cooldown: PAIRING_WINDOW_COOLDOWN,
            max_pending_pairings: MAX_PENDING_PAIRINGS,
            #[cfg(test)]
            test_keychain: None,
        }
    }

    #[cfg(test)]
    pub(crate) fn new_with_memory_keychain() -> Self {
        let mut state = Self::new();
        state.test_keychain = Some(Mutex::new(HashMap::new()));
        state
    }

    #[cfg(test)]
    pub(crate) fn set_test_authority(&self, origin: Option<&str>) {
        if let Some(origin) = origin {
            let mut origins = self.paired_origins.lock().unwrap();
            if !origins.iter().any(|paired| paired == origin) {
                origins.push(origin.to_owned());
            }
        }
        let mut authority = self.settings_authority().unwrap();
        authority.origin = origin.map(str::to_owned);
        authority.generation += 1;
    }

    #[cfg(test)]
    pub(crate) fn set_test_secret(&self, origin: &str, secret: &str) {
        assert!(self.test_keychain.is_some(), "test pairing state should use the memory keychain");
        self.store_secret(origin, secret).unwrap();
        let mut paired = self.paired_origins.lock().expect("paired origins should be available");
        if !paired.iter().any(|existing| existing == origin) {
            paired.push(origin.to_string());
        }
    }

    #[cfg(test)]
    fn new_with_limits(pairing_window_cooldown: Duration, max_pending_pairings: usize) -> Self {
        Self {
            pairing_window_cooldown,
            max_pending_pairings,
            ..Self::new_with_memory_keychain()
        }
    }

    /// Check if any origin is currently paired.
    pub fn has_any_pairing(&self) -> bool {
        let origins = self.paired_origins.lock().unwrap();
        !origins.is_empty()
    }

    /// Check if a specific origin is paired.
    pub fn is_origin_paired(&self, origin: &str) -> bool {
        let origins = self.paired_origins.lock().unwrap();
        origins.contains(&origin.to_string())
    }

    /// Return all currently paired origins.
    pub fn get_paired_origins(&self) -> Vec<String> {
        let origins = self.paired_origins.lock().unwrap();
        origins.clone()
    }

    /// Record an origin that has proven it holds a valid pairing secret.
    pub fn record_verified_origin(&self, origin: &str, reason: VerifiedOriginRecordReason) {
        let _origin_updates = match self.origin_updates.lock() {
            Ok(guard) => guard,
            Err(error) => {
                warn!("Failed to record verified origin {origin}: pairing state is unavailable: {error}");
                return;
            }
        };
        self.record_verified_origin_locked(origin, reason);
    }

    fn record_verified_origin_locked(&self, origin: &str, reason: VerifiedOriginRecordReason) {
        if matches!(reason, VerifiedOriginRecordReason::RecoveredFromAuthenticatedRequest) && self.get_secret_for_origin(origin).is_none() {
            warn!("Skipped recovery of paired origin {origin}: its pairing secret is no longer available");
            return;
        }

        let mut origins = self.paired_origins.lock().unwrap();
        if let Some(index) = origins.iter().position(|entry| entry == origin) {
            if matches!(reason, VerifiedOriginRecordReason::PairingCompleted) {
                origins.remove(index);
                origins.push(origin.to_string());
                if let Err(e) = self.store_origins(&origins) {
                    warn!("Failed to persist paired origins list after auth for {origin}: {e}");
                }
            }
            return;
        }

        origins.push(origin.to_string());
        if let Err(e) = self.store_origins(&origins) {
            warn!("Failed to persist paired origins list after auth for {origin}: {e}");
        }

        match reason {
            VerifiedOriginRecordReason::PairingCompleted => {
                info!("Recorded paired origin during pairing completion: {origin}");
            }
            VerifiedOriginRecordReason::RecoveredFromAuthenticatedRequest => {
                info!("Recovered paired origin from successful authenticated request: {origin}");
            }
        }
    }

    /// Start a new pairing: store the browser nonce, generate companion nonce,
    /// return the pairing ID and companion nonce.
    pub fn initiate(&self, nonce_browser_hex: &str, origin: &str) -> Result<(String, String, String), PairingInitiateError> {
        let nonce_browser = hex::decode(nonce_browser_hex)
            .map_err(|_| PairingInitiateError::Validation("Invalid hex encoding for nonce_browser".to_string()))?;

        if nonce_browser.len() != 32 {
            return Err(PairingInitiateError::Validation(
                "nonce_browser must be 32 bytes (64 hex chars)".to_string(),
            ));
        }

        // Clean up expired pairings before applying guardrails.
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, p| p.created_at.elapsed() < PAIRING_TIMEOUT);

        if pending.values().any(|pairing| pairing.origin == origin) {
            return Err(PairingInitiateError::RateLimited(
                "A pairing request for this origin is already waiting for approval".to_string(),
            ));
        }

        if pending.len() >= self.max_pending_pairings {
            return Err(PairingInitiateError::RateLimited(
                "Another pairing request is already waiting for approval".to_string(),
            ));
        }

        let mut last_initiated_at = self.last_initiated_at.lock().unwrap();
        if let Some(last_request_at) = *last_initiated_at {
            let elapsed = last_request_at.elapsed();
            if elapsed < self.pairing_window_cooldown {
                let retry_after_seconds = (self.pairing_window_cooldown - elapsed).as_secs().max(1);
                return Err(PairingInitiateError::RateLimited(format!(
                    "Pairing was requested too recently. Try again in {retry_after_seconds} second(s)"
                )));
            }
        }

        // Generate companion nonce (32 random bytes)
        let nonce_companion: Vec<u8> = (0..32).map(|_| rand_byte()).collect();
        let nonce_companion_hex = hex::encode(&nonce_companion);

        // Compute pairing code: SHA-256(nonce_browser || nonce_companion), first 6 hex chars uppercased
        let code = compute_pairing_code(&nonce_browser, &nonce_companion);

        let pairing_id = Uuid::new_v4().to_string();

        pending.insert(
            pairing_id.clone(),
            PendingPairing {
                nonce_browser,
                nonce_companion,
                created_at: Instant::now(),
                origin: origin.to_string(),
                companion_confirmed: false,
            },
        );
        *last_initiated_at = Some(Instant::now());

        info!("Pairing initiated: id={pairing_id}, origin={origin}, code={code}");

        Ok((pairing_id, nonce_companion_hex, code))
    }

    /// Check whether an origin currently has a non-expired pending pairing.
    pub fn has_pending_pairing_for_origin(&self, origin: &str) -> bool {
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, p| p.created_at.elapsed() < PAIRING_TIMEOUT);
        pending.values().any(|pairing| pairing.origin == origin)
    }

    /// Mark the companion side of a pairing as confirmed by the user.
    pub fn companion_confirm(&self, pairing_id: &str) -> Result<(), String> {
        let mut pending = self.pending.lock().unwrap();
        let pairing = pending
            .get_mut(pairing_id)
            .ok_or_else(|| "Unknown or expired pairing".to_string())?;

        if pairing.created_at.elapsed() >= PAIRING_TIMEOUT {
            pending.remove(pairing_id);
            return Err("Pairing has expired".to_string());
        }

        pairing.companion_confirmed = true;
        info!("Pairing companion-confirmed: id={pairing_id}");
        Ok(())
    }

    /// Mark the companion side of a pairing as rejected by the user.
    pub fn companion_reject(&self, pairing_id: &str) {
        let mut pending = self.pending.lock().unwrap();
        pending.remove(pairing_id);
        info!("Pairing companion-rejected: id={pairing_id}");
    }

    /// Cancel a pending pairing from the browser side, scoped to the initiating origin.
    pub fn cancel(&self, pairing_id: &str, origin: &str) -> Result<(), String> {
        let mut pending = self.pending.lock().unwrap();
        pending.retain(|_, p| p.created_at.elapsed() < PAIRING_TIMEOUT);

        let pairing = pending.get(pairing_id).ok_or_else(|| "Unknown or expired pairing".to_string())?;

        if pairing.origin != origin {
            return Err("Pairing does not belong to this origin".to_string());
        }

        pending.remove(pairing_id);
        info!("Pairing browser-cancelled: id={pairing_id}, origin={origin}");
        Ok(())
    }

    /// Complete the pairing: verify the companion confirmed, generate shared secret,
    /// store it in the keychain, and return it to the browser.
    pub fn confirm(&self, pairing_id: &str, origin: &str) -> Result<String, String> {
        let mut pending = self.pending.lock().unwrap();

        let pairing = pending.get(pairing_id).ok_or_else(|| "Unknown or expired pairing".to_string())?;

        if pairing.origin != origin {
            return Err("Pairing does not belong to this origin".to_string());
        }

        let pairing = pending.remove(pairing_id).ok_or_else(|| "Unknown or expired pairing".to_string())?;

        if pairing.created_at.elapsed() >= PAIRING_TIMEOUT {
            return Err("Pairing has expired".to_string());
        }

        if !pairing.companion_confirmed {
            // Put it back — the frontend confirmed but the companion hasn't yet
            let id = pairing_id.to_string();
            pending.insert(id, pairing);
            return Err("Waiting for companion confirmation".to_string());
        }

        drop(pending); // Release lock before keychain operations
        let _origin_updates = self
            .origin_updates
            .lock()
            .map_err(|_| "Pairing state is unavailable. Restart the Companion.".to_owned())?;

        // Generate shared secret
        let secret_bytes: Vec<u8> = (0..32).map(|_| rand_byte()).collect();
        let secret_hex = hex::encode(&secret_bytes);

        // Store in OS keychain
        if let Err(e) = self.store_secret(&pairing.origin, &secret_hex) {
            warn!("Failed to store secret in keychain: {e}");
            return Err(format!("Failed to store pairing secret: {e}"));
        }

        // Add to cached paired origins
        self.record_verified_origin_locked(&pairing.origin, VerifiedOriginRecordReason::PairingCompleted);

        self.set_settings_authority(Some(&pairing.origin))?;

        info!("Pairing completed: origin={}", pairing.origin);
        Ok(secret_hex)
    }

    /// Load paired origins from the keychain on startup.
    pub fn load_from_keychain(&self) -> Result<(), String> {
        let stored_origins: Vec<String> = match self.read_keychain(KEYRING_PAIRED_ORIGINS_ACCOUNT) {
            Ok(value) => serde_json::from_str(&value)
                .map_err(|error| format!("The paired origins list cannot be decoded. Check the keychain: {error}"))?,
            Err(keyring::Error::NoEntry) => Vec::new(),
            Err(error) => {
                return Err(format!(
                    "The paired origins list cannot be read. Unlock the keychain and restart Companion: {error}"
                ));
            }
        };

        let mut verified_origins = Vec::new();
        for origin in &stored_origins {
            match self.read_keychain(origin) {
                Ok(_) => verified_origins.push(origin.clone()),
                Err(keyring::Error::NoEntry) => warn!("Skipping paired origin whose secret is missing from the keychain"),
                Err(error) => {
                    return Err(format!(
                        "A pairing secret cannot be read. Unlock the keychain and restart Companion: {error}"
                    ));
                }
            }
        }

        if verified_origins.len() != stored_origins.len() {
            self.store_origins(&verified_origins)?;
        }

        info!("Pairing state initialized with {} paired origin(s)", verified_origins.len());
        *self
            .paired_origins
            .lock()
            .map_err(|_| "Pairing state is unavailable. Restart Companion.")? = verified_origins;
        Ok(())
    }

    /// Retrieve the stored secret for an origin from the keychain.
    pub fn get_secret_for_origin(&self, origin: &str) -> Option<String> {
        self.read_keychain(origin).ok()
    }

    fn store_secret(&self, origin: &str, secret: &str) -> Result<(), String> {
        self.write_keychain(origin, secret)
            .map_err(|error| format!("The pairing secret cannot be stored. Check the keychain: {error}"))
    }

    fn store_origins(&self, origins: &[String]) -> Result<(), String> {
        let serialized = serde_json::to_string(origins).map_err(|error| format!("Failed to serialize paired origins: {error}"))?;
        self.write_keychain(KEYRING_PAIRED_ORIGINS_ACCOUNT, &serialized)
            .map_err(|error| format!("The paired origins list cannot be stored. Check the keychain: {error}"))
    }

    fn read_keychain(&self, account: &str) -> keyring::Result<String> {
        #[cfg(test)]
        if let Some(values) = &self.test_keychain {
            return values
                .lock()
                .expect("test keychain")
                .get(account)
                .cloned()
                .ok_or(keyring::Error::NoEntry);
        }
        keychain_entry(KEYRING_SERVICE, account)?.get_password()
    }

    fn write_keychain(&self, account: &str, value: &str) -> keyring::Result<()> {
        #[cfg(test)]
        if let Some(values) = &self.test_keychain {
            values.lock().expect("test keychain").insert(account.to_owned(), value.to_owned());
            return Ok(());
        }
        keychain_entry(KEYRING_SERVICE, account)?.set_password(value)
    }

    fn delete_secret(&self, origin: &str) -> Result<(), String> {
        #[cfg(test)]
        if let Some(values) = &self.test_keychain {
            values.lock().expect("test keychain").remove(origin);
            return Ok(());
        }
        keychain_entry(KEYRING_SERVICE, origin)
            .and_then(|entry| entry.delete_credential())
            .map_err(|error| format!("The pairing secret cannot be removed. Check the keychain: {error}"))
    }

    /// Get a pending pairing by ID (for the companion UI to display the code).
    pub fn get_pending_code(&self, pairing_id: &str) -> Option<String> {
        let pending = self.pending.lock().unwrap();
        pending
            .get(pairing_id)
            .map(|p| compute_pairing_code(&p.nonce_browser, &p.nonce_companion))
    }

    /// Get all pending pairing IDs and their origins (for the companion UI).
    pub fn get_pending_pairings(&self) -> Vec<(String, String, String)> {
        let pending = self.pending.lock().unwrap();
        pending
            .iter()
            .filter(|(_, p)| p.created_at.elapsed() < PAIRING_TIMEOUT && !p.companion_confirmed)
            .map(|(id, p)| {
                let code = compute_pairing_code(&p.nonce_browser, &p.nonce_companion);
                (id.clone(), p.origin.clone(), code)
            })
            .collect()
    }

    /// Get the initiating origin for a pending pairing ID.
    pub fn get_pending_origin(&self, pairing_id: &str) -> Option<String> {
        let pending = self.pending.lock().unwrap();
        pending
            .get(pairing_id)
            .filter(|pairing| pairing.created_at.elapsed() < PAIRING_TIMEOUT)
            .map(|pairing| pairing.origin.clone())
    }

    /// Remove pairing for a specific origin.
    pub fn unpair(&self, origin: &str) -> Result<(), String> {
        self.unpair_with(origin, |origins| self.store_origins(origins), |origin| self.delete_secret(origin))
    }

    fn unpair_with(
        &self,
        origin: &str,
        store_origins: impl FnOnce(&[String]) -> Result<(), String>,
        delete_secret: impl FnOnce(&str) -> Result<(), String>,
    ) -> Result<(), String> {
        let _origin_updates = self
            .origin_updates
            .lock()
            .map_err(|_| "Pairing state is unavailable. Restart the Companion.".to_owned())?;
        let origins = self.get_paired_origins();
        let mut remaining = origins.clone();
        remaining.retain(|paired| paired != origin);

        let authority = self.settings_authority()?;
        if authority.origin.as_deref() == Some(origin) {
            drop(authority);
            self.set_settings_authority(fallback_authority(&remaining, None))?;
        } else if !origins.iter().any(|paired| paired == origin) {
            return Ok(());
        }

        if let Err(e) = store_origins(&remaining) {
            warn!("Failed to persist paired origins list after unpair: {e}");
        }

        if let Err(e) = delete_secret(origin) {
            warn!("Failed to remove secret from keychain for {origin}: {e}");
        }

        let mut cached_origins = self.paired_origins.lock().unwrap();
        *cached_origins = remaining;
        drop(cached_origins);
        self.download_intents.lock().unwrap().retain(|_, intent| intent.origin != origin);
        self.transfer_ws_tickets.lock().unwrap().retain(|_, ticket| ticket.origin != origin);

        info!("Unpaired origin: {origin}");
        Ok(())
    }

    #[cfg(test)]
    pub(crate) fn unpair_for_test(&self, origin: &str) -> Result<(), String> {
        // Changing the authority requires keychain access.
        assert_ne!(self.settings_authority()?.origin.as_deref(), Some(origin));
        self.unpair_with(origin, |_| Ok(()), |_| Ok(()))
    }
}

/// Compute the 6-character pairing code from both nonces.
fn compute_pairing_code(nonce_browser: &[u8], nonce_companion: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(nonce_browser);
    hasher.update(nonce_companion);
    let hash = hasher.finalize();
    hex::encode(&hash[..3]).to_uppercase()
}

// ─── Keychain operations ─────────────────────────────────────────────────────

fn keychain_entry(service: &str, account: &str) -> keyring::Result<keyring_core::Entry> {
    #[cfg(target_os = "linux")]
    {
        // Match the target attribute that keyring v3 wrote to the default collection.
        let store: std::sync::Arc<keyring_core::CredentialStore> = zbus_secret_service_keyring_store::Store::new()?;
        keyring_core::Entry::new_in_store_with_modifiers(&store, service, account, &HashMap::from([("target", "default")]))
    }
    #[cfg(not(target_os = "linux"))]
    {
        keyring::Entry::new(service, account).map(|entry| entry.inner)
    }
}

/// Generate a single random byte using a simple entropy source.
///
/// Uses `uuid::Uuid::new_v4()` as a source of randomness since we already
/// depend on the `uuid` crate. For security-critical randomness in production,
/// consider the `getrandom` crate directly.
fn rand_byte() -> u8 {
    // Use the first byte of a v4 UUID as a random byte source
    Uuid::new_v4().as_bytes()[0]
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Barrier};
    use std::thread::sleep;

    use super::*;

    const NONCE_A: &str = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
    const NONCE_B: &str = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100";
    const NONCE_C: &str = "1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";

    #[test]
    fn rejects_second_pending_pairing_for_same_origin() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);

        pairing.initiate(NONCE_A, "https://sambee.example").unwrap();

        let err = pairing.initiate(NONCE_B, "https://sambee.example").unwrap_err();
        assert!(matches!(err, PairingInitiateError::RateLimited(_)));
        assert!(err.to_string().contains("already waiting for approval"));
    }

    #[test]
    fn rejects_new_pairing_while_another_origin_is_pending() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);

        pairing.initiate(NONCE_A, "https://sambee.example").unwrap();

        let err = pairing.initiate(NONCE_B, "https://other.example").unwrap_err();
        assert!(matches!(err, PairingInitiateError::RateLimited(_)));
        assert!(err.to_string().contains("Another pairing request"));
    }

    #[test]
    fn enforces_short_cooldown_between_pairing_windows() {
        let pairing = PairingState::new_with_limits(Duration::from_millis(50), 1);

        let (pairing_id, _, _) = pairing.initiate(NONCE_A, "https://sambee.example").unwrap();
        pairing.cancel(&pairing_id, "https://sambee.example").unwrap();

        let err = pairing.initiate(NONCE_B, "https://sambee.example").unwrap_err();
        assert!(matches!(err, PairingInitiateError::RateLimited(_)));
        assert!(err.to_string().contains("too recently"));

        sleep(Duration::from_millis(60));

        let result = pairing.initiate(NONCE_C, "https://sambee.example");
        assert!(result.is_ok());
    }

    #[test]
    fn returns_origin_for_pending_pairing_id() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);

        let (pairing_id, _, _) = pairing.initiate(NONCE_A, "https://sambee.example").unwrap();

        assert_eq!(pairing.get_pending_origin(&pairing_id).as_deref(), Some("https://sambee.example"));
        assert!(pairing.get_pending_origin("missing-id").is_none());
    }

    #[test]
    fn rejects_confirm_for_different_origin() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);

        let (pairing_id, _, _) = pairing.initiate(NONCE_A, "https://sambee.example").unwrap();
        pairing.companion_confirm(&pairing_id).unwrap();

        let err = pairing.confirm(&pairing_id, "https://other.example").unwrap_err();
        assert!(err.contains("does not belong to this origin"));
        assert_eq!(pairing.get_pending_origin(&pairing_id).as_deref(), Some("https://sambee.example"));
    }

    #[test]
    fn unpair_removes_only_the_requested_origin() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);

        pairing.record_verified_origin("https://sambee.example", VerifiedOriginRecordReason::PairingCompleted);
        pairing.record_verified_origin("https://other.example", VerifiedOriginRecordReason::PairingCompleted);

        pairing.unpair("https://sambee.example").unwrap();

        assert_eq!(pairing.get_paired_origins(), vec!["https://other.example".to_string()]);
    }

    #[test]
    fn fallback_authority_selects_the_last_remaining_origin() {
        let origins = vec![
            "https://first.example".to_string(),
            "https://second.example".to_string(),
            "https://third.example".to_string(),
        ];
        assert_eq!(fallback_authority(&[], None), None);
        assert_eq!(
            fallback_authority(&origins, Some("https://third.example")),
            Some("https://second.example")
        );
        assert_eq!(
            fallback_authority(&origins, Some("https://first.example")),
            Some("https://third.example")
        );
    }

    #[test]
    fn repeated_pairing_moves_origin_to_the_end() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);
        pairing.record_verified_origin("https://first.example", VerifiedOriginRecordReason::PairingCompleted);
        pairing.record_verified_origin("https://second.example", VerifiedOriginRecordReason::PairingCompleted);
        pairing.record_verified_origin("https://first.example", VerifiedOriginRecordReason::PairingCompleted);

        assert_eq!(
            pairing.get_paired_origins(),
            vec!["https://second.example".to_string(), "https://first.example".to_string()]
        );
    }

    #[test]
    fn concurrent_pairing_and_unpairing_preserve_new_authority() {
        let pairing = Arc::new(PairingState::new_with_limits(Duration::ZERO, 1));
        let first = "https://first.example";
        let second = "https://second.example";
        let third = "https://third.example";
        pairing.record_verified_origin(first, VerifiedOriginRecordReason::PairingCompleted);
        pairing.record_verified_origin(second, VerifiedOriginRecordReason::PairingCompleted);
        pairing.set_test_authority(Some(second));

        let (pairing_id, _, _) = pairing.initiate(NONCE_C, third).unwrap();
        pairing.companion_confirm(&pairing_id).unwrap();

        let barrier = Arc::new(Barrier::new(3));
        let pairing_to_confirm = Arc::clone(&pairing);
        let confirm_barrier = Arc::clone(&barrier);
        let confirm = std::thread::spawn(move || {
            confirm_barrier.wait();
            pairing_to_confirm.confirm(&pairing_id, third).unwrap();
        });

        let pairing_to_unpair = Arc::clone(&pairing);
        let unpair_barrier = Arc::clone(&barrier);
        let unpair = std::thread::spawn(move || {
            unpair_barrier.wait();
            pairing_to_unpair.unpair(second).unwrap();
        });

        barrier.wait();
        confirm.join().unwrap();
        unpair.join().unwrap();

        assert_eq!(pairing.get_paired_origins(), vec![first.to_string(), third.to_string()]);
        assert_eq!(pairing.settings_authority().unwrap().origin.as_deref(), Some(third));

        pairing.record_verified_origin(second, VerifiedOriginRecordReason::RecoveredFromAuthenticatedRequest);
        assert_eq!(pairing.get_paired_origins(), vec![first.to_string(), third.to_string()]);
    }

    #[test]
    fn migration_repairs_missing_authority_from_most_recent_pairing() {
        let pairing = PairingState::new_with_limits(Duration::ZERO, 1);
        pairing.record_verified_origin("https://first.example", VerifiedOriginRecordReason::PairingCompleted);
        pairing.record_verified_origin("https://second.example", VerifiedOriginRecordReason::PairingCompleted);

        pairing.migrate_settings_authority(None).unwrap();

        assert_eq!(
            pairing.settings_authority().unwrap().origin.as_deref(),
            Some("https://second.example")
        );
    }

    #[test]
    fn startup_does_not_replace_an_unreadable_paired_origins_list() {
        let pairing = PairingState::new_with_memory_keychain();
        let invalid_list = "[\"https://first.example\"";
        pairing.write_keychain(KEYRING_PAIRED_ORIGINS_ACCOUNT, invalid_list).unwrap();

        assert!(pairing.load_from_keychain().unwrap_err().contains("cannot be decoded"));
        assert_eq!(pairing.read_keychain(KEYRING_PAIRED_ORIGINS_ACCOUNT).unwrap(), invalid_list);
    }

    #[cfg(windows)]
    #[test]
    fn windows_keychain_reads_updates_and_removes_v3_pairing_records() {
        use windows::core::{PCWSTR, PWSTR};
        use windows::Win32::Foundation::ERROR_NOT_FOUND;
        use windows::Win32::Security::Credentials::{CredDeleteW, CredWriteW, CREDENTIALW, CRED_PERSIST_ENTERPRISE, CRED_TYPE_GENERIC};

        struct TestCredential(Vec<u16>);

        impl Drop for TestCredential {
            fn drop(&mut self) {
                if let Err(error) = unsafe { CredDeleteW(PCWSTR(self.0.as_ptr()), CRED_TYPE_GENERIC, None) } {
                    if error.code() != ERROR_NOT_FOUND.to_hresult() {
                        warn!("Could not remove the Windows keychain test record: {error}");
                    }
                }
            }
        }

        let service = format!("{KEYRING_SERVICE}-compat-test-{}", Uuid::new_v4());
        let windows_password = |value: &str| -> Vec<u8> { value.encode_utf16().flat_map(u16::to_le_bytes).collect() };
        for (account, value) in [
            ("https://first.example", "fixture-pairing-secret"),
            (KEYRING_PAIRED_ORIGINS_ACCOUNT, "[\"https://first.example\"]"),
            (KEYRING_SETTINGS_AUTHORITY_ACCOUNT, "\"https://first.example\""),
        ] {
            // Seed the generic credential name and UTF-16LE blob written by keyring v3.
            let mut target: Vec<_> = format!("{account}.{service}").encode_utf16().chain([0]).collect();
            let mut username: Vec<_> = account.encode_utf16().chain([0]).collect();
            let mut blob = windows_password(value);
            let credential = CREDENTIALW {
                Type: CRED_TYPE_GENERIC,
                TargetName: PWSTR(target.as_mut_ptr()),
                UserName: PWSTR(username.as_mut_ptr()),
                CredentialBlobSize: blob.len().try_into().unwrap(),
                CredentialBlob: blob.as_mut_ptr(),
                Persist: CRED_PERSIST_ENTERPRISE,
                ..Default::default()
            };
            unsafe { CredWriteW(&credential, 0) }.expect("seed v3 credential for the current Windows user");
            let _cleanup = TestCredential(target);

            let entry = keychain_entry(&service, account).unwrap();
            assert_eq!(entry.get_password().unwrap(), value);
            let updated = format!("{value}\n");
            entry.set_password(&updated).unwrap();
            assert_eq!(entry.get_secret().unwrap(), windows_password(&updated));
            entry.delete_credential().unwrap();
            assert!(matches!(entry.get_password(), Err(keyring::Error::NoEntry)));
        }
    }
}
