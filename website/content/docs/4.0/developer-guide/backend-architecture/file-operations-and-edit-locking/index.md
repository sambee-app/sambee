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

1. The browser reads the source metadata and requests a single-use, 30-second transfer ticket from `POST /api/browse/{target}/transfer-ws/v1/ticket`. The destination checks authentication, the browser `Origin` header, write permission, and (on SMB) a per-share limit of 4 active transfers (returning HTTP `503` when full).
1. The browser opens a dedicated WebSocket to `GET /api/browse/{target}/transfer-ws/v1?ticket=<ticket>`. The destination validates `Origin`, consumes the ticket atomically before accepting the upgrade, and waits for a `start` control message.
1. After live authorization, path validation, target-policy checks, and private sibling stage creation succeed, the destination replies with `ready` and the 1 MiB (`1,048,576`-byte) block limit.
1. Only after receiving `ready` does the browser start the HTTP source download (`GET /api/viewer/{source}/download`), capturing the handle-derived `X-Sambee-Source-Fingerprint` response header.
1. The browser coalesces small chunks and splits large ones into bounded binary blocks up to 1 MiB, waiting for an `ack` with the exact cumulative byte count before sending the next block. Control frames are capped at 16 KiB (`16,384` bytes), and inactivity times out after 180 seconds.
1. Only after clean source EOF and an exact byte count does the browser send `finish`. The destination re-verifies live authorization (active user, `token_version`, live OIDC browser session when present, and write permission — without re-checking the 60-minute JWT expiry per frame) and target policy before committing the stage. Any disconnect before `finish` discards the uncommitted stage.
1. For moves, once destination publication is confirmed and cancellation wasn't requested, the browser removes the source through `POST /api/browse/{source}/remove-verified-file` with the captured fingerprint rather than calling recursive `deleteItem`.

Both providers share the contract constants and fixtures in `shared/cross-backend-transfer/contract.json` and `shared/cross-backend-transfer/fixtures.json`. The backend runs Uvicorn with `--ws-max-size 1048576 --ws-per-message-deflate false` so 1 MiB incompressible blocks never expand past the frame limit. In `SMBBackend.stage_and_commit_new_file_from_stream`, pre-commit stage errors keep the destination unchanged (`failed`), while commit-phase `SMBMutationUncertain` reports an uncertain publication (`outcome_unknown`) without automatic retry. Uncommitted SMB stages use late-open disposal and shielded cleanup on cancellation.

#### Client-Side Transfer and OIDC Refresh Deadlines

Alongside the 180-second wire inactivity timeout (`INACTIVITY_TIMEOUT_MS`), the frontend defines named per-phase deadlines in `frontend/src/services/crossBackendTransferContract.ts` and `frontend/src/services/authSession.ts` so stalled sockets after standby or slow storage wake-up fail with actionable errors instead of hanging indefinitely:

| Phase / Operation | Constant | Timeout | Scope and Behavior |
|---|---|---|---|
| OIDC refresh HTTP request | `OIDC_REFRESH_REQUEST_TIMEOUT_MS` | 45 s | Bounds `POST /api/auth/oidc/refresh` on `AuthSessionManager.refreshClient` and each transfer refresh call. |
| OIDC refresh Web Lock wait | `OIDC_REFRESH_LOCK_TIMEOUT_MS` | 50 s | Bounds internal `navigator.locks.request("sambee-oidc-refresh", ...)` acquisition with login-generation and token guards so stale timeouts don't overwrite a newer session. Caller `AbortSignal`s unblock only their own wait without aborting the shared refresh. |
| Metadata and 409 conflict lookups | `TRANSFER_METADATA_TIMEOUT_MS` | 45 s | Bounds source `getFileInfo` and 409 conflict `getFileInfo` calls with cancelable signals (Companion retains its 10 s Axios timeout). |
| Ticket request and body parsing | `TRANSFER_TICKET_TIMEOUT_MS` | 15 s | Covers both `POST .../transfer-ws/v1/ticket` and reading its response or error body. |
| WebSocket handshake | `TRANSFER_WS_CONNECT_TIMEOUT_MS` | 15 s | Bounds dedicated WebSocket upgrade (`openPromise`); timeout closes the socket and reports `connection_failed`. |
| Destination preparation (`start` -> `ready`) | `TRANSFER_START_READY_TIMEOUT_MS` | 65 s | Bounds pre-`ready` destination setup (down from 180 s). |
| Source download headers | `TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` | 70 s | Bounds `GET /api/viewer/{source}/download` response headers only; cleared once headers arrive while keeping the parent abort link active for body reads. |
| Source block production | `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` (`TRANSFER_SOURCE_DEADLINE_MARGIN_MS` = 15 s) | 120 s | Starts at `ready`, pauses while awaiting each `ack`, and disarms before sending `finish` so publication keeps the full 180 s window. For Companion destinations (`smb-to-local`), each post-`ack` block keeps the full 120 s budget; for SMB destinations (`local-to-smb`), the budget subtracts elapsed `ack` time from the 180 s wire window minus the 15 s margin so source stalls report `source_read_failed` before the SMB reader times out. |
| Verified source delete (move) | `TRANSFER_VERIFIED_DELETE_TIMEOUT_MS` | 195 s | Timer-only deadline covering `POST .../remove-verified-file` and error body parsing; ignores user cancellation once dispatched and reports `outcome_unknown` (`source_delete`) on timeout. |

