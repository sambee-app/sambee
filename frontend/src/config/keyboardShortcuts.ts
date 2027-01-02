import { CODEMIRROR_FIND_REPLACE_REPLACE_INPUT_SELECTOR } from "../components/Viewer/codeMirrorFindReplaceConstants";
import type { KeyboardShortcut } from "../hooks/useKeyboardShortcuts";
import { translate } from "../i18n";

/**
 * Centralized keyboard shortcut definitions for all viewers
 * Includes both the key bindings and tooltip labels in one place
 * Changes here must be synchronized with the documentation in docs/user-guide/browsing-and-navigation/keyboard-navigation-and-shortcuts/
 */

/**
 * Create a shortcut definition
 * This is a helper to ensure type safety and provide defaults
 */
type ShortcutDefinition = Omit<KeyboardShortcut, "handler" | "enabled">;

/**
 * Common shortcuts used across all viewers
 */
export const COMMON_SHORTCUTS = {
  //
  // Open, close, download
  //
  OPEN: {
    id: "open",
    keys: "Enter",
    get description() {
      return translate("viewer.shortcuts.open");
    },
    label: "Enter",
    helpGroup: "fileActions",
  },
  CLOSE: {
    id: "close",
    keys: "Escape",
    get description() {
      return translate("viewer.shortcuts.close");
    },
    label: "Esc",
    helpGroup: "general",
  },
  DOWNLOAD: {
    id: "download",
    keys: "d",
    get description() {
      return translate("viewer.shortcuts.download");
    },
    label: "D",
    helpGroup: "fileActions",
  },
  EDIT: {
    id: "edit",
    keys: "e",
    get description() {
      return translate("viewer.shortcuts.edit");
    },
    label: "E",
    helpGroup: "editing",
  },
  SAVE: {
    id: "save",
    // Nested contenteditable paths can surface Ctrl+S as either "s" or "S"
    // depending on how the browser/editor reports the key event.
    keys: ["s", "S"],
    get description() {
      return translate("viewer.shortcuts.save");
    },
    label: "Ctrl+S",
    helpGroup: "editing",
    ctrl: true,
    allowInInput: true,
  },
  RETRY_EDITING: {
    id: "retry-editing",
    keys: ["r", "R"],
    get description() {
      return translate("viewer.text.retryEditing");
    },
    label: "Ctrl+R",
    helpGroup: "editing",
    ctrl: true,
    allowInInput: true,
  },

  //
  // Search
  //
  SEARCH: {
    id: "search",
    keys: "f",
    get description() {
      return translate("viewer.shortcuts.search");
    },
    label: "Ctrl+F",
    helpGroup: "search",
    ctrl: true,
    allowInInput: true,
  },
  NEXT_MATCH: {
    id: "next-match",
    keys: "F3",
    get description() {
      return translate("viewer.shortcuts.nextMatch");
    },
    label: "F3",
    helpGroup: "search",
    allowInInput: true,
  },
  PREVIOUS_MATCH: {
    id: "previous-match",
    keys: "F3",
    get description() {
      return translate("viewer.shortcuts.previousMatch");
    },
    label: "Shift+F3",
    helpGroup: "search",
    shift: true,
    allowInInput: true,
  },

  //
  // Page navigation
  //
  FIRST_PAGE: {
    id: "first-page",
    keys: "Home",
    get description() {
      return translate("viewer.shortcuts.firstPage");
    },
    label: "Home",
    helpGroup: "navigation",
  },
  FIRST_IMAGE: {
    id: "first-image",
    keys: "Home",
    get description() {
      return translate("viewer.shortcuts.firstImage");
    },
    label: "Home",
    helpGroup: "navigation",
  },
  LAST_IMAGE: {
    id: "last-image",
    keys: "End",
    get description() {
      return translate("viewer.shortcuts.lastImage");
    },
    label: "End",
    helpGroup: "navigation",
  },
  LAST_PAGE: {
    id: "last-page",
    keys: "End",
    get description() {
      return translate("viewer.shortcuts.lastPage");
    },
    label: "End",
    helpGroup: "navigation",
  },
  PAGE_DOWN: {
    id: "page-down",
    keys: "PageDown",
    get description() {
      return translate("viewer.shortcuts.nextPage");
    },
    label: "Page Down",
    helpGroup: "navigation",
  },
  PAGE_UP: {
    id: "page-up",
    keys: "PageUp",
    get description() {
      return translate("viewer.shortcuts.previousPage");
    },
    label: "Page Up",
    helpGroup: "navigation",
  },

  //
  // Navigation - Arrow keys
  //
  NEXT_ARROW: {
    id: "next-arrow",
    keys: "ArrowRight",
    get description() {
      return translate("viewer.shortcuts.next");
    },
    label: "Right",
    helpGroup: "navigation",
  },
  PREVIOUS_ARROW: {
    id: "previous-arrow",
    keys: "ArrowLeft",
    get description() {
      return translate("viewer.shortcuts.previous");
    },
    label: "Left",
    helpGroup: "navigation",
  },
} as const satisfies Record<string, ShortcutDefinition>;

