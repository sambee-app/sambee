import { getContrastRatio, type SxProps, type Theme } from "@mui/material";

export type ToolbarStatusIconVariant = "toolbar" | "inline";
export type SymbolBadgeSilhouette = "circle" | "octagon" | "triangle";
export type SharedStatusGlyphKind = "check" | "exclamation" | "triangle-exclamation" | "question" | "info";

export const TOOLBAR_ICON_CANVAS_SIZE_PX = 44;
export const TOOLBAR_STATUS_VIEW_BOX = "0 0 44 44";
export const INLINE_STATUS_VIEW_BOX = "7 7 31.5 31.5";

export const SYMBOL_BADGE_CENTER_X = 30;
export const SYMBOL_BADGE_CENTER_Y = 29.5;
export const SYMBOL_BADGE_RADIUS = 7.5;
export const SYMBOL_BADGE_HALO_RADIUS = 9.5;
export const SYMBOL_OCTAGON_SIZE = 15.2;
export const SYMBOL_OCTAGON_CHAMFER = 4.3;
export const SYMBOL_OCTAGON_HALO_SIZE = 19.2;
export const SYMBOL_OCTAGON_HALO_CHAMFER = 5.4;

const TRIANGLE_TOP_OFFSET = 7.5;
const TRIANGLE_HALF_WIDTH = 8;
const TRIANGLE_BOTTOM_OFFSET = 6.6;
const TRIANGLE_HALO_TOP_OFFSET = 10.2;
const TRIANGLE_HALO_HALF_WIDTH = 10.4;
const TRIANGLE_HALO_BOTTOM_OFFSET = 8.2;

const MIN_BADGE_TEXT_CONTRAST = 4.5;
const FALLBACK_DARK_BADGE_INK = "#1F262B";

export const TOOLBAR_FULL_CANVAS_BUTTON_SX = {
  p: 0,
  width: TOOLBAR_ICON_CANVAS_SIZE_PX,
  height: TOOLBAR_ICON_CANVAS_SIZE_PX,
  "& .MuiSvgIcon-root": {
    fontSize: TOOLBAR_ICON_CANVAS_SIZE_PX,
  },
} as const;

export const TOOLBAR_CANVAS_ICON_SX: SxProps<Theme> = {
  width: TOOLBAR_ICON_CANVAS_SIZE_PX,
  height: TOOLBAR_ICON_CANVAS_SIZE_PX,
  fontSize: TOOLBAR_ICON_CANVAS_SIZE_PX,
  overflow: "visible",
};

/** Resolve inverted-ink badge fill and interior foreground colors with WCAG AA+ contrast for a given fill color. */
export function resolveInvertedBadgeColors(theme: Theme, fill: string): { fill: string; foreground: string } {
  const white = theme.palette.common.white;
  const darkCandidate = theme.palette.mode === "dark" ? theme.palette.background.default : FALLBACK_DARK_BADGE_INK;
  if (getContrastRatio(white, fill) >= getContrastRatio(darkCandidate, fill)) {
    return { fill, foreground: white };
  }
  return {
    fill,
    foreground: getContrastRatio(darkCandidate, fill) >= MIN_BADGE_TEXT_CONTRAST ? darkCandidate : theme.palette.common.black,
  };
}

/** Resolve inverted-ink badge fill and interior foreground colors with WCAG AA+ contrast across all themes. */
export function resolveToolbarBadgeColors(
  theme: Theme,
  attentionPaint?: { background: string; foreground: string }
): { fill: string; foreground: string } {
  if (attentionPaint) {
    return { fill: attentionPaint.foreground, foreground: attentionPaint.background };
  }
  return resolveInvertedBadgeColors(theme, theme.palette.appBar?.text ?? theme.palette.text.primary);
}

export function buildOctagonPath(cx: number, cy: number, width: number, height: number, chamfer: number): string {
  const x0 = cx - width / 2;
  const x1 = cx + width / 2;
  const y0 = cy - height / 2;
  const y1 = cy + height / 2;
  return `M${x0 + chamfer} ${y0} H${x1 - chamfer} L${x1} ${y0 + chamfer} V${y1 - chamfer} L${x1 - chamfer} ${y1} H${x0 + chamfer} L${x0} ${y1 - chamfer} V${y0 + chamfer} Z`;
}

