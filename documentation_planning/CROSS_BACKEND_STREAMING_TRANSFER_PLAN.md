# Streaming copies and moves between SMB and local drives

Status: Proposed

## Problem

Copying a file from SMB to a local drive can fail with "The transfer outcome is unknown. Both locations were refreshed." This occurred with Sambee and Companion 3.0.22 in production and with the 4.0 development code. Both versions use the same [browser relay](../frontend/src/services/api.ts).

The browser can read the source as a stream. The failure is on the second leg. Sambee checks whether the browser can construct a request with a `ReadableStream` body. That check does not establish whether the browser can send it to the destination. Companion serves HTTP/1.1 on localhost. Chromium and Firefox 162 reject the streaming upload on this connection. The same problem can affect copies to an SMB backend behind an HTTP/1.1 proxy, even over HTTPS.

### Why it appeared recently

- [#299](https://github.com/sambee-app/sambee/pull/299) introduced the browser relay. [#300](https://github.com/sambee-app/sambee/pull/300) added a whole-file `Blob` fallback when the browser fails the request construction check.
- [#367](https://github.com/sambee-app/sambee/pull/367) fixed ordinary file uploads over HTTP/1.1. It did not change the relay for copies and moves.
- [Firefox 162 enabled streaming requests by default](https://bugzilla.mozilla.org/show_bug.cgi?id=2089458). In a controlled HTTP/1.1 test, Firefox 159 selected the fallback. Firefox 162 passed the check, but the receiver saw no streaming POST. A fixed-size POST delivered all 756,640 bytes. Chromium also rejected the streaming request to Companion.

This reproduces the transport failure, not every possible cause of the dialog message. The current UI also shows this message when the destination cannot confirm whether it published a file.

## Decision

**Keep the browser between the two providers. Keep the HTTP source download. Replace only the destination upload with one dedicated WebSocket per file.**

| Direction | Browser reads from | Browser writes to |
| --- | --- | --- |
| SMB to local | Sambee server via HTTP download | Companion via WebSocket on localhost |
| Local to SMB | Companion via HTTP download | Sambee server via WebSocket |

Neither provider needs a network connection to the other. The browser must stay open during the transfer. Apply this design to regular files, including files in directory copies and moves. Keep directory traversal, same-provider transfers, archive operations and ordinary browser uploads unchanged.

### Why this approach

- A bounded block and an acknowledgment limit memory use when the destination is slower than the source. The browser never needs to store the whole file in memory or on disk.
- The connection owns the staged write. Separate HTTP requests per block would require a way to locate, order and expire writes across requests and workers.
- A short authenticated HTTP ticket request starts each transfer socket. That keeps long-lived credentials out of WebSocket URLs, enforces browser `Origin` checks and exposes real HTTP status codes (such as `404` on an older Companion or `401`/`403` on auth errors) that browser WebSocket handshakes hide.
- A separate connection keeps binary data off the directory notification channel and lets the browser cancel one file independently.
- One transport works across browsers. No browser detection, protocol probing, automatic replay or direct Companion-to-server connection is necessary.

**Trade-offs:** The destination must accept WebSocket upgrades. For local-to-SMB transfers, the reverse proxy must forward the new route. Waiting for each acknowledgment limits throughput on high-latency links. Measure this before adding parallelism. The destination still needs space for the staged file. Do not add resume support or a persistent transfer service.

## Transfer contract

Use two versioned destination routes on both providers:

- `POST /api/browse/{target}/transfer-ws/v1/ticket`: Authenticated HTTP endpoint that checks the browser `Origin` header, write access and SMB concurrency admission, then returns a single-use short-lived ticket (30 s TTL). Store tickets in a bounded in-memory map on each provider (the backend runs `--workers 1` in [the Dockerfile](../Dockerfile), and Companion is single-process; clear Companion tickets for an origin on unpair).
- `GET /api/browse/{target}/transfer-ws/v1?ticket=<ticket>`: Dedicated WebSocket upgrade route. Both providers require the HTTP `Origin` header to match the ticket origin and target, then consume the ticket atomically before accepting the upgrade. Never pass long-lived JWTs or replayable HMAC signatures in WebSocket URLs.

The target identifies the SMB connection or local drive. Use small JSON control messages and binary messages for file data. A connection accepts exactly one file.

| Step | Sender | Message and required behavior |
| --- | --- | --- |
| Ticket | Browser | Call `POST .../transfer-ws/v1/ticket` over authenticated HTTP. Destination checks auth, `Origin`, write access and concurrency admission, and returns a single-use ticket or an explicit HTTP error (`401`, `403`, `404`, `503`). |
| Start | Browser | Open the WebSocket with `?ticket=<ticket>`. Send `start` with destination path, expected byte count, source modification time and conflict policy. |
| Accept | Destination | Re-verify live authorization, write access, path and conflict policy. Return `ready` with the maximum block size, or a terminal result such as skip or conflict. |
| Transfer | Browser | Read the source incrementally. Send one nonempty binary block no larger than the limit. Wait for `ack` before sending the next block. |
| Acknowledge | Destination | After the staged writer accepts the block, return `ack` with the cumulative byte count. This is progress, not confirmation of publication. |
| Finish | Browser | Send `finish` only after clean source EOF and an exact byte count. For an empty file, send `finish` after `ready` and clean EOF. |
| Publish | Destination | Require `finish` and an exact byte count. Re-verify live authorization, write access and target policy, publish the stage and send the existing transfer result. Close the connection. |

Start with a maximum binary message size of 1 MiB (`1,048,576` bytes). Define the limit once per provider, advertise it in `ready` and enforce it at both the WebSocket decoder and writer: pass `--ws-max-size 1048576` to Uvicorn in [the Dockerfile](../Dockerfile) and dev/test server startup, and set `.max_message_size(1_048_576)` and `.max_frame_size(1_048_576)` on Companion's Axum `WebSocketUpgrade`. Enforce a separate smaller application limit (for example 16 KiB) on JSON control messages and bound receive queues. Coalesce small source reads and split large reads. Do not use an unbounded queue or treat `WebSocket.send()` as proof of delivery. Use byte counters that cannot wrap at 4 GiB. Preserve exact sizes across the wire and reject imprecise metadata rather than rounding it.

Keep Uvicorn's default 20 s WebSocket pings active so reverse proxies keep the connection alive during slow SMB writes. Benchmark `permessage-deflate` enabled versus `--no-ws-per-message-deflate` on `--workers 1` before finalizing the server flag. Cap concurrent SMB transfer sockets per share (for example 4, well below the SMB pool's 16 source admissions) and reject excess requests with HTTP `503` at `POST .../ticket`.

### Authorization lifecycle on long transfers

Refresh browser credentials before each file's ticket request and source download (including inside directory transfers). Inside the transfer socket, do not re-check the original JWT expiry on every message; an OIDC access token expires after 60 minutes while a large transfer can run longer. Instead, re-verify live authorization at `start` and `before_commit`:

- **Backend**: Using the ticket's `BrowserAuthentication` context, confirm in the database that the user is active and not expired, `token_version` still matches, the OIDC browser session (when present) still passes `validate_browser_session` (valid across access-token rotations) and SMB write access still holds.
- **Companion**: Confirm `pairing.is_origin_paired(&origin)`.

### Failure rules

| Event | Required behavior |
| --- | --- |
| Source read fails, user cancels, or connection closes before `finish` | Stop reading, close the connection and discard the stage. Report failure or cancellation. Never publish on socket EOF, even if all expected bytes arrived. |
| Invalid message order, oversized block or control message, incorrect acknowledgment or size mismatch | Stop the transfer, report the specific error and discard the uncommitted stage. |
| Destination reports a known failure, skip or conflict (including pre-commit stage-open errors) | Preserve the existing result and conflict workflow. A new attempt must use a new ticket, a new connection and a fresh source stream. |
| Connection is lost after `finish` was sent but before confirmation, or publication is uncertain (including SMB commit-phase `SMBMutationUncertain`) | Keep the source, refresh the affected locations and ask the user to check the destination. Do not retry automatically. |
| Destination confirms completion (move only) | Check cancellation first; if cancelled, keep the source. Otherwise run stateless fingerprint-verified file deletion (`POST /api/browse/{target}/remove-verified-file`) using the handle-derived fingerprint returned by the source download. Never call recursive `deleteItem`. |
| Verified source deletion confirms source is unchanged (for example `403`, `409 source_changed`/`not_a_file`, or `404` on an older Companion) | Return `completed_with_source_retained` (`source: unchanged`, `destination: mutated`). Report that the copy exists and the original file was kept. |
| Source deletion outcome is uncertain (network loss, timeout, `5xx`, or `409 mutation_uncertain`) | Return `outcome_unknown` (`source: unknown`, `destination: mutated`). Refresh both locations, ask the user to check whether the original was removed and never retry deletion automatically. |

Use an inactivity timeout above worst-case single-block write and flush latency (for example 180 s, above the 120 s SMB write timeout), not a total file transfer deadline. Release file handles and connections on every exit path. Use cancellation-safe late-open cleanup and shielded stage cleanup on SMB, and a `Drop` guard on Companion stage files so dropped futures still remove uncommitted stages. Log cleanup failures. Preserve the effects of earlier files in a directory operation.

## Implementation steps

### 1. Define the shared contract and tests

1. Specify the ticket exchange, message fields, binary and control-frame byte limits, state transitions, source-fingerprint delete contract and terminal results in shared test fixtures. Include zero bytes, more than 4 GiB, premature disconnect after the last byte, conflict at publication, SMB commit-phase uncertainty vs pre-commit stage errors, mid-transfer token expiry/revocation and move-source races.
1. Map terminal results to [the existing storage contracts](../frontend/src/services/storageContracts.ts). Keep transport errors separate from lost publication confirmation, confirmed source retention and uncertain source deletion.
1. Enforce explicit HTTP `Origin` validation and single-use ticket consumption on both providers. Authorize the destination separately from the source. Do not give the directory notification socket write access.

### 2. Adapt the destination writers and source move guard

1. In [Companion's handlers](../companion/src-tauri/src/server/handlers.rs) and [the server router](../companion/src-tauri/src/server/mod.rs):
   - Register `POST /api/browse/{drive}/transfer-ws/v1/ticket` inside `authenticated_routes` (reusing header HMAC `auth::require_auth`), store tickets in memory with a 30 s TTL and clear an origin's tickets on unpair.
   - Register `GET /api/browse/{drive}/transfer-ws/v1` alongside `ws_routes` (outside header-only `authenticated_routes`). Require the HTTP `Origin` header to match the ticket origin, consume the ticket atomically and set `.max_message_size(1_048_576)` and `.max_frame_size(1_048_576)` on `WebSocketUpgrade`.
   - Separate the HTTP body reader from staged write and publication logic, wrap the stage path in an RAII `Drop` guard and re-check `pairing.is_origin_paired(&origin)` at `start` and `before_commit`. Reuse path validation, conflict handling, staging, final promotion and directory updates.
   - Emit `X-Sambee-Source-Fingerprint` from the opened file handle in `viewer_download` (expose it in CORS `expose_headers`), and add `POST /api/browse/{drive}/remove-verified-file` to verify `(file_id/dev+ino, size, modified_ns)` without following links before deleting only a regular file.
1. In [the SMB browser API](../backend/app/api/browser.py), [the SMB storage backend](../backend/app/storage/smb.py), [the viewer API](../backend/app/api/viewer.py) and [the Dockerfile](../Dockerfile):
   - Add `POST /api/browse/{connection_id}/transfer-ws/v1/ticket` protected by [get_current_browser_authentication_with_auth_check](../backend/app/core/security.py), connection write-access check, `Origin` check (matching configured `public_url` when set, or the request host with `http`/`https` when behind a reverse proxy without `public_url`, plus `DEV_CORS_ORIGINS` in development) and a per-share concurrency cap (for example 4 active transfer sockets, returning HTTP `503` when full).
   - Add `GET /api/browse/{connection_id}/transfer-ws/v1` verifying the HTTP `Origin` header and consuming the ticket atomically. Re-check live user/OIDC-session/write authorization at `start` and `before_commit` instead of copying the notification socket's per-message JWT-expiry check.
   - Extract the destination logic from `stream_transfer_to_new_item` so HTTP and WebSocket handlers supply an asynchronous byte stream to `stage_and_commit_new_file_from_stream`. Track the commit phase explicitly so commit-phase [SMBMutationUncertain](../backend/app/storage/smb_errors.py) maps to `outcome_unknown` (while pre-commit stage-open uncertainty maps to `failed` with `destination: unchanged`, and `SMBConnectionRetired` maps to a retryable failure). Add late-open disposal and shielded stage cleanup on cancellation or shutdown.
   - Pass `--ws-max-size 1048576` in [the Dockerfile](../Dockerfile) and dev/test Uvicorn startup.
   - Emit `X-Sambee-Source-Fingerprint` from the opened handle in `_stream_download_file`, and add `POST /api/browse/{connection_id}/remove-verified-file` that opens the path with `FILE_OPEN_REPARSE_POINT | FILE_NON_DIRECTORY_FILE | DELETE`, verifies basic/internal/standard metadata on that same handle and marks it for deletion with `FileDispositionInformation`.
1. In both adapters, yield a normal end of the byte stream **only** on valid `finish`. Treat all other disconnects as errors. Send acknowledgments as the writer consumes blocks. Test that a writer failure cannot leave a sender waiting indefinitely.
1. Retain the HTTP `transfer-stream` endpoint for ordinary uploads and older clients. Do not duplicate file publication logic in the socket handlers.

### 3. Switch the browser relay

1. In [the API service](../frontend/src/services/api.ts), call `authSession.refreshIfNeeded()` ([authSession.ts](../frontend/src/services/authSession.ts)) before each file's ticket request and source download. Keep source metadata checks and `fetchRawFileStream`, and capture `X-Sambee-Source-Fingerprint` from the download response. Request the single-use ticket, open the destination socket and wait for `ready` before starting the source download. Cancel the source reader on every early exit.
1. Replace `publishTransferStream`'s streaming POST and whole-file fallback with the ticket + bounded WebSocket send loop. Remove the unused feature check. Report progress from acknowledged bytes and connect the existing abort signal to both legs.
1. Keep [copy and move coordination](../frontend/src/pages/FileBrowser/contentOperations.ts) and conflict decisions in the browser. Never delete a source on skip, cancellation, failure or lost confirmation. For moves after destination confirmation, check `signal.aborted`, call `remove-verified-file` instead of `deleteItem`, and separate confirmed source retention from uncertain source deletion.
1. In [the file browser](../frontend/src/pages/FileBrowser.tsx), distinguish connection failure, blocked WebSocket upgrades, older Companion update-required (`404` on `POST .../ticket`), confirmed source retention and uncertain publication or deletion. Localize actionable messages. A failed handshake alone does not prove a version mismatch, and an unreachable provider keeps a generic connection diagnosis. Log the direction, phase and error category without URLs, credentials or file contents.

### 4. Validate and release

1. Run the contract cases against both writers and source guards. Verify `Origin` rejection, single-use ticket expiry and unpair revocation, mid-transfer OIDC token expiry and session/pairing/permission revocation, SMB commit-phase `SMBMutationUncertain` vs pre-commit stage errors, cancellation and dropped-future stage cleanup, SMB pool contention, target changes during transfer, conflict policies, stalled connections, lost final replies and move-source races (modified file, replaced by file or directory, cancelled before delete, uncertain delete outcome).
1. Run real-browser tests in Firefox 162 and Chromium with an HTTP/1.1 receiver. Block direct traffic between Companion and the server. Test both directions, directory transfers, empty files, Unicode names and a slow destination. Verify that directory notifications still work.
1. Transfer a generated file larger than available RAM and 4 GiB. Compare source and destination hashes. Record peak browser and provider memory at two file sizes. Memory must level off rather than grow with bytes transferred. Measure throughput and CPU on localhost and through a representative reverse proxy with `permessage-deflate` on and off (`--workers 1`).
1. Test an older Companion (for example 3.0.22) and a proxy that blocks upgrades. Verify that `POST .../ticket` `404` reports a Companion update requirement, `200` followed by WebSocket `1006` reports a blocked upgrade, and neither case triggers whole-file buffering, a second write or source deletion.
1. Ship both destination routes and verified-delete routes before enabling the new browser relay. Update the developer transfer documentation, proxy requirements (forwarding upgrades on `/api/browse/*/transfer-ws/v1` and ping/timeout expectations) and release notes for the first version that ships the fix.
