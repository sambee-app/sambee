import type { Base, BaseView, PropertyOrder } from "./engine/query/base";
import { type ColumnSource, type SortKey, SUMMARY_KINDS, type SummaryKind, splitPropertyId } from "./protocol";

/** Names and identifiers in a base. The worker and the page read them in the same way. */

export const NAME_COLUMN_ID = "file.name";
const COLUMN_SOURCES: ReadonlySet<string> = new Set<ColumnSource>(["note", "file", "formula"]);

/** `status` and `note.status` are the same property. The table always uses the long form. */
export const fullPropertyId = (id: string): string =>
  COLUMN_SOURCES.has(id.split(".", 1)[0] ?? "") && id.includes(".") ? id : `note.${id}`;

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

export const toSortKeys = (sort: readonly PropertyOrder[] | undefined): SortKey[] =>
  (sort ?? []).map(({ property, direction }) => ({ columnId: fullPropertyId(property), descending: direction === "DESC" }));

/** The names of the summaries in the file, for example `Average`. */
export const summaryName = (kind: SummaryKind): string => kind.charAt(0).toUpperCase() + kind.slice(1);
export const SUMMARY_KIND_BY_NAME: ReadonlyMap<string, SummaryKind> = new Map(SUMMARY_KINDS.map((kind) => [summaryName(kind), kind]));

/** The columns of a view. The name is always the first one, because it opens the note. */
export const viewColumnIds = ({ order = [] }: BaseView): string[] => [...new Set([NAME_COLUMN_ID, ...order.map(fullPropertyId)])];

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
