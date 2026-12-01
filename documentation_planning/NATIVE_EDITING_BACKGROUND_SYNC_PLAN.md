# Native Editing Background Sync Plan

Status: Proposal for review. No implementation is included.

## Goal and scope

**Goal: Improve the user's save experience.** Let users save in their native app without a second Save action in Companion or a window that covers part of the editor. Show when changes are saved locally and when they are synced to SMB.

For SMB files, keep the current flow: Companion downloads a full working copy and opens that file in the user's native app. After the user saves, Companion attempts to sync the change in the background. Remove the always-on-top **Done Editing** window from the automatic path. Keep the existing manual flow for deployments that cannot use automatic sync safely.

Start on Windows. Do not add CFAPI, a virtual drive, an SMB tunnel, or an app allowlist. The app opens an ordinary local file and needs no integration with Sambee. Local-drive editing already opens the real file and does not need a sync worker.

**Product contract:** Save writes to the local file. **Synced to SMB** means the server confirmed a specific local version. Companion does not promise to upload every intermediate save or to upload while another handle prevents safe capture. A filesystem event, a closed handle, and an unchanged hash do not prove that an arbitrary app has completed a multi-step save. If guaranteed publication of every completed save while any app holds the file open remains a requirement, this design is not sufficient.

During an active edit session, automatic save-back uses the last successful replacement without checking for changes to the SMB original. A background save can overwrite changes made by another client or restore a file that another client deleted. After lock loss, Companion checks the SMB file before it resumes uploading.

The working folder starts with only the selected file. Apps can create siblings such as backups, lock files, or temporary files. They stay local. The worker does not infer a remote rename or deletion from a local rename, deletion, or Save As. Same-name replacement is eligible for sync. Remote backups and associated-file workflows are out of scope.

## Current code and reuse

| Area | Keep or change |
|---|---|
| [Native edit lifecycle](../companion/src-tauri/src/lib.rs) | Keep deep-link authorization, download, app picker, and native launch. For automatic sessions, register the folder watcher and persist the baseline before launch. Replace the window-owned polling and heartbeat with session-owned tasks. |
| [Working copy](../companion/src-tauri/src/sync/temp.rs) and [operation state](../companion/src-tauri/src/sync/operations.rs) | Keep one working directory per session and the existing file naming. Store recoverable automatic sessions in private, persistent per-user application data rather than relying on the OS temp directory. Keep journals, credentials, and immutable snapshots outside the folder visible to the editor. Read prior sidecars through the existing recovery path. |
| [Finish, conflict, and recovery commands](../companion/src-tauri/src/commands/open_file.rs) | Reuse user-facing recovery and authentication flows where applicable. Do not call the current finish command on every change: it releases the lock, recycles the file, and has a separate modification-time check before upload. |
| [Companion API](../backend/app/api/companion.py) and [SMB storage](../backend/app/storage/smb.py) | Keep the current upload endpoint for the manual flow. Add a separate, versioned automatic save contract. Reuse the existing SMB rename-with-replacement operation; stage the candidate in a `.sambee` subfolder of the original file's parent folder. |

## Design

### 1. Start and observe a session

1. Negotiate server support and connection eligibility before launch. Persist the selected mode. Do not switch a pending automatic session to the legacy upload endpoint after an error.
2. Keep the existing Sambee edit-session lock and scoped authorization. Download the file as today. Use the digest of the downloaded bytes as the initial recovery baseline, and update it only when Companion confirms that a specific snapshot reached SMB or is already present there. Do not fetch a remote revision for normal automatic save-back.
3. Before opening the app, persist the session identity, authorized remote target, and local baseline digest. Start one worker per canonical remote target. A duplicate open in Companion must reuse the working copy or point the user to the existing session. Key this check on normalized server, connection, and the backend's path identity rules, not on the raw deep-link text.
4. Watch the parent directory for changes involving the selected name. Reopen by path when an editor replaces the file. Coalesce bursts of events to limit work. Reconcile on startup, after observer failure or overflow, and periodically while active. A temporarily missing path stays pending; it does not mean that the remote file should be deleted.

### 2. Capture and queue a local version

