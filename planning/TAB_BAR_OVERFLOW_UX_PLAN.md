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
   - Show `+{hiddenCount}` for `1–99` hidden tabs (for example, `+2`) and `99+` for `100+` hidden tabs beside `⌄` inside a subtle tinted pill of fixed width when tabs overflow (`hiddenCount > 0`). Keep the exact hidden and total counts in the tooltip, `aria-label`, `data-hidden-count`, and popover header.
2. **Directional overflow buttons (`‹` and `›`) with zero layout shift:**
   - Reserve `0 px` when all tabs fit (`hiddenCount === 0`).
   - When tabs overflow (`hiddenCount > 0`), render inline-start (`‹`) and inline-end (`›`) step buttons framing the tab strip.
   - Keep both directional slots reserved during overflow and disable the reached end so stepping through tabs never shifts tabs horizontally.
   - Add a subtle primary-color accent on the corresponding arrow when the selected tab is panned off-screen, plus subtle non-interactive edge fades on sides that have hidden tabs.
3. **Window panning via buttons, mouse wheel, and touch swipe:**
   - Keep automatic reveal of the selected tab as the default mode (including on initial measurement and pane resize).
   - Enter manual pan mode only when the user clicks `<` / `>`, scrolls the mouse wheel or trackpad over an overflowing tab bar, or swipes horizontally on the tab strip on touch devices—panning `windowStart` without changing the active tab.
   - Exit manual pan mode and reveal the selected tab on any tab selection change, explicit reveal (`tabRevealToken`), or exit from overflow (`hiddenCount === 0`).
4. **Upgraded All tabs popover:**
   - Add a compact non-scrolling header showing total and hidden counts (for example, `"9 tabs · 2 hidden"`).
   - Keep tabs in natural strip order (`0..N-1`) and add subtle section labels/dividers separating hidden-before, visible, and hidden-after tabs when overflowing, plus a clear left accent bar on the selected tab row.
5. **Keyboard shortcut, command palette entry, and shortcut help:**
   - Add `Alt+Down` (`PANE_SHORTCUTS.ALL_TABS`), a **Show All Tabs** command (`browser.allTabs`), and an explicit entry in `helpShortcuts` so `Alt+Down` appears in the in-app keyboard shortcuts help dialog.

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

- **Overflow All tabs pill (single fixed width, independent of layout output):**
  - `MENU_OVERFLOW_WIDTH_MOUSE_PX: 56` (`64 px` slot including `4 px` start/end margins; fits `+1` through `+99` and `99+` with zero width change)
  - `MENU_OVERFLOW_WIDTH_TOUCH_PX: 68` (`72 px` slot including `2 px` start/end margins)
  - `MENU_OVERFLOW_COUNT_CAP: 99` (display `+{hiddenCount}` up to `99`, and `99+` for `>= 100`)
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

- **Inputs:** Add `overflowLeadingControlsWidthPx` (constant per input mode, never derived from a previous `hiddenCount`), `stepButtonWidthPx`, and `keepSelectedVisible: boolean`.
- **Outputs:** Add:
  - `isOverflowing: boolean`
  - `showStepButtons: boolean`
  - `hiddenBefore: number` (`windowStart`)
  - `hiddenAfter: number` (`tabCount - (windowStart + visibleCount)`)
