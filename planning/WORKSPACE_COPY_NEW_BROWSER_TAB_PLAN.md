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
- A Chromium check with a preloaded copy of the workspace record restored both panes after password sign-in, omitted the selected search tab, and kept the source unchanged when the copy changed. The copy kept its own tabs after reload.
- In a separate Chromium check, the app claimed an anonymous workspace on a password-protected server before sign-in. The launch parameter stayed in the return path and survived sign-in. These checks did not exercise the proposed handoff. All 49 focused sign-in, password-change, and workspace storage tests passed.

## Implementation

### 1. Capture and open

- Extract one workspace-record serializer from the current save path in [workspaceTabStorage.ts](../frontend/src/pages/FileBrowser/workspaceTabStorage.ts). Use it for ordinary workspace saves and workspace copies. Do not change the normal record format.
- In [FileBrowser.tsx](../frontend/src/pages/FileBrowser.tsx), capture the current tab metadata at invocation. Do not copy the last saved record: a tab change can occur before the persistence effect saves it. If a pane summary can lag behind a committed change, read that metadata from the pane's current state or refs.
- Write the account-scoped snapshot to `localStorage` under a separate launch-key prefix with a random ID from [randomUuid.ts](../frontend/src/utils/randomUuid.ts). Open `/browse?workspace-copy=<id>` in the same user gesture with `noopener,noreferrer`. The URL carries only the launch ID, not tab data or the source workspace ID. Do not wait for the source page to answer a message.
- Use the same handler for the keyboard shortcut and [command search](../frontend/src/config/browserCommands.ts). Change the command-search title and the [keyboard shortcuts help label](../frontend/src/config/keyboardShortcuts.ts) to **Open Workspace in New Browser Tab**. Keep the existing shortcut ID and key binding. Allow the command from a search-result tab, but keep the current modal, text-input, and key-repeat guards.

### 2. Adopt the copy

- In [App.tsx](../frontend/src/App.tsx) and [useWorkspaceTabClaim.ts](../frontend/src/pages/FileBrowser/useWorkspaceTabClaim.ts), treat the launch parameter as startup input. Exclude it from `extraSearch` in [browse routing](../frontend/src/pages/FileBrowser/routing.ts). Keep it in the actual URL and sign-in return path until the launch decision is final.
- Start a marked launch only when the router is on the marked `/browse` route, the [account access gate](../frontend/src/pages/PasswordChange.tsx) has cleared, and the page has a usable access token with a known account or a confirmed `sign_in_mode: none`. Reuse the [existing auth-policy check](../frontend/src/services/authConfig.ts). Bootstrap with a `null` scope does not confirm anonymous access. Do not start a copy or ordinary recovery for the pending launch on login, the OIDC callback, or the password-change route, even if the identity changes there.
- Give the explicit launch priority over ordinary recovery. Check the launch ID, expiry, record format, and account scope. Use the existing storage writer to save under a new workspace ID. Publish the copy and its page reference only after the write succeeds. If the write throws or returns failure, there is no copy to hydrate. Do not change ordinary `save()`, which [retains unsaved changes in memory](../frontend/src/pages/FileBrowser/__tests__/workspaceTabStorage.test.ts) after a write failure.
- Bind a pending copy to its router entry and current account clearance. Recheck both after asynchronous work. If the user leaves the launch route or loses access, release the claim and discard any provisional workspace record without consuming the staged copy. The launch's own cleanup navigation does not cancel the completed owner.
- Keep the prepared claim private until React Router commits the clean URL. Re-stamp the page reference and attempt staged-record removal before publishing the claim. This prevents a parent effect from replacing the resolved folder URL after the child has started route reconciliation.
- Use the existing route reconciliation and hydration to select the saved folder tabs and restore the layout. Do not make launch completion depend on connection loading or on reconciliation changing the route.
- Each invocation gets its own launch ID. Each page that adopts a snapshot gets its own workspace ID, even if two pages read the same launch before cleanup. Do not depend on an atomic read and delete in `localStorage` or on Web Locks being available.

### 3. Handle failures and clean up

