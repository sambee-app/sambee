# Folder Tab Bar Overflow UX Plan

## Problem and context

When a Sambee pane has more open folder tabs than fit in its horizontal width, the tab bar shows no visual indication of overflow. Users cannot tell:

- whether any tabs are hidden
- whether hidden tabs lie to the left, to the right, or on both sides
- how many tabs are hidden or open in total

### Concrete example from dual-pane usage

On a typical desktop dual-pane layout, each pane tab bar in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx) is about `786 px` wide:

- The leading **All tabs** (`⌄`) slot takes `36 px` and the trailing **New tab** (`+`) slot takes `36 px` ([constants.ts](../frontend/src/theme/constants.ts)).
- The remaining `714 px` tab strip fits `7` whole tabs at the mouse minimum width of `96 px` (`MIN_CLOSABLE_TAB_WIDTH_MOUSE_PX`).
- With `9` open tabs, `resolveTabBarLayout` renders `7` whole tabs and hides `2`:
  - When tab 9 is selected, tabs 3–9 render (`2` hidden left, `0` hidden right).
  - When tab 3 is selected, tabs 2–8 render (`1` hidden left, `1` hidden right).
- In both states, the tab bar looks identical to a pane with only `7` tabs total.

### Root cause in the current implementation

1. **Whole-tab windowed strip:** [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx) intentionally renders only whole, unclipped tabs inside `[windowStart, windowStart + visibleCount)` with `overflow: hidden`. Because no tab is clipped at either edge, there is no visual cut-off cue.
2. **Static All tabs trigger:** The leading `⌄` button renders whenever `tabs.length > 0` and keeps the exact same icon-only resting appearance whether `hiddenCount === 0` or `hiddenCount > 0`.
3. **Hidden overflow metadata:** `PaneTabBar` already computes `hiddenCount` and exposes `"All tabs (9, 2 hidden)"` in `aria-label`, `data-hidden-count`, and the hover tooltip ([resources.ts](../frontend/src/i18n/resources.ts)), but shows nothing at rest.
4. **Uniform All tabs popover:** The popover lists every tab with identical styling, without a total/hidden count header or a cue separating currently visible tabs from hidden tabs.

### Sambee design constraints

Any solution must satisfy these existing product contracts:

- **Narrow dual panes:** Dual-pane desktops frequently give each pane only `600–790 px`. Permanent extra chrome reduces visible tab count even when no overflow exists.
- **Two visible tab bars:** Left and right panes display tab bars side by side. High-contrast or heavy badges create visual noise.
- **Non-focusable bar controls:** Tab bar buttons use `tabIndex={-1}`, prevent mouse focus, and restore focus to the file list so <kbd>Tab</kbd> stays reserved for switching panes and <kbd>Left</kbd> / <kbd>Right</kbd> switch tabs ([file-browser-and-navigation-model/index.md](../website/content/docs/5.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md)).
- **Touch controls and RTL:** Touch mode requires `44 px` tap targets (`useTouchControls = true`), and all directional cues and interactions must mirror cleanly in RTL (`theme.direction === "rtl"`).
- **Consistent backend behavior:** Folder tabs work identically across SMB shares, local drives, ZIP archives, and search tabs.

---

## Outcome and scope

Improve tab overflow visibility and navigation while preserving Sambee's whole-tab strip model and keyboard focus contract:

1. **Leading All tabs button with hidden-count pill (`+2 ⌄`):**
   - Keep the button icon-only (`⌄`) when all tabs fit (`hiddenCount === 0`).
   - Show `+{hiddenCount}` (for example, `+2`) beside `⌄` inside a subtle tinted pill when tabs overflow (`hiddenCount > 0`).
2. **Directional overflow buttons (`‹` and `›`) with zero layout shift:**
   - Reserve `0 px` when all tabs fit (`hiddenCount === 0`).
   - When tabs overflow (`hiddenCount > 0`), render inline-start (`‹`) and inline-end (`›`) step buttons framing the tab strip.
   - Keep both directional slots reserved during overflow and disable the reached end so stepping through tabs never shifts tabs horizontally.
   - Add a subtle primary-color accent on the corresponding arrow when the selected tab is panned off-screen, plus subtle non-interactive edge fades on sides that have hidden tabs.
