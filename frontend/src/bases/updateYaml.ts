import { Document, isAlias, isCollection, isMap, isNode, isScalar, isSeq, type Pair, visit, type YAMLMap, type YAMLSeq } from "yaml";
import { parseYaml, readYaml, YamlSyntaxError } from "./engine/format/yaml";
import {
  applyTextChange,
  combineChanges,
  commentPositions,
  contentEnd,
  endOfLine,
  ItemTexts,
  isMissingValue,
  keyEnd,
  lineBreakOf,
  sameValue,
  splitByteOrderMark,
  startOfLine,
  type TextChange,
  toPropertyLines,
  toYaml,
  valueRange,
} from "./yamlText";

type YamlObject = Readonly<Record<string, unknown>>;

/** The layout of the YAML does not permit a change of single lines. The user must change the text. */
class UnsupportedLayout extends Error {}

const INDENT = "  ";
const COMMENT_START = "#";

const isObject = (value: unknown): value is YamlObject => typeof value === "object" && value !== null && !Array.isArray(value);
const isEmpty = (value: object): boolean => Object.keys(value).length === 0;
const indentLines = (lines: string, indent: string): string => lines.replace(/^(?=.)/gm, indent);

function expectFound<Value>(value: Value | null | undefined): Value {
  if (value === null || value === undefined) throw new UnsupportedLayout();
  return value;
}

/** The value on one line, for a place between brackets. */
function toFlowYaml(value: unknown): string {
  // In a list, text with a special character gets quotes.
  const document = new Document([value], { aliasDuplicateObjects: false });
  visit(document, {
    Collection: (_key, node) => {
      node.flow = true;
    },
  });
  return document.toString({ lineWidth: 0, flowCollectionPadding: false }).trim().slice(1, -1);
}

const startOfNextLine = (text: string, position: number): number => {
  const end = endOfLine(text, position);
  return end + (/^\r?\n/.exec(text.slice(end))?.[0].length ?? 0);
};

/** Comments below an entry belong to it if they have a larger indent. */
function includeComments(text: string, end: number, indent: number): number {
  let result = end;
  for (let start = startOfNextLine(text, end); start > result && start < text.length; start = startOfNextLine(text, start)) {
    const line = text.slice(start, endOfLine(text, start));
    const content = line.trimStart();
    if (content === "") continue;
    if (!content.startsWith(COMMENT_START) || line.length - content.length <= indent) break;
    result = start + line.length;
  }
  return result;
}

/** Collects the changes between the value in a YAML text and a new value. Parts without a difference keep their text. */
class YamlUpdate {
  readonly changes: TextChange[] = [];
  private readonly comments: readonly number[];

  constructor(private readonly text: string) {
    this.comments = commentPositions(text);
  }

  /** Returns false if the new value has another structure. Then its parent must write it. */
  update(node: unknown, known: unknown, value: unknown): boolean {
    if (isMap(node) && isObject(known) && isObject(value) && !isEmpty(known) && !isEmpty(value)) {
      if (node.flow) this.updateFlowMap(node, known, value);
      else this.updateMap(node, known, value);
      return true;
    }
    if (isSeq(node) && Array.isArray(known) && Array.isArray(value) && known.length > 0 && value.length > 0) {
      this.updateList(node, known, value);
      return true;
    }
    return false;
  }

  private replace(from: number, to: number, insert: string): void {
    this.changes.push({ from, to, insert });
  }

  /** For a part of the text that can contain comments. They would get lost. */
  private replaceWithoutComments(from: number, to: number, insert: string): void {
    if (this.comments.some((position) => position >= from && position < to)) throw new UnsupportedLayout();
    this.replace(from, to, insert);
  }

