/** A typed property value. `null` is an empty or missing value. */
export type CellValue =
  | null
  | { type: "text"; value: string }
  | { type: "number"; value: number }
  /** `YYYY-MM-DD` */
  | { type: "date"; value: string }
  /** Local time without a time zone: `YYYY-MM-DDTHH:mm` */
  | { type: "datetime"; value: string }
  | { type: "checkbox"; value: boolean }
  | { type: "list"; items: readonly string[] }
  | { type: "tags"; items: readonly string[] }
  /** `target` is `null` if the linked file does not exist. */
  | { type: "link"; text: string; target: string | null }
  | { type: "error"; formula: string; message: string };

export type CellType = Exclude<NonNullable<CellValue>["type"], "error">;

const ISO_DATE_LENGTH = "YYYY-MM-DD".length;
const LIST_SEPARATOR = ", ";

/** Parse as local time, because a date-only string otherwise means midnight UTC. */
function parseLocalDate(value: string): Date {
  return new Date(value.length === ISO_DATE_LENGTH ? `${value}T00:00` : value);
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
        return value.items.join(LIST_SEPARATOR);
      case "checkbox":
      case "error":
        return "";
    }
  };
}

export function cellValuesEqual(left: CellValue, right: CellValue): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
