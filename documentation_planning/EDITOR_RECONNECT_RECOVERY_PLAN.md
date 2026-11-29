# Editor Reconnect and Lock Recovery Plan

## Goal

Let users continue work in the Text and Markdown editors after a short network interruption or a PC suspend. Keep unsaved changes in the open editor. Restore Save as soon as the editor can verify that the user can safely write. Apply the same behavior to SMB and Companion local drives.

## Validated behavior

- On the SMB demo connection, a simulated 7.5-second failure of the lock renewal request did not make either editor read-only. The next renewal succeeded.
- When a renewal returned a simulated `404 edit_lock_lost`, both editors became read-only and stopped renewing the lock. Restoring connectivity did not restore editing. **Retry editing** restored both without reopening the file.
- The [editor renewal interval](../frontend/src/components/Viewer/ViewerNotifications.tsx) is 30 seconds. The [SMB lock timeout](../backend/app/models/edit_lock.py) and [Companion lock timeout](../companion/src-tauri/src/server/edit_locks.rs) are 120 seconds. Sleep can leave enough time for a lock to expire before the network comes back. The test did not suspend the PC or observe the actual lock response from a reported incident.
- [Companion](../companion/src-tauri/src/server/edit_locks.rs) can also return `403 edit_lock_lost` when the active lock does not match the previous session. The [frontend](../frontend/src/services/api.ts) recognizes that code only on `404`. The editor treats the coded `403` as a permission denial, with no **Retry editing** action.
- The investigation ran 50 targeted frontend tests. All passed. It did not test a live Companion connection.

## Expected behavior

| Condition | Editing and Save | Feedback |
| --- | --- | --- |
| A network request fails, but lock loss is not confirmed. | Keep the local draft editable. Pause Save while the editor checks the lock. | Show one **Reconnecting** toast if the interruption lasts more than about two seconds. |
| Renewal confirms that the current lock is still valid. | Restore Save. Keep the draft, cursor, selection, and undo history. | Remove the toast without a success toast. |
| The lock is lost and the editor can try to get a new one. | Keep the draft visible. Pause edits and Save while the editor checks the file under a new lock. | Keep one status toast. Update its text if the editor is no longer editable. |
| A new lock is held and the file is unchanged. | Resume editing with the draft intact. Let the user decide when to save. | Remove the toast. |
| The file changed and there are no unsaved edits. | Load the current file and resume editing. | Remove the toast. |
| The file changed and the draft differs from both the old and current file. | Keep the draft. Block Save until the user resolves the conflict. | Use the existing **File changed** dialog. |
| Another session holds the lock, access is denied, the file is missing, or the retry limit is reached. | Keep the draft. Do not write to the file. | Show the specific reason. Offer **Retry editing** if it can help. Use the existing sign-in flow for expired authentication. |

If the current file already matches the draft, use it as the new saved baseline. Do not show a conflict or send another write.

## Implementation

### 1. Classify lock and connection failures

- In the shared [API and storage layer](../frontend/src/services/storageBackends.ts), distinguish a temporary connection failure, confirmed lock loss, a lock held by another session, and access or authentication failure. Use response status and stable error codes, not translated text.
- Recognize `edit_lock_lost` on the Companion `403` as well as on `404`. Keep unrecognized `403` responses fail-closed. On SMB, check whether the existing [lock control response](../backend/app/api/browser.py) can distinguish a replaced lock from access denial with a stable code. If a server change is necessary, keep the same authorization checks and HTTP status. Keep the client compatible with servers that do not send the new code.
- Use the normal acquire operation to determine if another session holds the lock or write access has changed. A stale lock response must not authorize a new lock or a write.

### 2. Share the recovery sequence

- Replace the duplicated renewal logic in [Text](../frontend/src/components/Viewer/TextEditor.tsx) and [Markdown](../frontend/src/components/Viewer/MarkdownViewer.tsx) with one shared recovery hook. Keep draft capture, comparison, and editor updates in the viewer-specific code. Use the existing [backend recovery monitor](../frontend/src/hooks/useBackendRecoveryMonitor.ts) as a pattern for signals, but verify the actual edit lock rather than relying on an application health check.
- Keep the normal 30-second renewal interval. On a network failure or a long gap between renewals, verify the existing lock promptly. An `online` event, a visible tab, or window focus can request an early check. Also use a timer: the browser can report that it is online before the storage backend is reachable, and resume may produce no browser event.
- Start with short retry delays, for example 1, 2, and 4 seconds, then cap the delay at approximately 5 seconds. Use a finite automatic recovery window, for example 30 seconds from the first observed failure. Do not count the time that the machine was suspended against that window. When the window ends, stop automatic retries and leave the manual action available.
- Allow one verification or acquisition at a time. Give requests a finite timeout. Cancel obsolete work or ignore its result when the document, session, or edit mode changes. Release any lock obtained for a viewer that no longer needs it. Make automatic recovery and **Retry editing** use the same path so that they cannot compete.

