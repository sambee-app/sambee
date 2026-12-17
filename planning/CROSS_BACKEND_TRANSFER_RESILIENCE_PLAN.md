# Cross-Backend Transfer Resilience Plan

## Purpose

This document defines an implementation plan to harden cross-backend file transfers (`local-to-smb` and `smb-to-local`) and browser OIDC session refresh against stalled network connections, standby/resume transitions, and slow storage wake-up.

The plan keeps changes small, symmetric across SMB connections and local drives (Companion), and backward-compatible with older Companion versions.

---

## Triggering Incident and Diagnostic Findings

### Observed Behavior (v4.0.5)

1. A workstation resumed from standby and the user focused the Sambee browser window.
2. The Companion toolbar icon turned red for a few seconds, then returned to normal.
3. The user started a local-drive-to-SMB copy and confirmed the copy dialog.
4. The confirm button showed a spinner with no byte-level transfer progress.
5. The user canceled and tried a move. The same stall occurred.
6. A little later, a retry succeeded.
7. Neither the Companion log nor the frontend log showed relevant entries.

### Why Both Logs Were Empty

- **Companion log:** `GET /api/browse/{drive}/info` ([handlers.rs](../companion/src-tauri/src/server/handlers.rs)) and `GET /api/viewer/{drive}/download` do not log normal or client-canceled requests at `INFO` level. Also, if a stall occurs before the destination sends `ready`, the browser never calls `viewer_download`.
- **Frontend log:** Production logging defaults to `WARN` ([logger.ts](../frontend/src/services/logger.ts)), which suppresses `DEBUG` request traces. User cancellation returns `cancelled` silently with no `WARN` or `ERROR` entry ([FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), [api.ts](../frontend/src/services/api.ts)).
- **UI feedback:** In [CopyMoveDialog.tsx](../frontend/src/components/FileBrowser/CopyMoveDialog.tsx), the confirm button spinner appears as soon as processing starts. Byte transfer progress appears only after the backend acknowledges the first binary block. Any stall before that first `ack` leaves only the button spinner visible.

### Phase-by-Phase Gap Audit

Every transfer in `transferAcrossBackends` / `publishTransferOverWebSocket` ([api.ts](../frontend/src/services/api.ts)) executes these phases in order:

| Phase | Operation | Current Timeout | Respects User Cancel | Failure Mode After Standby |
|---|---|---|---|---|
| 1. `source_info` | `getFileInfo(source)` | 10 s (Companion) / none (SMB; Axios interceptor also awaits OIDC refresh) | **No** (`signal` not passed) | Queued behind browser HTTP/1.1 slots, slow drive wake-up, stalled pre-request OIDC refresh/Web Lock, or stale SMB socket. |
| 2. `auth_refresh` | `authSession.refreshIfNeeded()` | **None** (neither Web Lock wait nor `refreshClient` HTTP) | **No** | Another tab holds the Web Lock or a half-open TCP socket stalls `POST /api/auth/oidc/refresh`. |
| 3. `ticket` | `POST .../transfer-ws/v1/ticket` (+ response body parse) | **None** | Yes | Non-idempotent `POST` or response body read hangs on a half-open HTTP/2 or keep-alive socket until OS/proxy timeout. |
| 4. `ws_connect` | `new WebSocket(wsUrl)` (`openPromise`) | **None** | Yes | Stalled WebSocket upgrade or TLS/proxy handshake waits indefinitely. |
| 5. `await_ready` | `start` -> `ready` | 180 s | Yes (client only; **server ignores cancel until `ready`**) | Backend waits on SMB setup (up to 30 s), `stat` (10 s), and stage `open_file` (15 s). Abandoned attempts keep running on the backend and hold concurrency slots. |
| 6. `source_download` | `GET /viewer/{source}/download` | **None** | Yes | Stalled headers or HTTP/1.1 slot contention hangs before streaming starts. |
| 7. `streaming` | `reader.read()` + `ws.send` + `ack` | `reader.read()`: **None**; `ack`: 180 s | Yes | Dropped or trickling source stream hangs `reader.read()` or lets the destination's 180 s timer fire first (misreported as `destination_write_failed`). First-block `ack` stall hides byte progress. |
| 8. `finish` (+ 409 conflict lookup) | `finish` -> `result` (+ `getFileInfo(dest)` on 409) | `finish`: 180 s; 409 `getFileInfo`: **None** | Intentionally ignored after `finishSent` (409 lookup also lacks `signal`) | `finish` preserves publication certainty (`outcome_unknown` on timeout). Keep `finish` as-is; bound and cancel-enable the 409 conflict `getFileInfo` lookup. |
| 9. `remove_source` | `POST .../remove-verified-file` (+ error body parse, move only) | **None** | Intentionally ignored once dispatched | Dead TCP socket after publication can hang forever instead of resolving to `outcome_unknown`. |

