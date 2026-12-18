# WebSocket Reconnect and Transfer Start Plan

## Goal

Stop Sambee's directory notification reconnects from delaying Firefox file copies and moves. Start each cross-backend request as soon as the credentials for that request are usable. Keep the transfer protocol, cancellation, and file safety rules from #583.

## Evidence

The Firefox profile captured a successful local-to-SMB copy. It showed which socket held up the transfer:

| Step | Observation |
| --- | --- |
| Read Companion file metadata and obtain the transfer ticket | 19 ms in total. |
| Open the transfer socket | Firefox put the socket in `CONNECTING_QUEUED` for **2.094 s**. It had not sent the upgrade request. |
| Finish the earlier notification retry | `/api/ws` sent an expired access token and got `403`. Firefox then released the transfer socket from the queue. |
| Upgrade and finish the copy | The transfer upgrade got `101` about 10 ms after release. The final result reached the tab 94 ms after the socket opened. |

[Firefox limits pending WebSocket connections by address and network isolation context, not by request path](https://github.com/mozilla/gecko-dev/blob/master/netwerk/protocol/websocket/WebSocketChannel.cpp#L290-L355). A delayed retry can hold that place in the queue. In the profile, the notification route's retry delay reached 60 seconds. A later notification attempt with a fresh token was also queued and delayed: a new token does not erase Firefox's failure history for that path.

The copy uses a separate socket, but Firefox can make it wait behind `/api/ws`. This explains the slow copy in the profile. It also fits the earlier Caddy trace: Sambee returned the ticket in 3.4 ms, Caddy recorded no transfer upgrade, and the same destination was refreshed 15.057 s after ticket issuance. The earlier attempt did not have a Firefox trace, so the queue is not independently confirmed for that attempt. Sleep is not required.

There is a second, independent delay in the code. [The transfer coordinator](../frontend/src/services/api.ts) waits for proactive OIDC refresh before it reads local source metadata and can wait again after an SMB destination sends `ready`. Neither local read uses an OIDC token. These waits were not the bottleneck in the profiled copy. #583 put time limits on them but left them in the request path.

## 1. Make server notification reconnects use current credentials

1. Change the server WebSocket owner in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx). Gate every initial connection, reconnect timer, and recovery-triggered connection through the same check before `new WebSocket`. Reuse [AuthSessionManager](../frontend/src/services/authSession.ts) and the [auth policy](../frontend/src/services/authConfig.ts). For a protected session, use only a token that is valid now, accounting for both token expiry and the absolute session deadline. A usable password token or OIDC token must not wait for a proactive refresh. Open without a token only when `sign_in_mode: none` is confirmed. An unknown policy, sign-in exchange, or missing token does not imply anonymous access.
1. For an expired or missing token on a protected page, do not create a socket or advance the socket retry ladder. Let the existing auth session and HTTP recovery paths obtain new credentials or request sign-in. If a reconnect needs to prompt renewal, join the existing bounded, single-flight refresh for that renewable session. Do not create a separate refresh loop or redirect to sign-in based only on a WebSocket error. Keep the existing network retry backoff for transport failures with usable credentials.
1. Add a narrow credential-change notification to `AuthSessionManager` if needed. Publish it after the token and deadlines are committed, including same-user refresh, and when credentials are cleared. Do not use an identity change to signal a token refresh: that would reset account-scoped state. Wake one waiting reconnect with the latest usable credentials. Capture the identity and credential revision for each attempt, and check them again after any asynchronous work and in `onopen`.
1. Close a `CONNECTING` notification socket if its captured credentials expire or are replaced. Use the captured credential deadline to schedule expiry checks and recheck wall-clock time on focus, visibility return, and recovery, because timers can run late during sleep. Clear callbacks, timers, and subscription state on intentional close. Discard late events from the replaced socket. An already `OPEN` socket can keep its original identity and token until its captured deadline; a same-user refresh need not close a healthy socket immediately. At expiry, close it and reconnect with the latest usable token. Close immediately on sign-out, account change, or loss of workspace access.
1. Keep one server notification attempt and one reconnect timer per mounted workspace. Do not tear down a valid connection just because a routine focus probe succeeds. Preserve pane refresh after real recovery, re-subscribe on the new server socket, and keep same-backend progress notifications. Leave Companion notification routing and its independent recovery unchanged.

Keep this change in the browser. Do not weaken `/api/ws` authentication, change Firefox preferences, add proxy workarounds, or increase the transfer handshake deadline. Firefox can retain a path's backoff after a pending socket closes, so do not repeatedly close and reopen tracked attempts. Verify that closing a pending notification socket releases the browser queue; a mock can prove call order but not Firefox admission behavior.

## 2. Remove OIDC waits from Companion requests

Put authentication checks at the server request that needs them. Reuse the current refresh single flight, abort handling, and [phase deadlines](../frontend/src/services/crossBackendTransferContract.ts). Keep normal proactive renewal in the background.

