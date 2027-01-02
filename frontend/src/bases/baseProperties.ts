import type { Base, BaseView, PropertyOrder } from "./engine/query/base";
import { type ColumnSource, type ColumnWidths, type SortKey, SUMMARY_KINDS, type SummaryKind, splitPropertyId } from "./protocol";

/** Names and identifiers in a base. The worker and the page read them in the same way. */

export const NAME_COLUMN_ID = "file.name";
const COLUMN_SOURCES: ReadonlySet<string> = new Set<ColumnSource>(["note", "file", "formula"]);

/** `status` and `note.status` are the same property. The table always uses the long form. */
export const fullPropertyId = (id: string): string =>
  COLUMN_SOURCES.has(id.split(".", 1)[0] ?? "") && id.includes(".") ? id : `note.${id}`;

/** Obsidian does not distinguish `status` and `Status`. Two IDs of the same property have the same key. */
export const propertyKey = (id: string): string => (splitPropertyId(id).source === "note" ? id.toLowerCase() : id);
export const isSameProperty = (left: string, right: string): boolean => propertyKey(left) === propertyKey(right);

/** Users choose the names, so a name can also be a member of every object, for example `constructor`. */
export const ownValue = <Item>(record: Readonly<Record<string, Item>> | null | undefined, name: string): Item | undefined =>
  record && Object.hasOwn(record, name) ? record[name] : undefined;

/** The key of a property in the `properties` of a base. Obsidian also reads the name of a note property without `note.`. */
export function propertySettingsKey(properties: Base["properties"], id: string): string | null {
  const { source, name } = splitPropertyId(id);
  const keys = source === "note" ? [id, name] : [id];
  return keys.find((key) => ownValue(properties, key) !== undefined) ?? null;
}

/** The name of a column. It is empty for a fact about the file, because only the page has the translations. */
export function propertyLabel({ properties }: Base, id: string): string {
  const key = propertySettingsKey(properties, id);
  const displayName = key === null ? undefined : ownValue(properties, key)?.["displayName"];
  if (typeof displayName === "string" && displayName) return displayName;
  const { source, name } = splitPropertyId(id);
  return source === "file" ? "" : name;
}

const toSortKeys = (sort: readonly PropertyOrder[] | undefined): SortKey[] =>
  (sort ?? []).map(({ property, direction }) => ({ columnId: fullPropertyId(property), descending: direction === "DESC" }));

/**
 * The sort order and the group of a view. The file can write one property in different ways, for example `Status` in the
 * columns and `status` in the sort order. Here, each property has only one ID, so that all controls find it.
 */
export function viewOrder(view: BaseView): { sort: readonly SortKey[]; group: SortKey | null } {
  const sort = toSortKeys(view.sort);
  const group = toSortKeys(view.groupBy && [view.groupBy]);
  const ids = [...viewColumnIds(view), ...[...sort, ...group].map(({ columnId }) => columnId)];
  const withSameId = (key: SortKey): SortKey => ({ ...key, columnId: ids.find((id) => isSameProperty(id, key.columnId)) ?? key.columnId });
  return {
    // The same property again has no effect on the order.
    sort: sort.map(withSameId).filter((key, index, keys) => keys.findIndex(({ columnId }) => columnId === key.columnId) === index),
    group: group.map(withSameId)[0] ?? null,
  };
}

/** The names of the summaries in the file, for example `Average`. */
export const summaryName = (kind: SummaryKind): string => kind.charAt(0).toUpperCase() + kind.slice(1);
export const SUMMARY_KIND_BY_NAME: ReadonlyMap<string, SummaryKind> = new Map(SUMMARY_KINDS.map((kind) => [summaryName(kind), kind]));

/** The columns of a view. The name is always the first one, because it opens the note. */
export const viewColumnIds = ({ order = [] }: BaseView): string[] => [...new Set([NAME_COLUMN_ID, ...order.map(fullPropertyId)])];

/** The widths in the file. Other programs can write any value there. */
export function viewColumnWidths({ columnSize }: BaseView): ColumnWidths {
  const sizes: [string, unknown][] = typeof columnSize === "object" && columnSize !== null ? Object.entries(columnSize) : [];
  return Object.fromEntries(sizes.flatMap(([id, width]) => (typeof width === "number" && width > 0 ? [[fullPropertyId(id), width]] : [])));
}

/** Views can have the same name, and their position can change. */
export function viewIds(views: readonly Pick<BaseView, "name">[]): string[] {
  const counts = new Map<string, number>();
  return views.map(({ name }) => {
    const count = (counts.get(name) ?? 0) + 1;
    counts.set(name, count);
    return count === 1 ? name : `${name}\n${count}`;
  });
}

export interface NamedView {
  id: string;
  name: string;
}

export function namedViews({ views = [] }: Base): NamedView[] {
  const ids = viewIds(views);
  return views.map(({ name }, index) => ({ id: ids[index] ?? name, name }));
}
