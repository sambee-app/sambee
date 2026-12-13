# Native Editing Auto-Cleanup, Managed Settings, and UI Polish Plan

## Purpose

This document specifies five related improvements to SMB native-app editing and Companion:

1. **Inactivity-based automatic cleanup (Option 1)**: When enabled by synced server policy, automatically stop watching and remove confirmed-clean local copies after a configurable inactivity period (server default: enabled, `8` hours). Before policy is synced from the Sambee backend, automatic cleanup stays disabled in Companion.
2. **Safe per-target directory removal**: Remove empty per-target directories after local copy removal to prevent silent orphan saves from stale editor tabs and avoid empty-folder accumulation.
3. **Centralized Native Editing administration settings**: Add `Settings > Administration > Native Editing` for automatic cleanup enable/disable, retention duration, and storage budget. Move the editable "Automatic SMB storage" setting out of Companion Preferences (leaving a read-only summary) and sync all three values to Companion through the shared settings delivery pipeline.
4. **Companion dialog chrome cleanup**: Remove the redundant top-right `X` close buttons from the Companion **Preferences** and **Companion Status** dialogs because the OS window title bar already provides a close button.
5. **Background sync toolbar badge accuracy**: Replace the browser toolbar badge count (currently all active edit sessions) with the count of files that require sync (unsynced local changes), including `needs_attention` states that have unsynced changes.

---

## Analysis, Design Decisions, and Simplifications

This section documents key constraints, finalized decisions, and deliberate simplifications that keep the implementation small and maintainable.

### 1. Shared Settings Delivery and Backward Compatibility (High Risk if Mishandled)

- **Strict deserialization in older Companions**: `Receipt` in [settings.rs](../companion/src-tauri/src/server/directory_policy/settings.rs) uses `#[serde(deny_unknown_fields)]`. If the backend sends a `native_edit` field to an older Companion that did not request it, receipt deserialization fails for all sections.
  - **Mitigation**: Mirror the `filesystem_search` capability check. Frontend checks `status.results && Object.hasOwn(status.results, "native_edit")` before requesting `"native_edit"`. Backend includes `native_edit` in metadata, grants, and receipts only when explicitly requested.
  - **Clean optional section serialization**: Instead of creating combinatorial Pydantic subclasses (`SearchAndNativeEditSettingsMetadata`, etc.) in [companion_settings.py](../backend/app/models/companion_settings.py), keep optional top-level `filesystem_search` and `native_edit` fields and omit only top-level `None` section fields on serialization (do **not** use recursive `response_model_exclude_none=True`, which would strip `user_scope: null` inside `SectionMarker`).
- **No separate JSON contract layer (Simplification)**: Unlike `directory-index` and `filesystem-search`, Native Editing policy has only three small fields (`storage_budget_gib`, `auto_cleanup_enabled`, `cleanup_retention_hours`). Avoid adding a new `shared/native-edit-policy/contract.json` file and cross-language JSON loaders. Define named constants directly in [system_setting_definitions.py](../backend/app/core/system_setting_definitions.py) (backend) and [settings.rs](../companion/src-tauri/src/server/directory_policy/settings.rs) (Companion). Frontend reads `min_value`, `max_value`, and `default_value` dynamically from `GET /api/admin/settings/native-edit`, matching [FilesystemSearchSettings.tsx](../frontend/src/pages/FilesystemSearchSettings.tsx).
- **Settings authority scope**: Companion designates one paired origin as settings authority ([pairing.rs](../companion/src-tauri/src/server/pairing.rs)). The `native_edit` section applies Companion-wide from that authoritative server.

### 2. No Default Auto-Cleanup Policy in Companion and Moving "Automatic SMB Storage"