/** Render a shape-matched 2 px SVG cutout mask shape for a 15 px bottom-right status badge. */
export function renderSymbolBadgeCutoutMask(silhouette: SymbolBadgeSilhouette) {
  if (silhouette === "octagon") {
    return (
      <path
        d={buildOctagonPath(
          SYMBOL_BADGE_CENTER_X,
          SYMBOL_BADGE_CENTER_Y,
          SYMBOL_OCTAGON_HALO_SIZE,
          SYMBOL_OCTAGON_HALO_SIZE,
          SYMBOL_OCTAGON_HALO_CHAMFER
        )}
        fill="black"
      />
    );
  }
  if (silhouette === "triangle") {
    return (
      <path
        d={`M${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y - TRIANGLE_HALO_TOP_OFFSET} L${SYMBOL_BADGE_CENTER_X + TRIANGLE_HALO_HALF_WIDTH} ${SYMBOL_BADGE_CENTER_Y + TRIANGLE_HALO_BOTTOM_OFFSET} H${SYMBOL_BADGE_CENTER_X - TRIANGLE_HALO_HALF_WIDTH} Z`}
        stroke="black"
        strokeWidth="3"
        strokeLinejoin="round"
        fill="black"
      />
    );
  }
  return <circle cx={SYMBOL_BADGE_CENTER_X} cy={SYMBOL_BADGE_CENTER_Y} r={SYMBOL_BADGE_HALO_RADIUS} fill="black" />;
}

/** Render the solid fill path for a 15 px bottom-right status badge (inherits fill from parent or currentColor). */
export function renderSymbolBadgeFill(silhouette: SymbolBadgeSilhouette) {
  if (silhouette === "octagon") {
    return (
      <path
        d={buildOctagonPath(SYMBOL_BADGE_CENTER_X, SYMBOL_BADGE_CENTER_Y, SYMBOL_OCTAGON_SIZE, SYMBOL_OCTAGON_SIZE, SYMBOL_OCTAGON_CHAMFER)}
      />
    );
  }
  if (silhouette === "triangle") {
    return (
      <path
        d={`M${SYMBOL_BADGE_CENTER_X} ${SYMBOL_BADGE_CENTER_Y - TRIANGLE_TOP_OFFSET} L${SYMBOL_BADGE_CENTER_X + TRIANGLE_HALF_WIDTH} ${SYMBOL_BADGE_CENTER_Y + TRIANGLE_BOTTOM_OFFSET} H${SYMBOL_BADGE_CENTER_X - TRIANGLE_HALF_WIDTH} Z`}
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
    );
  }
  return <circle cx={SYMBOL_BADGE_CENTER_X} cy={SYMBOL_BADGE_CENTER_Y} r={SYMBOL_BADGE_RADIUS} />;
}

/** Render a shared centered status glyph inside a 15 px badge at local (0, 0). */
export function renderSharedStatusGlyph(kind: SharedStatusGlyphKind, paint: string) {
  switch (kind) {
    case "check":
      return (
        <path d="M-3.1.2l2.1 2.2 4.1-4.5" fill="none" stroke={paint} strokeWidth="1.85" strokeLinecap="round" strokeLinejoin="round" />
      );
    case "exclamation":
      return (
        <>
          <path d="M0-3.7v4.3" stroke={paint} strokeWidth="1.95" strokeLinecap="round" />
          <circle cx="0" cy="3.1" r="1.1" fill={paint} />
        </>
      );
    case "triangle-exclamation":
      return (
        <g transform="translate(0 1)">
          <path d="M0-3.4v3.4" stroke={paint} strokeWidth="1.8" strokeLinecap="round" />
          <circle cx="0" cy="2.6" r="1" fill={paint} />
        </g>
      );
    case "question":
      return (
        <>
          <path d="M-2-2a2.1 2.1 0 0 1 4.1.2c0 1.4-2.1 1.4-2.1 2.9" fill="none" stroke={paint} strokeWidth="1.75" strokeLinecap="round" />
          <circle cx="0" cy="3.4" r="1.05" fill={paint} />
        </>
      );
    case "info":
      return (
        <>
          <circle cx="0" cy="-3.2" r="1.1" fill={paint} />
          <path d="M0-.4v4" stroke={paint} strokeWidth="1.9" strokeLinecap="round" />
        </>
      );
  }
}
