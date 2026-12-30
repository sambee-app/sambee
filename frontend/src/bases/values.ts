import type { FormulaError } from "./engine/values/errors";
import { parseWholeWikiLink, wikiLinkText } from "./notes/wikiLinks";

/** Users cannot change these values in a table: a list or a map in the value, or a text with several lines. */
export type FixedValueReason = "nested" | "lines";

/** A typed property value. `null` is an empty or missing value. */
export type CellValue =
  | null
  | { type: "text"; value: string; fixed?: FixedValueReason }
  | { type: "number"; value: number }
  /** `YYYY-MM-DD` */
  | { type: "date"; value: string }
  /** Local time without a time zone: `YYYY-MM-DDTHH:mm` */
  | { type: "datetime"; value: string }
  | { type: "checkbox"; value: boolean }
  | { type: "list"; items: readonly string[]; fixed?: FixedValueReason }
  | { type: "tags"; items: readonly string[] }
  /** `target` is `null` if the linked file does not exist. */
  | { type: "link"; text: string; target: string | null }
  | ({ type: "error"; formula: string } & FormulaError);

export type CellType = Exclude<NonNullable<CellValue>["type"], "error">;

const ISO_DATE_LENGTH = "YYYY-MM-DD".length;
const LIST_SEPARATOR = ", ";

/** Parse as local time, because a date-only string otherwise means midnight UTC. */
function parseLocalDate(value: string): Date {
  return new Date(value.length === ISO_DATE_LENGTH ? `${value}T00:00` : value);
}

/** The visible text of a list item. An item can be a link in double brackets. */
export function listItemText(item: string): string {
  const link = item.startsWith("[[") ? parseWholeWikiLink(item) : null;
  return link ? wikiLinkText(link) : item;
}

export type CellFormatter = (value: CellValue) => string;

/** The formatters are reused, because creating them is slow for thousands of cells. */
export function createCellFormatter(locale: string): CellFormatter {
  const number = new Intl.NumberFormat(locale);
  const date = new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric" });
  const datetime = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
  const formatDate = (formatter: Intl.DateTimeFormat, value: string) => {
    const parsed = parseLocalDate(value);
    return Number.isNaN(parsed.getTime()) ? value : formatter.format(parsed);
  };

  return (value) => {
    if (value === null) return "";
    switch (value.type) {
      case "text":
        return value.value;
      case "number":
        return number.format(value.value);
      case "date":
        return formatDate(date, value.value);
      case "datetime":
        return formatDate(datetime, value.value);
      case "link":
        return value.text;
      case "list":
      case "tags":
        return value.items.map(listItemText).join(LIST_SEPARATOR);
      case "checkbox":
      case "error":
        return "";
    }
  };
}

export function cellValuesEqual(left: CellValue, right: CellValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