- **No default auto-cleanup policy before server sync**:
  - The Sambee backend defines administrator defaults (`storage_budget_gib = 32`, `auto_cleanup_enabled = true`, `cleanup_retention_hours = 8`) for `Settings > Administration > Native Editing`.
  - Companion does **not** activate a default auto-cleanup policy on its own. `AutomaticNativeEditRuntime` starts with `managed_policy: Option<NativeEditPolicy> = None`. **Before a `native_edit` policy is restored from previously synced storage (`restore_managed()`) or delivered live from the Sambee backend (`apply_settings()`), automatic cleanup stays strictly disabled.**
  - For disk admission only, storage accounting keeps its existing unmanaged admission cap (`DEFAULT_STORAGE_BUDGET_BYTES = 32 GiB`) until synced policy replaces it, so native editing continues to work on older servers or during first-open before settings sync completes.
- **Startup ordering**: In [lib.rs](../companion/src-tauri/src/lib.rs), `AutomaticNativeEditRuntime::start()` runs before `server::start_server()` calls `DirectoryPolicyState::restore_managed()`. Starting the runtime with `managed_policy = None` (auto-cleanup disabled) and pushing the restored/updated policy into `app.try_state::<AutomaticNativeEditRuntime>()` inside `restore_managed()` and `apply_settings()` resolves the startup order cleanly.
- **Retiring legacy local budget storage (Simplification)**: Remove `storage-accounting.json` (`STORAGE_LEDGER_JOURNAL`) reads/writes, `set_storage_budget`, and the `set_native_edit_storage_budget` Tauri command. Keep `AttentionReason::StorageBudgetInvalid` deserializable in [automatic.rs](../companion/src-tauri/src/sync/automatic.rs) so older journals on disk remain readable, update its message so it no longer directs users to Companion Preferences, and clear stale `StorageBudgetInvalid` attention on startup/policy update once a valid budget is active.
- **Per-machine disk trade-off**: One server-wide storage budget applies to all users paired to that server. Companion's separate free-space check (`StorageFreeSpaceUnavailable`) still protects smaller local drives from filling up.
- **Read-only summary in Companion Preferences (Simplification)**: Replace the editable storage input in [Preferences.tsx](../companion/src/components/Preferences.tsx) with a read-only **Native Editing** status block showing disk usage vs. budget, cleanup status/retention (or "Disabled until synced from server"), and the **Open Status** button. Extend the existing `AutomaticStorageSummary` returned by `get_native_edit_storage_summary` with optional synced policy fields instead of adding a new Tauri IPC command.

### 3. Inactivity-Based Auto-Cleanup (Simplified and Fail-Closed)

- **Reuse existing `state_changed_at_epoch_seconds` (Simplification)**: In [automatic.rs](../companion/src-tauri/src/sync/automatic.rs), `state_changed_at_epoch_seconds` already updates on open, capture, publication confirmation, stop watching, and resume watching. The only missing update is reopening an existing clean session in [open.rs](../companion/src-tauri/src/sync/runtime/open.rs) (`open_existing_session()`). Updating `session.state_changed_at_epoch_seconds = epoch_seconds()` on reopen avoids adding a new serialized field to `TargetSession` and also bubbles recently reopened files to the top of the status list and tray.
- **Single coarse sweep timer (Simplification)**: Instead of adding a startup-settle timer, a short sweep timer, and a per-target Restart Manager cooldown map, run one bounded cleanup sweep every `15` minutes (`AUTO_CLEANUP_SWEEP_INTERVAL = Duration::from_secs(900)`, initialized to `Instant::now()` at worker start, max `8` candidates per sweep):
  - Initializing the timer at worker start provides a built-in `15`-minute startup settle window with zero extra state.
  - Running the sweep only **after** `reconcile_worker_batch()` completes with no pending dirty targets lets post-wake file changes enter capture first.
  - Any target currently held by an app (or encountering a Restart Manager error) is skipped and naturally waits `15` minutes until the next sweep—respecting Windows' 64-session global Restart Manager cap without a per-target cooldown map.
  - Elapsed age uses `now.saturating_sub(session.state_changed_at_epoch_seconds)` so backwards NTP clock jumps never trigger premature removal.
