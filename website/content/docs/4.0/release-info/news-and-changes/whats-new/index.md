+++
title = "What's New"
+++

## Background Sync for Files Changed in Native Desktop Apps

No more "Done Editing" dialog to tell Sambee Companion when you've finished working in a native desktop app and it's safe to upload your changes back to the original SMB share. Now, Sambee detects your edits all on its own and synchronizes changed files automatically in the background.

Use **Background Sync** to see which desktop edits have synced to SMB and which need attention. See [Edit Files in Desktop Apps](../../../user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/) for details.

## File Browser

### Reliable Streaming Copies and Moves Between SMB Shares and Local Drives

Copying and moving files between SMB shares and local drives now streams data over a dedicated single-file WebSocket with per-block acknowledgments instead of relying on HTTP/1.1 streaming uploads. This fixes `The transfer outcome is unknown. Both locations were refreshed.` errors.

What improved:

- Works consistently across Chromium and Firefox over HTTP/1.1, fixing transfer failures when writing to Sambee Companion on localhost or to an SMB backend behind an HTTP/1.1 reverse proxy.
- Streams files larger than 4 GiB with flat memory usage in the browser, backend, and Companion instead of buffering whole files in memory.
- Protects cross-backend moves with handle-verified file deletion so a source file that changed after it was read is kept instead of silently deleted.
- Distinguishes outdated Companion versions, blocked reverse-proxy WebSocket upgrades, connection failures, and retained source files with clear, actionable messages.
- Bounds cross-backend transfer steps and OIDC token refreshes with clear timeouts and responsive pre-commit cancellation on both SMB shares and local drives, so stalled connections fail faster with clearer errors and separate temporary authentication outages from expired sign-ins.
- Copies and moves between SMB shares and local drives start without waiting for a background sign-in refresh when authentication is already valid. Local Companion steps do not need that refresh.

### Icons

- In item selection mode, the icons are no longer replaced with selection checkboxes. Instead, those are now overlaid, to better allow visual identification of the items to be selected.
- LibreOffice OpenDocument file types are now recognized so they don't get a generic icon anymore.

### Other Changes

- In regular folders, the file list no longer jumps to the top after a copy, move, ZIP creation, deletion, refresh, or retry. The visible rows stay in place when possible, even if rows above them change. If the active file was visible before a refresh, Sambee scrolls only as far as necessary to keep it in view. If the active file was deleted, Sambee selects the nearest remaining file.
- When opening a new browser tab (<kbd>Ctrl+Alt+T</kbd>), you'll get the same Sambee tabs as in your current Sambee session. If the current Sambee tabs cannot be restored in the new browser tab, it starts with a fresh workspace instead of reopening older tabs.
- Folder updates recover more reliably after sleep, network outages, and sign-in renewal. Healthy notification connections stay open when you return to a tab. Sambee closes stalled connections and checks access before it tries again.
- Switching tabs no longer clears current System Health readings for resources that still apply.
- The System Health and Companion toolbar icons no longer flash false alerts when you return to Sambee after sleep or inactivity. While System Health waits for new readings, it shows **Checking** without an alert color. Real warnings, errors, and ongoing outages still appear.
- In the "Create ZIP Archive" and "Extract from ZIP Archive" dialogs, background updates no longer move focus or reselect text while you type.

## PDF Viewer

- PDF Find no longer shows a temporary "Loading..." row. If a search waits for text, progress appears next to the field and the bar keeps its size.

## Companion

- Sambee Companion is now available natively for Windows 11 on ARM64, so it runs on Windows ARM devices without x64 emulation.

## Security

- Updated all dependencies with known issues or vulnerabilities to fixed versions.
