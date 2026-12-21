# Keep the Active File Row Visible During Refresh

## Goal

Keep the current scroll position in a file-browser pane unless a folder refresh would move its visible active row out of view. If the pane must scroll, move only as far as necessary. This applies to SMB folders and local drives, even when the pane does not have keyboard focus.

## Reproduction

1. Open two panes. The right pane shows a folder with more rows than fit in the viewport, sorted by name in ascending order.
2. Press **End** in the right pane. The last row becomes active and visible.
3. Press **Tab** to switch to the left pane. Select a file and copy it to the right pane with **F5**. The copied file sorts immediately before the original last file.

The copied file becomes the last visible row. The original last file stays active, but its row is below the viewport. The right pane should scroll by one row so both files are visible. Keyboard focus should stay in the left pane.

## Cause

[#589](https://github.com/sambee-app/sambee/pull/589) keeps the list mounted during an in-place refresh. The [refresh layout effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2174) finds the active file by identity at its new row index, restores the old pixel offset, and skips the normal scroll-to-active-row effect. The saved offset can leave the active row outside the viewport.

The [copy tests](../frontend/e2e/file-browser-scroll-refresh.spec.ts#L540) passed in Chromium and Firefox, both with and without an SMB notification, while the screenshots showed the active row below the viewport. The tests require the old offset and check the active row's identity. A virtualized list can render a row outside its visible area, so neither check proves that the user can see the row.

## Implementation

### Measure the visible area and the scroll range separately

- Use the resolved bottom padding from [the scroll element](../frontend/src/components/FileBrowser/FileList.tsx#L145) as the reserved area for the compact overlay. It includes the safe-area inset and covers the full width of the dock. For the floating button, also reserve that bottom band so the entire row remains readable. Do not duplicate the CSS sizes in the refresh code. The unobscured viewport height is `max(0, clientHeight - reservedBottomInset)`.
- Limit the offset to `[0, max(0, scrollHeight - clientHeight)]` on the actual scroll element after the new list height applies. Do not calculate this limit from the row count or the unobscured height. The actual scroll range includes the bottom padding that lets the last row clear the overlay.

### Capture the latest row and scroll position together

- In the [physical listing commit](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1379), capture the current scroll offset, the active row's identity and old index, and its visibility in the unobscured viewport. Read these just before the owning response replaces the listing, not when the request starts. Use the committed old row height from a ref that the layout effect updates. Use the current row height for the new bounds and include it in the restore effect's dependencies. Do not depend on the row being mounted.
- If an arrow-key move is queued, capture its target instead and mark it for reveal even if it is outside the old viewport. Keep the [pending keyboard target](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1144) available until its focus and scroll take effect, not only until its animation frame queues a state update. Restore the captured target by identity and consume the queued move so no old-index scroll can run afterward. Keep the current request, tab, and location checks.

### Compute one offset and apply it before paint

1. In the [existing restore effect](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L2174), find the captured row by identity. If it was removed, keep the existing fallback to the nearest remaining row. Start with the saved offset clamped to the actual scroll range.
2. Reveal a queued keyboard target. Otherwise reveal a previously fully visible row only if it would now be clipped, and a previously partly visible row only if it would now have no overlap with the unobscured viewport. Do not reveal a row that was already off-screen. If the list is empty or the unobscured height is zero, only apply the normal scroll clamp.
3. If reveal is necessary, let `[top, bottom)` be the row's new bounds in scroll coordinates and `height` the unobscured viewport height. If the row fits, clamp the starting offset to `[bottom - height, top]` to show the full row. If the row is taller than the viewport, clamp to `[top, bottom - height]` to show as much of the row as possible. Clamp the result to the actual scroll range again. A disappearing partial row follows the same rule, not a separate one-pixel adjustment.
4. Keep fractional offsets and use the browser's actual offset after the write. Do not write again for a rounding-only difference. A later refresh with the same **ordered** rows and unchanged viewport geometry must leave that offset unchanged. Do not change the sort rules: tied rows in size or modified-date sorts can change order when the provider returns them in a different order.
5. Apply at most one scroll write and make sure the virtualizer renders the destination window before paint. A DOM write alone does not update the virtualizer's cached window. Use its public `observeElementOffset` hook to report the actual offset immediately when the cached range would otherwise stay stale. Keep the normal observer and its cleanup, and notify only the observer for the current scroll element. Do not increase overscan, write to virtualizer internals, or run the separate keyboard scroll effect for the same restore.

Keep the fix in the shared physical-pane refresh path. The timing-sensitive parts are the queued keyboard handoff and the virtualizer update. Keep both local to this path. Do not add Copy or Move scroll handlers, timers, or bottom pinning. Do not change keyboard focus, multi-item selection, ordinary navigation, ZIP archive listings, or search. Preserve the behavior of actions that deliberately reveal an item, such as Create File or Rename.

## Verification

Update the [scroll refresh browser tests](../frontend/e2e/file-browser-scroll-refresh.spec.ts) before the fix. Confirm that the viewport assertion fails on the current code. Measure the row and the pane's scroll viewport in browser coordinates. For the compact dock case, limit the visible bottom edge to the top of the [rendered dock](../frontend/src/components/FileBrowser/CompactSelectionActions.tsx#L24). Measure that edge independently of the refresh code. Do not use DOM presence or `toBeVisible()` as proof that the row is in view.

| Case | Expected result |
| --- | --- |
| Copy with the SMB notification refresh first | The same list stays mounted. The original last file stays active and fully in view. The offset increases by one measured row height after the first refresh and does not change after copy completion. |
| Copy without an SMB notification | One completion refresh produces the same result. In both copy cases, the copied row is in view and keyboard focus stays in the source pane. |
| Move to a local drive or create a ZIP in a physical destination, with a new row before the active last row | The destination keeps the same active file in view with the same minimum adjustment. Keep the Move check for the source pane's fallback and scroll range. |
| Refresh with a visible active row that still fits at the old offset, or with an active row that the user scrolled out of view | Keep the old offset if it is within the new scroll range. Do not snap to the active row. |
| Delete the active last file | The preceding file becomes active and stays visible. The offset moves only as far as needed for the shorter list. |
| Delete rows above a visible active row near the top edge | With enough rows below that no bottom clamp is necessary, scroll up only far enough to reveal the same active row. |
| Refresh with a partly visible active row | Leave the offset unchanged if the row still overlaps the viewport. If the refresh moves it completely out of view, use the nearest offset that reveals it fully, or as much as fits if it is taller than the viewport. |
| Move the active row beyond the old rendered window with a bulk insert or a sort-key change | The shift exceeds the ten-row overscan. Check that the destination viewport has the correct rendered rows at the first animation frame after the commit, not only after an eventual assertion. Hold the native scroll notification in the test if necessary to detect a dependency on it. |
| Hold a listing response while the user scrolls or changes the active row | On release, use the latest offset and restore the same row used for the visibility check. Also release a response while an arrow move across a viewport edge is queued. Reveal that target at its new index and verify that the queued frame cannot scroll to its old index. |
| Refresh repeatedly at fractional zoom from a subpixel offset | Verify a fractional offset in the test setup. Compare subsequent `scrollTop` values with the browser's read-back after the first refresh. With identical ordered rows and geometry, there is no drift. |
| Insert a row before the active last row with the compact selection dock open | Start at the actual scroll maximum with the active row above the dock. After refresh, the active row remains fully above the dock and the offset reaches the new actual maximum, including its bottom padding. Keep the selection and dock open. |

Keep the three Copy and Move cases in `production CI correctness`. Update their titles in the [CI case list](../frontend/scripts/ci-test-policy.mjs#L10) to describe the new behavior. Add the other checks outside that block so the [CI policy test](../frontend/src/__tests__/scripts/ci-test-policy.test.ts#L53) still expects 36 production cases. Run the mocked suite in Chromium and Firefox from the frontend directory:

```shell
npm exec -- playwright test e2e/file-browser-scroll-refresh.spec.ts --project=chromium --project=firefox
```

## Release Note

After verification, update the existing physical-folder refresh bullet in the [4.0 release notes](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md#L33). Explain that a refresh keeps the active file in view if it was already visible and scrolls the list only when necessary. Keep the existing note about what happens when the active file is deleted.
