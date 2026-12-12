//! Sambee Companion — Tauri application setup and plugin wiring.
//!
//! Registers all Tauri plugins (deep-link, single-instance, store, shell,
//! http) and sets up the system tray, deep-link handling, and persistent
//! automatic native-edit recovery.

mod app_registry;
mod commands;
#[cfg_attr(not(windows), allow(dead_code))]
mod http_client;
mod logging;
#[cfg_attr(not(windows), allow(dead_code))]
mod native_edit_safety;
mod native_i18n;
#[cfg_attr(not(windows), allow(dead_code))]
mod proxy_auth;
mod server;
mod sync;
mod uri;

pub use server::directory_index;

use log::{error, info, warn};
use std::sync::{Arc, RwLock};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{TrayIconBuilder, TrayIconId},
    Emitter, Listener, Manager,
};
use tauri_plugin_deep_link::DeepLinkExt;

use crate::commands::app_picker::PendingAppSelections;
use crate::http_client::SambeeHttpClientStore;
use crate::server::localization::LocalizationState;
use crate::server::pairing::PairingState;
use crate::uri::{sanitized_uri_for_logging, SambeeUri};

#[derive(Clone, Debug, serde::Serialize)]
pub struct PendingAppPickerRequest {
    pub extension: String,
    pub request_id: String,
    pub force_picker: bool,
}

#[derive(Default)]
pub struct PendingMainWindowAppPicker {
    interaction: tokio::sync::Mutex<()>,
    request: RwLock<Option<PendingAppPickerRequest>>,
}

impl PendingMainWindowAppPicker {
    async fn begin(
        &self,
        pending: &PendingAppSelections,
        request: PendingAppPickerRequest,
    ) -> (
        tokio::sync::MutexGuard<'_, ()>,
        tokio::sync::oneshot::Receiver<Option<crate::commands::app_picker::SelectedApp>>,
    ) {
        let interaction = self.interaction.lock().await;
        let (sender, receiver) = tokio::sync::oneshot::channel();
        pending.insert(request.request_id.clone(), sender);
        if let Ok(mut lock) = self.request.write() {
            *lock = Some(request);
        }
        (interaction, receiver)
    }

    pub fn get(&self) -> Option<PendingAppPickerRequest> {
        self.request.read().ok().and_then(|lock| lock.clone())
    }

    pub fn take(&self) -> Option<PendingAppPickerRequest> {
        self.request.write().ok().and_then(|mut lock| lock.take())
    }

    fn take_if_current(&self, request_id: &str) -> Option<PendingAppPickerRequest> {
        let mut request = self.request.write().ok()?;
        if request.as_ref()?.request_id == request_id {
            request.take()
        } else {
            None
        }
    }
}

fn show_main_window_view(app: &tauri::AppHandle, event: &'static str) {
    let replaced_picker = app.try_state::<PendingMainWindowAppPicker>().and_then(|picker| picker.take());
    if let Err(error) = app.emit_to(MAIN_WINDOW_LABEL, event, ()) {
        warn!("Could not show Companion's {event} view: {error}");
    }
    if let (Some(picker), Some(pending)) = (replaced_picker, app.try_state::<PendingAppSelections>()) {
        pending.respond(&picker.request_id, None);
    }
}

/// ID used for the system tray icon, allowing retrieval via `app.tray_by_id()`.
const TRAY_ICON_ID: &str = "sambee-main";

/// Human-readable name used for the OS autostart entry.
const AUTOSTART_APP_NAME: &str = "Sambee Companion";

/// CLI flag added when the app is launched automatically at sign-in.
const AUTOSTART_LAUNCH_ARG: &str = "--from-autostart";

/// Tray menu item ID for the "Preferences…" item.
const TRAY_MENU_PREFERENCES: &str = "preferences";

/// Tray menu item that opens the durable native-edit status surface.
const TRAY_MENU_STATUS: &str = "companion-status";

/// Tray menu item ID for the "Quit" item.
const TRAY_MENU_QUIT: &str = "quit";

/// Label of the webview window created for the preferences / app-picker UI.
pub(crate) const MAIN_WINDOW_LABEL: &str = "main";

/// Label of the dedicated pairing approval window.
const PAIRING_WINDOW_LABEL: &str = "pairing";