/**
 * Common viewer shortcuts shared across viewers
 */
export const VIEWER_SHORTCUTS = {
  COMMAND_PALETTE: {
    id: "viewer-command-palette",
    keys: "p",
    get description() {
      return translate("fileBrowser.shortcuts.showCommands");
    },
    label: "Ctrl+P",
    helpGroup: "general",
    ctrl: true,
    allowInInput: true,
  },
  DELETE_FILE: {
    id: "delete-viewed-file",
    keys: ["Delete"],
    get description() {
      return translate("fileBrowser.confirmDelete.titleFile");
    },
    label: "Del",
    helpGroup: "fileActions",
  },
  //
  // Zoom
  //
  ZOOM_IN: {
    id: "zoom-in",
    keys: ["+"],
    get description() {
      return translate("viewer.shortcuts.zoomIn");
    },
    label: "+",
    helpGroup: "view",
  },
  ZOOM_OUT: {
    id: "zoom-out",
    keys: ["-"],
    get description() {
      return translate("viewer.shortcuts.zoomOut");
    },
    label: "-",
    helpGroup: "view",
  },
  ZOOM_RESET: {
    id: "zoom-reset",
    keys: "0",
    get description() {
      return translate("viewer.shortcuts.resetZoom");
    },
    label: "0",
    helpGroup: "view",
  },

  //
  // Rotation
  //
  ROTATE_RIGHT: {
    id: "rotate-right",
    keys: "r",
    get description() {
      return translate("viewer.shortcuts.rotateRight");
    },
    label: "R",
    helpGroup: "view",
  },
  ROTATE_LEFT: {
    id: "rotate-left",
    keys: "R",
    get description() {
      return translate("viewer.shortcuts.rotateLeft");
    },
    label: "Shift+R",
    helpGroup: "view",
  },

  //
  // Fullscreen
  //
  FULLSCREEN: {
    id: "fullscreen",
    keys: ["f", "F"],
    get description() {
      return translate("viewer.shortcuts.toggleFullscreen");
    },
    label: "F",
    helpGroup: "view",
  },
} as const satisfies Record<string, ShortcutDefinition>;

