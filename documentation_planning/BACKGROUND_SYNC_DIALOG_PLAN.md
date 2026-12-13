# Background Sync Dialog Improvement Plan

## Goals and scope

Make it easier to find a file, understand its sync state, and take the correct action. Keep the dialog steady when the list changes. Reduce text in healthy rows without hiding information that helps the user recover their work.

Change only the web dialog, its copy, and related tests and help. Do not change sync, pairing, polling, storage policy, or the Companion protocol. Apply the same layout rules to SMB and local-drive entries wherever they use this dialog. Test each supported mode; do not imply that a backend supports a sync action it does not offer.

## What the current dialog does

| Finding | Current behavior |
| --- | --- |
| The expander ends at the File column. | [CompanionEditRow.tsx](../frontend/src/components/FileBrowser/CompanionEditRow.tsx) puts the disclosure button in the `file` grid area. Status and Actions are separate. Clicking the status or the space between File and Status does not open the details. Attention rows also have a separate **Review** button for the same details. |
| The dialog changes height when its contents change. | [CompanionStatusDialog.tsx](../frontend/src/components/FileBrowser/CompanionStatusDialog.tsx) puts search, lists, notices, and local storage in one content stack. Filtering, expanding a row, and opening **Recent** change the stack height. |
| Expanded rows give routine data too much space. | A typical healthy row repeats the state explanation, timestamp, local-copy check, app-use state, size, and general help on separate lines. Extra lines for conflicts or an adjusted local file name can be useful, but routine checks and repeated help make them harder to see. |
| The search field looks too large. | The field already uses `size="small"`. [UserManagementSettings.tsx](../frontend/src/pages/UserManagementSettings.tsx) also uses `size="small"`, but applies smaller label and input text and changes its toolbar layout at the content-width breakpoint. |
| Action layout and row layout can disagree. | The row grid uses a `40rem` container query. The dialog selects compact actions by viewport width. As a result, a narrow dialog on a wide screen can stack the row while still showing the wide action layout. |
| The section name and count can be clearer. | **Active edits** counts matching sessions and retained copies, not only files open in an app. Search also matches recent files, which can leave a zero count next to results in **Recent**. |

## Proposed design

### Stable dialog, compact search

- Keep [ResponsiveDialogShell.tsx](../frontend/src/components/Dialog/ResponsiveDialogShell.tsx). In a desktop activity view with sufficient height, give the dialog a preferred height capped by the available viewport space. Do not derive its height from the result count. Keep the connection summary and search above the scroll area and the shell footer below it. Scroll the results, including **Recent**, and keep **Local copies** after the results in that same scroll area. This prevents long cleanup reports from using all the space reserved for the list.
- On phones or when the title, summary, search, and footer leave too little room for the list, use the shell's single scrolling body. Do not put an independently scrolling list inside a scrolling dialog body. Keep the shell's focus, Escape, and confirmation behavior. Let views without an activity list, such as pairing instructions, keep their natural height.
- Use User Management's compact label and input text as the starting point. Keep the visible **Search by file name** label, the existing field behavior, and adequate input and label spacing. Make the field full width beneath the heading in a narrow container. Measure its rendered height against the current dialog rather than assuming smaller text fixes it.
- Keep the current search rules: match original and adjusted local names, search current and recent entries, and show recent matches while a query is active. Use **Current edits and retained copies** as the proposed section name. When filtering, show a localized match count with clear scope, for example **1 of 4 current files**; keep the recent count separate. Keep search visible when there are no matches. Do not change the underlying inventory, duplicate suppression, attention priority, or stable ordering.

### One disclosure control for File and Status

- On wide layouts, use one native button that spans File and Status, including the space between them. On narrow layouts, stack the file and status inside that same button. Share the column tracks with the header so status values line up. Use the same container-width rule for the toolbar, headers, row layout, and action placement.
- Keep Actions in a separate grid area. Do not put action buttons inside the disclosure or put an expand handler on the entire list item. Give the whole disclosure area a visible hover state and focus indicator. Keep the file name in the accessible name, expose the status, and use `aria-expanded` and `aria-controls` with a valid detail panel ID. Keep one disclosure tab stop per row. For attention rows, keep **Review** visible as a cue within the disclosure button, not as a second button for the same panel.
- Use the shared neutral utility styles for routine actions and the **Review** treatment. **Stop watching** keeps the working copy and stops Companion from picking up later saves; it does not delete the copy. Reserve destructive styling and confirmation behavior for actual removal or discard. On narrow layouts, put **Stop watching** and **Resume watching** in **More actions**. Do not adopt User Management's pagination, filters, or column chooser.
- Keep the existing action safety checks, busy indicators, and per-file feedback. If a poll removes an action or a resize moves it to the menu, restore focus to the available menu trigger or the disclosure. If a row is not visible, keep action feedback at dialog level.

