# All Tabs Menu UX Improvement Plan

## Problem and context

The **All tabs** popover in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx) lists every open tab in a pane when the user selects the leading `⌄` / `+N ⌄` trigger or presses `Alt+Down` (`Option+Down` on macOS).

Real-world usage and visual inspection identified seven UX problems:

1. **Viewport-based sections (`Hidden earlier`, `Visible`, `Hidden later`) confuse users.**
   - [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx) splits the list by the current horizontal tab-strip window (`windowStart`). That window changes whenever the user pans the tab bar or resizes the pane.
   - `Hidden earlier` and `Hidden later` use time words for horizontal position, so users can read them as "tabs hidden before" or "older tabs".
   - When the list scrolls past `420 px`, `Hidden later` sits out of view below the fold. Users see `3 hidden` at the top but only two hidden items without scrolling.
   - Section labels use `0.6875rem` sentence-case muted text on a transparent background, so they blend into the `0.75rem` path lines directly below them.
2. **The top summary (`9 tabs · 3 hidden`) adds low-value noise.**
   - The trigger pill (`+3 ⌄`) sits directly above the menu and already shows the hidden count. Its tooltip and `aria-label` already report exact total and hidden counts, including when the pill caps at `99+`.
   - The static bar takes vertical space, pushes the first tab down, and gives the user no action.
3. **Rows have no icons.**
   - Folder tabs, ZIP archive tabs, live search tabs, SMB roots, and local drive roots all look identical at a glance.
4. **Always-visible close (`×`) buttons clutter mouse layouts.**
   - Sambee's horizontal tab bar reveals `×` only on hover in mouse mode, but the menu shows `×` on every row permanently. This creates a dark column of `×` icons next to the scrollbar.
5. **Live search tabs duplicate their title on line 2.**
   - Both `getPaneTabLabel` and `getPaneTabFullLocation` in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts) return `tab.searchTitle`. In the menu, a search tab shows `Search results 1` twice, with no query or root folder context.
6. **Long paths truncate from the wrong end.**
   - CSS `text-overflow: ellipsis` cuts off the right end of deep paths—the exact folder segments that tell sibling paths apart.
7. **The active tab cue weakens while hovering another row.**
   - Hover moves `action.selected` to the hovered row, leaving only a thin `3 px` bar on the active tab.

### Existing Sambee contracts that must hold

- **Non-focusable tab bar:** Bar buttons keep `tabIndex={-1}`, prevent mouse focus, and return focus to the file list after the popover closes ([file-browser-and-navigation-model/index.md](../website/content/docs/5.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md)).
- **Backend parity:** SMB shares and Companion local drives receive equivalent icons, formatting, filtering, and bulk-close behavior.
- **Touch and RTL support:** Touch mode (`useTouchControls = true`) preserves `44 px` tap targets and never opens a surprise virtual keyboard. All visual cues mirror cleanly in RTL (`theme.direction === "rtl"`).
- **Last-folder-tab protection and search-tab lifetime:** Every pane keeps at least one folder tab open, even when search tabs are open. Live search tabs are memory-only; Undo must never recreate or rerun a closed search tab.
- **Theme compatibility:** All fills, borders, accents, and highlights must derive from MUI theme tokens and work across all light and dark Sambee themes ([themes.ts](../frontend/src/theme/themes.ts)).

---

## Target outcome and scope

This plan covers all three improvement areas (**A + B + C**):

- **A. Clean flat list structure:**
  - Remove the static `9 tabs · 3 hidden` header row.
  - Remove the `Hidden earlier` / `Visible` / `Hidden later` section split.
  - Render one flat list in exact tab-strip order (`0..N-1`), and scroll the active tab toward the vertical center when the menu opens.
- **B. Row clarity and scannability:**
  - Add a leading icon per tab type (SMB root, local drive root, folder, ZIP archive, live search).
  - Reveal row close (`×`) buttons on hover or keyboard focus in mouse mode; keep them always visible in touch mode.
  - Keep active tab, mouse hover, and keyboard focus visually distinct without adding new styling concepts: primary accent bar + bold title + tinted icon + trailing check for the active tab, `action.hover` for mouse hover, and `action.selected` on `:focus-visible` for keyboard focus (matching [LiveSearchOptions.tsx](../frontend/src/components/FileBrowser/LiveSearchOptions.tsx)).
  - Fix search-tab subtitles using display data from each tab's in-memory search request (without modifying browse state), and use grapheme-aware middle abbreviation for long paths without per-row `ResizeObserver` overhead.