export const CODEMIRROR_EDITOR_SHORTCUTS = {
  REPLACE: {
    id: "codemirror-replace",
    keys: ["h", "H"],
    ctrl: true,
    allowInInput: true,
    get description() {
      return translate("viewer.edit.replace");
    },
    label: "Ctrl+H",
    helpGroup: "editing",
  },
  REPLACE_CURRENT: {
    id: "codemirror-replace-current",
    keys: "Enter",
    allowInInputWithin: CODEMIRROR_FIND_REPLACE_REPLACE_INPUT_SELECTOR,
    get description() {
      return translate("viewer.edit.replaceCurrent");
    },
    label: "Enter",
    helpGroup: "editing",
  },
  REPLACE_ALL: {
    id: "codemirror-replace-all",
    keys: "Enter",
    alt: true,
    allowInInputWithin: CODEMIRROR_FIND_REPLACE_REPLACE_INPUT_SELECTOR,
    ctrl: true,
    get description() {
      return translate("viewer.edit.replaceAll");
    },
    label: "Ctrl+Alt+Enter",
    helpGroup: "editing",
  },
  TOGGLE_CASE_SENSITIVE: {
    id: "codemirror-toggle-case-sensitive",
    keys: ["c", "C"],
    alt: true,
    allowInInput: true,
    get description() {
      return translate("viewer.edit.toggleCaseSensitive");
    },
    helpGroup: "editing",
  },
  TOGGLE_WHOLE_WORD: {
    id: "codemirror-toggle-whole-word",
    keys: ["w", "W"],
    alt: true,
    allowInInput: true,
    get description() {
      return translate("viewer.edit.toggleWholeWord");
    },
    helpGroup: "editing",
  },
  TOGGLE_REGULAR_EXPRESSION: {
    id: "codemirror-toggle-regular-expression",
    keys: ["r", "R"],
    alt: true,
    allowInInput: true,
    get description() {
      return translate("viewer.edit.toggleRegularExpression");
    },
    helpGroup: "editing",
  },
  TOGGLE_WORD_WRAP: {
    id: "codemirror-toggle-word-wrap",
    keys: ["z", "Z"],
    alt: true,
    allowInInput: true,
    get description() {
      return translate("viewer.edit.toggleWordWrap");
    },
    helpGroup: "editing",
  },
} as const satisfies Record<string, ShortcutDefinition>;

export const MARKDOWN_EDITOR_SHORTCUTS = {
  BOLD: {
    id: "markdown-bold",
    keys: ["b", "B"],
    ctrl: true,
    allowInInput: true,
    get description() {
      return translate("viewer.shortcuts.bold");
    },
    label: "Ctrl+B",
    helpGroup: "editing",
  },
  ITALIC: {
    id: "markdown-italic",
    keys: ["i", "I"],
    ctrl: true,
    allowInInput: true,
    get description() {
      return translate("viewer.shortcuts.italic");
    },
    label: "Ctrl+I",
    helpGroup: "editing",
  },
  CREATE_LINK: {
    id: "markdown-create-link",
    keys: ["k", "K"],
    ctrl: true,
    allowInInput: true,
    get description() {
      return translate("viewer.shortcuts.createLink");
    },
    label: "Ctrl+K",
    helpGroup: "editing",
  },
  INSERT_TABLE: {
    id: "markdown-insert-table",
    keys: ["t", "T"],
    ctrl: true,
    alt: true,
    allowInInput: true,
    get description() {
      return translate("viewer.shortcuts.insertTable");
    },
    helpGroup: "editing",
  },
  INSERT_THEMATIC_BREAK: {
    id: "markdown-insert-thematic-break",
    keys: ["h", "H"],
    ctrl: true,
    alt: true,
    allowInInput: true,
    get description() {
      return translate("viewer.shortcuts.insertThematicBreak");
    },
    helpGroup: "editing",
  },
  INLINE_CODE: {
    id: "markdown-inline-code",
    keys: ["e", "E"],
    ctrl: true,
    allowInInput: true,
    get description() {
      return translate("viewer.shortcuts.inlineCode");
    },
    label: "Ctrl+E",
    helpGroup: "editing",
  },
  CODE_BLOCK: {
    id: "markdown-code-block",
    keys: ["e", "E"],
    ctrl: true,
    shift: true,
    allowInInput: true,
    priority: 1,
    get description() {
      return translate("viewer.shortcuts.insertCodeBlock");
    },
    label: "Ctrl+Shift+E",
    helpGroup: "editing",
  },
  SHOW_HELP: {
    id: "markdown-editor-show-help",
    keys: "F1",
    allowInInput: true,
    get description() {
      return translate("fileBrowser.shortcuts.showHelp");
    },
    label: "F1",
    helpGroup: "general",
  },
} as const satisfies Record<string, ShortcutDefinition>;

/**
 * File browser specific shortcuts
 */
