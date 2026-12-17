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
| `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` | `120_000` | Upper bound on client time to produce and send the next complete WebSocket frame (one block up to 1 MiB, or `finish`), starting at `ready`. For **SMB destinations only** (`direction === "local-to-smb"`), the next block's budget also subtracts elapsed acknowledgment time from `INACTIVITY_TIMEOUT_MS` (leaving `TRANSFER_SOURCE_DEADLINE_MARGIN_MS`) because the SMB reader starts its next `180 s` wait while writing the previous block. Companion destinations (`direction === "smb-to-local"`) start their `180 s` wait after sending `ack` and always keep the full `120 s` budget. |
| `TRANSFER_SOURCE_DEADLINE_MARGIN_MS` | `15_000` | Margin kept below the destination's remaining `180 s` inactivity window so source stalls and slow trickles fail as `source_read_failed` before the destination fires `destination_write_failed`. |
| `TRANSFER_VERIFIED_DELETE_TIMEOUT_MS` | `195_000` | SMB `remove_verified_file` ([smb.py](../backend/app/storage/smb.py)) + error body parsing: `30 s` setup + `15 s` open + `10 s` verify + `120 s` delete + `5 s` close = `180 s` server work + `15 s` margin. |
| `TRANSFER_CANCEL_LOG_THRESHOLD_MS` | `2_000` | Threshold for diagnostic cancel logging (see Workstream 4). |

Define a typed `TransferPhase` union / constant map for phase tracking (`source_info`, `auth_refresh`, `ticket`, `ws_connect`, `await_ready`, `source_download`, `streaming`, `finish`, `remove_source`).

#### 1.2 Add One Small Reusable Timed-Abort Helper

Create a small internal helper (for example, `createTimedSignal(parentSignal, timeoutMs)` returning `{ signal, timedOut: () => boolean, clearTimer: () => void, dispose: () => void }`):
- Creates a local `AbortController`.
- **Already-aborted parent:** If `parentSignal?.aborted` is already `true` when called, immediately call `controller.abort(parentSignal.reason)`, skip registering an event listener, skip starting `window.setTimeout` (`timedOut()` returns `false`), and return no-op `clearTimer`/`dispose`. This ensures that if the destination closes during post-`ready` auth (`sourceAbortController.abort()`), `fetchRawFileStream()` never starts a new download or leaks a timer.
- Otherwise, forwards aborts from `parentSignal` (if provided) and starts a `window.setTimeout` that marks `didTimeout = true` and aborts the local controller after `timeoutMs`.
- **`clearTimer()`** clears **only** the `setTimeout` timer and leaves the `parentSignal` abort listener attached. This is required for streaming `fetch()` calls whose `response.body` stays bound to `signal` after headers arrive.
- **`dispose()`** clears any pending timer **and** removes the `parentSignal` event listener. Call `dispose()` only once the entire operation (including body reading or stream teardown) is finished.
- Distinguishing `parentSignal?.aborted` from `timedOut()` ensures timeouts return a clear retryable failure instead of looking like user cancellation.

#### 1.3 Apply Across All Phases in `api.ts`

1. **Up-front auth refresh (`transferAcrossBackends`):**
   - Before calling `getFileInfo`, if either `sourceConnectionId` or `destinationConnectionId` is SMB, run one bounded, cancelable `authSession.refreshIfNeeded({ signal: authTimed.signal })` (using `OIDC_REFRESH_REQUEST_TIMEOUT_MS`, see Workstream 2).
   - Running this step up front gives cold OIDC refreshes their own budget instead of consuming the SMB `getFileInfo` deadline.
