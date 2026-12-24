+++
title = "Edit Files in Desktop Apps"
+++

Sambee can open files in installed desktop apps through Sambee Companion. For local-drive files, the app opens the original local file. For SMB files, Companion keeps a protected local working copy and syncs safely captured saves back to the share.

{{< video
  src="videos/native-editing-background-sync.mp4"
  poster="images/videos/native-editing-background-sync-poster.png"
  title="Real-time demo of Sambee native desktop editing with Background Sync"
  caption="Real-time demo: preview a PSD in Sambee, edit and save in Affinity, and watch Background Sync update the share automatically."
>}}

## Requirements

Automatic SMB desktop editing requires:

- a compatible Sambee Companion on the same computer
- Windows
- an SMB connection that supports the automatic save contract
- write access to the SMB file

Companion continues to support local-drive editing on other desktop operating systems.

After pairing, **Settings** > **Local Drives** > **Current status** shows whether native SMB editing with background sync is available. The check covers your device and Sambee server, not access to a specific share or file.

Need Companion first? Start with [Install and Pair the Companion App](../install-and-pair-the-companion-app/).

## Open a File

In the file list, open a file in a desktop app in any of these ways:

- Focus the file and press <kbd>Ctrl</kbd> + <kbd>Enter</kbd> to open it in its associated desktop app, or press <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Enter</kbd> to choose an app.
- Use a [mouse shortcut](../../find-and-browse-files/keyboard-navigation-and-shortcuts/#choose-how-to-open-a-file-with-the-mouse) to open the file in its desktop app or choose an app.
- Focus the file, press <kbd>Ctrl</kbd> + <kbd>P</kbd> to open command search, and select **Open Focused File In Native App** or **Choose Native App For Focused File**.
- For file types without a built-in Sambee viewer, open the file normally and select **Open in native app** in **Choose Viewer**.
- When touch selection is enabled, open the row's **More actions** menu and select **Open in native app** or **Choose native app**.

For SMB files, a brief browser message confirms that Sambee sent the request to Companion. It does not confirm that the file opened. To check sync progress or find a recovery action, see [Check Sync Status](#check-sync-status).

{{< admonition type="tip" >}}
Allow the browser to open the `sambee://` link if it asks.
{{< /admonition >}}

Companion may ask you to select an app. For help with saved app choices, see [Desktop App Picker](../desktop-app-picker/).

## Save and Sync

Save the document in the native app. You do not need a second upload action in Sambee or Companion.

Companion watches the selected local working copy and uploads a safe, durable snapshot when it can capture the saved file. Some apps keep a handle that prevents a safe capture. In that case, Companion shows **Saved locally · waiting for the app** and retries automatically. Closing the document can let sync continue.

**Watching** means Companion is observing the local copy. It does not mean the native app is still open. A watched copy can remain after the app closes, Companion restarts, or Windows restarts.

Only the selected working file syncs. Backups, temporary files, and **Save As** files in the same local folder stay local. A local rename or deletion does not rename or delete the SMB file.

## Check Sync Status

Open **Background Sync** from the file-browser toolbar or select **Open background sync status** in command search. Use command search in the compact layout, which has no toolbar button. The same action is also available in Companion error messages.

If the browser is closed, open **Background Sync** from the Companion tray menu. You can also select **Open Background Sync** under **Native editing** in Companion Preferences.

The toolbar badge shows how many files have unsynced local changes, including files that need attention because a saved change hasn't synced yet. When sync needs attention with no unsynced local changes, or when status is unavailable, the toolbar shows a status symbol instead. Older Companion versions don't report this count and show only the status symbol.

The dialog shows whether Companion is paired and reachable. Files that need attention appear first in **Current files** and show **Review**. Select the file name or status for the reason. Open **More actions** to see the available recovery options.

The file details show the local name if it differs from the SMB name. **Search by file name** finds matches in both **Current files** and **Recent files**. You can check SMB activity even while you browse a local drive.

**Sync complete** means Companion confirmed a specific local version on SMB and has no newer local change pending. It does not prove that an app has no unsaved content in memory.

If a status check fails, **Background Sync** can show the last known details. Wait for Companion to report the current status before you try a recovery action.

Under **Local copies**, **Remove local copies** frees space immediately. Companion removes only copies it no longer watches and that it confirms have no unsynced changes. It doesn't change the SMB files or other files in the local folder.

When your administrator enables automatic cleanup in Sambee, Companion also stops watching and removes confirmed-clean local copies after the configured inactivity period if no desktop app holds the file open. Unsynced, conflicted, local-only, or in-use copies are never removed automatically. After removing a local copy, Companion removes its empty per-target working folder so a stale editor tab fails loudly on Save instead of creating an unwatched file.

## Stop or Resume Watching

**Stop watching** keeps the local copy but tells Companion to ignore later saves. Existing unresolved work and recovery state remain available.

**Resume watching** checks the retained copy before sync resumes. Reopening the same SMB target from Sambee attaches to the existing copy. It does not replace the copy with the latest SMB version, even when the copy was confirmed clean.

On narrow screens, these actions are in **More actions**.

{{< admonition type="warning" >}}
The retained copy may not match the current SMB version. Use the Sambee viewer when you need to inspect the current SMB file without changing the working copy.
{{< /admonition >}}

## Resolve Problems

Companion keeps local data while access, connection, lock, or publication status is unresolved. Open **Background Sync** for the available action.

- **Waiting for the app**: keep the file saved locally; closing the document can help capture continue.
- **Temporary connection problem**: Companion retries automatically when it is safe.
- **Sync result unknown**: Companion checks the publication receipt without sending the change again. The status dialog can download the retained edited copy or keep that copy local-only.
- **SMB file changed**: Companion keeps the edited copy and doesn't overwrite the changed original. Use **Download edited copy** or **Save as copy** to preserve your edits, or stop watching and use **Discard local edits** before reopening the current SMB version from Sambee. Open the SMB file in a Sambee viewer to see the server version without changing your local copy.
- **Write access removed**: Companion cannot upload the edit. Download the retained edited copy and contact the access administrator, or stop watching to remove or discard the local copy.
- **SMB destination changed**: Companion keeps the edit attached to the old destination. Export it, stop watching to remove or discard the old local copy, and open the new destination separately from Sambee.

For lock and conflict details, see [File Locking and Conflict Resolution](../../view-and-edit-files/file-locking-and-conflict-resolution/).
