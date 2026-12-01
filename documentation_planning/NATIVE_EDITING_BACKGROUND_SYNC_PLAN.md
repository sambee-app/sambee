# Native Editing Background Sync Plan

Status: Proposal for review. No implementation is included.

## Goal and scope

**Goal: Improve the user's save experience.** Let users save in their native app without a second Save action in Companion or a window that covers part of the editor. Show when changes are saved locally and when they are synced to SMB.

For SMB files, keep the current flow: Companion downloads a full working copy and opens that file in the user's native app. After the user saves, Companion attempts to sync the change in the background. Remove the always-on-top **Done Editing** window from the automatic path. Keep the existing manual flow for deployments that cannot use automatic sync safely.

Start on Windows. Do not add CFAPI, a virtual drive, an SMB tunnel, or an app allowlist. The app opens an ordinary local file and needs no integration with Sambee. Local-drive editing already opens the real file and does not need a sync worker.

**Product contract:** Save writes to the local file. **Synced to SMB** means the server confirmed a specific local version. Companion does not promise to upload every intermediate save or to upload while another handle prevents safe capture. A filesystem event, a closed handle, and an unchanged hash do not prove that an arbitrary app has completed a multi-step save. If guaranteed publication of every completed save while any app holds the file open remains a requirement, this design is not sufficient.

The working folder starts with only the selected file. Apps can create siblings such as backups, lock files, or temporary files. They stay local. The worker does not infer a remote rename or deletion from a local rename, deletion, or Save As. Same-name replacement is eligible for sync. Remote backups and associated-file workflows are out of scope.

## Current code and reuse

| Area | Keep or change |
|---|---|
| [Native edit lifecycle](../companion/src-tauri/src/lib.rs) | Keep deep-link authorization, download, app picker, and native launch. For automatic sessions, register the folder watcher and persist the baseline before launch. Replace the window-owned polling and heartbeat with session-owned tasks. |
| [Working copy](../companion/src-tauri/src/sync/temp.rs) and [operation state](../companion/src-tauri/src/sync/operations.rs) | Keep one working directory per session and the existing file naming. Store recoverable automatic sessions in private, persistent per-user application data rather than relying on the OS temp directory. Keep journals, credentials, and immutable snapshots outside the folder visible to the editor. Read prior sidecars through the existing recovery path. |
| [Finish, conflict, and recovery commands](../companion/src-tauri/src/commands/open_file.rs) | Reuse user-facing recovery and authentication flows where applicable. Do not call the current finish command on every change: it releases the lock, recycles the file, and has a separate modification-time check before upload. |
| [Companion API](../backend/app/api/companion.py) and [SMB storage](../backend/app/storage/smb.py) | Keep the current upload endpoint for the manual flow. Add a separate, versioned automatic save contract. Reuse SMB staging primitives where their safety and metadata behavior meet this contract. |

## Design

### 1. Start and observe a session

1. Negotiate server support and connection eligibility before launch. Persist the selected mode. Do not switch a pending automatic session to the legacy upload endpoint after an error.
2. Keep the existing server edit lock and scoped authorization. Download the file with a baseline revision that identifies the **bytes actually delivered**, not metadata read in a separate request. If the server cannot establish that baseline, do not start automatic mode.
3. Before opening the app, persist the session identity, authorized remote target, baseline revision, and local baseline digest. Start one worker per canonical remote target. A duplicate open in Companion must reuse the working copy or point the user to the existing session. Key this check on normalized server, connection, and the backend's path identity rules, not on the raw deep-link text.
4. Watch the parent directory for changes involving the selected name. Reopen by path when an editor replaces the file. Coalesce bursts of events to limit work. Reconcile on startup, after observer failure or overflow, and periodically while active. A temporarily missing path stays pending; it does not mean that the remote file should be deleted.

### 2. Capture and queue a local version

