+++
title = "Companion Runtime and Native-App Editing"
+++

This page covers Companion runtime behavior from a `sambee://` request to persistent background sync.

Use [Browser-to-Companion Trust Model](../browser-to-companion-trust-model/) for pairing and localhost authentication. Use [Local-Drive and Save-Back Pipeline](../local-drive-and-save-back-pipeline/) for transfer, lock, capture, and recovery details.

## Runtime Surfaces

Companion normally runs in the background.

- The tray opens preferences, storage management, and unresolved native-edit recovery.
- The app picker selects an installed application for a file type.
- The pairing window confirms a browser origin.
- A status view shows current target sessions and recovery actions.
- Desktop authentication opens only when the backend URI exchange requires interactive proxy or SSO authentication.

Closing a transient window must not stop persistent watching. Tray quit uses coordinated shutdown:

1. Stop admission of new target sessions, captures, and publications.
1. Let in-flight work settle for a bounded time.
1. Persist conclusive receipts and preserve uncertain saves.
1. Let active SMB locks expire.
1. Exit without discarding working copies or queue state.

Startup restores observers only for **Watching** sessions. **Not watching** sessions stay in storage inventory.

## Deep-Link Ingress

Native opening starts from a versioned `sambee://` deep link. The runtime uses:

- `tauri-plugin-deep-link` for delivery
- `tauri-plugin-single-instance` for forwarding to the running instance
- the URI parser for the minimum server, token, connection, and canonical target fields
- token exchange for a short-lived bootstrap context

The backend response and local negotiation must support the automatic contract before Companion downloads or starts a target session. Companion fails closed for an unsupported operating system, server, connection capability, or Companion version. It never starts a manual upload session.

## Target Session Identity

One verified account, server origin, connection destination revision, and canonical SMB target has at most one target session.

The identity does not include:

- raw deep-link text
- edit lock ID
- save ID
- operation token
- publication attempt ID
- app identity

A duplicate or later open attaches to the retained session and opens its existing local path as-is. Reopen does not download, replace the working file, change the confirmed baseline, or acquire a lock only for the open request.

The target folder lives in private persistent per-user application data. Only the original selected file appears in the editor-visible working folder. Journals, immutable snapshots, and protected credentials stay outside that folder.

## Working-Name Mapping

Companion resolves one local basename before the first download and persists it:

1. Use the original SMB basename when Windows can represent it.
1. Replace unsupported character runs and separators with `_`.
1. Remove rejected trailing spaces and periods.
1. Prefix a Windows reserved stem such as `CON`.
1. Use `Untitled` if no readable stem remains.
1. Shorten overlong components with grapheme-safe boundaries and a stable target-derived hash.
1. Add the same stable hash if the generated name collides in the private target directory.

The mapping does not add `-copy` or `_copy`. It does not change the canonical SMB target. Status shows both names when they differ.

## Persistent State

The target-session store records:

- verified account and normalized server identity
- connection ID and server-owned destination revision
- canonical SMB target and original basename
- persisted local basename and adjusted-name reason
- working-copy path and last confirmed SMB digest
- **Watching** or **Not watching**
- independent sync phase and issue reason
- available actions
- scoped encrypted grant and lock-operation context
- pending and in-flight snapshot journal entries
- save IDs, destinations, receipts, and uncertain state
- storage reservations and durable cleanup work

Secrets are protected with Windows DPAPI before they enter durable state. A protection or recovery failure pauses sync without deleting local data. Status never returns plaintext credentials or local working paths.

Journal writes are atomic. Startup reconciles:

- sessions restored with or without observation
- snapshots created before their journal commit
- durable upload intents and receipt lookups
- interrupted cleanup
- one-time legacy manual sidecars

## Worker and Watcher Lifecycle

One target session owns one logical worker. Directory observer resources can be shared under a common parent, but task count, OS handles, timers, and immediate network work stay bounded.

