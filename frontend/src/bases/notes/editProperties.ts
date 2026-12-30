import { isMap, isScalar, isSeq, type Pair, parseDocument, stringify, type YAMLSeq } from "yaml";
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

/** The change in the YAML text that adds an item to a list with at least the opening bracket or one item. */
function appendToList(yaml: string, list: YAMLSeq, item: string): TextChange | null {
  const last = list.items.at(-1);
  const lastRange = last !== null && typeof last === "object" && "range" in last ? (last.range as [number, number, number] | null) : null;
  if (list.flow) {
    if (!list.range) return null;
    const from = lastRange ? lastRange[1] : list.range[0] + 1;
    // A block of plain text permits characters that are special between brackets.
    const flowItem = /[[\]{},]/.test(item) && !/^["']/.test(item) ? JSON.stringify(item) : item;
    return { from, to: from, insert: lastRange ? `, ${flowItem}` : flowItem };
  }
  if (!lastRange) return null;
  const lineStart = startOfLine(yaml, lastRange[0]);
  const indent = /^[ \t]*/.exec(yaml.slice(lineStart))?.[0] ?? "";
  const from = endOfLine(yaml, lastRange[1]);
  return { from, to: from, insert: `${lineBreakOf(yaml)}${indent}- ${item}` };
}

function keyEnd(yaml: string, pair: Pair): number | null {
  const range = isScalar(pair.key) ? pair.key.range : null;
  if (!range) return null;
  const colon = yaml.indexOf(":", range[1]);
  return colon < 0 ? null : colon + 1;
}

/** The change that turns a missing or single value into a list and adds an item. `parts` are the items of a text. */
function convertToList(yaml: string, pair: Pair, item: string, parts: readonly string[] | null): TextChange | null {
  const afterKey = keyEnd(yaml, pair);
  if (afterKey === null) return null;
  const lineBreak = lineBreakOf(yaml);
  const listItem = (text: string) => `${lineBreak}${LIST_INDENT}- ${text}`;
  const { value } = pair;
  if (value === null || (isScalar(value) && value.value === null)) {
    const source = isScalar(value) ? (value.source ?? "") : "";
    // Keep a comment behind the key. An explicit `null` or `~` must go away.
    const from = source ? afterKey : endOfLine(yaml, afterKey);
    const to = source && isScalar(value) && value.range ? endOfLine(yaml, value.range[1]) : from;
    return { from, to, insert: listItem(item) };
  }
  if (!isScalar(value) || !value.range) return null;
  const [start, end] = value.range;
  // Keep the original text of a single value, for example its quotes.
  const existing = parts?.map(toYaml) ?? [yaml.slice(start, end)];
  const lineEnd = endOfLine(yaml, end);
  const rest = yaml.slice(end, lineEnd);
  // A comment describes the property, so it stays behind the key.
  const comment = /^[ \t]+#/.test(rest) ? rest : "";
  return { from: afterKey, to: comment ? lineEnd : end, insert: comment + [...existing, item].map(listItem).join("") };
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
  const value = properties.status === "valid" ? properties.entries.find((entry) => isSamePropertyName(entry.name, name))?.value : undefined;
  const correct =
    JSON.stringify(value ?? null) === JSON.stringify(expected) && otherProperties(result, name) === otherProperties(source, name);
  return correct ? { status: "changed", change } : { status: "unsupported" };
}

function findPair(parsed: ParsedProperties, name: string): Pair | undefined {
  return parsed.status === "valid" ? parsed.map?.items.find((pair) => isSamePropertyName(propertyPairName(pair), name)) : undefined;
}

export function addProperty(source: string, name: string, value: NewPropertyValue): PropertyEdit {
  const parsed = parseProperties(source);
  if (parsed.status === "invalid") return parsed;
  const key = name.trim();
  if (findPair(parsed, key)) return { status: "exists" };
  if (parsed.status === "valid" && parsed.map?.flow) return { status: "unsupported" };
  const lines = stringify({ [key]: value }, YAML_OPTIONS)
    .replace(/[ \t]+$/gm, "")
    .trimEnd();
  return verifyEdit(source, insertProperty(source, parsed, lines), key, value);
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
  if (parsed.status === "none" || !pair) {
    return verifyEdit(source, insertProperty(source, parsed, stringify({ [name]: [item] }, YAML_OPTIONS).trimEnd()), name, [item]);
  }
  const { block, document } = parsed;
  const { value } = pair;
  if (isMap(value)) return { status: "unsupported" };
  const list = isSeq(value) ? (value.toJS(document) as unknown[]) : null;
  const single = isScalar(value) && value.value !== null ? value.value : null;
  const text = single === null ? "" : String(single);
  const parts = splitText(text);
  // A single value stays as it is. It can be a number, for example a year.
  const isUnchanged = parts.length === 1 && parts[0] === text;
  const current = list ?? (isUnchanged ? [single] : parts);
  if (current.some((existing) => isSame(String(existing), item))) return { status: "exists" };
  const yamlItem = toYaml(item);
  const change = isSeq(value)
    ? appendToList(block.yaml, value, yamlItem)
    : convertToList(block.yaml, pair, yamlItem, isUnchanged ? null : parts);
  if (!change) return { status: "unsupported" };
  return verifyEdit(source, { ...change, from: change.from + block.from, to: change.to + block.from }, name, [...current, item]);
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