- **C. Heavy-tab tools (filter-first workflow + conditional bulk cleanup):**
  - Show a sticky inline filter input at the top of the popover at every tab count, focused when opened via `Alt+Down`, command palette **Show All Tabs** (transferring focus from the Quick Bar's search field), or mouse click, and tap-to-type on a direct touch tap of the tab-bar trigger.
  - Show a compact footer below a divider when bulk cleanup applies: **Close duplicate tabs (N)** (when duplicate folder/archive locations exist) and **Close other tabs (N)** (when other closable tabs exist), backed by atomic multi-tab Undo for closed folder tabs, and expose both commands in the command palette (`Ctrl+P`, without extra keyboard shortcuts).

### Out of scope

- Drag-and-drop tab reordering inside the menu.
- Tab pinning or named tab groups.
- Switching the menu order to MRU (keep tab-strip order so the menu matches the bar directly above it).
- Persisting live search tabs or restoring closed search tabs through Undo.
- Substring match highlighting inside filtered tab rows (deferred from v1 to limit complexity).
- Dedicated keyboard shortcuts for **Close duplicate tabs** and **Close other tabs**.

---

## Industry UX summary

This design follows verified patterns across desktop browsers, editors, terminals, and design systems:

- **Firefox (`List all tabs`):** Flat list in tab-strip order (no viewport-overflow partition), centers the active tab on open, shows **Close Duplicate Tabs** only when duplicates exist, and shows no `X tabs · Y hidden` counter.
- **Chrome (`Tab Search`):** Filter input at top, no visible `X tabs · Y hidden` banner, row icons, and close (`×`) button shown only on hover or selection.
- **VS Code (`Show Editors in Active Group`):** Filter input at top, flat list, file icon + path subtitle, and close (`×`) button shown only on hover or focus.
- **Windows Terminal (`Tab Switcher`):** Flat vertical list in strip order (`inOrder`) with no static count header.
- **Design systems (Primer, Fluent 2, Apple HIG, WAI-ARIA, NN/g):** Remove redundant passive metadata; keep icons consistent; use a plain labeled text field with standard list row buttons inside a dialog popover (instead of `role="menu"` or nesting close buttons inside `role="option"` items).

---

## Detailed design and implementation plan

### 1. Constants ([constants.ts](../frontend/src/theme/constants.ts))

Update `PANE_TAB_BAR` with centralized constants (no magic numbers):

- **Remove** `MENU_SECTION_FONT_SIZE_REM` (no longer used after removing viewport sections).
- **Add:**
  - `MENU_ROW_ICON_SIZE_PX: 18` — leading icon size per tab row (matches [QuickBarResultRow.tsx](../frontend/src/components/FileBrowser/QuickBarResultRow.tsx)).
  - `MENU_ROW_ICON_COLUMN_WIDTH_PX: 24` — fixed leading icon slot width for clean vertical alignment.
  - `MENU_ACTIVE_INDICATOR_SIZE_PX: 16` — size of the active-tab check icon shown when the close button is hidden.
  - `MENU_CLOSE_TARGET_MOUSE_PX: 34` — replaces the hardcoded `34` currently in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx).
  - `MENU_FILTER_INPUT_HEIGHT_MOUSE_PX: 38` and `MENU_FILTER_INPUT_HEIGHT_TOUCH_PX: 44`.
  - `MENU_FOOTER_ACTION_MIN_HEIGHT_MOUSE_PX: 36` and `MENU_FOOTER_ACTION_MIN_HEIGHT_TOUCH_PX: 44`.
- **Keep:** `MENU_POPOVER_WIDTH_PX: 340`, `MENU_POPOVER_MAX_HEIGHT_PX: 420`, `MENU_ITEM_MIN_HEIGHT_MOUSE_PX: 44`, `MENU_ITEM_MIN_HEIGHT_TOUCH_PX: 52`, `MENU_LOCATION_FONT_SIZE_REM: "0.75rem"`, `MENU_SELECTED_ACCENT_WIDTH_PX: 3`.

### 2. Tab metadata, duplicate detection, and atomic multi-tab close/undo ([tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts))

#### 2.1 Search-tab display data (separate from browse state)

- Keep `TabSessionState` and `startLiveSearch` browse fields (`connectionId`, `currentPath`, `archiveLocation`) **untouched**. Search tabs keep their authoritative `FilesystemSearchRequest` in [filesystemSearchSessions.ts](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts).
- Extract the existing 6-line search-root formatting logic (`searchStartPath`) from [FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx) into one shared helper `formatSearchRequestRoot(request, getConnectionName)` in [filesystemSearchSessions.ts](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts), and reuse it in both `FileBrowserPane` and `PaneTabBar`.
- Add optional display-only `searchRequest?: Pick<FilesystemSearchRequest, "query" | "source" | "root">` on `PaneTabSummary`:
  - Populate it in `toPaneTabSummaries(collection, getSearchRequest)` by reading `searchSessionsRef.current?.get(session.searchSessionId)?.request` in [useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts).
  - Persistence in [workspaceTabStorage.ts](../frontend/src/pages/FileBrowser/workspaceTabStorage.ts) already skips all tabs where `tab.searchTitle !== undefined`, and `TabSessionState` is unchanged.
- Subtitle formatting:
  - Keep `getPaneTabLabel(tab, connectionName)` returning `tab.searchTitle` for search tabs and folder/archive/root name for location tabs.
  - For location tabs: subtitle is `getPaneTabFullLocation(tab, connectionName)` (for example, `Demo:/Team/Marketing` or `Demo:/`).
  - For search tabs: format `rootLocation = formatSearchRequestRoot(tab.searchRequest, getConnectionName)` and return `t("fileBrowser.tabs.searchTabSubtitle", { query, location: rootLocation })` (for example, `“invoice” · Demo:/Team/Marketing`), falling back to `rootLocation` if `query` is empty or `null` if `searchRequest` is absent. Never repeat `tab.searchTitle`, and resolve connection names from live `connections` so renames stay current.

#### 2.2 Location identity and bulk-close selectors

Add pure, deterministic helpers in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts):

- **`getPaneTabLocationKey(tab): string | null`**
  - Returns `null` when `tab.searchTitle !== undefined` (live search tabs are never duplicates).
  - For folder/archive tabs, returns a stable canonical key from `connectionId`, normalized `currentPath`, and `archiveLocation` (`providerId`, `archivePath`, `virtualPath`).
- **`getDuplicateTabIdsToClose(tabs, selectedTabId): string[]`**
  - Groups non-search tabs by `getPaneTabLocationKey(tab)`.
  - For every group with `2` or more tabs:
    - If `selectedTabId` is in that group, keep `selectedTabId` and mark all other tabs in that group for closing.
    - Otherwise, keep the first (earliest in strip order) tab and mark all later tabs in that group for closing.
  - Returns the IDs to close in strip order.
  - Invariant: at least one folder tab survives in every duplicate group, so last-folder-tab protection is always preserved.
- **`getOtherTabIdsToClose(collection, keepTabId): string[]`**
  - Determines which tabs can close while keeping `keepTabId`:
    - If `keepTabId` is a folder tab (`searchTitle === undefined`), keep `keepTabId` and close every other tab.
    - If `keepTabId` is a search tab (`searchTitle !== undefined`), Sambee must still keep one folder tab open. Pick the protected folder tab as the **most recently used folder tab** from `collection.mruIds` (falling back to the first folder tab in `collection.orderedIds`). Keep both `keepTabId` and that protected folder tab, and return all remaining tab IDs.
  - Returns `[]` if no other tab can close (for example, `[Folder A, Search 1 (selected)]`).

#### 2.3 Atomic multi-tab close and multi-tab Undo

Replace single-entry undo with a unified batch record so single-tab close and bulk close share one code path:

