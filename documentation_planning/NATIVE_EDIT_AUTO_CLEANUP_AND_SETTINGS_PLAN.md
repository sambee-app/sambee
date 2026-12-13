# Native Editing Auto-Cleanup, Managed Settings, and UI Polish Plan

## Purpose

This document specifies five related improvements to SMB native-app editing and Companion:

1. **Inactivity-based automatic cleanup (Option 1)**: When enabled by synced server policy, automatically stop watching and remove confirmed-clean local copies after a configurable inactivity period (server default: enabled, `8` hours). Before policy is synced from the Sambee backend, automatic cleanup stays disabled in Companion.
2. **Safe per-target working-directory removal**: After persisting removal of a local copy, optionally remove its empty per-target working directory to prevent silent orphan saves from stale editor tabs.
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
- **Rollback-safe persistence**: `PersistedPolicy` in [directory_policy.rs](../companion/src-tauri/src/server/directory_policy.rs) embeds `ManagedSettings` with `#[serde(deny_unknown_fields)]`. Adding `native_edit` inside `approved-policy.json` would cause a rolled-back older Companion to fail parsing and set `blocked = true` for all shared settings.
  - **Mitigation**: Persist `Applied<NativeEditPolicy>` in its own sibling file (`native-edit-policy.json`) inside the same already-protected policy directory, reusing the existing atomic write and private-file helpers. `approved-policy.json` keeps its exact existing schema, so rolling back to an older Companion never blocks shared settings storage.
- **No separate JSON contract layer (Simplification)**: Unlike `directory-index` and `filesystem-search`, Native Editing policy has only three small fields (`storage_budget_gib`, `auto_cleanup_enabled`, `cleanup_retention_hours`). Avoid adding a new `shared/native-edit-policy/contract.json` file and cross-language JSON loaders. Define named constants directly in [system_setting_definitions.py](../backend/app/core/system_setting_definitions.py) (backend) and [settings.rs](../companion/src-tauri/src/server/directory_policy/settings.rs) (Companion). Frontend reads `min_value`, `max_value`, and `default_value` dynamically from `GET /api/admin/settings/native-edit`, matching [FilesystemSearchSettings.tsx](../frontend/src/pages/FilesystemSearchSettings.tsx).
- **Settings authority binding**: Companion designates one paired origin as settings authority ([pairing.rs](../companion/src-tauri/src/server/pairing.rs)). The `native_edit` section applies Companion-wide **only** while its `origin` and `authority_generation` match the current authority.

### 2. No Default Auto-Cleanup Policy in Companion, Authority Invalidation, and Moving "Automatic SMB Storage"

- **No default auto-cleanup policy before server sync**:
  - The Sambee backend defines administrator defaults (`storage_budget_gib = 32`, `auto_cleanup_enabled = true`, `cleanup_retention_hours = 8`) for `Settings > Administration > Native Editing`.
  - Companion does **not** activate a default auto-cleanup policy on its own. `AutomaticNativeEditRuntime` starts with `managed_policy: Option<ActiveNativeEditPolicy> = None`, where `ActiveNativeEditPolicy` binds `{ policy, origin, authority_generation }`. **Before a `native_edit` policy for the current authority is restored (`restore_managed()`) or delivered live (`apply_settings()`), automatic cleanup stays strictly disabled.**
- **Authority change invalidation (P1 safety rule)**:
  - `restore_managed()` applies stored `native-edit-policy.json` only when `applied.origin == authority.origin`; otherwise `managed_policy` stays `None`.
  - Pairing a new server (`pair_confirm`) or unpairing (`delete_current_pairing`, `unpair_origin`) can change `SettingsAuthority` without delivering a new policy. All three call one helper `runtime.reconcile_policy_authority(&pairing)` that immediately clears `managed_policy` (disabling auto-cleanup and reverting budget to the unmanaged fallback) whenever `origin` or `generation` no longer matches.
  - Immediately before file deletion inside `target_lock`, auto-cleanup re-checks that `managed_policy` is still `Some`, `auto_cleanup_enabled == true`, `origin == authority.origin`, `generation == authority.generation`, and elapsed inactivity still meets `cleanup_retention_hours`.
