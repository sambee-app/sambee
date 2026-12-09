+++
title = "What's New"
+++

## Desktop Edits Sync in the Background

On Windows, save an SMB file in your native desktop app and continue working. Sambee Companion now captures safe saves and syncs them back to the original share without a second upload action or a Done Editing window.

Companion keeps the local working copy across app exits, Companion restarts, and Windows restarts. A dedicated **Companion status** button shows saved, waiting, syncing, complete, and attention states. The status view explains when the original share changed, publication result is uncertain, an app-held handle delays capture, or access needs repair.

Your local app-created backups and **Save As** files stay local. Reopening the same SMB target attaches to its retained working copy without replacing it with a newer SMB version. Automatic SMB native editing is Windows-only in this release. Local-drive desktop editing remains available on supported desktop systems.

## Tabs

Open multiple tabs for the locations you need most often and switch between them efficiently. Tabs are available in single-pane as well as in dual-pane mode and in all screen sizes, from phone to desktop. Tabs are restored automatically after a page reload, a browser restart, a browser tab reopen, or a new sign-in after session expiry. Keyboard shortcuts:

- New tab: <kbd>Alt+Plus</kbd>
- Close tab: <kbd>Alt+Minus</kbd>
- Navigate between tabs: <kbd>Arrow left</kbd> and <kbd>Arrow right</kbd>

## UI Translations

Sambee's UI (frontend and Companion) is available in English, Chinese (Simplified), Dutch, French, German, Italian, Korean, Japanese, Polish, Portuguese, Spanish, and Swedish. To change the interface language, use **Settings** > **Appearance** > **Localization** > **Language**.

The localization preview in settings shows the resolved language and regional locale, including browser defaults. Language and regional settings changes synchronize to Companion.

Sambee opts out of automatic page translation in Chrome because it can cause UI errors.

## System Health Monitoring

Sambee shows the system health status in the top-right corner. Select the icon or use <kbd>Ctrl+P</kbd> and choose **Open System Health** to see server, container, and connected-storage details.

## Quick Bar

### Live File System Search

Search for files and folders on SMB connections and local drives. Live search mode (<kbd>/</kbd>) starts a real-time search and displays matching files and folders in a results tab. Search can include ZIP members and works independently of directory indexing. Administrators can set scan time, result, and concurrency limits.

### Quick Navigation

Index-based directory navigation and recent file access are combined in quick navigation (<kbd>Ctrl+K</kbd>), with scope and item-type controls.

### Improvements

- Directory navigation: Reopening search after 10 minutes of inactivity no longer triggers a full verification scan. The healthy verification interval defaults to 24 hours and is configurable in settings.
- The quick bar's mode (navigate/search/command) is visualized with a pill button.
- Fixed result menu flickering while typing in directory navigation mode.

## Viewers and Editors

### Desktop Toolbar

Toolbar controls stay in place as PDFs load, as you move between images, and as you switch between preview and editing in Markdown.

### Mobile Toolbar

The mobile viewer and editor toolbar gives the filename and essential controls more space. Secondary commands are available from **More actions**.

### Delete from Viewers

Delete a file from the image, Markdown, or PDF viewer. On a phone or in the desktop Markdown preview, select **More actions** > **Delete file**. In the desktop image and PDF viewers, select the Delete icon. On a desktop, you can also press <kbd>Del</kbd>.

### Image Viewer

- If an image can't be opened, the viewer no longer shows the previous image behind the error message.
- When images load slowly, a spinner shows progress.
- For images that require conversion and exceed the preview limit, Sambee shows the file size and limit without reading the full file.

### PDF Viewer

- Loading safeguards detect unresponsive workers and stalled parsing.

Mobile devices (phones):

- Fixed flickering after swiping to the next page.
- Added pinch to zoom and drag to move around the page.

### Markdown Viewer

- On desktop, some icons were moved to a **More actions** menu.
- Links in printed documents use the theme's link color instead of black.

### Text and Markdown Editors

- During a slow transition from Markdown viewer to editor, a progress indicator provides feedback.
- In the text editor, **Save** stays visible but inactive while the editor opens or closes on a writable connection.
- Find and replace save recent search and replacement terms consistently.
- If an edit lock expires, Sambee keeps your changes and tries to resume editing. It does not repeat a failed Save. If the editor stays read-only, use **Retry editing** when it is available.
- Scroll past end: you can scroll the last line near the top of the editor.

## File Browser

- Row height is reduced on non-touch devices to increase information density.
- Keyboard focus issues are fixed. Creating a folder focuses the new folder, opening a folder focuses its first item, and going up one level returns focus to the folder you left.
- The dual-pane layout is the default on larger screens.

### New Keyboard Shortcuts

- <kbd>Ctrl+F1</kbd> switches to list view.
- <kbd>Ctrl+F2</kbd> switches to details view.

## Companion

- Automatic SMB desktop save-back: Companion captures saved changes in the background on Windows and publishes them through protected SMB staging. The old Done Editing and manual upload flow is no longer the supported lifecycle.
- Companion status: The browser toolbar and tray expose persistent watching, waiting, sync, conflict, storage, and recovery state.
- Companion settings sync: Pairing a new browser moves Companion settings authority to that browser. When a browser is unpaired, authority moves to the most recently paired browser that remains. Companion repairs a missing or stale authority after restart.
- Safe directory deletion: Empty-directory deletion no longer follows symlinks or junctions to another directory and rejects deletion instead. On Windows, cloud-managed directories are deleted through a Windows API.

## Security

- Updated all dependencies with known issues or vulnerabilities to fixed versions.
