/** Obsidian permits all characters in a tag, also emoji, but not spaces and most punctuation. */
const TAG_CHARACTERS = "[^\\u2000-\\u206F\\u2E00-\\u2E7F'!\"#$%&()*+,.:;<=>?@^`{|}~\\[\\]\\\\\\s]";
const COMPLETE_TAG = new RegExp(`^${TAG_CHARACTERS}+$`, "u");
const TAG_IN_TEXT = new RegExp(`(?<=^|\\s)#(${TAG_CHARACTERS}+)`, "gu");
const TAG_BEFORE_CURSOR = new RegExp(`(?:^|\\s)#(${TAG_CHARACTERS}+)$`, "u");
const TAG_LIST_SEPARATOR = /[,\s]+/;
export const TAG_SEPARATOR = "/";

export type InvalidTagReason = "empty" | "space" | "characters" | "numeric" | "empty-part";

/** Removes the `#` that users often type, because the YAML list contains tags without it. */
export function normalizeTag(text: string): string {
  return text.trim().replace(/^#+/, "");
}

const isNumeric = (tag: string): boolean => /^[\d/]+$/.test(tag);
const hasEmptyPart = (tag: string): boolean => tag.split(TAG_SEPARATOR).includes("");

export function validateTag(tag: string): InvalidTagReason | null {
  if (!tag) return "empty";
  if (/\s/.test(tag)) return "space";
  if (!COMPLETE_TAG.test(tag)) return "characters";
  if (hasEmptyPart(tag)) return "empty-part";
  return isNumeric(tag) ? "numeric" : null;
}

/** Tags are equal if they differ only in upper and lower case. */
export const tagKey = (tag: string): string => tag.normalize("NFC").toLowerCase();

/** Obsidian ignores empty parts: `#inbox/` is the tag `inbox`. */
function toKnownTag(text: string): string | null {
  const tag = text.split(TAG_SEPARATOR).filter(Boolean).join(TAG_SEPARATOR);
  return validateTag(tag) === null ? tag : null;
}

/** The tags in a piece of text without code, for example the text of a paragraph. */
export function findTagsInText(text: string): string[] {
  return Array.from(text.matchAll(TAG_IN_TEXT), (match) => toKnownTag(match[1] ?? "")).filter((tag) => tag !== null);
}

/** The text after `#` directly before the cursor, or `null` if the user does not type a tag. */
export function findTagBeforeCursor(textBeforeCursor: string): string | null {
  return TAG_BEFORE_CURSOR.exec(textBeforeCursor)?.[1] ?? null;
}

const splitTagText = (text: string): string[] => text.split(TAG_LIST_SEPARATOR).filter(Boolean);
const readTag = (text: string): string | null => toKnownTag(normalizeTag(text));

/** The tags of the `tags` property. A text can contain several tags. Invalid tags are not included. */
export function readTagsProperty(value: unknown): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? splitTagText(value) : [value];
  return items
    .filter((item) => typeof item === "string" || typeof item === "number")
    .map((item) => readTag(String(item)))
    .filter((tag) => tag !== null);
}

/** The parts of a text with several tags. An edit must keep all of them, so invalid tags are included without a change. */
export const splitTagsProperty = (text: string): string[] => splitTagText(text).map((part) => readTag(part) ?? part);
