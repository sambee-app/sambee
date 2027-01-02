import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import type { Base } from "../../engine/query/base";
import { endsFirstPart } from "../choiceOrder";
import { propertyOptions } from "../viewOptions";

/** The labels of the facts about the file are their keys, for example `bases.facts.size`. */
const t = ((key: string) => key) as unknown as TFunction;
const BASE: Base = { formulas: { total: "1" }, properties: { "note.city": { displayName: "Town" } } };
const NO_TYPES = new Map();

const optionsOf = (sources: Partial<Parameters<typeof propertyOptions>[2]>) =>
  propertyOptions(t, BASE, { columns: [], used: [], noteNames: [], types: NO_TYPES, ...sources });

describe("propertyOptions", () => {
  it("keeps the order of the columns, and sorts all other properties by the names that the user sees", () => {
    const options = optionsOf({ columns: ["file.name", "note.status", "note.due"], noteNames: ["zip", "city", "due", "Author"] });
    expect(options.slice(0, 3).map(({ id }) => id)).toEqual(["file.name", "note.status", "note.due"]);
    const others = options.slice(3).filter(({ source }) => source !== "file");
    expect(others.map(({ label }) => label)).toEqual(["Author", "total", "Town", "zip"]);
  });

  it("lists a property one time, with the spelling of the view", () => {
    const options = optionsOf({ columns: ["note.Status"], used: ["note.DUE"], noteNames: ["status", "due", "Due"] });
    expect(options.filter(({ source }) => source === "note").map(({ id }) => id)).toEqual(["note.Status", "note.DUE"]);
  });

  it("also lists a property of the sort order that no note has", () => {
    expect(optionsOf({ used: ["note.old"] }).map(({ id }) => id)).toContain("note.old");
  });

  it("separates the two parts one time, also if the list contains only some of the properties", () => {
    const options = optionsOf({ columns: ["file.name", "note.status"], noteNames: ["city"] });
    const separated = (choices: typeof options) => choices.filter((_, index) => endsFirstPart(choices, index)).map(({ id }) => id);
    expect(separated(options)).toEqual(["note.status"]);
    expect(separated(options.filter(({ id }) => id !== "note.status"))).toEqual(["file.name"]);
    expect(separated(optionsOf({ noteNames: ["city"] }))).toEqual([]);
  });
});