/// Width (logical pixels) of the preferences window.
const PREFERENCES_WIDTH: f64 = 520.0;

/// Height (logical pixels) of the preferences window.
const PREFERENCES_HEIGHT: f64 = 560.0;

/// Width (logical pixels) of the native-edit recovery window.
const STATUS_WIDTH: f64 = 560.0;

/// Height (logical pixels) of the native-edit recovery window.
const STATUS_HEIGHT: f64 = 680.0;

/// Width (logical pixels) of the pairing approval window.
const PAIRING_WIDTH: f64 = 460.0;

/// Height (logical pixels) of the pairing approval window.
const PAIRING_HEIGHT: f64 = 500.0;

/// Width (logical pixels) of the app picker window.
pub(crate) const APP_PICKER_WIDTH: f64 = 420.0;

/// Initial height (logical pixels) of the app picker window before the webview resizes it.
pub(crate) const APP_PICKER_INITIAL_HEIGHT: f64 = 320.0;

/// Delay before emitting UI events to a newly-created main window.
pub(crate) const MAIN_WINDOW_CREATED_EVENT_DELAY_MS: u64 = 400;

/// Delay before emitting UI events to an already-open main window.
pub(crate) const MAIN_WINDOW_REUSED_EVENT_DELAY_MS: u64 = 50;

/// Delay before re-asserting focus on the main window.
const MAIN_WINDOW_FOCUS_RETRY_DELAY_MS: u64 = 150;

/// Time to keep the pairing window temporarily above other windows.
const PAIRING_ALWAYS_ON_TOP_MS: u64 = 1500;

/// Delay before hiding the pairing window after success is shown.
const PAIRING_SUCCESS_AUTO_HIDE_DELAY_MS: u64 = 2500;

// ─────────────────────────────────────────────────────────────────────────────
// Theme state — stores the latest theme received from the web app
// ─────────────────────────────────────────────────────────────────────────────

/// Shared state holding the current base64-encoded theme string.
///
/// Managed settings update existing windows and supply each new window.
/// URI bootstrap stays blocked until managed-settings restoration completes.
#[derive(Clone)]
pub struct ThemeState(pub Arc<RwLock<Option<String>>>, Arc<std::sync::atomic::AtomicBool>);

impl Default for ThemeState {
    fn default() -> Self {
        Self(Arc::new(RwLock::new(None)), Arc::new(std::sync::atomic::AtomicBool::new(true)))
    }
}

#[cfg(test)]
mod managed_theme_tests {
    use super::ThemeState;

    #[test]
    fn uri_bootstrap_is_blocked_until_persisted_managed_state_is_known() {
        let state = ThemeState::default();
        assert!(state.is_managed());
        state.initialize_managed_theme(false);
        assert!(!state.is_managed());
        state.initialize_managed_theme(true);
        assert!(state.is_managed());
    }
}

impl ThemeState {
    pub(crate) fn initialize_managed_theme(&self, managed: bool) {
        self.1.store(managed, std::sync::atomic::Ordering::Release);
    }

