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
- For a missing original during lock recovery or an explicit **Save as copy** action, publish the verified candidate with a create-only rename instead of replacement. For **Save as copy**, use a dedicated operation that checks current permission to create a file in the original's parent folder and chooses a unique sibling name, such as `report (conflict copy).docx`. Never overwrite the original or an existing sibling. Do not reuse the legacy conflict-copy upload, which is scoped to the original path.
- Record a durable save intent and retain the result for at least the client's supported recovery window. SMB publication and the server receipt are not one transaction. If a timeout or crash leaves the result unknown, look up the save ID before any cleanup or retry. If necessary, compare the destination digest with the intended digest. A match can show that the desired bytes are present; it does not prove which actor wrote them. If the result is still ambiguous, pause, keep the snapshot, and require resolution. Do not blindly replay a replacement.
- Distinguish retryable transport errors from access revoked, lock lost, sign-in required, and unknown publication. Retry with backoff only when safe under the save protocol. A recovered lock does not authorize publication until the recovery check below succeeds.

### 4. Recover the lock and resume background uploads

Follow [PR #530](https://github.com/sambee-app/sambee/pull/530) and the [browser editor's recovery pattern](../website/content/docs/3.0/user-guide/view-and-edit-files/file-locking-and-conflict-resolution/index.md): preserve the draft, try once to reacquire the lock, and check the current file before using the draft. Unlike the browser editor, Companion resumes background upload without another Save click when the check passes.

1. Keep the current heartbeat interval, lock timeout, and operation token lifetime. If Companion cannot reach Sambee, keep the working copy and queued snapshots. Retry on reconnect with backoff. If the lock and authorization are still valid, continue normally.
2. If the server reports lock loss, persist that uploads are paused and make one automatic recovery attempt for that interruption. Use a dedicated endpoint that accepts a still-valid operation token scoped to the same user and target, checks current write access, and acquires a new lock only if no other session holds one. Return fresh lock credentials. Do not accept an expired token or take over another session's lock. Persist the new credentials for the existing working copy without clearing the pause. A restart during recovery must not bypass verification.
3. If another session holds the lock, keep the copy and offer **Retry sync**. If the token expired, offer **Resume editing session** in Sambee. Bind a fresh browser handoff to the same verified user, server, and canonical target, then attach it to the existing session and run the same recovery check. If a browser request refers to an active session, direct the user to its existing copy instead of acquiring a second lock or downloading a second copy. If write access was revoked, keep the local copy available for export and do not upload it.
4. After acquiring a new lock, resolve any uncertain publication before sending another save. Then read and hash the current SMB file under the recovered Sambee lock. Use the content digest, not modification time. Reconcile against the specific pending snapshot and the last confirmed baseline:

   | Current SMB content | Action |
   |---|---|
   | Matches the pending snapshot | Do not upload that snapshot again. Record its content as confirmed and leave any newer local changes pending. |
   | Matches the recovery baseline | Resume automatic upload of the pending edit. |
   | SMB confirms the original is missing and its parent folder still exists | Publish the pending snapshot at the original path with a create-only rename. If another client creates the file first, recheck its content before taking further action. Never overwrite it through the missing-file path. Do not recreate a missing parent folder. |
   | Differs from both | Pause uploads to the original and keep the local edit. Offer **Download edited copy** and, if the user can create a sibling, **Save as copy**. Show where the sibling was saved. Do not silently resume syncing to the original or redirect future saves to the sibling. Keep any newer local changes pending. |
   | Cannot be verified | Pause and explain why. An access error, timeout, or ambiguous response is not proof that the original is missing. |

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

The button opens the **Companion status** dialog, modeled on the [System health dialog](../frontend/src/components/HealthMonitoring/SystemHealthDialog.tsx). This is the first place to resolve native-editing issues. Use the shared dialog shell and restore focus to the toolbar button on close. Show:

- The current connection and sync status, with a specific reason if attention is needed or status is unavailable.
- Active edit sessions and a bounded list of recent ones. Show the file name, its current state, and when that state last changed. Examples: **Editing**, **Waiting to sync**, **Syncing**, **Sync complete**, and **Needs attention**. An active session can show that its last save completed without implying editing ended. Show **Sync complete** only for confirmed content with no newer local change pending.
- For each issue, say what happened, whether the edit is safe locally, and what the user can do or why they should wait. Link to [Settings > Local Drives](../frontend/src/pages/LocalDrivesSettings.tsx) for setup, pairing, connection, or update issues without duplicating those controls.

Reuse [Companion detection and pairing](../frontend/src/hooks/useCompanion.ts) and use one authenticated localhost activity response from the same state that drives the tray. Limit file names and activity to the verified current Sambee server and signed-in account; an origin pairing alone does not establish account identity. Do not return local working paths or credentials. Refresh on window focus and poll only while the browser is visible. If activity is stale or the account changes, do not show it as current.

#### Issue help and recovery actions

| Issue | Help in the Sambee dialog |
|---|---|
| Companion not set up, pairing lost, incompatible version, or localhost access blocked | Give the specific reason and link to **Settings > Local Drives**. If Companion is unreachable, suggest starting it without claiming it is stopped. **Check again** only refreshes status. |
| Editor is holding the working file open | Show **Saved locally · waiting for the app** when the working copy is available. Explain that sync retries and that closing the document can help. Do not offer a retry that cannot make progress. |
| Sambee or SMB is temporarily unavailable | Identify the failing connection when known. Tell the user if Companion will retry. Offer **Retry sync** only when a retry is useful and safe. |
| Edit lock lost or authorization expired | Show that automatic lock recovery is checking whether sync can resume. If another session holds the lock, offer **Retry sync** after it ends. If authorization expired, offer **Resume editing session** for the same working copy. |
| SMB original missing or changed after lock loss | Show progress if Companion is restoring a confirmed-missing original. If the file changed, explain that the local edit was kept and the original was not overwritten. Offer **Download edited copy** and **Save as copy** as described in lock recovery. If creating a sibling is not permitted, keep download available. |
| Write access revoked | Explain that retry cannot help. Direct the user to the administrator for SMB write access. Offer **Download edited copy** if the user's access to the local snapshot can still be verified. |
| Upload failed or publication is uncertain | Report the cause when known. Offer **Retry sync** for a confirmed retryable failure and **Check publication status** for an uncertain result. The status check looks up the existing save and does not send another upload. |
| Local disk or working copy needs attention | Explain the next step, such as freeing disk space or locating the copy. Do not say that the edit is safe if Companion cannot verify it. Send the user to Companion only if the browser cannot reach it or cannot perform the required local action. |

Companion owns recovery decisions. Include a reason code and available actions for each edit session in the status response. Sambee and the Companion tray use the same commands and safety rules. Scope each browser action to the verified account, server, and edit session; never accept an arbitrary local path. **Download edited copy** streams an authorized, already captured snapshot through the browser without writing to SMB. If no safe snapshot is available, explain why and direct the user to the existing Companion recovery view when it can help.

Keep the toolbar icon and dialog as the persistent notice. Do not notify on every save or duplicate the same alert in the browser and Companion. Notify once from Companion when the user would otherwise miss an issue. Keep it accessible from the tray when the browser is closed, unpaired, or unable to show status.

#### End of session

Restore pending sessions and rescan their working copies on restart. Do not assume that the document closed because the launcher process exited, the file has been quiet, or Companion restarted. Keep lock renewal separate from upload and the tray. In the first release, offer **End session** to stop monitoring and release the lock; it is not required for saving. If a save is pending or uncertain, offer to keep the edit for recovery rather than deleting anything. End, retry, and quit must not race with publication. Keep the working copy if it may still be open. Apply cleanup only to confirmed-ended sessions that have no unresolved data, and do not silently delete local backups. Document the retention and disk-space policy before release.

## Delivery order and release gates

| Phase | Deliverable and exit criteria | Effort and risk |
|---|---|---|
| 1. Windows and SMB prototype | Test protected capture with ordinary NTFS files. Verify atomic replacement from the `.sambee` subfolder on Windows SMB and Samba, including a failed replacement. | 1–2 engineer-weeks. High uncertainty. |
| 2. Save and lock recovery contract | Add version negotiation, staged replacement, create-only publication for missing files and conflict copies, save IDs, result lookup, and recovery of uncertain writes. Add scoped lock reacquisition and a way to attach fresh browser authorization to an existing session. Fault tests pass at upload, verification, publication, and receipt boundaries. | 2–4 engineer-weeks for publication. Estimate the additional lock and handoff work after the prototype. |
| 3. Windows worker and recovery | Add observation, protected capture, durable queue, lifecycle control, and tray fallback. Add the authenticated status response, desktop icon, and browser-first recovery actions. Verify the SMB digest after lock recovery before resuming the queue. Reuse the current picker and manual path. | 3–5 engineer-weeks for the worker and recovery; estimate browser status and recovery actions separately. High capture and lifecycle risk. |
| 4. Limited rollout | Start off by default. Enable only on Windows and eligible SMB deployments. Verify mixed client/server versions, rollback with pending edits, and usable support diagnostics. Update the user, admin, and developer guides for the release that introduces the feature. | 1–2 engineer-weeks. Medium rollout risk. |

These are rough estimates, not delivery dates. The main uncertainties are when Companion can capture a local save and how it can recover when SMB does not confirm a replacement. Native edit support for other OSes is unchanged until their capture and recovery behavior has its own verification.

### Verification before enabling automatic mode

- **Windows capture:** Use a native test harness for in-place writes, a deliberate pause mid-write, a writable handle held across multiple saves, mapped writes, deliberate empty saves, a rename-over replacement, and a writer that opens during capture. A blocked or interrupted capture must not publish. Test representative real apps as additional coverage, not as an allowlist.
- **File scope:** Scratch and backup siblings, Save As, and local deletes must not create, rename, or delete remote files. Test symlinks, junctions, aliases, and replacement races. Verify the editor sees the intended file and no journal or credentials.
- **Server integrity:** Fail or disconnect after staging, during publication, and after publication but before acknowledgement. Verify that success consumes the candidate, a confirmed failure leaves the local edit available, and no incomplete candidate replaces the original. Test lock loss, permission revocation, same-ID retry, and a newer local save during upload. Verify that changed remote content does not block a replacement and that an uncertain result does not trigger an unconditional retry.
- **Lock recovery:** Test reconnect before expiry, reacquisition with a valid token, a competing lock, expired authorization with a fresh browser handoff, and revoked write access. Verify that recovery uses the same working copy and does not create a duplicate. Cover matching and changed content, a confirmed-missing original, a missing parent, an unreadable file, an unresolved save, and restart before verification. Verify that restoration does not overwrite a file another client has recreated.
- **Recovery and UX:** Kill Companion before and after snapshot persistence, restart while the native app is still open, and fill the local disk. Pending data must survive or remain recoverable from the working copy. Verify that normal launch and save do not open a persistent window, failure messages name the action to take, and local-drive and legacy SMB editing still work.
- **Browser status:** Verify icon placement and visibility on supported and unsupported platforms, including when System health is hidden. Test unpaired, unreachable, incompatible, and stale responses. Verify keyboard access, focus restoration, and that an edit needing attention takes priority over an upload in progress. Check that the dialog shows current and recent files for only the signed-in account and server, marks only confirmed saves complete, and links to **Settings > Local Drives** without duplicating its controls.
- **Browser recovery:** Every reported issue must have an explanation and an available action or a clear reason to wait. Verify that **Download edited copy** returns the authorized snapshot without an SMB write, **Save as copy** cannot overwrite any file and reports the new path, and **Check publication status** does not upload again. Test name collisions, denied sibling creation, newer local edits, and action requests from a different account or server.

## Decisions for review

1. Accept eventual sync, including the case where a file cannot sync until the app releases its handle. If not, revisit the mounted-filesystem design.
2. Confirm that app-created backups and Save As stay local in the first release. Only an explicit recovery action creates a conflict copy on SMB.

## Plan review findings

Finding numbers are retained for review references. Section references in the findings refer to the proposal as reviewed.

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
