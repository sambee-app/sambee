//! Runtime helpers for selecting and launching a native desktop application.

use std::path::Path;

use log::{debug, error, info, warn};
use serde_json::Value as JsonValue;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_shell::ShellExt;
use tauri_plugin_store::StoreBuilder;

use crate::app_registry::{get_registry, NativeApp};
use crate::commands::app_picker::{PendingAppSelections, SelectedApp};

const APP_PREFERENCES_STORE_FILE: &str = "app-preferences.json";
const APP_PREFERENCES_KEY: &str = "appPreferences";

fn launch_explicit_app(app: &AppHandle, app_executable: &str, path: &str) -> Result<(), String> {
    let _child = app.shell().command(app_executable).arg(path).spawn().map_err(|error| {
        error!("Failed to launch {app_executable}: {error}");
        format!("Failed to launch {app_executable}: {error}")
    })?;
    Ok(())
}

#[cfg(target_os = "windows")]
fn should_skip_explicit_windows_launch(app_executable: &str, handler_id: Option<&str>) -> bool {
    let normalized_executable = app_executable.replace('/', "\\").to_ascii_lowercase();
    let has_opaque_handler = handler_id.is_some_and(|value| !value.is_empty() && value.contains(':'));
    has_opaque_handler || normalized_executable.contains("\\windowsapps\\")
}

fn normalize_executable_for_matching(executable: &str) -> String {
    #[cfg(target_os = "windows")]
    {
        executable.replace('/', "\\").to_ascii_lowercase()
    }

    #[cfg(not(target_os = "windows"))]
    {
        executable.to_string()
    }
}

fn selected_app_from_native_app(app: &NativeApp) -> SelectedApp {
    SelectedApp {
        executable: app.executable.to_string_lossy().to_string(),
        handler_id: app.handler_id.clone(),
        name: app.name.clone(),
    }
}

fn select_preferred_app_from_candidates(preferred_executable: Option<&str>, apps: &[NativeApp]) -> Option<SelectedApp> {
    let preferred_executable = preferred_executable?.trim();
    if preferred_executable.is_empty() {
        return None;
    }

    let normalized_preference = normalize_executable_for_matching(preferred_executable);
    apps.iter()
        .find(|app| normalize_executable_for_matching(&app.executable.to_string_lossy()) == normalized_preference)
        .map(selected_app_from_native_app)
}

fn resolve_preferred_app_selection(app: &AppHandle, extension: &str) -> Option<SelectedApp> {
    let store = match StoreBuilder::new(app, APP_PREFERENCES_STORE_FILE).build() {
        Ok(store) => store,
        Err(error) => {
            warn!("Failed to open native app preference store: {error}");
            return None;
        }
    };

    let preferred_executable = match store.get(APP_PREFERENCES_KEY) {
        Some(JsonValue::Object(preferences)) => preferences.get(extension).and_then(JsonValue::as_str).map(str::to_owned),
        Some(_) => {
            warn!("Invalid native app preference payload; expected an object at '{APP_PREFERENCES_KEY}'");
            return None;
        }
        None => return None,
    };

    let apps = get_registry().apps_for_extension(extension);
    let selection = select_preferred_app_from_candidates(preferred_executable.as_deref(), &apps);
    if selection.is_none() && preferred_executable.is_some() {
        warn!("Saved preferred app for extension '{extension}' is no longer available; showing the picker");
    }
    selection
}

