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

- Pass `preserveVisibleContent: true` with `forceRefresh: true` in [the captured-location refresh](../frontend/src/pages/FileBrowser.tsx#L3272), after Delete, and when refreshing or retrying the displayed physical folder. Apply the same rule to local drives and SMB. Keep the explicit requests so the listings update even when no notification arrives.
- Reuse [the existing pane logic](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2097) to keep the list mounted. Preserve the scroll offset that applies when the response arrives. If the list is shorter, limit the offset to the new scroll range. Preserve the active file by identity. If it was deleted, use the nearest valid row.
- Keep existing request and location checks, cache invalidation, and error handling. Do not change initial loads, navigation to another folder, or recovery when a folder no longer exists. Do not change notification timing or add timers.

After Copy or Move, keep keyboard focus in the source pane. Do not move to the copied or moved file. In the reproduction, the new second-to-last row is visible at the same offset. The original last file stays active but can move one row below the viewport. Do not pin the list to the bottom.

Upload, ZIP extraction, and automatic updates already refresh physical folders in place. Create File, Create Folder, and Rename can scroll to the changed item by design. Do not change these behaviors.

## 2. Reload Only the Connections That Changed

[Connection settings changes](../frontend/src/pages/FileBrowser.tsx#L5069) can trigger a full listing reload in both panes, even when neither displays the changed connection.

- Keep the catalog refresh. Pass the affected SMB connection ID from [save or delete](../frontend/src/pages/ConnectionSettings.tsx#L172). Use that ID to decide which pane needs a reload. Do not infer whether credentials changed by comparing the returned connection records.
- Treat [pairing or unpairing](../frontend/src/pages/LocalDrivesSettings.tsx#L221) as a change to local drives. Do not reload SMB panes for that change. Leave the viewport alone in panes that display an unaffected connection.
- Keep the existing reload and cache invalidation for affected connections. Keep the existing fallback if a displayed connection is removed. Do not keep rows from a previous target or access state just to retain the offset.

## Verification

Add focused browser tests in Chromium and Firefox. Use a folder with more rows than fit on screen. Hold listing responses to control the order of events. Check the same scroll container during the request, and check its actual offset and the active file after the response.

| Case | Expected result |
| --- | --- |
| Copy with **End**, then **Tab**, then select and press **F5**. Run once with the notification refresh completing first, and once without a preceding notification. | In both cases the same list stays mounted, its offset does not change, the copied row is visible, and the original last file stays active. Keyboard focus returns to the source pane when the dialog closes. |
| Create a ZIP in a visible physical destination. | The ZIP appears. The destination retains its offset and active file. |
| Press **End**, then delete the active last file. | The list stays mounted. The offset moves only as far as the shorter list requires, and the preceding file becomes active. |
| Press **End**, then **Ctrl+R** without changing the folder contents. | The offset and active file stay the same. |
| Edit an unrelated SMB connection while two panes show loaded folders. Pair or unpair while an SMB folder is visible. | The settings change takes effect. Unaffected panes make no new listing request and do not change scroll position. An affected pane still reloads or uses the existing fallback if its connection is removed. |

Run the existing [copy and move](../frontend/src/pages/__tests__/FileBrowser-interactions-copy-move.test.tsx), [delete](../frontend/src/pages/__tests__/FileBrowser-interactions-delete.test.tsx), [archive workflow](../frontend/src/pages/__tests__/FileBrowser-interactions-archives.test.tsx), and [pane refresh](../frontend/src/pages/__tests__/useFileBrowserPane.test.tsx) tests. Check both local and SMB behavior. After the fix passes verification, update [What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): The file list no longer jumps to the top after a copy, move, deletion, or refresh.

## Follow-Up: Preserve Scroll Inside ZIP Files

Track this separately from the physical folder fix. [The archive loader](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1469) does not use `preserveVisibleContent`. A full refresh removes the list and replaces the loaded pages with page one. In a separate case, appending a page leaves the list mounted, but the change in row count runs [the scroll-to-active-row effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2157). If the user scrolled with the mouse and the first row is still active, the view can jump back to it. Both cases reproduced in Chromium.

- On append, preserve the viewport when new rows arrive. Do not scroll to the active row solely because the count changed. Keep explicit keyboard navigation working.
- On refresh of the same ZIP directory, preserve the viewport if the refreshed rows still support it. Do not mix old pages with pages from a changed ZIP. Assess the cost of fetching enough pages again before choosing a refresh strategy. Keep this work out of the physical folder fix.
- Test a ZIP directory with at least two pages. Scroll with the first row still active and verify that the next page does not move the viewport to the top. Then refresh from the second page. Cover manual refresh and a parent folder notification, and verify that replacing the ZIP does not leave stale rows.
