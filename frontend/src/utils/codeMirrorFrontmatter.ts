import { Language, LanguageSupport } from "@codemirror/language";
import { type Input, Parser, type PartialParse, type TreeFragment } from "@lezer/common";
import { tags } from "@lezer/highlight";
import type { MarkdownConfig } from "@lezer/markdown";
import { createMarkdownSupport } from "./codeMirrorHighlighting";
import { FRONTMATTER_FENCE, FRONTMATTER_FENCE_LINE, hasClosedFrontmatter } from "./frontmatter";

const FRONTMATTER_NODE = "Frontmatter";
const FRONTMATTER_MARK_NODE = "FrontmatterMark";

const frontmatterBlock: MarkdownConfig = {
  defineNodes: [
    { name: FRONTMATTER_NODE, block: true },
    { name: FRONTMATTER_MARK_NODE, style: tags.meta },
  ],
  parseBlock: [
    {
      name: FRONTMATTER_NODE,
      before: "HorizontalRule",
      parse(context, line) {
        if (context.lineStart !== 0 || !FRONTMATTER_FENCE_LINE.test(line.text)) return false;
        const marks = [context.elt(FRONTMATTER_MARK_NODE, 0, line.text.length)];
        while (context.nextLine()) {
          if (!FRONTMATTER_FENCE_LINE.test(line.text)) continue;
          marks.push(context.elt(FRONTMATTER_MARK_NODE, context.lineStart, context.lineStart + line.text.length));
          context.nextLine();
          break;
        }
        context.addElement(context.elt(FRONTMATTER_NODE, 0, context.prevLineEnd(), marks));
        return true;
      },
    },
  ],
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

/**
 * Markdown support for the editor that keeps YAML frontmatter opaque. Without it, the editor reads
 * tables and lists inside property values and its table extension rewrites them.
 */
export function createFrontmatterMarkdownSupport(): LanguageSupport {
  const documentSupport = createMarkdownSupport();
  const { language } = documentSupport;
  const frontmatterParser = createMarkdownSupport(undefined, [frontmatterBlock]).language.parser;
  return new LanguageSupport(
    new Language(language.data, new FrontmatterAwareParser(language.parser, frontmatterParser), [], language.name),
    documentSupport.support
  );
}
