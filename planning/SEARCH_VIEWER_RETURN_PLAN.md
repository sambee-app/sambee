# Return to Search Results After Viewing a File

## User behavior

- When the user closes an integrated viewer, return to the same search results tab if it is still open. Focus the last viewed result, including after moving to another image in the viewer.
- If that result is no longer in the list, stay in the search tab and return focus to the list. Do not open or select a different result.
- If the search tab is no longer open, show the normal folder view. Do not reopen the tab or start a scan.
- Apply the same return rule when Escape or browser Back dismisses the viewer, and when closing Settings over a search tab. Preserve the existing viewer, editor, and Settings navigation rules.

## Why this happens

[Starting a search](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) or clicking its tab changes the pane selection without changing the current browse entry. [Viewer and Settings navigation](../frontend/src/pages/FileBrowser/useWorkspaceNavigation.ts) carry the folder tab IDs from that entry. [Browse route synchronization](../frontend/src/pages/FileBrowser.tsx) can then select the folder tab even though the search tab is still open. This occurs when the viewer opens, not when it closes.

The cause is wider than the viewer. Navigation code uses the current pane state as the folder route, but a search tab keeps the connection and path of its search root. The current code has these related defects:

- Switching panes while a search tab is selected can replace the current folder entry with the search root. It also writes the search tab ID to browser history state.
- A Companion drive list or connection list update can select the folder tab without navigation.
- If the URL and the search tab use different connections, a viewer can fail to open after the user clicks the search tab.

The original search plan (`9071cf4a`, `documentation_planning/FILE_SYSTEM_SEARCH_PLAN.md`, line 70) keeps results in memory and out of browse history, shareable routes, workspace storage, and Undo Close. A new scan cannot restore the same results. Keep this rule. Do not push a search entry or replace a real folder location when the user activates a search tab.

## Implementation

1. **Keep folder routes separate from search tabs.** In [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), add one shared helper that gives the folder target and folder tab ID for a pane. For a folder tab, use the current pane state. For a search tab, use the folder target and folder tab ID recorded for the current entry. Use the helper for all route targets and tab metadata, including pane switches, layout changes, navigation in the other pane, and `tabHistoryByLocationKeyRef`. Explicit folder navigation keeps its requested destination. Do not apply a folder route to a search tab, because this overwrites its connection and path. If a folder route must apply while a search tab is selected, first select a folder tab: the recorded tab if it is open, then a folder tab at that location, then the first folder tab.
1. **Keep the return context with the existing router entry tracker.** In [useWorkspaceNavigation.ts](../frontend/src/pages/FileBrowser/useWorkspaceNavigation.ts), capture the selected search tab IDs and active pane when the viewer or Settings opens from the browse view.
   - Keep the captured context pending until the router commits the open. Match it to its source entry and intended destination. Discard it if a different navigation commits or a leave guard blocks the open.
   - After the commit, associate the context with that overlay entry and the underlying browse entry. Replace an old context with the current selection, even when no search tab is selected.
   - Copy or move the context to the new key for a committed overlay push or replacement, including Close, image changes, editor mode changes, and Settings categories. Do not copy it for normal folder or tab navigation, even at the same URL.
   - Discard it when the tracker drops an entry or the workspace ends. Do not store search IDs, queries, or results in the URL, browser history state, or workspace storage.
1. **Apply the context before folder tab restoration.** In [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), use the context for its recorded overlay transitions, including the open, at the same underlying browse location and pane layout.
   - On Back or Forward, match the recorded entry keys. Do not restore a search tab when Back or Forward goes to a different browse location.
   - Check that each recorded search tab is still open in its original pane. Keep it selected, or select it without notifying the router. Skip folder route application only for that pane.
   - Apply the captured active pane. The URL can contain the other pane, because a click on a search tab does not change the URL.
   - A valid context has priority over the tab metadata in browser history state and `tabHistoryByLocationKeyRef`. Use normal route and tab selection for other panes and for entries with no valid context, including direct links and reload. Keep the existing same-URL history rules for folder tabs.
   - When synchronization runs again for the same entry, for example after a connection or drive list update, keep a selected search tab that is still open. This rule does not need a return context. If Sambee closed the search because its connection changed, use the folder view.
