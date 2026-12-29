import { memo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { CellFormatter, CellValue } from "../values";
import { BASE_TABLE } from "./tableConstants";
import { countFittingChips, type TextMeasurer } from "./tableModel";

/** The table handles all clicks in one place. This attribute tells it which part of a cell was clicked. */
export const CELL_ACTION_ATTRIBUTE = "data-cell-action";
export type CellAction = "open" | "follow" | "toggle" | "edit";
const cellAction = (action: CellAction) => ({ [CELL_ACTION_ATTRIBUTE]: action });

function highlight(text: string, search: string): ReactNode {
  if (!search) return text;
  const parts: ReactNode[] = [];
  const haystack = text.toLowerCase();
  // Some characters change their length in lower case. Then the positions do not match the text.
  if (haystack.length !== text.length) return text;
  let from = 0;
  for (let at = haystack.indexOf(search); at !== -1; at = haystack.indexOf(search, from)) {
    if (at > from) parts.push(text.slice(from, at));
    parts.push(<mark key={at}>{text.slice(at, at + search.length)}</mark>);
    from = at + search.length;
  }
  return parts.length === 0 ? text : [...parts, text.slice(from)];
}

// Plain SVG elements. A styled icon component for each visible row makes scrolling slower.
const NoteIcon = (
  <svg className="base-icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8zm2 16H8v-2h8zm0-4H8v-2h8zm-3-5V3.5L18.5 9z" />
  </svg>
);
const CHECKED_PATH = "M19 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2m-9 14-5-5 1.41-1.41L10 14.17l7.59-7.59L19 8z";
const UNCHECKED_PATH = "M19 5v14H5V5zm0-2H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V5a2 2 0 0 0-2-2";

export interface BaseCellContentProps {
  value: CellValue;
  isName: boolean;
  width: number;
  lines: number;
  /** Search text in lower case. */
  search: string;
  format: CellFormatter;
  measure: TextMeasurer;
}

export const BaseCellContent = memo(function BaseCellContent({
  value,
  isName,
  width,
  lines,
  search,
  format,
  measure,
}: BaseCellContentProps) {
  const { t } = useTranslation();
  if (value === null) return null;

  switch (value.type) {
    case "checkbox":
      return (
        <svg
          className={value.value ? "base-check base-check-on" : "base-check"}
          viewBox="0 0 24 24"
          role="img"
          aria-label={t(value.value ? "bases.cell.checked" : "bases.cell.unchecked")}
          {...cellAction("toggle")}
        >
          <path d={value.value ? CHECKED_PATH : UNCHECKED_PATH} />
        </svg>
      );
    case "list":
    case "tags": {
      const visible = countFittingChips(value.items, width - 2 * BASE_TABLE.CELL_PADDING_PX, lines, measure);
      const hidden = value.items.slice(visible);
      return (
        <span className="base-chips">
          {value.items.slice(0, visible).map((item) => (
            <span key={item} className="base-chip" data-cut-text>
              {highlight(item, search)}
            </span>
          ))}
          {hidden.length > 0 && (
            <span className="base-chip base-chip-more" title={hidden.join("\n")}>
              +{hidden.length}
            </span>
          )}
        </span>
      );
    }
    case "link":
      return (
        <>
          {isName && NoteIcon}
          <span
            className={value.target === null ? "base-text base-link base-link-missing" : "base-text base-link"}
            title={value.target === null ? t("bases.cell.missingLink", { name: value.text }) : undefined}
            data-cut-text
            {...(value.target !== null && cellAction(isName ? "open" : "follow"))}
          >
            {highlight(value.text, search)}
          </span>
        </>
      );
    case "error":
      return (
        <span className="base-error" title={t("bases.cell.errorDetails", { formula: value.formula, message: value.message })}>
          {t("bases.cell.error")}
        </span>
      );
    default:
      return (
        <span className="base-text" data-cut-text>
          {highlight(format(value), search)}
        </span>
      );
  }
});
