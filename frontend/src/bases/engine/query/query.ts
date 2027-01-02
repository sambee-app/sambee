import { type EvaluationContext, RowScope } from "../expr/evaluate";
import type { FormulaError } from "../values/errors";
import { maximum, minimum } from "../values/functions";
import { durationMs } from "../values/time";
import { type Collate, isTruthy, list, looseEquals, NULL, num, type TypeName, toText, type Value, type ValueOf } from "../values/value";
import type { Base, BaseView, FilterNode, PropertyOrder } from "./base";

/** Gets the text of an expression before it runs for all rows. If it never ends, its name is known. */
export type OnExpression = (expression: string) => void;

export interface FilterResult {
  rows: readonly RowScope[];
  /** Rows a filter errored on (left out, as Obsidian leaves them out without a word). */
  errors: readonly { path: string; error: FormulaError }[];
}

/** Keeps the rows that pass all filters. Each expression runs for all remaining rows before the next one starts. */
export function filterRows(
  rows: readonly RowScope[],
  filters: readonly (FilterNode | undefined)[],
  onExpression: OnExpression
): FilterResult {
  const errors: { path: string; error: FormulaError }[] = [];
  const failed = new Set<RowScope>();
  const apply = (filter: FilterNode, candidates: readonly RowScope[]): readonly RowScope[] => {
    if (typeof filter === "string") {
      onExpression(filter);
      return candidates.filter((row) => {
        const value = row.evaluate(filter);
        if (value.type !== "Error") return isTruthy(value);
        failed.add(row);
        errors.push({ path: row.path, error: value });
        return false;
      });
    }
    if ("and" in filter) return filter.and.reduce((remaining, child) => apply(child, remaining), candidates);
    let remaining = candidates;
    const passed = new Set<RowScope>();
    for (const child of "or" in filter ? filter.or : filter.not) {
      for (const row of apply(child, remaining)) passed.add(row);
      remaining = remaining.filter((row) => !passed.has(row) && !failed.has(row));
    }
    return "or" in filter ? candidates.filter((row) => passed.has(row)) : remaining;
  };
  return { rows: filters.reduce((remaining, filter) => (filter === undefined ? remaining : apply(filter, remaining)), rows), errors };
}

export interface RowGroup {
  /** The group's value (its first row's); null for the group of rows without a value. */
  key: Value | null;
  rows: readonly RowScope[];
}

export interface ArrangedRows {
  /** Shown rows: sorted, limited, and in shown groups. */
  rows: readonly RowScope[];
  groups: readonly RowGroup[] | null;
}

/** The order of a view without a sort. The groups and the limit then also use it. */
const DEFAULT_SORT: readonly PropertyOrder[] = [{ property: "file.name", direction: "ASC" }];

/** Sorts, limits, and groups rows, as Obsidian 1.15.1 does. */
export function arrangeRows(
  rows: readonly RowScope[],
  view: Pick<BaseView, "sort" | "limit" | "groupBy" | "groupOrder">,
  collate: Collate,
  onExpression: OnExpression
): ArrangedRows {
  // Sorts are stable, so rows with equal values stay in the order of their paths.
  let sorted = [...rows].sort((a, b) => collate(a.path, b.path));
  for (const key of [...(view.sort?.length ? view.sort : DEFAULT_SORT)].reverse()) {
    onExpression(key.property);
    const values = new Map(sorted.map((row) => [row, row.property(key.property)]));
    sorted.sort((a, b) => compareForSort(values.get(a) ?? NULL, values.get(b) ?? NULL, key.direction === "DESC", collate));
  }
  if (view.limit !== undefined && view.limit > 0) sorted = sorted.slice(0, view.limit);
  if (!view.groupBy) return { rows: sorted, groups: null };
  onExpression(view.groupBy.property);
  const groups = groupRows(sorted, view.groupBy, view.groupOrder, collate);
  return { rows: groups.flatMap((group) => group.rows), groups };
}

/** Numbers, dates and durations by size; anything else by text, numeric-aware and ignoring case and accents. */
function orderValues(a: Value, b: Value, collate: Collate): number {
  if (a.type === "Number" && b.type === "Number") return a.value - b.value;
  if (a.type === "Date" && b.type === "Date") return a.ms - b.ms;
  if (a.type === "Duration" && b.type === "Duration") return durationMs(a) - durationMs(b);
  return collate(toText(a), toText(b));
}

/**
 * A sort key: empty values last in either direction, except that a checkbox sorts by whether it's checked, so an
 * unchecked box and no value tie (Obsidian's order).
 */
function compareForSort(a: Value, b: Value, descending: boolean, collate: Collate): number {
  const sign = descending ? -1 : 1;
  if (a.type === "Boolean" || b.type === "Boolean") return sign * (Number(isTruthy(a)) - Number(isTruthy(b)));
  if (a.type === "Null" || b.type === "Null") return a.type === b.type ? 0 : a.type === "Null" ? 1 : -1;
  return sign * orderValues(a, b, collate);
}

