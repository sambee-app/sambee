# Search Results: File Actions and Viewer Return

## Outcome and scope

Work with files directly in a search tab. Open and edit supported files, rename or delete items, copy or move them to a folder, and extract ZIP content. These actions change the real files and folders, not copies in the search tab.

Keep the same live results selected under the viewer and Settings. When the viewer closes, focus the last viewed result if it is still in the list. If the row is gone, focus the list. If the search tab is gone, show the folder view. The same rules apply to Close, Escape, and browser Back. Do not restart a scan on return.

In Details, show size and date in narrow panes too. Dual-pane mode needs this, because both panes are often narrow.

| Action | Physical results | ZIP member results |
| --- | --- | --- |
| Open, choose a viewer, or show the containing folder | Use the real target. Open folders and ZIPs in a normal tab. | Use the member and its archive. Open the containing ZIP folder in a normal tab. |
| Edit or open in a native app | Use the normal viewer or native-app rules, permissions, and locks. | Read-only. Do not edit a member or open it in a native app. |
| Download or share | Use the existing supported file and selection actions. | Use the existing ZIP read and download rules. Unreadable members stay unavailable. |
| Rename or Delete | Available for writable items. A physical ZIP file is an ordinary file for these actions. | Unavailable. Do not act on the containing ZIP in place of the member. |
| Copy or Move | Use the existing dual-pane workflow and copy or move to a writable physical folder. | Copy extracts selected readable members from one ZIP. Move is unavailable. |
| Extract | Extract the focused ZIP file. | Unavailable, as in a folder tab. Use Copy in dual-pane mode. |

Search is never a destination. Do not offer Upload (including drop), New File, New Folder, or Create Archive in a search tab. Do not allow paste into it. In dual-pane mode, select a physical folder in the other pane before copying, moving, or extracting. In single-pane mode, Extract creates the normal named output folder next to the actual source ZIP, not next to the search root.

### Not in scope

- **A new view system.** Keep the existing List and Details selector and shortcuts. Do not add a view switch to compact layouts.
- **Extract for selected ZIP members.** Folder tabs do not have this action. Copy does the same in dual-pane mode.
- **A command that runs the search again in the same tab.** The user can press <kbd>/</kbd> in a results tab to start a new search from the same root.
- **Automatic updates of results.** Do not add new outputs, update metadata after a save, watch the file system, or scan again automatically. A result is a snapshot and can be stale. An action on a stale result shows the normal error.
- **A destination picker, a new transfer mode, or a new packager for mixed selections.**

## Design

[Search results already carry real item handles](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts): a physical connection and path, or a ZIP provider, source archive, and member path. Reuse these handles, the existing file list, and the storage, transfer, and extraction code of folder tabs. The search session owns the query and the result rows. It is not a storage provider or a folder location.

Two existing problems are the base of this work:

- Pane-level restrictions block most result actions. File actions must use item handles instead.
- Route synchronization can mistake the search root for the selected folder, or select the folder tab over a live search. Folder routes must use folder targets only.

The original search plan (`9071cf4a`, `documentation_planning/FILE_SYSTEM_SEARCH_PLAN.md`, line 70) keeps results in memory and out of browse history, shareable routes, workspace storage, and Undo Close. Keep that rule.

## Implementation

### 1. Keep folder routes and search selection separate

The folder binding of a pane is its folder target plus its folder tab ID in the current history entry. A search tab does not change this binding.

- **Write only folder data.** In [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), when a route includes a pane that shows a search, use the folder binding of that pane. Write only folder tab IDs to browser history state and to the location-key lookup. Keep commands that act on the visible pane separate from this rule.
- **Make one restoration decision for each pane.** Make it only in the existing route synchronization in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx):
  1. If the current history entry has a viewer origin in this pane (step 2), select the origin tab if it is a search that is still open. Otherwise restore the folder, even if another search is selected.
  2. If it has no viewer origin in this pane, keep a selected live search if the new folder binding is the same as the previous one. Otherwise restore the folder.

  Compare folder bindings, not router keys. Rule 2 covers opening and closing a viewer or Settings, focus and layout changes, navigation in the other pane, and connection or drive list updates. In dual-pane mode, a viewer origin affects only its own pane. The other pane uses rule 2.
