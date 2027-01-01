import { describe, expect, it } from "vitest";
import { applyTextChange } from "../../yamlText";
import { addAlias, addProperty, addTag, type PropertyEdit, readPropertySource, restoreProperty, setProperty } from "../editProperties";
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

describe("setProperty", () => {
  it("does not replace text that stays the same, so that the cursor of the editor does not move", () => {
    const source = "---\ntags:\n  - web\n  - food\n  - design\n---\n";
    const at = (text: string) => source.indexOf(text);
    expect(setProperty(source, "tags", ["web", "design"])).toEqual({
      status: "changed",
      change: { from: at("food"), to: at("design"), insert: "" },
    });
    const end = at("design") + "design".length;
    expect(setProperty(source, "tags", ["web", "food", "design", "new"])).toEqual({
      status: "changed",
      change: { from: end, to: end, insert: "\n  - new" },
    });
  });

  const block = (yaml: string) => `---\ntitle: "A" # keep\n${yaml}\nlast: 1\n---\n# Text\n`;

  it.each<[string, string, unknown, string]>([
    ["replaces a text", "x: Open", "Done", "x: Done"],
    ["keeps the comment behind a value", "x: Open # why", "In progress", "x: In progress # why"],
    ["keeps the comment behind a missing value", "x: # why", 5, "x: 5 # why"],
    ["quotes a text that looks like a number", "x: Open", "5", 'x: "5"'],
    ["quotes a link", "x:", "[[People/Anna Berg|Anna]]", 'x: "[[People/Anna Berg|Anna]]"'],
    ["replaces a quoted value", "x: 'It''s'", "New", "x: New"],
    ["writes a date without quotes", "x: 2026-01-01", "2026-12-31", "x: 2026-12-31"],
    ["writes a date with a time without quotes", "x:", "2026-12-31T10:15:00", "x: 2026-12-31T10:15:00"],
    ["writes a checkbox", "x: false", true, "x: true"],
    ["keeps the property without a value", "x: Open # why", null, "x: # why"],
    ["removes a list", "x:\n  - a\n  - b # c", null, "x:"],
    ["replaces a list with a text, and keeps the comment", "x: # why\n  - a\n  - b", "c", "x: c # why"],
    ["replaces a text with several lines", "x: |\n  one\n  two\n", "three", "x: three\n"],
    ["replaces a nested value", "x:\n  a: 1\n  b:\n    - 2", "c", "x: c"],
    ["replaces a value below its name", "x:\n  Open", "Done", "x: Done"],
    [
      "removes one item, and keeps the others with their comments",
      "x:\n  - 'a' # 1\n  - b\n  # above\n  - c",
      ["a", "c"],
      "x:\n  - 'a' # 1\n  # above\n  - c",
    ],
    ["adds an item, and keeps the type of the others", "x:\n- 1\n- true", [1, true, "2"], 'x:\n- 1\n- true\n- "2"'],
    ["changes a list in brackets", "x: [ a, 'b', c ] # c", ["b", "c", "d, e"], "x: [ 'b', c, \"d, e\" ] # c"],
    ["changes a text to a list", 'x: "a" # c', ["a", "b"], 'x: # c\n  - "a"\n  - b'],
    ["keeps equal items", "x: [a, a]", ["a", "a", "b"], "x: [a, a, b]"],
  ])("%s", (_name, before, value, after) => {
    const source = block(before);
    const edit = setProperty(source, "X", value);
    expect(apply(source, edit)).toBe(block(after));
  });

  it("keeps CRLF", () => {
    const source = "---\r\nx:\r\n  - a\r\n  - b\r\ny: 1\r\n---\r\nText\r\n";
    expect(apply(source, setProperty(source, "x", ["b", "c"]))).toBe("---\r\nx:\r\n  - b\r\n  - c\r\ny: 1\r\n---\r\nText\r\n");
  });

  it("changes all places with the property, in different upper and lower case", () => {
    const source = block("X: [ a ] # 1\ny: 1\nx: # 2\n  - b # 3");
    expect(apply(source, setProperty(source, "x", ["b", "c"]))).toBe(block("X: [ b, c ] # 1\ny: 1\nx: # 2\n  - b # 3\n  - c"));
  });

  it("adds a missing property, also without a YAML block", () => {
    expect(apply("Text\n", setProperty("Text\n", "status", "Open"))).toBe("---\nstatus: Open\n---\nText\n");
    expect(apply(block("x: 1"), setProperty(block("x: 1"), "y", null))).toBe(block("x: 1").replace("last: 1", "last: 1\ny:"));
  });

  it("refuses a change that would damage other properties", () => {
    const source = "---\nx: &name Open\ny: *name\n---\n";
    expect(setProperty(source, "x", "Done").status).toBe("unsupported");
    expect(setProperty("---\n{ x: 1 }\n---\n", "x", 2).status).toBe("unsupported");
    expect(setProperty("---\nx: [\n---\n", "x", 2).status).toBe("invalid");
  });
});

describe("restoreProperty", () => {
  it.each<[string, string, unknown]>([
    ["a quoted link with an alias", "---\nowner: '[[People/Anna Berg|Anna]]' # lead\nx: 1\n---\nText\n", "[[Ben]]"],
    ["a list in brackets", "---\nx: 1\nowner: [ a, 'b' ]\n---\n", ["c"]],
    ["a list with comments", "---\nowner: # team\n  - a # 1\n  # 2\n  - b\nx: 1\n---\n", null],
    ["a missing property", "---\nx: 1 # one\n---\nText", "Ben"],
    ["a note without a block", "# Title\n\nText\n", "Ben"],
    ["an empty block", "---\n---\nText\n", "Ben"],
    ["several places", "---\nOwner: 'Anna' # 1\nx: 1\nowner:\n  - b\n---\nText\n", "Ben"],
    ["Windows line breaks", "---\r\nowner:\r\n  - a\r\n  - b\r\nx: 1\r\n---\r\nText\r\n", "Ben"],
  ])("gives the same text again: %s", (_name, source, value) => {
    const original = readPropertySource(source, "owner");
    const before = readProperties(source);
    const known = before.status === "valid" ? before.entries.find(({ name }) => name.toLowerCase() === "owner")?.value : undefined;
    const edited = apply(source, setProperty(source, "owner", value));
    expect(edited).not.toBe(source);
    if (!original) throw new Error("The original text is missing.");
    expect(apply(edited, restoreProperty(edited, "owner", original, known))).toBe(source);
  });

  it("does not delete a place that another program added", () => {
    const missing = { places: [], block: true };
    expect(restoreProperty("---\nowner: Ben\nOwner: Eva\n---\n", "owner", missing, undefined).status).toBe("unsupported");
    const known = { places: [{ lines: "owner: Anna", value: "Anna" }], block: true };
    expect(restoreProperty("---\nowner: Ben\nOwner: Eva\n---\n", "owner", known, "Anna").status).toBe("unsupported");
  });
});
