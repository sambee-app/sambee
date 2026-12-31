import type { Nodes, Root, Text } from "mdast";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { remarkMarkdownSyntax } from "../../utils/remarkMarkdownSyntax";
import { type NoteProperties, noteTags, readProperties } from "./properties";
import { findTagsInText, tagKey } from "./tags";
import { parseWholeWikiLink, type WikiLink, wikiLinksOfNode } from "./wikiLinks";

/** Increase this number if the parser gives other results for the same text. The cache then reads all notes again. */
export const NOTE_PARSER_VERSION = 3;

export interface NoteLink {
  /** `name` follows the rules of Obsidian. `path` is relative to the folder of the note. */
  kind: "name" | "path";
  target: string;
  heading?: string;
  /** The text that the document shows for the link. Missing if it is the target. */
  text?: string;
}

export interface ParsedNote {
  properties: NoteProperties;
  /** From the `tags` property and the text, in this order and without duplicates. */
  tags: readonly string[];
  links: readonly NoteLink[];
  embeds: readonly NoteLink[];
}

const markdown = unified().use(remarkMarkdownSyntax).freeze();
const BYTE_ORDER_MARK = "\uFEFF";
const ADDRESS_WITH_PROTOCOL = /^([a-z][a-z\d+.-]*:|\/\/|#)/i;
const LINK_NODES = new Set(["link", "linkReference"]);

/** Every relative Markdown link points to a file. An address with a protocol does not. */
export function toRelativePath(url: string): string | null {
  if (!url || ADDRESS_WITH_PROTOCOL.test(url)) return null;
  const path = url.split(/[?#]/, 1)[0] ?? "";
  try {
    return decodeURIComponent(path) || null;
  } catch {
    // A percent sign can be a normal character of the file name.
    return path;
  }
}

/** Obsidian finds a link in a property only if there is no other text. */
function* wikiLinksInValue(value: unknown): Generator<WikiLink> {
  if (typeof value === "string") {
    const link = parseWholeWikiLink(value);
    if (link) yield link;
  } else if (value !== null && typeof value === "object") for (const item of Object.values(value)) yield* wikiLinksInValue(item);
}

/** The visible text of a link or an image. */
function textOf(node: Nodes): string {
  if ("value" in node) return node.value;
  if ("alt" in node) return node.alt ?? "";
  return "children" in node ? node.children.map(textOf).join("") : "";
}

/** `\#text` is not a tag, but the parser already removed the backslash. */
function isEscapedTag(node: Text, source: string, tag: string): boolean {
  const { start, end } = node.position ?? {};
  return start?.offset !== undefined && end?.offset !== undefined && source.slice(start.offset, end.offset).includes(`\\#${tag}`);
}

export function parseNote(text: string): ParsedNote {
  const source = text.startsWith(BYTE_ORDER_MARK) ? text.slice(1) : text;
  const properties = readProperties(source);
  const tags = new Map<string, string>();
  const links: NoteLink[] = [];
  const embeds: NoteLink[] = [];
  const addTag = (tag: string) => {
    if (!tags.has(tagKey(tag))) tags.set(tagKey(tag), tag);
  };
  const addWikiLink = ({ target, heading, alias, embed }: WikiLink) => {
    if (!target) return;
    (embed ? embeds : links).push({ kind: "name", target, ...(heading && { heading }), ...(alias && { text: alias }) });
  };

  for (const tag of noteTags(properties)) addTag(tag);
  if (properties.status === "valid") {
    for (const { value } of properties.entries) for (const link of wikiLinksInValue(value)) addWikiLink(link);
  }

  const tree = markdown.parse(source) as Root;
  visit(tree, (node, _index, parent) => {
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      const target = toRelativePath(node.url);
      const text = textOf(node);
      if (target) (node.type === "image" ? embeds : links).push({ kind: "path", target, ...(text && { text }) });
    }
    if (node.type !== "text" || (parent && LINK_NODES.has(parent.type))) return;
    for (const link of wikiLinksOfNode(node, source)) addWikiLink(link);
    if (!node.value.includes("#")) return;
    // The character before the node decides if `#` starts a tag, for example after bold text.
    const before = node.position?.start.offset ? (source[node.position.start.offset - 1] ?? "") : "";
    const withoutLinks = node.value.replace(/\[\[[^\]]*\]\]/g, " ");
    for (const tag of findTagsInText(before + withoutLinks)) if (!isEscapedTag(node, source, tag)) addTag(tag);
  });
  return { properties, tags: [...tags.values()], links, embeds };
}