- **Two-phase single-pass resolution (guarantees determinism and zero oscillation):**
  1. Compute `baseAvailable = Math.max(0, barWidth - leadingControlsWidthPx - trailingControlsWidthPx)` and `baseCapacity = Math.max(1, Math.floor(baseAvailable / minTabWidthPx))`.
  2. If `tabCount <= baseCapacity` (or `tabCount <= 1` or `barWidth <= 0`): return non-overflow layout (`isOverflowing: false`, `showStepButtons: false`, `hiddenCount: 0`, `hiddenBefore: 0`, `hiddenAfter: 0`, `windowStart: 0`).
  3. Otherwise (`tabCount > baseCapacity`): enter overflow mode using the fixed `overflowLeadingControlsWidthPx` constant.
     - Check whether reserving both step buttons (`2 * stepButtonWidthPx`) alongside `overflowLeadingControlsWidthPx` and `trailingControlsWidthPx` still leaves at least `minTabWidthPx` for one whole tab.
     - If yes: `showStepButtons = true`, `availableStripWidthPx = barWidth - overflowLeadingControlsWidthPx - trailingControlsWidthPx - 2 * stepButtonWidthPx`.
     - If no (very narrow touch screens below ~`316 px`): `showStepButtons = false`, `availableStripWidthPx = Math.max(0, barWidth - overflowLeadingControlsWidthPx - trailingControlsWidthPx)` (users still have the `+N ⌄` pill and horizontal touch swipe).
     - Compute `capacity = Math.max(1, Math.floor(availableStripWidthPx / minTabWidthPx))` and `visibleCount = Math.min(tabCount - 1, capacity)`.
     - Because `overflowLeadingControlsWidthPx` is fixed (enabled by capping the pill label at `99+`) and `overflowCapacity <= baseCapacity < tabCount`, the result is uniquely determined in one pass—eliminating both oscillation and multi-solution fixed points (for example, `720 px` with `105` tabs deterministically computes `572 px` strip -> `5` visible tabs -> `100` hidden tabs -> badge `99+`, exact counts in tooltip/aria/popover).
  4. **Window reveal vs. manual pan state machine:**
     - Maintain `isManuallyPanned` (boolean, default `false`) in `PaneTabBar`.
     - **Automatic reveal mode (`isManuallyPanned === false`, default):** Pass `keepSelectedVisible: true` to `resolveTabBarLayout`. Initial measurement (`barWidth: 0 -> N`), pane resizing, layout switches, and tab count changes all clamp `windowStart` and snap minimally so `selectedIndex` stays inside `[windowStart, windowStart + visibleCount)`. This preserves existing resize test expectations (for example, mounting with `selectedTabId: "t4"` and then measuring `320 px` keeps `t4` visible).
     - **Enter manual pan mode (`isManuallyPanned = true`):** Only when the user explicitly pans via `<` / `>`, mouse wheel, or horizontal touch swipe. While `isManuallyPanned === true`, pass `keepSelectedVisible: false` so `resolveTabBarLayout` clamps `windowStart` into `[0, maxWindowStart]` without snapping back to `selectedIndex`.
     - **Leave manual pan mode (`isManuallyPanned = false`):** Immediately whenever `selectedTabId` changes, `tabRevealToken` changes, or overflow ends (`hiddenCount === 0`).

**Concrete `786 px` mouse example with this math:**

- `1–7` tabs: `baseAvailable = 714 px`, `baseCapacity = 7`. `0 px` overflow chrome; all `1–7` tabs render unchanged and `+` stays right next to the last tab.
- `8` tabs: enters overflow (`8 > 7`). Chrome = `64 px` (`+2 ⌄` slot) + `48 px` (`‹` + `›`) + `36 px` (`+`) = `148 px`. Remaining strip = `638 px` -> `floor(638 / 96) = 6` whole visible tabs, `hiddenCount = 2` (`+2 ⌄`).
- Stepping `<` / `>` moves `windowStart` between `0`, `1`, and `2` while keeping `6` tabs, `638 px` strip width, `+2 ⌄`, `<`, and `>` in exact fixed positions (`0 px` layout shift).
- Closing 1 tab (back to `7`): `7 <= baseCapacity (7)` -> cleanly exits overflow mode in one step and resets `isManuallyPanned` to `false`.

### 3. Visual structure of bar controls ([PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx))

Render in DOM / flex order:

1. **Leading All tabs button (`data-testid="pane-tab-all-tabs-${paneId}"`):**
   - Always rendered when `tabs.length > 0`.
   - When `layout.hiddenCount > 0`: renders `<Box component="span" data-testid="pane-tab-hidden-count-${paneId}">{layout.hiddenCount > PANE_TAB_BAR.MENU_OVERFLOW_COUNT_CAP ? "99+" : `+${layout.hiddenCount}`}</Box>` next to `KeyboardArrowDownIcon`, with a fixed pill width (`MENU_OVERFLOW_WIDTH_MOUSE_PX` / `MENU_OVERFLOW_WIDTH_TOUCH_PX`), a subtle tinted background (`alpha(theme.palette.text.primary, isDark ? 0.09 : 0.06)`), `fontVariantNumeric: "tabular-nums"`, and `fontWeight: 600`.
   - Tooltip, `aria-label`, and `data-hidden-count` always carry the exact uncapped numbers (`"All tabs (105, 100 hidden)"`) plus the `PANE_SHORTCUTS.ALL_TABS` shortcut via `withShortcut`.
2. **Inline-start step button (`data-testid="pane-tab-step-start-${paneId}"`):**
   - Rendered when `layout.showStepButtons` is true.
   - Displays `ChevronLeftIcon` in LTR and `ChevronRightIcon` in RTL.
   - Disabled when `disabled || layout.hiddenBefore === 0`; visually muted (`opacity: 0.3`) when at boundary.
   - Shows a subtle primary-color icon/indicator when `selectedIndex < layout.windowStart` (selected tab is hidden on the start side).
   - Tooltip and `aria-label`: localized string including `layout.hiddenBefore` (or boundary label when `0`).
   - Clicking sets `isManuallyPanned = true` and shifts `windowStart` by `-1` (`Math.max(0, windowStart - 1)`), keeping `tabIndex={-1}` and calling `preventMouseFocus`.
3. **Tab strip wrapper (`position: relative`, `flex: layout.hiddenCount > 0 ? "1 1 auto" : "0 1 auto"`, `minWidth: 0`):**
   - Grows to fill the space between `<` and `>` **only when `layout.hiddenCount > 0`**. When all tabs fit (`layout.hiddenCount === 0`), the wrapper stays `flex: "0 1 auto"` so the trailing `+` button remains immediately adjacent to the last tab (matching current behavior).
   - Contains `pane-tab-strip-${paneId}` (also `flex: layout.hiddenCount > 0 ? "1 1 auto" : "0 1 auto"` inside the wrapper) with the visible whole tabs.
   - Renders two optional `pointer-events: none` edge gradient overlays (`width: 12 px`, `zIndex: 3`) pinned to `insetInlineStart: 0` (only when `layout.hiddenBefore > 0`) and `insetInlineEnd: 0` (only when `layout.hiddenAfter > 0`), fading from `colors.trackBg` to `transparent`.
4. **Inline-end step button (`data-testid="pane-tab-step-end-${paneId}"`):**
   - Mirrors the start button (`ChevronRightIcon` in LTR, `ChevronLeftIcon` in RTL), disabled when `disabled || layout.hiddenAfter === 0`, primary accent when `selectedIndex >= layout.windowStart + layout.visibleCount`, clicking sets `isManuallyPanned = true` and shifts `windowStart` by `+1`.
5. **Trailing New tab button (`data-testid="pane-tab-add-${paneId}"`):**
   - Unchanged.

### 4. Mouse wheel and horizontal touch swipe ([PaneTabBar.tsx](../frontend/src/components/FileBrowser/PaneTabBar.tsx))

- **Mouse wheel (`useEffect` on `barRef`):**
  - Active only when `layout.hiddenCount > 0 && !disabled`.
  - Registers `{ passive: false }` `wheel` listener.
  - Ignores `event.ctrlKey` (browser zoom).
  - Selects dominant delta axis (`|deltaX| > |deltaY| ? deltaX : deltaY`), applies RTL sign inversion (`isRtl ? -raw : raw`), normalizes `DOM_DELTA_LINE` (`* 48`) and `DOM_DELTA_PAGE` (`* 48 * visibleCount`), accumulates in `wheelDeltaRef`, clears accumulator after `WHEEL_IDLE_RESET_MS`, and—when `Math.trunc(accum / WHEEL_STEP_THRESHOLD_PX) !== 0`—sets `isManuallyPanned = true` and steps `windowStart` while retaining the remainder.
  - Calls `event.preventDefault()` so scrolling over an overflowing tab bar does not scroll the file list or trigger browser back/forward navigation.