- **Startup ordering**: In [lib.rs](../companion/src-tauri/src/lib.rs), `AutomaticNativeEditRuntime::start()` runs before `server::start_server()` calls `DirectoryPolicyState::restore_managed()`. Starting the runtime with `managed_policy = None` (auto-cleanup disabled) and pushing the authority-matched policy inside `restore_managed()` and `apply_settings()` resolves the startup order cleanly.
- **Preserve existing local budget until managed budget arrives**: Keep `read_storage_budget(&self.storage_ledger_path())` read-only at startup as the unmanaged fallback (falling back to `DEFAULT_STORAGE_BUDGET_BYTES = 32 GiB` when missing or unreadable, rather than `0`) so existing users with a custom saved budget against an older server are not downgraded to `32 GiB` and blocked on captures. Remove `set_storage_budget`, `set_native_edit_storage_budget`, and the editable Preferences input. Keep `AttentionReason::StorageBudgetInvalid` deserializable in [automatic.rs](../companion/src-tauri/src/sync/automatic.rs) for legacy journals, update its message, and clear stale `StorageBudgetInvalid` attention once a valid budget is active.
- **Per-machine disk trade-off**: One server-wide storage budget applies to all users paired to that server once synced. Companion's separate free-space check (`StorageFreeSpaceUnavailable`) still protects smaller local drives from filling up.
- **Read-only summary in Companion Preferences (Simplification)**: Replace the editable storage input in [Preferences.tsx](../companion/src/components/Preferences.tsx) with a read-only **Native Editing** status block showing disk usage vs. budget, cleanup status/retention (or "Disabled until synced from server"), and the **Open Status** button. Extend the existing `AutomaticStorageSummary` returned by `get_native_edit_storage_summary` with optional synced policy fields instead of adding a new Tauri IPC command.

### 3. Inactivity-Based Auto-Cleanup (Bounded, Rotating, Single-Pass, Fail-Closed)

- **Reuse existing `state_changed_at_epoch_seconds` (Simplification)**: In [automatic.rs](../companion/src-tauri/src/sync/automatic.rs), `state_changed_at_epoch_seconds` already updates on open, capture, publication confirmation, stop watching, and resume watching. Updating `session.state_changed_at_epoch_seconds = epoch_seconds()` on reopen in [open.rs](../companion/src-tauri/src/sync/runtime/open.rs) (`open_existing_session()`) avoids adding a new serialized field to `TargetSession` and also bubbles recently reopened files to the top of the status list and tray.
- **Single coarse timer with cursor rotation and work bounds**: Run one cleanup sweep every `15` minutes (`AUTO_CLEANUP_SWEEP_INTERVAL = Duration::from_secs(900)`, initialized to `Instant::now()` at worker start):
  - **No starvation behind dirty files**: Do not wait for the global dirty queue to empty. Run cleanup on its `15`-minute schedule after dispatching capture/network work, simply skipping targets currently in `dirty_targets`.
  - **Rotating `cleanup_cursor`**: Rotate through active targets using `cleanup_cursor: usize` (matching `scan_cursor` in [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs)) and advance past every inspected candidate (removed or skipped) so blocked targets never starve later targets.
  - **Bound by both file count and bytes**: Stop a sweep after `AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP = 8` inspected candidates **or** `AUTO_CLEANUP_MAX_BYTES_PER_SWEEP = 256 MiB` hashed (always allowing at least `1` candidate per sweep so a single large file still makes progress without stalling capture).
  - **Natural Restart Manager pacing**: Skipped in-use or RM-error targets naturally wait `15` minutes for the next sweep, respecting Windows' 64-session global Restart Manager cap without a per-target cooldown map.
  - Elapsed age uses `now.saturating_sub(session.state_changed_at_epoch_seconds)` so backwards NTP clock jumps never trigger premature removal.