---

## Design Principles and Non-Goals

### Principles

- **Symmetric backends:** Apply equivalent timeout, cancellation, and cleanup guarantees to both SMB connections and Companion local drives.
- **Backward compatibility:** Do not change the `transfer-ws/v1` wire protocol or break older Companion binaries. Keep client-side HTTP/WS connect timeouts in frontend constants rather than changing `shared/cross-backend-transfer/contract.json`.
- **Single reusable mechanism:** Use one small shared timeout-and-abort helper instead of repeating ad-hoc `setTimeout` boilerplate at each call site.
- **Centralized constants:** Define all timeout durations and transfer phase names as named constants, with zero magic numbers or magic strings.
- **Preserve mutation safety:** Never weaken post-`finish` publication semantics (`outcome_unknown`), `SMBMutationUncertain` handling, or post-dispatch `remove-verified-file` verification.

### Explicit Non-Goals (Avoid Overengineering)

- **No blind automatic retries** on timed-out or mutating transfer steps. Retrying after a timeout doubles wait time and risks extra ticket-slot pressure or duplicate side effects. Fast, actionable errors let the user retry cleanly.
- **No custom browser socket-warming or post-standby probe bursts.** Browsers do not expose connection pool eviction, and extra probes worsen HTTP/1.1 connection slot contention.
- **No aggressive tightening of backend SMB timeouts.** Existing backend timeouts (`30 s` setup, `10 s` stat, `15 s` open, `120 s` write, `120 s` delete) exist for real NAS spin-up and slow shares.
- **No `transfer-ws/v1` protocol version bump.**

---

## Implementation Plan

### Workstream 1: Bound and Make Cancellable Every Transfer Phase on the Frontend

**Target files:**
- [frontend/src/services/crossBackendTransferContract.ts](../frontend/src/services/crossBackendTransferContract.ts)
- [frontend/src/services/api.ts](../frontend/src/services/api.ts)

#### 1.1 Define Central Timeout Constants and Phase Identifiers

Derive every client deadline from the full server request path plus a small network margin so slow valid connections do not fail falsely. Add named client-side constants in [crossBackendTransferContract.ts](../frontend/src/services/crossBackendTransferContract.ts):

| Constant | Value | Full Server Path & Rationale |
|---|---|---|
| `TRANSFER_METADATA_TIMEOUT_MS` | `45_000` | SMB `getFileInfo`: `30 s` pool setup ([smb_pool.py](../backend/app/storage/smb_pool.py)) + `10 s` `stat` ([smb.py](../backend/app/storage/smb.py)) = `40 s` server work + `5 s` margin. Applies to source `getFileInfo` and 409 conflict lookups (Companion keeps its existing 10 s Axios timeout). |
| `TRANSFER_TICKET_TIMEOUT_MS` | `15_000` | `POST .../transfer-ws/v1/ticket` (+ response body parsing): DB + auth + Origin check only (no SMB/IdP I/O). |
| `TRANSFER_WS_CONNECT_TIMEOUT_MS` | `15_000` | Dedicated WebSocket handshake (`openPromise`): upgrade + DB/Origin check only. |
| `TRANSFER_START_READY_TIMEOUT_MS` | `65_000` | SMB `start` -> `ready`: `30 s` pool setup + `10 s` `stat` + `15 s` stage open = `55 s` server work + `10 s` margin (down from `180 s`). |
| `TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` | `70_000` | SMB `GET /viewer/{id}/download` headers ([viewer.py](../backend/app/api/viewer.py)): `30 s` setup + `10 s` `stat` + `15 s` open + `10 s` handle query = `65 s` server work + `5 s` margin. Strictly below `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` and does not limit body streaming. |
| `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` | `120_000` | Total client budget to produce and send the next complete WebSocket frame (one block up to 1 MiB, or `finish`), starting at `ready` and resetting only after each sent block is acknowledged. Stays `60 s` below the destination's `180 s` `INACTIVITY_TIMEOUT_MS` so source stalls and slow trickles fail as `source_read_failed` before the destination times out with `destination_write_failed`. |
| `TRANSFER_VERIFIED_DELETE_TIMEOUT_MS` | `195_000` | SMB `remove_verified_file` ([smb.py](../backend/app/storage/smb.py)) + error body parsing: `30 s` setup + `15 s` open + `10 s` verify + `120 s` delete + `5 s` close = `180 s` server work + `15 s` margin. |
| `TRANSFER_CANCEL_LOG_THRESHOLD_MS` | `2_000` | Threshold for diagnostic cancel logging (see Workstream 4). |

