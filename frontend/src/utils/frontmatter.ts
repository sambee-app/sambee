export const FRONTMATTER_FENCE = "---";
export const FRONTMATTER_FENCE_LINE = /^---[ \t]*$/;
const CLOSED_FRONTMATTER = /^(---[ \t]*\r?\n)((?:[^\n]*\n)*?)---[ \t]*(?:\r?\n|$)/;

/** The YAML block of a document. The offsets refer to the complete text. */
export interface FrontmatterBlock {
  yaml: string;
  /** Start of the YAML text, after the first fence. */
  from: number;
  /** End of the YAML text, before the closing fence. */
  to: number;
  /** End of the block, after the closing fence. */
  end: number;
}

/** Without a closing fence, `---` on the first line is a horizontal rule and the rest is document text. */
export function findFrontmatter(source: string): FrontmatterBlock | null {
  const match = CLOSED_FRONTMATTER.exec(source);
  if (!match) return null;
  const from = (match[1] ?? "").length;
  const yaml = match[2] ?? "";
  return { yaml, from, to: from + yaml.length, end: match[0].length };
}

export function hasClosedFrontmatter(source: string): boolean {
  return CLOSED_FRONTMATTER.test(source);
}
