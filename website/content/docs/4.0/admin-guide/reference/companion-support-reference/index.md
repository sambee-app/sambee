+++
title = "Companion Support Reference"
+++

## Supported Communication Paths

Sambee uses separate browser-to-Companion paths:

- local-drive browsing through `127.0.0.1:21549`
- real-time local directory updates through a localhost WebSocket
- native desktop-app requests through the `sambee://` custom URI scheme
- authenticated Companion status and recovery requests through the paired localhost API

The localhost API is available only on the local machine. Pairing creates an exact-origin HMAC trust relationship. It is not global trust for every browser or Sambee site.

## Automatic SMB Desktop Editing

Automatic SMB save-back requires all of these:

- Windows
- a compatible Sambee server
- a compatible Sambee Companion
- a connection that supports the versioned automatic save contract
- current SMB access and write permission

Sambee fails closed when one requirement is missing. It does not fall back to the old manual upload workflow. Local-drive desktop opening does not have the Windows-only limit because it opens the real local path.

Companion keeps these states separate:

| Resource | Meaning |
|---|---|
| Target session | One retained copy for one verified account, server, destination, and canonical SMB target. |
| Observation | **Watching** or **Not watching**. |
| Sync phase | **Idle**, **Capturing**, **Publishing**, or **Needs attention**. |
| Edit lock | A short-lived SMB target lock needed for protected publication. |

A retained copy and a watched session do not keep an SMB edit lock for their entire lifetime.

### Working-Copy Storage

Automatic SMB working copies live in private per-user application data. The selected working file retains its SMB basename when Windows can represent it. Companion persists a deterministic OS-safe name when adjustment is required.

The storage budget covers:

- retained working files and private snapshots
- partial transfers
- outstanding reservations
- recoverable legacy imports

The budget isn't a hard disk-use limit. A native app can grow its working file or create sibling files outside Companion's control. A new SMB copy is blocked when the configured budget or actual free space can't also leave the shared capture allowance. Existing retained copies stay available. Quota pressure never stops watching or deletes a watched copy.

### Native Editing Administration Settings and Automatic Cleanup

Administrators configure Companion native editing policy in **Settings** > **Administration** > **Native Editing** (`GET`/`PUT /api/admin/settings/native-edit`):

| Setting | Default | Allowed range | Purpose |
|---|---|---|---|
| **Automatic cleanup** | Enabled | On / Off | Stop watching and remove confirmed-clean local copies after inactivity when no app holds the file open. |
| **Automatic cleanup retention (hours)** | `8` | `1`–`720` | Hours of inactivity before Companion removes a confirmed-clean local copy. |
| **Storage budget (GiB)** | `32` | `1`–`4096` | Maximum local storage Companion reserves for SMB working copies and snapshots. |

Sambee delivers these values automatically through the shared Companion settings pipeline (`native_edit` section). **Native editing** in Companion Preferences shows disk usage, the budget, and the automatic cleanup state. To see which server manages the settings, check **Settings source** under **Managed settings**.

Safety rules for automatic cleanup:

- **Disabled until synced**: Companion doesn't activate a default automatic cleanup policy on its own. Automatic cleanup stays off until the current authoritative server delivers a `native_edit` policy.
- **Authority bound**: If settings authority changes or is cleared (pairing a different server or unpairing), Companion immediately clears the managed policy, disables automatic cleanup, and reverts to the unmanaged fallback budget.
- **Confirmed-clean only**: Companion removes a copy (watching or stopped) only when it has no queued snapshots, pending capture, uncertain publication, or local-only pause, no app holds it open according to Windows Restart Manager (fail-closed on any app or query error), and its live SHA-256 matches the last confirmed SMB baseline.
- **Empty working-folder cleanup**: After persisting the session as **Removed**, Companion removes the per-target working folder if it's empty, preventing stale editor tabs from writing silent orphan files. Any sibling files created by an app stay intact.
- **Older servers and Companions**: Existing local budgets in `storage-accounting.json` stay active as an unmanaged fallback until a managed policy arrives. Older Companions that don't support `native_edit` continue syncing other sections while showing **Update required** for the native editing policy.

### Server and SMB Requirements

The SMB server must report the normalized filename for an existing file. Sambee uses that name for the native-edit session and lock. If Sambee cannot verify the name, use the Sambee viewer or check the SMB connection.

The server writes each upload to a uniquely named candidate in `.sambee` under the original parent folder. Publication requires a protected SMB handle and an atomic same-destination rename. The supported flow does not fall back to:

- a whole-file server buffer
- an unprotected rename by path
- truncating the original
- a legacy upload endpoint

The staging and parent folders must allow the configured SMB account to create and replace files according to normal share permissions. Sambee does not inspect, copy, or preserve ACLs during staged publication. The replacement can have different permissions or metadata. Review share permissions before enabling native SMB editing.

Different Sambee connections do not share edit locks. Direct SMB clients do not use Sambee edit locks. A background write can replace a direct-client change if that write occurs while Companion continuously owns a lock.

### Status and Recovery

The browser shows an exact, dispatch-only launch message after it sends a deep link. That message does not prove that Companion received the request or opened an app.

