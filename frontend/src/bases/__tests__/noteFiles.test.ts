import { describe, expect, it } from "vitest";
import { findLinkedFiles, suggestFiles } from "../noteFiles";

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

it("suggests files of the current folder first and uses the path only for equal names", () => {
  expect(suggestFiles(FILES, "V", "n", "V/People")).toEqual([
    { link: "People/Anna", name: "Anna", folder: "People" },
    { link: "People/Ben", name: "Ben", folder: "People" },
    { link: "Anna", name: "Anna", folder: "/" },
    { link: "a/b/Ben", name: "Ben", folder: "a/b" },
    { link: "image.png", name: "image.png" },
  ]);
  expect(suggestFiles(FILES, "V", "ima", "V")).toEqual([{ link: "image.png", name: "image.png" }]);
});
