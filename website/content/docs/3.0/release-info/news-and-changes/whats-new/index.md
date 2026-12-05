+++
title = "What's New"
+++

## Tabs

Open multiple tabs for the locations you need most often and switch between them efficiently. Tabs are available in single-pane as well as in dual-pane mode and in all screen sizes, from phone to desktop. Tabs are restored automatically after a page reload, a browser restart, a browser tab reopen, or a new sign-in after session expiry. Keyboard shortcuts:

- New tab: <kbd>Alt+Plus</kbd>
- Close tab: <kbd>Alt+Minus</kbd>
- Navigate between tabs: <kbd>Arrow left</kbd> and <kbd>Arrow right</kbd>

## UI Translations

Sambee's UI (frontend and Companion) is now available in the following languages: English, Chinese (Simplified), Dutch, French, German, Italian, Korean, Japanese, Polish, Portuguese, Spanish, Swedish. To change the interface language, use **Settings** > **Appearance** > **Localization** > **Language**.

The localization preview in settings shows the resolved language and regional locale, including browser defaults. Language and regional settings changes now synchronize correctly to Companion.

Sambee opts out of automatic page translation in Chrome (translation may cause UI errors).

## System Health Monitoring

Sambee now shows the system health status in the top-right corner. In the built-in themes, the button background is blue for an unknown status, orange for a warning, and red for an error. When the status is OK, the button has no status color. Select the icon or use <kbd>Ctrl+P</kbd> and choose **Open System Health** to see details about the server, Sambee container, and connected storage.

## Quick Bar

### Live File System Search

Search for files and folders on SMB connections and local drives. Live search mode (<kbd>/</kbd>) starts a real-time search and displays matching files/folders in a results tab. Search can include ZIP members and works independently of directory indexing. Administrators can set scan time, result, and concurrency limits.

### Quick Navigation

Index-based directory navigation and recent file access have been combined into quick navigation (<kbd>Ctrl+K</kbd>), with scope and item-type controls.

### Improvements

- Directory navigation: Reopening search after 10 minutes of inactivity no longer triggers a full verification scan. The healthy verification interval defaults to 24 hours and is configurable in settings.
- The quick bar's mode (navigate/search/command) is now visualized with a pill button.
- Fixed result menu flickering while typing in directory navigation mode.

## Viewers and Editors

### Mobile Toolbar

The mobile viewer/editor toolbar has been improved to provide more space for the filename and essential controls. Secondary commands are available from a More Actions menu.

### Delete from Viewers

You can now delete a file from the image, Markdown, or PDF viewer. On a phone, select **More actions** > **Delete file**. On a desktop, select the Delete icon in the toolbar or press <kbd>Del</kbd>.

### Image Viewer

- If an image can't be opened, the viewer no longer shows the previous image behind the error message.

### PDF Viewer

- Loading safeguards now detect unresponsive workers and stalled parsing.

Mobile devices (phones):

- Fixed flickering after swiping to the next page.
- Added pinch to zoom and drag to move around the page.

### Markdown Viewer

- Links in printed documents are now underlined and use the theme's link color instead of black.

### Text and Markdown Editors

- Find and replace now save recent search and replacement terms consistently.
- If an edit lock expires, for example while your computer sleeps, Sambee keeps your changes and tries to resume editing when it detects the loss. It does not repeat a failed Save. If the editor stays read-only, use **Retry editing** when it is available.
- Scroll past end: you can now scroll the last line near the top of the editor.

## File Browser

- The row height has been reduced on non-touch devices to increase information density.
- Fixed keyboard focus issues. When you create a folder, focus moves to the new folder. When you open a folder, focus moves to its first item. When you go up one level, focus returns to the folder you just left.
- The dual-pane layout is now the default on larger screens.

### New Keyboard Shortcuts

- <kbd>Ctrl+F1</kbd> switches to list view
- <kbd>Ctrl+F2</kbd> switches to details view

## Security

- Updated all dependencies with known issues or vulnerabilities to fixed versions.

## Miscellaneous

- Companion settings sync: Pairing a new browser now moves Companion settings authority to that browser. When a browser is unpaired, authority moves to the most recently paired browser that remains. Companion repairs a missing or stale authority after restart, and browser tabs resume settings delivery automatically when they become the authority again.
- Companion: empty directory deletion doesn't follow symlinks or junctions to another directory anymore and rejects deletion instead. On Windows, cloud-managed directories are recognized and deleted through a Windows API.