- If the source cannot stage the snapshot, show a localized message that tells the user that the copy could not be opened. Do not open a regular tab as a substitute.
- If the snapshot is missing, expired, invalid, or cannot be saved, show a localized message and start a fresh workspace. Do the same for an account mismatch, but leave the foreign snapshot untouched. In all these cases, skip closed-workspace recovery. Log storage errors with the existing workspace logger, without logging tab data.
- Once adoption or rejection is final, remove the launch parameter with React Router replacement. Preserve other URL parameters, the fragment, and router state. Re-stamp `sambeeWorkspacePageId` from the known references after replacement, including when only history storage is available. Do this even if there are zero connections or connection loading ends in an error. Do not restart the claim when the parameter is removed.
- If no saved fresh workspace can be referenced on reload, keep an account-scoped fresh-start marker across router replacements. Bypass stale page references, legacy records, and closed workspaces for that account. Clear the marker only when the new record is recoverable by its page reference.
- Keep a valid staged record for the current account until adoption and URL replacement succeed. A reload before replacement can retry the handoff. On rejection, invalid or expired records can be removed, but valid records from a different account stay untouched. Log any cleanup failure and let expiry remove the record later. Keep staged records out of normal closed-workspace recovery.
- Remove only the signed-out account's staged snapshots in `clearSignedOutWorkspaceTabs`. A successful mandatory password change invokes [sign-out](../frontend/src/services/accountSession.ts), so it cancels the copy and the next sign-in uses `/browse` without the launch parameter. Do not change the existing logout return-path rules. Entering the password-change screen or failing to change the password does not consume the copy.

## Acceptance Tests

| Case | Expected result |
| --- | --- |
| A live source and a closed workspace have the same URL | The shortcut and command search copy only the source. Neither existing record changes. |
| The source changes or closes before the destination signs in | The destination receives the snapshot from the time of the command. |
| Single and dual panes, including a hidden right pane | Folder tab order, selected folder tabs, layout, active pane, and sort and view settings match the source. |
| A search-result tab is selected in either pane | The search tab is absent. The first folder tab in that pane is selected. The source search stays open. |
| SMB, local, and archive tabs | The same restore rules apply to each location type. |
| Password or OIDC sign-in is necessary, including recovery in another tab | No claim starts before access is confirmed on the workspace route. The launch survives the return path and is processed only for the matching account. |
| `sign_in_mode: none` is confirmed | An anonymous snapshot can be adopted without a token. A transient `null` scope on a protected server cannot adopt it. |
| A mandatory password change is required | No copy is adopted on the change screen. Failed changes leave it pending. A successful change signs out, discards the handoff, and does not resume it after sign-in. |
| Two launches overlap, or the copy changes and reloads | Each page has an independent workspace ID and restores its own changes. No launch parameter remains after startup. |
| Destination storage fails or the launch is invalid | No uncommitted copy is displayed. The launch parameter is removed, and reload does not select an older workspace even if the fresh workspace has no saved record. |
| A different account opens the launch URL | It starts fresh without the parameter. The valid foreign snapshot is unchanged. |
| Zero connections or a terminal connection-loading error | The router URL loses the parameter, router state stays in sync, and any saved workspace reference remains usable when only browser history is available. |
| Ordinary reload, reopen, or browser duplication | Existing per-page recovery is unchanged. |

- Add focused cases to [workspaceTabStorage.test.ts](../frontend/src/pages/FileBrowser/__tests__/workspaceTabStorage.test.ts) for validation, quota failure, foreign account isolation, and cleanup. Keep the existing ordinary-save behavior covered.
- Update the [location command tests](../frontend/src/pages/__tests__/FileBrowser-url-routing.test.tsx) for the launch URL and command wiring. Test the `/browse?workspace-copy=<id>` to `/login` and back lifecycle with the real [App claim owner](../frontend/src/App.tsx), not just standalone `FileBrowser`. Cover account access, password-change sign-out, and cleanup when connection loading cannot navigate.
- Add one browser regression for the same-URL closed workspace and the sign-in round trip. Register asset and API mocks at browser-context level before opening the second tab. Put the case in a `production CI correctness` block and register its exact title in [`expectedBrowserCases`](../frontend/scripts/ci-test-policy.mjs) for Chromium and Firefox. Update the [policy test](../frontend/src/__tests__/scripts/ci-test-policy.test.ts) to expect 30 production cases. Run the focused tests and the frontend type check.

## Documentation and Scope

- Update the command-search title, the shortcut help label (`fileBrowser.shortcuts.openLocationInNewTab`), and the failure notices in the source strings and all 11 non-English catalogs and source fingerprint files. Run `node scripts/validate-localization.mjs --release`.
- After validation, add 4.0 overrides for the inherited user shortcut and dual-pane guides and the developer [keyboard shortcuts and command model](../website/content/docs/3.0/developer-guide/frontend-architecture/keyboard-shortcuts-and-command-model/index.md). Leave the historical 3.0 pages unchanged. Add a note to [4.0 What's New](../website/content/docs/4.0/release-info/news-and-changes/whats-new/index.md): "Open a copy of your current Sambee tabs with Ctrl+Alt+T. Search-result tabs stay in the original browser tab."

This change is frontend-only. It does not need a new API, an authentication protocol change, or a Companion change. The main implementation risk is the order of sign-in, workspace claim, and URL replacement. Test that order before changing the published shortcut description.
