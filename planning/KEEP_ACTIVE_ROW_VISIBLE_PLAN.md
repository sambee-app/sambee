# Keep the Active File Row Visible During Refresh

## Goal

Keep the top visible row at the same place in the viewport when a folder refresh adds or removes rows above it. From that position, scroll only as far as necessary to keep a previously visible active row in view. This applies to SMB folders and local drives, even when the pane does not have keyboard focus.

## Reproduction

1. Open two panes. The right pane shows a folder with more rows than fit in the viewport, sorted by name in ascending order.
2. Press **End** in the right pane. The last row becomes active and visible.
3. Press **Tab** to switch to the left pane. Select a file and copy it to the right pane with **F5**. The copied file sorts immediately before the original last file.

The copied file becomes the last visible row. The original last file stays active, but its row is below the viewport. The right pane should scroll by one row so both files are visible. Keyboard focus should stay in the left pane.

## Cause

[#589](https://github.com/sambee-app/sambee/pull/589) keeps the list mounted during an in-place refresh. The [refresh layout effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2174) finds the active file by identity at its new row index, restores the old pixel offset, and skips the normal scroll-to-active-row effect. The saved offset can leave the active row outside the viewport. It can also shift the visible rows when an update adds or removes rows above them.

The [copy tests](../frontend/e2e/file-browser-scroll-refresh.spec.ts#L540) passed in Chromium and Firefox, both with and without an SMB notification, while the screenshots showed the active row below the viewport. The tests require the old offset and check the active row's identity. A virtualized list can render a row outside its visible area, so neither check proves that the user can see the row.

## Implementation

### Measure the visible area and the scroll range separately

- In [the pane](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx#L339), pass the floating create menu only when at least one create action is enabled. Reuse the eligibility check from [the menu](../frontend/src/components/FileBrowser/CompactCreateMenu.tsx#L15) so the pane does not reserve space for a menu that returns `null`. A read-only compact pane with no selection has neither a floating button nor its bottom padding. Keep the selection dock independent of create permissions.
- Use the resolved bottom padding from [the scroll element](../frontend/src/components/FileBrowser/FileList.tsx#L145) as the reserved area for the compact overlay. It includes the safe-area inset and covers the full width of the dock. For the floating button, also reserve that bottom band so the entire row remains readable. Do not duplicate the CSS sizes in the refresh code. The unobscured viewport height is `max(0, clientHeight - reservedBottomInset)`.
- Use `max(0, scrollHeight - clientHeight)` as the upper limit on the actual scroll element after the new list height applies. The range includes the bottom padding that lets the last row clear the overlay. Do not calculate it from the row count or the unobscured height. The DOM dimensions are integers, but the browser can be at a valid fractional offset just beyond that limit. When the current `scrollTop` exceeds the integer limit by DOM rounding only, include that current offset in the range. Do not pull a valid resting position back to the rounded limit or treat elastic overscroll as extra scroll room.

### Capture the latest viewport and active row together

- In the [physical listing commit](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1379), capture the current scroll offset just before the owning response replaces the listing, not when the request starts. Use the old row bounds to capture the identity and top position of the first row that intersects the unobscured viewport, including a row clipped at the top. Do not use the first rendered row: the virtualizer renders extra rows outside the viewport. If no row is visible, omit the anchor.
- From the same snapshot, capture the active row's identity, old index, and visibility. Use the committed old row height from a ref that the layout effect updates. Use the current row height for the new bounds and include it in the restore effect's dependencies. Neither row needs to be mounted.
- Use one handoff in [the batched focus path](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1144) for all RAF-batched keyboard moves. This includes arrows, Home and End, Shift+Arrow, Shift+Home/End, repeated PageUp/PageDown, and type-ahead. For a real queued move, capture its target instead of the committed active row and mark it for reveal even if it is outside the old viewport. Keep it available until its focus and scroll take effect or the refresh restores it by identity.
- Clear a pending move explicitly if its target is already the committed index. Check when it is queued and again in the frame that applies it: a no-op state update does not guarantee a render or a scroll effect. Use the same cleanup to cancel the frame and discard the intent when immediate focus supersedes it, navigation or a tab switch invalidates it, or the pane unmounts. Consume only the matching move so an older completion does not clear a newer one. Keep the current request, tab, and location checks.

### Anchor the top row, then reveal the active row if necessary

1. In the [existing restore effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2174), find the top row by identity. If it survives, start at `savedOffset + (newRowTop - oldRowTop)` so the row keeps its position, including any fractional part clipped at the top. If the row height changed, restore the same fraction of the row instead of the same number of pixels into it. If there is no anchor or the anchor was removed, start at the saved offset. Clamp this starting offset to the actual scroll range. If the list is empty or the unobscured height is zero, only clamp the saved offset.
2. Find the captured active row by identity. If it was removed, keep the existing fallback to the nearest remaining row. At the anchored starting offset, reveal a queued keyboard target. Otherwise reveal a previously fully visible row only if it would now be clipped, and a previously partly visible row only if it would now have no overlap with the unobscured viewport. Do not reveal a row that was already off-screen.
3. If reveal is necessary, let `[top, bottom)` be the active row's new bounds in scroll coordinates and `height` the unobscured viewport height. If the row fits, clamp the starting offset to `[bottom - height, top]` to show the full row. If the row is taller than the viewport, clamp to `[top, bottom - height]` to show as much of the row as possible. Clamp the result to the actual scroll range again. This correction can move the top row, but only as far as the active row needs. In the copy reproduction, the anchor does not move until this correction scrolls down by one row.
4. Keep fractional offsets and use the browser's actual offset after the write. Do not write again for a rounding-only difference. A later refresh with the same **ordered** rows and unchanged viewport geometry must leave that offset unchanged. Do not change the sort rules: tied rows in size or modified-date sorts can change order when the provider returns them in a different order.
5. Before applying the restore, use the virtualizer's public `cancelScroll()` method to retire any outstanding index scroll. Do this even if the offset needs no DOM write. An **End** command can initially reach the actual scroll maximum, including its padding. If the row count grows, the command can reconcile to the old index, which is not the last index anymore. The normal row alignment can then pull the active row behind the compact dock. Do not replace the canceled command with another index scroll: this restore already computes an offset that accounts for the dock.
6. Apply at most one scroll write. Read back the actual `scrollTop`, and report it synchronously through the public `observeElementOffset` hook whenever it differs from `rowVirtualizer.scrollOffset`. Do this even without a write: the browser can clamp the DOM offset as the list shrinks while the virtualizer still has the old offset. Report `(actualOffset, false)` because this read-back does not start a native scroll event or its reset timer. Use the DOM offset to check for drift: the virtualizer can round its cached value to an earlier command target. Do not retry for that rounding difference. Keep the normal observer, clear the captured callback on cleanup, and notify it only if it still belongs to the current scroll element. Make sure the new row window renders before paint. Do not increase overscan, write to virtualizer internals, or run the separate keyboard scroll effect for the same restore.

Keep the fix in the shared physical-pane refresh path. The timing-sensitive parts are the queued keyboard handoff and the virtualizer update. Keep both local to this path. Do not add Copy or Move scroll handlers, timers, or bottom pinning. Do not change keyboard focus, multi-item selection, ordinary navigation, ZIP archive listings, or search. Preserve the behavior of actions that deliberately reveal an item, such as Create File or Rename.

## Verification

Update the [scroll refresh browser tests](../frontend/e2e/file-browser-scroll-refresh.spec.ts) before the fix. Confirm that the viewport assertion fails on the current code. Measure the row and the pane's scroll viewport in browser coordinates. For the compact dock case, limit the visible bottom edge to the top of the [rendered dock](../frontend/src/components/FileBrowser/CompactSelectionActions.tsx#L24). Measure that edge independently of the refresh code. Do not use DOM presence or `toBeVisible()` as proof that the row is in view.

| Case | Expected result |
| --- | --- |
| Copy with the SMB notification refresh first | The same list stays mounted. The original last file stays active and fully in view. The offset increases by one measured row height after the first refresh and does not change after copy completion. |
| Copy without an SMB notification | One completion refresh produces the same result. In both copy cases, the copied row is in view and keyboard focus stays in the source pane. |
| Move to a local drive or create a ZIP in a physical destination, with a new row before the active last row | The destination keeps the same active file in view with the same minimum adjustment. Keep the Move check for the source pane's fallback and scroll range. |
| Insert, then delete, rows entirely above the viewport | Verify that the same top visible row stays at the same position in the viewport, including when it is partly clipped. The numeric offset changes by the added or removed height. Use a position that does not hit a scroll limit. |
| Refresh with a visible active row that still fits at the anchored offset, or with an active row that the user scrolled out of view | Keep the anchored offset. Do not snap to the active row. |
| Delete the active last file | The preceding file becomes active and stays visible. The offset moves only as far as needed for the shorter list. |
| Delete the top visible row and enough rows above it to push the active row past the top edge | Fall back to the saved offset, then scroll up only far enough to reveal the same active row. Keep enough rows below that no bottom clamp accounts for the shift. |
| Refresh with a partly visible active row | Keep the anchored offset if the row still overlaps the viewport. If the refresh moves it completely out of view, use the nearest offset that reveals it fully, or as much as fits if it is taller than the viewport. |
| Move the active row beyond the old rendered window with a bulk insert or a sort-key change | The shift exceeds the ten-row overscan. Check for the correct destination rows at the first animation frame after the commit, before the virtualizer's native scroll listener runs. If necessary, buffer only that listener's callback on the test scroll element and deliver it after the check. Do not try to cancel or delay the browser's scroll itself. |
| Delete enough rows to make the browser clamp the offset before restore | Set up the saved offset so the browser clamps to the desired position on its own. Verify that there is no extra scroll write and that the virtualizer renders the new window before its native listener runs. |
| Hold a listing response while the user scrolls or while a keyboard focus move is queued | On release, anchor the latest top row, not the one visible when the request started. In a separate run, release the response with a batched **End** move still queued. Reveal its target at the new index and verify that the queued frame cannot scroll to its old index. |
| Refresh immediately after an **End** scroll command starts | With the compact dock open, let the command scroll to the old last row, then hold its reconciliation frame. Append a row after the old last row so the old row still fits at the existing offset and restore needs no write. Release the frame and verify that it cannot hide the active row or change the offset. |
| Refresh repeatedly at a fractional browser scroll maximum | Verify that the browser's `scrollTop` is fractional and above the integer limit in the setup. Record it before the first no-op refresh. The first and subsequent refreshes with identical ordered rows and geometry must leave it unchanged. |
| Insert a row before the active last row with the compact selection dock open | Start at the actual scroll maximum with the active row above the dock. After refresh, the active row remains fully above the dock and the offset reaches the new actual maximum, including its bottom padding. Keep the selection and dock open. |
| Refresh a read-only compact pane with no selection | Verify that the create button and its reserved padding are absent. Start with the active row visible in the bottom band where the button would otherwise be. Insert a row before it in the server listing and verify that the refresh still reveals the active row. |

Keep the three Copy and Move cases in `production CI correctness`. Add three cases to that block: insert and delete above the viewport in one test, compact dock visibility, and the in-flight **End** scroll command. Update the [CI case list](../frontend/scripts/ci-test-policy.mjs#L10) and the [CI policy test](../frontend/src/__tests__/scripts/ci-test-policy.test.ts#L53). Three new cases in each of two engines increase the expected production count from 36 to 42.

Add focused Vitest checks alongside the [pane hook tests](../frontend/src/pages/__tests__/useFileBrowserPane.test.tsx#L1467) for retaining a real pending **End** move, clearing a no-op **Home** move with row 0 off-screen, and discarding a queued move on a tab switch or immediate focus change. Verify the fractional clamp and the no-write offset notification with controlled geometry. Extend the [shared virtualizer mock](../frontend/src/__mocks__/@tanstack/react-virtual.tsx) for cancellation and offset reporting. Extend the [compact pane tests](../frontend/src/pages/__tests__/FileBrowserPane.test.tsx#L523) to verify that disabled create actions leave no reserved space. These checks run in frontend CI even when their full browser scenarios run separately.

Run the mocked browser suite in Chromium and Firefox from the frontend directory:

```shell
npm exec -- playwright test e2e/file-browser-scroll-refresh.spec.ts --project=chromium --project=firefox
```

## Release Note

After verification, update the existing physical-folder refresh bullet in the [4.0 release notes](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md#L33). Explain that changes above the visible rows no longer shift the view when it can stay in place, and that refresh keeps the active file in view if it was already visible. Keep the existing note about what happens when the active file is deleted.
