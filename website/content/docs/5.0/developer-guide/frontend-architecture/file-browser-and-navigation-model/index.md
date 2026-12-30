+++
title = "File Browser and Navigation Model"
+++

The file browser is the densest browser-side product surface in Sambee. It combines navigation, selection, editing entry points, viewer launch, keyboard behavior, and real-time directory refresh.

## Core Component Split

The implementation is deliberately split between shared page logic and per-pane logic.

| Area | Responsibility |
|---|---|
| `pages/FileBrowser.tsx` | owns shared browser-level concerns such as active pane routing, URL sync, WebSocket lifecycle, and global shortcut registration |
| `pages/FileBrowser/WorkspaceViewer.tsx` | subscribes to viewer route changes and owns the dynamic viewer host without rendering the directory workspace for image-only navigation |
| `pages/FileBrowser/useFileBrowserPane.ts` | owns one active pane runtime and keyed tab-session transitions: directory and archive loading, bounded listing retention, selection, sorting, dialogs, viewer origin, incremental search, and refresh handling |
| `pages/FileBrowser/tabSessions.ts` | defines stable tab IDs, per-tab session state, duplicate detection, single and bulk close rules, Undo records, and LRU eviction of inactive tab listings |
| `pages/FileBrowser/workspaceTabStorage.ts` | owns, validates, and restores per-page, user-scoped `localStorage` tab records and handles `sambeePaneTabs` router history metadata |
| `components/FileBrowser/PaneTabBar.tsx` | renders proportionally shrinking whole folder tabs, overflow controls, overlaid and middle-click close controls, and non-focusable bar controls |
| `components/FileBrowser/PaneTabMenu.tsx` | renders the All Tabs menu with its filter, tab list, and bulk close actions, and owns focus while the menu is open |
| `components/FileBrowser/usePaneTabPanGestures.ts` | converts mouse wheel movement and horizontal touch swipes into tab-bar pan steps |
| `pages/FileBrowser/routing.ts` | parses and serializes typed directory, viewer, editor, and settings locations |
| `pages/FileBrowser/useWorkspaceNavigation.ts` | resolves viewer targets and owns workspace navigation and safe overlay return entries |
| `hooks/useRoutedViewerEditing.tsx` | connects the active editor's existing confirmation dialog to React Router navigation blocking |
| `pages/FileBrowser/FileBrowserPane.tsx` | renders one pane's UI |
| `components/FileBrowser/CopyMoveDialog.tsx` | manages copy and move confirmation flow |
| `config/keyboardShortcuts.ts` | central shortcut definitions used across the browser |

This split matters because two visible panes still need one coherent browser workflow.

The parent-versus-hook split is intentional:

- `FileBrowser.tsx` owns shared state such as the connections list, active-pane routing, responsive layout, WebSocket connection lifecycle, and browser-level shortcut registration
- `useFileBrowserPane.ts` owns per-pane state such as file loading, sort and filter state, viewer and dialog state, focus handling, multi-select state, and pane-specific directory-change reactions

## Pane Model

Sambee supports one-pane and two-pane browsing, but the two-pane implementation is intentional rather than conditional duplication.

- the left pane is always active in routing terms
- the right pane is still instantiated even when not visible, which keeps the hook model stable
- the active pane decides which pane keyboard shortcuts and toolbar commands target
- dual-pane mode is desktop-first and collapses to single-pane on compact layouts
- dual-pane preference and active-pane preference are persisted so the browser can restore the user's working style
- a fresh desktop workspace uses the saved pane preference, defaulting to dual-pane mode with both panes at the selected location; the welcome screen and compact startup do not save a single-pane preference
- the viewer opens as a fullscreen overlay from whichever pane launched it rather than being constrained to one pane region

Visual state also matters:

- the active pane gets the stronger emphasis treatment
- the inactive pane is visually de-emphasized rather than treated as a separate route or different screen

On desktop, folder listings and wide search results use 32 CSS pixel rows with no gap in List and Details views. Below a pane width of 640 CSS pixels, search results show the path below the name and use 44 CSS pixel rows, even when a result has no path. In Details, the size and date share the path line, because a third line doesn't fit. The path becomes shorter to make room for them. The row layout, virtualizer, and keyboard page navigation use the same pane layout. Touch selection controls still use 48 CSS pixel rows, and compact layouts use 72 CSS pixel rows.

## Real-Time Directory Refresh

### Directory Navigation Failures

Physical directory navigation has a pending target and a displayed location. Each pane retains at most 32 directory listings. Entries younger than 30 seconds commit their connection, path, rows, and route immediately without a listing request. Entries from 30 seconds to less than five minutes old also commit immediately, then refresh with `forceRefresh` and `preserveVisibleContent`. Older or absent entries use the content provider before committing. Cache writes remove the oldest retained entries when the limit is reached.

An uncached target failure keeps the previous displayed location, selection, and scroll state. A stale-cache refresh retains visible rows during the request; confirmed absence starts the existing parent recovery. Recent-history validation still checks the source rather than trusting a cached entry. Cache hits retain monitoring, link-target loading, and recent-visit handling through the normal location-load path.