Define a typed `TransferPhase` union / constant map for phase tracking (`source_info`, `auth_refresh`, `ticket`, `ws_connect`, `await_ready`, `source_download`, `streaming`, `finish`, `remove_source`).

#### 1.2 Add One Small Reusable Timed-Abort Helper

Create a small internal helper (for example, `createTimedSignal(parentSignal, timeoutMs)` returning `{ signal, timedOut: () => boolean, clearTimer: () => void, dispose: () => void }`):
- Creates a local `AbortController`.
- Forwards aborts from `parentSignal` (if provided and not already aborted).
- Starts a `window.setTimeout` that marks `didTimeout = true` and aborts the local controller after `timeoutMs`.
- **`clearTimer()`** clears **only** the `setTimeout` timer and leaves the `parentSignal` abort listener attached. This is required for streaming `fetch()` calls whose `response.body` stays bound to `signal` after headers arrive.
- **`dispose()`** clears any pending timer **and** removes the `parentSignal` event listener. Call `dispose()` only once the entire operation (including body reading or stream teardown) is finished.
- Distinguishing `parentSignal?.aborted` from `timedOut()` ensures timeouts return a clear retryable failure instead of looking like user cancellation.

#### 1.3 Apply Across All Phases in `api.ts`

1. **Up-front auth refresh (`transferAcrossBackends`):**
   - Before calling `getFileInfo`, if either `sourceConnectionId` or `destinationConnectionId` is SMB, run one bounded, cancelable `authSession.refreshIfNeeded({ signal: authTimed.signal })` (using `OIDC_REFRESH_REQUEST_TIMEOUT_MS`, see Workstream 2).
   - Running this step up front gives cold OIDC refreshes their own budget instead of consuming the SMB `getFileInfo` deadline.
2. **Source and conflict metadata lookups (`getFileInfo`):**
   - Pass `{ signal: metadataTimed.signal }` (created via `createTimedSignal(options.signal, TRANSFER_METADATA_TIMEOUT_MS)`) to source `this.getFileInfo(sourceConnectionId, sourcePath, { signal })` in `transferAcrossBackends`.
   - Apply the exact same `createTimedSignal(options.signal, TRANSFER_METADATA_TIMEOUT_MS)` bound to both 409 conflict lookups: `handleServerTerminalMessage` ([api.ts](../frontend/src/services/api.ts)) and `resolveTransferResponse` ([api.ts](../frontend/src/services/api.ts), passing `options.signal` from `publishBrowserFile`).
   - Because `this.api`'s Axios request interceptor forwards `config.signal` to `authSession.refreshIfNeeded({ signal })` (Workstream 2), the single deadline and user cancel cover both any pre-request refresh/Web Lock wait and the HTTP request itself.
   - If `options.signal?.aborted` during a 409 conflict lookup in `handleServerTerminalMessage`, return `cancelled()` instead of falling through to a generic failed conflict result.
3. **Ticket request (`POST .../transfer-ws/v1/ticket`) and response parsing:**
   - Wrap **both** `fetch(ticketUrl, ...)` **and** response body reading (`parseErrorResponse(ticketResponse)` / `ticketResponse.json()`) under one `createTimedSignal(options.signal, TRANSFER_TICKET_TIMEOUT_MS)`, calling `dispose()` in `finally` only after body parsing finishes.
   - On `!ticketResponse.ok`: after `parseErrorResponse`, check `options.signal?.aborted` (`cancelled()`) and `ticketTimed.timedOut()` (`failed("connection_failed", ..., "ticket", true)`) **before** inspecting `detail` or status codes (preventing an aborted/timed-out body read from falsely matching `detail === undefined` / `companion-update-required`).
   - On `ticketResponse.json()` catch: check `options.signal?.aborted` (`cancelled()`) and `ticketTimed.timedOut()` (`failed("connection_failed", ..., "ticket", true)`) **before** falling through to `failed("protocol_error", ...)` for genuine invalid JSON.
