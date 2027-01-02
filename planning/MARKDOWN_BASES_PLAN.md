# Markdown Properties, Links, and Bases Plan

## Purpose

This plan adds three related features to Sambee:

1. **Properties:** show the YAML frontmatter of Markdown files correctly, and add properties with commands.
2. **Links:** make links between documents work.
3. **Bases:** open, create, and change Obsidian-compatible `.base` files as tables.

The table UI is the most important part. Its quality decides if the feature is a success.

**Simplicity is a requirement.** Reuse what Sambee already has. Do not add a special case, a cache rule, or an optimization before a measurement or a user shows the need.

Status: the bug fix, stages A, B, and C, and the parts D1 and D1b of stage D are implemented. D1b removed the separate **Edit view** of D1. Stage D has four parts, with a review after each one. The user now reviews D1b.

## Decisions

| Topic | Decision |
|---|---|
| File format | Obsidian `.base` files and YAML frontmatter. Sambee opens existing vaults correctly and keeps settings that it does not know. It does not promise full parity. |
| Location of bases | `.base` files are normal files next to the notes. |
| `.obsidian` folder | Read-only for Sambee. It marks the root of a vault. Sambee never writes there. |
| Sambee's own files | None. Sambee does not need a `.sambee` file for this feature. |
| Engine | Copy and own. Start from the MIT-licensed `obsidian-bases-parser` source and its tests. |
| Layout | Table only. Other layouts come later. |
| Speed | The browser keeps a cache of note data on disk. A base opens from the cache and updates in the background. |
| Sign-out | Keep the cache. A browser profile is personal. |
| Notes in the table | Users edit single cells. File facts and formulas are read-only. |
| Interaction | Cells, as in a spreadsheet. The focus starts in the name column. |
| Changes by other programs | An open base looks for changes again and again, and shows them automatically. Obsidian does not do this, and Sambee does not copy this limit. |
| Changing a base | Always possible, without a separate mode. Changes are visible only to the user until **Save view**. See [Change a view](#change-a-view). |
| Why not as in Obsidian | Obsidian has no mode and no **Save**. As far as we know, it writes each change immediately. In Sambee, several people can have the same base open, and open bases update automatically. If each change went into the file immediately, one user would change the table of all others. |
| Filters and formulas | One text field with suggestions for both. It contains the expression as Obsidian stores it. |
| Commands | Add property, tag, and alias through `Ctrl+P`. There is no `Ctrl+;` shortcut. |
| macOS | Local drives on a Mac are not supported. SMB shares work on a Mac. |
| File time | The modified time finds changed notes. The created time is only a value for bases that use `file.ctime`. |

### Not in scope

- Cards, list, Kanban, and map layouts, and layouts from Obsidian plugins
- Paste into several cells, fill-down, and renaming files in the table
- A form for the properties of an open document
- Renaming a tag in all notes, and a tag browser
- A filter editor with a separate field for property, operator, and value, or with chips
- Changing the structure of nested filter groups, and custom summaries. Users change them with **Open as text**.
- Bases embedded in notes, `file.backlinks`, and link updates after a rename
- A note index on the server or in Companion
- Encryption of the cache, and an administrator setting for it
- A marker for the root of a collection without an `.obsidian` folder
- Merging two versions of a base
- Undo for single changes of a base. **Reset view** restores the saved base.
- Personal views that Sambee stores for one user
- Bases and notes inside ZIP archives
- Adding properties to several files at the same time
- Line endings: the editor changes CRLF to LF today. Property values stay the same. This is a separate task.

## Facts That Shape the Design

| Fact | Effect on the plan |
|---|---|
| `Ctrl+P` does nothing visible while a document is open. | The viewer needs its own command palette. |
| Relative links in [MarkdownViewer.tsx](../frontend/src/components/Viewer/MarkdownViewer.tsx) use the browser URL, not the folder of the document. | They open the wrong address today. |
| SMB files need a sign-in header. A normal image address gives `401`. | Load images through the authenticated content service. |
| Live search has safe, link-free traversal and NDJSON streaming for SMB, and for local drives on Windows and Linux. macOS has no safe traversal. | Reuse it for the scan. Exclude macOS local drives. |
| This traversal returns the size and modified time of each file without opening it. It does not return the created time. | Find changed notes from the listing. Add the created time. |
| The directory index of Sambee tracks folders only. | It cannot find changed notes. |
| Viewer content uses `no-store`, and sign-out deletes saved tabs and drafts. | The cache is the first note data on disk. It needs its own rules and documentation. |
| The Markdown editor has edit mode, edit locks with heartbeats, a leave question, and a choice for a changed file, for SMB and local drives. | Reuse the leave question and the choice for a changed file. A base needs the lock only during a save, as a cell does. |
| The viewer has one slot. A note replaces the base, and Close goes to the file list. | A note from a base needs a return target. |
| Settings can open on top of a viewer through the browser history. Sign-out then ends the session without a question about unsaved changes. | Settings must not open on top of a viewer. |
| Companion can be older than the web app. | Use a new route, and show "Update Sambee Companion" if it is missing. |

**Measurements**

- Engine: 33 ms for 5,000 synthetic notes and 194 ms for 50,000.
- SMB, IndexedDB, and the table: see [Results of stage A](#results-of-stage-a).

## Architecture

```text
Browser
  Base viewer (table UI)
      |  rows, groups, summaries, progress
  Bases worker  <-->  Note cache (IndexedDB)
      |  parse notes, resolve links, run queries
  Scan client
      |  list files, read new and changed notes
      +--> Sambee backend   --> SMB share
      +--> Companion        --> local drive
```

**Main rule:** the backends send file facts and note text. They do not parse YAML, tags, links, or `.base` files. One TypeScript implementation does this, so SMB and local drives give the same result.

| Path (proposed) | Responsibility |
|---|---|
| `frontend/src/bases/engine/` | Expressions, functions, queries, and `.base` reading and writing |
| `frontend/src/bases/notes/` | Frontmatter, tags, and links in note text. The Markdown preview uses the same code. |
| `frontend/src/bases/bases.worker.ts` | Updates, queries, and message protocol |
| `frontend/src/bases/noteCache.ts` | Records in IndexedDB, and the rules to delete them |
| `frontend/src/bases/tagSuggestions.ts` | Collect, match, and sort tags. All places that suggest tags use it. |
| `frontend/src/bases/expressionSuggestions.ts` | Find what fits at the cursor in a filter or a formula |
| `frontend/src/bases/ui/` | Table, toolbar, menus, and states |
| `frontend/src/components/Viewer/BaseViewer.tsx` | Viewer shell |

### Engine

- Copy commit `8dcafb67819ca61952a6c53bcb555c2b63aa86c6`. Keep its MIT license text, and record the source in a `README.md` in the engine folder.
- Copy the general test fixtures. **Do not copy** `kthalatir.json` or the `vault/` folder, because they contain private data. Check the other fixtures before the import.
- First copy the source without changes, then change it. The recorded commit makes a comparison with the original possible.

| Change after the import | Reason |
|---|---|
| Replace `js-yaml` with `yaml` (ISC, no dependencies) | Keep comments and unknown settings in a base |
| Return typed values and error codes | Dates, numbers, and messages use the language and region of the user |
| Find `file.backlinks` in the base and in all formulas that it uses | Show "not supported", not a wrong result |
| Treat a missing `file.ctime` as empty | The engine shows "Invalid Date" today |
| Show `html()` as text, and do not load images from `image()` | A shared `.base` file is untrusted |

Keep `dayjs` only for the `format()` function.

**Slow expressions:** if a query does not answer in 2 seconds, stop the worker and name the expression. **Retry** loads the records from the cache and runs the query again. The source editor search already works this way.

**Restart of the worker:** the table already has messages for errors, **Retry**, and a restart with **Refresh** if a base does not open. The real worker must use them. If the request for the worker script hangs, the browser lets a second request with the same address wait for it. Thus, a restart needs another address.

### Scan

**Scope:** go up from the folder of the base to the first folder with an `.obsidian` folder. If there is none, use the folder of the base. Never go above the connection path or the drive root.

**Two requests:** an update lists all files, then reads only the notes that are new or changed.

| Request | Result |
|---|---|
| `POST .../note-list/v1` | Finds the scope and streams it as the first record. Then streams path, size, created time, and modified time of each file. It does not open files. |
| `POST .../note-read/v1` | Streams the text and the file facts of the `.md` files that the browser names |

The last record of each stream says if the result is complete, or why not.

- Update all notes in the scope. Do not evaluate filters on the server.
- Skip folders that start with a dot. Do not follow links or reparse points.
- For each path in a read request, do the same path and link checks as for the list. Accept only `.md` files.
- Take the file facts before the text. If the note changes during the read, the next update finds it.
- Share read, write, and delete access while a note is open, so other programs can save.
- Use the modified time and the size to find changes. Never use the created time for this. It can be missing, and a copy or restore can change it.
- A note that cannot be read is in the result with an error. It does not stop the update.
- If a parent folder denies access, the request fails with a clear error.
- If a subfolder denies access, the list names it and continues. The list can still be complete, and the cache removes the records in this folder. After any other folder error, the list is incomplete.
- Check authorization during the stream, and stop when the user closes the base, as live search does.
- Companion on macOS returns `platform_unsupported`.
- Python and Rust share limits and test fixtures in `shared/note-scan/`.

**Limits:** the measurements in stage A confirm the values. At the measured speed, 20,000 notes take about 20 seconds in a local network, and about 90 seconds with a delay of 20 ms.

| Limit | Start value | Checked by |
|---|---|---|
| Files in a scope | 100,000 | Server |
| Notes in a scope | 20,000 | Server |
| Notes in one read request | 200 | Server |
| Text from one note | 1 MiB | Server |
| Time for one update | 10 minutes | Browser |
| Requests at the same time | One for each user and connection, and 8 on the server. Others wait. | Server |

"Server" means the Sambee backend or Companion. **A partial result must never look complete.**

**Read method**, chosen from the measurements in stage A:

- Read each note with one combined request (`SmbDirectoryRead.read_small_file`). List each folder with one combined request (`SmbDirectoryRoot.read_listed`).
- Use 8 parallel workers for each read request. Each worker takes a complete folder, because opening the parent folder safely needs several requests.
- Use one lease of the SMB connection for the complete request. The normal reader uses two leases for each file, and the limit is 16 for each source.
- Send the files of the list in groups of up to 64, and check the authorization one time each second. One message and one check for each file, as in live search, would need about 49 seconds for 100,000 files. Groups need less than 1 second.

**Records, not text:** after the worker parses a note, it keeps one record with the file facts, properties, tags, links, embeds, and read or parse errors. It then releases the note text. Queries use only these records.

### Note cache

The worker keeps the records in IndexedDB, with one entry for each note. The facts of all files are one entry. The data belongs to one account, one connection, and one scope. It includes the facts of files that are not notes, because queries and links use them.

**Open a base:**

1. Start the list request. Its first record confirms the access and gives the scope.
2. Show the rows from the cache for this scope immediately.
3. Compare the list with the cache. Read a note if it is new, if its size or modified time is different, or if the last read failed. A note above the size limit does not count as failed. Save the records after each read request.
4. If the list is complete, remove the records of deleted files. **Never remove records after an incomplete list.**
5. Run the query again. Change the table only if the results are different.

If an update stops, the saved records stay. The next update continues from there. The cache remembers if a scope was never read completely, so that its rows show as incomplete.

**After a save in Sambee:** when the Markdown or text editor saves a note, read this one note again and replace its record in each cached scope that contains it. It goes before the next read request of a running update. If this read fails, the next update corrects the record. Changes by other users, other programs, or another browser appear with the next update.

**When an update starts:** when a base opens, with **Refresh**, for [tag suggestions](#tag-suggestions), and [automatically while a base is open](#automatic-updates). The worker keeps the records of the base in memory while the user reads a note from it.

**Rebuild:** a program can change a note and keep its size and modified time. This is rare. **Rebuild** in the More menu deletes the data of the scope and reads all notes again. The name in the menu is **Refresh all notes**, and the tooltip says that Sambee reads every note again.

| Event | Cache |
|---|---|
| Session expires, or the user signs out | Keep on disk. Stop the worker and clear the memory. |
| Another account signs in | Keep, but never show it. Each account sees only its own data. |
| SMB connection is deleted, or the user loses access to it | Delete the data of this connection when Sambee detects it |
| Companion refuses the site, because the pairing ended | Keep on disk, but do not show it until Companion permits the access again |
| Local drive is missing, or Companion does not run | Keep. This is not a loss of access. |
| A scope is not used for 30 days | Delete the next time Sambee runs |
| New version of the parser or the record format | Delete everything, and read again |
| **Clear stored note data** in the account settings | Delete all data of this account in this browser |
| Browser storage is full, blocked, or cleared by the browser | Work in memory and write a log entry. The base opens, but the next opening is slow. |

**Privacy:** a person who can use the same browser profile can read the cache with the developer tools, also after sign-out. It contains file names, properties, tags, and links, but no other note text. The user guide must say this, and recommend a private window or **Clear stored note data** on a shared computer.

### Tag suggestions

Users must find and reuse existing tags easily. Without this, different spellings of the same tag appear quickly. Sambee suggests tags in all places where a user can enter one:

| Place | When |
|---|---|
| **Add tag** dialog | Immediately, with the most used tags. Then for each character. |
| `tags` cell in a table | Same as the dialog |
| `tags` property in the editor | While the user types a value |
| Note text in the editor | After `#` and one character. Not in headings, code, links, or addresses. |

**Behavior:**

- Ignore upper and lower case. First show tags that start with the text, then tags with a part that starts with it (`read` finds `inbox/to-read`), then tags that contain it. In each group, the most used tags come first.
- Show how many notes use each tag, and highlight the match. Do not suggest tags that the note already has.
- Use the existing spelling. If `design` exists and the user enters `Design`, use `design`. If several spellings exist, use the most frequent one.
- In the dialog and in cells, the last entry is **Create "web-design"**, if this tag does not exist. Thus, a new tag is always a clear choice. An exact match is always the first entry.
- Include the parents of nested tags: `inbox/to-read` also gives `inbox`.
- Everything works with the keyboard: arrow keys, `Enter` or `Tab` to accept, and `Esc` to close the list. In the note text, the user can continue to type and ignore the list.

**Source:** the tags in the note cache, from properties and note text. No new storage is necessary. Suggestions come from memory and never wait for the server.

- If the note is in a vault, use the tags of the vault. Start one update when the user opens **Add tag** or edits a note for the first time in a page session. Show the tags that are already known, and add new ones when they arrive.
- If there is no vault, use the cached scopes of bases that contain the note. **Never scan a folder only for suggestions,** because it can be a complete share. If there is no data, say "Sambee suggests tags in Obsidian vaults and in folders where you opened a base."
- The list request accepts a note as the start. If it finds no vault, it says so and lists nothing.
- A saved tag is available immediately, because Sambee updates the record after each save.

In the editor, use the existing completion in [buildMarkdownAutocomplete.ts](../frontend/src/components/Editor/buildMarkdownAutocomplete.ts). In the dialog and in cells, use the MUI `Autocomplete` component, which Sambee already uses.

## Table UX

### Principles

1. **Fast to read.** Data comes first. Borders, icons, and colors stay quiet.
2. **Stable.** Rows, columns, and controls do not move unless the user causes it.
3. **Safe to explore.** Sorting, grouping, filtering, and resizing never change a file. Only **Save view** writes the base. A cell changes only after a clear action to edit it.
4. **Honest.** Loading, partial, old, and failed states are always clear.
5. **Complete with the keyboard.** Every action works without a mouse.
6. **Native to Sambee.** Use the existing toolbar, themes, menus, dialogs, and row sizes.

### Layout

```text
+--------------------------------------------------------------------------+
| Projects                                              [Search] [...] [X] |
| [View: Active v] 42 results   [Sort v] [Group v] [Filter v] [Columns v]  |
+------------------------+-------------+--------------+--------------------+
| Name                 ^ | Status      | Due          | Tags               |
+------------------------+-------------+--------------+--------------------+
| v In progress  (12)                                                      |
| Website relaunch       | In progress | 14 Jan 2027  | web  design        |
| Price list             | In progress | 20 Jan 2027  | sales              |
| > Planned  (30)                                                          |
+------------------------+-------------+--------------+--------------------+
|                        |             | Earliest     |                    |
|                        |             | 14 Jan 2027  |                    |
+--------------------------------------------------------------------------+
```

- The first bar is the shared viewer toolbar. The second bar has the same order as in Obsidian: the view switcher and the result count at the start, and the controls at the end (**Columns**, then the search field). **Sort**, **Group**, **Filter** (D2), and **Columns** are always visible and stay in place. **Reset view**, **Save view**, and **Refresh** appear before them only when they are necessary.
- In windows that are too narrow, the buttons show only their icons, so that the name of the view stays readable. First, this applies to **Reset view**, **Save view**, and **Refresh**, then also to the other controls.
- The view switcher shows the word "View:" (not on phones) and the name of the view. It is always a button, because its menu also adds and changes views. The commands (`Ctrl+P`) also contain the views and **Columns**.
- The buttons have the same height and position as the buttons in the file browser.
- The header, the group title, the first column, and the summary row stay visible during scrolling.
- The base opens as a full viewer, like PDF and Markdown files.

### Columns

| Type | Alignment | Display |
|---|---|---|
| Name | Start | File icon and name. The name is a link. |
| Text | Start | One line with an ellipsis. The full text is in a tooltip if it is cut. |
| Number | End | User's regional format, with figures of equal width |
| Date, date and time | Start | User's regional format, with figures of equal width |
| Checkbox | Center | Check mark with a text label for screen readers. Users can change it directly. |
| List | Start | Quiet chips, with `+3` if they do not fit |
| Tags | Start | Same chips as lists, without strong colors |
| Link | Start | Display text. A missing target has a different style and a tooltip. |
| Empty | - | Nothing. Do not show "null" or a dash. |
| Formula error | Start | Short "Error" label. The details name the formula and the cause. |

- Each header has an icon for the type, as in Obsidian: file, formula, text, number, date, checkbox, list, tags, or link. The properties list of the Markdown preview uses the same icons.
- All headers are aligned at the start, also above numbers and checkboxes.
- The sort arrow is a small chevron at the end of the header. If several columns are sorted, the arrow also has a number. The width of a column always includes the space for the arrow, so sorting never moves a column and never cuts its name. This costs only 4 px for each column, because most of the arrow is in the padding of the cell. In Obsidian, the column becomes wider when the user sorts it.
- **Columns** shows and hides columns, also with **Hide column** in the column menu. It also lists the properties that are not in the view. The name is always visible, because it opens the note.
- Use the width from the base. Otherwise use the [automatic widths](#automatic-column-widths), then keep them.
- Drag the edge of a header to resize. Double-click the edge to fit the content.
- Drag a header to move the column, with a clear line at the target position.
- Use Obsidian's row heights: short, medium, tall, and extra tall. Short is 32 px on desktop and 48 px on touch screens, as in the file list.

#### Automatic column widths

A table that fits into the window is the goal. These rules apply to all columns without a width from the base or the user:

1. A column is as wide as its cells, its header, and the value of its summary need. The label of the summary does not count.
2. **A few very long texts do not make a column wider.** They are cut, and the tooltip shows them. As in a box plot, a text is an outlier if it is much longer than the middle half of the texts.
3. Numbers, dates, and checkboxes are never cut, because a cut number looks like a different number.
4. If the table is too wide, columns with texts, lists, tags, and links shrink to a minimum for their type. The name shrinks last. Columns shrink only if the table then fits. If not, they stay readable, and the table scrolls sideways.
5. If there is free space, columns with many long cells grow. The other columns stay narrow, because a wide empty column makes a row more difficult to read.
6. When the user changes one width, the other columns keep theirs.

### Sort, search, and groups

- Select a header to sort: ascending, descending, off. Hold `Shift` to add a second sort.
- Search filters the visible columns while the user types and highlights the matches.
- Group titles show the value, the number of notes, and the summaries of the group in their columns, as in Obsidian. Users can collapse one group or all groups.
- Summaries respect the filter and the search.
- Without a sort order, the rows are in the order of their file names, also in groups. If a sort order gives equal values, the rows are in the order of their paths. Obsidian does the same.
- The summary row and the group titles show a small label above each value. If the label does not fit into the column, Sambee shows an abbreviation, for example "Avg.". The tooltip and screen readers always have the full label.
- Search and collapsed groups are temporary. They are never part of the base.

### Change a view

A base has no separate mode for changes. All controls are always available, and the table shows each change immediately.

- **Unsaved changes** are visible only to the user who made them. They stay when the user changes to another view, and when the user opens a note and returns. A reload removes them.
- **Save view** writes the base. **Reset view** restores the saved base. Both appear only if there are unsaved changes, and both apply to all changes. If another view also has changes, the buttons are **Save all views** and **Reset all views**. A dot in the list of the views marks each changed view.
- **Cells are different:** a cell belongs to a note and saves immediately, also while the base has unsaved changes. For this reason, the button has the name **Save view** and not **Save**, and it is next to the controls of the view.
- **Small changes** are the sort order, the group, the selection and the order of the columns, and the widths. Sambee does not ask before it discards them, because a question after each quick sort would be annoying. There is one exception: the user chose **Save view**, but the changes are not in the file, for example because the connection failed. Then Sambee asks also about small changes, because the user thinks that they are saved.
- **Large changes** are all others: summaries, names of columns, and new, renamed, moved, or deleted views. In D2, also filters and formulas. Before these get lost, Sambee asks: **Save**, **Discard**, or **Cancel**. This also applies to **Reset view**.
- **If the user cannot save**, for example on a read-only connection, all controls work, but there is no **Save view** and no question. The user can thus sort, group, and filter for themselves.

**When the user saves:**

| Situation | Behavior |
|---|---|
| The file did not change | Lock the base, write it, and release the lock. The lock is held only during the save, as for a cell. |
| Another program changed the file | The user chooses **Use saved file** or **Keep my draft**. The next **Save view** writes the draft. Sambee does not merge. |
| The base is open for editing in another place, for example in the text editor of Sambee | Say this. The changes stay, and the user can save again later. |
| The save fails | Say why. The changes stay. |
| The layout of the file does not permit the change, for example because of an anchor | The table shows the change, but **Save view** is not available. The message says why and suggests **Open as text**. |
| The file is not UTF-8 | The same, but the message suggests to change the encoding in another program. The text editor of Sambee cannot do this. |

**When another program changes the base:** without unsaved changes, the table shows the new base. With unsaved changes, the table stays as it is, and a message says that the file is different now.

### Select cells

- One cell is the current cell. It has a clear outline. The arrow keys and `Ctrl+C` work from there.
- When a base opens, the current cell is the first name. `Enter` opens the note, and the up and down keys work as in the file list. Users who do not need the other cells can ignore them.
- One click on the name opens the note. One click on another cell makes it the current cell.
- `Enter` or a double-click on another cell starts [editing](#c2-edit-cells). On a link, `Enter` follows it. One click on the text of a link also follows it, because mouse users need a way to do this. A click next to the text makes the cell the current cell.

### Open a note and return

- Select the name, or press `Enter` on it, to open the note. **Open note** is also in the row menu.
- Close and Back return to the base with the same view, scroll position, focused row, search, and sort.
- Extend `ViewerOrigin` in [types.ts](../frontend/src/pages/FileBrowser/types.ts) with the base as return target. Links from one note to another pass it on. Keep the view state in memory next to the records.
- If the user saved the note, the table shows the new values on return. If the note is no longer in the results, move the focus to the nearest row.
- After a reload, there is no return target. Close then goes to the file list.

### Loading

| Situation | Behavior |
|---|---|
| Less than 200 ms | Show no loading indicator |
| No complete data in the cache | Show the toolbar and header immediately, then "Reading notes: 420 of 1,000". Show rows early. |
| Update with rows from the cache | Show the rows immediately, with a small refresh indicator |
| Update without changes | Remove the indicator. Do not change the table. |
| First reading, and the user did not use the table yet | Update the table while Sambee reads |
| First reading while the user works in the table | Do not move the rows. Fill in the new values, and show "New results" with **Show**. |
| New data at a later time | See [Automatic updates](#automatic-updates) |

### Automatic updates

An open base shows the changes of other programs without an action of the user.

- **Check:** the browser repeats the update that **Refresh** starts. This works in the same way with all servers and drives. The backend compresses the list of all files, so that a check for 5,000 files transfers about 0.2 MB, not 0.8 MB. Companion does not need this, because its data stays on the same computer.
- **Time between two checks:** 20 times the duration of the last list, but 3 seconds at least. Thus, a list of 10 ms runs every 3 seconds, and a list of 1 second runs every 20 seconds. After an error, 30 seconds. A return to the window or to the table starts a check immediately. A hidden page does not check.
- **Slow lists:** if two lists one after another need more than 1 second, there are no automatic checks. The table then shows **Refresh** next to **Columns** until the base closes. The next opening measures again. A return from a note reads only the base file.
- **No signs of a check:** the table shows progress only while Sambee reads changed notes.
- **New data:** the table changes immediately, and the current cell stays on its note. If a cell editor, a menu, or the row sheet is open, or while a cell is being saved or a note opens, the new data waits without a message until this ends.
- **Show** is necessary only if the user changed a cell and its row must move or disappear, and during the first reading.

**Limits:** the measurements of stage A give an estimate of the number of files that Sambee can list in 1 second: 10,000 in a local network, 3,500 with a delay of 5 ms, and 1,400 with a delay of 20 ms. In larger folders, users need **Refresh**. A program that keeps the size and the modified time of a note needs **Refresh all notes**.

**Possible later:** the server and Companion could watch the complete folder and report changes. Then, large folders would not need **Refresh**. This needs changes in the backend, in Companion, and in the protocol. Do it only if the checks cause problems.

### Empty and error states

Each state says what happened and what the user can do.

| State | Message | Action |
|---|---|---|
| No notes | "There are no notes in *Projects*." | - |
| Filters remove all notes | "No notes match the filters of this view." | Open **Filter** (D2) |
| Search finds nothing | "No results for *invoice*." | Clear search |
| Invalid file | "This base has an error in line 12: ..." | Open as text |
| Function not supported | "This view uses `file.backlinks`. Sambee does not support it yet." | Open as text |
| Slow expression | "The formula *score* takes too long." | Retry, open as text |
| Limit reached | "Results are incomplete. Sambee read 20,000 notes." | Explain how to use a smaller folder |
| Update takes more than 10 minutes | "Results are incomplete. Sambee read 8,200 of 15,000 notes." | Continue |
| Update failed, with rows from the cache | "Sambee could not update this base. These results are from 14:32." | Retry |
| Some notes not readable or larger than 1 MiB | "3 notes are missing or incomplete." | Show list |
| No access to a subfolder | "Sambee has no access to 2 folders. Their notes are not in the results." | Show list |
| No access to a parent folder | "Sambee has no access to the folder *Clients*." | Open as text |
| Connection lost | "The connection was lost. These results are from 14:32." | Retry |
| Too many requests | "Waiting for another base to finish reading notes." | Cancel |
| Old Companion | "Update Sambee Companion to open bases on local drives." | Open download |
| macOS local drive | "Sambee cannot open bases on local drives on a Mac. Bases on SMB shares work." | Open as text |
| Other layout | "Sambee shows this Cards view as a table." | - |

### Keyboard

| Key | Action |
|---|---|
| Arrow keys | Move between cells |
| `Home`, `End` | First or last cell in the row |
| `Ctrl+Home`, `Ctrl+End` | First or last row |
| `Page Up`, `Page Down` | Move one screen |
| `Enter` | On a name: open the note. On a link: follow it. On a header: sort. On an editable cell: edit. |
| `F2`, `Space`, `Ctrl+Z` | See [Edit cells](#c2-edit-cells) |
| `Left`, `Right` on a group title | Collapse or expand |
| `Shift+F10` or menu key | Open the row or column menu |
| `Ctrl+C` | Copy the cell text |
| `Ctrl+F` | Search |
| `Ctrl+S` | **Save view** |
| `Ctrl+P` | Commands |
| `Ctrl+R` | Refresh |
| `Esc` | Return from a control above the table to the table. Then clear the search. Then close the base. |

Move and resize columns with the keyboard through the column menu. Define all keys in [keyboardShortcuts.ts](../frontend/src/config/keyboardShortcuts.ts).

### Phone and narrow windows

- Keep the table. The name column stays visible, uses 45% of the width at most, and the other columns scroll sideways.
- Tap a row to open a sheet with all its properties and an **Open note** button.
- Put sort, group, filter, and columns in one sheet. Use the existing phone toolbar.
- Touch targets are at least 44 px.

### Accessibility

- Use the ARIA `grid` pattern, or `treegrid` for grouped tables. Give the full row and column counts, because only visible rows are in the page.
- Announce sort changes, result counts, and the end of loading. Do not announce each progress step.
- Do not use color as the only signal. Support forced colors, reduced motion, 200% zoom, and right-to-left text.

### Performance targets

These are targets, not measurements.

| Action | Target |
|---|---|
| Open a base with 5,000 notes in the cache | Rows visible within 500 ms, including the access check |
| Return from a note to a base | Rows visible within 200 ms |
| Sort or search 5,000 notes | Result within 100 ms |
| Show tag suggestions from 20,000 notes | Within 50 ms after a key press |
| Scroll 20,000 rows and 20 columns | No visible gaps, close to 60 frames per second on a normal laptop |

Use `@tanstack/react-virtual`, which is already in the project. Do not add a data-grid library.

## Stages

| Stage | Content | Result of the review |
|---|---|---|
| [Bug fix](#bug-fix-protect-yaml-data) | Protect YAML data | Can be released alone |
| [A. Checks](#stage-a-checks) | Test data, table with generated data, measurements | The table is approved, and the read method is chosen |
| [B. Notes](#stage-b-notes) | Properties, commands, note cache, tag suggestions, links | The cache works in real use |
| [C. Bases](#stage-c-bases) | Table with real data, and cell editing | Reading and writing notes is safe |
| [D1. Save a base](#d1-edit-view-and-saving) | Safe saving of a base, columns, sort, groups, summaries, and views | A base keeps everything that the user did not change |
| [D1b. One mode](#d1b-one-mode-for-a-base) | Remove the separate **Edit view** | Changing a view is as simple as in Obsidian, and the file stays safe |
| [D2. Filters and formulas](#d2-filters-and-formulas) | Field with suggestions, filters, and formulas | Beginners can use it without YAML |
| [D3. New base](#d3-new-base-and-completion) | Create a base, settings on top of a viewer, and the user documentation | The feature is complete |

**Way of working:**

- An AI agent does the work, one step after another. There is no parallel work.
- Stop only at the end of the bug fix and of each stage. D1, D2, and D3 count as stages here. The user then tests, reviews, and commits. The agent does not commit. It gives the user a list of the changes, grouped by topic, so that the user can make separate commits.
- During a stage, run only the tests for the changed code. At the end of a stage, run all tests one time, and complete the translations and the documentation.
- Between stages, all existing functions work, and users see no incomplete feature.

### Test data

**Recipe collection:** create the folder `Recipes` on the demo connection, with one note for each recipe and the file `Recipes.base`. The agent and the user use it for all tests with real data. **It stays there when the work is complete.**

- About 40 recipes, with short texts written for this purpose. Do not copy recipes from other sources.
- Put the recipes in a few subfolders, for example `Main dishes`, `Desserts`, and `Basics`.

| Part | Content |
|---|---|
| Text | `cuisine`, `course`, `status` (for example "To try", "Tested", "Favorite") |
| Number | `servings`, `prep_minutes`, `cook_minutes`, `rating` |
| Date | `last_cooked` |
| Checkbox | `vegetarian` |
| List | `ingredients`, `aliases` |
| Tags | In properties and in the text, with nested tags such as `diet/vegan` |
| Links | Between recipes, for example to a basic sauce, with `[[...]]` and relative links |
| Images | A few images that are created for this purpose |
| Normal gaps | Some recipes have empty or missing properties, a long name, or a long text |

`Recipes.base` has these views: all recipes, quick recipes (a filter on the formula for the total time), recipes grouped by cuisine with the average rating, and recipes to try. Use only functions that Obsidian supports.

**Vault:** the user creates an Obsidian vault in the `Recipes` folder by hand, before stage B starts. The agent never creates or changes `.obsidian`. The user compares the results with Obsidian, because the agent cannot run it.

**Rules for tests:**

- If a test changes a recipe or the base, restore it after the test.
- Damaged files and other special cases belong in the automated tests, not in the collection. Automated tests use their own data, because CI has no access to the demo connection.
- The measurements need up to 5,000 generated notes. Put them in a separate folder outside `Recipes`, and remove this folder after the measurements.

### Bug fix: Protect YAML data

This is a small bug fix for the current version. It is useful even without bases.

**Problem:** Sambee converts list markers and table line breaks to one common form when it opens a Markdown file. It does not recognize the YAML block at the top, so it converts the text there too:

```yaml
---
title: Website relaunch
note: |
  * Important
  3. third step
---

* First item in the document
```

| Place | Before | After | Correct? |
|---|---|---|---|
| Document text | `* First item` | `- First item` | Yes, this conversion is intended |
| Property `note` | `* Important` | `- Important` | No, the stored value changes |
| Property `note` | `3. third step` | `1. third step` | No, the number is wrong |

**Effect today:**

- The file changes only when a user edits and saves it. Opening it is safe.
- Only multi-line text that looks like a list or a table is affected. Normal properties and simple YAML lists do not change.
- With bases, the effect is larger, because they read and show these values.

**Fix:**

- Keep the conversion for the document text.
- Add the package `remark-frontmatter` to `package.json`.
- Create one shared list of Markdown plugins that includes it. Use this list in all five places that parse Markdown today:
  - [markdownTableCellLineBreaks.ts](../frontend/src/components/Viewer/markdownTableCellLineBreaks.ts)
  - [MarkdownViewer.tsx](../frontend/src/components/Viewer/MarkdownViewer.tsx)
  - [markdownDocumentPreviewModel.ts](../frontend/src/utils/markdownDocumentPreviewModel.ts)
  - [markdownDocumentPreview.tsx](../frontend/src/utils/markdownDocumentPreview.tsx)
  - [markdownSyntax.ts](../frontend/src/utils/markdownSyntax.ts)
- The conversion then skips frontmatter, as it already skips code blocks.
- The prepared tree already transports YAML blocks correctly, so its protocol does not change.

**Found during the work:**

- The table extension of the editor changes tables by itself after each edit, also in YAML. If a blank line follows the table in a property, it removes the indentation, and the YAML is then invalid. The editor now treats the YAML block as one unit ([codeMirrorFrontmatter.ts](../frontend/src/utils/codeMirrorFrontmatter.ts)).
- If the first line is `---` and there is no closing line, `remark-frontmatter` loses all lists and quotes in the document. Thus, Sambee uses it only if the block is closed. All five places use one shared plugin, not a list ([remarkMarkdownSyntax.ts](../frontend/src/utils/remarkMarkdownSyntax.ts)).

**Change in the preview:** it no longer shows the properties as broken text. Until stage B adds the properties list, the preview does not show them at all. They stay visible in the editor.

**Tests:**

- List markers, numbers, tables, `<br>`, comments, and aliases in YAML do not change.
- Lists and tables in the document text are still converted.
- A `---` line later in the document is still a horizontal line, not frontmatter.
- The prepared tree and the normal parser give the same result for a file with frontmatter.

**Exit:** opening, editing, and saving a file never changes a property value, unless the user edits it.

### Stage A: Checks

1. **Test data:** create the [recipe collection](#test-data).
2. **Table with generated data:** build the real table component in `frontend/src/bases/ui/`, not a separate prototype. It gets generated data through the same messages as later from the worker: 50, 5,000, and 20,000 rows, long text, empty cells, many tags, and groups. Include cell selection and a simulated cell edit. Open it only in the development build.
3. **Measurements:**
   - Measure the list and the reads separately, with 1,000 and 5,000 notes in nested folders, on SMB and on a local drive on Linux, with the safe read method. Repeat the SMB test with added network delay, and with requests from two accounts.
   - Measure the time to load 5,000 and 20,000 records, and 100,000 file facts, from IndexedDB.
   - Browsing and file search must stay usable during an update.
   - Confirm the limits.
4. **[File operation review](#file-operation-review)**

#### Results of stage A

The table opens at `/dev/bases` in the development build. The page has data with 0, 50, 5,000, and 20,000 rows, a slow first reading, and a button that changes notes.

| Table, production build | Target | Result |
|---|---|---|
| Sort 5,000 notes | 100 ms | About 80 ms |
| Search 5,000 notes | 100 ms | 20-50 ms |
| Scroll 20,000 rows and 20 columns | No gaps, about 60 frames per second | No gaps, 60 frames per second |
| First display of 5,000 / 20,000 rows with 20 columns | - | About 320 / 420 ms |

| IndexedDB, Chromium and Firefox | Result |
|---|---|
| Load 5,000 / 20,000 records | About 30 / 115 ms |
| Load the facts of 100,000 files | 30-70 ms |

| SMB with the new methods, 8 workers | No added delay | +5 ms | +20 ms |
|---|---|---|---|
| List 5,000 files in 121 folders | 0.5 s | 1.4 s | 3.6 s |
| Read 1,000 notes | 1.0 s | 2.1 s | 5.3 s |
| Read 5,000 notes | 5.1 s | 9.0 s | 21.7 s |

- With the old methods and +20 ms, the list needed 43 seconds, and 1,000 notes needed 65 seconds.
- Two accounts that read at the same time share the connection equally.
- During an update, opening a folder takes about 30 ms, not 10 ms. File search for 5,000 files takes 1.2 seconds, not 0.5.
- Local drive on Linux: 10 ms for the list and 30 ms for 5,000 notes. No change is necessary.
- Not measured: local drives on Windows. The agent cannot run them.

**Exit:** the user approves the table on desktop and phone, in both themes. The read method is chosen from the measurements. Without added delay, the first opening with 1,000 notes takes 10 seconds at most, and 5,000 notes from the cache meet the [performance target](#performance-targets).

#### File operation review

Bases read many small files. This shows costs that are easy to miss when a user opens one file. Use it to find slow or wasteful steps in the shared file code, for SMB and local drives. **Limit the review to the steps that a note read uses.** Other findings become separate tasks.

**Measure for each file:** the number of network requests or system calls, and the time to list, wait, open, check, read, close, send, and parse. Extend the request counter `SmbDirectoryIo` in [directory_traversal.py](../backend/app/services/directory_traversal.py) for this. Compare the safe read with a normal read.

**Results:**

| Candidate | Before | Now | Decision |
|---|---|---|---|
| Safe read of a small SMB file | 6.3 requests for each file, 330 files per second | 1.3 requests, about 760-990 files per second | **Changed.** The check of the file ID, the path, and the attributes uses the same handle as the read. |
| List of folders (found during the work) | About 15 requests for each folder, more for deep folders | 1 request for each folder. Live search for 5,000 files takes 0.4 seconds, not 2.4. | **Changed.** File search uses this now. |
| Size of SMB reads | A file of 2 KB reserved 64 credits | 1 credit, same speed | **Changed** for viewers and downloads |
| File sharing | Other programs could not delete or rename an open file. On Windows drives, they could not save it. | They can do all of this. | **Changed** for SMB and Windows drives |
| Threads in the backend | Three or more jobs for each small file | One job with the combined request | **Changed** with the combined request. Other reads stay the same. |
| Result stream | About 0.5 ms for each result, mostly for the authorization | - | **Not changed.** Live search stops after 1,000 results at most. The list request in stage B sends groups. |
| Companion on Linux | One open and a few checks for each file, 6 microseconds | - | **Not changed** |

**Rules:**

- Improve the shared code, not a special path for notes, so that viewers, downloads, search, and copy can use it too.
- Change one thing at a time, and measure before and after. Keep a change only if it helps.
- Keep each change separate, so that it is easy to review and to undo.
- Add tests that check the number of requests for each file. Do not test the time, because it is different on each system.

### Stage B: Notes

This stage improves work with notes, also for users without bases. It also tests the note cache in real use before the table needs it.

#### B1. Properties and viewer commands

- In the preview, show the properties as a compact, read-only list above the document. Do not print it.
- In the editor, highlight the YAML. Use the YAML parser inside the block that [codeMirrorFrontmatter.ts](../frontend/src/utils/codeMirrorFrontmatter.ts) already recognizes. Do not use `yamlFrontmatter`: it shows a complete document as YAML if the first line is `---` and there is no closing line. Users change and remove properties there.
  - Continue lists in YAML with `Enter`. The bug fix stopped this, because the editor does not read these lines as Markdown now.
  - Check that completion works in the complete document.
  - Add `@codemirror/lang-yaml` to `package.json`.
- Add a command palette that opens with `Ctrl+P` inside a viewer, with a `viewerCommands.ts` registry like [browserCommands.ts](../frontend/src/config/browserCommands.ts). Include the existing viewer actions. On phones, new commands are in More actions.

| Command | Behavior |
|---|---|
| Add property | Choose a name, type, and value |
| Add tag | Add to the `tags` list. Reject invalid tags with a clear reason. Show [suggestions](#tag-suggestions). |
| Add alias | Add to the `aliases` list |

- Each command opens a small dialog and inserts the YAML into the open draft. It changes only the affected lines. Undo, Save, and edit locks work as before.
- From the preview, a command first starts editing. In the file list, the commands work for a focused `.md` file.
- If the YAML is invalid, do not change the text. Show the error with its line.

#### B2. Note cache and tag suggestions

1. List and read requests in the backend and in Companion, with the read method from stage A and shared fixtures
2. Worker and note parser, without queries
3. Note cache, with the update after a save, the rules to delete data, and **Clear stored note data**
4. [Tag suggestions](#tag-suggestions) in the **Add tag** dialog and in the editor

- During the first update, the dialog shows "Reading notes: 420 of 1,000" and the tags that are already known.
- If an update fails or is not possible, for example with an old Companion or on a local drive on a Mac, the dialog gives the reason. The user can always enter a tag without suggestions.

#### B3. Links between documents

- Resolve relative links and images against the folder of the document, and open linked documents in Sambee. External links and headings stay as today.
- Render `[[note]]`, `[[note|text]]`, `[[note#heading]]`, and `![[image.png]]`.
- **Find a `[[note]]` on click:** try the path from the document, then the path from the root of the vault, then the same folder. If there is no match, use the note cache of the vault. If the cache is not complete, use the existing file search. For several matches, let the user choose. If there is none, say so. This needs no new server code.
- On macOS local drives, file search is not available. Say this if the other steps find nothing.
- After `[[`, suggest the files of the vault from the note cache, with files of the current folder first. Without a vault, suggest the files of the current folder.
- Block unsafe protocols, and paths outside the connection.

**Images:** one component loads local images with `readViewerContent`, 4 at a time, when the document opens. It uses an `<img>` element with an object URL and releases it on close. External images load as today, without sign-in data. A failed image shows a placeholder. Print uses the images that are loaded.

**Exit of stage B**, in the recipe vault:

- A user adds an existing tag and a new tag with the keyboard only, saves the recipe, and sees both in Obsidian.
- The second use of the suggestions shows all tags immediately, also after sign-out and a new sign-in.
- Links and images between recipes work in Sambee and in Obsidian.

#### Results of stage B

All steps of B1, B2, and B3 are implemented for SMB connections and local drives. The agent tested the recipe vault on the demo connection (SMB), on desktop and phone, in both themes. Automatic tests check the local-drive requests on Linux. The agent did not test Obsidian, Windows, or macOS, because it cannot run them.

These parts are different from the text above:

| Part | Plan | Now | Reason |
|---|---|---|---|
| Find a `[[note]]` without a complete note cache | Use the file search | Request only the file list of the vault. Sambee reads no notes for this. | It is fast, finds each file in the vault, and works the same on SMB and local drives. An old Companion gives the message "Update Sambee Companion". |
| Order to find a `[[note]]` | Path from the document, root of the vault, same folder | The root of the vault first, then the folder of the document, then all other folders. Without a stored list of the vault, the folder of the document comes first. | Obsidian uses this order. Without a list, most links are found with one or two requests. |
| Limit for files | 100,000 files | 100,000 files and folders together | The server must also limit scopes that contain mostly folders |
| Command palette | Markdown viewer | Also the image, PDF, and text viewers | The same shortcut must not open the print dialog in one viewer and commands in another |
| Links in ZIP archives | Not decided | Links are plain text. Images work. | A link from an archive member needs a different target. Users can extract the archive. |
| Heading of a link | Not decided | In the history entry, not in the address | Back and a reload show the same place. The address of a file stays the same. |
| Suggestions in the editor | `Enter` or `Tab` accepts | Only `Enter` accepts. `Esc` closes the list. | `Tab` must not insert a suggestion when the user wants to indent a list. The other suggestions in the editor work the same. |

**Changes after the manual review of stage B:**

| Finding | Now |
|---|---|
| A save could overwrite the changes of Obsidian without a warning. | Each file has a revision (modified time and size). A save writes only if the revision is the same. Otherwise, the user chooses a version. |
| A change in Obsidian was visible only after the user opened the note again. | An open Markdown or text file follows changes by other programs. Unsaved text is never replaced. |
| A click on a link was slow and caused a flash. | The stored file list of the vault comes first. The new note is loaded before the old one goes away. |
| `E` and `Esc` were slow. | `Esc` does not wait for the lock release. The development server keeps connections open. |
| The list of properties was hard to read. | It has a heading, an icon for each type, and colored tags. |

**Changes after the code review of stage B:**

| Finding | Now |
|---|---|
| **Add tag**, **Add property**, and **Add alias** could damage a note that another program changed while the dialog was open. | The dialog calculates the change from the current text. |
| **Add tag** deleted parts of `tags: 2024` or `tags: R&D, web` that are not valid tags. | All parts stay. |
| After a save without a reported revision, the next save could overwrite the changes of another program. | Sambee compares the text of the file first. |
| A scan request that waited for its place could send notes after the user lost access. | The server checks the access before the first record. |
| New files were not found until a reload of the page. | Sambee lists the vault again if a link has no match. Suggestions use a list that is one minute old at most, plus the time for the new list. |
| `[[B]]` opened `B` in the folder of the document, but Obsidian opens `B` in the root of the vault. | Same order as Obsidian. |
| Each image in a document listed the complete vault. | Questions that arrive together share one list. |
| Tags of a vault in a hidden folder were not available. | Read requests accept notes in hidden folders. |
| Table: the editor moved to another note if a new sort result arrived, and an incomplete date deleted the stored date. | The editor belongs to the note. An incomplete date or number is not saved, and a message explains it. |

For stage C, the worker, the note cache, and the scan requests are ready. Not included until stage C, because only bases need them: **Rebuild**, scopes without a vault, and queries.

### Stage C: Bases

#### C1. Table with real data

1. Engine copy, then engine changes
2. Queries in the worker, and link resolution for all notes
3. Scopes without a vault, also for tag suggestions, and **Rebuild**
4. `base` viewer type in [FileTypeRegistry.ts](../frontend/src/utils/FileTypeRegistry.ts), [routing.ts](../frontend/src/pages/FileBrowser/routing.ts), and [viewerPreferences.ts](../frontend/src/pages/FileBrowser/viewerPreferences.ts)
5. Connect the table from stage A to the worker, and complete keyboard, sort, search, groups, and summaries
6. Open a note and return
7. All states, phone layout, and accessibility checks

**Open as text** is always available. Register the viewer as the last step of stage C, after cell editing, so that users never see an incomplete feature.

#### C2. Edit cells

A cell edit changes one property of one note. It saves immediately, without a **Save** button.

**Which cells:** only note properties, for example `status` or `tags`. These cells are read-only:

- File facts such as `file.name` and `file.tags`, and formulas
- Nested values and text with several lines
- Notes with invalid YAML, or that are not UTF-8
- All cells, if the user cannot write to the connection

The current cell shows no edit symbol, because `F2`, `Enter`, a double-click, and **Edit cell** in the menu are sufficient. If the user tries to edit a read-only cell, Sambee says why.

| Type | Editor |
|---|---|
| Text | Text field, with the values of this column as [suggestions](#suggestions-in-cells) |
| Number | Number field |
| Date, date and time | Date field with a calendar |
| Checkbox | Change it directly |
| List | Chips, with the values of this column as suggestions |
| Tags | Chips, with [tag suggestions](#tag-suggestions) and the same rules as **Add tag** |
| Link | Text field with the name of the note, and notes as [suggestions](#suggestions-in-cells) |

The type comes from the current value. For an empty cell, use the most frequent type in the column. If the column has no values, the user chooses the type, as in **Add property**.

| Action | Result |
|---|---|
| `Enter`, `F2`, or double-click on a cell | Start editing. On a link, `Enter` follows it, so use `F2` or a double-click. |
| `Space`, or a click on the checkbox | Change the checkbox |
| `Enter`, or a click outside | Save |
| `Tab` | Save, and go to the next cell |
| `Esc` | Cancel |
| `Ctrl+Z` | Restore the value before the last cell edit |

Other keys do not start editing, so an accidental key press cannot change a note. An empty value keeps the property without a value. On phones, the user edits in the sheet of the row.

##### Suggestions in cells

- The list marks the current value with a check mark. It is also the active entry when the list opens, so that the arrow keys start there.
- As soon as the user types, no entry is active. Then `Enter` saves the typed text, not an entry.
- Show at most 100 entries, because a column can have thousands of values. The list always contains the current value.
- Sort the values from A to Z, with the same rules as for a sorted column. After the user types, show the values that start with the text first. Tags keep [their own order](#tag-suggestions), because the list shows the number of notes.

**Links:**

- If the user does not change the text, or selects the same file again, do not write. The cell shows only the display text, so a write would lose the path and the alias of `[[People/Anna Berg|Anna]]`.
- Suggest the files that the column already uses first, from A to Z, then all other files below a line. The table from stage A knows only the notes of the base and the files that the column uses. In stage C, the worker gives all files of the scope.
- If several files have the same name, show their folders.
- The name of a file, in upper or lower case, gives a working link. For another text, the list says "No note with this name". The user can still save it as a link to a missing note, as in Obsidian.
- The worker has the last word on the target of a link. Its answer to the edit contains the value that it stores.
- A new link has no alias. Users change an alias in the note.

##### Save a cell

1. Get the edit lock of the note.
2. Read the note again. If this property is different from the value at the start of editing, do not write. The user chooses **Use saved value** or **Keep mine**.
3. Change only the affected lines, with the code from B1. Keep everything else, including line endings and a byte order mark.
4. Write the note with the revision from step 2, and release the lock. If the revision is different, start again with step 2.
5. Update the record in the cache and run the query again.

- **"Changed" and "saved" are separate.** The worker changes its data in memory and answers immediately. The save runs in the background, so the user can continue, also in the same cell.
- Save one cell at a time, in the order of the edits. If the user changes a cell again while its save waits, write only the last value.
- Keep values that are not saved yet separate from the rows of the worker, so that new data cannot hide them.
- **The save state never moves or fades the content of a cell.** After 1 second, the view bar shows "Saving". A failed save marks the cell only with a color and an outline, and the view bar shows "Not saved" with the column name.
- Values, formulas, and summaries change immediately. **Rows do not move or disappear.** If the order, group, or filter result changed, show "New results" with **Show**.
- If a save fails, keep the input in the cell and show the cause with **Retry** and **Discard**. Closing the base waits for a running save, and asks the leave question if a save failed.
- `Ctrl+Z` uses the same steps, also removes a property that the edit added, and works until the base closes. It restores the original text of the property, for example with the alias of a link.
- Announce "saved" only to screen readers, because the table already shows the new value. Announce errors to screen readers, and mark read-only cells with `aria-readonly`.

**Known limit:** the edit lock stops other Sambee users, but not Obsidian or other programs. The revision finds their changes. Only a program that keeps the time and the size of the file stays unnoticed. On local drives, a program can also write in the very short time between the check and the write.

| State | Message | Action |
|---|---|---|
| Note locked | "*Price list* is open for editing in another place." | Retry, discard |
| Value changed by another program | "The status is now *Done* in the note." | Use saved value, keep mine |
| Note deleted or moved | "*Price list* no longer exists in this folder." | Discard |
| No write access | "You have no permission to change *Price list*." | Discard |
| Connection lost | "The change to *Price list* is not saved. The connection was lost." | Retry, discard |
| Another program changes other parts of the note before each of three attempts | "Another program changes *Price list* again and again. Wait a moment, then try again." | Retry, discard |

**Exit of stage C**, with `Recipes.base`:

- All views show the same results as Obsidian.
- A user changes a status, a date, and a tag in the table with the keyboard only. Obsidian shows the new values, and nothing else in the recipes changed.

#### Results of stage C

All steps of C1 and C2 are implemented for SMB connections and local drives. The backend, Companion, and the shared code did not change. The agent opened the recipe vault on the demo connection (SMB), on desktop and phone, and changed no recipe. Automatic tests write to simulated notes and compare the complete text.

All unit tests pass (6,723), and all browser tests pass in Chromium and Firefox (486 functional tests and 100 speed tests).

**Not tested**, because the agent cannot run them: Obsidian, a real local drive with Companion, Windows, and macOS. Thus, the first condition of the exit is open. The fixtures of the engine contain results of Obsidian 1.15.1. The engine gives the same results, apart from the exceptions in the table.

These parts are different from the text above:

| Part | Plan | Now | Reason |
|---|---|---|---|
| Worker | `bases.worker.ts` | The worker of the note cache from stage B also runs the queries | One worker has all notes in memory only one time |
| First reading | New results wait if the user works in the table | Rows stay in place, but Sambee fills in their values | Otherwise, a user who starts to work early sees empty cells |
| Name column | Not decided | Always the first column | It opens the note, and the focus starts there |
| Formula with a syntax error | Same result as Obsidian | The cell shows the error. Obsidian shows an empty cell. | An empty cell looks like a correct result |
| Sort or group by a formula that is not a column | Same result as Obsidian | Sambee uses the formula. Obsidian ignores it. | The file asks for this order |
| Sort a column with different types, for example numbers, dates, and lists | Same result as Obsidian | The order can be different | The comparisons of Obsidian contradict each other |
| Average in the summary row | Same result as Obsidian | Sambee ignores empty cells. Obsidian counts them as 0. Formulas with `mean()` are not changed. | 34 of 43 recipes have a rating. The average is 4.38, but Obsidian shows 3.47. |
| Bases in ZIP archives | Not in scope | Open as text | Sambee cannot read the notes in an archive |
| No results | - | The message has no action for the filter | **Filter** comes in stage D |
| List edits | Change only the affected lines | Also in an open editor, only the changed part of a list is replaced | The cursor stays in place |

**Changes after the manual review of stage C:**

| Finding | Now |
|---|---|
| The title contained the extension `.base`. | The toolbar and the browser tab show only the name. |
| "43 results in Recipes" repeated the name of the folder. | "43 results" |
| The summary row repeated the number of results. | It contains only summaries, also for the name column. The number of results hid this summary before. |
| It was not clear that the button with the name of the view opens a list of views. | The button has a table icon and the word "View:". See [Layout](#layout). |
| The table shows all columns of the view, as Obsidian does, and often scrolls sideways. | Two changes: the **Columns** button, and [automatic column widths](#automatic-column-widths). In the recipe vault, the view with 11 columns needs 1,425 px instead of 1,947 px. The other views fit into 1,280 px. |
| The headers had no icons, and the sort arrow used much space. | Icons as in Obsidian, and a small chevron at the end of the header |
| The order of the items above the table was different from Obsidian. | The same order as in Obsidian. See [Layout](#layout). |
| Headers of numbers and checkboxes had a different alignment, and moved when the sort arrow appeared. | All headers are aligned at the start and never move. |
| After **Open as text**, `Esc` closed the base. | `Esc`, **Close**, and Back return to the same table. If the user saved the text, the table shows the changes. |
| **Refresh** had its own button with the tooltip "Refresh file list". The difference to **Read all notes again** was not clear. | The table looks for changes automatically. If this is slow, it shows **Refresh**. The More menu contains only **Refresh all notes**. |
| The average contained empty cells, as in Obsidian. | The average ignores empty cells. |
| Labels in the summary row were cut. | The label is above the value. It never makes a column wider, and Sambee shows an abbreviation if the column is too narrow. See [Sort, search, and groups](#sort-search-and-groups). |
| "First" and "Last" were not clear for dates. | "Earliest" and "Latest" |
| Group titles showed the value of a summary, but not what it means. | They have the same label as the summary row, for example "Average". A group without a value has no label. |
| Notes with equal values had a different order than in Obsidian. | The order of their paths, as in Obsidian. Sambee used only the file name before. D1b corrected this for views without a sort order: they use the file name. |
| Changes in Obsidian needed **Refresh changed notes** and then **Update**. | The table shows them automatically. See [Automatic updates](#automatic-updates). |
| Automatic checks must not run if they are slow or expensive. | Sambee measures each list of files. If it is slow, the table shows **Refresh** and does not check. |
| "Update" and "Refresh" are the same word in German and other languages. | The button for "New results" is now **Show**. |
| When the user selected a link, the highlight moved for a moment before the note opened. | The highlight does not move. After the return, the row of the opened note is highlighted. |
| It was not clear why some columns have no summary. | The base defines the summaries, so this is correct. In stage D, users choose them in the column menu. |

**Changes after the code review of stage C:**

| Finding | Now |
|---|---|
| **Refresh all notes** during another update of the same folder could mark incomplete data as complete. | The two updates run one after another. |
| A property that contains itself through a YAML alias stopped the index of the complete vault. | The properties of this note, or this base, are invalid. Sambee shows the line. If the parser fails for a note for any other reason, only this note is missing. |
| A `.base` file with the name `__proto__` could skip the check of the settings. | Sambee ignores this name. |
| If the access ended during a request, the table kept its rows. | Sambee hides the rows, and sends the request again to find the reason. It deletes the stored data only if the connection is not available anymore. |
| After the access ended, suggestions and links still used the stored file names. Other open documents and bases kept their data. | Sambee hides the data of the connection in all places until the server permits the access again. |
| **Refresh all notes** could delete the stored notes after the base closed, after the time limit, or after the access ended. | Sambee checks this immediately before it deletes the notes. |
| Companion opened the drive for a site whose pairing ended while the request waited. | Companion checks the pairing first. |
| After an error of the file server, the other threads of the backend read the rest of their notes. | All threads stop. |
| If another program changed a note again and again, the message was "The connection was lost". | A message that gives the correct reason |
| The editor for tags in the table did not show the number of notes, the matching text, and **Create**. | The same list as in **Add tag** |
| On a phone, an editor or a menu could stay open for the next note. | The next note always starts without them. |

The user approved that stage D saves the selection of the columns in the base and adds other properties as columns. Until then, the selection is temporary.

For stage D, the engine reads `.base` files, but it cannot write them. The write code of the original package was not copied, because it writes the complete file again and loses all comments.

### Stage D: Create and change bases

Stage D has four parts. The user tests, reviews, and commits after each part, because the review of a large stage is difficult.

| Part | Content | Main risk |
|---|---|---|
| D1 | **Edit view**, safe saving, columns, sort, groups, summaries, and views | Sambee changes parts of a `.base` file for the first time. Users could lose comments, unknown settings, or nested groups. |
| D1b | One mode: no separate **Edit view**. Changes stay unsaved until **Save view**. | Users edit cells while the base has unsaved changes. D1 prevented this. |
| D2 | Expression field, filters, formulas, and **Only show** in the cell menu | Suggestions at the cursor in incomplete text need their own code. This is the largest part. |
| D3 | **New base**, settings on top of a viewer, and the user documentation | The rule for settings applies to all viewers |

- **All users see the controls of D1 when D1b is complete.** The switch for the development build goes away, because two different ways to sort would double the code and the tests. If there is a release before D2, users can change everything but filters and formulas. If there is a release before D3, move the user guide and What's New for these controls to this release.
- Update the developer guide in each part. The user guide and What's New follow in D3.

#### D1. Edit view and saving

> D1 is implemented with a separate **Edit view**. [D1b](#d1b-one-mode-for-a-base) replaces this mode. The text of D1 stays here as a record. For the target, see [Change a view](#change-a-view).

Start with the code that writes a base, and test it before the user interface uses it. See [Save a base](#save-a-base).

**Edit view:** it works like the Markdown editor and uses the same code for the edit lock, the leave question (**Save**, **Discard**, **Cancel**), and the read-only and locked messages.

- **Columns:** show, hide, move, resize, and rename. Use the **Columns** menu from stage C. In **Edit view**, it saves the selection in the base, and also lists the properties that are not in the view. They are below a line, from A to Z. **Sort** and **Group** list the properties in the same order. A new name changes only the display name.
- **Sort and group:** add, remove, and reorder.
- **Summary:** the column menu contains **Summary**, with **None** and only the choices that fit the type of the column. Thus, a date column does not offer "Sum". The list also contains the custom summaries of the base. Users change their formulas with **Open as text**.

  | Type | Choices |
  |---|---|
  | Number | Average, Median, Sum, Min, Max, Range, Standard deviation |
  | Date, date and time | Earliest, Latest, Range |
  | Checkbox | Checked, Not checked |
  | All types | Empty, Not empty, Different |

- **Views:** add, rename, duplicate, reorder, and delete.
- The table shows each valid change immediately. Opening a note asks the leave question first, as in the Markdown editor.

Filters and formulas stay as they are in the file until D2.

##### Save a base

Read the file again before writing. If it is different from the version at the start of editing, the user chooses **Use saved file** or **Keep mine**. **Keep mine** writes the user's complete version. Sambee does not merge. Keep comments and unknown settings of the version that the user edited. Do not change the text of expressions that the user did not edit. Block changes while the save runs.

**Exit of D1**, in the recipe vault:

- A user changes the columns, the sort order, a group, a summary, and a view. Obsidian opens the base and shows the same result.
- Comments, plugin settings, nested groups, and expressions stay in the file without a change.
- If another program changed the base in the meantime, Sambee asks before it replaces anything.

#### Results of stage D1

All steps are implemented for SMB connections and local drives. The backend and Companion did not change. **Edit view** is visible only in the development build.

`editBase.ts` changes one setting and replaces only the lines of this setting. The tests compare the complete file, with comments, unknown settings, and nested groups. The agent also changed and saved `Recipes.base` on the demo connection. Only the changed settings were different in the file. After the test, the agent restored the file.

All unit tests pass (6,965), and all browser tests pass in Chromium and Firefox (512 functional tests and 100 speed tests). The browser tests of D1 run with a simulated server. They change and save a base, and they also test a locked base, a base that another program changed, the leave question, and a phone. The agent also checked the dark theme and forced colors.

**Not tested**, because the agent cannot run them: Obsidian, and a real local drive with Companion. Thus, the first condition of the exit is open.

These parts are different from the text above:

| Part | Plan | Now | Reason |
|---|---|---|---|
| Click on a header | Not decided | In **Edit view**, it opens the column menu. `Shift` and a click still adds a sort key. | A click must not change the base by accident. The menu contains all changes of the column. |
| Temporary changes | Not decided | The start of **Edit view** removes the temporary sort order, widths, and hidden columns | The user sees what is in the base |
| Another program changed the base | **Use saved file** or **Keep mine** | **Use saved file** or **Keep my draft**. The next **Save** writes the draft. | The same dialog as in the Markdown editor |
| Names of the summaries | "Min" and "Max" | "Lowest" and "Highest" | Stage C already uses these names in the table |
| Changes that are not possible | Not decided | If the layout of the file is unusual, for example with anchors, Sambee does not change the file. The message suggests **Open as text**. | A change could damage other parts of the file |
| Names of views | Not decided | A new name must be different from the names of the other views. Equal names that are already in the file stay. | The user cannot distinguish two views with the same name |
| Duplicated view | Not decided | It contains all settings, but not the comments | The comments belong to the original view |
| Undo, and recovery after a crash | Not decided | Not available. The browser warns before it closes the page with unsaved changes. | **Discard** restores the saved base, and a base needs only a few changes |
| Phones | Sort, group, and columns in one sheet | Also a **Close** button in this sheet | The sheet covers almost the complete screen |
| "Read only" in the toolbar | Only for a missing edit lock | Also for a base on a read-only connection | The user sees why there is no **Edit view** |

Sambee saves only the widths of columns that the user changed. The other columns keep their automatic widths, so they can change a little when **Edit view** ends.

#### D1b. One mode for a base

D1 copied **Edit view** from the Markdown editor. The purpose was that nobody changes the file by accident. An explicit **Save view** is sufficient for this, so the mode only adds a step, and the same control behaves differently in each mode. [Change a view](#change-a-view) describes the target.

**What stays from D1:** the code that changes the text of a base (`editBase.ts`, `updateYaml.ts`), the evaluation of an unsaved base in the worker, the panels, the column and view menus, the dialogs, and most translations.

**Steps:**

1. **Unsaved base without a lock:** the first change starts from the text that the table shows, and keeps its version for the check before the save. Nothing is locked, and the base does not have to load again.
2. **One way to change the table:** the sort order, the hidden columns, and the widths use the unsaved base. Remove their temporary copies in the table and in the requests to the worker. Search and collapsed groups stay as they are.
3. **Changes that Sambee cannot write:** `editBase` returns no text for an unusual layout. Today, such a base can still be sorted, and this must stay possible. Give the worker a version of the base that is only for the display, and do not permit **Save view**.
4. **Save:** get the lock, compare, write, and release, as in [writeNoteProperty.ts](../frontend/src/bases/writeNoteProperty.ts). Heartbeats, the repair of a lost lock, and "Read only" because of a missing lock are not necessary for a base anymore. The Text and Markdown editors still need them.
5. **Cells and unsaved changes together:** cells are editable at all times. `Ctrl+Z` changes only cells. A base with a cell that is not saved can still be saved, and the reverse.
6. **Leave and return:** compare the unsaved base with the saved one to find out if there are large changes. Opening a note keeps the unsaved base in memory and does not ask. **Open as text** ends the unsaved changes, so it asks if there are large changes.
7. **Header:** a click sorts, and `Shift` and a click adds a sort key, as in stage C. The menu of the header contains all changes of the column, with a right-click or `Shift+F10`.
8. **Remove Edit view:** the button, the key `E`, `mode=edit` in the address of a base, the switch for the development build, and the texts that nobody uses anymore, in all languages. Update the developer guide.

**Parts that are difficult or have a risk:**

| Part | Why | Response |
|---|---|---|
| Cells and an unsaved base | After a cell edit, the row can move or disappear because of a sort order that is not saved. A save of the base and saves of cells can run at the same time. | The worker already uses the unsaved base for all results. Add tests for each combination: save, failed save, undo, conflict, and a return from a note. |
| Unsaved changes while a note is open | The base is not in the page at this time. If the user closes the browser tab, large changes would get lost without a warning. | The warning of the browser must also work while a note from the base is open. |
| Another user saves the base while a user only sorted the table | The user sees a message about a file that they did not want to change. | Keep the message quiet, without a dialog. **Reset view** shows the new base. Only **Save view** opens the dialog. |
| Two users change the same base | Without a lock for the complete time, both can work. The second one gets the dialog when saving. | The check of the file version is the same as in D1. Nothing is overwritten without a question. |

**Exit of D1b**, in the recipe vault:

- A user sorts, groups, and hides a column without a save. The file does not change, and another browser shows no difference.
- A user changes the view and a cell, and saves the view. Both files are correct, and Obsidian shows the same result.
- A user changes a summary, opens a recipe, returns, and still sees the change. Closing the base asks first. After only a sort, it does not ask.
- If another program changed the base in the meantime, Sambee asks before it replaces anything.
- On a read-only connection, the user can sort and group, and there is no **Save view**.

#### Results of stage D1b

All steps are implemented for SMB connections and local drives. The backend and Companion did not change. There is no new package. All users now see the controls, because the switch for the development build is gone.

The new file `baseDraft.ts` contains the unsaved changes and all questions about them. It does not belong to the table, so the changes, a running save, and a question also survive while a note is open. `baseChanges.ts` decides which changes are small, and `baseFile.ts` saves the base. The save of a cell and the save of a base use the same code for the lock.

The agent tested the exit on the demo connection with a copy of `Recipes.base` and of one note, and then removed both copies. Without a save, the file did not change, and another browser showed no difference. After the save, only the changed settings were different. A change by another program gave a quiet message, and the dialog appeared only after **Save view**. A cell and the view were saved one after the other, and `Ctrl+Z` restored the note exactly. Only the automated tests check a read-only connection.

All unit tests pass (7,029), and all browser tests pass in Chromium and Firefox (516 functional tests and 100 speed tests). The browser tests of D1b run with a simulated server.

**Not tested**, because the agent cannot run them: Obsidian, and a real local drive with Companion. The automated tests run the save for both backends, but with a simulated server.

These parts are different from the text above, or the text did not decide them:

| Part | Now | Reason |
|---|---|---|
| File that is not UTF-8 | The message suggests to change the encoding in another program, not **Open as text** | The text editor of Sambee cannot save such a file |
| Link from a note of one base to another base | Asks about large changes | Only one base stays in memory |
| Undo of a cell in a column that the user hid | A message names the column. The note does not change. | A change that the user cannot see would be a surprise |
| Changes that the user takes back | **Save view** disappears | Sambee compares the base with the file, and there is no difference anymore |
| While a save of the base runs | The controls of the view are blocked, and cells stay editable. Leaving waits for the save. | A change during the save could get lost |
| Changed widths | The base gets only the width of the changed column, as in D1 | The other columns keep their automatic widths |
| Narrow windows | The buttons show only icons | **Save view** and **Reset view** left no space for the name of the view |
| Address with `mode=edit` for a base | Not valid. Sambee opens the file list. | D1 was never in a release |
| User guide | Two sentences and one shortcut are corrected now | They were wrong after D1b. The description of the new controls follows in D3. |

#### D2. Filters and formulas

##### Expression field

Filters and formulas use the same language in Obsidian, so they use the same field. It is a CodeMirror editor with one line. It contains the real expression, for example `status == "Done"`. Thus, it supports every expression, and Sambee does not convert expressions to another form and back.

The list shows only what fits at the cursor. It shows plain words and inserts the syntax:

| Step | The list shows | Inserted text |
|---|---|---|
| Property | Note properties, file facts, and formulas, in the same order as in **Sort** and **Group** | `status`, or `note["due date"]` for a name with a space |
| Operator | Only operators and functions for the type of the property: "is", "is not", "contains", "has tag", or "before" for a date | ` == ` |
| Value | The values of this property, tags, or folders | `"In progress"`, with the quotes |
| Next part | "and", "or" | ` && `, ` \|\| ` |

- Take properties, types, and values from all notes of the scope, not only from the rows in the table. Otherwise, a value that the filter removes is not in the list.
- For tags, use the [tag suggestions](#tag-suggestions). Show at most 100 entries, as in cells.
- Show a short, translated description for each function.
- The parser of the engine stops at incomplete text. The suggestions need their own small code that finds the part at the cursor. The parser stays the only source for errors.
- Update the table after a short pause in typing.
- **Syntax error:** mark the position, and show the cause below the field. The table keeps the last valid result. **Save view** is not possible while a line that the user changed has an error, and Sambee says which line.
- **Unknown property:** show a hint, but permit it. The property can be missing in all notes until now.
- `Esc` closes the list first. Connect the field with its label and its error for screen readers.
- On phones, turn off automatic correction and typographic quotes.

##### Filters

- Show two sections, as in Obsidian: **All views** and **This view**.
- Each condition is one line with an expression field. Above the lines, the user chooses **All** or **Any**. Users can add and remove lines.
- For more complex logic, users write it in one line, for example `status == "Done" && (price > 10 || file.hasTag("sale"))`.
- Show existing nested groups, also "None", as indented lines below their title. Users can change the text of these lines, but not the structure. Do not convert a group to one line.
- If the file has only one condition or a "None" group at the top, the first new line puts both into an **All** group.

**From the table:** the cell menu contains **Only show *In progress***. On phones, it is in the sheet of the row. It adds a line to **This view**, so that beginners do not have to type. As all changes of a view, it stays unsaved until **Save view**. Thus, it is also a quick temporary filter.

- The command must always reduce the results. If the section uses **Any**, put the existing group and the new line into an **All** group.
- For lists and tags, show one command for each value. For an empty cell, show **Only show empty values**. Do not show the command for errors and nested values.

##### Formulas

- **Add formula** is in **Columns**. It asks for a name and an expression, and shows the new column.
- The column menu of a formula contains **Edit formula** and **Delete formula**.
- If a formula uses itself, also through other formulas, show an error that names the formulas.
- Do not delete a formula that a filter, a sort, a group, or another formula uses. Name the places.

##### Connection to the table

- Add **Filter** to the bar and to the sheet on phones, and **Add formula** to **Columns**.
- If the filters remove all notes, the message in the table opens **Filter**.
- Filters and formulas are large changes. Sambee asks before they get lost.
- On a read-only connection, filters and formulas work, but the user cannot save them.

**Exit of D2**, in the recipe vault:

- A user adds two filters and one formula to a view, without YAML and only with the suggestions. Obsidian shows the same results.
- A user adds a filter from the cell menu without typing.
- Comments, plugin settings, and nested groups stay in the file.

#### D3. New base and completion

**Create:** add **New base** to the command palette and the create menus. Ask only for a name. The new base has one table with the notes of the current folder and its subfolders. This filter is in **All views**, so that new views keep it. The base then opens, and the user can change it immediately.

##### Settings and viewers

If the address contains a viewer and settings, open only the viewer. This closes the gap for sign-out, also for the Markdown and text editors.

**Exit of stage D**, in the recipe vault:

- A user creates a second base with two filters and one formula, without YAML and only with the suggestions. Obsidian opens it and shows the same results.
- An address with a viewer and settings opens only the viewer.
- The user guide and What's New describe how to create and change bases.

### After stage D

The user tests local drives on Windows. The agent corrects the errors that the user finds.

## Effort and Risk

| Stage | Effort | Risk | Main reason |
|---|---|---|---|
| Bug fix | Small | Low | All Markdown parsers must use the same plugins |
| A | Medium | Low to medium | The quality of the table. A combined SMB read changes low-level code that other features use. |
| B | **Large** | Medium | Note cache, two backends, different link rules, and authenticated images |
| C | **Large** | Medium | The same results as Obsidian, and writes to user files |
| D1 | Medium | Medium | Changes to a base without loss of comments or settings |
| D1b | Medium | Medium | Cells and unsaved changes of the base at the same time |
| D2 | Medium | Medium | Suggestions at the cursor in incomplete text |
| D3 | Small | Low to medium | The rule for settings on top of a viewer changes all viewers |

| Risk | Response |
|---|---|
| The first opening is slow in each browser | Show rows and progress early. Reduce the cost of each file in the [file operation review](#file-operation-review). |
| Updates load the file server | Read only new and changed notes. Strict limits. |
| The cache shows wrong data | Each update compares all files. **Rebuild** reads everything again. Old rows always show the refresh indicator or their time. |
| Note data stays on a shared computer | Separate data for each account, **Clear stored note data**, and clear documentation |
| The table is not good enough | The user approves it in stage A, before it gets real data |
| Large stages are difficult to review | A list of changes grouped by topic, and tests with the recipe collection. Stage D has a review after each of its four parts. |
| Errors on Windows drives appear late | Automated tests for Windows run in CI. The user tests Windows drives after stage D. |
| A faster read weakens the link and path checks | Keep the existing safety tests, and run them for the old and the new method |
| A cell edit damages a note | Change only the affected lines. Stop if the value changed. Tests compare the complete file. |
| Users confuse editing a cell with editing the base | A cell saves immediately and needs no button. **Save view** names what it saves, and appears next to the controls of the view. The user tests this in D1b. |
| Filters look like code to beginners | Plain words in the list, and **Only show** in the cell menu. The user tests this in D2. Add a filter editor with separate fields only if users ask for it. |
| Obsidian changes the format | Record the supported version. Keep unknown settings. Its help now also describes `groupOrder`, which sets the order and the visibility of groups. Stage C must read it. |
| We own about 2,500 lines of engine code | Keep it separate, with its tests |

## Validation

| Area | Tests |
|---|---|
| Engine | Imported fixtures, dates and regions, `this`, chained formulas, formulas that read other notes, missing created time, comments kept |
| Notes | Frontmatter, tags in code blocks, CRLF, byte order mark, invalid YAML |
| Scan | Shared fixtures for Python and Rust: links, access errors, each limit, stop, lost authorization, unsafe paths in a read request. A save, rename, or delete works while a note is read. |
| Note cache | New, changed, and deleted notes. An unchanged scope reads no notes. An incomplete list removes nothing. Stopped update continues. Save during an update. Each row of the event table, with two accounts in one browser. |
| Viewer | Return from a note, new results while the user works, connection lost, sign-out |
| Tag suggestions | Order of matches, spelling, nested tags, new tags, tags already in the note. No list in headings, code, or addresses. No scan without a vault. Keyboard. |
| Edit cells | Each type, empty and missing properties, CRLF, byte order mark, comments, quotes, and aliases. Only the expected lines change. Lock held, value changed, failed save, undo, and rows that no longer match. SMB and local drives. |
| Save a base (D1) | Lock held, file changed by another program, failed save, leave question. Compare the complete file: comments, unknown settings, and nested groups stay the same. |
| One mode (D1b) | No write before **Save view**. Small and large changes, for leave, reset, and a closed browser tab. Cells and unsaved changes in each combination. Return from a note. Read-only connection, unusual layout, and a file that is not UTF-8. SMB and local drives. |
| Expression field (D2) | Suggestions for each type, in the middle of a line, in incomplete text, and in nested parentheses. Names with spaces, and quotes in values. Position of errors. Keyboard, screen reader, and phone. |
| Filters and formulas (D2) | Both sections, one condition without a group, nested groups, and "None". **Only show** with **All** and **Any**. A formula that uses itself, and deleting a formula in use. Text that the user did not edit stays the same. |
| New base and settings (D3) | The first view and its folder filter, a name that exists, and a folder without write access. Settings in the address, for all viewers. |
| Browser | Playwright: keyboard only, 20,000 rows, narrow widths, zoom, both themes, forced colors |
| Compatibility | The user opens and saves the recipe vault in Sambee and Obsidian. Nothing changes in `.obsidian`. |

Also run `node scripts/validate-localization.mjs --release` after text changes, and the docs report after documentation changes. Before new packages are added, follow the [dependency update workflow](../website/content/docs/5.0/developer-guide/release-and-versioning/dependency-update-workflow/index.md).

## Documentation

Use the `docs-update` skill. Put the text in the version that first includes the feature.

| Stage | Documentation |
|---|---|
| Bug fix | What's New |
| A | Developer guide: changes to shared file operations, if there are any |
| B | User guide: properties and commands, links between documents, tag suggestions, where the tags come from, which data stays in the browser, and how to delete it. Developer guide: viewer commands, scan, and note cache. |
| C | New user guide page for bases, with limits, supported systems, differences from Obsidian, and cell editing. Developer guide: engine, queries, and the steps to save a cell. |
| D1 | Developer guide: how Sambee changes and saves a base |
| D1b | Developer guide: remove **Edit view**, and describe the unsaved base and the save |
| D2 | Developer guide: expression field, filters, and formulas |
| D3 | User guide: create and change bases, with examples for filters and formulas |
| B, C, D3 | What's New, with a focus on the benefit for the user |

## Next Step

1. The user reviews and commits [D1b](#d1b-one-mode-for-a-base) with `Recipes.base`:
   - Change the columns, the sort order, a group, a summary, and a view. Save, and open the base in Obsidian. It must show the same result.
   - Compare the file with its earlier version. Only the changed settings must be different.
   - Change the base in Obsidian while Sambee has unsaved changes. Sambee must ask before it replaces anything.
   - Decide if the difference between a cell (saves immediately) and the view (**Save view**) is clear.
2. If possible, the user also tests a vault on a local drive on Windows.
3. Start [D2](#d2-filters-and-formulas). The user reviews it before D3 starts.