export const BROWSER_SHORTCUTS = {
  OPEN_LOCATION_IN_NEW_TAB: {
    id: "open-location-in-new-tab",
    keys: ["t", "T"],
    ctrl: true,
    alt: true,
    get description() {
      return translate("fileBrowser.shortcuts.openLocationInNewTab");
    },
    helpGroup: "navigation",
  },
  //
  // Navigation
  //
  NAVIGATE_UP: {
    id: "navigate-up",
    keys: "Backspace",
    get description() {
      return translate("fileBrowser.shortcuts.navigateUp");
    },
    label: "Backspace",
    helpGroup: "navigation",
  },
  ARROW_DOWN: {
    id: "arrow-down",
    keys: "ArrowDown",
    get description() {
      return translate("fileBrowser.shortcuts.navigateDown");
    },
    label: "Down",
    helpGroup: "navigation",
  },
  ARROW_UP: {
    id: "arrow-up",
    keys: "ArrowUp",
    get description() {
      return translate("fileBrowser.shortcuts.navigateUpRow");
    },
    label: "Up",
    helpGroup: "navigation",
  },

  //
  // Actions
  //
  QUICK_NAVIGATE: {
    id: "quick-navigate",
    keys: "k",
    get description() {
      return translate("fileBrowser.shortcuts.openSmartNavigation");
    },
    label: "Ctrl+K",
    helpGroup: "search",
    ctrl: true,
    allowInInput: true,
  },
  QUICK_NAVIGATE_LEGACY: {
    id: "quick-navigate-legacy",
    keys: "k",
    get description() {
      return translate("fileBrowser.shortcuts.openQuickNavigation");
    },
    label: "Ctrl+K",
    helpGroup: "search",
    ctrl: true,
    allowInInput: true,
  },
  FILE_SEARCH: {
    id: "file-search",
    keys: "/",
    get description() {
      return translate("fileBrowser.shortcuts.fileSearch");
    },
    label: "/",
    helpGroup: "search",
    allowInInputWithin: '[data-file-row="true"]',
  },
  COMMAND_PALETTE: {
    id: "command-palette",
    keys: "p",
    get description() {
      return translate("fileBrowser.shortcuts.showCommands");
    },
    label: "Ctrl+P",
    helpGroup: "search",
    ctrl: true,
    allowInInput: true,
  },
  FOCUS_CONNECTION_SELECTOR: {
    id: "focus-connection-selector",
    keys: "ArrowDown",
    get description() {
      return translate("fileBrowser.shortcuts.openConnectionSelector");
    },
    label: "Ctrl+Down",
    helpGroup: "navigation",
    ctrl: true,
    allowInInputWithin: '[data-quick-bar-input="true"]',
  },
  OPEN_SETTINGS: {
    id: "open-settings",
    keys: ",",
    get description() {
      return translate("fileBrowser.shortcuts.openSettings");
    },
    label: "Ctrl+,",
    helpGroup: "general",
    ctrl: true,
    allowInInput: true,
  },
  SHOW_HELP: {
    id: "show-help",
    keys: "?",
    get description() {
      return translate("fileBrowser.shortcuts.showHelp");
    },
    label: "?",
    helpGroup: "general",
  },
  SHOW_HELP_ALTERNATE: {
    id: "show-help-alternate",
    keys: "F1",
    allowInInput: true,
    get description() {
      return translate("fileBrowser.shortcuts.showHelp");
    },
    label: "F1",
    helpGroup: "general",
  },
  REFRESH: {
    id: "refresh",
    keys: "r",
    get description() {
      return translate("fileBrowser.shortcuts.refresh");
    },
    label: "Ctrl+R",
    helpGroup: "general",
    ctrl: true,
  },
  SHOW_LIST_VIEW: {
    id: "show-list-view",
    keys: "F1",
    get description() {
      return translate("fileBrowser.chrome.viewMode.options.list");
    },
    helpGroup: "view",
    ctrl: true,
  },
  SHOW_DETAILS_VIEW: {
    id: "show-details-view",
    keys: "F2",
    get description() {
      return translate("fileBrowser.chrome.viewMode.options.details");
    },
    helpGroup: "view",
    ctrl: true,
  },
  UPLOAD: {
    id: "upload-files",
    keys: "u",
    get description() {
      return translate("fileBrowser.shortcuts.upload");
    },
    label: "Ctrl+U",
    helpGroup: "fileActions",
    ctrl: true,
  },
  DOWNLOAD: {
    id: "download-items",
    keys: "d",
    get description() {
      return translate("fileBrowser.shortcuts.download");
    },
    label: "Ctrl+D",
    helpGroup: "fileActions",
    ctrl: true,
  },
  DELETE_ITEM: {
    id: "delete-item",
    keys: "Delete",
    get description() {
      return translate("fileBrowser.shortcuts.deleteItem");
    },
    label: "Del",
    helpGroup: "fileActions",
  },
  RENAME_ITEM: {
    id: "rename-item",
    keys: "F2",
    get description() {
      return translate("fileBrowser.shortcuts.renameItem");
    },
    label: "F2",
    helpGroup: "fileActions",
  },
  OPEN_IN_APP: {
    id: "open-in-app",
    keys: "Enter",
    get description() {
      return translate("fileBrowser.shortcuts.openInCompanion");
    },
    label: "Ctrl+Enter",
    helpGroup: "fileActions",
    ctrl: true,
  },
  OPEN_IN_VIEWER_PICKER: {
    id: "open-in-viewer-picker",
    keys: "Enter",
    get description() {
      return translate("fileBrowser.shortcuts.openViewerPicker");
    },
    label: "Shift+Enter",
    helpGroup: "fileActions",
    shift: true,
  },
  OPEN_IN_NATIVE_PICKER: {
    id: "open-in-native-picker",
    keys: "Enter",
    get description() {
      return translate("fileBrowser.shortcuts.openNativePicker");
    },
    label: "Ctrl+Alt+Enter",
    helpGroup: "fileActions",
    ctrl: true,
    alt: true,
  },
  NEW_DIRECTORY: {
    id: "new-directory",
    keys: "F7",
    get description() {
      return translate("fileBrowser.shortcuts.createDirectory");
    },
    label: "F7",
    helpGroup: "fileActions",
  },
  NEW_FILE: {
    id: "new-file",
    keys: "F7",
    get description() {
      return translate("fileBrowser.shortcuts.createFile");
    },
    label: "Shift+F7",
    helpGroup: "fileActions",
    shift: true,
  },
  CREATE_ARCHIVE: {
    id: "create-archive",
    keys: "F5",
    get description() {
      return translate("fileBrowser.shortcuts.createArchive");
    },
    label: "Alt+F5",
    helpGroup: "fileActions",
    alt: true,
  },
  EXTRACT_ARCHIVE: {
    id: "extract-archive",
    keys: "F9",
    get description() {
      return translate("fileBrowser.shortcuts.extractArchive");
    },
    label: "Alt+F9",
    helpGroup: "fileActions",
    alt: true,
  },
} as const satisfies Record<string, ShortcutDefinition>;

