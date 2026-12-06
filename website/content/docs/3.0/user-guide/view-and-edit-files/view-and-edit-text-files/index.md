+++
title = "View and Edit Text Files"
+++

Edit supported text files directly in their existing storage. **Save** writes to the source file; read-only storage cannot be edited. Local files require [Companion access](../../use-local-drives-and-desktop-apps/access-local-drives/). See [Text File Support and Syntax Highlighting](../../reference/text-file-support-and-syntax-highlighting/) for formats and limits, or [Edit Markdown](../edit-markdown/) for rendered table editing.

In the desktop Markdown preview, open **More actions** to print or delete the file. **Keyboard shortcuts** in that menu shows the shortcuts for the current mode.

## Saving and Locks

Files without write permission, files on read-only connections, ZIP members, and files above the configured editing limit stay read-only. You can still read or download them.

Editing requires a file lock. If Sambee cannot resume editing after a connection loss, use **Retry editing** when it is available. If the saved file changed while you had a draft, choose **Use saved file** or **Keep my draft**. Keeping the draft does not save it. See [File Locking and Conflict Resolution](../file-locking-and-conflict-resolution/).

If the saved file grows past the editing limit, your draft stays visible in read-only mode. Copy it before you close the editor, or retry editing after the file size decreases.

You can edit during an ordinary Save. Save writes the revision captured when it began; later edits remain unsaved. A failed save keeps your changes in the editor. Finish input-method composition before saving.

## Unsaved Changes and Recovery

The text editor closes directly to the file list. With unsaved changes, **Save** writes them before leaving, **Discard** leaves without saving, and **Cancel** keeps editing. A failed save keeps the editor open. Navigation does not undo saved changes or restore discarded edits.

If sign-in interrupts editing, eligible drafts can be stored in this browser tab. Recovery is not a substitute for saving. See [Recover Unsaved Edits](../recover-unsaved-edits/).

For an installed application instead, see [Edit Files in Desktop Apps](../../use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/).
