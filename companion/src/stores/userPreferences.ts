/**
 * User preferences store for global companion settings.
 *
 * Persists user-configurable options via the Tauri store plugin.
 * Separate from appPreferences.ts which handles per-extension app
 * associations.
 *
 * Automatic native-edit conflicts and retained-copy lifetime are managed from
 * durable runtime state, not as global preferences.
 */

import { load } from "@tauri-apps/plugin-store";

// ─────────────────────────────────────────────────────────────────────────────
// Constants
// ─────────────────────────────────────────────────────────────────────────────

/** Name of the store file persisted on disk. */
const STORE_FILE = "user-preferences.json";

/** Key within the store for the full preferences object. */
const PREFERENCES_KEY = "userPreferences";

// ─────────────────────────────────────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────────────────────────────────────

/** Release channel used for Companion self-updates. */
export type CompanionUpdateChannel = "stable" | "beta" | "test";

/**
 * Full user preferences object.
 */
export interface UserPreferences {
  /** Legacy trusted Sambee server URLs (kept for compatibility). */
  allowedServers: string[];

  /** Whether the companion should start automatically when the user signs in. */
  autoStartOnLogin: boolean;

  /** Whether to show desktop notifications for edit events. */
  showNotifications: boolean;

  /** Which promoted update feed the companion should use. */
  companionUpdateChannel: CompanionUpdateChannel;
}

/** Default preferences for a fresh install. */
const DEFAULT_PREFERENCES: UserPreferences = {
  allowedServers: [],
  autoStartOnLogin: false,
  showNotifications: true,
  companionUpdateChannel: "stable",
};

// ─────────────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────────────

//
// getUserPreferences
//
/**
 * Load the full user preferences, falling back to defaults for any
 * missing keys.
 */
export async function getUserPreferences(): Promise<UserPreferences> {
  const store = await load(STORE_FILE);
  const saved = await store.get<Partial<UserPreferences>>(PREFERENCES_KEY);
  const preferences = { ...DEFAULT_PREFERENCES, ...saved } as UserPreferences;
  return {
    allowedServers: preferences.allowedServers,
    autoStartOnLogin: preferences.autoStartOnLogin,
    showNotifications: preferences.showNotifications,
    companionUpdateChannel: preferences.companionUpdateChannel,
  };
}

//
// saveUserPreferences
//
/**
 * Persist the entire user preferences object.
 *
 * @param prefs - Complete preferences to save.
 */
export async function saveUserPreferences(prefs: UserPreferences): Promise<void> {
  const store = await load(STORE_FILE);
  await store.set(PREFERENCES_KEY, prefs);
  await store.save();
}

//
// addAllowedServer
//
/**
 * Add a server URL to the trusted allowlist (no-op if already present).
 *
 * @param serverUrl - Full URL (e.g. "https://sambee.example.com").
 */
export async function addAllowedServer(serverUrl: string): Promise<void> {
  const prefs = await getUserPreferences();
  const normalized = serverUrl.replace(/\/+$/, "");
  if (!prefs.allowedServers.includes(normalized)) {
    prefs.allowedServers.push(normalized);
    await saveUserPreferences(prefs);
  }
}

//
// removeAllowedServer
//
/**
 * Remove a server URL from the trusted allowlist.
 *
 * @param serverUrl - Full URL to remove.
 */
export async function removeAllowedServer(serverUrl: string): Promise<void> {
  const prefs = await getUserPreferences();
  const normalized = serverUrl.replace(/\/+$/, "");
  prefs.allowedServers = prefs.allowedServers.filter((s) => s !== normalized);
  await saveUserPreferences(prefs);
}

//
// isServerAllowed
//
/**
 * Check whether a server URL is in the trusted allowlist.
 *
 * @param serverUrl - URL to check.
 * @returns true if the server is trusted.
 */
export async function isServerAllowed(serverUrl: string): Promise<boolean> {
  const prefs = await getUserPreferences();
  const normalized = serverUrl.replace(/\/+$/, "");
  return prefs.allowedServers.includes(normalized);
}
