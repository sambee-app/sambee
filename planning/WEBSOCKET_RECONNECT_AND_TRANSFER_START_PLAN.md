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

The copy uses a separate socket, but Firefox can make it wait behind `/api/ws`. This explains the slow copy in the profile. It also fits the earlier Caddy trace: Sambee returned the ticket in 3.4 ms, Caddy recorded no transfer upgrade, and the same destination was refreshed 15.057 s after ticket issuance. The earlier attempt did not have a Firefox trace, so the queue is not independently confirmed for that attempt. Sleep is not required. An outage unrelated to authentication can also leave notification retries in Firefox's backoff. The outage-then-copy sequence with a valid token is a risk to test, not a reproduced cause.

There is a second, independent delay in the code. [The transfer coordinator](../frontend/src/services/api.ts) waits for proactive OIDC refresh before it reads local source metadata and can wait again after an SMB destination sends `ready`. Neither local read uses an OIDC token. These waits were not the bottleneck in the profiled copy. #583 put time limits on them but left them in the request path.

## 1. Share session and credential checks

- Expose one session marker from [AuthSessionManager](../frontend/src/services/authSession.ts). It changes on sign-out, account switch, and a new login by the same user. Token renewal does not change it or reset account-scoped state.
- Use a named two-second dispatch margin for protected notification upgrades and SMB requests. A token is usable for a new request only if both its expiry and any absolute session deadline are beyond the margin. Do not wait for proactive renewal within the five-minute window if the token is usable. When renewal is necessary and possible, join the existing bounded refresh and check the result again. A resolved refresh call does not prove that a usable token is available. Use the checked token in the request instead of reading an unchecked token again. Do not change server JWT leeway. The margin cannot cover all clock skew or browser queue time.
- Continue without a token only when the current [auth policy](../frontend/src/services/authConfig.ts) confirms `sign_in_mode: none`. Use one bounded, shared lookup when policy is unknown or invalidated. Each caller can cancel its wait without aborting other callers. Clear failed lookups so callers can retry, and prevent invalidated results from repopulating the cache. On a failed anonymous upgrade or an auth rejection of a tokenless request, invalidate cached `none` and check again before the next anonymous attempt. Do not retry a transfer request automatically on policy failure.

Fix the `401` recovery checks in the [Axios response handler](../frontend/src/services/api.ts) and the [HTTP recovery monitor](../frontend/src/hooks/useBackendRecoveryMonitor.ts). Capture the session marker and the sent token at dispatch. Before starting refresh, ignore a late `401` from a superseded session or token. After refresh starts, check the marker instead of comparing with the old token. At dispatch, recheck cancellation and any pending sign-in exchange. Retry an eligible read once with the new usable token, or run the authenticated follow-up probe. Do not replay writes, redirect for stale work, or request sign-in again if the auth manager has already done so.

## 2. Keep notification reconnects from blocking transfers

### Reachability and socket liveness

- In the recovery monitor, remove socket reconnect signals sent before an HTTP probe succeeds. Use the existing recovery distinction to tell [the server notification owner](../frontend/src/pages/FileBrowser.tsx) whether to check liveness on routine focus or restore notifications after real recovery. Preserve the separate recovery confirmation used for pane refresh and Companion settings. Leave the Companion socket and its recovery unchanged.
- On focus or visibility return, check the current `OPEN` notification socket with one bounded application `ping`. Handle the server's existing `pong`, which the browser now ignores. Combine closely spaced wake events into one check. Keep a socket that replies. If it closes or does not reply in time, clear it and go through the normal retry path. `OPEN` alone does not prove liveness after sleep.
- Route startup, retries, and recovery signals through the same checks before constructing a socket. After a failed attempt or known outage, require a successful HTTP check before the next attempt. For a protected session, require a successful authenticated check; a `401`, a public health response, or an optimistic availability flag is not sufficient. A public health response can confirm reachability for credential renewal. For a confirmed no-auth session, a successful public health check is sufficient.

### Attempt lifetime and renewal

