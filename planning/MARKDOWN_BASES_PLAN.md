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
| Settings folder | `.sambee`. An option for each collection stores property types in `.obsidian` instead. |
| Engine | Copy and own. Start from the MIT-licensed `obsidian-bases-parser` source and its tests. |
| Layout | Table only. Cards and other layouts come later. |
| Rows | Read-only. Users cannot edit notes from the table. Users can create and change the base itself. |
| Collaboration | No simultaneous editing, presence, or comments. |
| Commands | Add property, tag, and alias through `Ctrl+P`. There is no `Ctrl+;` shortcut. |
| Saving view changes | Never automatic. The user selects **Save view**. |

### Not in scope

- Cards, list, Kanban, and map layouts, and layouts from Obsidian plugins
- Cell editing
- A form to edit the properties of an open document. The commands add properties, and the YAML source is the place to change or remove them.
- Bases embedded in notes (`base` code blocks and `![[file.base]]`)
- `file.backlinks`, and link updates after a rename
- A persistent index of note content
- Bases and notes inside ZIP archives
- Adding properties to several files at the same time

## Facts That Shape the Design

These facts come from the current code, from tests in the running app, and from the Obsidian documentation.

| Fact | Effect on the plan |
|---|---|
| `Ctrl+P` does nothing visible while a document is open. The viewer covers the quick bar and keeps the focus. | The viewer needs its own command palette. |
| The Markdown preview shows frontmatter as normal text. | Correct this before other property work. |
| `resolveMarkdownLinkHref` in [MarkdownViewer.tsx](../frontend/src/components/Viewer/MarkdownViewer.tsx) resolves relative links against the browser URL. | Relative links open the wrong address today. |
| Native editing creates a `.sambee` staging folder next to each edited SMB file ([smb.py](../backend/app/storage/smb.py)). | Look for a specific file in `.sambee`. The folder alone means nothing. |
| Text and Markdown saves can overwrite a change that another program made ([contentProviders.ts](../frontend/src/pages/FileBrowser/contentProviders.ts)). | A base save must compare the file before it writes. |
| Live search already has safe, link-free traversal, admission limits, and NDJSON streaming for SMB and local drives. | Reuse these parts for the scan. |
| Traversal entries have a size and a modified time, but no created time ([directory_traversal.py](../backend/app/services/directory_traversal.py)). | Add the created time for `file.ctime`. |
| `open_search_file` does not share delete access on SMB. | A scan could block a rename or delete for a short time. Note reads must also share delete access. |
| Companion can be older than the web app. | Use new routes. Show "Update Sambee Companion" if a route is missing. |

### Measurements so far

- **Engine:** 33 ms for 5,000 synthetic notes and 194 ms for 50,000, with one filter, sort, and group.
- **SMB:** about 150 files per second with 8 parallel download requests on the demo share. The sample had only 10 files, so this is a rough guide. At this rate, 1,000 notes take about 7 seconds and 5,000 notes about 35 seconds.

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
| Find `file.backlinks` before the query runs | Show "not supported". A wrong result is not acceptable. |
| Show `html()` as plain text, and do not load images from `image()` | A shared `.base` file is untrusted. An external image can track users. |

Keep `dayjs` only for the `format()` function, which uses Moment.js format codes.

**Slow expressions:** JavaScript cannot stop a regular expression that is running. If a query does not answer in 2 seconds, stop the worker, name the expression in the error, and do not run the query again until the user selects Retry or changes the base. The next run scans again. The source editor search already uses this method.

### Collection root

The root sets which files a base can see and where wikilinks start. The rule is the same for `.base` files and Markdown documents.

1. Start in the folder of the file and go up.
2. Stop at the first folder that contains an `.obsidian` folder or the file `.sambee/collection.json`.
3. If there is none, use the folder of the file.
4. Never go above the connection path or the drive root.

