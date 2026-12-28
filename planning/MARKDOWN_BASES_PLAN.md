# Markdown Properties, Links, and Bases Plan

## Purpose

This plan adds three related features to Sambee:

1. **Properties:** show the YAML frontmatter of Markdown files correctly, and add properties with commands.
2. **Links:** make links between documents work.
3. **Bases:** open, create, and change Obsidian-compatible `.base` files as tables.

The table UI is the most important part. Its quality decides if the feature is a success.

Status: approved direction, not started. Decisions that still need a review are in [Open Decisions](#open-decisions).

## Decisions Already Made

| Topic | Decision |
|---|---|
| File format | Obsidian `.base` files and YAML frontmatter. Sambee opens existing vaults correctly and keeps settings that it does not know. It does not promise full parity. |
| Location of bases | `.base` files are normal files next to the notes. They are never stored in `.obsidian` or `.sambee`. |
| `.obsidian` folder | Read-only for Sambee. Sambee uses it to find the root of a vault and to read property types. It never creates, changes, or deletes anything there. |
| `.sambee` folder | Contains one small file that marks the root of a collection without an `.obsidian` folder. |
| Property types | Sambee finds the type from the values. It does not store types. |
| Engine | Copy and own. Start from the MIT-licensed `obsidian-bases-parser` source and its tests. |
| Layout | Table only. Cards and other layouts come later. |
| Rows | Read-only. Users cannot edit notes from the table. Users can create and change the base itself. |
| Collaboration | No simultaneous editing, presence, or comments. |
| Commands | Add property, tag, and alias through `Ctrl+P`. There is no `Ctrl+;` shortcut. |
| Saving view changes | Never automatic. The user selects **Save view**. |
| Unsaved changes | Same question as in the Markdown editor: Save, Discard, or Cancel. Exceptions are in [Unsaved changes](#unsaved-changes). |
| macOS | The first release does not open bases on macOS local drives. SMB shares work on a Mac. See [Platform support](#platform-support). |

### Not in scope

- Cards, list, Kanban, and map layouts, and layouts from Obsidian plugins
- Cell editing
- A form to edit the properties of an open document. The commands add properties, and the YAML source is the place to change or remove them.
- Bases embedded in notes (`base` code blocks and `![[file.base]]`)
- `file.backlinks`, and link updates after a rename
- A persistent index of note content
- Bases on macOS local drives, until Companion has safe folder traversal on macOS
- Bases and notes inside ZIP archives
- Adding properties to several files at the same time
- Writing to `.obsidian`, and storing property types

## Facts That Shape the Design

These facts come from the current code, from tests in the running app, and from the Obsidian documentation.

| Fact | Effect on the plan |
|---|---|
| `Ctrl+P` does nothing visible while a document is open. The viewer covers the quick bar and keeps the focus. | The viewer needs its own command palette. |
| The Markdown preview shows frontmatter as normal text. | Correct this before other property work. |
| Sambee converts Markdown list markers and table line breaks to one common form when a document opens. This is intended, but it also changes text inside frontmatter ([markdownTableCellLineBreaks.ts](../frontend/src/components/Viewer/markdownTableCellLineBreaks.ts)). A test changed `* Important` to `- Important` and `3. third` to `1. third` in a YAML value. | Correct this first. See [Fix first](#fix-first-protect-yaml-data). |
| SMB files need a sign-in header. A normal image address gives `401`. | Load images through the authenticated content service. |
| The editor changes Windows line endings (CRLF) to LF in the complete file ([SourceTextEditor.tsx](../frontend/src/components/Editor/SourceTextEditor.tsx)). | Restore the line ending on save. See [Fix first](#fix-first-protect-yaml-data). |
| Settings can open on top of a viewer through the browser history. **Sign out** then works, and the leave guard does not ask, because the file stays the same. | Ask before each action that ends the session. See [Actions that end the session](#actions-that-end-the-session). |
| `resolveMarkdownLinkHref` in [MarkdownViewer.tsx](../frontend/src/components/Viewer/MarkdownViewer.tsx) resolves relative links against the browser URL. | Relative links open the wrong address today. |
| Native editing creates a `.sambee` staging folder next to each edited SMB file ([smb.py](../backend/app/storage/smb.py)). | Look for a specific file in `.sambee`. The folder alone means nothing. |
| Text and Markdown saves can overwrite a change that another program made ([contentProviders.ts](../frontend/src/pages/FileBrowser/contentProviders.ts)). | A base save must compare the file before it writes. |
| Both backends already have browser edit locks behind one frontend interface. Locks expire after 120 seconds without a heartbeat. | Use the same save flow for SMB and local drives. |
| Text saves write the file in place on both backends. An interrupted write can damage the file. | Keep the draft until a second read confirms the save. |
| Live search already has safe, link-free traversal, admission limits, and NDJSON streaming for SMB and for local drives on Windows and Linux. | Reuse these parts for the scan. |
| Safe traversal does not exist on macOS ([directory_traversal.rs](../companion/src-tauri/src/server/directory_traversal.rs)). Live file search on local drives has the same limit there. | Exclude macOS local drives from the first release. |
| The viewer has one slot. A note replaces the base, and Close goes to the file list. File Search can return because it is a tab below the viewer. | Bases need their own return target. |
| One SMB connection permits 16 active operations. More operations fail and do not wait ([smb_pool.py](../backend/app/storage/smb_pool.py)). | A scan must use a small, fixed part of this capacity. |
| Traversal entries have a size and a modified time, but no created time ([directory_traversal.py](../backend/app/services/directory_traversal.py)). | Add the created time for `file.ctime`. It can be missing. |
| `open_search_file` does not share delete access on SMB. On Windows local drives it does not share write or delete access. | A scan could block a save, rename, or delete for a short time. Note reads must share all three. |
| Companion can be older than the web app. | Use new routes. Show "Update Sambee Companion" if a route is missing. |

### Measurements so far

- **Engine:** 33 ms for 5,000 synthetic notes and 194 ms for 50,000, with one filter, sort, and group.
- **SMB:** about 150 files per second with 8 parallel download requests on the demo share. The sample had only 10 files in a few folders and used normal downloads, not the safe scan method. This is a rough guide only. At this rate, 1,000 notes take about 7 seconds and 5,000 notes about 35 seconds.

## Architecture

```text
Browser
  Base viewer (table UI)
      |  view model: rows, groups, summaries, progress
  Bases worker
      |  parse notes, resolve links, run queries, keep the memory cache
  Scan client
      |  same contract for both backends
      +--> Sambee backend   --> SMB share
      +--> Companion        --> local drive
```

**Main rule:** the backends send file facts and note text. They do not parse YAML, tags, links, or `.base` files. One TypeScript implementation does all of that, so SMB and local drives always give the same result.

### New frontend modules

| Path (proposed) | Responsibility |
|---|---|
| `frontend/src/bases/engine/` | Expressions, functions, queries, and `.base` reading and writing. No UI, network, or browser storage. |
| `frontend/src/bases/notes/` | Read frontmatter, tags, wikilinks, Markdown links, and embeds from note text. Resolve links. |
| `frontend/src/bases/scan/` | Scan client, limits, memory cache, and refresh |
| `frontend/src/bases/bases.worker.ts` | Worker entry point and message protocol |
| `frontend/src/bases/baseSessionStore.ts` | Table state, current setup, comparison version, attempted save, and save logic, kept outside the viewer |
| `frontend/src/bases/ui/` | Table, toolbar, menus, and states |
| `frontend/src/components/Viewer/BaseViewer.tsx` | Viewer shell: toolbar, routing, and close behavior |

The Markdown preview and editor also use `notes/`. There must be only one parser for links and frontmatter.

### Engine

- Copy commit `8dcafb67819ca61952a6c53bcb555c2b63aa86c6`. Keep its MIT license text and record the source and commit in a `README.md` in the engine folder.
- Copy the general test fixtures. **Do not copy** `kthalatir.json` or the `vault/` folder, because they contain data from the author's private vault. Check the other fixtures for private data before the import.
- Import in two pull requests: first the copy with format changes only, then the behavior changes. This keeps the review possible.

Changes after the import:

| Change | Reason |
|---|---|
| Replace `js-yaml` with `yaml` (ISC, no dependencies) | Keep comments and formatting when Sambee changes a base |
| Return typed values to the UI, not display text | Sambee formats dates and numbers with the user's regional settings. The engine shows US dates only. |
| Return error codes with parameters | Error messages must be translatable |
| Find `file.backlinks` before the query runs. Look in filters, sorts, groups, columns, and summaries, and in all formulas that they use. | Show "not supported". A wrong result is not acceptable. |
| Treat a missing `file.ctime` as an empty value | The engine shows "Invalid Date" today. |
| Show `html()` as plain text, and do not load images from `image()` | A shared `.base` file is untrusted. An external image can track users. |

Keep `dayjs` only for the `format()` function, which uses Moment.js format codes.

**Slow expressions:** JavaScript cannot stop a regular expression that is running. If a query does not answer in 2 seconds, stop the worker, name the expression in the error, and do not run the query again until the user selects Retry or changes the base. The next run scans again. The source editor search already uses this method.

### Query rules

- **`this`:** for a base that is open in the viewer, `this` is the `.base` file. The engine passed tests with `this.file.folder`, `this.file.name`, and `file.hasLink(this)`. Keep these tests.
- **Missing created time:** show an empty cell, sort it last, and do not match it in a comparison.
- **Skip notes before reading:** evaluate the filters with file facts only. Each part is true, false, or unknown. Text from the note, formulas that use it, and errors are unknown. Skip a note only if the complete filter is false. This is also safe for `or` and `not`.
- **Formulas that read other notes:** a formula can use a note that the filter skipped, for example `file("Config.md").properties.enabled` or `owner.asFile().properties.team`. While the query runs, record each skipped note whose content it asks for. Read these notes and run the query again, until nothing is missing. They do not become rows. If a limit is reached first, mark the result as partial.

### Collection root

The root sets which files a base can see and where wikilinks start. The rule is the same for `.base` files and Markdown documents.

1. Start in the folder of the file and go up.
2. Stop at the first folder that contains an `.obsidian` folder or the file `.sambee/collection.json`.
3. If there is none, use the folder of the file.
4. Never go above the connection path or the drive root.
5. If Sambee cannot list a parent folder because access is denied, stop and do not open the base. The safe scan must list each folder from the share or drive root down, so it fails in this case. Show "No access to a parent folder" from the state table. Do not handle denied access as "no marker".

For documents in such a folder, links with a path and images still work. Links by name are in the state "unknown". Support for folders without list access can come later, if users need it.

Users can create the Sambee marker with a command from [Phase 5](#phase-5-mark-a-collection-root). The UI always shows the current scope.

### Scan contract

Put limits and test fixtures in `shared/note-scan/`, as for file search. Python and Rust must pass the same fixtures.

| Request | Purpose |
|---|---|
| `POST .../note-scan/v1/files` | Find the root, then stream each file: path, size, created time, and modified time |
| `POST .../note-scan/v1/read` | Read a list of notes and stream the text or an error for each one |

Two requests have clear advantages over one:

- The browser reads only the notes that it needs. A filter such as `file.inFolder("Projects")` removes files before any note is read.
- A background refresh or a retry reads only the notes that are new or changed.

Rules for both requests:

- Skip all folders that start with a dot. Do not follow links or reparse points.
- List all file types, but read only `.md` files.
- Check authorization during the stream, as live search does.
- Stop storage work quickly when the user closes the base.
- One unreadable note does not stop the scan. Report it in the result.
- The created time can be empty. On Linux, request it as an optional value, so a file system without it does not reject the file.

Rules for `read`:

- The paths come from the browser, so do not trust them. Both backends check each path again on every request: inside the root, no dot folder, `.md` only, and no links.
- Share read, write, and delete access while a note is open. Do this only for note reads. Archive search keeps its current mode.
- Read up to 1 MiB of each note. Remove an incomplete character at the end and mark the note as shortened.
- Check the size and the modified time on the open file before and after reading. Send these values with the text. If the values before and after are different, read the note once more. If they are different again, report the note as "changed during reading".
- For a note in the cache, the browser sends its known size and time. The server opens the note with read access. If the values are the same, it answers "unchanged" and sends no text. This confirms the access without a new download.
- Report "access denied", "not found", and "connection failed" as different results.

**Always read the full note, up to this limit.** Do not add a mode that reads only the frontmatter. It would need separate cache entries and rules for each query, and it probably saves little time, because most notes are small. Phase 0 must confirm this.

#### Load limits

- The backend and Companion do the parallel reads. The browser sends one `read` request at a time for each base.
- Start with 4 parallel reads. On SMB, one scan uses one shared connection lease.
- Permit one scan for each user and connection. A second base waits and shows "Waiting for another base".
- On one SMB connection, permit 3 scans at the same time for all users together. Other scans wait with the message "Waiting for other scans on this connection".
- If a `read` request reaches its text limit, the server stops and reports the other notes as "not read yet". The browser requests them again.
- A file list for wikilinks uses the same limit. Until it is ready, the document is fully readable and these links are in the state "unknown".
- Use separate admission limits, so a base does not block file search or browsing.

#### Starting limits

Confirm these values in Phase 0.

| Limit | Value | Checked by |
|---|---|---|
| Files in the list | 100,000 | Both backends |
| Notes to read | 20,000 | Browser |
| Notes in one `read` request | 200 | Both backends |
| Text in one `read` request | 32 MB | Both backends |
| Time for one request | 120 seconds | Both backends |
| Scans at the same time on one SMB connection, all users | 3 | Backend |
| Text for one complete scan | 500 MB | Browser |
| Time for one complete scan | 10 minutes | Browser |
| Text from one note | 1 MiB | Both backends |
| Parsed data for one base | 64 MB | Browser |
| Parsed data for all bases in the cache | 128 MB | Browser |
| Notes in the cache | 50,000 | Browser |

The backends do not count the total of a complete scan. They would have to track each scan, and a user can download the same files anyway. The limits for one request and for scans at the same time protect the server.

The list limit is higher because a list is much cheaper than reading notes. A base with a folder filter can therefore work in a large vault, and links still start at the correct root.

**A partial result must never look complete.** This applies to a stopped scan, a reached limit, and unreadable, changed, or shortened notes. The UI and all summaries must show that data is missing.

### Platform support

| Location | Bases | Links with a path, and images | `[[note]]` by name |
|---|---|---|---|
| SMB, from all systems | Yes | Yes | Yes |
| Local drives on Windows and Linux | Yes | Yes | Yes |
| Local drives on macOS | Not in the first release | Yes | Only in the folder of the document |

- Companion returns the error code `platform_unsupported`. It is different from a missing route in an old Companion.
- Safe traversal on macOS is a separate task. It also enables live file search there. It needs a Mac for tests.
- This is a temporary difference between SMB and local drives. Document it for users.

### Cache

- Keep parsed notes in memory only. The key is the account, connection, path, size, and modified time. Use the size and time from `read`, not the older values from `files`.
- Replace the older values also in the table data, before the query runs. Filters, sorts, and columns then use the newer values. The query always checks all notes, so a second check is not necessary.
- A note that was skipped because of its older values appears after the next refresh.
- Do not store a note that changed during reading.
- Keep the parsed data, not the full note text.
- Estimate the size of the parsed data from the text that Sambee keeps, plus a fixed value for each note, property, list item, and link. Start with 100 bytes for each property, list item, and link. Phase 0 adjusts these values.
- If the cache reaches its note or size limit, remove the collection that was not used for the longest time first.
- If one base reaches its size limit, stop reading and show partial results.
- Clear the cache on sign-out and account change.
- When a base opens again:
  1. Check the access to the connection and read the `.base` file again.
  2. Show the cached rows.
  3. Check all cached notes in the background with `read`, as described above. The same size and time in the file list are not sufficient, because access can change without a change to the file.
- A return from a note does not start this check. The table state is still in `baseSessionStore`.

| Result of the check | Action |
|---|---|
| Access to a note denied, or note not found | Remove it from the cache and the table immediately |
| Access to the connection lost | Clear all data of this connection |
| Connection failed for now | Keep the rows and show "The connection was lost. These results are from 14:32." |

- A save in Sambee removes that note from the cache.
- **Refresh** reads all notes again. This finds changes that kept the same size and time.

## Table UX

### Principles

1. **Fast to read.** Data comes first. Borders, icons, and colors stay quiet.
2. **Stable.** Rows, columns, and controls do not move unless the user causes it.
3. **Safe to explore.** A user can sort, search, and resize without a change to the shared file.
4. **Honest.** Loading, partial, old, and failed states are always clear.
5. **Complete with the keyboard.** Every action works without a mouse.
6. **Native to Sambee.** Use the existing toolbar, themes, menus, dialogs, and row sizes.

### Layout

```text
+--------------------------------------------------------------------------+
| Projects.base                  [Search] [Refresh] [Save view] [...] [X]  |
| [Active v]   Sort 1   Group   Filter 2   Columns       42 results        |
+------------------------+-------------+--------------+--------------------+
| Name                 ^ | Status      | Due          | Tags               |
+------------------------+-------------+--------------+--------------------+
| v In progress  (12)                                                      |
| Website relaunch       | In progress | 14 Jan 2027  | web  design        |
| Price list             | In progress | 20 Jan 2027  | sales              |
| > Planned  (30)                                                          |
+------------------------+-------------+--------------+--------------------+
| 42 notes               |             | First: 14 Jan|                    |
+--------------------------------------------------------------------------+
```

- The first bar is the shared viewer toolbar. The second bar has the view switcher and the view controls.
- A count on a control shows that it is active, for example `Filter 2`.
- The header, the group title, the first column, and the summary row stay visible during scrolling.
- The base opens as a full viewer, like PDF and Markdown files. A table needs the width.

### Columns

| Type | Alignment | Display |
|---|---|---|
| Name | Start | File icon and name. The name is a link. |
| Text | Start | One line with an ellipsis. The full text is in a tooltip if it is cut. |
| Number | End | User's regional format, with figures of equal width |
| Date, date and time | Start | User's regional format, with figures of equal width |
| Checkbox | Center | Read-only check mark with a text label for screen readers |
| List | Start | Quiet chips, with `+3` if they do not fit |
| Tags | Start | Same chips as lists, without strong colors |
| Link | Start | Display text. A missing target has a different style and a tooltip. An unknown target looks like a normal link, and the tooltip gives the reason. |
| Empty | - | Nothing. Do not show "null" or a dash. |
| Formula error | Start | Short "Error" label. The details name the formula and the cause. |

- Use the width from the base. Otherwise choose a width from the type and the first results, then keep it.
- Drag the edge of a header to resize. Double-click the edge to fit the content.
- Drag a header to move the column, with a clear line at the target position.
- Use Obsidian's row heights: short, medium, tall, and extra tall. Short is 32 px on desktop and 48 px on touch screens, as in the file list.

### Sort, search, and groups

- Select a header to sort: ascending, descending, off. Hold `Shift` to add a second sort. Show the order if there is more than one.
- A sort or filter keeps the focused row visible if it is still in the result.
- Search filters the visible columns while the user types and highlights the matches.
- Group titles show the value and the number of notes. Users can collapse one group or all groups.
- Summaries respect the filter and the search. A label or tooltip gives the exact meaning.

### Open a note and return

This is the most frequent action. It must feel immediate.

- Select the name, or press `Enter`, to open the note in the Markdown viewer.
- Double-click a row to open its note. In the prototype, a single click only moves the focus, so users can read and copy safely. The final behavior is [still open](#open-decisions).
- Use the same modifier keys as the file list to open a file in another app or viewer.
- Close and Back return to the base with the same view, scroll position, focused row, search, and collapsed groups.
- Files of other types open in their normal viewer.

**How the return works:**

- Extend the existing `ViewerOrigin` in [types.ts](../frontend/src/pages/FileBrowser/types.ts) with a return target for the base. It already stays the same when a user starts or stops editing. Links from one note to another must pass it on.
- Close returns to the base from each of these notes, also after editing. Back uses the normal browser history.
- Keep the active view, scroll position, focused row, search, collapsed groups, current setup, and comparison version in `baseSessionStore`. The base viewer can then close without data loss while a note is open.
- Store this data for each account, connection, and path. It exists only while the base, or a note opened from it, is open. Remove it when the user leaves both. Clear all data on sign-out and account change, and the data of a connection when the user loses access to it.
- After a reload, or from a shared link to a note, there is no return target. Close then goes to the file list.

### Loading without movement

| Situation | Behavior |
|---|---|
| Less than 200 ms | Show no loading indicator |
| First scan | Show the toolbar and header immediately, then a quiet progress line: "Reading notes: 420 of 1,300" |
| First results | Show rows early. Add new rows only while the user has not scrolled, focused, or pointed at a row. |
| User started to work | Keep the rows fixed. Show "210 more results" with **Update**. |
| Later openings | Check the connection and the base, then show the cached rows. Show a small refresh indicator. |
| Scan stopped | Keep the results. Show "Partial results" with **Retry**. Retry lists the files again, but the cache skips all notes that did not change. No resume state is necessary. |

### Empty and error states

Each state says what happened and what the user can do.

| State | Message | Action |
|---|---|---|
| No notes in scope | "There are no notes in *Projects*." | Change scope help |
| Filters remove all notes | "No notes match the filters of this view." | Show filters |
| Search finds nothing | "No results for *invoice*." | Clear search |
| Invalid file | "This base has an error in line 12: ..." | Open as text |
| Function not supported | "This view uses `file.backlinks`. Sambee does not support it yet." | Switch view, open as text |
| Slow expression | "The formula *score* takes too long." | Retry, open as text |
| Too many notes | "Results are incomplete. Sambee read 20,000 of 31,000 notes." | Explain how to add a folder filter |
| Too many files | "Results are incomplete. This folder has more than 100,000 files." | Explain how to use a smaller collection |
| No access to a parent folder | "Sambee cannot open this base, because it has no access to the folder *Clients*." | Open as text |
| Unreadable notes | "3 notes could not be read." | Show list |
| Changed notes | "2 notes changed while Sambee read them." | Refresh |
| Too much data | "Results are incomplete. The notes in this base contain too much data." | Explain how to add a folder filter |
| Shortened notes | "2 notes are larger than 1 MiB. Tags and links at the end can be missing." | Show list |
| Another scan is active | "Waiting for another base on this connection." | Cancel |
| Connection lost | "The connection was lost. These results are from 14:32." | Retry |
| Old Companion | "Update Sambee Companion to open bases on local drives." | Open download |
| macOS local drive | "Sambee cannot open bases on local drives on a Mac yet. Bases on SMB shares work." | Open as text |
| Base is locked | "Someone else is changing this base. Your changes are kept." | Retry |
| Other layout | "Sambee shows this Cards view as a table." | None. Sambee does not change the view type. |

### Keyboard

| Key | Action |
|---|---|
| Arrow keys | Move between cells |
| `Home`, `End` | First or last cell in the row |
| `Ctrl+Home`, `Ctrl+End` | First or last row |
| `Page Up`, `Page Down` | Move one screen |
| `Enter` | Open the note, or follow the link in the cell. On a header: sort. |
| `Left`, `Right` on a group title | Collapse or expand |
| `Shift+F10` or menu key | Open the row or column menu |
| `Ctrl+C` | Copy the cell text |
| `Ctrl+F` | Search |
| `Ctrl+P` | Commands |
| `Ctrl+R` | Refresh |
| `Esc` | Clear the search, then close the base |

Move and resize columns with the keyboard through the column menu. Define all keys in [keyboardShortcuts.ts](../frontend/src/config/keyboardShortcuts.ts).

### Phone and narrow windows

- Keep the table. The name column stays visible, uses 45% of the width at most, and the other columns scroll sideways.
- Tap a row to open a sheet with all its properties and an **Open note** button.
- Put sort, group, filter, and columns in one **View** sheet. Use the existing phone toolbar.
- Touch targets are at least 44 px.

### Accessibility

- Use the ARIA `grid` pattern, or `treegrid` for grouped tables. Give the full row and column counts, because only visible rows are in the page.
- Announce sort changes, result counts, and the end of loading. Do not announce each progress step.
- Do not use color as the only signal. Support forced colors, reduced motion, 200% zoom, and right-to-left text.
- Test with NVDA and VoiceOver before release.

### Performance targets

These are targets, not measurements.

| Action | Target |
|---|---|
| Open a cached base of 5,000 notes | Rows visible within 200 ms after the access check |
| Sort or search 5,000 notes | Result within 100 ms |
| Scroll 20,000 rows and 20 columns | No visible gaps, close to 60 frames per second on a normal laptop |
| Main thread during a scan | No task longer than 50 ms |

Use `@tanstack/react-virtual`, which is already in the project, for rows and columns. Do not add a data-grid library: grouping, pinned areas, and Sambee's keyboard model would need many changes to it.

## Phases

Each phase can be released on its own, except Phase 0.

### Fix first: Protect YAML data

This is a small bug fix for the current version. Do it before Phase 1, as a separate pull request. It is useful even without bases.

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
- Keep the line endings: remember the line ending of the file when it opens, and restore it on save. Do this in the Markdown editor and in the text editor. The editor itself continues to use LF. If a file has both types, use the more frequent one.
- The prepared tree already transports YAML blocks correctly, so its protocol does not change.

**Change in the preview:** it no longer shows the properties as broken text. Until Phase 1 adds the properties list, the preview does not show them at all. They stay visible in the editor.

**Tests:**

- List markers, numbers, tables, `<br>`, comments, and aliases in YAML do not change.
- Lists and tables in the document text are still converted.
- Open, edit, and save files with CRLF, with LF, and with both. Only the edited text changes, and a file with one type keeps it.
- A `---` line later in the document is still a horizontal line, not frontmatter.
- The prepared tree and the normal parser give the same result for a file with frontmatter.

**Exit:** Sambee does not change any text in the frontmatter that the user did not edit. A file with one type of line ending keeps it. In a file with both types, the line endings can change, but the property values stay the same.

### Phase 0: Prototype and measurements

Goal: remove the two main risks, UX quality and scan speed, before the large work starts.

- Build a table prototype with generated data: 50, 5,000, and 20,000 rows, long text, empty cells, many tags, and groups.
- Review it with the product owner on desktop and phone, in light and dark themes. Repeat until it is approved.
- Create a generator for realistic test notes. Put them in a separate folder on the demo share and remove them after the test.
- Measure the scan on SMB and on a local drive with 1,000 and 5,000 notes. Compare 1, 4, and 8 parallel reads.
  - Use nested folders and notes of different sizes.
  - Use the safe traversal and read method, not normal downloads.
  - Repeat the SMB test with added network delay, for example 20 ms and 50 ms.
- Compare reads of 64 KiB and 1 MiB, to confirm that one read size is sufficient.
- Test browsing, file search, and a second browser tab during a scan. They must not fail or become clearly slower.
- Measure the list request and the memory use with 100,000 files.
- Measure the real browser memory for 20,000 parsed notes and compare it with the estimate. Include notes with many short properties, list items, and links.
- Measure the added time for the size and time check of each note, and for the access check of 1,000 and 5,000 cached notes.
- Test a scan with many large notes, up to the limits for one request and for a complete scan.
- Test simultaneous scans from different accounts on the same SMB connection.
- Confirm the limits and update this plan.

**Exit:** the prototype is approved. If the first scan of 1,000 notes takes more than 10 seconds without added delay, decide if a persistent index must come first.

### Phase 1: Properties and viewer commands

**Preview and editor**

- [Fix first](#fix-first-protect-yaml-data) already stops the preview from showing frontmatter as text.
- In the preview, show the properties as a compact, read-only list above the document. Hide it if there are no properties. Do not print it.
- In the editor, show the YAML as normal source text with syntax highlighting. Users change and remove properties there. Use `yamlFrontmatter` in `createMarkdownSupport`, and test that code blocks are still found and highlighted.
- This changes the language object of the editor. A test showed that the current registration of snippet and table completion then stops in the complete document. Register completion on `markdownLanguage.data` instead. It then works in the text and stays off in the YAML. Test this with and without frontmatter.
- Add `@codemirror/lang-yaml` to `package.json`. Today it is only installed through another package.

**Command palette in the viewer**

- Add a palette that opens with `Ctrl+P` inside a viewer. It looks and behaves like the quick bar's command mode.
- Add a `viewerCommands.ts` registry with the same structure as [browserCommands.ts](../frontend/src/config/browserCommands.ts).
- Include existing viewer actions, for example Edit, Save, Search, Download, and Print. On phones, new commands are also in More actions.

**Property commands**

| Command | Behavior |
|---|---|
| Add property | Choose a name, type, and value. Suggest names that are already known. |
| Add tag | Add to the `tags` list. Suggest known tags. Reject invalid tags with a clear reason. |
| Add alias | Add to the `aliases` list |

- Each command opens a small dialog, then inserts the YAML into the open draft. It changes only the affected lines and creates the frontmatter block if there is none. Undo, Save, edit locks, and draft recovery work as before.
- If the YAML is invalid, do not change the text. Show the error with its line.
- From the preview, a command first starts editing. If the file is locked or read-only, show the existing notice.
- In the file list, `Ctrl+P` offers the same commands for a focused `.md` file and opens it for editing.
- In this phase, suggestions come from the open note. From Phase 3, they also come from notes in the cache. A command does not start a scan.

**Exit:** a user can add a tag with the keyboard only, save it, and see it correctly in Obsidian. Comments and unrelated lines do not change.

### Phase 2: Links between documents

- Resolve relative links and images against the folder of the document, for SMB and local drives.
- Open linked documents in Sambee. Keep the current behavior for external links and headings in the same document.
- Render `[[note]]`, `[[note|text]]`, `[[note#heading]]`, and `![[image.png]]`.
- Resolution order: relative path, path from the root, then file name. For several matches, use the same folder first, then the shortest path, then alphabetical order.
- A lookup by file name needs a file list. Load it once for the collection when a document contains such a link, with the `files` request from the scan contract. Build this request in this phase.
- On macOS local drives, use the normal folder list and look only in the folder of the document.
- A link has one of three states:
  - **Found:** open the target. If the file list is incomplete, the tooltip says that another file can have the same name.
  - **Missing:** only if the file list is complete. Show this clearly. Do not create a file on a click.
  - **Unknown:** the list is incomplete, or access was denied. Do not show the target as missing. Give the reason in the tooltip.
- Suggest files after `[[` in the editor.
- Block unsafe protocols, and paths outside the connection.

**Images**

- Add one image component for the preview. It loads files with `readViewerContent`, for SMB and local drives.
- Show each image with an `<img>` element and an object URL. Never insert SVG code into the page.
- Load an image only when it is near the visible area, with 4 at a time at most.
- When the document closes or changes, cancel open requests and release the object URLs.
- The Sambee **Print** command loads all images first. It waits 10 seconds at most, shows the progress, and has a **Cancel** button. Then it prints placeholders for missing images.
- Printing from the browser menu cannot wait. It prints only the images that are already loaded. Document this limit.
- Images with an `http:` or `https:` address stay as today: the browser loads them directly. Never send Sambee sign-in data to them. Use `referrerPolicy="no-referrer"`, so the other server does not get the Sambee address. This is different in a base, where Sambee does not load external images.
- If an image fails, show a placeholder with its name and the reason. Do not move the text around it.

**Exit:** the same linked documents work in Sambee and Obsidian on SMB and local drives, with spaces and special characters in the names.

### Phase 3: Open bases as tables

This is the largest phase. Suggested pull requests:

1. Engine copy, then engine changes
2. `read` request in the backend, in Companion, and in the shared fixtures, with path checks, load limits, and `platform_unsupported`
3. Worker, note parser, cache, and limits
4. `base` viewer type in [FileTypeRegistry.ts](../frontend/src/utils/FileTypeRegistry.ts), [routing.ts](../frontend/src/pages/FileBrowser/routing.ts), and [viewerPreferences.ts](../frontend/src/pages/FileBrowser/viewerPreferences.ts), with a file icon
5. Table with keyboard, sort, search, groups, and summaries
6. Open a note and return, with the return target and `baseSessionStore`
7. Loading, empty, and error states, phone layout, and accessibility checks

In this phase, all view changes are temporary. Users can sort, search, resize, move, and hide columns, and collapse groups. These changes do not change the file. They stay while the user opens notes from the table, and end without a question when the user leaves the base. **Reset view** restores the saved view. **Open as text** is always available.

Register the viewer in the last pull request, so users never see an incomplete feature.

**Exit:** the UX is approved with real data, all states above are tested, and results for the test vault match Obsidian.

### Phase 4: Create and change bases

**Create**

- Add **New base** to the command palette and the create menus. Ask only for a name.
- Start with one table that shows the notes in the current folder, with the columns Name and Modified.
- Suggest the most common properties of these notes in the Columns menu.

**Change**

- **Columns:** show, hide, search, and rename. List the most common properties first.
- **Sort and group:** add, remove, and reorder.
- **Filter:** a visual editor with property, operator, and value. The operators fit the property type. Support "all", "any", and "none", and nested groups. Show expressions that the editor cannot display as text rows.
- **Property types:** find the type from the values. If `.obsidian/types.json` exists, use it as a hint for the filter operators. Obsidian does not document this file, so ignore it without an error if the content is unknown or invalid.
- **Views:** add, rename, duplicate, reorder, and delete.
- **Formulas and custom summaries:** use the text editor in this phase, with YAML highlighting.
- The table shows the result of each change immediately.

**Save**

- Changes stay local until the user selects **Save view**. A dot shows unsaved changes. **Reset view** discards them.
- On a read-only connection, exploration works, but Save is not shown.

#### Unsaved changes

Use the same rule, dialog, and texts as the Markdown editor. A base has no edit mode, so there are a few exceptions.

| Action before leaving | Question? |
|---|---|
| Changed filters, groups, visible columns, column names, column order, or the list of views | Yes: **Save**, **Discard**, or **Cancel** |
| Only sorted, changed column widths, searched, or collapsed groups | No. These changes end when the user leaves the base. |
| Opened a note from the table | No. The changes stay, and Close returns to the base. |
| Any change on a read-only connection | No. The user cannot save. |

- **Save view** saves all changes of the view, also the sort order and the column widths.
- Unsaved changes never exist without an open base, or an open note from it. There are no hidden drafts.
- One handler in [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) warns before the browser tab closes or reloads. It checks `baseSessionStore`, so it also works while a note is open.

**When Sambee asks:** extend `WorkspaceNavigationGuard` in [useRoutedViewerEditing.tsx](../frontend/src/hooks/useRoutedViewerEditing.tsx). It must get the target of the navigation, which the router already provides. The guard for the base stays active while a note from this base is open.

| Target | Question about the base? |
|---|---|
| The base itself | No |
| A note with this base as its return target, also with browser Forward | No |
| Anything else, also from an open note | Yes, if the table above says so |

- If an open note also has unsaved edits, ask about the note first, then about the base. **Cancel** in one of them stops the navigation.
- **Save** must work while the table is not visible. If the save fails or finds a conflict, stop the navigation, return to the base, and show the message there.

##### Actions that end the session

The leave guard is not sufficient here. It runs after the session has ended, and it does not ask when only settings open over the same file.

- Add one shared function that asks the open questions in the same order: first the note, then the base. It runs while the user is still signed in, so **Save** works. **Cancel** stops the action.
- Call it before each action of the user that ends the current session, and before any request for it goes to the server:
  - sign out, in the menu, in Account, and on the page for a required password change
  - end the current session in Account
  - change the password
  - the changes in Authentication settings that require a new sign-in
- The Markdown and text editors use the same function, because they have the same gap. This part can be released earlier.
- If a session ends without an action of this user, for example because an administrator ends it, Sambee cannot save. Document this limit.

#### Save steps

**Comparison version:** this is the last file content that the user has accepted. It is in `baseSessionStore` and changes only when:

- the base opens and the store has no data for it. A return from a note keeps the existing comparison version, so changes from other people are still found.
- a save is confirmed
- the user makes a choice in the conflict dialog. The version from the dialog then becomes the comparison version, and the current setup changes as described under "If there is a conflict".

**Unsaved changes** are always the difference between the current setup and the comparison version. Do not store a separate list of changes. After a save, only the comparison version changes. Edits that the user made during the save therefore stay unsaved automatically, and users can continue to work while Sambee saves.

For each save, on SMB and local drives:

1. Start the shared edit session, which gets the edit lock. If another user has the lock, keep the changes and show "Base is locked" with **Retry**.
2. Read the file again and compare it with the comparison version.
3. If they are the same, apply the unsaved changes to the YAML. Keep comments, order, and unknown keys. Remember the complete new content as the attempted save.
4. Write the file and read it again. If the content is correct, make it the comparison version, remove the attempted save, and release the lock.
5. If the write or the check fails, keep the comparison version and the attempted save, release the lock, explain the problem, and offer **Retry**.

Run only one save at a time. Do not remove the attempted save when the user makes a new edit. Sambee needs it to recognize its own write. Without it, the user would get a conflict with their own save.

**Retry**, or a new **Save view** after a failed save, starts at step 1 and compares the file again:

| File content | Action |
|---|---|
| Same as the attempted save | The save worked. Finish as in step 4. If the user made newer edits, save them now. |
| Same as the comparison version | Write the current setup |
| Anything else | Show the conflict dialog |

If there is a conflict:

1. Release the lock before the dialog opens. A lock must not wait for a user.
2. Let the user choose **Use saved file** or **Keep my changes**.
3. For **Keep my changes**, combine both versions:
   1. Find the user's changes: the difference between the current setup and the old comparison version.
   2. Create the new current setup: the newly saved file plus the user's changes. Example: the user changed the filter and another person changed the sort. The new setup has both.
   3. Use the newly saved file as the new comparison version.
   4. Show the new setup in the table and start again at step 1 of the save.
4. If both changed the same setting, the user's value replaces the other value. The dialog must say this and list these settings.
5. Show the dialog again only if the file changed after the dialog opened.
6. If the saved file is damaged and is not valid YAML, **Keep my changes** writes the user's complete version. The dialog must say this.

**Match views:** a `.base` file identifies a view only by its name.

- Give each view an internal ID when the base opens. A rename by the user is then a rename, not "deleted and added". Do not write this ID to the file.
- Match a view in the newly saved file by the exact name that it had in the old comparison version. A different order does not matter.
- If the view does not exist or its name is not unique, do not guess. Ask: "The view *Tasks* was renamed or deleted. Save your changes as a new view?" The answers are **Save as new view**, **Drop my changes**, and **Cancel**.
- If a new view of the user has the same name as a new view of the other person, add a number to the user's view.

Known limits, to be documented:

- Obsidian does not use Sambee's edit locks. A very small time gap between the comparison and the write remains.
- Sambee writes text files in place today. An interrupted write can damage the file, but the unsaved changes are still in the browser. Atomic replacement for all text saves is a separate improvement, because it can change permissions and the created time on some servers.

**Exit:** a user creates a useful base in Sambee without YAML, and Obsidian opens it correctly. A base with comments and plugin settings keeps them after a save.

### Phase 5: Mark a collection root

This small phase is for users without Obsidian. It lets a base in a subfolder use all notes of a larger collection.

- Add the command **Use this folder as collection root** to the file list and the base viewer. It creates `.sambee/collection.json` with a version number and no other settings.
- Add the command **Remove collection root**. It deletes only this file, never the `.sambee` folder, because native editing also uses the folder.
- Before each change, show which folder becomes the root and that this applies to everyone who uses it.
- If the folder or a parent folder already has a root, show it. Do not create a second marker in a folder that has an `.obsidian` folder.
- On a read-only connection, do not show the commands.

A settings dialog is not necessary, because there are no settings.

**Exit:** a base in a subfolder shows notes from the complete collection after the user marks the root. Native editing still works in this folder.

## Effort and Risk

| Phase | Effort | Risk | Main reason |
|---|---|---|---|
| Fix first | Small | Low | All Markdown parsers must use the same plugins, and two editors must keep line endings |
| 0 | Small to medium | Low | Prototype and more realistic measurements |
| 1 | Small to medium | Low | The new viewer palette, and YAML inserts in the open draft |
| 2 | Medium to large | Medium | Different link rules, authenticated images, and the file list on two backends |
| 3 | **Very large** | **High** | Table quality, scan speed, and two backends |
| 4 | **Large** | Medium | Filter editor, and saves to a shared file |
| 5 | Small | Low | Two commands and one small file |

| Risk | Response |
|---|---|
| The first scan is too slow on large or remote shares | Measure in Phase 0. Read only necessary notes. Show early results. Add an index only if the data shows the need. |
| The scan puts load on the file server or blocks other work | Strict limits, 4 parallel reads, one scan for each user and connection, and immediate stop on close |
| Mac users expect bases on local drives | Clear message and documentation. Plan safe macOS traversal as a separate task. |
| Obsidian changes the format or its functions | Record the supported Obsidian version. Keep unknown keys. Add new fixtures for changes. |
| We own about 2,500 lines of engine code | Keep it separate, with its tests and no UI dependencies |
| Results are different from Obsidian without a warning | Compare with captured Obsidian results. Show an error for unsupported functions. |
| A harmful `.base` file | Worker with a time limit, no HTML, no external images, and safe links only |
| The table becomes too complex | Add an item only if it supports a principle in this plan |

## Validation

| Area | Tests |
|---|---|
| YAML protection | Open, edit, and save files with lists, numbers, tables, and comments in frontmatter |
| Engine | Imported fixtures, date and region cases, comments kept after changes, slow expressions, `this`, chained formulas, missing created time |
| Skipped notes | For each filter fixture, the result with and without the early skip is identical. Include formulas that read a skipped note directly, through a link, and through another note. |
| Access | Denied note with the same size and time, deleted note, lost connection access, and a temporary connection failure |
| Note parser | Frontmatter, tags in code blocks, CRLF, byte order mark, invalid text, duplicate names |
| Scan | The same fixtures for Python and Rust: links, access errors, limits, stop, lost authorization, files that change between `files` and `read` and during a read, also if the change affects a filter, denied parent folders, paths outside the root, dot folders, other file types, and characters at the 1 MiB limit. Also test that a save, rename, or delete works while a note is read. |
| Load | Browsing and search during a scan, two browser tabs, several accounts on one connection, and each limit for text and time |
| Memory | Notes with very large properties and many links, removal of old collections, and one base above its limit |
| Editor | Snippet, table, and link completion with and without frontmatter, and no Markdown completion in the YAML |
| Images | Sign-in, cancel, release of object URLs, SVG, failed files, external images, and print with a slow image |
| Frontend | Loading rules, sort and group state, read-only connections. Return from a note after editing, after links between notes, and after a reload. |
| Unsaved changes | Each row of both tables, browser Back, Forward, and jumps in the history, and **Save** from an open note. Warning on tab close while a note is open. Unsaved base and unsaved note at the same time, with Cancel in each question. Settings on top of a base or note through the browser history. Each action that ends the session, with Save, Discard, and Cancel. Session ended by an administrator, and account change. |
| Save | Lock held, lock lost, file changed once and twice, file changed while a note is open, edits during a save, edits after a failed save, two saves in a row, different settings and the same setting changed by two users, view renamed, moved, or deleted by another user, two views with the same name, failed write, failed check after a correct write, and a damaged file, on SMB and local drives |
| Browser | Playwright: keyboard only, 20,000 rows, narrow widths, zoom, both themes, forced colors |
| Compatibility | Open and save the same collection in Sambee and Obsidian. Check that Sambee changes nothing in `.obsidian`. |

Also run:

- `node scripts/validate-localization.mjs --release` after text changes. All 12 languages need the new text.
- `python3 website/scripts/docs-report.py --output website/meta/docs-reports/docs-structure-report.html` after documentation changes.

Before new packages are added, follow the [dependency update workflow](../website/content/docs/5.0/developer-guide/release-and-versioning/dependency-update-workflow/index.md).

## Documentation

Use the `docs-update` skill. Put the text in the version that first includes the feature.

| Phase | Documentation |
|---|---|
| Fix first | What's New: Sambee no longer changes property values or line endings. Developer guide: shared Markdown plugins and line endings. |
| 1 | User guide: properties and commands. Developer guide: viewer commands. |
| 2 | User guide: links between documents, and the macOS limit |
| 3 | New user guide page for bases, with limits, supported systems, and differences from Obsidian. Developer guide: engine, scan contract, worker, and return target. |
| 4 | User guide: create and change bases, and save conflicts |
| 5 | User guide: mark a collection root. Admin guide: files in `.sambee`. |
| All | What's New, with a focus on the benefit for the user |

## Open Decisions

Each item has a recommendation or a time for the decision. None of them blocks the YAML fix, Phase 0, or Phase 1.

| No. | Question | Recommendation | Decide |
|---|---|---|---|
| 1 | What does a single click on a row do? | It moves the focus. The name opens the note. | Later, with the prototype |
| 2 | What if the first scan is too slow? | None yet. Use the measurements. | Later, at the end of Phase 0 |
| 3 | Does Close on a note return to the base? | Yes. The user can then continue in the table. | Before Phase 3 |
| 4 | Are bases without a collection limited to their own folder? | Yes. This keeps scans small and results clear. | Before Phase 3 |
| 5 | When does Companion get safe traversal on macOS? | Plan it after Phase 3, with a Mac for tests. | After Phase 3 |

## Next Step

1. Correct the YAML bug in [Fix first](#fix-first-protect-yaml-data).
2. Start Phase 0. Phase 1 does not depend on its results, so both can run at the same time.