1. **Let the viewer open over a preserved search tab.** The `ready` check in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) requires the pane and URL to use the same connection. Do not apply this comparison to a pane whose search tab is kept by step 3. Keep the connection loading and recovery checks. The viewer must continue to resolve the file through the connection in its own URL target. Complete this step before step 6, or arrow-key selection gets the same failure as a click.
1. **Reuse result focus and image list restoration.** [The pane's viewer close handler](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) already uses `originTabId` and `searchSessionId` to find the last viewed result.
   - When Back or Forward rebuilds the viewer from its URL, fill in those same fields only if the viewer's file is a result in the recorded search in that pane. Match the full file target, including the connection and ZIP when applicable, not its display name.
   - Rebuild the image list from the recorded search. Move the search image logic in `openFileInViewer` to a shared function and use it for both paths. Do not use `imageFiles`, which joins the pane folder and file name and gives an incorrect path for a result in a subfolder. If the file is no longer a result, open it without an image list.
   - Restore list focus after the viewer releases focus. Keep checked items and the list position unless the viewed row must scroll into view.
1. **Keep keyboard and pointer selection consistent.** [Adjacent-tab selection](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) currently notifies the router when it selects a search tab. In Demo, this replaced the `Team` history entry with the search root. Make keyboard selection of a search tab follow the pointer behavior. Leave folder tab navigation unchanged.

The main risk is confusing an overlay return with real folder navigation. A folder view and several search tabs can share a URL. Use the existing router entry keys and validate the return context before using it. Share the context rules between the viewer and Settings; do not add a separate history stack, a new search store, or viewer-specific Close handlers.

Step 1 has the largest regression risk because all folder navigation in both panes uses these routes. Implement and test it first, before the return context.

## Verification

Extend [FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx) and reuse the history checks in [FileBrowser-url-routing.test.tsx](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx).

| Case | Expected result |
| --- | --- |
| Select a folder tab first. Start a search, then open a result and close the viewer. Repeat after switching away and clicking the search tab again. | The exact search tab and last viewed row regain focus. The search starts only once. |
| Open an image result in the right pane and move to another image. Cover a local-drive result and a ZIP member with test fixtures. | The correct pane and search tab remain active. Focus returns to the last image, not the first image or a same-named file. |
| Use browser Back to dismiss the viewer, Forward to reopen it, and Escape to close it. Also open and close Settings from a search tab. | Each return shows the same live results. The existing viewer and Settings history behavior does not change. |
| Close a viewer opened from search. Switch to a folder tab at the same URL, open a viewer there, and go Back. | Back returns to the folder tab. It does not reuse the previous search context. |
| Remove the viewed result while the viewer is open, or close the search tab and revisit the viewer entry. | A missing row leaves focus on the results list. A missing tab returns to folder browsing and does not start a scan. |
| Open an image from results that include the search root and a subfolder. Close the viewer, use Back to reopen it, and move to the next image. Repeat with images from two ZIP files. | The viewer opens the next result at its full path. It stays in the same ZIP. |
| Search on one connection and browse to a different connection. Select the search tab by click and by arrow key, then open a result. Repeat with one SMB connection and one local drive. | The viewer opens the correct file. Closing it returns to the same results. The search tab keeps its original connection. |
| In dual-pane mode, search from the root, browse to `Team`, and select the search tab. Switch panes by <kbd>Tab</kbd> and by pointer, then use Back and Forward. | The `Team` entry does not change. Browser history state contains only folder tab IDs. |
| Click a search tab in the inactive pane, open a result, and close the viewer. | The pane with the search tab stays active. |
| Change the connection list and the Companion drive list while a search tab is selected: before a viewer opens, while it is open, and after it closes. Also change the connection that the search uses. | An unaffected search tab stays selected. A search closed by a connection change returns to the folder view. |
| Start to open a viewer, then go Back before the router commits the open. | The pending context is discarded. Later navigation does not restore the search tab from it. |
| Search from the root, browse to `Team`, and select the search tab by click and by arrow key. Check Back and Forward across real folder locations. | Search activation does not add an entry or overwrite `Team`. Actual folder navigation still follows history, including distinct folder tabs at the same URL. |

Run the two focused test files after implementation. Because the changes affect shared navigation, also run these existing tests in [`frontend/src/pages/__tests__`](../frontend/src/pages/__tests__): the viewer, image viewer, and pane interaction tests, `FileBrowser-settings-eviction.test.tsx`, and the `useFileBrowserPane` tests. Run the frontend type check and lint. Verify the original sequence on the Demo connection.

## Developer documentation

Update the "URL and Back/Forward" rules in the [file browser and navigation model](../website/content/docs/3.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md) for version 5.0. Version 5.0 currently inherits this page from 3.0, so make a 5.0 copy first. Describe the folder-only tab metadata, the in-memory return context, and the rule for catalog updates. Follow the `docs-update` skill.

## Release note

When the fix ships, add this note to [What's New for 5.0](../website/content/docs/5.0/release-info/news-and-changes/whats-new/index.md): "When you close a viewer opened from search results, Sambee returns to the same results tab and focuses the last file you viewed if it is still in the results."
