import type { Base, BaseView, FilterNode, PropertyOrder } from "../query/base";
import { type LineOf, readYaml, type YamlPath, YamlSyntaxError } from "./yaml";

export type BaseFileProblem = "syntax" | "duplicate" | "setting";

/** Why a base cannot be read. The message is the one of Obsidian, for the log. */
export class BaseFileError extends Error {
  constructor(
    message: string,
    readonly problem: BaseFileProblem,
    /** Line in the file, starting with 1. */
    readonly line: number,
    /** The setting with the wrong value, for example `order`. */
    readonly setting: string | null
  ) {
    super(message);
    this.name = "BaseFileError";
  }
}

/** A setting with a wrong type. The path leads to its line in the file. */
class Invalid extends Error {
  constructor(
    message: string,
    readonly path: YamlPath
  ) {
    super(message);
  }
}

type Raw = Record<string, unknown>;
const isObject = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
/** A YAML list where a map belongs reads as a map of its indexes, as in Obsidian (`[a]` is `{"0": a}`). */
const asRecord = (value: unknown): Raw | null =>
  Array.isArray(value) ? Object.fromEntries(value.map((v, i) => [String(i), v])) : isObject(value) ? value : null;
/** Views keep property ids without `note.` in `order`, `sort`, `groupBy` and `summaries` (not in `columnSize`). */
export const shortId = (id: string) => (id.startsWith("note.") ? id.slice(5) : id);
/**
 * The settings of an object, without `__proto__`. To assign this name would replace the prototype of the result, and the
 * values in it would get past all checks.
 */
const settingsOf = (value: Raw): [string, unknown][] => Object.entries(value).filter(([key]) => key !== "__proto__");
const DIRECTIONS = new Set(["ASC", "DESC"]);
const KNOWN_KEYS = ["filters", "formulas", "summaries", "properties", "views"];

/** The last name in a path is the setting. The numbers are positions in lists. */
const settingOf = (path: YamlPath): string | null => path.filter((part) => typeof part === "string").at(-1) ?? null;

/** Reads a `.base` file as Obsidian 1.15.1 does: the same checks and clean-ups. Throws {@link BaseFileError}. */
export function parseBase(text: string): Base {
  let raw: unknown;
  let lineOf: LineOf;
  try {
    ({ value: raw, lineOf } = readYaml(text));
  } catch (e) {
    if (e instanceof YamlSyntaxError) throw new BaseFileError(e.message, e.duplicate ? "duplicate" : "syntax", e.line, null);
    throw e;
  }
  try {
    return readBase(raw);
  } catch (e) {
    if (e instanceof Invalid) throw new BaseFileError(e.message, "setting", lineOf(e.path), settingOf(e.path));
    throw e;
  }
}

function readBase(raw: unknown): Base {
  const top = raw === null || raw === undefined ? {} : asRecord(raw);
  if (!top) throw new Invalid("Query is an invalid format. It should be a YAML object.", []);
  const base: Base = {};
  for (const [key, value] of settingsOf(top)) {
    if (value === null || value === undefined) {
      if (!KNOWN_KEYS.includes(key)) base[key] = value;
      continue;
    }
    if (key === "filters") base.filters = filterNode(value, [key]);
    else if (key === "formulas" || key === "summaries") base[key] = strings(value, key);
    else if (key === "properties") {
      const properties = readPropertySettings(value);
      if (properties) base.properties = properties;
    } else if (key !== "views") base[key] = value;
  }
  base.views = views(top["views"]);
  return base;
}

function filterNode(value: unknown, path: YamlPath): FilterNode {
  if (typeof value === "string") return value;
  if (!isObject(value)) throw new Invalid('"filters" must be a string or an object', path);
  const [conjunction, ...others] = Object.keys(value);
  if (others.length > 0 || (conjunction !== "and" && conjunction !== "or" && conjunction !== "not")) {
    throw new Invalid('"filters" may only have one of an "and", "or", or "not" keys.', path);
  }
  const children = value[conjunction];
  if (!Array.isArray(children)) throw new Invalid(`"${conjunction}" filter must be an array`, [...path, conjunction]);
  return { [conjunction]: children.map((child, i) => filterNode(child, [...path, conjunction, i])) } as FilterNode;
}