- Treat change notifications and a quiet period as reasons to try a read, not as evidence of a complete save. On Windows, prototype a short read that denies concurrent data writes and yields to a foreground app through an appropriate oplock. Verify actual sharing, mapped-write, replacement, and oplock-break behavior. Do not use a share-all read with only a timer as the fallback.
- Open the expected regular file without following redirects such as symlinks or junctions. Ensure that the file is in the private workspace. Read by handle into a private staging file. Discard the candidate if protection breaks during capture, a read fails, or the selected name no longer refers to the same file. Release the handle before any network call. An empty file is valid if it passes the same rules as any other capture.
- If a writable handle prevents capture, keep the local copy, show **Waiting for the app**, and retry with bounded backoff. Do not terminate the app or force a handle closed. If the state persists, tell the user that closing the document can let sync continue.
- After successful capture, make the snapshot durable before marking it ready. Record the session, save ID, capture generation, content digest, and staging location. Use atomic journal updates and define startup recovery for a snapshot created before its journal entry. Skip a capture whose digest matches the last confirmed content when no earlier save is unresolved.
- Upload only immutable snapshots. Keep at most one save in flight per target. A newer verified capture can replace an older one that was never sent. It cannot replace an in-flight save or one with an unknown result. Bind the next save to the last confirmed remote revision when it is sent. A new local edit during upload keeps the session pending even if the earlier save succeeds.

### 3. Publish and reconcile on the server

- Use the operation's authenticated target. Recheck user access, write permission, lock ownership, and capability at publication. Accept a save ID, expected remote revision, and content digest. Validate the received content and reject reuse of a save ID with different request data. Return the committed revision for a confirmed save.
- Write to a unique sibling stage on the SMB share. Verify the complete stage before publication; do not truncate the visible original. Serialize final revision check and publication with **all** authorized Sambee mutations of the target, including writes, renames, and deletion. Check how a replacement affects ACLs, timestamps, and other supported metadata. If the original is missing, replaced, or has changed, return a conflict instead of recreating or overwriting it.
- **Release gate for other SMB writers:** a Sambee edit lock does not stop direct SMB clients or another path to the same share. An SMB rename can publish a complete file atomically, but does not make the preceding revision check atomic. Enable automatic replacement only where a verified upstream primitive protects the check through publication, or where the deployment enforces that all mutations pass through the same Sambee coordination boundary. Verify aliases, overlapping connections, and multiple backend processes. Do not enable automatic sync on mixed-writer shares based solely on a toggle or an immediate pre-rename check.
- Record a durable save intent and retain the result for at least the client's supported recovery window. SMB publication and the server receipt are not one transaction. If a timeout or crash leaves the result unknown, look up the save ID and reconcile against the current remote revision and digest. A digest match can show that the desired bytes are present; it does not prove which actor wrote them. If the result is still ambiguous, pause, keep the snapshot, and require resolution. Do not blindly replay a replacement.
- Distinguish retryable transport errors from conflict, access revoked, lock lost, sign-in required, and unknown publication. Retry with backoff only when safe under the save protocol. Do not reacquire a lock and overwrite by default. Keep the edited data available for recovery, including when authorization cannot be restored.

### 4. Status, recovery, and end of session

| State | User experience |
|---|---|
| No work pending or latest version confirmed | Show session status in the tray. Do not open an overlay or notify on every save. |
| Waiting for file, offline, or uploading | Show that changes are local and give the reason. Continue safe retries without requiring a second Save click. |
| Conflict, sign-in, lock loss, or unresolved publication | Notify once per problem. Offer the applicable action: sign in, retry after verification, open the edited copy, or save a separate copy. Never label the latest local version as synced while it is pending. |

Restore pending sessions and rescan their working copies on restart. Do not assume that the document closed because the launcher process exited, the file has been quiet, or Companion restarted. Keep lock renewal separate from upload and the tray. In the first release, offer **End session** to stop monitoring and release the lock; it is not required for saving. If a save is pending or uncertain, offer to keep the edit for recovery rather than deleting anything. End, retry, and quit must not race with publication. Keep the working copy if it may still be open. Apply cleanup only to confirmed-ended sessions that have no unresolved data, and do not silently delete local backups. Document the retention and disk-space policy before release.

## Delivery order and release gates

| Phase | Deliverable and exit criteria | Effort and risk |
|---|---|---|
| 1. Windows and SMB prototype | Test protected capture with ordinary NTFS files. Test the SMB check-to-publication window on Windows SMB and Samba. Decide whether an enforced Sambee-only writer configuration is practical. Stop or narrow the rollout if neither safe publication mode is available. | 1–2 engineer-weeks. High uncertainty. |
| 2. Save contract | Add version negotiation, staged conditional publication, save IDs, result lookup, and recovery of uncertain writes. Fault tests pass at upload, verification, publication, and receipt boundaries. | 2–4 engineer-weeks. High data-integrity risk. |
| 3. Windows worker and recovery | Add observation, protected capture, durable queue, lifecycle control, tray status, and recovery actions. Reuse the current picker and manual path. | 3–5 engineer-weeks. High capture and lifecycle risk. |
| 4. Limited rollout | Start off by default. Enable only on Windows and eligible SMB deployments. Verify mixed client/server versions, rollback with pending edits, and usable support diagnostics. Update the user, admin, and developer guides for the release that introduces the feature. | 1–2 engineer-weeks. Medium rollout risk. |