### Less detail for healthy rows, full detail when needed

| State or condition | Detail to show |
| --- | --- |
| Sync complete and still watching | One explanation, for example: “Companion saved the latest changes to SMB. It is watching for new saves.” Follow it with one metadata group: “Status changed: 13.12.2026, 12:05 · Local copy: 478 B.” Use localized data and let the group wrap. Do not use the SMB example for a local-drive state that does not mean the same thing. |
| Stopped or retained | Explain that later saves are not watched and that the copy remains. Include reclaimable space when known and useful for a cleanup decision. If the copy was removed, do not show live app-use or copy-size details. |
| Attention or conflict | Give the reason and the next available recovery action. Keep unsynced-change warnings, conflict-copy information, and any explanation of why an action is unavailable. Do not cap expanded warning text to the healthy-row layout. |
| Adjusted name, copy safety, or app use | Keep the adjusted local file name when it differs. Show an unverified or unavailable copy when it affects safety. Show app use or its check state when it explains why the user cannot remove or recover a copy. Omit routine healthy checks from the default expanded row. |
| Last-known data | Keep the notice that the data is not current. Do not present old app-use information as current or re-enable actions until a fresh check succeeds. |

Explain what a working copy is once under **Local copies**, not in every expanded row. If storage information is unavailable, keep any explanation needed to understand the active state or recovery action with the affected row. Keep the meaning and relative prominence of all safety notices and confirmation messages.

## Implementation order and risks

1. **Row layout and actions.** Change the grid, disclosure, and action presentation together. Use the existing shared styles and touch target size. Add component tests for disclosure, independent actions, and attention rows.
2. **Dialog layout and search.** Use the shell's existing `paperSx` and `contentSx` options before changing shared code. Verify the height and scroll strategy in a browser with controlled activity data before finalizing it. This is the highest-risk part: long notices, short windows, or zoom can leave too little room for the list or make keyboard focus hard to reach. Prefer one scrolling body over sticky controls in those cases.
3. **Detail copy, counts, and help.** Update [resources.ts](../frontend/src/i18n/resources.ts) and the affected locale catalogs. Check [Edit files in desktop apps](../website/content/docs/4.0/user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/index.md) for references to **Active edits** and **Review**. Keep its recovery instructions accurate. Follow the [settings and dialog guidelines](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md) and run `node scripts/validate-localization.mjs --release` after catalog changes.

## Acceptance checks

| Area | Pass condition |
| --- | --- |
| Disclosure and actions | In a real browser, clicks on the name, status, and space between them toggle details. Clicking a sibling action or opening its menu does not toggle details. One Tab stop reaches the disclosure; Enter and Space toggle it. A screen reader announces the file, state, and expanded or collapsed status. |
| Height and scrolling | At a fixed desktop viewport with enough height, measure the dialog, search field, and footer before and after expanding a long row, opening **Recent**, and filtering from many results to one to none and back. Their positions and the dialog height stay within 1 CSS pixel. The results scroll when needed. At short heights and on phones, there is one scrolling body and the last row and cleanup controls remain reachable by keyboard and touch. |
| Density and contrast | At default zoom and with the same locale and theme, measure a shorter search field than the current one. Keep the label legible and row touch targets at least 44 × 44 CSS pixels. Healthy details contain one explanation and one metadata group without repeated help. Enabled action text reaches at least 4.5:1 contrast against the actual surface in light and dark themes, including on hover and focus. Verify a visible focus indicator. The reported light-theme yellow on the warm surface was about 1.56:1. |
| Responsive layout | Check both sides of the `40rem` container breakpoint, including a narrow dialog on a wide screen. Check a 320 CSS-pixel viewport, 200% zoom, long translations, and right-to-left layout. No horizontal scrolling, overlapping controls, or hidden critical text. Menus open from the visible trigger and return focus when closed. |
| Behavior and safety | Extend [CompanionStatusDialog.test.tsx](../frontend/src/components/FileBrowser/__tests__/CompanionStatusDialog.test.tsx) where behavior changes. Keep coverage for current and recent search, attention order, stable focus on polls, stale data, busy and error feedback, conflict recovery, and cleanup confirmations. Preserve **Stop watching**, **Resume watching**, and discard and cleanup behavior, including unavailable actions and feedback for a filtered-out row. |

Use controlled data for browser checks: many healthy rows, no matches, a stopped retained copy, a recent match, a long conflict warning, and last-known data. This verifies the layout without depending on live pairing or a `sambee://` launch.
