+++
title = "Open Connections and Browse Folders"
+++

Choose an available SMB connection from the **Connection List** to open its files. Your browser accesses the share through the Sambee server; Companion is not required.

If no connection is available, add one if your account permits it or ask your administrator for access. Shared visibility does not grant permission to read or change the files. A read-only connection permits previews but not edits or transfers into it.

For bulk actions, see [Select Files and Folders](../select-files-and-folders/). To reach a deep folder quickly, use [directory navigation](../smart-navigation-and-the-quick-bar/).

## Keep Multiple Folders Open with Tabs

Each pane has its own folder tab bar above the breadcrumbs, working identically across SMB shares, local drives, and ZIP archives. You can open multiple folders—or duplicate tabs at the same folder—and switch between them without losing each tab's file selection, focused row, scroll position, or sort order.

- **View mode:** Choose **List** or **Details** for the current tab. New tabs start in the same view as the tab they opened from. Sambee remembers each folder tab's view when it restores the workspace.
- **Compact headers and close controls:** Tab headers show only the current folder or root name, and shrink to fit the pane. Hover over a tab to see its full connection and path. Close any closable tab by middle-clicking it or selecting its close button (shown on hover with a mouse, or always visible on touch-friendly layouts).
- **Hidden tabs:** When the tabs don't fit, the **All tabs** button at the left of the tab bar shows how many are hidden, for example `+2`. The arrows beside the tabs show the direction. Select an arrow, turn the mouse wheel over the tab bar, or swipe the tabs to look through them without changing the current folder. A highlighted arrow points to the selected tab if you moved it out of view.
- **All tabs menu:** Select **All tabs** or press <kbd>Alt</kbd> + <kbd>Down</kbd> (<kbd>Option</kbd> + <kbd>Down</kbd> on macOS) to see all tabs of the pane in one list, in the same order as the tab bar. Type part of a folder name, path, or search term to filter the list, then press <kbd>Enter</kbd> to open the first match. Use <kbd>Up</kbd> and <kbd>Down</kbd> to choose a tab or an action below the list, or <kbd>Del</kbd> to close the focused tab.
- **Close many tabs at once:** The **All tabs** menu and command search (<kbd>Ctrl</kbd> + <kbd>P</kbd>) offer two actions for the current pane when they apply. **Close duplicate tabs** keeps one tab for each folder or ZIP location. **Close other tabs** keeps only the selected tab. If the selected tab is a search, the folder tab you used last also stays open.
- **Last-tab protection and recovery:** Each pane keeps at least one folder tab open, even when search tabs are open. After closing folder tabs, select **Undo** in the notification or run **Undo Close Folder Tab** from command search before the notice expires. Undo restores all folder tabs of the last close action. It can't restore search tabs. Sambee restores your folder tabs automatically after you reload, reopen a closed browser window, restart the browser, or sign in again after your session expires. Signing out deletes your saved folder tabs in this browser.
- **Keyboard focus stays in the file list:** Tab headers and breadcrumbs don't take keyboard focus. While the file list owns focus, use <kbd>Left</kbd> and <kbd>Right</kbd> to switch tabs, and <kbd>Alt</kbd> + <kbd>Plus</kbd> / <kbd>Alt</kbd> + <kbd>Minus</kbd> (<kbd>Control</kbd> + <kbd>Plus</kbd> / <kbd>Control</kbd> + <kbd>Minus</kbd> on macOS) to open or close tabs. See [Keyboard Navigation and Shortcuts](../keyboard-navigation-and-shortcuts/) for all tab commands.

## Add a New Connection

Navigate to **Settings** > **Connections**, select **Add Connection**, and fill out the form.

Hints and tips:

- **Connection name:** This is the display name for the connection in Sambee's UI.
- **Path prefix:** If you specify a subdirectory in the share, Sambee's connection root will start in that subdirectory.
- **Visibility:** Connections can be for your account only or for all users on the Sambee server.
- **Access mode:** If you want to prevent modifications to the data on the share, set this to **read only**.
