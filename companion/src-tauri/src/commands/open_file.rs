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
#[cfg(any(target_os = "windows", test))]
const WINDOWS_EXTENDED_PATH_PREFIX: &str = r"\\?\";
#[cfg(any(target_os = "windows", test))]
const WINDOWS_EXTENDED_UNC_PATH_PREFIX: &str = r"\\?\UNC\";
#[cfg(any(target_os = "windows", test))]
const WINDOWS_UNC_PATH_PREFIX: &str = r"\\";

fn launch_explicit_app(app: &AppHandle, app_executable: &str, path: &str) -> Result<(), String> {
    let _child = app.shell().command(app_executable).arg(path).spawn().map_err(|error| {
        error!("Failed to launch {app_executable}: {error}");
        format!("Failed to launch {app_executable}: {error}")
    })?;
    Ok(())
}

/// Strip Windows verbatim (`\\?\`) prefixes for standard drive and UNC paths so
/// Shell APIs (`SHCreateItemFromParsingName`) and desktop apps accept the path.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn normalize_windows_launch_path(path: &str) -> String {
    if let Some(unc_rest) = path.strip_prefix(WINDOWS_EXTENDED_UNC_PATH_PREFIX) {
        return format!("{WINDOWS_UNC_PATH_PREFIX}{unc_rest}");
    }
    if let Some(rest) = path.strip_prefix(WINDOWS_EXTENDED_PATH_PREFIX) {
        let bytes = rest.as_bytes();
        if bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\' {
            return rest.to_string();
        }
    }
    path.to_string()
}