/**
 * Groups by the value's text (a list `[x]` and a text `x` share a group), sorted by value with the empty group last.
 * `groupOrder` instead lists the shown groups, in order; a listed group without rows is shown empty.
 */
function groupRows(
  rows: readonly RowScope[],
  groupBy: PropertyOrder,
  groupOrder: readonly unknown[] | null | undefined,
  collate: Collate
): RowGroup[] {
  const groups = new Map<string | null, { key: Value | null; rows: RowScope[] }>();
  for (const row of rows) {
    const value = row.property(groupBy.property);
    const id = value.type === "Null" ? null : toText(value);
    const group = groups.get(id) ?? { key: value.type === "Null" ? null : value, rows: [] };
    group.rows.push(row);
    groups.set(id, group);
  }
  if (groupOrder) {
    return groupOrder.map((entry) => {
      const id = entry === null || entry === undefined ? null : String(entry);
      return groups.get(id) ?? { key: id === null ? null : { type: "String", value: id }, rows: [] };
    });
  }
  const sign = groupBy.direction === "DESC" ? -1 : 1;
  return [...groups.values()].sort((a, b) => {
    if (!a.key || !b.key) return a.key === b.key ? 0 : a.key ? -1 : 1;
    return sign * orderValues(a.key, b.key, collate);
  });
}

/** Values with a simple type are equal if their text is equal. This avoids a comparison of all pairs of a long column. */
const SIMPLE_TYPES: ReadonlySet<TypeName> = new Set(["Null", "Boolean", "Number", "String", "URL", "HTML", "Image"]);

function countDistinct(values: readonly Value[], { host, now }: EvaluationContext): number {
  const simple = new Set<string>();
  const others: Value[] = [];
  for (const value of values) {
    if (SIMPLE_TYPES.has(value.type)) simple.add(`${value.type}:${toText(value)}`);
    else if (
      !others.some((other) => other.type === value.type && looseEquals(other, value, (link, from) => host.resolve(link, from), now))
    ) {
      others.push(value);
    }
  }
  return simple.size + others.length;
}

const round2 = (x: number) => Math.round(x * 100) / 100;

/**
 * A summary of a property over rows: a built-in (`Sum`, `Average`, …, `Unique`) or a custom one from the base's
 * `summaries`, a formula over `values`. Unknown names are null.
 */
export function summarize(base: Base, context: EvaluationContext, rows: readonly RowScope[], property: string, summary: string): Value {
  const values = rows.map((row) => row.property(property));
  const numbers = values.filter((v): v is ValueOf<"Number"> => v.type === "Number").map((v) => v.value);
  // Date and checkbox summaries need a column of only dates (or only checkboxes); number summaries take the numbers.
  const filled = values.filter((v) => v.type !== "Null");
  const only = <T extends Value["type"]>(type: T) => (filled.every((v) => v.type === type) ? (filled as ValueOf<T>[]) : []);
  const dates = only("Date").map((v) => v.ms);
  const booleans = only("Boolean").map((v) => v.value);
  const ifNumbers = (f: () => number) => (numbers.length ? num(f()) : NULL);
  const ifRows = (f: () => number) => (rows.length ? num(f()) : NULL);
  const sum = () => numbers.reduce((a, b) => a + b, 0);
  switch (summary) {
    // Only over the numbers, like all other number summaries, to two decimals. Obsidian counts an empty value as 0.
    case "Average":
      return ifNumbers(() => round2(sum() / numbers.length));
    case "Sum":
      return ifNumbers(sum);
    case "Min":
      return ifNumbers(() => minimum(numbers));
    case "Max":
      return ifNumbers(() => maximum(numbers));
    case "Median":
      return ifNumbers(() => {
        const sorted = [...numbers].sort((a, b) => a - b);
        const mid = sorted.length >> 1;
        return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
      });
    case "Stddev":
      return ifNumbers(() => {
        const mean = sum() / numbers.length;
        return round2(Math.sqrt(numbers.reduce((a, x) => a + (x - mean) ** 2, 0) / numbers.length));
      });
    case "Range":
      if (numbers.length) return num(maximum(numbers) - minimum(numbers));
      return dates.length ? { type: "Duration", months: 0, days: 0, ms: maximum(dates) - minimum(dates), anchor: context.now } : NULL;
    case "Earliest":
      return dates.length ? { type: "Date", ms: minimum(dates), time: true } : NULL;
    case "Latest":
      return dates.length ? { type: "Date", ms: maximum(dates), time: true } : NULL;
    case "Checked":
      return booleans.length ? num(booleans.filter(Boolean).length) : NULL;
    case "Unchecked":
      return booleans.length ? num(booleans.filter((b) => !b).length) : NULL;
    case "Empty":
      return ifRows(() => values.filter((v) => v.type === "Null").length);
    case "Filled":
      return ifRows(() => filled.length);
    case "Unique":
      return ifRows(() => countDistinct(values, context));
  }
  const formula = base.summaries && Object.hasOwn(base.summaries, summary) ? base.summaries[summary] : undefined;
  if (formula === undefined) return NULL;
  return new RowScope(context, context.thisPath).evaluate(formula, { values: list(values) });
}