    pub fn is_managed(&self) -> bool {
        self.1.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn set_managed(&self, app: &tauri::AppHandle, theme: String) -> Result<(), String> {
        let mut stored = self
            .0
            .write()
            .map_err(|_| "Theme state is unavailable. Restart the Companion.".to_owned())?;
        app.emit("apply-theme", &theme)
            .map_err(|_| "Theme broadcast failed. Restart the Companion.".to_owned())?;
        *stored = Some(theme);
        self.1.store(true, std::sync::atomic::Ordering::Release);
        Ok(())
    }
    //
    // get
    //
    /// Read the current theme string (base64-encoded JSON).
    pub fn get(&self) -> Option<String> {
        self.0.read().ok().and_then(|g| g.clone())
    }

    //
    // set
    //
    /// Store a new theme and broadcast it to all open webview windows.
    pub fn set(&self, app: &tauri::AppHandle, theme: String) {
        if let Ok(mut lock) = self.0.write() {
            *lock = Some(theme.clone());
        }
        // Broadcast to all windows so every UI surface picks up the new theme
        let _ = app.emit("apply-theme", &theme);
        info!("Theme updated and broadcast to all windows");
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// Deep-link handler
// ─────────────────────────────────────────────────────────────────────────────

fn show_deep_link_error(app: &tauri::AppHandle, message: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    let title = native_i18n::NativeLocale::from_app(app).text("statusTitle");
    app.dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Error)
        .show(|_| {});
}

//
// handle_deep_links
//
/// Process one or more `sambee://` URIs received via deep-link.
///
/// Called both on cold start (if the app was launched via a URI) and when a
/// running instance receives a forwarded URI from the single-instance plugin.
fn handle_deep_links(app: &tauri::AppHandle, urls: Vec<url::Url>) {
    for raw_url in urls {
        info!("Received deep-link URI: {}", crate::uri::sanitized_uri_for_logging(&raw_url));

        match SambeeUri::parse(&raw_url) {
            Ok(parsed) => {
                info!(
                    "Parsed URI: server={}, conn_id={}, path={}",
                    parsed.server, parsed.conn_id, parsed.path
                );

                // Apply theme from the URI if present
                if let Some(ref theme_b64) = parsed.theme {
                    let managed = app.try_state::<Arc<PairingState>>().is_none_or(|pairing| pairing.has_any_pairing());
                    if let Some(theme_state) = app.try_state::<ThemeState>().filter(|state| !managed && !state.is_managed()) {
                        theme_state.set(app, theme_b64.clone());
                    }
                }

                // Kick off the full edit lifecycle asynchronously
                let app_handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    let Some(runtime) = app_handle.try_state::<sync::automatic_runtime::AutomaticNativeEditRuntime>() else {
                        let message = "Automatic native-edit runtime is unavailable. Restart Companion and retry.";
                        error!("{message}");
                        show_deep_link_error(&app_handle, message);
                        return;
                    };
                    let runtime = runtime.inner().clone();
                    match runtime.open_uri(parsed).await {
                        Ok(outcome) => info!("{}", outcome.message),
                        Err(e) => {
                            error!("Automatic native-edit open failed: {e}");
                            show_deep_link_error(&app_handle, &e.to_string());
                        }
                    }
                });
            }
            Err(e) => {
                warn!("Ignoring invalid deep-link URI: {e}");
            }
        }
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// System tray
// ─────────────────────────────────────────────────────────────────────────────

//
// setup_system_tray
//
/// Build the system tray icon with a context menu.
///
/// Assigns the tray ID [`TRAY_ICON_ID`] so it can be retrieved later
/// via `app.tray_by_id()` for dynamic menu rebuilds.
fn setup_system_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let locale = native_i18n::NativeLocale::from_app(app.handle());
    let status = MenuItem::with_id(app, TRAY_MENU_STATUS, locale.text("trayStatusReady"), true, None::<&str>)?;
    let prefs = MenuItem::with_id(app, TRAY_MENU_PREFERENCES, locale.text("trayPreferences"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, TRAY_MENU_QUIT, locale.text("trayQuit"), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&status, &prefs, &quit])?;

    TrayIconBuilder::with_id(TRAY_ICON_ID)
        .icon(
            app.default_window_icon()
                .cloned()
                .unwrap_or_else(|| tauri::image::Image::new(&[], 0, 0)),
        )
        // localization-lint-ignore: Sambee Companion is the product name.
        .tooltip("Sambee Companion")
        .menu(&menu)
        .on_menu_event(|app, event| {
            if event.id() == TRAY_MENU_QUIT {
                info!("Quit requested from system tray");
                app.exit(0);
            } else if event.id() == TRAY_MENU_STATUS {
                info!("Companion status requested from system tray");
                show_status_window(app);
            } else if event.id() == TRAY_MENU_PREFERENCES {
                info!("Preferences requested from system tray");
                show_preferences_window(app);
            }
        })
        .build(app)?;

    Ok(())
}

//
// ensure_main_window
//
/// Ensure the main webview window exists, creating it if needed.
///
/// Returns `true` if the window was newly created (caller should delay
/// event emission to let the webview initialize), `false` if it already
/// existed.
pub(crate) fn ensure_main_window(app: &tauri::AppHandle, title: &str, width: f64, height: f64) -> Result<bool, String> {
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = win.set_title(title);
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize { width, height }));
        let _ = win.set_resizable(false);
        let _ = win.set_maximizable(false);
        let _ = win.set_minimizable(false);
        let _ = win.set_closable(true);
        let _ = win.set_decorations(true);
        let _ = win.set_always_on_top(false);
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
        return Ok(false);
    }

    tauri::WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, tauri::WebviewUrl::App("/".into()))
        .title(title)
        .inner_size(width, height)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .closable(true)
        .fullscreen(false)
        .decorations(true)
        .always_on_top(false)
        .center()
        .focused(true)
        .build()
        .map_err(|e| format!("Failed to create main window: {e}"))?;

    Ok(true)
}

