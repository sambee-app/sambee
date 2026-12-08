# Native Editing Background Sync Plan

Status: Proposal for review. The product decisions below are accepted. No implementation is included.

## Goal and scope

**Goal: Improve the user's save experience.** Let users save in their native app without a second Save action in Companion or a window that covers part of the editor. Show when changes are saved locally and when they are synced to SMB.

For SMB files, keep the current flow: Companion downloads a full working copy and opens that file in the user's native app. After the user saves, Companion attempts to sync the change in the background. Remove the always-on-top **Done Editing** window from the automatic path. Keep the existing manual flow for deployments that cannot use automatic sync safely.

Automatic sync is in scope only on Windows. Do not add CFAPI, a virtual drive, an SMB tunnel, or an app allowlist. The app opens an ordinary local file and needs no integration with Sambee. Local-drive editing already opens the real file and does not need a sync worker.

**Product contract:** Save writes to the local file. Companion syncs saved changes when it can capture them safely. If the app holds a handle that prevents capture, sync can wait until the user closes the document. Companion retries automatically; the user does not need to save again. **Synced to SMB** means the server confirmed a specific local version. Companion does not promise to upload every intermediate save. A filesystem event, a closed handle, and an unchanged hash do not prove that an arbitrary app has completed a multi-step save.

Companion models **watching the local copy** separately from whether a native app is open. A watched copy remains observable after a sync completes, after the app closes, and across Companion or Windows restarts. App exit, inactivity, a missing file handle, and a negative app-detection result do not stop watching.

For compatible automatic SMB mode, replace the current timed launch toast with a modal in the originating Sambee page. The modal reports the handoff and current sync state, blocks interaction with that page, and gives the user an explicit phase-appropriate action. It must not claim that a native app opened merely because Sambee dispatched a custom URI. Companion must confirm the target session and its durable state.

The modal owns only the originating page's interaction. It cannot own the native app or guarantee that the browser tab stays open. If the tab reloads or closes, Companion keeps the target session, and Sambee re-establishes the UI from Companion status. The modal is therefore a browser interaction boundary, not a persistence or data-safety boundary.

While Companion continuously owns the SMB edit lock, automatic save-back can use the last successful replacement without checking the SMB original before each save. A background save can therefore overwrite a change made by another client or restore a file that another client deleted. After Companion releases or loses the lock, it checks the current SMB file before it resumes uploading.

The working folder starts with only the selected file. App-created backups, Save As files, and other siblings such as lock files or temporary files stay local. Automatic sync applies only to the selected working path, including a replacement at that same path. A local rename, deletion, or Save As to a different path does not create, rename, or delete an SMB file. Only the explicit **Save as copy** recovery action creates a conflict copy on SMB. Remote backups and associated-file workflows are out of scope.

One verified account, server, connection, and canonical remote target has at most one automatic session, working-copy folder, worker, and watcher on one device. Reopen the same origin through Sambee by attaching to that session. Do not create another folder because an app, lock, operation token, or publication ID changed.

Companion retains the working copy at the same path across restarts. Users do not need to stop watching or remove a copy after each edit. A local storage budget controls creation of new SMB working copies. Users can manage retained copies and stop or resume watching in **Companion status**.

## Current code and reuse

