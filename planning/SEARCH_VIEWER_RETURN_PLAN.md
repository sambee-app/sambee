# Return to Search Results After Viewing a File

## User behavior

- Keep the search results tab selected while the viewer or Settings is open. When the user closes a viewer opened from a search result, focus the last viewed result, including after moving to another image in the viewer.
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

1. **Keep folder routes separate from search tabs without changing selection in an unaffected pane.** Make the write and read changes together in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx).
   - When carrying a pane into the next route, use the current pane state for a folder tab and the current entry's folder target and tab ID for a search tab. Use the folder IDs for browser history state and `tabHistoryByLocationKeyRef`. Do not use a search root as a folder destination. Keep explicit folder destinations and the existing behavior of commands that use the visible pane.
   - On a pane focus or layout change, or navigation in the other pane, keep a live selected search tab if its pane is still visible and its folder target and tab ID are unchanged from the previous entry. Compare folder bindings, not router keys: a focus replacement or a folder navigation in the other pane gets a new key. An explicit folder navigation or tab selection in the search pane still takes effect, even at the same URL. Back and Forward to another entry use normal folder restoration unless step 2 recorded a return for that transition.
   - When synchronization runs again for the same entry, for example after a connection or drive list update, keep a selected search tab that is still open. If Sambee closed the search because its connection changed, use the folder view.
   - Never apply a folder route to a search tab. If a route must show a folder while a search tab is selected, use the recorded folder tab if it is open, or a folder tab already at the destination. If neither exists, reuse the existing search-to-folder tab creation path without writing another history entry. Do not retarget an unrelated tab. Keep the current fallback when a folder tab is already selected.
1. **Keep the overlay return context in the existing router entry tracker.** In [useWorkspaceNavigation.ts](../frontend/src/pages/FileBrowser/useWorkspaceNavigation.ts), capture the selected search tab IDs and active pane when the viewer or Settings opens from the folder or search view. For a viewer, record its search session and origin tab from the opening `ViewInfo`, if present. This is separate from the tab to return to: Quick Navigation can open a file over search results without opening it from a result row.
   - Keep the capture pending until the router commits the open. Match it to its source entry and intended destination. Discard it if a different navigation commits or a leave guard blocks the open.
   - After the commit, associate the return selection with the overlay entry and the underlying browse entry. Replace any old selection, even when no search tab is selected. Keep the viewer's search origin with its own entries, including image and editor changes. A new viewer open uses its own origin.
   - Carry the return selection through committed overlay pushes and replacements, including Close and Settings categories. On Back or Forward, use it only for the recorded entry keys at the same underlying browse location and layout. Do not carry it into ordinary folder or tab navigation, even at the same URL.
   - Discard it when the tracker drops an entry or the workspace ends. Do not store search IDs, queries, or results in the URL, browser history state, or workspace storage.
1. **Give the directory workspace only the return selection it needs.** Move the existing entry tracker to the [router subscriber in `FileBrowser.tsx`](../frontend/src/pages/FileBrowser.tsx), with the same lifetime as the workspace. Keep viewer resolution in [`WorkspaceViewer`](../frontend/src/pages/FileBrowser/WorkspaceViewer.tsx). The viewer and Settings stage opens through a stable callback; the subscriber matches them to committed router transitions.
   - Pass only the applicable search tab IDs and active pane to the memoized directory workspace. A change in this selection, including its removal, must trigger route synchronization even if the directory URL did not change. Keep the same workspace input when the return selection does not change. Do not pass raw entry keys, image paths, or editor mode as directory inputs.
   - On a recorded overlay transition, apply the return selection before restoring folder tabs. Check that each recorded search tab is still open in its original pane. Keep it selected, or select it without notifying the router. Skip folder route application for that pane. Restore the captured active pane if a recorded search can still be restored. A click on a search tab can activate a pane without changing the URL. If no recorded search remains, use normal folder and pane restoration. On later updates to the same entry, keep the live selection instead of applying the old return selection again.
   - For the viewer `ready` check, skip the folder connection comparison only for a pane that is deliberately kept on search. Keep the connection loading and recovery checks and normal readiness for direct links. Resolve the file from the viewer's own URL target.