`navigationPending` gives immediate progress feedback while a listing request is pending. With rows visible, the progress bar overlays the top edge of the list region. It reserves no height, causes no layout shift, and does not intercept pointer input. Initial loading uses only the existing spinner. The list region exposes `aria-busy`. Completion and abort clear pending state without allowing an older request to clear a newer request's state. Repeated parent commands use the pending target rather than the displayed path, so two fast Backspace presses request two parent levels. Request cancellation and location guards reject late responses, including responses from automatic parent recovery.

Only successfully loaded physical directories become file-list subscription targets. Missing initial locations and deleted current directories recover to an accessible parent, or clear stale rows and keep recovery controls visible. Canonical recovery replaces the affected route; it does not use browser Back or change the other pane.

The SMB storage boundary translates named missing-name, missing-parent, access-denied, and wrong-type statuses into typed storage errors. Directory listing returns a structured API code and a safe message. Only a confirmed `directory_not_found` result permits stale history and directory-index removal. A connection-level HTTP 404 is not proof that a folder was deleted.

Companion directory listings use the same `directory_not_found`, `directory_access_denied`, `not_a_directory`, and `directory_unavailable` codes. Companion responses put `code` beside the safe `detail` string; SMB responses put the code inside `detail`. The pane accepts both formats. Local path validation and directory reads use the directory error mapper, while unavailable drive roots remain separate from missing folders. Do not remove folder history for an unavailable drive. The existing drive-boundary and path-traversal checks still apply.

`components/OperationNotifications.tsx` provides one viewport-centered notification host for both panes, viewers, and page operations. `OperationNotificationProvider` collects active notices from their existing owners. It does not own navigation, history, editor text, or locks. The host moves inside the top open dialog for modal focus access. It does not change file-row geometry.

Errors precede warnings and information. Equal-priority sources retain registration order. Only one toast is visible; Next notification exposes other active failures without dismissing the current failure. There is no historical event queue. Pending notices come only from mounted owners' current state, and resolved or unmounted sources retire their notices. Optional failure keys deduplicate one failure across owners without merging different targets.

Toasts have a finite duration by default. `NOTICE_DURATION_MS` defines 6 seconds for information and completed results, 10 seconds for browser failures and service status, and 15 seconds for editor errors and safety warnings. Folder-recovery results use 6 seconds even though their severity is warning. Retry and Settings actions do not make a toast persistent.

Set `persistent: true` only for an active upload or download with Cancel, share preparation with Cancel, or a ready-to-share decision with Share and Cancel. Sharing after confirmation uses the 6-second information timeout. These exceptions use the existing toast controls; they do not add another progress or status surface. Unsaved-change, conflict, password, and draft-recovery dialogs keep their existing decision behavior.

A timer starts when its toast becomes visible, pauses during hover or keyboard focus, and does not restart for routine message updates. Expiry hides the toast without calling its `onDismiss` callback or its source's dismissal callback. Only completed informational results use `onExpire` to clear their display flags, so a later identical result can appear again. Expiry must not clear unresolved errors, cancel operations, discard drafts, or mark pairing or monitoring as healthy. Occurrence identities allow a new attempt to show the same error after expiry or dismissal. Retry retains its original target rather than following the active pane or selected row.

Target-specific notices show the message first, followed by smaller, regular-weight context on a separate line. `formatNoticeTarget` captures the connection name and full connection-relative path, including the failed file or folder. The root is `/`. Render this context with `DialogIdentifierDisplay` in its text appearance. It uses the shared grapheme-aware `abbreviatePath` algorithm to fit the visual path on one line, preserving the connection prefix and useful trailing segments where space permits. It recalculates when the available width changes. The complete value remains in the accessible name and a hover-only tooltip; shortening must not change failure identity or the Retry target. Bidirectional text is isolated. These paths do not expose the server's physical filesystem root. Global notices without a target have no context line. Known missing-file and missing-folder errors use short toast summaries without repeating the target name; inline errors and dialogs keep their detailed messages. Other error text is not rewritten.

Each failure captures its own target rather than following the active pane or selected row. A recovery result identifies the original missing path, even after an accessible parent loads. If a parent fails during recovery, its failure notice identifies that parent instead. Refresh always reloads the displayed folder; it does not replay a failed navigation or native launch. Native Retry uses the item resolved by the original attempt. Backend and Companion status recovery remains available from the existing header warning menu after notification expiry or dismissal, without covering bottom file actions. The existing monitoring control and initial-folder error state also remain available. No additional inline editor warning or progress control is added when a toast expires.

An unavailable initial directory uses an unframed error state in the list area, with the original location and recovery actions. A usable previous listing, including an empty folder, remains visible after a failed target request. Loading and onboarding have their own content states. Stopped automatic updates retain a compact recovery control after toast dismissal. Backend outages have one transition notice and a persistent status control; a brief reconnection does not start another notice cycle. Expected monitor startup failures do not produce duplicate tracebacks.

Automatic parent recovery skips missing, inaccessible, and wrong-type parents within the configured root. It stops on cancellation, a newer request, pairing failure, timeout, or unavailable storage. A directory-only route replacement retains the active viewer identity and selection revision. It must not reload content, unmount a dirty editor, or acquire another edit lock.

### Subscription Acknowledgements