- Update `ClosedPaneTabRecord` in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts):

```ts
export interface ClosedPaneTabEntry {
  /** Position in strip order without counting closed search tabs that will not be restored. */
  insertionIndex: number;
  session: TabSessionState;
}

export interface ClosedPaneTabRecord {
  paneId: PaneId;
  /** Closed folder tabs ordered by ascending insertionIndex. Never contains search tabs. */
  entries: readonly ClosedPaneTabEntry[];
  /** Total closed tabs in this action (folders + searches), used for accurate toast messaging. */
  totalClosedCount: number;
  /** Count of closed search tabs that cannot be restored. */
  closedSearchCount: number;
  /** True for single-tab close (select restored tab); false for bulk close (preserve active tab). */
  selectRestored: boolean;
  occurrence: number;
}
```

- Add **`closeTabsInCollection(collection, targetTabIds)`**:
  - Filters `targetTabIds` to existing IDs while guaranteeing at least one folder tab remains in `collection`.
  - Walks `collection.orderedIds` with one counter `restorableIndex = 0`:
    - Skip incrementing `restorableIndex` **only** for closed search tabs (`isClosing && isSearchTab`), because those tabs will not be restored.
    - Keep incrementing `restorableIndex` for surviving tabs (including surviving search tabs) and for closed folder tabs.
    - Record `restorableIndex` as `insertionIndex` for each closed folder tab (producing `undoableEntries` in ascending order), and also return `closedSessions` (or `totalClosedCount` and `closedSearchCount`) so the caller can terminate closed search sessions and report exact counts.
    - Example 1 (closed search before folder): `[Search 1 (closed), Folder A (closed), Folder B (kept), Folder C (closed)]` records `Folder A: 0` and `Folder C: 2`, so Undo on `[Folder B]` restores `[Folder A, Folder B, Folder C]`.
    - Example 2 (surviving search): `[Folder B (closed), Search 1 (kept), Folder A (kept), Folder C (closed)]` records `Folder B: 0` and `Folder C: 3`, so Undo on `[Search 1, Folder A]` restores `[Folder B, Search 1, Folder A, Folder C]`.
  - If `collection.selectedTabId` is among the closed IDs, picks the nearest surviving left neighbor (or first surviving tab), matching `closeTabInCollection`.
  - Removes all closed IDs in one pass, updates `mruIds` once, and returns `{ closed: true, collection, closedEntries, closedSearchSessionIds, totalClosedCount, closedSearchCount, selectionChanged }`.
  - `closeTabInCollection` can delegate to or share logic with `closeTabsInCollection` to keep rules DRY.
- Add **`restoreClosedTabsInCollection(collection, entries, options)`**:
  - Re-inserts every entry in ascending `insertionIndex` order (clamped to current bounds), assigning a fresh UUID only if an ID collides.
  - Marks every restored session `invalidated: true` and `unmonitoredWhileHidden: true` so it reloads fresh directory data on activation.
  - Uses explicit `selectRestored: boolean` (never `entries.length === 1`):
    - When `selectRestored === true` (single-tab close): selects the restored tab (exact current behavior).
    - When `selectRestored === false` (bulk close): keeps the user's current `selectedTabId` if it still exists, even when only `1` folder tab returns (for example, closing `1` duplicate folder tab or closing `1` folder tab + `1` search tab).

### 3. Pane hook and page wiring ([useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts), [FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx), [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx))

- Add `closeTabs(tabIds, options)` on `useFileBrowserPane`:
  - Captures active tab state if the active tab is among `tabIds`.
  - Calls `closeTabsInCollection`.
  - Terminates any closed search sessions via `searchSessionsRef.current?.close(searchSessionId)` and removes closed IDs from `routeResolutionsRef`.
  - Runs `evictOverflowTabListings` once and updates `tabs` (and activates the replacement tab only if `selectionChanged`).
  - Returns `{ closed: true, closedEntries, totalClosedCount, closedSearchCount, selectionChanged }`.
- Add `restoreClosedTabs(entries, options)` on `useFileBrowserPane` (replacing or generalizing `restoreClosedTab`, forwarding `selectRestored`).
- Add `handleCloseDuplicatePaneTabs(paneId)` and `handleCloseOtherPaneTabs(paneId)` in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx):
  - Compute IDs via `getDuplicateTabIdsToClose` / `getOtherTabIdsToClose` (reading the live collection/summaries).
  - Call `targetPane.closeTabs(ids, { focusList: true, notifyRoute: false })`.
  - Store `ClosedPaneTabRecord` with `entries: result.closedEntries` (folder tabs only), `totalClosedCount: result.totalClosedCount`, `closedSearchCount: result.closedSearchCount`, and `selectRestored: false` (single-tab folder close sets `selectRestored: true`).
  - Gate both the toast **Undo** button and `canUndoCloseTab` on `closedTabRecord !== null && closedTabRecord.entries.length > 0`, so `Undo Close Folder Tab` in `Ctrl+P` is never enabled when only search tabs closed.
  - Select the toast text from `totalClosedCount` and `closedSearchCount`:
    - `totalClosedCount === 1 && closedSearchCount === 0`: `"Tab closed"` + **Undo**.
    - `totalClosedCount > 1 && closedSearchCount === 0`: `"{{count}} tabs closed"` + **Undo**.
    - `closedSearchCount > 0` with `entries.length > 0`: `"{{count}} tabs closed. Search tabs cannot be restored."` + **Undo**.
    - Bulk close with `closedSearchCount > 0` and `entries.length === 0`: `"{{count}} tab closed. Search tabs cannot be restored."` / `"{{count}} tabs closed. Search tabs cannot be restored."` (informational only, no **Undo** button). Single-tab close of a search tab keeps existing behavior.
  - Sync router state (`replace: true`) when `selectionChanged` or to update `sambeePaneTabs`.
- Update `handleUndoCloseTab` in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) to gate pane activation and layout changes on `record.selectRestored`:
  - When `record.selectRestored === true` (single-tab Undo): keep existing behavior (reveal a hidden right pane if needed, activate `record.paneId`, focus its list, and navigate with `activePaneId: record.paneId`).
  - When `record.selectRestored === false` (bulk Undo): restore entries in place inside `targetPane` **without** changing `paneMode`, `activePaneId`, or `pendingPaneFocusRef`. Pass `focusList: record.paneId === effectiveActivePaneId && (record.paneId === "left" || paneMode === "dual")`, and replace the router entry keeping the current visible targets and `activePaneId`.
