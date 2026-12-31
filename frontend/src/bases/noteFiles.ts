import { folderOfFile } from "./links";

const NOTE_EXTENSION = ".md";
const BASE_EXTENSION = ".base";
const MAX_FILE_SUGGESTIONS = 50;

/** macOS can return decomposed characters in file names, so that equal names have different code points. */
export const comparable = (text: string): string => text.normalize("NFC").toLowerCase();

export const joinPath = (folder: string, name: string): string => (folder ? `${folder}/${name}` : name);
export const fileName = (path: string): string => path.slice(path.lastIndexOf("/") + 1);
export const parentFolder = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0));
const withoutExtension = (path: string, extension: string): string =>
  path.toLowerCase().endsWith(extension) ? path.slice(0, -extension.length) : path;
export const withoutNoteExtension = (path: string): string => withoutExtension(path, NOTE_EXTENSION);
/** The name of a base as the user sees it. A file can also have only the extension as its name. */
export const baseTitle = (path: string): string => withoutExtension(fileName(path), BASE_EXTENSION) || fileName(path);

/** A link can omit the extension of a note. */
export const linkedFileNames = (target: string): string[] => (target ? [`${target}${NOTE_EXTENSION}`, target] : []);

/** The path relative to the vault or folder. */
export const pathInScope = (path: string, scope: string): string => (scope ? path.slice(scope.length + 1) : path);
/** The root of the connection has an empty path. */
export const isInScope = (path: string, scope: string): boolean => scope === "" || path.startsWith(`${scope}/`);
export const isInHiddenFolder = (path: string): boolean =>
  parentFolder(path)
    .split("/")
    .some((folder) => folder.startsWith("."));

/**
 * The path of a relative link, or `null` if it leaves the connection. A path with a slash at the start belongs to the
 * root of the connection.
 */
export function resolveRelativePath(folder: string, target: string): string | null {
  // Links from Windows programs can contain backslashes.
  const path = target.replaceAll("\\", "/");
  const parts = path.startsWith("/") || !folder ? [] : folder.split("/");
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part !== "..") parts.push(part);
    else if (parts.pop() === undefined) return null;
  }
  return parts.length > 0 ? parts.join("/") : null;
}

/** Files near the root of the vault come first. */
export const compareByDepth = (left: string, right: string): number =>
  left.split("/").length - right.split("/").length || left.localeCompare(right);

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
  return matches.sort(compareByDepth);
}

export interface FileSuggestion {
  path: string;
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
    return ambiguous ? { path, link: withoutNoteExtension(relative), name, folder: folderOfFile(relative) } : { path, link: name, name };
  });
}