2. **Source and conflict metadata lookups (`getFileInfo`):**
   - Add an internal Axios request config flag `_skipProactiveRefresh?: boolean` (alongside existing `_oidcRetried` / `_oidcExchangePending` in [api.ts](../frontend/src/services/api.ts)), exposed through an optional `skipProactiveRefresh?: boolean` option on `getFileInfo`.
   - Pass `{ signal: metadataTimed.signal, skipProactiveRefresh: authSession.hasUsableAccessToken() }` (created via `createTimedSignal(options.signal, TRANSFER_METADATA_TIMEOUT_MS)`) to source `this.getFileInfo(sourceConnectionId, sourcePath, ...)` in `transferAcrossBackends` after the up-front refresh step has already run. This prevents `this.api`'s request interceptor from rejoining a stalled proactive refresh and burning the metadata deadline a second time when falling back to a still-usable token.
   - Apply the exact same `createTimedSignal(options.signal, TRANSFER_METADATA_TIMEOUT_MS)` bound (and `skipProactiveRefresh: authSession.hasUsableAccessToken()`) to both 409 conflict lookups: `handleServerTerminalMessage` ([api.ts](../frontend/src/services/api.ts)) and `resolveTransferResponse` ([api.ts](../frontend/src/services/api.ts), passing `options.signal` from `publishBrowserFile`).
   - For all other cancelable Axios requests (where `_skipProactiveRefresh` is not set), `this.api`'s request interceptor still forwards `config.signal` to `authSession.refreshIfNeeded({ signal })` (Workstream 2), so deadline and user cancel cover both refresh/Web Lock wait and the HTTP request itself.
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
7. **Source block-production deadline (accounting for slow SMB writes only):**
   - Start one `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` (`120 s`) timer as soon as `ready` is received. It covers post-`ready` `authSession.refreshIfNeeded` (if needed), `fetchRawFileStream()` headers, and all `reader.read()` chunks required to accumulate and send the first complete WebSocket frame (one block up to `maxBlockSize`, or `finish`).
   - Record `sentAt = performance.now()` right before `ws.send(block)` and **pause/clear** the source block timer while `sendBlockAndAwaitAck` waits for the destination's `ack` (so a slow destination write is bounded by `nextSocketEvent(INACTIVITY_TIMEOUT_MS)` and never misattributed to the source).
   - When `ack` arrives:
     - For **Companion destinations** (`isLocalDrive(destinationConnectionId)` / `direction === "smb-to-local"`): Companion starts its `180 s` receive wait only *after* sending `ack` ([handlers.rs](../companion/src-tauri/src/server/handlers.rs)), so always reset the next block's budget to the full `TRANSFER_SOURCE_BLOCK_DEADLINE_MS` (`120 s`). Do not subtract `ackElapsedMs` (a slow `150 s` local write would otherwise leave less than SMB's `30 s` chunk read timeout).
     - For **SMB destinations** (`!isLocalDrive(destinationConnectionId)` / `direction === "local-to-smb"`): `_read_transfer_frames()` ([browser.py](../backend/app/api/browser.py)) queues the block and starts its next `180 s` `websocket.receive()` wait *while* SMB is still writing that block, so compute `ackElapsedMs = performance.now() - sentAt` and derive the next block's budget from the remaining SMB window:
       - `remainingMs = Math.max(0, INACTIVITY_TIMEOUT_MS - ackElapsedMs)`
       - `nextBlockBudgetMs = Math.min(TRANSFER_SOURCE_BLOCK_DEADLINE_MS, remainingMs > TRANSFER_SOURCE_DEADLINE_MARGIN_MS ? remainingMs - TRANSFER_SOURCE_DEADLINE_MARGIN_MS : Math.max(1_000, Math.floor(remainingMs / 2)))`
       - Example: fast SMB write (`~0 s`) -> `120 s`; slow `110 s` SMB write (`70 s` left on server) -> `55 s` (`15 s` before server timeout); `120 s` SMB write (`60 s` left) -> `45 s`.
   - Start the next block's timer with `nextBlockBudgetMs` only after `ack` returns to reading (never reset on individual small HTTP chunks).
   - **Disarm before `finish`:** Clear the source block timer unconditionally inside the stream loop's `finally` block (alongside `await reader.cancel()` and strictly **before** `finishSent = true; ws.send({ type: "finish" })`), as well as in the outer `finally`. This explicitly hands off from the source deadline to the `180 s` publication result wait (`nextSocketEvent(INACTIVITY_TIMEOUT_MS)`), even for 0-byte files or exact `maxBlockSize` multiples, so a slow valid commit result completes cleanly and a missing result stays `outcome_unknown` (never `source_read_failed`).
   - On expiry (while still reading the source before `finish`), mark `sourceBlockTimedOut = true`, abort `sourceAbortController`, send WebSocket `cancel`, and return `failed("source_read_failed", ..., "stream")`.
