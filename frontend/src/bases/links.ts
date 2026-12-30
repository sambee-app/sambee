import type { CellValue } from "./values";

export type LinkValue = Extract<CellValue, { type: "link" }>;

const NOTE_EXTENSION = ".md";
const ROOT_FOLDER = "/";

/** A link without an alias, as the user knows it from the file list: `People/Anna Berg.md` becomes "Anna Berg". */
export function linkToFile(path: string): LinkValue {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return { type: "link", text: name.endsWith(NOTE_EXTENSION) ? name.slice(0, -NOTE_EXTENSION.length) : name, target: path };
}

export const folderOfFile = (path: string): string => path.slice(0, Math.max(path.lastIndexOf("/"), 0)) || ROOT_FOLDER;

/** macOS can return decomposed characters in file names, so that equal names have different code points. */
const comparableName = (name: string) => name.trim().normalize("NFC").toLowerCase();

export const isSameFileName = (left: string, right: string): boolean => comparableName(left) === comparableName(right);
