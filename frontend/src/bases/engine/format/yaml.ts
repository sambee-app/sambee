import { type Document, isMap, isNode, isScalar, isSeq, LineCounter, parseDocument } from "yaml";

/** The text is not valid YAML. */
export class YamlSyntaxError extends Error {
  constructor(
    message: string,
    /** Line in the file, starting with 1. */
    readonly line: number,
    /** A map contains the same key two times. */
    readonly duplicate = false
  ) {
    super(message);
    this.name = "YamlSyntaxError";
  }
}

export type YamlPath = readonly (string | number)[];
/** The line of a value, or of its nearest parent if there is no such value. */
export type LineOf = (path: YamlPath) => number;

/** The number of alias references that `yaml` resolves. It protects against a file that expands without limit. */
const MAX_YAML_ALIASES = 100;
const DUPLICATE_KEY_CODE = "DUPLICATE_KEY";

function offsetOf(document: Document, path: YamlPath): number {
  let node: unknown = document.contents;
  let offset = isNode(node) && node.range ? node.range[0] : 0;
  for (const part of path) {
    if (isMap(node)) {
      const pair = node.items.find(({ key }) => isScalar(key) && String(key.value) === String(part));
      // The line of the name is more useful than the line where the value starts.
      if (isScalar(pair?.key) && pair.key.range) offset = pair.key.range[0];
      node = pair?.value;
    } else if (isSeq(node)) {
      node = node.items[Number(part)];
      if (isNode(node) && node.range) offset = node.range[0];
    }
  }
  return offset;
}

/**
 * Reads YAML 1.2 with the core schema, as Obsidian does: `yes`, `n`, and dates are text. A file without content is `null`.
 * Obsidian uses the same package.
 */
export function readYaml(text: string): { value: unknown; lineOf: LineOf } {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const [error] = document.errors;
  if (error) throw new YamlSyntaxError(error.message, lines.linePos(error.pos[0]).line, error.code === DUPLICATE_KEY_CODE);
  try {
    return {
      value: document.toJS({ maxAliasCount: MAX_YAML_ALIASES }),
      lineOf: (path) => lines.linePos(offsetOf(document, path)).line,
    };
  } catch (cause) {
    throw new YamlSyntaxError(cause instanceof Error ? cause.message : String(cause), 1);
  }
}
