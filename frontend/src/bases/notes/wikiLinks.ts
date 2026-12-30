import type { Image, Link, Parent, Root, RootContent, Text } from "mdast";
import type { Plugin } from "unified";
import { SKIP, visit } from "unist-util-visit";

/** Text in double brackets, as Obsidian writes it: `[[Folder/Note#Heading|Text]]` or `![[image.png|300]]`. */
export interface WikiLink {
  /** Path or name of the file. It is empty for a heading in the same document. */
  target: string;
  heading: string | null;
  alias: string | null;
  /** `![[...]]` shows the file in the document. */
  embed: boolean;
}

export interface WikiLinkMatch extends WikiLink {
  from: number;
  to: number;
}

const WIKI_LINK = /(!?)\[\[([^[\]\r\n]+)\]\]/g;
const BLOCK_REFERENCE_PREFIX = "^";
const IMAGE_SIZE = /^\d+(x\d+)?$/;
const TEXT_PARENTS_WITHOUT_LINKS = new Set(["link", "linkReference"]);
const IMAGE_FILE = /\.(avif|bmp|gif|jpe?g|png|svg|webp)$/i;

/** The Markdown renderer passes these attributes to the components for links and images. */
export const WIKI_TARGET_ATTRIBUTE = "data-wiki-target";
export const WIKI_HEADING_ATTRIBUTE = "data-wiki-heading";

export function parseWikiLink(text: string, embed = false): WikiLink {
  const separator = text.indexOf("|");
  // In a table, a backslash before the separator keeps the cell in one piece.
  const address = (separator < 0 ? text : text.slice(0, separator)).replace(/\\$/, "").trim();
  const alias = separator < 0 ? null : text.slice(separator + 1).trim() || null;
  const [target = "", ...headings] = address.split("#");
  const heading = headings.at(-1)?.trim() || null;
  return { target: target.trim(), heading: heading?.startsWith(BLOCK_REFERENCE_PREFIX) ? null : heading, alias, embed };
}

export function findWikiLinks(text: string): WikiLinkMatch[] {
  return Array.from(text.matchAll(WIKI_LINK), (match) => ({
    ...parseWikiLink(match[2] ?? "", match[1] === "!"),
    from: match.index,
    to: match.index + match[0].length,
  })).filter((link) => link.target !== "" || link.heading !== null);
}

/** The link, if the complete text is one link. */
export function parseWholeWikiLink(text: string): WikiLink | null {
  const [link] = findWikiLinks(text);
  return link && !link.embed && link.from === 0 && link.to === text.length ? link : null;
}

export const wikiLinkText = ({ target, heading, alias }: WikiLink): string =>
  alias ?? [target, heading].filter(Boolean).join(target ? " > " : "");

export const isImagePath = (path: string): boolean => IMAGE_FILE.test(path);

/** The parser removes backslashes. `\[[text]]` is plain text, so compare with the original source. */
function isEscaped(node: Text, source: string, from: number): boolean {
  const start = node.position?.start.offset;
  const end = node.position?.end.offset;
  if (start === undefined || end === undefined) return false;
  const raw = source.slice(start, end);
  if (raw.length === node.value.length) return false;
  const before = node.value.slice(0, from).split("[[").length - 1;
  const position = raw
    .split("[[")
    .slice(0, before + 1)
    .join("[[").length;
  return raw.slice(position, position + 2) !== "[[" || raw[position - 1] === "\\";
}

/** The links in one text node, without escaped ones. */
export function wikiLinksOfNode(node: Text, source: string): WikiLinkMatch[] {
  return node.value.includes("[[") ? findWikiLinks(node.value).filter((link) => !isEscaped(node, source, link.from)) : [];
}

function toNode(link: WikiLink): Link | Image {
  const text = wikiLinkText(link);
  const attributes = { [WIKI_TARGET_ATTRIBUTE]: link.target, ...(link.heading ? { [WIKI_HEADING_ATTRIBUTE]: link.heading } : {}) };
  if (link.embed && isImagePath(link.target)) {
    const [width, height] = link.alias && IMAGE_SIZE.test(link.alias) ? link.alias.split("x") : [];
    return {
      type: "image",
      url: link.target,
      alt: width ? link.target : text,
      data: { hProperties: { ...attributes, ...(width ? { width } : {}), ...(height ? { height } : {}) } },
    };
  }
  return { type: "link", url: "#", children: [{ type: "text", value: text }], data: { hProperties: attributes } };
}

/** Turns text in double brackets into links and images. It does not change code, HTML, or the text of other links. */
export const remarkWikiLinks: Plugin<[], Root> = () => (tree, file) => {
  const source = String(file);
  visit(tree, "text", (node: Text, index, parent: Parent | undefined) => {
    if (!parent || index === undefined || TEXT_PARENTS_WITHOUT_LINKS.has(parent.type)) return;
    const links = wikiLinksOfNode(node, source);
    if (links.length === 0) return;
    const nodes: RootContent[] = [];
    let offset = 0;
    for (const link of links) {
      if (link.from > offset) nodes.push({ type: "text", value: node.value.slice(offset, link.from) });
      nodes.push(toNode(link));
      offset = link.to;
    }
    if (offset < node.value.length) nodes.push({ type: "text", value: node.value.slice(offset) });
    parent.children.splice(index, 1, ...nodes);
    return [SKIP, index + nodes.length];
  });
};
