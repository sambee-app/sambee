+++
title = "Work with Obsidian Bases"
+++

An Obsidian base (a `.base` file) shows your notes as a table, with a row for each note and a column for each property. Sambee opens bases in the browser, also on your phone. You can sort and search the table, open a note and come back to the same place, and change properties without opening the notes.

## Open a Base

Select a `.base` file in the file list. If the base has several views, choose one at the top left.

Sambee fits the columns to your window if possible, and shortens a few very long texts for this. Columns with a width that you set in Obsidian keep it. If a view has too many columns for your screen, hide some with **Columns**. The search then ignores them.

Sorting, searching, hiding columns, and changing their widths never changes the base. **Reset view** brings back the saved view.

When you open a note from the table and close it, you return to the same row. If you changed the note, the table shows the new values. The same applies if you change the base itself with **Open as text** in **More actions**.

### Which Notes a Base Contains

- In an Obsidian vault, a base can use all notes of the vault. The filters of the base decide which ones you see.
- Outside a vault, a base uses the notes in its own folder and in the folders below.

When you open a base for the first time, Sambee reads all these notes. Rows appear while this continues. After that, the base opens immediately, and Sambee reads only new and changed notes.

### Changes by Other Programs

The table stays up to date while you or others change notes in Obsidian or another app. Changes usually appear within a few seconds. With large folders or slow connections, this can take up to two minutes.

If you don't want to wait, or if a value is missing, choose one of these commands in **More actions**:

- **Refresh changed notes** (<kbd>Ctrl</kbd> + <kbd>R</kbd>) looks for changes immediately.
- **Refresh all notes** takes longer, because Sambee reads every note again. Use it if the table still shows an old value. Some programs change a note but keep its size and modification time, so Sambee can't notice the change.

While a base with thousands of files is open, these checks transfer data regularly. Close the base if you use a metered connection.

## Change Properties in the Table

Double-click a cell, or press <kbd>F2</kbd>. A checkbox changes with one click or <kbd>Space</kbd>. On a phone, tap the row to see and change all its properties.

**Sambee saves each cell immediately, there's no Save button.** Press <kbd>Ctrl</kbd> + <kbd>Z</kbd> to undo your last changes while the base is open. If another program changed the same cell after you, Sambee asks before it restores your old value.

- Sambee changes only this property. The rest of the note stays exactly as it is.
- Text, lists, tags, and links suggest the values you already use.
- If your change moves a note to another place or out of the table, its row stays where it is until you choose **Update**.

You can't change these cells in the table:

- Formulas, and facts about the file, such as its size
- Values with several lines or with nested data. Open the note to change them.

### If a Cell Isn't Saved

The cell keeps your new value and is marked, and a message tells you why. You can then try again or discard the value.

| Message | What you can do |
| --- | --- |
| The note is open for editing in another place | Close the note there, then choose **Retry**. |
| The property has another value now | Another program changed it. Choose **Use saved value** or **Keep mine**. |
| The connection was lost | Choose **Retry** when the connection works again. |

If you close the base before all cells are saved, Sambee asks first.

## Differences from Obsidian

Filters, formulas, groups, sort order, and summaries follow the same rules as in Obsidian. These parts are different:

- Sambee shows each view as a table, also cards, lists, and maps.
- The name of the note is always the first column.
- The summary **Average** ignores notes without a value. Obsidian counts them as 0, so it can show a different average.
- Views that use `file.backlinks` don't open.
- If a view is sorted or grouped by a formula that isn't a column, Sambee uses this formula. Obsidian ignores it.
- Sambee doesn't show bases that are embedded in a note.
- To change views, filters, or formulas, choose **Open as text**, or use Obsidian.

## Limits

- A vault or folder can have up to 100,000 files and folders, and 20,000 notes. In a larger one, the results are incomplete, and Sambee tells you.
- Sambee doesn't read notes that are larger than 1 MiB. Their rows show only the name and other facts about the file.
- Bases on a local drive need [Sambee Companion](../../use-local-drives-and-desktop-apps/install-and-pair-the-companion-app/). They aren't available on local drives of a Mac.
- A base in a ZIP archive opens as text. Extract the archive to see the table.

Sambee stores the properties of your notes in this browser, so that bases open immediately. On a shared computer, read [how to protect or delete this data](../properties-tags-and-links-in-notes/#note-data-in-your-browser).