- Treat change notifications and a quiet period as reasons to try a read, not as evidence of a complete save. On Windows, prototype a short read that denies concurrent data writes and yields to a foreground app through an appropriate oplock. Verify actual sharing, mapped-write, replacement, and oplock-break behavior. Do not use a share-all read with only a timer as the fallback.
- Open the expected regular file without following redirects such as symlinks or junctions. Ensure that the file is in the private workspace. Read by handle into a private staging file. Discard the candidate if protection breaks during capture, a read fails, or the selected name no longer refers to the same file. Release the handle before any network call. An empty file is valid if it passes the same rules as any other capture.
- If a writable handle prevents capture, keep the local copy, show **Waiting for the app**, and retry with bounded backoff. Do not terminate the app or force a handle closed. If the state persists, tell the user that closing the document can let sync continue.
- After successful capture, make the snapshot durable before marking it ready. Record the session, save ID, capture generation, content digest, and staging location. Use atomic journal updates and define startup recovery for a snapshot created before its journal entry. Skip a capture whose digest matches the last confirmed content when no earlier save is unresolved.
- Upload only immutable snapshots. Keep at most one save in flight per target. A newer verified capture can replace an older one that was never sent. It cannot replace an in-flight save or one with an unknown result. A new local edit during upload keeps the session pending even if the earlier save succeeds.

### 3. Publish and reconcile on the server

- Use the operation's authenticated target. Recheck user access, write permission, Sambee edit-session lock ownership, and capability at publication. Accept a save ID and content digest. Validate the received content and reject reuse of a save ID with different request data. Confirm the save ID and digest on success.
- Write the complete snapshot to a uniquely named candidate in a `.sambee` subfolder of the original file's parent folder. For example, stage `docs/report.docx` in `docs/.sambee/`. Access to that folder is a deployment responsibility. Do not add special ACL or metadata preservation; the resulting file can have different permissions or metadata from the original.
- Verify the complete candidate, then call `smbclient.replace` to rename it over the original in one operation. The rename consumes the candidate on success. On confirmed failure, keep the local edit, report the error, and clean up the abandoned candidate. Do not fall back to truncating the original. Normal publication does not hold an exclusive SMB handle on the original, check its revision, or coordinate with other writers.
- Record a durable save intent and retain the result for at least the client's supported recovery window. SMB publication and the server receipt are not one transaction. If a timeout or crash leaves the result unknown, look up the save ID before any cleanup or retry. If necessary, compare the destination digest with the intended digest. A match can show that the desired bytes are present; it does not prove which actor wrote them. If the result is still ambiguous, pause, keep the snapshot, and require resolution. Do not blindly replay a replacement.
- Distinguish retryable transport errors from access revoked, lock lost, sign-in required, and unknown publication. Retry with backoff only when safe under the save protocol. A recovered lock does not authorize publication until the recovery check below succeeds.

### 4. Recover the lock and resume background uploads

