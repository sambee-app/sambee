# Mobile Viewer Toolbar Plan

Status: Proposal for review. This plan does not change viewer behavior.

## Problem and scope

At 393 CSS px, the PDF toolbar puts the filename, page controls, and commands in one row. The buttons keep their width and the filename gets the space that remains. Each new button makes long filenames harder to identify.

Use the same phone layout for the PDF viewer, image viewer, Markdown viewer, and text editor. Keep the desktop layout and existing keyboard shortcuts. Do not change gestures, file permissions, or viewer-specific command behavior.

## Design references

- [Apple Preview on iPhone](https://apps.apple.com/us/app/preview/id536344167) shows a single-line title in its PDF and image previews. It puts additional commands in More and markup tools at the bottom. Its screenshots do not show what happens with very long filenames.
- [Adobe Acrobat Reader](https://helpx.adobe.com/acrobat/mobile/view-manage-files/viewing-modes.html) puts view settings in More and supports swipes or edge taps in single-page mode. The illustrated Android toolbar does not show a filename. [Chrome on Android](https://support.google.com/chrome/answer/16215622?hl=en) uses scrolling for PDF navigation and puts Find and Download in More. Its guide does not show how the toolbar displays filenames.
- [Apple's toolbar guidance](https://developer.apple.com/design/human-interface-guidelines/toolbars) recommends moving lower-priority commands into overflow. [Android's app-bar guidance](https://developer.android.com/develop/ui/compose/components/app-bars) shows both a compact single-line title with an ellipsis and taller layouts that give titles more space.

These references support the selected layout: a compact, single-line filename with secondary commands in More actions.

## Proposed phone layout

| Keep visible | Put in More actions (`⋮`) |
| --- | --- |
| Filename on one line; tap a truncated filename to see the full name | Find when the search panel is closed |
| PDF current page and total pages, with direct page entry; image current item and total items (display only) | No page or image navigation commands |
| Close; icon-only Save while editing; non-text indicators for unsaved changes and read-only status when applicable | Other available commands, such as rotate, reset zoom, edit, retry editing, print, download, share, help, and delete |

- Give the filename the remaining width after reserving space for the visible controls. Do not wrap the filename or reduce its font size to fit. If it fits, show it as plain text. If it does not fit, make the truncated title a button that looks like plain text with an ellipsis. Do not add an icon, border, or outline. Give the button the accessible name `Show full filename` and show keyboard focus with a background highlight.
- Tapping the truncated title opens a separate filename panel, whether or not More actions is available. Show the exact full name as selectable text. Allow line breaks within names with no spaces. If the name exceeds the available height, scroll the text vertically and keep the Close button visible. More actions contains only commands. Hide it when there are no commands.
- Keep the page field labeled and large enough for the document's page numbers. Do not put search fields in the menu.
- Give the Save button and status indicators localized accessible labels. Use distinct indicators for unsaved changes and read-only status. Do not show these labels as text in the phone toolbar.
- Aim for at least 44 by 44 CSS px for phone touch targets. Give the menu trigger an accessible name, `More actions`. Put Delete at the end of the menu, separate it from other commands, and keep the existing confirmation.

### Layout rules that prevent shifts

- **Keep Close and More actions at opposite ends.** Put Close at the logical start of the first row and More actions at the logical end in all phone viewers and editors. This separates the control that leaves the viewer from the control that opens file commands. In right-to-left layouts, put Close on the right and More actions on the left. Keep their desktop positions unchanged.
- **At or above `22.5rem`** (360 CSS px at the default text size), use one row. Between Close and More actions, put the filename, then position, status, and Save, where applicable.
- **Below `22.5rem`**, keep Close, the filename, Save where applicable, and More actions in the first row. Put position and status at the start of a fixed second row. Use a second row only for viewers that have a position or status area. Measure the available viewer width, not the filename or control labels. Use a text-relative threshold to account for larger default text sizes. Keep the existing desktop breakpoint.
- **Reserve slots on the first render.** Reserve the position and status areas and the Save and More actions slots if they can appear during the current viewer session. Keep unused slots empty and out of the focus order. Do not add a Save slot to viewers that cannot edit. The page field and count must not move when the PDF finishes loading or a number gains a digit. Changes to editing, read-only status, or command availability must not move More actions or Close.
- **Keep the filename inside its slot.** Its length must not move the controls, alter the toolbar height, or shift the content.
- **Open panels over the viewer.** Find, More actions, and the full filename panel must not add rows that move or resize the content. Place the viewer's Find panel immediately below the toolbar, over the document. Retain the editors' existing Find and Replace surface. Closing a panel must not change the document's position.

The reserved space costs some room in the toolbar. It keeps controls in place when users are reading, editing, or reaching for Close.

### Page and image navigation

- **PDF:** Remove Previous and Next from the phone toolbar. Do not add them to More. Users swipe in fit-page mode at supported rotations and pan while zoomed. [Pinching back to fit-page](../frontend/src/components/Viewer/usePdfPinchZoom.ts) restores swiping at supported rotations. The editable page number provides direct navigation without a gesture, including when [rotation prevents swiping](../frontend/src/components/Viewer/PDFViewer.tsx).
- **Images:** Keep swipe navigation as it is. Show the current image and total when there is more than one image. The count is not a control. Do not add arrows, menu commands, or direct entry for images on phones.
- **Desktop:** Keep the existing PDF and image navigation controls and keyboard shortcuts.

### Phone wireframes

Unless noted, these examples show the standard-width phone layout with Find closed. They are not to scale. Brackets indicate controls. `↓` represents the Save icon, `•` indicates unsaved changes, and `◇` represents the read-only indicator. Empty spaces can represent reserved slots.

**PDF viewer.** `12` is editable and `50` is the total. The page field and buttons stay in the same positions for short and long filenames.

```text
| [×] Agenda.pdf           [12] / 50 [⋮] |
| [×] [Quarterly budg…]    [12] / 50 [⋮] |
```

**Image viewer.** `3 / 18` is a display-only label. Omit it for a single image.

```text
| [×] Building exterior.jpg   3 / 18 [⋮] |
```

**Markdown viewer and editor.** Edit and Print are in More actions in the preview when available. Save is visible in edit mode.

```text
Preview: | [×] Release notes.md               [⋮] |
Editing: | [×] Release notes.md •         [↓] [⋮] |
```

**Text editor.** Save is visible in edit mode. The read-only example shows the status without a Save button.

```text
Editing:   | [×] Deployment notes.txt •     [↓] [⋮] |
Read-only: | [×] Deployment notes.txt ◇         [⋮] |
```

**Narrow layouts.** The position or status moves to the second row, not into More actions.

```text
PDF:       | [×] [Quarterly budg…]         [⋮] |
           | [12] / 50                        |

Text:      | [×] Deployment notes.txt      [⋮] |
           | ◇                                |
```

**Full filename panel.** Tapping the truncated title opens this panel. The text area scrolls if necessary; the title and Close button stay visible.

```text
| Filename                           [×] |
| Quarterly budget review and forecast - |
| approved.pdf                           |
```

**More actions, example for a PDF.** The menu contains commands only. The exact commands depend on the viewer and file state.

```text
| [Find]                                 |
| [Rotate right]                         |
| [Download]                             |
| -------------------------------------- |
| [Delete file]                          |
```

**Rule for new commands:** Put them in the phone menu by default. Keep a direct control only if it is necessary to leave, save, or show the current position or editing status.

## Implementation approach

1. Put phone layout and command placement in [ViewerControls](../frontend/src/components/Viewer/ViewerControls.tsx). Reuse its typed actions and existing callbacks. The viewers continue to own availability, state, and behavior. Preserve desktop placement and each command's permission, loading, and disabled rules.
2. Give the shared toolbar labeled entries for Share and Help where viewers currently supply custom menu controls. Use explicit entries such as Share as file and Share as text instead of nested menus. Start native sharing from the menu item activation so it does not lose browser user activation.
3. Keep panels and the menu inside the active viewer in browser fullscreen. Give the topmost surface its own keyboard shortcut scope so the viewer's capture-phase handlers do not act on its keys. Escape closes only the topmost menu, panel, or dialog. Menu navigation keys must not change the PDF page or image.
   - On dismissal, return focus to the opener if it is still visible and enabled. If the filename button became plain text, focus More actions if available, then Close. If no toolbar control is available, focus the viewer content.
   - If a menu command opens Find or a dialog, move focus directly to the new surface. Do not return it to More actions while that surface is open. On dismissal, preserve any existing editor focus return. Otherwise, return focus to More actions if available, then Close, then the viewer content.
4. When implemented, update the [viewer architecture guide](../website/content/docs/3.0/developer-guide/frontend-architecture/viewer-architecture-and-preview-contracts/index.md) and add tests for the shared layout and the viewer-specific behavior it affects.

The main risk is focus when a menu command opens another surface, especially in browser fullscreen. Moving Find into More adds one tap. Keeping the page field in the header leaves PDF navigation outside the menu.

## Acceptance checks

- At 320 and 393 CSS px, check every wireframe state with short and long filenames, including names that differ only at the end, such as `Quarterly budget - draft.pdf` and `Quarterly budget - approved.pdf`. A filename that fits must appear in full as plain text. A longer name must stay on one line and show an ellipsis. At each width and in the same toolbar state, filename length must not change toolbar height, the positions of the other controls, or content position. The toolbar must not scroll horizontally.
- Open the filename panel from the truncated title in one tap, with and without More actions available. Check that the title button looks like plain text when it does not have keyboard focus. Check that long names with no spaces wrap and can be selected in full. At large text sizes, verify that the text area scrolls and Close stays visible. Check the keyboard focus highlight, keyboard activation, Escape, focus return to the title button, and browser fullscreen. Verify that long filenames do not change the menu layout.
- At the default text size, verify the narrow layout at 320 CSS px and the standard layout at 393 CSS px. Check both sides of the `22.5rem` threshold and check larger default text sizes. In both layouts, verify that Close is the first control and More actions is the last when present. Check that the positions mirror in right-to-left layouts. Check that the Save icon and status indicators have localized accessible labels but no visible text. Just above the threshold, check that a long page or image count leaves room for a filename fragment and its ellipsis.
- At a fixed viewer width and text size, compare the bounds of the toolbar, visible controls, and content before and after each of these events: a filename change; PDF load; a page or item number that gains a digit; entering or leaving edit mode; a change to unsaved, read-only, or command availability status; opening or closing Find, More actions, or the filename panel. Controls that stay visible and the content area must keep the same bounds. Check that empty slots are not in the focus order.
- For PDFs on phones, check that swiping updates the page number in fit-page mode and that pinching back to fit-page restores swipe navigation at supported rotations. Check that direct page entry works after zoom or rotation, at the first and last pages, and with long page numbers. Verify that Previous and Next do not appear in the toolbar or More.
- For images on phones, check that swiping still changes the image and updates the position label. Verify that no position label appears for a single image and that the toolbar and More do not offer image navigation controls.
- Verify that Escape closes only the active surface and that menu navigation keys do not change the PDF page or image. Check this in browser fullscreen as well.
- Verify that a command that opens Find or a dialog moves focus directly to it. Check focus on dismissal when the opener is available and when it is not. Include a filename that no longer needs truncation and a More menu whose only command is Find. Verify that editor Find and Replace still returns focus to the editor as before.
- Check native sharing on a supported phone browser and Delete confirmation in fullscreen.
- On desktop, confirm that the controls remain in their current positions and shortcuts still work.