/**
 * Selection shortcuts (Norton Commander style multi-select)
 */
export const SELECTION_SHORTCUTS = {
  TOGGLE_SELECTION: {
    id: "toggle-selection",
    keys: ["Insert", " "],
    get description() {
      return translate("fileBrowser.shortcuts.toggleSelectionAndMoveDown");
    },
    label: "Ins / Space",
    helpGroup: "selection",
  },
  SELECT_DOWN: {
    id: "select-down",
    keys: "ArrowDown",
    get description() {
      return translate("fileBrowser.shortcuts.selectAndMoveDown");
    },
    label: "Shift+Down",
    helpGroup: "selection",
    shift: true,
  },
  SELECT_UP: {
    id: "select-up",
    keys: "ArrowUp",
    get description() {
      return translate("fileBrowser.shortcuts.selectAndMoveUp");
    },
    label: "Shift+Up",
    helpGroup: "selection",
    shift: true,
  },
  SELECT_TO_FIRST: {
    id: "select-to-first",
    keys: "Home",
    get description() {
      return translate("fileBrowser.shortcuts.selectToFirst");
    },
    label: "Shift+Home",
    helpGroup: "selection",
    shift: true,
  },
  SELECT_TO_LAST: {
    id: "select-to-last",
    keys: "End",
    get description() {
      return translate("fileBrowser.shortcuts.selectToLast");
    },
    label: "Shift+End",
    helpGroup: "selection",
    shift: true,
  },
  SELECT_ALL: {
    id: "select-all",
    keys: "a",
    get description() {
      return translate("fileBrowser.shortcuts.selectAllFiles");
    },
    label: "Ctrl+A",
    helpGroup: "selection",
    ctrl: true,
  },
} as const satisfies Record<string, ShortcutDefinition>;

