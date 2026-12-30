import { describe, expect, it } from "vitest";
import { addAlias, addProperty, addTag, applyTextChange, type PropertyEdit } from "../editProperties";
import { readProperties } from "../properties";

function apply(source: string, edit: PropertyEdit): string {
  if (edit.status !== "changed") throw new Error(`Unexpected result: ${edit.status}`);
  return applyTextChange(source, edit.change);
}

describe("addTag", () => {
  it.each([
    ["creates the block", "# Title\n", "---\ntags:\n  - new\n---\n# Title\n"],
    ["keeps an unclosed horizontal rule", "---\nText\n", "---\ntags:\n  - new\n---\n---\nText\n"],
    ["fills an empty block", "---\n---\nText", "---\ntags:\n  - new\n---\nText"],
    ["adds the property", "---\ntitle: A # why\n---\n", "---\ntitle: A # why\ntags:\n  - new\n---\n"],
    ["appends to a list", "---\ntags:\n  - a # first\nx: 1\n---\n", "---\ntags:\n  - a # first\n  - new\nx: 1\n---\n"],
    ["keeps the indentation of the list", "---\ntags:\n- a\n- b\nx: 1\n---\n", "---\ntags:\n- a\n- b\n- new\nx: 1\n---\n"],
    ["appends to a list in brackets", "---\ntags: [a, 'b'] # c\n---\n", "---\ntags: [a, 'b', new] # c\n---\n"],
    ["fills empty brackets", "---\ntags: []\n---\n", "---\ntags: [new]\n---\n"],
    ["replaces a missing value", "---\ntags: # none yet\nx: 1\n---\n", "---\ntags: # none yet\n  - new\nx: 1\n---\n"],
    ["replaces null", "---\ntags: null\nx: 1\n---\n", "---\ntags:\n  - new\nx: 1\n---\n"],
    ["converts one tag and keeps its quotes", '---\ntags: "a" # c\n---\n', '---\ntags: # c\n  - "a"\n  - new\n---\n'],
    ["keeps a number", "---\ntags: 2024\n---\n", "---\ntags:\n  - 2024\n  - new\n---\n"],
    ["keeps a text that is not a valid tag", "---\ntags: R&D\n---\n", "---\ntags:\n  - R&D\n  - new\n---\n"],
    ["keeps all parts of a text", "---\ntags: 2024, a, do!\n---\n", '---\ntags:\n  - "2024"\n  - a\n  - do!\n  - new\n---\n'],
    ["reads a comma as a separator", "---\ntags: C#, web\n---\n", "---\ntags:\n  - C#\n  - web\n  - new\n---\n"],
    ["replaces an empty text", '---\ntags: ""\n---\n', "---\ntags:\n  - new\n---\n"],
    ["converts several tags in one text", "---\ntags: a, b\n---\n", "---\ntags:\n  - a\n  - b\n  - new\n---\n"],
    ["finds the name in another spelling", "---\nTags:\n  - a\n---\n", "---\nTags:\n  - a\n  - new\n---\n"],
    ["keeps CRLF", "---\r\ntags:\r\n  - a\r\n---\r\nText\r\n", "---\r\ntags:\r\n  - a\r\n  - new\r\n---\r\nText\r\n"],
    ["keeps a block text before the end", "---\nnote: |\n  * a\n\n---\n", "---\nnote: |\n  * a\n\ntags:\n  - new\n---\n"],
  ])("%s", (_name, source, expected) => {
    expect(apply(source, addTag(source, "new"))).toBe(expected);
  });

  it("does not add a tag that the note already has", () => {
    expect(addTag("---\ntags: [Design]\n---\n", "design").status).toBe("exists");
  });

  it("reports the line of invalid YAML and changes nothing", () => {
    expect(addTag("---\ntitle: A\ntags: [a\n---\n", "new")).toMatchObject({ status: "invalid", reason: "syntax" });
    expect(addTag("---\na: 1\na: 2\n---\n", "new")).toEqual({ status: "invalid", reason: "duplicate", line: 3 });
    expect(addTag("---\njust text\n---\n", "new")).toEqual({ status: "invalid", reason: "not-properties", line: 2 });
  });

  it("refuses layouts that it cannot change safely", () => {
    expect(addTag("---\n{ title: A }\n---\n", "new").status).toBe("unsupported");
    expect(addTag("---\ntags:\n  a: 1\n---\n", "new").status).toBe("unsupported");
  });
});

describe("addAlias", () => {
  it("quotes a text that YAML would read as something else", () => {
    const source = "---\naliases:\n  - One\n---\n";
    expect(apply(source, addAlias(source, "Part 1: #2"))).toBe('---\naliases:\n  - One\n  - "Part 1: #2"\n---\n');
    expect(apply(source, addAlias(source, "12"))).toContain('- "12"');
  });

  it("quotes special characters between brackets", () => {
    const source = "---\naliases: [One]\n---\n";
    const result = apply(source, addAlias(source, "Two, three"));
    expect(readProperties(result)).toEqual({ status: "valid", entries: [{ name: "aliases", value: ["One", "Two, three"] }] });
  });
});

describe("addProperty", () => {
  it.each([
    ["status", "In progress", "status: In progress"],
    ["due", "2027-01-14", "due: 2027-01-14"],
    ["rating", 4.5, "rating: 4.5"],
    ["done", false, "done: false"],
    ["empty", null, "empty:"],
    ["due date", "x", "due date: x"],
    ["a: b", "true", '"a: b": "true"'],
    ["people", ["Anna", "Ben"], "people:\n  - Anna\n  - Ben"],
  ])("adds %s", (name, value, expected) => {
    const source = "---\ntitle: A\n---\nText\n";
    expect(apply(source, addProperty(source, name, value))).toBe(`---\ntitle: A\n${expected}\n---\nText\n`);
  });

  it("does not replace an existing property", () => {
    expect(addProperty("---\nStatus: A\n---\n", "status", "B").status).toBe("exists");
  });
});