- **Horizontal touch swipe (`onPointerDown` / `onPointerMove` / `onPointerUp` / `onPointerCancel` / `onLostPointerCapture` on the persistent strip container):**
  - Applies `touchAction: layout.hiddenCount > 0 ? "pan-y pinch-zoom" : undefined` to the tab strip so vertical scrolling and pinch-zoom remain available.
  - Tracks one active touch `pointerId` (`event.pointerType === "touch"`) when `layout.hiddenCount > 0 && !disabled`. If a second touch pointer starts during tracking, cancels swipe tracking cleanly so multi-touch pinch gestures pass through undisturbed.
  - Locks horizontally once `|dx| > TOUCH_SWIPE_LOCK_PX` and `|dx| > |dy| * TOUCH_SWIPE_AXIS_RATIO`. Immediately upon horizontal lock, calls `stripEl.setPointerCapture?.(event.pointerId)` on the **strip container itself** (which stays mounted even when `windowStart` advances and unmounts the starting tab or close button). This ensures pointer moves and gesture end events still reach the strip even if the finger leaves the strip bounds after the starting tab disappears.
  - Dragging left (`dx < 0` in LTR) sets `isManuallyPanned = true` and increases `windowStart` (reveals later tabs); dragging right (`dx > 0` in LTR) sets `isManuallyPanned = true` and decreases `windowStart` (reveals earlier tabs). Mirrors sign in RTL.
  - Steps `windowStart` by `1` per `TOUCH_SWIPE_STEP_PX` crossed, updating the anchor X smoothly so one continuous swipe can step multiple tabs cleanly.
  - Releases pointer capture on `pointerup`, `pointercancel`, and `lostpointercapture`, and resets gesture tracking completely.
  - **Single-gesture click suppression:** Only if horizontal lock engaged and the gesture ended with `pointerup`, set a short-lived suppression flag for that gesture's synthetic trailing `click` in the capture phase, and clear it automatically on the first matching capture `click`, on the next `pointerdown`, on `pointercancel` / `lostpointercapture`, or on a `0 ms` timer (`setTimeout(..., 0)`). This ensures that when a swipe unmounts its starting tab (so no trailing `click` fires), the very next genuine tap is never swallowed.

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
  - Explicitly append `{ ...PANE_SHORTCUTS.ALL_TABS, handler: () => undefined }` to `helpShortcuts` in `FileBrowser.tsx` (alongside `PREVIOUS_TAB`, `NEXT_TAB`, `NEW_TAB`, and `CLOSE_TAB`). Setting `helpGroup: "panes"` alone does not add a pane-scoped shortcut to [KeyboardShortcutsHelp.tsx](../frontend/src/components/KeyboardShortcutsHelp.tsx), because `KeyboardShortcutsHelp` renders only the `shortcuts` array passed to it.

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
   - `1–7` tabs continue to fit with `0 px` extra chrome and `+` stays right next to the last tab.
   - At `8+` tabs, the fixed `+N ⌄` pill slot (`64 px`, `+28 px` over the `36 px` icon slot) and both `24 px` directional buttons (`48 px`) leave `638 px`, fitting `6` whole tabs instead of `7`. This is an expected, deliberate trade-off for clear overflow feedback and zero layout shift.
2. **Touch swipe mid-gesture unmount, pinch-zoom, and OS edge gestures:**
   - Swipes starting from the physical screen edge remain reserved by mobile browsers/OSes for browser Back navigation.
   - Because advancing `windowStart` unmounts the tab under the finger, capturing the pointer on the persistent tab strip container at horizontal lock (`setPointerCapture`) is required so gesture moves and end events are never lost.
   - Using `touch-action: pan-y pinch-zoom` and cancelling swipe tracking on secondary touch pointers preserves pinch zoom. Clearing click suppression on `pointerdown`, `pointercancel`, `lostpointercapture`, matching `click`, or a `0 ms` timer guarantees a swipe without a trailing `click` never swallows the next tap.
