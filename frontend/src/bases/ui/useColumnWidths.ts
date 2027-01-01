import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BaseColumn, BaseRow } from "../protocol";
import type { CellFormatter } from "../values";
import { cellText } from "./baseText";
import {
  clampColumnWidth,
  fittedColumnWidth,
  fixedWidth,
  largerNeed,
  limitNeed,
  measureColumn,
  shareWidth,
  type TextMeasurers,
  type WidthNeed,
} from "./columnWidths";
import { BASE_TABLE } from "./tableConstants";
import type { LoadedView } from "./useBaseData";

/** Widths by column ID. */
type Widths = Readonly<Record<string, number>>;

/** What the columns need, by column ID. */
interface MeasuredNeeds {
  viewId: string;
  needs: Readonly<Record<string, WidthNeed>>;
  /** The notes were not complete, so the columns must be measured again. */
  early: boolean;
}

export interface ColumnWidthMemory {
  measured: MeasuredNeeds;
  /** Widths that the user changed. */
  user: Widths;
}

const NO_WIDTHS: Widths = {};
const NOT_MEASURED: MeasuredNeeds = { viewId: "", needs: {}, early: false };

interface ColumnWidthOptions {
  view: LoadedView | null;
  /** All columns of the view with translated names, also the hidden ones. */
  columns: readonly BaseColumn[];
  hiddenColumns: ReadonlySet<string>;
  rows: readonly BaseRow[];
  memory: ColumnWidthMemory | null;
  /** On narrow screens, the first column must leave space for the others. */
  isPhone: boolean;
  surface: RefObject<HTMLElement | null>;
  format: CellFormatter;
  measure: TextMeasurers;
}

/** The widths of the visible columns. Until the user changes a width, they depend on the content and the table width. */
export function useColumnWidths(options: ColumnWidthOptions) {
  const { view, columns, hiddenColumns, rows, memory, isPhone, surface, format, measure } = options;
  const { t } = useTranslation();
  const [user, setUser] = useState(memory?.user ?? NO_WIDTHS);
  const measured = useRef(memory?.measured ?? NOT_MEASURED);
  const tableWidth = useTableWidth(surface);

  // The needs stay the same when values change, so that the columns do not move.
  const needs = useMemo(() => {
    if (!view) return [];
    const last = measured.current.viewId === view.viewId ? measured.current : NOT_MEASURED;
    const isEarly = view.settings.early ?? false;
    const known: Record<string, WidthNeed> = {};
    const result = columns.map((column, index) => {
      const before = last.needs[column.id];
      if (before && !last.early) {
        known[column.id] = before;
        return before;
      }
      const summary = view.result.summaries[column.id];
      const summaryText = summary ? cellText(t, format, summary.value) : null;
      const need = measureColumn(column, index, view.rows, summaryText, format, measure);
      const larger = before && isEarly ? largerNeed(before, need) : need;
      if (view.rows.length > 0) known[column.id] = larger;
      return larger;
    });
    measured.current = { viewId: view.viewId, needs: known, early: isEarly };
    return result;
  }, [view, columns, format, measure, t]);

  const widths = useMemo(() => {
    const nameLimit = isPhone && tableWidth > 0 ? Math.floor(tableWidth * BASE_TABLE.NAME_MAX_SHARE_COMPACT) : Number.POSITIVE_INFINITY;
    const visible = columns.flatMap((column, index) => {
      if (hiddenColumns.has(column.id)) return [];
      const chosen = user[column.id] ?? column.width;
      const need = chosen === undefined ? (needs[index] ?? fixedWidth(BASE_TABLE.MIN_COLUMN_WIDTH_PX)) : fixedWidth(chosen);
      return [index === 0 ? limitNeed(need, nameLimit) : need];
    });
    return shareWidth(visible, tableWidth);
  }, [columns, hiddenColumns, needs, user, isPhone, tableWidth]);

  // All other columns keep their widths from now on. Otherwise, they would move while the user drags one edge.
  const resize = (columnId: string, width: number) => {
    const visible = columns.filter(({ id }) => !hiddenColumns.has(id));
    const shown = Object.fromEntries(visible.map(({ id }, index) => [id, widths[index] ?? BASE_TABLE.MIN_COLUMN_WIDTH_PX]));
    setUser((current) => ({ ...shown, ...current, [columnId]: clampColumnWidth(width) }));
  };
  return {
    widths,
    isChanged: user !== NO_WIDTHS,
    resize,
    /** The width at which all content of the column fits. */
    fittedWidth: (columnId: string): number | null => {
      const index = columns.findIndex(({ id }) => id === columnId);
      const column = columns[index];
      return column ? fittedColumnWidth(column, index, rows, format, measure) : null;
    },
    reset: () => setUser(NO_WIDTHS),
    /** For the return from a note. */
    remember: (): ColumnWidthMemory => ({ measured: measured.current, user }),
  };
}

/** Some systems draw scroll bars on top of the content. Then the width is 0. */
function measureScrollbarWidth(parent: HTMLElement): number {
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;visibility:hidden;overflow:scroll;width:100px;height:100px";
  parent.append(probe);
  const width = probe.offsetWidth - probe.clientWidth;
  probe.remove();
  return width;
}

/**
 * The width for the columns, or 0 if it is not known. It never includes the vertical scroll bar. Otherwise, the columns
 * would move when a search removes the scroll bar.
 */
function useTableWidth(surface: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const element = surface.current;
    if (!element) return;
    // The zoom of the browser changes both widths.
    const update = () => setWidth(Math.max(0, element.clientWidth - measureScrollbarWidth(element)));
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [surface]);
  return width;
}