/// Open one verified local working copy in the selected native application.
pub async fn open_in_native_app(app: &AppHandle, local_path: &Path, app_executable: &str, handler_id: Option<&str>) -> Result<(), String> {
    let path_str = local_path
        .to_str()
        .ok_or_else(|| "The native application could not open this file name.".to_string())?;

    debug!(
        "Opening local working copy with executable={:?}, handler={:?}",
        app_executable, handler_id
    );

    if app_executable.is_empty() {
        #[allow(deprecated)]
        return app
            .shell()
            .open(path_str, None)
            .map_err(|error| format!("The system could not open the working copy: {error}"));
    }

    #[cfg(target_os = "windows")]
    {
        let extension = local_path.extension().and_then(|value| value.to_str()).unwrap_or("");
        let preferred_handler_id = handler_id.filter(|value| !value.is_empty()).unwrap_or(app_executable);
        match crate::app_registry::windows::invoke_assoc_handler(extension, preferred_handler_id, path_str) {
            Ok(()) => return Ok(()),
            Err(handler_error) => {
                warn!("Windows application handler failed for {preferred_handler_id:?}: {handler_error}");
                if should_skip_explicit_windows_launch(app_executable, handler_id) {
                    #[allow(deprecated)]
                    return app
                        .shell()
                        .open(path_str, None)
                        .map_err(|error| format!("The selected packaged application could not open the file: {error}"));
                }
                if launch_explicit_app(app, app_executable, path_str).is_ok() {
                    return Ok(());
                }
                #[allow(deprecated)]
                return app
                    .shell()
                    .open(path_str, None)
                    .map_err(|error| format!("The selected application and system fallback could not open the file: {error}"));
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    {
        launch_explicit_app(app, app_executable, path_str)
    }
}

/// Show the app picker and wait for one response, or use the saved preference.
pub async fn prompt_for_app_selection(app: &AppHandle, extension: &str, force_picker: bool) -> Result<Option<SelectedApp>, String> {
    if !force_picker {
        if let Some(selection) = resolve_preferred_app_selection(app, extension) {
            return Ok(Some(selection));
        }
    }

    let request_id = uuid::Uuid::new_v4().to_string();
    let pending = app
        .try_state::<PendingAppSelections>()
        .ok_or_else(|| "The app picker is unavailable. Restart Companion.".to_string())?;
    let pending_picker = app
        .try_state::<crate::PendingMainWindowAppPicker>()
        .ok_or_else(|| "The app picker is unavailable. Restart Companion.".to_string())?;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    pending.insert(request_id.clone(), sender);
    pending_picker.set(crate::PendingAppPickerRequest {
        extension: extension.to_string(),
        request_id: request_id.clone(),
        force_picker,
    });

    let created = match crate::ensure_main_window(
        app,
        crate::native_i18n::NativeLocale::from_app(app).text("appPickerTitle"),
        crate::APP_PICKER_WIDTH,
        crate::APP_PICKER_INITIAL_HEIGHT,
    ) {
        Ok(created) => created,
        Err(error) => {
            pending_picker.clear();
            let _ = pending.respond(&request_id, None);
            return Err(format!("The app picker could not be opened: {error}"));
        }
    };

    let app_for_emit = app.clone();
    let request_for_emit = request_id.clone();
    let extension_for_emit = extension.to_string();
    tauri::async_runtime::spawn(async move {
        let delay = if created {
            crate::MAIN_WINDOW_CREATED_EVENT_DELAY_MS
        } else {
            crate::MAIN_WINDOW_REUSED_EVENT_DELAY_MS
        };
        tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        if let Some(window) = app_for_emit.get_webview_window(crate::MAIN_WINDOW_LABEL) {
            let _ = window.set_focus();
        }
        if let Err(error) = app_for_emit.emit_to(
            crate::MAIN_WINDOW_LABEL,
            "show-app-picker",
            serde_json::json!({
                "extension": extension_for_emit,
                "request_id": request_for_emit,
                "force_picker": force_picker,
            }),
        ) {
            warn!("Failed to emit app picker event: {error}");
        }
        if let Some(theme) = app_for_emit.try_state::<crate::ThemeState>().and_then(|state| state.get()) {
            let _ = app_for_emit.emit_to(crate::MAIN_WINDOW_LABEL, "apply-theme", &theme);
        }
    });

    let selection = receiver.await.unwrap_or_else(|error| {
        warn!("App picker response channel closed for {request_id}: {error}");
        None
    });
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) {
        let _ = window.hide();
    }
    Ok(selection)
}

/// Accept one trusted response from the Preact app picker.
#[tauri::command]
pub fn respond_app_selection(
    app: AppHandle,
    request_id: String,
    executable: String,
    app_name: String,
    handler_id: Option<String>,
) -> Result<(), String> {
    let pending = app
        .try_state::<PendingAppSelections>()
        .ok_or_else(|| "The app picker is unavailable. Restart Companion.".to_string())?;
    if let Some(pending_picker) = app.try_state::<crate::PendingMainWindowAppPicker>() {
        pending_picker.clear();
    }
    let selection = (!executable.is_empty()).then_some(SelectedApp {
        executable,
        handler_id,
        name: app_name,
    });
    if pending.respond(&request_id, selection) {
        info!("App selection received for request {request_id}");
        Ok(())
    } else {
        Err("That app picker request has already completed. Reopen the file and try again.".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn preferred_app_matching_normalizes_platform_separators() {
        let preferred = if cfg!(windows) { r"C:/Apps/Writer.exe" } else { "/apps/writer" };
        let candidate_path = if cfg!(windows) { r"C:\Apps\Writer.exe" } else { "/apps/writer" };
        let candidates = [NativeApp {
            name: "Writer".to_string(),
            executable: PathBuf::from(candidate_path),
            handler_id: None,
            icon: None,
            is_default: false,
            is_recommended: false,
        }];
        assert_eq!(
            select_preferred_app_from_candidates(Some(preferred), &candidates)
                .expect("matching app")
                .name,
            "Writer"
        );
    }

    #[test]
    fn empty_executable_does_not_resolve_an_app() {
        assert!(select_preferred_app_from_candidates(Some(""), &[]).is_none());
    }
}
