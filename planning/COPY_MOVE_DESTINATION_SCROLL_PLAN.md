# Preserve File Browser Scroll During Refresh

## Copy Reproduction

1. Open two panes. The left pane shows a local drive. The right pane shows an SMB folder with more rows than fit in the pane, sorted by name in ascending order.
1. Press **End** in the right pane. The last file becomes active, and the pane scrolls to the bottom.
1. Press **Tab** to switch to the left pane. Select a file and press **F5**. Confirm the copy. The new file sorts immediately before the last file in the right pane.

The right pane must keep its scroll offset so the copied file is visible. Instead, the pane can jump to the top. Neither the copied file nor the original last file is visible.

## Physical Folder Root Cause

The SMB change notification and the copy completion can each refresh the destination. When the [notification refresh](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1610) adds the copied row first, it keeps the list mounted, preserves the scroll offset, and finds the original active file at its new row index.

The [copy completion refresh](../frontend/src/pages/FileBrowser.tsx#L3575) then [forces another listing request](../frontend/src/pages/FileBrowser.tsx#L3290) without `preserveVisibleContent`. The [pane renders a spinner instead of the list](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx#L832). The replacement list starts at the top. The row count and active row index have not changed since the notification refresh, so the [scroll-to-active-row effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2154) does not run. If the copy completion refresh adds the row first, the count changes and the effect scrolls to the old row index. This can make the copy look correct even though the original offset and active file were not preserved.

The same reload path affects other operations:

- [Create ZIP](../frontend/src/pages/FileBrowser.tsx#L3750) reloads the physical destination through the same helper as Copy and Move. It also reloads the destination when [archive creation reports partial output](../frontend/src/pages/FileBrowser.tsx#L3762).
- [Delete](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L3677) replaces the list after a successful deletion. If the active last file was deleted, its old index is no longer valid.
- [Refresh and Retry](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L3343) can replace the list even when its contents do not change.

With test data, the copy dropped from 2,605 px to 0 in Chromium and Firefox. Delete and manual Refresh each dropped from 2,550 px to 0 in Chromium. With in-place refresh enabled, Copy and Refresh kept the exact offset. Delete stayed at the new bottom, 32 px higher, and made the preceding file active.

## 1. Refresh Physical Folders in Place

- Pass `preserveVisibleContent: true` with `forceRefresh: true` when Copy, Move, Create ZIP, Delete, Refresh, or Retry reloads the displayed physical folder. Apply the same rule to local drives and SMB. Keep the explicit requests so the listings update even when no notification arrives.
- Reuse [the existing pane logic](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2097) to keep the list mounted. Preserve the scroll offset that applies when the response arrives. If the list is shorter, limit the offset to the new scroll range. Preserve the active file by identity. If it was deleted, use the nearest valid row.
- Keep existing request and location checks and error handling. Do not change initial loads, navigation to another folder, or recovery when a folder no longer exists. Do not change notification timing or add timers.

After Copy or Move, keep keyboard focus in the source pane. Do not move to the copied or moved file. In the reproduction, the new second-to-last row is visible at the same offset. The original last file stays active but can move one row below the viewport. Do not pin the list to the bottom.

Upload, ZIP extraction, and automatic updates already refresh physical folders in place. Create File, Create Folder, and Rename can scroll to the changed item by design. Do not change these behaviors.

### Invalidate Duplicate Tabs Before Reloading

[The captured-location refresh](../frontend/src/pages/FileBrowser.tsx#L3272) skips tab invalidation in a pane if it reloads the active tab. [Delete](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L3653) reloads the current location without invalidating duplicate tabs. A forced reload clears the directory cache entry, but neither path marks inactive copies of the folder or ZIP tabs in that folder for revalidation. Without a notification, those tabs can reopen without a new request.

- Invalidate each affected physical directory in both panes before reloading either pane. Use the existing [directory and tab invalidation](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1600). It also marks inactive ZIP tabs whose archive is in that directory. Mark a pending navigation to the same directory for revalidation, as [Create and Rename already do](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L3708).
- After successful Delete, use the parent directory from the delete targets, not the pane's location after the request. Use the same refresh path as Copy, Move, and Create ZIP so both panes invalidate matching tabs. Reload only active listings that still match their captured locations. Do not reload a folder that the user opened while Delete was in progress.

## 2. Reload Only the Connections That Changed

[The settings change handler](../frontend/src/pages/FileBrowser.tsx#L5069) reloads each active pane whose connection still exists. It invalidates only the connections that those panes display. Affected cache entries and tabs can therefore survive if neither pane displays the changed connection.

A forced reload is not sufficient after a settings change. A [failed physical reload](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1395) with a non-404 error leaves the old rows and the physical listing flag in place. When loading ends, [the pane can display those rows again](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx#L851). Also, [soft connection invalidation](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L4024) leaves retained rows in inactive tabs. [Tab activation](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L4703) can display those rows during revalidation if the listing is still recent.

### Identify and Evict Affected Listings

- Replace the no-argument callback with a typed change: an SMB connection ID, or a local-drive pairing or unpairing event. Emit it when the settings change succeeds, before waiting for a separate settings refresh. Use the saved ID on [SMB save](../frontend/src/pages/ConnectionSettings.tsx#L152) and capture the selected ID before the async request on [SMB delete](../frontend/src/pages/ConnectionSettings.tsx#L175). In [LocalDrivesSettings.tsx](../frontend/src/pages/LocalDrivesSettings.tsx#L217), report pairing and unpairing separately. On unpairing, keep [clearStoredSecret](../frontend/src/pages/LocalDrivesSettings.tsx#L244) before the event so the next probe cannot use the old secret.
- Forward the change unchanged through [SettingsDialog.tsx](../frontend/src/components/Settings/SettingsDialog.tsx), [MobileSettingsDrawer.tsx](../frontend/src/components/Mobile/MobileSettingsDrawer.tsx), [SettingsCategoryContent.tsx](../frontend/src/components/Settings/SettingsCategoryContent.tsx), and [ConnectionsSettings.tsx](../frontend/src/pages/ConnectionsSettings.tsx) to [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx#L5069). Do not infer settings changes by comparing connection records.
- Evict matching listings in both panes before waiting for the catalog. Match the exact SMB ID, or use [isLocalDrive](../frontend/src/services/backendRouter.ts#L66) to match all local drives. Clear all matching directory cache entries, even if neither pane displays a matching connection. Eviction itself makes no network requests.
- For an affected active listing, clear the rows and reset `hasPhysicalListingRef`, listing metadata, and any ZIP paging state. Cancel affected listing, navigation, and link-target requests. Use the existing request ownership checks so a late response cannot restore old rows or repopulate the cache.
- For affected inactive tabs, reuse the [tab listing eviction](../frontend/src/pages/FileBrowser/tabSessions.ts#L171) pattern: clear retained rows, listing flags, timestamp, and ZIP cursor, then mark the session evicted. Apply the same rule to a matching [Undo Close Tab record](../frontend/src/pages/FileBrowser.tsx#L3211). Keep safe tab metadata such as the location and sort order. Keep soft invalidation for ordinary content changes.
- Settings eviction is stricter than overflow eviction. Clear `selectedFiles` and `selectionAnchor` on affected active tabs, inactive tabs, and Undo Close Tab records. Discard pending selection and row-focus restores for those tabs. A new file with the same name must not inherit the old selection. Do not change ordinary overflow eviction.
- Live Search has its own rows and stream. The listing reload skips Search tabs, and evicting a folder listing does not stop its searches. In both panes, close affected Search tabs with the [clearSearches and closeTab pattern](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L5019). Match the source ID in the search session's request, not the tab's connection ID. Mark the catalog refresh pending and evict affected folder snapshots before closing any search. Close matching inactive Search tabs before the active one. Closing the session [aborts its stream and discards its rows](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts#L182), so late results cannot come back. Do not add these tabs to Undo Close Tab. Keep unrelated searches open.

### Clear the Browser Recovery Snapshot

The [snapshot save effect](../frontend/src/pages/FileBrowser.tsx#L1564) writes the SMB catalog and pane rows and selections to `sessionStorage`. During loading or after an error, skipping a save does not remove the previous snapshot. On a page reload, [initial recovery](../frontend/src/pages/FileBrowser.tsx#L1528) can use that snapshot for a matching route before fresh requests finish.

- Call [clearBrowserRecoverySnapshot](../frontend/src/services/browserRecoverySnapshot.ts#L123) as part of every settings or pairing eviction, before waiting for any request. Clear the complete snapshot because it holds the catalog and both panes. Leave workspace and tab metadata intact.
- Reuse the settings refresh state to prevent snapshot writes while a changed catalog is still unconfirmed, whether the request is pending or failed. Once the catalog is confirmed, save only when the current route meets the existing save conditions and all included listings are valid. An evicted listing is not valid until a fresh load succeeds. Do not let an unrelated render or a late response save pre-change data again.

### Refresh the Catalog and Reload Affected Panes

- For an SMB change, refresh only the SMB catalog and use the current Companion drive list. The current handler also [fetches drives live](../frontend/src/services/browserConnectionCatalogService.ts#L13). If that fetch fails, it uses an empty list and can navigate an unrelated local-drive pane away. An SMB edit must not probe Companion or decide whether a local drive was removed.
- For a pairing or unpairing event, run a fresh probe through [useCompanion.ts](../frontend/src/hooks/useCompanion.ts#L89). Today, `detect` can return a probe that started before the change, and its promise does not report success or failure. Give the settings path a fresh attempt with an explicit outcome and the drive list on success. Let only that attempt publish Companion state or clear its loading indicator. Keep the usual shared probe for background polling and avoid a second drive fetch.
- Without confirmed unpairing, a failed probe leaves the last known drive list for routing, not the old listings. A successful empty list or confirmed unpairing is evidence of removal; a failed probe is not. On confirmed unpairing, clear `companion.drives` immediately, before the fresh probe. [The transient failure path](../frontend/src/hooks/useCompanion.ts#L91) sets the status but does not clear old drives. Keep the list empty if the status probe fails or a pre-unpair probe completes late.
- Track a request sequence for each catalog. Evict on every change, and keep the set of affected SMB IDs until the latest SMB request handles them all. Only the latest request for its catalog can publish results or errors, reload panes, or apply fallback. A superseded response must not clear another request's loading state. Keep SMB and Companion requests independent.
- After the current catalog request succeeds, check each pane's current tab and location. Reload only affected active locations that still exist. Do not preserve pre-change rows. On confirmed removal, use the normal fallback with the latest confirmed catalogs, not a catalog from before the request. When the left connection is removed, [the current fallback](../frontend/src/pages/FileBrowser.tsx#L5117) drops the right pane. Keep a surviving right pane in the route with its current tab and location, and do not reload or move its viewport. Keep the first-connection and confirmed empty-catalog behavior.

### Settle Loading and Retry

Today [the catalog error handler](../frontend/src/pages/FileBrowser.tsx#L5142) only logs. Once eviction clears the rows, that is not enough: the pane can show either an empty directory or a spinner that never stops. The [inline alert](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx#L851) also requires `directoryUnavailable`, which [excludes ZIP locations](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L5335).

- Show the loading indicator for an evicted active folder or ZIP from eviction through catalog refresh and listing load. If the user opens another affected tab during catalog refresh, let it wait for the same result instead of starting a listing request. Do not let tab activation, route sync, or automatic refresh bypass the catalog step. Leave unrelated tabs alone.
- On catalog or listing failure, stop loading and show the existing inline alert with a useful error and recovery action for the affected folder or ZIP. An empty directory message is only correct after a successful empty listing. Do not use row count to tell a failed ZIP load from a loaded empty ZIP. Keep pre-change rows absent. If the user switched tabs, do not set the error on the new, unrelated tab.
- Use the listing failure state to show the pane's inline ZIP error. Do not broaden `directoryUnavailable`: it also controls [notification suppression](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx#L659), [quick-bar results](../frontend/src/pages/FileBrowser.tsx#L4564), and [top-level alerts](../frontend/src/pages/FileBrowser.tsx#L5366). Do not repeat the inline error in a toast or suppress unrelated notifications.
- Retry the failed step: retry the catalog first if it failed, then reload the listing. If only the listing failed, retry that listing without fetching the catalog again. Keep catalog failure state for affected tabs activated later. If there is no affected active pane to display a catalog failure, use the existing notification surface with a Retry action. Do not leave a failure only in the log.

### Give ZIP Reloads One Owner

A catalog update changes the route inputs. [Route sync](../frontend/src/pages/FileBrowser.tsx#L2189) can call [applyLocation](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L5100) on both panes. Its ZIP check requires rows and no active load. An evicted, empty, or loading ZIP can therefore run [route resolution](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L4489), which makes item-info and listing requests. This can race the settings reload or send Companion requests for an unrelated pane.

- Treat catalog-only sync of the same tab, connection, and normalized ZIP path as a no-op, even if the listing is empty or loading. Do not restart resolution or cancel an existing load on that path. Keep resolution for real navigation, including a changed resolved connection or a path that has not yet been resolved.
- For an affected tab that still points to the same resolved ZIP after the catalog refresh, let the explicit settings reload fetch its listing. Do not also resolve its route. Retry uses that same reload path once the catalog is ready. An unrelated ZIP keeps its current load or its empty listing.

## Verification

Add browser tests in Chromium and Firefox. Use folders with more rows than fit on screen. Hold listing responses to control the order of events. Check that the same scroll container stays mounted during an in-place request. After the response, check its actual offset, the visible rows, and the active file by identity.

| Case | Expected result |
| --- | --- |
| Copy from local to SMB with **End**, then **Tab**, then select and press **F5**. Run once with the SMB notification refresh completing first, and once without a preceding notification. | In both cases the same list stays mounted, its offset does not change, the copied row is visible, and the original last file stays active. Keyboard focus returns to the source pane when the dialog closes. |
| Move from SMB to local with **F6**. Use two scrollable folders and no notification. | Both listings update. The destination keeps its offset and active file, and the moved row is visible. The source keeps its offset or adjusts only to fit the shorter list. Keyboard focus stays in the source pane. |
| Create a ZIP in a visible physical destination. | The ZIP appears. The destination retains its offset and active file. |
| Press **End**, then delete the active last file. | The list stays mounted. The offset moves only as far as the shorter list requires, and the preceding file becomes active. |
| Press **End**, then **Ctrl+R** in a local-drive folder without changing its contents. | The offset and active file stay the same. |

Put the two Copy cases and the Move case under `production CI correctness`. Register their exact titles in [expectedBrowserCases](../frontend/scripts/ci-test-policy.mjs#L29) for both engines. [The CI runner](../frontend/scripts/run-browser-ci.mjs#L4) uses [the Playwright filter](../frontend/playwright.config.ts#L24), and the reporter rejects missing or unexpected cases. Mock HTTP requests and the [cross-backend transfer WebSocket](../frontend/src/services/api.ts#L2610) in both directions. Also mock the SMB directory notification socket to control when the notification arrives. The tests must not depend on live SMB or a paired Companion. Run the other browser cases as standalone specs in both engines.

Add focused unit or integration checks:

- Hold and fail a catalog request with an affected physical folder and an affected ZIP open. Verify loading, then an inline error with Retry rather than an empty list or a stuck spinner. Retry must fetch the catalog first. Also fail the subsequent listing with a non-404 error and verify that Retry now reloads only the listing. For the ZIP error, check that there is no duplicate toast and that unrelated notifications and top-level alerts still work. Switch to an unrelated tab while a request is pending and verify that the result does not change that tab. A late pre-change listing must not restore old rows.
- Extend the [page recovery tests](../frontend/src/pages/__tests__/FileBrowser-rendering.test.tsx#L86). Save a snapshot with pre-change rows and a selection. Trigger an SMB settings or local pairing change, then remount the same route with the same `sessionStorage`. Cover a pending refresh, a failed catalog request, and a failed listing request. Verify that the old catalog, rows, and selection are not restored, even if an unrelated pane renders again before the remount. Verify that a successful refresh can save a new snapshot.
- Edit two SMB connections in quick succession and complete the requests in reverse order. Verify that both scopes are evicted, the newer request handles both, and the older response cannot publish a catalog, apply fallback, issue a reload, or clear loading. Verify that an overlapping Companion refresh can finish independently.
- Start a background Companion probe, then pair or unpair. Verify that the settings refresh uses a new probe, rejects stale state from the old one, and reports failure separately from an empty result. Fail the drive fetch after pairing. After confirmed unpairing, fail the status probe and verify that `companion.drives` stays empty and removed drives are not offered as fallback targets. With several local drives in caches or tabs, verify that all affected listings are evicted and SMB panes are not reloaded.
- Remove the left connection in dual-pane mode. Verify that the right pane keeps its route, tab, and scroll offset and makes no new listing request.
- Edit or remove an SMB connection that appears only in cached folders or inactive tabs in both panes. Verify a fresh load on activation and no old rows. Use a new listing with a same-named file to check that an affected active tab, inactive tab, or restored Undo Close Tab record does not restore an old selection or anchor. Include a retained ZIP tab.
- Change an SMB connection or unpair local drives with active and inactive Live Search tabs targeting the affected scope. Verify that matching searches close, late batches cannot restore rows, and unrelated searches stay open.
- Edit an SMB connection with an affected ZIP and an unrelated local ZIP open. Test the unrelated ZIP both empty and loading. Verify one listing reload for the affected ZIP, no extra route resolution, and no Companion request, local reload, or fallback caused by the edit. Check that a real ZIP navigation still resolves its path.
- With notifications disabled, verify that a copy or delete invalidates a recent inactive folder or ZIP tab in a pane that also reloads the active folder. Use a tab that would otherwise reuse its listing on activation. Cover a tab switch while Delete is pending and verify that the reload does not target the new folder.

Run the existing [copy and move](../frontend/src/pages/__tests__/FileBrowser-interactions-copy-move.test.tsx), [delete](../frontend/src/pages/__tests__/FileBrowser-interactions-delete.test.tsx), [archive workflow](../frontend/src/pages/__tests__/FileBrowser-interactions-archives.test.tsx), [pane refresh](../frontend/src/pages/__tests__/useFileBrowserPane.test.tsx), and [tab retention](../frontend/src/pages/__tests__/useFileBrowserPane-tabs.test.tsx) tests. Also run [FileBrowser-url-routing.test.tsx](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx), [ConnectionSettings.test.tsx](../frontend/src/pages/__tests__/ConnectionSettings.test.tsx), [LocalDrivesSettings.test.tsx](../frontend/src/pages/__tests__/LocalDrivesSettings.test.tsx), and [LocalDrivesSettings-pairing.test.tsx](../frontend/src/pages/__tests__/LocalDrivesSettings-pairing.test.tsx). Update the [routing test's settings mock](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx#L104) to pass a change descriptor, not a click event. Run the frontend type check for the callback changes.

After the fix passes verification, update [What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): The file list no longer jumps to the top after a copy, move, deletion, or refresh.

## Follow-Up: Preserve Scroll Inside ZIP Files

Track this separately from the physical folder fix. [The archive loader](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1469) does not use `preserveVisibleContent`. A full refresh removes the list and replaces the loaded pages with page one. In a separate case, appending a page leaves the list mounted, but the change in row count runs [the scroll-to-active-row effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2157). If the user scrolled with the mouse and the first row is still active, the view can jump back to it. Both cases reproduced in Chromium.

- On append, preserve the viewport when new rows arrive. Do not scroll to the active row solely because the count changed. Keep explicit keyboard navigation working.
- On refresh of the same ZIP directory, preserve the viewport if the refreshed rows still support it. Do not mix old pages with pages from a changed ZIP. Assess the cost of fetching enough pages again before choosing a refresh strategy. Keep this work out of the physical folder fix.
- Test a ZIP directory with at least two pages. Scroll with the first row still active and verify that the next page does not move the viewport to the top. Then refresh from the second page. Cover manual refresh and a parent folder notification, and verify that replacing the ZIP does not leave stale rows.
