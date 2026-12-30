import {
  type Document,
  isCollection,
  isMap,
  isNode,
  isPair,
  isScalar,
  isSeq,
  type Pair,
  parseDocument,
  stringify,
  type YAMLSeq,
} from "yaml";
import { FRONTMATTER_FENCE } from "../../utils/frontmatter";
import {
  ALIASES_PROPERTY,
  type InvalidProperties,
  isSamePropertyName,
  type ParsedProperties,
  parseProperties,
  propertyPairName,
  readProperties,
  TAGS_PROPERTY,
} from "./properties";
import { normalizeTag, splitTagsProperty, tagKey } from "./tags";

/** Replaces the text between two offsets of the original document. */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

export type PropertyEdit =
  | { status: "changed"; change: TextChange }
  /** The note already has this property or this list item. */
  | { status: "exists" }
  /** The YAML is valid, but a change of single lines cannot give the correct result. */
  | { status: "unsupported" }
  | InvalidProperties;

export type NewPropertyValue = string | number | boolean | null | readonly string[];

const LIST_INDENT = "  ";
const YAML_OPTIONS = { lineWidth: 0, nullStr: "" } as const;
const LIST_TEXT_SEPARATOR = /[,\n]/;

export const applyTextChange = (source: string, { from, to, insert }: TextChange): string =>
  source.slice(0, from) + insert + source.slice(to);

const toYaml = (value: unknown): string => stringify(value, YAML_OPTIONS).trimEnd();
const lineBreakOf = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");

/** Insert complete lines before the closing fence, or create the YAML block at the start of the document. */
function insertProperty(source: string, parsed: Extract<ParsedProperties, { status: "none" | "valid" }>, lines: string): TextChange {
  const lineBreak = lineBreakOf(source);
  const text = `${lines}\n`.replaceAll("\n", lineBreak);
  if (parsed.status === "none") {
    return { from: 0, to: 0, insert: `${FRONTMATTER_FENCE}${lineBreak}${text}${FRONTMATTER_FENCE}${lineBreak}` };
  }
  return { from: parsed.block.to, to: parsed.block.to, insert: text };
}

const endOfLine = (text: string, position: number): number => {
  const lineBreak = /\r?\n/.exec(text.slice(position));
  return lineBreak ? position + lineBreak.index : text.length;
};

function startOfLine(text: string, position: number): number {
  return text.lastIndexOf("\n", position - 1) + 1;
}

function keyEnd(yaml: string, pair: Pair): number | null {
  const range = isScalar(pair.key) ? pair.key.range : null;
  if (!range) return null;
  const colon = yaml.indexOf(":", range[1]);
  return colon < 0 ? null : colon + 1;
}

/** The end of the last character of a value, without a comment and without the line break of a block text. */
function contentEnd(yaml: string, node: unknown): number | null {
  if (!isNode(node) || !node.range) return null;
  const last = isCollection(node) && !node.flow ? node.items.at(-1) : undefined;
  if (last !== undefined) return isPair(last) ? contentEnd(yaml, last.value ?? last.key) : contentEnd(yaml, last);
  let end = node.range[1];
  while (end > node.range[0] && /[\r\n]/.test(yaml.charAt(end - 1))) end -= 1;
  return end;
}

/** The position of the text of a value, or `null` if there is only the name of the property. */
function valueRange(yaml: string, value: unknown): { from: number; to: number } | null {
  if (!isNode(value) || !value.range || (isScalar(value) && value.value === null && !value.source)) return null;
  const end = contentEnd(yaml, value);
  if (end === null) return null;
  // A comment behind the last item of a list belongs to this item.
  return { from: value.range[0], to: isCollection(value) && !value.flow ? endOfLine(yaml, end) : end };
}

const COMMENT = /^[ \t]+#/;

/** Uses the original text of each item that stays, for example with its quotes and its comment. */
class ItemTexts {
  private readonly items: { value: string; text: string }[];

  constructor(items: readonly { value: unknown; text: string }[]) {
    this.items = items.map(({ value, text }) => ({ value: JSON.stringify(value), text }));
  }

