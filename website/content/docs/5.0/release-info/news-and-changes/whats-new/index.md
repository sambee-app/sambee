+++
title = "What's New"
+++

## Work with Your Obsidian Vault in the Browser

Sambee used to treat the notes of an Obsidian vault like separate text files. Now it understands how they belong together: Bases collect your notes in tables, properties and tags describe them, and links lead from one note to the next. All of this works on your phone, too. You can also use bases, properties, and links for Markdown notes outside a vault.

### See Your Notes as a Table

When you opened an Obsidian base (a `.base` file), you saw only the text of the file. Now you see a table with a row for each note and a column for each property, including the views, filters, formulas, groups, and summaries of the base. Sort and search it, hide the columns you don't need, open a note, and return to the same row. See [how to work with bases](../../../user-guide/view-and-edit-files/work-with-obsidian-bases/).

### Change Properties and Tags Without Writing YAML

To set a status or add a tag, you had to write YAML at the top of the note, and remember how you spelled the tag before. Now you can choose the way that fits your task:

- **For many notes, use a base:** [Change the cells directly in the table](../../../user-guide/view-and-edit-files/work-with-obsidian-bases/#change-properties-in-the-table). Sambee saves each change immediately, and you don't need to open the notes.
- **For a single note, use a command:** Press <kbd>Ctrl</kbd> + <kbd>P</kbd> and choose **Add tag**, **Add property**, or **Add alias**. See [how to add properties](../../../user-guide/view-and-edit-files/properties-tags-and-links-in-notes/#see-and-add-properties).

Both ways suggest the tags you already use, with the most frequent ones first. The Markdown editor suggests them, too, while you type. The preview no longer shows properties as garbled text, but as a clear list with an icon for each type.

### Follow Links and See Images

In a Markdown preview, links to other notes didn't work, `[[wiki links]]` were plain text, and images from your share were missing. Now you can go from note to note, return with the Back button, and see images in the text. See [how links and images work](../../../user-guide/view-and-edit-files/properties-tags-and-links-in-notes/#follow-links-and-see-images).

### Use Sambee and Obsidian at the Same Time

When you changed an open file in Obsidian or another app, Sambee still showed the old text, and saving in Sambee could overwrite your change without a warning. Now you can keep files open in both apps:

- **You see the current version:** Open Markdown and text files update shortly after the other app saves them. The table of an open base stays up to date, too, no matter which app changes your notes. If the folder is too large for this, use the **Refresh** button above the table.
- **You decide which version to keep:** If the other app changed the same file or table cell, Sambee asks you before it replaces anything.
- **Sambee changes only what you edit:** Saving a note could change lists and tables inside its properties, or even make the properties unreadable for other apps. Now properties stay exactly as they are, unless you edit them.

See [how Sambee handles changes by other programs](../../../user-guide/view-and-edit-files/file-locking-and-conflict-resolution/#changes-by-other-programs).

## Keep Track of Many Folder Tabs

If you work with many open folders, it's now easier to see, find, and close their tabs. See [how to work with folder tabs](../../../user-guide/find-and-browse-files/connect-to-an-smb-share/#keep-multiple-folders-open-with-tabs).

### See and Reach Hidden Tabs

When you had more folder tabs than fit in a pane, nothing showed that some were hidden. The tab bar now shows how many tabs are hidden and on which side. Look through them with the arrows, the mouse wheel, or a swipe, without leaving the current folder.

### Find a Tab in the List

With many open folders, the **All tabs** list was hard to scan. You can now type to find a tab, and icons show which tabs are folders, ZIP files, searches, or drives. Search tabs show what you searched for and where, and long paths keep the folder name in view. To open the list, press <kbd>Alt</kbd> + <kbd>Down</kbd> (<kbd>Option</kbd> + <kbd>Down</kbd> on macOS).

### Close Many Tabs at Once

You had to close tabs one by one. Now you can close all duplicate tabs, or all tabs except the current one, in one step. If you close too many, **Undo** brings all the folder tabs back.

## Do More with File Search

### Work on Files Directly in the Results

To rename, delete, copy, or move a file you found, you first had to open its folder. Now you can do this without leaving the results tab, and extract ZIP files there, too. In narrow panes, Details now shows the size and date of each result. When you close a viewer, Sambee returns to the same results and focuses the last file you viewed if it's still listed. See [how to work with files in the results](../../../user-guide/find-and-browse-files/smart-navigation-and-the-quick-bar/#work-with-files-in-the-results).

### Get Results Sooner on SMB Shares

[File Search](../../../user-guide/find-and-browse-files/smart-navigation-and-the-quick-bar/#find-files-with-file-search) now needs far fewer requests for each folder. The difference is largest for shares with many nested folders, and if you connect over a VPN or another slow network. In our test with 5,000 files in 121 folders, a complete search took less than half a second instead of about two and a half seconds. Also, other apps can now rename or delete a ZIP file while Sambee searches in it.

## Get Things Done Faster in Viewers and Editors

### Find Any Action by Name

You no longer need to remember the shortcuts of a viewer. Press <kbd>Ctrl</kbd> + <kbd>P</kbd> in the Markdown, text, image, PDF, or base viewer, and type what you want to do.

### See Where You Are on the Keyboard

When you moved through the toolbar of a viewer with <kbd>Tab</kbd>, the light theme didn't show which button had the focus. Now every button has a clearly visible frame. Menus also show the shortcuts of their actions, so you learn them while you work.

### Leave the Editor Without Waiting

When you closed the editor, Sambee waited for the server before it returned to the document or the file list. On a slow connection, this took a noticeable time. The editor now closes immediately.

## Open Files in the App You Want

### Choose How to Open a File with a Mouse Click

You can now choose how to open a file when clicking it with the mouse: modifier keys let you choose a Sambee viewer, open the file in its usual desktop app, or choose a different desktop app. See [which keys to hold](../../../user-guide/find-and-browse-files/keyboard-navigation-and-shortcuts/#choose-how-to-open-a-file-with-the-mouse).

### Desktop App Launch Messages Clear Sooner

After you edited an SMB file in a desktop app, the request message could still be on screen when you returned to Sambee. It now disappears after 3 seconds, even while you're in the desktop app. You can still check sync progress in [Background Sync](../../../user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/#check-sync-status).

## OIDC: Sign In Without Unnecessary Password Prompts

When Sambee couldn't renew your session, for example because the refresh token had expired, you had to re-enter your password at the OIDC identity provider, even if your single sign-on (SSO) session there was still active. With Authelia, this sign-in failed despite the correct password, and you were locked out. Sambee now uses your active SSO session, so you can sign in again without your password.

For security, you still have to authenticate again in a browser whose session you ended with **Revoke**, or when your last sign-in at the identity provider is older than the interactive sign-in interval (30 days by default). See [when users need their password again](../../../admin-guide/authentication/openid-connect-authentication-operations/#when-users-need-their-password-again).
