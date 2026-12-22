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

1. In [System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts), calculate whether the first local-drive check is pending from the existing state. Require a valid monitoring policy, confirmed pairing, usable local access, and time remaining before the local deadline. Use `companionReady` to detect the first result, including a valid empty drive list. A result, `companionRetry`, `companionRejected`, or `companionUpdateRequired` ends **Checking**. Do not add a separate pending flag.
1. Store a separate 15-second local startup deadline. Start it before the next paint when monitoring access and usable pairing are both confirmed, in either order. If a policy recheck delays the capacity request, count that wait against the deadline without changing the existing request access checks. Add the deadline to [nextExpiry](../frontend/src/hooks/useSystemHealthMonitoring.ts#L440) so the existing tick can end **Checking** without a response. Keep the existing per-request timeout. Do not move the backend or SMB startup deadline or restart the local deadline on a policy recheck or retry.
1. Clear the deadline when its account, pairing, or monitoring access is no longer valid. A replacement pairing starts a fresh window once it meets the access checks. Reuse the existing pairing and session guards: A result from a canceled or superseded request cannot end the new check or restore old readings. Keep the existing retry and reporting behavior for missing readings, denied access, and unsupported Companion versions.
1. After pairing is confirmed, use the existing **Checking** display while the first required capacity check is pending. Do not show **OK** solely because the backend has responded. Do not hide a confirmed warning, error, or unavailable check from another required source.

## Verification

Add focused cases to [SystemHealthMonitoring.test.tsx](../frontend/src/components/HealthMonitoring/__tests__/SystemHealthMonitoring.test.tsx). Use deferred responses and fake timers, not real delays.

| Case | Expected result |
| --- | --- |
| Monitoring access is confirmed first. Pairing is confirmed before or after the first healthy backend snapshot. Hold capacity for 500 ms. | If the snapshot arrives during detection, **OK** is acceptable. After pairing, the pending icon shows neutral **Checking**, not blue **Unknown**. It shows **OK** when the required healthy readings arrive. |
| Pairing is confirmed first. | The existing startup behavior continues. No capacity request starts before monitoring access is confirmed. |
| Pairing is confirmed late, while the backend startup window is still open. Hold the resulting policy recheck for 7.5 seconds, then hold capacity past the local startup deadline. | No capacity request starts during the policy recheck. Verify backend and SMB coverage against the original startup deadline, independently of local coverage. The local check stops **Checking** at its own 15-second deadline while the capacity request is still in flight and has not reached its 8-second request timeout. |
| The first capacity request fails or times out. | **Checking** ends, the missing reading shows as **Unknown** if no warning or error takes precedence, and retries do not restart **Checking**. |
| An active SMB share reports a warning while capacity is pending. | The warning stays visible. |
| Replace the pairing with a capacity request in flight. Hold the replacement response and resolve the old request first. | The replacement starts a new **Checking** period. The old response does not end it or restore old readings. The replacement's own result, failure, or deadline ends the new check. |
| Pairing or monitoring access is lost while capacity is pending. | The pending check is cleared. A late response cannot restore readings for the old pairing or account. |

Run the focused System Health tests and the existing Companion status tests. If an authenticated browser session with a valid pairing is available, hard reload a monitored SMB connection and check the icon through the first capacity result. Review [Check System Health](../website/content/docs/4.0/user-guide/find-and-browse-files/check-system-health/index.md) after implementation. It already describes the neutral **Checking** state.
