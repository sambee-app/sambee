import { describe, expect, it } from "vitest";
import { baseTitle, findLinkedFiles, suggestFiles } from "../noteFiles";

const FILES = ["V/Anna.md", "V/People/Anna.md", "V/People/Ben.md", "V/a/b/Ben.md", "V/image.png", "V/v1.2.md"];

describe("findLinkedFiles", () => {
  it.each([
    ["Anna", ["V/Anna.md"]],
    ["people/anna", ["V/People/Anna.md"]],
    ["Ben", ["V/People/Ben.md", "V/a/b/Ben.md"]],
    ["b/Ben.md", ["V/a/b/Ben.md"]],
    ["image.png", ["V/image.png"]],
    ["v1.2", ["V/v1.2.md"]],
    ["nna", []],
  ])("finds %j", (target, expected) => {
    expect(findLinkedFiles(FILES, "V", target)).toEqual(expected);
  });
});

it.each([
  ["V/Recipes.base", "Recipes"],
  ["V/Plan 1.5.BASE", "Plan 1.5"],
  ["V/Recipes.txt", "Recipes.txt"],
  ["V/.base", ".base"],
])("shows the title of the base %j", (path, expected) => {
  expect(baseTitle(path)).toBe(expected);
});

it("suggests files of the current folder first and uses the path only for equal names", () => {
  expect(suggestFiles(FILES, "V", "n", "V/People")).toEqual([
    { path: "V/People/Anna.md", link: "People/Anna", name: "Anna", folder: "People" },
    { path: "V/People/Ben.md", link: "People/Ben", name: "Ben", folder: "People" },
    { path: "V/Anna.md", link: "Anna", name: "Anna", folder: "/" },
    { path: "V/a/b/Ben.md", link: "a/b/Ben", name: "Ben", folder: "a/b" },
    { path: "V/image.png", link: "image.png", name: "image.png" },
  ]);
  expect(suggestFiles(FILES, "V", "ima", "V")).toEqual([{ path: "V/image.png", link: "image.png", name: "image.png" }]);
});