The watcher coalesces bursts, retries file-open failures, and periodically reconciles the selected path. Observation remains active across:

- successful sync
- app exit
- lock release or expiry
- idle time
- a negative app-use check
- Companion restart
- Windows restart for the same user

A missing or replaced working path stays pending. It does not delete or rename the SMB file.

Removal, stop/resume, reset, capture, and publication are serialized through the target worker. A stale callback cannot reopen fenced work after the state changes.

## Authentication and Reverse Proxies

URI exchange and backend requests keep three credentials separate:

- the browser-issued deep-link token
- the Companion bootstrap or operation token
- reverse-proxy cookies from the dedicated authentication webview

Companion must not import external browser cookies or log cookie values. Shared clients remain bound to a normalized server URL and sanitize request diagnostics.

The saved background grant renews only short-lived, target-scoped authorization. The server rechecks account, access, destination revision, capability, and the requested action. A grant does not authorize another target.

## App Selection and Launch

The app registry resolves handlers by canonical SMB extension. Companion passes the persisted adjusted local path to the selected handler.

The shell controls whether an app opens, focuses, or creates another document window. App selection, launch exit, and a negative Restart Manager query do not prove that a document is closed.

## Status and Recovery

An authenticated localhost activity response scopes status to the verified current account and Sambee origin. It excludes local paths, credentials, and data from another account.

Sambee and the tray use the same target-scoped commands:

- stop watching
- resume watching
- retry a safe confirmed failure
- check publication status
- download an edited snapshot
- save as a copy
- use the current SMB version
- remove a stopped, confirmed-clean local copy

The browser's launch message reports only URI dispatch. It never supplies launch acknowledgement or document state.

## Legacy Manual Sessions

Startup can perform one bounded import of old manual sidecars. Import is recovery only:

- It does not reopen a Done Editing window.
- It does not create a manual operation.
- It does not call the legacy upload endpoint.
- It does not rename a path that an old app may still hold.
- It keeps unverifiable local data available for authenticated export or explicit discard.

If migration can verify the old target and authorization, it moves the data into a normal automatic target session. After the documented minimum-version window, remove the remaining read-only sidecar importer.

## Main Code Areas

| Path | Responsibility |
|---|---|
| `companion/src-tauri/src/lib.rs` | startup, tray, coordinated shutdown, and deep-link orchestration |
| `companion/src-tauri/src/commands/open_file.rs` | app selection and native launch |
| `companion/src-tauri/src/commands/native_edit.rs` | trusted tray/status commands and local export actions |
| `companion/src-tauri/src/sync/automatic.rs` | durable target identity, queue, storage, and migration model |
| `companion/src-tauri/src/sync/automatic_runtime.rs` | watcher, capture, publication, recovery, and shutdown |
| `companion/src-tauri/src/sync/native_edit_client.rs` | V1 backend transfer and receipt client |
| `companion/src-tauri/src/server/native_edit.rs` | authenticated browser status and recovery routes |
| `companion/src-tauri/src/native_edit_safety/` | Windows capture, DPAPI, app-use, and removal primitives |
| `companion/src-tauri/src/app_registry/` | native handler discovery and launch |
| `backend/app/api/companion_native_edit.py` | capability, grant, lock recovery, publication, and receipt API |
| `backend/app/models/native_edit.py` | durable backend authorization and publication records |

## Validation Expectations

Run the normal checks after a runtime change:

```bash
cd companion && npm run typecheck
cd companion && npm run lint
cd companion/src-tauri && cargo test
cd companion/src-tauri && cargo clippy --lib --tests -- -D warnings
cd companion && npm run check:rust:windows
cd frontend && npm run typecheck
cd backend && pytest -v
```

Run Windows capture verification before automatic mode ships. Cover in-place saves, mapped writes, deliberate partial writes, writable handles across multiple saves, replacement, empty files, and an opener that races capture. Test protected SMB staging with a competing client. A static unit test is not a replacement for representative editor and SMB server tests.
