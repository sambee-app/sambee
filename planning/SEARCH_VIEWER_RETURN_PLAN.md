# Return to Search Results After Viewing a File

## User behavior

- When the user closes an integrated viewer, return to the same search results tab if it is still open. Focus the last viewed result, including after moving to another image in the viewer.
- If that result is no longer in the list, stay in the search tab and return focus to the list. Do not open or select a different result.
- If the search tab is no longer open, show the normal folder view. Do not reopen the tab or start a scan.
- Apply the same return rule when Escape or browser Back dismisses the viewer, and when closing Settings over a search tab. Preserve the existing viewer, editor, and Settings navigation rules.

## Why this happens

[Starting a search](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) or clicking its tab changes the pane selection without changing the current browse entry. [Viewer and Settings navigation](../frontend/src/pages/FileBrowser/useWorkspaceNavigation.ts) carry the folder tab IDs from that entry. [Browse route synchronization](../frontend/src/pages/FileBrowser.tsx) can then select the folder tab even though the search tab is still open.

The original search plan (`9071cf4a`, `documentation_planning/FILE_SYSTEM_SEARCH_PLAN.md`, line 70) keeps results in memory and out of browse history, shareable routes, workspace storage, and Undo Close. A new scan cannot restore the same results. Keep this rule. Do not push a search entry or replace a real folder location when the user activates a search tab.

## Implementation

1. **Keep the return context with the existing router entry tracker.** In [useWorkspaceNavigation.ts](../frontend/src/pages/FileBrowser/useWorkspaceNavigation.ts), capture the selected search tab IDs and active pane when the viewer or Settings opens from the browse view. Once the router commits the open, associate the context with that overlay entry and the underlying browse entry. Replace an old context with the current selection, even when no search tab is selected. Copy or move the context to the new key for a committed overlay push or replacement, including Close, image changes, editor mode changes, and Settings categories. Do not copy it for normal folder or tab navigation, even at the same URL. Discard it when the tracker drops an entry or the workspace ends. Do not store search IDs, queries, or results in the URL, browser history state, or workspace storage.
1. **Apply the context before folder tab restoration.** In [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), use the context only for its recorded overlay transitions at the same underlying browse location and pane layout. On Back or Forward, match the recorded entry keys. Do not restore a search tab when Back or Forward goes to a different browse location. Check that each recorded search tab is still open in its original pane. Keep it selected, or select it without notifying the router. Skip folder route application only for that pane. Use normal route and tab selection for other panes and for entries with no valid context, including direct links and reload. Keep the existing same-URL history rules for folder tabs.
1. **Reuse result focus restoration.** [The pane's viewer close handler](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) already uses `originTabId` and `searchSessionId` to find the last viewed result. When Back or Forward rebuilds the viewer from its URL, fill in those same fields only if the viewer's file is a result in the recorded search in that pane. Match the full file target, including the connection and ZIP when applicable, not its display name. Restore list focus after the viewer releases focus. Keep checked items and the list position unless the viewed row must scroll into view.
1. **Keep keyboard and pointer selection consistent.** [Adjacent-tab selection](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) currently notifies the router when it selects a search tab. In Demo, this replaced the `Team` history entry with the search root. Make keyboard selection of a search tab follow the pointer behavior. Leave folder tab navigation unchanged.

The main risk is confusing an overlay return with real folder navigation. A folder view and several search tabs can share a URL. Use the existing router entry keys and validate the return context before using it. Share the context rules between the viewer and Settings; do not add a separate history stack, a new search store, or viewer-specific Close handlers.

## Verification

Extend [FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx) and reuse the history checks in [FileBrowser-url-routing.test.tsx](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx).

| Case | Expected result |
| --- | --- |
| Select a folder tab first. Start a search, then open a result and close the viewer. Repeat after switching away and clicking the search tab again. | The exact search tab and last viewed row regain focus. The search starts only once. |
| Open an image result in the right pane and move to another image. Cover a local-drive result and a ZIP member with test fixtures. | The correct pane and search tab remain active. Focus returns to the last image, not the first image or a same-named file. |
| Use browser Back to dismiss the viewer, Forward to reopen it, and Escape to close it. Also open and close Settings from a search tab. | Each return shows the same live results. The existing viewer and Settings history behavior does not change. |
| Close a viewer opened from search. Switch to a folder tab at the same URL, open a viewer there, and go Back. | Back returns to the folder tab. It does not reuse the previous search context. |
| Remove the viewed result while the viewer is open, or close the search tab and revisit the viewer entry. | A missing row leaves focus on the results list. A missing tab returns to folder browsing and does not start a scan. |
| Search from the root, browse to `Team`, and select the search tab by click and by arrow key. Check Back and Forward across real folder locations. | Search activation does not add an entry or overwrite `Team`. Actual folder navigation still follows history, including distinct folder tabs at the same URL. |

Run the two focused frontend test files and the frontend type check after implementation. Verify the original sequence on the Demo connection.

## Release note

When the fix ships, add this note to [What's New for 5.0](../website/content/docs/5.0/release-info/news-and-changes/whats-new/index.md): "When you close a viewer opened from search results, Sambee returns to the same results tab and focuses the last file you viewed if it is still in the results."