- **Mandatory safety floor and shared removal helper (Simplification)**: Extract one locked helper in [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs) shared by manual `remove_local_copy` (`UserRequested`) and automatic cleanup (`AutomaticCleanup`). Automatic cleanup removes a session **only** when:
  - A synced `native_edit` policy is active with `auto_cleanup_enabled == true`.
  - Under `target_lock`: `TargetLifecycle::Active`, `SyncPhase::Idle`, empty `queue`, no `pending_capture`, no `uncertain_save`, no `local_only_pause`, and `attention` is `None` or `allows_clean_removal()` (`WorkingFileMissing` stays excluded).
  - Elapsed inactivity `>= cleanup_retention_hours * 3600`.
  - Live protected-handle SHA-256 matches `baseline_digest` and file identity matches (if changed on disk, do not delete; queue normal reconciliation/capture instead).
  - Fail-closed Restart Manager query returns `None` (any app name or Restart Manager error aborts removal).
  - Both `Watching` and manually stopped (`NotWatching`) confirmed-clean sessions qualify (`local_only_pause` still protects local-only copies).

### 4. Safe Per-Target Directory Removal

- **Three directories per target**: [AutomaticStorageLayout](../companion/src-tauri/src/sync/automatic.rs) creates `working_copies/<hash>/`, `snapshots/<hash>/`, and `partials/<hash>/`.
- **Never use recursive deletion (`remove_dir_all`)**: App-created sibling files (`~$doc.docx`, `.bak`) can live in `working_copies/<hash>/`, and recursive deletion risks deleting siblings or traversing junctions/symlinks.
- **Direct reuse of existing Windows helper (Simplification)**: Expose the existing handle-verified no-follow [remove_empty_directory_no_follow](../companion/src-tauri/src/server/directory_traversal_windows.rs) (`FILE_OPEN_REPARSE_POINT`, no-delete ancestor chain, `FILE_DISPOSITION_INFO`) as `pub(crate)` instead of writing a second Win32 directory-removal implementation.
- After `remove_confirmed_file` succeeds in all three removal paths (`UserRequested`, `ConflictDiscarded`, `AutomaticCleanup`), attempt non-recursive empty-directory removal of `working_copies/<hash>/`, `snapshots/<hash>/`, and `partials/<hash>/`:
  - When empty, removal succeeds and ensures stale Notepad/VS Code tabs fail loudly on Save instead of silently creating an unwatched orphan file.
  - When siblings remain (`ERROR_DIR_NOT_EMPTY`) or the folder is already absent (`NotFound`), leave siblings untouched without failing session removal.
- **Watcher and reopen behavior**: The `notify` watcher observes `working_root()` recursively, so removing a child directory does not break watching. Verify watcher callbacks ignore events for `TargetLifecycle::Removed` sessions. Reopening later recreates all three directories via `ensure_target_directories()`.

### 5. Companion Dialog `X` Close Buttons (Low Risk, Small Scope)

- Both `Preferences` ([Preferences.tsx](../companion/src/components/Preferences.tsx)) and `NativeEditStatus` ([NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx)) render inside `MAIN_WINDOW_LABEL`, which uses a native OS title bar with a close button.
- Verified in [lib.rs](../companion/src-tauri/src/lib.rs): clicking the OS `X` emits `CloseRequested`, hides the window to tray, and emits `"companion-main-window-hidden"`, which [App.tsx](../companion/src/App.tsx) already handles identically to `handleViewClose`.
- Removing the in-page `X` buttons, unused `onClose` props, close-button CSS, and preview close toggles is clean and low risk.

### 6. Background Sync Icon Count ("Files Requiring Sync")

