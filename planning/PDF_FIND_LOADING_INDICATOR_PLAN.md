# PDF Find Loading Indicator Plan

## Goal

Open the PDF Find field immediately without a temporary `Loading...` row. If a search term must wait for PDF text, show progress in the match-count slot without changing the height of the bar.

## Current behavior

[PDFViewer.tsx](../frontend/src/components/Viewer/PDFViewer.tsx) starts to extract text from all pages when the document loads. Ctrl+F is available as soon as the first page renders. If text extraction is still in progress when Find opens, [ViewerControls.tsx](../frontend/src/components/Viewer/ViewerControls.tsx) immediately adds a `Loading...` row, even if the field is empty. The bar shrinks when the row disappears. This is separate from the 300 ms delay for matching after a keystroke.

## Proposed behavior

| Condition | Find bar behavior |
|---|---|
| Find opens while text extraction is in progress, and the field is empty or contains only spaces | Focus the field and leave the match-count slot blank. Do not show or announce progress. |
| The field contains a search term, and the wait for text is less than 250 ms | Keep the slot blank and let the user continue to type. |
| The field still contains a search term after 250 ms, and text extraction is still in progress | Show a small indicator in the match-count slot. Announce `Preparing PDF search` through a polite live region. Do not add a row. |
| Text becomes ready | Remove the indicator immediately. Run the latest search term automatically and show the count when matching completes. Do not show `0 / 0` for a search that has not run. |
| The PDF has no text layer, or text extraction fails | Remove pending feedback. Show the existing message immediately, without the 250 ms delay. Keep the existing read-only behavior. |

Keep the previous and next match controls disabled until matches are available. Keep the normal search behavior when the PDF text is already ready.

## Implementation

1. In [PDFViewer.tsx](../frontend/src/components/Viewer/PDFViewer.tsx), start one 250 ms timer when Find is open, the term is not blank, and text extraction is pending. Use a named constant. Do not restart the timer when one nonblank term replaces another. Cancel and reset it when the user clears the term or closes Find, when extraction completes or fails, or when the PDF changes, reloads, or closes. Do not change text extraction or the typing delay.
2. In [ViewerControls.tsx](../frontend/src/components/Viewer/ViewerControls.tsx), let PDF Find use the same space for a blank state, the indicator, and the count. Keep the input and buttons in the same position. Keep the existing full-width message for no text or an extraction error. Do not change other viewers. Use a localized message in a polite live region that is already present while Find is open.

The delay prevents an indicator for quick waits. If text becomes ready just after 250 ms, the indicator can still appear briefly, but it does not change the layout. Do not keep it visible after the text is ready.

## Verification

Extend [PDFViewer.test.tsx](../frontend/src/components/Viewer/__tests__/PDFViewer.test.tsx) with controlled text extraction and timers:

- Open Find while extraction is pending. Confirm immediate focus and no indicator, even after 250 ms with a blank term.
- Enter a term before extraction completes. Confirm that completion before 250 ms skips the indicator and shows the results without more input.
- Keep extraction pending through 250 ms. Confirm that editing a nonblank term does not reset the timer, the indicator is inline, and the latest term determines the results.
- Confirm that clearing the term, closing Find, or changing the PDF prevents an old timer from showing an indicator. Confirm that no-text and extraction-error messages do not wait for the timer.

Check a narrow and a wide viewport. During the transition from blank to indicator to count, verify that the Find bar height and the positions of the field and buttons do not change.
