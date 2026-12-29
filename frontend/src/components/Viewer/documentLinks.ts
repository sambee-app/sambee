import { linkedFileNames, parentFolder } from "../../bases/noteFiles";
import { toRelativePath } from "../../bases/notes/noteParser";
import type { WikiLink } from "../../bases/notes/wikiLinks";
import { getFileTypeByExtension } from "../../utils/FileTypeRegistry";
import { MARKDOWN_HEADING_ID_PREFIX } from "../../utils/markdownHeadingLinks";

/** What a link or an image in a document points to. */
export type DocumentTarget =
  /** Paths in the order of the search. `name` is set if the file can also be in another folder of the vault. */
  { name: string | null; label: string; candidates: readonly string[]; heading: string | null };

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

const lastPart = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** The target of a Markdown link with a relative address, or `null` for other addresses and for unsafe paths. */
export function markdownTarget(documentPath: string, url: string): DocumentTarget | null {
  const relative = toRelativePath(url);
  const path = relative && resolveRelativePath(parentFolder(documentPath), relative);
  if (!path) return null;
  const hash = url.indexOf("#");
  let heading = hash < 0 ? null : url.slice(hash + 1) || null;
  try {
    heading = heading && decodeURIComponent(heading);
  } catch {
    // A percent sign can be a normal character of the heading.
  }
  // Some programs write links to notes without the extension.
  const candidates = getFileTypeByExtension(lastPart(path)) ? [path] : [path, ...linkedFileNames(path).slice(0, 1)];
  return { name: null, label: relative, candidates, heading };
}

export function wikiTarget(documentPath: string, { target, heading }: Pick<WikiLink, "target" | "heading">): DocumentTarget {
  if (!target) return { name: null, label: heading ?? "", candidates: [documentPath], heading };
  const names = linkedFileNames(target);
  // An image or a PDF file always has its extension in the link.
  if (getFileTypeByExtension(lastPart(target))) names.reverse();
  const folder = parentFolder(documentPath);
  const candidates = names.map((name) => resolveRelativePath(folder, name)).filter((path) => path !== null);
  // A relative path has only one meaning. A name can be anywhere in the vault.
  return { name: /^\.{1,2}\//.test(target) ? null : target, label: target, candidates, heading };
}

const comparable = (text: string): string => text.normalize("NFC").trim().toLowerCase();

/** Finds a heading by its ID, as in Markdown links, or by its text, as in Obsidian. */
export function findHeading(root: ParentNode, heading: string): Element | null {
  const headings = Array.from(root.querySelectorAll("h1, h2, h3, h4, h5, h6"));
  const ids = [heading, `${MARKDOWN_HEADING_ID_PREFIX}${heading}`];
  return (
    headings.find((element) => ids.includes(element.id)) ??
    headings.find((element) => comparable(element.textContent ?? "") === comparable(heading)) ??
    null
  );
}

/** Runs a limited number of tasks at the same time. */
export function createLimiter(maximum: number): <Result>(task: () => Promise<Result>) => Promise<Result> {
  const waiting: (() => void)[] = [];
  let running = 0;
  return async (task) => {
    if (running >= maximum) await new Promise<void>((resolve) => waiting.push(resolve));
    else running += 1;
    try {
      return await task();
    } finally {
      const next = waiting.shift();
      // The next task takes the place of this one.
      if (next) next();
      else running -= 1;
    }
  };
}
