import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type BaseFile, type BaseHost, type EvaluationContext, RowScope } from "../expr/evaluate";
import { createCollate, isTruthy, toText, type Value } from "../values/value";
import { allTags } from "./capturedTags";
import captured from "./fixtures/values.json";

// Obsidian 1.15.1 evaluating ~1150 formulas over probe notes: each value's type, text and truthiness, with the files'
// metadata as Obsidian's index had it. The host below rebuilds that index.

interface CapturedLink {
  link: string;
  displayText: string;
}
interface CapturedFile {
  ctime: number;
  mtime: number;
  size: number;
  frontmatter: Record<string, unknown> | null;
  links: CapturedLink[];
  embeds: CapturedLink[];
  frontmatterLinks: CapturedLink[];
  tags: string[];
}
interface Case {
  row: string;
  expr: string;
  name: string;
  now: number;
  formulas?: Record<string, string>;
  missing?: true;
  type?: string;
  string?: string;
  truthy?: boolean;
  items?: (string | null)[];
}

const files = captured.files as unknown as Record<string, CapturedFile>;
const paths = Object.keys(files);

const host: BaseHost = {
  file(path): BaseFile | null {
    const f = files[path];
    if (!f) return null;
    const link = (l: CapturedLink) => ({ link: l.link, display: l.displayText });
    return {
      path,
      ctime: f.ctime,
      mtime: f.mtime,
      size: f.size,
      frontmatter: f.frontmatter,
      tags: allTags(f),
      links: [...f.frontmatterLinks, ...f.links, ...f.embeds].map(link),
      embeds: f.embeds.map(link),
    };
  },
  // Obsidian's lookup, enough for these files: an exact path, the path without `.md`, or a file name anywhere.
  resolve(link) {
    return [link, `${link}.md`].find((p) => files[p]) ?? paths.find((p) => p.endsWith(`/${link}.md`) || p.endsWith(`/${link}`)) ?? null;
  },
};
const contextFor = (now: number, formulas: Record<string, string>): EvaluationContext => ({
  host,
  now,
  thisPath: captured.base,
  formulas,
  collate: createCollate("en"),
});

// Where this engine knowingly differs.
const DIVERGES: Record<string, string> = {
  // Obsidian throws an internal TypeError ("Cannot read properties of undefined (reading 'variadic')").
  "now(1)": "too many arguments",
  "today(1)": "too many arguments",
  "random(1)": "too many arguments",
  // Obsidian shows an empty cell for a syntax error.
  "((": "Unable to parse formula",
  "formula.bad": "Unable to parse formula",
};
const isNotSupported = (expr: string) => expr.includes("backlinks");

const originalTimeZone = process.env["TZ"];
beforeAll(() => {
  process.env["TZ"] = captured.timezone;
});
afterAll(() => {
  if (originalTimeZone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = originalTimeZone;
});

describe("formula values match Obsidian", () => {
  it.each((captured.cases as Case[]).map((c) => [`${c.row.slice(6)}: ${c.expr}`, c] as const))("%s", (_title, c) => {
    const value: Value = new RowScope(contextFor(c.now, c.formulas ?? { [c.name]: c.expr }), c.row).formula(c.name);
    if (isNotSupported(c.expr)) return expect(value).toMatchObject({ type: "Error", code: "not-supported" });
    if (DIVERGES[c.expr]) return expect(toText(value)).toContain(DIVERGES[c.expr]);
    // `min()` gives undefined in Obsidian, shown as an empty (null) cell.
    if (c.missing) return expect(value.type).toBe("Null");
    expect(value.type).toBe(c.type);
    // The base's formula names differ between the capture's batches and this test.
    if (value.type !== "Formulas") expect(toText(value)).toBe(c.string);
    expect(isTruthy(value)).toBe(c.truthy);
    if (c.items && value.type === "List") expect(value.items.map((i) => i.type)).toEqual(c.items.map((t) => t ?? "Link"));
  });
});

const evaluate = (expression: string, changes: Partial<EvaluationContext> = {}) =>
  new RowScope({ ...contextFor(0, {}), ...changes }, "a.md").evaluate(expression);

// A comparison with Obsidian 1.15.1 gave these results.
it("finds a property in other upper or lower case, but prefers the exact name", () => {
  const hostWith = (frontmatter: Record<string, unknown>): BaseHost => ({
    file: (path) => ({ path, ctime: null, mtime: null, size: null, frontmatter }),
    resolve: () => null,
  });
  const read = (frontmatter: Record<string, unknown>, expression: string) => toText(evaluate(expression, { host: hostWith(frontmatter) }));
  for (const expression of ["status", "note.status", 'note["status"]', "file.properties.status"]) {
    expect(read({ Status: "open" }, expression)).toBe("open");
    expect(read({ Status: "first", status: "second" }, expression)).toBe("second");
  }
  expect(read({ Status: "open" }, 'file.hasProperty("status")')).toBe("false");
});

describe("differences from Obsidian", () => {
  it("has no times and no size if the file server does not report them", () => {
    const unknown: BaseHost = { file: (path) => ({ path, ctime: null, mtime: null, size: null }), resolve: () => null };
    for (const field of ["ctime", "mtime", "size"]) expect(evaluate(`file.${field}`, { host: unknown }).type).toBe("Null");
    expect(evaluate("file.ctime.format('YYYY')", { host: unknown }).type).toBe("Null");
  });

  it("reports a syntax error, and a text that is too long", () => {
    expect(evaluate("1 +")).toMatchObject({ type: "Error", code: "syntax" });
    expect(evaluate('"ab".repeat(1e9)')).toMatchObject({ type: "Error", code: "syntax" });
    expect(evaluate('"ab".repeat(1000000000)')).toMatchObject({ type: "Error", code: "repeat-count" });
  });

  it("sorts text in the language of the user", () => {
    const sorted = (locale: string) => toText(evaluate('["z", "ä", "b"].sort()', { collate: createCollate(locale) }));
    expect(sorted("de")).toBe("ä, b, z");
    expect(sorted("sv")).toBe("b, z, ä");
  });
});

it("does not use a name that each object has as the unit of a duration", () => {
  for (const name of ["toString", "constructor"]) expect(evaluate(`duration("1 ${name}")`)).toEqual(evaluate('duration("1 unknown")'));
});