3. **Window panning via buttons, mouse wheel, and touch swipe:**
   - Clicking `<` / `>`, scrolling the mouse wheel or trackpad over an overflowing tab bar, or swiping horizontally on the tab strip on touch devices pans the visible tab window (`windowStart`) without changing the active tab.
   - Selecting any tab (by click, keyboard arrow, menu, create, or close) snaps the window minimally to reveal the selected tab.
4. **Upgraded All tabs popover:**
   - Add a compact non-scrolling header showing total and hidden counts (for example, `"9 tabs · 2 hidden"`).
   - Keep tabs in natural strip order (`0..N-1`) and add subtle section labels/dividers separating hidden-before, visible, and hidden-after tabs when overflowing, plus a clear left accent bar on the selected tab row.
5. **Keyboard shortcut and command palette entry:**
   - Add `Alt+Down` (`PANE_SHORTCUTS.ALL_TABS`) and a **Show All Tabs** command (`browser.allTabs`) to open the active pane's **All tabs** popover from the keyboard.

### Not in scope

- **Horizontally scrollable strip with partially clipped tabs.** Keep whole, unclipped tabs in the strip.
- **Multi-row tab wrapping.** Keep the single-row tab bar height (`38 px` mouse / `48 px` touch).
- **Tab pinning, tab groups, or drag-and-drop tab reordering.**
- **A separate text-search filter input inside the All tabs popover.**

---

## Industry research summary

Before selecting this design, we reviewed current horizontal tab-overflow implementations across file managers, browsers, editors, and UI design systems:

| Product / System | Overflow model | Directional cue | Count cue |
| --- | --- | --- | --- |
| **Windows 11 File Explorer / WinUI 3 `TabView`** | Scrollable strip | Both left/right chevron buttons appear on overflow; reached end disables (no layout shift) | None |
| **Files App / Windows Terminal** (`WinUI TabView`) | Scrollable strip; Files App supports wheel interaction; Terminal adds vertical tab switcher | `TabView` left/right overflow bumpers | None |
| **Firefox (`arrowscrollbox`)** | Scrollable strip + **List All Tabs** (`⌄`) menu | Both scroll arrows appear on overflow (reached end disables) + subtle RTL-aware edge shadows | None for tab count |
| **Google Chrome** | Aggressive tab shrinking + pinned **Tab Search** (`⌄`, `Ctrl+Shift+A` / `⌘+Shift+A`) | None by default (scrollable strip remains experimental) | None on button |
| **Vivaldi** | Shrinking or optional scroll + **Tab Button** popup | Scroll when enabled | Section counts inside popup |
| **macOS Finder & Safari** | Scrollable strip (trackpad/wheel) + **Tab Overview** | Partially clipped edge tabs | None |
| **GNOME Files (`AdwTabBar`)** | Scrollable strip + tab overview | Edge clipping | None |
| **VS Code** | Custom thin horizontal scrollbar + touch scroll + **Open Editors** | Scrollbar thumb + clipped edge tabs | None on strip |
| **IntelliJ IDEA (2026.3 New UI)** | Scroll, squeeze, or multi-row + **Show Hidden Tabs** dropdown | Scrollbar / expand chevron icon | None on trigger |
| **Visual Studio** | Single-row overflow menu; mouse wheel expands to multi-row (since 17.9) | Overflow dropdown | None |
| **Google Sheets / LibreOffice Calc** | Scrollable bottom strip + **All sheets** list (`Alt+Shift+K` in Sheets) | Scroll arrows (grouped at leading end in LibreOffice Calc, enabled/disabled by position) | None on trigger |
| **MUI Tabs / IBM Carbon** | Scrollable strip | MUI reserves both `40 px` arrow slots on overflow (hiding empty end with `opacity: 0`); Carbon collapses empty side (`display: none`) + inward edge gradient | None |
| **Fluent UI v9 / PatternFly / Ant Design** | Overflow "more" menu | Conditional menu trigger | Fluent `Overflow` and PatternFly support an optional `+N` hidden count |

### Key UX takeaways applied to Sambee

- Users need three separate answers on overflow: **state** (is anything hidden?), **direction** (left, right, or both?), and **magnitude** (how many hidden / total?).
- A hidden count (`+2`) immediately answers whether tabs are hidden; a bare total (`9`) does not without counting visible tabs.
- Reserving both directional slots during overflow (and disabling the reached end) prevents horizontal jumpiness and layout oscillation.
- Pointer targets must meet at least WCAG 2.2 `24 × 24 CSS px` on desktop and `44 px` in Sambee touch mode, without relying on hover alone.

---

## Evaluated and discarded options