8. **Verified source delete (`removeVerifiedSourceFile`) and error body parsing:**
   - Pass `{ signal }` (wrapped with `OIDC_REFRESH_REQUEST_TIMEOUT_MS`) to `authSession.refreshIfNeeded` before dispatching `POST /remove-verified-file`.
   - If proactive refresh times out or fails transiently while `authSession.hasUsableAccessToken()` is still `true`, continue with the still-usable token so the move can finish. Otherwise, **always** return `retained(...)` (`completed_with_source_retained`) on user cancel, refresh timeout, transient auth outage, `refresh-uncertain` with expired token, or confirmed auth failure—never return `failed()` after destination publication.
   - Wrap **both** `fetch(deleteUrl, ...)` **and** `parseErrorResponse(response)` under one timer-only signal (`createTimedSignal(undefined, TRANSFER_VERIFIED_DELETE_TIMEOUT_MS)` = `195 s`), calling `dispose()` in `finally` after body parsing completes.
   - After `parseErrorResponse(response)`, check `if (deleteTimed.timedOut()) return uncertain();` **before** checking `detail`, `code`, or HTTP status branches, so a timed-out error body read never misclassifies an uncertain delete as `retained(...)` or `isOlderCompanionMissingRoute`.

---

### Workstream 2: Bound OIDC Token Refresh, Web Lock Acquisition, and Caller-Scoped Cancellation

**Target files:**
- [frontend/src/services/authSession.ts](../frontend/src/services/authSession.ts)
- [frontend/src/services/api.ts](../frontend/src/services/api.ts)

#### 2.1 Add Separate HTTP Request and Web Lock Acquisition Timeouts

- Define two named constants in [authSession.ts](../frontend/src/services/authSession.ts):
  - `export const OIDC_REFRESH_REQUEST_TIMEOUT_MS = 45_000;` — passed as `timeout` to `this.refreshClient`.
    - Rationale: `OIDC_REFRESH_LEASE_SECONDS = 45` ([oidc_browser_session.py](../backend/app/services/oidc_browser_session.py)) only prevents concurrent reuse of a refresh token whose outcome is unknown; it does **not** cancel an active server request. The actual server upper bound for a cold refresh is the sum of up to 4–5 sequential provider HTTP calls (discovery, JWKS, token exchange, optional JWKS reload, optional UserInfo, each with `3 s` connect + `5 s` read in [oidc_http.py](../backend/app/services/oidc_http.py), totaling ~`32–40 s`) plus `OIDC_REFRESH_WAIT_SECONDS = 2` ([auth.py](../backend/app/api/auth.py)). Setting `45 s` covers that full cold-refresh path plus margin while ensuring dead post-standby sockets still fail cleanly.
  - `export const OIDC_REFRESH_LOCK_TIMEOUT_MS = 50_000;` — internal lock-acquisition deadline inside `performRefresh(generation)` ([authSession.ts](../frontend/src/services/authSession.ts)).
    - Rationale: `refreshClient`'s Axios timeout starts only *after* `navigator.locks.request("sambee-oidc-refresh", ...)` grants the lock. Non-transfer callers without a caller signal (such as `bootstrap()` or `refreshAfterReturn()`) would otherwise wait indefinitely if another tab holds the lock.
    - Implementation: Inside `performRefresh(generation)`, capture `const tokenBeforeRefresh = this.accessToken;`, create a dedicated internal `lockController = new AbortController()` + `setTimeout(..., OIDC_REFRESH_LOCK_TIMEOUT_MS)`, and pass `{ mode: "exclusive", signal: lockController.signal }` to `navigator.locks.request(...)`. Never wire this lock controller to any individual caller's cancel signal.
    - Clear the lock timer immediately when the lock callback enters `performRefreshRequest(generation)`.
    - **Generation and token guard on lock timeout:** In the lock-timeout catch branch, mirror `performRefreshRequest`'s existing guard before mutating state or timers:
      - If `generation !== this.loginGeneration`, throw `new AuthSessionError("unauthenticated", "An earlier refresh was superseded by a new sign-in.")` without modifying `this.state` or scheduling a retry.
      - If `this.accessToken !== tokenBeforeRefresh`, throw without modifying `this.state` or scheduling a retry.
      - Only when `generation === this.loginGeneration && this.accessToken === tokenBeforeRefresh`, set `this.state = "transiently-unavailable"`, call `this.scheduleRefresh(REFRESH_RETRY_DELAY_MS)`, and throw `new AuthSessionError("transient", "The authentication service is unavailable.")`.

