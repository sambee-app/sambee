+++
title = "Keyboard Navigation and Shortcuts"
+++

Keyboard navigation is a first-class part of Sambee. Press <kbd>?</kbd> or <kbd>F1</kbd> for a searchable list of shortcuts in the app.

## File List and Main UI

Use these shortcuts when the main file list or browser shell has focus.

| Shortcut | What it does |
| --- | --- |
| <kbd>Up</kbd> / <kbd>Down</kbd> | Move to the previous or next row in the current file list |
| <kbd>Home</kbd> / <kbd>End</kbd> | Jump to the first or last visible item |
| <kbd>Page Up</kbd> / <kbd>Page Down</kbd> | Move up or down by a page in the current list |
| <kbd>Enter</kbd> | Open the focused file or enter the focused directory |
| <kbd>Backspace</kbd> | Go up to the parent directory |
| <kbd>Left</kbd> / <kbd>Right</kbd> | Select the previous or next folder tab in the active pane when the file list itself has focus |
| <kbd>Alt</kbd> + <kbd>Plus</kbd> (Windows/Linux), <kbd>Control</kbd> + <kbd>Plus</kbd> (macOS) | Open a new folder tab at the current location when the file list itself has focus |
| <kbd>Alt</kbd> + <kbd>Minus</kbd> (Windows/Linux), <kbd>Control</kbd> + <kbd>Minus</kbd> (macOS) | Close the selected tab when the file list itself has focus (each pane keeps at least one folder tab) |
| <kbd>Alt</kbd> + <kbd>Down</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>Down</kbd> (macOS) | Show all tabs in the active pane, including hidden tabs, when the file list itself has focus |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>T</kbd> (Windows/Linux), <kbd>Control</kbd> + <kbd>Option</kbd> + <kbd>T</kbd> (macOS) | Open a copy of the workspace in a new browser tab |
| <kbd>Ctrl</kbd> + <kbd>Down</kbd> | Open the connection selector |
| <kbd>Ctrl</kbd> + <kbd>K</kbd> | Open smart navigation |
| <kbd>/</kbd> | Open File Search |
| <kbd>Ctrl</kbd> + <kbd>P</kbd> | Open commands |
| <kbd>Ctrl</kbd> + <kbd>,</kbd> | Open settings |
| <kbd>?</kbd> / <kbd>F1</kbd> | Show keyboard shortcuts help |
| <kbd>Ctrl</kbd> + <kbd>R</kbd> | Refresh the current file list |
| <kbd>Ctrl</kbd> + <kbd>F1</kbd> | Switch the current tab to List view |
| <kbd>Ctrl</kbd> + <kbd>F2</kbd> | Switch the current tab to Details view |
| <kbd>F2</kbd> | Rename the focused item |
| <kbd>Del</kbd> | Delete the focused item |
| <kbd>Ctrl</kbd> + <kbd>D</kbd> | Download the selected items, or the focused item if nothing is selected |
| <kbd>Ctrl</kbd> + <kbd>U</kbd> | Upload files to the current writable folder |
| <kbd>F7</kbd> | Create a new directory |
| <kbd>Shift</kbd> + <kbd>F7</kbd> | Create a new file |
| <kbd>Ctrl</kbd> + <kbd>Enter</kbd> | Open the focused file in the companion app |

If your operating system or browser uses the List or Details shortcut, use the view mode menu instead.

When the focused item is a local shortcut or filesystem link, Sambee resolves its target before activating it. A directory target opens in its drive and directory, including a different local drive. A file target follows the same behavior as opening that file directly: <kbd>Enter</kbd> uses the selected viewer, while <kbd>Ctrl</kbd> + <kbd>Enter</kbd> opens it in the companion app. If the target is missing or inaccessible, Sambee shows an error instead of opening the link itself.

Folder tab headers and breadcrumbs stay out of sequential <kbd>Tab</kbd> focus navigation so focus remains in the file list and <kbd>Tab</kbd> continues to switch panes in dual-pane mode. Plain <kbd>Left</kbd> and <kbd>Right</kbd> switch folder tabs only when the file list container itself owns focus, including in empty, loading, or failed folders; they don't intercept text inputs, menus, row controls, dialogs, or viewers. You can also run **New Folder Tab**, **Close Folder Tab**, **Close Duplicate Tabs**, **Close Other Tabs**, **Undo Close Folder Tab**, **Previous Folder Tab**, **Next Folder Tab**, and **Show All Tabs** from command search (<kbd>Ctrl</kbd> + <kbd>P</kbd>).

## Selection and Dual-Pane Workflows

These shortcuts matter most when you are working keyboard-first across one or two panes.