- Keep one attempt and one retry timer per workspace. Give `CONNECTING` a named five-second deadline, shorter than the existing 15-second transfer deadline. On timeout, close only that socket, clear its callbacks and subscription state, and ignore late events. Use the existing retry backoff. Focus and HTTP recovery signals must not bypass the cooldown or reset the retry count. Reset it after a successful connection. HTTP checks cannot detect all failures of the WebSocket route itself.
- Capture the session marker and credential deadline for the attempt. Recheck them before construction and in `onopen`. A same-session token renewal does not replace a pending or open socket while the captured token is valid. Close at its captured expiry, on session change, or on loss of access. Clamp expiry timers to `MAX_REFRESH_DELAY_MS` (2,147,483,647 ms); when the timer fires, check wall-clock time and rearm it if necessary. Recheck time on focus, visibility return, and recovery. Restore subscriptions on a new connection and keep same-backend progress notifications.
- With an unusable token, do not open a protected socket or advance its retry count. A visible tab can join the existing refresh once the backend is reachable. A hidden tab must close an invalid attempt but wait for usable credentials or visibility return rather than start a notification refresh loop. A narrow credential-change signal can wake one waiting attempt after the auth manager installs the token and deadlines. On return, check actual credential usability, not just the scheduled refresh time. If auth-policy lookup fails, retry through the existing recovery or backoff path. Do not assume no-auth mode or redirect based only on a socket failure.
- In the auth manager, treat a sibling tab's refresh notice as a scheduling hint. Do not advance the local refresh generation until local credentials are installed. This lets the next refresh use the server's cached-session path. Do not defer local renewal past the local credential deadline minus the dispatch margin or broadcast tokens.

### Live authorization

Remove the tokenless bypass in [WebSocket authorization](../backend/app/api/websocket.py). Apply the current-user check to every socket, including a socket opened in no-auth mode. After a switch to protected mode, close an old anonymous socket with `1008` at the next authorization check. Do not let it receive directory or progress notifications while waiting for a client message. This is the only server change. Do not change Firefox preferences, add proxy workarounds, or extend the transfer handshake deadline.

## 3. Remove unnecessary transfer authentication waits

Put authentication checks at the server request that needs them. Reuse the current refresh single flight, abort handling, and [phase deadlines](../frontend/src/services/crossBackendTransferContract.ts). Keep normal proactive renewal in the background.

| Direction | Source metadata | Destination ticket | Source download after `ready` | Verified source delete for a move |
| --- | --- | --- | --- | --- |
| Local to SMB | Companion | Check SMB credentials | Companion | Companion |
| SMB to local | Check SMB credentials | Companion | Check SMB credentials again | Check SMB credentials again |

- Capture the session marker at transfer start. Check it at dispatch for each step above and before `finish`, including after any async wait for auth or signing. Do not continue under a different session. Companion steps use Companion signing and do not check or renew OIDC credentials.
- At each protected SMB step, use the checked token and renew only if needed. Before publication, return the structured auth failure if credentials remain unusable. Return a structured retryable result if policy lookup fails or times out, and preserve cancellation. Classify a raw SMB download `401` as `auth_failed` and do not retry it. Keep the bounded Axios safe-read retry from section 1. Do not replay ticket POSTs or handshakes.
- The [SMB transfer endpoint](../backend/app/api/browser.py) authorizes the ticket before `ready` and [rechecks live access before publication](../backend/app/services/cross_backend_transfer.py). Do not replace these checks with browser assumptions or send a new token on an open socket. Keep Companion signing, early terminal-message handling, conflict lookup, and stream timeouts intact.
- Keep the source fingerprint check. If the session changes after confirmed publication but before delete dispatch, return `completed_with_source_retained`. Use the same result if SMB delete credentials cannot be obtained. Once `finish` or source deletion is sent, preserve the existing result and uncertainty rules. Do not retry publication or deletion.

## 4. Make the next startup delay measurable

Extend the existing transfer phase logging in [api.ts](../frontend/src/services/api.ts). Use a monotonic clock and emit one debug summary for startup through the first acknowledged block (or the terminal result for an empty file). Add phase timings to the existing failure or cancellation summary when available. Record direction, phases reached, time spent in required auth waits, source metadata, ticket, socket open, `start` to `ready`, source headers, and time to the first `ack`. Do not include file names, paths, URLs, tokens, tickets, or headers. Use neutral wording: a browser timer measures socket construction to `open`, not how much time Firefox, Caddy, or the server spent.

## Validation