#### 2.2 Support Caller-Scoped `AbortSignal` and Distinguish Transient Outages, `refresh-uncertain`, and Confirmed Auth Errors

- Update both `requestRefresh(options?: { newLogin?: boolean; signal?: AbortSignal }): Promise<AuthToken>` and `refreshIfNeeded(options?: { signal?: AbortSignal }): Promise<void>` in [authSession.ts](../frontend/src/services/authSession.ts).
- When `options?.signal` is provided:
  - Check `options.signal.throwIfAborted()` (or reject cleanly with an `AbortError`) before awaiting the shared `this.refreshPromise`.
  - Race the caller's wait against an abort listener on `options.signal` (cleaning up the listener in `finally`). Because `this.refreshPromise` wraps both `navigator.locks.request(...)` and `this.refreshClient.post(...)`, this single race lets any caller stop waiting immediately across both lock acquisition and HTTP execution.
  - **Do not abort the shared `this.refreshPromise`, `lockController`, or underlying HTTP request.** Other concurrent API calls and tabs still receive the refreshed token without causing duplicate OIDC refresh-token rotations.
- Forward `config.signal` (when it is an `AbortSignal`) in **both** `this.api` Axios interceptors ([api.ts](../frontend/src/services/api.ts)):
  - **Request interceptor:** Pass `{ signal }` to `authSession.refreshIfNeeded({ signal })` when `_skipProactiveRefresh` is not set.
  - **`401` safe-GET response interceptor:** Extract `signal = config.signal instanceof AbortSignal ? config.signal : undefined`. If `signal?.aborted`, reject immediately. Pass `signal ? { signal } : undefined` to `authSession.requestRefresh(...)`. In `.then()`, reject immediately if `signal?.aborted` before sending `this.api.request(retryConfig)`. In `.catch()`, reject immediately if `signal?.aborted || isLocalAbortError(refreshError)` **before** calling `startControlledReauthentication()` (preventing user cancel or a metadata deadline from triggering a retry or `/login` redirect).
- At **pre-publication** cross-backend transfer refresh calls (`transferAcrossBackends` up-front refresh and post-`ready` refresh — **not** `removeVerifiedSourceFile`, which keeps `completed_with_source_retained` per Workstream 1.3 item 8):
  - If `options.signal?.aborted`: return `cancelled()`.
  - If a refresh timeout (`authTimed.timedOut()`), transient `AuthSessionError("transient")`, or `AuthSessionError("refresh-uncertain")` occurs while `authSession.hasUsableAccessToken()` is still `true`: continue with the still-usable access token (matching [companion.ts](../frontend/src/services/companion.ts)), and pass `skipProactiveRefresh: true` to subsequent transfer `getFileInfo` calls so the Axios interceptor does not rejoin the same stalled refresh.
  - If `!authSession.hasUsableAccessToken()`:
    - On `authTimed.timedOut()` or `AuthSessionError("transient")`: return `failed("auth_failed", "The authentication service is temporarily unavailable. Wait a moment and try again.", phase, true)` (**`retryable: true`** -> `errorAuthTemporarilyUnavailable`).
    - On `AuthSessionError("refresh-uncertain")`, `authSession.getState() === "refresh-uncertain"`, `AuthSessionError("reauthentication-required" | "unauthenticated")`, or server HTTP `401`: return `failed("auth_failed", ..., phase, false)` (**`retryable: false`** -> `errorAuthFailed`, advising the user to sign in again because waiting and retrying will not restore an expired `refresh-uncertain` session).

---

### Workstream 3: Observe Pre-`ready` Client Disconnect / Cancel on Both Destination Backends

**Target files:**
- [backend/app/api/browser.py](../backend/app/api/browser.py)
- [companion/src-tauri/src/server/handlers.rs](../companion/src-tauri/src/server/handlers.rs)

#### 3.1 SMB Backend (`browser.py`)

