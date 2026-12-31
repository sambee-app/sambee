+++
title = "What's New"
+++

## See Your Obsidian Bases as Tables, and Change Notes in Them

When you opened an Obsidian base in Sambee, you saw only the text of the file. Now you see the table, in the browser and on your phone, with its views, filters, formulas, groups, and summaries. Sort and search it, hide the columns you don't need, open a note, and return to the same row.

To change a status, a date, or a tag, you no longer need to open the note. Change it directly in the table: Sambee saves it immediately and leaves the rest of the note as it is. If another person or app changed the same value, you decide which one to keep. See [how to work with bases](../../../user-guide/view-and-edit-files/work-with-obsidian-bases/).

## Work on Files Directly from File Search

To rename, delete, copy, or move a file you found, you first had to open its folder. Now you can do this without leaving the results tab, and extract ZIP files there, too. In narrow panes, Details now shows the size and date of each result. When you close a viewer, Sambee returns to the same results and focuses the last file you viewed if it's still listed. See [how to work with files in the results](../../../user-guide/find-and-browse-files/smart-navigation-and-the-quick-bar/#work-with-files-in-the-results).

## Choose How to Open a File with a Mouse Click

You can now choose how to open a file when clicking it with the mouse: modifier keys let you choose a Sambee viewer, open the file in its usual desktop app, or choose a different desktop app. See [which keys to hold](../../../user-guide/find-and-browse-files/keyboard-navigation-and-shortcuts/#choose-how-to-open-a-file-with-the-mouse).

## See and Reach Hidden Folder Tabs

When you had more folder tabs than fit in a pane, nothing showed that some were hidden. The tab bar now shows how many tabs are hidden and on which side. Look through them with the arrows, the mouse wheel, or a swipe, without leaving the current folder. To see all tabs in one list, press <kbd>Alt</kbd> + <kbd>Down</kbd> (<kbd>Option</kbd> + <kbd>Down</kbd> on macOS). See [how to work with folder tabs](../../../user-guide/find-and-browse-files/connect-to-an-smb-share/#keep-multiple-folders-open-with-tabs).

## Find and Clean Up Folder Tabs Faster

With many open folders, the **All tabs** list was hard to scan, and you had to close tabs one by one. You can now type to find a tab, and icons show which tabs are folders, ZIP files, searches, or drives. Search tabs show what you searched for and where, and long paths keep the folder name in view. Close all duplicate tabs, or all tabs except the current one, in one step. If you close too many, **Undo** brings all the folder tabs back. See [how to work with folder tabs](../../../user-guide/find-and-browse-files/connect-to-an-smb-share/#keep-multiple-folders-open-with-tabs).

## Desktop App Launch Messages Clear Sooner

After you edited an SMB file in a desktop app, the request message could still be on screen when you returned to Sambee. It now disappears after 3 seconds, even while you're in the desktop app. You can still check sync progress in [Background Sync](../../../user-guide/use-local-drives-and-desktop-apps/edit-files-in-desktop-apps/#check-sync-status).

## Edit Markdown Notes Without Changing Their Properties

If a Markdown note had properties at the top (YAML frontmatter), Sambee treated them like normal text. Saving an edit could change lists and tables inside a property value, or even make the properties unreadable for other apps. Sambee now leaves properties exactly as they are, unless you edit them. The preview no longer shows them as garbled text, but as a clear list with an icon for each type.

## Work in Sambee and Other Apps at the Same Time

If you changed an open file in another app, such as Obsidian, Sambee still showed the old text, and saving in Sambee could overwrite your change without a warning. Now Markdown and text files update shortly after the other app saves them. If you have unsaved changes, Sambee keeps them, and lets you choose which version to keep when you save. See [how Sambee handles changes by other programs](../../../user-guide/view-and-edit-files/file-locking-and-conflict-resolution/#changes-by-other-programs).

## Leave the Editor Without Waiting

When you closed the editor, Sambee waited for the server before it returned to the document or the file list. On a slow connection, this took a noticeable time. The editor now closes immediately.

## Follow Links Between Your Notes

In a Markdown preview, links to other notes didn't work, `[[wiki links]]` were plain text, and images from your share were missing. Now you can go from note to note, return with the Back button, and see images in the text. This makes it easy to read an Obsidian vault in the browser, also on your phone. See [how links and images work](../../../user-guide/view-and-edit-files/properties-tags-and-links-in-notes/#follow-links-and-see-images).

## Add Properties and Tags Without Writing YAML

To add a tag to a note, you had to write YAML and remember how you spelled the tag before. Now press <kbd>Ctrl</kbd> + <kbd>P</kbd> and choose **Add tag**, **Add property**, or **Add alias**. Sambee suggests the tags you already use in your Obsidian vault, with the most frequent ones first. The editor suggests them, too. See [how to add properties](../../../user-guide/view-and-edit-files/properties-tags-and-links-in-notes/#see-and-add-properties).

## Find Any Viewer Action by Name

You no longer need to remember the shortcuts of a viewer. Press <kbd>Ctrl</kbd> + <kbd>P</kbd> in the Markdown, text, image, or PDF viewer, and type what you want to do.

## OIDC: Sign In Without Unnecessary Password Prompts

When Sambee couldn't renew your session, for example because the refresh token had expired, you had to re-enter your password at the OIDC identity provider, even if your single sign-on (SSO) session there was still active. With Authelia, this sign-in failed despite the correct password, and you were locked out. Sambee now uses your active SSO session, so you can sign in again without your password.

For security, you still have to authenticate again in a browser whose session you ended with **Revoke**, or when your last sign-in at the identity provider is older than the interactive sign-in interval (30 days by default). See [when users need their password again](../../../admin-guide/authentication/openid-connect-authentication-operations/#when-users-need-their-password-again).

## Get File Search Results Sooner on SMB Shares

[File Search](../../../user-guide/find-and-browse-files/smart-navigation-and-the-quick-bar/#find-files-with-file-search) now needs far fewer requests for each folder. The difference is largest for shares with many nested folders, and if you connect over a VPN or another slow network. In our test with 5,000 files in 121 folders, a complete search took less than half a second instead of about two and a half seconds. Also, other apps can now rename or delete a ZIP file while Sambee searches in it.