- **Single-pass clean removal (avoid double hashing)**: Today, `remove_local_copy` calls `verify_removal_candidate` (hashes the full file) and then `remove_confirmed_file` (hashes the full file a second time). Add a single-pass helper in [safe_removal.rs](../companion/src-tauri/src/native_edit_safety/safe_removal.rs) (`remove_file_matching_digest`) used by both `AutomaticCleanup` and manual `remove_local_copy`. It opens the file once with `DELETE_GUARD_SHARE_MODE`, verifies path/regular-file identity, computes SHA-256 once against `session.baseline_digest`, re-checks state/path, and deletes via `FileDispositionInfoEx`. Keep existing `RemovalExpectation` verification for `discard_local_edits`.
- **Mandatory safety floor and shared removal helper**: Extract one locked clean-removal helper in [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs) shared by manual `remove_local_copy` (`UserRequested`) and automatic cleanup (`AutomaticCleanup`). Automatic cleanup removes a session **only** when:
  - Under `target_lock`: `TargetLifecycle::Active`, `SyncPhase::Idle`, empty `queue`, no `pending_capture`, no `uncertain_save`, no `local_only_pause`, and `attention` is `None` or `allows_clean_removal()` (`WorkingFileMissing` stays excluded).
  - Authority-matched `managed_policy` is still active with `auto_cleanup_enabled == true` and elapsed inactivity `>= cleanup_retention_hours * 3600`.
  - Fail-closed Restart Manager query returns `None` (any app name or Restart Manager error aborts removal).
  - Single-pass `remove_file_matching_digest` verifies live SHA-256 == `baseline_digest` and deletes atomically (if `ContentChanged`, mark the target dirty and wake the worker instead of deleting).
  - Both `Watching` and manually stopped (`NotWatching`) confirmed-clean sessions qualify (`local_only_pause` still protects local-only copies).

### 4. Optional Empty Working-Directory Removal After Persisting `Removed`

- **Persist `Removed` first (prevent half-removed state)**: Never attempt directory removal between file deletion and `persist_session`. Always run:
  1. Single-pass verified file removal (`remove_file_matching_digest` / `remove_confirmed_file`).
  2. `session.mark_removed_with_revocation(...)`.
  3. `self.persist_session(&session).await?` and `self.clear_capture_wait(...)`.
  4. **While still holding `target_lock`**, attempt optional best-effort removal of **`target_working_directory(identity)` only**.
- **Reuse existing Windows no-follow helper**: Expose [remove_empty_directory_no_follow](../companion/src-tauri/src/server/directory_traversal_windows.rs) (`FILE_OPEN_REPARSE_POINT`, no-delete ancestor chain, `FILE_DISPOSITION_INFO`) as `pub(crate)`.
  - When `working_copies/<hash>/` is empty, removal succeeds and ensures stale Notepad/VS Code tabs fail loudly on Save instead of silently creating an unwatched orphan file.
  - Ignore `NotFound` and `DirectoryNotEmpty` (app-created siblings like `~$doc.docx` or `.bak` stay intact); log any other unexpected error at `warn` without undoing the persisted `Removed` session.
- **Scope**: Leave private `snapshots/<hash>/` and `partials/<hash>/` directories out of this change.
- **Watcher and reopen behavior**: The `notify` watcher observes `working_root()` recursively, so removing a child directory does not break watching. Verify watcher callbacks ignore events for `TargetLifecycle::Removed` sessions. Reopening later recreates the directory via `ensure_target_directories()`.

### 5. Companion Dialog `X` Close Buttons (Low Risk, Small Scope)

- Both `Preferences` ([Preferences.tsx](../companion/src/components/Preferences.tsx)) and `NativeEditStatus` ([NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx)) render inside `MAIN_WINDOW_LABEL`, which uses a native OS title bar with a close button.
- Verified in [lib.rs](../companion/src-tauri/src/lib.rs): clicking the OS `X` emits `CloseRequested`, hides the window to tray, and emits `"companion-main-window-hidden"`, which [App.tsx](../companion/src/App.tsx) already handles identically to `handleViewClose`.
- Removing the in-page `X` buttons, unused `onClose` props, close-button CSS, and preview close toggles is clean and low risk.

