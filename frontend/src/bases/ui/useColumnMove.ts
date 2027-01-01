import { type PointerEvent as ReactPointerEvent, type RefObject, useEffect, useRef, useState } from "react";
import type { BaseColumn } from "../protocol";

/** A shorter movement is a click. */
const DRAG_THRESHOLD_PX = 4;
/** Near the edge of the table, the other columns scroll into view. */
const SCROLL_AREA_PX = 48;
const SCROLL_STEP_PX = 12;
const MOUSE_BUTTON_MAIN = 0;

interface ColumnMoveOptions {
  enabled: boolean;
  isRtl: boolean;
  /** The element that scrolls. */
  grid: RefObject<HTMLElement | null>;
  columns: readonly BaseColumn[];
  widths: readonly number[];
  /** `before` is the next column after the move. `null` is the end. */
  onMove: (columnId: string, before: string | null) => void;
}

interface ColumnMove {
  columnId: string;
  /** Distance of the target from the start of the table, in pixels. */
  target: number;
}

/** Moves a column when the user drags its header with a mouse or a pen. Touch scrolls the table, so it uses the column menu. */
export function useColumnMove({ enabled, isRtl, grid, columns, widths, onMove }: ColumnMoveOptions) {
  const [move, setMove] = useState<ColumnMove | null>(null);
  const cancel = useRef<(() => void) | null>(null);
  useEffect(() => () => cancel.current?.(), []);

  const start = (event: ReactPointerEvent, index: number) => {
    const column = columns[index];
    const table = grid.current;
    // The first column is always the name.
    if (!enabled || !table || !column || index === 0) return;
    if (event.button !== MOUSE_BUTTON_MAIN || event.pointerType === "touch") return;
    const { pointerId, clientX: startX } = event;
    const nameWidth = widths[0] ?? 0;
    const edges = [0];
    for (const width of widths) edges.push((edges.at(-1) ?? 0) + width);
    let pointerX = startX;
    let position = index;
    let frame: number | null = null;

    /** Distance from the visible start of the table. */
    const pointerOffset = () => {
      const { left, right } = table.getBoundingClientRect();
      return isRtl ? right - pointerX : pointerX - left;
    };
    const update = () => {
      const offset = pointerOffset() + Math.abs(table.scrollLeft);
      position = edges.reduce(
        (nearest, edge, candidate) =>
          candidate > 0 && Math.abs(edge - offset) < Math.abs((edges[nearest] ?? 0) - offset) ? candidate : nearest,
        1
      );
      setMove({ columnId: column.id, target: edges[position] ?? 0 });
    };
    const scroll = () => {
      const offset = pointerOffset();
      const direction = offset < nameWidth + SCROLL_AREA_PX ? -1 : offset > table.clientWidth - SCROLL_AREA_PX ? 1 : 0;
      if (direction !== 0) {
        table.scrollLeft += direction * SCROLL_STEP_PX * (isRtl ? -1 : 1);
        update();
      }
      frame = requestAnimationFrame(scroll);
    };
    const handleMove = (moved: PointerEvent) => {
      if (moved.pointerId !== pointerId) return;
      pointerX = moved.clientX;
      if (frame === null) {
        if (Math.abs(pointerX - startX) < DRAG_THRESHOLD_PX) return;
        // The header can disappear while the table scrolls, but the table stays.
        table.setPointerCapture(pointerId);
        frame = requestAnimationFrame(scroll);
      }
      update();
    };
    const end = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", handleMove);
      window.removeEventListener("pointerup", drop);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("keydown", handleKey, { capture: true });
      cancel.current = null;
      setMove(null);
    };
    const drop = () => {
      const hasMoved = frame !== null;
      end();
      if (!hasMoved) return;
      // The browser also sends a click, which would open the menu of a column.
      const ignore = (click: Event) => click.stopPropagation();
      window.addEventListener("click", ignore, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", ignore, { capture: true }));
      if (position !== index && position !== index + 1) onMove(column.id, columns[position]?.id ?? null);
    };
    const handleKey = (key: KeyboardEvent) => {
      if (key.key !== "Escape" || frame === null) return;
      key.preventDefault();
      key.stopPropagation();
      end();
    };
    cancel.current?.();
    cancel.current = end;
    window.addEventListener("pointermove", handleMove);
    window.addEventListener("pointerup", drop);
    window.addEventListener("pointercancel", end);
    window.addEventListener("keydown", handleKey, { capture: true });
  };
  return { move, start };
}
