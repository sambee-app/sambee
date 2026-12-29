import type { Root, Text } from "mdast";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { remarkMarkdownSyntax } from "../../utils/remarkMarkdownSyntax";
import { type NoteProperties, noteTags, readProperties } from "./properties";
import { findTagsInText, tagKey } from "./tags";
import { findWikiLinks, type WikiLink, wikiLinksOfNode } from "./wikiLinks";

/** Increase this number if the parser gives other results for the same text. The cache then reads all notes again. */
export const NOTE_PARSER_VERSION = 1;

export interface NoteLink {
  /** `name` follows the rules of Obsidian. `path` is relative to the folder of the note. */
  kind: "name" | "path";
  target: string;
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

function* wikiLinksInValue(value: unknown): Generator<WikiLink> {
  if (typeof value === "string") yield* findWikiLinks(value);
  else if (value !== null && typeof value === "object") for (const item of Object.values(value)) yield* wikiLinksInValue(item);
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
  const addWikiLink = ({ target, embed }: WikiLink) => {
    if (target) (embed ? embeds : links).push({ kind: "name", target });
  };

  for (const tag of noteTags(properties)) addTag(tag);
  if (properties.status === "valid") {
    for (const { value } of properties.entries) for (const link of wikiLinksInValue(value)) addWikiLink(link);
  }

  const tree = markdown.parse(source) as Root;
  visit(tree, (node, _index, parent) => {
    if (node.type === "link" || node.type === "image" || node.type === "definition") {
      const target = toRelativePath(node.url);
      if (target) (node.type === "image" ? embeds : links).push({ kind: "path", target });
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
