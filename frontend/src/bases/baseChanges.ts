import { propertyLabel, viewColumnIds, viewIds } from "./baseProperties";
import type { BaseEdit } from "./editBase";
import type { Base, BaseView } from "./engine/query/base";
import { sameValue } from "./yamlText";

/** The differences between the saved base and the one with the changes of the user. */
export interface BaseChanges {
  /** IDs of the new and the changed views. */
  views: ReadonlySet<string>;
  hasDeletedViews: boolean;
  /** Sambee asks before these changes get lost. */
  areLarge: boolean;
  origins: ViewOrigins;
}

/**
 * The position of each view in the saved base, or `null` for a new view. A name is not sufficient to find the saved view,
 * because the user can rename one view, and delete another one.
 */
export type ViewOrigins = readonly (number | null)[];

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

/** Finds the views by their names, because nothing else is known about the changes between the two bases. */
export function findViewOrigins(saved: Base | null, changed: Base): ViewOrigins {
  const savedIds = saved ? viewIds(viewsOf(saved)) : [];
  return viewIds(viewsOf(changed)).map((id) => (savedIds.includes(id) ? savedIds.indexOf(id) : null));
}

/** The origins after one more change. */
export function editViewOrigins(origins: ViewOrigins, edit: BaseEdit): ViewOrigins {
  switch (edit.type) {
    case "add-view":
      return [...origins, null];
    case "duplicate-view":
      return origins.toSpliced(edit.view + 1, 0, null);
    case "move-view":
      return origins.toSpliced(edit.view, 1).toSpliced(edit.to, 0, origins[edit.view] ?? null);
    case "delete-view":
      return origins.toSpliced(edit.view, 1);
    default:
      return origins;
  }
}

/** Returns `null` if there is no difference. `saved` is `null` if the file has an error, so the complete base is new. */
export function compareBases(saved: Base | null, changed: Base, origins = findViewOrigins(saved, changed)): BaseChanges | null {
  const views = viewsOf(changed);
  const ids = viewIds(views);
  if (saved === null) return { views: new Set(ids), hasDeletedViews: false, areLarge: true, origins };
  if (sameValue(saved, changed)) return null;
  const savedViews = viewsOf(saved);
  // A new or a deleted view must not count as a new position of the other views.
  const order = origins.filter((origin) => origin !== null);
  const savedOrder = order.toSorted((left, right) => left - right);
  const isSame = (index: number): boolean => {
    const origin = origins[index] ?? null;
    return (
      origin !== null &&
      savedOrder[order.indexOf(origin)] === origin &&
      sameValue(appearanceOf(saved, savedViews[origin]), appearanceOf(changed, views[index]))
    );
  };
  return {
    views: new Set(ids.filter((_id, index) => !isSame(index))),
    hasDeletedViews: order.length < savedViews.length,
    areLarge: !sameValue(withoutSmallSettings(saved), withoutSmallSettings(changed)),
    origins,
  };
}

/** True if a view other than the one on the screen also has changes. */
export const changesOtherViews = ({ views, hasDeletedViews }: Pick<BaseChanges, "views" | "hasDeletedViews">, viewId: string): boolean =>
  hasDeletedViews || [...views].some((id) => id !== viewId);
