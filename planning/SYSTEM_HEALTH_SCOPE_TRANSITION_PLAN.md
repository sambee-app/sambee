# System Health Scope Transition Plan

## Goal

Keep current System Health readings visible when switching between SMB and local-drive tabs. Do not show **Unknown** just because the active connections change. A new share can still show **Unknown** if its first response has no current reading. Keep real warnings and errors visible. Do not change the Companion status icon, backend API, or storage probes.

## Cause

The production flash occurs when a tab switch adds, removes, or replaces an active SMB connection. [File Browser](../frontend/src/pages/FileBrowser.tsx#L1051) passes the active pane connection IDs to [System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts). The hook excludes local-drive IDs and uses the remaining SMB IDs as the key for the entire backend snapshot. A key change makes the last snapshot unusable, even though its host, container, and application storage readings still apply. It also restarts polling for the policy and Companion drive capacity. The icon goes blue while the new policy and snapshot requests complete. A controlled 500 ms snapshot delay reproduced the gap with a successful response.

## 1. Keep readings that still apply

- In the health hook, keep the latest backend-wide readings separate from the latest SMB readings and the outcome of the request for those SMB IDs. Keep the existing response format. Do not add a per-share cache. Reuse the current per-reading freshness and retention rules; switching scope must not reset a reading's age.
- Compare the unique SMB IDs as a set. Changing folders, reordering the same IDs, or opening the same connection in a second pane does not change the set. Filter SMB rows by `connection_id` before displaying or counting them. Drop the readings for a departed share immediately. Keep fresh readings for a share that is still active in the other pane. When no active SMB IDs remain, there is no SMB check pending.
- Calculate the summary, headline, coverage, and last-update time from the readings that apply now. Do not reuse the previous scope's headline or coverage notes just because the severity is the same. For example, if one of two storage warnings leaves the scope, the old count is no longer correct.
- Keep the [wake freshness watermark](../frontend/src/hooks/useSystemHealthMonitoring.ts#L621) when the SMB scope changes. It marks pre-wake readings as stale even if the browser's elapsed clock paused during sleep. Keep the existing wake refresh, but do not carry its saved aggregate severity into another scope or use it to hide an explicit loss of access.

## 2. Refresh only the backend snapshot on a scope change

- Keep the policy and local-drive polls running on their existing schedules. When the SMB set changes, request one backend snapshot for the latest set. Reuse the [health poller's](../frontend/src/hooks/healthPolling.ts) one active request, one pending refresh, and existing deadline. Do not start a request for each arrow key press if a request is already running.
- Capture the requested IDs and a scope marker at dispatch. Advance the marker only when the set changes, so a request remains superseded even if the user switches away and back. For the same authorized session, a superseded response can update backend-wide readings. It cannot add or replace SMB readings, complete the current SMB check, or publish its SMB-specific summary. The queued refresh uses the scope that is active when it starts.
- Apply invalidation even from a superseded successful response. The [server omits shares that are deleted or that the user cannot view](../backend/app/services/health_monitoring.py#L813). If a requested ID is still active and is absent from the response or returns `permission_denied`, drop any retained reading for that ID immediately. Do not accept SMB reading values or cached labels from that result. Report missing coverage without guessing why an omitted share is unavailable. A later failure must not restore the discarded reading.
- Keep the existing authorization checks and cancellation. Clear readings on sign-out, identity change, policy expiry, or denial as today. Reject late data from an invalidated session. HTTP `401` or `403` still goes through the existing denial path, even if the SMB scope changed.
- Keep backend-wide retry state and wake refresh separate from the current SMB check. Use the existing poller and retry delays: preserve backend-wide backoff (including request failures), and reset the failure count for SMB-only retries when the scope changes. Use only applicable request results and readings for retry notes, including a failed check whose recent reading is still visible. A superseded SMB result or request failure cannot complete the new SMB check. Do not advertise a retry for an omission or denial that only gets checked on the normal schedule.
- Do not restart the Companion capacity poll on an SMB scope change. Keep clearing Companion readings on loss of pairing or access. If the capacity endpoint reported that it is unsupported, allow one recheck on each dialog open through the existing poller and access checks. Keep the update prompt until a request succeeds. Do not restart regular capacity polling after another unsupported response.

The trade-off is that a slow request for the previous scope can delay the next one by up to the existing eight-second request deadline. Fresh readings for resources that still apply remain visible while it runs. This avoids parallel requests and new timers.

## 3. Distinguish a new check from a failed check

- While the first request for a newly active SMB share is pending, show **Checking** with incomplete coverage. Base the badge on the readings that still apply. Do not claim that all checks passed or replace a current warning or error. End **Checking** when the request for the current scope completes or times out.
- If that request fails or times out, keep any usable readings. If there is no usable reading for an active SMB share, show **Unknown** with incomplete coverage unless a current warning or error takes precedence. A `200` response that omits or denies an active share has the same severity rule and clears its old reading.
- Leave a returned `collecting` row visible and retry with the existing collecting schedule. The [backend can return this result before its first capacity probe finishes](../backend/app/services/health_monitoring_collectors.py#L2328). It can show **Unknown** after **Checking** ends. Keep the existing behavior for stale and unavailable results. Do not extend startup checking or hold the previous badge to mask a missing reading.
- Use a short, localized SMB coverage note for pending or missing readings, even if there is no SMB row. Show it in the [System Health dialog](../frontend/src/components/HealthMonitoring/SystemHealthDialog.tsx), the desktop tooltip, and visible text in the [mobile menu](../frontend/src/components/Mobile/HamburgerMenu.tsx). Keep **Needs attention** or **Action needed** as the main heading when applicable. Reuse existing labels and layout. Do not use a cached share name in a note for an omitted or denied reading.

## Verification

Align the [System Health test fixtures](../frontend/src/components/HealthMonitoring/__tests__/SystemHealthMonitoring.test.tsx) so `smb_storage[].connection_id` matches the requested SMB ID. Use an empty SMB scope in tests that only check Companion capacity. Keep a separate test with a deliberately omitted SMB ID. Add these regression cases:

| Case | Expected result |
| --- | --- |
| Switch SMB to local and back with each snapshot delayed by 500 ms | Current server and local-drive readings stay visible. The new SMB check shows **Checking** until its result arrives. The badge does not show **Unknown** solely because of the switch. Policy and Companion polls do not restart. |
| Change the SMB set several times during a request, including a return to the original set | The next request uses the latest set and does not overlap the current request. An unchanged share stays visible. Superseded results cannot restore departed rows or complete the new check. |
| A superseded request omits or denies a still-active share, then the current request times out | Remove that share's retained row immediately. Do not restore it on timeout or use its old label, value, or warning. |
| The first current-scope response fails, times out, omits, or returns `collecting` for a new share | Show incomplete coverage and **Unknown** when no warning or error applies. Preserve current warnings and errors. A `collecting` row remains visible and uses the existing retry schedule. |
| Switch away from an SMB-only failure or from a share that contributed to a warning count | Old SMB retry notes and backoff do not affect the new scope. Backend-wide backoff still applies. Recalculate the warning count even if the severity stays the same. |
| Return from sleep and switch scope, or lose access during a request | Pre-wake readings stay stale; the old scope's saved badge does not carry over. A late response cannot restore readings after policy denial, expiry, or a session change. |
| Change folders, reorder the same IDs, or duplicate the same share in a second pane | Do not issue an extra snapshot request. |
| The Companion capacity endpoint returns an unsupported response, then becomes available | An SMB scope change does not retry it. Opening the dialog performs one recheck and removes the update prompt only after success. |

Run the System Health tests, including wake recovery, policy expiry, and storage retention. Verify that the dialog, toolbar tooltip, and visible mobile menu text explain pending and missing SMB coverage without replacing a warning or error. If translation keys change, update all affected locale catalogs and fingerprints, and run `node scripts/validate-localization.mjs --release`.

After implementation, update [Check System Health](../website/content/docs/4.0/user-guide/find-and-browse-files/check-system-health/index.md) to describe **Checking** if needed. Add this item to [What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): Switching tabs no longer clears current System Health readings.