| Shortcut | What it does |
| --- | --- |
| <kbd>Ins</kbd> or <kbd>Space</kbd> | Toggle selection on the focused item and move down |
| <kbd>Shift</kbd> + <kbd>Up</kbd> / <kbd>Shift</kbd> + <kbd>Down</kbd> | Extend selection upward or downward |
| <kbd>Ctrl</kbd> + <kbd>A</kbd> | Select all items in the current list |
| <kbd>Ctrl</kbd> + <kbd>B</kbd> | Toggle dual-pane mode |
| <kbd>Tab</kbd> | Move focus to the other pane |
| <kbd>Ctrl</kbd> + <kbd>Left</kbd> | Set the left pane to the right pane's connection and directory |
| <kbd>Ctrl</kbd> + <kbd>Right</kbd> | Set the right pane to the left pane's connection and directory |
| <kbd>F5</kbd> / <kbd>F6</kbd> | Copy or move selected items to the other pane |

These commands are also available through command search (<kbd>Ctrl</kbd> + <kbd>P</kbd>). **Open Workspace in New Browser Tab** copies the folder tabs and pane layout. Search results and file selections stay in the original tab. If a search tab was selected, the copy selects the first folder tab in that pane. If your operating system uses <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>T</kbd> for a terminal, use command search instead.

Matching pane locations doesn't move files or change the active pane. Use browser Back to restore the previous locations. If both locations already match, the command makes no change.

## Choose How to Open a File with the Mouse

Click the file name or row body, not the selection icon. If items are selected, clear the selection before you use an open shortcut.

| Windows and Linux | macOS | Action |
| --- | --- | --- |
| Click | Click | Open in the associated Sambee viewer |
| <kbd>Shift</kbd> + click | <kbd>Shift</kbd> + click | Choose a Sambee viewer |
| <kbd>Ctrl</kbd> + click | <kbd>Command</kbd> + click | Open in the associated desktop app |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + click | <kbd>Command</kbd> + <kbd>Option</kbd> + click | Choose a desktop app |

