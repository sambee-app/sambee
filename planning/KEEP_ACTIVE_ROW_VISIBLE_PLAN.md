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

1. Extend the [physical listing commit](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L1379) to record the active row's visibility with the saved scroll offset. Use the old row bounds and the pane's viewport just before the response replaces the listing, not when the request starts. Use the same previous row that the existing identity lookup uses. Keep the current request, tab, and location checks.
2. In the existing layout effect, keep the same active file by identity. If the file was removed, keep the existing fallback to the nearest remaining row. Start from the saved offset, limited to the new scroll range. Compare the row's new bounds with the viewport at that offset:
   - If the row was fully visible, keep it fully visible when it fits. Move to the nearest edge only if the row would be clipped.
   - If the row was partly visible, adjust only if it would otherwise disappear. If the row is taller than the viewport, keep part of it in view.
   - If the active row was already off-screen, respect the user's scroll position. If the list is empty, do not try to reveal a row.
3. Apply the final offset once, before paint. Use the fixed physical row geometry and the pane's actual viewport. Do not rely on the row being mounted or enable the separate keyboard scroll effect for this refresh. If a second refresh returns the same rows, it must not scroll again.

Keep the fix in the shared physical-pane refresh path. Do not add a Copy or Move scroll handler, a timer, or a bottom-pinning rule. Do not change keyboard focus, multi-item selection, navigation, ZIP archive listings, or search. Preserve the existing scroll behavior of actions that deliberately reveal an item, such as Create File or Rename.

## Verification

Update the [scroll refresh browser tests](../frontend/e2e/file-browser-scroll-refresh.spec.ts) before the fix. Confirm that the viewport assertion fails on the current code. Compare the active row's bounds with the pane's scroll viewport. Do not use DOM presence or `toBeVisible()` as proof that the row is inside that viewport.

| Case | Expected result |
| --- | --- |
| Copy with the SMB notification refresh first | The same list stays mounted. The original last file stays active and fully in view. The offset increases by one measured row height after the first refresh and does not change after copy completion. |
| Copy without an SMB notification | One completion refresh produces the same result. In both copy cases, the copied row is in view and keyboard focus stays in the source pane. |
| Move to a local drive or create a ZIP in a physical destination, with a new row before the active last row | The destination keeps the same active file in view with the same minimum adjustment. Keep the Move check for the source pane's fallback and scroll range. |
| Refresh with a visible active row that still fits at the old offset, or with an active row that the user scrolled out of view | Keep the old offset if it is within the new scroll range. Do not snap to the active row. |
| Delete the active last file | The preceding file becomes active and stays visible. The offset moves only as far as needed for the shorter list. |

Keep the Copy and Move cases in `production CI correctness`. Update their titles in the [CI case list](../frontend/scripts/ci-test-policy.mjs#L10) to describe the new behavior. Run the existing mocked suite in Chromium and Firefox from the frontend directory:

```shell
npm exec -- playwright test e2e/file-browser-scroll-refresh.spec.ts --project=chromium --project=firefox
```

## Release Note

After verification, update the existing physical-folder refresh bullet in the [4.0 release notes](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md#L33). Explain that a refresh keeps the active file in view if it was already visible and scrolls the list only when necessary. Keep the existing note about what happens when the active file is deleted.
