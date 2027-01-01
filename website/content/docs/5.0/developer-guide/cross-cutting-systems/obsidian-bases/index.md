+++
title = "Obsidian Bases"
+++

A base is a `.base` file with filters, formulas, and views. Sambee shows the notes of its vault or folder as a table, and writes changed cells into the notes. In **Edit view**, the user changes the base itself. The browser does all of this. The backend and Companion only list, read, and write files, so there's no server code for bases.

[Markdown Notes and the Note Cache](../markdown-notes-and-note-cache/) explains how the facts about the notes get into the browser. This page starts there.

## Components

| Path in `frontend/src/` | Responsibility | Runs in |
|---|---|---|
| `bases/engine/` | Reads `.base` files, parses expressions, and runs filters, sorting, groups, and summaries | Worker |
| `bases/baseEvaluation.ts` | Gives the notes to the engine, and turns the results into columns, rows, and cells | Worker |
| `bases/baseSession.ts` | One open base: queries, edits, and early results | Worker |
| `bases/checkPause.ts` | Decides how often the table looks for changes by other programs | Worker |
| `bases/linkResolver.ts` | Finds the target of each link in the same order as Obsidian | Worker |
| `bases/protocol.ts` | Messages between the table and its source | Both |
| `bases/notesBaseSource.ts` | Reads the base, sends requests to the worker, and starts saves | Page |
| `bases/cellSaves.ts`, `bases/writeNoteProperty.ts` | Order of the saves, and the write of one property | Page |
| `bases/editBase.ts` | Changes one setting in the text of a base | Page |
| `bases/updateYaml.ts`, `bases/yamlText.ts` | Write a changed value into a YAML text, and keep all other lines. Notes and bases use the same code. | Page |
| `bases/ui/useBaseEditing.ts` | Edit lock, unsaved base, and save in **Edit view** | Page |
| `bases/keptBase.ts` | Keeps the open base while the user reads a note | Page |
| `bases/ui/` | Table, cell editors, row sheet, and messages | Page |
| `components/Viewer/BaseViewer.tsx` | Connects the table with the workspace | Page |

`bases/ui/` knows only `protocol.ts`. Thus, the page `/dev/bases` of the development build can show the same table with generated data. Use `?rows=20000` to test large tables.

## Engine

The engine is a changed copy of an MIT-licensed package. `bases/engine/README.md` contains the source, the supported version of Obsidian, and all changes. Add each new change there.

- The engine doesn't know files, the network, or the user interface. Keep it like this, so that a comparison with the original stays possible.
- The fixtures contain results of Obsidian. If a result is different, correct the engine, not the fixture. If the difference is intended, add it to `DIVERGES` in `query.test.ts` and to the README.
- Errors are codes with details. `bases.cell.errors` contains the texts.
- `checkView` finds functions that Sambee doesn't support before a view opens. An empty column would look like a correct result.

Obsidian reads the names of properties in different ways, and Sambee does the same. For example, a note contains `Status: first` and `status: second`, and the base uses `status`:

| Use | Rule | Result |
|---|---|---|
| Cell | The first property with this name. Upper and lower case doesn't matter. | `first` |
| Filter, formula, group, or sort order | The exact name. If it's missing, upper and lower case doesn't matter. | `second` |
| `file.hasProperty()` | Only the exact name | `true` |
| Edit of the cell | All properties with this name. Upper and lower case doesn't matter, and the names stay as they are. | Both change |

A text in the `tags` property is one tag. Thus, `tags: a, b` is an invalid tag: the cell shows it as text, and `file.tags` ignores it.

## Queries

1. The page reads the `.base` file and sends its text to the worker.
1. The worker finds the scope: the vault, or the folder of the base if there's no vault. It shows stored notes immediately and starts an update.
1. The table asks for a view with a sort order, a search text, and the hidden columns. The rows still contain the hidden columns, because the row sheet shows them. Only the search ignores them.
1. The worker sends the rows with a `revision`. If the table already has this revision, a new sort order or search sends only the order of the rows. Two sessions never use the same revision, because the table can still show rows from before a restart of the worker.

Keep these rules:

- **Rows never move while the user works on them.** See [Changes by Other Programs](#changes-by-other-programs).
- During the first reading, results come early and are marked with `early`. After the first key press or click in the table, new rows wait for **Show**, but the table puts new values into the rows that it shows. Otherwise, a user who starts to work early would see empty cells.
- An expression can run without an end. The worker reports each expression before it starts. If the answer takes too long, the page stops the worker, names the expression, and starts a new worker.
- After a restart, `notesBaseSource.ts` opens the base again and sends all edits that aren't saved. It does the same if an error stops the work for one base, because this session never answers the request with the error.
- Without a sort order, and for equal values, the rows are in the order of their paths, as in Obsidian.
- Identify a group by its `id`, not by its value. Different groups can show the same value, for example two times in the same minute.

## Changes by Other Programs

An open base shows the changes of other programs without an action of the user. `useAutomaticCheck.ts` sends `check` to the source again and again. The source reads the `.base` file, and the worker requests the list of all files and reads only changed notes.

The base doesn't use change notifications, because they don't include subfolders, and some SMB servers don't send them. The repeated check works in the same way with SMB connections and local drives.

`noteIndex.ts` measures how long each list of files takes. This includes the server, the connection, and the size of the folder, but not the time in the queue of the server, and not the time to read notes. `CheckPause` in `checkPause.ts` contains the limits, and sends its decision as `checkPause` in the status:

| Situation | Next check |
|---|---|
| Normal | After 20 times the duration of the last list, but after 3 seconds at least. Thus, a list of 10 ms runs every 3 seconds, and a list of 1 second runs every 20 seconds. |
| Two lists one after another needed more than 1 second | None. `checkPause` is `null`, and the table shows **Refresh**. |
| The last check failed | After 30 seconds |
| The user returns to the window or to the table | Immediately, but not if `checkPause` is `null` |
| The page is hidden, results wait, or the worker has a problem | None |

After the table shows **Refresh**, this doesn't change until the base closes. Otherwise, the button could appear and disappear again and again. If the user returns to such a table from a note, Sambee reads only the `.base` file and doesn't list the files.

To see the button without a slow server, open `/dev/bases?slow` in the development build.

`useBaseData.ts` decides when the table shows a new result:

| Situation | Behavior |
|---|---|
| Normal | The table changes immediately. The current cell stays on its note. |
| A cell editor, a menu, or the row sheet is open, a cell is being saved, or a note opens | The result waits without a message. The table shows it when this ends. |
| The user changed a cell, and its row now belongs to another place | The row stays until the user chooses **Show**. |

Keep these rules:

- A check is silent until the worker reads changed notes. If a check fails, the table keeps its rows and shows a message until a later check succeeds.
- A source must answer each `check` with a status, also if nothing changed. Otherwise, the next check never starts.
- A check without changes must not change the page or write to the note cache.

## Column Widths

`columnWidths.ts` measures what each column needs, and divides the width of the table. `useColumnWidths.ts` keeps the result, so that new values never move a column.

- A width from the base or the user always wins.
- `measureColumn` ignores outliers, so that a few long texts don't make a column wide. It never cuts numbers, dates, or the values of summaries. `COLUMN_WIDTH_LIMITS_PX` contains the limits for the other types.
- The label of a summary, such as "Average", never makes a column wider. If it doesn't fit, `BaseTable.tsx` shows the abbreviation from `bases.summaryShort`. Keep the abbreviations in every language as short as the existing ones. They must also fit into a column whose name has only three letters.
- `shareWidth` shrinks columns only if the table then fits. Otherwise, the table would scroll and also be hard to read.
- The widths depend on the constants in `tableConstants.ts` that `tableStyles.ts` also uses. If you change the padding, an icon, or the sort arrow, change the constant and not only the style. Otherwise, headers are cut.

## Save a Cell

"Changed" and "saved" are separate. The worker changes its data and answers immediately. The page saves in the background.

1. The table sends `edit-cell` with the new value and the value from the start of the edit. The row can get a value from another program while the editor is open, and the user doesn't see it.
1. The worker compares the start value with the note in memory. If it's different, the user decides. The worker keeps the new value in `UnsavedProperties`, so that a later update can't hide it. It answers with all rows, groups, and summaries that changed.
1. `CellSaves` runs one save after another. If the user changes a cell again while its save waits, only the last value is written.
1. `writeNoteProperty.ts` gets the edit lock, reads the note, and compares the property with the expected value. If it's different, the user decides.
1. It changes only the affected lines with `editProperties.ts`, and writes with the revision of the note. If another program changed the note in the meantime, it starts again with the read. After three attempts, it stops with the problem `conflict`, and the user can try again later.
1. The worker reads the note again. The session then takes only this note from the index, because the index misses other notes during **Refresh all notes**. If the read fails, the session keeps the saved value until the index has a new version of the note.

Undo uses the same steps, but compares the note with the value that the undone edit wrote. An edit that the user gave up was never in the note, so undo skips it. `CellSaves` keeps the original text of the property, so that undo also restores quotes, comments, and the alias of a link.

**Never write a value that the user didn't edit.** A cell shows only a part of some values, for example the alias of a link. If the user saves the same text again, the note must stay as it is. A cell also doesn't show the invalid tags of a list. `toRawValue` keeps them when the user changes the other tags.

## Edit View

**Edit view** changes the base, and a cell changes a note. The two never mix: in **Edit view**, all cells are read-only, and the table says why. Outside of **Edit view**, the sort order, the widths, and the hidden columns are temporary and never change a file.

**Edit view** can't change filters and formulas yet. Therefore, `BASE_EDIT_VIEW_ENABLED` in `bases/editView.ts` shows it only in the development build.

### From a Control to the Table

The text of the base is the only state. There's no second model that could be different from the file.

1. A control calls `change` in `useBaseEditing.ts` with a `BaseEdit`, for example `{ type: "hide-column", view: 0, columnId: "note.status" }`.
1. `editBase` returns the new text of the complete base.
1. The controls show the new text immediately. `showDraft` of `NotesBaseSource` sends it to the worker, and the rows follow. Until `endDraft`, the source doesn't read the file.
1. **Save** writes the text. Leaving without a save shows the saved text again.

`useViewEdits.ts` gives the controls the view, its columns, and all properties that the user can add. The worker counts the names of the properties, and the most common ones come first.

### Change the Text of a Base

`editBase` reads the YAML, changes the values, and calls `updateYaml`. This compares the old values with the new ones, and replaces only the lines that are different. Comments, unknown settings, the order of the settings, and the text of all expressions stay as they are.

Keep these rules:

- **Never write the complete YAML again.** A YAML library would lose comments and quotes, and change expressions.
- `editBase` returns `null` if it can't make the change without a change to other lines, for example if the setting uses an anchor. The user then gets a message and can use **Open as text**. Don't write a result that's almost correct.
- `editBase` reads its result again before it returns it. Thus, Sambee can't write a base that it can't open.
- Write the same form as Obsidian. `order`, `sort`, `groupBy`, and `summaries` contain short names, for example `status`. `columnSize` and new names of columns contain `note.status`. If the file already uses the other form, keep it.
- Identify a view by its position in the file, because two views can have the same name.
- If the group changes, remove `groupOrder`. It contains the values of the old property.

### Save a Base

**Edit view** uses the same code as the Text and Markdown editors for the lock, the leave question, and changes by other programs. See [Changes by Other Programs](../../frontend-architecture/viewer-architecture-and-preview-contracts/#changes-by-other-programs) in the viewer architecture.

| Situation | Behavior |
|---|---|
| Start | Sambee waits for running saves of cells, gets the lock, and then reads the file. It doesn't start if a cell isn't saved, if the file has an error, or if it isn't UTF-8. |
| The file is different before the save | The user chooses **Use saved file** or **Keep my draft**. Sambee doesn't merge. The draft is written with the next **Save**. |
| Another program changes the file, and there are no unsaved changes | The table shows the new base. |
| The lock expires | Sambee tries one time to get it again and keeps the unsaved changes. If this fails, **Edit view** becomes read-only, and the user can try again. |
| A save runs | All controls are blocked. `canChangeNow` also stops a handler from before the save, for example the end of a drag. |

`BaseViewer.tsx` has only one leave guard. `useUnsavedCellsGuard.ts` owns it and asks the guard of **Edit view** first.

There's no recovery draft for a base. If the browser closes, unsaved changes are lost, but the browser warns the user before.

## Open a Note and Return

`ViewerOrigin.base` contains the base that opened a note. Links from this note to other notes pass it on, and Close or a deletion returns to the base. `keptBase.ts` keeps one base with its worker data and the state of the table in memory, so the table appears immediately. A check then finds changes, unless the list of files is slow. `WorkspaceViewer` releases it when no history entry on screen needs it anymore.

If the viewer saves a note, call `noteIndexClient.noteChanged`. The table then shows the new values on return.

**Open as text** works in the same way: the base is its own return target. When the table returns, `NotesBaseSource` reads the base again, so that it finds a changed text.

`useUnsavedCellsGuard.ts` blocks navigation while a save runs, and asks the user if a save failed.

## Where Bases Aren't Available

- A base in an archive opens as text, because Sambee can't read the notes in an archive. `routing.ts` rejects such an address.
- Companion can't list notes on macOS. The viewer explains this and offers **Open as text**.

## Validation

| Change | Tests |
|---|---|
| Engine | Tests in `frontend/src/bases/engine/` |
| Queries and edits in the worker | `baseSession.test.ts`, `noteIndex.test.ts`, `checkPause.test.ts` in `frontend/src/bases/__tests__/` |
| Saves | `cellSaves.test.ts`, `writeNoteProperty.test.ts`, `notesBaseSource.test.ts` in the same folder |
| Changes to the text of a base | `editBase.test.ts` and `editProperties.test.ts` |
| **Edit view** | `BaseEditView.test.tsx` for the controls with the real engine, and `BaseViewer.editing.test.tsx` for the lock, conflicts, and the leave question |
| Table | `frontend/src/bases/ui/__tests__/`, and `frontend/e2e/bases-table.spec.ts` for layout and large tables |
| Viewer and navigation | `BaseViewer.test.tsx`, `FileBrowser-base-viewer.test.tsx`, and `frontend/e2e/base-viewer.spec.ts` for the complete path to a saved note or base |

Compare the complete file in a test that writes. A test that checks only the new value doesn't find damaged lines.