4. **WebSocket open (`openPromise`):**
   - Start a `TRANSFER_WS_CONNECT_TIMEOUT_MS` timer before awaiting `openPromise`.
   - On timeout, close the socket safely and resolve `openPromise` with a distinct timeout result (not user cancel).
   - Clear the timer on `ws.onopen`, `ws.onerror`, `ws.onclose`, or user abort.
   - On timeout, return `failed("connection_failed", ..., "connect", true)` (distinct from an immediate upgrade rejection `websocket_upgrade_blocked`, which occurs when `onclose`/`onerror` fires before timeout).
5. **Start -> `ready` wait:**
   - Change `nextSocketEvent(INACTIVITY_TIMEOUT_MS)` at `startReply` to `nextSocketEvent(TRANSFER_START_READY_TIMEOUT_MS)` (`65 s`).
6. **Source download headers (`fetchRawFileStream`) and stream cancellation:**
   - Wrap `fetch(url, ...)` with `createTimedSignal(sourceAbortController.signal, TRANSFER_SOURCE_HEADERS_TIMEOUT_MS)`.
   - Once `fetch()` resolves its response headers, call **`clearTimer()` only** (NOT `dispose()`), so `sourceAbortController.signal` remains linked to `response.body` for user cancel, destination close, and block-production timeouts.
   - Call `dispose()` in the outer `finally` block of `publishTransferOverWebSocket` after `reader.cancel()` finishes (and on early errors before entering the stream loop).
7. **Source block-production deadline (replacing per-chunk 180 s timeout):**
   - Start one `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` (`120 s`) timer as soon as `ready` is received. It covers post-`ready` `authSession.refreshIfNeeded` (if needed), `fetchRawFileStream()` headers, and all `reader.read()` chunks required to accumulate and send the first complete WebSocket frame (one block up to `maxBlockSize`, or `finish`).
   - **Pause/clear** this timer while `sendBlockAndAwaitAck` waits for the destination's `ack` (which is bounded by the destination's `180 s` `nextSocketEvent` timer so a slow 110 s SMB write cannot be misattributed to the source).
   - **Reset** the `120 s` timer only after the `ack` arrives and reading resumes for the next block (never reset on individual small HTTP chunks).
   - On expiry, mark `sourceBlockTimedOut = true`, abort `sourceAbortController`, send WebSocket `cancel`, and return `failed("source_read_failed", ..., "stream")`. Because `120 s < 180 s`, source stalls and slow trickles reliably report `source_read_failed` before the destination's 180 s timer fires.
8. **Verified source delete (`removeVerifiedSourceFile`) and error body parsing:**
   - Pass `{ signal }` (wrapped with `OIDC_REFRESH_REQUEST_TIMEOUT_MS`) to `authSession.refreshIfNeeded` before dispatching `POST /remove-verified-file` (user cancel before dispatch safely returns `completed_with_source_retained`).
   - Wrap **both** `fetch(deleteUrl, ...)` **and** `parseErrorResponse(response)` under one timer-only signal (`createTimedSignal(undefined, TRANSFER_VERIFIED_DELETE_TIMEOUT_MS)` = `195 s`), calling `dispose()` in `finally` after body parsing completes.
   - After `parseErrorResponse(response)`, check `if (deleteTimed.timedOut()) return uncertain();` **before** checking `detail`, `code`, or HTTP status branches, so a timed-out error body read never misclassifies an uncertain delete as `retained(...)` or `isOlderCompanionMissingRoute`.

---

### Workstream 2: Bound OIDC Token Refresh and Support Caller-Scoped Cancellation

**Target files:**
- [frontend/src/services/authSession.ts](../frontend/src/services/authSession.ts)
- [frontend/src/services/api.ts](../frontend/src/services/api.ts)

#### 2.1 Add a Request Timeout Aligned With the Server Lease to `refreshClient`