These are rough estimates, not delivery dates. The largest uncertainty is whether SMB publication can meet the writer-coordination gate without restricting deployment. Native edit support for other OSes is unchanged until their capture and recovery behavior has its own verification.

### Verification before enabling automatic mode

- **Windows capture:** Use a native test harness for in-place writes, a deliberate pause mid-write, a writable handle held across multiple saves, mapped writes, deliberate empty saves, a rename-over replacement, and a writer that opens during capture. A blocked or interrupted capture must not publish. Test representative real apps as additional coverage, not as an allowlist.
- **File scope:** Scratch and backup siblings, Save As, and local deletes must not create, rename, or delete remote files. Test symlinks, junctions, aliases, and replacement races. Verify the editor sees the intended file and no journal or credentials.
- **Server integrity:** Fail or disconnect after staging, during publication, and after publication but before acknowledgement. Test changed remote content, lock loss, permission revocation, same-ID retry, and a newer local save during upload. Race a direct SMB writer at final publication. No incomplete stage may replace the original; no uncertain result may trigger an unconditional retry.
- **Recovery and UX:** Kill Companion before and after snapshot persistence, restart while the native app is still open, and fill the local disk. Pending data must survive or remain recoverable from the working copy. Verify that normal launch and save do not open a persistent window, failure messages name the action to take, and local-drive and legacy SMB editing still work.

## Decisions for review

1. Accept eventual sync, including the case where a file cannot sync until the app releases its handle. If not, revisit the mounted-filesystem design.
2. Confirm that local-only backups and unchanged remote names are acceptable in the first release.
3. Accept a limited rollout on shares with verified writer coordination. If arbitrary direct SMB writers must be supported immediately, keep automatic replacement off until the prototype proves a safe publication primitive.

## Plan review findings

### High-severity findings

#### 1. Sibling staging on SMB can expose confidential data, alter file ACLs, or fail on file-only write permissions

- **Plan reference:** "Current code and reuse" and Section 3 ("Write to a unique sibling stage on the SMB share... Check how a replacement affects ACLs, timestamps, and other supported metadata").
- **Finding:** The existing staging helper `stage_and_commit_new_file_from_stream` in [SMB storage](../backend/app/storage/smb.py) creates a new sibling file (`.name.sambee-stage-<uuid>`) and replaces the target with `smbclient.replace`. On Windows SMB and Samba, this pattern has three risks:
  1. **Confidentiality exposure:** A newly created sibling file inherits permissions from the parent folder. If the target file has stricter permissions than its parent folder, other share users can read the staged bytes during upload or after a crash if stage cleanup fails.
  2. **ACL and identity replacement:** Replacing the target from a new sibling file can replace explicit file ACLs and ownership with parent-inherited defaults, change the NTFS file ID (`stable_id`), reset creation time, and remove alternate data streams.
  3. **Parent-folder permission failure:** Creating and replacing from a sibling file requires add-file and delete-child permissions on the parent folder. Users who have write permission on an existing file without create and delete permissions on the folder cannot save through a sibling stage.
- **Recommendation:** Move the choice between sibling staging and handle-based writes, along with ACL and metadata preservation, into **Phase 1 exit criteria**. Require verified restrictive permissions on any stage file before writing user bytes, define abandoned-stage cleanup and recovery, and disable automatic replacement when permissions or ACL preservation cannot be guaranteed.

#### 2. Current lock and token lifetimes stop offline retries after 2 minutes, and no flow reconnects an existing working copy

