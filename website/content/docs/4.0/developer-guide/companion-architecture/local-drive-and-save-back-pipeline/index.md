+++
title = "Local-Drive and Save-Back Pipeline"
+++

The companion supports two different desktop-side data paths.

- paired local-drive access through the localhost API
- SMB-backed native-app editing with persistent working copies, locks, and background save-back

They are related because the same desktop app participates in both, but they do not share the same trust or data lifecycle.

## Local-Drive Access Pipeline

For local drives, the browser stays in control and the companion behaves like a desktop-local backend.

1. the browser detects the companion through the localhost health endpoint
2. browser and companion pair explicitly
3. the browser requests available drives
4. the browser routes local-drive browse, file, and file-management requests to the companion instead of the server backend
5. a companion-side watcher and WebSocket channel keep local directory state fresh

This is why local drives can appear inside the same UI as SMB shares while still using a different execution path.

## Localhost API Shape

The companion embeds a localhost HTTP server and mirrors the backend API contract closely enough that the frontend can stay mostly connection-type agnostic.

The server is bound to `127.0.0.1:21549` and exposes routes under `/api`.

Representative endpoints include:

- `GET /api/health`: companion availability
- `POST /api/pair/initiate`: begin pairing
- `POST /api/pair/confirm`: finish pairing after dual confirmation
- `GET /api/pair/status`: origin-scoped browser pairing status
- `POST /api/pair/cancel`: cancel a pending pairing for the current browser origin
- `DELETE /api/pair/current`: remove the current browser origin's pairing
- `GET /api/drives`: enumerate available local drives and volumes
- `GET /api/browse/{drive}/list`: list a directory
- `GET /api/browse/{drive}/info`: stat one file or directory
- `GET /api/browse/{drive}/directories`: search directories recursively
- `GET /api/viewer/{drive}/file`: stream a file for inline viewing
- `GET /api/viewer/{drive}/download`: stream a file as a download
- `POST /api/browse/{drive}/upload`: upload a file into the drive-backed path
- `DELETE /api/browse/{drive}/item`: delete a file or directory
- `POST /api/browse/{drive}/rename`: rename a path
- `POST /api/browse/{drive}/create`: create a file or directory
- `POST /api/browse/{drive}/copy`: copy within or across local drives
- `POST /api/browse/{drive}/move`: move within or across local drives
- `POST /api/browse/{drive}/transfer-ws/v1/ticket`: issue a single-use 30-second ticket for a cross-backend WebSocket transfer
- `WS /api/browse/{drive}/transfer-ws/v1`: dedicated single-file WebSocket destination upload (1 MiB max frame/message size)
- `POST /api/browse/{drive}/remove-verified-file`: remove a regular file only if its handle-derived identity, size, and modification time still match `X-Sambee-Source-Fingerprint`
- `WS /api/ws`: companion-side directory change notifications

Response shapes intentionally follow the backend contract so the browser can reuse models such as directory listings and file info instead of maintaining a separate local-drive UI protocol.

The important exception is pairing state: the browser-facing pairing contract is intentionally origin-scoped and typed, rather than exposing a global paired flag or browser-visible inventory of all trusted origins.

## Local-Drive Operation Rules

- the companion mirrors the backend API contract closely so the frontend can stay mostly connection-type agnostic
- local-drive operations use desktop filesystem primitives, not SMB semantics
- local files opened directly through the companion can skip download, lock, and upload entirely

Additional rules that matter in practice:

- image conversion is not part of the companion local-drive path; raw local files are served directly
- local-drive browsing has no SMB edit-lock semantics
- same-drive copy and move use local filesystem operations directly
- cross-backend transfers between SMB and local storage are browser-mediated over a dedicated single-file WebSocket (`/api/browse/{drive}/transfer-ws/v1`) with an RAII stage cleanup guard, live pairing re-checks at `start` and `before_commit`, unpair ticket revocation, and handle-verified source removal (`POST /api/browse/{drive}/remove-verified-file`) for moves

That direct local-open path is intentionally different from SMB-backed native-app editing.

Empty-directory cleanup after a move removes only the selected directory, and only if it is empty. It does not follow a symbolic link or junction in the final path component. On Windows, Companion accepts known cloud placeholder directory tags and asks Windows to remove the directory through the same handle it inspected. If Windows or the sync provider refuses the operation, Companion reports the error and does not retry through the target path.

## Drive Enumeration Model

The companion discovers drives and mounted volumes automatically.