Both WebSocket transports attach a request ID to each directory subscription. Requested and acknowledged subscriptions are separate. A reply is accepted only for the current socket, request ID, and requested location. Unsubscribe and socket cleanup retire that state and its bounded acknowledgement timer.

Directory-change events are accepted only from the socket that acknowledged the current subscription. Events before acknowledgement, after failure, or after retirement cannot refresh the pane. A successful directory refresh alone does not clear a monitor failure; the matching acknowledgement clears it.

Subscription errors include the connection, path, request ID, and a safe code. Confirmed absence invalidates that exact location through the pane refresh scheduler; the fresh listing decides whether parent recovery is needed. Other subscription failures retain valid rows and show persistent Retry controls. They do not prove deletion or start an automatic subscribe/reload loop. A running monitor invalidates its deleted directory before retiring its watcher state.

### Refresh Scheduling

Each pane handles directory-change notifications independently. An automatic refresh keeps an already loaded physical-directory listing mounted, including an empty listing, so unchanged rows retain selection, keyboard focus, and scroll position. Initial loading and navigation without a usable snapshot still show loading feedback.

Notifications don't cancel an active listing request. Instead, the pane remembers that another refresh is needed and starts one follow-up request after the active request finishes. Automatic refreshes start at most once per second. Further notifications don't move an existing deadline, so continuous writes still produce periodic updates. Navigation and unmount cancel queued work.

A listing with unprocessed change notifications can remain visible, but it isn't cached as fresh. Deferred link-target metadata only updates cache entries that are still valid, so cancelling a follow-up refresh can't make an outdated snapshot reusable on return.

The pane resolves the active row separately from browser keyboard focus. A folder entry, parent return, or successful create or rename takes priority over background refresh. A cached parent list can show a temporary active row until the fresh list can match the return target. If the user chooses a row before the refresh finishes, the refresh keeps that item instead. A successful refresh matches the current item by identity when possible, or uses the nearest valid row if the item is gone. A canceled refresh cannot change the active row.

Create and rename invalidate the affected directory and its retained tab listings, even if the user changes tabs during the operation. If that directory is still visible, the pane refreshes it without moving focus to the changed item after a tab or location change. A failed refresh clears the pending request to focus the changed item.

SMB file-list subscriptions watch immediate children rather than the whole subtree. The separate backend directory-search cache retains recursive directory-name monitoring. See [SMB Change Notification and Directory Freshness](../../backend-architecture/smb-change-notification-and-directory-freshness/) for watcher ownership and lifecycle.

## Progressive Quick-Bar Results

Publish non-empty history and loaded-file updates immediately when no rows are visible yet. When settled rows are already visible, keep them mounted while the next query runs and commit the merged response in one update, falling back to non-empty interim rows only if a slower source exceeds `INTERIM_RESULTS_FALLBACK_MS`. Do not emit empty interim updates before all active sources settle, and do not keep the popup open with only the footer when no rows, status banner, or empty-state message are present. Keep settled empty-state feedback (`below-minimum` or `no-results`) mounted while a follow-up query is pending, and show the minimum-character hint when a one-character Navigate query has no matching recent directories. Publish selectable records before rendering rows, merge duplicate history/index results, and reject responses for obsolete queries or sources.

