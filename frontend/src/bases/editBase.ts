import { fullPropertyId, isSameProperty, NAME_COLUMN_ID, propertySettingsKey, viewIds } from "./baseProperties";
import { BaseFileError, parseBase, shortId } from "./engine/format/file";
import { readYaml, YamlSyntaxError } from "./engine/format/yaml";
import type { Base } from "./engine/query/base";
import type { SortKey } from "./protocol";
import { updateYaml } from "./updateYaml";
import { sameValue, toYaml } from "./yamlText";

/** A change of one view. `view` is its position in the file, because views can have the same name. */
export type ViewEdit =
  | { type: "show-column"; columnId: string }
  | { type: "hide-column"; columnId: string }
  /** `before` is the next column after the move. `null` moves the column to the end. */
  | { type: "move-column"; columnId: string; before: string | null }
  | { type: "resize-column"; columnId: string; width: number }
  | { type: "sort"; sort: readonly SortKey[] }
  | { type: "group"; group: SortKey | null }
  /** `summary` is the name in the file, for example `Average` or the name of a summary that the base defines. */
  | { type: "summary"; columnId: string; summary: string | null }
  | { type: "rename-view"; name: string }
  | { type: "duplicate-view"; name: string }
  | { type: "move-view"; to: number }
  | { type: "delete-view" };

export type BaseEdit =
  | (ViewEdit & { view: number })
  | { type: "add-view"; name: string }
  /** The name in all views. An empty name shows the original one again. The notes do not change. */
  | { type: "rename-column"; columnId: string; name: string };

type Raw = Readonly<Record<string, unknown>>;

/** The order of Obsidian. Settings that are not in the list stay where they are. */
const BASE_SETTINGS: readonly string[] = ["filters", "formulas", "properties", "views"];
const VIEW_SETTINGS: readonly string[] = [
  "type",
  "name",
  "filters",
  "groupBy",
  "groupOrder",
  "order",
  "sort",
  "limit",
  "summaries",
  "columnSize",
];
const TABLE = "table";
/** Obsidian shows and writes this view if the base has none. */
const DEFAULT_VIEW: Raw = { type: TABLE, name: "View" };

const isRaw = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
/** In the place of a map, Obsidian reads a list as a map of its indexes. */
const toRaw = (value: unknown): Raw => (typeof value === "object" && value !== null ? { ...value } : {});
const toList = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);
const without = (record: Raw, key: string): Raw => Object.fromEntries(Object.entries(record).filter(([name]) => name !== key));

/** Changes a setting, or removes it if the value is empty. A new setting goes to its position in `order`. */
function withSetting(record: Raw, order: readonly string[], key: string, value: unknown): Raw {
  if (value === undefined || (typeof value === "object" && value !== null && Object.keys(value).length === 0)) return without(record, key);
  if (Object.hasOwn(record, key)) return { ...record, [key]: value };
  const entries = Object.entries(record);
  const rank = order.indexOf(key);
  const rankAt = (index: number) => order.indexOf(entries[index]?.[0] ?? "");
  let position = entries.findLastIndex((_entry, index) => rankAt(index) >= 0 && rankAt(index) < rank) + 1;
  if (position === 0) {
    const next = entries.findIndex((_entry, index) => rankAt(index) > rank);
    position = next < 0 ? entries.length : next;
  }
  return Object.fromEntries([...entries.slice(0, position), [key, value], ...entries.slice(position)]);
}

const isColumn = (columnId: string) => (id: unknown) => typeof id === "string" && fullPropertyId(id) === columnId;

/** The list can contain the same property two times, in the short and in the long form. */
const withoutColumn = (order: readonly unknown[], columnId: string): readonly unknown[] => order.filter((id) => !isColumn(columnId)(id));

function moveColumn(order: readonly unknown[], columnId: string, before: string | null): readonly unknown[] {
  const others = withoutColumn(order, columnId);
  const position = before === null ? -1 : others.findIndex(isColumn(before));
  return others.toSpliced(position < 0 ? others.length : position, 0, order.find(isColumn(columnId)));
}

/** Keeps the original entry of each property, for example with its spelling or with a setting that Sambee does not know. */
function toRawSort(known: readonly unknown[], sort: readonly SortKey[]): readonly Raw[] {
  return sort.map(({ columnId, descending }) => {
    const entry = known
      .filter(isRaw)
      .find(({ property }) => typeof property === "string" && isSameProperty(fullPropertyId(property), columnId));
    return { ...(entry ?? { property: shortId(columnId) }), direction: descending ? "DESC" : "ASC" };
  });
}

function withGroup(view: Raw, group: SortKey | null): Raw {
  const known = toRaw(view["groupBy"]);
  const [next] = group ? toRawSort([known], [group]) : [];
  if (next && next["property"] === known["property"] && next["direction"] === known["direction"]) return view;
  // The fixed order contains the values of the old property, and it would hide the new direction.
  return withSetting(without(view, "groupOrder"), VIEW_SETTINGS, "groupBy", next);
}

