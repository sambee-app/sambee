import { describe, expect, it } from "vitest";
import { BaseFileError, parseBase } from "../format/file";
import captured from "./fixtures/format.json";

// What Obsidian 1.15.1 reads: bases with the text that it writes for them, and files it refused (its messages).

const errorOf = (text: string): BaseFileError => {
  try {
    parseBase(text);
  } catch (error) {
    if (error instanceof BaseFileError) return error;
    throw error;
  }
  throw new Error("The base is valid");
};

describe("reads a base as Obsidian does", () => {
  it.each(captured.normalize.map((c) => [c.name, c] as const))("%s", (_name, { input, output }) => {
    expect(parseBase(input)).toEqual(parseBase(output));
  });
});

describe("refuses the files that Obsidian refuses, and cleans up the others", () => {
  // Obsidian adds the position to a syntax error. It crashes on a non-text `order` item, where this reports its own
  // message for it. The filters of a view have no message of their own here, because the error has a line.
  const OWN_MESSAGE: Record<string, RegExp> = {
    "yaml syntax": /^Flow sequence in block collection must be sufficiently indented/,
    "dup keys": /^Map keys must be unique$/,
    "order number item": /^"order" values must all be of type string in view "T"$/,
    "view filters number": /^"filters" must be a string or an object$/,
  };
  it.each((captured.errors as { name: string; input: string; error?: string; output?: string }[]).map((c) => [c.name, c] as const))(
    "%s",
    (name, { input, error, output }) => {
      if (error === undefined) expect(parseBase(input)).toEqual(parseBase(output ?? ""));
      else if (OWN_MESSAGE[name]) expect(errorOf(input).message).toMatch(OWN_MESSAGE[name]);
      else expect(errorOf(input).message).toBe(error);
    }
  );
});

describe("the place of an error", () => {
  it.each([
    ["views:\n  - type: table\n    name: T\n    order:\n      - 1\n", "setting", 4, "order"],
    ["# comment\nformulas:\n  good: a\n  bad: 5\n", "setting", 4, "bad"],
    ["views:\n  - type: table\n    name: A\n  - type: table\n", "setting", 4, "name"],
    ["filters:\n  and:\n    - a\n    - 5\n", "setting", 4, "and"],
    ["hello\n", "setting", 1, null],
    ["views: []\nviews: []\n", "duplicate", 2, null],
    ["filters:\n  and: [\n", "syntax", 3, null],
  ])("%j", (text, problem, line, setting) => {
    expect(errorOf(text)).toMatchObject({ problem, line, setting });
  });

  it("stops references that expand without limit", () => {
    const lines = ["a: &a [x, x, x, x, x, x, x, x, x, x]"];
    for (const [name, last] of ["ba", "cb", "dc", "ed"].map((pair) => [...pair] as [string, string])) {
      lines.push(`${name}: &${name} [${Array(10).fill(`*${last}`).join(", ")}]`);
    }
    expect(errorOf(lines.join("\n")).problem).toBe("syntax");
  });
});