1. **Restore a result row and gallery only for a viewer opened from a search result.** [The pane's viewer close handler](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) already uses `originTabId` and `searchSessionId` to find the last viewed result.
   - When Back or Forward rebuilds the viewer, use those fields only if the entry records a search origin and the file is still a result in that live session. Match the full file target, including the connection and ZIP when applicable, not its display name.
   - Share the search image list logic in `openFileInViewer` with this rebuild path. Do not use `imageFiles` for a search: it joins the pane folder and file name and gives an incorrect path for a result in a subfolder. If the file is still available but no longer a result, open it without a search gallery or result focus. A standalone file opened over search results stays standalone, even if it matches a result.
   - Restore list focus after the viewer releases focus. Keep checked items and the list position unless the viewed row must scroll into view.
1. **Keep keyboard and pointer selection consistent.** [Adjacent-tab selection](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) currently notifies the router when it selects a search tab. In Demo, this replaced the `Team` history entry with the search root. Make keyboard selection of a search tab follow the pointer behavior. Leave folder tab navigation unchanged.

The main risk is confusing an overlay return with real folder navigation. A folder view and several search tabs can share a URL. Use the existing router entry keys and validate the return context before using it. Share the context rules between the viewer and Settings; do not add a separate history stack, a new search store, or viewer-specific Close handlers.

The folder route changes have the largest regression risk because both panes use them. Test folder-only metadata and unaffected-pane selection together before adding overlay return. Complete the viewer readiness change before changing arrow-key selection so both pointer and keyboard opens work across connections.

## Verification

Extend [FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx) and reuse the history checks in [FileBrowser-url-routing.test.tsx](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx).

| Case | Expected result |
| --- | --- |
| Select a folder tab first. Start a search, then open a result and close the viewer. Repeat after switching away and clicking the search tab again. | The same search tab stays selected while the viewer is open. Closing the viewer returns focus to the last viewed row. The search starts only once. |
| Open an image result in the right pane and move to another image. Cover a local-drive result and a ZIP member with test fixtures. | The correct pane and search tab remain active. Focus returns to the last image, not the first image or a same-named file. |
| Use browser Back to dismiss the viewer, Forward to reopen it, and Escape to close it. Also open and close Settings from a search tab. | Each return shows the same live results. The existing viewer and Settings history behavior does not change. |
| Close a viewer opened from search. Switch to a folder tab at the same URL, open a viewer there, and go Back. | Back returns to the folder tab. It does not reuse the previous search context. |
| Remove the viewed result while the viewer is open, or close the search tab and revisit the viewer entry. | A missing row leaves focus on the results list. A missing tab returns to folder browsing and does not start a scan. |
| Open an image from results that include the search root and a subfolder. Close the viewer, use Back to reopen it, and move to the next image. Repeat with images from two ZIP files. | The viewer opens the next result at its full path. It stays in the same ZIP. |
| With search selected, use Quick Navigation to open a recent image that is also a result. Close it and use Back to reopen it. | The image stays standalone. Closing it returns to the same search tab without moving focus to the matching row. |
| Change images or switch editor mode while the return selection stays the same. | The viewer updates without rendering the background directory workspace for the route change alone. |
| Search on one connection and browse to a different connection. Select the search tab by click and by arrow key, then open a result. Repeat with one SMB connection and one local drive. | The viewer opens the correct file. Closing it returns to the same results. The search tab keeps its original connection. |
| In dual-pane mode, search from the root, browse to `Team`, and select the search tab. Switch panes by <kbd>Tab</kbd> and by pointer, then open a folder in the other pane. | The same search tab and results stay selected in its pane. Its folder target stays `Team`, and browser history state contains only folder tab IDs. Only the other pane gets a new folder destination. |
| With search selected, use Back to reach a folder destination whose recorded tab is closed. Keep other folder tabs open at different locations. | Sambee opens a folder tab at the destination without changing the other tabs or adding a history entry. |
| Click a search tab in the inactive pane, open a result, and close the viewer. | The pane with the search tab stays active. |
| Change the connection list and the Companion drive list before a viewer opens, while it is open, and after it closes. Repeat after selecting a different search tab following Close. Also change the connection that the search uses. | An unaffected search tab stays selected. A catalog update does not go back to a previously selected tab. A search closed by a connection change returns to the folder view. |
| Start to open a viewer, then go Back before the router commits the open. | The pending context is discarded. Later navigation does not restore the search tab from it. |
| Search from the root, browse to `Team`, and select the search tab by click and by arrow key. Check Back and Forward across real folder locations. | Search activation does not add an entry or overwrite `Team`. Actual folder navigation still follows history, including distinct folder tabs at the same URL. |

Run the two focused test files after implementation. Because the changes affect shared navigation, also run these existing tests in [`frontend/src/pages/__tests__`](../frontend/src/pages/__tests__): the viewer, image viewer, and pane interaction tests, `FileBrowser-settings-eviction.test.tsx`, and the `useFileBrowserPane` tests. Run the frontend type check and lint. Verify the original sequence on the Demo connection.

## Developer documentation

Update the "URL and Back/Forward" rules in the [file browser and navigation model](../website/content/docs/3.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md) for version 5.0. Version 5.0 currently inherits this page from 3.0, so make a 5.0 copy first. Describe the folder-only tab metadata, when a pane keeps its search selected, and the in-memory return selection. Follow the `docs-update` skill.

## Release note

When the fix ships, add this note to [What's New for 5.0](../website/content/docs/5.0/release-info/news-and-changes/whats-new/index.md): "When you close a viewer opened from search results, Sambee returns to the same results tab and focuses the last file you viewed if it is still in the results."
