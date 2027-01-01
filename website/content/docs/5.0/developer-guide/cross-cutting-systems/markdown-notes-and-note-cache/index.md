+++
title = "Markdown Notes and the Note Cache"
+++

Properties, tag suggestions, links between documents, and [Obsidian bases](../obsidian-bases/) use the same facts about Markdown notes. This page shows how the browser gets, stores, and uses them. SMB connections and local drives use the same contract.

## Components

| Path | Responsibility |
|---|---|
| `shared/note-scan/` | Contract, limits, and fixtures for the backend, Companion, and the browser |
| `backend/app/api/note_scan.py`, `backend/app/services/note_scan*.py` | SMB requests |
| `companion/src-tauri/src/server/note_scan_*.rs` | Local-drive requests |
| `frontend/src/bases/notes/` | Parser and editor for properties, tags, and `[[links]]`. Pure functions without browser APIs. |
| `frontend/src/bases/noteScan.ts` | Client for the two streams |
| `frontend/src/bases/noteIndex.ts` | Update algorithm. Runs in `noteIndex.worker.ts`. |
| `frontend/src/bases/noteCache.ts` | IndexedDB storage |
| `frontend/src/bases/noteIndexClient.ts` | Page side of the worker, and the `useNoteIndex` hook |
| `frontend/src/components/Viewer/useNoteCommands.tsx` | **Add property**, **Add tag**, and **Add alias** |
| `frontend/src/components/Viewer/useDocumentLinks.tsx` | Links and images in the preview |

## Change Properties

`editProperties.ts` returns one `TextChange` for the affected lines. The dialog sends it to the open editor draft. Thus, Undo, Save, and edit locks work as for typed text.

- Calculate the change when the user submits the dialog, from the text of the editor at that moment. Another program can change the file while the dialog is open, and then old positions damage the text.
- Don't serialize the complete YAML block. This changes comments, quotes, and line ends that the user didn't edit.
- Keep all parts of an existing value, also if a part isn't a valid tag.
- Obsidian reads a text such as `tags: a, b` as one invalid tag, so Sambee does the same. **Add tag** changes the text into a list with all its parts.
- If a note has the same property several times, in different upper and lower case, `setProperty` changes all of them. **Add tag** and **Add alias** refuse such a note, because each property can have different items.
- After the edit, the module parses the new text and compares it with the expected values. If they differ, it reports `unsupported` and changes nothing.
- Parse Markdown only with `remarkMarkdownSyntax`. It recognizes a frontmatter block only if the block has a closing line. The CodeMirror equivalent is `codeMirrorFrontmatter.ts`.

## Scan Requests

An update lists all files and then reads only new or changed notes.

| Request | Result |
|---|---|
| `POST .../note-list/v1` | Finds the vault above a file and streams the size, created time, and modified time of each file. It doesn't open files. |
| `POST .../note-read/v1` | Streams the text and the file facts of up to 200 named `.md` files |

Both return NDJSON. The last record says if the result is complete, or why not. A stream without this record was interrupted. **A partial result must never look complete.**

- The scan doesn't follow links or reparse points. It skips folders that start with a dot, but only below the vault, because the vault itself can be in such a folder.
- The backend compresses the list with gzip, because an open base requests it again and again. It sends each record immediately, so that the stored rows don't wait. Companion doesn't compress, because its data stays on the same computer.
- A read request accepts each `.md` file, also in a hidden folder. The browser names only listed notes, and doesn't read a saved note in a hidden folder of the vault.
- A read request does the same path and link checks as the list.
- A note that can't be read is a result with an error. It doesn't stop the request.
- A subfolder that denies access is named, and the list can still be complete. Other folder errors make it partial.
- One request runs for each account and connection, and eight in total. Others wait and receive a `waiting` record, so that the client can show progress.
- The server checks the authorization before the first record and then at least each second, because a request can wait a long time for its place. Companion checks the pairing before it opens the drive.
- If the access ends during a request, the last record has the reason `access_lost`. This also happens if an administrator changes the connection. Thus, `noteScan.ts` sends the same request again, and the status of the answer decides what happens to the stored data.
- On macOS, Companion returns `platform_unsupported`.

