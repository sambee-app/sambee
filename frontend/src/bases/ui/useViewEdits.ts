import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { logger } from "../../services/logger";
import { type NamedView, namedViews, toSortKeys, viewColumnIds } from "../baseProperties";
import { findViewIndex, type ViewEdit } from "../editBase";
import type { Base, BaseView } from "../engine/query/base";
import type { BaseColumn, SortKey } from "../protocol";
import type { CellType } from "../values";
import type { BaseEditing } from "./useBaseEditing";
import { propertyColumn, propertyOptions } from "./viewOptions";

const LOG_COMPONENT = "bases";

/** The current view in **Edit view**. It contains the unsaved changes, also before the table shows their results. */
export interface ViewEdits {
  base: Base;
  view: BaseView;
  /** The position of the view in the base. */
  index: number;
  views: readonly NamedView[];
  /** The first one is always the name. */
  columns: readonly BaseColumn[];
  sort: readonly SortKey[];
  group: SortKey | null;
  /** No change is possible now, for example while a save runs. */
  isLocked: boolean;
  /** All properties that the view can use. The ones in `first` come first. */
  options: (first: readonly string[]) => readonly BaseColumn[];
  /** Returns the changed base, or `null` if the change is not possible. Then the user already got the reason. */
  change: (edit: ViewEdit) => Base | null;
}

interface ViewEditsOptions {
  editing: BaseEditing | undefined;
  viewId: string;
  /** The columns in the results. */
  shown: readonly BaseColumn[];
  /** The results contain all notes that Sambee read until now. The value changes with each update of the notes. */
  notesVersion: number | null;
}

/** `null` outside of **Edit view**. */
export function useViewEdits({ editing, viewId, shown, notesVersion }: ViewEditsOptions): ViewEdits | null {
  const { t } = useTranslation();
  const [noteNames, setNoteNames] = useState<readonly string[]>([]);
  /** A hidden column keeps the icon that the user saw. */
  const types = useRef(new Map<string, CellType | null>());
  for (const { id, type } of shown) types.current.set(id, type);
  const base = editing?.base ?? null;
  const isEditing = base !== null;
  const readNames = useEffectEvent(async () => editing?.propertyNames() ?? []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Other notes and other views have other properties.
  useEffect(() => {
    if (!isEditing) return;
    let isCurrent = true;
    readNames().then(
      (names) => isCurrent && setNoteNames(names),
      // The lists still contain the properties of the view, the formulas, and the facts about the file.
      (error: unknown) => logger.warn("The names of the properties are not available.", { error }, LOG_COMPONENT)
    );
    return () => {
      isCurrent = false;
    };
  }, [isEditing, viewId, notesVersion]);

  if (!editing || !base) return null;
  const index = findViewIndex(base, viewId);
  const view = base.views?.[index];
  // For a moment, the table can still show a view that another program removed.
  if (!view) return null;
  return {
    base,
    view,
    index,
    views: namedViews(base),
    columns: viewColumnIds(view).map((id) => propertyColumn(t, base, id, types.current)),
    sort: toSortKeys(view.sort),
    group: toSortKeys(view.groupBy && [view.groupBy])[0] ?? null,
    isLocked: !editing.canChange,
    options: (first) => propertyOptions(t, base, { first, noteNames, types: types.current }),
    change: (edit) => editing.change({ ...edit, view: index }),
  };
}