- Define `export const OIDC_REFRESH_REQUEST_TIMEOUT_MS = 45_000;` in [authSession.ts](../frontend/src/services/authSession.ts).
- Pass `timeout: OIDC_REFRESH_REQUEST_TIMEOUT_MS` when creating `this.refreshClient` (`axios.create({ baseURL: API_BASE_URL, withCredentials: true, timeout: OIDC_REFRESH_REQUEST_TIMEOUT_MS })`).
- Rationale: A cold OIDC refresh on the backend ([auth.py](../backend/app/api/auth.py), [oidc_client.py](../backend/app/services/oidc_client.py)) can execute up to 4–5 sequential provider HTTP calls (discovery, JWKS, token exchange, optional JWKS reload or UserInfo, each with `3 s` connect + `5 s` read in [oidc_http.py](../backend/app/services/oidc_http.py)) and is bounded server-side by `OIDC_REFRESH_LEASE_SECONDS = 45` ([oidc_browser_session.py](../backend/app/services/oidc_browser_session.py)). Matching `45 s` avoids false timeouts on slow IdPs (which could leave rotated tokens in `refresh-uncertain`) while still guaranteeing a dead post-standby socket eventually fails into the `transiently-unavailable` retry path and releases the Web Lock.

#### 2.2 Support Caller-Scoped `AbortSignal` Across Both Web Lock Wait and HTTP Request

- Update `refreshIfNeeded(options?: { signal?: AbortSignal }): Promise<void>` in [authSession.ts](../frontend/src/services/authSession.ts).
- When `options?.signal` is provided:
  - Check `options.signal.throwIfAborted()` (or reject cleanly with an `AbortError`) before awaiting `this.requestRefresh()`.
  - Race the caller's `await this.requestRefresh()` against an abort listener on `options.signal` (cleaning up the listener in `finally`). Because `this.requestRefresh()` wraps `navigator.locks.request("sambee-oidc-refresh", ...)` and `this.refreshClient.post(...)`, this single race bounds **both** waiting for another tab's Web Lock and waiting on the HTTP request.
  - **Do not abort the shared `this.refreshPromise` or underlying HTTP request.** Other concurrent API calls and tabs still receive the refreshed token without causing duplicate OIDC refresh-token rotations.
- Forward `config.signal` (when it is an `AbortSignal`) inside `this.api`'s Axios request interceptor ([api.ts](../frontend/src/services/api.ts)) to `authSession.refreshIfNeeded({ signal })`, protecting SMB `getFileInfo` and every other cancelable Axios request across the frontend.
- Pass bounded, cancelable signals at every direct `authSession.refreshIfNeeded` call in cross-backend transfers (`transferAcrossBackends`, post-`ready` check, and `removeVerifiedSourceFile`), treating `options.signal?.aborted` as `cancelled()` (or `retained(...)` in `removeVerifiedSourceFile`) and timeout as a retryable `auth_failed`.

---

### Workstream 3: Observe Pre-`ready` Client Disconnect / Cancel on Both Destination Backends

**Target files:**
- [backend/app/api/browser.py](../backend/app/api/browser.py)
- [companion/src-tauri/src/server/handlers.rs](../companion/src-tauri/src/server/handlers.rs)

#### 3.1 SMB Backend (`browser.py`)

In `transfer_ws_endpoint` ([browser.py](../backend/app/api/browser.py)):
- Currently, `_read_transfer_frames()` starts only inside `on_stage_ready()`, after `backend.get_file_info()` and `smbclient.open_file()` complete.
- Add an explicit pre-`ready` disconnect/cancel watcher with a strict single-owner handoff to `_read_transfer_frames()`:
  - Run a lightweight pre-`ready` watcher task waiting on `websocket.receive()` while `_publish_staged_destination_stream` executes pre-`ready` SMB setup (`get_file_info` and `open_file`).
  - Maintain a `handoff_started` flag and a recorded pre-`ready` outcome (`None`, `"cancelled"`, or `"disconnected"`).
  - If the watcher sees `websocket.disconnect`, `WebSocketDisconnect`, or a `cancel` control frame **before** `handoff_started` becomes `True`, it records the outcome and cancels the publish task.
  - At the very start of `on_stage_ready()` (before sending `ready` or starting `_read_transfer_frames()`):
    1. Set `handoff_started = True`.
    2. Cancel and await the pre-`ready` watcher task so no other coroutine holds `websocket.receive()`.
    3. If the watcher already recorded `"cancelled"` or `"disconnected"`, raise `_TransferStreamCancelled` or `_TransferStreamDisconnected` cleanly (do not send `ready`).
    4. Otherwise, send `{"type": "ready", ...}` and start `_read_transfer_frames()`.
  - **Precise cleanup and slot-release guarantee:** Keep [smb.py](../backend/app/storage/smb.py)'s existing shielded cleanup completely intact (zero risk to SMB pool leases or stage-file deletion):
    - If cancel/disconnect wins **before** `stage_opened = True` (during pool setup, `get_file_info`, or blocked `open_file`), [smb.py](../backend/app/storage/smb.py) schedules `_dispose_late_stage_open()` via `_retain_move_cleanup` and propagates `CancelledError` immediately, so `transfer_ws_endpoint`'s `finally` calls `release_slot()` **immediately**.
    - If cancel/disconnect wins in the narrow window **after** `stage_opened = True` and **before** `ready` is sent, `smb.py`'s existing `finally` closes the handle (up to `5 s`) and removes the stage file (up to `120 s`) before `transfer_ws_endpoint` exits and calls `release_slot()`.
  - **Safety boundary:** Once `ready` is sent, post-`ready` cancellation and commit-phase safety (`SMBMutationUncertain`) remain completely unchanged.