  private updateMap(map: YAMLMap, known: YamlObject, value: YamlObject): void {
    const { text } = this;
    const entries = map.items.map((pair) => {
      const range = expectFound(isScalar(pair.key) ? pair.key.range : null);
      return { pair, name: String((pair.key as { value: unknown }).value), start: range[0] };
    });
    const first = expectFound(entries[0]).start;
    const indent = first - startOfLine(text, first);
    /** New entries by the entry before them. */
    const added = new Map<string | null, string[]>();
    let last: string | null = null;
    for (const name of Object.keys(value)) {
      if (Object.hasOwn(known, name)) last = name;
      else added.set(last, [...(added.get(last) ?? []), indentLines(toPropertyLines(name, value[name]), " ".repeat(indent))]);
    }
    const before = added.get(null);
    if (before) this.replace(first, first, `${before.join("\n").trimStart()}\n${" ".repeat(indent)}`);

    for (const [index, { pair, name, start }] of entries.entries()) {
      const end = endOfLine(text, valueRange(text, pair.value)?.to ?? expectFound(keyEnd(text, pair)));
      if (!Object.hasOwn(value, name)) this.removeEntry(start, end, entries[index + 1]?.start);
      else if (!sameValue(known[name], value[name])) this.updateEntry(pair, " ".repeat(indent), known[name], value[name]);
      const after = added.get(name);
      if (!after) continue;
      const position = includeComments(text, end, indent);
      this.replace(position, position, `\n${after.join("\n")}`);
    }
  }

  private removeEntry(start: number, end: number, next: number | undefined): void {
    const line = startOfLine(this.text, start);
    if (this.text.slice(line, start).trim() === "") this.replace(line, startOfNextLine(this.text, end), "");
    // The first setting of a list item is on the line with the dash. The next setting takes its place.
    else this.replaceWithoutComments(start, expectFound(next), "");
  }

  private updateEntry(pair: Pair, indent: string, known: unknown, value: unknown): void {
    if (this.update(pair.value, known, value)) return;
    const { text } = this;
    const afterName = expectFound(keyEnd(text, pair));
    const nameLineEnd = endOfLine(text, afterName);
    const range = valueRange(text, pair.value);
    if (range && range.from > nameLineEnd) {
      // The old value is below its name.
      this.replaceWithoutComments(nameLineEnd, range.to, "");
      this.addValue(afterName, nameLineEnd, indent, value);
      return;
    }
    if (isCollection(pair.value)) this.replaceWithoutComments(afterName, range?.to ?? afterName, "");
    else this.replace(afterName, range?.to ?? afterName, "");
    this.addValue(afterName, endOfLine(text, range?.to ?? afterName), indent, value);
  }

  /** A comment behind the name stays there. */
  private addValue(afterName: number, lineEnd: number, indent: string, value: unknown): void {
    if (typeof value === "object" && value !== null && !isEmpty(value)) {
      this.replace(lineEnd, lineEnd, `\n${indentLines(toYaml(value), indent + INDENT)}`);
    } else {
      this.replace(afterName, afterName, value === null || value === undefined ? "" : ` ${toYaml(value)}`);
    }
  }

  private updateFlowMap(map: YAMLMap, known: YamlObject, value: YamlObject): void {
    const range = expectFound(map.range);
    const names = Object.keys(value);
    const pairs = new Map(map.items.map((pair) => [isScalar(pair.key) ? String(pair.key.value) : "", pair]));
    if (sameValue(names, Object.keys(known))) {
      for (const name of names)
        if (!sameValue(known[name], value[name])) this.updateFlowValue(pairs.get(name)?.value, known[name], value[name]);
      return;
    }
    const entries = names.map((name) => {
      const pair = pairs.get(name);
      const start = isScalar(pair?.key) && sameValue(known[name], value[name]) ? pair.key.range?.[0] : undefined;
      if (start === undefined) return toFlowYaml({ [name]: value[name] }).slice(1, -1);
      return this.text.slice(start, expectFound(contentEnd(this.text, pair?.value ?? pair?.key)));
    });
    this.replaceWithoutComments(range[0], range[1], `{ ${entries.join(", ")} }`);
  }

  private updateFlowValue(node: unknown, known: unknown, value: unknown): void {
    if (this.update(node, known, value)) return;
    const range = expectFound(isNode(node) && !isMissingValue(node) ? node.range : null);
    this.replaceWithoutComments(range[0], range[1], toFlowYaml(value));
  }

