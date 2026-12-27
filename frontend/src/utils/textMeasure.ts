import type { TextMeasurer } from "./pathDisplay";

/**
 * Creates a text measurer that uses the current font of an element. All measurements share one canvas.
 * If no canvas is available, the measurer returns the text length.
 */
export function createElementTextMeasurer(element: HTMLElement): TextMeasurer {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) return (text) => text.length;
  const style = getComputedStyle(element);
  context.font = `${style.fontStyle} ${style.fontVariant} ${style.fontWeight} ${style.fontSize}/${style.lineHeight} ${style.fontFamily}`;
  return (text) => context.measureText(text).width;
}