- **Use normal folder restoration.** Explicit folder navigation and folder tab selection still take effect, even at the same URL. If Sambee closed the search because its connection changed, show the folder view.
- **Never apply a folder route to a search tab.** If a folder must become active while a search is selected, use the recorded folder tab if it is open, or a folder tab already at the destination. Otherwise use the existing search-to-folder tab creation path without writing another history entry. Do not retarget an unrelated tab.
- **Select search tabs in the same way by pointer and keyboard.** Neither method changes a folder target or a folder tab ID in the route. If the search tab is in the inactive pane, update only the active pane in the current history entry.

Make the write and read changes together. The write change alone or the read change alone does not keep the search on a pane switch.

### 2. Return to the last viewed result

Step 1 keeps the search selected when a viewer or Settings opens and closes. To restore the correct tab for an old viewer entry, remember only the origin of each viewer entry. Do not add a pending-open state, a stored return selection for Settings or folder entries, or a second history tracker.

- **Viewer readiness.** In the `ready` check in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), do not compare the pane connection with the folder route while the pane shows a search. The two can differ. Keep the loading and recovery checks, and the normal comparison for folder tabs. Resolve the file at its own URL target.
- **Viewer origin.** [useWorkspaceNavigation.ts](../frontend/src/pages/FileBrowser/useWorkspaceNavigation.ts) already tracks the history entry keys. For each viewer entry, keep the pane, the origin tab ID, and the search session ID, if any, in a map in memory. Record folder origins too. The workspace owns the map, so that the viewer code and the route synchronization can both read it. Set the origin when the viewer opens, when the image changes, and when the editor mode changes. Remove it when the tracker drops its entry. Do not write it to the URL, browser history state, or workspace storage.
- **Restore before loading.** Back can change the viewer without changing the folder URL. The route synchronization does not run in that case. When the viewer code opens a viewer from its URL and the entry has an origin, it must request the restoration decision from step 1 before it requests the file metadata. It must not select a tab itself. The correct tab is then selected even if the metadata is slow or the file is gone.
- **Viewer rebuild.** The result depends on the recorded origin:

  | Recorded origin | Behind the viewer | Gallery | After close |
  | --- | --- | --- | --- |
  | Search is open and contains the file | Original search | Search gallery | Focus the row |
  | Search is open, but the row is gone | Original search | None | Focus the list |
  | Search is closed | Folder view | None | Folder view |
  | Opened over a search, but not from a result (for example, Quick Navigation) | Original search | None | Keep the focused row |
  | Folder | Folder view | Folder gallery, as today | As today |
  | None (for example, a direct link) | Rule 2 in step 1 | Folder gallery, or none if the pane shows a search | As today |

  Match the full target: connection, archive, and path. Set the origin tab and the search session on the rebuilt viewer, so that the existing close handler can focus the row. Never use `imageFiles` for a search: it gives incorrect paths for results in subfolders. Share the existing search gallery logic in [useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts).
- **Stable gallery.** Keep the current behavior: do not add later scan batches to an open gallery.

### 3. Resolve actions from the selected items

