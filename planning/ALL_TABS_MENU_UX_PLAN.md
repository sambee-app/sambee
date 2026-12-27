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
  - Reveal row close (`×`) buttons on hover or row highlight in mouse mode; keep them always visible in touch mode.
  - Separate the active tab state from hover/keyboard highlight with a subtle resting tint, primary accent bar, tinted icon, and trailing active check when `×` is hidden.
  - Fix search-tab subtitles so they show the search query and scope instead of repeating the title, and use grapheme-aware middle abbreviation for long paths without per-row `ResizeObserver` overhead.
- **C. Heavy-tab tools (conditional, zero clutter on small lists):**
  - Show a sticky inline filter input at the top when the menu opens with `8` or more tabs (`MENU_FILTER_THRESHOLD = 8`).
  - Show a compact footer below a divider when bulk cleanup applies: **Close duplicate tabs (N)** (when duplicate folder/archive locations exist) and **Close other tabs (N)** (when other closable tabs exist), backed by atomic multi-tab Undo for closed folder tabs.

### Out of scope

- Drag-and-drop tab reordering inside the menu.
- Tab pinning or named tab groups.
- Switching the menu order to MRU (keep tab-strip order so the menu matches the bar directly above it).
- Persisting live search tabs or restoring closed search tabs through Undo.

---

## Industry UX summary

This design follows verified patterns across desktop browsers, editors, terminals, and design systems:

- **Firefox (`List all tabs`):** Flat list in tab-strip order (no viewport-overflow partition), centers the active tab on open, shows **Close Duplicate Tabs** only when duplicates exist, and shows no `X tabs · Y hidden` counter.
- **Chrome (`Tab Search`):** Filter input at top, no visible `X tabs · Y hidden` banner, row icons, and close (`×`) button shown only on hover or selection.
- **VS Code (`Show Editors in Active Group`):** Filter input at top, flat list, file icon + path subtitle, and close (`×`) button shown only on hover or focus.
- **Windows Terminal (`Tab Switcher`):** Flat vertical list in strip order (`inOrder`) with no static count header.
- **Design systems (Primer, Fluent 2, Apple HIG, WAI-ARIA, NN/g):** Remove redundant passive metadata; keep icons consistent; use a dialog/combobox + listbox pattern (not `role="menu"`) when an inline text input is present; keep close actions outside nested interactive buttons.

---

## Detailed design and implementation plan

### 1. Constants ([constants.ts](../frontend/src/theme/constants.ts))

Update `PANE_TAB_BAR` with centralized constants (no magic numbers):

- **Remove** `MENU_SECTION_FONT_SIZE_REM` (no longer used after removing viewport sections).
- **Add:**
  - `MENU_FILTER_THRESHOLD: 8` — minimum tab count on menu open before showing the inline filter input.
  - `MENU_ROW_ICON_SIZE_PX: 18` — leading icon size per tab row (matches [QuickBarResultRow.tsx](../frontend/src/components/FileBrowser/QuickBarResultRow.tsx)).
  - `MENU_ROW_ICON_COLUMN_WIDTH_PX: 24` — fixed leading icon slot width for clean vertical alignment.
  - `MENU_ACTIVE_INDICATOR_SIZE_PX: 16` — size of the active-tab check icon shown when the close button is hidden.
  - `MENU_CLOSE_TARGET_MOUSE_PX: 34` — replaces the hardcoded `34` currently in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx).
  - `MENU_FILTER_INPUT_HEIGHT_MOUSE_PX: 38` and `MENU_FILTER_INPUT_HEIGHT_TOUCH_PX: 44`.
  - `MENU_FOOTER_ACTION_MIN_HEIGHT_MOUSE_PX: 36` and `MENU_FOOTER_ACTION_MIN_HEIGHT_TOUCH_PX: 44`.
