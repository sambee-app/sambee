+++
title = "What's New"
+++

Sambee 4.0 makes editing SMB files in desktop apps automatic, makes large file transfers between SMB shares and local drives far more reliable, and adds native Windows on ARM64 support for Sambee Companion. It also introduces centralized native-editing policies for administrators and removes daily friction across the file browser and System Health monitor.

## Upgrade Notes for Administrators

Most deployments can upgrade to 4.0 without extra steps. Keep these two notes in mind:

- **Sambee Companion updates automatically:** Automatic Background Sync and streaming local-to-SMB transfers require Companion 4.0, which Companion installs through its built-in auto-updater. Automatic SMB desktop editing requires Windows and doesn't fall back to the old manual upload dialog while a device is still on an older Companion version.
- **Reverse-proxy WebSockets work out of the box on standard setups:** Local-to-SMB streaming transfers use a WebSocket connection on `/api/browse/*/transfer-ws/v1` (in addition to `/api/ws`). Standard reverse proxies such as Caddy handle this automatically without changes. If your proxy applies custom path rules or restricts WebSockets, see [Put Sambee behind a Reverse Proxy](../../../admin-guide/network-and-reverse-proxy/put-sambee-behind-a-reverse-proxy/).

## Automatic Background Sync for Desktop Apps

Open an SMB file in a native desktop app, save your work normally, and move on. Sambee Companion detects saved changes and syncs them back to the SMB share in the background—you no longer need to confirm a "Done Editing" dialog before uploading.

{{< video
  src="videos/native-editing-background-sync.mp4"
  poster="images/videos/native-editing-background-sync-poster.png"
  title="Real-time demo of Sambee native desktop editing with Background Sync"
  caption="Real-time demo: preview a PSD in Sambee, edit and save in Affinity, and watch Background Sync update the share automatically."
>}}

- **Track sync status anywhere:** Check which desktop edits have synced and which need attention from **Background Sync** in the file-browser toolbar. The toolbar badge shows how many files have unsynced changes, and you can also check status from the Companion system tray when the browser is closed.
- **Protect work on conflicts or disconnects:** If the SMB file changes while you're working or the network drops, Companion keeps your local edits safe instead of overwriting the share. Clear recovery actions let you save a conflict copy, download your edited version, or discard local edits.
- **Manage storage and cleanup centrally (Administrators):** Configure automatic cleanup of clean local working copies, inactivity retention hours (default: 8 hours), and the local storage budget (default: 32 GiB) under **Settings** > **Administration** > **Native Editing**. Sambee pushes these policies automatically to paired Companions.

See [Edit Files in Desktop Apps](../../../user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/) for user instructions and [Companion Support Reference](../../../admin-guide/reference/companion-support-reference/) for administrator policy and share-permission details.

## Reliable Streaming Transfers Between SMB Shares and Local Drives

Copying and moving files between SMB shares and local drives now streams data over a dedicated WebSocket connection instead of HTTP/1.1 streaming uploads. This fixes uncertain-transfer failures over HTTP/1.1 in both Chromium and Firefox, whether writing to Sambee Companion on `localhost` or to an SMB share behind an HTTP/1.1 reverse proxy.

What improved:

- **Large files over 4 GiB with low memory use:** Sambee streams files in chunks instead of buffering whole files in memory in the browser, backend, or Companion.
- **Safer cross-backend moves:** Before deleting a source file after a move, Sambee verifies that the file hasn't changed since it was read. Modified source files are kept instead of silently deleted.
- **Faster start times:** Transfers start immediately when your sign-in is already valid, without waiting for a background session refresh.
- **Clearer errors and faster cancellation:** Stalled transfers fail faster with clear timeouts, cancel cleanly before committing, and tell you whether the problem is an outdated Companion, a blocked reverse-proxy WebSocket upgrade, a dropped connection, or a kept source file.
- **Better OIDC outage handling (Administrators):** Temporary identity-provider outages during transfers are now separated from expired sign-ins, reducing unnecessary re-login prompts.

## File Browser Improvements

### Icons

- **Keep file icons visible during multi-selection:** Selection checkboxes now overlay file and folder icons instead of replacing them, so you can still identify file types while selecting.
- **Dedicated LibreOffice icons:** LibreOffice OpenDocument files now show dedicated file-type icons instead of a generic icon.

### Everyday Usability

- **Keep your place in long folders:** After a copy, move, ZIP creation, delete, refresh, or retry, the file list stays in place instead of jumping back to the top. Sambee keeps the active file in view when possible, or selects the nearest remaining item if it was deleted.
- **Duplicate your workspace in a new browser tab:** Pressing <kbd>Ctrl+Alt+T</kbd> opens a new browser tab with the same Sambee folder tabs and pane layout as your current session. If the current tabs can't be restored, it opens a fresh workspace instead of reopening old tabs.
- **Uninterrupted typing in ZIP dialogs:** In **Create ZIP Archive** and **Extract from ZIP Archive**, background updates no longer move keyboard focus or reselect text while you type.

## Reliability and System Health

- **Faster recovery after sleep and network drops:** Live folder updates recover more reliably after device sleep, network outages, and sign-in renewal. Healthy connections stay open when you return to a tab, while stalled connections close and verify access before reconnecting.
- **No false toolbar alerts on wake:** The System Health and Companion toolbar icons no longer flash false warnings or errors when you return after sleep, inactivity, or a reload. While waiting for fresh data, System Health shows **Checking** without an alert color; real warnings and outages still appear immediately.
- **Preserved readings across tab switches:** Switching tabs no longer clears current System Health readings for resources that still apply.

## PDF Viewer

- **No layout shift during search:** PDF Find no longer inserts a temporary "Loading..." row. When a search waits for text, progress appears inline next to the search field so the find bar keeps a fixed height.

## Companion

- **Native Windows 11 on ARM64 support:** Sambee Companion now runs natively on Windows ARM64 devices without x64 emulation, giving ARM laptop users and IT teams native performance and lower resource use.
- **Updated status and preferences dialogs:** View Background Sync status from the Companion system tray when the browser is closed, and inspect local working-copy disk usage, storage budgets, and managed cleanup settings in Companion Preferences.

## Security

- Updated all dependencies with known issues or vulnerabilities to fixed versions.