In `transfer_ws_endpoint` ([browser.py](../backend/app/api/browser.py)):
- **Fix handshake slot leak:** Move `await websocket.accept()` **inside** the `try: ... finally: release_slot()` block (tracking `accepted = False`, setting `accepted = True` right after `accept()`, and guarding `websocket.close(code=1000)` in `finally` with `if accepted and not disconnected:`). Currently `consume_ticket()` reserves a per-share slot before `accept()`, so a client disconnect or connect-timeout abort during `accept()` leaks the slot permanently.
- Currently, `_read_transfer_frames()` starts only inside `on_stage_ready()`, after `backend.get_file_info()` and `smbclient.open_file()` complete.
- Add an explicit pre-`ready` disconnect/cancel watcher with a strict single-owner handoff to `_read_transfer_frames()`:
  - Run `_publish_staged_destination_stream` in an explicit `publish_task = asyncio.create_task(...)` and run a lightweight `pre_ready_watcher` task waiting on `websocket.receive()` while pre-`ready` SMB setup (`get_file_info` and `open_file`) runs.
  - Maintain `handoff_started = False` and `watcher_outcome: Literal["cancelled", "disconnected"] | None = None`.
  - Add a small helper `stop_pre_ready_watcher()` that cancels and awaits `pre_ready_watcher` (no-op if already stopped). Inside its `except asyncio.CancelledError:` block, check `current = asyncio.current_task(); if current is not None and current.cancelling() > 0: raise` so it suppresses **only** the watcher's own cancellation—never the calling task's cancellation during shutdown (a blanket catch would let `on_stage_ready()` continue and send `ready`).
  - If `pre_ready_watcher` receives `websocket.disconnect`, `WebSocketDisconnect`, or a `cancel` control frame **before** `handoff_started` becomes `True`, it sets `watcher_outcome` (`"cancelled"` or `"disconnected"`) and calls `publish_task.cancel()`.
  - At the very start of `on_stage_ready()` (before sending `ready` or starting `_read_transfer_frames()`):
    1. Set `handoff_started = True`.
    2. Call `await stop_pre_ready_watcher()` so no other coroutine holds `websocket.receive()`.
    3. If `watcher_outcome == "cancelled"`, raise `_TransferStreamCancelled(...)`. If `watcher_outcome == "disconnected"`, set `disconnected = True` and raise `_TransferStreamDisconnected(...)`.
    4. Otherwise, send `{"type": "ready", ...}` and start `_read_transfer_frames()`.
  - **Acceptance boundary (before handoff vs after handoff):** In [smb.py](../backend/app/storage/smb.py), `stage_opened = True` flows synchronously into `await on_stage_ready()` with no intervening `await`, so the real cancellation boundary is **before handoff** vs **after handoff**:
    - Cancellations accepted by `pre_ready_watcher` **before handoff starts** suppress `ready`. If `publish_task` was still in pool setup, `get_file_info`, or blocked `open_file` (`stage_opened == False`), [smb.py](../backend/app/storage/smb.py) disposes any late open via `_retain_move_cleanup` and `release_slot()` runs immediately. If `open_file` had already resolved on the same event-loop turn (`stage_opened == True`), `on_stage_ready()` observes `watcher_outcome` and raises `_TransferStreamCancelled`/`_TransferStreamDisconnected`, running `smb.py`'s bounded shielded stage close (`5 s`) and delete (`120 s`) before `release_slot()`.
    - Cancellations arriving **after handoff starts** are accepted by `_read_transfer_frames()` after `ready` and exit cleanly through `_TransferStreamCancelled` with the same bounded shielded stage cleanup before `release_slot()`.
  - **`CancelledError` and outer shutdown handling:** Wrap `await publish_task` with `except asyncio.CancelledError:`:
    1. Check `current = asyncio.current_task(); if current is not None and current.cancelling() > 0: raise` **first**. Even when `watcher_outcome` is already set (for example, server shutdown interrupts the outer endpoint while `publish_task` is running shielded SMB cleanup), outer cancellation must always propagate rather than being swallowed as a client cancel.
    2. Only when `current.cancelling() == 0`: map `watcher_outcome == "cancelled"` to `_send_ws_transfer_result(..., status="cancelled")` and `watcher_outcome == "disconnected"` to `disconnected = True`; otherwise re-raise.
  - **Cleanup on every exit path:** Call `await stop_pre_ready_watcher()` in `finally` (and before sending any terminal WebSocket result on early pre-`ready` skips, 409 conflicts, or SMB errors), and cancel `publish_task` in `finally` if still pending on outer shutdown.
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
- [frontend/src/pages/FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx)
- [frontend/src/i18n/resources.ts](../frontend/src/i18n/resources.ts) (plus the 11 locale catalogs and fingerprints under `frontend/src/i18n/`)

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

