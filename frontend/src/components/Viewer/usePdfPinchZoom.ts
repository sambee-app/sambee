import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { error as logError } from "../../services/logger";

type Point = [number, number];
export type PdfZoomMode = "fit-page" | "fit-width" | number;

const MAX_PINCH_MAGNIFICATION = 4;
const MAX_MOBILE_CANVAS_EDGE = 4096;
const MAX_MOBILE_CANVAS_PIXELS = 8 * 1024 * 1024;
const FIT_SCALE_TOLERANCE = 0.01;

export function getMobilePdfPixelRatio(width: number, height: number) {
  return Math.min(
    window.devicePixelRatio || 1,
    MAX_MOBILE_CANVAS_EDGE / Math.max(width, height),
    Math.sqrt(MAX_MOBILE_CANVAS_PIXELS / (width * height))
  );
}

interface PinchPreview {
  page: HTMLDivElement;
  startScale: number;
  localOrigin: Point;
  pageSize: Point;
  startOrigin: Point;
}

interface ZoomHandoff {
  scale: PdfZoomMode;
  relativeOrigin: Point;
  targetOrigin: Point;
}

export function usePdfPinchZoom(containerRef: RefObject<HTMLDivElement | null>, scale: PdfZoomMode) {
  const pageRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const previewRef = useRef<HTMLCanvasElement>(null);
  const pinch = useRef<PinchPreview | null>(null);
  const handoff = useRef<ZoomHandoff | null>(null);

  const clearTransform = useCallback(() => {
    if (pinch.current) {
      pinch.current.page.style.transform = "";
      pinch.current.page.style.transformOrigin = "";
      pinch.current = null;
    }
  }, []);

  const clearSnapshot = useCallback(() => {
    const preview = previewRef.current;
    if (preview && !preview.hidden) {
      preview.hidden = true;
      preview.width = 0;
      preview.height = 0;
    }
  }, []);

  const cancel = useCallback(() => {
    handoff.current = null;
    clearTransform();
    clearSnapshot();
  }, [clearSnapshot, clearTransform]);

  useLayoutEffect(() => {
    const pending = handoff.current;
    const container = containerRef.current;
    const page = pageRef.current;
    if (!pending || pending.scale !== scale || !container || !page) {
      return;
    }

    const bounds = page.getBoundingClientRect();
    container.scrollLeft += bounds.left + pending.relativeOrigin[0] * bounds.width - pending.targetOrigin[0];
    container.scrollTop += bounds.top + pending.relativeOrigin[1] * bounds.height - pending.targetOrigin[1];
    handoff.current = null;
  }, [containerRef, scale]);

  const update = ({
    first,
    last,
    canceled,
    origin,
    factor,
    fitScale,
    renderedScale,
    inCarousel,
    commit,
  }: {
    first: boolean;
    last: boolean;
    canceled: boolean;
    origin: Point;
    factor: number;
    fitScale: number;
    renderedScale: number;
    inCarousel: boolean;
    commit: (scale: PdfZoomMode) => void;
  }) => {
    const page = pageRef.current;
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (canceled) {
      clearTransform();
      return;
    }
    if (first && page && container && !handoff.current && previewRef.current?.hidden) {
      const bounds = page.getBoundingClientRect();
      if (!canvas?.width || !canvas.height || canvas.style.visibility === "hidden" || !bounds.width || !bounds.height) {
        return;
      }
      const viewport = container.getBoundingClientRect();
      // The carousel recenters when pinch takes over from a drag.
      const left = inCarousel ? viewport.left + (viewport.width - bounds.width) / 2 : bounds.left;
      pinch.current = {
        page,
        startScale: renderedScale,
        localOrigin: [origin[0] - left, origin[1] - bounds.top],
        pageSize: [bounds.width, bounds.height],
        startOrigin: origin,
      };
    }

    const gesture = pinch.current;
    if (!gesture) {
      return;
    }
    if (!Number.isFinite(factor)) {
      if (last) clearTransform();
      return;
    }
    const targetScale = Math.min(fitScale * MAX_PINCH_MAGNIFICATION, Math.max(fitScale, gesture.startScale * factor));
    if (!last) {
      const [x, y] = gesture.localOrigin;
      gesture.page.style.transformOrigin = `${x}px ${y}px`;
      gesture.page.style.transform = `translate(${origin[0] - gesture.startOrigin[0]}px, ${origin[1] - gesture.startOrigin[1]}px) scale(${targetScale / gesture.startScale})`;
      return;
    }

    clearTransform();
    const nextScale = targetScale <= fitScale * (1 + FIT_SCALE_TOLERANCE) ? "fit-page" : targetScale;
    if (nextScale === scale) {
      if (typeof scale === "number" && container) {
        container.scrollLeft += gesture.startOrigin[0] - origin[0];
        container.scrollTop += gesture.startOrigin[1] - origin[1];
      }
      return;
    }

    const preview = previewRef.current;
    if (canvas && preview && canvas.width && canvas.height) {
      try {
        preview.width = canvas.width;
        preview.height = canvas.height;
        const context = preview.getContext("2d");
        if (context) {
          context.drawImage(canvas, 0, 0);
          preview.hidden = false;
        } else {
          logError("Could not keep the PDF zoom preview visible while rendering", { reason: "Canvas context unavailable" });
        }
      } catch (error) {
        logError("Could not keep the PDF zoom preview visible while rendering", { error });
      } finally {
        if (preview.hidden) {
          preview.width = 0;
          preview.height = 0;
        }
      }
    }

    handoff.current = {
      scale: nextScale,
      relativeOrigin: [gesture.localOrigin[0] / gesture.pageSize[0], gesture.localOrigin[1] / gesture.pageSize[1]],
      targetOrigin: origin,
    };
    commit(nextScale);
  };

  return { pageRef, canvasRef, previewRef, update, cancel, clearSnapshot };
}