| Area | Keep or change |
|---|---|
| [Native edit lifecycle](../companion/src-tauri/src/lib.rs) | Keep deep-link authorization, download, app picker, and native launch. For automatic sessions, persist the accepted handoff, report **Received → Preparing copy → Open requested → Attached**, register the folder watcher, and persist the baseline before launch. Replace the window-owned polling and heartbeat with persistent session-owned tasks. A target-session identity owns the local folder; a save, handoff, or server operation ID does not. |
| File transfers | Reuse the [Companion streaming download endpoint](../backend/app/api/companion.py#L883) and its SMB streamer. Follow the [Companion archive relay](../companion/src-tauri/src/server/handlers.rs#L4511) for file-backed HTTP request bodies and [chunked response reads](../companion/src-tauri/src/server/handlers.rs#L5452). Follow the [backend archive relay](../backend/app/api/archive_operations.py#L1648) for streaming request validation. Share small transfer helpers where the inputs and error rules match. Do not reuse the archive protocol or the legacy whole-file buffers. |
| [Working copy](../companion/src-tauri/src/sync/temp.rs) and [operation state](../companion/src-tauri/src/sync/operations.rs) | Keep one stable working directory per canonical target session and keep the existing visible file naming. Store recoverable automatic sessions in private, persistent per-user application data rather than relying on the OS temp directory. Keep journals, DPAPI-protected credentials, and immutable snapshots outside the folder visible to the editor. Leave legacy sidecars on the existing recovery path. |
| [Finish, conflict, and recovery commands](../companion/src-tauri/src/commands/open_file.rs) | Reuse user-facing recovery and authentication flows where applicable. Do not use the legacy finish command or [recycle helper](../companion/src-tauri/src/sync/recycle.rs) for automatic sessions. The finish command couples upload, lock release, and cleanup. The recycle helper can delete sibling files. |
| [Browser native-open handoff](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts), [launch feedback](../frontend/src/pages/FileBrowser.tsx), and [shared dialog shell](../frontend/src/components/Dialog/ResponsiveDialogShell.tsx) | Remove the timed `companionHintOpen` notification. Use one modal driven by confirmed Companion status for automatic mode. Add a correlation ID and acknowledgement contract to the current URI request. For deployments that do not support the automatic contract, show a bounded manual-flow notice before dispatch and preserve the legacy Companion lifecycle without claiming automatic watching. |
| [Companion API](../backend/app/api/companion.py), [localhost Companion API](../companion/src-tauri/src/server/mod.rs), and [SMB storage](../backend/app/storage/smb.py) | Keep the current upload endpoint for the manual flow. Add a separate, versioned automatic save and handoff contract. Store a bounded server-side handoff record so browser acknowledgement does not require local pairing. Let Companion update that record with operation-scoped authentication. Mirror the same logical state in the authenticated localhost activity response for paired browsers and the tray. Reuse the existing SMB rename-with-replacement operation; stage the candidate in a `.sambee` subfolder of the original file's parent folder. |

## Design

### 1. Start, identify, and watch a session

1. Negotiate server support, Companion acknowledgement support, and connection eligibility before launch. If automatic handoff is unavailable, show the manual-flow decision before dispatch. Check the storage budget before downloading a new working copy. Persist the selected mode. Do not switch a pending automatic session to the legacy upload endpoint after an error.
2. Keep the existing Sambee edit-session lock and scoped authorization. Stream the existing download response to a temporary file in bounded chunks and calculate its digest as it arrives. Check the byte count against the declared size when available. Do not expose a partial file to the editor. Only after the download completes, make the working copy durable and record its digest as the initial recovery baseline. Update the baseline only when Companion confirms that a specific snapshot reached SMB or is already present there. Do not fetch a remote revision for normal automatic save-back.
3. Before opening the app, persist the target-session identity, handoff ID, authorized remote target, and local baseline digest. Derive the stable identity from the verified account, normalized server origin, connection identity, and backend canonical path or file identity. Do not use the raw deep-link text, lock ID, operation ID, token, save ID, or handoff ID as the folder key.
4. Start one worker and one logical observer per canonical target session. A duplicate open in Companion must attach its new handoff to that session and reuse its working copy. Do not download or open a second copy of the same canonical target.
5. Watch the parent directory for changes involving the selected name. Reopen by path when an editor replaces the file. Coalesce bursts of events to limit work. Reconcile on startup, after observer failure or overflow, and periodically while the session is watching. A temporarily missing path stays pending; it does not mean that the remote file should be deleted.
6. Share bounded directory-observer resources where sessions have a common root. A large retained set must not create an unbounded number of OS handles, timers, workers, or immediate network tasks.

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

When a stopped session resumes watching, rescan and verify the retained working copy before starting sync. An explicit browser handoff for native editing may resume the same stopped session. It must not create another session or download another copy until Companion resolves the retained local state.

#### Confirmed clean state

Treat a retained working copy as **confirmed clean** only when all these conditions are true:

- The working-file digest matches the last content that Companion confirmed on SMB.
- No local save waits for protected capture.
- No immutable snapshot waits for upload.
- No publication result is uncertain.
- No local conflict needs a decision.

Confirmed clean means that Companion knows of no unsynced local disk change. It does not prove that a native app has no unsaved content in memory.

#### Reopen through Sambee

Treat an explicit native-edit reopen as an instruction to use the current SMB version unless the existing target session has dirty or uncertain local state.

1. Resolve the canonical target identity and attach to the existing session if one exists.
2. Fence new capture and publication work, and verify the current local state.
3. If the local copy is not confirmed clean, preserve it and run the normal capture or recovery flow. Do not overwrite it with a fresh SMB download. Continue with the same local path after the issue is resolved, or offer the defined recovery action.
4. If the local copy is confirmed clean, acquire or recover a lock for the same target, read the current SMB version, and compare it with the confirmed baseline.
5. If the current SMB content matches the baseline, open the retained local path.
6. If the current SMB content differs from the baseline, stream and verify it in a private candidate. Replace the existing local working-copy path, update the baseline to the new digest, and record a session generation that identifies this as a Companion-managed refresh.
7. Ignore the observer event for the managed refresh only when the path and file identity still match that refresh and its content still has the expected digest. Any later change must remain eligible for capture.
8. If the refresh or comparison completes with no pending publication, release the lock and keep the session watching. Use the normal shell open command for the same path. The OS and app decide whether to open, focus, or duplicate the document. Do not add an app-specific integration or promise which in-memory document becomes visible.
9. If SMB is missing, unreadable, or cannot be verified, keep the local copy and enter **Needs attention**. Do not call a stale local open current. Follow the existing missing-file, download, and recovery actions.
10. If the filesystem rejects local replacement, keep the old local copy and report that the document must be closed before retry. Do not silently open stale content and call it current.

### 2. Capture and queue a local version

- Treat change notifications and a quiet period as reasons to try a read, not as evidence of a complete save. On Windows, prototype a short read that denies concurrent data writes and yields to a foreground app through an appropriate oplock. Verify actual sharing, mapped-write, replacement, and oplock-break behavior. Do not use a share-all read with only a timer as the fallback.
- Open the expected regular file without following redirects such as symlinks or junctions. Ensure that the file is in the private workspace. Reserve snapshot space as described in Section 5. Read by handle in bounded chunks into a private staging file and calculate the digest during the copy. Discard the candidate if protection breaks during capture, a read fails, or the selected name no longer refers to the same file. Release the handle before any network call. An empty file is valid if it passes the same rules as any other capture.
- If a writable handle prevents capture, keep the local copy, show **Waiting for the app**, and retry with bounded backoff. Do not terminate the app or force a handle closed. If the state persists, tell the user that closing the document can let sync continue.
- After successful capture, make the snapshot durable before marking it ready. Record the session, save ID, capture generation, content digest, and staging location. Use atomic journal updates and define startup recovery for a snapshot created before its journal entry. Skip a capture whose digest matches the last confirmed content when no earlier save is unresolved.
- Upload only immutable snapshots. Keep at most one save in flight per target. A newer verified capture can replace an older one that was never sent. It cannot replace an in-flight save or one with an unknown result. A new local edit during upload keeps the session pending even if the earlier save succeeds.
- Remove private snapshots as soon as the durable journal shows that no upload or recovery action needs them. For example, remove a confirmed snapshot after recording confirmation or a never-sent snapshot after recording its durable replacement. Finish interrupted cleanup on startup. Keep the only recoverable copy of an unresolved edit.

### 3. Publish and reconcile on the server

- Use the operation's authenticated target. Recheck user access, write permission, Sambee edit-session lock ownership, and capability at publication. Accept a save ID and content digest. Validate the received content and reject reuse of a save ID with different request data. Confirm the save ID and digest on success.
- Stream each immutable snapshot from disk as an HTTP request body, including for **Save as copy**. On the backend, consume the request incrementally and write it to the SMB candidate without collecting the entire body. Count and hash the bytes as they pass through. Reject a short, oversized, or digest-mismatched stream and do not publish its candidate. Apply backpressure and bound concurrent automatic transfers on Companion and the server so memory use does not scale with file size or the number of open sessions. Use the same bounded I/O for digest checks and recovery downloads. Keep the legacy edit flow unchanged.
- Write the complete snapshot to a uniquely named candidate in a `.sambee` subfolder of the original file's parent folder. For example, stage `docs/report.docx` in `docs/.sambee/`. Access to that folder is a deployment responsibility. Do not add special ACL or metadata preservation; the resulting file can have different permissions or metadata from the original.
- Verify the complete candidate, then call `smbclient.replace` to rename it over the original in one operation. The rename consumes the candidate on success. On confirmed failure, keep the local edit, report the error, and clean up the abandoned candidate. Do not fall back to truncating the original. Normal publication does not hold an exclusive SMB handle on the original, check its revision, or coordinate with other writers.
- After the server confirms a publication, record the confirmed save and baseline before cleanup. If no newer local capture is pending or in progress, remove the superseded snapshot and release the SMB edit lock. Keep the target session in **Watching**, not in a terminal edit state.
- For a missing original during lock recovery or an explicit **Save as copy** action, publish the verified candidate with a create-only rename instead of replacement. For **Save as copy**, use a dedicated operation that checks current permission to create a file in the original's parent folder and chooses a unique sibling name, such as `report (conflict copy).docx`. Never overwrite the original or an existing sibling. Do not reuse the legacy conflict-copy upload, which is scoped to the original path.
- Record a durable save intent for the exact destination, including the selected sibling name for **Save as copy**. Retain the result for at least the client's supported recovery window. SMB publication and the server receipt are not one transaction. If a timeout or crash leaves the result unknown, keep the snapshot and look up the save ID before cleanup, retry, or another publication to the original.
- Distinguish retryable transport errors from access revoked, lock lost, sign-in required, and unknown publication. Retry with backoff only when safe under the save protocol. A recovered lock does not authorize publication until the recovery check below succeeds.

#### Recover an uncertain publication

1. Look up the save ID. Use a recorded success without reading the SMB file. Handle a confirmed failure under the normal error rules. If the original SMB operation may still finish, wait and check its status with backoff. Do not verify the destination or start another upload while that operation may still change it.
2. If there is no conclusive receipt and the operation can no longer change the destination, make at most one automatic destination check per save ID. Record the attempt in the durable save state so that restart does not repeat it. Compare the file size with the snapshot first. If the sizes match, reuse the lock recovery digest check: stream the destination once with a timeout. If the check verifies the intended digest, record **content confirmed**. This confirms that the intended bytes are on SMB, not who wrote them. Leave any newer local changes pending.
3. If the destination is missing, differs, or cannot be verified within the timeout, pause uploads to the original and keep the snapshot. Offer **Check publication status** to repeat the lookup and, when safe, the same read-only verification. Offer **Download edited copy** when the user can access the snapshot. Do not replay an uncertain replacement, even if the destination is missing.

### 4. Acquire, recover, and release the edit lock

Follow [PR #530](https://github.com/sambee-app/sambee/pull/530) and the [browser editor's recovery pattern](../website/content/docs/3.0/user-guide/view-and-edit-files/file-locking-and-conflict-resolution/index.md): preserve the draft, try once to reacquire the lock, and check the current file before using the draft. Unlike the browser editor, Companion resumes background upload without another Save click when the check passes.

1. Treat a watched local copy and a live SMB lock as separate resources. Keep the current heartbeat interval, lock timeout, and operation token lifetime while Companion owns a lock. Heartbeat only for work that needs the lock: initial open, capture that is ready to publish, publication, lock recovery, or a clean-session remote refresh.
2. After the initial download and shell open finish with no local change, release the lock and keep the session **Watching**. Also release it after a publication reaches **confirmed clean**. Return the sync phase to **Idle** without stopping observation. Do not require a lock merely because the local copy is retained or the native app may still be open.
3. When a later local save is captured, reacquire a lock for the same canonical target before publication. Resolve any uncertain publication first, then reconcile the current SMB digest against the pending snapshot and the last confirmed baseline.
4. If Companion cannot reach Sambee, keep the working copy and queued snapshots. Retry on reconnect with backoff. If an existing lock and authorization are still valid, continue normally.
5. If the server reports lock loss, persist that uploads are paused and make one automatic recovery attempt for that interruption. Use a dedicated endpoint that accepts a still-valid operation token scoped to the same user and target, checks current write access, and acquires a new lock only if no other session holds one. Return fresh lock credentials. Do not accept an expired token or take over another session's lock. Persist the new credentials for the existing working copy without clearing the pause. A restart during recovery must not bypass verification.
6. If another session holds the lock, keep the copy and offer **Retry sync**. If the token expired, offer **Resume editing session** in Sambee. Bind a fresh browser handoff to the same verified user, server, and canonical target, then attach it to the existing session and run the same recovery check. If a browser request refers to a watched session, direct the user to its existing copy instead of acquiring a second lock or downloading a second copy. If write access was revoked, keep the local copy available for export and do not upload it.
7. After acquiring a new lock, apply the uncertain-publication rules in Section 3 before sending another save. If publication remains uncertain, keep uploads paused. Otherwise, read and hash the current SMB file under the recovered Sambee lock. Use the content digest, not modification time. Reconcile against the specific pending snapshot and the last confirmed baseline:

   | Current SMB content | Action |
   |---|---|
   | Matches the pending snapshot | Do not upload that snapshot again. Record its content as confirmed and leave any newer local changes pending. |
   | Matches the recovery baseline | Resume automatic upload of the pending edit. |
   | SMB confirms the original is missing and its parent folder still exists | Publish the pending snapshot at the original path with a create-only rename. If another client creates the file first, recheck its content before taking further action. Never overwrite it through the missing-file path. Do not recreate a missing parent folder. |
   | Differs from both | Pause uploads to the original and keep the local edit. Offer **Download edited copy** and, if the user can create a sibling, **Save as copy**. Show where the sibling was saved. Do not silently resume syncing to the original or redirect future saves to the sibling. Keep any newer local changes pending. |
   | Cannot be verified | Pause and explain why. An access error, timeout, or ambiguous response is not proof that the original is missing. |

This comparison detects changes visible at recovery time. Every save that follows a deliberate release, expiry, restart, or reported lock loss must run it. It does not prevent a direct SMB client from writing between the check and replacement. A short continuous lock may still permit the normal save path to use the last successful replacement without another remote revision check.

### 5. Status, recovery, and storage

#### Browser handoff and native-edit modal

Replace the current timed “If nothing happened…” launch notification with a stateful modal in the browser page that started the native-open request. The modal is part of automatic mode. It opens while the target session is being prepared and remains the default interaction gate through attachment. After attachment, the user can stop watching or explicitly keep watching and return to normal page use.

Do not make the modal the session store or source of truth. Companion owns the durable target session. The modal queries and acts on Companion's authenticated state.

##### Correlated handoff contract

Give every native-open attempt one opaque, non-secret `handoff_id`. Keep handoff attempts separate from durable target-session records.

The versioned URI response contains at least:

- A signed `sambee://` URI.
- The handoff ID embedded in the signed request.
- A one-use handoff-acceptance capability carried only inside the signed URI.
- The selected mode: automatic or legacy manual.
- A non-secret canonical target ID when available.
- An expiry time.

Store the handoff ID, server/account scope, canonical target identity, and request start time in page-tab session storage before dispatching the custom URI. Do not store the URI token, operation token, lock capability, local path, or other secret in session storage. Treat URI expiry as the deadline for Companion to accept the deep link, not as the lifetime of an attached target session.

The Sambee backend creates a bounded handoff-attempt record when it issues the signed URI. The record binds the handoff ID to the verified user, normalized server origin, connection, and canonical target. It starts in **Awaiting Companion**.

Companion redeems the one-use acceptance capability through the backend when it accepts the deep link. The backend atomically selects one winner between acceptance and cancellation. It records **Received** only if the acceptance transition wins. It then returns or creates the canonical target-session record and issues a separate target-session control capability to Companion. The browser never receives that control capability.

Make acceptance idempotent for response-loss recovery. Bind the first redemption to a Companion installation proof and a per-request idempotency nonce. A retry with the same handoff, proof, and nonce returns the same target-session ID and reissues only the still-valid control capability; it does not accept the handoff twice or create another local copy. Reject a retry from another installation, account, or target. If Companion crashes and loses the proof before it can persist the capability, do not auto-authorize an unverifiable retry. Keep the local state, show **Needs attention**, and use a fresh authenticated browser handoff to recover the same target session.

Keep the target-session record while the stable target session exists. Keep each handoff attempt only for its pending or terminal recovery window. After attachment, retain the handoff-to-target association for that window so the browser can resolve the originating attempt, then allow attempt records to expire without deleting the target session. Bound stored attempts per user and target, and deduplicate repeated status snapshots instead of keeping one full state history per launch.

Expose display-safe handoff and target-session data through a Sambee backend handoff endpoint authenticated by the current browser session:

| Field | Meaning |
|---|---|
| Handoff ID | Correlates the browser request with the Companion attempt. |
| Handoff phase | Shows Companion's current handoff progress or terminal result. |
| Target-session ID | Identifies the existing or newly attached automatic session. |
| Observation state | Reports **Watching** or **Not watching**. |
| Sync phase | Reports **Idle**, **Capturing**, **Publishing**, or **Needs attention**. |
| Display metadata | Provides the file name, selected app name, and last confirmed sync time when available. |
| Reason code and actions | Provides a specific failure reason and the commands that are safe now. |

The Companion-scoped target-session control capability authorizes status updates and command claims for one canonical target session. It is separate from the short URI token, SMB edit lock, and server operation token. Store it in DPAPI-protected Companion state, renew or reissue it under authenticated recovery, and revoke it when the target session is removed, access is revoked, the verified account changes, or rotation is required. A handoff ID, browser pairing change, or visible browser value must not grant or revoke this authority by itself.

The browser reads handoff and target-session state through normal Sambee authentication, so the automatic modal and acknowledgement flow do not require Companion pairing. A paired browser may also receive the same logical state through the localhost activity response for faster refresh and broader Companion status.

Assign each accepted handoff update, target-state update, and command a monotonically increasing revision. Reject stale state, stale replay, and duplicate command execution. A poll returns the last update time so the browser can distinguish current activity from a lost Companion connection. Publish state on every phase transition and at a bounded heartbeat interval while a target session has a live server-backed handoff projection. This status heartbeat reports lifecycle only; it does not renew or prove ownership of an SMB edit lock.

Status publication failure must not discard a local copy, snapshot, or confirmed save. Keep the durable Companion state and retry telemetry with backoff. Mark a handoff update as stale when no current acknowledgement arrives; never convert stale data into **Failed**, **Cancelled**, or **Not watching**.

Do not return the local path, local directory, URI token, credential, operation token, lock capability, process ID, or executable path. Scope lookup and update to the verified Sambee account, server, handoff ID, and target.

##### Handoff state

Keep handoff state separate from observation state and sync phase.

| Handoff phase | Meaning |
|---|---|
| **Preparing request** | Sambee is requesting and validating the signed URI response. |
| **Awaiting Companion** | Sambee dispatched the URI, but Companion has not acknowledged it. |
| **Received** | Companion accepted the deep link and persisted the handoff ID. |
| **Preparing copy** | Companion is downloading and verifying the stable local working copy. |
| **Waiting for action** | Companion needs app selection, sign-in, or another local decision before it can request the native open. |
| **Open requested** | Companion asked the OS to open the path. This does not prove which app window opened. |
| **Attached** | Companion confirmed the target session, its baseline, its observer, and its requested open. |
| **Failed** | Companion confirmed a specific terminal failure and that no target session continues. A failure with retained local or recovery state uses **Needs attention**. |
| **Cancellation requested** | Sambee or Companion is processing a cancellation request. |
| **Cancelled** | Companion confirmed that no target session from this handoff continues. |
| **Unknown** | No conclusive acknowledgement arrived. Companion may still receive or process the URI. |

After **Attached**, show the durable observation and sync state. A shell open that returns is only an **Open requested** result. Do not translate it to “the native app opened successfully.”

##### Modal behavior

Use [ResponsiveDialogShell](../frontend/src/components/Dialog/ResponsiveDialogShell.tsx) for the handoff modal. This is a short workflow and decision dialog, not a form and not a persistent Companion window.

The modal must:

- Block pointer and keyboard interaction with the originating Sambee page while open.
- Block route changes, page-level shortcuts, and internal pane-tab actions while open.
- Contain and restore focus, expose a linked title and description, and use normal alert or status semantics.
- Ignore backdrop close and silent Escape close while a handoff or stop-watching action is pending.
- Disable Escape as a silent dismissal while a target session is attached and watching.
- Keep a visible action that can safely resolve the current state or explicitly return to Sambee without claiming that a pending operation succeeded.
- Restore the normal page after Companion confirms **Cancelled**, **Failed with no session**, or **Not watching**; after the user chooses **Keep watching and return**; or after the user explicitly chooses **Return to Sambee anyway** from an unconfirmed state.

Do not render a top-right close button. Do not let modal close state represent session stop state.

The originating browser tab may still be closed through browser UI, reloaded, or crashed. A `beforeunload` handler may warn while the modal is active, but it is warning-only. The modal and the browser tab are not required for Companion persistence or recovery.

Other browser tabs remain outside this modal. They must use the same canonical target identity and authenticated status rules if they find the session.

##### Modal feedback and actions

Use state-specific text instead of a success-shaped launch notice.

| Handoff or session state | Display |
|---|---|
| **Preparing request** or **Awaiting Companion** | **Opening with Sambee Companion.** Waiting for Companion to confirm that it received the request. The file is not confirmed open yet. |
| **Received** or **Preparing copy** | **Companion received the request.** Companion is preparing the local copy. |
| **Waiting for action** | Name the required Companion action, such as **Choose an app** or **Sign in to Companion**. Keep the source page modal and say that the file is not open yet. |
| **Open requested** | **Companion requested the native app.** Sambee is waiting for the watching session to attach. |
| **Attached · Watching · Idle** | **Native editing session active.** Companion is watching the local copy for saved changes and has asked the OS to open it. Sambee cannot determine whether the app window is open or has unsaved changes. |
| **Watching · Capturing or Publishing** | Show **Saved locally**, **Syncing to SMB**, or the specific confirmed version state. |
| **Needs attention** | Name the cause, say whether the local edit is kept, and show only safe recovery actions. |
| **Failed** | Name the specific failure and offer **Retry opening**, **Check setup**, or **Return to Sambee** as applicable. |
| **Unknown** | State that Companion acknowledgement is missing and that it may still process or open the request. Do not call the launch failed or cancelled. |

The attached state shows a separate display-safe file name and app name when Companion supplied them. It also offers **Keep watching and return** and **Stop watching and return to Sambee**. Do not interpolate unverified local paths into the dialog.

While a state transition is pending, keep a primary progress label and retain the action that can resolve or abandon only the browser wait. Do not move focus to a progress notice.

##### Cancel and stop rules

Use a phase-specific action. Do not use one generic **Cancel** action for all phases.

1. **Before URI dispatch:** Use **Cancel opening**. Cancel the pending browser request and close the modal.
2. **After dispatch and before Companion acknowledgement:** Post a cancellation request to the bounded handoff-attempt record. The backend uses an atomic claim transition to choose one winner between Companion acceptance and browser cancellation. If cancellation wins, Companion cannot redeem the one-use acceptance capability or start local work. Use **Cancellation requested** until Companion answers. If Companion does not answer, offer **Return to Sambee anyway** and explicitly say that Companion may still open the file. Do not report **Cancelled** from missing status. Store that the user abandoned this tab's wait; a later acknowledgement must appear in Companion status, not unexpectedly reopen the modal over current browser work.
3. **After acceptance but before attachment:** Acceptance has won, so the cancellation request becomes a stop-before-open command for the target session. Stop any session or download work that has not committed editable local state. If the OS open already ran or a durable copy or unresolved state exists, preserve it, publish **Needs attention** or **Watching**, and use the target-session stop command. Do not report that cancellation prevented the open.
4. **After Attached · Watching:** Offer two explicit choices:
   - **Keep watching and return:** Dismiss this tab's modal without changing the target session. Continue to show the session in Companion status.
   - **Stop watching and return:** Confirm that the local copy and unresolved recovery data remain, that later native-app saves stay local, and that stopping does not close the native app. Wait for Companion to confirm **Not watching**.
5. **From Needs attention:** Offer the safe recovery action, **Keep watching and return**, and **Stop watching** when stopping can preserve the required local state. Do not turn stop into discard or removal.
6. **While a stop result is unknown:** Keep the command state visible. The user may explicitly choose **Return while stop result is pending**. Do not claim that watching stopped. Continue to show the latest or unknown result in Companion status.
7. **After Not watching:** Close the modal only after Companion confirms the persisted transition. The normal Companion status UI remains available for **Resume watching**.

Stopping watching must use the same command semantics, serialization, and reason/action rules as Companion tray and Companion status. Before attachment, an unpaired browser posts cancellation to the handoff-attempt record. After attachment, it posts a stop command to the durable target-session record, which Companion claims with its target-session control capability during handoff processing or a regular status heartbeat. A paired browser may send the same logical command directly to the localhost API. The command fences new capture and publication work, preserves in-flight or uncertain state, persists **Not watching**, and writes an acknowledgement. The modal stays open if the command fails or remains unknown unless the user explicitly chooses **Return while stop result is pending**.

Add authenticated, idempotent server-side handoff-cancel and target-session-stop commands. Cancellation validates the browser account, server, target, and acceptance token expiry. A target-session stop validates the browser account and the durable target-session identity. Both commands use monotonic revisions and compare-and-set state transitions. A cancellation before target attachment may stop preparation and clean up only uncommitted work. After attachment, the stop command cannot claim success until Companion persists the observation-state transition. Do not require localhost pairing to submit or read either command.

##### Reload, close, and duplicate-open recovery

Store the handoff ID in tab-scoped session storage before URI dispatch. Add the target-session ID after Companion attaches. On page reload, restore the modal from those IDs, then query the Sambee backend handoff or target-session record and the localhost feed when available. Do not restore a modal whose wait the user explicitly abandoned or whose user chose **Keep watching and return**. Dismissing the modal does not dismiss the target session; the toolbar and status dialog continue to show it. A later explicit Sambee reopen creates a new handoff and may show a new modal. Discard restored state if it belongs to another account, server, or target, or if the backend reports a terminal expired or removed target session. Do not discard an attached **Watching** session only because the original URI or handoff-attempt record expired.

If the stored handoff has no result but a target-session ID is available, query the target-session record directly. If neither record is available, show **Unknown** for the bounded retry window. Do not infer cancellation or failure.

If another Sambee tab opens the same canonical target, Companion attaches the new handoff to the existing target session. Each tab may render its own modal, but both must act on the same target-session ID and must not start a second worker, watcher, lock, or local copy.

If Companion stops watching, removes the target session, or reports a terminal handoff failure, all matching modals update from the same status response.

##### Compatibility and toast removal

Require handoff acknowledgement and activity reporting as automatic-mode capabilities. Expose only non-sensitive capability metadata through Companion's public health response, including the supported native-edit handoff contract version. An unpaired browser must be able to detect an older Companion before dispatch without receiving target or credential data. Use the stateful modal for compatible automatic mode.

For an incompatible deployment, keep the existing Companion manual lifecycle but replace the launch toast with a bounded preflight dialog. State that automatic watching is unavailable, offer **Continue with manual editing** and **Cancel opening**, then dispatch the legacy URI only after an explicit choice. Close the preflight after dispatch and leave completion, upload, and finish feedback to Companion's manual flow. Never present the manual flow as an automatically watched session or imply that Sambee can track it through the automatic modal.

Remove the `companionHintOpen` notification and `companionLaunchHint` localization entry. Do not replace them with another toast whose success depends only on `window.location.href`.

#### Companion status in the file browser

Add an icon-only **Companion status** button immediately to the left of **System health** in the [desktop toolbar](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx). Show it only on desktop platforms for which Sambee ships Companion, whether or not System health is visible. Pairing enables the full localhost status and local-management feed. It is not a new requirement for SMB handoff acknowledgement or the native-edit modal because that path uses the Sambee backend handoff record.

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

The button opens the **Companion status** dialog, modeled on the [System health dialog](../frontend/src/components/HealthMonitoring/SystemHealthDialog.tsx). This is the persistent place to resolve retained native-editing issues outside an active handoff modal. Use the shared dialog shell and restore focus to the toolbar button on close. Show:

- The current connection and sync status, with a specific reason if attention is needed or status is unavailable.
- Watched target sessions and a bounded list of recent ones. Show the file name, its current state, and when that state last changed. Examples: **Watching**, **Waiting to sync**, **Syncing**, **Sync complete**, **Needs attention**, and **Not watching**. A watched session can show that its last save completed without implying that the app closed. Show **Sync complete** only for confirmed content with no newer local change pending.
- Per-session **Stop watching** and **Resume watching** actions. Stopping preserves the local copy and any unresolved recovery state but tells Companion to ignore later file changes. Resuming scans and verifies the retained copy before sync.
- For each issue, say what happened, whether the edit is safe locally, and what the user can do or why they should wait. Link to [Settings > Local Drives](../frontend/src/pages/LocalDrivesSettings.tsx) for setup, pairing, connection, or update issues without duplicating those controls.

Reuse [Companion detection and pairing](../frontend/src/hooks/useCompanion.ts) and keep one logical status model. The handoff modal reads the Sambee backend handoff or target-session record for every user, then enriches it from the authenticated localhost activity response when pairing is available. The toolbar and status dialog use the localhost response for full retained-session and storage status. Companion's tray and localhost response use the same durable state as backend acknowledgements. Merge backend and localhost values by target-session ID and revision; a stale or contradictory source cannot replace newer state. Limit handoff IDs, file names, and activity to the verified current Sambee server and signed-in account; an origin pairing alone does not establish account identity. Do not return local working paths, URI tokens, credentials, or process details. Refresh on window focus and poll while the browser and handoff modal or status UI is visible. If activity is stale, or the account or target scope changes, do not show it as current.

#### Issue help and recovery actions

| Issue | Help in the Sambee dialog |
|---|---|
| Companion not set up or incompatible | Give the specific reason and link to **Settings > Local Drives**. If Companion has not acknowledged the handoff, show **Unknown** without claiming that it is stopped. |
| Pairing lost or localhost access blocked | Explain that the full Companion status feed is unavailable. Keep handoff acknowledgement from the Sambee backend available so an unpaired automatic native-edit handoff can still continue. Do not treat pairing loss as a failure of the handoff by itself. |
| No Companion acknowledgement | Show **Unknown**. Say that Sambee dispatched the request but cannot confirm whether Companion received it. Offer **Check again**, a new handoff attempt, or **Return to Sambee anyway** with the warning that Companion may still open the file. |
| App picker or native open cancelled | Show the confirmed reason in the modal. Offer **Try again** only when a new launch is safe. Do not claim that an automatic session started. |
| Cancellation is unconfirmed | Keep the modal in **Cancellation requested** or **Unknown**. Do not report success, discard state, or stop protecting the origin tab until Companion confirms the result or the user explicitly returns anyway. |
| Editor is holding the working file open | Show **Saved locally · waiting for the app** when the working copy is available. Explain that sync retries and that closing the document can help. Do not offer a retry that cannot make progress. |
| Sambee or SMB is temporarily unavailable | Identify the failing connection when known. Tell the user if Companion will retry. Offer **Retry sync** only when a retry is useful and safe. |
| Edit lock lost or authorization expired | Show that automatic lock recovery is checking whether sync can resume. If another session holds the lock, offer **Retry sync** after it ends. If authorization expired, offer **Resume editing session** for the same working copy. |
| Saved session credentials are unavailable | Explain that Companion paused sync and kept the local edit. Offer **Resume editing session** to authorize the same working copy. Do not start a second session. |
| User wants to stop future background saves | Offer **Stop watching**. Explain that Companion keeps the local copy and any unresolved recovery state but ignores later file changes. A later **Resume watching** action rescans the copy before sync. |
| SMB original missing or changed after lock loss | Show progress if Companion is restoring a confirmed-missing original. If the file changed, explain that the local edit was kept and the original was not overwritten. Offer **Download edited copy** and **Save as copy** as described in lock recovery. If creating a sibling is not permitted, keep download available. |
| Write access revoked | Explain that retry cannot help. Direct the user to the administrator for SMB write access. Offer **Download edited copy** if the user's access to the local snapshot can still be verified. |
| Upload failed or publication is uncertain | Report the cause when known. Offer **Retry sync** only for a confirmed retryable failure. For an uncertain result, explain that the local edit was kept and offer **Check publication status** and **Download edited copy** when available. The status check looks up the existing save and can verify the destination. It does not send another upload. |
| Not enough space for a new SMB working copy | Say whether the storage budget or actual free space prevented the open. Link to storage management in **Companion status**. Do not ask the user to end an edit that can still sync. |
| Local disk or working copy needs attention | Explain the next step, such as freeing disk space or locating the copy. Do not say that the edit is safe if Companion cannot verify it. Send the user to Companion only if the browser cannot reach it or cannot perform the required local action. |

Companion owns recovery and handoff decisions. Include the handoff state, watching state, reason code, and available actions for each attempt or target session in the backend mirror and, when paired, the localhost status response. The handoff modal, Companion status dialog, and Companion tray use the same state machine and safety rules. Scope each browser action to the verified account, server, handoff, and target session; never accept an arbitrary local path. **Download edited copy** streams an authorized, already captured snapshot through the browser without writing to SMB. If no safe snapshot is available, explain why and direct the user to the existing Companion recovery view when it can help.

Keep the toolbar icon and status dialog as the persistent notice after the handoff modal closes. Add a tray action that opens Companion's recovery view with unresolved issues and available actions, including after startup with no window open. Build the modal, status dialog, and tray view from current session state, not from a one-time browser event. They must work when the browser is closed, unpaired, or unable to show status. A one-time Companion notice can call attention to an issue, but a toast must not represent a successful native open. Do not notify on every save or duplicate alerts.

#### Credential storage and quit

- Protect the operation token, lock capability, target-session control capability, and any retained handoff-acceptance context with Windows DPAPI in current-user scope before writing or updating persistent automatic session state. Do not write plaintext on failure or include secrets in logs or status responses. Reissue or revoke the target-session capability through authenticated recovery without changing the stable target-session ID. If Companion cannot protect or recover the credentials, keep existing local edits, pause sync, and use **Resume editing session** to obtain fresh authorization. Run the lock recovery check before resuming uploads. Keep legacy sidecars on the existing manual recovery path. Do not copy their plaintext credentials into persistent automatic session state.
- Route tray **Quit** through coordinated shutdown instead of exiting immediately. Stop accepting new target sessions and starting new captures or uploads. Allow in-flight work a bounded time to settle. Preserve working copies, durable snapshots, save IDs, accepted handoff records, and the persisted **Watching** or **Not watching** state. Record any conclusive results before exit. If a publication result is still unknown at the deadline, retain its durable save state and apply the receipt-first recovery rules on restart. Do not delete its snapshot or release its lock while publication may still be running. Do not wait indefinitely for SMB. Restart restores observation only for sessions that were watching before shutdown. It also keeps the handoff result available until its recovery expiry so a reloaded browser can find the target session.

#### Retention and storage budget

- Restore **Watching** sessions at the same paths and rescan their working copies after a Companion or Windows restart. Restore **Not watching** sessions in storage inventory without starting their observer. This lets a native app reopen the same path without creating a second target session. Apply Section 4 if a watched session's lock or authorization expired. Leave the local copy available while recovery is paused. Keep lock renewal separate from observation, upload, and the tray. Retaining or watching a copy does not require holding the SMB lock for the lifetime of the copy. Run the recovery check before uploading after a lock is released or expires.
- Use one configurable local storage budget for automatic SMB working copies and their snapshots. Count retained working files, their siblings, private snapshots, partial files, and outstanding reservations without counting the same bytes twice. Before a download or capture writes to disk, reserve space from the same budget and check actual free space on the volume. Enforce the reservation during streaming and stop if more space is needed but cannot be reserved. Account for both the old and new snapshot until the replacement is durable. Release unused space when a transfer or capture completes or fails. The budget is not a hard cap on disk use: an editor can grow a working file or create siblings outside Companion's control.
- If a new working copy will not fit, block creation of the new copy and link to storage management in the initial automatic-sync rollout. Do not stop watching or remove an existing confirmed-clean copy only to admit a new copy. The budget does not block reopening an existing working copy, local-drive editing, or the legacy edit flow. Allow upload and recovery from existing snapshots without a new snapshot reservation. If a new snapshot cannot fit, defer capture, keep the working copy and all unresolved snapshots, and report whether the budget or free disk space is the limit. Retry capture when space is available. Do not remove unresolved snapshots to free space.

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
| 1. Windows and SMB prototype | Test protected capture with ordinary NTFS files and representative Windows editors. Record which apps sync while the document remains open and which need the document to close. Both outcomes are acceptable. Verify sync progress without a second Save after a blocked handle is released. Verify atomic replacement from the `.sambee` subfolder on Windows SMB and Samba, including a failed replacement. Prototype the local working-path refresh and shell-open sequence for a confirmed-clean reopen. Prototype a correlated deep-link acknowledgement with Companion and a browser modal that distinguishes dispatch from receipt. | 1–2 engineer-weeks. High uncertainty. |
| 2. Target, save, handoff, and lock contract | Add version negotiation, a public handoff-capability signal, stable canonical-target identity, one-folder reuse, streamed uploads to SMB staging, staged replacement, create-only publication for missing files and conflict copies, save IDs, result lookup, handoff IDs, one-use handoff acceptance, renewable target-session control, bounded handoff-attempt state, durable target-session state, Companion status updates, idempotent cancellation control, and recovery of uncertain writes. Add deliberate lock release after a clean publication, scoped reacquisition, remote reconciliation, and a way to attach fresh browser authorization to the same target session. Make handoff acknowledgement work without browser-to-Companion pairing. Fault tests pass at upload, verification, publication, receipt, release, reacquisition, handoff acknowledgement, and cancellation boundaries. | 2–4 engineer-weeks for publication. Estimate the additional target identity, lock, handoff, command queue, capability lifecycle, and browser-contract work after the prototype. |
| 3. Windows worker and recovery | Add streamed transfers, storage reservations, persistent **Watching** and **Not watching** states, bounded observation, protected capture, durable queue, DPAPI credential storage, coordinated quit, and tray recovery. Add backend handoff update and command polling, the authenticated localhost activity mirror, desktop icon, browser recovery, handoff modal, and storage management. Remove the old timed launch toast. Add **Stop watching**, **Resume watching**, stable reopen, managed local-refresh suppression, handoff restoration, and stale-response fencing. Verify the SMB digest after lock recovery before resuming the queue. Reuse the current picker and manual path. | 3–5 engineer-weeks for the worker and recovery; estimate browser handoff, modal, status, recovery actions, localization, and storage management separately. High capture, lifecycle, and browser-contract risk. |
| 4. Limited rollout | Start automatic sync off by default. Enable only on Windows and eligible SMB deployments. Keep automatic cleanup off. Verify mixed client/server versions, rollback with pending edits, long-lived watching, and usable support diagnostics. Document the watching state, retention policy, storage budget, explicit stop action, and cleanup trade-off in the release guides. | 1–2 engineer-weeks. Medium rollout risk. |

These are rough estimates, not delivery dates. The main uncertainties are when Companion can capture a local save, how it can recover when SMB does not confirm a replacement, how to keep watching bounded across many retained sessions, and how reliably the browser can correlate a custom-URI dispatch with Companion acknowledgement. Native editing on other operating systems is unchanged.

### Verification before enabling automatic mode

- **Windows capture:** Use a native test harness for in-place writes, a deliberate pause mid-write, a writable handle held across multiple saves, mapped writes, deliberate empty saves, a rename-over replacement, and a writer that opens during capture. A blocked or interrupted capture must not publish. Test Microsoft Office, LibreOffice, and representative PDF or image editors as coverage, not as an allowlist. If a handle prevents capture, verify that Companion shows **Waiting for the app** and syncs the latest safely captured version after the handle is released without another Save.
- **Handoff capability and acknowledgement:** Verify the public capability/version response for a compatible and older Companion without pairing. Dispatch a URI and verify backend-mediated Companion acknowledgement, a listener that starts late, a missing listener, pairing loss during handoff, duplicate dispatch, stale handoff expiry, record retention limits, target-session capability renewal and revocation, and a late acknowledgement after the browser stopped waiting. Drop the acceptance response after backend commit but before Companion persistence, then retry with the same Companion proof and idempotency nonce. Verify no duplicate target or folder. Test a crash that loses the proof and verify that only a fresh authenticated handoff can recover it. Verify that **Awaiting Companion** never becomes **Attached**, **Failed**, or **Cancelled** without a conclusive Companion result. Verify that a shell open result does not claim the native app is open. Verify that an abandoned or dismissed wait does not reopen the modal; the later session appears only in Companion status.
- **Handoff cancellation:** Cancel before dispatch, after dispatch before receipt, during local-copy preparation, during app-picker display, after an OS open request, and after target-session attachment. Race acceptance against cancellation and verify one atomic winner. Verify that each action reports **Cancelled** only after Companion confirms it. Verify idempotence, replay, late cancellation, timeout, and explicit **Return to Sambee anyway** without false state. Verify that cancellation after attachment preserves unresolved local state and uses the stop-watching command.
- **Modal workflow and accessibility:** Verify pointer, route, page-shortcut, browser-back, pane-tab, and keyboard blocking while the modal is open. Verify that Escape and backdrop close cannot silently dismiss an attached session. Verify focus containment, initial focus, progress action focus, mobile or narrow rendering, screen-reader name and description, and focus restoration after confirmed return. Verify that page interactions resume only after a confirmed safe exit or an explicit return from an unconfirmed state. Verify that browser-tab close remains warning-only, Companion keeps watching, and a later browser view restores status from Companion.
- **Target identity and reopen:** Open the same account, server, connection, and canonical target repeatedly through Sambee. Verify one local folder, worker, and logical observer across app reopen, Companion restart, lock renewal, and publication attempts. Change the raw deep-link representation without changing target identity. Change SMB after a confirmed local save, reopen the file, and verify a refreshed current SMB version at the same local path before the shell open. Verify that the managed local replacement does not upload itself.
- **File scope:** Verify that backups, scratch files, and Save As to a different local path stay local. A local rename or deletion must not rename or delete anything on SMB. Verify that a same-name replacement can sync and that only an explicit **Save as copy** recovery action creates an SMB conflict copy. Test symlinks, junctions, aliases, and replacement races. Verify the editor sees the intended file and no journal or credentials.
- **Server integrity:** Fail or disconnect after staging, during publication, and after publication but before acknowledgement. Verify that success consumes the candidate, a confirmed failure leaves the local edit available, and no incomplete candidate replaces the original. Test lock loss, permission revocation, same-ID retry, and a newer local save during upload. Verify that changed remote content does not block a replacement and that an uncertain result does not trigger an unconditional retry.
- **Uncertain publication:** Verify that a success receipt avoids an SMB read and that a still-running replacement blocks destination verification and further uploads. Simulate a crash after replacement but before receipt storage. Verify that matching content confirms the snapshot without another upload and leaves newer changes pending. Test a size mismatch without hashing, a digest mismatch, a missing or unreadable destination, and a digest timeout. Verify that each inconclusive result keeps the snapshot and pauses uploads, and that restart does not repeat the automatic check. For **Save as copy**, verify the recorded sibling, not the original or a new sibling.
- **Lock lifecycle and recovery:** Test deliberate release after a confirmed clean save, a later local save, reacquisition with a valid token, a competing lock, expired authorization with a fresh browser handoff, reconnect before expiry, and revoked write access. Verify that recovery uses the same working copy and does not create a duplicate. Verify that a released or expired lock requires the remote digest check before upload. Cover matching and changed content, a confirmed-missing original, a missing parent, an unreadable file, an unresolved save, and restart before verification. Verify that restoration does not overwrite a file another client has recreated.
- **Recovery and UX:** Kill Companion before and after snapshot persistence, restart while the native app is still open, reload the browser during each handoff phase, and fill the local disk. Pending data and the stored handoff ID must survive as required or fail with a bounded **Unknown** result. Verify that normal launch and save do not open a persistent Companion window, the browser modal replaces the old launch toast, failure messages name the action to take, and local-drive and legacy manual SMB editing still work. On an explicit clean-session reopen, verify that Companion updates the stable local path before shell open and treats focus, duplicate-window, and external-change behavior as app or OS behavior.
- **Credential recovery:** Verify that the same Windows account can recover the operation token, lock capability, and target-session control capability from DPAPI after restart and that another account cannot decrypt them. Test DPAPI failures during protection and recovery, target-session capability expiry and renewal, and revocation. Verify that no plaintext credentials are written, edits remain available, and sync does not resume until fresh authorization and lock recovery succeed. Verify that legacy sidecars remain on the manual recovery path.
- **Tray recovery and quit:** Start with no browser or Companion window and with Windows notifications suppressed. Verify that the tray opens the unresolved issue and its recovery actions. Quit from the tray during capture, upload, and an unresolved SMB write. Verify that no new work starts, quit remains bounded, and Companion preserves the working copy and unresolved save state. Verify that it does not release a lock while publication may still be running or replay an uncertain write on restart.
- **Watching and lifecycle:** Verify that app exit, inactivity, loss of a file handle, and a negative Restart Manager result do not stop watching. Stop and resume watching for a session, then restart Companion and Windows. Verify that stale callbacks cannot restart work after the state changes. Verify one bounded observer resource for many target sessions, observer overflow reconciliation, and recreation of the selected path.
- **Retention and budget:** Restart Windows and let an editor reopen the same local path. Verify that a **Watching** session resumes observation and lock recovery, while a **Not watching** session remains in storage inventory without observation. Leave enough room for an existing edit to capture a snapshot but not enough for a new SMB working copy. Verify that the existing copy can still open, save, and sync while the new open is blocked. Verify that quota pressure does not stop watching or remove an existing copy. Test real low disk space, concurrent opens, and immediate snapshot reclamation after confirmation and supersession, including a crash before deletion.
- **Transfer resources:** Stream large files and concurrent saves across several sessions. Verify that memory use stays bounded on Companion and the server and that slow SMB writes do not buffer the request body. Interrupt downloads and uploads and test short, oversized, and corrupt bodies. Verify that no partial working copy opens and no incomplete candidate publishes. Use a slow or uncertain upload and concurrent captures to exhaust the snapshot budget, including the overlap during snapshot replacement. Verify that captures defer without losing edits, that existing snapshots can still upload, and that capture resumes when space is available.
- **App detection and removal:** Run as a standard Windows user with an already-running editor, multiple apps using one file, and an editor that releases its handle between saves. Verify loading, no detection, and query failure states. Test stop-watching and removal with synced, changed, in-use, and uncertain copies. Verify that an initial rollout cannot automatically remove a **Watching** copy, preserves backups and Save As files, and skips unavailable SMB content. Test a new save or replacement during removal and a user or account change while a status query is running.
- **Browser status and modal:** Verify icon placement and visibility on supported and unsupported platforms, including when System health is hidden. Test unpaired, unreachable, incompatible, stale, and missing-handoff responses. Verify keyboard access, focus restoration, and that an edit needing attention takes priority over an upload in progress. Check that the modal and status dialog show the same handoff, watching, and sync state for only the signed-in account and server, mark only confirmed saves complete, and link to **Settings > Local Drives** without duplicating its controls. Verify that the old launch toast and localization key are absent from automatic and legacy launch paths. Verify the bounded manual-flow preflight for an incompatible deployment.
- **Browser recovery:** Every reported issue must have an explanation and an available action or a clear reason to wait. Verify that **Stop watching** preserves the copy, **Resume watching** rescans it, **Download edited copy** returns the authorized snapshot without an SMB write, **Save as copy** cannot overwrite any file and reports the new path, and **Check publication status** does not upload again. Test a stop request initiated from the modal, another browser tab, and Companion. Test name collisions, denied sibling creation, newer local edits, handoff replay, and action requests from a different account or server.

## Accepted product decisions

1. Eventual sync is acceptable. If a handle prevents safe capture, sync can wait until the app releases it, including when the user closes the document. Companion resumes automatically when it can safely capture the saved file.
2. App-created backups and Save As files stay local. Only an explicit **Save as copy** recovery action creates a conflict copy on SMB.
3. Watching is the persistent sync-session state. It does not mean that a native app is open. Only an explicit **Stop watching** action stops observation.
4. One verified account, server, connection, and canonical remote target has at most one automatic target session and local working-copy folder on one device.
5. An explicit native-edit reopen attaches to the existing target session. If its local copy is confirmed clean and SMB changed, Companion refreshes the same local path from current SMB content before the shell open.
6. A confirmed-clean publication releases the SMB lock while the target session keeps watching. A later local save reacquires the lock and performs remote recovery before upload.
7. Long retention is the default. Quota pressure does not stop watching or remove an existing copy. Automatic cleanup does not remove watched copies in the initial rollout.
8. Compatible automatic native editing uses a correlated handoff and a modal in the originating Sambee page. The modal blocks that page and reports confirmed handoff and sync state. The old launch toast is removed from all native-open paths; incompatible deployments use a bounded manual-flow preflight instead.
9. A custom-URI dispatch is not a successful native open. Companion acknowledgement and target-session attachment determine the browser state.
10. Cancellation is phase-specific. Before attachment, Sambee requests handoff cancellation. After attachment, the user stops watching. A missing acknowledgement is **Unknown**, not **Cancelled** or **Failed**.
11. The modal and browser tab are not a persistence boundary. Tab reload or close does not stop the Companion target session, and Companion status can recover the UI.
12. The handoff acknowledgement and cancellation path uses the Sambee backend control record and does not require browser-to-Companion pairing. Pairing enriches the full localhost status and storage-management experience but is not a new SMB native-edit requirement.
13. Per-attempt handoff records are bounded and short-lived. The durable target-session record owns long-lived watching, control, status, and stop state. A one-use handoff acceptance token exchanges for a renewable and revocable Companion-only target-session capability. Acceptance is idempotent only for the same Companion proof and request nonce, with fresh authentication required after that proof is lost.