  private updateList(list: YAMLSeq, known: readonly unknown[], values: readonly unknown[]): void {
    const changed = known.flatMap((value, index) => (sameValue(value, values[index]) ? [] : [index]));
    const [index] = changed;
    const isSingleChange = known.length === values.length && changed.length === 1 && index !== undefined;
    if (isSingleChange && this.update(list.items[index], known[index], values[index])) return;
    if (list.flow) this.arrangeFlowList(list, known, values);
    else this.arrangeList(list, known, values);
  }

  private arrangeFlowList(list: YAMLSeq, known: readonly unknown[], values: readonly unknown[]): void {
    const range = expectFound(list.range);
    const items = list.items.map((item, index) => {
      const itemRange = expectFound(isNode(item) ? item.range : null);
      return { value: known[index], text: this.text.slice(itemRange[0], itemRange[1]) };
    });
    const texts = new ItemTexts(items);
    this.replaceWithoutComments(range[0], range[1], `[${values.map((value) => texts.take(value) ?? toFlowYaml(value)).join(", ")}]`);
  }

  private arrangeList(list: YAMLSeq, known: readonly unknown[], values: readonly unknown[]): void {
    const { text } = this;
    const starts = list.items.map((item) => {
      const position = expectFound(isNode(item) ? item.range : null)[0];
      const line = startOfLine(text, position);
      return { line, indent: expectFound(/^([ \t]*)-[ \t]/.exec(text.slice(line, position)))[1] ?? "" };
    });
    const { indent, line: firstLine } = expectFound(starts[0]);
    // Lines with a comment above an item belong to this item. But above the first one, they can also describe the list. So
    // they stay if this item goes away.
    let start = firstLine;
    while (start > 0 && values.some((value) => sameValue(value, known[0]))) {
      const line = startOfLine(text, start - 1);
      const content = text.slice(line, start);
      if (!content.startsWith(indent + COMMENT_START)) break;
      start = line;
    }
    const first = start;
    const items = list.items.map((item, index) => {
      const end = includeComments(text, endOfLine(text, expectFound(contentEnd(text, item))), indent.length);
      const lines = text.slice(start, end);
      start = startOfNextLine(text, end);
      return { value: known[index], text: lines, end };
    });
    const texts = new ItemTexts(items);
    const lines = values.map((value) => texts.take(value) ?? indentLines(toYaml([value]), indent));
    this.replace(first, expectFound(items.at(-1)).end, lines.join("\n"));
  }
}

/** An empty text, or a text with only comments. */
function appendValue(text: string, value: unknown): TextChange {
  const separator = text === "" || text.endsWith("\n") ? "" : "\n";
  return { from: text.length, to: text.length, insert: `${separator}${toYaml(value)}\n` };
}

/**
 * Changes a YAML text so that it contains `value`. All parts without a difference keep their text with its comments, its
 * quotes, and its layout. New settings go to their position in `value`.
 *
 * YAML permits many layouts. So this reads the result again, and returns `null` if it is not exactly `value`. Then a change
 * would damage another part of the text, for example through an anchor.
 */
export function updateYaml(original: string, value: unknown): string | null {
  const [mark, text] = splitByteOrderMark(original);
  const known = readYaml(text).value;
  if (sameValue(known, value)) return original;
  const { contents } = parseYaml(text).document;
  const update = new YamlUpdate(text);
  try {
    if (known === null || known === undefined) update.changes.push(appendValue(text, value));
    else if (isAlias(contents) || !update.update(contents, known, value)) return null;
    const changes = update.changes.sort((left, right) => left.from - right.from || left.to - right.to);
    const change = combineChanges(text, changes);
    const result = applyTextChange(text, { ...change, insert: change.insert.replace(/\r?\n/g, lineBreakOf(text)) });
    return sameValue(readYaml(result).value, value) ? mark + result : null;
  } catch (error) {
    if (error instanceof UnsupportedLayout || error instanceof YamlSyntaxError) return null;
    throw error;
  }
}