Desktop app actions require [Sambee Companion](../../use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/#open-a-file). For a file inside an archive, extract the file first.

If your operating system reserves a mouse shortcut, use the keyboard or command search instead.

## Viewers

Viewers share a common keyboard model for closing, searching, paging, and visual controls.

| Shortcut | What it does |
| --- | --- |
| <kbd>Esc</kbd> | Close the viewer |
| <kbd>Ctrl</kbd> + <kbd>P</kbd> | Find and run a viewer action by name |
| <kbd>D</kbd> | Download the current file |
| <kbd>Del</kbd> | Open the delete confirmation for the current image, PDF, or Markdown preview |
| <kbd>Ctrl</kbd> + <kbd>F</kbd> | Search inside supported viewers |
| <kbd>F3</kbd> / <kbd>Shift</kbd> + <kbd>F3</kbd> | Jump to the next or previous search result |
| <kbd>Home</kbd> / <kbd>End</kbd> | Jump to the first or last page or item |
| <kbd>Page Up</kbd> / <kbd>Page Down</kbd> | Move to the previous or next page |
| <kbd>Left</kbd> / <kbd>Right</kbd> | Move to the previous or next page or item |
| <kbd>+</kbd> / <kbd>-</kbd> | Zoom in or out |
| <kbd>0</kbd> | Reset zoom |
| <kbd>R</kbd> / <kbd>Shift</kbd> + <kbd>R</kbd> | Rotate right or left |
| <kbd>F</kbd> | Toggle fullscreen |
| <kbd>?</kbd> / <kbd>F1</kbd> | Show keyboard shortcuts help |

Some viewer shortcuts depend on the file type. For example, search applies to searchable viewers, and page navigation applies to paged or gallery-style viewers.

Delete is available only for files on writable connections. It is not available for archive members or in an editor. In an image gallery, Sambee shows the next image after deletion, or the previous image if there is no next image. If Sambee cannot confirm a deletion, close the viewer and refresh the folder before trying again.

## Markdown Editor

Markdown files build on the shared viewer shortcuts and add editor-specific formatting actions. To add properties or tags with the keyboard, see [Use Properties, Tags, and Links in Notes](../../view-and-edit-files/properties-tags-and-links-in-notes/).

| Shortcut | What it does |
| --- | --- |
| <kbd>E</kbd> | Switch a Markdown file from viewing to editing |
| <kbd>Ctrl</kbd> + <kbd>S</kbd> | Save the current Markdown file |
| <kbd>Ctrl</kbd> + <kbd>B</kbd> | Toggle bold text |
| <kbd>Ctrl</kbd> + <kbd>I</kbd> | Toggle italic text |
| <kbd>Ctrl</kbd> + <kbd>F</kbd> | Search in the current Markdown content |
| <kbd>Ctrl</kbd> + <kbd>H</kbd> | Open find and replace for the current Markdown content |
| <kbd>F3</kbd> / <kbd>Shift</kbd> + <kbd>F3</kbd> | Jump to the next or previous search result |
| <kbd>Enter</kbd> in the Replace field | Replace the current match |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Enter</kbd> in the Replace field | Replace all matches |
| <kbd>Alt</kbd> + <kbd>C</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>C</kbd> (macOS) | Toggle case-sensitive matching while the find panel is open |
| <kbd>Alt</kbd> + <kbd>W</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>W</kbd> (macOS) | Toggle whole-word matching while the find panel is open |
| <kbd>Alt</kbd> + <kbd>R</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>R</kbd> (macOS) | Toggle regular-expression matching while the find panel is open |
| <kbd>Alt</kbd> + <kbd>Z</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>Z</kbd> (macOS) | Toggle word wrap |
| <kbd>Ctrl</kbd> + <kbd>K</kbd> | Create a link |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>T</kbd> (Windows/Linux), <kbd>Control</kbd> + <kbd>Option</kbd> + <kbd>T</kbd> (macOS) | Insert a table |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>H</kbd> (Windows/Linux), <kbd>Control</kbd> + <kbd>Option</kbd> + <kbd>H</kbd> (macOS) | Insert a thematic break |
| <kbd>Ctrl</kbd> + <kbd>E</kbd> | Apply inline code |
| <kbd>Ctrl</kbd> + <kbd>Shift</kbd> + <kbd>E</kbd> | Insert a code block |
| <kbd>F1</kbd> | Show Markdown editor shortcuts |
| <kbd>Esc</kbd> | Close the Markdown viewer |

The Find and Replace panel shows the current match and the total number of matches. Use a button or shortcut to move between matches or replace them. The editor saves up to ten search terms and ten replacement values in this browser. In either field, press <kbd>Up</kbd> or <kbd>Down</kbd> to recall a value. Typing or closing the panel does not save a value. The panel reports invalid regular expressions without changing the document.

## Bases

In an [Obsidian base](../../view-and-edit-files/work-with-obsidian-bases/), you move from cell to cell, as in a spreadsheet.

| Shortcut | What it does |
| --- | --- |
| Arrow keys | Move to the next cell. On a group title, <kbd>Left</kbd> and <kbd>Right</kbd> collapse and expand the group. |
| <kbd>Home</kbd> / <kbd>End</kbd> | Go to the first or last cell of the row |
| <kbd>Ctrl</kbd> + <kbd>Home</kbd> / <kbd>Ctrl</kbd> + <kbd>End</kbd> | Go to the first or last row |
| <kbd>Enter</kbd> | Open the note, follow a link, edit a cell, or sort by a column |
| <kbd>Shift</kbd> + <kbd>Enter</kbd> on a column title | Add the column to the sort order |
| <kbd>F2</kbd> | Edit a cell, also if it contains a link |
| <kbd>Space</kbd> | Change a checkbox |
| <kbd>Tab</kbd> while editing | Save, and go to the next cell |
| <kbd>Ctrl</kbd> + <kbd>Z</kbd> | Undo the last change of a cell |
| <kbd>Ctrl</kbd> + <kbd>C</kbd> | Copy the text of a cell |
| <kbd>Ctrl</kbd> + <kbd>F</kbd> | Search in the current view |
| <kbd>Ctrl</kbd> + <kbd>S</kbd> | Save your changes to the view |
| <kbd>Ctrl</kbd> + <kbd>R</kbd> | Refresh new and changed notes |
| <kbd>Shift</kbd> + <kbd>F10</kbd> or the menu key | Open the menu of the row or column |
| <kbd>Esc</kbd> | Return to the table, then clear the search, then close the base |

## Text Editor

Find works even when the Text Editor is read-only, unless the file exceeds the editing size limit. Replace is available only while editing.

| Shortcut | What it does |
| --- | --- |
| <kbd>Ctrl</kbd> + <kbd>R</kbd> | Retry editing when the file is read-only because its lock or write access is temporarily unavailable; disabled while a retry is pending |
| <kbd>Ctrl</kbd> + <kbd>F</kbd> | Search in the current text content |
| <kbd>Ctrl</kbd> + <kbd>H</kbd> | Open find and replace while editing |
| <kbd>F3</kbd> / <kbd>Shift</kbd> + <kbd>F3</kbd> | Jump to the next or previous search result |
| <kbd>Enter</kbd> in the Replace field | Replace the current match |
| <kbd>Ctrl</kbd> + <kbd>Alt</kbd> + <kbd>Enter</kbd> in the Replace field | Replace all matches |
| <kbd>Alt</kbd> + <kbd>C</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>C</kbd> (macOS) | Toggle case-sensitive matching while the find panel is open |
| <kbd>Alt</kbd> + <kbd>W</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>W</kbd> (macOS) | Toggle whole-word matching while the find panel is open |
| <kbd>Alt</kbd> + <kbd>R</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>R</kbd> (macOS) | Toggle regular-expression matching while the find panel is open |
| <kbd>Alt</kbd> + <kbd>Z</kbd> (Windows/Linux), <kbd>Option</kbd> + <kbd>Z</kbd> (macOS) | Toggle word wrap |

On macOS keyboard layouts where <kbd>Option</kbd> + letter normally types an accented or special character, active <kbd>Option</kbd> + letter shortcuts take the key press instead of inserting the character. When the find panel is open, you can also toggle case, whole-word, and regular-expression matching with the panel buttons.

## When to Use the Built-In Shortcut Help

This page summarizes the most useful keyboard shortcuts by UI area.

Use the built-in shortcuts help when you want the live in-app list for your current screen, or when you want a quick reminder without leaving the file browser.
