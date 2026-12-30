import { basenameOf } from "./engine/expr/evaluate";
import { durationEnd, roughSpan } from "./engine/values/time";
import { parseWikiLink as parseEngineLink, toText, type Value, type ValueOf } from "./engine/values/value";
import { fileName, withoutNoteExtension } from "./noteFiles";
import { isSamePropertyName, TAGS_PROPERTY, toCellValue } from "./notes/properties";
import { parseWikiLink, wikiLinkText } from "./notes/wikiLinks";
import { type CellFormatter, type CellValue, createCellFormatter } from "./values";

const LINE_BREAK = /[\r\n]/;
const TIME_PARTS_LENGTH = "YYYY-MM-DDTHH:mm".length;

interface CellConverterOptions {
  locale: string;
  /** The clock of the query, in milliseconds. */
  now: number;
  /** Finds a file for the text of a link without a heading. All paths are relative to the vault or folder. */
  resolve: (link: string, from: string) => string | null;
  /** Turns a path in the vault or folder into a path of the connection. */
  toConnectionPath: (path: string) => string;
}

const isNested = (value: unknown): boolean => value !== null && typeof value === "object";
const pad = (value: number, length = 2): string => String(value).padStart(length, "0");

/** Local time without a time zone, as cells contain it. */
function toLocalText(ms: number, time: boolean): string {
  const date = new Date(ms);
  const day = `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return time ? `${day}T${pad(date.getHours())}:${pad(date.getMinutes())}`.slice(0, TIME_PARTS_LENGTH) : day;
}

/** Turns values of notes and of formulas into typed cells for the table. */
export class CellConverter {
  private readonly format: CellFormatter;
  private readonly relativeTime: Intl.RelativeTimeFormat;

  constructor(private readonly options: CellConverterOptions) {
    this.format = createCellFormatter(options.locale);
    this.relativeTime = new Intl.RelativeTimeFormat(options.locale, { numeric: "always" });
  }

  /** A link to a file, with the name that the file list shows. A note has no extension. */
  file(path: string): CellValue {
    return { type: "link", text: withoutNoteExtension(fileName(path)), target: this.options.toConnectionPath(path) };
  }

  /** The value of a note property as it is in the file, so that an edit does not change its form. */
  property(name: string, raw: unknown, from: string): CellValue {
    const cell = toCellValue(name, raw);
    if (cell === null) {
      return isNested(raw) && !Array.isArray(raw) ? { type: "text", value: JSON.stringify(raw), fixed: "nested" } : null;
    }
    if (cell.type === "link") return this.wikiLink(String(raw).slice(2, -2), from);
    if (cell.type === "text") {
      if (isNested(raw)) return { ...cell, fixed: "nested" };
      return LINE_BREAK.test(cell.value) ? { ...cell, fixed: "lines" } : cell;
    }
    if (cell.type === "list" && Array.isArray(raw) && !isSamePropertyName(name, TAGS_PROPERTY)) {
      if (raw.some(isNested)) return { ...cell, fixed: "nested" };
      if (cell.items.some((item) => LINE_BREAK.test(item))) return { ...cell, fixed: "lines" };
    }
    return cell;
  }

  /** The value of a formula or of a fact about the file. `formula` names the source in an error. */
  value(value: Value, formula: string): CellValue {
    switch (value.type) {
      case "Null":
        return null;
      case "Boolean":
        return { type: "checkbox", value: value.value };
      case "Number":
        return { type: "number", value: value.value };
      case "Link":
        return this.link(value);
      case "File":
      case "ThisFile":
        return this.file(value.path);
      case "Date":
        if (Number.isNaN(value.ms)) return { type: "error", formula, code: "invalid-date", details: {} };
        if (value.relative !== undefined) return { type: "text", value: this.relativeText(value.ms) };
        return { type: value.time ? "datetime" : "date", value: toLocalText(value.ms, value.time) };
      case "Duration":
        return { type: "text", value: this.durationText(value) };
      case "List": {
        if (value.items.length === 0) return null;
        const isTag = (item: Value): item is ValueOf<"String"> => item.type === "String" && item.tag === true;
        if (value.items.every(isTag)) return { type: "tags", items: [...new Set(value.items.map((item) => item.value.slice(1)))] };
        return { type: "list", items: value.items.map((item) => this.itemText(item, formula)) };
      }
      case "Image":
        return { type: "text", value: value.src };
      case "Error":
        return { type: "error", formula, code: value.code, details: value.details };
      default: {
        const text = toText(value);
        return text === "" ? null : { type: "text", value: text };
      }
    }
  }

  private wikiLink(text: string, from: string): CellValue {
    const link = parseWikiLink(text);
    const target = link.target === "" ? from : this.options.resolve(link.target, from);
    return { type: "link", text: wikiLinkText(link), target: target === null ? null : this.options.toConnectionPath(target) };
  }

  private link({ path, display, from }: ValueOf<"Link">): CellValue {
    // A formula can create a link from a complete path. Its name is easier to read.
    const target = this.options.resolve(path.split("#", 1)[0] ?? "", from);
    const text = display ?? (target === path ? basenameOf(path) : wikiLinkText(parseWikiLink(path)));
    return { type: "link", text, target: target === null ? null : this.options.toConnectionPath(target) };
  }

  private itemText(item: Value, formula: string): string {
    if (item.type === "Boolean") return toText(item);
    const link = item.type === "String" ? parseEngineLink(item.value, "") : null;
    const cell = this.value(link ?? item, formula);
    return cell === null || cell.type === "error" ? toText(item) : this.format(cell);
  }

  private relativeText(ms: number): string {
    const { count, unit } = roughSpan(this.options.now, ms);
    return this.relativeTime.format(ms >= this.options.now ? count : -count, unit);
  }

  private durationText(duration: ValueOf<"Duration">): string {
    const { count, unit } = roughSpan(duration.anchor, durationEnd(duration));
    if (!Number.isFinite(count)) return toText(duration);
    return new Intl.NumberFormat(this.options.locale, { style: "unit", unit, unitDisplay: "long" }).format(count);
  }
}
