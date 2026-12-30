import { folderOfFile } from "./links";

const NOTE_EXTENSION = ".md";
const MAX_FILE_SUGGESTIONS = 50;

/** macOS can return decomposed characters in file names, so that equal names have different code points. */
const comparable = (text: string): string => text.normalize("NFC").toLowerCase();

export const joinPath = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);
export const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const parentFolder = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
export const withoutNoteExtension = (path: string): string =>
  path.toLowerCase().endsWith(NOTE_EXTENSION) ? path.slice(0, -NOTE_EXTENSION.length) : path;

/** A link can omit the extension of a note. */
export const linkedFileNames = (target: string): string[] => (target ? [`${target}${NOTE_EXTENSION}`, target] : []);

/** The path relative to the vault or folder. */
export const pathInScope = (path: string, scope: string): string => (scope ? path.slice(scope.length + 1) : path);
export const isInHiddenFolder = (path: string): boolean =>
  parentFolder(path)
    .split("/")
    .some((folder) => folder.startsWith("."));

/**
 * Finds the files for a name or a part of a path in double brackets. A path from the root of the vault is a unique
 * result. Otherwise, several files can have the same name.
 */
export function findLinkedFiles(files: Iterable<string>, scope: string, target: string): string[] {
  const names = linkedFileNames(comparable(target.replace(/^\/+/, "")));
  const matches: string[] = [];
  for (const file of files) {
    const path = comparable(pathInScope(file, scope));
    if (names.includes(path)) return [file];
    if (names.some((name) => path.endsWith(`/${name}`))) matches.push(file);
  }
  return matches.sort((left, right) => left.split("/").length - right.split("/").length || left.localeCompare(right));
}

export interface FileSuggestion {
  /** The text for the link: the name, or the path if several files have this name. */
  link: string;
  name: string;
  /** Set if the user needs the folder to select the correct file. */
  folder?: string;
}

/** Files whose name fits the text. Files of the current folder come first, then names that start with the text. */
export function suggestFiles(files: Iterable<string>, scope: string, text: string, currentFolder: string): FileSuggestion[] {
  const search = comparable(text);
  const names = new Map<string, number>();
  const matches: { path: string; name: string; rank: number }[] = [];
  for (const path of files) {
    const name = withoutNoteExtension(fileName(path));
    const key = comparable(name);
    names.set(key, (names.get(key) ?? 0) + 1);
    const position = key.indexOf(search);
    const inPath = position < 0 && search.includes("/") && comparable(pathInScope(path, scope)).includes(search);
    if (position < 0 && !inPath) continue;
    matches.push({ path, name, rank: (parentFolder(path) === currentFolder ? 0 : 2) + (position === 0 ? 0 : 1) });
  }
  matches.sort((left, right) => left.rank - right.rank || left.name.localeCompare(right.name) || left.path.localeCompare(right.path));
  return matches.slice(0, MAX_FILE_SUGGESTIONS).map(({ path, name }) => {
    const ambiguous = (names.get(comparable(name)) ?? 0) > 1;
    const relative = pathInScope(path, scope);
    return ambiguous ? { link: withoutNoteExtension(relative), name, folder: folderOfFile(relative) } : { link: name, name };
  });
}
