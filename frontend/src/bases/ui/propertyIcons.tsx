import {
  CalendarToday,
  CheckBoxOutlined,
  FormatListBulleted,
  Functions,
  InfoOutlined,
  Link,
  LocalOfferOutlined,
  Notes,
  Numbers,
  Schedule,
  Shortcut,
  type SvgIconComponent,
} from "@mui/icons-material";
import { memo } from "react";
import { ALIASES_PROPERTY, isSamePropertyName } from "../notes/properties";
import { type BaseColumn, splitPropertyId } from "../protocol";
import type { CellValue } from "../values";
import { shownType } from "./tableModel";

/** The list of properties above a note and the table use the same icons. */

const TYPE_ICONS: Readonly<Record<NonNullable<CellValue>["type"], SvgIconComponent>> = {
  text: Notes,
  number: Numbers,
  date: CalendarToday,
  datetime: Schedule,
  checkbox: CheckBoxOutlined,
  list: FormatListBulleted,
  tags: LocalOfferOutlined,
  link: Link,
  error: Notes,
};

export const propertyIcon = (name: string, type: keyof typeof TYPE_ICONS): SvgIconComponent =>
  isSamePropertyName(name, ALIASES_PROPERTY) ? Shortcut : TYPE_ICONS[type];

/** Formulas and facts about the file have their own icons, because users cannot change these columns. */
function columnIcon(column: BaseColumn): SvgIconComponent {
  if (column.source === "formula") return Functions;
  if (column.source === "file") return InfoOutlined;
  return propertyIcon(splitPropertyId(column.id).name, shownType(column));
}

/** Scrolling renders the header again, so the icon must not do any work if the column is the same. */
export const ColumnIcon = memo(function ColumnIcon({ column }: { column: BaseColumn }) {
  const Icon = columnIcon(column);
  return <Icon className="base-column-icon" fontSize="inherit" aria-hidden="true" />;
});