Follow [PR #530](https://github.com/sambee-app/sambee/pull/530) and the [browser editor's recovery pattern](../website/content/docs/3.0/user-guide/view-and-edit-files/file-locking-and-conflict-resolution/index.md): preserve the draft, try once to reacquire the lock, and check the current file before using the draft. Unlike the browser editor, Companion resumes background upload without another Save click when the check passes.

1. Keep the current heartbeat interval, lock timeout, and operation token lifetime. If Companion cannot reach Sambee, keep the working copy and queued snapshots. Retry on reconnect with backoff. If the lock and authorization are still valid, continue normally.
2. If the server reports lock loss, persist that uploads are paused and make one automatic recovery attempt for that interruption. Use a dedicated endpoint that accepts a still-valid operation token scoped to the same user and target, checks current write access, and acquires a new lock only if no other session holds one. Return fresh lock credentials. Do not accept an expired token or take over another session's lock. Persist the new credentials for the existing working copy without clearing the pause. A restart during recovery must not bypass verification.
3. If another session holds the lock, keep the copy and offer **Retry sync**. If the token expired, offer **Resume in Sambee**. Bind a fresh browser handoff to the same verified user, server, and canonical target, then attach it to the existing session and run the same recovery check. If a browser request refers to an active session, direct the user to its existing copy instead of acquiring a second lock or downloading a second copy. If write access was revoked, keep the local copy available for export and do not upload it.
4. After acquiring a new lock, resolve any uncertain publication before sending another save. Then read and hash the current SMB file under the recovered Sambee lock. Use the content digest, not modification time. Reconcile against the specific pending snapshot and the last confirmed baseline:

   | Current SMB content | Action |
   |---|---|
   | Matches the pending snapshot | Do not upload that snapshot again. Record its content as confirmed and leave any newer local changes pending. |
   | Matches the recovery baseline | Resume automatic upload of the pending edit. |
   | Differs from both, is missing, or cannot be verified | Keep the local copy and pause. Tell the user why. Do not automatically overwrite or recreate the file. |

This comparison detects changes visible at recovery time. It does not prevent a direct SMB client from writing between the check and replacement. Do not add a remote revision check to each normal save.

### 5. Status, recovery, and end of session

#### Companion status in the file browser

Add an icon-only **Companion status** button immediately to the left of **System health** in the [desktop toolbar](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx). Show it only on desktop platforms for which Sambee ships Companion, whether or not System health is visible. Pairing enables browser status; it is not a new requirement for SMB native editing.

Follow the [System health icon](../frontend/src/components/HealthMonitoring/HealthStatusIcon.tsx) pattern: use one recognizable Companion icon with a small status overlay. Use neutral styling for normal activity and the System health attention colors when the user needs to act. Use a tooltip and an accessible name that include the current status. Do not add visible text beside the icon or rely on color alone.

| Toolbar status | Meaning |
|---|---|
| Not paired | There is no verified pairing. If Companion is also unreachable, show **Set up Companion** without guessing whether it is installed. |
| Companion unreachable | A saved pairing exists but the browser cannot reach Companion. Do not assume Companion is stopped. |
| Pairing or update required | A probe confirms that the saved pairing needs repair or the browser and Companion are incompatible. |
| Checking or status unavailable | No current activity data is available. This includes a stale response or a Companion version without activity reporting. Do not show **Ready**. |
| Ready | Companion reports no active edit sessions or pending sync work for this account and server. |
| Native edit active | An edit session is active, with no pending upload. This does not imply that the editor window is still open. |
| Syncing | At least one snapshot is uploading. Do not show this state for an upload that is waiting. |
| Waiting to sync | Changes are saved locally but Companion is waiting for the app, the connection, or lock verification. |
| Sync needs attention | At least one edit needs user action. Keep the attention overlay visible until the issue clears. |

Use the connection state first if activity data is unavailable. With current activity data, show the highest-priority state: **Sync needs attention**, **Syncing**, **Waiting to sync**, **Native edit active**, then **Ready**.

The button opens a read-only **Companion status** dialog, modeled on the [System health dialog](../frontend/src/components/HealthMonitoring/SystemHealthDialog.tsx). Use the shared dialog shell and restore focus to the toolbar button on close. Show:

- The current connection and sync status, with a specific reason if attention is needed or status is unavailable.
- Active edit sessions and a bounded list of recent ones. Show the file name, its current state, and when that state last changed. Examples: **Editing**, **Waiting to sync**, **Syncing**, **Sync complete**, and **Needs attention**. An active session can show that its last save completed without implying editing ended. Show **Sync complete** only for confirmed content with no newer local change pending.
- A link to [Settings > Local Drives](../frontend/src/pages/LocalDrivesSettings.tsx) for Companion setup, pairing, connection, or update issues. Do not copy those controls into the dialog. For a file-specific problem, explain the next step and direct the user to Companion's existing recovery surface rather than adding a second recovery UI.

Reuse [Companion detection and pairing](../frontend/src/hooks/useCompanion.ts) and use one authenticated localhost activity response from the same state that drives the tray. Limit file names and activity to the verified current Sambee server and signed-in account; an origin pairing alone does not establish account identity. Do not return local working paths or credentials. Refresh on window focus and poll only while the browser is visible. If activity is stale or the account changes, do not show it as current.

#### Companion notifications and recovery

| State | User experience |
|---|---|
| No work pending or latest version confirmed | Keep status available in the tray and browser dialog. Do not open an overlay or notify on every save. |
| Waiting for file, offline, or uploading | Show that changes are local and give the reason. Continue safe retries without requiring a second Save click. |
| Lock recovery in progress | Show **Saved locally · checking whether sync can resume**. Keep uploads paused until verification passes. |
| Publication failure, blocked lock recovery, or unresolved publication | Notify once per problem when it first requires action. Keep the issue available from the tray even if the notification is suppressed or the browser is closed, unpaired, or unable to reach Companion. Offer the applicable action in Companion: **Retry sync**, **Resume in Sambee**, open the edited copy, or save a separate copy. If SMB content changed during the interruption, explain that Companion kept the local edit and did not publish it. |

Restore pending sessions and rescan their working copies on restart. Do not assume that the document closed because the launcher process exited, the file has been quiet, or Companion restarted. Keep lock renewal separate from upload and the tray. In the first release, offer **End session** to stop monitoring and release the lock; it is not required for saving. If a save is pending or uncertain, offer to keep the edit for recovery rather than deleting anything. End, retry, and quit must not race with publication. Keep the working copy if it may still be open. Apply cleanup only to confirmed-ended sessions that have no unresolved data, and do not silently delete local backups. Document the retention and disk-space policy before release.

## Delivery order and release gates

| Phase | Deliverable and exit criteria | Effort and risk |
|---|---|---|
| 1. Windows and SMB prototype | Test protected capture with ordinary NTFS files. Verify atomic replacement from the `.sambee` subfolder on Windows SMB and Samba, including a failed replacement. | 1–2 engineer-weeks. High uncertainty. |
| 2. Save and lock recovery contract | Add version negotiation, staged replacement, save IDs, result lookup, and recovery of uncertain writes. Add scoped lock reacquisition and a way to attach fresh browser authorization to an existing session. Fault tests pass at upload, verification, publication, and receipt boundaries. | 2–4 engineer-weeks for publication. Estimate the additional lock and handoff work after the prototype. |
| 3. Windows worker and recovery | Add observation, protected capture, durable queue, lifecycle control, tray status, and recovery actions. Add the authenticated activity response, desktop icon, and status dialog. Verify the SMB digest after lock recovery before resuming the queue. Reuse the current picker and manual path. | 3–5 engineer-weeks for the worker and recovery; estimate browser status and account scoping separately. High capture and lifecycle risk. |
| 4. Limited rollout | Start off by default. Enable only on Windows and eligible SMB deployments. Verify mixed client/server versions, rollback with pending edits, and usable support diagnostics. Update the user, admin, and developer guides for the release that introduces the feature. | 1–2 engineer-weeks. Medium rollout risk. |

These are rough estimates, not delivery dates. The main uncertainties are when Companion can capture a local save and how it can recover when SMB does not confirm a replacement. Native edit support for other OSes is unchanged until their capture and recovery behavior has its own verification.

### Verification before enabling automatic mode

- **Windows capture:** Use a native test harness for in-place writes, a deliberate pause mid-write, a writable handle held across multiple saves, mapped writes, deliberate empty saves, a rename-over replacement, and a writer that opens during capture. A blocked or interrupted capture must not publish. Test representative real apps as additional coverage, not as an allowlist.
- **File scope:** Scratch and backup siblings, Save As, and local deletes must not create, rename, or delete remote files. Test symlinks, junctions, aliases, and replacement races. Verify the editor sees the intended file and no journal or credentials.
- **Server integrity:** Fail or disconnect after staging, during publication, and after publication but before acknowledgement. Verify that success consumes the candidate, a confirmed failure leaves the local edit available, and no incomplete candidate replaces the original. Test lock loss, permission revocation, same-ID retry, and a newer local save during upload. Verify that changed remote content does not block a replacement and that an uncertain result does not trigger an unconditional retry.
- **Lock recovery:** Test reconnect before expiry, reacquisition with a valid token, a competing lock, expired authorization with a fresh browser handoff, and revoked write access. Verify that recovery uses the same working copy and does not create a duplicate. Cover an unchanged SMB file, a match with the pending snapshot, different content, a missing or unreadable file, an unresolved save, and restart after reacquisition but before verification. Only a verified match may resume background uploads without user action.
- **Recovery and UX:** Kill Companion before and after snapshot persistence, restart while the native app is still open, and fill the local disk. Pending data must survive or remain recoverable from the working copy. Verify that normal launch and save do not open a persistent window, failure messages name the action to take, and local-drive and legacy SMB editing still work.
- **Browser status:** Verify icon placement and visibility on supported and unsupported platforms, including when System health is hidden. Test unpaired, unreachable, incompatible, and stale responses. Verify keyboard access, focus restoration, and that an edit needing attention takes priority over an upload in progress. Check that the dialog shows current and recent files for only the signed-in account and server, marks only confirmed saves complete, and links to **Settings > Local Drives** without duplicating its controls.

## Decisions for review

1. Accept eventual sync, including the case where a file cannot sync until the app releases its handle. If not, revisit the mounted-filesystem design.
2. Confirm that local-only backups and unchanged remote names are acceptable in the first release.

## Plan review findings

Finding numbers are retained for review references. Section references in the findings refer to the proposal as reviewed. Finding 4 is superseded: normal saves do not compare remote revisions or coordinate with other writers. The content check in lock recovery is separate.

### High-severity findings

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
