import { describe, expect, it } from "vitest";
import { parseNote } from "../noteParser";
import { validateTag } from "../tags";
import { parseWikiLink } from "../wikiLinks";

describe("parseNote", () => {
  it("finds tags in the properties and in the text, but not in code, links, or addresses", () => {
    const note = parseNote(
      [
        "---",
        "tags: [Design, '#web']",
        "---",
        "# Title #heading",
        "",
        "Text #design #inbox/to-read #2027 #y2027 a#no **bold**#no \\#no",
        "`#code` [#link](https://x.test/#no) https://x.test/#no [[Note#no]]",
        "",
        "```",
        "#block",
        "```",
      ].join("\n")
    );
    expect(note.tags).toEqual(["Design", "web", "heading", "inbox/to-read", "y2027"]);
  });

  it("reads files with a byte order mark and CRLF", () => {
    expect(parseNote("\uFEFF---\r\ntags:\r\n  - a\r\n---\r\n#b\r\n").tags).toEqual(["a", "b"]);
  });

  it("reads a text as one tag, as in Obsidian", () => {
    expect(parseNote("---\ntags: a\n---\n#b").tags).toEqual(["a", "b"]);
    expect(parseNote("---\ntags: a, b\n---\n#a").tags).toEqual(["a"]);
  });

  it("reads the text if the properties are invalid", () => {
    const note = parseNote("---\ntags: [a\n---\n#b [[Other]]");
    expect(note.properties.status).toBe("invalid");
    expect(note.tags).toEqual(["b"]);
    expect(note.links).toEqual([{ kind: "name", target: "Other" }]);
  });

  it("refuses a property that contains itself, and still reads the text", () => {
    const note = parseNote("---\na: &a [1]\nb: *a\nc: &c\n  - x: *c\n---\n#b");
    expect(note.properties).toEqual({ status: "invalid", reason: "syntax", line: 5 });
    expect(note.tags).toEqual(["b"]);
    expect(parseNote("---\na: &a [1]\nb: *a\n---\n").properties.status).toBe("valid");
  });

  it("separates links and embedded files", () => {
    const note = parseNote(
      '---\nbase: "[[Stock]]"\nabout: "see [[no]] here"\n---\n[a *b*](../My%20file.md#x) [b](https://x.test) [c](#here) ![[Images/a.png|300]] ![d](b.png) `[[no]]` \\[[no]]\n\n| [[A\\|B]] |\n|---|\n'
    );
    expect(note.links).toEqual([
      { kind: "name", target: "Stock" },
      { kind: "path", target: "../My file.md", text: "a b" },
      { kind: "name", target: "A", text: "B" },
    ]);
    expect(note.embeds).toEqual([
      { kind: "name", target: "Images/a.png", text: "300" },
      { kind: "path", target: "b.png", text: "d" },
    ]);
  });

  it.each([null, undefined, 5, { a: 1 }])("ignores a tags property with the value %j", (value) => {
    expect(parseNote(`---\ntags: ${JSON.stringify(value ?? null)}\n---\n`).tags).toEqual([]);
  });
});

it("reads the parts of a link in double brackets", () => {
  expect(parseWikiLink("Folder/Note#A#B|Text")).toEqual({ target: "Folder/Note", heading: "B", alias: "Text", embed: false });
  expect(parseWikiLink("Note#^block")).toEqual({ target: "Note", heading: null, alias: null, embed: false });
  expect(parseWikiLink("#Heading")).toEqual({ target: "", heading: "Heading", alias: null, embed: false });
});

it.each([
  ["design", null],
  ["inbox/to-read", null],
  ["été", null],
  ["🎉", null],
  ["", "empty"],
  ["two words", "space"],
  ["a.b", "characters"],
  ["2027", "numeric"],
  ["a//b", "empty-part"],
  ["a/", "empty-part"],
])("validates the tag %j", (tag, expected) => {
  expect(validateTag(tag)).toBe(expected);
});
