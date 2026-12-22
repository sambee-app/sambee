# System Health Reload Flash Plan

## Goal

Keep the System Health icon neutral during a browser reload while the first required local-drive reading is pending. Keep real warnings, errors, and loss of access visible.

## Cause

[System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts#L594) sets the list of pending startup checks when it first confirms monitoring access. If Companion is still detecting its pairing, that list does not include local-drive capacity. When Companion confirms the pairing, System Health makes capacity a required check but does not mark its first request as pending. The [local-drive placeholder](../frontend/src/hooks/useSystemHealthMonitoring.ts#L1025) then reports unavailable, and the [toolbar](../frontend/src/components/FileBrowser/DesktopToolbarActions.tsx#L68) shows blue for **Unknown** until the capacity result arrives.

Controlled hook tests reproduced this state with a 500 ms delay in the capacity response. The flash occurred whether Companion confirmed pairing before or after the first backend snapshot, as long as monitoring access was confirmed first. The live demo returned to sign-in on hard reload, so the browser timing was not verified there.

## One Strategy for Both Icons

Show neutral **Checking** from the time a required first check can run until it returns a result, fails, or reaches its deadline. Do not treat pending work as a failure. Keep confirmed warnings and errors visible during other checks. Do not restart the first-check window on retries.

The [Companion status icon](../frontend/src/hooks/useCompanionNativeEditStatus.ts#L698) already shows **Checking** during detection and the initial sync activity request. Apply the same rule to System Health, not the same loading flag: sync activity and drive capacity are separate checks. Keep the existing shared [request cancellation](../frontend/src/hooks/healthPolling.ts#L79) and [wake recovery](../frontend/src/hooks/pollingRecovery.ts) helpers. Do not add a shared poller, change the Companion icon, or save health readings across reloads.

## Implementation

1. In [System Health](../frontend/src/hooks/useSystemHealthMonitoring.ts), mark the first local-drive check as pending as soon as monitoring access and Companion pairing are both confirmed, in either order. Set the state before the next paint, even if the existing poller has not started the capacity request. Continue to require a valid policy and usable pairing for that request.
1. Keep the local-drive check window independent of the backend startup window. Reuse the existing startup limit and request deadline. A late pairing must not extend or restart the backend or SMB check. Do not add a fixed display delay.
1. End the pending state on the first result for the current pairing, on failure, or on timeout. A canceled or superseded result must not end a newer check. Clear the state when the account, pairing, or monitoring access changes. Keep the existing retry and reporting behavior for missing readings, denied access, and unsupported Companion versions.
1. Use the existing **Checking** display for pending capacity. Do not show **OK** solely because the backend has responded. Do not hide a confirmed warning, error, or unavailable check from another required source.

## Verification

Add focused cases to [SystemHealthMonitoring.test.tsx](../frontend/src/components/HealthMonitoring/__tests__/SystemHealthMonitoring.test.tsx). Use deferred responses and fake timers, not real delays.

| Case | Expected result |
| --- | --- |
| Monitoring access is confirmed first. Pairing is confirmed before or after the first healthy backend snapshot. Hold capacity for 500 ms. | The pending icon has a neutral **Checking** label, not a blue **Unknown** background. It shows **OK** when the required healthy readings arrive. |
| Pairing is confirmed first. | The existing startup behavior continues. No capacity request starts before monitoring access is confirmed. |
| The first capacity request fails or times out. | **Checking** ends, the missing reading shows as **Unknown** if no warning or error takes precedence, and retries do not restart **Checking**. |
| An active SMB share reports a warning while capacity is pending. | The warning stays visible. |
| Pairing or monitoring access is lost while capacity is pending. | The pending check is cleared. A late response cannot restore readings for the old pairing or account. |

Run the focused System Health tests and the existing Companion status tests. If an authenticated browser session with a valid pairing is available, hard reload a monitored SMB connection and check the icon through the first capacity result. Review [Check System Health](../website/content/docs/4.0/user-guide/find-and-browse-files/check-system-health/index.md) after implementation. It already describes the neutral **Checking** state.
