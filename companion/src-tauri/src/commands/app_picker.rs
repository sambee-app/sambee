//! Tauri commands for querying and selecting native applications.
//!
//! Exposes `get_apps_for_file` to the frontend, which enumerates native
//! desktop applications that can open a given file extension.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use crate::app_registry::{get_registry, NativeApp};
use crate::{PendingAppPickerRequest, PendingMainWindowAppPicker};

/// A native application selected by the user or resolved from preferences.
#[derive(Debug, Clone)]
pub struct SelectedApp {
    pub executable: String,
    pub handler_id: Option<String>,
    pub name: String,
}

/// Pending one-shot app-picker responses shared with the main webview.
#[derive(Debug, Default, Clone)]
pub struct PendingAppSelections {
    inner: Arc<RwLock<HashMap<String, tokio::sync::oneshot::Sender<Option<SelectedApp>>>>>,
}

impl PendingAppSelections {
    pub fn insert(&self, key: String, sender: tokio::sync::oneshot::Sender<Option<SelectedApp>>) {
        let mut pending = self.inner.write().expect("Pending app selections lock poisoned");
        pending.insert(key, sender);
    }

    pub fn respond(&self, key: &str, value: Option<SelectedApp>) -> bool {
        let mut pending = self.inner.write().expect("Pending app selections lock poisoned");
        pending.remove(key).is_some_and(|sender| {
            let _ = sender.send(value);
            true
        })
    }
}

//
// get_apps_for_file
//
/// Returns a list of native applications that can open files with the given extension.
///
/// The extension should be provided without a leading dot (e.g. "docx", "png").
/// The default handler (if any) is marked with `is_default: true` and listed first.
#[tauri::command]
pub fn get_apps_for_file(extension: String) -> Vec<NativeApp> {
    let registry = get_registry();
    registry.apps_for_extension(&extension)
}

#[tauri::command]
pub fn consume_pending_app_picker(pending_app_picker: tauri::State<'_, PendingMainWindowAppPicker>) -> Option<PendingAppPickerRequest> {
    pending_app_picker.get()
}