function editView(view: Raw, edit: ViewEdit): Raw {
  // Obsidian shows the name if the view has no list of columns.
  const order = toList(view["order"]).length > 0 ? toList(view["order"]) : [NAME_COLUMN_ID];
  const isShown = "columnId" in edit && order.some(isColumn(edit.columnId));
  const set = (key: string, value: unknown) => withSetting(view, VIEW_SETTINGS, key, value);
  const setForColumn = (key: string, columnId: string, newKey: string, value: unknown) => {
    const known = toRaw(view[key]);
    // If the file contains the short and the long form, the last one is valid.
    const names = Object.keys(known).filter(isColumn(columnId));
    return set(key, value === null ? names.reduce(without, known) : { ...known, [names.at(-1) ?? newKey]: value });
  };
  switch (edit.type) {
    case "show-column":
      return isShown ? view : set("order", [...order, shortId(edit.columnId)]);
    case "hide-column":
      return isShown ? set("order", withoutColumn(order, edit.columnId)) : view;
    case "move-column":
      return isShown ? set("order", moveColumn(order, edit.columnId, edit.before)) : view;
    case "resize-column":
      return setForColumn("columnSize", edit.columnId, edit.columnId, Math.round(edit.width));
    case "sort":
      return set("sort", toRawSort(toList(view["sort"]), edit.sort));
    case "group":
      return withGroup(view, edit.group);
    case "summary":
      return setForColumn("summaries", edit.columnId, shortId(edit.columnId), edit.summary);
    case "rename-view":
      return { ...view, name: edit.name };
    default:
      return view;
  }
}

function editViews(views: readonly unknown[], edit: ViewEdit & { view: number }): readonly unknown[] {
  const view = views[edit.view];
  if (!isRaw(view)) throw new Error(`The base has no view ${edit.view + 1}.`);
  switch (edit.type) {
    case "duplicate-view":
      return views.toSpliced(edit.view + 1, 0, { ...view, name: edit.name });
    case "move-view":
      return views.toSpliced(edit.view, 1).toSpliced(edit.to, 0, view);
    case "delete-view":
      if (views.length === 1) throw new Error("The last view of a base cannot be deleted.");
      return views.toSpliced(edit.view, 1);
    default:
      return views.with(edit.view, editView(view, edit));
  }
}

function renameColumn(raw: Raw, columnId: string, name: string): Raw {
  const properties = toRaw(raw["properties"]);
  const known = propertySettingsKey(properties as Base["properties"], columnId);
  if (known === null && !name) return raw;
  const key = known ?? columnId;
  const settings = withSetting(toRaw(properties[key]), [], "displayName", name || undefined);
  return withSetting(raw, BASE_SETTINGS, "properties", withSetting(properties, [], key, settings));
}

function editSettings(raw: Raw, edit: BaseEdit): Raw {
  if (edit.type === "rename-column") return renameColumn(raw, edit.columnId, edit.name);
  const known = toList(raw["views"]);
  const views = known.length > 0 ? known : [DEFAULT_VIEW];
  const next = edit.type === "add-view" ? [...views, { type: TABLE, name: edit.name }] : editViews(views, edit);
  return sameValue(views, next) ? raw : withSetting(raw, BASE_SETTINGS, "views", next);
}

/**
 * Changes one setting in the text of a base. Comments, unknown settings, and expressions keep their text. Returns `null` if
 * the layout of the file does not permit this. Then the user can change the text only by hand.
 */
export function editBase(text: string, edit: BaseEdit): string | null {
  try {
    const raw = toRaw(readYaml(text).value);
    const next = editSettings(raw, edit);
    if (next === raw) return text;
    const result = updateYaml(text, next);
    // Nobody can show a base with an invalid setting, so Sambee must never write one.
    if (result !== null) parseBase(result);
    return result;
  } catch (error) {
    if (error instanceof BaseFileError || error instanceof YamlSyntaxError) return null;
    throw error;
  }
}

/**
 * The same change for a base that Sambee can only show. The result loses the comments and the layout of the file, so nobody
 * must write it into the file.
 */
export const editShownBase = (text: string, edit: BaseEdit): string => toYaml(editSettings(toRaw(readYaml(text).value), edit));

/** A name that no view has yet, for example `View 2`. */
export function unusedViewName(base: Base, name: string): string {
  const used = new Set((base.views ?? []).map((view) => view.name));
  let result = name;
  for (let number = 2; used.has(result); number += 1) result = `${name} ${number}`;
  return result;
}

/** The position of a view in the file, or -1. */
export const findViewIndex = (base: Base, viewId: string): number => viewIds(base.views ?? []).indexOf(viewId);
