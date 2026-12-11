# Native Editing Background Sync Plan

Status: Initial implementation and Addendum 1 complete; remaining stabilization fixes, dead-code removals, and simplifications are defined in [Addendum 2: Stabilization, dead-code removal, and simplification](#addendum-2-stabilization-dead-code-removal-and-simplification). Representative Windows editor, SMB server, mapped-write, Restart Manager, and cross-account DPAPI tests remain required release validation because they need a Windows host.

## Goal and scope

**Goal: Improve the user's save experience.** Let users save in their native app without a second Save action in Companion or a window that covers part of the editor. Show when changes are saved locally and when they are synced to SMB.

For supported SMB connections, Companion downloads a full working copy, opens it in the native app, and syncs safely captured saves in the background. The automatic worker is the only supported SMB native-edit lifecycle. Remove the always-on-top **Done Editing** window and do not keep a manual fallback.

Automatic sync is in scope only on Windows. On other operating systems, disable SMB **Open in native app** and show a specific unsupported-platform message. Keep local-drive editing available because it opens the real local file and does not need save-back. Do not add CFAPI, a virtual drive, an SMB tunnel, or an app allowlist. The native app opens an ordinary local file and needs no integration with Sambee.

Native SMB editing also requires the supported server and Companion contract. If the server, Companion version, operating system, or connection capability cannot support automatic sync, Sambee and Companion must fail closed with an actionable message. They must not create a manual upload session or call a legacy upload endpoint.

**Product contract:** Save writes to the local file. Companion syncs saved changes when it can capture them safely. If the app holds a handle that prevents capture, sync can wait until the user closes the document. Companion retries automatically; the user does not need to save again. **Synced to SMB** means the server confirmed a specific local version. Companion does not promise to upload every intermediate save. A filesystem event, a closed handle, and an unchanged hash do not prove that an arbitrary app has completed a multi-step save.

Companion models **watching the local copy** separately from whether a native app is open. A watched copy remains observable after a sync completes, after the app closes, and across Companion or Windows restarts. App exit, inactivity, a missing file handle, and a negative app-detection result do not stop watching.

Once authorized, a watched copy syncs without the browser and without another Save, sign-in, or reopen. Long idle periods, expired short-lived credentials, and restarts do not require user action. After Windows restarts, sync resumes when the same Windows user signs in and Companion starts automatically. A real loss of authorization or an unresolved safety issue can still pause sync.

After Sambee obtains the Companion URI and attempts to dispatch it, show one short, dismissible information toast. The toast reports the browser request only. It must not claim that Companion received the request or that the native app opened. Use this regular text: “Native-edit request sent to Sambee Companion.” Add an **Open Companion status** action to every native-edit toast. Do not block or navigate the Sambee page, and do not persist or restore the toast after reload.

While Companion continuously owns the SMB edit lock, automatic save-back can use the last successful replacement without checking the SMB original before each save. A background save can therefore overwrite a change made by another client or restore a file that another client deleted. After Companion releases or loses the lock, it checks the current SMB file before it resumes uploading.

Sambee edit locks apply to a connection and path. Different connections to the same file do not share a lock. Direct SMB clients do not use Sambee locks. If a rename result is unknown, Companion pauses uploads for that edit without blocking other writers. A rename already sent to SMB can still take effect after the lock expires and replace a newer write, including one from Sambee.

The working folder starts with only the selected file. Use the original SMB basename as the local working filename when the operating system supports it. Preserve case, extension, spaces, Unicode, and multi-dot names. Do not add `-copy`, `_copy`, a session ID, or another visible marker merely because the file is local. The stable per-target directory provides isolation.

If the original basename cannot be represented by the local operating system, generate the closest deterministic OS-safe local name. Keep the most readable stem and the original extension when possible. Persist that local name for the target session and show it in Companion status as the local name. The canonical SMB target never changes because the local name was adjusted.

App-created backups, Save As files, and other siblings such as lock files or temporary files stay local. Automatic sync applies only to the selected local working path, including a replacement at that same path. A local rename, deletion, or Save As to a different path does not create, rename, or delete an SMB file. Only the explicit **Save as copy** recovery action creates a conflict copy on SMB. Remote backups and associated-file workflows are out of scope.

One verified account, server, connection destination, and canonical remote target has at most one automatic session, working-copy folder, worker, and watcher on one device. Reopen the same target through Sambee by attaching to that session and opening its retained copy as-is. Do not create another folder because an app, lock, operation token, or publication ID changed.

Companion retains the working copy at the same path across restarts. Users do not need to stop watching or remove a copy after each edit. A local storage budget controls creation of new SMB working copies. Users can manage retained copies and stop or resume watching in **Companion status**.

## Current code and reuse

| Area | Keep or change |
|---|---|
| [Native edit lifecycle](../companion/src-tauri/src/lib.rs) | Keep deep-link authorization, download, app picker, and native launch. Register the folder watcher and persist the baseline before every supported launch. Replace the window-owned polling and heartbeat with persistent session-owned tasks. A target-session identity owns the local folder; a save or server operation ID does not. Remove creation of manual `FileOperation` sessions and the Done Editing window. |
| File transfers | Reuse the [Companion streaming download endpoint](../backend/app/api/companion.py#L883) and its SMB streamer. Follow the [Companion archive relay](../companion/src-tauri/src/server/handlers.rs#L4511) for file-backed HTTP request bodies and [chunked response reads](../companion/src-tauri/src/server/handlers.rs#L5452). Follow the [backend archive relay](../backend/app/api/archive_operations.py#L1648) for streaming request validation. Share small transfer helpers where the inputs and error rules match. Do not reuse the archive protocol or the legacy whole-file buffers. |
| [Working copy](../companion/src-tauri/src/sync/temp.rs) and [operation state](../companion/src-tauri/src/sync/operations.rs) | Keep one stable working directory per canonical target session. Use the exact SMB basename when valid on the local operating system; otherwise generate and persist a deterministic OS-safe local basename. Remove `make_copy_name` from new-session path creation. Store recoverable sessions in private, persistent per-user application data rather than relying on the OS temp directory. Keep journals, DPAPI-protected credentials, and immutable snapshots outside the folder visible to the editor. Scan old manual sidecars only for one-time upgrade recovery; do not create new ones. |
| [Finish, conflict, and recovery commands](../companion/src-tauri/src/commands/open_file.rs) | Remove `finish_editing`, `discard_editing`, and normal conflict-resolution upload commands from the supported workflow. Move all active recovery decisions into the session-owned worker and Companion status actions. Keep only import and safe-cleanup helpers for old persisted sessions; do not retain the old command UI or execution path. |
| [Browser native-open flow](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) and [launch feedback](../frontend/src/pages/FileBrowser.tsx) | Keep the existing `companionHintOpen` toast. Change its wording so it reports request dispatch only and never claims that Companion received the request or opened the file. Add an **Open Companion status** action to every success and error toast. Expose the native-open action only when the selected SMB connection and platform satisfy the automatic contract. |
| [Companion API](../backend/app/api/companion.py) and [SMB storage](../backend/app/storage/smb.py) | Add the versioned automatic save contract as the only supported SMB native-edit upload path. Current Companion versions must never call the legacy upload endpoint. Retain that endpoint only behind an explicit migration or minimum-version boundary, then remove it. Reuse staged transfer helpers where they fit. Stage the candidate in a `.sambee` subfolder of the original file's parent folder and publish it by handle. |

## Design

### 1. Start, identify, and watch a session

1. Negotiate operating-system, server, Companion, and connection support before launch. On non-Windows, omit or disable SMB **Open in native app** and return a specific unsupported-platform message if the action is invoked. Check the storage budget before downloading a new working copy. Persist the automatic session contract. If negotiation fails, stop the launch and do not call any legacy upload endpoint.
2. Keep the existing Sambee edit-session lock and scoped authorization. Stream the existing download response to a private staging file in bounded chunks and calculate its digest as it arrives. Check the byte count against the declared size when available. Do not expose a partial file to the editor. Only after the download completes, make the working copy durable at the resolved local filename and record its digest as the initial recovery baseline. Update the baseline only when Companion confirms that a specific snapshot reached SMB or is already present there. Do not fetch a remote revision for normal automatic save-back.
3. Before opening the app, persist the target-session identity, authorized remote target, original SMB basename, resolved local basename, and local baseline digest. Derive the stable identity from the verified account, normalized server origin, connection ID and destination revision, and backend canonical path or file identity. The remote target and its original name remain authoritative even when the local name must change. Do not use the raw deep-link text, lock ID, operation ID, token, or save ID as the folder key.
4. Start one worker and one logical observer per canonical target session. A duplicate open in Companion must attach to that session and reuse its working copy. Do not download or open a second copy of the same canonical target.
5. Watch the parent directory for changes involving the persisted local basename. Reopen by path when an editor replaces the file. Coalesce bursts of events to limit work. Reconcile on startup, after observer failure or overflow, and periodically while the session is watching. A temporarily missing path stays pending; it does not mean that the remote file should be deleted.
6. Share bounded directory-observer resources where sessions have a common root. A large retained set must not create an unbounded number of OS handles, timers, workers, or immediate network tasks.

#### Local filename mapping

Resolve one local basename before the first download and persist the result with the target session.

1. Use the original SMB basename when the local filesystem can represent it.
2. If it cannot, generate the closest readable and deterministic OS-safe basename:
   - Replace each run of unsupported characters or filesystem separators with `_`.
   - Remove trailing spaces and periods where the operating system rejects them.
   - Prefix a reserved device-style name, such as a Windows reserved `CON` stem, with `_`.
   - Preserve the extension when it remains valid.
   - Keep Unicode and all other valid characters unchanged.
   - If the resulting stem is empty, use `Untitled`.
3. If the component or complete path is too long, shorten the stem with grapheme-safe boundaries. Preserve the extension and add a short hash derived from the canonical target identity when needed to avoid ambiguous truncation.
4. If the generated name collides with an existing sibling in the private target directory, add the same stable target-derived hash rather than overwrite that sibling.
5. Persist the original SMB basename, local basename, and a flag that says whether the local name changed.
6. If no usable local basename can be generated, report a specific file-name error and do not start the native-open session.

Do not use `-copy` or `_copy` in the normal mapping. Do not choose a new name on every restart. Resolve the native app from the canonical SMB extension and type, then pass the adjusted local path to the selected app. The target identity, remote path, upload destination, and recovery logic continue to use the canonical SMB target, not the adjusted local basename.

When a name changes, Companion status shows both the original SMB name and the local name. Do not silently present the adjusted name as the remote name.

#### Session states and observation lifetime

Keep observation state separate from the current sync phase.

| Observation state | Meaning |
|---|---|
| **Watching** | Companion observes the selected local path. The native app may be open, closed, or unknown. |
| **Not watching** | Companion retains the local copy but ignores later file changes. Later saves are local-only. |

Keep the following sync phases independent of observation state:

| Sync phase | Meaning |
|---|---|
| **Idle** | Companion has no pending capture or upload. A watching session can stay idle indefinitely. |
| **Capturing** | Companion is creating a protected immutable snapshot. |
| **Publishing** | Companion owns an SMB edit lock and is publishing a snapshot. |
| **Needs attention** | Companion kept the local data but cannot continue without recovery or user input. |

Keep **Removed** as a terminal target-session state. It means that Companion removed the local working copy after all unresolved work was resolved.

Only an explicit **Stop watching** action moves the observation state from **Watching** to **Not watching**. Persist that decision across restart. Fencing the observer prevents new capture attempts, but it must not discard an in-flight save, uncertain result, or existing recovery state. A clean sync, closed app, expired lock, idle timeout, or failed app check does not stop watching.

When a stopped session resumes watching, rescan and verify the retained working copy before starting sync. An explicit native-open request may resume the same stopped session, except when the user chose **Keep local copy only** for an uncertain publication. It must not create another session or download another copy for the same target to bypass unresolved local state.

#### Confirmed clean state

Treat a retained working copy as **confirmed clean** only when all these conditions are true:

- The working-file digest matches the last content that Companion confirmed on SMB.
- No local save waits for protected capture.
- No immutable snapshot waits for upload.
- No publication result is uncertain.
- No local conflict needs a decision.

Confirmed clean means that Companion knows of no unsynced local disk change. It does not prove that a native app has no unsaved content in memory.

#### Reopen through Sambee

Reopen opens the retained local copy, not the latest SMB version. It never replaces the working file, even if the copy was confirmed clean. This prevents Companion from overwriting a save made while reopen is in progress.

1. Resolve the canonical target identity and attach to the existing session. Do not download another copy, acquire a lock solely for reopen, or change the confirmed baseline.
2. If the retained path is available and safe to open, pass it to the normal shell open command. The OS and app decide whether to open, focus, or duplicate the document. If the path is missing, cannot be verified, or the shell request fails, report the cause in Companion status and offer the applicable recovery action. Do not fill a missing path with a new download during reopen.
3. In Companion status, explain: “This is the local working copy. It may not reflect the latest SMB version.” Direct the user to the Sambee viewer to see the current SMB file without changing the working copy. Keep the browser launch toast limited to request dispatch.
4. Leave pending captures, publications, and recovery state intact. If reopen resumes a stopped session, use the normal resume scan. If the user chose **Keep local copy only**, leave the copy local-only on reopen. Later saves in a watching session follow the existing lock and conflict checks; reopen does not confirm or upload any version by itself.

#### Legacy manual-session migration

Add one bounded migration path for manual edit sessions that already exist when the user upgrades. This path recovers old data; it does not create or offer a manual edit workflow.

1. Scan existing manual operation sidecars once on startup.
2. Do not reopen the Done Editing window and do not create a new manual operation.
3. Load the old target, local working path, user, server, connection, and available lock or token context.
4. Calculate the local content digest with bounded I/O. Reconcile it against the current SMB file before any upload.
5. If the target and authorization can be safely attached to the new automatic session model, move the durable state into one canonical target session and continue through normal capture, recovery, and publication rules. Do not rename or replace the visible working path while an old native app may still use it. Adopt that path temporarily if needed, and move later launches to the exact-name or OS-safe canonical path after migration resolves.
6. If credentials, lock state, or remote baseline cannot be verified, keep the local copy at its current path and show one migration recovery item in Companion status or the tray. Offer a verified automatic recovery, download/export, or explicit discard.
7. Never upload through the old finish or whole-file legacy upload command during migration. Use the new automatic recovery and publication contract.
8. Retain migration telemetry and read-only import helpers for a documented minimum-version window. Remove the old sidecar, recycle-on-finish, and manual operation code after that window.

### 2. Capture and queue a local version

- Treat change notifications and a quiet period as reasons to try a read, not as evidence of a complete save. On Windows, prototype a short read that denies concurrent data writes and yields to a foreground app through an appropriate oplock. Verify actual sharing, mapped-write, replacement, and oplock-break behavior. Do not use a share-all read with only a timer as the fallback.
- Open the expected regular file without following redirects such as symlinks or junctions. Ensure that the file is in the private workspace. Reserve snapshot space as described in Section 5. Read by handle in bounded chunks into a private staging file and calculate the digest during the copy. Discard the candidate if protection breaks during capture, a read fails, or the selected name no longer refers to the same file. Release the handle before any network call. An empty file is valid if it passes the same rules as any other capture.
- If a writable handle prevents capture, keep the local copy, show **Waiting for the app**, and retry with bounded backoff. Do not terminate the app or force a handle closed. If the state persists, tell the user that closing the document can let sync continue.
- After successful capture, make the snapshot durable before marking it ready. Record the session, save ID, capture generation, content digest, and staging location. Use atomic journal updates and define startup recovery for a snapshot created before its journal entry. Skip a capture whose digest matches the last confirmed content when no earlier save is unresolved.
- Upload only immutable snapshots. Keep at most one save in flight per target. A newer verified capture can replace an older one that was never sent. It cannot replace an in-flight save or one with an unknown result. A new local edit during upload keeps the session pending even if the earlier save succeeds.
- Remove private snapshots as soon as the durable journal shows that no upload or recovery action needs them. For example, remove a confirmed snapshot after recording confirmation or a never-sent snapshot after recording its durable replacement. Finish interrupted cleanup on startup. Keep the only recoverable copy of an unresolved edit.

### 3. Publish and reconcile on the server

- Use the operation's authenticated target. Recheck user access, write permission, Sambee edit-session lock ownership, and capability at publication. Keep staging and rename on the same verified SMB destination. Accept a save ID and content digest. Validate the received content and reject reuse of a save ID with different request data. Confirm the save ID and digest on success.
- Stream each immutable snapshot from disk as an HTTP request body, including for **Save as copy**. On the backend, consume the request incrementally and write it to the SMB candidate without collecting the entire body. Count and hash the bytes as they pass through. Reject a short, oversized, or digest-mismatched stream and do not publish its candidate. Apply backpressure and bound concurrent automatic transfers on Companion and the server so memory use does not scale with file size or the number of open sessions. Use the same bounded I/O for digest checks and recovery downloads.
- Create a new, uniquely named candidate in the `.sambee` subfolder of the original file's parent folder. For example, stage `docs/report.docx` in `docs/.sambee/`. Other clients can have write access to that folder. Use a handle that permits rename and denies other handles write and delete access to the candidate. Do not inspect, copy, or change ACLs for staging or publication. Do not add special metadata preservation. The resulting file can have different permissions or metadata from the original, including broader read access. This risk is accepted. Do not restrict eligible SMB configurations based on ACL behavior.
- Write and verify the complete candidate, then rename it over the original in one SMB operation on the same protected handle. Do not close the handle and reopen the candidate by path. Use the same protection for create-only publication. On confirmed failure, keep the local edit and report the error. Remove an abandoned candidate only through its protected handle; do not delete a file by its staging name alone. If SMB does not support the protected operation, report the failure and keep the local edit. Do not fall back to an unprotected rename or truncate the original.
- After the server confirms a publication, record the confirmed save and baseline before cleanup. If no newer local capture is pending or in progress, remove the superseded snapshot and release the SMB edit lock. Keep the target session in **Watching**, not in a terminal edit state.
- For a missing original during lock recovery or an explicit **Save as copy** action, publish the verified candidate with a create-only rename instead of replacement. For **Save as copy**, use a dedicated operation that checks current permission to create a file in the original's parent folder and chooses a unique sibling name, such as `report (conflict copy).docx`. Never overwrite the original or an existing sibling. Do not call the old conflict-copy upload command.
- Before dispatching the final rename, verify that the connection destination revision still matches the operation, verify the live edit lock for replacement of the original, and record a durable save intent for the exact destination, including the selected sibling name for **Save as copy**. A repeated request for the same save ID must not dispatch another rename. Retain the result for at least the client's supported recovery window. Allow authorized receipt lookup without a live edit lock.
- A confirmed retryable failure means the attempt did not publish and cannot publish later, for example when a temporary error stopped it before rename dispatch. Retry it automatically with backoff and show the retry state in **Companion status**. Use a new save ID for a new publication attempt. If the lock was lost, complete lock recovery before retrying. Treat revoked access and unavailable authorization separately from retryable errors.
- SMB publication and the server receipt are not one transaction. A lost reply after dispatch is not a confirmed failure. Use the recovery rules below. Do not add a durable write gate, resolve overlapping connections, or block other Sambee writers while the result is unknown.

#### Recover an uncertain publication

1. Keep the snapshot and save ID. Look up the receipt with bounded backoff. Use a recorded success without reading the SMB file and leave any newer local changes pending. Handle a confirmed failure under the normal retry rules.
2. While no conclusive receipt is available, show **Sync result unknown** in **Companion status** and pause automatic uploads for that edit. Offer **Check publication status** to repeat the lookup and **Download edited copy** when the user can access the snapshot. Neither action sends an upload. Do not replay the rename or use a destination digest to infer its result.
3. A conclusive receipt may never arrive. Let the user choose **Keep local copy only** from the **Stop watching** flow or the recovery item for a copy they already stopped watching. Explain that this does not cancel a rename already sent to SMB and that later saves stay local. Persist the decision, keep the working copy at its current path, and keep unresolved snapshots available for export. Retire the blocked publication from the upload queue without marking it successful or failed. Do not delete local data or advance the confirmed baseline. A late receipt can report the result but does not resume watching or retry the publication.
4. Keep new automatic writes from that target session paused unless the backend can verify that the old rename completed or can no longer take effect. A timeout, missing receipt, expired lock, restart, or matching digest is not proof. If the backend cannot verify this, keep the copy local-only and direct the user to the Sambee viewer to check the current SMB file. Do not block other writers. After verification, only an explicit **Resume watching** can restart sync for a local-only copy. Explain that resuming can sync the current local file after the normal lock recovery check. Never replay the retired publication, and never let reopen or renewed authorization bypass the pause.

### 4. Acquire, recover, and release the edit lock

Follow [PR #530](https://github.com/sambee-app/sambee/pull/530) and the [browser editor's recovery pattern](../website/content/docs/3.0/user-guide/view-and-edit-files/file-locking-and-conflict-resolution/index.md): preserve the draft and check the current file after reacquiring the lock. Unlike the browser editor, Companion retries transient failures in the background and resumes upload without another Save when the check passes.

1. Treat the watched local copy, its background authorization, and the live SMB lock as separate resources. On verified native open, Sambee issues a revocable background grant for the verified account, server, device session, connection, and canonical target. The grant survives lock release, browser session expiry, long inactivity, and server or Companion restart. It does not expire due to inactivity. It can request fresh short-lived authorization for this target's receipt lookup and lock acquisition; it cannot itself authorize an upload or grant access to another target. Sambee rechecks the grant, account, connection capability, and current permission for the requested action. Revoke the grant when the account, device authorization, or target session is revoked. Keep the current heartbeat interval, lock timeout, and short operation token lifetime. Heartbeat only while Companion does work that needs the lock.

   Bind the grant and the short-lived operation authorization to a server-owned destination revision. Change the revision when the SMB host, port, share, or path prefix changes, even if the connection ID stays the same. Do not change it for display-only edits. Check the revision before lock acquisition and before publication. On mismatch, preserve the local copy and its snapshots, and pause sync. Do not attach them to the new destination during reopen or reauthorization, even if its content matches the old baseline. Offer local export. An explicit open of the new destination starts its own session. Authorized receipt lookup for an earlier attempt uses the stored save intent for the old destination; it does not access the new share.

2. After the initial download and shell open finish with no local change, release the lock and keep the session **Watching**. Also release it after a publication reaches **confirmed clean**. Return the sync phase to **Idle** without stopping observation. Do not require a lock merely because the local copy is retained or the native app may still be open.
3. When a later local save is captured, resolve any uncertain publication first. Then reacquire a lock for the same canonical target and reconcile the current SMB digest against the pending snapshot and the last confirmed baseline before publication.
4. If Companion cannot reach Sambee, keep the working copy and queued snapshots. Retry on reconnect with backoff. If the existing lock and operation token are still valid, continue normally. If only the credentials expired, use the saved grant to renew authorization without the browser. If the lock was lost, run lock recovery.
5. If the server reports lock loss, persist the upload pause and start automatic recovery. Use fresh authorization from the saved grant to look up any uncertain publication before acquiring a new lock. Acquire only when no other session holds the connection and path lock. Return fresh lock credentials and persist them without clearing the pause. Never accept an expired operation token or take over another session's lock. A restart during recovery must not bypass verification.
6. If another session holds the lock, keep the copy and retry automatically with bounded backoff. If the grant was revoked or cannot be recovered, offer **Resume editing session** in Sambee only when fresh authorization can help. Bind it to the same verified user, server, and canonical target, attach it to the existing session, and run the same recovery check. If a browser request refers to a watched session, direct the user to its existing copy instead of acquiring a second lock or downloading a second copy. If write access was revoked, keep the local copy available for authorized export and do not upload it.
7. After acquiring a new lock, read and hash the current SMB file under that lock. Use the content digest, not modification time. Reconcile against the specific pending snapshot and the last confirmed baseline:

   | Current SMB content | Action |
   |---|---|
   | Matches the pending snapshot | Do not upload that snapshot again. Record its content as confirmed and leave any newer local changes pending. |
   | Matches the recovery baseline | Resume automatic upload of the pending edit. |
   | SMB confirms the original is missing and its parent folder still exists | Publish the pending snapshot at the original path with a create-only rename. If another client creates the file first, recheck its content before taking further action. Never overwrite it through the missing-file path. Do not recreate a missing parent folder. |
   | Differs from both | Pause uploads to the original and keep the local edit. Offer the actions in [Resolve a content conflict](#resolve-a-content-conflict). Do not silently resume syncing to the original or redirect future saves to a sibling. |
   | Cannot be verified | Pause and explain why. An access error, timeout, or ambiguous response is not proof that the original is missing. |

This comparison detects changes visible at recovery time. Every save that follows a deliberate release, expiry, restart, or reported lock loss must run it. It does not prevent a direct SMB client or a writer on another Sambee connection from writing between the check and replacement. A short continuous lock may still permit the normal save path to use the last successful replacement without another remote revision check.

#### Resolve a content conflict

1. Offer **Download edited copy** for the blocked snapshot and, if the user can create a sibling, **Save as copy**. Show the sibling path after confirmation. Neither action clears the conflict or changes the sync target.
2. Offer a separate **Use SMB version** action. Show which local version it will replace. If Sambee has not confirmed that version in an SMB conflict copy, ask the user to confirm that they saved it elsewhere or agree to discard it. Do not treat starting a browser download as proof that the bytes were saved. Do not offer this action while a publication result is still uncertain.
3. Fetch and verify the current original. Serialize the reset with the session worker. Commit it only if the reviewed version still matches the working file and no newer local change is pending. Protect that check through local replacement. If Companion cannot protect the commit, or if a newer edit, failed read, or absent original prevents it, keep the conflict and the local data. Surface a newer edit for a new decision rather than applying the old confirmation to it.
4. Record a durable reset intent with the old and new digests before replacement. After the reset is durable, record the new baseline and close the conflict before removing the old snapshot. On restart, reconcile the intent with the working file. If the result is unclear, keep the snapshot and pause rather than repeat the replacement. Keep the existing observation state. If the user wants to remove the refreshed copy, use the normal stop and removal actions. No reset writes to SMB.

### 5. Status, recovery, and storage

#### Browser launch feedback

Keep the existing non-blocking `companionHintOpen` toast in the browser. Show it only after Sambee obtains the Companion URI and attempts to dispatch it.

Use concise, honest copy that describes the browser action without claiming that Companion received the request or opened the file:

> Native-edit request sent to Sambee Companion.

Always add an action with this label:

> **Open Companion status**

The Companion status dialog must exist and open from this action even if Companion is unreachable, the browser is not paired, or live activity is unavailable. In those cases, the dialog shows the specific setup or connection state and the available recovery action. Keep the toast dismissible and short-lived. Do not block page interaction, change focus, poll for launch acknowledgement, persist the toast across reload, or use it as a session-state store.

If Sambee cannot create or dispatch the request, show a separate error:

> Native edit could not start: {{specific reason}}.

Replace `{{specific reason}}` with the actual cause, for example Companion is unreachable, the browser is not paired, the Companion version is incompatible, the server does not support the required save contract, or the operating system does not support native SMB editing. Add the same **Open Companion status** action to the error toast.

The toast is informational only. The browser cannot confirm native-app launch, document state, or app closure. Companion's durable session state and the Companion status UI remain the source for confirmed watching, sync, and recovery information.

Use the native-open capability to omit or disable SMB **Open in native app** on non-Windows platforms. If the action is invoked directly, show:

> **Native SMB editing is available only on Windows with a compatible Sambee Companion. Open the file in a Sambee viewer or use a supported system.**

Use the same fail-closed pattern for an old server or Companion version. Do not show or start a manual fallback.

#### Companion status in the file browser

Add an icon-only **Companion status** button immediately to the left of **System health** in the [desktop toolbar](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx). Show it on every desktop platform for which Sambee ships Companion, whether or not System health is visible. The dialog component must always be available to launch from the toolbar or a toast. Pairing and a reachable Companion enable live activity data; they are not prerequisites for opening the dialog.

Follow the [System health icon](../frontend/src/components/HealthMonitoring/HealthStatusIcon.tsx) pattern: use one recognizable Companion icon with a small status overlay. Use neutral styling for normal activity and the System health attention colors when the user needs to act. Use a tooltip and an accessible name that include the current status. Do not add visible text beside the icon or rely on color alone.

| Toolbar status | Meaning |
|---|---|
| Not paired | There is no verified pairing. If Companion is also unreachable, show **Set up Companion** without guessing whether it is installed. |
| Companion unreachable | A saved pairing exists but the browser cannot reach Companion. Do not assume Companion is stopped. |
| Pairing or update required | A probe confirms that the saved pairing needs repair or the browser and Companion are incompatible. |
| Checking or status unavailable | No current activity data is available. This includes a stale response or a Companion version without activity reporting. Do not show **Ready**. |
| Ready | Companion reports no watched target sessions or pending sync work for this account and server. Retained **Not watching** copies may still exist. |
| Watching local copy | At least one target session watches its local path, with no pending upload. This does not imply that an app window is open. |
| Syncing | At least one snapshot is uploading. Do not show this state for an upload that is waiting. |
| Waiting to sync | Changes are saved locally but Companion is waiting for the app, the connection, or lock verification. |
| Sync needs attention | At least one edit needs user action. Keep the attention overlay visible until the issue clears. |

Use the connection state first if activity data is unavailable. With current activity data, show the highest-priority state: **Sync needs attention**, **Syncing**, **Waiting to sync**, **Watching local copy**, then **Ready**.

The button opens the **Companion status** dialog, modeled on the [System health dialog](../frontend/src/components/HealthMonitoring/SystemHealthDialog.tsx). This is the first place to resolve native-editing issues. Use the shared dialog shell and restore focus to the toolbar button on close. Show:

- The current connection and sync status, with a specific reason if attention is needed or status is unavailable.
- Watched target sessions and a bounded list of recent ones. Show the SMB file name, its current state, and when that state last changed. Examples: **Watching**, **Waiting to sync**, **Syncing**, **Sync complete**, **Needs attention**, and **Not watching**. If the local filename changed for operating-system compatibility, also show the local name and the reason for the adjustment. A watched session can show that its last save completed without implying that the app closed. Show **Sync complete** only for confirmed content with no newer local change pending.
- Per-session **Stop watching** and **Resume watching** actions. Stopping preserves the local copy and any unresolved recovery state but tells Companion to ignore later file changes. Resuming scans and verifies the retained copy before sync.
- For each issue, say what happened, whether the edit is safe locally, and what the user can do or why they should wait. Link to [Settings > Local Drives](../frontend/src/pages/LocalDrivesSettings.tsx) for setup, pairing, connection, or update issues without duplicating those controls.

Reuse [Companion detection and pairing](../frontend/src/hooks/useCompanion.ts) and use one authenticated localhost activity response from the same state that drives the tray. Limit file names and activity to the verified current Sambee server and signed-in account; an origin pairing alone does not establish account identity. Do not return local working paths or credentials. Refresh on window focus and poll only while the browser is visible. If activity is stale or the account changes, do not show it as current.

#### Issue help and recovery actions

| Issue | Help in the Sambee dialog |
|---|---|
| Companion not set up, pairing lost, incompatible version, or localhost access blocked | Give the specific reason and link to **Settings > Local Drives**. If Companion is unreachable, suggest starting it without claiming it is stopped. **Check again** only refreshes status. |
| Native SMB editing is unavailable on this platform or contract version | State that automatic SMB native editing requires Windows and a compatible Sambee server and Companion. Do not offer a manual upload path. Offer a supported viewer or the relevant update or setup action. |
| Editor is holding the working file open | Show **Saved locally · waiting for the app** when the working copy is available. Explain that sync retries and that closing the document can help. Do not offer a retry that cannot make progress. |
| Sambee or SMB is temporarily unavailable | Identify the failing connection when known. Tell the user if Companion will retry. Offer **Retry sync** only when a retry is useful and safe. |
| Edit lock lost or short-lived authorization expired | Show that Companion will recover authorization and the lock automatically. If another session holds the lock, explain that Companion will retry. |
| Saved session credentials are unavailable | Explain that Companion paused sync and kept the local edit. Offer **Resume editing session** to authorize the same working copy. Do not start a second session. |
| SMB destination changed | Explain that the connection now points to a different location and Companion kept the old edit locally. Offer authorized export. To edit the file at the new location, open it separately from Sambee. |
| User wants to stop future background saves | Offer **Stop watching**. Explain that Companion keeps the local copy and any unresolved recovery state but ignores later file changes. A later **Resume watching** action rescans the copy before sync. |
| SMB original missing or changed after lock loss | Show progress if Companion is restoring a confirmed-missing original. If the file changed, explain that the local edit was kept and the original was not overwritten. Offer **Download edited copy**, **Save as copy** when permitted, and the separate **Use SMB version** action as described in conflict recovery. |
| Write access revoked | Explain that retry cannot help. Direct the user to the administrator for SMB write access. Offer **Download edited copy** if the user's access to the local snapshot can still be verified. |
| Confirmed upload failure that Companion can retry | Show **Waiting to sync**, give the reason, and say that Companion will retry automatically. Offer **Retry sync** only if retrying now can help. |
| Sync result unknown | Explain that SMB may have received the change, the local edit was kept, and Companion will check for confirmation without sending another upload. Offer **Check publication status**, **Download edited copy** when available, and **Keep local copy only** through **Stop watching**. |
| Not enough space for a new SMB working copy | Say whether the storage budget or actual free space prevented the open. Explain when Companion is keeping space available to capture edits. Link to storage management in **Companion status**. Do not ask the user to end an edit that can still sync. |
| Local disk or working copy needs attention | Explain the next step, such as freeing disk space or locating the copy. Do not say that the edit is safe if Companion cannot verify it. Send the user to Companion only if the browser cannot reach it or cannot perform the required local action. |

Companion owns recovery decisions. Include the watching state, reason code, and available actions for each target session in the status response. Sambee and the Companion tray use the same commands and safety rules. Scope each browser action to the verified account, server, and target session; never accept an arbitrary local path. **Download edited copy** streams an authorized, already captured snapshot through the browser without writing to SMB. Use the original SMB basename for the browser download name, not the OS-adjusted local basename. If no safe snapshot is available, explain why and direct the user to the existing Companion recovery view when it can help.

Keep the toolbar icon and dialog as the persistent notice. Add a tray action that opens Companion's recovery view with unresolved issues and available actions, including after startup with no window open. Build that view from current session state, not from a one-time event. It must work when the browser is closed, unpaired, or unable to show status. A one-time Companion notice can call attention to an issue, but the launch toast must not represent a successful native open. Do not notify on every save or duplicate alerts.

#### Credential storage and quit

- Protect the background grant, operation token, and lock capability with Windows DPAPI in current-user scope before writing or updating persistent automatic session state. Do not write plaintext on failure or include secrets in logs or status responses. If Companion cannot protect or recover the grant, keep existing local edits, pause sync, and use **Resume editing session** to obtain fresh authorization. Run the lock recovery check before resuming uploads. Keep old sidecars readable only for bounded migration. Do not copy their plaintext credentials into persistent automatic session state.
- Route tray **Quit** through coordinated shutdown instead of exiting immediately. Stop accepting new target sessions and starting new captures or uploads. Allow in-flight work a bounded time to settle. Preserve working copies, durable snapshots, save IDs, and the persisted **Watching** or **Not watching** state. Record any conclusive results before exit. If a publication result is still unknown at the deadline, retain its durable save state and apply the receipt-first recovery rules on restart. Keep its snapshot and let the edit lock expire normally. Do not wait indefinitely for SMB. Restart restores observation only for sessions that were watching before shutdown.

#### Retention and storage budget

- Ensure Companion starts automatically when the same Windows user signs in if watched sessions need to resume. Restore **Watching** sessions at the same paths and rescan the working copies after a Companion or Windows restart. Restore **Not watching** sessions in storage inventory without starting their observer. Use the stored grant for automatic recovery when a watched session has pending work. Leave the local copy available while recovery is paused. Keep lock renewal separate from observation, upload, and the tray. Retaining or watching a copy does not require holding the SMB lock for the lifetime of the copy. Run the recovery check before uploading after a lock is released or expires.
- Use one configurable local storage budget for automatic SMB working copies and their snapshots. Count retained working files, their siblings, private snapshots, partial files, and outstanding reservations without counting the same bytes twice. Before a download or capture writes to disk, reserve space from the same budget and check actual free space on the volume. Enforce the reservation during streaming and stop if more space is needed but cannot be reserved. Account for both the old and new snapshot until the replacement is durable. Release unused space when a transfer or capture completes or fails. The budget is not a hard cap on disk use: an editor can grow a working file or create siblings outside Companion's control.
- When admitting a new copy, leave enough capacity under both the budget and the actual free-space limit for the download and one same-size snapshot of the largest watched or newly admitted copy. Share this capture allowance across sessions. Do not reserve a separate snapshot allowance for every copy. Use the same accounting for concurrent admissions, and check the allowance again as the download grows if its size is not known in advance. This leaves room for one capture, not for simultaneous captures, larger saves, or file growth outside Companion.
- If a new working copy will not fit, block creation of the new copy and link to storage management in the initial automatic-sync rollout. Do not stop watching or remove an existing confirmed-clean copy only to admit a new copy. The budget does not block reopening an existing working copy or local-drive editing. Allow upload and recovery from existing snapshots without a new snapshot reservation. If a new snapshot cannot fit, defer capture, keep the working copy and all unresolved snapshots, and report whether the budget or free disk space is the limit. Retry capture when space is available. Do not remove unresolved snapshots to free space.

#### Storage management and app detection

- In **Companion status**, show storage used on this device, the configured budget, and size, watching state, and sync state per retained target session. Distinguish the space that removal can reclaim from space used by siblings that will remain. Limit session details and actions to the verified account and server. Include retained copies in storage management even when they no longer appear in the bounded recent-activity list.
- On Windows, when the dialog opens, use the query-only [Restart Manager API](https://learn.microsoft.com/en-us/windows/win32/api/restartmanager/nf-restartmanager-rmgetlist) to identify apps using the displayed working files. Do not require elevation, stop apps, or poll for app names in the background. Limit concurrent queries and show a spinner in each app field while its query runs. Do not delay storage or sync details. Show **In use by Word** when detected, **No app detected** when the query returns no result, and **App check unavailable** when it fails. Return app display names, not process IDs or executable paths, to the browser. Discard stale results if the dialog closes or the account changes.
- Do not infer document closure from the app check. An editor can hold a document in memory without a file handle, and an app that uses a file might not be editing it. Launcher exit, inactivity, and restart are not proof of closure either.
- Offer **Stop watching**, **Resume watching**, **Remove local copy**, and **Remove stopped local copies**. Stopping watching preserves the local path and tells the user that later saves stay local. Before removal, ask the user to close the affected documents and show the estimated space savings. Recheck for detected use, require the session to be **Not watching**, verify that the current working file matches the confirmed version, and skip copies with unresolved saves or failed checks. Show which copies were removed or kept and why. Offer recovery or export for unresolved edits. Removal must not delete backups, Save As files, other siblings, or any file on SMB. Do not use recursive folder deletion.
- Keep stopping observation and removing files separate. A UI may guide the user through both actions, but it must report the watching transition and the removal result separately. Removal, retry, and quit must not race with capture or publication. Serialize removal with the session worker, verify the expected file identity and contents at removal time, and abort if the file changes or cannot be removed safely. Report success only when removal succeeds.

#### Optional automatic cleanup

- Keep automatic cleanup off for the initial automatic-sync rollout. If a later release enables it, automatic cleanup may select only **Not watching** confirmed-clean copies. Quota pressure must never stop watching or remove a watched copy automatically.
- Consider eligible copies in order of least recent write, oldest first. Recheck use for each candidate at removal time. This is the exception to querying app names only when the dialog opens. Do not use cached dialog results for cleanup.
- Use the same removal safeguards as for user-initiated cleanup. Also verify that the confirmed content is still available on SMB. Skip a copy if SMB verification fails or the confirmed bytes are no longer available. Stop when enough space is available. If cleanup cannot make enough room, block the new open and link to storage management.
- Explain the trade-off before the user enables a later cleanup policy: the checks protect confirmed bytes, but an app that Windows does not detect can still try to save to a removed path. A negative app check is not proof that the document is closed. Without explicit user policy, keep the working copy until the user removes it.

## Delivery order and release gates

| Phase | Deliverable and exit criteria | Effort and risk |
|---|---|---|
| 1. Windows and SMB prototype | Test protected capture with ordinary NTFS files and representative Windows editors. Record which apps sync while the document remains open and which need the document to close. Both outcomes are acceptable. Before starting Phase 2, verify that sync makes progress without a second Save when the app releases a handle that prevented capture. On representative Windows SMB and Samba setups, verify atomic publication by handle from the shared `.sambee` folder and verify that a second SMB client cannot change or replace the protected candidate. | 1–2 engineer-weeks. High uncertainty. |
| 2. Save and lock recovery contract | Add version negotiation, streamed uploads to SMB staging, staged replacement, create-only publication for missing files and conflict copies, save IDs, and receipt lookup. Retry confirmed transient failures automatically. Verify that loss of a rename reply keeps the snapshot and pauses the edit without retrying the rename. Add deliberate lock release after a clean publication, scoped lock reacquisition, remote reconciliation, stable target identity, and revocable background grants that recover short-lived authorization without the browser. Fault tests pass at upload, verification, publication, receipt, release, and reacquisition boundaries. | 2–4 engineer-weeks for the basic publication path. Estimate target identity and background grant work after the prototype. |
| 3. Windows worker and recovery | Add streamed transfers, storage reservations, persistent **Watching** and **Not watching** states, bounded observation, protected capture, durable queue, DPAPI credential storage, coordinated quit, and tray recovery. Add the authenticated localhost activity response, desktop icon, browser status, launch toast, recovery actions, and storage management. Keep the existing URI dispatch and app picker paths; improve the toast without adding an acknowledgement or blocking UI. Use the exact SMB basename or persist a deterministic OS-safe local basename. Remove the Done Editing UI, window-owned tasks, manual finish and discard commands, and normal legacy upload calls. Add bounded read-only import of old manual sidecars into the new recovery contract. Verify the SMB digest after lock recovery before resuming the queue. | 3–5 engineer-weeks for the worker and recovery; estimate browser status, recovery actions, localization, migration, and storage management separately. High capture, lifecycle, and migration risk. |
| 4. Limited rollout and legacy removal | Gate the automatic worker behind a minimum server and Companion contract. Return an actionable unavailable result on unsupported deployments. Keep automatic cleanup off. For rollback, turn automatic sync off on the current backend: stop new publications and keep working copies, pending save records, receipt lookup, and local recovery available. Turning sync off does not cancel a rename already sent to SMB. Do not re-enable legacy upload as a fallback. Verify mixed versions, old-sidecar import, rollback with pending edits, long-lived watching, and support diagnostics. After the migration window, remove the old upload endpoint, Done Editing UI, manual commands, sidecar model, and recycle-on-finish code. Remove obsolete localization and conflict-resolution preferences, and update user, admin, and developer documentation. | 1–2 engineer-weeks. Medium rollout and migration risk. |

These are rough estimates, not delivery dates. The main uncertainties are when Companion can capture a local save and how it can recover when SMB does not confirm a replacement. SMB native editing is Windows-only. Local-drive editing on other operating systems remains unchanged.

Before starting Phase 2, test a delayed rename with no conclusive receipt. Establish what proves the rename cannot take effect later, and verify that the recovery path can remain local-only when no proof is available.

### Verification before enabling automatic mode

- **Windows capture:** Use a native test harness for in-place writes, a deliberate pause mid-write, a writable handle held across multiple saves, mapped writes, deliberate empty saves, a rename-over replacement, and a writer that opens during capture. A blocked or interrupted capture must not publish. Test Microsoft Office, LibreOffice, and representative PDF or image editors as coverage, not as an allowlist. If a handle prevents capture, verify that Companion shows **Waiting for the app** and syncs the latest safely captured version after the handle is released without another Save.
- **Browser launch feedback:** Verify that a successful dispatch attempt shows exactly “Native-edit request sent to Sambee Companion.” as regular toast text, with a short lifetime, dismiss behavior, no focus change, and an **Open Companion status** action. Verify that an error toast names the actual preparation or dispatch failure and has the same status action. Test paired, unpaired, unreachable, incompatible, and unsupported states. Verify that the dialog opens in every state and never depends on a successful activity response. Verify that neither toast claims Companion receipt or native-app launch and that neither toast returns after reload.
- **Manual-flow removal and migration:** Verify that a new install never creates a manual operation, opens a Done Editing window, exposes hold-to-upload or discard controls, or calls `finish_editing`, `discard_editing`, or the legacy upload endpoint. Test a server or Companion version mismatch and verify that native SMB editing stops with an actionable update message instead of fallback. Test Windows automatic launch, non-Windows capability removal, and an explicit unsupported-platform message. Import old sidecars into automatic recovery where possible; otherwise verify that export or explicit discard remains available without a manual window.
- **Local filename mapping:** Open exact-name files with different case, spaces, Unicode, multi-dot names, no extension, and hidden names. Verify that the final local basename has no `-copy` or `_copy` suffix. Force unsupported Windows characters, trailing dots or spaces, reserved device names, component-length limits, full-path limits, and adjusted-name collisions. Verify a readable deterministic OS-safe name, preserved extension, stable persisted mapping, and no change to the remote target. Verify that Companion status shows both names when they differ and that **Download edited copy** uses the original SMB basename. Verify that a legacy `-copy` path is not renamed while an old app may still hold it.
- **Target identity and reopen:** Open the same account, server, connection, and canonical target repeatedly through Sambee. Verify one local folder, worker, and logical observer across app reopen, Companion restart, lock renewal, and publication attempts. Change the raw deep-link representation without changing target identity. Change SMB after a confirmed local save, then reopen. Verify that Companion opens the same local path without a download, local replacement, or baseline change and explains that the copy may not be current. Verify that a save during reopen remains intact and eligible for capture. If the new save requires lock recovery and SMB differs from both the snapshot and baseline, verify that sync pauses for conflict recovery. Test a missing local path and verify that reopen does not recreate it.
- **File scope:** Verify that backups, scratch files, and Save As to a different local path stay local. A local rename or deletion must not rename or delete anything on SMB. Verify that a same-name replacement can sync and that only an explicit **Save as copy** recovery action creates an SMB conflict copy. Test symlinks, junctions, aliases, and replacement races. Verify the editor sees the intended file and no journal or credentials.
- **Server integrity:** Interrupt staging, reject a rename, and test a lock loss, permission revocation, duplicate save ID, and a newer local save during upload. Verify that a confirmed retryable failure keeps the local edit, shows **Waiting to sync**, and retries without another Save. While the candidate is open, use another SMB client with staging-folder access to try to change or replace it. Verify that successful publication consumes the candidate and publishes the verified bytes. Verify that no incomplete candidate publishes and that an unsupported protected operation does not trigger a fallback.
- **Uncertain publication:** Lose the SMB reply and restart the backend after replacement but before receipt storage. Verify that **Sync result unknown** appears in **Companion status**, the snapshot remains available, and neither restart nor **Check publication status** sends another upload. Verify that a success receipt avoids an SMB read, confirms only the intended save, and leaves any newer local edit pending. For **Save as copy**, verify that lookup reports the recorded sibling. Test that the edit's pause does not block another Sambee writer after the normal lock expires.
- **Local-only recovery:** Choose **Keep local copy only** with no conclusive receipt. Verify that it preserves the working copy and snapshots, does not advance the baseline, and stays local-only across restart and reopen. Delay the old rename past lock expiry. Verify that **Resume watching** cannot start a new write while the rename can still take effect. When the backend verifies that the rename can no longer take effect, verify that explicit resume runs lock recovery without replaying the retired publication.
- **Rollback:** Turn automatic sync off with a queued edit and a publication already sent to SMB. Verify that no new publication starts and that working copies, pending save records, receipt lookup, and local recovery remain available. Verify that legacy upload does not become a fallback.
- **Lock lifecycle and recovery:** Close the browser, let both the browser session and operation token expire, and verify that the next local save syncs without user action. Repeat after a long offline period, Companion restart, and Windows restart and sign-in. Test automatic retry after a competing lock clears, and verify that a revoked grant or lost write permission prevents upload. Verify that recovery uses the same working copy and that a released or expired lock requires the remote digest check before upload. Cover matching and changed content, a confirmed-missing original, a missing parent, an unreadable file, an unresolved save, and restart before verification. Verify that restoration does not overwrite a file another client has recreated.
- **Changed SMB destination:** Change the host, port, share, or path prefix of an existing connection without changing its ID. Include a new destination whose file matches the old baseline digest. Verify that the old grant cannot acquire a lock for the new destination and that a change during staging prevents rename dispatch. Verify that reopen and reauthorization cannot attach the old local edit to the new destination, that local export still works, and that authorized receipt lookup uses the old save intent. Verify that a display-only change does not pause sync.
- **Recovery and UX:** Kill Companion before and after snapshot persistence, restart while the native app is still open, and fill the local disk. Pending data must survive or remain recoverable from the working copy. Verify that normal launch and save never open a persistent Done Editing window, the launch toast does not block page use, failure messages name the action to take, local-drive editing still works, and non-Windows SMB native editing reports the unsupported-platform message. Verify that reopen preserves pending and uncertain saves and does not promise that the app will focus or open a particular window.
- **Credential and migration recovery:** Verify that the same Windows account can recover DPAPI-protected credentials after restart and that another account cannot decrypt them. Test DPAPI failures during protection and recovery. Verify that no plaintext credentials are written, edits remain available, and sync does not resume until fresh authorization and lock recovery succeed. Import old manual sidecars into automatic recovery; otherwise keep them exportable and allow explicit discard without reopening a Done Editing window.
- **Tray recovery and quit:** Start with no browser or Companion window and with Windows notifications suppressed. Verify that the tray opens the unresolved issue and its recovery actions. Quit from the tray during capture, upload, and an unresolved SMB write. Verify that no new work starts, quit remains bounded, and Companion preserves the working copy and unresolved save state. Verify that it lets the lock expire normally and does not replay an uncertain write on restart.
- **Watching and lifecycle:** Verify that app exit, inactivity, loss of a file handle, and a negative Restart Manager result do not stop watching. Stop and resume watching for a session, then restart Companion and Windows. Verify that stale callbacks cannot restart work after the state changes. Verify one bounded observer resource for many target sessions, observer overflow reconciliation, and recreation of the selected path.
- **Retention and budget:** Restart Windows and let an editor reopen the same local path. Verify that a **Watching** session resumes observation and lock recovery, while a **Not watching** session remains in storage inventory without observation. Leave enough room for a new download but not for both the download and the shared capture allowance. Verify that the new open is blocked and an existing copy can still reopen, capture a same-size save, and sync. Also verify that the first same-size save fits after a new copy is admitted. Test real low disk space, concurrent opens, a download with no declared size, and immediate snapshot reclamation after confirmation and supersession, including a crash before deletion. Verify that quota pressure does not stop watching or remove an existing copy.
- **Transfer resources:** Stream large files and concurrent saves across several sessions. Verify that memory use stays bounded on Companion and the server and that slow SMB writes do not buffer the request body. Interrupt downloads and uploads and test short, oversized, and corrupt bodies. Verify that no partial working copy opens and no incomplete candidate publishes. Use a slow or uncertain upload and concurrent captures to exhaust the snapshot budget, including the overlap during snapshot replacement. Verify that captures defer without losing edits, that existing snapshots can still upload, and that capture resumes when space is available.
- **App detection and removal:** Run as a standard Windows user with an already-running editor, multiple apps using one file, and an editor that releases its handle between saves. Verify loading, no detection, and query failure states. Test stop-watching and removal with synced, changed, in-use, and uncertain copies. Verify that an initial rollout cannot automatically remove a **Watching** copy, preserves backups and Save As files, and skips unavailable SMB content. Test a new save or replacement during removal and a user or account change while a status query is running.
- **Browser status:** Verify icon placement and visibility on supported and unsupported platforms, including when System health is hidden. Test unpaired, unreachable, incompatible, and stale responses. Verify keyboard access, focus restoration, and that an edit needing attention takes priority over an upload in progress. Check that the dialog shows current and recent files for only the signed-in account and server, marks only confirmed saves complete, and links to **Settings > Local Drives** without duplicating its controls.
- **Browser recovery:** Every reported issue must have an explanation and an available action or a clear reason to wait. Verify that **Stop watching** preserves the copy, **Resume watching** rescans it, **Download edited copy** returns the authorized snapshot without an SMB write, **Save as copy** cannot overwrite any file and reports the new path, and **Check publication status** does not upload again. Test name collisions, denied sibling creation, newer local edits, and action requests from a different account or server.
- **Conflict resolution:** Verify that export and **Save as copy** do not clear the conflict. Verify that **Use SMB version** requires the separate confirmation when no confirmed sibling preserves the reviewed version. Test a newer local save during reset, an absent original, uncertain publication, and a restart after replacement but before the new baseline is recorded. The reset must not lose newer edits or write to SMB. After a successful reset, verify that the user can remove the stopped copy or keep watching the original at the same path.

## Accepted product decisions

1. Eventual sync is acceptable. If a handle prevents safe capture, sync can wait until the app releases it, including when the user closes the document. Companion resumes automatically when it can safely capture the saved file.
2. App-created backups and Save As files stay local. Only an explicit **Save as copy** recovery action creates a conflict copy on SMB.
3. Watching is the persistent sync-session state. It does not mean that a native app is open. Only an explicit **Stop watching** action stops observation.
4. One verified account, server, connection destination, and canonical remote target has at most one automatic target session and local working-copy folder on one device.
5. An explicit native-edit reopen attaches to the existing target session and opens the retained working copy as-is. Companion does not refresh it from SMB. The Sambee viewer can show the current SMB file without changing the working copy.
6. A confirmed-clean publication releases the SMB lock while the target session keeps watching. A later local save reacquires the lock and performs remote recovery before upload.
7. Long retention is the default. Quota pressure does not stop watching or remove an existing copy. Automatic cleanup does not remove watched copies in the initial rollout.
8. Native-open feedback is a short, non-blocking information toast with the regular text “Native-edit request sent to Sambee Companion.” It reports browser request dispatch only and never claims Companion receipt, native-app launch, or document state.
9. Every native-open success or error toast includes **Open Companion status**. The status dialog always exists on supported desktop platforms and remains openable before pairing or while Companion is unreachable. It is the authoritative UI for confirmed watching, sync, conflict, and recovery state.
10. Automatic background save-back is the only supported SMB native-edit lifecycle. Current versions do not create manual operations, show a Done Editing window, or call the legacy upload endpoint.
11. Native SMB editing is supported only on Windows. Sambee hides or disables the action on other operating systems and shows a specific unsupported-platform message if it is invoked.
12. An incompatible server, Companion version, operating system, or connection produces an explicit unavailable result. It never falls back to the manual workflow.
13. Old manual sessions receive bounded migration-only recovery. They do not restore the old UI and do not become a maintained native-edit mode.
14. A new working copy uses the exact SMB basename when the local operating system supports it. Otherwise, Companion persists a deterministic, readable OS-safe local basename. The canonical SMB target never changes, and Companion status shows both names when they differ.
15. Authorized background sync continues without user action after long idle periods and after Companion or Windows restarts. Normal expiry of short-lived credentials does not require a browser sign-in.
16. SMB publication does not inspect, preserve, or change ACLs. The replacement can have different permissions, including broader read access. This risk is accepted and does not restrict eligible SMB configurations.

## Addendum: Post-implementation review fixes and scope decisions

A review of commits `a37d0621`, `c0e89f98`, and `50b68bbc` confirmed that the core design (DB schema, protected SMB handle rename in `.sambee`, Windows RH-oplock capture, DPAPI protection, and browser status/toast UX) is sound, but found security, concurrency, storage-accounting, and UX bugs, plus dead code concentrated in the Companion runtime layer.

Keep the existing implementation and apply the scoped decisions, fixes, and targeted cleanup below. Do not rewrite working modules from scratch.

### Accepted scope updates

These two decisions update Sections 4 and 5 of this plan:

1. **Conflict resolution drops `Use SMB version` in favor of confirmed `Discard local edits` (supersedes Section 4, items 2–4 of "Resolve a content conflict"):**
   - Do not implement in-place Windows file replacement (`Use SMB version`). Remove the unreachable `SmbResetIntent` and `UseSmbVersion` code, commands, routes, UI strings, and tests.
   - Add an explicit **Discard local edits** action for stopped (`Not watching`) conflicted target sessions when no publication is uncertain and no capture is pending.
   - Before removal, ask the user to close the affected document, show which local version will be discarded, and show the estimated reclaimed space. Unless Sambee already confirmed that exact local digest in an SMB conflict copy (`confirmed_conflict_copy_digest`), require explicit confirmation that the user saved the edit elsewhere or agrees to discard it.
   - Verify the working file's identity and digest directly on an open protected handle, delete only that verified working file via `remove_confirmed_file` (never siblings or SMB files), clean up its conflicted snapshot, revoke its target grant, and mark the target session **Removed**. Reopening the file from Sambee then starts a fresh session with the current SMB version.
2. **Pragmatic v1 grant revocation (refines Section 4, item 1):**
   - Keep live account-level revocation (`user.is_active`, `expires_at`, and `user.token_version` checks on password change, sign-out-all, OIDC re-linking, and admin disable/reset).
   - Add grant-authenticated target-session self-revocation (`POST /api/companion/native-edit/v1/grants/revoke`) so Companion revokes a target's grant on the server and wipes its local DPAPI grant blob whenever a local copy is removed (both normal **Remove local copy** and **Discard local edits**).
   - Remove the unused browser-only `DELETE /api/companion/native-edit/v1/grants/{grant_id}` endpoint. Do not build a server-side Companion device registry or per-device management UI in this release; document that revoking a lost device uses account session revocation or a password change.

### 1. Backend security and contract fixes

Apply these surgical fixes in [security.py](../backend/app/core/security.py), [connections.py](../backend/app/api/connections.py), and [companion_native_edit.py](../backend/app/api/companion_native_edit.py):

1. **Block native-edit JWTs from browser authentication (Critical):** Reject `payload.get("native_edit")` and token classes `native_edit_uri_bootstrap` and `native_edit_operation` in `_reject_non_browser_token`. Add tests proving both token types fail with `401` on standard user and admin endpoints.
2. **Unify connection destination comparison:** Extract one shared destination-normalization helper used by both `update_connection` and `companion_native_edit.py`. Normalize `host` and `share_name` identically, and keep `path_prefix` case-sensitive so case-sensitive Samba shares are not misclassified. Ensure `destination_revision` increments whenever the canonical destination changes so active grants and reopen checks can never drift into `active_grant_destination_mismatch`.
3. **Fence `READY` intents before retry and prevent multiple active intents:**
   - Block creating a new non-copy save intent while any prior non-copy intent for the target is still in `READY`, `STREAMING`, `DISPATCHING`, or `UNCERTAIN`.
   - Add an explicit server-side atomic cancel/fence step (or fence inside an explicit `POST /publications/{save_id}/cancel` when `state == READY`) that transitions `READY` to `FAILED` (`retryable=True`) with a conclusive receipt before Companion discards the old `save_id`. A delayed `PUT` then cannot claim the abandoned `READY` intent.
4. **Return existing receipts on concurrent intent conflicts:** On `IntegrityError` in `create_native_edit_save_intent` and `create_native_edit_save_as_copy_intent`, query `NativeEditPublicationReceipt` for the winning `save_id` instead of passing `None`.
5. **Separate missing-path errors from permission revocation:** Record distinct failure codes for `FileNotFoundError`, `IsADirectoryError`, and `NotADirectoryError` instead of grouping them under `smb_access_failure` (which maps to `WriteAccessRevoked`).
6. **Remove dead backend paths:** Remove unused `POST /capabilities`, unused browser-only `DELETE /grants/{grant_id}` (replaced by grant self-revoke), unused `POST /locks/{lock_id}/renew` (its current implementation re-hashes the full SMB file and is never called; long transfers can rely on heartbeat + lock recovery if a short-lived token expires), and the leftover `SAVE_AS_COPY` branch inside `POST /publications/intents`.

### 2. Companion runtime correctness, concurrency, and storage fixes

Fix these root causes in [automatic_runtime.rs](../companion/src-tauri/src/sync/automatic_runtime.rs), [automatic.rs](../companion/src-tauri/src/sync/automatic.rs), [native_edit_client.rs](../companion/src-tauri/src/sync/native_edit_client.rs), and [lib.rs](../companion/src-tauri/src/lib.rs):

1. **Serialize all per-target state mutations and narrow `open_gate`:**
   - Acquire `target_lock(&identity)` in `open_existing_session`, `retry_sync`, `check_receipt`, and `keep_local_only`, and always reload the latest `TargetSession` inside the lock before mutating or persisting.
   - Hold `open_gate` only during target-session admission/lookup, never across downloads or `prompt_for_app_selection`. Concurrent opens must succeed, and storage or recovery commands must not block while an app picker is open.
2. **Fix recovery, retry, and `Save as copy` transitions:**
   - `retry_sync`: clear only recoverable transient attention reasons (such as `RemoteStateUnverified`) inside `target_lock` before waking publication. Never clear `ContentConflict`, `WriteAccessRevoked`, `DestinationRevisionChanged`, or `AuthorizationRecoveryRequired`.
   - `Save as copy`: keep the conflicted snapshot in `queue` while recording `confirmed_conflict_copy_digest` and `confirmed_conflict_copy_path`, rather than deleting it immediately. This keeps **Download edited copy** and **Discard local edits** working and prevents the worker from re-capturing the unchanged conflicted file 5 seconds later. Allow **Save as copy** on stopped (`NotWatching`) conflicted sessions.
   - Receipt lookup: never treat `404 receipt_not_found` after a content upload attempt as conclusive proof that the save did not publish. Only transition back to retryable on a conclusive server `FAILED` receipt (including a server-fenced `READY` cancellation).
   - Client error classification: keep `save_not_found`, `content_length_mismatch`, `content_digest_mismatch`, `save_id_reused`, and `save_state_changed` distinct from `WriteAccessRevoked` and `ContentConflict`.
3. **Fix capture attention handling and storage backoff:**
   - In `process_session_capture`, update the local `session` binding after `clear_recoverable_local_attention` so stale `attention` is never re-persisted during `begin_capture`.
   - Back off failed capture storage reservations instead of clearing attention, hashing the entire working file, failing reservation, and re-writing the journal every 5 seconds.
4. **Fix local removal and Restart Manager execution:**
   - In `remove_local_copy` (and **Discard local edits**), verify `FileIdentity`, byte length, and SHA-256 directly on a protected open handle with zero temporary file copies, then delete via `remove_confirmed_file`. Space reclamation must work when the disk or budget is full.
   - Move all `restart_manager::query_using_applications` calls onto `spawn_blocking`. When Restart Manager fails, mark app detection as `Unavailable` without downgrading verified `local_safety` to `Unavailable`.
5. **Fix downloads, lock heartbeat, and autostart:**
   - Accept chunked downloads that omit `Content-Length` while still enforcing reconciled `expected_size` and `expected_sha256` (and wire `grow_reservation` if a download path has no pre-declared size).
   - Call `sync_all().await` on the downloaded staging file before renaming it to the working path.
   - Send lock heartbeats every 30 seconds (`HEARTBEAT_INTERVAL_SECONDS`) instead of clamping the 600-second token-renewal hint to 60 seconds.
   - Call `enable_autostart_if_needed` when a new watched session starts or resumes watching, not only on Companion restart.
6. **Fix legacy migration isolation and startup bounds:**
   - Do not auto-adopt legacy `operation.json` sidecars into a Sambee account session without verifiable account ownership; retain them as local-only export/discard migration items so one account on a shared Windows profile cannot adopt another account's unsynced copy.
   - Remove the `open_uri` overwrite that forced cleared migration `attention` back to `RemoteStateUnverified`.
   - Do not silently drop watched sessions at `1,024` journals on startup (load all active sessions; separate or archive terminal `Removed` journals). Do not persist `scan_complete = true` if the legacy migration scan hit truncation or I/O errors; surface the incomplete scan in recovery status.
7. **Fix storage accounting double-counting and idle disk/tray churn:**
   - Exclude files owned by active `outstanding_reservations` from `PartialTransfer` counts in `rebuild_storage_accounting` so in-flight transfers are never counted twice.
   - Commit reservations and persist session state under the same accounting synchronization so `rebuild_storage_accounting` cannot pre-register an `entry_id` before `commit_reservation`.
   - Persist `storage-accounting.json` only when accounting values actually change, not on every 5-second idle tick.
   - Remove the duplicate 5-second tray rebuild loop in [lib.rs](../companion/src-tauri/src/lib.rs), rebuild the tray menu only when the projected tray snapshot changes, exclude `Removed` sessions from tray session items, and track dirty target identities in a set instead of clearing one boolean `watcher_dirty` flag on a 16-session slice.

### 3. Unified status projection and storage-management UI completeness

1. **One shared Rust projection module:** Extract one projection function in Companion Rust that computes session display state, overall status, tray summary, and allowed actions from `TargetSession` + health. Use it in [commands/native_edit.rs](../companion/src-tauri/src/commands/native_edit.rs), [server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs), and [lib.rs](../companion/src-tauri/src/lib.rs):
   - Never offer `retry_sync` while `waiting_for_writer` is true.
   - Expose verified local-only resume and authorization recovery in both Companion UI and browser UI.
   - Return `UpdateRequired` from `ContractAssessment::connection_status` when `companion_version_supported == false`.
2. **Complete storage-management UI details:**
   - Include `siblings_bytes` and `reclaimable_bytes` in `NativeEditStorageStatus` and render them in both [CompanionStatusDialog.tsx](../frontend/src/components/FileBrowser/CompanionStatusDialog.tsx) and [NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx).
   - Show estimated reclaimed space and ask the user to close affected documents in every removal and discard confirmation dialog.
   - Return full retained-copy storage inventory separately from the bounded recent-activity list, and compute aggregate toolbar status across all active sessions so older attention items are never hidden by list truncation.
3. **Toolbar styling:** Use neutral toolbar icon styling for `not_paired` (reserve warning color for actionable states such as `pairing_required`, `update_required`, and `unreachable`) and show **Set up Companion** when unpaired and unreachable.

### 4. Targeted refactoring and anti-overengineering guardrails

Refactor only where complexity directly caused bugs or dead code:

- **Do refactor:**
  - Split [automatic_runtime.rs](../companion/src-tauri/src/sync/automatic_runtime.rs) (~4,115 production lines) into small, single-purpose submodules under `companion/src-tauri/src/sync/runtime/` (`mod.rs`, `open.rs`, `worker.rs`, `recovery.rs`, `accounting.rs`, `migration.rs`).
  - Extract one shared `status_projection.rs` used by the localhost server, Tauri commands, and tray menu.
  - Remove module-wide `#[allow(dead_code)]` from [sync/mod.rs](../companion/src-tauri/src/sync/mod.rs) and [lib.rs](../companion/src-tauri/src/lib.rs) so the compiler catches dead code automatically.
  - Delete dead code: the `UseSmbVersion` / `SmbResetIntent` stack, unused `StorageAccounting` methods, unused backend endpoints and client `renew_lock`, and the no-op `connection_capabilities` array threaded across 6 frontend/Companion layers (use the global capability until real per-connection negotiation is needed).
  - Replace the ~110-line hand-rolled partial grapheme splitter in [automatic.rs](../companion/src-tauri/src/sync/automatic.rs) with the maintained `unicode-segmentation` crate (following the dependency update workflow).
- **Do not overengineer:**
  - Do not introduce a generic actor framework, event bus, or abstract storage/repository trait hierarchy over `AutomaticTargetStore` or SQLite.
  - Do not rewrite working modules (`models/native_edit.py`, `migrations.py`, `storage/smb.py`, `native_edit_safety/*`, frontend dialog shell, or localization infrastructure).
  - Do not add server-side device-management tables or UI (deferred by Decision 2).
  - Do not add complex backend auth/contract response caching unless real load testing requires it, and never weaken per-request account isolation.

### 5. Execution order, effort, and risk

| Step | Scope | Effort and risk |
|---|---|---|
| 1. Backend security & contract fixes | Block native-edit JWTs in `security.py`, unify destination normalization, fence `READY` intents, fix `IntegrityError` receipts and error codes, add grant self-revoke, remove dead endpoints. | **Low effort, low risk.** High security impact; do first. |
| 2. Companion runtime fixes & modular split | Split `automatic_runtime.rs`, fix per-target locking, narrow `open_gate`, fix accounting double-counting/race, handle-only removal, `retry_sync`, `Save as copy` snapshot retention, chunked download + `sync_all()`, 30s heartbeat, autostart, migration isolation, and idle 5s churn. Remove `#[allow(dead_code)]`. | **Medium effort, medium risk.** Highest maintenance and reliability payoff. |
| 3. Option B conflict discard & dead-code removal | Remove `UseSmbVersion` / `SmbResetIntent` (~500 lines), add confirmed **Discard local edits** for stopped conflicted sessions, wire grant self-revoke on removal, remove `connection_capabilities` no-op plumbing, switch grapheme truncation to `unicode-segmentation`. | **Low–medium effort, low risk.** Net code reduction. |
| 4. Shared projection, UI gaps, i18n, and `4.0` docs | Share one Rust status/action projection across tray/commands/localhost API, finish storage-management UI (siblings, reclaimable space, confirmation estimates, full storage inventory), fix `not_paired` toolbar styling, update 12 locale catalogs and `4.0` docs. | **Low–medium effort, low risk.** |
| 5. Verification & Windows host testing | Run backend, frontend, Companion, localization (`--release`), and Windows cross-compile checks, then run the required Windows + SMB host tests. | **Medium effort (requires Windows host).** |

### Additional verification cases

Add automated tests for:

- Native-edit URI and operation tokens rejected (`401`) on standard and admin browser APIs.
- Case-only and trailing-dot connection updates keeping grants valid, and case-sensitive `path_prefix` edits advancing `destination_revision`.
- Cancelled/fenced `READY` intent rejecting a delayed `PUT`, and concurrent `IntegrityError` returning an existing receipt.
- `remove_local_copy` and **Discard local edits** succeeding without creating any temporary copy, revoking the target grant, and wiping the DPAPI blob.
- **Save as copy** retaining the conflict snapshot for download/discard, working on stopped conflicted sessions, and not triggering a duplicate re-capture.
- `retry_sync` recovering `RemoteStateUnverified` while leaving `ContentConflict` and `WriteAccessRevoked` blocked.
- Reopen serialized with concurrent worker capture/publication so no save ID or uncertain state is lost.
- Accounting tests verifying zero double-counting of active partials and zero `commit_reservation` races.
- Chunked downloads without `Content-Length`, multi-account legacy migration isolation, and aggregate status detecting attention items past session #64.

## Addendum 2: Stabilization, dead-code removal, and simplification

A review of HEAD `3347d1a0` confirmed that the core architecture is sound, but found remaining blocking and non-blocking defects, unused machinery left over from earlier review rounds, and places where complex crash-window code can be replaced by simpler invariants.

The goals of this addendum are:

1. Fix all remaining blocking and non-blocking defects.
2. Remove dead or unused code and redundant machinery.
3. Simplify existing code by adjusting the design so rare edge cases do not need special recovery layers.

Keep the implementation stable and avoid overengineering. After implementing Addendum 2, stop adding speculative hardening layers and run the required Windows and SMB host validation.

### Design adjustments that avoid edge-case machinery

Apply these five structural adjustments instead of layering new workarounds onto the existing code:

1. **Seal before releasing the source handle and treat unsealed `partials/` as disposable scratch space:** In [protected_capture.rs](../companion/src-tauri/src/native_edit_safety/protected_capture.rs), flush (`sync_all()`) and set `FILE_ATTRIBUTE_READONLY` on the staging file after verifying the read and **before** calling `oplock.finish_capture()` and dropping `source`. Any read-only `.partial` matching `pending.expected_bytes` is then a complete, verified capture that stopped right before rename, so `recover_pending_snapshot` promotes it into `snapshots/` and commits it to the normal queue. Any unsealed (writable) or wrong-size `.partial` (or unowned `.partial` after startup) never finished capture and is safely deleted after validating that its path stays inside `AutomaticStorageArea::Partials` without symlinks. Remove `reclaim_redundant_scratch` (~65 lines of dual-handle prefix hashing that leaks unmatched partials permanently).
2. **Keep `Removed` sessions in `targets/` until grant revocation completes:** `AutomaticTargetStore::save` must archive a `Removed` journal to `archived/` only when `pending_grant_revocation == false` (and `load_directory_into` must guard archive migration with `!session.pending_grant_revocation`). Keeping unrevoked `Removed` journals in `targets/` ensures startup loads every pending revocation regardless of the `MAX_ARCHIVED_SESSIONS` (256) history limit, with no new removal-intent file or table. In `recover_initial_open`, treat an existing journal in `targets/` as an already-committed open **only** when `existing.lifecycle == TargetLifecycle::Active`; if it is `Removed`, let the `.opening` recovery commit the new `Active` session over it. This lets `remove_local_copy` and `discard_local_edits` persist `Removed` right after file deletion and run network revocation asynchronously outside `target_lock`.
3. **Reuse Companion's single-use `DownloadIntent` for browser snapshot exports:** Extend the existing `DownloadIntent` mechanism in [server/mod.rs](../companion/src-tauri/src/server/mod.rs) and [handlers.rs](../companion/src-tauri/src/server/handlers.rs) with a `NativeEditSnapshot` variant instead of buffering snapshots in JavaScript `Blob` memory or inventing a second streaming auth scheme.
4. **Separate per-target open serialization from upload serialization and make unlocked attach non-replacing:** Keep `target_network_locks` for background publication, receipt lookup, `Save as copy`, and any grant exchange that may replace a grant. Add per-target `target_open_locks` to serialize concurrent opens and authorization recovery, and add an `attach_only` option on grant exchange so ordinary reopen of an existing retained copy attaches without waiting behind a long upload and can never mutate or revoke a grant on the server outside `target_network_lock`.
5. **Reuse `WorkingFileVersion` for capture skip checks:** Replace `(byte_len, Option<SystemTime>)` in capture stat caching with the existing `working_file_version` helper in [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs) so both clean and queued watching sessions avoid repeated full-file hashing while still detecting same-length replacements and rejecting missing timestamps.

### 1. Blocking defect fixes

1. **Streaming browser `Download edited copy` and realistic action timeouts ([companion.ts](../frontend/src/services/companion.ts), [CompanionStatusDialog.tsx](../frontend/src/components/FileBrowser/CompanionStatusDialog.tsx), [server/mod.rs](../companion/src-tauri/src/server/mod.rs), [handlers.rs](../companion/src-tauri/src/server/handlers.rs), [server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs), [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs)):**
   - Replace `GET /api/native-edit/v1/sessions/{session_id}/download` and the `responseType: "blob"` download path with `POST /api/native-edit/v1/sessions/{session_id}/download-intent` (authenticated with HMAC, Bearer token, and verified account/server scope).
   - Store `{ origin, account_id, server_url, session_id, snapshot_id, original_name }` in `DownloadIntent` (never a raw filesystem path) with a short TTL (30 seconds).
   - Restrict `AutomaticNativeEditRuntime::snapshot_path` in [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs) to `session.lifecycle == TargetLifecycle::Active` and remove the `pending_snapshot_cleanup` fallback so only snapshots still in `session.queue.entries()` are exportable. At redemption (`GET /api/download-intents/{token}`), re-verify origin pairing, resolve that exact `(scope, session_id, snapshot_id)` (never substituting a newer snapshot, returning `404` if discarded, superseded, or removed), stream with `ReaderStream`, and set `Content-Disposition: attachment; filename*=UTF-8''...` using `original_name`, `Content-Length`, `X-Content-Type-Options: nosniff`, `Cache-Control: private, no-store`, and `Referrer-Policy: no-referrer`.
   - In the browser, re-verify `authSession.getIdentity()` immediately before starting the native download, and isolate download redemption from top-level SPA navigation so an expired or missing token cannot navigate the user away from Sambee.
   - Override the shared 10-second Axios timeout per action instead of adding an async job-polling state machine: define `SAVE_AS_COPY_ACTION_TIMEOUT_MS = 700_000` (derived from the full sequential action budget: 30s intent + 600s upload + 30s cancel/receipt + 40s lock/status margin), `60_000` ms for `performNativeEditStorageAction`, and `30_000` ms for short session actions. If a `save_as_copy` or bulk storage request times out in the browser, tell the user that the outcome is unknown and refresh Companion status instead of suggesting a blind retry.
2. **Stop continuous full-file hashing on watching sessions with queued work ([worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs), [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs)):**
   - Replace `last_clean_stat: Option<(u64, Option<SystemTime>, ContentDigest)>` with `last_observed_version: Option<(WorkingFileVersion, ContentDigest, Instant)>`.
   - Skip full re-hashing on periodic ticks (`!force_hash`) when `working_file_version(&path)` matches the cached version and the cached digest matches either `baseline_digest` (when the queue is empty) or the newest queued snapshot digest (when the queue is non-empty).
   - Keep `force_hash = true` for filesystem observer events, explicit rescans, and a slower periodic safety-net re-hash (for example, once every 60 seconds) so missed filesystem events are still detected. Never treat missing metadata (`None`) as a match.
3. **Surface startup recovery issues and corrupt journals ([runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs), [lib.rs](../companion/src-tauri/src/lib.rs), [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs), [commands/native_edit.rs](../companion/src-tauri/src/commands/native_edit.rs), [accounting.rs](../companion/src-tauri/src/sync/runtime/accounting.rs), [NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx)):**
   - Reuse the existing `RuntimeState.recovery_issues` counter (do not add duplicate state). Log startup issue counts and safe `RecoveryIssueKind` summaries at `warn!` in [lib.rs](../companion/src-tauri/src/lib.rs) without logging secrets or raw user paths.
   - Include `recovery_issues > 0` in `project_overall_status` and `project_tray_snapshot` (matching how `migration_count > 0` already surfaces attention) and expose `startup_recovery_issue_count` in `LocalNativeEditStatus` so Companion's native status window and tray show one clear local recovery warning whenever corrupt journals or startup storage issues exist. Do not leak a device-global corrupt journal count into an unrelated account's scoped browser status.
   - Count orphan snapshot directories in [accounting.rs](../companion/src-tauri/src/sync/runtime/accounting.rs) by scanning `snapshots/target-*` directly (the same pattern already used for `partials_root()`), so snapshots belonging to a corrupt journal are still charged to storage usage.

### 2. Non-blocking defect fixes

1. **Defer grant revocation until after `Removed` journal persistence ([recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs), [automatic.rs](../companion/src-tauri/src/sync/automatic.rs), [open.rs](../companion/src-tauri/src/sync/runtime/open.rs)):**
   - In `remove_local_copy` (both normal and missing-file branches) and `discard_local_edits`: delete the verified working file via `remove_confirmed_file`, immediately call `mark_removed_with_revocation(..., false, ...)` / `mark_discarded_with_revocation(..., false, ...)` and persist the journal under `target_lock`, then release `target_lock` and wake the worker.
   - Keep `Removed` sessions with `pending_grant_revocation == true` in `targets/` (both in `AutomaticTargetStore::save` and by guarding `migrate_removed_to_archive` in `load_directory_into` with `!session.pending_grant_revocation`) and archive them only after `complete_pending_grant_revocation`. This guarantees `process_pending_grant_revocation` runs across restarts and beyond 256 archived sessions.
   - In `recover_initial_open`, load any existing journal in `targets/` and treat the open as already committed **only** when `existing.lifecycle == TargetLifecycle::Active`. If the existing journal is `Removed`, fall through so `.opening` verifies and commits the new `Active` session over the old `Removed` journal instead of leaving the newly downloaded working file unmanaged.
2. **Decouple `open_uri` reopen from `target_network_lock` with attach-only exchange ([open.rs](../companion/src-tauri/src/sync/runtime/open.rs), [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs), [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs), [companion_native_edit.py](../backend/app/api/companion_native_edit.py)):**
   - Add per-target `target_open_locks` with strict lock order: `target_open_lock` -> `target_network_lock` -> `target_lock`.
   - Acquire `target_open_lock` in both `open_uri` and `recover_editing_authorization` so concurrent opens and authorization recovery cannot race on grant replacement.
   - Add optional `attach_only: StrictBool = False` to `NativeEditGrantExchangeRequest`. When `attach_only` is `True`, check for a matching active grant with current destination and `user_token_version` **before** calling `_mark_native_edit_uri_used`. If it matches, return `attached = True` with no mutation; otherwise return `409 grant_replacement_required` without revoking any grant and without consuming the single-use `jti`.
   - For an existing active session with a readable local DPAPI grant, hold only `target_open_lock` and call `exchange_grant(attach_only = true)` so ordinary reopen never waits behind a long upload and never replaces a grant outside `target_network_lock`.
   - If the backend returns `409 grant_replacement_required` (or for a first open or unreadable DPAPI grant), acquire `target_network_lock` before running `exchange_grant(attach_only = false)` and re-verify inside `target_lock` before persisting.
3. **Add bounded exponential backoff for publication and receipt retries ([worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs), [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs)):**
   - Add `publication_attempt: u32` to `RetryState`. Start at `PUBLICATION_RETRY_INITIAL` (5 seconds) and double up to `PUBLICATION_RETRY_MAX` (300 seconds).
   - Clamp any server `retry_after_ms` to `PUBLICATION_RETRY_MAX` and use `max(backoff, clamped_retry_after)`.
   - Route confirmed-retryable failure retries through the same helper (starting at the initial delay when progress occurred) and reset `publication_attempt = 0` on publication confirmation, receipt resolution, new capture, `retry_sync`, or `check_receipt`.
   - Keep `process_pending_grant_revocation` at its simple fixed 30-second retry.
4. **Fix permanent partial leaks without losing completed captures ([protected_capture.rs](../companion/src-tauri/src/native_edit_safety/protected_capture.rs), [capture_recovery.rs](../companion/src-tauri/src/sync/runtime/capture_recovery.rs), [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs), [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs)):**
   - In `capture_protected_file`, after `post_read_state`, `verify_selected_name`, and `oplock.check()` pass, call `file.sync_all()` and then `mark_read_only()` on the staging file **before** `oplock.finish_capture()` and `drop(source)`.
   - Extend `recover_pending_snapshot` so that when no promoted `.snapshot` exists in `snapshots/`, it inspects `partials/<staging_basename>`: if the file is a regular non-symlink inside `AutomaticStorageArea::Partials` with `FILE_ATTRIBUTE_READONLY` set and `byte_len == pending.expected_bytes`, hash it on a protected handle, promote it into `snapshots/` via `rename_snapshot_write_through`, and commit it to the session queue.
   - Delete `reclaim_redundant_scratch`. If no sealed snapshot or sealed `.partial` exists for an interrupted `pending_capture`, validate that the unsealed staging file stays inside `AutomaticStorageArea::Partials` without symlinks, delete it with `remove_immutable_file`, and clear `pending_capture`.
   - On startup, after `recover_initial_opens` succeeds without corrupt recovery records, clean up any remaining unowned `.partial` files inside `partials/` using the same path-validated non-symlink check.
5. **Localize browser status dialog and remove duplicate confirmation copy ([CompanionStatusDialog.tsx](../frontend/src/components/FileBrowser/CompanionStatusDialog.tsx), [useCompanionNativeEditStatus.ts](../frontend/src/hooks/useCompanionNativeEditStatus.ts), [companion.ts](../frontend/src/services/companion.ts), [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs), [server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs)):**
   - Add stable `reason_code` fields to `NativeEditStorageOutcome` on the localhost API while keeping a concise fallback `reason` string for compatibility.
   - Render session reasons, local-name adjustment notes, confirmation prompts, storage removal outcomes, and connection fallback states from localized frontend i18n keys keyed by `reasonCode` / `action.id`, preserving exact local-version, conflict-copy, and explicit-discard distinctions.
   - Remove the duplicate English `confirmation_message` display above localized confirmation lines, and remove `confirmation_message` and `format_bytes_human` generation from [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs) and [server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs) (both UIs already receive `confirmation_required`, `requires_explicit_discard_confirmation`, `reclaimable_bytes`, `discard_reclaimable_bytes`, and file names).
   - Update all 12 frontend locale catalogs and validate with `node scripts/validate-localization.mjs --release`.
6. **Raise `NATIVE_EDIT_MIN_COMPANION_VERSION` to `"4.0.0"` ([native_edit_contract.py](../backend/app/core/native_edit_contract.py)):**
   - Update `NATIVE_EDIT_MIN_COMPANION_VERSION` from `"3.0.22"` to `"4.0.0"` because `3.0.22` shipped on `main` without automatic native editing. Update the version-gate tests in [test_companion_native_edit.py](../backend/tests/test_companion_native_edit.py) and [server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs).
   - Because `4.0.0` is the first release that creates `NativeEditGrant` rows, no production `3.0.22` grants exist. In prerelease development environments where `3.0.22` grants were created on this branch, receipt lookup and grant revocation remain available, and reopening from Sambee updates `grant.companion_version` to `"4.0.0"`.
7. **Move blocking filesystem I/O off Tokio async threads ([accounting.rs](../companion/src-tauri/src/sync/runtime/accounting.rs), [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs), [commands/native_edit.rs](../companion/src-tauri/src/commands/native_edit.rs)):**
   - Add a monotonic `accounting_generation: u64` counter and `last_accounting_refresh: Option<Instant>` to `RuntimeState`. Increment `accounting_generation` on every mutation to `state.accounting` (reserve, partial-filename update, release, commit, budget change) and every session insert, removal, or observation change.
   - In `refresh_working_accounting`, clone the lightweight scan inputs and generation under `state.lock().await`, drop the lock, run `rebuild_storage_accounting_for_layout` inside `tokio::task::spawn_blocking`, and commit `replace_retained_from` plus update `last_accounting_refresh` only if `accounting_generation` is unchanged.
   - In `reconcile_worker_batch`, run the off-lock refresh whenever `accounting_generation` changed, active sessions exist, a `working_root` watcher event occurred, **or** `total_charged > 0` and `last_accounting_refresh` is older than 60 seconds (so external sibling/orphan changes after session removal do not leave idle totals stale). Also trigger an off-lock refresh when Companion status opens if `last_accounting_refresh` is older than 5 seconds.
   - Run `blocking_save_file()` in `choose_export_path` inside `tokio::task::spawn_blocking`.
8. **Remove per-chunk ASGI size rejection in backend uploads ([companion_native_edit.py](../backend/app/api/companion_native_edit.py), [native_edit_contract.py](../backend/app/core/native_edit_contract.py)):**
   - Remove `NATIVE_EDIT_MAX_REQUEST_CHUNK_BYTES` and the `request_chunk_too_large` check from `_validated_request_chunks`, matching [archive_operations.py](../backend/app/api/archive_operations.py). Keep total `expected_size`, SHA-256 verification, and 256 KiB chunk slicing, and verify bounded memory and backpressure with slow SMB writes.

### 3. Dead-code removal and targeted simplifications

1. **Simplify snapshot cleanup and startup snapshot checks ([automatic.rs](../companion/src-tauri/src/sync/automatic.rs), [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs), [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs)):**
   - Replace `delete_reconciled_snapshot` and the synthetic `ReconciledSnapshot` construction in `cleanup_authorized_snapshot` with one direct `delete_authorized_snapshot(layout, session, snapshot)` helper enforcing the exact same `pending_snapshot_cleanup` membership, private-path, non-symlink, and `remove_immutable_file` checks.
   - Simplify `reconcile_snapshot_files` into a small startup health check that returns only `Vec<StorageRecoveryIssue>` (keeping unreadable-directory, unsafe-object, and scan-limit checks while deleting the unused `OrphanSnapshotDisposition`, `ReconciledSnapshot`, and `SnapshotReconciliationReport` types).
2. **Remove dead `WorkingCopyLocation::AdoptedLegacy` and unused `MigrationRecord` fields ([automatic.rs](../companion/src-tauri/src/sync/automatic.rs), [runtime/mod.rs](../companion/src-tauri/src/sync/runtime/mod.rs), [accounting.rs](../companion/src-tauri/src/sync/runtime/accounting.rs), [worker.rs](../companion/src-tauri/src/sync/runtime/worker.rs), [recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs), [migration.rs](../companion/src-tauri/src/sync/runtime/migration.rs)):**
   - Remove `WorkingCopyLocation` (`AdoptedLegacy` is never constructed after Addendum 1) and `windows_volume_root`, collapsing `capture_paths_for_working_copy` to managed paths under `layout.root()`.
   - Trim unused `MigrationRecord` fields (`adopted_session_id`, `legacy_operation_reference`, `server_scope`, `connection_id`, `canonical_target`, `local_name`, `had_legacy_lock_context`).
   - Note: `4.0.0` is unreleased, so no production journals exist. Pre-Addendum-1 developer test journals containing `adopted_legacy` or removed checksummed fields will fail journal validation and surface as startup recovery issues rather than silently dropping data; clear or re-open those local dev fixtures once.
3. **Unify bulk removal of stopped local copies ([recovery.rs](../companion/src-tauri/src/sync/runtime/recovery.rs), [server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs), [commands/native_edit.rs](../companion/src-tauri/src/commands/native_edit.rs)):**
   - Move the bulk removal loop into one `AutomaticNativeEditRuntime::remove_stopped_local_copies` method returning structured `(session_id, original_name, removed/kept, reason_code)` outcomes.
   - Require an explicit scope parameter (`BulkRemovalScope::AccountServer(&AutomaticRuntimeScope)` vs `BulkRemovalScope::AllLocal`) so browser requests can never invoke the all-local desktop scope.
4. **Backend cleanup ([companion_native_edit.py](../backend/app/api/companion_native_edit.py), [companion.py](../backend/app/api/companion.py)):**
   - Delete `NativeEditCapabilityResponse` and collapse `_capability` + `_require_supported_capability` into one `_require_supported_native_edit(...)` validator.
   - Remove the redundant `NATIVE_EDIT_URI_TOKEN_CLASS` alias.
   - Extract one shared `create_native_edit_bootstrap_token(...)` helper called by both `companion.py::create_uri_token` and `companion_native_edit.py::create_native_edit_bootstrap`, preserving both token shapes, single-use `jti`, scope, and expiry.
5. **Companion cleanup ([server/native_edit.rs](../companion/src-tauri/src/server/native_edit.rs), [native_edit_client.rs](../companion/src-tauri/src/sync/native_edit_client.rs), [NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx)):**
   - Remove dead `#[allow(dead_code)]` getters (`VerifiedNativeEditScope::{account_id, server_url, browser_origin}`) and unused variants (`NativeEditConnectionState::{Unpaired, PairingRequired}`) after checking Linux and Windows `cfg` builds.
   - Make `NativeEditClient::download_to_file` private.
   - Remove the duplicated `isActionSafeToShow` state-machine logic in [NativeEditStatus.tsx](../companion/src/components/NativeEditStatus.tsx), keeping only the `discardVersion` guard (matching [CompanionStatusDialog.tsx](../frontend/src/components/FileBrowser/CompanionStatusDialog.tsx)) and keeping unsafe-action suppression tested in [status_projection.rs](../companion/src-tauri/src/sync/status_projection.rs).

### 4. Anti-overengineering guardrails

Do **not** make these changes in Addendum 2:

- Do not rewrite working modules ([automatic.rs](../companion/src-tauri/src/sync/automatic.rs), [native_edit_client.rs](../companion/src-tauri/src/sync/native_edit_client.rs), [smb.py](../backend/app/storage/smb.py), or [native_edit_safety/](../companion/src-tauri/src/native_edit_safety)).
- Do not merge `ContentDigest` (`"sha256:..."`) with `NativeEditSha256` (raw hex), or merge the browser and local status DTOs across different trust boundaries.
- Do not build an async job queue or polling protocol for **Save as copy**.
- Do not add backend auth or contract response caching (already excluded in Addendum 1).
- Do not add new crash-recovery sub-protocols before completing real Windows and SMB host validation.

### 5. Execution order, effort, and risk

| Step | Scope | Effort and risk |
|---|---|---|
| 1. Backend cleanup and contract fixes | Bump `NATIVE_EDIT_MIN_COMPANION_VERSION` to `"4.0.0"`, add `attach_only` non-replacing grant check before `jti` consumption, remove per-chunk ASGI rejection, remove `NativeEditCapabilityResponse` and alias, share `create_native_edit_bootstrap_token`. | **Low effort, low risk.** Fast to implement and verify. |
| 2. Companion runtime fixes and design simplifications | `WorkingFileVersion` capture caching, `targets/` retention for unrevoked `Removed` journals + `recover_initial_open` active-lifecycle check + async revocation, `target_open_locks` + `attach_only` decoupling, bounded publication/receipt backoff, seal-before-oplock-finish + sealed-`.partial` promotion in `recover_pending_snapshot` + unsealed `partials/` cleanup (remove `reclaim_redundant_scratch`), `spawn_blocking` accounting with full `accounting_generation` invalidation and 60s retained-file idle refresh, `spawn_blocking` save dialog, startup `recovery_issues` logging and orphan snapshot accounting, `snapshot_path` export restriction, unified scoped bulk removal. | **Medium effort, medium risk.** Highest concurrency care needed around `target_open_locks` ordering and `accounting_generation` invalidation. |
| 3. Dead-code removal in Companion | Replace `delete_reconciled_snapshot` / unused classification structs, remove `WorkingCopyLocation::AdoptedLegacy` and `windows_volume_root`, trim unused `MigrationRecord` fields, clean dead `#[allow(dead_code)]` items, make `download_to_file` private, trim duplicated UI action checks in `NativeEditStatus.tsx`. | **Low–medium effort, low risk.** Net code reduction; clears obsolete dev-only journal variants. |
| 4. Streaming browser downloads, timeouts, and localization | Add `DownloadIntentTarget::NativeEditSnapshot` and `POST .../download-intent`, remove buffered Blob download, add full-budget `SAVE_AS_COPY_ACTION_TIMEOUT_MS` (700s) and per-action Axios timeouts + unknown-outcome timeout handling, surface startup `recovery_issues` in Companion UI/tray, localize `CompanionStatusDialog.tsx` by code, remove duplicate English confirmation copy, update 12 frontend locale catalogs and `4.0` docs if needed. | **Medium effort, low–medium risk.** Security care needed on `DownloadIntent` scope/export verification and SPA error isolation; repetitive i18n catalog work across 12 locales. |
| 5. Automated checks and Windows + SMB host testing | Run backend, Companion Rust (Linux + Windows cross-compile), frontend, Companion UI, and `validate-localization.mjs --release`, then execute the Windows host verification matrix. | **Medium effort (requires Windows host).** Required release gate before any further code changes. |

### Addendum 2 verification cases

Add or update automated tests for:

- Streaming `Download edited copy`: single-use 30-second `DownloadIntent` verifies origin pairing and exact `(session_id, snapshot_id)`, rejects snapshots moved to `pending_snapshot_cleanup` or belonging to `Removed` sessions without substituting a newer snapshot, streams with `Content-Disposition` using `original_name`, rejects reuse/expiry, and does not navigate the browser SPA on error.
- Action timeouts: `save_as_copy` uses the full-budget timeout (`700_000` ms) and surfaces an unknown-outcome message plus status refresh on timeout rather than blind retry.
- Capture stat caching: unchanged watching sessions with queued work skip repeated full-file hashing while same-length replacements, missing timestamps, watcher events, and periodic safety-net checks still trigger hashing.
- Deferred grant revocation and reopen-after-remove recovery: `remove_local_copy` and `discard_local_edits` persist `Removed` without network calls under `target_lock`, stay in `targets/` until revocation succeeds (surviving restart even with >256 archived sessions), and move to `archived/` once revoked. A restart with a `Removed { pending_grant_revocation: true }` journal in `targets/`, an `.opening` journal, and the renamed new working file on disk commits the new `Active` session instead of clearing `.opening`.
- Reopen concurrency and attach-only exchange: `open_uri` uses `attach_only = true` without waiting behind an active upload; when the grant is missing, revoked, or has a stale `user_token_version`, the backend returns `409 grant_replacement_required` without revoking any grant or burning `jti`, and `open_uri` falls back under `target_network_lock`. Concurrent first opens and `recover_editing_authorization` remain serialized by `target_open_lock`.
- Publication and receipt backoff: repeated transient failures, lock conflicts, and unknown receipts back off from 5s up to 300s, honor clamped `retry_after_ms`, and reset on progress or explicit retry.
- Startup recovery and capture crash recovery: corrupt journals and unreadable snapshot directories increment `recovery_issues` and surface in Companion local status and tray; orphan snapshots under corrupt journals count toward storage usage; a restart after sealing a `.partial` file and before rename promotes and commits the capture even when the working file is missing or changed; unsealed (writable) or wrong-size `.partial` files are safely removed on abort/startup.
- Async accounting interleaving and idle sibling refresh: concurrent `reserve_*`, `set_reservation_partial_filename`, `release_reservation`, and `commit_reservation` calls invalidate in-flight `spawn_blocking` accounting scans with zero double-counting; external sibling changes after session removal still refresh on the 60-second idle interval and on status open.
- Version gate and chunked streaming: `"4.0.0"` is accepted while `"3.0.22"` is rejected; ASGI chunks > 1 MiB stream cleanly with bounded memory and backpressure.
- Browser localization and scoped bulk removal: confirmation dialogs show no duplicated English copy, session reasons and bulk storage outcomes localize by code, and browser bulk removal never touches sessions outside its verified account/server scope.


