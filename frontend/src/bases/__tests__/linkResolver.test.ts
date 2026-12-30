import { expect, it } from "vitest";
import { LinkResolver } from "../linkResolver";

const resolver = new LinkResolver([
  "B.md",
  "Projects/A.md",
  "Projects/B.md",
  "Projects/Sub/Deep.md",
  "People/Anna Berg.md",
  "Archive/People/Anna Berg.md",
  "Images/plan.png",
  "Mu\u0308ller.md",
]);

it.each([
  ["a path from the root before the folder of the note", "B", "Projects/A.md", "B.md"],
  ["a relative path", "./B", "Projects/A.md", "Projects/B.md"],
  ["a path to a parent folder", "../People/Anna Berg", "Projects/A.md", "People/Anna Berg.md"],
  ["a path from the folder of the note", "Sub/Deep", "Projects/A.md", "Projects/Sub/Deep.md"],
  ["a name in another folder, near the root first", "anna berg", "Projects/A.md", "People/Anna Berg.md"],
  ["the end of a path", "People/Anna Berg", "Projects/A.md", "People/Anna Berg.md"],
  ["a file with an extension", "plan.png", "Projects/A.md", "Images/plan.png"],
  ["a name with other code points for the same letters", "M\u00fcller", "Projects/A.md", "Mu\u0308ller.md"],
  ["no file", "Nobody", "Projects/A.md", null],
  ["no file outside of the scope", "../../B", "Projects/A.md", null],
])("finds %s", (_name, target, from, expected) => {
  expect(resolver.resolve(target, from)).toBe(expected);
});

it("writes a path only if the name is not unique", () => {
  expect(resolver.linkText("Projects/Sub/Deep.md")).toBe("Deep");
  expect(resolver.linkText("People/Anna Berg.md")).toBe("People/Anna Berg");
  expect(resolver.linkText("Images/plan.png")).toBe("plan.png");
});