This section records the alternatives considered during design review and why each was discarded.

### 1. Horizontally scrollable tab strip with partially clipped edge tabs

- **Description:** Replace windowed tab slicing with an `overflow-x: auto` strip, partially clipped edge tabs, scroll arrows, and native touch scroll (Firefox / WinUI / VS Code model).
- **Why discarded:**
  - Reverses Sambee's deliberate "zero horizontal scrolling / whole unclipped tabs only" contract documented in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx) and [file-browser-and-navigation-model/index.md](../website/content/docs/5.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md).
  - Introduces cross-browser RTL `scrollLeft` differences, ResizeObserver scroll-bound sync, and awkward hover close-button (`×`) interaction on partially clipped tabs.
  - Requires large test and documentation rewrites for little gain once `<` / `>`, mouse wheel, and touch swipe work on the windowed strip.

### 2. Interactive `<` / `>` chevrons or count pills overlaid on top of tabs

- **Description:** Float directional buttons on top of the leftmost and rightmost visible tabs using gradient scrims (similar to horizontal filter-chip carousels) so directional controls take `0 px` of layout width.
- **Why discarded:**
  - **Title occlusion:** Tab labels in [PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx) are inline-start aligned (`14 px` padding). A `28–36 px` left overlay hides the first 3–5 characters of the leftmost visible folder name.
  - **Close-button (`×`) collision:** Each tab already places its close overlay at `insetInlineEnd: 0` (`14 px` fade + `26 px` button = `40 px` mouse; `58 px` touch). A right-edge overlay directly blocks the rightmost tab's close button—including when that tab is active.
  - **Selected-tab visual break:** An overlay cuts across the rounded top corners and golden active accent line (`2 px solid primary.main`) of an active tab at either edge.
  - Only **non-interactive** (`pointer-events: none`) edge fades (`10–12 px`) avoid these collisions.

### 3. Permanently reserved `<` and `>` slots (even without overflow)

- **Description:** Keep `<` and `>` buttons mounted at all times and disable them when `hiddenCount === 0`.
- **Why discarded:** Wastes `48 px` on desktop (`88 px` on touch) during normal 1–7 tab browsing on narrow dual panes, shrinking tab titles unnecessarily and adding clutter to both panes at once.

### 4. Per-side conditional `<` / `>` slots (collapsing the empty side)

- **Description:** Render `<` only when `hiddenBefore > 0` and `>` only when `hiddenAfter > 0` (`display: none` on the empty side, like IBM Carbon `Tabs`).
- **Why discarded:** Causes all visible tabs to jump horizontally when stepping away from or back to either end (for example, moving from `2 left / 0 right` to `1 left / 1 right`), can shift a tab out from under the pointer during repeated clicks, and can change visible tab capacity by ±1 mid-step.

### 5. Grouped `[ ‹ | +2 ⌄ | › ]` stepper cluster on the left

