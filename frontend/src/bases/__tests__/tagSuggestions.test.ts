import { describe, expect, it } from "vitest";
import { suggestTags, TagCounter, toKnownSpelling } from "../tagSuggestions";

function collect(...notes: string[][]) {
  const counter = new TagCounter();
  for (const note of notes) counter.add(note);
  return counter;
}

describe("TagCounter", () => {
  it("counts notes, uses the most frequent spelling, and includes the tags above", () => {
    const counter = collect(["Design", "inbox/to-read", "inbox/later"], ["design"], ["design"]);
    expect(counter.list()).toEqual([
      { tag: "design", count: 3 },
      { tag: "inbox", count: 1 },
      { tag: "inbox/later", count: 1 },
      { tag: "inbox/to-read", count: 1 },
    ]);
  });

  it("forgets the tags of a removed note", () => {
    const counter = collect(["Design", "web"], ["design"]);
    counter.remove(["Design", "web"]);
    expect(counter.list()).toEqual([{ tag: "design", count: 1 }]);
  });
});

describe("suggestTags", () => {
  const tags = collect(["inbox/to-read", "bread"], ["bread"], ["ready"], ["read"], ["reading"], ["reading"]).list();
  const names = (text: string, exclude?: string[]) => suggestTags(tags, text, exclude).map((entry) => entry.tag);

  it("sorts by the position of the match and then by use", () => {
    expect(names("READ")).toEqual(["read", "reading", "ready", "inbox/to-read", "bread"]);
  });

  it("shows the most used tags without text, but not the tags of the note", () => {
    expect(names("", ["Reading"])[0]).toBe("bread");
    expect(names("", ["Reading"])).not.toContain("reading");
  });

  it("reports the matching part", () => {
    expect(suggestTags(tags, "read").find((entry) => entry.tag === "inbox/to-read")?.match).toEqual({ from: 9, to: 13 });
  });
});

it("keeps the known spelling, also of the tags above a new one", () => {
  const tags = collect(["design/Web"]).list();
  expect(toKnownSpelling(tags, "Design/web")).toBe("design/Web");
  expect(toKnownSpelling(tags, "DESIGN/New")).toBe("design/New");
  expect(toKnownSpelling(tags, "Other")).toBe("Other");
});