- Keep `shared/cross-backend-transfer/contract.json` unchanged and distinguish temporary refresh timeouts from confirmed authentication failures in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx):
  - `auth_failed` with `retryable === true` (OIDC refresh timeout or transient auth-service failure when no usable token remains): display a new localized key `fileBrowser.copyMove.errorAuthTemporarilyUnavailable` (`"The authentication service is temporarily unavailable. Wait a moment and try again."`).
  - `auth_failed` with `retryable !== true` (confirmed `401`, `reauthentication-required`, `unauthenticated`, or Companion pairing expiry): keep `fileBrowser.copyMove.errorAuthFailed` (`"Authentication or Companion pairing expired. Sign in or pair Companion again and retry."`).
  - Ticket timeout / WS connect timeout -> `connection_failed` (already localized as `fileBrowser.copyMove.errorConnectionFailed`).
  - `await_ready` timeout -> `destination_write_failed` with clear detail (`"Transfer destination timed out while preparing the file. Wait briefly and try again."`).
  - Source download header / block-production timeout -> `source_read_failed` with clear detail (`"Transfer source timed out while reading the file. Check the source drive or connection and try again."`).
- **Localization requirement:** Add `fileBrowser.copyMove.errorAuthTemporarilyUnavailable` to [resources.ts](../frontend/src/i18n/resources.ts) and all 11 locale catalogs and fingerprints, and validate with `node scripts/validate-localization.mjs --release`.

---

### Workstream 5: Update Developer Documentation

**Target file:**
- [website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md)

Follow the `docs-update` skill when implementing:
- Document the bounded frontend metadata, handshake, `ready`, source-header, ack-adjusted block-production, OIDC refresh/lock, and verified-delete timeouts alongside the existing 180 s wire inactivity timeout.
- Document symmetric pre-`ready` disconnect/cancellation handling, server-acceptance boundaries, and background cleanup boundaries on both SMB and Companion destinations.

---

### Optional Follow-Up (Separate From Core Transport Hardening)

- **Single-file preparing feedback in [CopyMoveDialog.tsx](../frontend/src/components/FileBrowser/CopyMoveDialog.tsx):**
  - Currently, a single-file transfer displays `Copying 1 of 1…` with a static 100% progress bar plus the button spinner while waiting for the first `ack`.
  - If desired as a separate UI polish step, read [settings-form-dialog-pattern/index.md](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md) first and adjust single-item progress presentation so the user sees an indeterminate preparing state until byte progress starts.

---

## Risks, Complexity, and Trade-Offs

| Area | Risk / Complexity | Mitigation |
|---|---|---|
| **Workstream 3 (`browser.py` pre-`ready` handoff)** | **Moderate delicacy.** Two coroutines must never call `websocket.receive()` concurrently; early skips/409s/errors must stop the watcher; and outer shutdown can cancel the endpoint while child cleanup runs after `watcher_outcome` is set. | Enforce `handoff_started` inside `on_stage_ready()`, check `current.cancelling() > 0` before mapping `watcher_outcome` on `CancelledError`, stop and await `pre_ready_watcher` on every exit path, and test before-handoff cancel, after-handoff cancel, pre-ready 409/error exits, and outer shutdown during child cleanup. |
| **Workstream 3 (Companion background `spawn_blocking` work)** | Tokio cannot forcibly kill an already-started blocking filesystem call; `create_parent` may still create an empty parent directory if canceled mid-syscall. | Move synchronous path checks off the async worker so `tokio::select!` remains responsive, rely on `LocalStageSession`'s drop cleanup for stage files, and document parent-creation behavior instead of adding complex rollback logic. |
| **Workstream 3 (SMB NAS wake-up reality)** | Canceling a stuck transfer frees the backend concurrency slot (immediately when accepted pre-open) and stops abandoned work, but cannot speed up a physical NAS that is still spinning up drives. | Pair with the `65 s` `ready` timeout so genuine spin-up succeeds while dead sockets recover cleanly. |
| **Workstream 1 & 2 (Timeout tuning)** | Too-short timeouts could cause false failures on slow VPNs, cold NAS drives, or cold OIDC IdP refreshes. | Derive every client timeout from the full server path plus margin (`45 s` OIDC HTTP vs ~`32–40 s` cold IdP calls + `2 s` wait; `50 s` internal Web Lock acquisition; `45 s` SMB metadata vs `40 s`; `65 s` `ready` vs `55 s`; `70 s` SMB headers vs `65 s`; SMB-only ack-adjusted `120 s` block production vs `180 s` destination inactivity, keeping full `120 s` for Companion; `195 s` verified delete vs `180 s`). |
| **Workstream 2 (Shared OIDC refresh and Web Lock)** | Aborting the shared `refreshPromise` or Web Lock from one caller's cancel signal would break concurrent requests and risk refresh-token rotation races; an old lock timeout could clobber a newer login. | Keep `lockController` strictly internal (`50 s`) with `loginGeneration` + `tokenBeforeRefresh` guards on timeout, race only each caller's wait against `options.signal`, and let the shared `refreshPromise` finish within its `45 s` HTTP timeout. |

