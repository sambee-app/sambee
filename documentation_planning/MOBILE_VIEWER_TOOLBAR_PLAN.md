# Mobile Viewer Toolbar Plan

Status: Proposal for review. This plan does not change viewer behavior.

## Problem and scope

At 393 CSS px, the PDF toolbar puts the filename, page controls, and commands in one row. The buttons keep their width and the filename gets the space that remains. Each new button makes long filenames harder to identify.

Use the same phone layout for the PDF viewer, image viewer, Markdown viewer, and text editor. Keep the desktop layout and existing keyboard shortcuts. Do not change gestures, file permissions, or viewer-specific command behavior.

## Proposed phone layout

| Keep visible | Put in More actions (`⋮`) |
| --- | --- |
| Filename, with up to two lines | Find when the search panel is closed |
| PDF current page and total pages, with direct page entry; image current item and total items | Previous and next page or image |
| Close; Save while editing; unsaved and read-only indicators when applicable | Other available commands, such as rotate, reset zoom, edit, retry editing, print, download, share, help, and delete |

- Give the filename the available width before adding inline commands. On narrow screens, let the position or status move to a separate line rather than reduce the filename to a few characters. Keep the full filename available as wrapping text in the menu without hover. If there are no menu commands, provide a way to disclose a truncated filename without an empty menu.
- Keep the page field labeled and large enough for the document's page numbers. Give the open search panel its own row or retain the editor's existing search surface. Do not put search fields in the menu.
- Remove the inline previous and next arrows on phones, but keep labeled menu commands. [PDF swipe navigation](../frontend/src/components/Viewer/PDFViewer.tsx) only works in fit-page mode at compatible rotations. Page entry provides a direct jump, and menu commands let users step through pages without a gesture. Use the same rule for image galleries.
- Aim for at least 44 by 44 CSS px for phone touch targets. Give the menu trigger an accessible name, `More actions`. Put Delete at the end of the menu, separate it from other commands, and keep the existing confirmation.

**Rule for new commands:** Put them in the phone menu by default. Keep a direct control only if it is necessary to leave, save, or show the current position or editing status.

## Implementation approach

1. Put phone layout and command placement in [ViewerControls](../frontend/src/components/Viewer/ViewerControls.tsx). Reuse its typed actions and existing callbacks. The viewers continue to own availability, state, and behavior. Preserve desktop placement and each command's permission, loading, and disabled rules.
2. Give the shared toolbar labeled entries for Share and Help where viewers currently supply custom menu controls. Use explicit entries such as Share as file and Share as text instead of nested menus. Start native sharing from the menu item activation so it does not lose browser user activation.
3. Keep the menu inside the active viewer in browser fullscreen. On Escape, close it before the viewer. Restore focus to More actions on dismissal. If a command opens search or a dialog, let that surface receive focus instead.
4. When implemented, update the [viewer architecture guide](../website/content/docs/3.0/developer-guide/frontend-architecture/viewer-architecture-and-preview-contracts/index.md) and add tests for the shared layout and the viewer-specific behavior it affects.

The main risk is focus when a menu command opens another surface, especially in browser fullscreen. The main UX trade-off is an extra tap for Find and page stepping. Check page stepping with a zoomed PDF on a phone before deciding whether it needs a faster path.

## Acceptance checks

- At 320 and 393 CSS px, check all four viewers with long filenames, including names with no spaces. The toolbar must not scroll horizontally. The filename can use two lines, and the full name is available without hover. Check right-to-left layout, translated labels, and read-only and unsaved indicators.
- In the PDF viewer, check that swipe updates the page count when available, direct page entry works, and menu commands still step through pages after zoom or rotation. Check the first and last pages and documents with long page numbers. Check the corresponding position and navigation behavior in the image viewer.
- Check that Find opens and focuses the correct search surface. Check keyboard navigation and Escape in the menu, native sharing on a supported phone browser, and Delete confirmation in fullscreen.
- On desktop, confirm that the controls remain in their current positions and shortcuts still work.