- **Keep:** `MENU_POPOVER_WIDTH_PX: 340`, `MENU_POPOVER_MAX_HEIGHT_PX: 420`, `MENU_ITEM_MIN_HEIGHT_MOUSE_PX: 44`, `MENU_ITEM_MIN_HEIGHT_TOUCH_PX: 52`, `MENU_LOCATION_FONT_SIZE_REM: "0.75rem"`, `MENU_SELECTED_ACCENT_WIDTH_PX: 3`.

### 2. Tab metadata, duplicate detection, and atomic multi-tab close/undo ([tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts))

#### 2.1 Search-tab metadata and subtitle helper

- Add optional `searchQuery?: string` to `PaneTabSummary` and `TabSessionState` (and forward it in `toPaneTabSummaries` and `cloneTabSessionState`).
  - Persistence in [workspaceTabStorage.ts](../frontend/src/pages/FileBrowser/workspaceTabStorage.ts) already skips all tabs where `tab.searchTitle !== undefined`, so saved workspace records are unaffected.
- In [useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts) inside `startLiveSearch`:
  - Set `createdTab.searchQuery = query`.
  - Ensure `createdTab.connectionId`, `createdTab.currentPath`, and `createdTab.archiveLocation` reflect `request.source.id` and `request.root` (important when starting a second live search from inside an existing search tab, where `prior?.request.root` is reused).
- Add a helper in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts):
  - `getPaneTabRootLocation(tab, connectionName): string` — formats the tab's connection and display path (`formatConnectionPath(connectionName || tab.connectionId, getPaneTabDisplayPath(tab))`) for both folder and search tabs.
  - Keep `getPaneTabLabel(tab, connectionName)` returning `tab.searchTitle` for search tabs and folder/archive/root name for location tabs.
  - Update `getPaneTabFullLocation(tab, connectionName)` or add `getPaneTabSubtitle(tab, connectionName, formatSearchSubtitle)`:
    - For location tabs: returns `getPaneTabRootLocation(tab, connectionName)` (for example, `Demo:/Team/Marketing` or `Demo:/`).
    - For search tabs: returns `formatSearchSubtitle(query, rootLocation)` (for example, `"invoice" · Demo:/Team/Marketing`), or `rootLocation` if `searchQuery` is empty or undefined, or `null` if no location is set. Never returns `tab.searchTitle` again.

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
  insertionIndex: number;
  session: TabSessionState;
}

