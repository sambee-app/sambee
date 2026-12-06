# Viewer Progress Plan

## Goal

Show a centered spinner with a short, localized label during slow edit transitions and gallery navigation. Do not show a spinner for fast operations or move the toolbar. Apply the same behavior on desktop and phones, in browser fullscreen, and on SMB connections and local drives.

## Shared Feedback

- Reuse the 200 ms delay from [the existing edit indicator](../frontend/src/components/Viewer/ViewerNotifications.tsx). Share the presentation and delay logic, but keep each operation in its current owner. Use one timer per foreground operation. Do not restart it when the phase or label changes. Hide the indicator on completion, failure, cancellation, or dismissal. Do not add a minimum display time.
- Center the spinner in the visible content area below the toolbar, inside the viewer's dialog or fullscreen element. Put the label below the spinner and let it wrap. Use one accessible status outside the busy content, respect reduced motion, and hide the indicator in print.
- Do not take focus or block reading, scrolling, selection, or swipe input. Preserve existing command guards and keyboard behavior. Show the existing Cancel action only when it is available. Give dialogs and error feedback priority.

## Changes

1. **Markdown and plain-text editing.** Replace the top-right progress card with the centered indicator. Use existing edit state for entry, write-access retry, and exit. Keep the preview or editor readable. Preserve edit locks, command guards, and existing notices. If the user saves and exits from the unsaved-changes dialog, let the dialog show progress until it closes. Show viewer progress only if the edit exit is still pending.
1. **Image gallery.** On the SMB demo, open `image.png`, then go back one image in the gallery. No progress indicator appears while the previous image loads. Move loading feedback from the [slide header](../frontend/src/components/Viewer/ImageViewer.tsx) to the gallery viewport. Use the existing selected-image load state and gallery session, not the displayed slide or [the full loading map](../frontend/src/hooks/useCachedImageGallery.ts). A background preload must not start or reset the timer. A result for an old selection must not change feedback for the current selection. Preserve the retained image, filename, counter, Download target, and existing retry behavior. Cancel still applies to the pending image. Leave image loading and presentation behavior unchanged.

The editor and gallery changes can ship separately.

## Out of Scope

- Leave metadata resolution, module loading, and initial content loading with their current owners. If a silent startup wait is reproduced, fix it at the owner of that wait in a separate change. Do not add a startup coordinator, transfer dialog ownership, or require one uninterrupted indicator from route selection to rendered content.
- Leave initial text loading and progressive Markdown feedback unchanged. Leave the [PDF viewer's](../frontend/src/components/Viewer/PDFViewer.tsx) centered indicator, 500 ms delay, and slow-load Cancel behavior unchanged. If PDF must match the 200 ms delay later, change only the initial threshold.
- Do not change file fetching, conversion, saving, or locking. Keep feedback for ordinary Save, Share, Delete, and Find actions on their current controls or dialogs.

## Verification

- **Shared delay:** Use fake timers to check that completion before 200 ms shows no spinner, a pending operation shows it at the threshold, and a label change does not restart the timer. Check that ending the operation clears the indicator.
- **Editing:** Hold edit entry and lock release to check feedback in both directions. Verify that text stays readable, commands that modify the file stay blocked during exit, and the indicator does not appear behind the unsaved-changes dialog.
- **Gallery:** Reproduce the missing feedback by delaying the previous image load beyond 200 ms when navigating back from `image.png`. After the fix, check that the spinner appears at 200 ms, stays centered while `image.png` remains visible, and clears when the previous image is ready. Check that a cached target does not flash, a preload does not reset the delay, and an old result does not affect a newer target. Verify that Cancel affects only the pending image and Download still targets the retained image on desktop.
- **Layout:** Reuse existing browser tests where possible. Check centering and toolbar position on desktop and at phone width, including fullscreen where supported. Check an SMB connection and a local drive with equivalent fixtures. Use only the SMB demo in the shared VS Code browser.