### 6. Background Sync Icon Count ("Files Requiring Sync")

- **Single authoritative Companion-side count**: Add one optional field `pending_sync_count: usize` to `NativeEditStatus` in [native_edit.rs](../companion/src-tauri/src/server/native_edit.rs) (computed across all active sessions before `MAX_CURRENT_SESSIONS` truncation via `session_requires_sync` in [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs)).
- **Count evidence of pending edits, not warning codes**:
  - Count an active session as requiring sync **only** when direct pending-edit evidence is present:
    - `sync_phase` in `{Capturing, Publishing}`
    - `waiting_for_writer`
    - `has_pending_capture` (or `control.has_pending_capture`)
    - `pending_snapshots > 0` (accurately covers `ContentConflict`, `WriteAccessRevoked`, `DestinationRevisionChanged`, `RemoteStateUnverified`, `AuthorizationRecoveryRequired`, and `SnapshotMissing` **only** when a captured edit is actually queued)
    - `has_uncertain_publication` or `has_local_only_pause` (or `control.has_local_only_pause`)
    - Capture-blocked storage attention (`StorageBudgetUnavailable | StorageBudgetInvalid | StorageFreeSpaceUnavailable`), which [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs) clears when clean and sets only after observing `observed != baseline_digest`.
  - Clean sessions with warnings (such as `AuthorizationRecoveryRequired` triggered when reopening a clean copy, `WorkingFileMissing`, or clean `WriteAccessRevoked` / `DestinationRevisionChanged`) are **not** counted.
- **Older Companions without `pending_sync_count`**: Older Companions truncate `sessions` at `64` and omit `pending_snapshots`, `has_pending_capture`, and `waiting_for_writer`. Do not maintain a second, inexact frontend classifier—when `pendingSyncCount` is absent, treat it as `null` and render the status icon without a numeric count pill.
- **Toolbar badge behavior**: In [DesktopToolbarActions.tsx](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx), show the numeric count pill (up to `99+`) whenever `pendingSyncCount > 0` across `ready | watching | waiting | syncing | needs_attention`. On `needs_attention`, the red button fill already indicates error while the count pill shows how many files failed to sync; when `needs_attention` has `pendingSyncCount === 0` (or `null`), keep the `!` status badge.

### Effort and Complexity Summary

| Workstream | Relative Effort | Risk Level | Primary Complexity Drivers |
|---|---|---|---|
| Backend `native_edit` settings API + delivery section | Medium | Medium | Backward compatibility with older Companions (`deny_unknown_fields`) |
| Frontend `Settings > Administration > Native Editing` + sync wiring | Medium | Low | New admin page following settings-form pattern + capability check |
| Companion managed policy, authority invalidation, rollback-safe persistence, auto-cleanup, empty working-dir removal | Medium | Medium-High | Authority binding/re-check, sibling policy file, rotating byte-bounded single-pass cleanup, Windows no-follow removal |
| Remove redundant `X` buttons in Companion dialogs | Small | Low | Preact components, CSS, previews, tests |
| Background sync icon unsynced count | Small | Low | Evidence-based `session_requires_sync` helper, badge + copy (no frontend fallback classifier) |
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

### Phase 3: Companion Managed Policy, Auto-Cleanup, Empty Working-Directory Removal, and Read-Only Preferences

**Goal**: Receive and persist `native_edit` settings in Companion without breaking rollback, keep auto-cleanup disabled unless synced for the current authority, implement bounded single-pass Option 1 auto-cleanup with optional empty working-directory removal, and replace the editable storage budget in Preferences with a read-only summary.