The **Background sync** toolbar button opens the browser view, even when Companion isn't paired or reachable. Its numeric badge counts only active files with unsynced local changes (`pending_sync_count`, including `needs_attention` sessions that have unsynced edits, and excluding clean sessions with non-edit warnings). The tray shows the same recovery state while the browser is closed.

Useful states include:

- **Watching local copy**: Companion observes a retained path, but an app window need not be open.
- **Waiting to sync**: A local save waits for safe capture, connection, access, or lock recovery.
- **Syncing**: Companion is publishing an immutable snapshot.
- **Sync complete**: Companion confirmed the intended version and has no newer local capture pending.
- **Sync needs attention**: A user or administrator action is required.

The dialog can stop or resume observation, check a publication receipt, download a retained snapshot, create a conflict copy, remove a stopped confirmed-clean local copy, or discard conflicted local edits on a stopped session only when Companion verifies that action as safe.

### Background Grant Revocation

Whenever a user removes a local copy or discards conflicted local edits, Companion revokes that target's background grant on the server (`POST /api/companion/native-edit/v1/grants/revoke`) and wipes its local DPAPI grant blob.

This release doesn't include a server-side Companion device registry or per-device management page. To revoke background grants for a lost or compromised device, revoke all account sessions (sign out everywhere), change the account password, or disable or reset the account. The server checks `user.is_active`, `expires_at`, and `user.token_version` on every grant and lock request.

### Manual Local Recovery

Companion shows a **Local recovery attention** warning in its native status window and system tray whenever startup finds corrupt journals, unreadable storage folders, or retained `*.unverified` captures. Companion keeps `*.unverified` files out of the automatic upload queue because their integrity couldn't be confirmed before an unexpected shutdown.

Follow these steps to inspect and clear retained local recovery files safely:

1. Quit Sambee Companion from the system tray so no background worker touches the storage directory while you inspect it.
1. Check the Companion log file (`%LOCALAPPDATA%\Sambee\Companion\logs\sambee-companion.log`) for startup recovery warnings and issue kinds.
1. Open the private automatic-edit storage folder under `%APPDATA%\app.sambee.companion\automatic-native-edit\`:
   - Inspect `partials\target-<hash>\` for any `*.unverified` files.
   - Inspect `journals\targets\` if the log reports a corrupt journal. Don't edit or delete healthy session journals.
1. If you might need the data inside a `*.unverified` file, copy it to a folder outside `%APPDATA%\app.sambee.companion\`, rename the copy with the document's original file extension, and inspect it in the appropriate app.
1. After you confirm that a `*.unverified` file is no longer needed (or after you've saved its contents elsewhere), delete only that `*.unverified` file from `partials\target-<hash>\`. Don't delete working copies, healthy journals, or verified snapshots under `snapshots\`.
1. Start Sambee Companion again. Companion recounts startup issues on every launch, clears the warning once no issues remain, and reclaims the deleted file's storage usage.

## Preference and State Files

| Platform | Application location |
|---|---|
| Windows | `%APPDATA%\app.sambee.companion\` |
| macOS | `~/Library/Application Support/app.sambee.companion/` |
| Linux | `~/.local/share/app.sambee.companion/` |

Companion keeps automatic session journals and protected state in private per-user application data. Do not move, edit, or delete these files while an edit needs recovery.

## Log Files

| Platform | Location |
|---|---|
| Windows | `%LOCALAPPDATA%\Sambee\Companion\logs\sambee-companion.log` |
| macOS | `~/Library/Application Support/app.sambee.companion/logs/sambee-companion.log` |
| Linux | `~/.local/share/sambee-companion/logs/sambee-companion.log` |

Companion keeps at most three rotating log files and limits each file to 5 MiB. Rust and frontend messages use the same file.

## Log Controls

Logging settings are read at startup. Restart Companion after a change.

On Windows, set these `REG_DWORD` values under:

```text
HKEY_CURRENT_USER\Software\Sambee\Companion
```

| Value | Purpose |
|---|---|
| `VerboseLogging` | Enable Sambee app and frontend lifecycle logs. |
| `TransportLogging` | Enable HTTP transport diagnostics. |

On Linux and macOS, use `SAMBEE_LOG_VERBOSE=1` and `SAMBEE_LOG_TRANSPORT=1` for the same controls.

Companion never logs protected grants, operation tokens, lock credentials, or proxy cookies.

## Support Log Checklist

For an automatic SMB editing issue, record:

- Windows and Companion versions
- Sambee server version and server origin
- whether browser and Companion use the compatible automatic contract
- the status shown in **Background Sync** and the reason code
- the connection name and whether the SMB destination changed
- whether the edit is safe locally, waiting, publishing, or uncertain
- whether an app-held handle, lock loss, access change, storage limit, or restart preceded the issue
- the relevant correlation-safe save ID, session ID, or lock ID from the log

Do not ask a user to Save again to recover an uncertain publication. Companion must first resolve the save receipt. A repeated upload can replay a rename that may already have completed.

Collect the Companion log after the issue reproduces. Include backend logs from the same time when the browser reports a server, publication, or receipt failure.

## Windows WebView2 Runtime Data

The embedded WebView2 profile is stored at:

```text
%LOCALAPPDATA%\app.sambee.companion\EBWebView\
```

Windows manages this runtime data. Companion recreates it when required.
