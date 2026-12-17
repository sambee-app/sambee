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
| 1. `source_info` | `getFileInfo(source)` | 10 s (Companion) / none (SMB) | **No** (`signal` not passed) | Queued behind browser HTTP/1.1 slots, slow drive wake-up, or stale SMB socket. |
| 2. `auth_refresh` | `authSession.refreshIfNeeded()` | **None** | **No** | Half-open TCP socket stalls `POST /api/auth/oidc/refresh` and holds the cross-tab Web Lock. |
| 3. `ticket` | `POST .../transfer-ws/v1/ticket` | **None** | Yes | Non-idempotent `POST` hangs on a half-open HTTP/2 or keep-alive socket until OS/proxy timeout. |
| 4. `ws_connect` | `new WebSocket(wsUrl)` (`openPromise`) | **None** | Yes | Stalled WebSocket upgrade or TLS/proxy handshake waits indefinitely. |
| 5. `await_ready` | `start` -> `ready` | 180 s | Yes (client only; **server ignores cancel until `ready`**) | Backend waits on SMB setup (up to 30 s), `stat` (10 s), and stage `open_file` (15 s). Abandoned attempts keep running on the backend and hold concurrency slots. |
| 6. `source_download` | `GET /viewer/{source}/download` | **None** | Yes | Stalled headers or HTTP/1.1 slot contention hangs before streaming starts. |
| 7. `streaming` | `reader.read()` + `ws.send` + `ack` | `reader.read()`: **None**; `ack`: 180 s | Yes | Dropped source stream hangs `reader.read()` forever. First-block `ack` stall hides byte progress. |
| 8. `finish` | `finish` -> `result` | 180 s | Intentionally ignored after `finishSent` | Preserves publication certainty (`outcome_unknown` on timeout). Keep as-is. |
| 9. `remove_source` | `POST .../remove-verified-file` (move only) | **None** | Intentionally ignored once dispatched | Dead TCP socket after publication can hang forever instead of resolving to `outcome_unknown`. |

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

Add named client-side constants in [crossBackendTransferContract.ts](../frontend/src/services/crossBackendTransferContract.ts):

| Constant | Value | Rationale |
|---|---|---|
| `TRANSFER_TICKET_TIMEOUT_MS` | `15_000` | Fast enough to fail dead post-standby sockets; ample for auth + DB + origin validation. |
| `TRANSFER_WS_CONNECT_TIMEOUT_MS` | `15_000` | Bounds stalled WebSocket upgrade / TLS handshake. |
| `TRANSFER_START_READY_TIMEOUT_MS` | `60_000` | Exceeds backend worst-case cold-NAS sequence (`30 s` setup + `10 s` stat + `15 s` open = `55 s`) while cutting the current `180 s` wait by 3x. |
| `TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` | `30_000` | Bounds waiting for `GET /viewer/{source}/download` response headers without imposing any wall-clock limit on large file body streams. |
| `TRANSFER_SOURCE_READ_TIMEOUT_MS` | `INACTIVITY_TIMEOUT_MS` (`180_000`) | Matches WebSocket inactivity timeout per chunk read so dropped source streams cannot hang forever. |
| `TRANSFER_VERIFIED_DELETE_TIMEOUT_MS` | `135_000` | Exceeds backend `SMB_DELETE_TIMEOUT_SECONDS` (`120 s`) so dead sockets eventually resolve to `outcome_unknown`. |
| `TRANSFER_CANCEL_LOG_THRESHOLD_MS` | `2_000` | Threshold for diagnostic cancel logging (see Workstream 4). |

Define a typed `TransferPhase` union / constant map for phase tracking (`source_info`, `auth_refresh`, `ticket`, `ws_connect`, `await_ready`, `source_download`, `streaming`, `finish`, `remove_source`).

#### 1.2 Add One Small Reusable Timed-Abort Helper

Create a small internal helper (for example, `createTimedSignal(parentSignal, timeoutMs)` returning `{ signal, timedOut: () => boolean, dispose: () => void }`):
- Creates a local `AbortController`.
- Forwards aborts from `parentSignal` (if provided and not already aborted).
- Starts a `window.setTimeout` that marks `didTimeout = true` and aborts the local controller after `timeoutMs`.
- `dispose()` clears the timeout and removes the `parentSignal` event listener to prevent leaks.
- Distinguishing `parentSignal?.aborted` from `timedOut()` ensures timeouts return a clear retryable failure instead of looking like user cancellation.

#### 1.3 Apply Across All Phases in `api.ts`

1. **`getFileInfo` (`transferAcrossBackends`):**
   - Pass `{ signal: options.signal }` to `this.getFileInfo(sourceConnectionId, sourcePath, { signal: options.signal })`.
   - For SMB sources (where `this.api` has no default timeout), pass `timeout: TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` or use the timed signal so SMB `getFileInfo` is also bounded consistently with Companion's 10 s client timeout.