#### 3.1 Managed `native_edit` Policy, Rollback-Safe Persistence, and Authority Binding
- In [directory_policy.rs](../companion/src-tauri/src/server/directory_policy.rs) and [settings.rs](../companion/src-tauri/src/server/directory_policy/settings.rs):
  - Add `NativeEditPolicy` (`storage_budget_gib: u64`, `auto_cleanup_enabled: bool`, `cleanup_retention_hours: u32`) with validation bounds matching backend (`1..=4096` GiB, `1..=720` hours).
  - Add `native_edit: Option<Section<NativeEditPolicy>>` to `Receipt`.
  - Persist `Option<Applied<NativeEditPolicy>>` in a sibling file (`native-edit-policy.json`) inside the existing protected policy directory using the same atomic temp+rename and private-file helpers, leaving `approved-policy.json` schema unchanged so rolling back to an older Companion never triggers `blocked = true`.
  - Include `"native_edit"` in `settings_status().results`, validate marker/bounds, persist atomically in `apply_settings_with()`, and apply live to `app.try_state::<AutomaticNativeEditRuntime>()` with `(policy, origin, authority.generation)` in `apply_settings()`.
  - In `restore_managed()`, apply stored `native-edit-policy.json` **only** when `applied.origin == authority.origin`; otherwise leave runtime `managed_policy = None`.
- In [handlers.rs](../companion/src-tauri/src/server/handlers.rs) (`pair_confirm`, `delete_current_pairing`) and [commands/pairing.rs](../companion/src-tauri/src/commands/pairing.rs) (`unpair_origin`):
  - Call `runtime.reconcile_policy_authority(&pairing)` immediately after any pairing/unpairing update so changing or clearing settings authority immediately disables stale auto-cleanup and reverts the budget to the unmanaged fallback.
- In [mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs) and [accounting.rs](../companion/src-tauri/src/sync/runtime/accounting.rs):
  - Store `managed_policy: Option<ActiveNativeEditPolicy>` (`{ policy, origin, authority_generation }`) in runtime state, initialized to `None` (**auto-cleanup disabled**).
  - Keep `read_storage_budget(&self.storage_ledger_path())` read-only at startup as `fallback_budget_bytes` (defaulting to `DEFAULT_STORAGE_BUDGET_BYTES = 32 GiB` when missing or unreadable, never `0`) so existing users keep their custom local budget against older servers until a managed budget arrives.
  - Remove `set_storage_budget` and the `set_native_edit_storage_budget` Tauri command. Keep `AttentionReason::StorageBudgetInvalid` deserializable for legacy journals with updated copy, and clear stale `StorageBudgetInvalid` attention once a valid budget is active.
  - `apply_managed_policy(active)` updates the live budget and cleanup config, resets storage backoff, emits `"automatic-native-edit-status-changed"`, and wakes the worker. `reconcile_policy_authority(pairing)` clears `managed_policy` if `origin`/`generation` no longer match and restores `fallback_budget_bytes`.
  - Extend `AutomaticStorageSummary` (returned by `get_native_edit_storage_summary`) with `policy_synced: bool`, `auto_cleanup_enabled: Option<bool>`, and `cleanup_retention_hours: Option<u32>`.

#### 3.2 Reopen Activity Timestamp, Single-Pass Clean Removal, and Optional Empty Working-Directory Removal
- In [open.rs](../companion/src-tauri/src/sync/runtime/open.rs) (`open_existing_session()`): Update `session.state_changed_at_epoch_seconds = epoch_seconds()` and persist so reopening an existing session resets the inactivity timer.
- In [directory_traversal_windows.rs](../companion/src-tauri/src/server/directory_traversal_windows.rs): Change `remove_empty_directory_no_follow` visibility to `pub(crate)`.
- In [safe_removal.rs](../companion/src-tauri/src/native_edit_safety/safe_removal.rs):
  - Add a single-pass helper `remove_file_matching_digest(workspace, selected_relative, expected_sha256)` that opens the file once with `DELETE_GUARD_SHARE_MODE`, validates path/regular-file identity, computes SHA-256 once against `expected_sha256`, re-checks file state/path, and deletes via `FileDispositionInfoEx`.
  - Add `try_remove_empty_working_directory(working_directory)` calling `remove_empty_directory_no_follow`, ignoring `NotFound` and `DirectoryNotEmpty` and logging unexpected errors at `warn` without failing.
