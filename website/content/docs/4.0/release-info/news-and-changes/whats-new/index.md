+++
title = "What's New"
+++

## Background Sync for Files Changed in Native Desktop Apps

No more "Done Editing" dialog to tell Sambee Companion when you've finished working in a native desktop app and it's safe to upload your changes back to the original SMB share. Now, Sambee detects your edits all on its own and synchronizes changed files automatically in the background.

Use the **Companion status** dialog to check current native editing sessions along with their respective sync status. See [Edit Files in Desktop Apps](../../../user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/) for details.

## Reliable Streaming Copies and Moves Between SMB Shares and Local Drives

Copying and moving files between SMB shares and local drives now streams data over a dedicated single-file WebSocket with per-block acknowledgments instead of relying on HTTP/1.1 streaming uploads. This fixes `The transfer outcome is unknown. Both locations were refreshed.` errors.

What improved:

- Works consistently across Chromium and Firefox over HTTP/1.1, fixing transfer failures when writing to Sambee Companion on localhost or to an SMB backend behind an HTTP/1.1 reverse proxy.
- Streams files larger than 4 GiB with flat memory usage in the browser, backend, and Companion instead of buffering whole files in memory.
- Protects cross-backend moves with handle-verified file deletion so a source file that changed after it was read is kept instead of silently deleted.
- Distinguishes outdated Companion versions, blocked reverse-proxy WebSocket upgrades, connection failures, and retained source files with clear, actionable messages.

## Security

- Updated all dependencies with known issues or vulnerabilities to fixed versions.
