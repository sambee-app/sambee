import type React from "react";
import { type RefObject, useCallback, useEffect, useRef } from "react";
import { PANE_TAB_BAR } from "../../theme/constants";

interface PaneTabPanGesturesOptions {
  barRef: RefObject<HTMLElement | null>;
  /** True while tabs overflow and the bar accepts input. */
  enabled: boolean;
  isRtl: boolean;
  /** Number of tabs that one wheel "page" moves. */
  visibleCount: number;
  /** Moves the visible tab window. Positive values reveal later tabs. */
  onPan: (tabDelta: number) => void;
}

interface SwipeState {
  pointerId: number;
  startX: number;
  startY: number;
  /** X position up to which horizontal travel was already converted to steps. */
  anchorX: number;
  locked: boolean;
}

type StripPointerHandler = (event: React.PointerEvent<HTMLElement>) => void;

export interface PaneTabPanGestureHandlers {
  onPointerDown: StripPointerHandler;
  onPointerMove: StripPointerHandler;
  onPointerUp: StripPointerHandler;
  onPointerCancel: StripPointerHandler;
  onLostPointerCapture: StripPointerHandler;
  onClickCapture: (event: React.MouseEvent<HTMLElement>) => void;
}

/** Returns the wheel distance toward later tabs. */
function getWheelDeltaPx(event: WheelEvent, visibleCount: number, isRtl: boolean): number {
  // Read deltaMode first. Firefox converts line deltas to pixels if a page reads the deltas before the mode.
  const { deltaMode } = event;
  const { deltaX, deltaY } = event;
  const isHorizontal = Math.abs(deltaX) > Math.abs(deltaY);
  // Horizontal deltas are physical, so right-to-left layouts invert them. Scrolling down always means later tabs.
  const delta = isHorizontal ? (isRtl ? -deltaX : deltaX) : deltaY;
  if (deltaMode === WheelEvent.DOM_DELTA_LINE) {
    return delta * PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX;
  }
  if (deltaMode === WheelEvent.DOM_DELTA_PAGE) {
    return delta * PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX * visibleCount;
  }
  return delta;
}

/**
 * Pans the visible tab window with the mouse wheel on the tab bar and with horizontal touch swipes on the tab strip.
 *
 * Attach the returned handlers to the strip container. It must stay mounted while tabs under the finger unmount.
 */
export function usePaneTabPanGestures({
  barRef,
  enabled,
  isRtl,
  visibleCount,
  onPan,
}: PaneTabPanGesturesOptions): PaneTabPanGestureHandlers {
  const wheelRef = useRef({ delta: 0, lastEventAt: 0 });
  const swipeRef = useRef<SwipeState | null>(null);
  const suppressClickTimerRef = useRef<number | null>(null);

  useEffect(() => {
    const bar = barRef.current;
    if (!bar || !enabled) {
      return;
    }

    const wheel = wheelRef.current;
    wheel.delta = 0;
    const handleWheel = (event: WheelEvent) => {
      if (event.ctrlKey) {
        return;
      }
      event.preventDefault();

      const now = performance.now();
      if (now - wheel.lastEventAt > PANE_TAB_BAR.WHEEL_IDLE_RESET_MS) {
        wheel.delta = 0;
      }
      wheel.lastEventAt = now;

      wheel.delta += getWheelDeltaPx(event, visibleCount, isRtl);
      const steps = Math.trunc(wheel.delta / PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX);
      if (steps !== 0) {
        wheel.delta -= steps * PANE_TAB_BAR.WHEEL_STEP_THRESHOLD_PX;
        onPan(steps);
      }
    };

    // React attaches wheel listeners as passive, so preventDefault needs a native listener.
    bar.addEventListener("wheel", handleWheel, { passive: false });
    return () => bar.removeEventListener("wheel", handleWheel);
  }, [barRef, enabled, isRtl, onPan, visibleCount]);

  const clearClickSuppression = useCallback(() => {
    if (suppressClickTimerRef.current !== null) {
      window.clearTimeout(suppressClickTimerRef.current);
      suppressClickTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearClickSuppression, [clearClickSuppression]);

  useEffect(() => {
    if (!enabled) {
      swipeRef.current = null;
    }
  }, [enabled]);

  const endSwipe = useCallback((strip: HTMLElement) => {
    const swipe = swipeRef.current;
    swipeRef.current = null;
    if (swipe?.locked && strip.hasPointerCapture?.(swipe.pointerId)) {
      strip.releasePointerCapture(swipe.pointerId);
    }
  }, []);

  const onPointerDown = useCallback<StripPointerHandler>(
    (event) => {
      clearClickSuppression();
      if (event.pointerType !== "touch" || !enabled) {
        return;
      }
      endSwipe(event.currentTarget);
      if (!event.isPrimary) {
        // A second finger starts a pinch gesture, so the swipe must not continue.
        return;
      }
      swipeRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        anchorX: event.clientX,
        locked: false,
      };
    },
    [clearClickSuppression, enabled, endSwipe]
  );

  const onPointerMove = useCallback<StripPointerHandler>(
    (event) => {
      const swipe = swipeRef.current;
      if (!swipe || swipe.pointerId !== event.pointerId) {
        return;
      }

      if (!swipe.locked) {
        const distanceX = Math.abs(event.clientX - swipe.startX);
        const distanceY = Math.abs(event.clientY - swipe.startY);
        if (distanceX <= PANE_TAB_BAR.TOUCH_SWIPE_LOCK_PX || distanceX <= distanceY * PANE_TAB_BAR.TOUCH_SWIPE_AXIS_RATIO) {
          return;
        }
        swipe.locked = true;
        // Panning can unmount the touched tab, which holds the implicit touch capture.
        event.currentTarget.setPointerCapture?.(event.pointerId);
      }

      const steps = Math.trunc((swipe.anchorX - event.clientX) / PANE_TAB_BAR.TOUCH_SWIPE_STEP_PX);
      if (steps !== 0) {
        swipe.anchorX -= steps * PANE_TAB_BAR.TOUCH_SWIPE_STEP_PX;
        onPan(isRtl ? -steps : steps);
      }
    },
    [isRtl, onPan]
  );

  const onPointerUp = useCallback<StripPointerHandler>(
    (event) => {
      const swipe = swipeRef.current;
      if (!swipe || swipe.pointerId !== event.pointerId) {
        return;
      }
      endSwipe(event.currentTarget);
      if (swipe.locked) {
        // Only the click of this gesture may be suppressed. If no click follows, the timer expires before the next tap.
        clearClickSuppression();
        suppressClickTimerRef.current = window.setTimeout(() => {
          suppressClickTimerRef.current = null;
        }, 0);
      }
    },
    [clearClickSuppression, endSwipe]
  );

  const onPointerCancel = useCallback<StripPointerHandler>(
    (event) => {
      if (swipeRef.current?.pointerId === event.pointerId) {
        clearClickSuppression();
        endSwipe(event.currentTarget);
      }
    },
    [clearClickSuppression, endSwipe]
  );

  const onLostPointerCapture = useCallback<StripPointerHandler>(
    (event) => {
      // Moving capture to the strip also fires this event on the touched tab, and it bubbles. The swipe continues then.
      if (event.target === event.currentTarget) {
        onPointerCancel(event);
      }
    },
    [onPointerCancel]
  );

  const onClickCapture = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      if (suppressClickTimerRef.current !== null) {
        clearClickSuppression();
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [clearClickSuppression]
  );

  return { onPointerDown, onPointerMove, onPointerUp, onPointerCancel, onLostPointerCapture, onClickCapture };
}
