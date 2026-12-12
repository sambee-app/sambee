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
- Both providers already support authenticated WebSockets. A separate connection keeps binary data off the directory notification channel and lets the browser cancel one file independently.
- One transport works across browsers. No browser detection, protocol probing, automatic replay or direct Companion-to-server connection is necessary.

**Trade-offs:** The destination must accept WebSocket upgrades. For local-to-SMB transfers, the reverse proxy must forward the new route. Waiting for each acknowledgment limits throughput on high-latency links. Measure this before adding parallelism. The destination still needs space for the staged file. Do not add resume support or a persistent transfer service.

## Transfer contract

Use one versioned destination route on both providers, for example `/api/browse/{target}/transfer-ws/v1`. The target identifies the SMB connection or local drive. Use small JSON control messages and binary messages for file data. A connection accepts exactly one file.

| Step | Sender | Message and required behavior |
| --- | --- | --- |
| Start | Browser | Send `start` with destination path, expected byte count, source modification time and conflict policy. |
| Accept | Destination | Check write access, path and conflict policy. Return `ready` with the maximum block size, or a terminal result such as skip or conflict. |
| Transfer | Browser | Read the source incrementally. Send one nonempty binary block no larger than the limit. Wait for `ack` before sending the next block. |
| Acknowledge | Destination | After the staged writer accepts the block, return `ack` with the cumulative byte count. This is progress, not confirmation of publication. |
| Finish | Browser | Send `finish` only after clean source EOF and an exact byte count. For an empty file, send `finish` after `ready` and clean EOF. |
| Publish | Destination | Require `finish` and an exact byte count. Recheck the target policy, publish the stage and send the existing transfer result. Close the connection. |

Start with a maximum binary message size of 1 MiB. Define the limit once per provider, advertise it in `ready` and enforce it at the WebSocket decoder and writer. Bound control messages and receive queues too. Coalesce small source reads and split large reads. Do not use an unbounded queue or treat `WebSocket.send()` as proof of delivery. Use byte counters that cannot wrap at 4 GiB. Preserve exact sizes across the wire and reject imprecise metadata rather than rounding it.

### Failure rules

| Event | Required behavior |
| --- | --- |
| Source read fails, user cancels, or connection closes before `finish` | Stop reading, close the connection and discard the stage. Report failure or cancellation. Never publish on socket EOF, even if all expected bytes arrived. |
| Invalid message order, oversized block, incorrect acknowledgment or size mismatch | Stop the transfer, report the specific error and discard the uncommitted stage. |
| Destination reports a known failure, skip or conflict | Preserve the existing result and conflict workflow. A new attempt must use a new connection and a fresh source stream. |
| Connection is lost after `finish` was sent but before confirmation, or publication is uncertain | Keep the source, refresh the affected locations and ask the user to check the destination. Do not retry automatically. |
| Destination confirms completion | For a move only, run the existing source deletion step. If deletion fails, report that the copy exists and the source remains. |

Use an inactivity timeout, not a total file transfer deadline. Release file handles and connections on every exit path. Log cleanup failures. Preserve the effects of earlier files in a directory operation.

## Implementation steps

### 1. Define the shared contract and tests

1. Specify the message fields, byte limits, state transitions and terminal results in shared test fixtures. Include zero bytes, more than 4 GiB, premature disconnect after the last byte and a conflict at publication.
1. Map terminal results to [the existing storage contracts](../frontend/src/services/storageContracts.ts). Keep transport errors separate from a lost publication confirmation.
1. Use the existing WebSocket authentication and origin checks for each provider. Authorize the destination separately from the source. Do not give the directory notification socket write access.

### 2. Adapt the destination writers

1. In [Companion's handlers](../companion/src-tauri/src/server/handlers.rs), separate the HTTP body reader from the staged write and publication logic. Register the new route in [the server router](../companion/src-tauri/src/server/mod.rs). Reuse path validation, conflict handling, staging, final promotion and directory updates.
1. In [the SMB browser API](../backend/app/api/browser.py), extract the destination logic from `stream_transfer_to_new_item` so HTTP and WebSocket handlers can supply an asynchronous byte stream. Reuse `stage_and_commit_new_file_from_stream` and its pre-commit check. Follow [the server WebSocket patterns](../backend/app/api/websocket.py).
1. In both adapters, yield a normal end of the byte stream **only** on valid `finish`. Treat all other disconnects as errors. Send acknowledgments as the writer consumes blocks. Test that a writer failure cannot leave a sender waiting indefinitely.
1. Retain the HTTP endpoint for ordinary uploads and older clients. Do not duplicate file publication logic in the socket handlers.

### 3. Switch the browser relay

1. In [the API service](../frontend/src/services/api.ts), keep source metadata checks and `fetchRawFileStream`. Open the destination socket and wait for `ready` before starting the source download. Cancel the source reader on every early exit.
1. Replace `publishTransferStream`'s streaming POST and whole-file fallback with the bounded send loop. Remove the unused feature check. Report progress from acknowledged bytes and connect the existing abort signal to both legs.
1. Keep [copy and move coordination](../frontend/src/pages/FileBrowser/contentOperations.ts) and conflict decisions in the browser. Never delete a source on skip, cancellation, failure or lost confirmation.
1. In [the file browser](../frontend/src/pages/FileBrowser.tsx), distinguish connection failure from uncertain publication. Localize actionable messages. If the destination explicitly reports an unsupported version, request an update. A failed handshake alone does not prove a version mismatch. Log the direction, phase and error category without URLs, credentials or file contents.

### 4. Validate and release

1. Run the contract cases against both writers. Verify cleanup, target changes during transfer, conflict policies, cancellation, stalled connections, lost final replies and failed source deletion.
1. Run real-browser tests in Firefox 162 and Chromium with an HTTP/1.1 receiver. Block direct traffic between Companion and the server. Test both directions, directory transfers, empty files, Unicode names and a slow destination. Verify that directory notifications still work.
1. Transfer a generated file larger than available RAM and 4 GiB. Compare source and destination hashes. Record peak browser and provider memory at two file sizes. Memory must level off rather than grow with bytes transferred. Measure throughput on localhost and through a representative reverse proxy.
1. Test an older Companion and a proxy that blocks upgrades. Neither case may trigger whole-file buffering, a second write or source deletion.
1. Ship both destination routes before enabling the new browser relay. Update the developer transfer documentation, proxy requirements and release notes for the first version that ships the fix.
