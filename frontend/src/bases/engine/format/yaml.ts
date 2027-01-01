import { type Alias, type Document, isAlias, isMap, isNode, isScalar, isSeq, LineCounter, type Node, parseDocument, visit } from "yaml";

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
export const MAX_YAML_ALIASES = 100;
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

/** Finds a reference to a list or map that contains this reference, for example in `&a [*a]`. */
function findCycle(document: Document): Alias | null {
  const anchors = new Map<string, Node>();
  let cycle: Alias | null = null;
  visit(document, {
    Node: (_key, node, parents) => {
      if (!isAlias(node)) {
        if (node.anchor) anchors.set(node.anchor, node);
        return undefined;
      }
      // An anchor can occur several times. The last one before the reference is valid.
      const target = anchors.get(node.source);
      if (!target || !parents.includes(target)) return undefined;
      cycle = node;
      return visit.BREAK;
    },
  });
  return cycle;
}

/**
 * Parses YAML, and refuses a value that contains itself. This is valid YAML, but code that goes through such a value never
 * ends. Throws {@link YamlSyntaxError}.
 */
export function parseYaml(text: string): { document: Document.Parsed; lineAt: (offset: number) => number } {
  const lines = new LineCounter();
  const document = parseDocument(text, { lineCounter: lines, prettyErrors: false });
  const lineAt = (offset: number) => lines.linePos(offset).line;
  const [error] = document.errors;
  if (error) throw new YamlSyntaxError(error.message, lineAt(error.pos[0]), error.code === DUPLICATE_KEY_CODE);
  const cycle = findCycle(document);
  if (cycle) throw new YamlSyntaxError(`The value of "${cycle.source}" contains itself.`, lineAt(cycle.range?.[0] ?? 0));
  return { document, lineAt };
}

/**
 * Reads YAML 1.2 with the core schema, as Obsidian does: `yes`, `n`, and dates are text. A file without content is `null`.
 * Obsidian uses the same package.
 */
export function readYaml(text: string): { value: unknown; lineOf: LineOf } {
  const { document, lineAt } = parseYaml(text);
  try {
    return { value: document.toJS({ maxAliasCount: MAX_YAML_ALIASES }), lineOf: (path) => lineAt(offsetOf(document, path)) };
  } catch (cause) {
    throw new YamlSyntaxError(cause instanceof Error ? cause.message : String(cause), 1);
  }
}
