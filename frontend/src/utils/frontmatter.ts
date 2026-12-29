export const FRONTMATTER_FENCE = "---";
export const FRONTMATTER_FENCE_LINE = /^---[ \t]*$/;
const CLOSED_FRONTMATTER = /^---[ \t]*\r?\n(?:[^\n]*\n)*?---[ \t]*(?:\r?\n|$)/;

/** Without a closing fence, `---` on the first line is a horizontal rule and the rest is document text. */
export function hasClosedFrontmatter(source: string): boolean {
  return CLOSED_FRONTMATTER.test(source);
}