//
// show_preferences_window
//
/// Create (or focus) the main webview window and emit "show-preferences"
/// so the Preact frontend switches to the Preferences view.
pub(crate) fn show_preferences_window(app: &tauri::AppHandle) {
    let title = native_i18n::NativeLocale::from_app(app).text("preferencesTitle");
    // Re-use the existing main window if it is already open
    if let Some(win) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = win.set_resizable(false);
        let _ = win.set_maximizable(false);
        let _ = win.set_minimizable(true);
        let _ = win.set_closable(true);
        let _ = win.set_decorations(true);
        let _ = win.set_always_on_top(false);
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: PREFERENCES_WIDTH,
            height: PREFERENCES_HEIGHT,
        }));
        let _ = win.set_title(title);
        let _ = win.center();
        let _ = win.show();
        let _ = win.set_focus();
        show_main_window_view(app, "show-preferences");
        return;
    }

    // Create a new window for the preferences panel
    match tauri::WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, tauri::WebviewUrl::App("/".into()))
        .title(title)
        .inner_size(PREFERENCES_WIDTH, PREFERENCES_HEIGHT)
        .resizable(false)
        .maximizable(false)
        .minimizable(true)
        .closable(true)
        .fullscreen(false)
        .center()
        .build()
    {
        Ok(_win) => {
            // Emit after a short delay so the webview is ready to receive events
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                show_main_window_view(&app_handle, "show-preferences");

                // Also send the current theme
                if let Some(theme_state) = app_handle.try_state::<ThemeState>() {
                    if let Some(theme) = theme_state.get() {
                        let _ = app_handle.emit_to(MAIN_WINDOW_LABEL, "apply-theme", &theme);
                    }
                }
            });
        }
        Err(e) => {
            error!("Failed to create preferences window: {e}");
        }
    }
}

/// Open the reusable main window and show durable native-edit status.
pub(crate) fn show_status_window(app: &tauri::AppHandle) {
    let title = native_i18n::NativeLocale::from_app(app).text("statusTitle");
    let created = if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.set_resizable(true);
        let _ = window.set_maximizable(false);
        let _ = window.set_closable(true);
        let _ = window.set_always_on_top(false);
        let _ = window.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: STATUS_WIDTH,
            height: STATUS_HEIGHT,
        }));
        let _ = window.set_title(title);
        let _ = window.center();
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
        false
    } else {
        match tauri::WebviewWindowBuilder::new(app, MAIN_WINDOW_LABEL, tauri::WebviewUrl::App("/".into()))
            .title(title)
            .inner_size(STATUS_WIDTH, STATUS_HEIGHT)
            .resizable(true)
            .maximizable(false)
            .closable(true)
            .fullscreen(false)
            .center()
            .focused(true)
            .build()
        {
            Ok(_) => true,
            Err(error) => {
                error!("Failed to create Companion status window: {error}");
                return;
            }
        }
    };

    let delay = if created {
        MAIN_WINDOW_CREATED_EVENT_DELAY_MS
    } else {
        MAIN_WINDOW_REUSED_EVENT_DELAY_MS
    };
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        show_main_window_view(&app_handle, "show-status");
        if let Some(theme) = app_handle.try_state::<ThemeState>().and_then(|state| state.get()) {
            let _ = app_handle.emit_to(MAIN_WINDOW_LABEL, "apply-theme", &theme);
        }
    });
}