#### 3.2 Companion Local-Drive Backend (`handlers.rs`)

In `handle_transfer_ws_connection` ([handlers.rs](../companion/src-tauri/src/server/handlers.rs)):
- Move the synchronous pre-`ready` filesystem checks (`drives::resolve_drive_path`, `resolve_safe_path_for_new`, `validate_name`, and `symlink_metadata`) off the Tokio async worker into one `tokio::task::spawn_blocking` call. Without this step, synchronous `std::fs::canonicalize` / drive enumeration would block the async worker and prevent `tokio::select!` from polling `socket.recv()`.
- Wrap the pre-`ready` preparation sequence (blocking path/metadata check, `indexes.create_parent`, and `LocalStageSession::open`) in `tokio::select!` paired with a helper polling `socket.recv()` for disconnect or a JSON `cancel` frame (ignoring `Ping`/`Pong`).
- If the client disconnects or sends `cancel` before `ready`:
  - Stop waiting immediately, reply with `ws_cancelled_transfer_result()` if `cancel` arrived on an open socket, and return.
- **Precise background cleanup guarantee (document explicitly):**
  - Dropping a `spawn_blocking` future stops the handler from waiting, but Tokio cannot forcibly kill an already-started blocking syscall thread mid-flight.
  - Any already-dispatched `LocalStageSession::open` finishes in the background and automatically removes its late stage file via drop cleanup (already verified by unit tests in [handlers.rs](../companion/src-tauri/src/server/handlers.rs)).
  - Any already-dispatched `create_parent` (`std::fs::create_dir_all`) may still finish creating an empty parent directory; do not add risky directory-rollback logic.
- Keep post-`ready` streaming and commit logic completely unchanged.

---

### Workstream 4: Phase-Aware Diagnostics and Clear Error Reporting

**Target files:**
- [frontend/src/services/api.ts](../frontend/src/services/api.ts)
- [frontend/src/pages/FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) (only if error formatting needs adjustment)

#### 4.1 Phase Tracking and Structured Logs

In `transferAcrossBackends` and `publishTransferOverWebSocket` ([api.ts](../frontend/src/services/api.ts)):
- Track `let phase: TransferPhase = "source_info"` and `const startedAt = performance.now()`.
- Update `phase` at every boundary (`source_info` -> `auth_refresh` -> `ticket` -> `ws_connect` -> `await_ready` -> `source_download` -> `streaming` -> `finish` -> `remove_source`).
- Include `{ direction, phase, category, elapsedMs, timedOut }` in the existing `logger.warn("Cross-backend transfer failed", ..., "file-browser")` calls. Never include file paths, filenames, or tokens.
- When returning `cancelled()` (or catching an abort during `source_info` / `auth_refresh`):
  - Compute `elapsedMs = Math.round(performance.now() - startedAt)`.
  - If `elapsedMs >= TRANSFER_CANCEL_LOG_THRESHOLD_MS` or `bytesSent === 0`, emit one `logger.warn("Cross-backend transfer cancelled", { direction, phase, elapsedMs, bytesSent }, "file-browser")` entry.
  - Rationale: Fast normal transfers emit zero `WARN` logs. Any future hang that a user cancels immediately leaves a clear, privacy-safe log entry identifying the exact stalled phase.

#### 4.2 Actionable Timeout Messages and Localization Hygiene

- Reuse the existing `TransferErrorCategory` values (`connection_failed`, `websocket_upgrade_blocked`, `source_read_failed`, `destination_write_failed`, `auth_failed`) and localized UI strings in [resources.ts](../frontend/src/i18n/resources.ts) wherever they already give clear, actionable guidance:
  - Ticket timeout / WS connect timeout -> `connection_failed` (already localized as `fileBrowser.copyMove.errorConnectionFailed`).
  - `await_ready` timeout -> `destination_write_failed` with clear detail (`"Transfer destination timed out while preparing the file. Wait briefly and try again."`).
  - Source download header / chunk read timeout -> `source_read_failed` with clear detail (`"Transfer source timed out while reading the file. Check the source drive or connection and try again."`).