- **Availability.** Replace the blanket search restriction in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) and [useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) with checks on the selected items. Reuse the existing action policy for the toolbar, compact menus, command search, and shortcuts. All results of a search have the same connection, so the existing connection access check applies to all of them. Only the item type differs: physical item or ZIP member. Keep the existing item, provider, and server checks. For a disallowed selection, explain how to make it valid. Do not silently omit items.
- **Captured targets.** Capture the item handles and the destination when an action opens. Later selection, pane, or route changes must not retarget it. Show the location of each item in confirmations, because names can be the same.
- **Open and edit.** Reuse the existing open, viewer-picker, edit, and native-app behavior with the real handle. Open the containing folder from the parent in the handle, in a normal tab.
- **Download and share.** Use [the existing download dispatch](../frontend/src/pages/FileBrowser/contentOperations.ts) for one readable result and for selections that it already supports: the same physical folder or the same ZIP folder. Use the existing native share where the files and platform support it.
- **Rename.** Rename the focused physical item with the existing dispatch.
- **Delete.** Delete the checked items, or the focused item if none are checked. A stale result must not delete an item of a different type:
  - **File results:** use the file-only delete operation, as the [viewer](../frontend/src/pages/FileBrowser/WorkspaceViewer.tsx) does. The server then rejects a path that is now a folder. Never fall back to the recursive delete. If an older Companion does not support the file-only operation, tell the user to update Companion. Reuse the detection in the viewer, but not its text, which refers to the viewer. Do not change how folder tabs delete files, so that they still work with an older Companion.
  - **Folders:** the recursive delete also deletes a file. Before it, get the current type with the existing `getInfo` operation. If the target is not a folder, do not delete it, and tell the user that the item changed. Folder copy and move in [contentOperations.ts](../frontend/src/pages/FileBrowser/contentOperations.ts) already do this check. Put it in the shared delete function, so that it also protects folder tabs. It works for SMB and local drives and needs no new route. A change between the check and the delete is not caught. Do not add a lock protocol for this.
- **Selected descendants.** For Delete and Move, do not process an item separately if a selected parent folder already includes it.

### 4. Report the result of each deleted item

[`deleteContentItems`](../frontend/src/pages/FileBrowser/contentOperations.ts) stops at the first error and does not report the items that it already deleted. The delete dialog then keeps those items, does not refresh the folder, and deletes them again on retry. The row updates in step 6 are not possible without this information.

Report each confirmed deletion as it occurs. After an error, keep only the items that are not deleted in the dialog, show the error, and refresh the affected folders. This also corrects batch delete in folder tabs.

### 5. Reuse the transfer and extraction flows

- **Physical Copy and Move.** Reuse the Copy/Move dialog and the existing dispatch in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) and [contentOperations.ts](../frontend/src/pages/FileBrowser/contentOperations.ts). The items can have different parents. Compare the real parent of each item with the destination for same-folder checks and name suggestions. Do not use the search root. Keep the existing conflict, permission, progress, cancellation, and partial-result behavior for transfers in one backend and between SMB and local drives.
- **ZIP file extraction.** Use the focused physical ZIP result and the existing full-archive request. Get the archive path from that result. In dual-pane mode, use the captured physical folder in the other pane. In single-pane mode, use the existing destination-name dialog.
- **ZIP member Copy.** Reuse the existing member extraction that Copy uses in a ZIP folder tab. Require dual-pane mode and readable members of one archive. If all members have the same parent, use it as the base folder. Otherwise keep paths relative to the archive root. Do not flatten names. Reject a selection that mixes physical items and ZIP members, or members of different ZIPs, and explain which items the user can select instead.
- **Destination.** A search pane, a ZIP pane, a read-only folder, and an unavailable folder are not valid destinations. Do not fall back to a search root or a hidden folder tab.

### 6. Keep results and folders consistent

- **Delete and Move.** After each confirmed item, remove its row, and all rows below that folder or inside that ZIP. Add one method for this to [FilesystemSearchSessions](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts). Match by connection and full path, with path boundaries. Apply it to all search tabs in both panes. Use the same method for a delete in the viewer. For Move, remove a source only if the result confirms that it is gone. Keep the row if the source was skipped, retained, or is uncertain, or if a folder moved only in part.
- **Running scans.** A scan can report a path after the app removed or renamed it, and a second search can still report an item that was deleted from the first. When the method above removes a path, or a rename makes a path obsolete, store the path in each running search on that connection, even if the search has no row for it. Skip later results at or below a stored path, including members of a removed ZIP. Use the same path match for row removal and for this check. Keep all stored paths until the scan ends, even if an item uses a stored path again. Otherwise late results could bring back items of a deleted folder. New results at or below a reused path then appear only in the next search.
- **Rename.** After a confirmed Rename, keep the row with its new name and path, even if the new name no longer matches the search. The new path is the same parent folder plus the new name. Keep focus and checked state on that row in all affected search tabs. Change the row directly, without the check for stored paths. A rename back to the original name then also keeps its row. Give the row the identity of its new path, so that the existing duplicate check prevents a second row from a running scan. If a row already has the new path, keep only one. For a renamed folder or ZIP, remove the rows below it or inside it, because their old paths are no longer valid.
- **Copy and extraction.** Keep the source rows. Do not add the new outputs to the results.
- **List update.** The search subscription in [useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) updates a tab only if the number of rows changed. A rename does not change the number. Compare the row list by reference instead. Keep unaffected selections and the scroll position. If the focused row is removed, focus the nearest remaining row, or the list if it is empty.
- **Folders.** Refresh the real parent folders of the affected items and the destination with [the existing captured-location refresh](../frontend/src/pages/FileBrowser.tsx). Do not use the search root. Also refresh them if the outcome of an operation is unknown.

