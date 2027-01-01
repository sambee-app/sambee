import type { TFunction } from "i18next";
import { fullPropertyId, propertyLabel, SUMMARY_KIND_BY_NAME, summaryName } from "../baseProperties";
import type { Base, BaseView } from "../engine/query/base";
import { type BaseColumn, type SummaryKind, splitPropertyId } from "../protocol";
import type { CellType } from "../values";
import { FACT_COLUMNS, summaryLabels, withColumnLabel } from "./baseText";

/** What the user can choose in **Edit view**. */

/** The known types of columns, by column ID. Only the results of a view contain them. */
type ColumnTypes = ReadonlyMap<string, CellType | null>;

/** A property with its name in the base. */
export const propertyColumn = (t: TFunction, base: Base, id: string, types?: ColumnTypes): BaseColumn =>
  withColumnLabel(t, { id, label: propertyLabel(base, id), type: types?.get(id) ?? null, source: splitPropertyId(id).source });

/** All properties that a view can use. The properties in `first` come first, and then `noteNames` in its order. */
export function propertyOptions(
  t: TFunction,
  base: Base,
  { first, noteNames, types }: { first: readonly string[]; noteNames: readonly string[]; types: ColumnTypes }
): BaseColumn[] {
  const ids = new Map<string, string>();
  const add = (id: string) => {
    // Obsidian does not distinguish `status` and `Status`.
    const key = splitPropertyId(id).source === "note" ? id.toLowerCase() : id;
    if (!ids.has(key)) ids.set(key, id);
  };
  for (const id of first) add(id);
  for (const name of noteNames) add(`note.${name}`);
  for (const name of Object.keys(base.formulas ?? {})) add(`formula.${name}`);
  for (const name of FACT_COLUMNS) add(`file.${name}`);
  return [...ids.values()].map((id) => propertyColumn(t, base, id, types));
}

const DATE_SUMMARIES: readonly SummaryKind[] = ["earliest", "latest", "range"];
const TYPE_SUMMARIES: Partial<Record<CellType, readonly SummaryKind[]>> = {
  number: ["average", "median", "sum", "min", "max", "range", "stddev"],
  date: DATE_SUMMARIES,
  datetime: DATE_SUMMARIES,
  checkbox: ["checked", "unchecked"],
};
const COMMON_SUMMARIES: readonly SummaryKind[] = ["empty", "filled", "unique"];

/** The name of the summary in the file, or `null`. */
export const summaryOf = ({ summaries = {} }: BaseView, columnId: string): string | null =>
  Object.entries(summaries).findLast(([id]) => fullPropertyId(id) === columnId)?.[1] ?? null;

export function summaryLabel(t: TFunction, name: string): string {
  const kind = SUMMARY_KIND_BY_NAME.get(name);
  return kind ? summaryLabels(t, { kind, value: null }).full : name;
}

/**
 * The names of the summaries that are useful for a column, and the custom summaries of the base. `current` is always in the
 * list, because another program can offer more choices.
 */
export function summaryChoices({ summaries = {} }: Base, type: CellType | null, current: string | null): string[] {
  const kinds = [...((type && TYPE_SUMMARIES[type]) ?? []), ...COMMON_SUMMARIES];
  return [...new Set([...kinds.map(summaryName), ...Object.keys(summaries), ...(current === null ? [] : [current])])];
}