Platform-specific inputs differ, but the goal is the same: expose what the current desktop user can already access through the normal filesystem.

- Windows: fixed drives, removable drives, mapped drives, and virtual drives exposed through the filesystem
- macOS: mounted volumes under the normal desktop volume model
- Linux: mounted filesystems that represent real file content rather than pseudo-filesystems

That includes cloud-backed or virtual drives when they appear through the OS filesystem layer.

The browser therefore does not need manual drive configuration. It asks the companion for the current drive list and renders those entries alongside SMB connections.

The companion should still filter out pseudo-filesystems and other non-file mounts that would only add noise or unsafe paths.

## Browser Routing and Auth Behavior

The browser uses the same UI for SMB and local drives, but the request path changes underneath.

- SMB-backed requests continue through the main Sambee backend
- local-drive requests route to the companion localhost API instead
- the browser detects the companion through the health endpoint
- once paired, it requests drives and merges them into the connection list as local-drive entries

Authentication also changes:

- backend requests use the normal server-side auth model
- companion requests use the pairing-derived HMAC model described in [Browser-to-Companion Trust Model](../browser-to-companion-trust-model/)

Localhost bootstrap follows these rules:

- production trust is established by exact-origin approval during pairing
- development remains practical through loopback-origin allowance
- browser-facing pairing management is limited to the current origin rather than arbitrary origin inventory or deletion

That distinction is critical. Local-drive access is not "server auth pointed at localhost". It is a separate authenticated browser-to-desktop channel.

## Directory-Index Policy Delivery

