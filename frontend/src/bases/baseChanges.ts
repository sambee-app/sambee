import { propertyLabel, viewColumnIds, viewIds } from "./baseProperties";
import type { Base, BaseView } from "./engine/query/base";
import { sameValue } from "./yamlText";

/** The differences between the saved base and the one with the changes of the user. */
export interface BaseChanges {
  /** IDs of the new and the changed views. */
  views: ReadonlySet<string>;
  hasDeletedViews: boolean;
  /** Sambee asks before these changes get lost. */
  areLarge: boolean;
}

/** Users change these settings often and only for a moment. A question after each quick sort would be annoying. */
const SMALL_SETTINGS: ReadonlySet<string> = new Set(["sort", "groupBy", "groupOrder", "order", "columnSize"]);

const viewsOf = ({ views = [] }: Base): readonly BaseView[] => views;

const withoutSmallSettings = (base: Base): unknown => ({
  ...base,
  views: viewsOf(base).map((view) => Object.entries(view).filter(([name]) => !SMALL_SETTINGS.has(name))),
});

/** The settings of a view, and the names of its columns, which all views share. */
const appearanceOf = (base: Base, view: BaseView | undefined): unknown =>
  view && [view, viewColumnIds(view).map((id) => propertyLabel(base, id))];

/** Returns `null` if there is no difference. `saved` is `null` if the file has an error, so the complete base is new. */
export function compareBases(saved: Base | null, changed: Base): BaseChanges | null {
  const ids = viewIds(viewsOf(changed));
  if (saved === null) return { views: new Set(ids), hasDeletedViews: false, areLarge: true };
  if (sameValue(saved, changed)) return null;
  const savedIds = viewIds(viewsOf(saved));
  // A new or a deleted view must not count as a new position of the other views.
  const savedOrder = savedIds.filter((id) => ids.includes(id));
  const order = ids.filter((id) => savedIds.includes(id));
  const isSame = (id: string, index: number): boolean =>
    savedOrder.indexOf(id) === order.indexOf(id) &&
    sameValue(appearanceOf(saved, viewsOf(saved)[savedIds.indexOf(id)]), appearanceOf(changed, viewsOf(changed)[index]));
  return {
    views: new Set(ids.filter((id, index) => !isSame(id, index))),
    hasDeletedViews: ids.length < savedIds.length,
    areLarge: !sameValue(withoutSmallSettings(saved), withoutSmallSettings(changed)),
  };
}

/** True if a view other than the one on the screen also has changes. */
export const changesOtherViews = ({ views, hasDeletedViews }: BaseChanges, viewId: string): boolean =>
  hasDeletedViews || [...views].some((id) => id !== viewId);