| Direction | Source metadata | Destination ticket | Source download after `ready` |
| --- | --- | --- | --- |
| Local to SMB | Call Companion immediately. | Use the current usable Sambee token. Wait for bounded renewal only if required credentials are not usable. | Call Companion immediately. Do not check or refresh OIDC here. |
| SMB to local | Use the current usable Sambee token. Renew only if necessary. | Call Companion without an OIDC preflight. | Recheck Sambee credentials because destination preparation may have taken time. Wait for renewal only if needed. |

- Keep the auth decision explicit: use a valid token, continue without one only in confirmed no-auth mode, or return the existing auth error. After a refresh wait, check usability again and do not continue under a different account. A still-valid token must not wait for the refresh lock, including within the five-minute proactive window. Keep the existing safe `GET` recovery for a server `401`. Do not add automatic retries for ticket POSTs, handshake failures, or mutating steps.
- The [SMB transfer endpoint](../backend/app/api/browser.py) authorizes the ticket before `ready` and [rechecks live access before publication](../backend/app/services/cross_backend_transfer.py). Do not replace these checks with browser assumptions or send a new token on an open socket. Keep Companion signing, early terminal-message handling, conflict lookup, and stream timeouts intact.
- Keep the verified source-delete path for moves unchanged. Once `finish` or source deletion is sent, preserve the existing result and uncertainty rules. Do not retry publication or deletion.

## 3. Make the next startup delay measurable

Extend the existing transfer phase logging in [api.ts](../frontend/src/services/api.ts). Use a monotonic clock and emit one debug summary for startup through the first acknowledged block (or the terminal result for an empty file). Add phase timings to the existing failure or cancellation summary when available. Record direction, phases reached, time spent in required auth waits, source metadata, ticket, socket open, `start` to `ready`, source headers, and time to the first `ack`. Do not include file names, paths, URLs, tokens, tickets, or headers. Use neutral wording: a browser timer measures socket construction to `open`, not how much time Firefox, Caddy, or the server spent.

## Validation

| Case | Required result |
| --- | --- |
| Protected page resumes with an expired token and refresh is pending | No `/api/ws` constructor runs and no anonymous fallback occurs. When same-user refresh succeeds, exactly one connection uses the new token. |
| A notification socket is still `CONNECTING` at expiry, token replacement, sign-out, or account switch | It closes and cannot publish a late `open`, trigger a retry for old credentials, or retain subscriptions. |
| Confirmed no-auth, valid password token, and OIDC refresh error | No-auth connects without a token; a valid password token connects without renewal; a protected page with no usable token stays disconnected until auth recovers. |
| Routine focus on a healthy socket; real recovery; Companion reconnect | Routine focus does not replace a healthy socket. Real recovery restores server subscriptions without restarting the Companion socket. |
| Local-to-SMB with a usable near-expiry token and stalled proactive renewal | Companion metadata, the ticket request, and the download run without waiting for renewal. Expire the token after ticket issue: `ready` still leads straight to the Companion download. |
| Local-to-SMB with expired credentials before the ticket; SMB-to-local with credentials expiring before download | Local metadata can finish before the ticket auth wait. Only the protected SMB request waits. Failure or cancellation uses the existing result and does not dispatch a protected request with expired credentials. |
| Existing cancellation, conflict, and move safety cases | No changes to cancellation before publication, conflict handling, verified delete, or ambiguous results after dispatch. |

Run the focused tests in [FileBrowser-websocket-behavior.test.tsx](../frontend/src/pages/__tests__/FileBrowser-websocket-behavior.test.tsx), [useBackendRecoveryMonitor.test.ts](../frontend/src/hooks/__tests__/useBackendRecoveryMonitor.test.ts), [authSession.test.ts](../frontend/src/services/__tests__/authSession.test.ts), and [api.test.ts](../frontend/src/services/__tests__/api.test.ts), then run `npm --prefix frontend run typecheck`. Verify that timing summaries include the expected phase durations and no credentials.

Verify in real Firefox with a protected session, Companion, and an SMB destination. Reproduce the baseline with a short-lived test token and a notification reconnect around expiry. Use actual WebSocket upgrades; an intercepted socket does not exercise the admission queue. With the fix, capture one idle-then-copy run while renewal is pending or just completed. Verify that no stale `/api/ws` upgrade is sent, that `transfer-ws/v1` does not wait behind one, and that notifications resume with the new token. Repeat with two Sambee tabs, with the copy in the other direction, and in Chromium for basic notification and transfer behavior. Keep browser profiles and full network logs out of Git.

## Scope and rollout

Land the notification fix first. It fixes the measured cause. Follow with the transfer auth changes and timing summary; they should not depend on changes to Firefox, Caddy, the backend, or Companion. The main implementation risk is the order of auth updates, expiry timers, and late socket callbacks, especially in multiple Firefox tabs. The transfer risk is moving the auth check past the request that needs it; test both directions before merging.

After validation, update the applicable [transfer architecture documentation](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md) and add a user-facing note to the applicable [What's New page](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): "Copies and moves between local drives and SMB shares no longer have to wait behind expired notification reconnects in Firefox."