2. **Ticket request (`POST .../transfer-ws/v1/ticket`):**
   - Wrap `fetch(ticketUrl, ...)` with `createTimedSignal(options.signal, TRANSFER_TICKET_TIMEOUT_MS)`.
   - Clear the timer in `finally`.
   - If `parentSignal?.aborted`, return `cancelled()`. If `timedOut()`, return `failed("connection_failed", ..., "ticket", true)`.
3. **WebSocket open (`openPromise`):**
   - Start a `TRANSFER_WS_CONNECT_TIMEOUT_MS` timer before awaiting `openPromise`.
   - On timeout, clear handlers/close the socket safely and resolve `openPromise` with a distinct timeout result (not user cancel).
   - Clear the timer on `ws.onopen`, `ws.onerror`, `ws.onclose`, or user abort.
   - On timeout, return `failed("connection_failed", ..., "connect", true)` (distinct from an immediate upgrade rejection `websocket_upgrade_blocked`, which occurs when `onclose`/`onerror` fires before timeout).
4. **Start -> `ready` wait:**
   - Change `nextSocketEvent(INACTIVITY_TIMEOUT_MS)` at `startReply` to `nextSocketEvent(TRANSFER_START_READY_TIMEOUT_MS)`.
5. **Source download headers (`fetchRawFileStream`):**
   - Add an optional `headersTimeoutMs` option (defaulting to `TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` for cross-backend transfers).
   - Use `createTimedSignal(options.signal, headersTimeoutMs)` for the `fetch(url, ...)` call and call `dispose()` as soon as `fetch()` settles (before reading `response.body`).
   - This guarantees multi-GB downloads are never aborted by a total-transfer wall-clock timer, while stalled header responses fail cleanly after 30 s.
6. **Source stream reads (`reader.read()`):**
   - Guard each `reader.read()` call with a `TRANSFER_SOURCE_READ_TIMEOUT_MS` inactivity timer that aborts `sourceAbortController` if no chunk arrives for 180 s, clearing the timer on every returned chunk.
   - Report a clear `source_read_failed` error on timeout instead of hanging indefinitely.
7. **Verified source delete (`removeVerifiedSourceFile`):**
   - Pass `signal` to `authSession.refreshIfNeeded(signal)` before dispatching `POST /remove-verified-file` (user cancel before dispatch safely returns `completed_with_source_retained`).
   - Wrap the `POST /remove-verified-file` `fetch` with a timer-only signal (`createTimedSignal(undefined, TRANSFER_VERIFIED_DELETE_TIMEOUT_MS)`) so user cancel cannot abort an in-flight delete, while a dead socket resolves to `uncertain()` after 135 s.

---

### Workstream 2: Bound OIDC Token Refresh and Support Caller-Scoped Cancellation

**Target files:**
- [frontend/src/services/authSession.ts](../frontend/src/services/authSession.ts)
- [frontend/src/services/api.ts](../frontend/src/services/api.ts)

#### 2.1 Add a Request Timeout to `refreshClient`

- Define `const OIDC_REFRESH_REQUEST_TIMEOUT_MS = 15_000;` in [authSession.ts](../frontend/src/services/authSession.ts).
- Pass `timeout: OIDC_REFRESH_REQUEST_TIMEOUT_MS` when creating `this.refreshClient` (`axios.create({ baseURL: API_BASE_URL, withCredentials: true, timeout: OIDC_REFRESH_REQUEST_TIMEOUT_MS })`).
- Rationale: Backend OIDC calls use 3 s connect + 5 s read timeouts ([oidc_http.py](../backend/app/services/oidc_http.py)). A 15 s browser timeout leaves generous headroom while ensuring a dead post-standby socket fails into the existing `transiently-unavailable` retry path and releases the cross-tab `"sambee-oidc-refresh"` Web Lock.

#### 2.2 Support Caller-Scoped `AbortSignal` in `refreshIfNeeded`

- Update `refreshIfNeeded(options?: { signal?: AbortSignal }): Promise<void>` in [authSession.ts](../frontend/src/services/authSession.ts).
- If `options?.signal` is provided:
  - Check `options.signal.throwIfAborted()` (or reject cleanly with an `AbortError`) before awaiting `this.requestRefresh()`.
  - Race the caller's `await this.requestRefresh()` against an abort listener on `options.signal` (cleaning up the listener in `finally`).
  - **Do not abort the shared `this.refreshPromise` or underlying HTTP request.** Other concurrent API calls and tabs must still receive the refreshed token without causing duplicate OIDC refresh-token rotations.