- In [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs):
  - Extract a shared locked clean-removal helper used by both `remove_local_copy` (`RemovalReason::UserRequested`) and auto-cleanup (`RemovalReason::AutomaticCleanup`):
    1. Run fail-closed Restart Manager check.
    2. For `AutomaticCleanup`, re-verify under `target_lock` that authority-matched `managed_policy` is still active (`auto_cleanup_enabled == true`, matching `origin` and `authority_generation`, elapsed age `>= retention`).
    3. Run single-pass `remove_file_matching_digest` against `session.baseline_digest` (if `ContentChanged` during auto-cleanup, mark target dirty and wake worker instead of deleting).
    4. Mark `TargetLifecycle::Removed`, call `self.persist_session(&session).await?`, and call `self.clear_capture_wait(...)`.
    5. While still holding `target_lock`, call optional `try_remove_empty_working_directory(&target_working_directory)`.
  - In `discard_local_edits`, also call optional `try_remove_empty_working_directory` **after** `self.persist_session(&session).await?` while still holding `target_lock`.
  - Leave `snapshots/<hash>/` and `partials/<hash>/` directories untouched.
- Verify watcher event handling in [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs) ignores events for `TargetLifecycle::Removed` targets.

#### 3.3 Bounded, Rotating Inactivity Auto-Cleanup Sweep
- In [mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs) and [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs):
  - Add `AUTO_CLEANUP_SWEEP_INTERVAL = Duration::from_secs(15 * 60)`, `AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP = 8`, and `AUTO_CLEANUP_MAX_BYTES_PER_SWEEP = 256 * 1024 * 1024`.
  - Track `last_cleanup_sweep = Instant::now()` and `cleanup_cursor: usize` in runtime state.
  - After dispatching capture/network work in the worker loop (without waiting for the global dirty queue to empty), if `last_cleanup_sweep.elapsed() >= AUTO_CLEANUP_SWEEP_INTERVAL` and an authority-valid `managed_policy` with `auto_cleanup_enabled == true` is active, update `last_cleanup_sweep` and run `run_automatic_cleanup_sweep()`:
    - Rotate through active targets starting at `cleanup_cursor`, skipping targets currently in `dirty_targets`.
    - Advance `cleanup_cursor` past every inspected candidate (whether removed or skipped).
    - Stop the sweep after `AUTO_CLEANUP_MAX_TARGETS_PER_SWEEP` candidates **or** once `bytes_checked >= AUTO_CLEANUP_MAX_BYTES_PER_SWEEP` (always checking at least `1` eligible candidate per sweep).
    - Invoke the shared locked clean-removal helper (`RemovalReason::AutomaticCleanup`), refresh accounting once if any file was removed, emit status-changed, and wake worker for async grant revocation and DPAPI wipe.
- In [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs): Project a dedicated `reason_code` (`"local_copy_auto_removed"`) and clear description for `RemovalReason::AutomaticCleanup`.

#### 3.4 Companion Preferences UI Update
- In [Preferences.tsx](../companion/src/components/Preferences.tsx):
  - Remove the editable `storage-budget` input, validation state, and `set_native_edit_storage_budget` call.
  - Render a read-only **Native Editing** summary showing disk usage vs. budget, automatic cleanup status (synced retention hours, disabled by admin, or waiting for server policy), and the **Open Status** button. Refresh when `"settings-status-changed"` or `"automatic-native-edit-status-changed"` fires.
- Update [PreferencesPreview.tsx](../companion/src/components/PreferencesPreview.tsx) and `Preferences.test.tsx`.

#### 3.5 Companion Rust Tests
- Settings delivery and rollback tests:
  - `native_edit` validation, sibling `native-edit-policy.json` persistence, startup restore, and live update.
  - `approved-policy.json` stays valid under older `ManagedSettings` deserialization (`deny_unknown_fields`).
  - Existing local `storage-accounting.json` budget is preserved as unmanaged fallback until a managed budget arrives (and restored if authority switches away).
