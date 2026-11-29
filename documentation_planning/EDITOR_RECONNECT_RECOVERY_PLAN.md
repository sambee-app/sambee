# Editor Lock-Loss Retry Plan

## Goal

When Text or Markdown loses its edit lock, show the correct reason and offer the existing **Retry editing** action. Do not change how Save, lock renewal, or draft recovery works.

## Validated behavior

- On the SMB demo connection, a simulated 7.5-second failure of the lock renewal request did not make either editor read-only. The next renewal succeeded.
- When a renewal returned a simulated `404 edit_lock_lost`, both editors became read-only and stopped renewing the lock. Restoring connectivity did not restore editing. **Retry editing** restored both without reopening the file.
- The [editor renewal interval](../frontend/src/components/Viewer/ViewerNotifications.tsx) is 30 seconds. The [SMB lock timeout](../backend/app/models/edit_lock.py) and [Companion lock timeout](../companion/src-tauri/src/server/edit_locks.rs) are 120 seconds. Sleep can leave enough time for a lock to expire before the network comes back. The test did not suspend the PC or observe the actual lock response from a reported incident.
- [Companion](../companion/src-tauri/src/server/edit_locks.rs) can also return `403 edit_lock_lost` when the active lock does not match the previous session. The [frontend](../frontend/src/services/api.ts) recognizes that code only on `404`. The editor treats the coded `403` as a permission denial, with no **Retry editing** action.
- The investigation ran 50 targeted frontend tests. All passed. It did not test a live Companion connection.

## Implementation

In the [lock renewal handler](../frontend/src/services/api.ts#L2597), treat `403` with the `edit_lock_lost` code the same as `404` with that code. A `403` without that code must still show an access denial and must not offer **Retry editing**.

Reuse the current retry flow in [Text](../frontend/src/components/Viewer/TextEditor.tsx) and [Markdown](../frontend/src/components/Viewer/MarkdownViewer.tsx). Keep the existing renewal schedule, lock timeout, and Save error handling.

## Verification

1. Test renewal responses with `403 edit_lock_lost`, `404 edit_lock_lost`, and `403` without the code. Verify that only the coded responses take the lock-loss path.
2. In both editors, verify that unsaved changes survive lock loss and that **Retry editing** restores editing when the backend grants a new lock.

## Out of scope

- **Automatic recovery:** Do not add timers, automatic lock acquisition, automatic reload, or new dialogs. Consider **Download draft** only if testing shows that users can be left with unsaved text, no working Save or Retry, and no existing way to recover the text.
- **Late writes:** [SMB](../backend/app/api/browser.py#L1510) and [Companion](../companion/src-tauri/src/server/handlers.rs#L6049) check the lock before writing. A stalled Save can still finish after a new lock is granted. Track that risk separately. This fix does not add protection against late writes.
- **Save policy:** Keep the existing behavior for missing files, Save timeouts, and Save requests with an unknown result. Do not add an existence check.
