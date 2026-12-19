# System Health Scope Transition Plan

## Goal

Keep the System Health icon stable when switching between healthy SMB and local-drive tabs. Show real warnings, errors, and missing readings. Do not change the Companion status icon, backend API, or storage probes.

## Cause

The production flash occurs when a tab switch adds, removes, or replaces an active SMB connection. [File Browser](../frontend/src/pages/FileBrowser.tsx#L1051) passes the active pane connection IDs to [System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts). The hook excludes local-drive IDs and uses the remaining SMB IDs as the key for the entire backend snapshot. A key change makes the last snapshot unusable, even though its host, container, and application storage readings still apply. It also restarts polling for the policy and Companion drive capacity. The icon goes blue while the new policy and snapshot requests complete. A controlled 500 ms snapshot delay reproduced the gap with a successful response.

## 1. Keep readings that still apply

- In the health hook, keep the latest backend-wide readings separate from the latest SMB readings and the outcome of the request for those SMB IDs. Keep the existing response format. Do not add a per-share cache. Reuse the current per-reading freshness and retention rules; switching scope must not reset a reading's age.
- Compare the unique SMB IDs as a set. Changing folders, reordering the same IDs, or opening the same connection in a second pane does not change the set. Filter SMB rows by `connection_id` before displaying or counting them. Drop the readings for a departed share immediately. Keep fresh readings for a share that is still active in the other pane. When no active SMB IDs remain, there is no SMB check pending.
- Calculate the summary from readings that apply now. Do not reuse the previous scope's headline, coverage notes, or warning. Keep the existing wake recovery for the same scope, but do not carry its saved aggregate severity to a different SMB scope.

## 2. Refresh only the backend snapshot on a scope change

- Keep the policy and local-drive polls running on their existing schedules. When the SMB set changes, request one backend snapshot for the latest set. Reuse the [health poller's](../frontend/src/hooks/healthPolling.ts) one active request, one pending refresh, and existing deadline. Do not start a request for each arrow key press if a request is already running.
- Capture the requested IDs at dispatch. If the scope has changed by the time the response arrives, the response can update backend-wide readings for the same authorized session. It cannot replace the active scope's SMB rows, complete its check, or publish its SMB-specific summary. The queued refresh uses the scope that is active when it starts.
- Keep the existing authorization checks and cancellation. Clear readings on sign-out, identity change, policy expiry, or denial as today. Reject late data from an invalidated session. Do not restart the Companion capacity poll solely because an SMB check changed; still clear Companion readings on loss of pairing or access.

The trade-off is that a slow request for the previous scope can delay the next one by up to the existing eight-second request deadline. Fresh readings for resources that still apply remain visible while it runs. This avoids parallel requests and new timers.

## 3. Distinguish a new check from a failed check

- While a newly active SMB share has no result and the first request for it is pending, show **Checking** with incomplete coverage in the toolbar tooltip and [System Health dialog](../frontend/src/components/HealthMonitoring/SystemHealthDialog.tsx). Keep the icon severity based on the readings that still apply. Do not claim that all checks passed, and do not let the checking label replace a current warning or error. Reuse the existing labels and layout where possible.
- End the handoff when a request for the current scope completes or times out. Use the returned readings and the existing retry and freshness rules. A failed request with no usable reading for a required check can show **Unknown**. A successful response that omits an active share must not leave the check pending or reuse an omitted row; report incomplete coverage. Leave real `collecting`, stale, unavailable, and denied results visible. Do not add a grace period that holds the previous aggregate icon state.

## Verification

Add focused cases to the [existing System Health tests](../frontend/src/components/HealthMonitoring/__tests__/SystemHealthMonitoring.test.tsx):

| Case | Expected result |
| --- | --- |
| Switch SMB to local and back with each snapshot delayed by 500 ms | The badge never shows **Unknown** solely because of the switch. Server and local-drive rows stay visible. A new SMB check shows **Checking** until its result arrives. The switches do not restart policy or Companion capacity polling. |
| Switch from SMB A to B with a second SMB share open, then switch again before the response arrives | The unchanged share stays visible. A departed share's rows and warnings disappear. An old response cannot replace current SMB rows. The next request uses the latest scope, with no overlapping snapshot requests. |
| Switch folders on one share or reorder the same IDs | The snapshot poll does not restart or issue an extra request. |
| The current request fails or times out, a reading expires, or access changes while a request is pending | Show a real missing check or keep an applicable warning or error. Do not reuse expired or unauthorized data. Check that a late response cannot restore data after access is lost. |

Run the System Health tests, including the existing wake recovery, policy expiry, and storage retention cases. Verify the desktop tooltip and mobile menu with the same health state. Check that the dialog still shows why coverage is incomplete.

After implementation, update [Check System Health](../website/content/docs/4.0/user-guide/find-and-browse-files/check-system-health/index.md) if the checking state needs explanation. Add a short item to [What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): The System Health icon no longer briefly shows **Unknown** when you switch between healthy SMB and local-drive tabs.