3. **Off-screen active tab orientation and automatic reveal on resize:**
   - Keeping automatic reveal as the default until the user actively pans ensures initial measurement and pane narrowing never hide the selected tab unexpectedly.
   - When the user manually pans the active tab off-screen, highlighting the arrow pointing toward it and leaving manual pan mode on selection or `tabRevealToken` changes keeps orientation clear.
4. **Capped `99+` bar badge prevents circular layout sizing:**
   - Deriving pill width from `hiddenCount` creates two self-consistent layouts at boundary widths (such as `720 px` with `105` tabs: `+99` with `6` tabs vs. `+100` with `5` tabs). Using one constant pill width with a `99+` cap guarantees single-pass determinism while keeping exact counts in the tooltip, `aria-label`, `data-hidden-count`, and popover header.
5. **Existing test expectation update:**
   - [PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx) currently asserts that the overflowing **All tabs** button has empty text content and matches the resting background of the `+` button. Update those assertions to validate the new `+N` pill and non-overflowing parity.
6. **Release localization CI gate:**
   - Missing keys or stale fingerprints in any of the 11 locale catalogs fail CI (`validate-localization.mjs --release`).

---

## Verification and documentation plan

### Automated tests

1. **[PaneTabBar.test.tsx](../frontend/src/components/FileBrowser/__tests__/PaneTabBar.test.tsx):**
   - Non-overflowing bar renders no `+N` label, no `<` / `>` buttons, and keeps the strip wrapper at `flex: "0 1 auto"` so `+` stays next to the last tab.
   - Overflowing bar renders `+N` (`+1`..`+99`) or `99+` (`>= 100`, verified with `105` tabs at `720 px`, exact count retained in tooltip, `aria-label`, `data-hidden-count`, and popover header) on **All tabs**, plus both `<` / `>` buttons.
   - Initial measurement (`barWidth: 0 -> N`) and pane narrowing keep the selected tab visible by default (before any user pan).
   - Clicking `<` / `>` enters manual pan mode and shifts `windowStart` without calling `onSelectTab`, disables the reached end button, keeps strip width constant (zero layout shift), and highlights the arrow pointing toward an off-screen selected tab.
   - Selecting a tab, incrementing `tabRevealToken`, or exiting overflow leaves manual pan mode and restores automatic reveal of the selected tab.
   - Mouse wheel (`deltaY` and `deltaX`, fractional accumulation, RTL mirroring, `ctrlKey` zoom pass-through, no-op when not overflowing).
   - Touch swipe (`pointerType: "touch"` horizontal lock, `touch-action: pan-y pinch-zoom`, pointer capture on the strip container, swipe that unmounts its starting tab mid-gesture followed by pointer leaving the strip and verifying the very next tap succeeds, vertical pass-through, multi-touch cancellation, RTL mirroring, and narrow-screen fallback when touch arrows do not fit alongside one tab).
   - Upgraded popover: header counts (overflowing and non-overflowing), visible vs. hidden section labels, selected-row indicator, and full keyboard navigation (`ArrowDown`, `ArrowUp`, `Home`, `End`, `Delete`, `Escape`).
2. **[FileBrowser-pane-tabs.test.tsx](../frontend/src/pages/__tests__/FileBrowser-pane-tabs.test.tsx) and [keyboardShortcuts.test.ts](../frontend/src/config/__tests__/keyboardShortcuts.test.ts):**
   - `Alt+Down` opens the active pane's **All tabs** popover and restores file-list focus on `Escape`.
   - `browser.allTabs` runs from command search (`Ctrl+P`) and opens the active pane's popover.
   - `Alt+Down` appears under **Panes** in the in-app keyboard shortcuts help dialog ([KeyboardShortcutsHelp.tsx](../frontend/src/components/KeyboardShortcutsHelp.tsx)).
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