- **Localization check:** If we add any new i18n keys to [resources.ts](../frontend/src/i18n/resources.ts), update all 11 locale catalogs and fingerprints and validate with `node scripts/validate-localization.mjs --release`. Reusing existing categories avoids catalog churn unless localized phase-specific strings are explicitly desired.

---

### Workstream 5: Update Developer Documentation

**Target file:**
- [website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md)

Follow the `docs-update` skill when implementing:
- Document the bounded frontend metadata, handshake, `ready`, source-header, block-production, OIDC refresh, and verified-delete timeouts alongside the existing 180 s wire inactivity timeout.
- Document symmetric pre-`ready` disconnect/cancellation handling and background cleanup boundaries on both SMB and Companion destinations.

---

### Optional Follow-Up (Separate From Core Transport Hardening)

- **Single-file preparing feedback in [CopyMoveDialog.tsx](../frontend/src/components/FileBrowser/CopyMoveDialog.tsx):**
  - Currently, a single-file transfer displays `Copying 1 of 1…` with a static 100% progress bar plus the button spinner while waiting for the first `ack`.
  - If desired as a separate UI polish step, read [settings-form-dialog-pattern/index.md](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md) first and adjust single-item progress presentation so the user sees an indeterminate preparing state until byte progress starts.

---

## Risks, Complexity, and Trade-Offs

| Area | Risk / Complexity | Mitigation |
|---|---|---|
| **Workstream 3 (`browser.py` pre-`ready` handoff)** | **Moderate delicacy.** Two coroutines must never call `websocket.receive()` concurrently, and cancellation after `stage_opened = True` runs shielded stage cleanup before slot release. | Enforce an explicit `handoff_started` guard inside `on_stage_ready()` that stops and awaits the pre-`ready` watcher before sending `ready` or starting `_read_transfer_frames()`. Keep `smb.py` shielded cleanup unchanged and test both pre-open and post-open/pre-ready cancel windows. |
| **Workstream 3 (Companion background `spawn_blocking` work)** | Tokio cannot forcibly kill an already-started blocking filesystem call; `create_parent` may still create an empty parent directory if canceled mid-syscall. | Move synchronous path checks off the async worker so `tokio::select!` remains responsive, rely on `LocalStageSession`'s drop cleanup for stage files, and document parent-creation behavior instead of adding complex rollback logic. |
| **Workstream 3 (SMB NAS wake-up reality)** | Canceling a stuck transfer frees the backend concurrency slot (immediately when pre-open) and stops abandoned work, but cannot speed up a physical NAS that is still spinning up drives. | Pair with the `65 s` `ready` timeout so genuine spin-up succeeds while dead sockets recover cleanly. |
| **Workstream 1 & 2 (Timeout tuning)** | Too-short timeouts could cause false failures on slow VPNs, cold NAS drives, or cold OIDC IdP refreshes. | Derive every client timeout from the full server path plus margin (`45 s` OIDC vs `45 s` server lease; `45 s` SMB metadata vs `40 s`; `65 s` `ready` vs `55 s`; `70 s` SMB headers vs `65 s`; `120 s` block production vs `180 s` destination inactivity; `195 s` verified delete vs `180 s`). |
| **Workstream 2 (Shared OIDC refresh)** | Aborting the shared `refreshPromise` on one canceled transfer would break concurrent requests and risk refresh-token rotation races. | Race only the caller's wait (across both Web Lock and HTTP) against `options.signal`; let the shared `refreshPromise` finish within its `45 s` timeout. |

---

## Verification and Test Plan

Run only focused, fast test suites covering each modified component:

### 1. Frontend (`frontend/`)

