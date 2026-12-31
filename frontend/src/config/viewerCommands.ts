import type { ParseKeys } from "i18next";
import { formatShortcut, type KeyboardShortcut } from "../hooks/useKeyboardShortcuts";
import { translate } from "../i18n";
import type { SearchableCommand } from "./commandSearch";
import {
  BROWSER_SHORTCUTS,
  CODEMIRROR_EDITOR_SHORTCUTS,
  COMMON_SHORTCUTS,
  MARKDOWN_EDITOR_SHORTCUTS,
  VIEWER_SHORTCUTS,
} from "./keyboardShortcuts";

export interface ViewerCommand extends SearchableCommand {
  id: string;
  shortcutLabel?: string;
  run: () => void;
}

export const NOTE_COMMAND_IDS = ["add-property", "add-tag", "add-alias"] as const;
/** Changes the properties of a Markdown document. The viewer and the file list offer these commands. */
export type NoteCommandId = (typeof NOTE_COMMAND_IDS)[number];

export const NOTE_COMMANDS = {
  "add-property": { titleKey: "viewer.properties.commands.addProperty", keywords: ["yaml", "frontmatter", "metadata", "field"] },
  "add-tag": { titleKey: "viewer.properties.commands.addTag", keywords: ["yaml", "frontmatter", "label", "keyword"] },
  "add-alias": { titleKey: "viewer.properties.commands.addAlias", keywords: ["yaml", "frontmatter", "name", "synonym"] },
} as const satisfies Record<NoteCommandId, { titleKey: ParseKeys; keywords: readonly string[] }>;

export function createNoteCommands(run: (id: NoteCommandId) => void): ViewerCommand[] {
  return NOTE_COMMAND_IDS.map((id) => ({
    id,
    title: translate(NOTE_COMMANDS[id].titleKey),
    keywords: NOTE_COMMANDS[id].keywords,
    run: () => run(id),
  }));
}

/**
 * The shortcuts that are also useful as commands, in the order of the palette. Keys that only move in the document,
 * for example the arrow keys, are not in this list.
 */
const COMMAND_SHORTCUTS: readonly { id: string; keywords?: readonly string[] }[] = [
  { id: COMMON_SHORTCUTS.EDIT.id, keywords: ["change", "write"] },
  { id: COMMON_SHORTCUTS.SAVE.id, keywords: ["store", "write"] },
  { id: COMMON_SHORTCUTS.RETRY_EDITING.id },
  { id: COMMON_SHORTCUTS.SEARCH.id, keywords: ["find"] },
  { id: CODEMIRROR_EDITOR_SHORTCUTS.REPLACE.id },
  { id: MARKDOWN_EDITOR_SHORTCUTS.BOLD.id },
  { id: MARKDOWN_EDITOR_SHORTCUTS.ITALIC.id },
  { id: MARKDOWN_EDITOR_SHORTCUTS.CREATE_LINK.id },
  { id: MARKDOWN_EDITOR_SHORTCUTS.INSERT_TABLE.id },
  { id: MARKDOWN_EDITOR_SHORTCUTS.INSERT_THEMATIC_BREAK.id, keywords: ["line", "rule"] },
  { id: MARKDOWN_EDITOR_SHORTCUTS.INLINE_CODE.id },
  { id: MARKDOWN_EDITOR_SHORTCUTS.CODE_BLOCK.id },
  { id: CODEMIRROR_EDITOR_SHORTCUTS.TOGGLE_WORD_WRAP.id },
  { id: VIEWER_SHORTCUTS.ZOOM_IN.id },
  { id: VIEWER_SHORTCUTS.ZOOM_OUT.id },
  { id: VIEWER_SHORTCUTS.ZOOM_RESET.id },
  { id: VIEWER_SHORTCUTS.ROTATE_RIGHT.id },
  { id: VIEWER_SHORTCUTS.ROTATE_LEFT.id },
  { id: COMMON_SHORTCUTS.FIRST_PAGE.id },
  { id: COMMON_SHORTCUTS.LAST_PAGE.id },
  { id: COMMON_SHORTCUTS.FIRST_IMAGE.id },
  { id: COMMON_SHORTCUTS.LAST_IMAGE.id },
  { id: BROWSER_SHORTCUTS.REFRESH.id, keywords: ["update", "reload"] },
  { id: VIEWER_SHORTCUTS.FULLSCREEN.id, keywords: ["full screen"] },
  { id: COMMON_SHORTCUTS.DOWNLOAD.id },
  { id: VIEWER_SHORTCUTS.DELETE_FILE.id, keywords: ["remove"] },
  { id: BROWSER_SHORTCUTS.SHOW_HELP.id, keywords: ["help", "keys"] },
  { id: BROWSER_SHORTCUTS.SHOW_HELP_ALTERNATE.id, keywords: ["help", "keys"] },
  { id: MARKDOWN_EDITOR_SHORTCUTS.SHOW_HELP.id, keywords: ["help", "keys"] },
  { id: COMMON_SHORTCUTS.CLOSE.id },
];

/**
 * The commands of a viewer are its shortcuts that work now, together with commands that have no shortcut. Thus, a
 * command does exactly the same as its key.
 */
export function getViewerCommands(shortcuts: readonly KeyboardShortcut[], otherCommands: readonly ViewerCommand[] = []): ViewerCommand[] {
  const enabled = shortcuts.filter((shortcut) => shortcut.enabled !== false);
  const commands: ViewerCommand[] = [...otherCommands];
  for (const { id, keywords } of COMMAND_SHORTCUTS) {
    const shortcut = enabled.find((candidate) => candidate.id === id);
    if (!shortcut) continue;
    const shortcutLabel = formatShortcut(shortcut);
    const known = commands.findIndex((command) => command.title === shortcut.description);
    const command = commands[known];
    if (!command) commands.push({ id, title: shortcut.description, keywords, shortcutLabel, run: () => shortcut.handler() });
    // An action of the menu can also have a key. Two keys can do the same, for example show the help. Then the first one stays.
    else if (!command.shortcutLabel) commands[known] = { keywords, ...command, shortcutLabel };
  }
  return commands;
}
