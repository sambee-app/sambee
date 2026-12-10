/**
 * Root application component for Sambee Companion.
 *
 * The companion app runs primarily as a system tray application. This webview
 * provides app selection, preferences, and durable automatic-edit recovery.
 *
 * The app listens for Tauri events to determine which view to show:
 * - "show-app-picker" → displays the AppPicker for a given file extension
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { useCallback, useEffect, useState } from "preact/hooks";
import { AppPicker } from "./components/AppPicker";
import { NativeEditStatus } from "./components/NativeEditStatus";
import { Preferences } from "./components/Preferences";
import { useI18n } from "./i18n/useI18n";
import { log } from "./lib/logger";
import type { NativeApp } from "./types";

/** Payload sent with the "show-app-picker" Tauri event. */
interface AppPickerEventPayload {
  /** File extension without leading dot (e.g. "docx"). */
  extension: string;
  /** Opaque request ID that must be echoed back with the result. */
  request_id: string;
  /** Whether the native app picker must always be shown. */
  force_picker?: boolean;
}

/** Possible view states for the companion webview. */
type ViewState =
  | { kind: "idle" }
  | { kind: "app-picker"; extension: string; requestId: string }
  | { kind: "preferences" }
  | { kind: "status" };

//
// App
//
/**
 * Root component. Switches between idle and dialog views based on Tauri events.
 */
export function App() {
  const { t } = useI18n();
  const [view, setView] = useState<ViewState>({ kind: "idle" });

  // Listen for Tauri events from the Rust backend
  useEffect(() => {
    let disposed = false;

    const unlistenPicker = listen<AppPickerEventPayload>("show-app-picker", (event) => {
      setView({
        kind: "app-picker",
        extension: event.payload.extension,
        requestId: event.payload.request_id,
      });
    });

    const unlistenPreferences = listen("show-preferences", () => {
      setView({ kind: "preferences" });
    });

    const unlistenStatus = listen("show-status", () => {
      setView({ kind: "status" });
    });

    const unlistenHidden = listen("companion-main-window-hidden", () => {
      setView((current) => (current.kind === "status" ? { kind: "idle" } : current));
    });

    void Promise.all([unlistenPicker, unlistenPreferences, unlistenStatus, unlistenHidden]).then(async () => {
      if (disposed) {
        return;
      }

      try {
        const pendingPicker = await invoke<AppPickerEventPayload | null>("consume_pending_app_picker");
        if (!disposed && pendingPicker) {
          setView({
            kind: "app-picker",
            extension: pendingPicker.extension,
            requestId: pendingPicker.request_id,
          });
        }
      } catch (err) {
        log.warn("Failed to consume pending app picker state:", err);
      }
    });

    return () => {
      disposed = true;
      unlistenPicker.then((fn) => fn());
      unlistenPreferences.then((fn) => fn());
      unlistenStatus.then((fn) => fn());
      unlistenHidden.then((fn) => fn());
    };
  }, []);

  //
  // handleAppSelected
  //
  /** Called when the user picks an app in the AppPicker. */
  const handleAppSelected = useCallback(
    async (app: NativeApp, _alwaysUse: boolean) => {
      if (view.kind !== "app-picker") return;

      try {
        await invoke("respond_app_selection", {
          requestId: view.requestId,
          executable: app.executable,
          appName: app.name,
          handlerId: app.handler_id ?? null,
        });
      } catch (err) {
        log.error("Failed to send app selection:", err);
      }

      setView((current) => (current.kind === "app-picker" && current.requestId === view.requestId ? { kind: "idle" } : current));
    },
    [view]
  );

  //
  // handleCancel
  //
  /** Called when the user cancels the AppPicker. */
  const handleCancel = useCallback(async () => {
    if (view.kind !== "app-picker") return;
    try {
      await invoke("respond_app_selection", {
        requestId: view.requestId,
        executable: "",
        appName: "",
      });
    } catch (err) {
      log.error("Failed to send app picker cancellation:", err);
    }

    setView((current) => (current.kind === "app-picker" && current.requestId === view.requestId ? { kind: "idle" } : current));
  }, [view]);

  const handleViewClose = useCallback(() => {
    void invoke("hide_window", { label: getCurrentWindow().label })
      .then(() => {
        setView((current) => (current.kind === "status" ? { kind: "idle" } : current));
      })
      .catch((err) => {
        log.warn("Failed to hide Companion window:", err);
        setView({ kind: "idle" });
      });
  }, []);

  switch (view.kind) {
    case "app-picker":
      return <AppPicker extension={view.extension} onSelect={handleAppSelected} onCancel={handleCancel} />;
    case "preferences":
      return <Preferences onClose={handleViewClose} onOpenStatus={() => setView({ kind: "status" })} />;
    case "status":
      return <NativeEditStatus onClose={handleViewClose} />;
    default:
      return (
        <div class="app">
          <h1>{t("app.title")}</h1>
          <p>{t("app.idleMessage")}</p>
        </div>
      );
  }
}