/// Create (or focus) the dedicated pairing window and emit `show-pairing`
/// so the pairing UI displays the current approval request.
pub(crate) fn show_pairing_window(app: &tauri::AppHandle, pairing_id: &str, origin: &str, pairing_code: &str) {
    let title = native_i18n::NativeLocale::from_app(app).text("pairingTitle");
    let newly_created = if let Some(win) = app.get_webview_window(PAIRING_WINDOW_LABEL) {
        let _ = win.set_decorations(true);
        let _ = win.set_always_on_top(true);
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize {
            width: PAIRING_WIDTH,
            height: PAIRING_HEIGHT,
        }));
        let _ = win.set_title(title);
        let _ = win.center();
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        false
    } else {
        match tauri::WebviewWindowBuilder::new(app, PAIRING_WINDOW_LABEL, tauri::WebviewUrl::App("/pairing".into()))
            .title(title)
            .inner_size(PAIRING_WIDTH, PAIRING_HEIGHT)
            .resizable(false)
            .maximizable(false)
            .fullscreen(false)
            .always_on_top(true)
            .center()
            .focused(true)
            .build()
        {
            Ok(_) => true,
            Err(e) => {
                error!("Failed to create pairing window: {e}");
                return;
            }
        }
    };

    let delay_ms = if newly_created {
        MAIN_WINDOW_CREATED_EVENT_DELAY_MS
    } else {
        MAIN_WINDOW_REUSED_EVENT_DELAY_MS
    };

    let app_handle = app.clone();
    let pairing_id = pairing_id.to_string();
    let origin = origin.to_string();
    let pairing_code = pairing_code.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;

        if let Some(win) = app_handle.get_webview_window(PAIRING_WINDOW_LABEL) {
            let _ = win.unminimize();
            let _ = win.show();
            let _ = win.set_focus();

            tokio::time::sleep(std::time::Duration::from_millis(MAIN_WINDOW_FOCUS_RETRY_DELAY_MS)).await;
            let _ = win.set_focus();

            let _ = app_handle.emit_to(
                PAIRING_WINDOW_LABEL,
                "show-pairing",
                serde_json::json!({
                    "pairing_id": pairing_id,
                    "origin": origin,
                    "pairing_code": pairing_code,
                }),
            );

            if let Some(theme_state) = app_handle.try_state::<ThemeState>() {
                if let Some(theme) = theme_state.get() {
                    let _ = app_handle.emit_to(PAIRING_WINDOW_LABEL, "apply-theme", &theme);
                }
            }

            tokio::time::sleep(std::time::Duration::from_millis(PAIRING_ALWAYS_ON_TOP_MS)).await;
            let _ = win.set_always_on_top(false);
        }
    });
}

/// Notify the dedicated pairing window that the current pairing completed.
pub(crate) fn show_pairing_success(app: &tauri::AppHandle) {
    let _ = app.emit_to(PAIRING_WINDOW_LABEL, "pairing-completed", ());

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(PAIRING_SUCCESS_AUTO_HIDE_DELAY_MS)).await;

        if let Some(win) = app_handle.get_webview_window(PAIRING_WINDOW_LABEL) {
            let _ = win.hide();
        }
    });
}

/// Cached last-rendered tray menu state so the OS tray menu is rebuilt only
/// when the projected snapshot or effective locale actually changes.
#[derive(Default)]
struct TrayMenuCache {
    last: std::sync::Mutex<Option<(String, Option<sync::status_projection::ProjectedTraySnapshot>)>>,
}

