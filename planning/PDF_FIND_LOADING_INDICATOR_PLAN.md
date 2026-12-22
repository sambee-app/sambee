# PDF Find Loading Indicator Plan

## Goal

Open the PDF Find field immediately without a temporary `Loading...` row. If a search term must wait for PDF text, show progress in the match-count slot without changing the height of the bar.

## Current behavior

[PDFViewer.tsx](../frontend/src/components/Viewer/PDFViewer.tsx) starts to extract text from all pages when the document loads. Ctrl+F is available as soon as the first page renders. If text extraction is still in progress when Find opens, [ViewerControls.tsx](../frontend/src/components/Viewer/ViewerControls.tsx) immediately adds a `Loading...` row, even if the field is empty. The bar shrinks when the row disappears. This is separate from the 300 ms delay for matching after a keystroke.

[DynamicViewer.tsx](../frontend/src/components/FileBrowser/DynamicViewer.tsx) reuses the viewer when the user switches between PDFs. The new load keeps the Find panel and term, but resets the search phase to `preparing`. A failed or canceled document load can leave that phase unchanged and show the disabled Find bar again. The search phase alone cannot tell whether there is a page to search.

## Proposed behavior

| Condition | Find bar behavior |
|---|---|
| Find opens while text extraction is in progress, and the field is empty or contains only spaces | Focus the field and leave the match-count slot blank. Do not show or announce progress. |
| The field contains a search term, and the wait for text is less than 250 ms | Keep the slot blank and let the user continue to type. |
| The field still contains a search term after 250 ms, and text extraction is still in progress | Show a small indicator in the match-count slot. Announce `Preparing PDF search` through a polite live region. Do not add a row. |
| Text becomes ready with a search term | Remove the indicator and run the latest search before the browser paints. Show the actual match count, not a temporary `0 / 0`. |
| Text is ready and the term is blank | Keep the existing `0 / 0` count. |
| The document is loading, fails to load, or the user cancels the load | Do not show Find progress. Keep the existing document load feedback. |
| The PDF has no text layer, or text extraction fails | Remove pending feedback. Show the existing message immediately, without the 250 ms delay. Keep the existing read-only behavior. |

Keep the previous and next match controls disabled until matches are available. Keep the normal search behavior when the PDF text is already ready.

## Implementation

1. In [PDFViewer.tsx](../frontend/src/components/Viewer/PDFViewer.tsx), use one condition to control the timer:

   ```ts
   const waitingForText = pageControlsReady && searchPanelOpen && searchPhase === "preparing" && searchText.trim() !== "";
   ```

   Use one effect that depends only on `waitingForText`. Start the timer with a named 250 ms constant when the condition is true, reset `delayElapsed` when it is false, and clear the timer in cleanup. Show the indicator only when `waitingForText && delayElapsed`.
2. Move the existing search that runs when extracted text arrives to `useLayoutEffect`. Keep the checks for new page text and a nonblank term. This runs the queued search before the browser paints the ready count. Do not change text extraction or the 300 ms typing delay.
3. In [ViewerControls.tsx](../frontend/src/components/Viewer/ViewerControls.tsx), make `message` optional only for a pending `status`. Use these states:

   | Status | Presentation |
   |---|---|
   | No status | Show the match count as usual. |
   | Pending, no message | Keep the match-count slot blank. |
   | Pending, with a message | Show the indicator in the same slot. Do not add a row. |
   | Not pending | Require a message and show the existing full-width row. |

   Pass a pending status only when the page is ready and the search phase is `preparing`. Add the message only when the indicator is due. Keep the polite live region mounted while Find is open and outside the count element, which is hidden when a status is set. Keep the input and buttons in place during pending status changes. PDF Find is the only user of `status`.
4. Add `Preparing PDF search` to the English source in [resources.ts](../frontend/src/i18n/resources.ts). Translate it in all 11 shipped frontend [catalogs](../frontend/src/i18n/catalogs/) and add the matching entries to their [source fingerprints](../frontend/src/i18n/fingerprints/). Follow the [localization workflow](../website/content/docs/4.0/developer-guide/cross-cutting-systems/localization-and-locale-behavior/index.md).

The delay prevents an indicator for quick waits. If text becomes ready just after 250 ms, the indicator can still appear briefly, but it does not change the layout. Do not keep it visible after the text is ready.

## Verification

Update the existing test in [PDFViewer.test.tsx](../frontend/src/components/Viewer/__tests__/PDFViewer.test.tsx) that expects `Loading...`. Use controlled text extraction and timers to verify these cases:

- Open Find while extraction is pending. Confirm immediate focus and no indicator, even after 250 ms with a blank term.
- Enter a term before extraction completes. Confirm that completion before 250 ms skips the indicator and shows the results without more input or a temporary `0 / 0`. Confirm that a ready PDF with a blank term still shows `0 / 0`.
- Keep extraction pending through 250 ms. Confirm that editing a nonblank term does not reset the timer, the indicator is inline, and the latest term determines the results.
- Clear the term or close Find before the timer expires. Confirm that no indicator appears. Confirm that no-text and extraction-error messages do not wait for the timer.
- Add a regression test that opens Find, enters a term, and waits for the inline indicator. Switch to a PDF that fails to load without remounting the viewer. Confirm that the document load error appears and that Find progress is absent after more than 250 ms.

Run the release localization check from the repository root:

```bash
node scripts/validate-localization.mjs --release
```

Check a narrow and a wide viewport. During the transition from blank to indicator to count, verify that the Find bar height and the positions of the field and buttons do not change.