- Update connection-settings cleanup (`setClosedTabRecord`) in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx):
  - Map over `previous.entries` and apply `evictTabSessionForSettingsChange(entry.session)` **only** to entries where `matchesConnectionScope(entry.session.connectionId, scope)` is true. Return `previous` unchanged when no entry matches, and never clear the whole batch.
- Pass `onCloseDuplicateTabs` and `onCloseOtherTabs` (optional callbacks) from `FileBrowser.tsx` -> `FileBrowserPane.tsx` -> `PaneTabBar.tsx`.
  - Keeping them optional preserves standalone `PaneTabBar` usage in unit tests and hides footer actions when not supplied.
  - Also export `getOtherClosableTabCount(tabs, selectedTabId)` in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts) (`tabs.length - 1` when the selected tab is a folder tab, or `Math.max(0, tabs.length - 2)` when the selected tab is a search tab so one folder tab stays protected). Both `PaneTabBar` and `FileBrowser` can compute the exact count without passing `mruIds`.
- Register two shortcut-free commands in [browserCommands.ts](../frontend/src/config/browserCommands.ts) (matching `browser.undoCloseTab`, no keyboard shortcuts):
  - `browser.closeDuplicateTabs` (**Close Duplicate Tabs**, category `panes`, gated on `canCloseDuplicateTabs`).
  - `browser.closeOtherTabs` (**Close Other Tabs**, category `panes`, gated on `canCloseOtherTabs`).
  - Wire `canCloseDuplicateTabs`, `canCloseOtherTabs`, `closeDuplicateTabs`, and `closeOtherTabs` into `commandContext` in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) using the same `handleCloseDuplicatePaneTabs` and `handleCloseOtherPaneTabs` handlers.

### 4. Upgraded **All tabs** popover in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx)

#### 4.1 Remove header and viewport sections, and bound whole-popover height