- **Description:** Combine `<`, `+2 ⌄`, and `>` into one segmented control at the leading end of the tab bar (inspired by LibreOffice Calc's grouped sheet buttons).
- **Why discarded:** Placing `>` on the left edge weakens spatial correspondence with tabs hidden off the right edge. Split `<` (left) and `>` (right) buttons sit directly adjacent to the hidden tabs they reveal.

### 6. Per-side numeric counts on the directional buttons (`‹ 2` / `1 ›` or stacked `‹` over `2`)

- **Description:** Display per-side hidden counts directly on the left and right arrows—either side-by-side (`‹ 2`, `1 ›`) or vertically stacked (`‹` above `10 px` numeral `2`).
- **Why discarded:**
  - Side-by-side pills need `~68–76 px` total, increasing horizontal width pressure on narrow dual panes.
  - Vertically stacked `10 px` numerals inside a `34 px` rail are hard to read on standard-DPI displays.
  - Showing `+N` on the leading **All tabs** button plus clean `<` / `>` icons (with per-side hidden counts in their tooltips and aria labels) keeps the bar crisp, legible, and compact.

### 7. Showing total count (`9 ⌄`) instead of hidden count (`+2 ⌄`) on the All tabs button

- **Description:** Render the total open tab count on the leading `⌄` button.
- **Why discarded:** A bare total (`9`) does not immediately show whether any tabs are hidden; users must count the visible tabs to know. `+2` answers both "is there overflow?" and "how many tabs are hidden?" in one glance, while the total count remains visible in the tooltip and popover header.

### 8. Edge fades + `+N ⌄` pill only (no `<` / `>` buttons)

- **Description:** Show `+2 ⌄` and non-interactive edge fades without clickable directional buttons.
- **Why discarded:** Passive fades are not clickable, are easier to miss on low-contrast monitors, and force mouse users either to use the wheel or open the popover to inspect adjacent off-screen tabs.

### 9. Switching the active tab on `<` / `>` click, wheel, or swipe

- **Description:** Call `selectAdjacentTab` instead of panning `windowStart`.
- **Why discarded:** Stepping past 3–4 tabs would trigger 3–4 folder listings, update the URL/history repeatedly, and disrupt the user's current working directory. In addition, `getAdjacentTabId` in [tabSessions.ts](../frontend/src/pages/FileBrowser/tabSessions.ts) wraps around, whereas bounded panning lets `<` and `>` disable cleanly at the first and last tab.

### 10. CSS Overflow Module Level 5 (`::scroll-button()` and `@container scroll-state(scrollable: …)`)

- **Description:** Rely on browser-generated CSS scroll buttons and scroll-state container queries.
- **Why discarded:** As of 2026, browser support is limited to Chromium/Edge (`135+` / `133+`) and absent in Firefox and Safari. These features also require a scrollable container and do not supply hidden-tab counts.

### 11. Alternative shortcuts (`Ctrl+Shift+A` or `Control+Down`) for All Tabs

- **Description:** Bind All Tabs to Chrome's `Ctrl+Shift+A` or use `macControlForAlt` (`Control+Down` on macOS).
- **Why discarded:** Chrome intercepts `Ctrl+Shift+A` for browser Tab Search before the web page receives it. macOS intercepts `Control+Down` for Mission Control / Application Windows. Using `Alt+Down` (with `Option+Down` on macOS, without `macControlForAlt`) avoids both conflicts and matches Sambee's `Ctrl+Down` (connection dropdown) and `Alt++` / `Alt+-` (tab create/close) conventions.

---

## Design and implementation plan

### 1. Constants and geometry ([constants.ts](../frontend/src/theme/constants.ts))

Extend `PANE_TAB_BAR` with centralized constants (no magic numbers):

- **Overflow All tabs pill:**
  - `MENU_OVERFLOW_MIN_WIDTH_MOUSE_PX: 52` (approx. `+24 px` over the `28 px` icon-only button; fits `+1` through `+99`, with a small width step for `3+` digits)
  - `MENU_OVERFLOW_MIN_WIDTH_TOUCH_PX: 64`
  - `MENU_OVERFLOW_COUNT_FONT_SIZE_REM: "0.75rem"`
  - `MENU_OVERFLOW_GAP_PX: 2`
- **Directional step buttons (`‹` and `›`):**
  - `STEP_BUTTON_WIDTH_MOUSE_PX: 24` (`24 × 34 px` target; meets WCAG 2.2 `24 × 24 px`)
  - `STEP_BUTTON_WIDTH_TOUCH_PX: 44` (`44 × 44 px` target)
  - `STEP_ICON_FONT_SIZE_PX: 18`
- **Directional edge fade:**
  - `STRIP_OVERFLOW_FADE_WIDTH_PX: 12`
- **Wheel and touch swipe thresholds:**
  - `WHEEL_STEP_THRESHOLD_PX: 48`
  - `WHEEL_IDLE_RESET_MS: 200`
  - `TOUCH_SWIPE_LOCK_PX: 12`
  - `TOUCH_SWIPE_AXIS_RATIO: 1.25`
  - `TOUCH_SWIPE_STEP_PX: 48`

### 2. Layout solver and anti-oscillation math ([PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx))

Update `TabBarLayoutInput` and `TabBarLayout` in `resolveTabBarLayout`:

- **Inputs:** Add `overflowLeadingControlsWidthPx`, `stepButtonWidthPx`, and `minStripWidthForStepButtonsPx` (equal to `minTabWidthPx`).
- **Outputs:** Add:
  - `isOverflowing: boolean`
  - `showStepButtons: boolean`
  - `hiddenBefore: number` (`windowStart`)
  - `hiddenAfter: number` (`tabCount - (windowStart + visibleCount)`)
- **Two-phase resolution (guarantees zero oscillation):**
  1. Compute `baseAvailable = Math.max(0, barWidth - leadingControlsWidthPx - trailingControlsWidthPx)` and `baseCapacity = Math.max(1, Math.floor(baseAvailable / minTabWidthPx))`.
  2. If `tabCount <= baseCapacity` (or `tabCount <= 1` or `barWidth <= 0`): return non-overflow layout (`isOverflowing: false`, `showStepButtons: false`, `hiddenCount: 0`, `hiddenBefore: 0`, `hiddenAfter: 0`, `windowStart: 0`).
  3. Otherwise (`tabCount > baseCapacity`): enter overflow mode.
     - Check whether reserving both step buttons (`2 * stepButtonWidthPx`) alongside `overflowLeadingControlsWidthPx` and `trailingControlsWidthPx` still leaves at least `minTabWidthPx` for one whole tab.
     - If yes: `showStepButtons = true`, `availableStripWidthPx = barWidth - overflowLeadingControlsWidthPx - trailingControlsWidthPx - 2 * stepButtonWidthPx`.
     - If no (very narrow touch screens below ~`310 px`): `showStepButtons = false`, `availableStripWidthPx = Math.max(0, barWidth - overflowLeadingControlsWidthPx - trailingControlsWidthPx)` (users still have `+N ⌄` and horizontal touch swipe).
     - Compute `capacity = Math.max(1, Math.floor(availableStripWidthPx / minTabWidthPx))` and `visibleCount = Math.min(tabCount - 1, capacity)`.
     - Because `overflowCapacity <= baseCapacity < tabCount`, `hiddenCount >= 1` always holds in the overflow branch. Adding overflow chrome can never cause an oscillation loop.
  4. **Window clamping and active-tab reveal policy:**
     - Separate automatic reveal from manual panning:
       - Pass `keepSelectedVisible: boolean` (or track `lastSelectedTabIdRef` + `lastTabRevealTokenRef` + `lastTabCountRef` in `PaneTabBar`).
       - When `selectedTabId`, `tabRevealToken`, or `tabs.length` changes, snap `windowStart` minimally so `selectedIndex` sits inside `[windowStart, windowStart + visibleCount)`.
       - When the user explicitly pans via `<` / `>`, wheel, or touch swipe, clamp `windowStart` within `[0, tabCount - visibleCount]` without forcing `selectedIndex` back into view.
       - On bar resize, keep `windowStart` clamped cleanly within `[0, tabCount - visibleCount]`.

**Concrete `786 px` mouse example with this math:**

- `1–7` tabs: `baseAvailable = 714 px`, `baseCapacity = 7`. `0 px` overflow chrome; all `1–7` tabs render unchanged.
- `8` tabs: enters overflow (`8 > 7`). Chrome = `60 px` (`+2 ⌄` slot) + `48 px` (`‹` + `›`) + `36 px` (`+`) = `144 px`. Remaining strip = `642 px` -> `floor(642 / 96) = 6` whole visible tabs, `hiddenCount = 2` (`+2 ⌄`).
- Stepping `<` / `>` moves `windowStart` between `0`, `1`, and `2` while keeping `6` tabs, `642 px` strip width, `+2 ⌄`, `<`, and `>` in exact fixed positions (`0 px` layout shift).
- Closing 1 tab (back to `7`): `7 <= baseCapacity (7)` -> cleanly exits overflow mode in one step.

### 3. Visual structure of bar controls ([PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx))

Render in DOM / flex order:

1. **Leading All tabs button (`data-testid="pane-tab-all-tabs-${paneId}"`):**
   - Always rendered when `tabs.length > 0`.
   - When `layout.hiddenCount > 0`: renders `<Box component="span" data-testid="pane-tab-hidden-count-${paneId}">+{layout.hiddenCount}</Box>` next to `KeyboardArrowDownIcon`, with a subtle tinted pill background (`alpha(theme.palette.text.primary, isDark ? 0.09 : 0.06)`), `fontVariantNumeric: "tabular-nums"`, and `fontWeight: 600`.
   - Tooltip combines `allTabsLabel` with the `PANE_SHORTCUTS.ALL_TABS` shortcut via `withShortcut`.
2. **Inline-start step button (`data-testid="pane-tab-step-start-${paneId}"`):**
   - Rendered when `layout.showStepButtons` is true.
   - Displays `ChevronLeftIcon` in LTR and `ChevronRightIcon` in RTL.
   - Disabled when `disabled || layout.hiddenBefore === 0`; visually muted (`opacity: 0.3`) when at boundary.
   - Shows a subtle primary-color icon/indicator when `selectedIndex < layout.windowStart` (selected tab is hidden on the start side).
   - Tooltip and `aria-label`: localized string including `layout.hiddenBefore` (or boundary label when `0`).
   - Clicking shifts `windowStart` by `-1` (`Math.max(0, windowStart - 1)`), keeping `tabIndex={-1}` and calling `preventMouseFocus`.
3. **Tab strip wrapper (`position: relative`, `flex: "1 1 auto"`):**
   - Contains `pane-tab-strip-${paneId}` with the visible whole tabs.
   - Renders two optional `pointer-events: none` edge gradient overlays (`width: 12 px`, `zIndex: 3`) pinned to `insetInlineStart: 0` (only when `layout.hiddenBefore > 0`) and `insetInlineEnd: 0` (only when `layout.hiddenAfter > 0`), fading from `colors.trackBg` to `transparent`.
4. **Inline-end step button (`data-testid="pane-tab-step-end-${paneId}"`):**
   - Mirrors the start button (`ChevronRightIcon` in LTR, `ChevronLeftIcon` in RTL), disabled when `disabled || layout.hiddenAfter === 0`, primary accent when `selectedIndex >= layout.windowStart + layout.visibleCount`, clicking shifts `windowStart` by `+1`.
5. **Trailing New tab button (`data-testid="pane-tab-add-${paneId}"`):**
   - Unchanged.

### 4. Mouse wheel and horizontal touch swipe ([PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx))

- **Mouse wheel (`useEffect` on `barRef`):**
  - Active only when `layout.hiddenCount > 0 && !disabled`.
  - Registers `{ passive: false }` `wheel` listener.
  - Ignores `event.ctrlKey` (browser zoom).
  - Selects dominant delta axis (`|deltaX| > |deltaY| ? deltaX : deltaY`), applies RTL sign inversion (`isRtl ? -raw : raw`), normalizes `DOM_DELTA_LINE` (`* 48`) and `DOM_DELTA_PAGE` (`* 48 * visibleCount`), accumulates in `wheelDeltaRef`, clears accumulator after `WHEEL_IDLE_RESET_MS`, and steps `windowStart` by `Math.trunc(accum / WHEEL_STEP_THRESHOLD_PX)` while retaining the remainder.
  - Calls `event.preventDefault()` so scrolling over an overflowing tab bar does not scroll the file list or trigger browser back/forward navigation.
- **Horizontal touch swipe (`onPointerDown` / `onPointerMove` / `onPointerUp` / `onPointerCancel` on the strip container):**
  - Applies `touchAction: layout.hiddenCount > 0 ? "pan-y" : undefined` to the tab strip.
  - Tracks only `event.pointerType === "touch"` when `layout.hiddenCount > 0 && !disabled`.
  - Locks horizontally for a swipe started anywhere on the tab strip once `|dx| > TOUCH_SWIPE_LOCK_PX` and `|dx| > |dy| * TOUCH_SWIPE_AXIS_RATIO`.
  - Dragging left (`dx < 0` in LTR) increases `windowStart` (reveals later tabs); dragging right (`dx > 0` in LTR) decreases `windowStart` (reveals earlier tabs). Mirrors sign in RTL.
  - Steps `windowStart` by `1` per `TOUCH_SWIPE_STEP_PX` crossed, updating the anchor X smoothly so one continuous swipe can step multiple tabs cleanly.
  - Sets a short-lived `suppressNextClickRef` flag (cleared on the next capture-phase `click` or microtask/timeout) whenever a swipe engaged, preventing accidental tab selection or tab close on finger lift.

### 5. Upgraded All tabs popover ([PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx))

- **Sticky non-scrolling header** above the scrollable `role="list"` box:
  - Uses subtle `borderBottom: 1px solid divider`, compact vertical padding, muted `caption` typography, and `data-testid="pane-tab-menu-header-${paneId}"`.
  - Shows `"{{total}} tabs · {{hidden}} hidden"` when `layout.hiddenCount > 0`, or singular/plural `"{{total}} tab"` / `"{{total}} tabs"` when `layout.hiddenCount === 0`.
- **Visible vs. hidden section headers inside the list (only when `layout.hiddenCount > 0`):**
  - Tabs remain in exact index order `0..tabs.length - 1`.
  - Render compact, non-focusable (`role="presentation"`, uppercase or muted `0.6875rem` caption with subtle top divider) section headers before:
    - index `0` when `layout.hiddenBefore > 0` (`"Hidden earlier"` / `"Hidden before"`)
    - index `layout.windowStart` (`"Visible"`)
    - index `layout.windowStart + layout.visibleCount` when `layout.hiddenAfter > 0` (`"Hidden later"` / `"Hidden after"`)
  - Because `handleMenuKeyDown` iterates over `tabs` via `menuSelectRefs`, keyboard traversal (`ArrowDown`, `ArrowUp`, `Home`, `End`, `Delete`, `Escape`) skips section headers automatically with zero changes to index mapping.
- **Selected-row indicator:**
  - Add a `3 px` inline-start accent bar (`theme.palette.primary.main`) on the row where `tab.id === selectedTabId`, keeping selected state distinct from hover/keyboard focus (`action.selected`).

### 6. Keyboard shortcut, command palette, and pane wiring

- **[keyboardShortcuts.ts](../frontend/src/config/keyboardShortcuts.ts):**
  - Add `PANE_SHORTCUTS.ALL_TABS`:
    - `id: "all-pane-tabs"`
    - `keys: "ArrowDown"`
    - `alt: true`
    - `helpGroup: "panes"`
    - `description`: `translate("fileBrowser.shortcuts.allTabs")`
- **[browserCommands.ts](../frontend/src/config/browserCommands.ts):**
  - Add `canOpenAllTabs?: boolean` and `openAllTabs?: () => void` to `BrowserCommandContext`.
  - Register `browser.allTabs` (**Show All Tabs**, category `panes`, `defaultShortcutIds: ["all-pane-tabs"]`, `shortcutLabel: () => formatShortcut(PANE_SHORTCUTS.ALL_TABS)`, `selectionFocusTarget: "none"`).
- **[FileBrowserPane.tsx](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx) and [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx):**
  - Pass an incrementing `openAllTabsToken` prop (or ref callback) into `PaneTabBar` so `PaneTabBar` opens its popover anchored to its leading `All tabs` button ref (`allTabsButtonRef`), focusing the selected tab row cleanly.
  - Handle `matchesKeyboardShortcut(nativeEvent, PANE_SHORTCUTS.ALL_TABS)` in `FileBrowserPane`'s list `onKeyDown` handler (matching `NEW_TAB` / `CLOSE_TAB` / `PREVIOUS_TAB` / `NEXT_TAB`).
  - Wire `openAllTabs` in `FileBrowser.tsx` for the active pane (`left` or `right`) so both `Alt+Down` and `Ctrl+P` -> **Show All Tabs** open the active pane's popover.

### 7. Localization ([resources.ts](../frontend/src/i18n/resources.ts) and catalogs)

Add localized strings (using RTL-neutral wording such as "earlier"/"later" rather than hardcoded "left"/"right"):

- `fileBrowser.tabs.stepEarlierAriaLabel` — e.g. `"Show earlier tabs ({{count}} hidden)"`
- `fileBrowser.tabs.stepEarlierAtStartAriaLabel` — e.g. `"No earlier tabs hidden"`
- `fileBrowser.tabs.stepLaterAriaLabel` — e.g. `"Show later tabs ({{count}} hidden)"`
- `fileBrowser.tabs.stepLaterAtEndAriaLabel` — e.g. `"No later tabs hidden"`
- `fileBrowser.tabs.menuHeaderCount` / `menuHeaderCount_one` — `"{{total}} tab"` / `"{{total}} tabs"`
- `fileBrowser.tabs.menuHeaderOverflow` — `"{{total}} tabs · {{hidden}} hidden"`
- `fileBrowser.tabs.menuSectionHiddenBefore` — `"Hidden earlier"`
- `fileBrowser.tabs.menuSectionVisible` — `"Visible"`
- `fileBrowser.tabs.menuSectionHiddenAfter` — `"Hidden later"`
- `fileBrowser.shortcuts.allTabs` — `"Show all tabs in active pane"`
- `fileBrowser.commands.items.allTabs.title` — `"Show All Tabs"`

Update all 11 locale catalogs in [catalogs/](../frontend/src/i18n/catalogs) and their [fingerprints/](../frontend/src/i18n/fingerprints), then validate with:

```bash
node scripts/validate-localization.mjs --release
```

---

## Risks, complexity, and edge cases

1. **Visible tab capacity drops by 1 when overflow begins on `786 px` panes:**
   - `1–7` tabs continue to fit with `0 px` extra chrome.
   - At `8+` tabs, the `+N ⌄` pill (`~+24 px`) and both `24 px` directional buttons (`48 px`) leave `642 px`, fitting `6` whole tabs instead of `7`. This is an expected, deliberate trade-off for clear overflow feedback and zero layout shift.
2. **Touch swipe vs. OS edge gestures and click suppression:**
   - Swipes starting from the physical screen edge remain reserved by mobile browsers/OSes for browser Back navigation.
   - Click suppression after a swipe must be scoped strictly to gestures that actually crossed `TOUCH_SWIPE_LOCK_PX` and reset cleanly on `pointercancel` so normal taps never drop.
3. **Off-screen active tab orientation:**
   - Because panning does not change the active tab, the active tab can move temporarily off-screen. Highlighting the arrow pointing toward the active tab and snapping back on any tab selection or keyboard tab switch keeps orientation clear.
4. **Multi-digit `+N` width transitions (`+9` -> `+10` -> `+100`):**
   - Budget the overflow pill width cleanly for 1–2 digits (most common: `1–99` hidden tabs) and expand deterministically for 3+ digits so stepping never shifts width.
5. **Existing test expectation update:**
   - [PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx) currently asserts that the overflowing **All tabs** button has empty text content and matches the resting background of the `+` button. Update those assertions to validate the new `+N` pill and non-overflowing parity.
6. **Release localization CI gate:**
   - Missing keys or stale fingerprints in any of the 11 locale catalogs fail CI (`validate-localization.mjs --release`).

---

## Verification and documentation plan

### Automated tests

1. **[PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx):**
   - Non-overflowing bar renders no `+N` label and no `<` / `>` buttons.
   - Overflowing bar renders `+N` on **All tabs** and both `<` / `>` buttons.
   - Clicking `<` / `>` pans `windowStart` without calling `onSelectTab`, disables the reached end button, keeps strip width constant (zero layout shift), and highlights the arrow pointing toward an off-screen selected tab.
   - Selecting a tab or incrementing `tabRevealToken` snaps `windowStart` back to keep the selected tab visible.
   - Mouse wheel (`deltaY` and `deltaX`, fractional accumulation, RTL mirroring, `ctrlKey` zoom pass-through, no-op when not overflowing).
   - Touch swipe (`pointerType: "touch"` horizontal lock, vertical pass-through, click suppression after swipe, RTL mirroring, narrow-screen fallback when touch arrows do not fit alongside one tab).
   - Upgraded popover: header counts (overflowing and non-overflowing), visible vs. hidden section labels, selected-row indicator, and full keyboard navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`, `Delete`, `Escape`).
2. **[FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx) and [keyboardShortcuts.test.ts](../frontend/src/config/__tests__/keyboardShortcuts.test.ts):**
   - `Alt+Down` opens the active pane's **All tabs** popover and restores file-list focus on `Escape`.
   - `browser.allTabs` runs from command search (`Ctrl+P`) and opens the active pane's popover.
3. **Localization and lint/typecheck checks:**
   - `node scripts/validate-localization.mjs --release`
   - Frontend Vitest suite for affected files and TypeScript/Biome checks.

### Visual verification

Inspect `http://localhost:3000/browse/smb/demo` in the integrated browser across:

- Light and dark themes
- Dual-pane and single-pane layouts
- Overflow states: hidden-left only, hidden-both-sides, hidden-right only, and active tab panned off-screen
- Touch controls enabled (`useTouchControls = true`)
- Popover layout with 1 tab, several non-overflowing tabs, and 10+ overflowing tabs

### Documentation updates (following `docs-update` skill)

- User guide:
  - Folder tabs behavior in [connect-to-an-smb-share/index.md](../website/content/docs/3.0/user-guide/find-and-browse-files/connect-to-an-smb-share/index.md) (or current version override per `docs-update`)
  - Keyboard shortcuts table in [keyboard-navigation-and-shortcuts/index.md](../website/content/docs/5.0/user-guide/find-and-browse-files/keyboard-navigation-and-shortcuts/index.md)
- Developer guide:
  - Tab bar architecture notes in [file-browser-and-navigation-model/index.md](../website/content/docs/5.0/developer-guide/frontend-architecture/file-browser-and-navigation-model/index.md)
  - Shortcut/command notes in [keyboard-shortcuts-and-command-model/index.md](../website/content/docs/4.0/developer-guide/frontend-architecture/keyboard-shortcuts-and-command-model/index.md) (if needed for latest version)
