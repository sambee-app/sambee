import { type Document, isMap, isScalar, LineCounter, type Pair, parseDocument, type YAMLMap } from "yaml";
import { type FrontmatterBlock, findFrontmatter } from "../../utils/frontmatter";
import type { CellValue } from "../values";
import { readTagsProperty } from "./tags";

export const TAGS_PROPERTY = "tags";
export const ALIASES_PROPERTY = "aliases";
/** The number of alias references that `yaml` resolves. It protects against a file that expands without limit. */
const MAX_YAML_ALIASES = 100;
const FRONTMATTER_FIRST_LINE = 2;
const DUPLICATE_KEY_CODE = "DUPLICATE_KEY";
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME_PATTERN = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?$/;
const WIKI_LINK_ONLY = /^\[\[[^[\]]+\]\]$/;

export type InvalidPropertiesReason = "syntax" | "duplicate" | "not-properties";

export interface InvalidProperties {
  status: "invalid";
  reason: InvalidPropertiesReason;
  /** Line in the document, starting with 1. */
  line: number;
}

export interface NoteProperty {
  name: string;
  value: unknown;
}

export type NoteProperties = { status: "none" } | { status: "valid"; entries: readonly NoteProperty[] } | InvalidProperties;

/** The YAML block as a tree with source positions, for changes to single lines. */
export type ParsedProperties =
  { status: "none" } | { status: "valid"; block: FrontmatterBlock; document: Document; map: YAMLMap | null } | InvalidProperties;

/** Obsidian ignores upper and lower case in property names. If a note has several such names, it shows the first one. */
export const isSamePropertyName = (left: string, right: string): boolean =>
  left === right || left.trim().toLowerCase() === right.trim().toLowerCase();

export const propertyPairName = (pair: Pair): string => (isScalar(pair.key) ? String(pair.key.value ?? "") : String(pair.key));

export function parseProperties(source: string): ParsedProperties {
  const block = findFrontmatter(source);
  if (!block) return { status: "none" };
  const lines = new LineCounter();
  const document = parseDocument(block.yaml, { lineCounter: lines, prettyErrors: false });
  const [error] = document.errors;
  if (error) {
    const line = lines.linePos(error.pos[0]).line + FRONTMATTER_FIRST_LINE - 1;
    return { status: "invalid", reason: error.code === DUPLICATE_KEY_CODE ? "duplicate" : "syntax", line };
  }
  const { contents } = document;
  if (contents === null || (isScalar(contents) && contents.value === null)) return { status: "valid", block, document, map: null };
  if (!isMap(contents)) return { status: "invalid", reason: "not-properties", line: FRONTMATTER_FIRST_LINE };
  return { status: "valid", block, document, map: contents };
}

export function readProperties(source: string): NoteProperties {
  const parsed = parseProperties(source);
  if (parsed.status !== "valid") return parsed;
  if (!parsed.map) return { status: "valid", entries: [] };
  try {
    const { document } = parsed;
    const entries = parsed.map.items.map((pair) => ({
      name: propertyPairName(pair),
      value:
        pair.value !== null && typeof pair.value === "object" && "toJS" in pair.value
          ? (pair.value.toJS as (document: Document, options: object) => unknown)(document, { maxAliasCount: MAX_YAML_ALIASES })
          : pair.value,
    }));
    return { status: "valid", entries };
  } catch {
    // The parser accepts references without a target, or too many of them. The conversion does not.
    return { status: "invalid", reason: "syntax", line: FRONTMATTER_FIRST_LINE };
  }
}

export function findProperty(properties: NoteProperties, name: string): unknown {
  return properties.status === "valid" ? properties.entries.find((entry) => isSamePropertyName(entry.name, name))?.value : undefined;
}

export const noteTags = (properties: NoteProperties): string[] => readTagsProperty(findProperty(properties, TAGS_PROPERTY));

const isSimpleValue = (value: unknown): value is string | number | boolean | null =>
  value === null || ["string", "number", "boolean"].includes(typeof value);

/** The typed value for display. Nested values are shown as JSON, because users cannot change them in a table. */
export function toCellValue(name: string, value: unknown): CellValue {
  if (value === null || value === undefined || value === "") return null;
  if (isSamePropertyName(name, TAGS_PROPERTY)) {
    const items = readTagsProperty(value);
    if (items.length > 0) return { type: "tags", items };
    // A text without a valid tag must stay visible, so that the user can correct it.
    if (typeof value !== "string") return null;
  }
  if (typeof value === "number") return { type: "number", value };
  if (typeof value === "boolean") return { type: "checkbox", value };
  if (Array.isArray(value)) {
    const items = value.filter((item) => item !== null).map((item) => (isSimpleValue(item) ? String(item) : JSON.stringify(item)));
    return items.length > 0 ? { type: "list", items } : null;
  }
  if (typeof value !== "string") return { type: "text", value: JSON.stringify(value) };
  if (DATE_PATTERN.test(value)) return { type: "date", value };
  const datetime = DATETIME_PATTERN.exec(value);
  if (datetime) return { type: "datetime", value: `${datetime[1]}T${datetime[2]}` };
  if (WIKI_LINK_ONLY.test(value)) {
    const [target = "", alias] = value.slice(2, -2).split("|");
    return { type: "link", text: alias ?? target, target };
  }
  return { type: "text", value };
}
