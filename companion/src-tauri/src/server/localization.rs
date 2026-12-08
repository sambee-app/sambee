use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::{LazyLock, Mutex};

use log::{info, warn};
use tauri::{AppHandle, Manager};

use super::models::{CompanionLocalizationState, LocalizationSyncRequest};
use super::timestamp::UtcTimestamp;

const LOCALIZATION_STATE_FILE: &str = "browser-localization.json";
static REGIONAL_LOCALE_PATTERN: LazyLock<regex::Regex> = LazyLock::new(|| {
    regex::Regex::new(include_str!("../../../../shared/regional-locale-pattern.txt").trim()).expect("Valid regional locale pattern")
});

pub fn is_browser_default(value: &str) -> bool {
    value.eq_ignore_ascii_case("browser")
}

pub fn valid_regional_locale(value: &str) -> bool {
    const MAX_REGIONAL_LOCALE_LENGTH: usize = 128;
    if value.len() > MAX_REGIONAL_LOCALE_LENGTH || is_browser_default(value) {
        return false;
    }
    let Some(parts) = REGIONAL_LOCALE_PATTERN.captures(value) else {
        return false;
    };
    let mut variants = HashSet::new();
    let mut extensions = HashSet::new();
    parts[1].split('-').skip(1).all(|part| variants.insert(part.to_ascii_lowercase()))
        && parts[2]
            .split('-')
            .filter(|part| part.len() == 1)
            .all(|part| extensions.insert(part.to_ascii_lowercase()))
}

#[derive(Default)]
pub struct LocalizationState {
    current: Mutex<Option<CompanionLocalizationState>>,
}

impl LocalizationState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn load_from_disk(&self, app: &AppHandle) {
        let Some(path) = localization_state_path(app) else {
            return;
        };

        let loaded = match fs::read_to_string(&path) {
            Ok(content) => match serde_json::from_str::<CompanionLocalizationState>(&content) {
                Ok(state) if !is_browser_default(&state.language) && valid_regional_locale(&state.regional_locale) => Some(state),
                Ok(_) => {
                    info!(
                        "Ignoring obsolete browser localization in {}; waiting for a new settings receipt",
                        path.display()
                    );
                    if let Err(error) = fs::remove_file(&path) {
                        warn!("Could not remove obsolete browser localization from {}: {error}", path.display());
                    }
                    None
                }
                Err(err) => {
                    warn!("Failed to parse localization state from {}: {err}", path.display());
                    None
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(err) => {
                warn!("Failed to read localization state from {}: {err}", path.display());
                None
            }
        };

        if let Ok(mut current) = self.current.lock() {
            *current = loaded;
        }
    }

    pub fn get_current(&self) -> Option<CompanionLocalizationState> {
        self.current.lock().ok().and_then(|current| current.clone())
    }

    pub fn apply_managed_update(
        &self,
        app: &AppHandle,
        source_origin: &str,
        update: LocalizationSyncRequest,
    ) -> Result<(CompanionLocalizationState, bool), String> {
        let incoming = CompanionLocalizationState {
            language: update.language,
            regional_locale: update.regional_locale,
            updated_at: UtcTimestamp::parse(&update.updated_at)
                .map_err(|error| format!("Localization timestamp is invalid. Retry delivery: {error}"))?,
            source_origin: source_origin.to_owned(),
        };
        let mut current = self
            .current
            .lock()
            .map_err(|_| "Localization state is unavailable. Restart the Companion.".to_owned())?;
        persist_state(app, &incoming)?;
        *current = Some(incoming.clone());
        info!("Applied managed localization from {source_origin}");
        Ok((incoming, true))
    }
}

fn localization_state_path(app: &AppHandle) -> Option<PathBuf> {
    let path = app.path().app_data_dir().ok()?;
    Some(path.join(LOCALIZATION_STATE_FILE))
}

fn persist_state(app: &AppHandle, state: &CompanionLocalizationState) -> Result<(), String> {
    let path = localization_state_path(app).ok_or_else(|| "Failed to resolve app data directory".to_string())?;

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|err| format!("Failed to create localization state directory: {err}"))?;
    }

    let serialized = serde_json::to_string_pretty(state).map_err(|err| format!("Failed to serialize localization state: {err}"))?;
    let parent = path
        .parent()
        .ok_or_else(|| "Localization storage has no parent. Check application storage.".to_owned())?;
    let mut stage =
        tempfile::NamedTempFile::new_in(parent).map_err(|error| format!("Localization staging file cannot be created: {error}"))?;
    stage
        .write_all(serialized.as_bytes())
        .and_then(|_| stage.as_file().sync_all())
        .map_err(|error| format!("Localization cannot be written durably. Check application storage: {error}"))?;
    stage
        .persist(&path)
        .map_err(|error| format!("Localization cannot be selected. Check application storage: {error}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn saved_browser_localization_timestamp_keeps_its_json_format() {
        for timestamp in [
            "2026-03-22T10:05:00Z",
            "2026-03-22T10:05:00.100Z",
            "2026-03-22T10:05:00.123400Z",
            "1969-12-31T23:59:59.999999999Z",
            "2016-12-31T23:59:60.100Z",
            "+10000-01-01T00:00:00Z",
            "-0001-12-31T23:59:59.100Z",
        ] {
            let saved = serde_json::json!({
                "language": "en",
                "regional_locale": "en-GB",
                "updated_at": timestamp,
                "source_origin": "https://example.test"
            });
            let state: CompanionLocalizationState = serde_json::from_value(saved.clone()).unwrap();
            assert_eq!(serde_json::to_value(state).unwrap(), saved);
        }
    }

    fn build_state(language: &str, regional_locale: &str, updated_at: UtcTimestamp, source_origin: &str) -> CompanionLocalizationState {
        CompanionLocalizationState {
            language: language.to_string(),
            regional_locale: regional_locale.to_string(),
            updated_at,
            source_origin: source_origin.to_string(),
        }
    }

    #[test]
    fn newer_timestamp_wins() {
        let state = LocalizationState::new();
        let old = build_state(
            "en",
            "en-US",
            UtcTimestamp::parse("2026-03-22T10:00:00Z").unwrap(),
            "https://old.test",
        );
        let new = build_state(
            "en-XA",
            "en-GB",
            UtcTimestamp::parse("2026-03-22T10:05:00Z").unwrap(),
            "https://new.test",
        );

        *state.current.lock().unwrap() = Some(old);

        let current = state.current.lock().unwrap().clone().unwrap();
        assert_eq!(current.language, "en");

        {
            let mut slot = state.current.lock().unwrap();
            let existing = slot.as_ref().unwrap();
            assert!(existing.updated_at < new.updated_at);
            *slot = Some(new.clone());
        }

        assert_eq!(state.get_current(), Some(new));
    }

    #[test]
    fn older_timestamp_is_ignored() {
        let state = LocalizationState::new();
        let current = build_state(
            "en-XA",
            "ja-JP",
            UtcTimestamp::parse("2026-03-22T11:00:00Z").unwrap(),
            "https://current.test",
        );
        let stale = build_state(
            "en",
            "en-US",
            UtcTimestamp::parse("2026-03-22T10:00:00Z").unwrap(),
            "https://stale.test",
        );

        *state.current.lock().unwrap() = Some(current.clone());

        let existing = state.get_current().unwrap();
        assert!(existing.updated_at > stale.updated_at);
        assert_eq!(existing, current);
    }
}