Treat incomplete coverage separately from request failure. Background refresh requires `search_contract_version: 1` and must stop when the query, source, visibility, or search session changes, or on terminal failure. See [Directory-Index Consistency](../../backend-architecture/smb-change-notification-and-directory-freshness/#directory-index-consistency) for storage and freshness rules.

Status messages include the connection name. When additional information is available, append a translated `(details).` suffix and make only the word `details` a mouse/touch-only link; do not add an icon or a keyboard tab stop. Messages without extra information remain plain text. Hide the search dropdown while `SearchStatusDialog` is open: popup layers are above ordinary dialogs, so leaving it visible can obscure the dialog. Retain the query and selected result, and return focus to the quick bar when closed. Source changes close the dialog and cancel its details request.

`SearchStatusDialog` uses `ResponsiveDialogShell` with `lg` width for issue records and `sm` for message-only content. Its Location/Reason table stacks labeled records below the container breakpoint, wraps full selectable paths, and isolates their text direction. Reason summaries give one corrective action per category. The title and actions remain outside the scrolling body. Clearly identify an incomplete sample; its row count is not the number of failed directories. Directory details load on demand through `include_issue_details`; specific request errors use the already received message. Optional `scope` distinguishes an affected directory from a containing directory whose unreadable child name is unavailable. Older producers without this field use the containing-directory label. Intentional link and reparse exclusions do not belong in this dialog.

## URL-Driven Workspace Navigation

The URL selects the directory, pane layout, viewer, editing intent, and settings view. The file browser stays mounted under overlays. Loaded content, drafts, locks, selection, scroll, search panels, and zoom remain runtime state.

| Part | Meaning |
|---|---|
| `/browse/smb/<slug>/<path>` | Primary SMB pane |
| `/browse/local/<drive-id>/<path>` | Primary companion-drive pane |
| `p2=<kind>/<target>/<path>` | Right pane, enabled when present |
| `active=2` | Right pane is active |
| `file=<kind>/<target>/<path>` | Viewer target, independent of the directory and active pane |
| `viewer=image\|markdown\|pdf\|text` | Requested browser viewer |
| `mode=edit` | Editing intent for text or Markdown |
| `pane=2` | Right pane owns the viewer; requires a right-pane target |
| `virtual=<JSON array>` | Archive member descriptor: provider ID, source archive path, member path |
| `settings=main\|<category>` | Settings main view or category from the shared category registry |

For example:

```text
/browse/smb/my-server/documents
/browse/smb/my-server/documents?p2=smb%2Fother-server%2Fphotos&active=2
/browse/smb/my-server/documents?file=smb%2Fmy-server%2Fdocuments%2Fnotes.md&viewer=markdown
/browse/smb/my-server/documents?file=smb%2Fmy-server%2Fdocuments%2Fnotes.md&viewer=markdown&mode=edit
/browse/smb/my-server/documents?settings=account
```

Use the shared parser/serializer and `URLSearchParams`, not concatenated query strings. File descriptors encode target IDs and individual path segments before query serialization. The archive provider is currently `zip`. Runtime session IDs, file contents, MIME guesses, gallery arrays, credentials, and lock capabilities never belong in navigation state.

### Navigation and Dismissal

Opening or closing a viewer, entering or leaving editing, changing gallery images, opening or closing settings, and changing settings categories push history entries. Repeating the same location does nothing. Pane-focus updates, invalid-descriptor recovery, failed edit acquisition, and canonicalization replace the current entry. Unrelated query parameters and authentication fragments are preserved.

The image gallery reports each local index change from its input handler, outside React state updater functions. Don't derive history writes from a render effect: React can combine rapid inputs into one commit. A rapid reversal can return to the last rendered URL while the previous move is still pending; it still needs its own history entry. Route-driven index updates must not report a new local move or add history entries. Keep this behavior the same for SMB and local-drive galleries.

Back and Forward follow actual history without adding entries. Explicit Close pushes the current workspace with the dismissed layer removed, including for direct links and refreshed viewers. For example, opening a directory, opening an image, and closing it produces directory, image, and directory entries; Back reopens the image before returning to the earlier directory entry. A new action after Back discards the old Forward branch, following normal browser behavior. Close doesn't depend on opening-entry metadata or `history.length`. Settings back controls traverse observed history; without an observed predecessor they replace the URL with an in-app parent.

Desktop settings and the mobile drawer are controlled by the same category descriptor. `settings=main` displays the desktop default category or the mobile category list. Resizing changes presentation without navigation. Standalone `/settings/...` routes and their aliases use the same category content and authorization checks. User Management owns its query keys through React Router, merging them with workspace parameters.

### Direct Links and Recovery

Viewer links resolve metadata through the storage registry or content provider, without simulated file-row clicks. Resolution is cancelled when its identity changes. Missing resources show Retry and Close actions. A viewer URL never falls back to opening a native application.

The incoming URL always wins over a browser recovery snapshot. Snapshot hydration matches each pane's resource identity, clears legacy viewer state, and ignores unmatched panes. A bare `/browse` uses normal default navigation. Captured snapshots use the current canonical workspace URL and contain neither callback fragments nor edit-session tokens.

### Physical File Failures

`utils/apiErrors.ts` classifies nested SMB codes and top-level Companion codes. `item_not_found` means confirmed physical absence. Metadata also serves directories; `not_a_file` is reserved for operations that require a regular file. Missing connections, unavailable drive roots, archive members, pairing failures, and expired tokens remain separate. An HTTP 404 alone is not evidence that a physical file was deleted.

Physical viewer reads decode a structured binary error only when its content type is JSON and its size is bounded. An ambiguous image or PDF decode failure can make one guarded metadata request for the current resource. Existing metadata does not turn a decode failure into a deletion. Abort signals, viewer identities, and source URLs reject stale results.

`services/fileRecoveryEvents.ts` carries confirmed absence to the existing pane refresh owner. Each pane invalidates the physical parent cache; only a pane still displaying that connection and parent schedules a refresh. This event does not own notices, history deletion, or editor recovery. Activation errors use pane notices. Viewer errors use the existing viewer controls, without an additional toast.

Recent-file validation removes only the identified record for confirmed absence, a non-file target, an invalid stored target, or an authoritatively deleted stored connection. Item-level and connection-level access denial, generic launch failure, timeout, cancellation, pairing failure, unavailable storage, and unknown errors retain history. Publish the cross-tab change event only after actual cleanup. Recent-directory cleanup still requires an explicit missing-directory result.

Browser editor writes use ordinary create-or-overwrite behavior with the active editor lease. Save can recreate a deleted file at its original path. New lock acquisition still requires an existing regular file and must not create or truncate it. SMB requires existing parent directories; Companion uploads retain their normal parent-directory creation behavior within the available drive. A normal write can overwrite changes made at the same path; it does not compare the file with the editor baseline before writing. A failed save keeps the draft and dirty state. After a successful upload, a failed metadata refresh leaves the upload successful with an unknown modified timestamp. It must not cause an automatic repeat of the write. Native URI dispatch is not a launch acknowledgement. Do not infer later application success or failure from that handoff.

### Viewer Loading and Transitions

Loading feedback belongs to the selected image, PDF, text, or Markdown viewer. Workspace metadata resolution and dynamic component imports do not show an intermediate full-screen loading dialog. On an initial opening, the browser remains visible until metadata and the viewer component are available; the viewer then displays its existing content-loading feedback.

One viewer component is mounted at a time. Metadata resolution and component imports can retain the displayed resource while controls and shortcuts are suspended; Escape remains available. Once the selected component and metadata are available, that viewer owns content loading and errors. There is no hidden candidate viewer or content-readiness promotion. The editor leave guard remains the sole owner of dirty-navigation decisions.

Image-gallery navigation updates the current index in the same viewer instance and publishes it to the route. The gallery keeps its local bounded cache and preloading; no image-byte cache is shared between viewer instances. An image is ready only when its decoded source exists. A failed image uses the selected image's error controls without displaying the previous image under a new filename. Explicit Retry invalidates failed local bytes and makes a fresh request. Encrypted PDFs retain the standard responsive password dialog.

`FileBrowser.tsx` separates its route subscriber from the memoized directory workspace. Directory paths, pane layout, settings, and unrelated query parameters remain workspace inputs. Viewer-only query changes update `WorkspaceViewer` instead of rendering the background file lists and toolbars. Real directory, connection, and content updates still reach the workspace. Direct viewer links wait for the directory pane connection bindings before resolving, so pane initialization cannot clear a newly opened viewer.

A known image in the active gallery uses a selection path rather than reopening the viewer. Source matching includes the connection and, for archive members, the provider and source archive. Selection retains the viewer session, cache, and lightbox instance without entering the pending-viewer state. React Router immediately pushes each accepted image change. Back and Forward apply the selected index without adding entries; a request revision also restores the routed index when immediate Back coalesces an optimistic move. Unknown files and source changes retain normal metadata validation and recovery.

The pane tracks the last selected image and recent-file visits without updating its directory presentation on each move. Close uses that tracked index to restore file-list focus. Do not delay URL updates until an animation ends or write history outside React Router to avoid rendering costs.

Viewer content failures use the selected viewer's error state with Retry and Close, not a generic replacement toast. Individual loaders reject late results after a newer selection or close. There is no guarantee that a previous document remains displayed until the next document's content is ready.

One dynamic viewer host serves both panes. An explicit viewer ID, not an image's changing MIME type, controls component loading. Text and Markdown still reset resource-local state when the actual file changes; mode-only and settings-only navigation do not restart the viewer.

### Editing and Router Integrity

The app uses a data router (`createBrowserRouter` and `RouterProvider`) for supported `useBlocker` behavior. One guard owner delegates resource-leaving transitions to the active text or Markdown editor when its draft is dirty, a save is pending, or a session is being acquired. Clean editor Back and Forward navigate directly, avoiding the history reversal required by a blocked browser navigation. Cancel keeps the draft and lock; successful Save or Discard continues the original transition; failed Save keeps the editor open. Changes that retain the same edited resource and mode don't discard its draft. Dirty drafts also register `beforeunload` protection.

Edit bookmarks and history navigation back into editing acquire a fresh edit session after content and permission checks. Navigating away during acquisition invalidates the attempt and releases any late lock. Leaving editing releases its session once. The outgoing editor is read-only during cleanup, and re-entry waits for that cleanup to finish so an old release can't clear a new session. History restores navigation intent, not old file contents, discarded drafts, or saved locks. An edit URL doesn't grant permission.

Full page reloads, including F5 and the update prompt, can resume the same edit lock. The shared storage edit-session layer keeps lock credentials separately in tab-scoped session storage, keyed by user, connection, and file. On reload it validates those credentials with a heartbeat before reusing them. Only a structured lost-lock response permits fresh acquisition; network and permission failures don't trigger replacement. Credentials follow replacement locks and are removed on successful release or logout. Unsaved text still uses the existing draft-recovery flow.

Recovery requires session storage and the browser Web Locks API, available in secure contexts such as HTTPS and localhost. An exclusive Web Lock prevents another tab from using copied recovery credentials, even if that tab reloads. Without those capabilities, editing still works, but a reload may need to wait for the abandoned server lock to expire. Fresh navigations and history entries don't resume saved credentials, and no credentials appear in the URL or workspace recovery snapshot.

Use router navigation for all mounted-route URL writes, including authentication fragment cleanup. `useRemoveLocationFragment` replaces the entry, removes only consumed fragment keys, and preserves the full query and application state. Never clear router-managed history state with `replaceState(null, ...)`: doing so can disable POP blocking.

## Keyboard and Command Model

Keyboard behavior is part of the product contract, not just convenience.

- Pane switching, selection, folder tabs, copy, and move use centralized shortcut definitions.
- The quick bar supports smart directory navigation (`Ctrl+K`), File Search (`/`), and command mode (`Ctrl+P`).
- Tab headers and breadcrumbs are intentionally non-focusable (`tabIndex={-1}` with pointer focus prevention and file-list focus restoration) so `Tab` stays dedicated to pane switching.
- Shortcuts are disabled when dialogs or viewer states would make them unsafe.

Changes here can easily affect power-user workflows, accessibility, and focus management all at once.

Use [Keyboard Shortcuts and Command Model](../keyboard-shortcuts-and-command-model/) for the central registry, command-palette rules, and quick-bar interaction details. This page focuses on how those rules shape the file-browser architecture.

## Pane Tab Bar Overflow

`PaneTabBar.tsx` renders only whole tabs, in a window of consecutive tabs. It has no scroll container. `resolveTabBarLayout` calculates the window and the control widths.

- **Stable layout:** The function first decides if the tabs overflow, from the width without overflow controls. Then it subtracts the fixed widths of the `+N` button and both step buttons. Never derive a control width from the hidden count: some widths would then have two valid layouts. The visible count label stops at `99+` for this reason. The tooltip and accessible name keep the exact numbers.
- **No layout shift:** Both step buttons keep their slots during overflow, and the button at the reached end is disabled. If no whole tab fits beside them, which occurs on very narrow touch screens, both are omitted. Swiping and the All Tabs menu still work.
- **Automatic reveal and manual pan:** By default, the window follows the selected tab, also after a resize. The step buttons, the wheel, and swipes start manual pan, which moves the window without selecting a tab. A selection change, a new `tabRevealToken`, or the end of overflow stops manual pan. Closing a background tab doesn't: manual pan stores the first visible tab by ID, so the visible tabs stay in place. Use `listFocusToken`, not `tabRevealToken`, to restore list focus without a reveal. Panning doesn't activate an inactive pane. The step buttons carry `PANE_PASSIVE_CONTROL_ATTRIBUTE`, which the pane click handler checks. Don't stop the click event instead, because document-level click-away listeners need it.
- **Wheel units:** Read `deltaMode` before `deltaX` and `deltaY`. Otherwise, Firefox can report pixels instead of lines. In right-to-left layouts, invert only `deltaX`. Scrolling down always moves toward later tabs.
- **Touch capture:** A pan can unmount the tab under the finger. After the swipe locks horizontally, the strip container captures the pointer so that the gesture continues. Ignore `lostpointercapture` events that bubble from a tab, because the transfer to the strip causes them.

## All Tabs Menu

`PaneTabMenu.tsx` shows one flat list in tab-strip order. Don't group the rows by the visible part of the tab bar, because that part changes when the user pans or resizes. `PaneTabBar` mounts the menu only while it is open, so each opening starts with an empty filter.

- **Dialog:** The popover paper is a named modal dialog, and the **All tabs** button refers to it with `aria-controls`. Notifications move into the topmost dialog, so **Undo** stays available after a tab closes in the open menu.
- **Initial focus:** The filter field gets focus after a mouse click, a keyboard click, or a new `openAllTabsToken`, also on touch-enabled devices. Only a tap on the **All tabs** button puts focus on the selected row, because focus in the field would open the software keyboard.
- **Keyboard model:** Arrow keys move real DOM focus through the menu in visual order: field, rows, bulk actions, and back to the field. There is one exception: <kbd>Up</kbd> in the field goes to the last row, so that <kbd>Up</kbd> and <kbd>Enter</kbd> can't start a bulk close by accident. Rows, row close buttons, and the scrollable list have `tabIndex={-1}`, so <kbd>Tab</kbd> goes directly from the field or a row to the bulk actions. The list needs an explicit value: browsers add a scroll container without focusable children to the Tab order. In the field, <kbd>Del</kbd> edits text. On a row, it closes that tab. Find the row by tab ID, never by an index into the unfiltered tabs.
- **Typing outside the field:** A text key on a row or a bulk action moves focus to the field during `keydown`, and the browser then inserts the character there. Don't insert it in code, because the browser also handles the keyboard layout and undo. <kbd>Space</kbd> still activates the focused button.
- **Hover and focus:** Hover never moves focus. A hovered row uses `action.hover`, and a row with visible keyboard focus uses `action.selected`, so the target of <kbd>Enter</kbd> and <kbd>Del</kbd> stays clear.
- **Focus recovery:** Each tab close returns focus to the file list, and the focus trap of the menu then moves it to the popover paper. The menu detects this and focuses the last used control again, or the row that took the place of the closed row. Return focus to the file list only after the menu closes.
- **Search tabs:** `PaneTabSummary.searchRequest` holds the search term and root for display only. It comes from the in-memory search session. The location fields of a search tab still describe the folder it was opened from, so don't show them as the search location. Use `formatSearchRequestRoot`.
- **Long paths:** `abbreviatePath` removes middle folders from long paths. All rows have the same columns, so one measured width and one canvas text measurer serve the whole list. Don't use `AbbreviatedPathLabel` in the rows, because it adds a `ResizeObserver` to each one.
- **Height:** The paper is a flex column with a limited height, and only the list scrolls. This keeps the filter and the bulk actions visible in short viewports. Set the distance from the tab bar with `transformOrigin`: a margin on the paper would push the menu out of a short viewport.

## Pane Tab Sessions, History, and Restoration

Each pane runs a single active browsing engine (`useFileBrowserPane`) backed by an ordered `PaneTabCollection` (`tabSessions.ts`), rather than mounting separate components and effects for background tabs.

- **State boundary and committed route refs:** A `TabSessionState` owns committed location (`connectionId`, `currentPath`, `archiveLocation`), retained listing freshness and archive paging cursors, multi-select paths, focused item identity, scroll offset, sort settings, per-tab navigation history, and local errors. The active pane runtime owns DOM refs, virtualizer bindings, abort controllers, timers, live subscriptions, and committed focus tokens, and exposes read-only synchronous refs (`connectionIdRef`, `currentPathRef`, `archiveLocationRef`) so route getters and Undo always serialize from the committed destination session rather than render-lagged location state.
- **Bounded retention and async safety:** Inactive tab listings share the pane's cache ceiling (evicting oldest inactive item arrays while preserving lightweight location, selection, focus, and scroll metadata for reload on activation). Selecting a tab never resets its listing fetch timestamp. Every async completion checks the originating tab ID, location, and request generation so stale reads from switched or closed tabs are dropped.
- **Bulk close:** `closeTabsInCollection` is the only close path, also for one tab. It closes all tabs in one step and always keeps one folder tab. `getDuplicateTabIdsToClose` keeps the selected tab of a location, or else the first one, and never treats search tabs as duplicates. `getOtherTabIdsToClose` keeps the selected tab and, if it is a search, the most recently used folder tab.
- **Undo records:** `ClosedPaneTabRecord` holds the folder tabs of one close action. Search tabs are only counted, because Undo must not run a search again. The insertion indexes skip closed search tabs but count open ones, so the restored order is exact. A record without folder tabs only reports the close and enables no Undo action. `selectRestored` separates the two Undo types: after a single close, Undo selects the restored tab and can show a hidden right pane. After a bulk close, Undo keeps the selected tab, the active pane, and the layout, even if it restores only one tab. A connection-settings change evicts only the record entries of that connection.
- **URL and Back/Forward:** Only the selected locations in visible panes appear in the URL. Tab creation, selection, closing, and Undo replace the current router entry, even when only `location.state.sambeePaneTabs` changes. Back/Forward selects the recorded tab when it still exists, or uses the pane's selected folder tab without adding a tab. An internal location-key map records the tab that an entry really used and takes priority over the metadata, because the recorded tab can be closed.
- **Folder binding and search selection:** The folder binding of a pane is its folder target and folder tab ID in the current history entry. A search tab doesn't change it. When a route includes a pane that shows a search, `FileBrowser.tsx` writes the binding, never the search root or the search tab ID.
- **Restoration decision:** `syncRoute` in `FileBrowser.tsx` makes one decision for each pane. If the entry has a viewer origin in the pane, it selects the search that the viewer was opened from, or restores the folder if that search is closed. Without an origin, it keeps a selected search while the folder binding stays the same, and restores the folder otherwise. Compare bindings, not router keys: overlays, focus, layout, and connection updates create new keys for the same folder. A folder route never applies to a search tab. Before this decision, `closeSearchTabs` closes searches whose connection is no longer in the catalog, for example after a background Companion refresh reports that a drive is gone. A failed refresh keeps the last drive list, so it doesn't close searches. As with every tab close, the adjacent tab is selected. If that tab is a search on an available connection, it stays selected. The pane uses the recorded folder tab, then a folder tab at the destination, then a new folder tab.
- **Viewer origin:** The workspace keeps an in-memory map from history key to the pane, tab, and search session that a viewer was opened over. `useWorkspaceNavigation.ts` sets it when a viewer opens. It carries the origin to a new key when the image, editor mode, or settings change, and when an entry is replaced, for example after a deletion. Track entries through the router subscription, not only through React commits: React can skip an entry when the next navigation starts before it renders. Remove an origin only when a new entry cuts off or replaces its entry. Don't write it to the URL, router state, or storage.
- **Return to a base:** The origin also contains the [base](../../cross-cutting-systems/obsidian-bases/#open-a-note-and-return) that opened a note. Close then opens the base instead of the file list. After a reload, there's no origin, and Close goes to the file list.
- **Viewer rebuild:** For an entry with an origin, `WorkspaceViewer` requests the restoration decision before it requests metadata. The gallery then comes from the recorded search session through `resolveViewerSource`, which reads refs. Don't use the rendered `imageFiles`: the restored tab may not have rendered when fast metadata arrives, and search rows can be in subfolders. `ViewInfo.origin` keeps the origin on the open viewer, also after the search closes. An open viewer or gallery continues for another history entry only if both origins are equal. A viewer with a search origin never gets the gallery of a ZIP folder tab.
- **Workspace restoration:** Each Sambee page stores one `localStorage` record per account it uses, including anonymous use. The page keeps the record IDs in `sessionStorage` for sign-in redirects and in `history.state.sambeeWorkspacePageId` for browser tab and session restore. A temporary change to anonymous use does not replace the signed-in account's reference. An exclusive Web Lock separates live and closed records. A page restores its own record for the current account first, or copies it under a new ID if another page owns it. With no matching reference, it claims a closed record for the same account, preferring a URL match, then the most recent record. An incoming URL selects or adds a tab in a closed record instead of replacing its selected tab. Reloads still update the selected tab when the URL differs.
- **Storage budget:** At startup, Sambee applies an estimated 256 KiB budget for closed workspaces per account, including anonymous use. It counts keys and values at two bytes per UTF-16 code unit and removes the oldest closed records first. It must acquire a Web Lock for a record before deleting it. Live records and records for other accounts do not count toward the budget. Where Web Locks are unavailable, a `BroadcastChannel` query helps identify live pages for restoration, but Sambee skips automatic cleanup.
- **Save failures and sign-out:** If a save fails, for example because local storage is full, Sambee keeps the current tabs in memory and leaves previously saved records intact. Session expiry does not delete records. Explicit sign-out deletes the account's live and closed records and tells other pages to stop saving.
- **Claim lifetime:** After a page claims a workspace, the claim stays active across app routes. If the account changes, the page releases the old claim and restores only a workspace and folder listings for the new account.
- **Operations and live subscriptions:** Operations capture source tab identity, source handles, and destination location at start; switching or closing tabs afterward does not retarget an active operation, and completion refreshes or invalidates the captured locations. Live WebSocket directory subscriptions cover only visible selected locations, while `directory_changed` events invalidate matching retained sessions and unmonitored hidden tabs revalidate with `preserveVisibleContent` on activation.

## Search Results as Action Targets

A search tab owns a query and result rows. It isn't a storage location, so it can't be a destination for copy, move, extract, upload, or create actions. `getCapturedDestination` returns no location for a pane that shows a search.

- **Item handles:** Each row has the handle of a real item: a connection and path, or a ZIP provider, source archive, and member path. Actions check and use these handles, not the pane location. Folder and search tabs share the same action policy and operation code.
- **Local shortcuts:** A search returns a Windows shortcut (`.lnk`) as a normal file. All open actions resolve it first and then use its target, as in a folder tab. Don't resolve other results before opening them: they would lose the row identity that connects the viewer to its search.
- **Stale rows:** Results are a snapshot. File results use the file-only delete, so the server rejects a path that is now a folder. The shared delete function checks the current type before each recursive folder delete. A change between the check and the delete isn't detected.
- **Row updates:** After a confirmed delete, move, or rename, update all searches in both panes through `FilesystemSearchSessions`. A move removes a row only when the result confirms that the source is gone. Running scans keep the removed and old paths and skip later results at or below them.
- **Partial deletes:** `deleteContentItems` reports each confirmed deletion. After an error, the dialog keeps only the remaining items, so a retry can't delete an item again.

## Selection, Copy, and Move

The browser maintains explicit multi-select state per pane, but still supports a focused-item fallback when nothing is explicitly selected.

In practice, the pane computes an effective selection from either:

- the explicit selected-file set
- or the focused file when nothing has been explicitly selected

Selection is pane-local and clears naturally when directory navigation changes the active file list.

Copy and move behavior depends on:

- the active pane as the source
- the other pane as the destination in dual-pane workflows
- backend or companion routing depending on which connection types are involved
- conflict and validation behavior that still comes from the destination backend contract

The copy and move dialog is not just a confirmation prompt. It also:

- shows the selected source files
- pre-fills the destination from the other pane
- lets the user adjust the destination before confirming
- reports progress while multiple operations execute

Important contract details:

- `F5` means copy in dual-pane mode, but remains refresh in single-pane mode
- `F6` means move in dual-pane mode
- cross-connection operations are not treated the same as same-share SMB operations
- backend validation still decides whether same-path, self-copy, or conflicting operations are allowed

For same-connection SMB copy and move, the backend uses server-side operations rather than streaming all file bytes through the browser app.

## Refresh and Live State

Directory freshness is coordinated through WebSocket subscriptions.

- the browser subscribes to each visible pane's directory
- directory-change messages are routed back to the matching pane
- local-drive and SMB-backed directories can use different backends while still feeding one browser experience

In dual-pane mode, both panes are live participants in refresh behavior:

- each pane can subscribe to a different directory
- each pane re-subscribes when its own path changes
- directory-change events are dispatched back to the pane that owns the matching path and connection context

This is why navigation and data freshness are coupled more tightly than they first appear.

## Design Constraints and Deliberate Tradeoffs

Some file-browser behaviors are deliberate tradeoffs rather than incidental implementation detail.

- the UI caps visible panes at two even though the query-key pattern could theoretically scale further
- browser-default shortcuts such as tab switching are overridden when they conflict with the product's pane model
- dual-pane mode is disabled on compact layouts instead of forcing a cramped mobile approximation
- one pane can stay hidden while still existing in state so the hook model remains stable

## Why This Page Matters

Frontend changes in the file browser often look local, but they can break:

- URL-restoration behavior
- keyboard and focus contracts
- copy and move flows
- viewer launch behavior
- local-drive versus SMB routing assumptions
- refresh behavior across both panes

## Where to Continue

- Use [Keyboard Shortcuts and Command Model](../keyboard-shortcuts-and-command-model/) for centralized shortcut definitions, command-palette behavior, and focus rules.
- Use [Viewer Architecture and Preview Contracts](../viewer-architecture-and-preview-contracts/) for preview and file-type behavior.
- Use [Browser-to-Companion Trust Model](../../companion-architecture/browser-to-companion-trust-model/) when navigation or actions depend on paired local-drive access.
- Use [Test Strategy Overview](../../testing-and-quality-gates/test-strategy-overview/) when changes cross backend, frontend, and companion boundaries.