- **Single top-level count field (Simplification)**: Add only one optional field `pending_sync_count: usize` to `NativeEditStatus` in [native_edit.rs](../companion/src-tauri/src/server/native_edit.rs) (computed across all active sessions before `MAX_CURRENT_SESSIONS` truncation via a single helper `session_requires_sync` in [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs)). Do not add a redundant per-session `requires_sync` field to the wire schema.
- **Accurate unsynced classification**:
  - Counts sessions with `SyncPhase::Publishing` or `Capturing`, `waiting_for_writer`, `has_pending_capture`, `pending_snapshots > 0`, `has_uncertain_publication`, `has_local_only_pause`, or `needs_attention` indicating unsynced/blocked edits (`ContentConflict`, `RemoteStateUnverified`, `AuthorizationRecoveryRequired`, `StorageBudgetUnavailable`, `StorageBudgetInvalid`, `StorageFreeSpaceUnavailable`, `SnapshotMissing`, `LocalJournalRecoveryRequired`, `WorkingFileUnreadable`).
  - Excludes clean `Watching`, `SyncComplete`, clean `NotWatching`, `WorkingFileMissing` (with zero pending snapshots/captures), and clean `WriteAccessRevoked` / `DestinationRevisionChanged` (with zero pending snapshots/captures).
  - Keep a compact frontend fallback helper for older Companions that do not send `pending_sync_count`.
- **Toolbar badge behavior**: In [DesktopToolbarActions.tsx](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx), show the numeric count pill (up to `99+`) whenever `pendingSyncCount > 0` across `ready | watching | waiting | syncing | needs_attention`. On `needs_attention`, the red button fill already indicates error while the count pill shows how many files failed to sync; when `needs_attention` has `pendingSyncCount === 0`, keep the `!` status badge.

### Effort and Complexity Summary

| Workstream | Relative Effort | Risk Level | Primary Complexity Drivers |
|---|---|---|---|
| Backend `native_edit` settings API + delivery section | Medium | Medium | Backward compatibility with older Companions (`deny_unknown_fields`) |
| Frontend `Settings > Administration > Native Editing` + sync wiring | Medium | Low | New admin page following settings-form pattern + capability check |
| Companion managed policy, auto-cleanup, empty-dir removal, read-only Preferences | Medium | Medium-High | No-default-policy gating, shared locked clean-removal helper, Windows no-follow empty-dir tests |
| Remove redundant `X` buttons in Companion dialogs | Small | Low | Preact components, CSS, previews, tests |
| Background sync icon unsynced count | Small | Low | `session_requires_sync` helper, older Companion fallback, badge + copy |
| Localization catalogs & documentation | Medium | Low | Locale catalogs/fingerprints (`validate-localization.mjs --release`), `4.0` docs |

---

## Phased Implementation Plan

### Phase 1: Backend `native_edit` Policy API and Settings Delivery

**Goal**: Persist the three Native Editing policy settings on the backend and deliver them through the existing Companion settings pipeline without breaking older Companions.

#### 1.1 Backend Constants, Models, and Service
- [system_setting_definitions.py](../backend/app/core/system_setting_definitions.py):
  - Add `SystemSettingKey.NATIVE_EDIT_POLICY = "native_edit.policy"`.
  - Add named default/bound constants:
    - `DEFAULT_NATIVE_EDIT_STORAGE_BUDGET_GIB = 32` (`min = 1`, `max = 4096`)
    - `DEFAULT_NATIVE_EDIT_AUTO_CLEANUP_ENABLED = True`
    - `DEFAULT_NATIVE_EDIT_CLEANUP_RETENTION_HOURS = 8` (`min = 1`, `max = 720`)