- **Plan reference:** Sections 1.2, 1.3, 3, and 4 ("Keep the existing server edit lock and scoped authorization", "Waiting for file, offline, or uploading... Continue safe retries without requiring a second Save click", "Offer the applicable action: sign in, retry after verification...", and "A duplicate open in Companion must reuse the working copy").
- **Finding:**
  1. `HEARTBEAT_TIMEOUT_SECONDS` in [edit lock model](../backend/app/models/edit_lock.py) is **120 seconds**, enforced every 30 seconds by [lock manager](../backend/app/services/lock_manager.py). `OPERATION_TOKEN_EXPIRE_MINUTES` in [Companion API](../backend/app/api/companion.py) is **15 minutes**. Once an operation token expires, the server returns `recovery_required`. Once a lock expires, `renew_operation_session` in [Companion API](../backend/app/api/companion.py) returns `lock_lost`. Any laptop sleep, VPN drop, or Companion restart longer than 2 minutes stops automatic retries even when the remote file has not changed.
  2. Companion has **no standalone Sambee sign-in flow**. `authenticate_reverse_proxy` in [proxy auth](../companion/src-tauri/src/proxy_auth.rs) only refreshes reverse-proxy cookies; Sambee tokens come only from browser `sambee://` deep-links.
  3. For duplicate opens (Section 1.3), Companion cannot evaluate backend path identity rules (case folding, share prefixes, aliases) locally before contacting the server, yet `acquire_lock` in [Companion API](../backend/app/api/companion.py) returns `409 Conflict` even when the same user already holds the lock.
- **Recommendation:**
  - Define the offline auto-retry window explicitly, or allow safe conditional re-locking on resume when the remote revision still matches the last confirmed revision.
  - Define a server-assisted duplicate-open and reauthorization contract so reopening from Sambee either focuses an active session or attaches fresh authorization to an existing stalled working copy instead of returning `409` or downloading a second copy.

#### 3. Reusing the current conflict "Save as Copy" path will overwrite the original file or fail authorization

- **Plan reference:** "Current code and reuse" ("Reuse user-facing recovery and authentication flows where applicable") and Section 4 ("Offer the applicable action: ... or save a separate copy").
- **Finding:** In the current code, `resolve_conflict_save_copy` in [open file commands](../companion/src-tauri/src/commands/open_file.rs) builds a ` (conflict copy)` path and passes it to `upload_file_with_client` in [upload commands](../companion/src-tauri/src/commands/upload.rs), which **never sends `remote_path` in the multipart request**. On the server, `upload_file_for_companion` in [Companion API](../backend/app/api/companion.py) reads `path` strictly from the single-file JWT claim and requires an active lock on that original path. As a result, the existing conflict-copy flow overwrites the original target instead of creating a copy, and fails on `lock_lost` or `auth_failed`.
- **Recommendation:** Do not reuse the current `resolve_conflict_save_copy` upload path. Specify whether "save a separate copy" in Section 4 saves a **local** file through a native Save-As dialog (which works offline and without server authorization or lock ownership), uploads a **remote** sibling through a dedicated exclusive-create endpoint that does not require the original file's lock, or provides both options.

#### 4. Server-wide mutation coordination and baseline revision capture require broader backend changes than Phase 2 estimates

- **Plan reference:** Section 1.2 ("Download the file with a baseline revision that identifies the bytes actually delivered"), Section 3 ("Serialize final revision check and publication with **all** authorized Sambee mutations of the target, including writes, renames, and deletion"), and Phase 2 ("2–4 engineer-weeks").
- **Finding:**
  1. **Missing cross-endpoint coordination:** In [browser API](../backend/app/api/browser.py), `delete_item`, `remove_file`, `rename_item`, `move_item`, `copy_item`, `stream_transfer_to_new_item`, archive extraction, and standard browser `upload_file` calls without lock parameters do **not** check `EditLock` or use a shared target coordinator.
  2. **Ancestor and alias paths:** Locking only `(connection_id, path)` does not prevent renaming, moving, or deleting an **ancestor folder** (for example, deleting `/docs` while `/docs/report.docx` is publishing), nor mutations through another `Connection` that points to the same SMB host, share, and subpath.
  3. **Baseline revision race and preserved timestamps:** `download_file_for_companion` in [Companion API](../backend/app/api/companion.py) currently stats the file in one SMB call and streams bytes from a separate handle opened with `share_access="rwd"` in [SMB storage](../backend/app/storage/smb.py). In addition, Sambee transfers preserve older modification times via `smbclient.utime`, so `modified_at` alone cannot identify file revisions safely.
- **Recommendation:** Highlight cross-endpoint target coordination (including ancestor-folder mutations and overlapping connections) as a major architectural and schedule risk that can exceed 2–4 engineer-weeks. Specify how the server binds a baseline revision to the exact delivered bytes (for example, reading from one handle with write-denying share access, or verifying handle identity and change time before and after streaming).