- Authority invalidation and auto-cleanup tests:
  - Disabled before any `native_edit` policy is synced (even for sessions older than 8 hours).
  - Stored `native-edit-policy.json` from a non-authoritative origin is ignored on restore.
  - Switching authority (pairing/unpairing) or disabling cleanup while a sweep is in progress aborts deletion.
  - Clean session past retention removed in a single hash pass with `RemovalReason::AutomaticCleanup`, journal persisted `Removed` before optional empty working-directory removal, grant revocation queued.
  - Rotating `cleanup_cursor` advances past blocked targets and enforces byte/count bounds without starving behind dirty targets.
  - Reopened session updates `state_changed_at_epoch_seconds` and is not removed prematurely.
  - Unsynced/conflicted/uncertain/local-only/missing/modified-on-disk/app-in-use/RM-error sessions are never removed.
  - Non-empty `working_copies/<hash>/` (with sibling file) removes the working file, persists `Removed`, leaves the sibling intact, and succeeds.

---

### Phase 4: Remove Redundant Top-Right `X` Close Buttons from Companion Dialogs

**Goal**: Eliminate duplicate in-page close buttons in Companion Preferences and Companion Status.

- [Preferences.tsx](../companion/src/components/Preferences.tsx): Remove `.preferences__close-btn` button and `onClose` prop; remove `.preferences__close-btn` CSS from `companion/src/styles/preferences.css`.
- [NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx): Remove `.native-edit-status__close` button and `onClose` prop; remove `.native-edit-status__close` CSS from `companion/src/styles/native-edit-status.css`.
- [App.tsx](../companion/src/App.tsx): Remove `onClose={handleViewClose}` from `<Preferences />` and `<NativeEditStatus />`, and remove `handleViewClose` if unused.
- Update [PreferencesPreview.tsx](../companion/src/components/PreferencesPreview.tsx), [NativeEditStatusPreview.tsx](../companion/src/components/NativeEditStatusPreview.tsx), `Preferences.test.tsx`, and `NativeEditStatus.test.tsx`.

---

### Phase 5: Replace Background Sync Icon Count with Files Requiring Sync

**Goal**: Show only the number of files with unsynced local changes on the browser toolbar icon (based on direct pending-edit evidence), and omit the numeric pill for older Companions.

- [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs): Add `session_requires_sync(view, control) -> bool` checking direct pending-edit evidence (`sync_phase` in `{Capturing, Publishing}`, `waiting_for_writer`, `has_pending_capture`, `pending_snapshots > 0`, `has_uncertain_publication`, `has_local_only_pause`, or capture-blocked storage attention). Exclude clean sessions with warnings (such as `AuthorizationRecoveryRequired` on clean reopen).
- [native_edit.rs](../companion/src-tauri/src/server/native_edit.rs): Add `pending_sync_count: usize` to `NativeEditStatus` (computed across all active sessions before `MAX_CURRENT_SESSIONS` truncation).
- [companionNativeEdit.ts](../frontend/src/types/companionNativeEdit.ts) & [companion.ts](../frontend/src/services/companion.ts): Parse optional `pending_sync_count` safely so older Companions without it return `undefined` / `null`.
- [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) & [DesktopToolbarActions.tsx](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx):
  - Rename `activeEditCount` → `pendingSyncCount`, reading `currentEditActivity?.connection.state === "connected" ? (currentEditActivity.pendingSyncCount ?? null) : null` (no frontend fallback classifier).
  - Show the numeric badge (`1`–`99+`) when `pendingSyncCount !== null && pendingSyncCount > 0` across `ready | watching | waiting | syncing | needs_attention` (keeping the `!` badge on `needs_attention` when `pendingSyncCount` is `0` or `null`, and the normal status icon for older Companions).
  - Update tooltip and ARIA copy to describe files with unsynced local changes.
- Update `status_projection` Rust tests (including clean `AuthorizationRecoveryRequired` reopen = `0`), `DesktopToolbarActions.test.tsx`, `companionService.test.ts`, and `FileBrowser` tests.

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