| Case | Required result |
| --- | --- |
| `401` recovery with real token replacement | Install a different token in the auth manager. The eligible read retries once and the monitor runs an authenticated follow-up probe. An old response, cancellation, sign-out, account switch, or same-user re-login cannot cause a stale retry or redirect. |
| Routine focus on healthy and half-open sockets; real recovery | A `pong` preserves the current socket. No reply leads to one retry through the normal gates. No constructor runs during a known outage or after a `401` alone. Recovery refreshes the panes and restores subscriptions if a new socket is needed, without restarting Companion. |
| Valid-token `CONNECTING` past the deadline; repeated focus during backoff | The attempt closes after five seconds and has no effect if it later reports `open`. No reconnect starts before the cooldown and HTTP checks pass. |
| Same-session token replacement, expiry, sign-out, and account switch | A pending or open socket with a still-valid captured token survives same-session renewal. Expiry or a session change closes it. A lifetime above the timer limit does not cause an early close or rapid timer loop. |
| Expired credentials on return; sibling refresh while hidden | No stale or anonymous attempt runs while renewal is pending. The hidden tab does not start notification renewal. It keeps its local generation and can obtain usable credentials on return, then starts one attempt. |
| No-auth and password sessions; policy lookup timeouts and cancellation | No-auth connects only after confirmation. A usable password token does not wait for renewal. One cancelled policy waiter does not cancel other waiters. A failed or invalidated policy response cannot authorize a tokenless attempt. A later successful lookup restores notification startup. |
| Another tab enables protected mode while an anonymous socket is subscribed | No further directory or progress events are delivered to that socket. The server closes it with `1008` without waiting for a client ping. |
| Local-to-SMB with a usable near-expiry token and stalled proactive renewal | Companion metadata, the ticket request, and the download do not wait for renewal. Expire the token after ticket issue: `ready` still leads straight to the Companion download. |
| Unusable credentials before an SMB ticket, download, or delete | Only the protected step waits. Test tokens inside and outside the dispatch margin. A refresh that returns without usable credentials cannot dispatch the request. A raw SMB download `401` returns `auth_failed` without retry. SMB verified delete does not wait for proactive renewal if the token is usable. |
| Session changes between transfer steps, including after publication | No request is sent under another session. Before publication, stop without publishing. After confirmed publication and before delete dispatch, return `completed_with_source_retained`. Keep the existing rules for cancellation, conflicts, fingerprint mismatch, and ambiguous results after dispatch. |

Run the focused tests in [FileBrowser-websocket-behavior.test.tsx](../frontend/src/pages/__tests__/FileBrowser-websocket-behavior.test.tsx), [useBackendRecoveryMonitor.test.ts](../frontend/src/hooks/__tests__/useBackendRecoveryMonitor.test.ts), [authSession.test.ts](../frontend/src/services/__tests__/authSession.test.ts), [api.test.ts](../frontend/src/services/__tests__/api.test.ts), and [test_websocket.py](../backend/tests/test_websocket.py). Update tests that expect proactive refresh in the transfer path or mock a successful refresh without installing a new token. Then run `npm --prefix frontend run typecheck`. Verify that timing summaries include the expected phase durations and no credentials.

Use actual WebSocket upgrades in Firefox with a protected session, Companion, and an SMB destination. Compare time from ticket issue to upgrade and first `ack` with a copy on a healthy connection:

1. Use a short-lived test token to reproduce the expired notification reconnect. With the fix, test an idle-then-copy run while renewal is pending or just completed. Verify that no stale `/api/ws` upgrade is sent, the transfer does not wait behind one, and notifications resume with the new token.
2. With a valid token, interrupt backend access, restore it, and start a copy. Verify that no new notification attempt runs while HTTP checks report the outage. Also test a failure limited to the notification upgrade route with HTTP checks still passing. Exercise the case where Firefox retains backoff and a valid-token attempt hits its deadline. Use a trace to check whether closing it releases the transfer queue. A mock can verify call order but not queue release. Do not accept a transfer that reaches its 15-second deadline while waiting behind `/api/ws`.
3. Repeat with two Sambee tabs and test both transfer directions. If a stalled notification attempt still delays a transfer, give transfer startup priority only after the trace shows where it is needed. Run a basic notification and transfer check in Chromium. Keep browser profiles and full network logs out of Git.

## Scope and rollout

Land the shared auth checks and notification fix first, with the tokenless server authorization change. This addresses the measured cause. Follow with the transfer auth changes and timing summary. No Firefox, Caddy, or Companion changes are required. The main risk is the order of auth updates, timers, and late socket callbacks across Firefox tabs. Avoid cross-tab transfer coordination unless the real Firefox tests show that the attempt deadline and cooldown are not sufficient.

After validation, update the applicable [transfer architecture documentation](../website/content/docs/4.0/developer-guide/backend-architecture/file-operations-and-edit-locking/index.md) and add a user-facing note to the applicable [What's New page](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): "Copies and moves between local drives and SMB shares no longer have to wait behind expired notification reconnects in Firefox."