- `backend/app/models/system_settings.py`: Add `NativeEditPolicy` (`storage_budget_gib: int`, `auto_cleanup_enabled: bool`, `cleanup_retention_hours: int`), `NativeEditSettingsRead`, and `NativeEditSettingUpdate` (mirroring `FilesystemSearchPolicy`).
- `backend/app/services/system_settings.py`: Add `get_native_edit_policy`, `build_native_edit_settings_read`, and `update_native_edit_settings`.
- `backend/app/api/system_settings.py`:
  - Add admin-only `GET /api/admin/settings/native-edit` and `PUT /api/admin/settings/native-edit`.
  - Extend `GET /api/admin/settings/companion` with `include_native_edit: bool = False`.
  - Extend `POST /api/admin/settings/companion/grants` and `POST /api/admin/settings/companion/grants/redeem` to support `"native_edit"`.
- [companion_settings.py](../backend/app/models/companion_settings.py), `backend/app/services/companion_settings.py`, and `backend/app/services/directory_policy_grants.py`:
  - Add `"native_edit"` to `SectionName` and raise `SettingsGrantBinding.sections` `max_length` from `4` to `5`.
  - Add `NativeEditSection(SectionMarker)` with SHA-256 `section_digest(policy)`.
  - Emit optional top-level `filesystem_search` and `native_edit` keys only when requested (preserving `user_scope: null` inside `SectionMarker`).

#### 1.2 Backend Tests
- Unit and API tests for `GET`/`PUT /api/admin/settings/native-edit` (defaults, validation bounds, toggle persistence, admin-only auth).
- Companion settings delivery tests confirming older Companions that do not request `"native_edit"` never receive a `"native_edit"` field in metadata, grants, or receipts, and new Companions receive and redeem `"native_edit"` with `409` conflict detection on mid-delivery changes.

---

### Phase 2: Frontend `Settings > Administration > Native Editing` Page and Sync Integration

**Goal**: Provide the administrator settings page and wire automatic delivery to Companion.

#### 2.1 Admin Settings Category and Page
- Follow [settings-form-dialog-pattern/index.md](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md) and mirror [FilesystemSearchSettings.tsx](../frontend/src/pages/FilesystemSearchSettings.tsx):
  - Register `"admin-native-edit"` (`/settings/admin/native-edit`, label `"Native Editing"`, `section: "administration"`, `adminOnly: true`) across [settingsCategories.ts](../frontend/src/components/Settings/settingsCategories.ts), [settingsNavigation.ts](../frontend/src/components/Settings/settingsNavigation.ts), [settingsPageLoaders.ts](../frontend/src/components/Settings/settingsPageLoaders.ts), [SettingsCategoryContent.tsx](../frontend/src/components/Settings/SettingsCategoryContent.tsx), [SettingsCategoryList.tsx](../frontend/src/components/Settings/SettingsCategoryList.tsx), and [settingsDataSources.ts](../frontend/src/components/Settings/settingsDataSources.ts).
  - Create `frontend/src/pages/NativeEditingSettings.tsx` using `SettingsPage`, `SettingsSectionList`, `SettingsGroup`, `FormSurface`, `FormGroup`, `FormRow`, `FormFieldLabel`, `SettingSaveStatusAdornment`, and `useSystemSettingPersistence`:
    - **Automatic cleanup enabled** switch (`auto_cleanup_enabled`, default on).
    - **Automatic cleanup retention (hours)** numeric field (`cleanup_retention_hours`, bounds from API: `1`–`720`, default `8`; visually disabled or annotated as inactive when cleanup is turned off while still editable or clearly explained).
    - **Storage budget (GiB)** numeric field (`storage_budget_gib`, bounds from API: `1`–`4096`, default `32`).
    - Clear descriptions explaining that automatic cleanup removes only confirmed-clean copies not held open by an application and that changes sync automatically to paired Companions.

