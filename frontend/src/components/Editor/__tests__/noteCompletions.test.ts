import { CompletionContext, type CompletionResult, type CompletionSource } from "@codemirror/autocomplete";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";
import { buildMarkdownEditorExtensions } from "../buildMarkdownEditorExtensions";

const THEME = {
  activeLineBackground: "#000",
  borderColor: "#000",
  currentSearchMatchBackground: "#000",
  isDarkMode: false,
  linkColor: "#000",
  otherSearchMatchBackground: "#000",
  selectionBackground: "#000",
  surfaceBackground: "#000",
  tableAlternateRowBackground: "#000",
  tableBackground: "#000",
  tableBorderColor: "#000",
  tableHeaderBackground: "#000",
  tableHeaderText: "#000",
  textColor: "#000",
};
const suggestFiles = vi.fn(async (text: string) => [{ path: `F/${text}.md`, link: `${text}!`, name: text, folder: "F" }]);

/** Asks all sources at the position of `|`, as the editor does. */
async function complete(text: string): Promise<string[]> {
  const pos = text.indexOf("|");
  const state = EditorState.create({
    doc: text.replace("|", ""),
    extensions: buildMarkdownEditorExtensions(THEME, true, undefined, {
      getTags: () => [
        { tag: "web", count: 3 },
        { tag: "design", count: 2 },
        { tag: "web/new", count: 1 },
      ],
      describeCount: (count) => String(count),
      suggestFiles,
    }),
  });
  ensureSyntaxTree(state, state.doc.length);
  const context = new CompletionContext(state, pos, false);
  const sources = state.languageDataAt<CompletionSource>("autocomplete", pos);
  const results: (CompletionResult | null)[] = await Promise.all(sources.map((source) => source(context)));
  return results.flatMap((result) => result?.options.map((option) => option.label) ?? []);
}

describe("tag suggestions in the editor", () => {
  it.each([
    ["Text #we|", ["web", "web/new"]],
    ["#de|", ["design"]],
    ["---\nx: 1\n---\n\nText #de|", ["design"]],
    ["---\ntags:\n  - de|\n---\n", ["design"]],
    ["---\ntags: [web, d|]\n---\n", ["design"]],
    ["---\nTags: de|\n---\n", ["design"]],
    ["---\ntags:\n  - web\n---\n\n#w|", ["web/new"]],
  ])("suggests tags in %j", async (text, expected) => {
    expect(await complete(text)).toEqual(expected);
  });

  it.each([
    "Text #|",
    "# Title #de|",
    "`#de|`",
    "```\n#de|\n```",
    "[a](x#de|)",
    "https://x.test/#de|",
    "a#de|",
    "---\nother:\n  - de|\n---\n",
    "---\ntags:\n  - |\n---\n",
    "---\nnote: a #de|\n---\n",
  ])("shows no tags in %j", async (text) => {
    expect(await complete(text)).not.toContain("design");
  });
});

describe("file suggestions in the editor", () => {
  it.each(["See [[An|", "See ![[An|]]", '---\nx: "[[An|]]"\n---\n'])("suggests files in %j", async (text) => {
    expect(await complete(text)).toEqual(["An!"]);
  });

  it.each(["`[[An|`", "[[Ben#h|", "[An|"])("suggests files only for the name of a link: %j", async (text) => {
    suggestFiles.mockClear();
    await complete(text);
    expect(suggestFiles).not.toHaveBeenCalled();
  });
});

it("keeps the snippets in the complete document", async () => {
  expect(await complete("---\nx: 1\n---\n\nco|")).toContain("code");
});
