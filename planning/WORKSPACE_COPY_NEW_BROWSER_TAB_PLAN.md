# Copy the Workspace to a New Browser Tab: Implementation Plan

## Goal

Make `Ctrl+Alt+T` (`Control+Option+T` on macOS) and its command-search equivalent open an independent copy of the current Sambee workspace. The copy must show the folder tabs that were open when the user ran the command, not tabs from an older workspace.

| Copy | Do not copy |
| --- | --- |
| Folder tabs in their current order, including SMB folders, local folders, and archive subdirectories | Search-result tabs, search queries, and search results |
| Pane layout, active pane, selected folder tab in each pane, and retained tabs in a hidden right pane | File selections, scroll positions, and cached listings |
| Sort and view settings for each folder tab | Viewers, editors, operation state, and authentication data |

If a search-result tab is selected, select the first folder tab in that pane in the copy. Sambee [prevents closing the last folder tab](../frontend/src/pages/FileBrowser/useFileBrowserPane.ts), so this rule does not require a new folder tab. Do not change the selection in the source workspace.

## Current Behavior and Evidence

- [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx) opens a URL for one location with `noopener,noreferrer`. The new page gets no reference to the source workspace. [The workspace claim](../frontend/src/pages/FileBrowser/workspaceTabStorage.ts) can then restore a closed workspace for the same account. In Chromium, the shortcut opened three tabs from a closed workspace instead of the two tabs in the source.
- The existing serializer excludes search-result tabs and selects the first retained folder tab if necessary. The existing restore code can open both panes from a workspace record without folder paths in the initial URL.
- A Chromium check with a preloaded copy of the workspace record restored both panes after password sign-in, omitted the selected search tab, and kept the source unchanged when the copy changed. The copy kept its own tabs after reload. A separate check confirmed that an opaque query parameter survives password sign-in. These checks did not exercise the proposed handoff. All 12 existing workspace storage tests passed.

## Implementation

### 1. Capture and open

- Extract one workspace-record serializer from the current save path in [workspaceTabStorage.ts](../frontend/src/pages/FileBrowser/workspaceTabStorage.ts). Use it for ordinary workspace saves and workspace copies. Do not change the normal record format.
- In [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), capture the current tab metadata at invocation. Do not copy the last saved record: a tab change can occur before the persistence effect saves it. If a pane summary can lag behind a committed change, read that metadata from the pane's current state or refs.
- Write the account-scoped snapshot to `localStorage` under a separate launch-key prefix with a random ID from [randomUuid.ts](../frontend/src/utils/randomUuid.ts). Open `/browse?workspace-copy=<id>` in the same user gesture with `noopener,noreferrer`. The URL carries only the launch ID, not tab data or the source workspace ID. Do not wait for the source page to answer a message.
- Use the same handler for the keyboard shortcut and [command search](../frontend/src/config/browserCommands.ts). Change the label to **Open Workspace in New Browser Tab** and keep the existing shortcut ID and key binding. Allow the command from a search-result tab, but keep the current modal, text-input, and key-repeat guards.

### 2. Adopt the copy

- In [App.tsx](../frontend/src/App.tsx) and [useWorkspaceTabClaim.ts](../frontend/src/pages/FileBrowser/useWorkspaceTabClaim.ts), treat the launch parameter as startup input, not ordinary browse state. Keep it in the sign-in return path. Wait for the final account scope and the return to the marked `/browse` route. In particular, an identity change on the login route must not start ordinary workspace recovery before navigation returns to the launch URL.
- Give the explicit launch priority over ordinary recovery. Check the launch ID, expiry, record format, and account scope. Save the snapshot under a new workspace ID and record the destination page's reference. Use the existing route reconciliation and hydration to select the saved folder tabs and restore the layout.
- Replace the launch URL with the normal workspace URL after the destination record and its page reference are available for reload. Preserve the router's history state and do not add a history entry. Keep the staged record until replacement succeeds: a reload before that point can retry the copy, and a reload after that point uses normal per-page recovery.
- Each invocation gets its own launch ID. Each page that adopts a snapshot gets its own workspace ID, even if two pages read the same launch before cleanup. Do not depend on an atomic read and delete in `localStorage` or on Web Locks being available.

### 3. Handle failures and clean up

- If the source cannot stage the snapshot, show a localized message that tells the user that the copy could not be opened. Do not open a regular tab as a substitute.
- If the snapshot is missing, expired, invalid, or belongs to a different account, show a localized message and start a fresh workspace. Do not restore an unrelated closed workspace or expose the other account's data. Apply the same rule if storage fails in the receiving page. Log storage errors with the existing workspace logger, without logging tab data.
- Delete a staged snapshot after adoption. Use a named expiry long enough for sign-in and remove expired snapshots on later launches. Remove the signed-out account's staged snapshots in `clearSignedOutWorkspaceTabs`. Do not include them in normal closed-workspace recovery. Expiry also covers a blocked or abandoned launch.

## Acceptance Tests

| Case | Expected result |
| --- | --- |
| A live source and a closed workspace have the same URL | The shortcut and command search copy only the source. Neither existing record changes. |
| The source changes or closes before the destination signs in | The destination receives the snapshot from the time of the command. |
| Single and dual panes, including a hidden right pane | Folder tab order, selected folder tabs, layout, active pane, and sort and view settings match the source. |
| A search-result tab is selected in either pane | The search tab is absent. The first folder tab in that pane is selected. The source search stays open. |
| SMB, local, and archive tabs | The same restore rules apply to each location type. |
| Password or OIDC sign-in is necessary | The launch survives the return path and is processed only for the matching account. |
| Two launches overlap, or the copy changes and reloads | Each page has an independent workspace ID and restores its own changes. No launch parameter remains after startup. |
| Storage fails, the launch is invalid, or a user signs out | The appropriate message or cleanup occurs. No older workspace is shown in place of the copy. |
| Ordinary reload, reopen, or browser duplication | Existing per-page recovery is unchanged. |

Add focused cases to [workspaceTabStorage.test.ts](../frontend/src/pages/FileBrowser/__tests__/workspaceTabStorage.test.ts) for validation, scope, isolation, and cleanup. Update the [location command tests](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx) to check what the new page restores, not only the URL passed to `window.open`. Add a browser regression for the same-URL closed workspace and the sign-in round trip. Run the focused tests and the frontend type check.

## Documentation and Scope

After the feature passes validation, update the shortcut and dual-pane guides for the release that introduces it. Add a note to [4.0 What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): "Open a copy of your current Sambee tabs with Ctrl+Alt+T. Search-result tabs stay in the original browser tab."

This change is frontend-only. It does not need a new API, an authentication protocol change, or a Companion change. The main implementation risk is the order of sign-in, workspace claim, and URL replacement. Test that order before changing the published shortcut description.
