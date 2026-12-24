# File Row Modifier Clicks

## Goal

Let users choose how to open a file with one click on the file name or row body. Keep the selection icon, touch controls, and keyboard shortcuts unchanged.

## Current Behavior

- The [file browser shortcuts](../frontend/src/pages/FileBrowser.tsx#L4836) offer four open actions. The two native actions check availability for the focused item before they run.
- The [file row](../frontend/src/components/FileBrowser/FileRow.tsx#L260) uses a single click to open an item. Its open callback passes only the file and index, so the [pane](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L3385) always uses the associated Sambee viewer or navigates into the item. The selection icon has a separate handler for range selection and toggling.
- The [navigation dropdown](../frontend/src/components/FileBrowser/UnifiedSearchBar.tsx#L1747) already passes an open mode from the click modifiers. This is a precedent, not a shared handler: it reads physical Ctrl and accepts extra modifiers that the file-list keyboard shortcuts do not accept.
- The row's **More actions** menu offers alternate open actions when touch selection controls are on. Desktop rows do not have a Sambee context menu.

## Proposed Behavior

| Row body click on Windows or Linux | Row body click on macOS | Action |
| --- | --- | --- |
| Click | Click | Open in the associated Sambee viewer, with the current fallback |
| Shift-click | Shift-click | Choose a Sambee viewer |
| Ctrl-click | Command-click | Open in the associated desktop app |
| Ctrl+Alt-click | Command+Option-click | Choose a desktop app |

- Use these gestures only where the row body normally opens an item. With a selection active, keep the current behavior: a desktop row click clears the selection without opening the item, and a row click with touch selection controls toggles the item. The selection icon still handles Shift for ranges and Ctrl or Command for toggling.
- Apply the shortcuts to primary mouse clicks in both List and Details views, including a compact layout with a mouse. Do not apply them to touch taps, long presses, keyboard-generated clicks, or other row controls. Keep macOS Control-click available for the system context menu.
- Match only the listed combinations. Other modified mouse clicks on the row body do not open the item. Do not treat AltGr as Ctrl+Alt if the browser reports AltGraph. A second click in the same gesture must not open another viewer or app after a modified open.
- Plain and Shift clicks keep the current directory and archive navigation rules. For example, Shift-click on a ZIP enters its archive view, just as Shift+Enter does. Native clicks target files, not directories. An eligible archive file can open in a desktop app, but an archive member cannot. Native opens stay unavailable in live search tabs. Keep the current behavior if a local shortcut's target can only be identified during resolution.
- If a user requests a native open that is not available, explain why and show the applicable next step. For example, offer pairing guidance if Companion is not paired, or tell the user to open the containing folder if they click a file in a live search tab. Do not substitute a Sambee viewer or launch Companion for an unavailable request.

## Implementation

1. **Resolve the click in the row.** Add a small, pure modifier resolver that returns an existing [open mode](../frontend/src/pages/FileBrowser/types.ts#L32) or no action. Use the existing [platform helper](../frontend/src/utils/platform.ts#L38) for Command and Option. Run the resolver after the row's selection and long-press guards. Check for a primary mouse click; where the browser does not expose a pointer type on `click`, use a mouse origin from pointer down if needed. Keep ordinary activation available for touch and assistive input. Reuse the row's same-gesture suppression and keep the memo comparator current for any changed callback.
2. **Pass the mode to the pane.** Update the typed activation callback through [FileList](../frontend/src/components/FileBrowser/FileList.tsx#L172) and [FileBrowserPane](../frontend/src/pages/FileBrowser/FileBrowserPane.tsx#L978). Keep selection callbacks separate. Focus the clicked row before dispatch, and use the clicked row and its pane even if another row or pane had focus. Use the [entry activation path](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L3446) for both viewer modes. Reuse the default directory navigation branch without changing its scroll and focus history. Keep the existing picker close and focus restoration behavior.
3. **Use the native-open path for the clicked item.** Reuse the [per-file native handler](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts#L4211) and its existing item handle and directory resolution. Do not send native clicks through viewer activation: that path enters archive files before it checks the mode. Apply the [item availability policy](../frontend/src/pages/FileBrowser/itemActionAvailability.ts#L20) to the clicked item. Show a localized notice for blocked source types and use the existing [native availability reasons](../frontend/src/pages/FileBrowser/contentOperations.ts#L304) and launch feedback for physical files. Keep the current keyboard and menu behavior and leave launch, association, and history handling in the existing native pipeline.
4. **Document the gestures when the feature ships.** Add the table to the 5.0 file browsing guide when it exists and link to it from the desktop app guide. Add a short item to [5.0 What's New](../website/content/docs/5.0/release-info/news-and-changes/whats-new/index.md): "You can now hold a key while you click a file to choose a Sambee viewer or open the file in a desktop app." Keep older versions unchanged. Do not add a setting or change the picker dialogs.

## Verification

- In [FileRow tests](../frontend/src/components/FileBrowser/__tests__/FileRow.test.tsx) and [FileList tests](../frontend/src/components/FileBrowser/__tests__/FileList.test.tsx), check all four gestures, macOS Command and Control-click, an unsupported combination, and a second click after a modified open. Verify that the selection icon, active selection, touch taps, long presses, and button activation without a mouse still work as before.
- In the [viewer interaction tests](../frontend/src/pages/__tests__/FileBrowser-interactions-viewers.test.tsx), verify that Shift-click shows the viewer picker for the clicked file even when a viewer is already associated. Include a click in the inactive pane and check focus on return from the picker.
- In the [pane tests](../frontend/src/pages/__tests__/useFileBrowserPane.test.tsx), verify native open and forced picker for both SMB and local drives when supported. Check the exact target and `forcePicker` value. Cover a local link, an archive file versus an archive member, and a native click in a live search tab. Verify that an unavailable action shows its reason and opens neither a native app nor a Sambee viewer.
- Run the affected Vitest files and the frontend type check. Check real mouse and trackpad input on Windows and macOS. Some Linux desktop environments reserve Alt with a click; if the system takes the gesture, the browser cannot handle it. Keep the keyboard and command search as alternatives.

This is a frontend change. The main risks are changes to selection behavior and differences in which clicks the operating system sends to the browser. No backend, Companion, or API change is required.