#[cfg(any(target_os = "windows", test))]
fn should_skip_explicit_windows_launch(app_executable: &str, _handler_id: Option<&str>) -> bool {
    let normalized_executable = app_executable.trim().replace('/', "\\").to_ascii_lowercase();
    if normalized_executable.is_empty() || normalized_executable.contains("\\windowsapps\\") {
        return true;
    }
    // Packaged AppUserModelIDs (for example "Vendor.App_hash!App") and non-path
    // identifiers cannot be launched directly via CreateProcess.
    let bytes = normalized_executable.as_bytes();
    let looks_like_drive_path = bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'\\';
    let looks_like_unc_path = normalized_executable.starts_with(WINDOWS_UNC_PATH_PREFIX);
    !(looks_like_drive_path || looks_like_unc_path)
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
    let raw_path_str = local_path
        .to_str()
        .ok_or_else(|| "The native application could not open this file name.".to_string())?;
    #[cfg(target_os = "windows")]
    let normalized_path = normalize_windows_launch_path(raw_path_str);
    #[cfg(target_os = "windows")]
    let path_str = normalized_path.as_str();
    #[cfg(not(target_os = "windows"))]
    let path_str = raw_path_str;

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
    let (_interaction, receiver) = pending_picker
        .begin(
            &pending,
            crate::PendingAppPickerRequest {
                extension: extension.to_string(),
                request_id: request_id.clone(),
                force_picker,
            },
        )
        .await;

    let created = match crate::ensure_main_window(
        app,
        crate::native_i18n::NativeLocale::from_app(app).text("appPickerTitle"),
        crate::APP_PICKER_WIDTH,
        crate::APP_PICKER_INITIAL_HEIGHT,
    ) {
        Ok(created) => created,
        Err(error) => {
            pending_picker.take_if_current(&request_id);
            let _ = pending.respond(&request_id, None);
            return Err(format!("The app picker could not be opened: {error}"));
        }
    };

    let delay = if created {
        crate::MAIN_WINDOW_CREATED_EVENT_DELAY_MS
    } else {
        crate::MAIN_WINDOW_REUSED_EVENT_DELAY_MS
    };
    tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
    if pending_picker.get().is_some_and(|request| request.request_id == request_id) {
        if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) {
            let _ = window.set_focus();
        }
        if let Err(error) = app.emit_to(
            crate::MAIN_WINDOW_LABEL,
            "show-app-picker",
            serde_json::json!({
                "extension": extension,
                "request_id": request_id,
                "force_picker": force_picker,
            }),
        ) {
            pending.respond(&request_id, None);
            if pending_picker.take_if_current(&request_id).is_some() {
                if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) {
                    let _ = window.hide();
                }
            }
            return Err(format!(
                "The app picker could not display this request. Reopen the file and try again: {error}"
            ));
        }
        if let Some(theme) = app.try_state::<crate::ThemeState>().and_then(|state| state.get()) {
            let _ = app.emit_to(crate::MAIN_WINDOW_LABEL, "apply-theme", &theme);
        }
    }

    let selection = receiver.await.unwrap_or_else(|error| {
        warn!("App picker response channel closed for {request_id}: {error}");
        None
    });
    if pending_picker.take_if_current(&request_id).is_some() {
        if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW_LABEL) {
            let _ = window.hide();
        }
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

    #[tokio::test]
    async fn concurrent_picker_requests_keep_the_first_response_reachable() {
        let picker = crate::PendingMainWindowAppPicker::default();
        let pending = PendingAppSelections::default();
        let request = |id: &str| crate::PendingAppPickerRequest {
            extension: "docx".to_string(),
            request_id: id.to_string(),
            force_picker: true,
        };
        let (first, first_response) = picker.begin(&pending, request("first")).await;
        let second = picker.begin(&pending, request("second"));
        tokio::pin!(second);
        tokio::select! {
            biased;
            _ = &mut second => panic!("a second picker displaced the first"),
            _ = std::future::ready(()) => {}
        }

        assert_eq!(picker.take().unwrap().request_id, "first");
        assert!(pending.respond("first", None));
        assert!(first_response.await.unwrap().is_none());
        drop(first);

        let (_second, second_response) = second.await;
        assert!(picker.take_if_current("first").is_none());
        assert_eq!(picker.take().unwrap().request_id, "second");
        assert!(pending.respond("second", None));
        assert!(second_response.await.unwrap().is_none());
    }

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

    #[test]
    fn normalize_windows_launch_path_strips_verbatim_drive_and_unc_prefixes() {
        assert_eq!(
            normalize_windows_launch_path(r"\\?\D:\temp\2026-12-12 Schweitzer.pdf"),
            r"D:\temp\2026-12-12 Schweitzer.pdf"
        );
        assert_eq!(
            normalize_windows_launch_path(r"\\?\UNC\server\share\report.pdf"),
            r"\\server\share\report.pdf"
        );
        assert_eq!(
            normalize_windows_launch_path(r"\\?\GLOBALROOT\Device\HarddiskVolume1\report.pdf"),
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\report.pdf"
        );
        assert_eq!(
            normalize_windows_launch_path(r"D:\temp\report.pdf"),
            r"D:\temp\report.pdf"
        );
    }

    #[test]
    fn should_skip_explicit_windows_launch_allows_win32_apps_with_handler_ids() {
        assert!(!should_skip_explicit_windows_launch(
            r"C:\Program Files\PDF-XChange\PDF Editor\PXCEditor.exe",
            Some(r"handler-name:C:\Program Files\PDF-XChange\PDF Editor\PXCEditor.exe"),
        ));
        assert!(!should_skip_explicit_windows_launch(
            r"C:\Program Files\PDF-XChange\PDF Editor\PXCEditor.exe",
            Some("progid:PDFXEdit.PDF"),
        ));
        assert!(should_skip_explicit_windows_launch(
            r"C:\Program Files\WindowsApps\Microsoft.Windows.Photos_2024\Photos.exe",
            Some(r"handler-name:C:\Program Files\WindowsApps\Microsoft.Windows.Photos_2024\Photos.exe"),
        ));
        assert!(should_skip_explicit_windows_launch(
            "Microsoft.Windows.Photos_8wekyb3d8bbwe!App",
            Some("handler-name:Microsoft.Windows.Photos_8wekyb3d8bbwe!App"),
        ));
    }
}