### 3. Reacquire safely and preserve the draft

- On confirmed lock loss, capture the latest draft and its original saved baseline. Use the existing local draft mechanism as a fallback. Do not depend on a successful release of the expired lock to recover; clean up the old local session and use the normal guarded acquire operation.
- Reuse the existing **Retry editing** flow to acquire a lock and read the current file before enabling Save. Compare the current file with the original saved baseline and the draft. Compare normalized Markdown source to avoid a conflict caused only by editor normalization.
- Do not add a silent overwrite path or change the 120-second lock timeout. Keep server-side lock and write checks in effect for every Save. Do not queue or automatically replay a Save that failed or lost its response. A lost response does not prove that the write failed. If the editor needs to recover from it, verify the current file before the next write.
- Preserve the open editor and its selection and undo history when renewal succeeds with the same lock. On reacquisition, preserve the draft and restore focus where possible. Do not move focus from a conflict dialog or another control that the user selected.

### 4. Reuse the editor toast

- Replace the existing lock-renewal warning with one keyed notice from the shared [toast component](../frontend/src/components/OperationNotifications.tsx). Keep its bottom-center overlay position. Do not add a status strip, a second notification system, or any space above the document.
- After about two seconds, show **“Reconnecting… You can keep editing, but you can’t save yet.”** while local editing is available. If the lock is lost and edits are paused, use text such as **“Reconnecting… Trying to restore editing. Your draft is still open.”**
- Make the toast dismissible, but do not set an automatic timeout. Do not show it again on each retry if the user dismisses it. Keep a stable notice ID for the same interruption. Clear it on recovery or close, and replace it with a specific notice if recovery stops. Keep the existing toolbar retry action when applicable so that it remains available after dismissal.
- Do not let the toast take keyboard focus or cover an open conflict, unsaved-changes, or draft-recovery dialog. Use the existing status announcement for screen readers. Update the localized messages with the implementation.

## Verification

1. In both editors, simulate a 5–10-second interruption with a valid lock. Verify that typing and the unsaved draft are preserved, that Save is paused when verification is pending, and that Save returns automatically after renewal. Verify that an interruption shorter than the toast delay does not show the toast.
2. Simulate a gap longer than the 120-second lock timeout, then a short interruption after resume. Verify automatic reacquisition and safe recovery for an unchanged file, an already-saved draft, a changed clean file, and a changed file with a dirty draft.
3. Test the SMB and Companion lock loss responses, including Companion's coded `403`. Also test a real permission denial, another session holding the lock, an unavailable backend, and a file that has been removed. Verify that no case writes without a valid lock and that the draft remains available.
4. Test recovery without an `online` event, a request that does not complete, concurrent browser signals and manual retry, and closing or switching files during recovery. Verify that no obsolete response changes a new viewer, no retries continue after cancellation, and no late acquisition leaves a lock behind.
5. Test the toast on desktop and a narrow viewport. Verify that it does not move the document or take focus, that it respects dialog priority, and that it clears when the relevant session ends. Run the existing viewer, storage, API, and notification tests with the new cases. After automated tests pass, do a real sleep/wake check on SMB and a Companion local drive.

## Scope and release notes

- **Toast work: high feasibility, low effort, low risk.** Both editors already have a toast host. Allow a few hours for the message, its lifecycle, and focused tests once recovery state is available.
- **Recovery work: moderate effort and risk.** The main risks are concurrent attempts, stale results, ambiguous Save failures, and changes to the file while the lock is absent. Keep these cases in the same test plan as the normal recovery path.
- Do not add offline saving, background synchronization, or a new lock protocol. When the feature ships, update the relevant [user guide](../website/content/docs/3.0/user-guide/) and [What's New](../website/content/docs/3.0/release-info/news-and-changes/whats-new/index.md). Explain that the editor can resume after a brief disconnect without reopening the document, and that the user still controls when to save.