#### 2.2 API Client and Companion Settings Synchronizer
- `frontend/src/types/index.ts` & `frontend/src/types/companionSettings.ts`: Add `NativeEditSettings` types, add `"native_edit"` to `COMPANION_SETTINGS_SECTIONS`, and add optional `native_edit?: CompanionSettingsSectionMarker` to `CompanionSettingsMetadata`.
- `frontend/src/services/api.ts`: Add `getNativeEditSettings()` and `updateNativeEditSettings()` (calling `notifyCompanionSettingsChanged()` on save), and pass `include_native_edit: "true"` when querying companion settings metadata.
- `frontend/src/services/companionSettingsSync.ts`: Add `supportsNativeEdit(metadata, status)` checking `Boolean(metadata.native_edit && status.results && Object.hasOwn(status.results, "native_edit"))`, reporting `"update_required"` for `"native_edit"` on older Companions without blocking other sections.
- `frontend/src/components/Settings/CompanionPolicyDelivery.tsx`: Renders the `native_edit` sync row automatically once the i18n section key is added.

#### 2.3 Frontend Tests
- `frontend/src/pages/__tests__/NativeEditingSettings.test.tsx`: load, toggle, numeric validation, save, error handling, 404 update-required state.
- Update `settingsNavigation.test.ts`, `SettingsDialog.test.tsx`, `CompanionPolicyDelivery.test.tsx`, and `companionSettingsSync.test.ts`.

---

### Phase 3: Companion Managed Policy, Auto-Cleanup, Empty-Directory Removal, and Read-Only Preferences

**Goal**: Receive and persist `native_edit` settings in Companion, keep auto-cleanup disabled until synced, implement Option 1 inactivity auto-cleanup with empty per-target directory removal, and replace the editable storage budget in Preferences with a read-only summary.

#### 3.1 Managed `native_edit` Policy in Companion
- In [settings.rs](../companion/src-tauri/src/server/directory_policy/settings.rs):
  - Add `NativeEditPolicy` (`storage_budget_gib: u64`, `auto_cleanup_enabled: bool`, `cleanup_retention_hours: u32`) with validation bounds matching backend (`1..=4096` GiB, `1..=720` hours).
  - Add `native_edit: Option<Applied<NativeEditPolicy>>` to `ManagedSettings` and `native_edit: Option<Section<NativeEditPolicy>>` to `Receipt`.
  - Include `"native_edit"` in `settings_status().results`, validate marker/bounds, persist atomically in `apply_settings_with()`, and apply live to `app.try_state::<AutomaticNativeEditRuntime>()` in both `restore_managed()` and `apply_settings()`.
- In [mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs) and [accounting.rs](../companion/src-tauri/src/sync/runtime/accounting.rs):
  - Store `managed_policy: Option<NativeEditPolicy>` in runtime state, initialized to `None` (**auto-cleanup disabled**).
  - Keep `DEFAULT_STORAGE_BUDGET_BYTES` (`32 GiB`) solely as the unmanaged storage admission cap until `apply_managed_policy(policy)` updates the live budget and cleanup config, resets storage backoff, clears any stale `StorageBudgetInvalid` attention, emits `"automatic-native-edit-status-changed"`, and wakes the worker.
  - Remove `STORAGE_LEDGER_JOURNAL` (`storage-accounting.json`) reads/writes, `set_storage_budget`, and the `set_native_edit_storage_budget` Tauri command. Keep `AttentionReason::StorageBudgetInvalid` deserializable for legacy journals with updated copy.
  - Extend `AutomaticStorageSummary` (returned by `get_native_edit_storage_summary`) with `policy_synced: bool`, `auto_cleanup_enabled: Option<bool>`, and `cleanup_retention_hours: Option<u32>`.