- Pass `{ signal: options.signal }` at all three cross-backend transfer call sites in [api.ts](../frontend/src/services/api.ts) (pre-ticket, pre-source-download, and pre-verified-delete).
- When `options.signal?.aborted` is true in the catch block, return `cancelled()` (or `retained(...)` in `removeVerifiedSourceFile`) rather than reporting `auth_failed`.

---

### Workstream 3: Observe Pre-`ready` Client Disconnect / Cancel on Both Destination Backends

**Target files:**
- [backend/app/api/browser.py](../backend/app/api/browser.py)
- [companion/src-tauri/src/server/handlers.rs](../companion/src-tauri/src/server/handlers.rs)

#### 3.1 SMB Backend (`browser.py`)

In `transfer_ws_endpoint` ([browser.py](../backend/app/api/browser.py)):
- Currently, `_read_transfer_frames()` starts only inside `on_stage_ready()`, after `backend.get_file_info()` and `smbclient.open_file()` complete.
- Change the pre-`ready` window (between parsing `start` and `on_stage_ready()` completing) so the endpoint watches for client disconnect or `cancel` concurrently with pre-`ready` SMB preparation:
  - Keep a `stage_ready_event` (or split pre-`ready` monitor vs post-`ready` frame reader).
  - Run a lightweight pre-`ready` receive task that waits on `websocket.receive()` until `stage_ready_event` is set or a disconnect / `cancel` frame arrives.
  - **Before** calling `on_stage_ready()`'s `websocket.send_json({"type": "ready", ...})`, stop the pre-`ready` watcher cleanly and hand off `websocket.receive()` ownership to `reader_task` (ensuring at most one coroutine calls `websocket.receive()` at any moment).
  - If the pre-`ready` watcher sees `websocket.disconnect`, `WebSocketDisconnect`, or a `cancel` control frame before `ready`, cancel the `_publish_staged_destination_stream` task immediately.
  - **Safety boundary:** Once `stage_ready_event` is reached (and especially once streaming / commit begins), the pre-`ready` watcher is gone. Post-`ready` cancellation continues through the existing `queue` + `_TransferStreamCancelled` / `_TransferStreamDisconnected` path, leaving `SMBMutationUncertain` and commit-phase guarantees untouched.
  - Existing `asyncio.CancelledError` handlers in [smb_pool.py](../backend/app/storage/smb_pool.py) and [smb.py](../backend/app/storage/smb.py) already retain pool leases for in-flight executor threads and dispose late-opened stage handles safely. `transfer_ws_endpoint`'s `finally` immediately calls `release_slot()`.

#### 3.2 Companion Local-Drive Backend (`handlers.rs`)

In `handle_transfer_ws_connection` ([handlers.rs](../companion/src-tauri/src/server/handlers.rs)):
- Wrap the pre-`ready` filesystem preparation block (`resolve_drive_path` / `symlink_metadata` / `create_parent` / `LocalStageSession::open`) in `tokio::select!` paired with a helper that polls `socket.recv()` for disconnect or a JSON `cancel` frame (ignoring `Ping`/`Pong`).
- If the client disconnects or sends `cancel` before `ready`:
  - Drop the in-flight preparation future immediately.
  - If `cancel` was received on an open socket, reply with `ws_cancelled_transfer_result()` and return.
  - Existing `LocalStageSession::open` drop cleanup (already covered by unit tests in [handlers.rs](../companion/src-tauri/src/server/handlers.rs)) removes any late-created stage file automatically.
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
- Document the bounded frontend handshake, `ready`, source-header, stream-read, and verified-delete timeouts alongside the existing 180 s wire inactivity timeout.
- Document symmetric pre-`ready` disconnect/cancellation handling on both SMB and Companion destinations.

---

### Optional Follow-Up (Separate From Core Transport Hardening)

- **Single-file preparing feedback in [CopyMoveDialog.tsx](../frontend/src/components/FileBrowser/CopyMoveDialog.tsx):**
  - Currently, a single-file transfer displays `Copying 1 of 1…` with a static 100% progress bar plus the button spinner while waiting for the first `ack`.
  - If desired as a separate UI polish step, read [settings-form-dialog-pattern/index.md](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md) first and adjust single-item progress presentation so the user sees an indeterminate preparing state until byte progress starts.

---

## Risks, Complexity, and Trade-Offs

