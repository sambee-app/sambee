import { TAG_SEPARATOR, tagKey } from "./notes/tags";

export interface TagCount {
  /** The most frequent spelling. */
  tag: string;
  /** Number of notes with this tag or a tag below it. */
  count: number;
}

export interface TagSuggestion extends TagCount {
  /** The part of the tag that matches the entered text. */
  match: { from: number; to: number };
}

export const MAX_TAG_SUGGESTIONS = 100;
const WORD_START_BEFORE = new Set([TAG_SEPARATOR, "-", "_"]);

/** Collects the tags of many notes. Tags that differ only in upper and lower case are one tag. */
export class TagCounter {
  private readonly tags = new Map<string, { count: number; spellings: Map<string, number> }>();

  add(noteTags: readonly string[]): void {
    this.change(noteTags, 1);
  }

  remove(noteTags: readonly string[]): void {
    this.change(noteTags, -1);
  }

  /** The most used tags come first. */
  list(): TagCount[] {
    return Array.from(this.tags.values(), ({ count, spellings }) => ({
      count,
      tag: [...spellings].reduce((best, next) => (next[1] > best[1] || (next[1] === best[1] && next[0] < best[0]) ? next : best))[0],
    })).sort((left, right) => right.count - left.count || left.tag.localeCompare(right.tag));
  }

  private change(noteTags: readonly string[], difference: 1 | -1): void {
    // One note counts one time for a tag, also if it has several tags below it.
    const spellings = new Map<string, string>();
    for (const tag of noteTags) {
      const parts = tag.split(TAG_SEPARATOR);
      for (let length = 1; length <= parts.length; length += 1) {
        const parent = parts.slice(0, length).join(TAG_SEPARATOR);
        if (!spellings.has(tagKey(parent))) spellings.set(tagKey(parent), parent);
      }
    }
    for (const [key, spelling] of spellings) {
      const entry = this.tags.get(key) ?? { count: 0, spellings: new Map<string, number>() };
      entry.count += difference;
      const uses = (entry.spellings.get(spelling) ?? 0) + difference;
      if (uses > 0) entry.spellings.set(spelling, uses);
      else entry.spellings.delete(spelling);
      if (entry.count > 0 && entry.spellings.size > 0) this.tags.set(key, entry);
      else this.tags.delete(key);
    }
  }
}

/** The position of a match, in the order of the suggestions. */
const RANK = { exact: 0, start: 1, wordStart: 2, inside: 3 } as const;

function findMatch(tag: string, text: string): { rank: number; from: number } | null {
  const key = tag.toLowerCase();
  let position = key.indexOf(text);
  if (position < 0) return null;
  if (position === 0) return { rank: key.length === text.length ? RANK.exact : RANK.start, from: 0 };
  const first = position;
  for (; position >= 0; position = key.indexOf(text, position + 1)) {
    if (WORD_START_BEFORE.has(key[position - 1] ?? "")) return { rank: RANK.wordStart, from: position };
  }
  return { rank: RANK.inside, from: first };
}

/**
 * The tags that fit the entered text. Tags that start with the text come first, then tags with a part that starts with
 * it, then the others. `tags` must start with the most used tag, because each group keeps this order.
 */
export function suggestTags(tags: readonly TagCount[], text: string, exclude: readonly string[] = []): TagSuggestion[] {
  const search = text.toLowerCase();
  const excluded = new Set(exclude.map(tagKey));
  const groups: TagSuggestion[][] = [[], [], [], []];
  for (const entry of tags) {
    const match = findMatch(entry.tag, search);
    const group = match && groups[match.rank];
    if (!group || group.length >= MAX_TAG_SUGGESTIONS || excluded.has(tagKey(entry.tag))) continue;
    group.push({ ...entry, match: { from: match.from, to: match.from + search.length } });
  }
  return groups.flat().slice(0, MAX_TAG_SUGGESTIONS);
}

/** Uses the known spelling of the tag, or of the tags above it: `Design/new` becomes `design/new`. */
export function toKnownSpelling(tags: readonly TagCount[], tag: string): string {
  const spellings = new Map(tags.map((entry) => [tagKey(entry.tag), entry.tag]));
  const parts = tag.split(TAG_SEPARATOR);
  for (let length = parts.length; length > 0; length -= 1) {
    const known = spellings.get(tagKey(parts.slice(0, length).join(TAG_SEPARATOR)));
    if (known) return [known, ...parts.slice(length)].join(TAG_SEPARATOR);
  }
  return tag;
}

export const isKnownTag = (tags: readonly TagCount[], tag: string): boolean => tags.some((entry) => tagKey(entry.tag) === tagKey(tag));