#### 3.2 Reopen Activity Timestamp and Shared Clean Removal with Empty Directory Cleanup
- In [open.rs](../companion/src-tauri/src/sync/runtime/open.rs) (`open_existing_session()`): Update `session.state_changed_at_epoch_seconds = epoch_seconds()` and persist so reopening an existing session resets the inactivity timer.
- In [directory_traversal_windows.rs](../companion/src-tauri/src/server/directory_traversal_windows.rs): Change `remove_empty_directory_no_follow` visibility to `pub(crate)`.
- In `companion/src-tauri/src/native_edit_safety/safe_removal.rs`: Add `remove_empty_target_directories(layout, identity)` calling `remove_empty_directory_no_follow` on `target_working_directory`, `target_snapshot_directory`, and `target_partial_directory`, treating `NotFound` and `DirectoryNotEmpty` as non-fatal.
- In [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs):
  - Extract a shared locked clean-removal helper used by both `remove_local_copy` (`RemovalReason::UserRequested`) and auto-cleanup (`RemovalReason::AutomaticCleanup`), calling `remove_empty_target_directories` after `remove_confirmed_file`.
  - Also call `remove_empty_target_directories` after `remove_confirmed_file` in `discard_local_edits`.
- Verify watcher event handling in [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs) ignores events for `TargetLifecycle::Removed` targets.

#### 3.3 Inactivity Auto-Cleanup Sweep
- In [mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs) and [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs):
  - Add `AUTO_CLEANUP_SWEEP_INTERVAL = Duration::from_secs(15 * 60)` and `AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP = 8`.
  - Track `last_cleanup_sweep = Instant::now()` inside the worker task.
  - After `reconcile_worker_batch()` completes with no dirty targets remaining, if `last_cleanup_sweep.elapsed() >= AUTO_CLEANUP_SWEEP_INTERVAL` and `managed_policy` is `Some(policy)` with `policy.auto_cleanup_enabled`, update `last_cleanup_sweep` and run `run_automatic_cleanup_sweep(policy.cleanup_retention_hours)` on up to `8` eligible active sessions:
    - Under `target_lock`, re-check confirmed-clean invariants, `now.saturating_sub(session.state_changed_at_epoch_seconds) >= retention_seconds`, live protected-handle digest == `baseline_digest` (trigger normal reconcile instead of deleting if changed), and fail-closed Restart Manager `None`.
    - Stop watching if needed, remove file + empty per-target directories, mark `TargetLifecycle::Removed { reason: RemovalReason::AutomaticCleanup }` with deferred grant revocation, persist/archive journal, refresh accounting, emit status-changed event, and wake worker for async grant revocation and DPAPI wipe.
- In [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs): Project a dedicated `reason_code` (`"local_copy_auto_removed"`) and clear description for `RemovalReason::AutomaticCleanup`.

#### 3.4 Companion Preferences UI Update
- In [Preferences.tsx](../companion/src/components/Preferences.tsx):
  - Remove the editable `storage-budget` input, validation state, and `set_native_edit_storage_budget` call.
  - Render a read-only **Native Editing** summary showing disk usage vs. budget, automatic cleanup status (synced retention hours, disabled by admin, or waiting for server policy), and the **Open Status** button. Refresh when `"settings-status-changed"` or `"automatic-native-edit-status-changed"` fires.
- Update [PreferencesPreview.tsx](../companion/src/components/PreferencesPreview.tsx) and `Preferences.test.tsx`.

#### 3.5 Companion Rust Tests
- Settings delivery tests for `native_edit` validation, persistence, startup restore, and live update.
- Auto-cleanup tests covering:
  - Disabled before any `native_edit` policy is synced (even for sessions older than 8 hours).
  - Disabled when synced policy has `auto_cleanup_enabled = false`.
  - Clean session past retention removed with `RemovalReason::AutomaticCleanup`, empty target dirs removed, grant revocation queued.
  - Reopened session updates `state_changed_at_epoch_seconds` and is not removed prematurely.
  - Unsynced/conflicted/uncertain/local-only/missing/modified-on-disk/app-in-use/RM-error sessions are never removed.
  - Non-empty `working_copies/<hash>/` (with sibling file) removes the working file, leaves the sibling intact, and archives the session cleanly.

---

### Phase 4: Remove Redundant Top-Right `X` Close Buttons from Companion Dialogs

**Goal**: Eliminate duplicate in-page close buttons in Companion Preferences and Companion Status.

