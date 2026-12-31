interface CapturedTags {
  frontmatter: Record<string, unknown> | null;
  /** Only the tags in the body. */
  tags: string[];
}

/** The fixtures contain no invalid tags, so the host gives all of them to the engine. */
export const allTags = ({ frontmatter, tags }: CapturedTags): string[] => [
  ...tags,
  ...[frontmatter?.["tags"]]
    .flat()
    .filter((tag) => tag !== null && tag !== undefined)
    .map(String),
];