### 7. Show metadata in narrow Details rows

Search rows stack below a pane width of 640 CSS pixels. [FileRow.tsx](../frontend/src/components/FileBrowser/FileRow.tsx) then hides size and date, so List and Details look the same.

In Details, show size and date at the end of the location line. Reuse the existing compact metadata function. Give the metadata its own width and let the location become shorter. If a result has no location, show only the metadata on that line. Do not add a third line: it does not fit in the 44 CSS pixel row. The row height, virtualization, and keyboard page navigation then do not change. List and the compact layout do not change.

## Delivery and verification

Ship all of this in one pull request. Use this order for the commits, so that each step can be tested alone:

1. Folder routes, search selection, and viewer return (steps 1 and 2).
2. Metadata in narrow Details rows (step 7).
3. The delete result for each item, the folder check before delete, and the row update methods (steps 3, 4, and 6).
4. The remaining actions (steps 3 and 5). Do not enable an action that changes files before its row updates work.

The main risks are writing to the wrong destination, removing a row before a move is confirmed, and changing folder history while a search is selected. Step 1 has the largest regression risk, because both panes use this code for all folder navigation.

Extend the [pane-tab](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx), [URL routing](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx), [search session](../frontend/src/pages/FileBrowser/__tests__/filesystemSearchSessions.test.ts), [delete](../frontend/src/pages/__tests__/FileBrowser-interactions-delete.test.tsx), [rename](../frontend/src/pages/__tests__/FileBrowser-interactions-rename.test.tsx), [copy and move](../frontend/src/pages/__tests__/FileBrowser-interactions-copy-move.test.tsx), [archive](../frontend/src/pages/__tests__/FileBrowser-interactions-archives.test.tsx), [content operation](../frontend/src/pages/FileBrowser/contentOperations.test.ts), and [row](../frontend/src/components/FileBrowser/__tests__/FileRow.test.tsx) tests. Reuse the current fixtures.