The browser checks credentials at each SMB request: source metadata, destination ticket, source download, or verified source deletion. It uses the current token without waiting for background renewal if the token and the session are valid for more than two seconds. If renewal is necessary, it waits for the shared, bounded refresh and checks the installed credentials again. A request can omit the token only if the current policy permits access without sign-in. Companion requests use Companion signing, with no OIDC wait.

A transfer does not continue under a different browser session. If the session changes or delete credentials are unavailable after confirmed publication but before verified deletion, the browser keeps the source (`completed_with_source_retained`). It does not retry publication or deletion. Debug timings cover required authentication waits, source metadata, ticket, socket construction to `open`, destination preparation, source headers, and the first acknowledged block. They do not identify the files or include credentials.

#### Symmetric Pre-`ready` Cancellation and Cleanup Boundaries

Both destinations watch the WebSocket for client `cancel` frames and disconnects while preparing the target before sending `ready`:

- **SMB backend (`backend/app/api/browser.py`):** `websocket.accept()` runs inside the ticket-slot `try/finally` block so failed handshakes never leak per-share concurrency slots. A `pre_ready_watcher` task monitors `websocket.receive()` while SMB setup and stage open run in `publish_task`, handing off single ownership of `websocket.receive()` at `on_stage_ready()` before sending `ready` and starting `_read_transfer_frames()`.
  - Cancellations accepted before handoff suppress `ready`. If stage open hasn't completed, `SMBBackend` disposes any late handle and releases the slot immediately; if `open_file` already finished on the same turn, `on_stage_ready()` raises into `SMBBackend`'s bounded shielded stage close (5 s) and delete (120 s) before releasing the slot.
  - Cancellations accepted after handoff are handled by `_read_transfer_frames()` with the same bounded stage cleanup.
  - Outer server shutdown (`current_task().cancelling() > 0`) always propagates `CancelledError`, cancels `publish_task` and watchers, and releases the concurrency slot.
- **Companion local drives (`companion/src-tauri/src/server/handlers.rs`):** Synchronous drive resolution, safe-path checks, filename validation, and `symlink_metadata` run inside `tokio::task::spawn_blocking`, and the pre-`ready` preparation sequence (`spawn_blocking` checks, `create_parent`, and `LocalStageSession::open`) is raced in `tokio::select!` against `socket.recv()` for `cancel` or disconnect (ignoring `Ping`/`Pong`).
  - Dropping the preparation future stops the WebSocket handler from waiting immediately, though Tokio can't forcibly terminate an already-started blocking syscall thread mid-flight.
  - Any already-dispatched `LocalStageSession::open` finishes in the background and removes its late stage file via RAII drop cleanup. One narrow exception applies to prompt async cancellation: if `LocalStageSession::open` completes just as cancellation or disconnect wins `tokio::select!`, Tokio drops the completed `JoinHandle` result on the async worker thread, so `LocalStageFileGuard::drop` runs `std::fs::remove_file` synchronously on that worker before returning.
  - Any already-dispatched `create_parent` (`std::fs::create_dir_all`) may still finish creating an empty parent directory.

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

The directory notification socket has its own five-second connection deadline and retry schedule. It waits during a known backend outage and checks access before it retries a failed connection. On focus or visibility return, the browser checks the socket's captured credentials and uses `ping` and `pong` to check if an open socket still responds. These checks do not change the transfer socket's 15-second deadline.

Directory copies and moves, and browser upload batches, use the session that started the operation. If that session changes, the browser closes any pending conflict dialog and stops sending new requests for the operation. Requests already sent can still complete, so folders and files already written can remain in place.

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