function strings(value: unknown, what: string): Record<string, string> {
  const record = asRecord(value);
  if (!record) throw new Invalid(`"${what}" must be a object`, [what]);
  for (const [key, text] of Object.entries(record)) {
    if (typeof text !== "string") throw new Invalid(`Formula values must be strings. Value for property ${key} is not.`, [what, key]);
  }
  return record as Record<string, string>;
}

function readPropertySettings(value: unknown): Base["properties"] | undefined {
  if (!isObject(value)) throw new Invalid("Invalid properties configuration.", ["properties"]);
  const out: NonNullable<Base["properties"]> = {};
  for (const [id, config] of settingsOf(value)) {
    if (!isObject(config)) throw new Invalid("Invalid properties configuration.", ["properties", id]);
    const { displayName, ...rest } = config;
    // A display name that isn't text drops the property's whole config, as Obsidian does; otherwise it's written last.
    if (displayName !== undefined && typeof displayName !== "string") continue;
    out[id] = displayName === undefined ? rest : { ...rest, displayName };
  }
  return Object.keys(out).length ? out : undefined;
}

function views(value: unknown): BaseView[] {
  // A base without views shows (and, on its first save, writes) one table named "View".
  if (value === null || value === undefined || (Array.isArray(value) && value.length === 0)) return [{ type: "table", name: "View" }];
  if (!Array.isArray(value)) throw new Invalid("Views must be an array", ["views"]);
  return value.map((raw, i) => readView(raw, i));
}

function readView(raw: unknown, i: number): BaseView {
  const path = ["views", i];
  if (!isObject(raw)) throw new Invalid(`"view" items must be a YAML object, however item ${i + 1} is not`, path);
  const { name, type } = raw;
  if (typeof name !== "string") throw new Invalid(`Missing or invalid "name" in view ${i + 1}`, [...path, "name"]);
  if (type === undefined || type === null) throw new Invalid(`"type" is required in view "${name}"`, [...path, "type"]);
  if (typeof type !== "string") throw new Invalid(`"type" must be a string in view "${name}"`, [...path, "type"]);
  const view: BaseView = { type, name };
  for (const [key, v] of settingsOf(raw)) {
    if (key === "type" || key === "name") continue;
    const at = [...path, key];
    switch (key) {
      case "filters":
        if (v !== null) view.filters = filterNode(v, at);
        break;
      case "order":
        if (v === null) break;
        if (!Array.isArray(v)) throw new Invalid(`"order" must be a array in view "${name}"`, at);
        if (!v.every((id) => typeof id === "string")) throw new Invalid(`"order" values must all be of type string in view "${name}"`, at);
        view.order = v.map(shortId);
        break;
      // Invalid sorts, limits and group orders are dropped without a word.
      case "sort":
        if (Array.isArray(v)) {
          view.sort = v
            .filter(
              (s): s is PropertyOrder => isObject(s) && typeof s["property"] === "string" && DIRECTIONS.has(String(s["direction"] ?? ""))
            )
            .map((s) => ({ property: shortId(s.property), direction: s.direction }));
        }
        break;
      case "limit":
        if (typeof v === "number" && v > 0) view.limit = v;
        break;
      case "groupBy": {
        if (v === null) break;
        if (!isObject(v) || typeof v["property"] !== "string" || typeof v["direction"] !== "string") {
          throw new Invalid(`"groupBy" must be a object in view "${name}"`, at);
        }
        const direction = v["direction"];
        if (direction === "ASC" || direction === "DESC") view.groupBy = { property: shortId(v["property"]), direction };
        break;
      }
      case "groupOrder":
        if (Array.isArray(v)) view.groupOrder = v;
        break;
      case "summaries": {
        if (v === null) break;
        const record = asRecord(v);
        if (!record || !Object.values(record).every((s) => typeof s === "string")) {
          throw new Invalid(`"summaries" values must all be of type string in view "${name}"`, at);
        }
        view.summaries = Object.fromEntries(Object.entries(record).map(([id, s]) => [shortId(id), String(s)]));
        break;
      }
      default:
        view[key] = v;
    }
  }
  return view;
}