---

## Verification and Test Plan

Run only focused, fast test suites covering each modified component:

### 1. Frontend (`frontend/`)

- **Files to update:**
  - [frontend/src/services/__tests__/api.test.ts](../frontend/src/services/__tests__/api.test.ts):
    - Source `getFileInfo` and 409 conflict `getFileInfo` lookups (`handleServerTerminalMessage` and `resolveTransferResponse`) receive bounded, cancelable signals; when up-front refresh already ran with a usable token, `skipProactiveRefresh` prevents `this.api`'s interceptor from rejoining the same stalled refresh and burning the metadata deadline.
    - When SMB `getFileInfo` gets a `401` and enters the safe-GET response interceptor while `authSession.requestRefresh()` is pending, canceling or hitting the metadata deadline stops the wait immediately, sends no retry, does not trigger `startControlledReauthentication()`, and leaves the shared `refreshPromise` running.
    - Ticket timeout covers both `fetch()` and `ticketResponse.json()` / `parseErrorResponse()`, distinguishing user cancel (`cancelled`), timeout (`connection_failed`, retryable), and genuine invalid JSON (`protocol_error`), and never misclassifying a timed-out `404` body as `companion-update-required`.
    - WebSocket `openPromise` timeout closes socket, returns `connection_failed`, and logs phase `"connect"`.
    - `start` -> `ready` wait uses `TRANSFER_START_READY_TIMEOUT_MS` (`65 s`), not `180 s`.
    - `createTimedSignal` with an already-aborted parent produces an already-aborted signal with no timer started: if the destination WebSocket closes during post-`ready` auth, assert that no network request is dispatched for `viewer/{source}/download` (either `fetch()` is not called, or it receives an already-aborted `signal` and rejects without sending a request).
    - `fetchRawFileStream` times out at `TRANSFER_SOURCE_HEADERS_TIMEOUT_MS` (`70 s`) if response headers stall; once headers arrive, clearing the header timer (`clearTimer()`) keeps the parent abort link active so user cancel, destination close, and block-production deadline still abort a pending `reader.read()`.
    - Block-production deadline starts at `ready` (`120 s`), does not reset on small trickling HTTP chunks, pauses while waiting for destination `ack`, subtracts elapsed `ack` duration **only for SMB destinations** (testing a `110 s` SMB `ack` followed by a source stall -> `source_read_failed` at `55 s` after `ack`, AND testing a `150 s` Companion `ack` -> full `120 s` budget retained).
    - Source block deadline is disarmed before sending `finish` (tested on exact 1 MiB / 0-byte transfers): a valid `result` arriving after the old `120 s` source deadline (e.g., at `150 s`) completes cleanly, and no `result` arriving within `180 s` returns `outcome_unknown` (`uncertainPhase: "publication"`), not `source_read_failed`.
    - Pre-publication OIDC refresh timeout or transient failure continues when `hasUsableAccessToken()` is `true`, and returns `category: "auth_failed", retryable: true` when no usable token remains; expired `refresh-uncertain` and confirmed auth failures return `retryable: false`.
    - `removeVerifiedSourceFile` keeps returning `completed_with_source_retained` (never `failed`) on any auth failure or refresh timeout when no usable token remains, continues on proactive refresh timeout if `hasUsableAccessToken()` is `true`, keeps its `195 s` timer active through `parseErrorResponse()` (resolving to `outcome_unknown` on timeout), and ignores user cancel after dispatch.
    - User cancellation after delay logs a `WARN` entry with `{ direction, phase, elapsedMs, bytesSent }` and no file paths.
  - [frontend/src/services/__tests__/authSession.test.ts](../frontend/src/services/__tests__/authSession.test.ts):
    - `refreshClient` is configured with `OIDC_REFRESH_REQUEST_TIMEOUT_MS` (`45 s`).
    - `performRefresh()` times out internal Web Lock acquisition at `OIDC_REFRESH_LOCK_TIMEOUT_MS` (`50 s`) for callers without a cancel signal (such as `bootstrap()`), setting `transiently-unavailable` and throwing `AuthSessionError("transient")`, and clears the lock timer as soon as the lock is granted.
    - An expired Web Lock wait from an older `loginGeneration` (or superseded `accessToken`) throws without overwriting the new session's `"active"` state or refresh timer.
    - Both `refreshIfNeeded({ signal })` and `requestRefresh({ signal })` unblock promptly when `signal` aborts while waiting on either `navigator.locks.request` or `refreshClient.post`, without aborting `lockController` or the shared `refreshPromise` for other callers.
  - [frontend/src/pages/__tests__/FileBrowser-transferPolicies.test.ts](../frontend/src/pages/__tests__/FileBrowser-transferPolicies.test.ts) (or focused `FileBrowser` test):
    - `auth_failed` with `retryable: true` displays `fileBrowser.copyMove.errorAuthTemporarilyUnavailable`; `auth_failed` with `retryable: false` displays `fileBrowser.copyMove.errorAuthFailed`.