export interface ClosedPaneTabRecord {
  paneId: PaneId;
  /** Closed folder tabs ordered by original ascending insertionIndex. Never contains search tabs. */
  entries: readonly ClosedPaneTabEntry[];
  occurrence: number;
}
```

- Add **`closeTabsInCollection(collection, targetTabIds)`**:
  - Filters `targetTabIds` to existing IDs while guaranteeing at least one folder tab remains in `collection`.
  - Records every closed tab with its original `orderedIds` index in ascending order (`closedEntries`).
  - If `collection.selectedTabId` is among the closed IDs, picks the nearest surviving left neighbor (or first surviving tab), matching `closeTabInCollection`.
  - Removes all closed IDs in one pass, updates `mruIds` once, and returns `{ closed: true, collection, closedEntries, selectionChanged }`.
  - `closeTabInCollection` can delegate to or share logic with `closeTabsInCollection` to keep rules DRY.
- Add **`restoreClosedTabsInCollection(collection, entries, maxInactiveRetained)`**:
  - Re-inserts every entry in ascending `insertionIndex` order (clamped to current bounds), assigning a fresh UUID only if an ID collides.
  - Marks every restored session `invalidated: true` and `unmonitoredWhileHidden: true` so it reloads fresh directory data on activation.
  - Selects the first restored tab when `entries.length === 1` (exact current behavior). When `entries.length > 1`, keeps the user's current `selectedTabId` if it still exists—so undoing "Close duplicate tabs" or "Close other tabs" restores the closed tabs in place without ripping the user away from their active folder! (Focus still returns to the file list.)

### 3. Pane hook and page wiring ([useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts), [FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx), [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx))

- Add `closeTabs(tabIds, options)` on `useFileBrowserPane`:
  - Captures active tab state if the active tab is among `tabIds`.
  - Calls `closeTabsInCollection`.
  - Terminates any closed search sessions via `searchSessionsRef.current?.close(entry.session.searchSessionId)` and removes closed IDs from `routeResolutionsRef`.
  - Runs `evictOverflowTabListings` once and updates `tabs` (and activates the replacement tab only if `selectionChanged`).
  - Returns `{ closed: true, closedEntries, selectionChanged }`.
- Add `restoreClosedTabs(entries, options)` on `useFileBrowserPane` (replacing or generalizing `restoreClosedTab`).
- Add `handleCloseDuplicatePaneTabs(paneId)` and `handleCloseOtherPaneTabs(paneId)` in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx):
  - Compute IDs via `getDuplicateTabIdsToClose` / `getOtherTabIdsToClose` (reading the live collection/summaries).
  - Call `targetPane.closeTabs(ids, { focusList: true, notifyRoute: false })`.
  - Filter `closedEntries` to folder tabs only (`!entry.session.searchSessionId`).
  - If `undoableEntries.length > 0`, store `ClosedPaneTabRecord` with `entries: undoableEntries`, showing the localized toast (`"Tab closed"` for 1, `"{{count}} tabs closed"` for 2+) with the **Undo** action.
  - If only search tabs closed (`undoableEntries.length === 0`), do not set an undo record (matching current single-search-tab close behavior).
  - Sync router state (`replace: true`) when `selectionChanged` or to update `sambeePaneTabs`.
- Pass `onCloseDuplicateTabs` and `onCloseOtherTabs` (optional callbacks) from `FileBrowser.tsx` -> `FileBrowserPane.tsx` -> `PaneTabBar.tsx`.
  - Keeping them optional preserves standalone `PaneTabBar` usage in unit tests and hides footer actions when not supplied.
- Optional DRY bonus in [browserCommands.ts](../frontend/src/config/browserCommands.ts):
  - Consider adding `browser.closeDuplicateTabs` and `browser.closeOtherTabs` commands in the `panes` category wired to the same handlers, or keep them menu-only in phase 1 (see complexity note below).

### 4. Upgraded **All tabs** popover in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx)

#### 4.1 Remove header and viewport sections

- Delete the `pane-tab-menu-header-${paneId}` `<Box>` and `menuHeaderLabel`.
- Delete `getMenuSectionLabel` and `pane-tab-menu-section-${paneId}-${index}`.
- Keep exact total and hidden counts in `allTabsLabel` (`aria-label`) and `allTabsTooltip` on the trigger button.

#### 4.2 Conditional filter input (`tabs.length >= PANE_TAB_BAR.MENU_FILTER_THRESHOLD`)

- Track two pieces of popover-session state:
  - `showFilterInput: boolean` — latched when the menu opens (`tabs.length >= PANE_TAB_BAR.MENU_FILTER_THRESHOLD`) and reset when the menu closes. Latching prevents the input from vanishing mid-cleanup if the user closes tabs from `8` down to `7`.
  - `filterQuery: string` — reset to `""` whenever the menu closes.
- Render the sticky filter bar at the top of the `<Popover>` paper only when `showFilterInput` is `true`:
  - `SearchIcon` (`fontSize: 18`, `color: "text.secondary"`) at inline-start.
  - Plain `<Box component="input">` (or compact unbordered input) with:
    - `type="text"`
    - `value={filterQuery}`
    - `placeholder={t("fileBrowser.tabs.menuFilterPlaceholder", { count: tabs.length })}` (for example, `Filter 9 tabs…`)
    - `aria-label={t("fileBrowser.tabs.menuFilterAriaLabel")}`
    - `role="combobox"`, `aria-expanded="true"`, `aria-autocomplete="list"`, `aria-controls={menuListId}`, `aria-activedescendant={activeOptionId}`
    - Font size `16px` when `useTouchControls` (prevents iOS Safari auto-zoom) and `0.8125rem` on desktop.
  - Trailing clear button (`ClearIcon` / `CloseIcon`) shown only when `filterQuery.length > 0`, with `tabIndex={-1}` and `onMouseDown={preventMouseFocus}` so clearing keeps focus in the input.
- **Filtering rules (`filterPaneTabs` pure helper):**
  - Trim and split `filterQuery` on whitespace into lowercase tokens.
  - A tab matches when every token appears in the lowercase concatenation of `rawLabel`, `fullLocation`, and `searchQuery ?? ""`.
  - Preserve exact tab-strip order.
  - Store highlight ranges for `rawLabel` and `subtitle` so matched substrings render in `primary.main` + `fontWeight: 700` (matching [QuickBarResultRow.tsx](../frontend/src/components/FileBrowser/QuickBarResultRow.tsx)).
- **Empty state:** When `filteredMeta.length === 0`, show a non-interactive muted message (`No matching tabs`, `data-testid="pane-tab-menu-empty-${paneId}"`) inside the list region.

#### 4.3 Focus, centering, and keyboard navigation

- **Initial focus on open:**
  - When `showFilterInput && !useTouchControls`: focus the filter `<input>` (do not auto-focus the input in touch mode so the software keyboard does not hide the tab list!).
  - When `!showFilterInput || useTouchControls`: focus the selected tab row button (current behavior).
- **Center the active tab on open:**
  - In `handleMenuListRef`, calculate:
    ```ts
    const centeredScrollTop = rowEl.offsetTop - (listEl.clientHeight - rowEl.offsetHeight) / 2;
    listEl.scrollTop = Math.max(0, Math.min(centeredScrollTop, listEl.scrollHeight - listEl.clientHeight));
    ```
  - During subsequent arrow-key traversal, keep minimal nearest-edge scrolling (`revealMenuButton`) without the deleted section-header offset logic.
- **Active highlighted row (`focusedMenuTabId` instead of raw index):**
  - Track the highlighted row by `tab.id` (falling back to `filteredMeta[0]?.tab.id`) instead of a raw array index.
  - When `filterQuery` changes: if the currently highlighted tab still matches, keep it highlighted; otherwise highlight `filteredMeta[0]` and scroll list to top.
  - When a tab closes from inside the menu: highlight the next surviving tab at the same filtered index (or the previous one if closing the last row), so rapid mouse clicks and keyboard closes stay on the same visual slot.
- **Keyboard contract:**
  - Guard against IME composition (`event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229`) before handling `Enter` or `Escape`.
  - **`Escape`:**
    - If `showFilterInput && filterQuery.length > 0`: clear `filterQuery` and keep the popover open (and focus the filter input).
    - Otherwise: close the popover and restore focus to the file list.
  - **`ArrowDown` / `ArrowUp`:** Move highlight through `filteredMeta` (wrapping) and scroll the target row into view. In compact mode (no filter input), move DOM focus to the row button; in filter mode, keep DOM focus in the `<input>` and update `aria-activedescendant`.
  - **`Home` / `End`:**
    - In compact mode (or in filter mode when `filterQuery === ""`): jump to first / last row.
    - In filter mode when `filterQuery !== ""`: let `<input>` move the text caret normally.
  - **`Enter`:** In filter mode, select the highlighted tab (if any), close the menu, and restore file-list focus.
  - **Closing the highlighted tab by keyboard:**
    - In compact mode (row button focused): both `Delete` and `PANE_SHORTCUTS.CLOSE_TAB` (`Alt+Minus` / `Control+Minus` on macOS) close the focused closable tab.
    - In filter mode (filter `<input>` focused): `Delete` and `Backspace` edit text normally and **never** close a tab. `PANE_SHORTCUTS.CLOSE_TAB` (`Alt+Minus` / `Control+Minus` on macOS) closes the highlighted closable tab without closing the menu.
    - Update the close-button tooltip dynamically (`closeMenuTabTooltip`) so it always shows the real active shortcut (`Delete` in compact mode, `Alt+Minus` / `Control+Minus` in filter mode).

#### 4.4 Row layout, icons, active cue, close affordance, and path abbreviation

Each row in the scrollable list (`role={showFilterInput ? "listbox" : "list"}`) renders:

1. **Active left accent bar (`3 px`):**
   - Rendered when `isSelected` is `true`, colored with `getControlAccentColor(theme)` (high-contrast gold in light mode, primary gold in dark mode).
2. **Row background states (clear 3-level hierarchy):**
   - Default inactive row: `transparent`.
   - Active tab at rest (`isSelected && !isHighlighted`): subtle primary tint (`alpha(theme.palette.primary.main, isDark ? 0.12 : 0.08)`).
   - Highlighted row (hovered or keyboard-active, `isHighlighted`): `action.selected` (stronger focus highlight, matching Sambee's quick bar).
3. **Leading icon column (`24 px` wide, `18 px` glyph, `aria-hidden="true"`):**
   - Live search tab (`tab.searchTitle !== undefined`): `SearchIcon`.
   - ZIP archive tab (`tab.archiveLocation !== null`): `ArchiveIcon`.
   - Connection/drive root (`tab.currentPath === ""` and `archiveLocation === null`): `ComputerIcon` for local drives (`isLocalDrive(tab.connectionId)` or `connection?.type === CONNECTION_TYPE_LOCAL`), `LanIcon` for SMB shares.
   - Subfolder tab: `FolderIcon`.
   - Color: `getControlAccentColor(theme)` when `isSelected`, otherwise `text.secondary`.
4. **Two-line text stack (`flex: 1 1 auto`, `minWidth: 0`):**
   - **Line 1 (title):** `displayLabel` inside `<bdi dir="auto">`, `fontWeight: isSelected ? 600 : 400`, `color: "text.primary"`, single-line ellipsis, with filter match highlights when filtering.
   - **Line 2 (subtitle):**
     - Omitted only if `subtitle === null`.
     - For search tabs: `"{{query}} · {{rootLocation}}"` (never repeats `searchTitle`).
     - For folder/archive tabs: `fullLocation` abbreviated in the **middle** via `abbreviatePath` ([pathDisplay.ts](../frontend/src/utils/pathDisplay.ts)) using **one shared canvas/DOM text measurer** and the popover's measured subtitle column width (O(1) measurement instead of N `ResizeObserver` instances!).
     - **Filter highlight safeguard:** When `filterQuery` is non-empty and matches characters inside a path segment that middle abbreviation would hide, skip abbreviation on that row (or fall back to CSS ellipsis around the match) so the user always sees the highlighted match.
     - Keep the full untruncated string in `title` and accessible name (`aria-label`).
5. **Trailing slot (fixed width `34 px` mouse / `44 px` touch — zero layout shift):**
   - **Mouse mode (`!useTouchControls`):**
     - When `canClose && isHighlighted`: show the close (`×`) button (`pointerEvents: "auto"`, `opacity: 1`).
     - When `isSelected && (!canClose || !isHighlighted)`: show `CheckIcon` (`16 px`, `color: getControlAccentColor(theme)`, `aria-hidden="true"`), keeping the active tab unmistakably marked while hovering other rows.
     - Otherwise: empty slot (or invisible `×` with `opacity: 0`, `pointerEvents: "none"`).
   - **Touch mode (`useTouchControls`):**
     - Always show `×` (`44 px` target) on every closable row.
     - Keep the active tab unmistakable via the `3 px` left accent bar + resting primary tint + tinted leading icon + bold title (no conflict with the `44 px` close button).

#### 4.5 Conditional bulk-action footer

Render a compact footer below the scrollable list (`borderTop: 1px solid divider`, `py: 0.5`) only when:
- `filterQuery.trim() === ""` (hide while filtering so action scope is never ambiguous), AND
- At least one action applies:
  - **Close duplicate tabs (`{{count}}`):** shown when `onCloseDuplicateTabs` is provided and `duplicateTabIds.length > 0`.
  - **Close other tabs (`{{count}}`):** shown when `onCloseOtherTabs` is provided and `otherClosableTabIds.length > 0`.
- Style each footer item as a quiet, full-width button row (`px: 2`, `minHeight: 36 px` mouse / `44 px` touch, leading icon such as `FilterNoneIcon` / `TabUnselectedIcon` or `CloseIcon`, `fontSize: "0.8125rem"`, `color: "text.secondary"`, hover `action.hover` + `color: "text.primary"`).
- Keep footer buttons out of arrow-key traversal of the tab list (`tabIndex={-1}`, `onMouseDown={preventMouseFocus}`), OR allow `Tab` inside the dialog to reach footer buttons cleanly for keyboard-only users!
  - **Recommendation for full keyboard accessibility:** Give footer buttons `tabIndex={0}` inside the focus-trapped popover dialog so keyboard users can press `Tab` from the list/input to reach **Close duplicate tabs** / **Close other tabs** and activate them with `Enter` / `Space`, while keeping `ArrowUp` / `ArrowDown` fast and dedicated to tab rows!
- Clicking either footer button invokes the callback, closes the popover, and restores focus to the file list (so the Undo toast is immediately visible and unobstructed).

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

- `fileBrowser.tabs.menuFilterPlaceholder`: `"Filter {{count}} tabs…"`
- `fileBrowser.tabs.menuFilterAriaLabel`: `"Filter open tabs"`
- `fileBrowser.tabs.menuFilterClearAriaLabel`: `"Clear tab filter"`
- `fileBrowser.tabs.menuNoMatches`: `"No matching tabs"`
- `fileBrowser.tabs.searchTabSubtitle`: `"“{{query}}” · {{location}}"`
- `fileBrowser.tabs.closeDuplicateTabs`: `"Close duplicate tabs ({{count}})"`
- `fileBrowser.tabs.closeOtherTabs`: `"Close other tabs ({{count}})"`
- `fileBrowser.tabs.closedNotice_one`: `"Tab closed"` (replaces `closedNotice` or uses i18next plural key cleanly)
- `fileBrowser.tabs.closedNotice_other`: `"{{count}} tabs closed"`

Update all 11 locale catalogs in [catalogs/](../frontend/src/i18n/catalogs) (`de`, `es`, `fr`, `it`, `ja`, `ko`, `nl`, `pl`, `pt`, `sv`, `zh-Hans`) and their [fingerprints/](../frontend/src/i18n/fingerprints), then validate with:

```bash
node scripts/validate-localization.mjs --release
```

---

## Complexity, risks, and trade-offs

Review these higher-complexity areas carefully during implementation:

1. **Dual keyboard & ARIA modes (compact list vs. filterable combobox/listbox):**
   - **Risk:** Breaking existing keyboard behavior (`ArrowDown`/`ArrowUp`/`Home`/`End`/`Delete`/`Escape`) or trapping `Tab` / leaking global shortcuts into the filter `<input>`.
   - **Mitigation:** Keep compact (`< 8` tabs) and filterable (`>= 8` tabs) key handlers explicit and unit-tested. Never let `Delete` close a tab while the filter `<input>` has focus; use `PANE_SHORTCUTS.CLOSE_TAB` (`Alt+Minus` / `Control+Minus`) there instead. Guard `Enter`/`Escape` against IME composition (`isComposing` / `keyCode === 229`).
2. **Multi-tab Undo and route/cache invariants:**
   - **Risk:** Closing multiple tabs and then undoing could restore tabs in the wrong order, revive a closed search tab, break last-folder-tab protection, or leave stale directory listings.
   - **Mitigation:** Keep all multi-tab close/restore logic pure in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts) with dedicated unit tests in [tabSessions.test.ts](../frontend/src/pages/FileBrowser/__tests__/tabSessions.test.ts). Exclude search sessions from `ClosedPaneTabRecord.entries`. Always mark restored sessions `invalidated: true` and `unmonitoredWhileHidden: true`.
3. **Middle-path measurement performance at large tab counts (`100+` tabs):**
   - **Risk:** Using [AbbreviatedPathLabel.tsx](../frontend/src/components/FileBrowser/AbbreviatedPathLabel.tsx) directly would attach `100+` `ResizeObserver` instances and hidden measurement spans inside one popover.
   - **Mitigation:** Measure text with one shared canvas 2D context (falling back to a single hidden `<span>` when canvas is unavailable in jsdom) using the popover's single width calculation and the existing pure `abbreviatePath` function in [pathDisplay.ts](../frontend/src/utils/pathDisplay.ts).
4. **Touch virtual keyboard intrusion:**
   - **Risk:** Auto-focusing the filter `<input>` on phones/tablets opens the on-screen keyboard immediately and hides the tab list.
   - **Mitigation:** Skip auto-focusing the filter `<input>` when `useTouchControls === true`; users tap the filter field only when they want to type.
5. **Existing test and localization churn:**
   - **Impact:** [PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx) currently asserts `pane-tab-menu-header-*` and `pane-tab-menu-section-*` (`Hidden earlier`, `Visible`, `Hidden later`). All 11 locale catalogs and fingerprints must be updated together to pass CI (`validate-localization.mjs --release`).
6. **Command-palette bulk commands (`browser.closeDuplicateTabs` / `browser.closeOtherTabs`):**
   - **Trade-off:** Adding them to [browserCommands.ts](../frontend/src/config/browserCommands.ts) adds extra command strings across 11 locales and extra command-palette tests. Keep them optional or defer to a small follow-up if you want a tighter first PR.

---

## Implementation sequence

1. **Pure tab-session logic ([tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts) + [tabSessions.test.ts](../frontend/src/pages/FileBrowser/__tests__/tabSessions.test.ts)):**
   - Add `searchQuery` to `PaneTabSummary` / `TabSessionState`, `getPaneTabRootLocation`, `getPaneTabLocationKey`, `getDuplicateTabIdsToClose`, `getOtherTabIdsToClose`, `closeTabsInCollection`, and `restoreClosedTabsInCollection`.
2. **Pane runtime & workspace wiring ([useFileBrowserPane.ts](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts), [FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx), [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx)):**
   - Record `searchQuery` and canonical search root in `startLiveSearch`.
   - Wire `closeTabs`, `restoreClosedTabs`, `handleCloseDuplicatePaneTabs`, `handleCloseOtherPaneTabs`, and pluralized Undo notifications.
3. **Constants & Popover UI ([constants.ts](../frontend/src/theme/constants.ts), [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx)):**
   - Remove count header and viewport section headers.
   - Add centering on open, leading tab-type icons, hover/highlight close reveal, 3-level active/hover styling + check indicator, search-tab subtitle fix, shared single-measurer middle path abbreviation, conditional filter input (`>= 8` tabs) with match highlighting and ARIA combobox/listbox support, and conditional footer actions.
4. **Localization ([resources.ts](../frontend/src/i18n/resources.ts), [catalogs/](../frontend/src/i18n/catalogs), [fingerprints/](../frontend/src/i18n/fingerprints)):**
   - Remove obsolete keys, add new keys in all 11 locales, and run `node scripts/validate-localization.mjs --release`.
5. **Tests, visual verification, and documentation:**
   - Update and expand unit/integration tests, inspect live UI in the browser, and update user and developer documentation using the `docs-update` skill.

---

## Verification plan

### Automated tests

1. **[tabSessions.test.ts](../frontend/src/pages/FileBrowser/__tests__/tabSessions.test.ts):**
   - Duplicate detection across physical folders, archive paths, SMB vs. local connections, and non-duplication of live search tabs.
   - Keeping the selected tab when it belongs to a duplicate group; keeping the leftmost tab otherwise.
   - `getOtherTabIdsToClose` when a folder tab is selected vs. when a search tab is selected (preserving the MRU folder tab and returning `[]` when only one folder tab + one search tab exist).
   - Atomic `closeTabsInCollection` and `restoreClosedTabsInCollection` preserving exact original positions and marking restored tabs invalidated.
2. **[PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx):**
   - No static count header and no `Hidden earlier` / `Visible` / `Hidden later` sections (both fitting and overflowing, including `105` tabs where the trigger button retains `99+` and exact counts in `aria-label`/tooltip).
   - Leading icons for SMB root, local drive root, subfolder, ZIP archive, and live search tabs.
   - Mouse hover/highlight close reveal vs. always-visible touch close button; active check icon visibility when hovering another row; rapid sequential mouse close without moving the pointer.
   - Search-tab subtitle renders query + root location (never repeats `searchTitle`); deep paths abbreviate the middle while preserving connection prefix and basename.
   - Filter input absent for `<= 7` tabs and present for `>= 8` tabs; latches open if closing down from 8 to 7; multi-token case-insensitive matching; highlight spans; empty state; two-stage `Escape`; `Delete` edits text in filter mode while `Alt+Minus` (`Control+Minus` on macOS) closes highlighted tab; IME composition guard; touch mode does not auto-focus the input.
   - Footer hidden when filtering or when no bulk action applies; **Close duplicate tabs (N)** and **Close other tabs (N)** appear conditionally with exact counts and trigger their callbacks.
3. **[FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx) and [useFileBrowserPane-tabs.test.tsx](../frontend/src/pages/__tests__/useFileBrowserPane-tabs.test.tsx):**
   - End-to-end **Close duplicate tabs** and **Close other tabs** in dual-pane mode, including multi-tab Undo restoring all closed folder tabs at their former positions while never restoring closed search tabs.
   - Live search tabs display query + root location in the **All tabs** menu and do not count as duplicates.
4. **Quality gates:**
   - `node scripts/validate-localization.mjs --release`
   - Frontend Vitest suite for affected files, TypeScript check, and Biome lint.

### Visual verification (`http://localhost:3000/browse/smb/demo`)

Inspect the live **All tabs** menu across:

- Light and dark themes (and RTL check)
- Small tab count (`3` tabs: no filter input, compact flat list)
- Overflowing tab count (`9+` tabs with duplicates, matching the reported scenario: filter input shown, centered active tab, distinct icons, hover close reveal, active check cue, **Close duplicate tabs** and **Close other tabs** footer)
- Mixed tab types: SMB root, local drive (if paired), deep subfolder, ZIP archive, and live search tab
- Touch controls enabled (`useTouchControls = true`): no auto-focus keyboard popup, `44 px` always-visible close buttons

### Documentation updates (using `docs-update` skill)

- User guide: [connect-to-an-smb-share/index.md](../website/content/docs/5.0/user-guide/find-and-browse-files/connect-to-an-smb-share/index.md) (document flat **All tabs** list, filtering for 8+ tabs, hover close controls, **Close duplicate tabs**, **Close other tabs**, and multi-tab Undo).
- Developer guide: [file-browser-and-navigation-model/index.md](../website/content/docs/5.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md) (document `ClosedPaneTabRecord` batch undo, duplicate/other close invariants, and single-measurer path abbreviation).