/// Rebuild the tray from current durable automatic-edit state only when the
/// projected tray snapshot or locale changed.
pub(crate) fn refresh_tray_menu(app: &tauri::AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(tray) = app.tray_by_id(&TrayIconId::new(TRAY_ICON_ID)) else {
            return;
        };
        let snapshot = commands::native_edit::tray_runtime_snapshot(&app).await;
        let locale = native_i18n::NativeLocale::from_app(&app);
        let locale_key = locale.text("trayPreferences").to_string();
        if let Some(cache) = app.try_state::<TrayMenuCache>() {
            let mut guard = cache.last.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard
                .as_ref()
                .is_some_and(|(cached_locale, cached_snapshot)| cached_locale == &locale_key && cached_snapshot == &snapshot)
            {
                return;
            }
            *guard = Some((locale_key, snapshot.clone()));
        }

        let overall = snapshot
            .as_ref()
            .map(|value| value.overall)
            .unwrap_or(sync::status_projection::ProjectedOverallStatus::Ready);
        let status_label = locale.text(sync::status_projection::tray_status_key(overall));
        let Ok(status) = MenuItem::with_id(&app, TRAY_MENU_STATUS, status_label, true, None::<&str>) else {
            return;
        };
        let mut items: Vec<MenuItem<tauri::Wry>> = vec![status];
        if let Some(snapshot) = snapshot.as_ref() {
            for (index, session) in snapshot.sessions.iter().enumerate() {
                let item_id = format!("native-edit-session-{index}");
                let label = locale.format(session.state_key, &[("filename", &session.original_name)]);
                if let Ok(item) = MenuItem::with_id(&app, item_id, label, false, None::<&str>) {
                    items.push(item);
                }
            }
            if snapshot.extra_count > 0 {
                if let Ok(item) = MenuItem::with_id(
                    &app,
                    "native-edit-more",
                    locale.format("trayMoreCopies", &[("count", &snapshot.extra_count.to_string())]),
                    false,
                    None::<&str>,
                ) {
                    items.push(item);
                }
            }
            if snapshot.migration_count > 0 {
                if let Ok(item) = MenuItem::with_id(
                    &app,
                    "native-edit-migration",
                    locale.text("trayMigrationAttention"),
                    false,
                    None::<&str>,
                ) {
                    items.push(item);
                }
            }
            if snapshot.recovery_issue_count > 0 {
                if let Ok(item) = MenuItem::with_id(
                    &app,
                    "native-edit-recovery",
                    locale.text("trayRecoveryAttention"),
                    false,
                    None::<&str>,
                ) {
                    items.push(item);
                }
            }
        }
        if let Ok(preferences) = MenuItem::with_id(&app, TRAY_MENU_PREFERENCES, locale.text("trayPreferences"), true, None::<&str>) {
            items.push(preferences);
        }
        if let Ok(quit) = MenuItem::with_id(&app, TRAY_MENU_QUIT, locale.text("trayQuit"), true, None::<&str>) {
            items.push(quit);
        }
        let references = items
            .iter()
            .map(|item| item as &dyn tauri::menu::IsMenuItem<tauri::Wry>)
            .collect::<Vec<_>>();
        match Menu::with_items(&app, &references) {
            Ok(menu) => {
                if let Err(error) = tray.set_menu(Some(menu)) {
                    warn!("Failed to update tray menu: {error}");
                }
            }
            Err(error) => warn!("Failed to build tray menu: {error}"),
        }
        let _ = tray.set_tooltip(Some(status_label));
    });
}

pub(crate) fn refresh_native_localization(app: &tauri::AppHandle) {
    refresh_tray_menu(app);
    let locale = native_i18n::NativeLocale::from_app(app);
    for (label, window) in app.webview_windows() {
        let key = match label.as_str() {
            MAIN_WINDOW_LABEL => match window.title() {
                Ok(title) if native_i18n::NativeLocale::is_title("appPickerTitle", &title) => "appPickerTitle",
                Ok(title) if native_i18n::NativeLocale::is_title("preferencesTitle", &title) => "preferencesTitle",
                Ok(title) if native_i18n::NativeLocale::is_title("statusTitle", &title) => "statusTitle",
                _ => continue,
            },
            PAIRING_WINDOW_LABEL => "pairingTitle",
            proxy_auth::PROXY_AUTH_WINDOW_LABEL => "authenticationTitle",
            _ => continue,
        };
        if let Err(error) = window.set_title(locale.text(key)) {
            warn!("Could not refresh Companion window title: {error}");
        }
    }
}

fn should_prevent_implicit_last_window_exit(exit_code: Option<i32>) -> bool {
    exit_code.is_none()
}

fn format_argv_for_logging(argv: &[String]) -> String {
    let sanitized = argv
        .iter()
        .map(|arg| match url::Url::parse(arg) {
            Ok(url) if url.scheme() == "sambee" => sanitized_uri_for_logging(&url),
            _ => arg.clone(),
        })
        .collect::<Vec<_>>();

    format!("{sanitized:?}")
}

// ─────────────────────────────────────────────────────────────────────────────
// App builder
// ─────────────────────────────────────────────────────────────────────────────