- **Files to update:**
  - [frontend/src/services/__tests__/api.test.ts](../frontend/src/services/__tests__/api.test.ts):
    - Source `getFileInfo` and 409 conflict `getFileInfo` lookups (`handleServerTerminalMessage` and `resolveTransferResponse`) receive bounded, cancelable signals and abort immediately even while the Axios interceptor is awaiting `authSession.refreshIfNeeded`.
    - Ticket timeout covers both `fetch()` and `ticketResponse.json()` / `parseErrorResponse()`, distinguishing user cancel (`cancelled`), timeout (`connection_failed`, retryable), and genuine invalid JSON (`protocol_error`), and never misclassifying a timed-out `404` body as `companion-update-required`.
    - WebSocket `openPromise` timeout closes socket, returns `connection_failed`, and logs phase `"connect"`.
    - `start` -> `ready` wait uses `TRANSFER_START_READY_TIMEOUT_MS` (`65 s`), not `180 s`.
    - `fetchRawFileStream` times out at `TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` (`70 s`) if response headers stall; once headers arrive, clearing the header timer (`clearTimer()`) keeps the parent abort link active so user cancel, destination close, and block-production deadline still abort a pending `reader.read()`.
    - Block-production deadline (`120 s`) starts at `ready`, does not reset on small trickling HTTP chunks, pauses while waiting for destination `ack`, and fires `source_read_failed` before the destination's `180 s` timer fires.
    - `removeVerifiedSourceFile` keeps its `195 s` timer active through `parseErrorResponse()` and resolves to `outcome_unknown` on timeout (never `retained` or `companion-update-required`), while ignoring user cancel after dispatch.
    - User cancellation after delay logs a `WARN` entry with `{ direction, phase, elapsedMs, bytesSent }` and no file paths.
  - [frontend/src/services/__tests__/authSession.test.ts](../frontend/src/services/__tests__/authSession.test.ts):
    - `refreshClient` is configured with `OIDC_REFRESH_REQUEST_TIMEOUT_MS` (`45 s`).
    - `refreshIfNeeded({ signal })` unblocks promptly when `signal` aborts while waiting on either `navigator.locks.request` or `refreshClient.post`, without aborting the shared `refreshPromise` for other callers.
- **Commands:**
  - `npx vitest run src/services/__tests__/api.test.ts src/services/__tests__/authSession.test.ts` (from `frontend/`)
  - Type-check / lint via the repository's existing frontend commands.

### 2. Backend (`backend/`)

- **File to update:**
  - [backend/tests/test_cross_backend_transfer.py](../backend/tests/test_cross_backend_transfer.py):
    - Client disconnects or sends `{"type": "cancel"}` while pre-`ready` SMB setup (`get_file_info` or blocked `open_file`, before `stage_opened = True`) is running -> pre-`ready` task cancels promptly, `transfer_ticket_store` slot is released immediately, and late stage disposal runs cleanly.
    - Client disconnects or sends `{"type": "cancel"}` in the post-open/pre-`ready` handoff window (`stage_opened = True`, before `ready` is sent) -> `ready` is not sent, no concurrent `websocket.receive()` error occurs, stage handle closes and removes cleanly, and `transfer_ticket_store` slot releases when cleanup completes.
    - Normal happy path transitions cleanly from the pre-`ready` watcher to post-`ready` `_read_transfer_frames()` without concurrent `websocket.receive()` errors.
- **Command:**
  - `pytest tests/test_cross_backend_transfer.py` (from `backend/`)

### 3. Companion (`companion/src-tauri/`)

- **File to update:**
  - [companion/src-tauri/src/server/handlers.rs](../companion/src-tauri/src/server/handlers.rs) (unit tests):
    - Client disconnects or sends `cancel` while pre-`ready` blocking path/metadata checks or local stage open is pending -> handler exits promptly without blocking the async worker and cleans up any late stage file.
- **Command:**
  - Targeted `cargo test` for the transfer WebSocket unit tests in `companion/src-tauri/`.

### 4. Documentation & Localization

- If any i18n key is touched: `node scripts/validate-localization.mjs --release`.
- Verify docs build/checks per the `docs-update` skill for [file-operations-and-edit-locking/index.md](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md).

---

## Recommended Implementation Order

1. **Workstream 2 (OIDC refresh timeout + caller-scoped cancel + Axios interceptor forwarding):** Small, self-contained, immediately protects the entire app after standby.
2. **Workstream 1 + Workstream 4 (Frontend transfer timeouts, split `clearTimer`/`dispose`, block-production deadline, response-body timeouts, phase logging):** Highest direct user impact for both `local-to-smb` and `smb-to-local`.
3. **Workstream 3 (Backend SMB + Companion pre-`ready` disconnect/cancel handling and blocking-work offload):** Symmetric server-side cleanup and explicit handoff guarantees.
4. **Workstream 5 (Developer documentation update):** Keep architecture docs aligned with the implemented timeouts and cancellation behavior.
