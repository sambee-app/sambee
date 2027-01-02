+++
title = "Obsidian Bases"
+++

A base is a `.base` file with filters, formulas, and views. Sambee shows the notes of its vault or folder as a table, and writes changed cells into the notes. The user can also change the views, and save them in the base. The browser does all of this. The backend and Companion only list, read, and write files, so there's no server code for bases.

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
| `bases/editBase.ts` | Changes one setting in the text of a base | Page |
| `bases/updateYaml.ts`, `bases/yamlText.ts` | Write a changed value into a YAML text, and keep all other lines. Notes and bases use the same code. | Page |
| `bases/baseDraft.ts` | The base with the unsaved changes of the user, and the questions about them | Page |
| `bases/baseChanges.ts` | Finds the changed views, and decides if the changes are large | Page |
| `bases/baseFile.ts`, `bases/editLock.ts` | Read and write the `.base` file. The edit lock is also for notes. | Page |
| `bases/notesBaseSource.ts` | Reads the base, sends requests to the worker, and starts saves | Page |
| `bases/cellSaves.ts`, `bases/writeNoteProperty.ts` | Order of the saves, and the write of one property | Page |
| `bases/keptBase.ts` | Keeps the open base and its unsaved changes while the user reads a note | Page |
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
| Controls of a view | The sort order, the group, and the columns can write the same property in different ways. `viewOrder` gives each property only one ID, so that all controls find it. The file keeps its own text. | One entry |
| Edit of the cell | All properties with this name. Upper and lower case doesn't matter, and the names stay as they are. | Both change |

A text in the `tags` property is one tag. Thus, `tags: a, b` is an invalid tag: the cell shows it as text, and `file.tags` ignores it.

## Queries

1. The page reads the `.base` file and sends its text to the worker. If the user changed the view, it sends the text with these changes.
1. The worker finds the scope: the vault, or the folder of the base if there's no vault. It shows stored notes immediately and starts an update.
1. The table asks for a view with a search text. All other settings, for example the sort order and the columns, are in the text of the base.
1. The worker sends the rows with a `revision`. If the table already has this revision, a new sort order, group, or search sends only the order of the rows. The widths from the base are a separate part of each answer, so that a new width never sends the rows again. Two sessions never use the same revision, because the table can still show rows from before a restart of the worker.

Keep these rules:

- **Rows never move while the user works on them.** See [Changes by Other Programs](#changes-by-other-programs).
- During the first reading, results come early and are marked with `early`. After the first key press or click in the table, new rows wait for **Show**, but the table puts new values into the rows that it shows. Otherwise, a user who starts to work early would see empty cells.
- An expression can run without an end. The worker reports each expression before it starts. If the answer takes too long, the page stops the worker, names the expression, and starts a new worker.
- After a restart, `notesBaseSource.ts` opens the base again and sends all edits that aren't saved. It does the same if an error stops the work for one base, because this session never answers the request with the error.
- Without a sort order, the rows are in the order of their file names, also in groups. If a sort order gives equal values, the rows are in the order of their paths. Obsidian does the same.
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
| The base has unsaved changes, and another program changed its file | The table keeps the changes of the user. See [Save a Base](#save-a-base). |

Keep these rules:

- A check is silent until the worker reads changed notes. If a check fails, the table keeps its rows and shows a message until a later check succeeds.
- A source must answer each `check` with a status, also if nothing changed. Otherwise, the next check never starts.
- A check without changes must not change the page or write to the note cache.

## Column Widths

`columnWidths.ts` measures what each column needs, and divides the width of the table. `useColumnWidths.ts` keeps the result, so that new values never move a column.

- A width from the base or the user always wins.
- If the user changes the width of a column, the table already shows it, so the worker gets no request. The base gets only this width. The other columns keep their current widths only in the table, so that they don't move.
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

## Change a View

There's no separate mode to edit a base. The controls for the sort order, the group, the columns, and the views are always available, and the table shows each change immediately. Nothing changes in the file until the user chooses **Save view**.

A cell is different: it belongs to a note, and Sambee saves it immediately. The user can edit cells while the base has unsaved changes. The two saves don't wait for each other, because they write different files.

The search and the collapsed groups aren't part of the base, so the table keeps them. Users can change filters and formulas only with **Open as text**.

### From a Control to the Table

The text of the base is the only state. There's no second model that could be different from the file, and the table has no sort order or hidden columns of its own.

1. A control calls `change` of `BaseDraft` with a `BaseEdit`, for example `{ type: "hide-column", view: 0, columnId: "note.status" }`.
1. `editBase` returns the new text of the complete base.
1. The controls show the new text immediately. `show-draft` sends it to the worker, and the rows follow.
1. **Save view** writes the text. **Reset view** shows the text of the file again.

`useViewEdits.ts` gives the controls the view, its columns, and all properties that the user can add.

The worker calculates the rows again only if a change needs this. A new sort order, group, summary, or width uses the same rows. Therefore, if you add a setting that doesn't change the rows, add it to `rowSettingsOf` in `baseSession.ts`.

### Order of Lists

`choiceOrder.ts` contains the order of the lists in which the user chooses a value, a file, or a property. It uses the same rules as a sorted column.

| List | First part | Second part, below a line |
|---|---|---|
| **Sort**, **Group**, and **Columns** | Columns of the view, in the order of the table | All other properties, from A to Z by the name that the user sees |
| Links in cells | Files that the column uses, from A to Z | Other files. `suggestFiles` puts the files of the same folder first. |
| Values in text and list cells | All values of the column, from A to Z | - |

After the user types, the entries that start with the text come first. Tags have [their own order](../markdown-notes-and-note-cache/#tag-suggestions), because the list shows how many notes use them.

### Small and Large Changes

`compareBases` compares the base of the file with the changed one. A change that the user takes back is thus not a change anymore, and **Save view** disappears. If a question is open at this time, for example because another program wrote the same change, it ends and the step continues.

| Changes | Settings | Before they get lost |
|---|---|---|
| Small | Sort order, group, selection and order of the columns, widths | No question. Users change these settings often, and a question after each quick sort would be annoying. |
| Large | All others, for example summaries, names of columns, and new, renamed, moved, or deleted views | Sambee asks: **Save**, **Discard**, or **Cancel** |

`SMALL_SETTINGS` in `baseChanges.ts` contains the small ones. A new setting is large until you add it there.

There's one exception: if the user chose **Save view** and the changes aren't in the file, Sambee asks also about small changes. The save can fail while the user reads a note, and there they don't see its message. Without the question, they would believe that the changes are saved.

A name isn't sufficient to compare the views, because a user can rename one view, or delete it and add another one. `ViewOrigins` contains the position of each view in the file. If you add a `BaseEdit` that adds, moves, or deletes a view, extend `editViewOrigins`.

If the user can't save, for example on a read-only connection, all controls still work. There's no **Save view** and no question.

### Change the Text of a Base

`editBase` reads the YAML, changes the values, and calls `updateYaml`. This compares the old values with the new ones, and replaces only the lines that are different. Comments, unknown settings, the order of the settings, the text of all expressions, and a byte order mark stay as they are.

Keep these rules:

- **Never write the complete YAML again.** A YAML library would lose comments and quotes, and change expressions.
- `editBase` returns `null` if it can't make the change without a change to other lines, for example if the setting uses an anchor. Don't write a result that's almost correct.
- After `null`, `editShownBase` makes a text that is only for the table. The user can thus still sort such a base. `obstacle` in the state of the draft blocks **Save view**, and the table says why. The same applies to a file that isn't UTF-8.
- A `#` starts a comment only outside of quotes. Use `commentPositions` from `yamlText.ts` to find comments, and not a search for the character.
- `editBase` reads its result again before it returns it. Thus, Sambee can't write a base that it can't open.
- Write the same form as Obsidian. `order`, `sort`, `groupBy`, and `summaries` contain short names, for example `status`. `columnSize` and new names of columns contain `note.status`. If the file already uses the other form, keep it.
- Identify a view by its position in the file, because two views can have the same name.
- If the group changes, remove `groupOrder`. It contains the values of the old property.

### Save a Base

Read a file that Sambee changes in parts with `readExactViewerText`. It requests the bytes, and returns no text if they aren't UTF-8. `readViewerText` is only for the display: the browser removes the byte order mark and replaces invalid bytes, so a save would damage the file.

Nothing locks the file while the user changes the view. `createBaseWriter` gets the edit lock, compares the file with the version that the changes started from, writes, and releases the lock. A save of a cell uses the same lock code. The Text and Markdown editors are different: they hold the lock for the complete time. The comparison is the same for all. See [Changes by Other Programs](../../frontend-architecture/viewer-architecture-and-preview-contracts/#changes-by-other-programs) in the viewer architecture.

| Situation | Behavior |
|---|---|
| A save runs | `change` of `BaseDraft` returns `null`, and all controls are blocked. Cells stay editable. |
| The file is different during the save | The user chooses **Use saved file** or **Keep my draft**. Sambee doesn't merge. The next **Save view** writes the draft. |
| Another program changes the file, and there are no unsaved changes | The table shows the new base. |
| Another program changes the file, and there are unsaved changes | The table stays as it is, and a message says that the file is different now. There's no dialog before **Save view**, because many users only sorted the table. **Reset view** shows the new base. |
| The file is open for editing in another place, or the save fails | A message says why. The changes stay, and the user can save again. |

There's no recovery draft for a base. A reload removes the unsaved changes, but the browser warns the user before large changes get lost.

## Open a Note and Return

`ViewerOrigin.base` contains the base that opened a note. Links from this note to other notes pass it on, and Close or a deletion returns to the base. `keptBase.ts` keeps one base with its worker data, its unsaved changes, and the state of the table in memory, so the table appears immediately. A check then finds changes, unless the list of files is slow. `WorkspaceViewer` releases it when no history entry on screen needs it anymore.

If the viewer saves a note, call `noteIndexClient.noteChanged`. The table then shows the new values on return.

**Open as text** works in the same way: the base is its own return target. When the table returns, `NotesBaseSource` reads the base again, so that it finds a changed text. The unsaved changes of the view end as soon as the text opens. Otherwise, the user would have two drafts of the same file.

### Before the User Leaves

The router permits only one leave guard, but three parts can have unsaved data: the base, its cells, and the note that the base opened. `useKeptBaseGuard` owns the guard as long as a base is in memory:

1. It asks about large changes of the base, but only if the next page doesn't keep them. Thus, a user who opens a note gets no question, but a user who leaves this note for another folder or opens the text of the base does. `effectOnBase` in `useWorkspaceNavigation.ts` decides this.
1. Then it asks the guard of the open viewer. For a base, this is `useUnsavedCellsGuard.ts`. It waits for running saves of cells, and asks the user if a save failed. For a note, it's the guard of the editor.
1. Only now, it ends the changes of the base. The user can stay after each question, and then their changes must still be there.

`KeptBaseQuestion.tsx` shows the question about the base while a note is open. `keptBase.ts` also contains the warning of the browser, because the table isn't on the page at this time.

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
| Unsaved changes | `baseDraft.test.ts` for the draft and its questions, and `baseChanges.test.ts` for small and large changes |
| Save of a base | `baseFile.test.ts` for the bytes, the lock, and conflicts, with the real requests to an SMB connection and a local drive. `frontend/e2e/base-viewer.spec.ts` tests the bytes in real browsers. |
| Controls of a view | `BaseViewChanges.test.tsx` in `frontend/src/bases/ui/__tests__/`, with the real engine and together with edits of cells |
| Table | `frontend/src/bases/ui/__tests__/`, and `frontend/e2e/bases-table.spec.ts` for layout and large tables |
| Viewer and navigation | `BaseViewer.test.tsx`, `FileBrowser-base-viewer.test.tsx`, and `frontend/e2e/base-viewer.spec.ts` for the complete path to a saved note or base |

Compare the complete file in a test that writes. A test that checks only the new value doesn't find damaged lines.