/**
 * Copy / Move shortcuts (Norton Commander style, dual-pane)
 */
export const COPY_MOVE_SHORTCUTS = {
  COPY_TO_OTHER_PANE: {
    id: "copy-to-other",
    keys: "F5",
    get description() {
      return translate("fileBrowser.shortcuts.copyToOtherPaneInDualPane");
    },
    label: "F5",
    helpGroup: "fileActions",
  },
  MOVE_TO_OTHER_PANE: {
    id: "move-to-other",
    keys: "F6",
    get description() {
      return translate("fileBrowser.shortcuts.moveToOtherPaneInDualPane");
    },
    label: "F6",
    helpGroup: "fileActions",
  },
} as const satisfies Record<string, ShortcutDefinition>;

/**
 * Dual-pane layout shortcuts (Norton Commander style)
 */
export const PANE_SHORTCUTS = {
  MATCH_LEFT_LOCATION: {
    id: "match-left-pane-location",
    keys: "ArrowLeft",
    ctrl: true,
    get description() {
      return translate("fileBrowser.shortcuts.matchLeftPaneLocation");
    },
    label: "Ctrl+Left",
    helpGroup: "panes",
  },
  MATCH_RIGHT_LOCATION: {
    id: "match-right-pane-location",
    keys: "ArrowRight",
    ctrl: true,
    get description() {
      return translate("fileBrowser.shortcuts.matchRightPaneLocation");
    },
    label: "Ctrl+Right",
    helpGroup: "panes",
  },
  TOGGLE_DUAL_PANE: {
    id: "toggle-dual-pane",
    keys: "b",
    get description() {
      return translate("fileBrowser.shortcuts.toggleDualPane");
    },
    label: "Ctrl+B",
    helpGroup: "panes",
    ctrl: true,
    allowInInput: true,
  },
  SWITCH_PANE: {
    id: "switch-pane",
    keys: "Tab",
    get description() {
      return translate("fileBrowser.shortcuts.switchActivePane");
    },
    label: "Tab",
    helpGroup: "panes",
  },
  PREVIOUS_TAB: {
    id: "previous-pane-tab",
    keys: "ArrowLeft",
    get description() {
      return translate("fileBrowser.shortcuts.previousTab");
    },
    label: "Left",
    helpGroup: "panes",
  },
  NEXT_TAB: {
    id: "next-pane-tab",
    keys: "ArrowRight",
    get description() {
      return translate("fileBrowser.shortcuts.nextTab");
    },
    label: "Right",
    helpGroup: "panes",
  },
  NEW_TAB: {
    id: "new-pane-tab",
    keys: "+",
    alt: true,
    macControlForAlt: true,
    get description() {
      return translate("fileBrowser.shortcuts.newTab");
    },
    helpGroup: "panes",
  },
  CLOSE_TAB: {
    id: "close-pane-tab",
    keys: "-",
    alt: true,
    macControlForAlt: true,
    get description() {
      return translate("fileBrowser.shortcuts.closeTab");
    },
    helpGroup: "panes",
  },
  // No macControlForAlt: macOS reserves Control+Down for Mission Control.
  ALL_TABS: {
    id: "all-pane-tabs",
    keys: "ArrowDown",
    alt: true,
    get description() {
      return translate("fileBrowser.shortcuts.allTabs");
    },
    helpGroup: "panes",
  },
} as const satisfies Record<string, ShortcutDefinition>;

/**
 * Shortcuts in the table of a base. The table handles them itself, because they apply only while it has the focus.
 */
