import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it } from "vitest";
import { continueYamlList, createFrontmatterMarkdownSupport, isInFrontmatter } from "../codeMirrorFrontmatter";

function createState(text: string, cursor = text.indexOf("|")): EditorState {
  const doc = text.replace("|", "");
  const state = EditorState.create({ doc, selection: { anchor: Math.max(cursor, 0) }, extensions: createFrontmatterMarkdownSupport() });
  ensureSyntaxTree(state, doc.length);
  return state;
}

function pressEnter(text: string): string | null {
  const state = createState(text);
  let next: EditorState | null = null;
  continueYamlList({ state, dispatch: (transaction) => (next = transaction.state) });
  if (!next) return null;
  const { doc, selection } = next as EditorState;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

describe("YAML in the Markdown editor", () => {
  it("reads property values as YAML and the document as Markdown", () => {
    const state = createState("---\ntitle: A\nnote: >\n  * a\n---\n\n* item\n", 0);
    const names = new Set<string>();
    ensureSyntaxTree(state, state.doc.length)?.iterate({ enter: (node) => void names.add(node.name) });
    expect(names).toContain("BlockMapping");
    expect(names).toContain("BulletList");
  });

  it.each([
    ["---\ntags|: a\n---\ntext", true],
    ["---\ntags:\n|\n---\ntext", true],
    ["---|\ntags: a\n---\ntext", false],
    ["---\ntags: a\n---\nte|xt", false],
    ["---\nte|xt", false],
  ])("knows if the cursor is in the properties: %j", (text, expected) => {
    const state = createState(text);
    expect(isInFrontmatter(state, state.selection.main.head)).toBe(expected);
  });

  it("continues and ends lists with Enter", () => {
    expect(pressEnter("---\ntags:\n  - a|\nx: 1\n---\n")).toBe("---\ntags:\n  - a\n  - |\nx: 1\n---\n");
    expect(pressEnter("---\ntags:\n  - |\nx: 1\n---\n")).toBe("---\ntags:\n|\nx: 1\n---\n");
    expect(pressEnter("---\ntitle: a|\n---\n")).toBeNull();
    expect(pressEnter("---\nx: 1\n---\n- a|\n")).toBeNull();
  });
});
