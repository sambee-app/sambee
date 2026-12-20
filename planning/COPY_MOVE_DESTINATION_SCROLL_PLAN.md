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

- Replace the no-argument callback with a typed change: an SMB connection ID, or a local-drive pairing or unpairing event. Emit it when the settings change succeeds, before waiting for a separate settings refresh. Use the saved ID on [SMB save](../frontend/src/pages/ConnectionSettings.tsx#L152) and capture the selected ID before the async request on [SMB delete](../frontend/src/pages/ConnectionSettings.tsx#L175). In [LocalDrivesSettings.tsx](../frontend/src/pages/LocalDrivesSettings.tsx#L217), report pairing and unpairing separately so confirmed unpairing does not depend on a drive request.
- Forward the change unchanged through [SettingsDialog.tsx](../frontend/src/components/Settings/SettingsDialog.tsx), [MobileSettingsDrawer.tsx](../frontend/src/components/Mobile/MobileSettingsDrawer.tsx), [SettingsCategoryContent.tsx](../frontend/src/components/Settings/SettingsCategoryContent.tsx), and [ConnectionsSettings.tsx](../frontend/src/pages/ConnectionsSettings.tsx) to [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx#L5069). Do not infer settings changes by comparing connection records.
- Evict matching listings in both panes before waiting for the catalog. Match the exact SMB ID, or use [isLocalDrive](../frontend/src/services/backendRouter.ts#L66) to match all local drives. Clear all matching directory cache entries, even if neither pane displays a matching connection. Eviction itself makes no network requests.
- For an affected active listing, clear the rows and reset `hasPhysicalListingRef`, listing metadata, and any ZIP paging state. Cancel affected listing, navigation, and link-target requests. Use the existing request ownership checks so a late response cannot restore old rows or repopulate the cache. Clear pending restores that could reapply the old listing or its selection. If the reload fails, show the existing error without restoring pre-change rows.
- For affected inactive tabs, reuse the [tab listing eviction](../frontend/src/pages/FileBrowser/tabSessions.ts#L171) pattern: clear retained rows, listing flags, timestamp, and ZIP cursor, then mark the session evicted. Apply the same rule to a matching [Undo Close Tab record](../frontend/src/pages/FileBrowser.tsx#L3211). Keep safe tab metadata such as the location and sort order. Keep soft invalidation for ordinary content changes.

### Refresh the Catalog and Reload Affected Panes

- For an SMB change, refresh only the SMB catalog and use the current Companion drive list. The current handler also [fetches drives live](../frontend/src/services/browserConnectionCatalogService.ts#L13). If that fetch fails, it uses an empty list and can navigate an unrelated local-drive pane away. An SMB edit must not probe Companion or decide whether a local drive was removed.
- For a local pairing change, refresh the Companion catalog. Use a successful drive response or confirmed unpairing to determine which local drives are gone. If the refresh fails, report the failure and keep the last known catalog for routing, not the old listings. Do not treat a failed request as an empty list.
- Once the catalog is ready, check each pane's current location, not the location captured before the request. Reload only active listings whose connection matches the change and still exists. Do not preserve their old rows. On confirmed removal, use the existing fallback rules for the removed connection, but keep a surviving pane's location and viewport. Keep the behavior for the first connection and for an empty catalog.

## Verification

Add browser tests in Chromium and Firefox. Use folders with more rows than fit on screen. Hold listing responses to control the order of events. Check that the same scroll container stays mounted during an in-place request. After the response, check its actual offset, the visible rows, and the active file by identity.

| Case | Expected result |
| --- | --- |
| Copy from local to SMB with **End**, then **Tab**, then select and press **F5**. Run once with the SMB notification refresh completing first, and once without a preceding notification. | In both cases the same list stays mounted, its offset does not change, the copied row is visible, and the original last file stays active. Keyboard focus returns to the source pane when the dialog closes. |
| Move from SMB to local with **F6**. Use two scrollable folders and no notification. | Both listings update. The destination keeps its offset and active file, and the moved row is visible. The source keeps its offset or adjusts only to fit the shorter list. Keyboard focus stays in the source pane. |
| Create a ZIP in a visible physical destination. | The ZIP appears. The destination retains its offset and active file. |
| Press **End**, then delete the active last file. | The list stays mounted. The offset moves only as far as the shorter list requires, and the preceding file becomes active. |
| Press **End**, then **Ctrl+R** in a local-drive folder without changing its contents. | The offset and active file stay the same. |

Put the two Copy cases and the Move case under `production CI correctness`. Register their exact titles in [expectedBrowserCases](../frontend/scripts/ci-test-policy.mjs#L29) for both engines. [The CI runner](../frontend/scripts/run-browser-ci.mjs#L4) uses [the Playwright filter](../frontend/playwright.config.ts#L24), and the reporter rejects missing or unexpected cases. Use controlled listing, transfer, and notification responses so the tests do not depend on live SMB or a paired Companion. Run the other browser cases as standalone specs in both engines.

Add focused unit or integration checks:

- Fail an affected active reload with a non-404 error. Verify that pre-change rows stay absent, that the error is shown, and that a late pre-change response cannot restore those rows.
- Edit or remove an SMB connection that appears only in cached folders or inactive tabs in both panes. Verify that those tabs load fresh data on activation without showing old rows first. Include ZIP and Undo Close Tab coverage. Pair or unpair with more than one local drive represented in the caches or tabs. Verify that all affected listings are evicted and that the SMB pane does not reload.
- Edit an SMB connection while an unrelated local-drive pane is open and Companion is unavailable. Verify that no Companion request, local-drive reload, or fallback occurs. Test a failed drive fetch during a local pairing refresh separately from confirmed removal.
- With notifications disabled, verify that a copy or delete invalidates a recent inactive folder or ZIP tab in a pane that also reloads the active folder. Use a tab that would otherwise reuse its listing on activation. Cover a tab switch while Delete is pending and verify that the reload does not target the new folder.

Run the existing [copy and move](../frontend/src/pages/__tests__/FileBrowser-interactions-copy-move.test.tsx), [delete](../frontend/src/pages/__tests__/FileBrowser-interactions-delete.test.tsx), [archive workflow](../frontend/src/pages/__tests__/FileBrowser-interactions-archives.test.tsx), [pane refresh](../frontend/src/pages/__tests__/useFileBrowserPane.test.tsx), and [tab retention](../frontend/src/pages/__tests__/useFileBrowserPane-tabs.test.tsx) tests. Also run [FileBrowser-url-routing.test.tsx](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx), [ConnectionSettings.test.tsx](../frontend/src/pages/__tests__/ConnectionSettings.test.tsx), [LocalDrivesSettings.test.tsx](../frontend/src/pages/__tests__/LocalDrivesSettings.test.tsx), and [LocalDrivesSettings-pairing.test.tsx](../frontend/src/pages/__tests__/LocalDrivesSettings-pairing.test.tsx). Update the [routing test's settings mock](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx#L104) to pass a change descriptor, not a click event. Run the frontend type check for the callback changes.

After the fix passes verification, update [What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): The file list no longer jumps to the top after a copy, move, deletion, or refresh.

## Follow-Up: Preserve Scroll Inside ZIP Files

Track this separately from the physical folder fix. [The archive loader](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1469) does not use `preserveVisibleContent`. A full refresh removes the list and replaces the loaded pages with page one. In a separate case, appending a page leaves the list mounted, but the change in row count runs [the scroll-to-active-row effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2157). If the user scrolled with the mouse and the first row is still active, the view can jump back to it. Both cases reproduced in Chromium.

- On append, preserve the viewport when new rows arrive. Do not scroll to the active row solely because the count changed. Keep explicit keyboard navigation working.
- On refresh of the same ZIP directory, preserve the viewport if the refreshed rows still support it. Do not mix old pages with pages from a changed ZIP. Assess the cost of fetching enough pages again before choosing a refresh strategy. Keep this work out of the physical folder fix.
- Test a ZIP directory with at least two pages. Scroll with the first row still active and verify that the next page does not move the viewport to the top. Then refresh from the second page. Cover manual refresh and a parent folder notification, and verify that replacing the ZIP does not leave stale rows.