- Delete the `pane-tab-menu-header-${paneId}` `<Box>` and `menuHeaderLabel`.
- Delete `getMenuSectionLabel` and `pane-tab-menu-section-${paneId}-${index}`.
- Keep exact total and hidden counts in `allTabsLabel` (`aria-label`) and `allTabsTooltip` on the trigger button.
- Make the `<Popover>` paper a bounded flex column so the filter and footer never clip on short screens (such as `320 px` landscape viewports):
  - Paper: `display: "flex"`, `flexDirection: "column"`, `maxHeight: \`min(${PANE_TAB_BAR.MENU_POPOVER_MAX_HEIGHT_PX}px, calc(${MOBILE_VIEWPORT_HEIGHT} - ${menuMarginStartPx * 2}px))\`` (using `MOBILE_VIEWPORT_HEIGHT` from [mobileShell.ts](../frontend/src/theme/mobileShell.ts) as a single value—never an MUI responsive array), `overflow: "hidden"`.
  - Filter bar and footer: `flexShrink: 0`.
  - Scrollable tab list: `flex: "1 1 auto"`, `minHeight: 0`, `overflowY: "auto"`, `overflowX: "hidden"` (remove the inner list's separate `maxHeight: min(..., 70vh)`).

#### 4.2 Filter-first input (always shown)

- Use one filter-first menu at every tab count (no threshold state or dual keyboard modes).
- Track `filterQuery: string` and reset it to `""` whenever the menu closes.
- Render a sticky (`flexShrink: 0`) filter bar at the top of the `<Popover>` paper:
  - `SearchIcon` (`fontSize: 18`, `color: "text.secondary"`) at inline-start.
  - Plain labeled `<Box component="input">` with:
    - `type="text"`
    - `value={filterQuery}`
    - `placeholder={t("fileBrowser.tabs.menuFilterPlaceholder")}` (`"Filter tabs…"`)
    - `aria-label={t("fileBrowser.tabs.menuFilterAriaLabel")}` (`"Filter open tabs"`)
    - Font size `16px` when `useTouchControls` (prevents iOS Safari auto-zoom) and `0.8125rem` on desktop.
  - Trailing clear button (`ClearIcon` / `CloseIcon`) shown only when `filterQuery.length > 0`, with `tabIndex={-1}` and `onMouseDown={preventMouseFocus}` so clearing keeps focus in the input.
- **Filtering rules (`filterPaneTabs` pure helper):**
  - Trim and split `filterQuery` on whitespace into lowercase tokens.
  - A tab matches when every token appears in the lowercase concatenation of `rawLabel`, `subtitle ?? fullLocation`, and `tab.searchRequest?.query ?? ""`.
  - Preserve exact tab-strip order.
- **Empty state:** When `filteredMeta.length === 0`, show a non-interactive muted message (`No matching tabs`, `data-testid="pane-tab-menu-empty-${paneId}"`) inside the list region.

#### 4.3 Focus, centering, and unified keyboard navigation

- **Initial focus based on how the menu opened:**
  - Record `menuOpenFocusTargetRef` (`"input" | "list"`) when opening:
    - Opened via `openAllTabsToken`: always `"input"`, even when `useTouchControls === true` (`Alt+Down` / `Option+Down` opens from the keyboard, and command palette **Show All Tabs** transfers focus from the Quick Bar's search field to the tab filter without adding input-source plumbing).
    - Opened directly via the tab-bar trigger button: capture `event.pointerType` in `onPointerDown` (reset after click). Use `"list"` only for a `"touch"` tap (keeping the software keyboard closed until the user taps the filter field); use `"input"` for mouse click or keyboard activation (`event.detail === 0`).
- **Center the active tab on open:**
  - In `handleMenuListRef`, scroll `selectedTabId`'s row toward the vertical center of `menuListRef`:
    ```ts
    const centeredScrollTop = rowEl.offsetTop - (listEl.clientHeight - rowEl.offsetHeight) / 2;
    listEl.scrollTop = Math.max(0, Math.min(centeredScrollTop, listEl.scrollHeight - listEl.clientHeight));
    ```
  - During subsequent arrow-key traversal, keep minimal nearest-edge scrolling (`revealMenuButton`) without the deleted section-header offset logic.
- **Separate hover from DOM focus and widen focus recovery:**
  - Track `hoveredMenuTabId: string | null` and `focusedMenuTabId: string | null` separately.
  - **Never call `.focus()` inside `onMouseEnter`.** Hovering a row only sets `hoveredMenuTabId` (showing `action.hover` and mouse `×`) so moving the pointer across the list never steals focus from the filter `<input>` or footer buttons.
  - Store a ref (`menuPaperRef`) on the popover paper and update the focus-recovery `useLayoutEffect` so it skips recovery whenever `menuPaperRef.current?.contains(document.activeElement)` is true.
  - Only recover focus when `document.activeElement` fell outside the popover (for example, the focused row button unmounted after closing its tab). In that case, focus the next surviving row button at the same visual slot in `filteredMeta` (or the previous row if the last row closed, or the filter `<input>` if `filteredMeta` is empty).
- **Unified keyboard contract (real DOM focus moves between input and row buttons):**
  - Guard `Enter` and `Escape` against IME composition (`event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229`).
  - **When focus is in the filter `<input>`:**
    - `ArrowDown`: focus the first row button (`filteredMeta[0]`) and scroll it into view (no-op if `filteredMeta` is empty).
    - `ArrowUp`: focus the last row button (`filteredMeta[filteredMeta.length - 1]`) and scroll it into view (no-op if `filteredMeta` is empty).
    - `Enter`: if `filterQuery.trim() !== ""` and `filteredMeta.length > 0`, select `filteredMeta[0].tab.id`, close the popover, and restore file-list focus. If `filterQuery.trim() === ""`, do nothing.
    - `Home`, `End`, `Delete`, `Backspace`: edit text and move the caret normally (never close a tab).
  - **When focus is on a tab row `<button>`:**
    - Always resolve the focused row from `filteredMeta` by **`tab.id`** (matching `menuSelectRefs.current.get(item.tab.id) === document.activeElement`). Never index into `tabs` with a filtered index!
    - `ArrowDown`: move focus to the next row button in `filteredMeta`; from the last row, return focus to the filter `<input>`.
    - `ArrowUp`: move focus to the previous row button in `filteredMeta`; from the first row, return focus to the filter `<input>`.
    - `Home` / `End`: focus the first / last row button in `filteredMeta`.
    - `Delete`: close **only** the focused row's tab by `tab.id` if `isClosable && tab.id !== lastFolderTabId`. Keep `closeMenuTabTooltip` simply `Close tab (Delete)`.
  - **Anywhere in the popover:**
    - **Two-stage `Escape`:** if `filterQuery.length > 0`, clear `filterQuery` and focus the filter `<input>`; otherwise close the popover and restore focus to the file list.
    - **Direct `Tab` access to footer actions:** keep `tabIndex={-1}` on all tab row `<button>`s, row close `<button>`s, and the filter clear `<button>`, while leaving `tabIndex={0}` (default) on the filter `<input>` and visible footer bulk-action `<button>`s. Pressing `Tab` moves directly `Filter input -> Close duplicate tabs -> Close other tabs` (and from any arrow-focused row, `Tab` goes straight to the footer while `Shift+Tab` returns to the filter input) without stepping through every row.

#### 4.4 Row layout, icons, active cue, close affordance, and path abbreviation

Each row in the scrollable list (`role="list"` / `role="listitem"`) renders:

1. **Active left accent bar (`3 px`):**
   - Rendered when `isSelected` is `true`, colored with `getControlAccentColor(theme)` (high-contrast gold in light mode, primary gold in dark mode).
2. **Distinct hover vs. keyboard focus states (reusing Sambee's [LiveSearchOptions.tsx](../frontend/src/components/FileBrowser/LiveSearchOptions.tsx) convention — no new styling concept):**
   - Default row background: `transparent`.
   - **Mouse hover (`hoveredMenuTabId === tab.id`, fine pointer):** `action.hover` (subtle neutral tint), clearly showing the pointer target without looking like keyboard focus.
   - **Keyboard focus (`:focus-visible` on the row `<button>` / `&:has(> button:focus-visible)` or `ButtonBase` `&.Mui-focusVisible`):** `action.selected` (Sambee's warm gold highlight) plus `@media (forced-colors: active) { outline: 2px solid Highlight; outlineOffset: -2px }`. Even while the pointer rests over a different row, the keyboard-focused row that `Enter` and `Delete` will act on stays unmistakable.
   - **Active tab at rest:** marked by the `3 px` left accent bar + `fontWeight: 600` + tinted leading icon + trailing `CheckIcon`, keeping all three states (active, hovered, keyboard-focused) distinct using only existing MUI palette tokens applicable across other Sambee menus.
3. **Leading icon column (`24 px` wide, `18 px` glyph, `aria-hidden="true"`):**
   - Live search tab (`tab.searchTitle !== undefined`): `SearchIcon`.
   - ZIP archive tab (`tab.archiveLocation !== null`): `ArchiveIcon`.
   - Connection/drive root (`tab.currentPath === ""` and `archiveLocation === null`): `ComputerIcon` for local drives (`isLocalDrive(tab.connectionId)` or `connection?.type === CONNECTION_TYPE_LOCAL`), `LanIcon` for SMB shares.
   - Subfolder tab: `FolderIcon`.
   - Color: `getControlAccentColor(theme)` when `isSelected`, otherwise `text.secondary`.
4. **Two-line text stack (`flex: 1 1 auto`, `minWidth: 0`, inside the `tabIndex={-1}` row `<button>`):**
   - **Line 1 (title):** `displayLabel` inside `<bdi dir="auto">`, `fontWeight: isSelected ? 600 : 400`, `color: "text.primary"`, single-line ellipsis.
   - **Line 2 (subtitle):**
     - Omitted only if `subtitle === null`.
     - For search tabs: `"“{{query}}” · {{location}}"` formatted via `formatSearchRequestRoot(tab.searchRequest, getConnectionName)` (never repeats `searchTitle`).
     - For folder/archive tabs: `fullLocation` abbreviated in the **middle** via `abbreviatePath` ([pathDisplay.ts](../frontend/src/utils/pathDisplay.ts)) using **one shared canvas/DOM text measurer** and the popover's measured subtitle column width (O(1) measurement instead of N `ResizeObserver` instances!).
     - Keep the full untruncated string in `title` and accessible name (`aria-label`).
5. **Trailing slot (fixed width `34 px` mouse / `44 px` touch — zero layout shift):**
   - **Mouse mode (`!useTouchControls`):**
     - Let `showCloseButton = canClose && (focusedMenuTabId === tab.id || hoveredMenuTabId === tab.id)`.
     - When `showCloseButton`: show the close (`×`) button (`pointerEvents: "auto"`, `opacity: 1`).
     - When `isSelected && !showCloseButton`: show `CheckIcon` (`16 px`, `color: getControlAccentColor(theme)`, `aria-hidden="true"`), keeping the active tab unmistakably marked while hovering other rows.
     - Otherwise: empty slot (or invisible `×` with `opacity: 0`, `pointerEvents: "none"`).
   - **Touch mode (`useTouchControls`):**
     - Always show `×` (`44 px` target) on every closable row.
     - Keep the active tab unmistakable via the `3 px` left accent bar + tinted leading icon + bold title (no conflict with the `44 px` close button).

#### 4.5 Conditional bulk-action footer

Render a compact footer below the scrollable list (`borderTop: 1px solid divider`, `py: 0.5`) only when:
- `filterQuery.trim() === ""` (hide while filtering so action scope is never ambiguous), AND
- At least one action applies:
  - **Close duplicate tabs (`{{count}}`):** shown when `onCloseDuplicateTabs` is provided and `duplicateTabIds.length > 0`.
  - **Close other tabs (`{{count}}`):** shown when `onCloseOtherTabs` is provided and `otherClosableTabCount > 0` (computed via `getOtherClosableTabCount(tabs, selectedTabId)`).
- Style each footer item as a quiet, full-width `<button>` (`tabIndex={0}`, `px: 2`, `minHeight: 36 px` mouse / `44 px` touch, leading icon, `fontSize: "0.8125rem"`, `color: "text.secondary"`, hover `action.hover` + `color: "text.primary"`, clear focus-visible style).
- Because tab row buttons use `tabIndex={-1}`, keyboard users reach both footer buttons directly with `Tab` from the filter input (or from any arrow-focused row) and activate them with `Enter` / `Space`.
- Clicking or activating either footer button invokes the callback, closes the popover, and restores focus to the file list (so the Undo toast is immediately visible and unobstructed).

---

## Localization changes ([resources.ts](../frontend/src/i18n/resources.ts) and all 11 catalogs)

### Remove obsolete keys

- `fileBrowser.tabs.menuHeaderCount_one`
- `fileBrowser.tabs.menuHeaderCount_other`
- `fileBrowser.tabs.menuHeaderOverflow`
- `fileBrowser.tabs.menuSectionHiddenBefore`
- `fileBrowser.tabs.menuSectionVisible`
- `fileBrowser.tabs.menuSectionHiddenAfter`

### Add new keys

- `fileBrowser.tabs.menuFilterPlaceholder`: `"Filter tabs…"`
- `fileBrowser.tabs.menuFilterAriaLabel`: `"Filter open tabs"`
- `fileBrowser.tabs.menuFilterClearAriaLabel`: `"Clear tab filter"`
- `fileBrowser.tabs.menuNoMatches`: `"No matching tabs"`
- `fileBrowser.tabs.searchTabSubtitle`: `"“{{query}}” · {{location}}"`
- `fileBrowser.tabs.closeDuplicateTabs`: `"Close duplicate tabs ({{count}})"`
- `fileBrowser.tabs.closeOtherTabs`: `"Close other tabs ({{count}})"`
- `fileBrowser.tabs.closedNotice_one`: `"Tab closed"` (replaces `closedNotice`)
- `fileBrowser.tabs.closedNotice_other`: `"{{count}} tabs closed"`
- `fileBrowser.tabs.closedNoticeWithSearches_one`: `"{{count}} tab closed. Search tabs cannot be restored."`
- `fileBrowser.tabs.closedNoticeWithSearches_other`: `"{{count}} tabs closed. Search tabs cannot be restored."`
- `fileBrowser.commands.items.closeDuplicateTabs.title`: `"Close Duplicate Tabs"`
- `fileBrowser.commands.items.closeOtherTabs.title`: `"Close Other Tabs"`

Update all 11 locale catalogs in [catalogs/](../frontend/src/i18n/catalogs) (`de`, `es`, `fr`, `it`, `ja`, `ko`, `nl`, `pl`, `pt`, `sv`, `zh-Hans`) and their [fingerprints/](../frontend/src/i18n/fingerprints), then validate with:

```bash
node scripts/validate-localization.mjs --release
```

---

## Complexity, risks, and trade-offs

Review these key risk areas carefully during implementation:

1. **Focus ownership and visual clarity between filter input, tab rows, and footer:**
   - **Risk:** Hovering a row or closing a tab can yank focus out of the filter `<input>` or footer buttons; indexing `tabs[currentIdx]` on a filtered list can close the wrong tab; giving hover and keyboard focus the same fill makes two rows look like the `Delete` target.
   - **Mitigation:** Separate `hoveredMenuTabId` from DOM focus (never call `.focus()` in `onMouseEnter`), use `action.hover` for hover and `action.selected` on `:focus-visible` (matching [LiveSearchOptions.tsx](../frontend/src/components/FileBrowser/LiveSearchOptions.tsx)), gate focus recovery on `!menuPaperRef.current?.contains(document.activeElement)`, and always resolve rows and `Delete` targets by `tab.id` from `filteredMeta`. Guard `Enter` and `Escape` against IME composition (`isComposing` / `keyCode === 229`).
2. **Multi-tab Undo positions, pane/layout preservation, and connection-settings cleanup:**
   - **Risk:** Counting closed search tabs in `insertionIndex` puts restored folders in the wrong order; inferring selection behavior from `entries.length === 1` breaks bulk Undo; running single-tab pane activation on bulk Undo steals the active pane or reopens a hidden right pane; connection-settings cleanup must update per matching entry instead of assuming a single `session`.
   - **Mitigation:** Compute `insertionIndex` with one counter that skips only closed search tabs (keeping surviving search tabs counted), store explicit `selectRestored: boolean` (gating both selection and pane/layout activation), map `evictTabSessionForSettingsChange` per matching entry, gate Undo and `canUndoCloseTab` on `entries.length > 0`, and test every combination in [tabSessions.test.ts](../frontend/src/pages/FileBrowser/__tests__/tabSessions.test.ts) and [FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx).
3. **Middle-path measurement performance at large tab counts (`100+` tabs):**
   - **Risk:** Using [AbbreviatedPathLabel.tsx](../frontend/src/components/FileBrowser/AbbreviatedPathLabel.tsx) directly would attach `100+` `ResizeObserver` instances and hidden measurement spans inside one popover.
   - **Mitigation:** Measure text with one shared canvas 2D context (falling back to a single hidden `<span>` when canvas is unavailable in jsdom) using the popover's single width calculation and the existing pure `abbreviatePath` function in [pathDisplay.ts](../frontend/src/utils/pathDisplay.ts).
4. **Short viewports and touch virtual keyboard:**
   - **Risk:** Fixing height only on the inner list clips the footer on short landscape screens (`320 px` height); auto-focusing the filter `<input>` on a touch tap opens the software keyboard over the list, while gating focus solely on `!useTouchControls` breaks `Alt+Down` on touch-enabled laptops.
   - **Mitigation:** Constrain the whole `<Popover>` paper as a flex column (`flexShrink: 0` on filter/footer, `flex: "1 1 auto"; minHeight: 0` on the list), and decide initial focus from the open trigger (`Alt+Down` / `Ctrl+P` / mouse -> `"input"`, touch tap -> `"list"`).
5. **Existing test and localization updates:**
   - **Impact:** [PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx) currently asserts `pane-tab-menu-header-*`, `pane-tab-menu-section-*`, initial focus on `activeRowButton`, and `mouseEnter` setting `data-focused="true"`. Update those assertions deliberately for the filter-first focus model, and update all 11 locale catalogs and fingerprints together to pass CI (`validate-localization.mjs --release`).
6. **Deferred from v1 to limit complexity:**
   - Substring match highlighting inside filtered tab rows is intentionally deferred from v1.

---

## Implementation sequence

1. **Pure tab-session & search-root helpers ([tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts), [filesystemSearchSessions.ts](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts), [tabSessions.test.ts](../frontend/src/pages/FileBrowser/__tests__/tabSessions.test.ts)):**
   - Extract `formatSearchRequestRoot` from [FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx) into [filesystemSearchSessions.ts](../frontend/src/pages/FileBrowser/filesystemSearchSessions.ts).
   - Add display-only `searchRequest` on `PaneTabSummary` (populated in `toPaneTabSummaries` via optional `getSearchRequest`), `getPaneTabLocationKey`, `getDuplicateTabIdsToClose`, `getOtherClosableTabCount`, `getOtherTabIdsToClose`, `closeTabsInCollection` (skipping only closed searches in `insertionIndex`), and `restoreClosedTabsInCollection` (with explicit `selectRestored`).
2. **Pane runtime, workspace, & command palette wiring ([useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts), [FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx), [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), [browserCommands.ts](../frontend/src/config/browserCommands.ts)):**
   - Pass in-memory search request lookup into `toPaneTabSummaries` without mutating browse state; reuse `formatSearchRequestRoot` in `FileBrowserPane`.
   - Wire `closeTabs`, `restoreClosedTabs`, `handleCloseDuplicatePaneTabs`, `handleCloseOtherPaneTabs`, bulk Undo preserving pane/layout (`selectRestored === false`), per-entry connection-settings cleanup on `closedTabRecord`, `canUndoCloseTab` gating (`entries.length > 0`), close notifications, and `browser.closeDuplicateTabs` / `browser.closeOtherTabs` in [browserCommands.ts](../frontend/src/config/browserCommands.ts).
3. **Constants & Popover UI ([constants.ts](../frontend/src/theme/constants.ts), [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx)):**
   - Remove count header and viewport section headers; switch `<Popover>` paper to a bounded flex column with only the list scrolling.
   - Add always-shown filter input with open-trigger-based focus (`Alt+Down` / `Ctrl+P` / mouse -> input, touch tap -> list), centering on open, arrow-key focus loop (`input <-> rows`), `Enter` selecting first match on non-empty filter, `tab.id`-based `Delete` on focused rows, `tabIndex={-1}` on rows for direct `Tab` access to footer buttons, distinct hover (`action.hover`) vs. keyboard focus (`action.selected` on `:focus-visible`), widened `menuPaperRef` focus recovery, leading tab-type icons, hover/focus close reveal, active accent + check indicator, search-tab subtitle formatting via `formatSearchRequestRoot`, shared single-measurer middle path abbreviation, and conditional footer actions.
4. **Localization ([resources.ts](../frontend/src/i18n/resources.ts), [catalogs/](../frontend/src/i18n/catalogs), [fingerprints/](../frontend/src/i18n/fingerprints)):**
   - Remove obsolete keys, add new keys in all 11 locales, and run `node scripts/validate-localization.mjs --release`.
5. **Tests, visual verification, and documentation:**
   - Update and expand unit/integration tests, inspect live UI in the browser (including short landscape viewports), and update user and developer documentation using the `docs-update` skill.

---

## Verification plan

### Automated tests

1. **[tabSessions.test.ts](../frontend/src/pages/FileBrowser/__tests__/tabSessions.test.ts):**
   - Duplicate detection across physical folders, archive paths, SMB vs. local connections, and non-duplication of live search tabs.
   - Keeping the selected tab when it belongs to a duplicate group; keeping the leftmost tab otherwise.
   - `getOtherClosableTabCount` and `getOtherTabIdsToClose` when a folder tab is selected vs. when a search tab is selected (preserving the MRU folder tab and returning `[]` / `0` when only one folder tab + one search tab exist).
   - `closeTabsInCollection` + `restoreClosedTabsInCollection`:
     - Closed search tab before closed folder tab (`[Search 1 (closed), Folder A (closed), Folder B (kept), Folder C (closed)]`) restores exact order `[Folder A, Folder B, Folder C]`.
     - Surviving search tab (`[Folder B (closed), Search 1 (kept), Folder A (kept), Folder C (closed)]`) restores exact order `[Folder B, Search 1, Folder A, Folder C]`.
     - `selectRestored: false` preserves the active tab even when only `1` folder tab returns; `selectRestored: true` selects the restored tab.
     - Restored sessions are marked `invalidated: true` and `unmonitoredWhileHidden: true`.
2. **[PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx):**
   - No static count header and no `Hidden earlier` / `Visible` / `Hidden later` sections (both fitting and overflowing, including `105` tabs where the trigger button retains `99+` and exact counts in `aria-label`/tooltip).
   - `<Popover>` paper uses a bounded flex-column layout (`flexShrink: 0` filter/footer, `flex: 1 1 auto; minHeight: 0` scrolling list) so short viewports do not clip footer buttons.
   - Filter input renders at every tab count (including `1` and `2` tabs); focuses on mouse click, `Alt+Down` (even when `useTouchControls === true`), and keyboard trigger; does **not** auto-focus on a touch tap.
   - Arrow loop: from filter input, `ArrowDown` focuses first match and `ArrowUp` focuses last match; moving past either end returns focus to the filter input; `Home`/`End` edit caret in input and jump first/last on rows.
   - `Enter` in non-empty filter selects the first match (guarded for IME composition); `Enter` in empty filter does nothing; two-stage `Escape` clears non-empty filter first, then closes popover.
   - `Delete` edits text in the filter input and closes **only** the focused closable row by `tab.id` when focus is in the list (verify `[A, B, C]` filtered to `[C]` closes `C`, not `A`).
   - Hovering a row shows hover styling (`action.hover`) and mouse `×` without stealing DOM focus from the filter input, a keyboard-focused row (`action.selected`), or footer buttons; focus recovery does not yank focus from the filter input or footer buttons.
   - `Tab` moves directly from the filter input (or an arrow-focused row) to **Close duplicate tabs** and **Close other tabs** without stepping through tab rows.
   - Leading icons for SMB root, local drive root, subfolder, ZIP archive, and live search tabs; active check icon visibility when hovering another row; rapid sequential mouse close; search-tab subtitle formats `searchRequest` query + root (including archive search roots); deep paths abbreviate the middle.
   - Footer hidden when filtering or when no bulk action applies; **Close duplicate tabs (N)** and **Close other tabs (N)** appear conditionally with exact counts and trigger their callbacks.
3. **[FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx), [useFileBrowserPane-tabs.test.tsx](../frontend/src/pages/__tests__/useFileBrowserPane-tabs.test.tsx), and [browserCommands.test.ts](../frontend/src/config/__tests__/browserCommands.test.ts):**
   - End-to-end **Close duplicate tabs** and **Close other tabs** (via menu footer and command palette) in dual-pane mode:
     - Multi-tab Undo restores closed folder tabs in exact positions (with closed searches ignored and surviving searches respected), preserves the active tab even when only `1` folder returns, and preserves the active pane and single/dual layout (never switching panes or reopening a hidden right pane).
     - Connection-settings change evicts only matching Undo entries without discarding unaffected entries in the same batch.
     - Mixed folder + search bulk close reports total closed count, notes search tabs cannot be restored, and keeps **Undo** enabled for the folder tabs.
     - Search-only bulk close reports the closed count, notes search tabs cannot be restored, omits **Undo**, and keeps `canUndoCloseTab` false.
     - Regression test for route fallback: open two folder tabs at the same location, start a live search from the newer folder tab, run **Close duplicate tabs** (closing the recorded newer folder tab while keeping the earlier one), then navigate via history back to that folder and verify the existing fallback in `applyLocation` selects the surviving folder tab without creating another tab (no new router logic unless the test fails).
   - `browser.closeDuplicateTabs` and `browser.closeOtherTabs` appear in [browserCommands.ts](../frontend/src/config/browserCommands.ts) only when enabled.
   - Live search tabs display query + root location from `searchSessions` (including nested search-from-search and archive roots) without altering browse location state, and do not count as duplicates.
4. **Quality gates:**
   - `node scripts/validate-localization.mjs --release`
   - Frontend Vitest suite for affected files, TypeScript check, and Biome lint.

### Visual verification (`http://localhost:3000/browse/smb/demo`)

Inspect the live **All tabs** menu across:

- Light and dark themes (and RTL check)
- Small tab count (`2–3` tabs: filter input focused on open, compact flat list, no overflow chrome)
- Overflowing tab count (`9+` tabs with duplicates: filter input focused, active tab centered, distinct icons, hover `action.hover` vs. keyboard `:focus-visible` `action.selected` while pointer hovers another row, hover close reveal without stealing focus, active check cue, **Close duplicate tabs** and **Close other tabs** footer)
- Short landscape viewport (for example, `667 × 320` in both mouse and touch modes): verify filter bar and both footer buttons stay visible while only the tab list scrolls
- Mixed tab types: SMB root, local drive (if paired), deep subfolder, ZIP archive, and live search tab
- Touch controls enabled (`useTouchControls = true`): touch tap keeps filter tap-to-type (no auto-focus keyboard popup), `Alt+Down` still focuses the filter input, `44 px` always-visible close buttons

### Documentation updates (using `docs-update` skill)

- User guide: [connect-to-an-smb-share/index.md](../website/content/docs/5.0/user-guide/find-and-browse-files/connect-to-an-smb-share/index.md) (document flat **All tabs** list, always-available filter input and arrow navigation, hover close controls, **Close duplicate tabs**, **Close other tabs**, and multi-tab Undo / search-tab rules).
- Developer guide: [file-browser-and-navigation-model/index.md](../website/content/docs/5.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md) (document filter-first focus model, `ClosedPaneTabRecord` batch undo with search-tab index, pane/layout preservation, and per-entry settings cleanup, display-only search-tab summaries, duplicate/other close invariants, and single-measurer path abbreviation).
