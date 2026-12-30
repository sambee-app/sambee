import {
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
  pickedCompletion,
} from "@codemirror/autocomplete";
import { syntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { FileSuggestion } from "../../bases/noteFiles";
import { noteTags, readProperties, TAGS_PROPERTY } from "../../bases/notes/properties";
import { findTagBeforeCursor, tagKey } from "../../bases/notes/tags";
import { suggestTags, type TagCount } from "../../bases/tagSuggestions";
import { isInFrontmatter } from "../../utils/codeMirrorFrontmatter";
import { findFrontmatter } from "../../utils/frontmatter";

/** What the vault of the open note knows. The editor asks for it while the user types. */
export interface NoteSuggestions {
  getTags: () => readonly TagCount[];
  describeCount: (count: number) => string;
  suggestFiles: (text: string) => Promise<readonly FileSuggestion[]>;
}

const PLAIN_TEXT_ONLY = /Heading|Code|Link|URL|Image|HTML|Comment/;
const CODE = /Code/;
const LINK_BEFORE_CURSOR = /!?\[\[([^[\]|#]*)$/;
const LINK_END = "]]";
const TAGS_LINE = new RegExp(`^${TAGS_PROPERTY}[ \\t]*:(.*)$`, "i");
const LIST_ITEM = /^[ \t]*-[ \t]+(.*)$/;
const PROPERTY_TAG = /[^\s,[\]"'#]+$/;

function isInside(context: CompletionContext, nodeNames: RegExp): boolean {
  let node: SyntaxNode | null = syntaxTree(context.state).resolveInner(context.pos, -1);
  for (; node; node = node.parent) if (nodeNames.test(node.name)) return true;
  return false;
}

function textBeforeCursor({ state, pos }: CompletionContext): string {
  return state.sliceDoc(state.doc.lineAt(pos).from, pos);
}

/** The entered part of a value in the `tags` property, or `null` if the cursor is somewhere else. */
function findPropertyTag(context: CompletionContext): string | null {
  const { state, pos } = context;
  if (!isInFrontmatter(state, pos)) return null;
  const text = textBeforeCursor(context);
  let value = TAGS_LINE.exec(text)?.[1];
  const item = LIST_ITEM.exec(text)?.[1];
  if (value === undefined && item !== undefined) {
    // The property name is above all items of its list.
    let line = state.doc.lineAt(pos).number - 1;
    while (line > 1 && LIST_ITEM.test(state.doc.line(line).text)) line -= 1;
    if (TAGS_LINE.test(state.doc.line(line).text)) value = item;
  }
  return value === undefined ? null : (PROPERTY_TAG.exec(value)?.[0] ?? null);
}

function findEnteredTag(context: CompletionContext): string | null {
  const inProperty = findPropertyTag(context);
  if (inProperty !== null) return inProperty;
  const entered = findTagBeforeCursor(textBeforeCursor(context));
  return entered === null || isInFrontmatter(context.state, context.pos) || isInside(context, PLAIN_TEXT_ONLY) ? null : entered;
}

function findEnteredLink(context: CompletionContext): string | null {
  const entered = LINK_BEFORE_CURSOR.exec(textBeforeCursor(context))?.[1];
  return entered === undefined || isInside(context, CODE) ? null : entered;
}

/** The snippets of the editor must not mix with tags or files. */
export const isNoteCompletionContext = (context: CompletionContext): boolean =>
  findEnteredTag(context) !== null || findEnteredLink(context) !== null;

const createTagSource =
  ({ getTags, describeCount }: NoteSuggestions): CompletionSource =>
  (context) => {
    const entered = findEnteredTag(context);
    if (entered === null) return null;
    const known = getTags();
    if (known.length === 0) return null;
    // Only the YAML block is necessary to find the tags of the note.
    const block = findFrontmatter(context.state.doc.toString());
    const properties = block ? noteTags(readProperties(context.state.sliceDoc(0, block.end))) : [];
    const suggestions = suggestTags(
      known,
      entered,
      properties.filter((tag) => tagKey(tag) !== tagKey(entered))
    );
    if (suggestions.length === 0) return null;
    const matches = new Map<Completion, readonly number[]>();
    const options = suggestions.map(({ tag, count, match }) => {
      const option: Completion = { label: tag, detail: describeCount(count) };
      matches.set(option, [match.from, match.to]);
      return option;
    });
    return { from: context.pos - entered.length, options, filter: false, getMatch: (option) => matches.get(option) ?? [] };
  };

function insertLink(link: string) {
  return (view: EditorView, completion: Completion, from: number, to: number) => {
    // The editor often already added the closing brackets.
    const closed = view.state.sliceDoc(to, to + LINK_END.length) === LINK_END;
    view.dispatch({
      changes: { from, to: closed ? to + LINK_END.length : to, insert: `${link}${LINK_END}` },
      selection: { anchor: from + link.length + LINK_END.length },
      annotations: pickedCompletion.of(completion),
      userEvent: "input.complete",
    });
  };
}

const createLinkSource =
  ({ suggestFiles }: NoteSuggestions): CompletionSource =>
  async (context): Promise<CompletionResult | null> => {
    const entered = findEnteredLink(context);
    if (entered === null) return null;
    const files = await suggestFiles(entered.trim());
    if (context.aborted || files.length === 0) return null;
    return {
      from: context.pos - entered.length,
      options: files.map(({ link, name, folder }) => ({ label: link, displayLabel: name, detail: folder, apply: insertLink(link) })),
      filter: false,
    };
  };

/** Suggests tags after `#` and in the `tags` property, and files after `[[`. */
export function buildNoteCompletions(suggestions: NoteSuggestions): Extension {
  const sources = [createTagSource(suggestions), createLinkSource(suggestions)].map((autocomplete) => ({ autocomplete }));
  return EditorState.languageData.of(() => sources);
}