The SMB service uses the compound reads from [Live File-System Search](../../backend-architecture/smb-change-notification-and-directory-freshness/#live-file-system-search). `smb_source_worker.py` contains the shared lifetime of the worker, the pool lease, and the timeout. Change the contract, both servers, and the fixtures together.

## Note Cache

The `sambee-notes` database has one entry for each note, and one entry with the facts of all files. A record contains properties, tags, links, and errors, but not the text. The key contains the account, the connection, and the folder.

An update does these steps:

1. Request the list, and show the stored records after its first record confirms the access.
1. Read a note if it's new, if its size or modified time changed, or if the last read failed. If the parser fails for a note, the note gets the error `unreadable`, and the update continues.
1. Save the records after each read request, so that a stopped update continues there.
1. Remove the records of missing files, but only after a complete list.

An open base repeats the update [to find changes by other programs](../obsidian-bases/#changes-by-other-programs). Thus, `noteIndex.ts` saves the facts of all files only if they changed.

After a save or a deletion in Sambee, the worker reads this one note again (`noteIndexClient.noteChanged`). If the note doesn't exist now, it removes the record.

A base can use a folder without a vault. Such a folder is a scope like a vault, with its own entries. **Refresh all notes** in a base deletes its stored records, and then reads all notes. This is necessary only if a program changed a note but kept its size and modified time. Updates of the same scope read one after another, and the deletion is part of this order. Otherwise, an update that already runs could mark the remaining notes as complete.

An update can wait a long time for other requests of the same connection. Thus, `readChanges` checks again immediately before it deletes or reads notes: the base must still be open, the time limit must not be over, and the user must still have access.

| Event | Stored data |
|---|---|
| Sign-out | Stays on disk. The worker stops. |
| Other account | Stays, but is never used for this account |
| Connection removed, or access lost (`404`) | Deleted for this connection |
| The server refuses the session or the pairing (`401`, `403`) | Stays on disk for the next sign-in, but is hidden |
| Companion doesn't run | Stays, because this isn't a loss of access |
| Not used for 30 days | Deleted when Sambee starts |
| New `NOTE_PARSER_VERSION` or `RECORD_FORMAT` | Deleted completely |
| IndexedDB is blocked or full | The index works in memory |

If any request shows that the access ended, `checkAccess` in `noteIndex.ts` hides the connection before the next request starts:

- It removes the notes from memory, and sends the problem `access-lost` to all documents and bases that show them.
- Questions about links and files get no stored names, and nothing loads the notes from the disk.
- Only a request that the server accepts ends this state. Another problem, for example a lost connection, doesn't show the notes again.

Send all note requests through `checkAccess`.

Increase `NOTE_PARSER_VERSION` for each change that gives a different result for the same note.

If the worker stops because of an error, the next use starts a new one. The page then sends all open documents to it again.

Some workers never start, and the browser reports no error. For example, the request for the script hangs, or a debugger or an agent that controls the browser pauses all new workers. Thus, the worker answers `start` with `ready`, and the page waits only `START_LIMIT_MS` for its first message:

- An open base shows the error `not-started` with **Retry**, which starts a new worker.
- Questions get the answer `null`, so links and images continue with the paths that they can test directly.
- Until a worker answers, later questions also get `null` immediately. Each one starts a worker in the background if none is starting, so that the index works again as soon as the browser permits it.

The page doesn't start a new worker by itself, because a browser that pauses one worker also pauses the next one.

Requests for the same vault share one index, also while it loads from the disk.

The worker can't use the page session. It asks the page to prepare each request through `api.prepareNoteScanRequest`. Don't import modules that use `window` into the worker.

## Tag Suggestions

`useNoteSuggestions` starts one update in each page session, when a user opens **Add tag** or the editor. Suggestions come from memory and never wait for the server. `tagSuggestions.ts` contains the order and the rules for spelling. Sambee never scans a folder that isn't in a vault only for suggestions, because it can be a complete share. If the user opened a base there, suggestions use its scope.

## Links and Images

`documentLinks.ts` changes an address to candidate paths. It rejects addresses with a protocol, and paths above the root of the connection. The viewer finds the file in this order, so that most links need no search:

1. Ask the worker for a match in the stored list of the vault (`find-known`). This sends no request to the server. A path from the root of the vault goes before the folder of the document, as in Obsidian: `[[Sauce]]` opens `Sauce.md` in the root, also from a folder with its own `Sauce.md`.
1. Test all candidates at the same time.
1. For `[[name]]`, list the files of the vault (`find-linked`). This doesn't read notes.

The stored list can be old, because other programs create and move files at any time:

- The viewer loads the document before it opens it. If the file is missing, it continues with the next step.
- If a list has no match, `find-linked` requests a new one. Questions within a few seconds share one list, for example for all images of a document. See `LIST_REUSE_MS`.
- Suggestions after `[[` never wait for the server. If the list is older than `SUGGESTION_LIST_MAX_AGE_MS`, they request a new one in the background.

If the browser has no list of the vault yet, the second step finds a file in the folder of the document first. A complete list only for this rare case would make the first link slow.

`openLinkedFile` in `useWorkspaceNavigation.ts` adds a history entry, so that Back returns to the previous document. The heading of a link is in the history state, not in the address. Leave guards for unsaved changes stay active.

`HeadingLink` handles links to a heading, a footnote, or the start of the same document (`#heading`, `#`). The browser must not follow such a link: its history entry has no Sambee state, so Sambee would reset the open tabs and load the document again.

`DocumentImage` loads images with the session of the user, four at a time, and releases the object URL when it unmounts. External images load without sign-in data.

## Validation

| Change | Tests |
|---|---|
| Start and restart of the worker | `frontend/src/bases/__tests__/noteIndexClient.test.ts` |
| Contract or limits | `backend/tests/test_note_scan.py`, `cargo test note_scan`, and `frontend/src/bases/__tests__/noteIndex.test.ts` |
| Parser, properties, or tags | Tests in `frontend/src/bases/notes/` |
| Links and images | `frontend/src/components/Viewer/__tests__/documentLinks.test.tsx` |

## Where to Continue

- [Obsidian Bases](../obsidian-bases/) explains queries and the steps to save a cell.
- [Keyboard Shortcuts and Command Model](../../frontend-architecture/keyboard-shortcuts-and-command-model/) explains the viewer commands.
- [Viewer Architecture and Preview Contracts](../../frontend-architecture/viewer-architecture-and-preview-contracts/) explains the Markdown viewer and editor.
