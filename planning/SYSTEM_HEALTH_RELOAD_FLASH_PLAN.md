# System Health Reload Flash Plan

## Goal

Keep the System Health icon neutral during a browser reload while the first required local-drive reading is pending. Keep real warnings, errors, and loss of access visible.

## Cause

[System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts#L594) sets the list of pending startup checks when it first confirms monitoring access. If Companion is still detecting its pairing, that list does not include local-drive capacity. When Companion confirms the pairing, System Health makes capacity a required check but does not mark its first request as pending. The [local-drive placeholder](../frontend/src/hooks/useSystemHealthMonitoring.ts#L1025) then reports unavailable, and the [toolbar](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx#L68) shows blue for **Unknown** until the capacity result arrives.

Controlled hook tests reproduced this state with a 500 ms delay in the capacity response. The flash occurred whether Companion confirmed pairing before or after the first backend snapshot, as long as monitoring access was confirmed first. The live demo returned to sign-in on hard reload, so the browser timing was not verified there.

## One Strategy for Both Icons

Show neutral **Checking** from the time the prerequisites for a required first check are met, even if the request has not started. End **Checking** when the check returns a result, fails, or reaches its deadline. Do not treat pending work as a failure. Keep confirmed warnings and errors visible during other checks. Do not restart the first-check window on retries.

The [Companion status icon](../frontend/src/hooks/useCompanionNativeEditStatus.ts#L698) already shows **Checking** during detection and the initial sync activity request. Apply the same rule to System Health, not the same loading flag: sync activity and drive capacity are separate checks. Keep the existing shared [request cancellation](../frontend/src/hooks/healthPolling.ts#L79) and [wake recovery](../frontend/src/hooks/pollingRecovery.ts) helpers. Do not add a shared poller, change the Companion icon, or save health readings across reloads.

Keep the current System Health behavior during detection. Local-drive capacity is not required until pairing is confirmed. If the backend checks pass first, **OK → Checking → OK** is acceptable. The fix removes the blue **Unknown** flash after pairing, not every badge change on reload.

## Implementation

1. In [System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts), derive `companionChecking` instead of keeping `startup.companion`. Require valid monitoring access, confirmed pairing, usable local access, and a local deadline that has not expired. Use `companionReady` to detect the first result, including a valid empty drive list. A result, `companionRetry`, `companionRejected`, or `companionUpdateRequired` ends the local first check. Keep wake recovery's pending state and [post-expiry Checking behavior](../frontend/src/hooks/useSystemHealthMonitoring.ts#L1243) unchanged.
1. Store only a separate 15-second local deadline. If the check first becomes eligible in a hidden tab, leave it pending and start the deadline on the first visible pass through the existing visibility path. Show **Checking** before the first visible paint. Once the deadline starts, elapsed time counts normally, including during a policy recheck or a later period when the tab is hidden. Add the deadline to [nextExpiry](../frontend/src/hooks/useSystemHealthMonitoring.ts#L440). Do not change the per-request timeout or the backend and SMB startup deadline. Do not rearm the deadline on a retry.
1. Clear the deadline in the existing [policy invalidation path](../frontend/src/hooks/useSystemHealthMonitoring.ts#L555), including on account change. Arm a new deadline when [access is granted again](../frontend/src/hooks/useSystemHealthMonitoring.ts#L594) and the other prerequisites are met. Do not depend on React rendering the intermediate loss of access, and do not restart the deadline on a routine policy recheck. Use the existing pairing reset path for pairing changes: A valid replacement starts a fresh window, and a canceled or superseded request cannot end it or restore old readings.
1. After pairing is confirmed, use the existing **Checking** display while the local first check is pending. Do not show **OK** solely because the backend has responded. Do not hide a confirmed warning, error, or unavailable check from another required source. Keep the existing retry behavior and messages.

## Verification

Extend the focused cases in [SystemHealthMonitoring.test.tsx](../frontend/src/components/HealthMonitoring/__tests__/SystemHealthMonitoring.test.tsx). Use deferred responses and fake timers, not real delays.

| Case | Expected result |
| --- | --- |
| Monitoring access is confirmed first. Pairing is confirmed before or after the first healthy backend snapshot. Hold capacity for 500 ms and use a valid empty drive list in one case. | If the snapshot arrives during detection, **OK** is acceptable. After pairing, show neutral **Checking**, not blue **Unknown**. A healthy response or a valid empty list ends the local first check. |
| Pairing is confirmed first. | The existing startup behavior continues. No capacity request starts before monitoring access is confirmed. |
| Pairing is confirmed late, with a policy recheck and both readings delayed. | The backend and SMB startup deadline does not move. The local first check ends at its own deadline while the capacity request is still in flight. Use the timeline below. |
| The first capacity request fails or times out. | The local first check ends, and retries do not restart it. Without wake recovery or a higher-priority status, the toolbar shows **Unknown**. Keep the existing wake-recovery test. |
| An active SMB share reports a warning or a denied check when pairing is confirmed. | The warning or **Unknown** stays visible while capacity is pending. |
| Replace the pairing with a capacity request in flight. Hold the replacement response and resolve the old request first. | The replacement starts a new **Checking** period. The old response does not end it or restore old readings. The replacement's own result, failure, or deadline ends the new check. |
| Change the identity through `authSession` while capacity is pending. Regrant monitoring access immediately without simulating wake. | The new account starts a fresh window, even if React batches the policy updates. The late response from the old account does not end the new check or restore readings. |
| Pairing is confirmed while hidden. Return after more than 15 seconds but before policy expiry. | The local deadline has not started while hidden. On return, show neutral **Checking** while the first capacity result is pending. |

For the deadline case, grant monitoring access at 0 s, confirm pairing at 2 s, and resolve the policy recheck at 9.5 s. No capacity request starts during the recheck. At 15 s, verify that backend and SMB startup checking ends while the local placeholder is still `collecting`. The toolbar can show **Unknown** because the backend is still pending. Resolve the healthy backend and SMB snapshot at 16 s. Verify that only the local check keeps the toolbar in **Checking**, then that it ends at 17 s, before the capacity request times out at 17.5 s.

Run the focused System Health tests and the existing Companion status tests. Do one controlled browser reload with delayed pairing and capacity responses in an authenticated, paired session. Observe the toolbar by frame through the first result and confirm that no blue **Unknown** frame appears solely because capacity is pending. Hook tests with `act()` do not verify what the browser paints. Use the existing browser tools; do not add a browser test suite for this check.

Review [Check System Health](../website/content/docs/4.0/user-guide/find-and-browse-files/check-system-health/index.md) after implementation. It already describes the neutral **Checking** state.
