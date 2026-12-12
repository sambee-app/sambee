+++
title = "File Operations and Edit Locking"
+++

Not every file operation in Sambee follows the same lifecycle.

## Two Different Operation Families

### Ordinary File Operations

These are the browser-facing operations such as:

- browse and inspect
- create and rename
- copy and move
- upload and download
- delete

These requests usually enter through the browser-facing API and are executed through the backend storage layer.

### Companion-Assisted SMB Editing

This is the higher-risk path used when a user opens an SMB-backed file in a native desktop app.

That flow adds:

- token exchange
- file download to a temp location
- backend-managed edit locking
- lock heartbeat and lock-status checks
- upload or discard decision at the end of editing
- conflict handling before the server copy is replaced

## Ordinary File Operations

The browser file-management path depends on typed request models and clear storage semantics.

- copy and move requests use structured request data instead of ad hoc parameters
- same-path or invalid operations are rejected explicitly
- server-side copy and move semantics depend on the backend's storage capabilities
- conflict responses and validation errors are part of the user-visible contract

The backend should stay authoritative here, even when the frontend tries to make the operation feel immediate.

### Cross-Backend Streaming Transfers (SMB and Local Drives)

When a user copies or moves a regular file between an SMB share and a local drive, the browser stays between both providers without buffering the whole file in memory:

1. The browser refreshes its credentials if needed and requests a single-use, 30-second transfer ticket from `POST /api/browse/{target}/transfer-ws/v1/ticket`. The destination validates authentication, the browser `Origin` header, write permission, and (on SMB) a per-share concurrency cap of 4 active transfers (returning HTTP `503` when full).
1. The browser opens a dedicated WebSocket to `GET /api/browse/{target}/transfer-ws/v1?ticket=<ticket>`. The destination validates `Origin`, consumes the ticket atomically before accepting the upgrade, and waits for a `start` control message.
1. After live authorization, path validation, target-policy checks, and private sibling stage creation succeed, the destination replies with `ready` and the 1 MiB (`1,048,576`-byte) block limit.
1. Only after receiving `ready` does the browser start the HTTP source download (`GET /api/viewer/{source}/download`), capturing the handle-derived `X-Sambee-Source-Fingerprint` response header.
1. The browser coalesces small chunks and splits large ones into bounded binary blocks up to 1 MiB, waiting for an `ack` with the exact cumulative byte count before sending the next block. Control frames are capped at 16 KiB (`16,384` bytes), and inactivity times out after 180 seconds.
1. Only after clean source EOF and an exact byte count does the browser send `finish`. The destination re-verifies live authorization (active user, `token_version`, live OIDC browser session when present, and write permission — without re-checking the 60-minute JWT expiry per frame) and target policy before committing the stage. Any disconnect before `finish` discards the uncommitted stage.
1. For moves, once destination publication is confirmed and cancellation wasn't requested, the browser removes the source through `POST /api/browse/{source}/remove-verified-file` with the captured fingerprint rather than calling recursive `deleteItem`.

Both providers share the contract constants and fixtures in `shared/cross-backend-transfer/contract.json` and `shared/cross-backend-transfer/fixtures.json`. The backend runs Uvicorn with `--ws-max-size 1048576 --ws-per-message-deflate false` so 1 MiB incompressible blocks never expand past the frame limit. In `SMBBackend.stage_and_commit_new_file_from_stream`, pre-commit stage errors keep the destination unchanged (`failed`), while commit-phase `SMBMutationUncertain` reports an uncertain publication (`outcome_unknown`) without automatic retry. Uncommitted SMB stages use late-open disposal and shielded cleanup on cancellation.

### Storage Timestamps

Storage metadata must use timezone-aware UTC timestamps. Directory listings, path-based metadata lookup, and metadata read from an open file handle must use the same time basis. Convert Unix timestamps with an explicit UTC timezone, not the backend process timezone.

Source-change checks, overwrite-older decisions, and modification-time preservation depend on this rule. A local timestamp without timezone information can produce a false source-change error or an incorrect conflict decision when the backend container uses a non-UTC timezone.

Test metadata conversion with UTC and a non-UTC process timezone. Include standard time and daylight saving time.

### API Error Details

Preserve the error code and message when an operation passes through a relay. Read the API's error envelope: a response with top-level `code` and `message` fields must not lose its message because a caller expects a legacy `detail` field. Keep legacy error support where the caller serves both API formats. Use a specific fallback when the response has no usable message.

Show the operation's error message in its dialog. Log the response status, code, and message without the full HTTP client error object, which can contain authentication headers or operation tokens.

## Why Edit Locking Exists

Native-app editing of SMB-backed files is a coordination problem, not just a download-and-upload shortcut.

The backend owns the server-facing lock lifecycle so that:

- concurrent edits are visible and controllable
- the companion can refresh the lock while editing is still in progress
- stale or interrupted sessions can be detected
- conflict decisions happen against the real server state

## High-Level Companion Edit Lifecycle

For the SMB-backed desktop editing path:

1. the companion exchanges the deep-link token for an authenticated session
2. it fetches file metadata and downloads the file
3. it acquires the edit lock from the backend
4. it keeps the lock alive with heartbeat traffic while the file is open
5. it uploads the changed file or discards it
6. it releases the lock and closes out the operation

The backend is the source of truth for lock state even though the companion is the actor performing the desktop-side work.

## Conflict Handling

Before a modified file is written back, the system compares the expected server state with the current one.

If the server copy changed while the user was editing, the companion should not silently overwrite it. That is why conflict handling is part of the backend contract rather than just a local desktop decision.

## Important Distinction: Local Drives

Local-drive workflows do not use this backend edit-lock lifecycle.

- local files are handled through the paired localhost companion API
- direct local open can avoid download, lock, upload, and "Done Editing" entirely
- SMB-backed native-app editing still depends on backend lock and upload semantics

Do not blur those two paths when changing edit behavior.

## Adjacent Concern: Freshness after Operations

After file operations complete, the browser still needs fresh directory state. That is where change notification and WebSocket refresh behavior become relevant.

Ordinary CRUD operations and companion-assisted edit completion both depend on the rest of the system noticing that directory state has changed.

## Validation Expectations

When this area changes, usually run:

```bash
cd backend && pytest -v
cd backend && mypy app
cd frontend && npm test
cd companion/src-tauri && cargo test
```

Choose the exact subset based on whether the change affects ordinary browser file management, companion editing, or both.