  take(value: unknown): string | null {
    const index = this.items.findIndex((item) => item.value === JSON.stringify(value));
    return index < 0 ? null : (this.items.splice(index, 1)[0]?.text ?? null);
  }
}

/** Changes the items of a list with at least one item, or of a list in brackets. */
function replaceItems(yaml: string, list: YAMLSeq, known: readonly unknown[], values: readonly unknown[]): TextChange | null {
  const ranges = list.items.map((item) => ({ from: isNode(item) && item.range ? item.range[0] : null, to: contentEnd(yaml, item) }));
  const [first] = ranges;
  const last = ranges.at(-1);
  if (list.flow) {
    if (!list.range) return null;
    const texts = new ItemTexts(ranges.map(({ from, to }, index) => ({ value: known[index], text: yaml.slice(from ?? 0, to ?? 0) })));
    // A block of plain text permits characters that are special between brackets.
    const toFlowItem = (text: string) => (/[[\]{},]/.test(text) && !/^["']/.test(text) ? JSON.stringify(text) : text);
    const from = first ? first.from : list.range[0] + 1;
    const to = last ? last.to : from;
    if (from === null || to === null || ranges.some((range) => range.from === null || range.to === null)) return null;
    return { from, to, insert: values.map((value) => texts.take(value) ?? toFlowItem(toYaml(value))).join(", ") };
  }
  if (!first || first.from === null || !last || last.to === null) return null;
  const lineBreak = lineBreakOf(yaml);
  const from = startOfLine(yaml, first.from);
  const lines: { value: unknown; text: string }[] = [];
  let start = from;
  for (const [index, { to }] of ranges.entries()) {
    if (to === null) return null;
    const end = endOfLine(yaml, to);
    // Lines with a comment above an item belong to this item.
    lines.push({ value: known[index], text: yaml.slice(start, end) });
    start = end + lineBreak.length;
  }
  const indent = /^[ \t]*/.exec(yaml.slice(from))?.[0] ?? "";
  const texts = new ItemTexts(lines);
  return {
    from,
    to: endOfLine(yaml, last.to),
    insert: values.map((value) => texts.take(value) ?? `${indent}- ${toYaml(value)}`).join(lineBreak),
  };
}

/** The change in the YAML text that gives a property a new value. Comments behind the name or the value stay. */
function replaceValue(yaml: string, pair: Pair, document: Document, value: unknown): TextChange | null {
  const afterKey = keyEnd(yaml, pair);
  if (afterKey === null) return null;
  const { value: node } = pair;
  const isList = Array.isArray(value) && value.length > 0;
  if (isList && isSeq(node) && (node.flow || node.items.length > 0)) {
    return replaceItems(yaml, node, node.toJS(document) as unknown[], value);
  }
  const range = valueRange(yaml, node);
  const keyLineEnd = endOfLine(yaml, afterKey);
  const isOnKeyLine = range !== null && range.from <= keyLineEnd;
  const end = range?.to ?? afterKey;
  const afterValue = yaml.slice(end, endOfLine(yaml, end));
  const afterName = isOnKeyLine ? "" : yaml.slice(afterKey, keyLineEnd);
  if (isList) {
    const comment = [afterName, isOnKeyLine ? afterValue : ""].find((text) => COMMENT.test(text)) ?? "";
    const texts = new ItemTexts(isScalar(node) && range ? [{ value: node.value, text: yaml.slice(range.from, range.to) }] : []);
    const items = value.map((item) => `${lineBreakOf(yaml)}${LIST_INDENT}- ${texts.take(item) ?? toYaml(item)}`);
    return { from: afterKey, to: Math.max(endOfLine(yaml, end), keyLineEnd), insert: comment + items.join("") };
  }
  const text = value === null || value === undefined ? "" : ` ${toYaml(value)}`;
  // A value below its name moves to the line of the name, in front of the comment.
  return { from: afterKey, to: end, insert: range && !isOnKeyLine && COMMENT.test(afterName) ? text + afterName : text };
}

/** Leaves out the text that stays the same at both ends, so that the editor does not move a cursor in this text. */
function smallestChange(source: string, { from, to, insert }: TextChange): TextChange {
  const old = source.slice(from, to);
  const limit = Math.min(old.length, insert.length);
  let start = 0;
  while (start < limit && old[start] === insert[start]) start += 1;
  let end = 0;
  while (end < limit - start && old.at(-1 - end) === insert.at(-1 - end)) end += 1;
  return { from: from + start, to: to - end, insert: insert.slice(start, insert.length - end) };
}

/** Compares everything except the edited property. */
function otherProperties(source: string, name: string): string | null {
  const properties = readProperties(source);
  if (properties.status === "invalid") return null;
  return JSON.stringify(properties.status === "none" ? [] : properties.entries.filter((entry) => !isSamePropertyName(entry.name, name)));
}

/**
 * YAML permits many layouts. Read the result again, so that an unexpected layout can never damage other properties
 * or store a different value.
 */
function verifyEdit(source: string, change: TextChange, name: string, expected: unknown): PropertyEdit {
  const result = applyTextChange(source, change);
  const properties = readProperties(result);
  const entry = properties.status === "valid" ? properties.entries.find((known) => isSamePropertyName(known.name, name)) : undefined;
  const hasValue = entry ? JSON.stringify(entry.value ?? null) === JSON.stringify(expected) : expected === undefined;
  const correct = hasValue && otherProperties(result, name) === otherProperties(source, name);
  return correct ? { status: "changed", change: smallestChange(source, change) } : { status: "unsupported" };
}

function findPair(parsed: ParsedProperties, name: string): Pair | undefined {
  return parsed.status === "valid" ? parsed.map?.items.find((pair) => isSamePropertyName(propertyPairName(pair), name)) : undefined;
}

const offsetChange = ({ from, to, insert }: TextChange, offset: number): TextChange => ({ from: from + offset, to: to + offset, insert });

const toPropertyLines = (name: string, value: unknown): string =>
  stringify({ [name]: value }, YAML_OPTIONS)
    .replace(/[ \t]+$/gm, "")
    .trimEnd();

/** The complete lines of a property, without the last line break. */
function propertyLines(yaml: string, pair: Pair): { from: number; to: number } | null {
  const key = isScalar(pair.key) ? pair.key.range : null;
  const afterKey = keyEnd(yaml, pair);
  if (!key || afterKey === null) return null;
  return { from: startOfLine(yaml, key[0]), to: endOfLine(yaml, valueRange(yaml, pair.value)?.to ?? afterKey) };
}

/** What a note contained for a property before an edit. */
export interface PropertySource {
  /** The original lines, or `null` if the note did not have the property. */
  lines: string | null;
  /** The note had a YAML block. */
  block: boolean;
}

/** Keep this before an edit, so that `restoreProperty` can give the same text again. */
export function readPropertySource(source: string, name: string): PropertySource | null {
  const parsed = parseProperties(source);
  if (parsed.status === "invalid") return null;
  const pair = findPair(parsed, name);
  if (parsed.status === "none" || !pair) return { lines: null, block: parsed.status === "valid" };
  const range = propertyLines(parsed.block.yaml, pair);
  return range && { lines: parsed.block.yaml.slice(range.from, range.to), block: true };
}

/** Changes only the lines of one property. It adds the property if the note does not have it. */
export function setProperty(source: string, name: string, value: unknown): PropertyEdit {
  const parsed = parseProperties(source);
  if (parsed.status === "invalid") return parsed;
  if (parsed.status === "valid" && parsed.map?.flow) return { status: "unsupported" };
  const pair = findPair(parsed, name);
  if (parsed.status === "none" || !pair) {
    return verifyEdit(source, insertProperty(source, parsed, toPropertyLines(name.trim(), value)), name, value);
  }
  const change = replaceValue(parsed.block.yaml, pair, parsed.document, value);
  return change ? verifyEdit(source, offsetChange(change, parsed.block.from), name, value) : { status: "unsupported" };
}

/** Gives a property its text from before an edit. `value` is the value in this text. */
export function restoreProperty(source: string, name: string, original: PropertySource, value: unknown): PropertyEdit {
  const parsed = parseProperties(source);
  if (parsed.status === "invalid") return parsed;
  const pair = findPair(parsed, name);
  if (parsed.status === "none" || !pair) {
    return original.lines === null
      ? { status: "exists" }
      : verifyEdit(source, insertProperty(source, parsed, original.lines.replaceAll("\r\n", "\n")), name, value);
  }
  const { block, map } = parsed;
  const range = propertyLines(block.yaml, pair);
  if (!range || map?.flow) return { status: "unsupported" };
  if (original.lines !== null) return verifyEdit(source, offsetChange({ ...range, insert: original.lines }, block.from), name, value);
  if (!original.block && map?.items.length === 1) {
    // The edit created the YAML block, so it goes away again.
    return verifyEdit(source, { from: 0, to: block.end, insert: "" }, name, undefined);
  }
  const lineBreak = /^\r?\n/.exec(block.yaml.slice(range.to))?.[0] ?? "";
  return verifyEdit(source, offsetChange({ from: range.from, to: range.to + lineBreak.length, insert: "" }, block.from), name, undefined);
}

export function addProperty(source: string, name: string, value: NewPropertyValue): PropertyEdit {
  const parsed = parseProperties(source);
  if (parsed.status === "invalid") return parsed;
  const key = name.trim();
  if (findPair(parsed, key)) return { status: "exists" };
  if (parsed.status === "valid" && parsed.map?.flow) return { status: "unsupported" };
  return verifyEdit(source, insertProperty(source, parsed, toPropertyLines(key, value)), key, value);
}

interface ListProperty {
  name: string;
  /** Splits a single text into the items of the list. */
  splitText: (text: string) => readonly string[];
  isSame: (left: string, right: string) => boolean;
}

function addListItem(source: string, { name, splitText, isSame }: ListProperty, item: string): PropertyEdit {
  const parsed = parseProperties(source);
  if (parsed.status === "invalid") return parsed;
  if (parsed.status === "valid" && parsed.map?.flow) return { status: "unsupported" };
  const pair = findPair(parsed, name);
  if (parsed.status === "none" || !pair) return setProperty(source, name, [item]);
  const { value } = pair;
  if (isMap(value)) return { status: "unsupported" };
  const list = isSeq(value) ? (value.toJS(parsed.document) as unknown[]) : null;
  const single = isScalar(value) && value.value !== null ? value.value : null;
  const text = single === null ? "" : String(single);
  const parts = splitText(text);
  // A single value stays as it is. It can be a number, for example a year.
  const isUnchanged = parts.length === 1 && parts[0] === text;
  const current = list ?? (isUnchanged ? [single] : parts);
  if (current.some((existing) => isSame(String(existing), item))) return { status: "exists" };
  return setProperty(source, name, [...current, item]);
}

export const addTag = (source: string, tag: string): PropertyEdit =>
  addListItem(
    source,
    {
      name: TAGS_PROPERTY,
      splitText: splitTagsProperty,
      isSame: (left, right) => tagKey(normalizeTag(left)) === tagKey(normalizeTag(right)),
    },
    tag
  );

export const addAlias = (source: string, alias: string): PropertyEdit =>
  addListItem(
    source,
    {
      name: ALIASES_PROPERTY,
      splitText: (text) =>
        text
          .split(LIST_TEXT_SEPARATOR)
          .map((part) => part.trim())
          .filter(Boolean),
      isSame: (left, right) => left.trim() === right.trim(),
    },
    alias
  );

/** Checks the text of a new property name. A name with a line break or without characters is not possible. */
export function isValidPropertyName(name: string): boolean {
  const key = name.trim();
  if (!key || /[\r\n]/.test(key)) return false;
  const document = parseDocument(stringify({ [key]: null }, YAML_OPTIONS));
  return document.errors.length === 0;
}