Directory policy uses the shared settings protocol described in [Browser-to-Companion Trust Model](../browser-to-companion-trust-model/#shared-settings-delivery). Pairing selects authority and permits automatic delivery by any active, authenticated user. Only administrators can edit policy. Companion retrieves canonical settings directly from the authoritative backend without redirects.

Updates serialize against source initialization. Unchanged revisions are no-ops within the same backend identity. Failed delivery or persistence preserves the last valid policy. Authority changes invalidate pending delivery. File APIs must protect policy and index storage from modification. Policy synchronization state is separate from index health.

File-system search policy and native editing policy (`native_edit`) are separate managed sections, each with its own delivery status. Companion snapshots the last valid file-system search policy for each admitted search; browser requests can't set limits. For `native_edit`, the backend omits unrequested optional top-level sections on serialization so older Companions with `deny_unknown_fields` stay compatible, and Companion persists `Applied<NativeEditPolicy>` in a sibling file (`native-edit-policy.json`) so rolling back to an older Companion never blocks `approved-policy.json`. Older Companion versions that don't support an optional section keep their existing settings while reporting `update_required` for that section.

The safe local directory reader is implemented for Linux and Windows. On macOS it fails closed, so local-drive live search is unavailable until an adapter can verify the same redirect and mount-boundary rules.

### Verification and Inactive Cleanup

Change monitoring maintains active indexes. Full verification is a safety net: the defaults are 24 hours with healthy monitoring and 30 minutes with degraded monitoring. The policy helper caps the effective degraded interval at the healthy interval. Startup and monitoring recovery still require verification; observation barriers and pass-acceptance rules are unchanged.

On Linux, `VolumeEvidence::monitoring_reliable()` returns false for `Network` and `Virtual` drives because inotify cannot report remote changes on network and FUSE file systems. These sources use the degraded interval even with a ready watcher. This does not set `Observations::verification_required` or reduce coverage certainty. The worker logs `directory_monitoring_limited` once per source session. Fixed, removable, and unknown Linux drives use the normal watcher-health rules.

All Windows drive classes use the normal watcher-health rules, including network drives. SMB uses server-side `CHANGE_NOTIFY`; a redirector without notification support uses the existing watcher-failure path.

Inactive cleanup uses `min(inactive_retention_seconds, inactive_cleanup_interval_seconds)`. The shared cleanup limit is 300 seconds and is independent of the verification intervals. Initial cleanup and disk-pressure cleanup still run immediately. A longer degraded interval therefore does not delay inactive retention enforcement during disk admission.

The policy version is unchanged. Older Companions keep their last valid policy when they receive an unsupported field or value. Update Companion, then retry delivery.

### Scan and Traversal Rules

Local-drive scans keep committed rows and queued work after interruption or reopen. Child FileIds commit with parent groups and are checked before child traversal. A changed identity requires a fresh parent listing before its children can enter the index. Status polls use memory snapshots; real queries reuse read-only SQLite connections with file-binding checks. Active work prevents idle release, and the shared browser status shows live scan counts.

After 10 minutes without search or status access, a healthy source can become dormant. It releases unused SQLite memory but keeps its native watcher, root, reader, writer, and reconciliation active. The next access uses these resources without starting a full pass. Network and other drives with limited monitoring cannot become dormant.

Companion releases idle sources when monitoring becomes unhealthy, the retention time expires, or full verification is due. It releases the least recently used dormant sources when there are more than eight. Release waits for workers, queries, queued scans, and pending observations to drain. Idle checks and maintenance run separately for each source. An error in one source logs `directory_source_maintenance_failed` once until it recovers and does not stop maintenance of other sources.

Drive removal pauses the source and releases its handles. Maintenance skips paused sources, so only a search can reopen one. `GET /api/browse/{drive}/directories/status` returns metadata and scan progress without searching or opening a source. For paused media, it keeps the last snapshot and reports `source_unavailable`, `source_removable`, and `reopen_after_ms`. After the pause, the quick bar searches, and Companion compares volume evidence. The same volume resumes the source; a new volume generation also starts verification. A different volume replaces the source. See [Quick-Bar Status Contract](../../backend-architecture/smb-change-notification-and-directory-freshness/#quick-bar-status-contract) for the shared refresh rules. Expected `lifecycle` and `watcher_start` invalidations log at DEBUG; other invalidations log at INFO.

Enumeration silently skips descendant symbolic links, Windows junctions, cloud placeholders, and other reparse entries without following them. These exclusions do not create item issues or partial coverage. Root and opened-parent checks still reject redirects and failed identity or boundary validation. Diagnostic records retain a known child path when available, or identify a containing parent when its unreadable child name is unavailable. Parent-owned cleanup and observation-token lifetime do not depend on that displayed path.

Linux uses `openat2` when available and no-follow statx checks for directory children. Only ENOSYS disables future `openat2` attempts; permission, link, and mount errors stay errors. The fallback checks each ancestor without following links. Regular files with known entry types need no metadata call; DT_UNKNOWN entries use no-follow metadata before directory checks. Windows uses the shared 1 MiB enumeration buffer. It validates names, attributes, and reparse tags from directory records and preserves full 128-bit FileIds without opening each child. The queued FileId is checked before that child is traversed.

Windows full scans use `OpenFileById` for parents with queued identities. The returned full identity, volume, directory attributes, and exact native path must match. A 64-bit descriptor is used only when it preserves the full stored identity. If FileId opens cannot supply the parent, relative `NtCreateFile` opens it from the retained root. Relative names are validated before I/O; intermediate and final reparse points are rejected. The returned directory must match the root volume and exact native path. The manager defers a replacement identity before its children can be published. Definite unsupported modes are cached per root, with the checked ancestor walk as the final fallback. Permission, redirection, and transport failures remain errors.

Each native scan retains its checked parent descriptor or ancestor chain through enumeration, batch validation, and pruning. With a healthy watcher, commit and child checks use that read without reopening the parent path. On Linux, a missing, failed, or not-yet-ready watcher requires a root-relative parent identity check before each child batch and final parent completion. This check also applies to parallel full-pass and reconciliation reads. Queued identity and observation-token checks still guard writes.

Full passes verify the root when binding and before acceptance. Between these probes, parent reads check the held root locally. Read errors and traversal issues request another full probe before the next parent opens. Version counters preserve requests raised during a probe. Standalone reads and reconciliation keep full root checks. Windows standalone and final ancestor-walk fallback reads retain no-delete ancestor chains; FileId and relative reads retain the parent handle. Held-parent identity and native-path checks run at read boundaries rather than for each record. Non-root full-pass handles permit delete sharing; the root and strict standalone handles retain no-delete sharing.

Full scans and reconciliation read independent parents with at most four worker threads through a bounded channel. Only the scan thread writes. Paged queue reads carry FileIds; ancestor groups commit before descendants start. Both modes use adaptive content/bookkeeping groups and one disk reservation per group. Reconciliation retains strict reads and does not advance the full-verification clock. Item issue counts stay with observation tokens until final snapshot commit; stale tokens discard their counts and leave work pending. Group exit releases buffered ownership, including after an interruption or storage error.

See [Directory-Index Consistency](../../backend-architecture/smb-change-notification-and-directory-freshness/#directory-index-consistency) for shared index rules and [Manage Directory Search](../../../admin-guide/operations-and-maintenance/manage-directory-search/) for the administrator workflow.

### Listing Feedback

A successful local listing can request background reconciliation when an already active, accepted index lacks a real child directory. The listing does not wait for this work or start an index. Known directories cause no index changes. A bounded prefix check limits optional work in wide folders; directories beyond that prefix depend on monitoring or full verification.

Companion requests one safe parent read, not individual additions. Required updates run first, and repeated hints for the same parent are suppressed until a complete verification pass is accepted. An admitted hint requests verification and selects the degraded interval without changing policy values. Busy or stale feedback is discarded without changing the response. This path is separate from frontend cached navigation and adds no setting.

See [Companion Listing Feedback](../../backend-architecture/smb-change-notification-and-directory-freshness/#companion-listing-feedback) for queue bounds, source binding, admission rules, and the optional SQLite budget.

## Local-Drive Watching and WebSockets

The companion keeps local directory state fresh through its own watcher and WebSocket path.

- the browser opens a companion WebSocket when local-drive behavior is active
- subscriptions are tracked per directory
- the companion shares watcher state when possible instead of creating wasteful duplicate watchers
- local directory changes propagate back into the same browser refresh model used by the file browser

Native watchers do not report deletion of the watched directory on every platform. The companion also checks the target once per second. If the directory is missing or is no longer a directory, the companion removes its watcher state before it sends the change notification. A later subscription can watch a recreated directory.

Directory requests distinguish a missing path from a path with a file in place of a parent directory. This distinction also applies on Windows, where both cases can produce a missing-path OS error. Only a confirmed missing directory returns `directory_not_found`; a file used as a parent returns `not_a_directory`.

This is why local drives can participate in the same dual-pane and refresh workflows as SMB connections without pretending the transport is the same.

## SMB-Backed Native-App Save-Back Pipeline

For SMB-backed native-app editing, Companion coordinates a backend-governed target session. The session owns durable local state, not the app window. Automatic SMB native editing is available only on Windows when the server and Companion expose the compatible save contract.

1. Sambee asks the SMB server for the normalized filename before it admits a new target. The browser uses that verified path in the versioned `sambee://` deep link. Alternate spellings of the same native-edit target use the same session and lock. Distinct filenames on a case-sensitive share remain separate.
1. Companion exchanges the URI token and verifies the operating system, server contract, connection capability, account, and target.
1. Companion derives one stable target identity from the account, server origin, destination revision, connection, and canonical SMB target.
1. Companion records the initial open before it downloads to private persistent storage. It verifies the byte count and digest, flushes the file, and installs it with a write-through rename at the exact SMB basename or its OS-safe local name.
1. Companion commits the target journal, then releases the initial SMB lock before it waits for the app picker. A storage ledger write failure does not undo the committed journal or remove the working copy. Picker prompts wait for the preceding prompt, but downloads and recovery actions do not wait for a prompt.
1. Companion watches only the selected local path. App-created siblings stay local.
1. A notification starts protected capture after a quiet period. A safe capture becomes an immutable disk snapshot with a durable journal entry.
1. Companion acquires or recovers the SMB edit lock, reconciles the current SMB content after required lock recovery, and streams one snapshot to the versioned publication endpoint.
1. The backend stages the upload under the original parent folder and publishes through a protected SMB operation. It stores a durable receipt for the save ID.
1. Companion records the confirmed save and baseline before it removes the superseded snapshot. A confirmed-clean target stays **Watching**, and the lock can be released.

After an interrupted first open, Companion removes an unfinished download and lets the user open the original again. If the file was already installed but the target journal was not committed, Companion verifies the file against the initial download digest. It restores a verified copy and keeps any changed or unreadable copy without starting sync.

## Protected Capture

Directory events and quiet periods request a capture attempt. They do not prove that an app finished a save.

On Windows, capture opens the selected regular file without following redirects and denies concurrent data writes while the handle is read into a private staging file. It verifies the path and file identity before and after capture. It releases the handle before network work starts.

The storage reservation limits the number of bytes that protected capture can write. If the file grows before capture, Companion retries with a new reservation. Companion flushes the staged file through its writable handle. It uses a write-through rename before it records the snapshot in the journal.

If an app holds the working file in a conflicting way, Companion keeps the file, reports **Waiting for the app**, and retries with bounded backoff. It does not terminate the app, force a handle closed, or use a share-all timer read as a fallback.

## Session and Observation Lifetime

Observation state is separate from sync phase.

| Observation | Meaning |
|---|---|
| Watching | Companion observes the selected path. The app can be open, closed, or unknown. |
| Not watching | Companion retains the copy and ignores later file changes. |

After a working copy starts watching, only an explicit stop-watching action or an authorized inactivity-based automatic cleanup changes it to **Not watching** / **Removed**. A released lock, app exit, missing handle, failed app check, quota pressure, or clean sync doesn't stop observation.

The sync phases are **Idle**, **Capturing**, **Publishing**, and **Needs attention**. They do not replace observation state.

## Background Authorization and Lock Recovery

The long-lived grant authorizes short-lived operations for one account, device session, connection destination revision, and canonical target. It does not authorize another target and is not itself an upload token.

The grant survives browser inactivity. Companion protects it with Windows DPAPI in current-user scope. The server rechecks the grant, access, destination revision, permission, and capability when Companion acquires a lock or publishes a snapshot. If the account's `token_version` changed after a password change or sign-out-all, reopening revokes the stale grant and issues a new grant token instead of reviving the old secret.

After a lock release, expiry, restart, or reported lock loss, Companion resolves any uncertain publication first. It then acquires a fresh lock and hashes the live SMB file.

| Current SMB state | Companion action |
|---|---|
| Matches the pending snapshot | Confirm the snapshot without uploading it again. |
| Matches the last confirmed baseline | Publish the pending snapshot. |
| Original is confirmed missing | Publish with create-only semantics if the parent still exists. |
| Differs from both | Pause the original and keep the local edit for conflict recovery. |
| Cannot be verified | Pause and explain the error. |

## Publication Uncertainty

SMB rename and the backend receipt are not one transaction. If Companion cannot classify a result, it keeps the immutable snapshot and save ID, pauses later uploads for that target, and polls the receipt. It does not replay the rename.

Companion checks that the same snapshot is still queued before it starts a publication. If capture replaced that snapshot, the old intent does not start. Quit stops new publications and gives uploads already in progress time to finish. If Quit starts after intent creation but before the upload, Companion fences the unused intent.

Receipt lookup is idempotent and doesn't need a live edit lock. A conclusive receipt confirms only that save ID and digest. A newer local edit remains pending. Before Companion sends a content `PUT`, it records that the upload can start. If there is no intent after a restart and the journal proves that no upload could start, Companion asks the server to reserve that save ID as failed. This prevents a delayed intent request from reserving the same ID. A missing receipt is not proof of failure if an upload could have started or the journal lacks pre-upload proof.

Companion uses `POST /api/companion/native-edit/v1/publications/{save_id}/cancel` to change a `READY` intent to a retryable failure or to reserve an absent ID with pre-upload proof. Both cases produce a conclusive receipt. Neither case cancels an upload that already started.

If no conclusive receipt becomes available, the user can keep the copy local-only. This doesn't cancel a rename that was already sent. Explicit resume later requires backend proof that the old rename can no longer take effect, followed by normal lock recovery.

## Conflict and Recovery Behavior

Companion retains enough local data to recover without another Save.

- **Download edited copy** streams an already captured snapshot through the authenticated localhost API and doesn't write to SMB.
- **Save as copy** creates a unique SMB sibling with create-only semantics on both watching and stopped conflicted sessions. It retains the conflicted snapshot in the queue while recording `confirmed_conflict_copy_digest` and `confirmed_conflict_copy_path`, and doesn't change the sync target.
- **Discard local edits** is available for stopped (`Not watching`) conflicted or non-recoverable sessions (`ContentConflict`, `DestinationRevisionChanged`, `WriteAccessRevoked`, and `SnapshotMissing`) when no publication is uncertain and no capture is pending. The confirmation applies to the reviewed local version and snapshots. If they change, Companion keeps the data and requires a new review. Unless an SMB conflict copy preserves those exact bytes, the UI requires explicit consent to discard. Companion verifies file identity, byte length, and SHA-256 on a protected handle without a temporary copy. It removes only the verified working file, cleans up the queued snapshots, revokes the grant, persists **Removed**, and then attempts best-effort removal of the empty per-target working directory while still holding `target_lock`.
- **Stop watching** preserves the working copy and unresolved snapshots but fences new capture attempts.
- **Remove local copy** and **Automatic cleanup** share one locked single-pass clean-removal helper (`remove_file_matching_digest`). Manual removal requires a stopped session (including stopped `DestinationRevisionChanged` or `WriteAccessRevoked` copies with no unsynced local changes); automatic cleanup applies to both watching and stopped confirmed-clean sessions past the synced retention period. Both run a fail-closed Restart Manager check, open the working file once with `DELETE_GUARD_SHARE_MODE`, hash SHA-256 once against `baseline_digest`, delete via `FileDispositionInfoEx`, persist **Removed** with deferred grant revocation, and then attempt best-effort removal of only the empty per-target working directory (`remove_empty_directory_no_follow`, leaving `snapshots/` and `partials/` and any non-empty sibling files untouched) while holding `target_lock`.
- Capture-only attention states (`StorageBudgetUnavailable`, `StorageFreeSpaceUnavailable`, `WorkingFileMissing`, `WorkingFileUnreadable`) do not block publishing already-captured snapshots. They do not replace a conflict or another issue that already paused publication.

The authenticated browser status response, trusted Tauri commands, and the Companion tray share one projection module (`sync/status_projection.rs`).

Passive status polling doesn't query Windows Restart Manager. Companion checks application use on a blocking worker thread while its status window is visible or when the user requests an explicit removal or discard check. A Restart Manager failure marks app detection unavailable without downgrading verified local file safety.

## Critical Distinction Contributors Must Preserve

- local-drive workflows do not use backend SMB edit locks
- SMB automatic editing uses target-scoped grants, short-lived lock authorization, durable save receipts, and protected background capture
- watching a retained local copy is independent from app activity and live-lock ownership
- a matching digest, file notification, or app-exit signal never proves that an arbitrary app completed a multi-step save
- cross-backend transfers between SMB and local storage are their own browser-mediated flow, not a shortcut through the deep-link edit lifecycle
- localhost API pairing and HMAC auth are part of the product contract, not replaceable convenience layers

If you blur these paths, you usually break either security assumptions or data-integrity guarantees.

## Where the Main Logic Lives

| Path | Responsibility |
|---|---|
| `companion/src-tauri/src/server/native_edit.rs` | authenticated browser status, recovery commands, app-use state, and snapshot download |
| `companion/src-tauri/src/commands/open_file.rs` | app picker and native shell launch |
| `companion/src-tauri/src/sync/automatic.rs` | target identity, durable state, filename mapping, queue, migration, and storage model |
| `companion/src-tauri/src/sync/runtime/` | modular runtime (`mod.rs`, `open.rs`, `worker.rs`, `recovery.rs`, `accounting.rs`, `migration.rs`) |
| `companion/src-tauri/src/sync/status_projection.rs` | shared session state, aggregate status, tray summary, and action projection |
| `companion/src-tauri/src/sync/native_edit_client.rs` | streamed V1 backend client, cancellation, grant self-revocation, and receipt-first error contract |
| `companion/src-tauri/src/native_edit_safety/` | Windows protected capture, DPAPI, Restart Manager, and safe handle-verified removal |
| `backend/app/api/companion_native_edit.py` | bootstrap, grants, lock recovery, streamed publication, cancellation, and save receipts |
| `backend/app/models/native_edit.py` | durable grants, save intents, and publication receipts |
| `backend/app/storage/smb.py` | protected SMB staging and atomic publication |
| `frontend/src/services/backendRouter.ts` | routes browser requests to backend or companion based on connection type |

## Design Constraints and Deliberate Tradeoffs

Some local-drive behavior is intentionally scoped rather than incomplete by accident.

- local direct-open avoids the SMB save-back lifecycle on purpose
- quota pressure doesn't stop watching or remove an existing copy
- automatic cleanup stays disabled in Companion until an authoritative server delivers a `native_edit` policy, and runs on bounded rotating 15-minute sweeps (at most 8 inspected candidates or 256 MiB hashed per sweep)
- raw local files are served directly instead of bundling server-style image conversion into the companion path
- drive scope follows what the current desktop user can already access rather than inventing a separate path-allowlist model by default
- cross-backend file movement is a separate browser-mediated path because SMB and local-drive backends do not share one native transfer primitive

## Validation Expectations

When this pipeline changes, usually run:

```bash
cd companion && npx tsc --noEmit
cd companion && npm run lint
cd companion/src-tauri && cargo test
cd frontend && npm test
cd frontend && npx tsc --noEmit
cd backend && pytest -v
```

The backend checks matter whenever the change touches SMB-backed save-back, lock, heartbeat, or upload behavior.