| Area | Risk / Complexity | Mitigation |
|---|---|---|
| **Workstream 3 (`browser.py` pre-`ready` cancellation)** | **Moderate delicacy.** Two coroutines must never call `websocket.receive()` concurrently, and cancellation must not leak into post-`ready` commit handling. | Enforce strict handoff: stop and await the pre-`ready` receive task *before* calling `on_stage_ready()` / starting `_read_transfer_frames()`. Limit task cancellation strictly to pre-`ready`. |
| **Workstream 3 (SMB NAS wake-up reality)** | Canceling a stuck transfer frees the backend concurrency slot and stops abandoned work, but cannot speed up a physical NAS that is still spinning up drives. | Pair with the 60 s `ready` timeout so genuine spin-up succeeds while dead sockets recover cleanly. |
| **Workstream 1 & 2 (Timeout tuning)** | Too-short timeouts could cause false failures on slow VPNs, cold NAS drives, or slow OIDC IdPs. | Set every client timeout above the corresponding server/IdP timeout (`15 s` vs `3 s + 5 s` OIDC; `60 s` vs `55 s` SMB stage setup; `135 s` vs `120 s` SMB delete). |
| **Workstream 2 (Shared OIDC refresh)** | Aborting the shared `refreshPromise` on one canceled transfer would break concurrent requests and risk refresh-token rotation races. | Race only the caller's wait against `options.signal`; let the shared `refreshPromise` finish within its 15 s timeout. |

---

## Verification and Test Plan

Run only focused, fast test suites covering each modified component:

### 1. Frontend (`frontend/`)

- **Files to update:**
  - [frontend/src/services/__tests__/api.test.ts](../frontend/src/services/__tests__/api.test.ts):
    - `getFileInfo` receives `options.signal` and cancels immediately when aborted.
    - Ticket `fetch` timeout returns retryable `connection_failed` (not `cancelled`) and logs phase `"ticket"`.
    - WebSocket `openPromise` timeout closes socket, returns `connection_failed`, and logs phase `"connect"`.
    - `start` -> `ready` wait uses `TRANSFER_START_READY_TIMEOUT_MS` (60 s), not 180 s.
    - `fetchRawFileStream` times out if response headers stall, and clears the header timer once headers arrive so slow body streaming still completes.
    - `reader.read()` times out after `TRANSFER_SOURCE_READ_TIMEOUT_MS` inactivity.
    - `removeVerifiedSourceFile` resolves to `outcome_unknown` if its safety timeout fires, while ignoring user abort after dispatch.
    - User cancellation after delay logs a `WARN` entry with `{ direction, phase, elapsedMs, bytesSent }` and no file paths.
  - [frontend/src/services/__tests__/authSession.test.ts](../frontend/src/services/__tests__/authSession.test.ts):
    - `refreshClient` is configured with `OIDC_REFRESH_REQUEST_TIMEOUT_MS`.
    - `refreshIfNeeded({ signal })` rejects/unblocks promptly when `signal` aborts while leaving the shared `refreshPromise` running for other callers.
- **Commands:**
  - `npx vitest run src/services/__tests__/api.test.ts src/services/__tests__/authSession.test.ts` (from `frontend/`)
  - Type-check / lint via the repository's existing frontend commands.

### 2. Backend (`backend/`)

- **File to update:**
  - [backend/tests/test_cross_backend_transfer.py](../backend/tests/test_cross_backend_transfer.py):
    - Client disconnects while pre-`ready` SMB setup (`get_file_info` or stage `open_file`) is blocked -> pre-`ready` task cancels promptly, `transfer_ticket_store` slot is released immediately, and late stage file cleanup runs.
    - Client sends `{"type": "cancel"}` while pre-`ready` SMB setup is blocked -> setup cancels promptly, slot is released, and no destination file is created.
    - Normal happy path still transitions cleanly from pre-`ready` watcher to post-`ready` `_read_transfer_frames()` without concurrent `websocket.receive()` errors.
- **Command:**
  - `pytest tests/test_cross_backend_transfer.py` (from `backend/`)

### 3. Companion (`companion/src-tauri/`)

- **File to update:**
  - [companion/src-tauri/src/server/handlers.rs](../companion/src-tauri/src/server/handlers.rs) (unit tests):
    - Client disconnects or sends `cancel` while pre-`ready` local stage open is pending -> handler exits promptly and cleans up any late stage file.
- **Command:**
  - Targeted `cargo test` for the transfer WebSocket unit tests in `companion/src-tauri/`.

### 4. Documentation & Localization

- If any i18n key is touched: `node scripts/validate-localization.mjs --release`.
- Verify docs build/checks per the `docs-update` skill for [file-operations-and-edit-locking/index.md](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md).

---

## Recommended Implementation Order

1. **Workstream 2 (OIDC refresh timeout + caller-scoped cancel):** Small, self-contained, immediately protects the entire app after standby.
2. **Workstream 1 + Workstream 4 (Frontend transfer timeouts, signal propagation, phase logging):** Highest direct user impact for both `local-to-smb` and `smb-to-local`.
3. **Workstream 3 (Backend SMB + Companion pre-`ready` disconnect/cancel handling):** Symmetric server-side cleanup and immediate concurrency slot release.
4. **Workstream 5 (Developer documentation update):** Keep architecture docs aligned with the implemented timeouts and cancellation behavior.
