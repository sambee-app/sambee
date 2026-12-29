import type { Root } from "mdast";
import remarkFrontmatter from "remark-frontmatter";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { type Plugin, unified } from "unified";
import { hasClosedFrontmatter } from "./frontmatter";

const documentParser = unified().use(remarkParse).use(remarkGfm).freeze();
const frontmatterParser = unified().use(remarkParse).use(remarkGfm).use(remarkFrontmatter).freeze();

/**
 * The Markdown syntax of Sambee, for every place that parses Markdown. All parsers must agree on what
 * is a list or a table, because offsets from one parse are used to change the source text. YAML
 * frontmatter is one opaque node, so document rules never apply to property values.
 *
 * remark-frontmatter is only active for closed frontmatter. For an unclosed `---` on the first line,
 * it gives up at the end of the file, and then lists and quotes in the document are lost.
 */
export const remarkMarkdownSyntax: Plugin<[], string, Root> = function () {
  this.parser = (source, file) => (hasClosedFrontmatter(source) ? frontmatterParser : documentParser).parse(file);
};
