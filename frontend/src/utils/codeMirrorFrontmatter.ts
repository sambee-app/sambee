import { yamlLanguage } from "@codemirror/lang-yaml";
import { Language, LanguageSupport, syntaxTree } from "@codemirror/language";
import { type EditorState, Prec, type StateCommand } from "@codemirror/state";
import { keymap } from "@codemirror/view";
import { type Input, Parser, type PartialParse, parseMixed, type SyntaxNode, type TreeFragment } from "@lezer/common";
import { tags } from "@lezer/highlight";
import type { MarkdownConfig } from "@lezer/markdown";
import { createMarkdownSupport } from "./codeMirrorHighlighting";
import { FRONTMATTER_FENCE, FRONTMATTER_FENCE_LINE, hasClosedFrontmatter } from "./frontmatter";

const FRONTMATTER_NODE = "Frontmatter";
const FRONTMATTER_CONTENT_NODE = "FrontmatterContent";
const FRONTMATTER_MARK_NODE = "FrontmatterMark";

const frontmatterBlock: MarkdownConfig = {
  defineNodes: [
    { name: FRONTMATTER_NODE, block: true },
    { name: FRONTMATTER_CONTENT_NODE, block: true },
    { name: FRONTMATTER_MARK_NODE, style: tags.meta },
  ],
  parseBlock: [
    {
      name: FRONTMATTER_NODE,
      before: "HorizontalRule",
      parse(context, line) {
        if (context.lineStart !== 0 || !FRONTMATTER_FENCE_LINE.test(line.text)) return false;
        const children = [context.elt(FRONTMATTER_MARK_NODE, 0, line.text.length)];
        const contentStart = line.text.length + 1;
        while (context.nextLine()) {
          if (!FRONTMATTER_FENCE_LINE.test(line.text)) continue;
          if (context.lineStart > contentStart) children.push(context.elt(FRONTMATTER_CONTENT_NODE, contentStart, context.lineStart));
          children.push(context.elt(FRONTMATTER_MARK_NODE, context.lineStart, context.lineStart + line.text.length));
          context.nextLine();
          break;
        }
        context.addElement(context.elt(FRONTMATTER_NODE, 0, context.prevLineEnd(), children));
        return true;
      },
    },
  ],
  wrap: parseMixed((node) => (node.name === FRONTMATTER_CONTENT_NODE ? { parser: yamlLanguage.parser } : null)),
};

function startsWithFrontmatter(input: Input): boolean {
  return input.read(0, FRONTMATTER_FENCE.length) === FRONTMATTER_FENCE && hasClosedFrontmatter(input.read(0, input.length));
}

/**
 * Selects the frontmatter syntax only if the block is closed, as remark does. A block parser cannot
 * look ahead for the closing fence, and an unclosed `---` is a horizontal rule.
 */
class FrontmatterAwareParser extends Parser {
  constructor(
    private readonly documentParser: Parser,
    private readonly frontmatterParser: Parser
  ) {
    super();
  }

  createParse(input: Input, fragments: readonly TreeFragment[], ranges: readonly { from: number; to: number }[]): PartialParse {
    const closed = startsWithFrontmatter(input);
    const previouslyClosed = fragments[0]?.tree.topNode.firstChild?.name === FRONTMATTER_NODE;
    // The two grammars must not reuse nodes from each other.
    const reusableFragments = closed === previouslyClosed ? fragments : [];
    return (closed ? this.frontmatterParser : this.documentParser).startParse(input, reusableFragments, ranges);
  }
}

/** True between the two fences of the YAML block, where the text is not Markdown. */
export function isInFrontmatter(state: EditorState, position: number): boolean {
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(position, -1);
  while (node && node.name !== FRONTMATTER_NODE) node = node.parent;
  return node !== null && position > state.doc.line(1).to;
}

const YAML_LIST_ITEM = /^([ \t]*- +)(.*)$/;

/** Continues a YAML list, or ends it after an empty item, as the Markdown editor does for its lists. */
export const continueYamlList: StateCommand = ({ state, dispatch }) => {
  const { main } = state.selection;
  if (state.readOnly || !main.empty || state.selection.ranges.length > 1 || !isInFrontmatter(state, main.head)) return false;
  const line = state.doc.lineAt(main.head);
  const [, marker = "", text = ""] = YAML_LIST_ITEM.exec(line.text) ?? [];
  if (!marker || main.head < line.from + marker.length) return false;
  const change = text.trim() ? { from: main.head, insert: `${state.lineBreak}${marker}` } : { from: line.from, to: line.to, insert: "" };
  dispatch(
    state.update({
      changes: change,
      selection: { anchor: text.trim() ? main.head + state.lineBreak.length + marker.length : line.from },
      scrollIntoView: true,
      userEvent: "input",
    })
  );
  return true;
};

/**
 * Markdown support for the editor that reads YAML frontmatter as YAML. Without it, the editor reads
 * tables and lists inside property values and its table extension rewrites them.
 */
export function createFrontmatterMarkdownSupport(): LanguageSupport {
  const documentSupport = createMarkdownSupport();
  const { language } = documentSupport;
  const frontmatterParser = createMarkdownSupport(undefined, [frontmatterBlock]).language.parser;
  return new LanguageSupport(
    new Language(language.data, new FrontmatterAwareParser(language.parser, frontmatterParser), [], language.name),
    [Prec.high(keymap.of([{ key: "Enter", run: continueYamlList }])), documentSupport.support]
  );
}