| Check | Expected result |
| --- | --- |
| Open a result and close it by Close, Escape, and Back. Reopen it with Forward. Repeat after selecting a folder tab and then the search tab again. Open and close Settings. | The search stays selected, the last viewed row gets focus, and the scan starts only once. |
| Select a search tab in the inactive pane and open a result. Repeat with a search on a different connection from the folder (SMB and local drive). | The correct pane stays active. The file opens on its own connection. |
| Move to another image in a search gallery, close the viewer, and use Back. Include an image in a subfolder and two ZIPs with same-named members. | The gallery uses the correct paths and stays in its connection or archive. Focus returns to the last viewed image. |
| Open an image from search A, move to the next image, and close it. Select search B, which contains the same image, at the same folder location. Press Back. | The viewer opens over search A and uses its gallery. When it closes, focus goes to the viewed row in A. |
| Repeat with search B selected, but first remove the row from A. Then repeat with search A closed. | Row removed: the viewer opens over A without a gallery, and focus goes to the list on close. Search closed: the viewer opens over the folder view, not over B. |
| Open a result and close it. In the folder tab, go to a second folder on the same connection. Go back to the viewer entry in one step. Repeat with slow file metadata and with a deleted file. | The original search is selected before the metadata request ends and stays selected. After the error for the deleted file is closed with its button, focus goes to the list. |
| In dual-pane mode, open a result and close it, change the folder in the other pane, then go back to the viewer entry in one step. | The pane of the viewer shows the original search. The other pane shows its earlier folder. |
| Open a file from a result and close it. Open a folder from the results, then press Back and close the viewer. | The original results are selected and the viewed row has focus. |
| Open an image from a folder and close it. Select a search at the same URL and press Back. Repeat with an image that was opened from Quick Navigation over a search that also contains it. | The folder view and its gallery are restored. The Quick Navigation image stays alone, and focus does not move to a result row. |
| Remove the viewed result while the viewer is open, then close the viewer. | Focus goes to the list. |
| Browse to `Team` and select a search by pointer and by keyboard. Switch panes and navigate in the other pane. | `Team` is not overwritten, history contains only folder tab IDs, and the search stays selected. |
| With a search selected, use Back to go to a different folder, and to a folder whose tab is closed. | The folder is shown in a folder tab. The search tab and unrelated tabs do not change. |
| Update the connection or drive list while a search is selected. Then remove the connection of the search. | The search stays selected after the update. After the removal, the folder view is shown. |
| Rename a file to a name that does not match the search, with affected search tabs in both panes. Rename a folder and a ZIP that have results below or inside them. | The row stays with its new name, focus, and checked state. A later action uses the new path. Rows below the folder or inside the ZIP are removed. |
| Delete same-named items from different parents, a folder together with an item in it, and a batch that fails after a success. Repeat the failed batch in a folder tab. | Only confirmed items are removed from all search tabs. The failed items and the error stay visible. A retry does not delete an item again. |
| Delete a file result whose path is now a folder, and a folder result whose path is now a file, on SMB and on a local drive. Repeat the folder case in a folder tab. Delete a local file with an older Companion. | The replacement item is not deleted. The message tells the user what to do. |
| Delete, move, and rename a folder and a ZIP while two scans run. Then deliver results for the old paths, for a similar name (`Team` and `Team2`), and for the new name. Rename an item back to its first name. Delete folder `A`, rename another folder to `A`, then deliver a result from the deleted folder. | Results at or below the old paths do not appear in either search. Similar names are not affected. The renamed item has one row, also after the rename back. The result from the deleted folder does not appear. |
| Switch between List and Details in a wide pane, a narrow pane, and the compact layout. Include a result without a location and a long location. | Narrow Details rows show size and date. The row height does not change, and focus, checked items, and scroll position are kept. The compact layout does not change. |
| Copy and move items from different parents, from SMB to local and from local to SMB. Include a read-only source, a same-folder target, a name conflict, and a cancelled folder move. | The existing checks and notices apply. Copy keeps the rows. Move removes only confirmed sources. The real parents and the destination refresh. |
| Extract a ZIP result in single-pane and dual-pane mode. Copy members from different folders of one ZIP, and try a mixed selection. | The output is in the correct folder and paths are kept. The mixed selection does not start an operation and shows a reason. |
| Try to copy, move, extract, paste, upload, drop, or create content into a results tab. | No action writes to the search root or to a hidden folder tab. |

Also run the existing viewer, image viewer, settings-eviction, pane interaction, and `useFileBrowserPane` tests, because step 1 changes shared code. Run the frontend type check and lint. For new texts, run `node scripts/validate-localization.mjs --release`. Verify the viewer return, one transfer, and one extraction on the Demo connection. Use test fixtures for destructive operations and for local drives.

## Documentation and release note

For version 5.0, update the File Search section of [Smart Navigation and the Quick Bar](../website/content/docs/3.0/user-guide/find-and-browse-files/smart-navigation-and-the-quick-bar/index.md). Replace the text that says other changes are disabled. Describe the supported actions, how to choose a destination, and that a renamed file stays in the results. Update the [file browser and navigation model](../website/content/docs/3.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md) with the restoration decision, the viewer origin in memory, and the use of item handles. Also update its text about rows in narrow search panes. Copy inherited pages to 5.0 before editing and follow the `docs-update` skill.

Draft for [What's New for 5.0](../website/content/docs/5.0/release-info/news-and-changes/whats-new/index.md): "Work on files directly from File Search. Rename, delete, copy, or move results, and extract ZIP files, without leaving the results tab. In narrow panes, Details now shows the size and date of each result. When you close a viewer, Sambee returns to the same results and focuses the last file you viewed if it is still listed."