export const BASE_TABLE_SHORTCUTS = {
  NEXT_ROW: {
    id: "base-next-row",
    keys: "ArrowDown",
    get description() {
      return translate("bases.shortcuts.nextRow");
    },
    label: "Down",
    helpGroup: "navigation",
  },
  PREVIOUS_ROW: {
    id: "base-previous-row",
    keys: "ArrowUp",
    get description() {
      return translate("bases.shortcuts.previousRow");
    },
    label: "Up",
    helpGroup: "navigation",
  },
  LEFT_CELL: {
    id: "base-left-cell",
    keys: "ArrowLeft",
    get description() {
      return translate("bases.shortcuts.leftCell");
    },
    label: "Left",
    helpGroup: "navigation",
  },
  RIGHT_CELL: {
    id: "base-right-cell",
    keys: "ArrowRight",
    get description() {
      return translate("bases.shortcuts.rightCell");
    },
    label: "Right",
    helpGroup: "navigation",
  },
  FIRST_CELL: {
    id: "base-first-cell",
    keys: "Home",
    get description() {
      return translate("bases.shortcuts.firstCell");
    },
    label: "Home",
    helpGroup: "navigation",
  },
  LAST_CELL: {
    id: "base-last-cell",
    keys: "End",
    get description() {
      return translate("bases.shortcuts.lastCell");
    },
    label: "End",
    helpGroup: "navigation",
  },
  FIRST_ROW: {
    id: "base-first-row",
    keys: "Home",
    get description() {
      return translate("bases.shortcuts.firstRow");
    },
    label: "Ctrl+Home",
    helpGroup: "navigation",
    ctrl: true,
  },
  LAST_ROW: {
    id: "base-last-row",
    keys: "End",
    get description() {
      return translate("bases.shortcuts.lastRow");
    },
    label: "Ctrl+End",
    helpGroup: "navigation",
    ctrl: true,
  },
  PAGE_DOWN: {
    id: "base-page-down",
    keys: "PageDown",
    get description() {
      return translate("bases.shortcuts.pageDown");
    },
    label: "Page Down",
    helpGroup: "navigation",
  },
  PAGE_UP: {
    id: "base-page-up",
    keys: "PageUp",
    get description() {
      return translate("bases.shortcuts.pageUp");
    },
    label: "Page Up",
    helpGroup: "navigation",
  },
  OPEN: {
    id: "base-open",
    keys: "Enter",
    get description() {
      return translate("bases.shortcuts.open");
    },
    label: "Enter",
    helpGroup: "fileActions",
  },
  ADD_SORT: {
    id: "base-add-sort",
    keys: "Enter",
    get description() {
      return translate("bases.shortcuts.addSort");
    },
    label: "Shift+Enter",
    helpGroup: "view",
    shift: true,
  },
  EDIT_CELL: {
    id: "base-edit-cell",
    keys: "F2",
    get description() {
      return translate("bases.shortcuts.editCell");
    },
    label: "F2",
    helpGroup: "editing",
  },
  TOGGLE_CHECKBOX: {
    id: "base-toggle-checkbox",
    keys: " ",
    get description() {
      return translate("bases.shortcuts.toggleCheckbox");
    },
    label: "Space",
    helpGroup: "editing",
  },
  /** Only for menus and the help. The table uses the copy event, so that all ways to copy in a browser work. */
  COPY_CELL: {
    id: "base-copy-cell",
    keys: ["c", "C"],
    get description() {
      return translate("bases.actions.copyCell");
    },
    label: "Ctrl+C",
    helpGroup: "editing",
    ctrl: true,
  },
  UNDO_EDIT: {
    id: "base-undo-edit",
    keys: ["z", "Z"],
    get description() {
      return translate("bases.shortcuts.undoEdit");
    },
    label: "Ctrl+Z",
    helpGroup: "editing",
    ctrl: true,
  },
  OPEN_MENU: {
    id: "base-open-menu",
    keys: "F10",
    get description() {
      return translate("bases.shortcuts.openMenu");
    },
    label: "Shift+F10",
    helpGroup: "general",
    shift: true,
  },
  OPEN_MENU_KEY: {
    id: "base-open-menu-key",
    keys: "ContextMenu",
    get description() {
      return translate("bases.shortcuts.openMenu");
    },
    label: "Menu",
    helpGroup: "general",
  },
} as const satisfies Record<string, ShortcutDefinition>;
