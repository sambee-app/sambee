import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { BaseColumn, BaseRow } from "../protocol";
import type { CellFormatter } from "../values";
import { cellText, summaryLabel } from "./baseText";
import { BASE_TABLE } from "./tableConstants";
import { clampColumnWidth, fittedColumnWidth, initialColumnWidth, type TextMeasurer } from "./tableModel";
import type { LoadedView } from "./useBaseData";

type Widths = Readonly<Record<string, number>>;

/** Widths by column ID. */
export interface ColumnWidthMemory {
  viewId: string;
  /** Widths that depend on the first rows. */
  first: Widths;
  /** Widths that the user changed. */
  user: Widths;
}

const NO_WIDTHS: Widths = {};

interface ColumnWidthOptions {
  view: LoadedView | null;
  /** The columns with translated names. */
  columns: readonly BaseColumn[];
  rows: readonly BaseRow[];
  memory: ColumnWidthMemory | null;
  /** On narrow screens, the first column must leave space for the others. */
  isPhone: boolean;
  surface: RefObject<HTMLElement | null>;
  format: CellFormatter;
  measure: TextMeasurer;
}

export function useColumnWidths({ view, columns, rows, memory, isPhone, surface, format, measure }: ColumnWidthOptions) {
  const { t } = useTranslation();
  const [user, setUser] = useState(memory?.user ?? NO_WIDTHS);
  // The widths stay the same when values change. Only during the first reading of the notes, they grow with new values.
  const first = useRef<{ viewId: string; widths: Record<string, number>; early: boolean }>({
    viewId: memory?.viewId ?? "",
    widths: { ...memory?.first },
    early: false,
  });
  const surfaceWidth = useElementWidth(surface);
  const widths = useMemo(() => {
    if (!view) return [];
    if (first.current.viewId !== view.viewId) first.current = { viewId: view.viewId, widths: {}, early: false };
    const { widths: known, early } = first.current;
    first.current.early = view.settings.early ?? false;
    return columns.map((column, index) => {
      const chosen = user[column.id] ?? column.width;
      if (chosen !== undefined) return chosen;
      if (view.rows.length === 0) return known[column.id] ?? BASE_TABLE.MIN_COLUMN_WIDTH_PX;
      const summary = view.result.summaries[column.id];
      const summaryText = summary ? `${summaryLabel(t, summary)} ${cellText(t, format, summary.value)}` : "";
      const before = known[column.id];
      if (before !== undefined && !early) return before;
      const width = Math.max(before ?? 0, initialColumnWidth(column, index, view.rows, summaryText, format, measure));
      known[column.id] = width;
      return width;
    });
  }, [view, columns, user, format, measure, t]);
  const shown = useMemo(() => {
    const maximum = surfaceWidth * BASE_TABLE.NAME_MAX_SHARE_COMPACT;
    return isPhone && maximum > 0 ? widths.map((width, index) => (index === 0 ? Math.min(width, Math.floor(maximum)) : width)) : widths;
  }, [widths, isPhone, surfaceWidth]);

  const resize = (columnId: string, width: number) => setUser((current) => ({ ...current, [columnId]: clampColumnWidth(width) }));
  return {
    widths: shown,
    isChanged: user !== NO_WIDTHS,
    resize,
    fit: (columnId: string) => {
      const index = columns.findIndex(({ id }) => id === columnId);
      const column = columns[index];
      if (column) resize(columnId, fittedColumnWidth(column, index, rows, format, measure));
    },
    reset: () => setUser(NO_WIDTHS),
    /** For the return from a note. */
    remember: (): ColumnWidthMemory => ({ viewId: first.current.viewId, first: first.current.widths, user }),
  };
}

function useElementWidth(ref: RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useEffect(() => {
    const element = ref.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => setWidth(entry?.contentRect.width ?? 0));
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}