//
// run
//
/// Build and launch the Tauri application.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    if let Err(e) = logging::init() {
        eprintln!("Warning: file logging unavailable ({e}), falling back to stderr");
        env_logger::init();
    }

    let mut builder = tauri::Builder::default();

    // Single-instance plugin must be registered first (with deep-link forwarding)
    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            info!("Single-instance: re-opened with argv={}", format_argv_for_logging(&argv));

            // argv[1..] may contain deep-link URIs forwarded from the new instance
            let urls: Vec<url::Url> = argv
                .iter()
                .skip(1)
                .filter_map(|arg| url::Url::parse(arg).ok())
                .filter(|u| u.scheme() == "sambee")
                .collect();

            if !urls.is_empty() {
                handle_deep_links(app, urls);
            }
        }));
    }

    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(AUTOSTART_APP_NAME)
                .args([AUTOSTART_LAUNCH_ARG])
                .build(),
        )
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_http::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(ThemeState::default())
        .manage(PendingAppSelections::default())
        .manage(PendingMainWindowAppPicker::default())
        .manage(SambeeHttpClientStore::default())
        .manage(TrayMenuCache::default())
        .manage(Arc::new(PairingState::new()))
        .manage(Arc::new(LocalizationState::new()))
        .invoke_handler(tauri::generate_handler![
            server::directory_policy::get_native_directory_policy_status,
            commands::app_picker::get_apps_for_file,
            commands::app_picker::consume_pending_app_picker,
            commands::localization::get_synced_localization,
            commands::open_file::respond_app_selection,
            commands::native_edit::get_native_edit_status,
            commands::native_edit::stop_native_edit_watching,
            commands::native_edit::resume_native_edit_watching,
            commands::native_edit::resume_native_edit_editing_session,
            commands::native_edit::retry_native_edit_sync,
            commands::native_edit::check_native_edit_receipt,
            commands::native_edit::export_native_edit_copy,
            commands::native_edit::save_native_edit_as_copy,
            commands::native_edit::discard_native_edit_local_edits,
            commands::native_edit::keep_native_edit_local_only,
            commands::native_edit::remove_native_edit_local_copy,
            commands::native_edit::remove_stopped_native_edit_copies,
            commands::native_edit::get_native_edit_storage_summary,
            commands::native_edit::set_native_edit_storage_budget,
            commands::native_edit::export_native_edit_migration,
            commands::native_edit::discard_native_edit_migration,
            commands::pairing::confirm_pending_pairing,
            commands::pairing::reject_pending_pairing,
            commands::pairing::get_paired_origins,
            commands::pairing::unpair_origin,
            commands::update::check_for_companion_update,
            commands::update::install_companion_update,
            commands::window::hide_window,
            logging::log_from_frontend,
        ])
        .setup(|app| {
            // Register deep-link scheme at runtime (Linux + Windows dev mode)
            #[cfg(any(target_os = "linux", all(debug_assertions, windows)))]
            {
                app.deep_link().register_all()?;
            }

            let localization_state = app.state::<Arc<LocalizationState>>().inner().clone();
            localization_state.load_from_disk(app.handle());

            let app_data_directory = app.path().app_data_dir().map_err(|error| -> Box<dyn std::error::Error> {
                format!("Could not determine Companion application-data directory: {error}").into()
            })?;
            let http_clients = app.state::<SambeeHttpClientStore>().inner().clone();
            match sync::automatic_runtime::AutomaticNativeEditRuntime::new(app.handle().clone(), app_data_directory, http_clients) {
                Ok(native_edit_runtime) => match tauri::async_runtime::block_on(native_edit_runtime.start()) {
                    Ok(startup) => {
                        app.manage(native_edit_runtime);
                        info!(
                            "Automatic native-edit restored {} target(s), {} watched, {} migration record(s)",
                            startup.restored_sessions, startup.watching_sessions, startup.migration_records
                        );
                        if startup.recovery_issues > 0 {
                            warn!(
                                "Automatic native-edit startup reported {} local recovery issue(s): {:?}",
                                startup.recovery_issues, startup.recovery_issue_kinds
                            );
                        }
                    }
                    Err(error) => error!("Automatic native-edit startup is unavailable; local-drive support remains active: {error}"),
                },
                Err(error) => error!("Automatic native-edit runtime could not be constructed; local-drive support remains active: {error}"),
            }

            // Set up system tray
            if let Err(e) = setup_system_tray(app) {
                error!("Failed to set up system tray: {e}");
            } else {
                refresh_native_localization(app.handle());
                let app_handle = app.handle().clone();
                app.listen_any("automatic-native-edit-status-changed", move |_| {
                    refresh_tray_menu(&app_handle);
                });
            }

            // Start the local companion HTTP server with shared pairing state
            let pairing_state = app.state::<Arc<PairingState>>().inner().clone();
            pairing_state.load_from_keychain();
            server::start_server(app.handle().clone(), pairing_state, localization_state);

            // Process deep-link if app was cold-started via a URI
            if let Ok(Some(urls)) = app.deep_link().get_current() {
                handle_deep_links(app.handle(), urls);
            }

            Ok(())
        })
        .on_window_event(|window, event| {
            // Intercept close on companion UI windows: hide instead of quitting
            // so the tray app keeps running and windows can be reused.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                if window.label() == MAIN_WINDOW_LABEL {
                    api.prevent_close();

                    if let Some(pending_picker) = window
                        .app_handle()
                        .try_state::<PendingMainWindowAppPicker>()
                        .and_then(|state| state.take())
                    {
                        if let Some(pending) = window.app_handle().try_state::<PendingAppSelections>() {
                            if pending.respond(&pending_picker.request_id, None) {
                                info!(
                                    "App picker close intercepted — cancelled pending request {}",
                                    pending_picker.request_id
                                );
                            } else {
                                warn!(
                                    "App picker close intercepted but no pending selection found for {}",
                                    pending_picker.request_id
                                );
                            }
                        }
                    }

                    match window.hide() {
                        Ok(()) => {
                            let _ = window.emit("companion-main-window-hidden", ());
                        }
                        Err(error) => warn!("Could not hide Companion window: {error}"),
                    }
                    info!("Companion window '{}' close intercepted — hidden to tray", window.label());
                } else if window.label() == PAIRING_WINDOW_LABEL {
                    api.prevent_close();
                    let _ = window.hide();
                    info!("Companion window '{}' close intercepted — hidden to tray", window.label());
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Sambee Companion")
        .run({
            let shutdown_started = Arc::new(std::sync::atomic::AtomicBool::new(false));
            move |app_handle, event| {
                if let tauri::RunEvent::ExitRequested { api, code, .. } = event {
                    if should_prevent_implicit_last_window_exit(code) {
                        info!("Preventing implicit app exit after the last window was destroyed");
                        api.prevent_exit();
                    } else if let Some(runtime) = app_handle.try_state::<sync::automatic_runtime::AutomaticNativeEditRuntime>() {
                        if shutdown_started
                            .compare_exchange(
                                false,
                                true,
                                std::sync::atomic::Ordering::AcqRel,
                                std::sync::atomic::Ordering::Acquire,
                            )
                            .is_ok()
                        {
                            api.prevent_exit();
                            let runtime = runtime.inner().clone();
                            let app = app_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                runtime.shutdown().await;
                                app.exit(code.unwrap_or(0));
                            });
                        }
                    }
                }
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prevents_exit_when_last_window_is_destroyed() {
        assert!(should_prevent_implicit_last_window_exit(None));
    }

    #[test]
    fn allows_explicit_exit_requests() {
        assert!(!should_prevent_implicit_last_window_exit(Some(0)));
    }

    #[test]
    fn redacts_single_instance_sambee_uri_args() {
        let argv = vec![
            "C:\\Program Files\\Sambee Companion\\sambee-companion.exe".to_string(),
            "sambee://open/?server=https%3A%2F%2Fsambee.example.com&token=secret&connId=abc&path=%2Fdocs%2Ffile.pdf&theme=encoded"
                .to_string(),
        ];

        let formatted = format_argv_for_logging(&argv);

        assert!(formatted.contains("token=%3Credacted%3E"));
        assert!(formatted.contains("theme=%3Cpresent%3E"));
        assert!(!formatted.contains("token=secret"));
        assert!(!formatted.contains("theme=encoded"));
        assert!(formatted.contains("sambee-companion.exe"));
    }

    #[test]
    fn keeps_non_uri_single_instance_args_readable() {
        let argv = vec!["sambee-companion.exe".to_string(), "--from-autostart".to_string()];

        assert_eq!(format_argv_for_logging(&argv), "[\"sambee-companion.exe\", \"--from-autostart\"]");
    }
}
