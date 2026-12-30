import {
  comparable,
  compareByDepth,
  fileName,
  linkedFileNames,
  parentFolder,
  resolveRelativePath,
  withoutNoteExtension,
} from "./noteFiles";

const RELATIVE_PATH = /^\.{1,2}\//;

/**
 * Finds the target of a link as Obsidian does: a path from the root of the vault, then a path from the folder of the note,
 * then a file with this name in another folder. All paths are relative to the vault or folder.
 */
export class LinkResolver {
  private readonly paths = new Map<string, string>();
  private readonly byName = new Map<string, string[]>();

  constructor(files: Iterable<string>) {
    for (const path of files) {
      this.paths.set(comparable(path), path);
      const name = comparable(fileName(path));
      const sameName = this.byName.get(name);
      if (sameName) sameName.push(path);
      else this.byName.set(name, [path]);
    }
  }

  /** `target` is the text of the link without a heading. `null` if there is no such file. */
  resolve(target: string, from: string): string | null {
    const folder = parentFolder(from);
    if (RELATIVE_PATH.test(target)) return this.find(linkedFileNames(target).map((name) => resolveRelativePath(folder, name)));
    const names = linkedFileNames(target.replace(/^\/+/, ""));
    return (
      this.find([...names, ...names.map((name) => resolveRelativePath(folder, name))]) ??
      names.flatMap((name) => this.withPathEnd(name)).sort(compareByDepth)[0] ??
      null
    );
  }

  /** The text for a new link to a file: its name, or its path if another file has the same name. */
  linkText(path: string): string {
    const isUnique = this.byName.get(comparable(fileName(path)))?.length === 1;
    return withoutNoteExtension(isUnique ? fileName(path) : path);
  }

  private find(candidates: readonly (string | null)[]): string | null {
    for (const candidate of candidates) {
      const path = candidate === null ? undefined : this.paths.get(comparable(candidate));
      if (path !== undefined) return path;
    }
    return null;
  }

  private withPathEnd(name: string): string[] {
    const end = `/${comparable(name)}`;
    return (this.byName.get(comparable(fileName(name))) ?? []).filter((path) => comparable(path).endsWith(end));
  }
}
