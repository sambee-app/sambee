+++
title = "File Locking & Conflict Resolution"
+++

Sambee uses two protections that are easy to confuse:

- **Edit locks** stop a file from being edited simultaneously in two places.
- **Conflict resolution** happens when Companion returns a safely captured desktop edit after an edit lock expired or was lost and finds that the SMB file changed.

## Edit Locks

Sambee uses edit locks on SMB connections and local drives to prevent two sessions from editing a file at the same time.

### Browser Editing

Sambee acquires an edit lock before you can edit Markdown or plain-text files. Sambee releases the lock when you leave the editor.

If another session already holds the lock, the file stays read-only. Use **Retry editing** once the other session has finished.

While you're editing, Sambee renews the lock every 30 seconds. Short interruptions retry silently without interrupting your work. After three consecutive renewal failures, a warning appears. It clears when renewal succeeds, and saving still checks the lock.

If the editor detects that the lock is lost during renewal or Save, it becomes read-only and keeps your draft. Sambee can try once to get a new lock. If the editor stays read-only, use **Retry editing** when it is available. If the saved file and your draft both changed, Sambee asks which version to use unless they already match. Sambee does not repeat a failed Save. To write your draft, select **Save** after editing resumes.

If you no longer have write permission, the editor stays read-only and keeps your draft.

### Desktop Editing

Companion acquires an edit lock when it starts an SMB desktop-edit session. It can release that lock after the local copy is confirmed clean, even while it keeps watching the retained copy.

When you save in the desktop app, Companion safely captures the change. If no live lock protects the target, Companion reacquires a lock and checks the current SMB content before upload. This check compares content, not modification time.

If another session holds the lock, Companion keeps the local edit and retries automatically. A lost or expired short-lived token does not require another Save. Companion can recover authorization from the target's saved grant while that grant remains valid.

## Conflict Resolution after Desktop Editing

After lock recovery, Companion compares the current SMB file with:

- the last content Companion confirmed on SMB
- the pending safely captured local snapshot

If the SMB file differs from both, Companion stops uploads to that original. It keeps the local edit and opens the recovery actions in **Companion status**.

- **Download edited copy** downloads the retained snapshot without writing to SMB.
- **Save as copy** creates a uniquely named sibling on the SMB share. It works even after you stop watching, keeps the conflicted snapshot available for download or discard, and doesn't change the normal sync target.
- **Discard local edits** is available after you stop watching when no publication is uncertain and no capture is pending. Companion asks you to close the document, shows which local version will be discarded and the estimated reclaimed space, and requires confirmation unless that exact local edit was already saved as an SMB conflict copy. Reopening the file from Sambee starts a fresh session with the current SMB version.

To view the server version without changing your local copy, open the SMB file in a Sambee viewer. Exporting or saving a conflict copy doesn't upload later changes to the sibling. The selected original remains the sync target.

## If a Publication Result Is Unknown

A lost response can leave Companion unable to confirm whether SMB received a change. Companion does not send the same rename again.

Open **Companion status**. **Check publication status** looks up the durable receipt without uploading again. **Download edited copy** remains available when Companion has a safe snapshot.

You can choose **Keep local copy only** through **Stop watching**. This does not cancel a rename that the server may already process. Companion then keeps the working copy and unresolved snapshot local and does not resume uploads automatically.

## If Companion or Windows Restarts

Companion keeps **Watching** sessions at the same local paths. It resumes observation when the same Windows user signs in and Companion starts. Pending snapshots, receipts, grants, and recovery state remain local.

If sync cannot be safely authorized or reconciled, Companion pauses it and keeps the local data. Open **Companion status** for the specific cause and recovery action.