Sambee only checks that `.obsidian` exists. It reads or writes a file there only as described in [Phase 5](#phase-5-collection-settings). The UI always shows the current scope.

### Scan contract

Put limits and test fixtures in `shared/note-scan/`, as for file search. Python and Rust must pass the same fixtures.

| Request | Purpose |
|---|---|
| `POST .../note-scan/v1/files` | Find the root, then stream each file: path, size, created time, and modified time |
| `POST .../note-scan/v1/read` | Read a list of notes and stream the text or an error for each one |

Two requests have clear advantages over one:

- The browser reads only the notes that it needs. A filter such as `file.inFolder("Projects")` removes files before any note is read.
- A later refresh reads only the notes that changed.

Rules:

- Skip all folders that start with a dot. Do not follow links or reparse points.
- List all file types, but read only `.md` files.
- Read only the first 64 KiB if the base uses frontmatter alone. Read up to 1 MiB if it uses tags, links, or embeds in the text.
- Share read, write, and delete access while a note is open.
- Check authorization during the stream, as live search does.
- Use separate admission limits, so a base does not block file search.
- Stop storage work quickly when the user closes the base.
- One unreadable note does not stop the scan. Report it in the result.

Starting limits, to be confirmed in Phase 0: 20,000 files, 120 seconds, 200 notes in each read request, and 8 parallel reads. **A partial result must never look complete.** The UI and all summaries must show that data is missing.

### Cache

- Keep parsed notes in memory only. The key is the account, connection, path, size, and modified time.
- Clear the cache on sign-out, account change, and access change.
- When a base opens again, show the cached rows immediately and refresh in the background.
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
| Link | Start | Display text. A missing target has a different style and a tooltip. |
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

### Loading without movement

| Situation | Behavior |
|---|---|
| Less than 200 ms | Show no loading indicator |
| First scan | Show the toolbar and header immediately, then a quiet progress line: "Reading notes: 420 of 1,300" |
| First results | Show rows early. Add new rows only while the user has not scrolled, focused, or pointed at a row. |
| User started to work | Keep the rows fixed. Show "210 more results" with **Update**. |
| Later openings | Show cached rows immediately. Show a small refresh indicator. |
| Scan stopped | Keep the results. Show "Partial results" with **Continue**. |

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
| Limit reached | "Results are incomplete. Sambee read the first 20,000 files." | Explain how to use a smaller scope |
| Unreadable notes | "3 notes could not be read." | Show list |
| Connection lost | "The connection was lost. These results are from 14:32." | Retry |
| Old Companion | "Update Sambee Companion to open bases on local drives." | Open download |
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
| Open a cached base of 5,000 notes | Rows visible within 200 ms |
| Sort or search 5,000 notes | Result within 100 ms |
| Scroll 20,000 rows and 20 columns | No visible gaps, close to 60 frames per second on a normal laptop |
| Main thread during a scan | No task longer than 50 ms |

Use `@tanstack/react-virtual`, which is already in the project, for rows and columns. Do not add a data-grid library: grouping, pinned areas, and Sambee's keyboard model would need many changes to it.

## Phases

Each phase can be released on its own, except Phase 0.

### Phase 0: Prototype and measurements

Goal: remove the two main risks, UX quality and scan speed, before the large work starts.

- Build a table prototype with generated data: 50, 5,000, and 20,000 rows, long text, empty cells, many tags, and groups.
- Review it with the product owner on desktop and phone, in light and dark themes. Repeat until it is approved.
- Create a generator for realistic test notes. Put them in a separate folder on the demo share and remove them after the test.
- Measure the scan on SMB and on a local drive with 1,000 and 5,000 notes. Compare 1, 4, 8, and 16 parallel reads.
- Confirm the limits and update this plan.

**Exit:** the prototype is approved. If the first scan of 1,000 notes takes more than 10 seconds, decide if a persistent index must come first.

### Phase 1: Properties and viewer commands

**Preview and editor**

- Add `remark-frontmatter`, so frontmatter is not shown as text.
- In the preview, show the properties as a compact, read-only list above the document. Hide it if there are no properties. Do not print it.
- In the editor, show the YAML as normal source text with syntax highlighting. Users change and remove properties there.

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
- Show a missing target clearly. Do not create a file on a click.
- Suggest files after `[[` in the editor.
- Block unsafe protocols, and paths outside the connection.

**Exit:** the same linked documents work in Sambee and Obsidian on SMB and local drives, with spaces and special characters in the names.

### Phase 3: Open bases as tables

This is the largest phase. Suggested pull requests:

1. Engine copy, then engine changes
2. `read` request in the backend, in Companion, and in the shared fixtures
3. Worker, note parser, cache, and limits
4. `base` viewer type in [FileTypeRegistry.ts](../frontend/src/utils/FileTypeRegistry.ts), [routing.ts](../frontend/src/pages/FileBrowser/routing.ts), and [viewerPreferences.ts](../frontend/src/pages/FileBrowser/viewerPreferences.ts), with a file icon
5. Table with keyboard, sort, search, groups, and summaries
6. Open a note and return
7. Loading, empty, and error states, phone layout, and accessibility checks

In this phase, all view changes are temporary. Users can sort, search, resize, move, and hide columns, and collapse groups. These changes last for the browser session and do not change the file. **Reset view** restores the saved view. **Open as text** is always available.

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
- **Views:** add, rename, duplicate, reorder, and delete.
- **Formulas and custom summaries:** use the text editor in this phase, with YAML highlighting.
- The table shows the result of each change immediately.

**Save**

- Changes stay local until the user selects **Save view**. A dot shows unsaved changes. **Reset view** discards them.
- Leaving asks for confirmation only if filters, groups, or the list of views changed. Sort and width changes do not cause a question.
- On a read-only connection, exploration works, but Save is not shown.

For each save:

1. Get the edit lock (SMB), or check write access (local drive).
2. Read the file again and compare it with the version that was opened.
3. If it changed, let the user choose **Use saved file** or **Keep my changes**.
4. Change only the affected YAML parts. Keep comments, order, and unknown keys.
5. Write the file and release the lock.

Obsidian does not use Sambee's edit locks. A very small time gap between steps 2 and 5 remains. Document this limit.

**Exit:** a user creates a useful base in Sambee without YAML, and Obsidian opens it correctly. A base with comments and plugin settings keeps them after a save.

### Phase 5: Collection settings

**Check the value first:** without a properties form, Sambee uses stored property types only to preselect a type in **Add property** and to choose filter operators. Sambee can usually find the type from the values. Before this phase starts, decide if stored types are still necessary.

Add a **Collection settings** dialog. Open it from the base viewer or the command palette. Follow the [settings form pattern](../website/content/docs/4.0/developer-guide/frontend-architecture/settings-form-dialog-pattern/index.md).

- `.sambee/collection.json` marks the root and stores the settings with a version number. Create it only when a user saves a setting.
- **Store property types in:** Sambee folder (default) or Obsidian folder.
  - Sambee folder: `.sambee/types.json`
  - Obsidian folder: `.obsidian/types.json`
- The setting applies to everyone who uses the collection. The dialog must say this.
- Until a user chooses, Sambee reads `.obsidian/types.json` if it exists, but does not write to it.
- When Sambee writes to the Obsidian file, it uses the save steps from Phase 4, changes only one entry, and keeps all others.
- Do not create an `.obsidian` folder. Offer that option only if the folder exists.

Obsidian's help does not document `types.json`. Check the format with files from a current Obsidian version before this work starts. If the format is unknown or invalid, do not write to it.

**Exit:** a type set in Sambee appears in Obsidian when the Obsidian option is active, and native editing still works in folders that have collection settings.

## Effort and Risk

| Phase | Effort | Risk | Main reason |
|---|---|---|---|
| 0 | Small | Low | Prototype and measurements |
| 1 | Small to medium | Low | The new viewer palette, and YAML inserts in the open draft |
| 2 | Medium | Medium | Obsidian and standard Markdown resolve some links differently |
| 3 | **Very large** | **High** | Table quality, scan speed, and two backends |
| 4 | **Large** | Medium | Filter editor, and saves to a shared file |
| 5 | Small to medium | Medium | Undocumented Obsidian file |

| Risk | Response |
|---|---|
| The first scan is too slow on large or remote shares | Measure in Phase 0. Read only necessary notes. Show early results. Add an index only if the data shows the need. |
| The scan puts load on the file server | Strict limits, few parallel reads, and immediate stop on close |
| Obsidian changes the format or its functions | Record the supported Obsidian version. Keep unknown keys. Add new fixtures for changes. |
| We own about 2,500 lines of engine code | Keep it separate, with its tests and no UI dependencies |
| Results are different from Obsidian without a warning | Compare with captured Obsidian results. Show an error for unsupported functions. |
| A harmful `.base` file | Worker with a time limit, no HTML, no external images, and safe links only |
| The table becomes too complex | Add an item only if it supports a principle in this plan |

## Validation

| Area | Tests |
|---|---|
| Engine | Imported fixtures, date and region cases, comments kept after changes, slow expressions |
| Note parser | Frontmatter, tags in code blocks, CRLF, byte order mark, invalid text, duplicate names |
| Scan | The same fixtures for Python and Rust: links, access errors, limits, stop, lost authorization, files that change during the scan |
| Frontend | Loading rules, return from a note, sort and group state, save conflicts, read-only connections |
| Browser | Playwright: keyboard only, 20,000 rows, narrow widths, zoom, both themes, forced colors |
| Compatibility | Open and save the same collection in Sambee and Obsidian |

Also run:

- `node scripts/validate-localization.mjs --release` after text changes. All 12 languages need the new text.
- `python3 website/scripts/docs-report.py --output website/meta/docs-reports/docs-structure-report.html` after documentation changes.

Before new packages are added, follow the [dependency update workflow](../website/content/docs/5.0/developer-guide/release-and-versioning/dependency-update-workflow/index.md).

## Documentation

Use the `docs-update` skill. Put the text in the version that first includes the feature.

| Phase | Documentation |
|---|---|
| 1 | User guide: properties and commands. Developer guide: viewer commands. |
| 2 | User guide: links between documents |
| 3 | New user guide page for bases, with limits and differences from Obsidian. Developer guide: engine, scan contract, and worker. |
| 4 | User guide: create and change bases, and save conflicts |
| 5 | User guide: collection settings. Admin guide: files in `.sambee`. |
| All | What's New, with a focus on the benefit for the user |

## Open Decisions

Each item has a recommendation or a time for the decision. Phase 0 and Phase 1 can start now.

| No. | Question | Recommendation | Decide |
|---|---|---|---|
| 1 | What does a single click on a row do? | It moves the focus. The name opens the note. | Later, with the prototype |
| 2 | What if the first scan is too slow? | None yet. Use the measurements. | Later, at the end of Phase 0 |
| 3 | Does Close on a note return to the base? | Yes. File Search already works this way. | Before Phase 3 |
| 4 | Are bases without a collection limited to their own folder? | Yes. This keeps scans small and results clear. | Before Phase 3 |
| 5 | Are stored property types still necessary? | Decide after experience with Phase 4. | Before Phase 5 |

## Next Step

Start with Phase 0. Phase 1 does not depend on its results, so both can run at the same time.
