+++
title = "Use Properties, Tags, and Links in Notes"
+++

Sambee works with the Markdown notes of other apps, such as Obsidian. You can see and add properties, reuse the tags you already have, and follow links from note to note. To see and change the properties of many notes in one table, [open an Obsidian base](../work-with-obsidian-bases/). Sambee never changes the settings of an Obsidian vault.

## See and Add Properties

If a note has properties at the top (YAML frontmatter), the preview shows them as a list above the text. They aren't printed.

To add a property, tag, or alias, press <kbd>Ctrl</kbd> + <kbd>P</kbd> in the Markdown viewer or editor and choose **Add property**, **Add tag**, or **Add alias**. On a phone, use **More actions**. In the file list, focus a Markdown file and press <kbd>Ctrl</kbd> + <kbd>P</kbd>.

- Sambee opens the editor and changes only the affected lines. Your change isn't stored until you save.
- To change or remove a property, edit it in the text.
- If the properties contain an error, Sambee doesn't change them. The message tells you which line to correct.

## Reuse Your Tags

**Add tag** suggests the tags of your vault, with the most used tags first. This helps you to avoid several spellings of the same tag. To add a tag that doesn't exist yet, choose **Create**.

Obsidian needs a list in the `tags` property. It doesn't recognize the tags in a text such as `tags: recipes, baking`. If your note has such a text, **Add tag** changes it into a list and keeps all tags.

The editor suggests tags, too: in the `tags` property, and in the text after `#` and one character.

Suggestions come from all notes in the same Obsidian vault. This is the nearest folder above the note that contains an `.obsidian` folder. On the first use, Sambee reads the notes of the vault. You can enter a tag while this continues. Outside a vault, Sambee suggests the tags of a folder after you [opened a base](../work-with-obsidian-bases/) in it.

Suggestions aren't available in these cases, but you can always enter a tag:

- The note isn't in a vault, or in a folder where you opened a base.
- The note is on a local drive of a Mac.
- The note is on a local drive, and Sambee Companion doesn't run or is too old. Start or update it.

A vault can have up to 100,000 files and folders, and 20,000 notes. In a larger vault, some tags are missing.

## Follow Links and See Images

The preview opens links to other files on the same connection in Sambee. Use the Back button of your browser to return. These links work:

| Link | Opens |
| --- | --- |
| `[Sauce](../Basics/Sauce.md)` | A file, starting from the folder of the note |
| `[[Sauce]]` | A note by its name |
| `[[Sauce\|my sauce]]` | The same note, with a different link text |
| `[[Sauce#Method]]` | The note at a heading |

Images of the same connection appear in the text, also in the form `![[photo.png]]`.

Sambee finds a name in double brackets as Obsidian does: first at the top level of the vault, then in the folder of the note, and then in all other folders. If several other folders contain a file with this name, you choose one. Outside a vault, Sambee looks only in the folder of the note.

To insert a link in the editor, type `[[` and choose a file.

Links in a ZIP archive don't open. Extract the archive first.

## Note Data in Your Browser

To show suggestions and bases immediately, this browser stores the file names, properties, tags, and links of the notes in your vaults, and in other folders where you opened a base. It doesn't store the text of the notes.

The data stays in the browser after you sign out. Another Sambee account doesn't see it, but a person who uses the same browser profile can read it with developer tools. **On a shared computer, use a private window, or delete the data before you leave.**

To delete it, open **Settings**, then **Account**, and choose **Clear stored note data**. Sambee also deletes the data of a vault or folder that you didn't use for 30 days, and of a connection that you can't access anymore.