- [Preferences.tsx](../companion/src/components/Preferences.tsx): Remove `.preferences__close-btn` button and `onClose` prop; remove `.preferences__close-btn` CSS from `companion/src/styles/preferences.css`.
- [NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx): Remove `.native-edit-status__close` button and `onClose` prop; remove `.native-edit-status__close` CSS from `companion/src/styles/native-edit-status.css`.
- [App.tsx](../companion/src/App.tsx): Remove `onClose={handleViewClose}` from `<Preferences />` and `<NativeEditStatus />`, and remove `handleViewClose` if unused.
- Update [PreferencesPreview.tsx](../companion/src/components/PreferencesPreview.tsx), [NativeEditStatusPreview.tsx](../companion/src/components/NativeEditStatusPreview.tsx), `Preferences.test.tsx`, and `NativeEditStatus.test.tsx`.

---

### Phase 5: Replace Background Sync Icon Count with Files Requiring Sync

**Goal**: Show only the number of files with unsynced local changes on the browser toolbar icon, including unsynced `needs_attention` sessions.

- [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs): Add `session_requires_sync(view, control) -> bool`.
- [native_edit.rs](../companion/src-tauri/src/server/native_edit.rs): Add `pending_sync_count: usize` to `NativeEditStatus` (computed across all active sessions before `MAX_CURRENT_SESSIONS` truncation).
- [companionNativeEdit.ts](../frontend/src/types/companionNativeEdit.ts) & [companion.ts](../frontend/src/services/companion.ts): Parse optional `pending_sync_count` safely so older Companions stay compatible.
- [companionNativeEdit.ts (utils)](../frontend/src/utils/companionNativeEdit.ts): Add `getPendingSyncCompanionEditCount(activity)` using `activity.pendingSyncCount` with a compact fallback over `getActiveCompanionEditsById(activity)` for older Companions.
- [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) & [DesktopToolbarActions.tsx](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx):
  - Rename `activeEditCount` → `pendingSyncCount`.
  - Show the numeric badge (`1`–`99+`) when `pendingSyncCount > 0` across `ready | watching | waiting | syncing | needs_attention` (keeping the `!` badge on `needs_attention` when `pendingSyncCount === 0`).
  - Update tooltip and ARIA copy to describe files with unsynced local changes.
- Update `DesktopToolbarActions.test.tsx`, `companionService.test.ts`, and `FileBrowser` tests.

---

### Phase 6: Localization Catalogs, Documentation, and Validation

#### 6.1 Localization
- Update English catalogs (`frontend/src/i18n/resources.ts`, `companion/src/i18n/resources.ts`) and all shipped locale catalogs/fingerprints; remove obsolete keys (`preferences.closeTitle`, editable storage budget error keys).
- Run `node scripts/validate-localization.mjs --release`.

#### 6.2 Documentation Updates (per `docs-update` skill)
Update version `4.0` docs under `website/content/docs/4.0/`:
- `developer-guide/companion-architecture/local-drive-and-save-back-pipeline/index.md`
- `developer-guide/companion-architecture/companion-runtime-and-native-app-editing/index.md`
- `admin-guide/reference/companion-support-reference/index.md` (and admin settings docs for `Settings > Administration > Native Editing`)
- `user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/index.md`

#### 6.3 Verification
- Backend: `cd backend && pytest -v`
- Companion Rust: `cd companion/src-tauri && cargo test`
- Companion UI: `cd companion && npx tsc --noEmit && npm run lint && npm test`
- Frontend: `cd frontend && npx tsc --noEmit && npm run lint && npm test`
- Localization: `node scripts/validate-localization.mjs --release`
- Visual verification in browser (`http://localhost:3000/browse/smb/demo`) and Companion dialog previews (`PreferencesPreview`, `NativeEditStatusPreview`) across light/dark themes, narrow layouts, and RTL.