### Medium-severity findings

#### 5. Phase 1 does not make live-save behavior in write-handle-holding editors an explicit product gate

- **Plan reference:** Section 2 ("prototype a short read that denies concurrent data writes... If a writable handle prevents capture, keep the local copy, show **Waiting for the app**") and Decision 1.
- **Finding:** If primary Windows desktop editors (such as Microsoft Word or Excel) keep a write-capable handle open while a document stays open, opening the file with `FILE_SHARE_WRITE` denied fails immediately with `ERROR_SHARING_VIOLATION` before an oplock can be granted. In that case, `Ctrl+S` does not sync while the document remains open; sync occurs only after the user closes the document.
- **Recommendation:** Include representative productivity apps (Microsoft Office, LibreOffice, and PDF or image editors) in the **Phase 1 go/no-go gate** so stakeholders verify whether live-save vs. sync-on-close behavior in those apps meets the product goal before starting Phase 2.

#### 6. Uncertain-write reconciliation lacks explicit criteria for automatic confirmation

- **Plan reference:** Section 3 ("look up the save ID and reconcile against the current remote revision and digest. A digest match can show that the desired bytes are present; it does not prove which actor wrote them. If the result is still ambiguous, pause, keep the snapshot, and require resolution").
- **Finding:** [SMB storage](../backend/app/storage/smb.py) already raises `SMBMutationUncertain` when an SMB call times out while its worker may still complete, and `TransferOperation` in [transfer operation model](../backend/app/models/transfer_operation.py) establishes a durable receipt pattern. However, if a crash or timeout occurs *after* SMB publication succeeds and *before* the database receipt commits, the database save record remains unconfirmed. Without explicit rules defining when an unconfirmed save intent plus remote state can auto-confirm, every crash in that window will pause and require manual user resolution—or force full-file SMB reads to compute digests on large files.
- **Recommendation:** Define an explicit state table for automatic confirmation vs. user pause during uncertain-write lookup, and bound the cost of remote digest checks on large files.

#### 7. Memory-buffered file transfers and unbounded local snapshot storage risk resource exhaustion

- **Plan reference:** Section 2 (immutable local staging snapshots), Section 4 ("Document the retention and disk-space policy before release"), and Verification ("fill the local disk").
- **Finding:** `download_file_with_client` in [download commands](../companion/src-tauri/src/commands/download.rs) (`response.bytes().await`) and `upload_file_with_client` in [upload commands](../companion/src-tauri/src/commands/upload.rs) (`fs::read` plus `file_bytes.clone()`) currently read entire files into memory, while the 50 MB warning is only a soft confirmation. Repeated background saves on large files will multiply memory spikes, local snapshot disk usage, and SMB staging traffic.
- **Recommendation:** Require streaming disk and HTTP I/O for automatic sync transfers, and enforce per-session and total local snapshot disk limits during active editing rather than relying only on post-session cleanup.

#### 8. Persistent credentials at rest, suppressed tray notifications, and immediate Quit termination need explicit Companion handling

- **Plan reference:** "Current code and reuse" (persistent per-user application data) and Section 4 (tray status, single notification per problem, startup recovery, and "End, retry, and quit must not race with publication").
- **Finding:**
  1. `CompanionLockContext` in [operation state](../companion/src-tauri/src/sync/operations.rs) currently stores `operation_token` and `lock_capability` in plaintext JSON sidecars. Moving sessions from `%TEMP%` to persistent `%LOCALAPPDATA%` keeps bearer secrets on disk across restarts.
  2. In [Native edit lifecycle](../companion/src-tauri/src/lib.rs) and [Tauri configuration](../companion/src-tauri/tauri.conf.json), Companion starts with no open windows (`windows: []`), has no OS notification plugin in [Cargo manifest](../companion/src-tauri/Cargo.toml), has no listeners for `app.emit("notification", ...)`, broadcasts `emit_leftover_operations` at startup when no window exists, and calls `app.exit(0)` immediately on `TRAY_MENU_QUIT`. In addition, Windows 11 hides new tray icons in the overflow menu by default and Focus Assist can suppress toast notifications.
- **Recommendation:** Protect persisted session secrets at rest (for example, through the OS keychain or DPAPI), define a bounded migration window for legacy `%TEMP%` sidecars, keep problem states and recovery actions accessible from a tray-opened Companion window when OS notifications are suppressed, and replace immediate `app.exit(0)` with coordinated shutdown handling.
