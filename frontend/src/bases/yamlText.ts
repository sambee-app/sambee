import { isCollection, isNode, isPair, isScalar, type Pair, Parser, stringify } from "yaml";

/**
 * Positions and changes in the text of YAML. A change of single lines keeps comments, quotes, and the order of the rest. To
 * write the complete document again would lose them.
 */

/** Replaces the text between two offsets of the original document. */
export interface TextChange {
  from: number;
  to: number;
  insert: string;
}

/** Without references, because two parts of a value can be the same object. */
const YAML_OPTIONS = { lineWidth: 0, nullStr: "", aliasDuplicateObjects: false } as const;

/** Also compares the order of the settings, because the order of formulas and views has a meaning for the user. */
export const sameValue = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

export const applyTextChange = (source: string, { from, to, insert }: TextChange): string =>
  source.slice(0, from) + insert + source.slice(to);

const BYTE_ORDER_MARK = "\uFEFF";

/** The byte order mark is not a part of the first line. Without this, it would count as its indent. */
export function splitByteOrderMark(text: string): [mark: string, rest: string] {
  const mark = text.startsWith(BYTE_ORDER_MARK) ? BYTE_ORDER_MARK : "";
  return [mark, text.slice(mark.length)];
}

/** The text of a value, without a line break at its end. */
export const toYaml = (value: unknown): string => stringify(value, YAML_OPTIONS).trimEnd();

/** The lines of one property or setting. An empty value has no space behind the colon. */
export const toPropertyLines = (name: string, value: unknown): string => toYaml({ [name]: value }).replace(/[ \t]+$/gm, "");

export const lineBreakOf = (text: string): string => (text.includes("\r\n") ? "\r\n" : "\n");

export const endOfLine = (text: string, position: number): number => {
  const lineBreak = /\r?\n/.exec(text.slice(position));
  return lineBreak ? position + lineBreak.index : text.length;
};

export function startOfLine(text: string, position: number): number {
  return text.lastIndexOf("\n", position - 1) + 1;
}

/** The position behind the colon. */
export function keyEnd(yaml: string, pair: Pair): number | null {
  const range = isScalar(pair.key) ? pair.key.range : null;
  if (!range) return null;
  const colon = yaml.indexOf(":", range[1]);
  return colon < 0 ? null : colon + 1;
}

/** The end of the last character of a value, without a comment and without the line break of a block text. */
export function contentEnd(yaml: string, node: unknown): number | null {
  if (!isNode(node) || !node.range) return null;
  const last = isCollection(node) && !node.flow ? node.items.at(-1) : undefined;
  if (last !== undefined) return isPair(last) ? contentEnd(yaml, last.value ?? last.key) : contentEnd(yaml, last);
  let end = node.range[1];
  while (end > node.range[0] && /[\r\n]/.test(yaml.charAt(end - 1))) end -= 1;
  return end;
}

/** There is only the name, or a list item without text. */
export const isMissingValue = (value: unknown): boolean => isScalar(value) && value.value === null && !value.source;

/** The position of the text of a value, or `null` if there is only the name of the property. */
export function valueRange(yaml: string, value: unknown): { from: number; to: number } | null {
  if (!isNode(value) || !value.range || isMissingValue(value)) return null;
  const end = contentEnd(yaml, value);
  if (end === null) return null;
  // A comment behind the last item of a list belongs to this item.
  return { from: value.range[0], to: isCollection(value) && !value.flow ? endOfLine(yaml, end) : end };
}

/** The positions of all comments. A `#` in a quoted text is not a comment, so only the parser can find them. */
export function commentPositions(yaml: string): number[] {
  const positions: number[] = [];
  const collect = (token: unknown): void => {
    if (typeof token !== "object" || token === null) return;
    if ("type" in token && token.type === "comment" && "offset" in token) positions.push(Number(token.offset));
    for (const part of Object.values(token)) collect(part);
  };
  for (const token of new Parser().parse(yaml)) collect(token);
  return positions;
}

/** One change for several parts of the text. `changes` are in the order of the text. */
export function combineChanges(source: string, changes: readonly TextChange[]): TextChange {
  const from = changes[0]?.from ?? 0;
  let to = from;
  let insert = "";
  for (const change of changes) {
    insert += source.slice(to, change.from) + change.insert;
    to = change.to;
  }
  return { from, to, insert };
}

/** Uses the original text of each item that stays, for example with its quotes and its comment. */
export class ItemTexts {
  private readonly items: { value: string; text: string }[];

  constructor(items: readonly { value: unknown; text: string }[]) {
    this.items = items.map(({ value, text }) => ({ value: JSON.stringify(value), text }));
  }

  take(value: unknown): string | null {
    const index = this.items.findIndex((item) => item.value === JSON.stringify(value));
    return index < 0 ? null : (this.items.splice(index, 1)[0]?.text ?? null);
  }
}
