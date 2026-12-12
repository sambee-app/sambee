/**
 * Preferences panel for the Sambee Companion app.
 *
 * Displays paired-browser management, automatic SMB storage, startup state,
 * updates, notifications, and managed localization.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { disable as disableAutostart, enable as enableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { type CompanionLocalizationState, canonicalizeLocale, getCurrentRegionalLocale, translate } from "../i18n";
import { useI18n } from "../i18n/useI18n";
import { log } from "../lib/logger";
import { type CompanionUpdateStatus, fetchCompanionUpdateStatus, installCompanionUpdate } from "../lib/updateCheck";
import type { CompanionUpdateChannel, UserPreferences } from "../stores/userPreferences";
import { getUserPreferences, saveUserPreferences } from "../stores/userPreferences";
import type { NativeEditStorageSummary } from "../types";
import { ModalDialog } from "./ModalDialog";
import "../styles/preferences.css";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

const GIB = 1024 * 1024 * 1024;
const MIN_STORAGE_BUDGET_GIB = 1;
const MAX_STORAGE_BUDGET_GIB = 4096;

/** Duration (ms) to show the "Saved" indicator after a change. */
const SAVED_INDICATOR_MS = 1500;

// ─────────────────────────────────────────────────────────────────────────────
// Props
// ─────────────────────────────────────────────────────────────────────────────

interface PreferencesProps {
  /** Called when the user closes the preferences panel. */
  onClose: () => void;
  /** Opens the durable recovery and storage view. */
  onOpenStatus?: () => void;
}

type UpdateActionState =
  | { kind: "idle" }
  | { kind: "checking" }
  | { kind: "up-to-date"; currentVersion: string; checkedChannel: CompanionUpdateChannel }
  | { kind: "available"; status: CompanionUpdateStatus; checkedChannel: CompanionUpdateChannel }
  | { kind: "installing"; status: CompanionUpdateStatus; checkedChannel: CompanionUpdateChannel }
  | { kind: "installed"; version: string | null; checkedChannel: CompanionUpdateChannel }
  | { kind: "error"; message: string; checkedChannel: CompanionUpdateChannel };

interface NativeDirectoryPolicyStatus {
  status: string;
  authoritative_origin: string | null;
  results: {
    localization: "delivery_failed" | "synchronized" | "defaults_active";
  };
  sections: {
    directory_index?: { marker: string };
    localization?: { result: "delivery_failed" | "synchronized"; origin: string | null };
  };
  message: string | null;
}

const SETTINGS_STATUS_CHANGED_EVENT = "settings-status-changed";

function useNativeSettingsStatus() {
  const [status, setStatus] = useState<NativeDirectoryPolicyStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setStatus((await invoke<NativeDirectoryPolicyStatus>("get_native_directory_policy_status")) ?? null);
      setError(null);
    } catch {
      setError(translate("preferences.directoryPolicy.unavailable"));
    }
  }, []);
  useEffect(() => {
    void load();
    const unlisten = listen(SETTINGS_STATUS_CHANGED_EVENT, () => {
      void load();
    }).catch((err) => {
      log.warn("Failed to subscribe to settings status updates:", err);
      return null;
    });
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("focus", onFocus);
      void unlisten.then((dispose) => dispose?.());
    };
  }, [load]);
  return { status, error, load };
}

function DirectoryPolicyPreferences({ status, error, load }: ReturnType<typeof useNativeSettingsStatus>) {
  return (
    <div class="preferences__section">
      <span class="preferences__section-title">{translate("preferences.directoryPolicy.title")}</span>
      <div class="preferences__field">
        <span class="preferences__hint" role="status">
          {error ??
            status?.message ??
            (!status
              ? translate("preferences.directoryPolicy.loading")
              : status.authoritative_origin
                ? translate("preferences.directoryPolicy.active")
                : translate("preferences.directoryPolicy.defaults"))}
        </span>
        {status?.authoritative_origin && (
          <dl class="preferences__status-grid">
            <div class="preferences__status-row">
              <dt class="preferences__status-label">{translate("preferences.directoryPolicy.owner")}</dt>
              <dd class="preferences__status-value preferences__status-value--code">{status.authoritative_origin}</dd>
            </div>
            <div class="preferences__status-row">
              <dt class="preferences__status-label">{translate("preferences.directoryPolicy.revision")}</dt>
              <dd class="preferences__status-value">{status.sections.directory_index?.marker ?? "-"}</dd>
            </div>
          </dl>
        )}
        <div class="preferences__confirm-actions">
          <button type="button" class="preferences__confirm-btn preferences__confirm-btn--ghost" onClick={() => void load()}>
            {translate("preferences.directoryPolicy.refresh")}
          </button>
        </div>
      </div>
    </div>
  );
}

function getErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message) {
    return error.message;
  }

  if (typeof error === "string" && error.length > 0) {
    return error;
  }

  return translate("preferences.updateStatus.unknownError");
}

// ─────────────────────────────────────────────────────────────────────────────
// Component
// ─────────────────────────────────────────────────────────────────────────────

//
// Preferences
//
/**
 * Full-panel preferences editor.
 *
 * Settings are loaded once on mount and auto-saved on every change.
 * A brief "Saved" indicator flashes after each successful save.
 */
export function Preferences({ onClose, onOpenStatus }: PreferencesProps) {
  useI18n();
  const updateChannelLabels: Record<CompanionUpdateChannel, string> = {
    stable: translate("preferences.updateChannels.stable"),
    beta: translate("preferences.updateChannels.beta"),
    test: translate("preferences.updateChannels.test"),
  };
  const [prefs, setPrefs] = useState<UserPreferences | null>(null);
  const [pairedOrigins, setPairedOrigins] = useState<string[]>([]);
  const [syncedLocalization, setSyncedLocalization] = useState<CompanionLocalizationState | null>(null);
  const [loading, setLoading] = useState(true);
  const [showSaved, setShowSaved] = useState(false);
  const [changingAutostart, setChangingAutostart] = useState(false);
  const [pendingUnpairOrigin, setPendingUnpairOrigin] = useState<string | null>(null);
  const [unpairingOrigin, setUnpairingOrigin] = useState<string | null>(null);
  const [pendingUpdateChannel, setPendingUpdateChannel] = useState<CompanionUpdateChannel | null>(null);
  const [updateActionState, setUpdateActionState] = useState<UpdateActionState>({ kind: "idle" });
  const [lastCheckedAt, setLastCheckedAt] = useState<string | null>(null);
  const [storageSummary, setStorageSummary] = useState<NativeEditStorageSummary | null>(null);
  const [storageBudget, setStorageBudget] = useState("");
  const [storageBudgetError, setStorageBudgetError] = useState<string | null>(null);
  const [savingStorageBudget, setSavingStorageBudget] = useState(false);
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const nativeSettingsStatus = useNativeSettingsStatus();
  const savedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelUnpairButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelUpdateChannelButtonRef = useRef<HTMLButtonElement | null>(null);

  // ── Load preferences on mount ───────────────────────────────────────

  useEffect(() => {
    Promise.all([
      getUserPreferences(),
      invoke<string[]>("get_paired_origins"),
      invoke<CompanionLocalizationState | null>("get_synced_localization"),
      invoke<NativeEditStorageSummary | null>("get_native_edit_storage_summary").catch((error) => {
        log.warn("Automatic SMB storage status is unavailable:", error);
        return null;
      }),
    ])
      .then(async ([storedPrefs, origins, localization, summary]) => {
        let autoStartOnLogin = storedPrefs.autoStartOnLogin;

        try {
          autoStartOnLogin = await isAutostartEnabled();
        } catch (err) {
          log.error("Failed to read autostart state:", err);
        }

        const resolvedPrefs = storedPrefs.autoStartOnLogin === autoStartOnLogin ? storedPrefs : { ...storedPrefs, autoStartOnLogin };

        setPrefs(resolvedPrefs);
        setPairedOrigins(origins);
        setSyncedLocalization(localization);
        setStorageSummary(summary);
        if (summary?.budgetBytes === null) {
          setStorageBudget("");
          setStorageBudgetError(
            translate("preferences.storageBudget.invalid", { min: MIN_STORAGE_BUDGET_GIB, max: MAX_STORAGE_BUDGET_GIB })
          );
        } else if (summary) {
          setStorageBudget(String(summary.budgetBytes / GIB));
        }
        setLoading(false);

        if (resolvedPrefs !== storedPrefs) {
          try {
            await saveUserPreferences(resolvedPrefs);
          } catch (err) {
            log.error("Failed to reconcile autostart preference:", err);
          }
        }
      })
      .catch((err) => {
        log.error("Failed to load preferences:", err);
        setLoading(false);
      });

    const unlistenLocalization = listen<CompanionLocalizationState>("localization-updated", (event) => {
      setSyncedLocalization(event.payload);
    }).catch((err) => {
      log.warn("Failed to subscribe to localization updates:", err);
      return null;
    });

    return () => {
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      void unlistenLocalization.then((fn) => fn?.());
    };
  }, []);

  useEffect(() => {
    if (!pendingUnpairOrigin) {
      return;
    }

    cancelUnpairButtonRef.current?.focus();
  }, [pendingUnpairOrigin]);

  useEffect(() => {
    if (!pendingUpdateChannel) {
      return;
    }

    cancelUpdateChannelButtonRef.current?.focus();
  }, [pendingUpdateChannel]);

  useEffect(() => {
    if (!prefs) {
      return;
    }

    setUpdateActionState({ kind: "idle" });
    setLastCheckedAt(null);
  }, [prefs?.companionUpdateChannel]);

  // ── Auto-save helper ────────────────────────────────────────────────

  //
  // persistPrefs
  //
  /**
   * Save the given preferences and flash the "Saved" indicator.
   */
  const persistPrefs = useCallback(async (updated: UserPreferences) => {
    setPrefs(updated);
    try {
      await saveUserPreferences(updated);
      setPreferenceError(null);
      setShowSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setShowSaved(false), SAVED_INDICATOR_MS);
    } catch (err) {
      log.error("Failed to save preferences:", err);
      setPreferenceError(getErrorMessage(err));
    }
  }, []);

  // ── Handlers ────────────────────────────────────────────────────────

  //
  // handleNotificationsChange
  //
  const handleNotificationsChange = useCallback(() => {
    if (!prefs) return;
    persistPrefs({ ...prefs, showNotifications: !prefs.showNotifications });
  }, [prefs, persistPrefs]);

  const handleAutostartChange = useCallback(async () => {
    if (!prefs || changingAutostart) {
      return;
    }

    const previousPrefs = prefs;
    const updatedPrefs = {
      ...prefs,
      autoStartOnLogin: !prefs.autoStartOnLogin,
    };

    setChangingAutostart(true);
    setPrefs(updatedPrefs);

    try {
      if (updatedPrefs.autoStartOnLogin) {
        await enableAutostart();
      } else {
        await disableAutostart();
      }

      await persistPrefs(updatedPrefs);
    } catch (err) {
      setPrefs(previousPrefs);
      log.error("Failed to update autostart preference:", err);
    } finally {
      setChangingAutostart(false);
    }
  }, [changingAutostart, persistPrefs, prefs]);

  const handleUpdateChannelChange = useCallback(
    (e: Event) => {
      if (!prefs) {
        return;
      }

      const nextChannel = (e.target as HTMLSelectElement).value as CompanionUpdateChannel;
      if (nextChannel === prefs.companionUpdateChannel) {
        return;
      }

      if (prefs.companionUpdateChannel === "stable" && nextChannel !== "stable") {
        setPendingUpdateChannel(nextChannel);
        return;
      }

      setUpdateActionState({ kind: "idle" });
      void persistPrefs({ ...prefs, companionUpdateChannel: nextChannel });
    },
    [persistPrefs, prefs]
  );

  const handleCheckForUpdates = useCallback(async () => {
    if (!prefs || updateActionState.kind === "checking" || updateActionState.kind === "installing") {
      return;
    }

    const checkedChannel = prefs.companionUpdateChannel;
    setUpdateActionState({ kind: "checking" });

    try {
      const status = await fetchCompanionUpdateStatus(checkedChannel);
      setLastCheckedAt(new Date().toISOString());

      if (status.available) {
        log.info(`Manual companion update check found ${status.version ?? "an update"} on ${checkedChannel}.`);
        setUpdateActionState({ kind: "available", status, checkedChannel });
      } else {
        setUpdateActionState({
          kind: "up-to-date",
          currentVersion: status.currentVersion,
          checkedChannel,
        });
      }
    } catch (err) {
      log.error("Failed to check for companion updates:", err);
      setLastCheckedAt(new Date().toISOString());
      setUpdateActionState({
        kind: "error",
        message: getErrorMessage(err),
        checkedChannel,
      });
    }
  }, [prefs, updateActionState.kind]);

  const handleInstallUpdate = useCallback(async () => {
    if (updateActionState.kind !== "available") {
      return;
    }

    const { checkedChannel, status } = updateActionState;
    setUpdateActionState({ kind: "installing", status, checkedChannel });

    try {
      await installCompanionUpdate(checkedChannel);
      setUpdateActionState({
        kind: "installed",
        version: status.version,
        checkedChannel,
      });
    } catch (err) {
      log.error("Failed to install companion update:", err);
      setUpdateActionState({
        kind: "error",
        message: getErrorMessage(err),
        checkedChannel,
      });
    }
  }, [updateActionState]);

  const persistStorageBudget = useCallback(async () => {
    if (!storageBudget || savingStorageBudget) return;
    const value = Number(storageBudget);
    if (!Number.isFinite(value) || value < MIN_STORAGE_BUDGET_GIB || value > MAX_STORAGE_BUDGET_GIB) {
      setStorageBudgetError(
        translate("preferences.storageBudget.invalid", {
          min: MIN_STORAGE_BUDGET_GIB,
          max: MAX_STORAGE_BUDGET_GIB,
        })
      );
      return;
    }
    const budgetBytes = Math.round(value * GIB);
    setSavingStorageBudget(true);
    try {
      const summary = await invoke<NativeEditStorageSummary>("set_native_edit_storage_budget", { budgetBytes });
      if (summary.budgetBytes === null) {
        setStorageBudgetError(translate("preferences.storageBudget.unavailable"));
        return;
      }
      setStorageSummary(summary);
      setStorageBudget(String(summary.budgetBytes / GIB));
      setStorageBudgetError(null);
      setShowSaved(true);
      if (savedTimerRef.current) clearTimeout(savedTimerRef.current);
      savedTimerRef.current = setTimeout(() => setShowSaved(false), SAVED_INDICATOR_MS);
    } catch (error) {
      setStorageBudgetError(getErrorMessage(error));
    } finally {
      setSavingStorageBudget(false);
    }
  }, [savingStorageBudget, storageBudget]);

  //
  const handleConfirmUnpair = useCallback(async () => {
    if (!pendingUnpairOrigin) {
      return;
    }

    const origin = pendingUnpairOrigin;
    setUnpairingOrigin(origin);
    try {
      await invoke("unpair_origin", { origin });
      const [origins, localization] = await Promise.all([
        invoke<string[]>("get_paired_origins"),
        invoke<CompanionLocalizationState | null>("get_synced_localization"),
      ]);
      setPairedOrigins(origins);
      setSyncedLocalization(localization);
      nativeSettingsStatus.load();
    } catch (err) {
      log.error("Failed to unpair origin:", err);
    } finally {
      setPendingUnpairOrigin(null);
      setUnpairingOrigin(null);
    }
  }, [nativeSettingsStatus.load, pendingUnpairOrigin]);

  const handleCancelUnpair = useCallback(() => {
    if (unpairingOrigin) {
      return;
    }

    setPendingUnpairOrigin(null);
  }, [unpairingOrigin]);

  const handleConfirmUpdateChannel = useCallback(async () => {
    if (!prefs || !pendingUpdateChannel) {
      return;
    }

    await persistPrefs({
      ...prefs,
      companionUpdateChannel: pendingUpdateChannel,
    });
    setPendingUpdateChannel(null);
  }, [pendingUpdateChannel, persistPrefs, prefs]);

  const handleCancelUpdateChannel = useCallback(() => {
    setPendingUpdateChannel(null);
  }, []);

  const updateStatusPublishedAt =
    updateActionState.kind === "available" || updateActionState.kind === "installing" ? updateActionState.status.publishedAt : null;

  const localizedUpdatePublishedAt = updateStatusPublishedAt
    ? new Date(updateStatusPublishedAt).toLocaleString(getCurrentRegionalLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : null;

  const localizedLastCheckedAt = lastCheckedAt
    ? new Date(lastCheckedAt).toLocaleString(getCurrentRegionalLocale(), {
        dateStyle: "medium",
        timeStyle: "short",
      })
    : null;

  const showInstallButton = updateActionState.kind === "available" || updateActionState.kind === "installing";
  const isUpdateBusy = updateActionState.kind === "checking" || updateActionState.kind === "installing";

  const syncedRegionalLocale = canonicalizeLocale(syncedLocalization?.regional_locale);
  const localizedUpdatedAt =
    syncedLocalization && syncedRegionalLocale
      ? new Date(syncedLocalization.updated_at).toLocaleString(syncedRegionalLocale, {
          dateStyle: "medium",
          timeStyle: "short",
        })
      : null;
  const authority = nativeSettingsStatus.status?.authoritative_origin ?? null;
  const localizationSection = nativeSettingsStatus.status?.sections.localization;
  const localizationResult = nativeSettingsStatus.status?.results.localization;
  const localizationBadge = !authority
    ? "none"
    : localizationResult === "delivery_failed"
      ? "failed"
      : localizationResult === "synchronized" && localizationSection?.origin === authority
        ? "synchronized"
        : "waiting";
  const localizationBadgeKey =
    localizationBadge === "failed"
      ? "preferences.localizationStatus.failedBadge"
      : localizationBadge === "waiting"
        ? "preferences.localizationStatus.waitingBadge"
        : localizationBadge === "none"
          ? "preferences.localizationStatus.noneBadge"
          : "preferences.localizationStatus.syncedBadge";

  // ── Render ──────────────────────────────────────────────────────────

  if (loading || !prefs) {
    return (
      <div class="preferences">
        <p>{translate("preferences.loading")}</p>
      </div>
    );
  }

  return (
    <div class="preferences">
      {/* ── Header ── */}
      <div class="preferences__header">
        <h2 class="preferences__title">{translate("preferences.title")}</h2>
        <button type="button" class="preferences__close-btn" onClick={onClose} title={translate("preferences.closeTitle")}>
          ✕
        </button>
      </div>

      {/* ── Paired Browsers ── */}
      <div class="preferences__section">
        <span class="preferences__section-title">{translate("preferences.sections.pairedBrowsers")}</span>
        <div class="preferences__field">
          <dl class="preferences__status-grid">
            <div class="preferences__status-row">
              <dt class="preferences__status-label">{translate("preferences.settingsSource.label")}</dt>
              <dd class="preferences__status-value preferences__status-value--code">
                {authority ?? translate("preferences.settingsSource.none")}
              </dd>
            </div>
          </dl>
          <span class="preferences__hint">{translate("preferences.pairedBrowsersHint")}</span>
          {pairedOrigins.length > 0 ? (
            <div class="preferences__server-list">
              {pairedOrigins.map((origin) => (
                <div key={origin} class="preferences__server-item">
                  <div>
                    <span class="preferences__server-url">{origin}</span>
                    {authority === origin && (
                      <span class="preferences__status-badge">{translate("preferences.settingsSource.managesSettings")}</span>
                    )}
                  </div>
                  <button
                    type="button"
                    class="preferences__server-remove-btn"
                    onClick={() => setPendingUnpairOrigin(origin)}
                    title={translate("preferences.unpairTitle")}
                    disabled={unpairingOrigin === origin}
                  >
                    {unpairingOrigin === origin ? translate("preferences.confirmUnpair.unpairing") : translate("preferences.unpairButton")}
                  </button>
                </div>
              ))}
            </div>
          ) : (
            <span class="preferences__server-empty">{translate("preferences.pairedBrowsersEmpty")}</span>
          )}
        </div>
      </div>

      <hr class="preferences__divider" />

      <DirectoryPolicyPreferences {...nativeSettingsStatus} />
      <hr class="preferences__divider" />

      {/* ── Localization Sync ── */}
      <div class="preferences__section">
        <div class="preferences__section-heading">
          <span class="preferences__section-title">{translate("preferences.sections.localization")}</span>
          <span class="preferences__status-badge">{translate(localizationBadgeKey)}</span>
        </div>
        <div class="preferences__field">
          <span class="preferences__hint">{translate("preferences.localizationStatusHint")}</span>
          {syncedLocalization ? (
            <dl class="preferences__status-grid">
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.localizationStatus.languageLabel")}</dt>
                <dd class="preferences__status-value">{syncedLocalization.language}</dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.localizationStatus.regionalLocaleLabel")}</dt>
                <dd class="preferences__status-value">{syncedLocalization.regional_locale}</dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.localizationStatus.updatedAtLabel")}</dt>
                <dd class="preferences__status-value">{localizedUpdatedAt ?? syncedLocalization.updated_at}</dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.localizationStatus.appliedFromLabel")}</dt>
                <dd class="preferences__status-value preferences__status-value--code">{syncedLocalization.source_origin}</dd>
              </div>
            </dl>
          ) : (
            <span class="preferences__server-empty">{translate("preferences.localizationStatus.empty")}</span>
          )}
        </div>
      </div>

      <hr class="preferences__divider" />

      {/* ── Automatic SMB storage ── */}
      <div class="preferences__section">
        <span class="preferences__section-title">{translate("preferences.sections.automaticStorage")}</span>
        <div class="preferences__field">
          <label class="preferences__label" htmlFor="storage-budget">
            {translate("preferences.storageBudget.label")}
          </label>
          <input
            id="storage-budget"
            type="number"
            class="preferences__number-input"
            min={MIN_STORAGE_BUDGET_GIB}
            max={MAX_STORAGE_BUDGET_GIB}
            step="1"
            value={storageBudget}
            disabled={!storageSummary || savingStorageBudget}
            aria-invalid={storageBudgetError ? "true" : "false"}
            aria-describedby={storageBudgetError ? "storage-budget-error" : "storage-budget-hint"}
            onInput={(event) => {
              setStorageBudget(event.currentTarget.value);
              setStorageBudgetError(null);
            }}
            onBlur={() => void persistStorageBudget()}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                void persistStorageBudget();
              }
            }}
          />
          <span id="storage-budget-hint" class="preferences__hint">
            {translate("preferences.storageBudget.hint")}
          </span>
          {storageBudgetError && (
            <span id="storage-budget-error" class="preferences__error" role="alert">
              {storageBudgetError}
            </span>
          )}
          {storageSummary ? (
            <div class="preferences__storage-row">
              <span class="preferences__hint">
                {storageSummary.budgetBytes !== null &&
                  translate("preferences.storageBudget.status", {
                    used: (storageSummary.totalCharged / GIB).toFixed(1),
                    budget: (storageSummary.budgetBytes / GIB).toFixed(1),
                  })}
              </span>
              {onOpenStatus && (
                <button type="button" class="preferences__action-btn preferences__action-btn--secondary" onClick={onOpenStatus}>
                  {translate("preferences.storageBudget.openStatus")}
                </button>
              )}
            </div>
          ) : (
            <span class="preferences__hint">{translate("preferences.storageBudget.unavailable")}</span>
          )}
        </div>
      </div>

      <hr class="preferences__divider" />

      {/* ── Startup ── */}
      <div class="preferences__section">
        <span class="preferences__section-title">{translate("preferences.sections.startup")}</span>
        <label class="preferences__checkbox-row">
          <input type="checkbox" checked={prefs.autoStartOnLogin} onChange={handleAutostartChange} disabled={changingAutostart} />
          <span class="preferences__label">{translate("preferences.startupLabel")}</span>
        </label>
        <span class="preferences__hint">{translate("preferences.startupHint")}</span>
      </div>

      <hr class="preferences__divider" />

      {/* ── Notifications ── */}
      <div class="preferences__section">
        <span class="preferences__section-title">{translate("preferences.sections.updates")}</span>
        <div class="preferences__field">
          <label class="preferences__label" htmlFor="update-channel">
            {translate("preferences.updateChannelLabel")}
          </label>
          <select id="update-channel" class="preferences__select" value={prefs.companionUpdateChannel} onChange={handleUpdateChannelChange}>
            {(Object.entries(updateChannelLabels) as [CompanionUpdateChannel, string][]).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          <span class="preferences__hint">{translate("preferences.updateChannelHint")}</span>
          {prefs.companionUpdateChannel !== "stable" && (
            <span class="preferences__hint">
              {translate("preferences.preReleaseWarning", { channel: updateChannelLabels[prefs.companionUpdateChannel] })}
            </span>
          )}
          <div class="preferences__update-actions">
            <button
              type="button"
              class="preferences__action-btn preferences__action-btn--secondary"
              onClick={() => {
                void handleCheckForUpdates();
              }}
              disabled={isUpdateBusy}
            >
              {translate(
                updateActionState.kind === "checking" ? "preferences.updateActions.checking" : "preferences.updateActions.checkNow"
              )}
            </button>
            {showInstallButton && (
              <button
                type="button"
                class="preferences__action-btn preferences__action-btn--primary"
                onClick={() => {
                  void handleInstallUpdate();
                }}
                disabled={updateActionState.kind !== "available"}
              >
                {translate(
                  updateActionState.kind === "installing" ? "preferences.updateActions.installing" : "preferences.updateActions.install"
                )}
              </button>
            )}
          </div>
          {localizedLastCheckedAt && (
            <span class="preferences__hint">{translate("preferences.updateStatus.lastChecked", { time: localizedLastCheckedAt })}</span>
          )}
          {updateActionState.kind === "up-to-date" && (
            <dl class="preferences__status-grid preferences__status-grid--updates" aria-live="polite">
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.statusLabel")}</dt>
                <dd class="preferences__status-value">
                  {translate("preferences.updateStatus.upToDate", {
                    channel: updateChannelLabels[updateActionState.checkedChannel],
                  })}
                </dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.currentVersionLabel")}</dt>
                <dd class="preferences__status-value">{updateActionState.currentVersion}</dd>
              </div>
            </dl>
          )}
          {(updateActionState.kind === "available" || updateActionState.kind === "installing") && (
            <dl class="preferences__status-grid preferences__status-grid--updates" aria-live="polite">
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.statusLabel")}</dt>
                <dd class="preferences__status-value">
                  {translate(
                    updateActionState.kind === "installing"
                      ? "preferences.updateStatus.installing"
                      : "preferences.updateStatus.updateAvailable",
                    {
                      channel: updateChannelLabels[updateActionState.checkedChannel],
                      version: updateActionState.status.version ?? translate("preferences.updateStatus.unknownVersion"),
                    }
                  )}
                </dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.currentVersionLabel")}</dt>
                <dd class="preferences__status-value">{updateActionState.status.currentVersion}</dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.latestVersionLabel")}</dt>
                <dd class="preferences__status-value">
                  {updateActionState.status.version ?? translate("preferences.updateStatus.unknownVersion")}
                </dd>
              </div>
              {updateActionState.status.publishedAt && (
                <div class="preferences__status-row">
                  <dt class="preferences__status-label">{translate("preferences.updateStatus.publishedAtLabel")}</dt>
                  <dd class="preferences__status-value">{localizedUpdatePublishedAt ?? updateActionState.status.publishedAt}</dd>
                </div>
              )}
            </dl>
          )}
          {updateActionState.kind === "installed" && (
            <dl class="preferences__status-grid preferences__status-grid--updates" aria-live="polite">
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.statusLabel")}</dt>
                <dd class="preferences__status-value">
                  {translate("preferences.updateStatus.installed", {
                    version: updateActionState.version ?? translate("preferences.updateStatus.unknownVersion"),
                  })}
                </dd>
              </div>
            </dl>
          )}
          {updateActionState.kind === "error" && (
            <dl class="preferences__status-grid preferences__status-grid--updates" aria-live="polite">
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.statusLabel")}</dt>
                <dd class="preferences__status-value">
                  {translate("preferences.updateStatus.checkFailed", {
                    channel: updateChannelLabels[updateActionState.checkedChannel],
                  })}
                </dd>
              </div>
              <div class="preferences__status-row">
                <dt class="preferences__status-label">{translate("preferences.updateStatus.errorLabel")}</dt>
                <dd class="preferences__status-value preferences__status-value--multiline">{updateActionState.message}</dd>
              </div>
            </dl>
          )}
        </div>
      </div>

      <hr class="preferences__divider" />

      {/* ── Notifications ── */}
      <div class="preferences__section">
        <span class="preferences__section-title">{translate("preferences.sections.notifications")}</span>
        <label class="preferences__checkbox-row">
          <input type="checkbox" checked={prefs.showNotifications} onChange={handleNotificationsChange} />
          <span class="preferences__label">{translate("preferences.notificationsLabel")}</span>
        </label>
        <span class="preferences__hint">{translate("preferences.notificationsHint")}</span>
      </div>

      <hr class="preferences__divider" />

      {/* ── Save indicator ── */}
      <div class="preferences__footer">
        {showSaved && <span class="preferences__saved-indicator">{translate("preferences.savedIndicator")}</span>}
        {preferenceError && (
          <span class="preferences__error" role="alert">
            {preferenceError}
          </span>
        )}
      </div>

      {pendingUnpairOrigin && (
        <ModalDialog
          role="alertdialog"
          titleId="unpair-dialog-title"
          onRequestClose={handleCancelUnpair}
          initialFocusRef={cancelUnpairButtonRef}
          panelClassName="preferences__confirm-panel"
        >
          <h3 id="unpair-dialog-title" class="preferences__confirm-title">
            {translate("preferences.confirmUnpair.title")}
          </h3>
          <p class="preferences__confirm-body">
            <strong>{translate("preferences.confirmUnpair.body", { origin: pendingUnpairOrigin })}</strong>
          </p>
          <div class="preferences__confirm-actions">
            <button
              type="button"
              class="preferences__confirm-btn preferences__confirm-btn--ghost"
              ref={cancelUnpairButtonRef}
              onClick={handleCancelUnpair}
              disabled={Boolean(unpairingOrigin)}
            >
              {translate("common.actions.cancel")}
            </button>
            <button
              type="button"
              class="preferences__confirm-btn preferences__confirm-btn--danger"
              onClick={handleConfirmUnpair}
              disabled={Boolean(unpairingOrigin)}
            >
              {unpairingOrigin ? translate("preferences.confirmUnpair.unpairing") : translate("preferences.unpairButton")}
            </button>
          </div>
        </ModalDialog>
      )}

      {pendingUpdateChannel && (
        <ModalDialog
          role="alertdialog"
          titleId="update-channel-dialog-title"
          onRequestClose={handleCancelUpdateChannel}
          initialFocusRef={cancelUpdateChannelButtonRef}
          panelClassName="preferences__confirm-panel"
        >
          <h3 id="update-channel-dialog-title" class="preferences__confirm-title">
            {translate("preferences.confirmUpdateChannel.title")}
          </h3>
          <p class="preferences__confirm-body">
            <strong>
              {translate("preferences.confirmUpdateChannel.body", {
                channel: updateChannelLabels[pendingUpdateChannel],
              })}
            </strong>
          </p>
          <div class="preferences__confirm-actions">
            <button
              type="button"
              class="preferences__confirm-btn preferences__confirm-btn--ghost"
              ref={cancelUpdateChannelButtonRef}
              onClick={handleCancelUpdateChannel}
            >
              {translate("common.actions.cancel")}
            </button>
            <button
              type="button"
              class="preferences__confirm-btn"
              onClick={() => {
                void handleConfirmUpdateChannel();
              }}
            >
              {translate("preferences.confirmUpdateChannel.confirm")}
            </button>
          </div>
        </ModalDialog>
      )}
    </div>
  );
}
