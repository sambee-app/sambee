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