- **Commands:**
  - `npx vitest run src/services/__tests__/api.test.ts src/services/__tests__/authSession.test.ts` (from `frontend/`)
  - Type-check / lint via the repository's existing frontend commands.

### 2. Backend (`backend/`)

- **File to update:**
  - [backend/tests/test_cross_backend_transfer.py](../backend/tests/test_cross_backend_transfer.py):
    - Disconnect or exception during `websocket.accept()` releases the consumed `transfer_ticket_store` slot (`active_count_for_share == 0`) without attempting to send a close frame on an unaccepted socket.
    - Cancel or disconnect accepted **before handoff** (while blocked in `get_file_info` or `open_file`, before `stage_opened = True`, without adding artificial pauses) -> `ready` is not sent, `CancelledError` maps to `"cancelled"` result or clean disconnect, `transfer_ticket_store` slot is released immediately, and late stage disposal runs cleanly.
    - Cancel or disconnect accepted **after handoff** (arriving after `handoff_started = True` and read by `_read_transfer_frames()` after `ready`) -> exits cleanly via `_TransferStreamCancelled` with stage cleanup and slot release, with no concurrent `websocket.receive()` errors.
    - Pre-`ready` 409 conflict, skip, or SMB error stops and awaits `pre_ready_watcher` cleanly before sending the terminal result and closing the WebSocket.
    - Outer endpoint shutdown (`CancelledError` with `current.cancelling() > 0`) **while stopping the watcher or waiting on child cleanup** (both when `watcher_outcome` is already set and when `watcher_outcome is None`) -> `CancelledError` propagates instead of being swallowed, `publish_task` is canceled (never continuing to send `ready`), and `release_slot()` still runs.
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

- Run `node scripts/validate-localization.mjs --release` after adding `fileBrowser.copyMove.errorAuthTemporarilyUnavailable` across all 11 locale catalogs and fingerprints.
- Verify docs build/checks per the `docs-update` skill for [file-operations-and-edit-locking/index.md](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md).

---

## Recommended Implementation Order

1. **Workstream 2 (OIDC refresh HTTP + internal Web Lock timeouts + caller-scoped cancel + Axios interceptor forwarding):** Small, self-contained, immediately protects the entire app after standby.
2. **Workstream 1 + Workstream 4 (Frontend transfer timeouts, split `clearTimer`/`dispose`, ack-adjusted block-production deadline, response-body timeouts, retryable temporary auth error, phase logging):** Highest direct user impact for both `local-to-smb` and `smb-to-local`.
3. **Workstream 3 (Backend SMB + Companion pre-`ready` disconnect/cancel handling, server-acceptance handoff, watcher teardown on all exits, blocking-work offload):** Symmetric server-side cleanup and explicit handoff guarantees.
4. **Workstream 5 (Developer documentation update):** Keep architecture docs aligned with the implemented timeouts and cancellation behavior.
